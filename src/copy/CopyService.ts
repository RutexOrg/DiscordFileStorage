import fs from "fs";
import path from "path";
import { Readable, Writable } from "stream";
import { pipeline } from "stream/promises";

import VolumeEx from "../file/VolumeEx.js";
import { IFile } from "../file/IFile.js";
import BaseProvider from "../provider/BaseProvider.js";
import { chunkRefsOf } from "../provider/chunkModel.js";
import Log from "../Log.js";
import StagingArea from "../staging/StagingArea.js";
import StagedUpload from "../staging/StagedUpload.js";
import { IUploadSession, UploadAbortedError } from "../staging/types.js";
import UploadService from "../upload/UploadService.js";

/**
 * The subset of `DICloudApp` the copy service needs. Declared structurally so this module does not import
 * the app (which imports this module to own one instance of it), exactly like `UploadService`.
 */
export interface ICopyHost {
    getFs(): VolumeEx;
    getStaging(): StagingArea;
    getUploads(): UploadService;
    getProvider(): BaseProvider;
    markForUpload(): void;
    /** Opens a provider read stream for a committed file (decryption included), like a download does. */
    createReadStream(file: IFile): Promise<Readable>;
}

/** A copy that was refused before anything was started, carrying the HTTP status a panel should answer. */
export class CopyError extends Error {
    constructor(public readonly status: number, message: string) {
        super(message);
        this.name = "CopyError";
    }
}

export interface IStartCopyArgs {
    from: string;
    to: string;
    /** Replace an existing destination. Without it an existing destination is a {@link CopyError} 409. */
    overwrite: boolean;
    /** WebDAV COPY depth: 0 = collection only, 1 = immediate members, anything else (default) = recursive. */
    depth?: number;
}

export interface IStartedCopy {
    overwritten: boolean;
    /** One upload session per copied file, already registered at its destination path. */
    sessions: IUploadSession[];
    /** Resolves once every background pipe has ended (successfully or not). Never rejects. */
    settled: Promise<void>;
}

/** How many source downloads a background copy keeps going at once. */
const COPY_CONCURRENCY = 5;

/**
 * One file of a prepared copy: everything about the source captured <em>synchronously</em> when the copy
 * was requested, before the first `await`. The background pipe works only from this snapshot, so whatever
 * happens to the source afterwards (delete, overwrite, move) cannot change what gets copied.
 */
interface IFileCopyJob {
    src: string;
    dst: string;
    /** The committed source entry as it was when the copy started (already a private copy). */
    snapshot: IFile;
    /** A still-flushing upload of the source, if any: its sealed staged copy is preferred while reading. */
    live?: IUploadSession;
    declaredSize: number | null;
    encrypted: boolean;
    /** Stored-form locators of the physical pieces pinned until the source has been read completely. */
    pinnedRefs: string[];
}

/**
 * Server-side copy behind the WebDAV `COPY` handler and the panel's copy API, built on the upload staging
 * pipeline instead of a blocking provider-to-provider stream:
 *
 *  1. <b>Snapshot (synchronous).</b> The source tree, every source file entry and the chunk ids to protect
 *     are captured before the request is answered. The captured chunks are <em>pinned</em> in the provider,
 *     so deleting or overwriting the source while the copy runs defers the physical chunk deletion until
 *     the copy has read everything — nothing the copy still needs can be deleted underneath it, and the
 *     copy never resurrects a deleted source (it publishes at the destination only).
 *  2. <b>Stage (the request ends here).</b> For every file, an upload session is started at the destination
 *     through {@link UploadService.startUpload}: the destination gets the same placeholder an upload would
 *     create, listings/HEAD report the copied size, and a GET is served from the sealed staged copy as
 *     soon as it exists. The request returns 201/204 immediately — exactly like a staged upload, the user
 *     does not wait for the provider.
 *  3. <b>Pump (background).</b> Each source is streamed into its session writer (a few at a time): from
 *     the sealed staged copy of a still-flushing source upload when there is one, otherwise from the
 *     provider snapshot. The writer finishes as soon as the bytes are on disk (staged) and the existing
 *     upload flusher then commits in the background with the usual commit/rollback rules — a copy that is
 *     deleted at its destination is aborted and rolled back and never comes back, a move of the
 *     destination retargets the session like for uploads, and a failed file copy leaves the previous
 *     destination content untouched.
 *
 * A destination of a different kind than the source (file onto folder or vice versa) and an overwritten
 * folder tree are removed synchronously up front, as before; a file overwritten by a file keeps its old
 * content visible until the copy commits, exactly like an overwriting upload.
 */
export default class CopyService {
    private readonly activePipes = new Set<IUploadSession>();
    private stopped = false;

    constructor(private readonly host: ICopyHost) {}

    /**
     * Prepares and starts a copy. The snapshot phase runs synchronously in the caller's tick; the returned
     * promise resolves once every destination placeholder/session exists — the actual byte copying then
     * continues in the background (`settled` tracks it, for shutdown and tests).
     */
    public async startCopy(args: IStartCopyArgs): Promise<IStartedCopy> {
        const prepared = this.prepare(args);
        const sessions: IUploadSession[] = [];
        try {
            for (const job of prepared.jobs) {
                let writer: Writable;
                let session: IUploadSession;
                try {
                    ({ session, writer } = await this.host.getUploads().startUpload({
                        targetPath: job.dst,
                        declaredSize: job.declaredSize,
                        encrypted: job.encrypted,
                    }));
                } catch (err) {
                    Log.info("[CopyService]", "Failed to start a copy session for " + job.dst, err);
                    this.releasePins(job);
                    continue;
                }
                sessions.push(session);
                prepared.pipes.push({ job, session, writer });
            }
        } finally {
            // The background pump starts with every session in place, so a DELETE of the destination (or
            // an ancestor) aborts all of them and nothing can commit afterwards.
            prepared.settled = this.pump(prepared.pipes);
        }
        return { overwritten: prepared.overwritten, sessions, settled: prepared.settled };
    }

    /** True while at least one background copy pipe is still feeding a destination session. */
    public hasActiveCopies(): boolean {
        return this.activePipes.size > 0;
    }

    /** Aborts every background pipe (used on shutdown; the sessions' rollback removes the placeholders). */
    public async stop(): Promise<void> {
        this.stopped = true;
        for (const session of this.activePipes) {
            session.abort(new UploadAbortedError("Server is shutting down"));
        }
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Snapshot (synchronous)                                                                    */
    /* ----------------------------------------------------------------------------------------- */

    private prepare(args: IStartCopyArgs): {
        overwritten: boolean;
        jobs: IFileCopyJob[];
        pipes: Array<{ job: IFileCopyJob; session: IUploadSession; writer: Writable }>;
        settled: Promise<void>;
    } {
        const fs = this.host.getFs();
        const { from, to } = args;
        if (from === "/" || to === "/") {
            throw new CopyError(400, "The root folder cannot be copied");
        }
        if (from === to) {
            throw new CopyError(400, "Source and destination are the same: " + from);
        }
        if (!fs.existsSync(from)) {
            throw new CopyError(404, "Not found: " + from);
        }
        const sourceIsFile = fs.statSync(from).isFile();
        if (!sourceIsFile && (to === from || to.startsWith(from + "/"))) {
            throw new CopyError(400, "A folder cannot be copied into itself");
        }
        const overwritten = fs.existsSync(to);
        if (overwritten && !args.overwrite) {
            throw new CopyError(409, "Destination already exists: " + to);
        }
        // Writer-lock preflight, before anything is pinned or staged: a live upload at (or below)
        // the destination rejects the whole copy instead of aborting that upload or half-copying.
        if (this.host.getStaging().hasLiveInTree(to)) {
            throw new CopyError(423, "Destination has a live upload: " + to);
        }

        const depth = args.depth ?? -1;
        const jobs: IFileCopyJob[] = [];
        const dirs: string[] = [];

        if (sourceIsFile) {
            jobs.push(this.captureFileJob(from, to));
        } else {
            this.captureTreeJob(from, to, depth, dirs, jobs);
        }

        // Everything above pins the source chunks. From here on only the destination is touched, and it is
        // touched synchronously so the request can be answered with the copy already in place (staged).
        if (overwritten && (sourceIsFile !== fs.statSync(to).isFile() || !sourceIsFile)) {
            // Different kinds (file onto folder or vice versa), or a whole folder tree being replaced:
            // the destination goes away first, as it always did. A file replaced by a file stays until
            // the copy commits (upload semantics), so a failed copy keeps the old content.
            this.deleteDestinationTree(to);
        }
        for (const dir of dirs) {
            fs.mkdirSync(dir, { recursive: true });
        }
        if (sourceIsFile) {
            fs.mkdirSync(path.posix.dirname(to), { recursive: true });
        }
        this.host.markForUpload();

        return { overwritten, jobs, pipes: [], settled: Promise.resolve() };
    }

    /** Captures one source file (entry, live upload, size, encryption) and pins its chunks. */
    private captureFileJob(src: string, dst: string): IFileCopyJob {
        const fs = this.host.getFs();
        const snapshot = fs.getFile(src);
        const live = this.host.getStaging().getLive(src);
        const pinnedRefs = chunkRefsOf(snapshot, this.host.getProvider().defaultProviderId);
        if (pinnedRefs.length > 0) {
            this.host.getProvider().pinChunkMessages(pinnedRefs);
        }
        return {
            src,
            dst,
            snapshot,
            live,
            declaredSize: live?.visibleSize ?? this.host.getProvider().plaintextSize(snapshot),
            encrypted: live?.file.encrypted ?? snapshot.encrypted,
            pinnedRefs,
        };
    }

    private captureTreeJob(srcDir: string, dstDir: string, depth: number, dirs: string[], jobs: IFileCopyJob[]): void {
        const fs = this.host.getFs();
        dirs.push(dstDir);
        if (depth === 0) {
            return;
        }
        const childJobs: IFileCopyJob[] = [];
        for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
            const name = (entry as { name: string | Buffer }).name.toString();
            const childSrc = (srcDir === "/" ? "" : srcDir) + "/" + name;
            const childDst = (dstDir === "/" ? "" : dstDir) + "/" + name;
            if ((entry as { isDirectory(): boolean }).isDirectory()) {
                if (depth === 1) {
                    dirs.push(childDst);
                } else {
                    this.captureTreeJob(childSrc, childDst, depth, dirs, childJobs);
                }
            } else {
                childJobs.push(this.captureFileJob(childSrc, childDst));
            }
        }
        jobs.push(...childJobs);
    }

    /** Removes a destination tree up front (kind mismatch or folder-overwrite), like the old blocking copy. */
    private deleteDestinationTree(to: string): void {
        const fs = this.host.getFs();
        const files = fs.statSync(to).isFile() ? [to] : fs.getPathsRecursive(to);
        for (const file of files) {
            this.host.getUploads().queueChunksForDeletion(fs.getFile(file).chunks);
        }
        fs.rmSync(to, { recursive: true });
        // Uploads still heading for the destination must not resurrect what was just removed.
        this.host.getStaging().abortTree(to, new UploadAbortedError("Replaced by a copy to " + to, "superseded"));
        this.host.markForUpload();
    }

    private releasePins(job: IFileCopyJob): void {
        if (job.pinnedRefs.length > 0) {
            this.host.getProvider().unpinChunkMessages(job.pinnedRefs);
            job.pinnedRefs = [];
        }
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Background pump                                                                           */
    /* ----------------------------------------------------------------------------------------- */

    /** Feeds every job's source into its session writer, a few downloads at a time. Never rejects. */
    private async pump(pipes: Array<{ job: IFileCopyJob; session: IUploadSession; writer: Writable }>): Promise<void> {
        let next = 0;
        const started = new Set<IUploadSession>();
        const workers = Array.from({ length: Math.min(COPY_CONCURRENCY, pipes.length) }, async () => {
            while (!this.stopped && next < pipes.length) {
                const pipe = pipes[next++];
                started.add(pipe.session);
                await this.pumpOne(pipe.job, pipe.session, pipe.writer);
            }
        });
        await Promise.all(workers);
        // Jobs never reached (shutdown while queued): aborting the session rolls its placeholder back.
        for (const pipe of pipes) {
            if (!started.has(pipe.session)) {
                pipe.session.abort(new UploadAbortedError("Copy did not start: " + pipe.job.dst));
                this.releasePins(pipe.job);
            }
        }
    }

    private async pumpOne(job: IFileCopyJob, session: IUploadSession, writer: Writable): Promise<void> {
        this.activePipes.add(session);
        try {
            const source = await this.openSource(job, session);
            await pipeline(source, writer);
            Log.info("[CopyService]", "Copied " + job.src + " -> " + job.dst + " (staged)");
        } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            Log.info("[CopyService]", "Failed to copy " + job.src + " -> " + job.dst + ": " + error.message);
            // The session's rollback undoes the placeholder (or keeps the previous destination content);
            // chunks that already reached the provider are discarded by the upload pipeline itself.
            session.abort(error);
        } finally {
            this.activePipes.delete(session);
            // The source has been read (or will never be): its chunks may be deleted physically now.
            this.releasePins(job);
        }
    }

    /**
     * Opens the source of one job the same way a download does: the sealed staged copy of a still-flushing
     * upload of the source when there is one (its file handle is opened eagerly, so a later abort of that
     * upload cannot take the bytes away), falling back to the pinned provider snapshot taken at copy start.
     */
    private async openSource(job: IFileCopyJob, session: IUploadSession): Promise<Readable> {
        const live = job.live;
        if (live && session.phase !== "committed") {
            if (live.hasLocalCopy && live instanceof StagedUpload) {
                let handle: fs.promises.FileHandle | undefined;
                try {
                    handle = await fs.promises.open(live.filePath, "r");
                } catch {
                    handle = undefined;
                }
                const sealedNow = live.sealed || await live.waitUntilSealed();
                if (sealedNow && handle && live.finalSize !== null) {
                    const end = live.committedBytes;
                    if (end === 0) {
                        await handle.close().catch(() => undefined);
                        return Readable.from([]);
                    }
                    const raw = handle.createReadStream({ start: 0, end: end - 1, autoClose: false });
                    raw.once("close", () => handle!.close().catch(() => undefined));
                    // The staged file holds provider-ready bytes: decrypt like a local GET of the source.
                    return this.host.getProvider().decryptStagedStream(raw, live.file);
                }
                await handle?.close().catch(() => undefined);
                if (live.phase === "committed") {
                    return this.openProviderStream(live.file);
                }
            } else {
                // A direct (unstaged) upload of the source: wait for its provider commit, then read that.
                await live.settled;
                if (live.phase === "committed") {
                    return this.openProviderStream(live.file);
                }
            }
        }
        return this.openProviderStream(job.snapshot);
    }

    private async openProviderStream(file: IFile): Promise<Readable> {
        if (file.size === 0 || file.chunks.length === 0) {
            return Readable.from([]);
        }
        return this.host.createReadStream(file);
    }
}
