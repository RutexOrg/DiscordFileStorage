import os from "os";
import path from "path";
import type { IChunkInfo } from "../file/IFile.js";
import type StagedUpload from "./StagedUpload.js";

/**
 * Lifecycle of one staged upload.
 *
 *   receiving  -> the client is still sending the body, the disk writer is attached
 *   sealed     -> the client is done, the staged file is complete, the provider flush continues
 *   committed  -> the provider stores the file, the entry was published
 *   failed     -> the provider flush failed after all retries (the staged file is kept until the TTL expires)
 *   aborted    -> cancelled by the client, superseded by a newer upload of the same path, deleted, idle timeout, shutdown
 *   orphaned   -> found on disk at boot, left over by a previous process
 *
 * Only `committed` publishes the file. Everything else rolls the file system back to the previous state.
 */
export type StagedUploadPhase = "receiving" | "sealed" | "committed" | "failed" | "aborted" | "orphaned";

export const TERMINAL_PHASES: ReadonlySet<StagedUploadPhase> = new Set(["committed", "failed", "aborted", "orphaned"]);

/**
 * Sidecar file of a staged upload. It is the only place that knows which bytes of the staged file are valid,
 * so it is what makes "resume instead of re-upload" possible after a cancel or a crash.
 * `ranges` is a sorted list of disjoint half-open intervals: memory and disk usage depend on the number of
 * intervals, not on the file size.
 */
export interface IUploadManifest {
    version: 1;
    id: string;
    targetPath: string;
    declaredSize: number | null;
    createdAt: number;
    lastAccessAt: number;
    sealed: boolean;
    finalSize: number | null;
    ranges: Array<[number, number]>;
}

export interface StagingOptions {
    /** Root folder for staged files. Must have enough free space for the largest concurrent uploads. */
    directory: string;
    /** A staged file that nobody accesses for this long is deleted. */
    ttlMs: number;
    /** How often the sweeper looks for expired staged files and refreshes manifests of live uploads. */
    sweepIntervalMs: number;
    /** A receiving upload that gets no data for this long is cancelled. 0 disables the timeout. */
    idleTimeoutMs: number;
    /** Granularity used by the provider flusher when reading the staged file. Bounds the memory per upload. */
    readBlockSize: number;
    /** How many times the provider flush is retried before the upload is marked as failed. */
    flushRetries: number;
    /** Base delay between flush retries; doubled on every attempt. */
    flushRetryDelayMs: number;
}

export const DEFAULT_STAGING_OPTIONS: StagingOptions = {
    directory: path.join(os.tmpdir(), "dicloud", "staging"),
    ttlMs: 2 * 60 * 1000,
    sweepIntervalMs: 10 * 1000,
    idleTimeoutMs: 2 * 60 * 1000,
    readBlockSize: 1024 * 1024,
    flushRetries: 3,
    flushRetryDelayMs: 1000,
};

/**
 * Raised for every non-error way an upload can stop before being committed
 * (client cancel, superseded by a newer upload, deleted during upload, idle timeout, shutdown).
 * The kind decides which HTTP status a client that is still sending receives.
 */
export type UploadAbortKind =
    | "cancelled" // the client went away, the server is shutting down or the upload ran into the idle timeout
    | "removed" // the target was deleted while the client was sending
    | "superseded"; // the target received a newer upload or was overwritten by another operation

export class UploadAbortedError extends Error {
    public readonly code = "UPLOAD_ABORTED";

    constructor(message: string, public readonly kind: UploadAbortKind = "cancelled") {
        super(message);
        this.name = "UploadAbortedError";
    }
}

export function isTerminalPhase(phase: StagedUploadPhase): boolean {
    return TERMINAL_PHASES.has(phase);
}

/**
 * Callbacks the owner of a staged upload (the WebDAV layer) uses to publish or undo it.
 * All of them are invoked synchronously from the session, so there is no window in which a stale upload could
 * publish over a newer one.
 */
export interface IUploadHooks {
    /** The provider now stores the file: publish `session.file` as the new content of `session.targetPath`. */
    onCommit(session: StagedUpload): void;
    /** The upload will never be committed: undo whatever was created for it. The previous content is untouched. */
    onRollback(session: StagedUpload, error: Error): void;
    /** Chunks that reached the provider for an attempt that is being abandoned must be deleted there. */
    onDiscardChunks(chunks: IChunkInfo[]): void;
}
