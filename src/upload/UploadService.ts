import path from "path";
import type { IncomingMessage } from "http";
import { Readable, Writable } from "stream";
import { pipeline } from "stream/promises";
import VolumeEx from "../file/VolumeEx.js";
import { createVFile, IChunkInfo, IFile } from "../file/IFile.js";
import BaseProvider, { type IByteRange } from "../provider/BaseProvider.js";
import { flattenChunks } from "../provider/chunkModel.js";
import StagingArea from "../staging/StagingArea.js";
import { IUploadSession, UploadAbortedError, UploadLockedError } from "../staging/types.js";
import Log from "../Log.js";

/**
 * The subset of `DICloudApp` the upload service needs. Declared structurally so this module does not import
 * the app (which imports this module to own one instance of it).
 */
export interface IUploadHost {
    getFs(): VolumeEx;
    getStaging(): StagingArea;
    getProvider(): BaseProvider;
    /** Only the channel id is used (to queue chunk deletions). */
    getFilesChannel(): { id: string };
    shouldEncryptFiles(): boolean;
    markForUpload(): void;
    /** Decrypted read stream of a committed file; used to seed appends (`seed` below). */
    createReadStream(file: IFile, range?: IByteRange): Promise<Readable>;
}

/**
 * Existing content to write before the client's bytes: the first `bytes` plaintext bytes of
 * `file`. This is how append and resume-at-offset are built on top of a plain sequential
 * upload session — the seed and the client body are one continuous plaintext stream, so the
 * encryption records (when enabled) stay continuous across the seam and no record surgery is
 * needed. The seeded bytes are re-uploaded to the provider as part of the new file.
 */
export interface IUploadSeed {
    file: IFile;
    /** Plaintext bytes of `file` to seed (the whole file for append, a prefix for resume-at-offset). */
    bytes: number;
}

/** The upload target already exists as a folder, so no file can be stored there. */
export class UploadTargetDirectoryError extends Error {
    constructor(targetPath: string) {
        super("Target is a directory: " + targetPath);
        this.name = "UploadTargetDirectoryError";
    }
}

export interface IStartUploadArgs {
    /** Virtual file path to publish to, e.g. `/folder/name.bin`. */
    targetPath: string;
    /** Content-Length announced by the client, or null for chunked bodies. */
    declaredSize: number | null;
    /**
     * The HTTP request feeding the body, when there is one. It is watched so a client that goes away
     * mid-upload cancels the session instead of leaving a half-written file behind.
     */
    request?: IncomingMessage;
    /** Transport-neutral disconnect signal (e.g. an FTP data socket closing): aborts the session. */
    signal?: AbortSignal;
    /** Existing plaintext bytes to write before the client's (append / resume-at-offset). */
    seed?: IUploadSeed;
    /**
     * Marks the entry as created by this upload even when it already existed (WebDAV's `mustCreate`
     * mode, where the placeholder was created by `_create` before the upload started).
     */
    entryCreatedHint?: boolean;
    /**
     * Encryption mode of the stored file, overriding the host default. Server-side copies pass the
     * <em>source</em> file's mode so a copy keeps how its source is stored (with its own IV/salt).
     */
    encrypted?: boolean;
    /** Translates an upload error into the error the transport layer should surface. */
    mapError?: (error: Error) => Error;
}

export interface IStartedUpload {
    session: IUploadSession;
    writer: Writable;
    /** True when this upload created the (placeholder) entry, false when it overwrote an existing file. */
    created: boolean;
}

/**
 * Owns the publishing side of every upload, whoever carries the bytes: the WebDAV handler, the web panel
 * and the plain-HTTP (rclone) endpoint all funnel through here, so placeholder creation, commit, rollback
 * and chunk deletion behave identically on every transport.
 *
 * The heavy lifting (network -> disk -> provider) is `StagingArea`'s; this service only decides, around one
 * session, what the virtual file system should show:
 *
 *  - a placeholder entry appears when the upload starts, so concurrent listings/GETs see the path;
 *  - the previous entry (and its chunks) survive untouched until the provider has the complete new file,
 *    which is only then published (`onCommit`);
 *  - a failed, cancelled or superseded upload removes its placeholder and keeps the previous content
 *    (`onRollback`), and any chunks that already reached the provider are queued for deletion.
 */
export default class UploadService {
    /**
     * Called with the virtual path whenever an entry is removed on rollback, so the transport that owns
     * per-path state (the WebDAV handler's locks/properties) can clean up after it.
     */
    public onEntryRemoved?: (filePath: string) => void;

    constructor(private readonly host: IUploadHost) {}

    /**
     * Starts an upload of `targetPath` and returns the writer the request body must be piped into.
     * The writer finishes as soon as the body is fully received (on disk for staged uploads, in the
     * provider for direct ones); the provider flush of a staged upload continues in the background and
     * publishes through the commit hook when it is done.
     */
    public async startUpload(args: IStartUploadArgs): Promise<IStartedUpload> {
        const { targetPath: filePath } = args;
        const fs = this.host.getFs();
        const staging = this.host.getStaging();
        const mapError = args.mapError ?? ((error: Error) => withHttpStatus(error, statusForError(error)));

        // With a seed, the session's declared size is seed + client body: that is what the staging
        // preflight must reserve and what listings should report as the coming size.
        const declaredSize = args.seed && args.declaredSize !== null ? args.seed.bytes + args.declaredSize : args.declaredSize;

        const decision = await staging.canUseStaging(declaredSize, true);
        if (!decision.ok) {
            Log.warn(
                "[UploadService]",
                "Staging is not used for " + filePath + ": " + decision.reason + ". Uploading directly to the provider",
            );
        }

        let created = false;
        try {
            if (fs.pathExists(filePath) && !fs.statSync(filePath).isFile()) {
                throw new UploadTargetDirectoryError(filePath);
            }

            // Writer-lock: a live session owns this path exclusively. A second writer is rejected
            // (the staging area re-checks atomically inside its per-path chain, so this early check
            // only avoids creating a placeholder for a doomed upload).
            if (staging.getLive(filePath)) {
                throw mapError(new UploadLockedError("Path already has a live upload: " + filePath));
            }

            const encrypted = args.encrypted ?? this.host.shouldEncryptFiles();
            let entryCreatedByUpload = args.entryCreatedHint ?? false;
            if (!fs.pathExists(filePath)) {
                // Plain-HTTP clients (the panel, curl) do not MKCOL their way down first: create the
                // parent collections so a PUT to a nested path works in one request.
                fs.mkdirSync(path.posix.dirname(filePath), { recursive: true });
                fs.setFile(filePath, createVFile(path.posix.basename(filePath), 0, encrypted));
                entryCreatedByUpload = true;
                created = true;
                this.host.markForUpload();
            }
            const previous = fs.getFile(filePath);

            const startArgs = {
                targetPath: filePath,
                declaredSize,
                file: createVFile(path.posix.basename(filePath), 0, encrypted),
                mapError,
                hooks: {
                    onCommit: (s: IUploadSession) => this.commitUpload(s, previous),
                    onRollback: (s: IUploadSession) => this.rollbackUpload(s, entryCreatedByUpload),
                    onDiscardChunks: (chunks: IChunkInfo[]) => this.queueChunksForDeletion(chunks),
                },
            };
            let session: IUploadSession;
            try {
                session = await (decision.ok ? staging.startUpload(startArgs) : staging.startDirectUpload(startArgs));
            } catch (err) {
                // Nothing was published: drop the placeholder this request may have created.
                this.rollbackUpload({ targetPath: filePath }, entryCreatedByUpload);
                throw err;
            }

            let writer: Writable;
            try {
                writer = session.createWriter();
            } catch (err) {
                const error = err instanceof Error ? err : new Error(String(err));
                session.abort(error);
                throw mapError(error);
            }
            if (args.request) {
                this.watchRequest(args.request, session, writer);
            }
            if (args.signal) {
                this.watchSignal(args.signal, session, writer);
            }
            if (args.seed && args.seed.bytes > 0) {
                // Client bytes must land strictly after the seeded existing content. The gate queues
                // every client write behind the seed pump and only forwards once the seed is complete;
                // the raw session writer is also what watchRequest/watchSignal observe.
                const seedPromise = this.pumpSeed(args.seed, session, writer);
                writer = new SeedGateWriter(writer, seedPromise);
            }
            writer.on("finish", () => {
                Log.info("[UploadService]", "Body received: " + session.toDebugString());
            });
            writer.on("error", (err) => {
                Log.info("[UploadService]", "Stream error: " + filePath + " | " + err);
            });
            return { session, writer, created };
        } finally {
            // The session now reserves its own remaining bytes (or staging was not used at all): the
            // preflight reservation must not keep the space of this upload twice.
            decision.release?.();
        }
    }

    /**
     * Queues every physical piece of the given logical chunks for deletion, routed to the provider
     * holding it. Legacy chunks without a provider id belong to the provider's default.
     */
    public queueChunksForDeletion(chunks: IChunkInfo[]): void {
        if (chunks.length === 0) {
            return;
        }
        const provider = this.host.getProvider();
        const pieces = flattenChunks(chunks, provider.defaultProviderId);
        if (pieces.length === 0) {
            return;
        }
        provider.addToDeletionQueue(pieces.map((piece) => ({
            channel: this.host.getFilesChannel().id,
            message: piece.id,
            providerId: piece.providerId,
        })));
    }

    /** HTTP status a plain-HTTP client should see for an upload error. */
    public statusForError(error: Error): number {
        return statusForError(error);
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Publishing (session hooks)                                                                */
    /* ----------------------------------------------------------------------------------------- */

    /** The provider has the file: publish it, replacing whatever the path held before. */
    private commitUpload(session: IUploadSession, previous: IFile): void {
        const fs = this.host.getFs();
        const filePath = session.targetPath;
        if (!fs.pathExists(filePath) || !fs.statSync(filePath).isFile()) {
            // Deleted (or turned into a folder) while the upload was running: the data must not come back.
            Log.info("[UploadService]", "Target is gone, discarding uploaded chunks: " + filePath);
            this.queueChunksForDeletion(session.file.chunks);
            return;
        }

        // The chunks of the content being replaced are only deleted now, when the new content is complete.
        // A cancelled or failed overwrite therefore leaves the previous file intact.
        this.queueChunksForDeletion(fs.getFile(filePath).chunks);

        const file = session.file;
        file.name = path.posix.basename(filePath);
        file.created = (previous as IFile).created ?? file.created;
        file.modified = new Date();
        fs.setFile(filePath, file);
        this.host.markForUpload();
        Log.info("[UploadService]", "Committed " + filePath + " (" + file.chunks.length + " chunks, " + file.size + " bytes)");
    }

    /** The upload will never be committed: remove the placeholder, keep the previous content. */
    private rollbackUpload(session: { targetPath: string }, entryCreatedByUpload: boolean): void {
        if (!entryCreatedByUpload) {
            return; // an overwrite never touched the previous entry, so there is nothing to restore
        }
        const filePath = session.targetPath;
        Log.info("[UploadService]", "Removing placeholder entry: " + filePath);
        this.host.getFs().rmSync(filePath, { force: true });
        this.onEntryRemoved?.(filePath);
        this.host.markForUpload();
    }

    /** Pumps the seeded existing content into the session writer; aborts the session on any failure. */
    private pumpSeed(seed: IUploadSeed, session: IUploadSession, writer: Writable): Promise<void> {
        return (async () => {
            const source = await this.host.createReadStream(seed.file, { start: 0, end: seed.bytes - 1 });
            await pipeline(source, writer, { end: false });
        })().catch((err) => {
            const error = err instanceof Error ? err : new Error(String(err));
            Log.info("[UploadService]", "Seed pump failed for " + session.targetPath + ": " + error.message);
            session.abort(error);
            throw error;
        });
    }

    /** Transport-neutral disconnect: an aborted signal cancels the session (e.g. an FTP data socket). */
    private watchSignal(signal: AbortSignal, session: IUploadSession, writer: Writable): void {
        const onAbort = () => session.abort(new UploadAbortedError("Client aborted the transfer: " + session.targetPath));
        if (signal.aborted) {
            onAbort();
            return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        writer.once("close", () => signal.removeEventListener("abort", onAbort));
    }

    /**
     * The transports only pipe the request body into our writer. When the client goes away some of them
     * (webdav-server) neither end nor destroy that writer, so the disconnect is detected here and the
     * upload is cancelled.
     */
    private watchRequest(request: IncomingMessage, session: IUploadSession, writer: Writable): void {
        if (typeof request.once !== "function") {
            return;
        }

        const onAborted = () => session.abort(new UploadAbortedError("Client aborted the request: " + session.targetPath));
        const onError = (err: Error) => session.abort(new UploadAbortedError("Request stream failed: " + err.message));
        const onClose = () => {
            if (!request.complete) {
                session.abort(new UploadAbortedError("Client closed the connection before the body was complete: " + session.targetPath));
            }
        };
        request.once("aborted", onAborted);
        request.once("error", onError);
        request.once("close", onClose);
        writer.once("close", () => {
            request.removeListener("aborted", onAborted);
            request.removeListener("error", onError);
            request.removeListener("close", onClose);
        });
    }
}

/**
 * Forwards client writes to the session writer only after the seed pump has finished, so seeded
 * existing content and client bytes can never interleave. Writes are serialized on a promise chain;
 * backpressure is honored by not calling the write callback until the raw writer accepted the chunk.
 * `final` waits for the chain and the seed, then ends the raw writer and waits for its finish.
 */
class SeedGateWriter extends Writable {
    private chain: Promise<void>;

    constructor(
        private readonly raw: Writable,
        seedPromise: Promise<void>,
    ) {
        super({ autoDestroy: true });
        this.chain = seedPromise.then(() => undefined);
        raw.once("error", (err) => {
            if (!this.destroyed) {
                this.destroy(err);
            }
        });
    }

    override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
        this.chain = this.chain.then(async () => {
            if (this.raw.destroyed) {
                throw new Error("Upload writer closed while seeding");
            }
            if (!this.raw.write(chunk)) {
                await new Promise<void>((resolve, reject) => {
                    const cleanup = () => {
                        this.raw.removeListener("drain", onDrain);
                        this.raw.removeListener("error", onError);
                        this.raw.removeListener("close", onClose);
                    };
                    const onDrain = () => { cleanup(); resolve(); };
                    const onError = (err: Error) => { cleanup(); reject(err); };
                    const onClose = () => { cleanup(); reject(new Error("Upload writer closed before drain")); };
                    this.raw.once("drain", onDrain);
                    this.raw.once("error", onError);
                    this.raw.once("close", onClose);
                });
            }
        });
        this.chain.then(() => callback(), (err) => callback(err instanceof Error ? err : new Error(String(err))));
    }

    override _final(callback: (error?: Error | null) => void): void {
        this.chain.then(async () => {
            if (this.raw.destroyed || this.raw.writableEnded) {
                return;
            }
            const finished = new Promise<void>((resolve, reject) => {
                this.raw.once("finish", resolve);
                this.raw.once("error", reject);
            });
            this.raw.end();
            await finished;
        }).then(() => callback(), (err) => callback(err instanceof Error ? err : new Error(String(err))));
    }

    override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
        this.raw.destroy(error ?? undefined);
        callback(error);
    }
}

/** Annotates an error with the HTTP status plain-HTTP transports should answer with. */
function withHttpStatus(error: Error, status: number): Error {
    (error as Error & { statusCode?: number }).statusCode = status;
    return error;
}

/**
 * Maps an upload failure to the HTTP status that describes it: a full disk is 507, a target deleted
 * mid-upload is 404, one replaced by a newer upload is 409 and a stalled client is 408.
 */
export function statusForError(error: Error): number {
    if (error instanceof UploadLockedError) {
        return 423;
    }
    if (error instanceof UploadTargetDirectoryError) {
        return 409;
    }
    if ((error as NodeJS.ErrnoException).code === "ENOSPC") {
        return 507;
    }
    if (error instanceof UploadAbortedError) {
        if (error.kind === "superseded") {
            return 409;
        }
        if (error.kind === "removed") {
            return 404;
        }
        return 408;
    }
    const statusCode = (error as Error & { statusCode?: number }).statusCode;
    return typeof statusCode === "number" && statusCode >= 400 && statusCode < 600 ? statusCode : 500;
}
