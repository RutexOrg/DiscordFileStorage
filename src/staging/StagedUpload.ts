import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { Readable, Writable } from "stream";
import { createVFile, IFile } from "../file/IFile.js";
import RangeSet from "./RangeSet.js";
import {
    IUploadHooks,
    IUploadManifest,
    StagedUploadPhase,
    StagingOptions,
    UploadAbortedError,
    isTerminalPhase,
} from "./types.js";
import Log from "../Log.js";

export type TerminalPhase = "committed" | "failed" | "aborted" | "orphaned";

export interface IStagedUploadArgs {
    id?: string;
    targetPath: string;
    declaredSize: number | null;
    file: IFile;
    options: StagingOptions;
    /** Translates a local disk error into the error the client should see. */
    mapError?: (error: Error) => Error;
}

/**
 * One upload on its way from the network to the provider through the local disk.
 *
 * The disk writer (network -> disk) and the provider flusher (disk -> provider) share this object: the writer
 * appends at `committedBytes` and wakes the flusher after every block, the flusher never reads past
 * `committedBytes`. Both directions therefore run in parallel on files of any size while holding at most one
 * block of data in memory each.
 *
 * The session is a strict state machine (see `StagedUploadPhase`): it is created `receiving`, becomes `sealed`
 * when the client is done and ends in exactly one terminal phase. Once terminal, nothing can be written to the
 * staged file and the flusher can no longer commit, which is what protects the file system from being
 * overridden by an upload that was cancelled, superseded or deleted a moment earlier.
 */
export default class StagedUpload {
    public readonly id: string;
    public targetPath: string;
    public readonly declaredSize: number | null;
    public createdAt: number;
    public phase: StagedUploadPhase = "receiving";
    public abortReason?: Error;
    public ranges = new RangeSet();
    public lastAccessAt: number;
    /** Set once the client is done; null while the client is still sending. */
    public finalSize: number | null = null;
    /** The entry the provider flusher fills in (chunks and size). Published by the owner on commit. */
    public file: IFile;
    public hooks?: IUploadHooks;

    public readonly filePath: string;
    public readonly manifestPath: string;

    /** Resolves with the terminal phase as soon as the upload can no longer change. */
    public readonly settled: Promise<StagedUploadPhase>;

    private readonly options: StagingOptions;
    private readonly mapError: (error: Error) => Error;
    private writeHandle?: fs.promises.FileHandle;
    private readonly readerHandles = new Set<fs.promises.FileHandle>();
    private writer?: Writable;
    private writePosition = 0;
    private idleTimer?: NodeJS.Timeout;
    private aborting = false;
    private unreliable = false;
    private released = false;
    private manifestDirty = true;
    /** A write is in flight: its result is not on disk yet, so callers must be able to wait for it. */
    private manifestPending = false;
    /** Serialises the manifest writes: concurrent callers (sweeper, seal, abort) share one temp file. */
    private manifestChain: Promise<void> = Promise.resolve();
    private progressWaiters: Array<() => void> = [];
    private terminalListeners: Array<(session: StagedUpload, error?: Error) => void> = [];
    private stopFlusher?: () => void;
    private settleResolve!: (phase: StagedUploadPhase) => void;

    private constructor(args: IStagedUploadArgs) {
        this.id = args.id ?? randomUUID();
        this.targetPath = args.targetPath;
        this.declaredSize = args.declaredSize;
        this.file = args.file;
        this.options = args.options;
        this.mapError = args.mapError ?? ((error) => error);
        this.createdAt = Date.now();
        this.lastAccessAt = this.createdAt;
        this.filePath = path.join(args.options.directory, this.id + ".part");
        this.manifestPath = path.join(args.options.directory, this.id + ".json");
        this.settled = new Promise((resolve) => {
            this.settleResolve = resolve;
        });
    }

    public static create(args: IStagedUploadArgs): StagedUpload {
        return new StagedUpload(args);
    }

    /**
     * Rebuilds a session from a manifest left on disk by a previous process. Such a session is terminal
     * (`orphaned`): it only exposes the bytes that are known to be on disk, for the search stub and the sweeper.
     */
    public static fromManifest(manifest: IUploadManifest, options: StagingOptions): StagedUpload {
        const session = new StagedUpload({
            id: manifest.id,
            targetPath: manifest.targetPath,
            declaredSize: manifest.declaredSize,
            file: createVFile(path.parse(manifest.targetPath).base, 0, false),
            options,
        });
        session.createdAt = manifest.createdAt;
        session.lastAccessAt = manifest.lastAccessAt;
        session.ranges = RangeSet.fromJSON(manifest.ranges);
        session.writePosition = session.ranges.prefixLength;
        session.finalSize = manifest.sealed ? manifest.finalSize ?? session.writePosition : null;
        session.phase = "orphaned";
        session.settleResolve("orphaned");
        return session;
    }

    /* ----------------------------------------------------------------------------------------- */
    /* State                                                                                     */
    /* ----------------------------------------------------------------------------------------- */

    public get isTerminal(): boolean {
        return isTerminalPhase(this.phase);
    }

    public get sealed(): boolean {
        return this.finalSize !== null;
    }

    /** Bytes the flusher is allowed to read. For a sequential upload this is always a prefix of the file. */
    public get committedBytes(): number {
        return this.writePosition;
    }

    /**
     * Size the file will have once the upload commits, if that is already known. Lets the listing show the
     * real size while the provider is still catching up, so the client never sees an intermediate state.
     */
    public get visibleSize(): number | null {
        if (this.sealed) {
            return this.finalSize;
        }
        if (this.phase === "receiving") {
            return this.declaredSize ?? this.writePosition;
        }
        return null;
    }

    /** True when the staged bytes must not be reused (the local disk failed while writing them). */
    public get dataUnreliable(): boolean {
        return this.unreliable;
    }

    public get hasWriterAttached(): boolean {
        return !!this.writer && !this.writer.destroyed;
    }

    /** Registers the flusher stopper; called once by the owner right after the session was created. */
    public setFlusherStopper(stop: () => void): void {
        this.stopFlusher = stop;
    }

    public onTerminal(listener: (session: StagedUpload, error?: Error) => void): void {
        this.terminalListeners.push(listener);
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Disk                                                                                      */
    /* ----------------------------------------------------------------------------------------- */

    /** Creates the (empty) staged file. The folder must already exist. */
    public async open(): Promise<void> {
        this.writeHandle = await fs.promises.open(this.filePath, "w");
    }

    /** Opens an independent read handle for the flusher, so reads and writes never share a file offset. */
    public async openReader(): Promise<fs.promises.FileHandle> {
        const handle = await fs.promises.open(this.filePath, "r");
        this.readerHandles.add(handle);
        return handle;
    }

    /** Called by the reader once it closed its handle; `release()` closes whatever is left over after an abort. */
    public releaseReader(handle: fs.promises.FileHandle): void {
        this.readerHandles.delete(handle);
    }

    /**
     * A read stream over the complete staged file, used to answer a WebDAV GET while the provider flush is
     * still running. Only valid once the client is done (`sealed`): before that the file is a prefix.
     *
     * The handle is deliberately not one of `readerHandles`: a commit removes the staged file while this
     * stream may still be delivering it, and `release()` closes the flusher's handles. The open descriptor
     * keeps the data readable (on POSIX) until the stream ends or is destroyed.
     */
    public async createCompleteReadStream(): Promise<Readable> {
        if (!this.sealed || this.finalSize === null) {
            throw new Error("Staged file is not complete yet: " + this.targetPath);
        }
        if (this.finalSize === 0) {
            return Readable.from([]);
        }
        const handle = await fs.promises.open(this.filePath, "r");
        const stream = handle.createReadStream({
            start: 0,
            end: this.finalSize - 1,
            autoClose: true,
            highWaterMark: this.options.readBlockSize,
        });
        // `createReadStream()` closes the descriptor on `autoClose`, but the FileHandle itself must also be
        // closed explicitly (Node treats a handle collected without close() as an uncaught exception).
        stream.once("close", () => {
            handle.close().catch(() => undefined);
        });
        return stream;
    }

    /** Every access to the staged file goes through here so the sweeper can apply the "no access" rule. */
    public touch(): void {
        this.lastAccessAt = Date.now();
    }

    /**
     * Closes the local handles without deleting the staged file or its manifest. Used on shutdown: the bytes
     * stay on disk for the TTL (a later process can reuse them), but no descriptor is left for the garbage
     * collector to complain about.
     */
    public async closeHandles(): Promise<void> {
        this.clearIdleTimer();
        const handle = this.writeHandle;
        this.writeHandle = undefined;
        const readers = [...this.readerHandles];
        this.readerHandles.clear();
        await Promise.all([
            handle?.close().catch(() => undefined),
            ...readers.map((reader) => reader.close().catch(() => undefined)),
        ]);
    }

    /** Deletes the staged file and its manifest. Idempotent; safe to call while a reader is still closing. */
    public async release(): Promise<void> {
        this.released = true;
        this.clearIdleTimer();
        const handle = this.writeHandle;
        this.writeHandle = undefined;
        const readers = [...this.readerHandles];
        this.readerHandles.clear();
        await Promise.all([
            handle?.close().catch(() => undefined),
            ...readers.map((reader) => reader.close().catch(() => undefined)),
        ]);
        for (const file of [this.filePath, this.manifestPath, this.manifestPath + ".tmp"]) {
            await fs.promises.rm(file, { force: true }).catch((err) => Log.error("[StagedUpload] Failed to remove " + file, err));
        }
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Network -> disk                                                                           */
    /* ----------------------------------------------------------------------------------------- */

    /**
     * The stream the request body is piped into. It finishes as soon as the last byte reached the disk,
     * long before the provider is done, which is exactly what takes Discord out of the client's request path.
     */
    public createWriter(): Writable {
        if (this.writer) {
            throw new Error("Staged upload already has a writer: " + this.targetPath);
        }
        if (this.phase !== "receiving") {
            throw this.abortReason ?? new UploadAbortedError("Upload is not accepting data: " + this.targetPath);
        }

        const session = this;
        const writer = new Writable({
            autoDestroy: true,
            write: (chunk: Buffer, _encoding, callback) => {
                session.writeChunk(chunk, callback);
            },
            final: (callback) => {
                session.seal();
                callback();
            },
            destroy: (error, callback) => {
                // Destroyed before `final()` ran: the request is gone (closed socket, failed write, our own abort).
                // Make sure it always ends with an error so webdav-server answers the request instead of hanging.
                let reason = error;
                if (session.phase === "receiving") {
                    reason = session.abortReason ?? error ?? new UploadAbortedError("Upload stream destroyed before completion: " + session.targetPath);
                    session.abort(reason);
                }
                callback(reason);
            },
        });
        this.writer = writer;
        return writer;
    }

    private async writeChunk(chunk: Buffer, callback: (error?: Error | null) => void): Promise<void> {
        if (this.isTerminal) {
            callback(this.abortReason ?? new UploadAbortedError("Upload is not accepting data: " + this.targetPath));
            return;
        }
        if (this.phase !== "receiving") {
            callback(new Error("Upload is already sealed: " + this.targetPath));
            return;
        }
        this.armIdleTimer();

        const start = this.writePosition;
        try {
            const handle = this.writeHandle;
            if (!handle) {
                throw new Error("Staged file is not open: " + this.filePath);
            }
            let offset = 0;
            while (offset < chunk.length) {
                const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset, start + offset);
                if (bytesWritten <= 0) {
                    throw new Error("Could not write to the staged file (0 bytes written): " + this.filePath);
                }
                offset += bytesWritten;
            }
            this.writePosition = start + chunk.length;
            this.ranges.add(start, this.writePosition);
            this.manifestDirty = true;
            this.touch();
            this.notifyProgress();
            callback();
        } catch (err) {
            // The local disk failed: nothing in this file can be trusted anymore, so it is dropped right away
            // instead of being kept for the TTL.
            const error = err instanceof Error ? err : new Error(String(err));
            this.abort(error, true);
            callback(this.mapError(error));
        }
    }

    /** The client sent everything: from now on `committedBytes` is final. */
    private seal(): void {
        if (this.phase !== "receiving") {
            return;
        }
        this.phase = "sealed";
        this.finalSize = this.writePosition;
        this.clearIdleTimer();
        this.notifyProgress();
        this.manifestDirty = true;
        this.persistManifestSafe();
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Disk -> provider                                                                          */
    /* ----------------------------------------------------------------------------------------- */

    /** Resolves on the next written block, on seal or on a terminal phase. */
    public waitForProgress(): Promise<void> {
        return new Promise((resolve) => {
            this.progressWaiters.push(resolve);
        });
    }

    /**
     * Resolves true once every byte of the upload is on disk (the client is done), false when the upload
     * ends before that. Lets a reader wait for a complete local copy instead of waiting for the provider.
     */
    public async waitUntilSealed(): Promise<boolean> {
        while (!this.sealed && !this.isTerminal) {
            await this.waitForProgress();
        }
        return this.sealed;
    }

    private notifyProgress(): void {
        const waiters = this.progressWaiters;
        this.progressWaiters = [];
        for (const resolve of waiters) {
            resolve();
        }
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Transitions                                                                               */
    /* ----------------------------------------------------------------------------------------- */

    /**
     * Stops the upload for any reason other than a provider failure (client cancel, superseded by a newer
     * upload of the same path, deleted, idle timeout, shutdown). Idempotent. Returns false when the session
     * was already terminal, i.e. when a commit had already won the race.
     */
    public abort(reason: Error = new UploadAbortedError("Upload aborted: " + this.targetPath), discardData = false): boolean {
        if (this.isTerminal || this.aborting) {
            return false;
        }
        this.aborting = true;
        this.unreliable = this.unreliable || discardData;
        Log.info("[StagedUpload] Aborting upload of " + this.targetPath + " | " + reason.message);

        this.stopFlusher?.();
        this.clearIdleTimer();
        this.finish("aborted", reason);

        // Fail the request that was feeding us, so webdav-server answers instead of hanging.
        const writer = this.writer;
        if (writer && !writer.destroyed) {
            writer.destroy(this.mapError(reason));
        }
        return true;
    }

    /** Terminal transition. Used by `abort()` and by the flusher (`committed` / `failed`). */
    public finish(phase: TerminalPhase, error?: Error): void {
        if (this.isTerminal) {
            return;
        }
        this.phase = phase;
        this.abortReason = error;
        this.clearIdleTimer();
        this.notifyProgress();
        this.settleResolve(phase);
        if (phase !== "committed") {
            // Kept on disk until the TTL expires, so the manifest must tell the next process what is in it.
            this.manifestDirty = true;
            this.persistManifestSafe();
        }
        if (phase === "failed") {
            // The provider gave up while the client may still be sending: fail the request right away instead of
            // at its next write, so it never hangs waiting for a commit that cannot happen. A request that was
            // already answered (the client is done, the writer finished) is left alone: its rollback happens above.
            const writer = this.writer;
            if (writer && !writer.destroyed) {
                writer.destroy(error ?? new Error("Provider upload failed: " + this.targetPath));
            }
        }
        for (const listener of this.terminalListeners) {
            try {
                listener(this, error);
            } catch (err) {
                Log.error("[StagedUpload] Terminal listener failed for " + this.targetPath, err);
            }
        }
    }

    /** Starts (or restarts) the no-data timer of a receiving upload. */
    public armIdleTimer(): void {
        if (this.options.idleTimeoutMs <= 0) {
            return;
        }
        this.clearIdleTimer();
        this.idleTimer = setTimeout(() => {
            this.idleTimer = undefined;
            this.abort(new UploadAbortedError("No data received for " + this.options.idleTimeoutMs + " ms: " + this.targetPath));
        }, this.options.idleTimeoutMs);
        this.idleTimer.unref();
    }

    private clearIdleTimer(): void {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
        }
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Housekeeping                                                                              */
    /* ----------------------------------------------------------------------------------------- */

    /**
     * Writes the manifest if anything changed since the previous write. Safe to call on every sweep and from
     * several places at once: the writes of one session run one after another (they share a temp file).
     * The promise resolves once the manifest on disk describes the session as it is now, so awaiting it is
     * also the way to wait for a write that another caller started.
     */
    public persistManifest(force = false): Promise<void> {
        if (this.released) {
            return Promise.resolve();
        }
        if (!force && !this.manifestDirty && !this.manifestPending) {
            return Promise.resolve();
        }
        const next = this.manifestChain.then(() => this.writeManifest(force, 1));
        this.manifestChain = next.catch(() => undefined);
        return next;
    }

    private async writeManifest(force: boolean, attempt: number): Promise<void> {
        if (this.released) {
            return;
        }
        if (!force && !this.manifestDirty) {
            return; // an earlier write in the chain already stored this very state
        }
        this.manifestDirty = false;
        this.manifestPending = true;
        const manifest: IUploadManifest = {
            version: 1,
            id: this.id,
            targetPath: this.targetPath,
            declaredSize: this.declaredSize,
            createdAt: this.createdAt,
            lastAccessAt: this.lastAccessAt,
            sealed: this.sealed,
            finalSize: this.finalSize,
            ranges: this.ranges.toJSON(),
        };
        // Written to a temp file and renamed, so a crash never leaves a half-written manifest behind.
        const tmpPath = this.manifestPath + ".tmp";
        try {
            await fs.promises.writeFile(tmpPath, JSON.stringify(manifest));
            if (this.released) {
                await fs.promises.rm(tmpPath, { force: true });
                return;
            }
            await fs.promises.rename(tmpPath, this.manifestPath);
        } catch (err) {
            // `release()` ran while this write was in flight and removed the temp file: nothing to persist.
            if (this.released) {
                return;
            }
            this.manifestDirty = true;
            // The temp file vanished while the session is alive (a cleanup mistook it for garbage): try once
            // more, a manifest that is one write behind would misdescribe the partial to the next process.
            if (attempt === 1 && (err as NodeJS.ErrnoException).code === "ENOENT" && !fs.existsSync(tmpPath)) {
                return this.writeManifest(force, 2);
            }
            throw err;
        } finally {
            this.manifestPending = false;
        }
    }

    private persistManifestSafe(): void {
        this.persistManifest(true).catch((err) => Log.error("[StagedUpload] Failed to write manifest for " + this.targetPath, err));
    }

    public toDebugString(): string {
        return this.targetPath + " [" + this.phase + "] committed=" + this.writePosition + " declared=" + (this.declaredSize ?? "?") + " id=" + this.id;
    }
}
