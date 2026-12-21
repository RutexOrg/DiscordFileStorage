import nodeFS from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { createStorageProvider, type StorageProviderConfig } from './provider/ProviderFactory.js';
import { IFile } from './file/IFile.js';
import { ChannelType, Client, ClientOptions, Guild, Message, TextChannel } from 'discord.js';
import VolumeEx from './file/VolumeEx.js';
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
import type { DiFSIndexLease } from './fs/DiFSIndexLock.js';
import CompositeProvider, { type ProviderMode, type ProviderRuntimeState } from './provider/CompositeProvider.js';
import RepairService from './provider/RepairService.js';
import { auditFileRecoverability, canonicalizeIndexJson, type IBootAuditResult } from './provider/chunkModel.js';
import { LocalFileIndexStore, StubIndexStore, type IndexStore } from './fs/IndexStore.js';
import DiscordIndexStore, { fetchAllChannelMessages } from './fs/DiscordIndexStore.js';
import type { DirectoryJSON } from 'memfs/lib/volume.js';
import { Readable, Writable } from 'stream';
import Log from './Log.js';

/** Storage provider configuration (defined with the provider factory; re-exported for callers). */
export type DICloudProviderConfig = StorageProviderConfig;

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
     * Start even if another process holds the index lock (`--allow-read-index`): the servers run
     * and every file operation works as usual. If the lease is free it is claimed normally; if it
     * is held, this process starts in forced write mode and does not own the di-lock line.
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
    storageProviders?: StorageProviderConfig[];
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
    private provider: BaseProvider;

    private encryptPassword;


    private fs!: VolumeEx;

    private saveToDisk: boolean = false;

    private tickInterval: NodeJS.Timeout | undefined;
    private tickIntervalTime: number = 1000;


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
    /** Folder probing for the snapshot store, started in the constructor so it overlaps the Discord login. */
    private readonly snapshotsReady: Promise<void>;
    /** Owns the loaded tree and serialized/debounced persistence of its image. */
    private metadataStore: DiFSMetadataStore;
    /** Protocol-agnostic filesystem core shared by every transport (WebDAV today, FTP later). */
    private dfs: DiFS;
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

    /** Bound on waiting for our own guild's GUILD_CREATE after login (see waitForReady). */
    private readonly guildReadyTimeoutMs = 3_000;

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

        this.metaChannelName = options.metaChannelName;
        this.filesChannelId = options.filesChannelName;

        this.encryptPassword = options.encryptPassword ?? "";


        this.saveToDisk = options.saveToDisk;


        this.guildId = guildId;
        // Provider assembly lives in the provider layer (`createStorageProvider`): this root only
        // hands over the Discord client, a files-channel supplier (resolved at preload) and the
        // encryption credentials. Providers never see this app object, nor DiFS above them.
        this.provider = createStorageProvider(options.storageProviders, {
            discordClient: this.discordClient,
            getDiscordFilesChannel: () => this.filesChannel,
            encryption: { password: this.encryptPassword },
            discordChunkSize: options.chunkSize,
            encryptionRecordPlainSize: options.encryptionRecordPlainSize,
        });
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
        const indexProviderId = options.indexProvider ?? "discord";
        if (indexProviderId === "discord") {
            // The Discord index store owns its metadata message and lease internally; this root
            // only supplies the client, the (post-preload) metadata channel and three data
            // callbacks: tree size for the persist message, the drive fallback, dirty-marking
            // after a fallback recovery.
            this.indexStore = new DiscordIndexStore({
                client: this.discordClient,
                getMetaChannel: () => this.metaChannel,
                guildId: this.guildId,
                metaChannelName: this.metaChannelName,
                settleMs: options.indexLockSettleMs,
                indexLockEnabled: this.indexLockEnabled,
                getTreeSizeBytes: () => this.fs?.getTreeSizeRecursive("/") ?? 0,
                saveToDriveFallback: () => this.saveToDrive(),
                onFallbackLoaded: () => {
                    if (!this.cleanupMode && !this.indexReadOnly) {
                        this.markForUpload();
                    }
                },
            });
        } else if (indexProviderId === "local") {
            this.indexStore = new LocalFileIndexStore(
                options.indexLocalPath ?? path.join(os.tmpdir(), "dicloud", "index.json"),
            );
        } else {
            this.indexStore = new StubIndexStore(indexProviderId);
        }
        this.dfs = new DiFS(this);
        // Probe the snapshot folders now: the caller still has the whole Discord login ahead of
        // it, so this local work (mkdir/statfs per candidate) no longer sits on the boot path.
        // init()/initCleanup() await the same promise where they used to call snapshots.init().
        this.snapshotsReady = this.snapshots.init();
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

    /**
     * Waits until boot may proceed: the client emitted `ready` (all guilds received) **or** our own
     * guild became available with its channels cached — whichever comes first. Waiting for *all*
     * guilds is wasted time when the bot sits in other, slow or unavailable guilds this process
     * never uses; the timeout bounds the wait when neither happens (preload then REST-fetches the
     * channel list, or reports the guild missing).
     */
    public async waitForReady(): Promise<void> {
        // The client may already be ready (fast login, stand-in clients): `once` would then wait forever.
        if (this.discordClient.isReady()) {
            return;
        }
        const targetGuildReady = (): boolean => {
            const guild = this.discordClient.guilds.cache.get(this.guildId);
            return !!guild && (guild.available || guild.channels.cache.size > 0);
        };
        if (targetGuildReady()) {
            return;
        }
        return new Promise((resolve) => {
            let timer: NodeJS.Timeout | undefined;
            const onReady = () => settle();
            const onGuild = (guild: Guild) => {
                if (guild.id === this.guildId && targetGuildReady()) {
                    settle();
                }
            };
            const settle = (): void => {
                if (timer) {
                    clearTimeout(timer);
                }
                this.discordClient.off("ready", onReady);
                this.discordClient.off("guildCreate", onGuild);
                this.discordClient.off("guildAvailable", onGuild);
                resolve();
            };
            this.discordClient.once("ready", onReady);
            this.discordClient.on("guildCreate", onGuild);
            this.discordClient.on("guildAvailable", onGuild);
            timer = setTimeout(settle, this.guildReadyTimeoutMs);
            timer.unref?.();
            // Re-check after attaching: the events may have fired between the checks above and now.
            if (targetGuildReady() || this.discordClient.isReady()) {
                settle();
            }
        });
    }

    public async login(token: string): Promise<void> {
        const startedAt = Date.now();
        await this.discordClient.login(token);
        Log.info("Logged in in " + (Date.now() - startedAt) + " ms");
    }

    public async init() {
        Log.info("Initializing DICloud...");
        await this.waitForReady();
        Log.info("Client authenticated...")
        const forcedStart = this.allowReadIndexRequested;
        if (forcedStart) {
            Log.info("--allow-read-index: if another process holds the index lock, the server starts anyway in forced write mode.");
        }
        await this.preload();
        await this.snapshotsReady;
        // Locate before locking: for the Discord backend the lock claim lives in the metadata
        // message's content, so locating first identifies the message the lease must claim.
        this.indexLocation = await this.indexStore.locateOrCreate();
        // Start downloading the index image now so the transfer overlaps the lease claim (its
        // settle pause included); a refused boot wastes one read-only download and nothing else.
        // The claim edits only the message content, never the attachment being downloaded here.
        const startedLoad = this.indexStore.load(this.indexLocation);
        startedLoad.catch(() => undefined); // awaited below; this only prevents an unhandled rejection if the lease fails first
        this.installIndexLease(await this.indexStore.acquireLease(this.indexLocation, { allowReadIndex: forcedStart }));
        if (this.indexReadOnly) {
            // Read-only index (`--allow-read-index`): load only. No staging area (it would clear
            // the writer process's folder), no deletion ticker, no snapshot rotation races with
            // the writer, and saves are refused by the metadata store. Servers still start and
            // serve reads; writes are refused by DiFS with a read-only error.
            await this.loadIndexFromStore(startedLoad);
            this.auditIndexAfterLoad();
            Log.info("DICloud initialized read-only, files loaded: ", Object.keys(this.fs.toJSON()).length);
            return;
        }
        await this.loadIndexFromStore(startedLoad);
        this.auditIndexAfterLoad();
        this.backupFilesystemImage("boot");
        Log.info("DICloud initialized, files loaded: ", Object.keys(this.fs.toJSON()).length);

        await this.staging.init();
        await this.downloadStaging.init();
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
    private async loadIndexFromStore(startedLoad?: Promise<DirectoryJSON>): Promise<void> {
        const json = await (startedLoad ?? this.indexStore.load(this.indexLocation));
        // Fold the intermediate locator format (bare id + providerId field) into canonical
        // stored-form locators before the image enters the JSON-backed volume; classic images
        // without the field pass through byte-identical.
        const canonical = canonicalizeIndexJson(json, this.provider.defaultProviderId);
        this.fs = this.metadataStore.loadFromJSON(canonical);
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
        await this.snapshotsReady;
        // Cleanup must not run against an index another process is writing (its in-flight
        // chunks would look orphaned) — unless it was asked for read-only inspection.
        this.indexLocation = await this.indexStore.locateOrCreate({ createIfMissing: false });
        if (this.allowReadIndexRequested) {
            Log.info("--allow-read-index with --clean: report-only scan; nothing will be deleted.");
        }
        // As in init(): the index download overlaps the lease claim instead of following it.
        const startedLoad = this.indexStore.load(this.indexLocation);
        startedLoad.catch(() => undefined); // awaited below; prevents an unhandled rejection if the lease fails first
        this.installIndexLease(await this.indexStore.acquireLease(this.indexLocation, { allowReadIndex: this.allowReadIndexRequested }));
        await this.loadIndexFromStore(startedLoad);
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
        const startedAt = Date.now();
        // No REST round trips on the happy path: with the Guilds intent the guild and its channels
        // are already in cache from READY/GUILD_CREATE, which login waited for. (The old
        // `guilds.fetch()` here hit GET /users/@me/guilds and discarded the result — the cache it
        // then checked was populated by the gateway all along — and `guild.channels.fetch()`
        // unconditionally re-downloaded every channel.) A cache miss below falls back to one
        // authoritative REST fetch before anything is created, so duplicates are impossible.
        const guild = this.discordClient.guilds.cache.get(this.guildId);
        if (!guild) {
            printAndExit("Provided guild not found. Is the bot in the guild?");
        }
        this.guild = guild!;
        Log.info("Guild found: " + (this.guild.name ?? this.guild.id));

        const findChannels = () => {
            const channels = guild!.channels.cache.filter(channel => channel.type == ChannelType.GuildText);
            return {
                meta: channels.find(channel => channel.name == this.metaChannelName) as TextChannel | undefined,
                files: channels.find(channel => channel.name == this.filesChannelId) as TextChannel | undefined,
            };
        };
        let { meta: metaChannel, files: filesChannel } = findChannels();

        if (!metaChannel || !filesChannel) {
            Log.info("Channels not in cache, fetching from Discord...");
            await guild!.channels.fetch();
            ({ meta: metaChannel, files: filesChannel } = findChannels());
        }

        if (createMissingChannels) {
            if (!metaChannel) {
                Log.info("Creating channel: " + this.metaChannelName);
                metaChannel = await guild!.channels.create({
                    name: this.metaChannelName,
                    type: ChannelType.GuildText,
                }) as TextChannel;
            }
            if (!filesChannel) {
                Log.info("Creating channel: " + this.filesChannelId);
                filesChannel = await guild!.channels.create({
                    name: this.filesChannelId,
                    type: ChannelType.GuildText,
                }) as TextChannel;
            }
        }

        this.metaChannel = metaChannel as TextChannel;
        this.filesChannel = filesChannel as TextChannel;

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
        Log.info("Preload took " + (Date.now() - startedAt) + " ms");
    }

    

    async getAllMessages(channelId: string): Promise<Message[]> {
        return fetchAllChannelMessages(this.discordClient, channelId);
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
        await this.indexStore.persist(this.indexLocation, json, options);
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

    /** True when the app is idle: no live uploads, no background copies and no open reads/downloads. */
    public isBusy(): boolean {
        return this.staging.hasLiveUploads()
            || this.copies.hasActiveCopies()
            || this.dfs.hasActiveReads;
    }

    /**
     * Handler for the tick interval. This will delete messages from the deletion queue.
     * Queue is used to prevent ratelimiting and blocking the bot from doing other things.
     * Deletions are skipped entirely while real work (upload/copy/download) is active: mass cleanup
     * competes for Discord REST and can starve new chunk uploads (observed as "uploads only start
     * after the deletion queue emptied"). The queue simply resumes on the next idle tick.
     */
    private async tick() {
        if (this.isBusy()) {
            return;
        }
        // The core coordinates provider work; each provider paces its own deletion queue.
        await this.dfs.tick();
        if (this.repairService && !this.cleanupMode && !this.indexReadOnly) {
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
        if (this.cleanupMode || this.indexReadOnly || this.bootFailed) {
            Log.info(
                this.cleanupMode
                    ? "Cleanup mode: metadata is left untouched."
                    : this.indexReadOnly
                        ? "Read-only index mode: metadata is left untouched."
                        : "Failed boot: metadata is left untouched.",
            );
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

