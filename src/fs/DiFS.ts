import path from "path";
import { Readable, type Writable } from "stream";
import VolumeEx from "../file/VolumeEx.js";
import { createVFile, type IFile } from "../file/IFile.js";
import BaseProvider, { sliceByteRange, type IByteRange } from "../provider/BaseProvider.js";
import { chunkRefsOf } from "../provider/chunkModel.js";
import StagingArea from "../staging/StagingArea.js";
import DownloadStaging from "../staging/DownloadStaging.js";
import UploadService, { UploadTargetDirectoryError } from "../upload/UploadService.js";
import CopyService, { CopyError } from "../copy/CopyService.js";
import { UploadAbortedError, UploadLockedError, type IUploadSession } from "../staging/types.js";
import Log from "../Log.js";
import { DiFSError } from "./DiFSError.js";
import type { DiFSOperationContext } from "./DiFSContext.js";
import { baseDiFSPath, isAtOrBelow, normalizeDiFSPath, parentDiFSPath, type DiFSPath } from "./DiFSPath.js";

/**
 * The subset of the application DiFS needs, declared structurally (like UploadService and
 * CopyService do) so this module does not import the app that owns it.
 */
export interface IDiFSHost {
    getFs(): VolumeEx;
    getStaging(): StagingArea;
    getUploads(): UploadService;
    getCopies(): CopyService;
    getProvider(): BaseProvider;
    getDownloadStaging(): DownloadStaging;
    createReadStream(file: IFile, range?: IByteRange): Promise<Readable>;
    markForUpload(): void;
    shouldEncryptFiles(): boolean;
    isIndexReadOnly(): boolean;
}

export interface DiFSStat {
    path: string;
    type: "file" | "directory";
    /** Plaintext size (live uploads report their coming size); tree size for directories. */
    size: number;
    created: number;
    modified: number;
    /** Version token: `upload-<sessionId>` while writing, else the modification time in ms. */
    etag: string;
    live?: IUploadSession;
}

export interface DiFSEntry {
    name: string;
    file: boolean;
    size?: number;
    created?: number;
    modified?: number;
}

export interface DiFSReadHandle {
    stream: Readable;
    /** Full plaintext size of the representation (not the range length). */
    size: number;
    modified: Date;
    etag: string;
    fromStaged: boolean;
    /** Releases the chunk lease; idempotent, also called automatically when the stream ends. */
    close(): void;
}

export type DiFSWriteMode = "overwrite" | "append" | "overwriteAt";

export interface DiFSBeginWriteArgs {
    targetPath: string;
    /** Announced client body size, or null when unknown (chunked / FTP-style streams). */
    declaredSize: number | null;
    mode?: DiFSWriteMode;
    /** For `overwriteAt`: client bytes land at this plaintext offset, replacing the tail. */
    offset?: number;
    request?: import("http").IncomingMessage;
    signal?: AbortSignal;
    encrypted?: boolean;
    entryCreatedHint?: boolean;
    mapError?: (error: Error) => Error;
    context?: DiFSOperationContext;
}

export interface DiFSStartedWrite {
    session: IUploadSession;
    writer: Writable;
    created: boolean;
}

/**
 * DiFS — the protocol-agnostic filesystem core shared by every transport (WebDAV today,
 * HTTP/panel, FTP later). Adapters translate their wire protocol into these calls and map
 * {@link DiFSError} codes back; they never touch the tree, the staging area or the provider
 * directly.
 *
 * Concurrency rules enforced here (single process, synchronous tree mutations between awaits):
 *
 *  - **One live writer per path** (the writer-lock in StagingArea): a second `beginWrite` or a
 *    copy onto the path is rejected with `locked`, atomically inside the session registry.
 *  - **Cancelling a write is always allowed**: DELETE of a path/tree cancels its live sessions
 *    before removing it, MOVE/RENAME retargets them — the operations that would otherwise
 *    resurrect deleted content or lose it under a rename.
 *  - **Reads pick one coherent generation**: a live session is awaited until sealed and then
 *    served from its staged copy (or, for direct uploads, after its commit); if that session
 *    aborts while a reader waits, the reader gets `aborted`/`not-found` instead of a silent
 *    mixture. Committed reads pin their chunks until the stream is done, so deleting the file
 *    mid-download cannot pull bytes away.
 *  - **Overwrite keeps the old content visible** until the new upload commits, on every
 *    transport — including appends and resume-at-offset, which are seeded rewrites.
 */
export default class DiFS {
    /** Open read handles (downloads, ZIP entries, staged-copy reads); kept so deletions can wait. */
    private activeReadHandles = 0;

    constructor(private readonly host: IDiFSHost) {}

    /** True while any read handle returned by `openRead`/`openReadSnapshot` is still open. */
    public get hasActiveReads(): boolean {
        return this.activeReadHandles > 0;
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Paths, guards, classification                                                             */
    /* ----------------------------------------------------------------------------------------- */

    /** Canonicalizes a transport path or throws `invalid`. */
    public resolve(p: string): DiFSPath {
        const normalized = normalizeDiFSPath(p);
        if (!normalized) {
            throw new DiFSError("invalid", "Invalid path: " + p);
        }
        return normalized;
    }

    private guardWrite(context?: DiFSOperationContext): void {
        if (context && context.canWrite === false) {
            throw new DiFSError("read-only", "Index is read-only");
        }
        if (this.host.isIndexReadOnly()) {
            throw new DiFSError("read-only", "Index is read-only (--allow-read-index)");
        }
    }

    public exists(p: string): boolean {
        return this.host.getFs().pathExists(this.resolve(p));
    }

    /** `file` | `directory` | `missing` without throwing. */
    public type(p: string): "file" | "directory" | "missing" {
        const fp = this.resolve(p);
        const fs = this.host.getFs();
        if (!fs.pathExists(fp)) {
            return "missing";
        }
        return fs.statSync(fp).isFile() ? "file" : "directory";
    }

    /** The live upload session owning `p`, if any (the writer-lock holder). */
    public liveSession(p: string): IUploadSession | undefined {
        return this.host.getStaging().getLive(this.resolve(p));
    }

    /** True when a live writer exists at or below `p`. */
    public hasLiveInTree(p: string): boolean {
        return this.host.getStaging().hasLiveInTree(this.resolve(p));
    }

    private assertNoLiveWriter(p: string): void {
        if (this.host.getStaging().getLive(p)) {
            throw DiFSError.locked(p);
        }
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Metadata reads                                                                            */
    /* ----------------------------------------------------------------------------------------- */

    public stat(p: string, options: { directorySize?: boolean } = {}): DiFSStat {
        const fp = this.resolve(p);
        const fs = this.host.getFs();
        if (!fs.pathExists(fp)) {
            throw DiFSError.notFound(fp);
        }
        const st = fs.statSync(fp);
        if (st.isDirectory()) {
            return {
                path: fp,
                type: "directory",
                size: options.directorySize === false ? 0 : fs.getTreeSizeRecursive(fp),
                created: st.birthtimeMs || st.ctimeMs || 0,
                modified: st.mtimeMs || 0,
                etag: "0",
            };
        }
        const file = fs.getFile(fp);
        const live = this.host.getStaging().getLive(fp);
        const modified = live ? live.createdAt : new Date(file.modified).getTime();
        return {
            path: fp,
            type: "file",
            size: live?.visibleSize ?? this.host.getProvider().plaintextSize(file),
            created: new Date(file.created).getTime(),
            modified,
            etag: live ? "upload-" + live.id : String(modified),
            live,
        };
    }

    /** One directory level, with live uploads reporting their coming size (the listing rule). */
    public list(p: string): DiFSEntry[] {
        const fp = this.resolve(p);
        const fs = this.host.getFs();
        if (!fs.pathExists(fp)) {
            throw DiFSError.notFound(fp);
        }
        if (!fs.statSync(fp).isDirectory()) {
            throw new DiFSError("not-directory", "Not a directory: " + fp);
        }
        const staging = this.host.getStaging();
        return fs.getFilesAndFolders(fp).map((entry) => {
            if (entry.file) {
                const full = (fp === "/" ? "" : fp) + "/" + entry.name;
                const live = staging.getLive(full);
                if (live?.visibleSize !== null && live?.visibleSize !== undefined) {
                    return { ...entry, size: live.visibleSize };
                }
            }
            return entry;
        });
    }

    /** Every committed file at/below `p` as `{path, file}` pairs (ZIP and tree snapshots). */
    public listRecursiveFiles(p: string): Array<{ path: string; file: IFile }> {
        const fp = this.resolve(p);
        const fs = this.host.getFs();
        if (!fs.pathExists(fp)) {
            throw DiFSError.notFound(fp);
        }
        if (fs.statSync(fp).isFile()) {
            return [{ path: fp, file: fs.getFile(fp) }];
        }
        return Object.entries(fs.getFilesWithPathRecursive(fp)).map(([path, file]) => ({ path, file }));
    }

    /** All file paths at/below `p` (empty for a file-less directory, `[p]` for a file). */
    public pathsInTree(p: string): string[] {
        const fp = this.resolve(p);
        const fs = this.host.getFs();
        if (!fs.pathExists(fp)) {
            throw DiFSError.notFound(fp);
        }
        return fs.statSync(fp).isFile() ? [fp] : fs.getPathsRecursive(fp);
    }

    /** The committed entry of a file path (throws `not-found` / `is-directory`). */
    public getFileEntry(p: string): IFile {
        const fp = this.resolve(p);
        const fs = this.host.getFs();
        if (!fs.pathExists(fp)) {
            throw DiFSError.notFound(fp);
        }
        if (!fs.statSync(fp).isFile()) {
            throw new DiFSError("is-directory", "Is a directory: " + fp);
        }
        return fs.getFile(fp);
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Namespace mutations                                                                       */
    /* ----------------------------------------------------------------------------------------- */

    public mkdir(p: string, context?: DiFSOperationContext): void {
        this.guardWrite(context);
        const fp = this.resolve(p);
        const fs = this.host.getFs();
        if (fs.pathExists(fp) && !fs.statSync(fp).isDirectory()) {
            throw new DiFSError("exists", "A file exists at: " + fp);
        }
        this.assertNoLiveWriter(fp);
        fs.mkdirSync(fp, { recursive: true });
        this.host.markForUpload();
    }

    /**
     * Creates the empty placeholder entry a WebDAV `_create` (and only it) makes before the PUT
     * body starts. An existing file entry is replaced, exactly as the handler always did —
     * webdav-server only calls this for a must-create target.
     */
    public createPlaceholder(p: string, encrypted?: boolean, context?: DiFSOperationContext): void {
        this.guardWrite(context);
        const fp = this.resolve(p);
        const fs = this.host.getFs();
        if (fs.pathExists(fp) && !fs.statSync(fp).isFile()) {
            throw new DiFSError("is-directory", "Is a directory: " + fp);
        }
        this.assertNoLiveWriter(fp);
        fs.mkdirSync(parentDiFSPath(fp), { recursive: true });
        fs.setFile(fp, createVFile(baseDiFSPath(fp), 0, encrypted ?? this.host.shouldEncryptFiles()));
        this.host.markForUpload();
    }

    /**
     * Deletes a file or a whole tree: chunks are queued for provider deletion (deferred while
     * readers/copies still hold pins on them), the entry disappears immediately, and live
     * uploads in the tree are cancelled so they cannot resurrect it.
     */
    public deleteTree(p: string, options: { recursive?: boolean; context?: DiFSOperationContext } = {}): { deletedFiles: string[] } {
        this.guardWrite(options.context);
        const fp = this.resolve(p);
        if (fp === "/") {
            throw new DiFSError("invalid", "The root folder cannot be deleted");
        }
        const fs = this.host.getFs();
        if (!fs.pathExists(fp)) {
            throw DiFSError.notFound(fp);
        }
        const isDir = fs.statSync(fp).isDirectory();
        if (isDir && options.recursive === false && fs.readdirSync(fp).length > 0) {
            throw new DiFSError("not-empty", "Directory not empty: " + fp);
        }
        const files = isDir ? fs.getPathsRecursive(fp) : [fp];
        for (const file of files) {
            this.host.getUploads().queueChunksForDeletion(fs.getFile(file).chunks);
        }
        fs.rmSync(fp, { recursive: true });
        this.host.markForUpload();
        // Cancelling writes is the one lock-breaking operation: nothing below the deleted tree
        // may commit afterwards.
        this.host.getStaging().abortTree(fp, new UploadAbortedError("Deleted while uploading: " + fp, "removed"));
        return { deletedFiles: files };
    }

    /**
     * Moves a file or a whole tree. An overwritten destination's uploads are cancelled first and
     * its chunks queued; live uploads of the source follow it to the new path (retarget), so a
     * commit lands on the file the user sees.
     */
    public move(from: string, to: string, options: { overwrite?: boolean; context?: DiFSOperationContext } = {}): { overwritten: boolean } {
        this.guardWrite(options.context);
        const src = this.resolve(from);
        const dst = this.resolve(to);
        if (src === "/" || dst === "/") {
            throw new DiFSError("invalid", "The root folder cannot be moved or copied onto");
        }
        if (src === dst) {
            throw new DiFSError("invalid", "Source and destination are the same: " + src);
        }
        const fs = this.host.getFs();
        if (!fs.pathExists(src)) {
            throw DiFSError.notFound(src);
        }
        const sourceIsDir = fs.statSync(src).isDirectory();
        if (sourceIsDir && isAtOrBelow(dst, src)) {
            throw new DiFSError("invalid", "A folder cannot be moved into itself");
        }
        const targetExists = fs.pathExists(dst);
        if (targetExists && !options.overwrite) {
            throw new DiFSError("exists", "Destination already exists: " + dst);
        }

        if (options.overwrite && targetExists) {
            this.host.getStaging().abortTree(dst, new UploadAbortedError("Replaced by a move from " + src, "superseded"));
            const replaced = fs.statSync(dst).isFile() ? [dst] : fs.getPathsRecursive(dst);
            for (const replacedPath of replaced) {
                this.host.getUploads().queueChunksForDeletion(fs.getFile(replacedPath).chunks);
            }
            fs.rmSync(dst, { recursive: true });
        }

        this.host.getStaging().retargetTree(src, dst);
        fs.mkdirSync(parentDiFSPath(dst), { recursive: true });
        fs.renameSync(src, dst);
        this.host.markForUpload();
        return { overwritten: targetExists };
    }

    /** Server-side copy, delegated to CopyService (snapshot + pins + staged background pump). */
    public async copy(from: string, to: string, options: { overwrite?: boolean; depth?: number; context?: DiFSOperationContext } = {}): Promise<{ overwritten: boolean; sessions: IUploadSession[]; settled: Promise<void> }> {
        this.guardWrite(options.context);
        try {
            const started = await this.host.getCopies().startCopy({
                from: this.resolve(from),
                to: this.resolve(to),
                overwrite: options.overwrite ?? false,
                depth: options.depth,
            });
            return { overwritten: started.overwritten, sessions: started.sessions, settled: started.settled };
        } catch (err) {
            if (err instanceof CopyError) {
                const code = err.status === 404 ? "not-found" : err.status === 409 ? "exists" : err.status === 423 ? "locked" : "invalid";
                throw new DiFSError(code, err.message);
            }
            throw err;
        }
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Writes                                                                                      */
    /* ----------------------------------------------------------------------------------------- */

    /**
     * Starts a write session and returns the writer for the body. Modes:
     *  - `overwrite` (default): the previous content stays visible until this session commits;
     *  - `append`: existing content is seeded into the session first, then the client body;
     *  - `overwriteAt`: existing content up to `offset` is seeded, the client body replaces the tail.
     * A path with a live writer is rejected with `locked` — never superseded, never queued.
     */
    public async beginWrite(args: DiFSBeginWriteArgs): Promise<DiFSStartedWrite> {
        this.guardWrite(args.context);
        const fp = this.resolve(args.targetPath);
        const fs = this.host.getFs();
        const type = this.type(fp);
        if (type === "directory") {
            throw new DiFSError("is-directory", "Target is a directory: " + fp);
        }
        this.assertNoLiveWriter(fp);

        const mode = args.mode ?? "overwrite";
        let seed: { file: IFile; bytes: number } | undefined;
        let encrypted = args.encrypted;
        if (mode !== "overwrite" && type === "file") {
            const source = fs.getFile(fp);
            const plainSize = this.host.getProvider().plaintextSize(source);
            let seedBytes: number;
            if (mode === "append") {
                seedBytes = plainSize;
            } else {
                const offset = args.offset ?? plainSize;
                if (!Number.isInteger(offset) || offset < 0 || offset > plainSize) {
                    throw new DiFSError("invalid", "Offset out of range: " + offset);
                }
                seedBytes = offset;
            }
            if (seedBytes > 0) {
                seed = { file: source, bytes: seedBytes };
            }
            encrypted = source.encrypted;
        }

        try {
            const started = await this.host.getUploads().startUpload({
                targetPath: fp,
                declaredSize: args.declaredSize,
                request: args.request,
                signal: args.signal,
                seed,
                entryCreatedHint: args.entryCreatedHint,
                encrypted,
                mapError: args.mapError,
            });
            return { session: started.session, writer: started.writer, created: started.created };
        } catch (err) {
            if (err instanceof UploadLockedError) {
                throw DiFSError.locked(fp);
            }
            if (err instanceof UploadTargetDirectoryError) {
                throw new DiFSError("is-directory", err.message);
            }
            throw err;
        }
    }

    /** Explicitly cancels the live write of a path (the lock-breaking operation). */
    public cancelWrite(p: string, reason?: Error): boolean {
        return this.host.getStaging().abort(this.resolve(p), reason);
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Reads                                                                                       */
    /* ----------------------------------------------------------------------------------------- */

    /**
     * Opens a coherent read of the file at `p`:
     *  - a live upload is awaited until sealed and served from its staged copy (direct uploads
     *    are awaited until settled, then served from the provider);
     *  - if the awaited session aborts/fails, the reader gets `aborted` (or `not-found` when
     *    the rollback removed the entry) instead of a silent older generation;
     *  - a committed file is served from a pinned snapshot: its chunks cannot be physically
     *    deleted until the returned handle closes.
     */
    public async openRead(p: string, options: { range?: IByteRange; context?: DiFSOperationContext } = {}): Promise<DiFSReadHandle> {
        const fp = this.resolve(p);
        const fs = this.host.getFs();
        const staging = this.host.getStaging();

        if (!fs.pathExists(fp)) {
            throw DiFSError.notFound(fp);
        }
        if (!fs.statSync(fp).isFile()) {
            throw new DiFSError("is-directory", "Is a directory: " + fp);
        }

        const live = staging.getLive(fp);
        if (live) {
            const complete = live.sealed || (live.declaredSize !== null && (await live.waitUntilSealed()));
            if (complete && !live.isTerminal && live.hasLocalCopy && live.finalSize !== null && staging.getLive(fp) === live) {
                try {
                    const raw = await live.createCompleteReadStream!();
                    const stream = options.range
                        ? sliceByteRange(raw, options.range.start, options.range.end - options.range.start + 1)
                        : raw;
                    Log.info("[DiFS]", "Serving the staged copy: " + fp);
                    this.activeReadHandles++;
                    let closed = false;
                    return {
                        stream,
                        size: live.finalSize,
                        modified: new Date(live.createdAt),
                        etag: "upload-" + live.id,
                        fromStaged: true,
                        close: () => {
                            if (!closed) {
                                closed = true;
                                this.activeReadHandles--;
                            }
                            stream.destroy();
                        },
                    };
                } catch {
                    // The commit won the race and removed the staged file: fall through to the
                    // provider snapshot below instead of failing the read.
                }
            }
            if (!complete || live.phase === "aborted" || live.phase === "failed") {
                // The generation this reader picked is never going to exist. Waiting for a settle
                // that already happened (direct upload) is handled by the committed path below;
                // an aborted/failed session is reported, not silently replaced by older bytes.
                if (live.phase === "aborted" || live.phase === "failed" || live.isTerminal) {
                    throw this.abortedReadError(fp);
                }
                const settled = await staging.whenSettled(fp);
                if (settled && (settled.phase === "aborted" || settled.phase === "failed")) {
                    throw this.abortedReadError(fp);
                }
            }
        }

        await staging.whenSettled(fp);
        await this.host.getDownloadStaging().whenSettled(fp);

        if (!fs.pathExists(fp)) {
            throw DiFSError.notFound(fp);
        }
        if (!fs.statSync(fp).isFile()) {
            throw new DiFSError("is-directory", "Is a directory: " + fp);
        }
        const file = fs.getFile(fp);
        return this.openReadSnapshot(file, options.range);
    }

    /**
     * Opens a provider read from an already-captured committed entry (ZIP entries, tree
     * snapshots): pins the entry's chunks until the stream is done, so deleting or overwriting
     * the path meanwhile cannot pull bytes away from this reader.
     */
    public async openReadSnapshot(file: IFile, range?: IByteRange): Promise<DiFSReadHandle> {
        const provider = this.host.getProvider();
        const chunkRefs = chunkRefsOf(file, provider.defaultProviderId);
        if (chunkRefs.length > 0) {
            provider.pinChunkMessages(chunkRefs);
        }
        this.activeReadHandles++;
        let released = false;
        const release = () => {
            if (!released) {
                released = true;
                this.activeReadHandles--;
            }
            if (chunkRefs.length > 0) {
                provider.unpinChunkMessages(chunkRefs);
            }
        };
        try {
            const stream = file.size === 0 || file.chunks.length === 0
                ? Readable.from([])
                : await this.host.createReadStream(file, range);
            stream.once("close", release);
            stream.once("end", release);
            stream.once("error", release);
            return {
                stream,
                size: provider.plaintextSize(file),
                modified: new Date(file.modified),
                etag: String(new Date(file.modified).getTime()),
                fromStaged: false,
                close: () => {
                    release();
                    stream.destroy();
                },
            };
        } catch (err) {
            release();
            throw err;
        }
    }

    /**
     * Periodic core tick, driven by the host's timer. The core coordinates *when* providers are
     * asked to work; each provider paces its own deletion queue internally against its rate
     * limits (see `BaseProvider.processDeletionQueue`), so one fast provider never starves or
     * floods another behind a shared interval.
     */
    public async tick(): Promise<void> {
        await this.host.getProvider().processDeletionQueue();
    }

    /** Provider chunks of replaced/abandoned content are queued through here (single place). */
    public queueChunksForDeletion(chunks: IFile["chunks"]): void {
        this.host.getUploads().queueChunksForDeletion(chunks);
    }

    private abortedReadError(fp: string): DiFSError {
        return this.host.getFs().pathExists(fp) ? DiFSError.aborted(fp) : DiFSError.notFound(fp);
    }
}
