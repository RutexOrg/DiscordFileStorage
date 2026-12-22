import nodeFS from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { createStorageProvider, type StorageProviderConfig } from './provider/ProviderFactory.js';
import { IFile } from './file/IFile.js';
import type { IProviderRuntime } from './runtime/IRuntime.js';
import type { IConfig } from '../bootloader.js';
import VolumeEx from './file/VolumeEx.js';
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
import type { IndexStore } from './fs/IndexStore.js';
import type { DirectoryJSON } from 'memfs/lib/volume.js';
import { Readable, Writable } from 'stream';
import Log from './Log.js';

/** Storage provider configuration (defined with the provider factory; re-exported for callers). */
export type DICloudProviderConfig = StorageProviderConfig;

export type DICloudAppOptions = IConfig;

/**
 * Main class of the DICloud. Most functions are designed to work with webdav.
 */
export default class DICloudApp {
    public static instance: DICloudApp | undefined;

    private provider: BaseProvider;

    private encryptPassword;

    private fs!: VolumeEx;

    private saveToDisk: boolean = false;

    private tickInterval: NodeJS.Timeout | undefined;
    private tickIntervalTime: number = 1000;

    private providerRuntime!: IProviderRuntime;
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
    /** Folder probing for the snapshot store. */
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

    constructor(options: Partial<IConfig>, provider?: IProviderRuntime) {
        if (DICloudApp.instance) {
            throw new Error("DICloud already running");
        }
        DICloudApp.instance = this;

        this.encryptPassword = options.encryptPassword ?? "";
        this.saveToDisk = options.saveToDisk ?? false;

        if (!provider) {
            throw new Error("DICloudApp requires a runtime provider");
        }
        this.providerRuntime = provider;
        this.provider = this.providerRuntime.getProvider(options.storageProviders, {
            encryption: { password: this.encryptPassword },
            chunkSize: options.chunkSize as any,
            encryptionRecordPlainSize: options.encryptionRecordPlainSize,
        });
        this.staging = new StagingArea(options.staging, this.provider);
        this.uploads = new UploadService(this);
        this.downloadStaging = new DownloadStaging();
        this.copies = new CopyService(this);
        this.snapshots = new SnapshotStore(options.snapshots);
        this.metadataStore = new DiFSMetadataStore({
            persist: (json, saveOptions) => this.persistMetadata(json, saveOptions),
            debounceMs: options.saveTimeout ?? 30,
            isReadOnly: () => this.indexReadOnly || this.cleanupMode,
        });
        this.allowReadIndexRequested = options.allowReadIndex ?? false;
        this.indexLockEnabled = options.indexLockEnabled ?? true;
        this.indexStore = this.providerRuntime.createIndexStore({
            indexProvider: options.indexProvider ?? "discord",
            indexLocalPath: options.indexLocalPath,
            guildId: options.guildId,
            metaName: options.metaName,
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
        this.dfs = new DiFS(this);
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

    /**
     * Waits until boot may proceed: the client emitted `ready` (all guilds received) **or** our own
     * waits until ready.
     */
    public async waitForReady(): Promise<void> {
        await this.providerRuntime.waitForReady(this.guildReadyTimeoutMs);
    }

    public async login(token: string): Promise<void> {
        await this.providerRuntime.login(token);
    }

    public async init() {
        Log.info("Initializing DICloud...");
        await this.waitForReady();
        Log.info("Client authenticated...")
        const forcedStart = this.allowReadIndexRequested;
        if (forcedStart) {
            Log.info("--allow-read-index: if another process holds the index lock, the server starts anyway in forced write mode.");
        }
        await this.providerRuntime.preload(true);
        this.tickInterval = setInterval(() => { this.tick(); }, this.tickIntervalTime);
        await this.snapshotsReady;
        // Locate before locking:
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
     * Loads metadata without starting the WebDAV server, the web panel,
     * the upload staging area or the deletion ticker.
     * 
     */
    public async initCleanup() {
        this.cleanupMode = true;
        Log.info("Initializing DICloud for cleanup...");
        await this.waitForReady();
        Log.info("Client authenticated...")
        await this.providerRuntime.preload(false);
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
     * Saves the current filesystem image through the metadata store (serialized, so overlapping
     * saves can never land out of order).
     */
    public saveFiles(saveToDriveOnly: boolean = false, driveSaveForce: boolean = false): Promise<void> {
        Log.info("Saving files...");
        const driveOnly = saveToDriveOnly && (this.saveToDisk || driveSaveForce);
        return this.metadataStore.saveNow({ driveOnly, forceDrive: driveSaveForce });
    }

    /**
     * The metadata store's persist implementation: optional local drive copy, then the configured
     * index store.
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
     * competes for REST and can starve new chunk uploads (observed as "uploads only start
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

    public getRuntime(): any {
        return this.providerRuntime;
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
                if (this.metadataStore.hasPendingSave()) {
                    await this.saveFiles(false, saveToDfive);
                } else {
                    Log.info("No pending metadata changes; skipping provider save during shutdown");
                    // Keep the optional local drive copy fresh even when the provider already has
                    // the latest index; this never touches the provider.
                    if (this.saveToDisk || saveToDfive) {
                        await this.saveFiles(true, true);
                    }
                }
            } catch (err) {
                // The save already wrote its fallback copy to the disk; finish the shutdown anyway.
                Log.error("Metadata was not saved during shutdown", err);
            }
        }
        // A backup of the final filesystem image, whatever the save above did: this is the copy
        // that survives on the real filesystem even when the metadata message could not be updated.
        this.backupFilesystemImage("shutdown");
        await this.indexLease?.release().catch(() => undefined);
        this.indexLease = undefined;
        await this.providerRuntime.destroy();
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

