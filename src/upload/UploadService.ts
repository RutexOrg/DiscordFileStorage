import path from "path";
import type { IncomingMessage } from "http";
import type { Writable } from "stream";
import VolumeEx from "../file/VolumeEx.js";
import { createVFile, IChunkInfo, IFile } from "../file/IFile.js";
import BaseProvider from "../provider/BaseProvider.js";
import StagingArea from "../staging/StagingArea.js";
import { IUploadSession, UploadAbortedError } from "../staging/types.js";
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
        const { targetPath: filePath, declaredSize } = args;
        const fs = this.host.getFs();
        const staging = this.host.getStaging();
        const mapError = args.mapError ?? ((error: Error) => withHttpStatus(error, statusForError(error)));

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

            // A second upload of the same path supersedes the first one. Its rollback may remove the placeholder
            // entry it created, so the entry is checked again right after.
            await staging.supersede(filePath);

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

    /** Queues provider chunks of content that is being replaced or abandoned for deletion. */
    public queueChunksForDeletion(chunks: IChunkInfo[]): void {
        if (chunks.length === 0) {
            return;
        }
        this.host.getProvider().addToDeletionQueue(chunks.map((chunk) => ({
            channel: this.host.getFilesChannel().id,
            message: chunk.id,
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
