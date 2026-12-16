import nodeFS from 'fs';
import os from 'os';
import path from 'path';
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
import DiFS from './fs/DiFS.js';
import DiFSMetadataStore, { type DiFSMetadataSaveOptions } from './fs/DiFSMetadataStore.js';
import { DiFSIndexLockedError, type DiFSIndexLease, type DiFSIndexLock } from './fs/DiFSIndexLock.js';
import DiscordDiFSIndexLock from './fs/DiscordDiFSIndexLock.js';
import CompositeProvider, { type CompositeProviderEntryConfig, type ProviderMode, type ProviderRuntimeState } from './provider/CompositeProvider.js';
import RepairService from './provider/RepairService.js';
import { auditFileRecoverability, type IBootAuditResult } from './provider/chunkModel.js';
import { LocalFileIndexStore, StubIndexStore, type IndexStore } from './fs/IndexStore.js';
import DiscordIndexStore from './fs/DiscordIndexStore.js';
import { formatDiFSIndexLockLine } from './fs/DiFSMetadataLock.js';
import type { DirectoryJSON } from 'memfs/lib/volume.js';
import { Readable, Writable } from 'stream';
import Log from './Log.js';

/** One storage provider taking part in this app, by config (the app constructs Discord itself). */
export interface DICloudProviderConfig {
    id: string;
    mode: ProviderMode;
    /** Pre-built provider instance (tests/fakes). When absent, the app builds it by id. */
    provider?: BaseProvider;
    /** Discord chunk size override (only for the built-in Discord provider). */
    chunkSize?: number;
    maxPartSize?: number;
    uploadConcurrency?: number;
    failedUploadRetryTimeMs?: number;
}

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

    /**
     * Load the index read-only for inspection instead of taking the writer lease
     * (`--allow-read-index`): no servers, no staging, no saves. A second process may only see
     * this index through that mode.
     */
    allowReadIndex?: boolean;
    /** Settle pause between claiming the Discord index lock and verifying it stuck, in ms. Tests pass 0. */
    indexLockSettleMs?: number;
    /** Set false to skip the index lease entirely (test doubles embedding the app machinery). */
    indexLockEnabled?: boolean;

    /**
     * Storage providers for this app. Absent = the historical single Discord provider. When set,
     * all entries must declare the same mode (single/nas/parallel) or boot refuses; the entries are
     * composed behind one `CompositeProvider`.
     */
    storageProviders?: DICloudProviderConfig[];
    /** Encryption record size for new files written through a composite provider. */
    encryptionRecordPlainSize?: number;
    /**
     * Where the index lives: "discord" (default, the metadata message), "local" (a JSON file, see
     * `indexLocalPath`), or any other id (a stub that refuses to boot until implemented).
     */
    indexProvider?: string;
    indexLocalPath?: string;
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
    /** Owns the loaded tree and serialized/debounced persistence of its image. */
    private metadataStore: DiFSMetadataStore;
    /** Protocol-agnostic filesystem core shared by every transport (WebDAV today, FTP later). */
    private dfs: DiFS;
    private readonly indexLock: DiFSIndexLock;
    private readonly indexStore: IndexStore;
    private indexLocation: unknown;
    private readonly repairService?: RepairService;
    private lastBootAudit?: IBootAuditResult;
    private readonly allowReadIndexRequested: boolean;
    private readonly indexLockEnabled: boolean;
    private indexLease?: DiFSIndexLease;
    /** True under a read lease (`--allow-read-index`): mutations and saves are refused. */
    private indexReadOnly = false;

    /** How long `shutdown()` waits for uploads whose client is done but whose provider flush is still running. */
    private readonly shutdownGraceMs = 10_000;

    private shutdownPromise?: Promise<void>;
    /** Set by `initCleanup()`: a read-only boot must not write the metadata back on shutdown. */
    private cleanupMode = false;
    /** Set when boot failed partway: shutdown must release everything without saving anything. */
    private bootFailed = false;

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


        this.saveToDisk = options.saveToDisk;


        this.guildId = guildId;
        if (options.storageProviders?.length) {
            const entries: CompositeProviderEntryConfig[] = options.storageProviders.map((cfg) => ({
                id: cfg.id,
                mode: cfg.mode,
                provider: cfg.provider ?? this.createProviderById(cfg.id, cfg.chunkSize ?? options.chunkSize),
                maxPartSize: cfg.maxPartSize,
                uploadConcurrency: cfg.uploadConcurrency,
                failedUploadRetryTimeMs: cfg.failedUploadRetryTimeMs,
            }));
            this.provider = new CompositeProvider(this, entries, {
                encryptionRecordPlainSize: options.encryptionRecordPlainSize,
            });
        } else {
            this.provider = new DiscordFileProvider(this, options.chunkSize);
        }
        this.staging = new StagingArea(options.staging, this.provider);
        this.uploads = new UploadService(this);
        this.downloadStaging = new DownloadStaging();
        this.copies = new CopyService(this);
        this.snapshots = new SnapshotStore(options.snapshots);
        this.metadataStore = new DiFSMetadataStore({
            persist: (json, saveOptions) => this.persistMetadata(json, saveOptions),
            debounceMs: options.saveTimeout,
            isReadOnly: () => this.indexReadOnly || this.cleanupMode,
        });
        this.allowReadIndexRequested = options.allowReadIndex ?? false;
        this.indexLockEnabled = options.indexLockEnabled ?? true;
        // The default lease lives inside the metadata message itself (a `di-lock:` content line),
        // so every host — same machine or not — sees the owner the moment it fetches the message.
        this.indexLock = new DiscordDiFSIndexLock({
            readMetadataContent: async () => {
                const fresh = await this.metaChannel.messages.fetch(this.metadataMessage.id).catch(() => this.metadataMessage);
                return { content: fresh.content, editedAt: fresh.editedTimestamp ?? null };
            },
            editMetadataContent: async (content) => {
                this.metadataMessage = await this.metadataMessage.edit({ content }) as unknown as Message<boolean>;
            },
        }, { settleMs: options.indexLockSettleMs });
        const indexProviderId = options.indexProvider ?? "discord";
        if (indexProviderId === "discord") {
            this.indexStore = new DiscordIndexStore({
                locateMetadataMessage: async (createIfMissing) => {
                    this.metadataMessage = await this.locateMetadataMessage(createIfMissing);
                    return this.metadataMessage;
                },
                loadFromMessage: async (location) => {
                    await this.loadFilesFromMessage(location as Message<boolean>);
                    return this.metadataStore.toJSON();
                },
                acquireIndexLease: (allowReadIndex) => this.acquireLeaseFromDiscordLock(allowReadIndex),
                persistToDiscord: (json, saveOptions) => this.persistMetadataToDiscord(json, saveOptions),
            });
        } else if (indexProviderId === "local") {
            this.indexStore = new LocalFileIndexStore(
                options.indexLocalPath ?? path.join(os.tmpdir(), "dicloud", "index.json"),
            );
        } else {
            this.indexStore = new StubIndexStore(indexProviderId);
        }
        this.dfs = new DiFS(this);
        if (this.provider instanceof CompositeProvider) {
            const composite = this.provider;
            this.repairService = new RepairService({
                getFs: () => this.getFs(),
                getDiFS: () => this.getDiFS(),
                getProvider: () => composite,
                markForUpload: () => this.markForUpload(),
                isIndexReadOnly: () => this.isIndexReadOnly(),
            });
        }
    }

    /**
     * Builds a built-in provider by id. Discord is the only real one today; other ids are explicit
     * stubs so configuration fails loudly instead of silently using the wrong backend.
     */
    private createProviderById(id: string, chunkSize?: number): BaseProvider {
        if (id === "discord") {
            return new DiscordFileProvider(this, chunkSize);
        }
        throw new Error("Storage provider '" + id + "' is not implemented yet (architecture stub)");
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
        const readOnlyRequested = this.allowReadIndexRequested;
        await this.preload(!readOnlyRequested);
        await this.snapshots.init();
        // Locate before locking: for the Discord backend the lock claim lives in the metadata
        // message's content, so a refused boot never downloads the index attachment at all.
        this.indexLocation = await this.indexStore.locateOrCreate({ createIfMissing: !readOnlyRequested });
        this.installIndexLease(await this.indexStore.acquireLease(this.indexLocation, { allowReadIndex: readOnlyRequested }));
        if (this.indexReadOnly) {
            // Read-only index inspection (`--allow-read-index`): load only. No staging area (it
            // would clear the writer process's folder), no deletion ticker, no snapshot rotation
            // races with the writer, and saves are refused by the metadata store.
            this.cleanupMode = true;
            await this.loadIndexFromStore();
            this.auditIndexAfterLoad();
            Log.info("DICloud initialized read-only, files loaded: ", Object.keys(this.fs.toJSON()).length);
            return;
        }
        await this.loadIndexFromStore();
        this.auditIndexAfterLoad();
        this.backupFilesystemImage("boot");
        Log.info("DICloud initialized, files loaded: ", Object.keys(this.fs.toJSON()).length);

        await this.staging.init();
        await this.downloadStaging.init();
    }

    /**
     * Takes the single-writer lease on this index. When another process owns it the boot is
     * refused, unless read-only inspection was requested — then the lease is shared/read-only
     * and this process never writes the index.
     */
    private async acquireLeaseFromDiscordLock(allowReadIndex: boolean): Promise<DiFSIndexLease> {
        if (!this.indexLockEnabled) {
            return {
                mode: allowReadIndex ? "read" : "write",
                ownerId: "index-lock-disabled",
                release: async () => undefined,
            };
        }
        return this.indexLock.acquire(
            { guildId: this.guildId, metaChannelId: this.metaChannel.id },
            { allowReadIndex },
        );
    }

    /**
     * Installs a lease from whichever index store: fencing on loss (DiFS guardWrite + the metadata
     * store both consult `indexReadOnly`) and the read-only flag for `--allow-read-index`.
     */
    private installIndexLease(lease: DiFSIndexLease): void {
        this.indexLease = lease;
        lease.onLost = () => {
            if (!this.indexReadOnly) {
                Log.error("Index lock lost to another process: fencing this process read-only");
            }
            this.indexReadOnly = true;
        };
        this.indexReadOnly = lease.mode === "read";
        if (this.indexReadOnly) {
            Log.info("Index lease is read-only (--allow-read-index): this process will not write the index.");
        }
    }

    /** Loads the index through the configured store and installs it in the metadata store. */
    private async loadIndexFromStore(): Promise<void> {
        const json = await this.indexStore.load(this.indexLocation);
        this.fs = this.metadataStore.loadFromJSON(json);
    }

    /**
     * Boot audit (every mode, including read-only inspection): a file whose chunk no enabled
     * provider holds completely refuses the boot with the damaged list; readable files with
     * partial/missing copies are warned about.
     */
    private auditIndexAfterLoad(): void {
        let entries: Array<{ path: string; file: IFile }>;
        try {
            entries = this.dfs.listRecursiveFiles("/");
        } catch {
            return;
        }
        const result = auditFileRecoverability(entries, new Set(this.getEnabledProviderIds()), this.provider.defaultProviderId);
        this.lastBootAudit = result;
        if (result.damaged.length > 0) {
            const lines = result.damaged.map((entry) => "  " + entry.path + " (chunks: " + entry.chunks.join(", ") + ")");
            throw new Error(
                "Filesystem index contains files whose chunks are not held completely by any enabled provider:\n" +
                lines.join("\n") +
                "\nRe-enable the missing provider(s) or repair the index before booting.",
            );
        }
        for (const entry of result.degraded) {
            Log.warn("Boot audit: " + entry.path + " is readable but has incomplete copies: " + entry.details.join("; "));
        }
    }

    /** Provider ids whose chunks may be read/written in this process. */
    public getEnabledProviderIds(): string[] {
        return this.provider instanceof CompositeProvider
            ? this.provider.providerIds
            : [this.provider.providerId];
    }

    /** Simple provider/repair statistics for the panel and health reporting. */
    public getProviderStats(): {
        mode: ProviderMode;
        providers: ProviderRuntimeState[];
        audit: { damaged: number; degraded: number };
        repair: { pending: number; forgotten: number; degradedFiles: number };
    } {
        const providers: ProviderRuntimeState[] = this.provider instanceof CompositeProvider
            ? this.provider.getProviderStates()
            : [{
                id: this.provider.providerId,
                mode: "single",
                down: false,
                failuresLastHour: 0,
                maxPartSize: this.provider.calculateProviderMaxSize(),
                uploadConcurrency: 1,
                deletionQueueLength: this.provider.deletionQueue.length,
                pinnedChunks: this.provider.pinnedChunkCount,
            }];
        return {
            mode: this.provider instanceof CompositeProvider ? this.provider.mode : "single",
            providers,
            audit: {
                damaged: this.lastBootAudit?.damaged.length ?? 0,
                degraded: this.lastBootAudit?.degraded.length ?? 0,
            },
            repair: this.repairService?.stats() ?? { pending: 0, forgotten: 0, degradedFiles: 0 },
        };
    }

    /** True in read-only index mode: DiFS refuses every mutation and saves are skipped. */
    public isIndexReadOnly(): boolean {
        return this.indexReadOnly;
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
        // Cleanup must not run against an index another process is writing (its in-flight
        // chunks would look orphaned) — unless it was asked for read-only inspection.
        this.indexLocation = await this.indexStore.locateOrCreate({ createIfMissing: false });
        this.installIndexLease(await this.indexStore.acquireLease(this.indexLocation, { allowReadIndex: this.allowReadIndexRequested }));
        await this.loadIndexFromStore();
        this.auditIndexAfterLoad();
        if (!this.indexReadOnly) {
            this.backupFilesystemImage("boot");
        }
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


    /**
     * Finds (or, on a normal boot, creates) the single metadata message. This runs *before* the
     * index lock is acquired and before the attachment is downloaded: the lock claim lives in
     * this message's content, so a refused boot touches nothing else.
     */
    private async locateMetadataMessage(createIfMissing = true): Promise<Message<boolean>> {
        const messages = await this.getAllMessages(this.getMetadataChannel().id);

        // check if there is a message with the metadata info. If not, create one (normal boot only).
        if (messages.length == 0) { // no messages
            if (!createIfMissing) {
                throw new Error(
                    "No metadata message found in the metadata channel (" + this.metaChannelName + "). " +
                    "Refusing to clean: without the file index every attachment would look orphaned.",
                );
            }
            return await this.getMetadataChannel().send({
                files: [{
                    attachment: Buffer.from("{}"), // empty json file
                    name: "discordfs.json"
                }],
                content: this.medataInfoMessage
            });
        } else if (messages.length == 1) { // one message
            return messages[0] as Message<boolean>;
        }
        throw new Error("Invalid amount of messages in metadata channel, there should only be one message. Maybe wrong channel is provided?");
    }

    /** Downloads and parses the `discordfs.json` attachment of an already-located metadata message. */
    private async loadFilesFromMessage(message: Message<boolean>) {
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

            this.fs = this.metadataStore.loadFromJSON(data as any);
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
                    this.fs = this.metadataStore.loadFromJSON(data as any);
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

    /**
     * Saves the current filesystem image through the metadata store (serialized, so overlapping
     * saves can never land out of order) to the metadata message in Discord.
     */
    public saveFiles(saveToDriveOnly: boolean = false, driveSaveForce: boolean = false): Promise<void> {
        Log.info("Saving files...");
        const driveOnly = saveToDriveOnly && (this.saveToDisk || driveSaveForce);
        return this.metadataStore.saveNow({ driveOnly, forceDrive: driveSaveForce });
    }

    /**
     * The metadata store's persist implementation: optional local drive copy, then the configured
     * index store (Discord metadata message by default).
     */
    private async persistMetadata(json: DirectoryJSON, options: DiFSMetadataSaveOptions): Promise<void> {
        if (options.driveOnly) {
            this.saveToDrive();
            return;
        }
        if (this.saveToDisk || options.forceDrive) {
            this.saveToDrive();
        }
        if (this.indexStore.providerId !== "discord") {
            await this.indexStore.persist(this.indexLocation, json, options);
            return;
        }
        await this.persistMetadataToDiscord(json, options);
    }

    /** The Discord index save: fencing check, then edit the metadata message (lock line included). */
    private async persistMetadataToDiscord(json: DirectoryJSON, options: DiFSMetadataSaveOptions): Promise<void> {
        const file = JSON.stringify(json);
        try {
            // Fencing: never overwrite an index another host now owns. The lease re-reads the
            // message and reports whether our token is still the one in it; a lost lease also
            // fences this process read-only via onLost.
            const lease = this.indexLease;
            if (this.indexLockEnabled && lease?.verifyStillOwned && !(await lease.verifyStillOwned())) {
                throw new DiFSIndexLockedError("Index lock was lost to another process; refusing to save over its index");
            }
            const lockRecord = lease?.currentLockRecord?.();

            await this.metadataMessage.edit({
                files: [{
                    name: "discordfs.json",
                    attachment: Buffer.from(file)
                }],
                // The lock line survives every save (this edit doubles as a heartbeat), so other
                // hosts always see the current owner in the message they fetch at startup.
                content: this.medataInfoMessage
                    + (lockRecord ? '\n' + formatDiFSIndexLockLine(lockRecord) : '')
                    + '\n\n' + 'Last saved: ' + new Date().toLocaleString()
                    + '\n' + 'Database Size: ' + file.length + ' bytes (' + Math.floor(file.length / MAX_CHUNK_SIZE * 100) + ' %)'
                    + '\n' + 'Files: ' + Object.keys(json).length + ' files'
                    + '\n' + 'Total Size: ' + (Math.floor(this.fs.getTreeSizeRecursive("/") / 1000 / 1000)) + ' MB'
                    + '\n' + 'Hash: (' + objectHash(json) + ')'
            });
        } catch (err) {
            Log.info("Failed to save metadata message: " + err);
            this.saveToDrive();
            throw err;
        }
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
     * Debouncing and serialization live in the metadata store now.
     */
    public markForUpload() {
        this.metadataStore.markDirty();
    }

    /**
     * Handler for the tick interval. This will delete messages from the deletion queue.
     * Queue is used to prevent ratelimiting and blocking the bot from doing other things.
     */
    private async tick() {
        await this.provider.processDeletionQueue();
        if (this.repairService && !this.cleanupMode) {
            await this.repairService.processDue().catch((err) => Log.error("NAS repair scan failed", err));
        }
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

    /** The protocol-agnostic filesystem core every transport should go through. */
    public getDiFS(): DiFS {
        return this.dfs;
    }

    public getMetadataStore(): DiFSMetadataStore {
        return this.metadataStore;
    }

    /** Best-effort backup of the current filesystem image; never throws and never blocks boot/shutdown. */
    private backupFilesystemImage(label: "boot" | "shutdown"): void {
        if (!this.fs || this.indexReadOnly || this.bootFailed) {
            // A read-only inspector must not rotate the writer process's snapshot folder.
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

    /**
     * Releases a partially booted app after a failed boot: stops everything, frees the singleton
     * and the gateway, and — unlike a normal shutdown — saves nothing (the index may be the very
     * thing that failed).
     */
    public async abortFailedBoot(): Promise<void> {
        this.bootFailed = true;
        await this.shutdown();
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
        this.metadataStore.clearPendingSave();

        await this.copies.stop();
        await this.staging.stop(this.shutdownGraceMs);
        await this.downloadStaging.stop();
        if (this.cleanupMode || this.bootFailed) {
            Log.info("Cleanup/failed-boot mode: metadata is left untouched.");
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
        await this.indexLease?.release().catch(() => undefined);
        this.indexLease = undefined;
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

