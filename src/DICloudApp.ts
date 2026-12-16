import nodeFS from 'fs';
import os from 'os';
import http from 'http';
import DiscordFileProvider, { MAX_CHUNK_SIZE } from './provider/DiscordFileProvider.js';
import axios from './helper/AxiosInstance.js';
import { IFile, IFilesDesc } from './file/IFile.js';
import { ChannelType, Client, ClientOptions, FetchMessagesOptions, Guild, Message, TextChannel } from 'discord.js';
import VolumeEx from './file/VolumeEx.js';
import objectHash from "object-hash";
import { printAndExit } from './helper/utils.js';
import BaseProvider, { type IByteRange } from './provider/BaseProvider.js';
import WebdavServer from './webdav/WebdavServer.js';
import StagingArea from './staging/StagingArea.js';
import DownloadStaging from './staging/DownloadStaging.js';
import { StagingOptions } from './staging/types.js';
import UploadService from './upload/UploadService.js';
import CopyService from './copy/CopyService.js';
import SnapshotStore, { SnapshotOptions } from './backup/SnapshotStore.js';
import { Readable, Writable } from 'stream';
import Log from './Log.js';

export interface DICloudAppOptions extends ClientOptions {
    metaChannelName: string;
    filesChannelName: string;

    /** If set, files are stored encrypted. If not set, files are stored as-is. */
    encryptPassword?: string;

    saveTimeout: number;
    saveToDisk: boolean;

    /**
     * Pre-built discord.js client (including the intents). By default a new `Client` is created from the
     * remaining options. Tests pass a stand-in here, so no real token or guild is needed.
     */
    discordClient?: Client;

    /** Settings of the local staging area used by uploads. Defaults: see DEFAULT_STAGING_OPTIONS. */
    staging?: Partial<StagingOptions>;

    /** Provider chunk size in bytes. Defaults to the Discord attachment limit; tests pass smaller values. */
    chunkSize?: number;

    /** Settings of the boot/shutdown filesystem-image backups. Defaults: enabled, automatic folder, keep 10. */
    snapshots?: Partial<SnapshotOptions>;
}

/**
 * Main class of the DICloud. Most functions are designed to work with webdav.
 */
export default class DICloudApp {
    public static instance: DICloudApp | undefined;

    private guildId: string;
    private metaChannelName: string;
    private filesChannelId: string;
    private createChannels: Array<string>;
    private provider: BaseProvider;

    private encryptPassword;


    private metadataMessage!: Message<boolean>;
    private fs!: VolumeEx;

    private debounceTimeout: NodeJS.Timeout | undefined;
    private debounceTimeoutTime: number;

    private saveToDisk: boolean = false;

    private tickInterval: NodeJS.Timeout | undefined;
    private tickIntervalTime: number = 1000;

    private readonly medataInfoMessage: string = "DiscordFS Metadata ✔";

    private guild!: Guild;
    private metaChannel!: TextChannel;
    private filesChannel!: TextChannel;


    private discordClient: Client
    private webdavServer?: WebdavServer;
    private httpServer?: http.Server;

    /** network -> disk -> provider pipeline for uploads. */
    private staging: StagingArea;
    /** Publishing side of uploads (placeholder/commit/rollback), shared by WebDAV and the HTTP endpoints. */
    private uploads: UploadService;
    /** Empty placeholder for the symmetric provider -> disk -> network layer. */
    private downloadStaging: DownloadStaging;
    /** Server-side copy on top of the staging pipeline (see CopyService). */
    private copies: CopyService;
    /** Boot/shutdown backups of the filesystem image on the real filesystem. */
    private snapshots: SnapshotStore;

    /** How long `shutdown()` waits for uploads whose client is done but whose provider flush is still running. */
    private readonly shutdownGraceMs = 10_000;

    private shutdownPromise?: Promise<void>;
    /** Set by `initCleanup()`: a read-only boot must not write the metadata back on shutdown. */
    private cleanupMode = false;

    constructor(options: DICloudAppOptions, guildId: string) {
        this.discordClient = options.discordClient ?? new Client(options);
        if (DICloudApp.instance) {
            throw new Error("DICloud already running");
        }
        DICloudApp.instance = this;

        this.createChannels = [
            options.metaChannelName,
            options.filesChannelName
        ];

        this.metaChannelName = options.metaChannelName;
        this.filesChannelId = options.filesChannelName;

        this.encryptPassword = options.encryptPassword ?? "";


        this.debounceTimeoutTime = options.saveTimeout;
        this.saveToDisk = options.saveToDisk;


        this.guildId = guildId;
        this.provider = new DiscordFileProvider(this, options.chunkSize);
        this.staging = new StagingArea(options.staging, this.provider);
        this.uploads = new UploadService(this);
        this.downloadStaging = new DownloadStaging();
        this.copies = new CopyService(this);
        this.snapshots = new SnapshotStore(options.snapshots);
    }

    public shouldEncryptFiles(): boolean {
        return !!this.encryptPassword;
    }

    public getEncryptPassword(): string {
        return this.encryptPassword;
    }

    public getGuild(): Guild {
        return this.guild;
    };

    public getMetadataChannel(): TextChannel {
        return this.metaChannel;
    }

    public getFilesChannel(): TextChannel {
        return this.filesChannel;
    }

    public async waitForReady(): Promise<void> {
        // The client may already be ready (fast login, stand-in clients): `once` would then wait forever.
        if (this.discordClient.isReady()) {
            return;
        }
        return new Promise((resolve, reject) => {
            this.discordClient.once("ready", resolve as any);
        });
    }

    public async login(token: string): Promise<void> {
        await this.discordClient.login(token);
    }

    public async init() {
        Log.info("Initializing DICloud...");
        await this.waitForReady();
        Log.info("Client authenticated...")
        await this.preload();
        await this.snapshots.init();
        await this.loadFiles();
        this.backupFilesystemImage("boot");
        Log.info("DICloud initialized, files loaded: ", Object.keys(this.fs.toJSON()).length);

        await this.staging.init();
        await this.downloadStaging.init();
    }

    /**
     * Loads the guild, the file channels and the metadata without starting the WebDAV server, the web panel,
     * the upload staging area or the deletion ticker. Used by `--clean`, which only inspects the files channel.
     * Missing channels are not created: a read-only boot must not change the Discord server.
     */
    public async initCleanup() {
        this.cleanupMode = true;
        Log.info("Initializing DICloud for cleanup...");
        await this.waitForReady();
        Log.info("Client authenticated...")
        await this.preload(false);
        await this.snapshots.init();
        await this.loadFiles(false);
        this.backupFilesystemImage("boot");
        Log.info("DICloud initialized for cleanup, files loaded: ", Object.keys(this.fs.toJSON()).length);
    }

    /**
     * Should be called after the bot is ready.
     * Preloads required data and starts the tick interval.
     * @param createMissingChannels create the metadata/files channels when they are absent (normal boot only).
     */
    private async preload(createMissingChannels = true) {
        Log.info("Fetching guilds...");
        await this.discordClient.guilds.fetch();

        if (!this.discordClient.guilds.cache.has(this.guildId)) {
            printAndExit("Provided guild not found. Is the bot in the guild?");
        }

        const guild = await this.discordClient.guilds.cache.get(this.guildId)?.fetch();
        if (!guild) {
            printAndExit("Failed to fetch guild: " + this.guildId);
        }
        this.guild = guild!;
        Log.info("Guild found: " + this.guild.name);

        Log.info("Fetching channels...");
        await this.guild.channels.fetch();
        let channels = this.guild.channels.cache.filter(channel => channel.type == ChannelType.GuildText);

        if (createMissingChannels) {
            let wasChannelCreated = false; // using for caching
            for (const channel of this.createChannels) {
                if (!channels.some(c => c.name == channel)) {
                    Log.info("Creating channel: " + channel);
                    await this.guild.channels.create({
                        name: channel,
                        type: ChannelType.GuildText,
                    });
                    wasChannelCreated = true;
                }
            }

            // Caching again, because we created new ones
            if(wasChannelCreated) {
                await this.guild.channels.fetch();
                channels = this.guild.channels.cache.filter(channel => channel.type == ChannelType.GuildText);
            }
        }

        this.metaChannel = channels.find(channel => channel.name == this.metaChannelName) as TextChannel
        this.filesChannel = channels.find(channel => channel.name == this.filesChannelId) as TextChannel;

        if (!this.metaChannel) {
            printAndExit("Metadata channel not found: " + this.metaChannelName);
        }
        if (!this.filesChannel && createMissingChannels) {
            printAndExit("Files channel not found: " + this.filesChannelId);
        }
        if (!this.filesChannel) {
            Log.warn("Files channel not found, there is nothing to clean: " + this.filesChannelId);
        }

        if (createMissingChannels) {
            this.tickInterval = setInterval(() => {
                this.tick();
            }, this.tickIntervalTime);
        }
    }

    

    async getAllMessages(channelId: string): Promise<Message[]> {
        const channel = await this.discordClient.channels.fetch(channelId) as TextChannel;
        let messages: Message[] = [];
        let last: string | undefined;

        while (true) {
            const options: FetchMessagesOptions = { limit: 100 };
            if (last) {
                options.before = last;
            }

            const channelMessages = [... (await channel.messages.fetch(options)).values()];

            messages = messages.concat(channelMessages);
            Log.info("[getAllMessages] got block of " + channelMessages.length + " messages")
            if (channelMessages.length < 100) {
                break;
            }

            last = channelMessages.pop()!.id;
        }

        return messages;
    }


    private async loadFiles(createIfMissing = true) {
        const messages = await this.getAllMessages(this.getMetadataChannel().id);
        let message; // meta message

        // check if there is a message with the metadata info. If not, create one (normal boot only).
        if (messages.length == 0) { // no messages
            if (!createIfMissing) {
                throw new Error(
                    "No metadata message found in the metadata channel (" + this.metaChannelName + "). " +
                    "Refusing to clean: without the file index every attachment would look orphaned.",
                );
            }
            message = await this.getMetadataChannel().send({
                files: [{
                    attachment: Buffer.from("{}"), // empty json file
                    name: "discordfs.json"
                }],
                content: this.medataInfoMessage
            })
        } else if (messages.length == 1) { // one message
            message = messages[0];
        } else {
            throw new Error("Invalid amount of messages in metadata channel, there should only be one message. Maybe wrong channel is provided?");
        }

        if (message.attachments.size != 1) {
            throw new Error("Invalid amount of attachments in metadata message");
        }

        const attachment = message.attachments.first()!;
        if (attachment.name != "discordfs.json") {
            throw new Error("Invalid attachment name in metadata message, expected discordfs.json, got: " + attachment.name);
        }

        const file = await axios.get(attachment.url, { responseType: "arraybuffer" });
        try {
            const data = JSON.parse(file.data.toString()) as IFilesDesc;

            this.fs = VolumeEx.fromJSON(data as any);
            this.metadataMessage = message;

        } catch (e) {
            Log.error(e);
            // Recoverability: the Discord copy may be corrupted, but a local backup written by a previous
            // saveToDrive() call can still carry the last known good state. Try it before giving up.
            const backupPath = os.tmpdir() + "/discordfs.json";
            if (nodeFS.existsSync(backupPath)) {
                try {
                    const raw = nodeFS.readFileSync(backupPath);
                    const data = JSON.parse(raw.toString()) as IFilesDesc;
                    this.fs = VolumeEx.fromJSON(data as any);
                    this.metadataMessage = message;
                    Log.info("Loaded metadata from the local backup at " + backupPath + "; the Discord copy will be repaired on the next save.");
                    if (!this.cleanupMode) {
                        this.markForUpload();
                    }
                    return;
                } catch (backupErr) {
                    Log.error("Local backup could not be parsed either", backupErr);
                }
            }
            printAndExit("Failed to parse JSON file. Is the file corrupted?");
        }


    }

    public saveFiles(saveToDriveOnly: boolean = false, driveSaveForce: boolean = false): Promise<void> {
        Log.info("Saving files...");
        return new Promise<void>((resolve, reject) => {
            if (this.saveToDisk || driveSaveForce) {
                this.saveToDrive();
    
                if (saveToDriveOnly) {
                    resolve();
                    return;
                }
            }
    
            const json = this.fs.toJSON()
            const file = JSON.stringify(json);
    
            this.metadataMessage.edit({
                files: [{
                    name: "discordfs.json",
                    attachment: Buffer.from(file)
                }],
                content: this.medataInfoMessage
                    + '\n\n' + 'Last saved: ' + new Date().toLocaleString()
                    + '\n' + 'Database Size: ' + file.length + ' bytes (' + Math.floor(file.length / MAX_CHUNK_SIZE * 100) + ' %)'
                    + '\n' + 'Files: ' + Object.keys(json).length + ' files'
                    + '\n' + 'Total Size: ' + (Math.floor(this.fs.getTreeSizeRecursive("/") / 1000 / 1000)) + ' MB'
                    + '\n' + 'Hash: (' + objectHash(json) + ')'
            })
            .then(() => resolve())
            .catch((err) => {
                Log.info("Failed to save metadata message: " + err);
                this.saveToDrive();
                reject(err);
            });
        });
    }

    private saveToDrive() {
        const target = os.tmpdir() + "/discordfs.json";
        const tmp = target + ".tmp";
        Log.info("Saving files to disk... ( " + target + " )");
        // Atomic write: a crash mid-write leaves the previous file (or no file) intact instead of a
        // half-written one. renameSync on the same filesystem replaces the destination atomically.
        nodeFS.writeFileSync(tmp, JSON.stringify(this.fs.toJSON()));
        nodeFS.renameSync(tmp, target);
    }


    /**
     * Method that indicates that files were changed and should be saved to the provider.
     */
    public markForUpload() {
        if (this.debounceTimeout) {
            clearTimeout(this.debounceTimeout);
            this.debounceTimeout = undefined;
        }

        this.debounceTimeout = setTimeout(() => {
            this.debounceTimeout = undefined;
            // A failed save is reported (and falls back to the local copy inside saveFiles); it must not
            // become an unhandled rejection that could take the process down.
            this.saveFiles().catch((err) => Log.error("Saving the metadata failed; will retry with the next change", err));
        }, this.debounceTimeoutTime);
    }

    /**
     * Handler for the tick interval. This will delete messages from the deletion queue.
     * Queue is used to prevent ratelimiting and blocking the bot from doing other things.
     */
    private async tick() {
        await this.provider.processDeletionQueue();
    }

    public getProvider(): BaseProvider {
        return this.provider;
    }

    public getFs() {
        return this.fs;
    }

    public setWebdavServer(server: WebdavServer) {
        this.webdavServer = server;
    }

    public getWebdavServer() {
        return this.webdavServer;
    }

    public getDiscordClient() {
        return this.discordClient;
    }

    public getStaging(): StagingArea {
        return this.staging;
    }

    public getUploads(): UploadService {
        return this.uploads;
    }

    public getDownloadStaging(): DownloadStaging {
        return this.downloadStaging;
    }

    public getCopies(): CopyService {
        return this.copies;
    }

    public getSnapshots(): SnapshotStore {
        return this.snapshots;
    }

    /** Best-effort backup of the current filesystem image; never throws and never blocks boot/shutdown. */
    private backupFilesystemImage(label: "boot" | "shutdown"): void {
        if (!this.fs) {
            return;
        }
        try {
            this.snapshots.backup(label, JSON.stringify(this.fs.toJSON()));
        } catch (err) {
            Log.error("Filesystem image backup (" + label + ") failed", err);
        }
    }

    public setHttpServer(server: http.Server) {
        this.httpServer = server;
    }

    public getHttpServer(): http.Server | undefined {
        return this.httpServer;
    }

    /** Port the HTTP server is listening on, or undefined when it is not running. */
    public getHttpPort(): number | undefined {
        const address = this.httpServer?.address();
        return typeof address === "object" && address ? address.port : undefined;
    }

    public createWriteStream(file: IFile): Promise<Writable> {
        return this.provider.createRawWriteStream(file);
    }

    public createReadStream(file: IFile, range?: IByteRange): Promise<Readable> {
        return this.downloadStaging.openReadStream(file, this.provider, range);
    }


    public async uploadFile(Buffer: Buffer, name: string): Promise<IFile> {
        return this.provider.uploadFile(Buffer, name);
    }

    public async downloadFile(file: IFile): Promise<Buffer> {
        return this.provider.downloadFile(file);
    }


    public shutdown(saveToDfive: boolean = false): Promise<void> {
        this.shutdownPromise ??= this.performShutdown(saveToDfive);
        return this.shutdownPromise;
    }

    private async performShutdown(saveToDfive: boolean): Promise<void> {
        // Stop accepting new requests first, then let uploads that already have all their data finish.
        if (this.httpServer) {
            this.closeHttpServer(this.httpServer);
            this.httpServer = undefined;
        }

        if (this.webdavServer){
            await this.webdavServer.stopAsync();
        }
        
        clearInterval(this.tickInterval);
        clearInterval(this.debounceTimeout);
        this.debounceTimeout = undefined;

        await this.copies.stop();
        await this.staging.stop(this.shutdownGraceMs);
        await this.downloadStaging.stop();
        if (this.cleanupMode) {
            Log.info("Cleanup mode: metadata is left untouched.");
        } else {
            try {
                await this.saveFiles(false, saveToDfive);
            } catch (err) {
                // The save already wrote its fallback copy to the disk; finish the shutdown anyway.
                Log.error("Metadata was not saved to Discord during shutdown", err);
            }
        }
        // A backup of the final filesystem image, whatever the Discord save above did: this is the copy
        // that survives on the real filesystem even when the metadata message could not be updated.
        this.backupFilesystemImage("shutdown");
        await this.discordClient.destroy();
        if (DICloudApp.instance === this) {
            DICloudApp.instance = undefined;
        }
    }

    private closeHttpServer(server: http.Server) {
        server.close();
        // Node 18.2+: also drop keep-alive and stalled connections, otherwise close() waits forever.
        if (typeof (server as unknown as { closeAllConnections?: () => void }).closeAllConnections === "function") {
            (server as unknown as { closeAllConnections: () => void }).closeAllConnections();
        }
    }

}

