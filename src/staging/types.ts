import os from "os";
import path from "path";
import type { Readable, Writable } from "stream";
import type { IChunkInfo, IFile } from "../file/IFile.js";
import type { IByteRange } from "../provider/BaseProvider.js";

/**
 * Lifecycle of one upload session.
 *
 *   receiving  -> the client is still sending the body
 *   sealed     -> the client is done, the complete local copy exists (staged sessions only)
 *   committed  -> the provider stores the file, the entry was published
 *   failed     -> the provider upload failed after all retries
 *   aborted    -> cancelled by the client, superseded by a newer upload of the same path, deleted, idle timeout, shutdown
 *
 * Only `committed` publishes the file. Everything else rolls the file system back and deletes any staged
 * bytes right away: every upload is independent of earlier attempts, nothing is resumed.
 */
export type StagedUploadPhase = "receiving" | "sealed" | "committed" | "failed" | "aborted";

export const TERMINAL_PHASES: ReadonlySet<StagedUploadPhase> = new Set(["committed", "failed", "aborted"]);

export interface StagingOptions {
    /** When false, uploads bypass the staging folder and go straight to the provider. */
    enabled: boolean;
    /** Preferred root folder for staged files; still weighed against `fallbackDirectories` by free space. */
    directory: string;
    /**
     * Additional folders considered when picking the staging folder. The largest disk-backed folder with
     * at least 1 GiB free wins; RAM-backed folders are used when no disk folder has that much room. When
     * none of them is writable, uploads go straight to the provider.
     */
    fallbackDirectories: string[];
    /**
     * Ignore the disk-vs-RAM preference and pick the candidate with the most free space, whichever file
     * system it lives on (the `--use-ram-fs` flag).
     */
    useRamFs: boolean;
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
    enabled: true,
    directory: path.join(os.tmpdir(), "dicloud", "staging"),
    fallbackDirectories: [
        path.join(os.homedir(), "dicloud", "staging"),
        "/tmp/dicloud/staging",
        path.join(os.tmpdir(), "dicloud", "staging"),
    ],
    useRamFs: false,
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

/**
 * A second writer tried to start on a path that already has a live upload. The live session is the
 * exclusive writer of its path (the writer-lock): the newcomer is rejected, never queued and never
 * allowed to abort the running upload. Only an explicit cancel (client gone, idle timeout, DELETE
 * of the path, shutdown) ends a session early.
 */
export class UploadLockedError extends Error {
    public readonly code = "UPLOAD_LOCKED";

    constructor(message: string) {
        super(message);
        this.name = "UploadLockedError";
    }
}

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
 * The part of an upload the owner of the file system needs, regardless of whether the body goes through the
 * local staging folder (`StagedUpload`) or straight to the provider (`DirectUpload`).
 */
export interface IUploadSession {
    readonly id: string;
    targetPath: string;
    readonly declaredSize: number | null;
    readonly file: IFile;
    readonly phase: StagedUploadPhase;
    readonly abortReason?: Error;
    readonly createdAt: number;
    readonly settled: Promise<StagedUploadPhase>;
    readonly isTerminal: boolean;
    readonly sealed: boolean;
    readonly finalSize: number | null;
    /** Provider-ready bytes that can be read from the local copy (ciphertext when encrypted). */
    readonly committedBytes: number;
    /** Plaintext bytes received from the client (equals {@link committedBytes} without encryption). */
    readonly receivedBytes: number;
    readonly visibleSize: number | null;
    /** True when `createCompleteReadStream()` can serve the file from a local copy while the provider catches up. */
    readonly hasLocalCopy: boolean;
    hooks?: IUploadHooks;

    abort(reason?: Error): boolean;
    onTerminal(listener: (session: IUploadSession, error?: Error) => void): void;
    waitUntilSealed(): Promise<boolean>;
    createWriter(): Writable;
    /**
     * Only staged sessions have a complete local copy that can be served while the provider catches up.
     * `range` is an inclusive plaintext range; the returned stream then holds exactly that slice.
     */
    createCompleteReadStream?(range?: IByteRange): Promise<Readable>;
    toDebugString(): string;
}

/**
 * Callbacks the owner of an upload (the WebDAV layer) uses to publish or undo it.
 * All of them are invoked synchronously from the session, so there is no window in which a stale upload could
 * publish over a newer one.
 */
export interface IUploadHooks {
    /** The provider now stores the file: publish `session.file` as the new content of `session.targetPath`. */
    onCommit(session: IUploadSession): void;
    /** The upload will never be committed: undo whatever was created for it. The previous content is untouched. */
    onRollback(session: IUploadSession, error: Error): void;
    /** Chunks that reached the provider for an attempt that is being abandoned must be deleted there. */
    onDiscardChunks(chunks: IChunkInfo[]): void;
}
