import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { Readable, Writable } from "stream";
import { IFile } from "../file/IFile.js";
import { sliceByteRange, type IByteRange, type IStagedCipher } from "../provider/BaseProvider.js";
import {
    IUploadHooks,
    IUploadSession,
    StagedUploadPhase,
    StagingOptions,
    UploadAbortedError,
    isTerminalPhase,
} from "./types.js";
import Log from "../Log.js";

export type TerminalPhase = "committed" | "failed" | "aborted";

export interface IStagedUploadArgs {
    id?: string;
    targetPath: string;
    declaredSize: number | null;
    file: IFile;
    options: StagingOptions;
    /**
     * Byte transform of the staged file. With encryption enabled the writer stores provider-ready ciphertext
     * instead of plaintext, so flushing the file is a pure read and the provider does not encrypt it again.
     */
    cipher?: IStagedCipher;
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
 *
 * Every upload starts from scratch: there is no manifest and no resume of bytes left by an earlier attempt.
 * The owner deletes the staged file as soon as the session becomes terminal, whatever the outcome.
 */
export default class StagedUpload implements IUploadSession {
    public readonly id: string;
    public targetPath: string;
    public readonly declaredSize: number | null;
    public createdAt: number;
    public phase: StagedUploadPhase = "receiving";
    public abortReason?: Error;
    /** Set once the client is done; null while the client is still sending. */
    public finalSize: number | null = null;
    /** The entry the provider flusher fills in (chunks and size). Published by the owner on commit. */
    public file: IFile;
    public hooks?: IUploadHooks;

    public readonly filePath: string;
    /** The complete body is on disk once sealed, so a GET can be served locally while the provider catches up. */
    public readonly hasLocalCopy = true;

    /** Resolves with the terminal phase as soon as the upload can no longer change. */
    public readonly settled: Promise<StagedUploadPhase>;

    private readonly options: StagingOptions;
    private readonly cipher?: IStagedCipher;
    private readonly mapError: (error: Error) => Error;
    private writeHandle?: fs.promises.FileHandle;
    private readonly readerHandles = new Set<fs.promises.FileHandle>();
    private writer?: Writable;
    /** Bytes stored on disk: provider-ready ciphertext when encryption is enabled. */
    private writePosition = 0;
    /** Bytes received from the client: always plaintext (this is what `finalSize` and `visibleSize` mean). */
    private receivedPosition = 0;
    private idleTimer?: NodeJS.Timeout;
    private aborting = false;
    private releasePromise?: Promise<void>;
    private progressWaiters: Array<() => void> = [];
    private terminalListeners: Array<(session: IUploadSession, error?: Error) => void> = [];
    private stopFlusher?: () => void;
    private settleResolve!: (phase: StagedUploadPhase) => void;

    private constructor(args: IStagedUploadArgs) {
        this.id = args.id ?? randomUUID();
        this.targetPath = args.targetPath;
        this.declaredSize = args.declaredSize;
        this.file = args.file;
        this.options = args.options;
        this.cipher = args.cipher;
        this.mapError = args.mapError ?? ((error) => error);
        this.createdAt = Date.now();
        this.filePath = path.join(args.options.directory, this.id + ".part");
        this.settled = new Promise((resolve) => {
            this.settleResolve = resolve;
        });
    }

    public static create(args: IStagedUploadArgs): StagedUpload {
        return new StagedUpload(args);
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

    /** Plaintext bytes received from the client; differs from {@link committedBytes} when encryption adds tags. */
    public get receivedBytes(): number {
        return this.receivedPosition;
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

    public get hasWriterAttached(): boolean {
        return !!this.writer && !this.writer.destroyed;
    }

    /** Registers the flusher stopper; called once by the owner right after the session was created. */
    public setFlusherStopper(stop: () => void): void {
        this.stopFlusher = stop;
    }

    public onTerminal(listener: (session: IUploadSession, error?: Error) => void): void {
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
     * A read stream over the staged file, or over the inclusive plaintext `range` of it, used to answer a
     * GET while the provider flush is still running. Only valid once the client is done (`sealed`): before
     * that the file is a prefix.
     *
     * A range opens the local file at the requested offset instead of reading from the start. For an
     * encrypted file the staged bytes are provider-format records, so the stream opens at the first
     * overlapping record, decrypts from that record boundary and slices inside the record; the prefix
     * before the range is never read or decrypted.
     *
     * When encryption is enabled the file holds ciphertext, so the stream is decrypted on the fly; the
     * client still receives the plaintext it uploaded. The handle is deliberately not one of
     * `readerHandles`: a commit removes the staged file while this stream may still be delivering it, and
     * `release()` closes the flusher's handles. The open descriptor keeps the data readable (on POSIX) until
     * the stream ends or is destroyed.
     */
    public async createCompleteReadStream(range?: IByteRange): Promise<Readable> {
        if (!this.sealed || this.finalSize === null) {
            throw new Error("Staged file is not complete yet: " + this.targetPath);
        }
        if (this.finalSize === 0) {
            return Readable.from([]);
        }

        const start = range ? Math.max(0, range.start) : 0;
        const end = range ? Math.min(range.end, this.finalSize - 1) : this.finalSize - 1;
        if (range && (start > end || end < 0)) {
            return Readable.from([]);
        }
        const length = end - start + 1;

        // Stored offsets on disk: identical to plaintext offsets unless the staged file is encrypted.
        let storedStart = start;
        let storedEnd = end;
        let skip = 0;
        const recordSizes = this.cipher?.recordSizes;
        if (recordSizes) {
            const firstRecord = Math.floor(start / recordSizes.plain);
            const lastRecord = Math.floor(end / recordSizes.plain);
            storedStart = firstRecord * recordSizes.saved;
            storedEnd = Math.min(this.writePosition - 1, (lastRecord + 1) * recordSizes.saved - 1);
            skip = start - firstRecord * recordSizes.plain;
        }

        const handle = await fs.promises.open(this.filePath, "r");
        const stored = handle.createReadStream({
            start: storedStart,
            end: storedEnd,
            autoClose: true,
            highWaterMark: this.options.readBlockSize,
        });
        // `createReadStream()` closes the descriptor on `autoClose`, but the FileHandle itself must also be
        // closed explicitly (Node treats a handle collected without close() as an uncaught exception).
        stored.once("close", () => {
            handle.close().catch(() => undefined);
        });
        const stream = this.cipher ? this.cipher.decrypt(stored) : stored;
        // Encrypted streams are record-aligned (and therefore wider than the requested slice); plaintext
        // streams are already opened on the exact byte range.
        return range && recordSizes ? sliceByteRange(stream, skip, length) : stream;
    }

    /** Deletes the staged file. Idempotent; safe to call while a reader is still closing. */
    public release(): Promise<void> {
        if (!this.releasePromise) {
            this.releasePromise = this.deleteStagedFile();
        }
        return this.releasePromise;
    }

    private async deleteStagedFile(): Promise<void> {
        this.clearIdleTimer();
        const handle = this.writeHandle;
        this.writeHandle = undefined;
        const readers = [...this.readerHandles];
        this.readerHandles.clear();
        await Promise.all([
            handle?.close().catch(() => undefined),
            ...readers.map((reader) => reader.close().catch(() => undefined)),
        ]);
        await fs.promises.rm(this.filePath, { force: true }).catch((err) => Log.error("[StagedUpload] Failed to remove " + this.filePath, err));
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
                session.seal().then(
                    () => callback(),
                    (err) => callback(err instanceof Error ? err : new Error(String(err))),
                );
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

    /** Appends provider-ready bytes to the staged file. */
    private async appendToDisk(pieces: Uint8Array[]): Promise<void> {
        const handle = this.writeHandle;
        if (!handle) {
            throw new Error("Staged file is not open: " + this.filePath);
        }
        for (const piece of pieces) {
            let offset = 0;
            while (offset < piece.length) {
                const { bytesWritten } = await handle.write(piece, offset, piece.length - offset, this.writePosition + offset);
                if (bytesWritten <= 0) {
                    throw new Error("Could not write to the staged file (0 bytes written): " + this.filePath);
                }
                offset += bytesWritten;
            }
            this.writePosition += piece.length;
        }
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

        try {
            // Encryption (when enabled) runs here, on the way to disk: the file always holds exactly the bytes
            // the provider will store, so the flusher only reads it and retries never re-encrypt.
            const pieces = this.cipher?.encryptor ? this.cipher.encryptor.update(chunk) : [chunk];
            await this.appendToDisk(pieces);
            this.receivedPosition += chunk.length;
            this.notifyProgress();
            callback();
        } catch (err) {
            // The local disk failed: nothing in this file can be trusted anymore, so it is dropped right away.
            const error = err instanceof Error ? err : new Error(String(err));
            this.abort(error);
            callback(this.mapError(error));
        }
    }

    /** The client sent everything: finish the last encrypted record, then `committedBytes` is final. */
    private async seal(): Promise<void> {
        if (this.phase !== "receiving") {
            return;
        }
        try {
            if (this.cipher?.encryptor) {
                const tail = this.cipher.encryptor.finish();
                if (tail.length > 0) {
                    await this.appendToDisk(tail);
                }
            }
        } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            this.abort(error);
            throw this.mapError(error);
        }
        if (this.phase !== "receiving") {
            return;
        }
        this.phase = "sealed";
        this.finalSize = this.receivedPosition;
        this.clearIdleTimer();
        this.notifyProgress();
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
    public abort(reason: Error = new UploadAbortedError("Upload aborted: " + this.targetPath)): boolean {
        if (this.isTerminal || this.aborting) {
            return false;
        }
        this.aborting = true;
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

    public toDebugString(): string {
        return this.targetPath + " [" + this.phase + "] received=" + this.receivedPosition + " stored=" + this.writePosition + " declared=" + (this.declaredSize ?? "?") + " id=" + this.id;
    }
}
