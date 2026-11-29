import fs from "fs";
import path from "path";
import BaseProvider from "../provider/BaseProvider.js";
import { IFile } from "../file/IFile.js";
import Log from "../Log.js";
import StagedUpload from "./StagedUpload.js";
import UploadFlusher from "./UploadFlusher.js";
import { DEFAULT_STAGING_OPTIONS, IUploadHooks, IUploadManifest, StagingOptions, UploadAbortedError } from "./types.js";

export interface IStartUploadArgs {
    /** Virtual path the upload will be published to. */
    targetPath: string;
    /** Content-Length announced by the client, when known. */
    declaredSize: number | null;
    /** Fresh entry the provider flusher fills in. */
    file: IFile;
    hooks: IUploadHooks;
    /** Translates a local disk error into the error the client should see. */
    mapError?: (error: Error) => Error;
}

/**
 * Owns every staged upload of this process and the staging folder.
 *
 *  - one live upload per path: a new upload of a path supersedes (aborts) the previous one, so two uploads can
 *    never override each other or commit in the wrong order;
 *  - the staged file of a committed upload is deleted as soon as the provider has the file; every other staged
 *    file (cancelled, failed, superseded, left by a previous process) is deleted once nobody accessed it for
 *    `ttlMs` (2 minutes by default);
 *  - `whenSettled(path)` lets readers wait for a live upload instead of serving half of a file.
 *
 * The class knows nothing about the virtual file system: all effects on it go through `IUploadHooks`, which
 * are invoked synchronously at the moment the upload becomes terminal.
 */
export default class StagingArea {
    private readonly options: StagingOptions;
    /** The upload that currently owns a path. At most one live upload per path. */
    private readonly slots = new Map<string, StagedUpload>();
    /** Every session known to this process, including retained partials waiting for the TTL. */
    private readonly sessions = new Map<string, StagedUpload>();
    /** Per-path chains that serialise `startUpload`, so concurrent uploads of one path cannot interleave. */
    private readonly chains = new Map<string, Promise<unknown>>();
    private sweepTimer?: NodeJS.Timeout;
    private ready = false;
    private closed = false;

    constructor(options: Partial<StagingOptions> | undefined, private readonly provider: BaseProvider) {
        this.options = { ...DEFAULT_STAGING_OPTIONS, ...(options ?? {}) };
    }

    public getOptions(): StagingOptions {
        return this.options;
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Lifecycle                                                                                 */
    /* ----------------------------------------------------------------------------------------- */

    /** Creates the staging folder, adopts whatever a previous process left there and starts the sweeper. */
    public async init(): Promise<void> {
        await fs.promises.mkdir(this.options.directory, { recursive: true });
        await this.adoptLeftovers();
        this.ready = true;
        this.sweepTimer = setInterval(() => {
            this.sweep().catch((err) => Log.error("[StagingArea] Sweep failed", err));
        }, this.options.sweepIntervalMs);
        this.sweepTimer.unref?.();
    }

    /**
     * Files found in the staging folder at boot belong to a process that is gone (or to another instance that
     * is still running and keeps its manifests fresh). They are adopted as read-only partials: usable by the
     * search stub, deleted by the sweeper once the TTL since their last access has passed.
     */
    private async adoptLeftovers(): Promise<void> {
        const now = Date.now();
        let names: string[] = [];
        try {
            names = await fs.promises.readdir(this.options.directory);
        } catch (err) {
            Log.error("[StagingArea] Cannot read the staging folder " + this.options.directory, err);
            return;
        }

        for (const name of names) {
            if (!name.endsWith(".json")) {
                continue;
            }
            const manifestPath = path.join(this.options.directory, name);
            try {
                const manifest = JSON.parse(await fs.promises.readFile(manifestPath, "utf8")) as IUploadManifest;
                if (!manifest || manifest.version !== 1 || typeof manifest.id !== "string" || typeof manifest.targetPath !== "string") {
                    throw new Error("Unexpected manifest format in " + name);
                }
                const session = StagedUpload.fromManifest(manifest, this.options);
                if (!(await fs.promises.stat(session.filePath).catch(() => undefined))) {
                    await fs.promises.rm(manifestPath, { force: true }).catch(() => undefined);
                    continue;
                }
                this.sessions.set(session.id, session);
                Log.info("[StagingArea] Found staged file from a previous process: " + session.toDebugString());
            } catch (err) {
                Log.error("[StagingArea] Removing unreadable staging files for " + name, err);
                await fs.promises.rm(manifestPath, { force: true }).catch(() => undefined);
                await fs.promises.rm(manifestPath.slice(0, -".json".length) + ".part", { force: true }).catch(() => undefined);
            }
        }

        await this.removeStrayFiles(now);
    }

    /**
     * Removes files that belong to nobody: data files without a readable manifest (a process died between
     * creating the file and its manifest, a manifest got lost) and leftover temp files. Only files older
     * than the TTL go, because a young one may belong to a live instance (or to a manifest write of this
     * very process) that is a moment away from finishing.
     */
    private async removeStrayFiles(now: number): Promise<void> {
        let names: string[] = [];
        try {
            names = await fs.promises.readdir(this.options.directory);
        } catch {
            return; // the folder is gone: nothing to clean up, uploads fail with their own error
        }
        for (const name of names) {
            // Data files and manifests that belong to no session (a manifest write in progress belongs to a
            // session that was registered before the write started, so a young file is never touched).
            const extension = /\.(part|json|tmp)$/.exec(name)?.[1];
            if (!extension) {
                continue;
            }
            const id = name.slice(0, -extension.length - 1).replace(/\.json$/, "");
            if (this.sessions.has(id)) {
                continue;
            }
            const filePath = path.join(this.options.directory, name);
            const stats = await fs.promises.stat(filePath).catch(() => undefined);
            if (!stats || now - stats.mtimeMs >= this.options.ttlMs) {
                Log.info("[StagingArea] Removing staging file without an owner: " + name);
                await fs.promises.rm(filePath, { force: true }).catch(() => undefined);
            }
        }
    }

    /**
     * Aborts every upload that is still receiving (their clients are gone anyway), gives sealed uploads a
     * chance to finish their provider flush, then aborts the rest. The staged files of unfinished uploads stay
     * on disk until the TTL expires.
     */
    public async stop(graceMs = 0): Promise<void> {
        this.closed = true;
        if (this.sweepTimer) {
            clearInterval(this.sweepTimer);
            this.sweepTimer = undefined;
        }
        const reason = () => new UploadAbortedError("Server is shutting down");
        for (const session of this.live()) {
            if (session.phase === "receiving") {
                session.abort(reason());
            }
        }
        const sealed = this.live();
        if (graceMs > 0 && sealed.length > 0) {
            await Promise.race([
                Promise.all(sealed.map((session) => session.settled)),
                new Promise((resolve) => setTimeout(resolve, graceMs).unref?.()),
            ]);
        }
        for (const session of this.live()) {
            session.abort(reason());
        }
        await Promise.all([...this.sessions.values()].map((session) => session.persistManifest(true).catch(() => undefined)));
        // Keep the staged bytes for the TTL, but do not leave open descriptors behind: a stopped process
        // holds no uploads anymore, and a collected FileHandle is an error in current Node versions.
        await Promise.all([...this.sessions.values()].map((session) => session.closeHandles().catch(() => undefined)));
        this.ready = false;
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Uploads                                                                                   */
    /* ----------------------------------------------------------------------------------------- */

    /**
     * Starts a staged upload for `targetPath`: supersedes any live upload of that path, creates the staged
     * file and kicks off the provider flusher. The caller gets the session and must immediately attach the
     * request body to `session.createWriter()`.
     */
    public startUpload(args: IStartUploadArgs): Promise<StagedUpload> {
        return this.serialize(args.targetPath, async () => {
            if (!this.ready || this.closed) {
                throw new UploadAbortedError("Staging area is not accepting uploads");
            }
            await this.supersede(args.targetPath);

            const session = StagedUpload.create({
                targetPath: args.targetPath,
                declaredSize: args.declaredSize,
                file: args.file,
                options: this.options,
                mapError: args.mapError,
            });
            session.hooks = args.hooks;
            session.onTerminal((s, error) => this.onTerminal(s, error));

            try {
                await session.open();
                await session.persistManifest(true);
            } catch (err) {
                this.sessions.set(session.id, session);
                this.forget(session);
                throw args.mapError ? args.mapError(err instanceof Error ? err : new Error(String(err))) : err;
            }

            this.sessions.set(session.id, session);
            this.slots.set(session.targetPath, session);

            const flusher = new UploadFlusher(session, this.provider, this.options);
            session.setFlusherStopper(() => flusher.stop());
            session.armIdleTimer();
            flusher.start();

            Log.info("[StagingArea] Started upload " + session.toDebugString());
            return session;
        });
    }

    /** Aborts the live upload of a path, if any. Returns whether something was aborted. */
    public supersede(path: string): boolean {
        const existing = this.slots.get(path);
        if (!existing || existing.isTerminal) {
            this.slots.delete(path);
            return false;
        }
        return existing.abort(new UploadAbortedError("Superseded by a newer upload of " + path, "superseded"));
    }

    public abort(path: string, reason: Error = new UploadAbortedError("Upload of " + path + " was cancelled")): boolean {
        const session = this.slots.get(path);
        return session ? session.abort(reason) : false;
    }

    /** Aborts the live uploads of a path and of everything below it (used by DELETE / MOVE of folders). */
    public abortTree(prefix: string, reason: Error = new UploadAbortedError("Upload below " + prefix + " was cancelled")): number {
        let aborted = 0;
        for (const session of [...this.slots.values()]) {
            if (isBelowOrEqual(session.targetPath, prefix) && session.abort(reason)) {
                aborted++;
            }
        }
        return aborted;
    }

    /**
     * Moves live uploads to a new path (RENAME / MOVE while the upload is still in progress), so the commit
     * lands on the file the user sees. Uploads already living at the destination are superseded.
     */
    public retargetTree(oldPrefix: string, newPrefix: string): number {
        let moved = 0;
        for (const [oldPath, session] of [...this.slots.entries()]) {
            if (!isBelowOrEqual(oldPath, oldPrefix)) {
                continue;
            }
            const newPath = newPrefix + oldPath.slice(normalizePrefix(oldPrefix).length);
            const other = this.slots.get(newPath);
            if (other && other !== session) {
                other.abort(new UploadAbortedError("Replaced by a move to " + newPath, "superseded"));
            }
            this.slots.delete(oldPath);
            session.targetPath = newPath;
            this.slots.set(newPath, session);
            session.persistManifest(true).catch((err) => Log.error("[StagingArea] Failed to update manifest of " + newPath, err));
            moved++;
        }
        return moved;
    }

    /** The live (not yet terminal) upload of a path. */
    public getLive(path: string): StagedUpload | undefined {
        const session = this.slots.get(path);
        return session && !session.isTerminal ? session : undefined;
    }

    /** Resolves when the live upload of a path has been committed, has failed or was aborted. */
    public async whenSettled(path: string): Promise<StagedUpload | undefined> {
        const session = this.slots.get(path);
        if (!session) {
            return undefined;
        }
        await session.settled;
        return session;
    }

    /** Partial uploads kept on disk until the TTL expires (cancelled, failed, superseded, adopted at boot). */
    public getRetained(): StagedUpload[] {
        return [...this.sessions.values()].filter((session) => session.isTerminal && session.phase !== "committed");
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Housekeeping                                                                              */
    /* ----------------------------------------------------------------------------------------- */

    /**
     * Deletes every staged file that nobody accessed for `ttlMs`. Live uploads are never touched; their
     * manifests are refreshed instead, which is how another process can tell them from leftovers.
     * Returns the number of deleted files.
     */
    public async sweep(now: number = Date.now()): Promise<number> {
        let removed = 0;
        const releases: Array<Promise<void>> = [];
        for (const session of [...this.sessions.values()]) {
            if (!session.isTerminal) {
                session.persistManifest(true).catch((err) => Log.error("[StagingArea] Failed to refresh manifest of " + session.targetPath, err));
                continue;
            }
            const idle = now - session.lastAccessAt;
            if (idle >= this.options.ttlMs) {
                Log.info("[StagingArea] Deleting staged file after " + Math.round(idle / 1000) + "s without access: " + session.toDebugString());
                releases.push(this.forget(session));
                removed++;
            }
        }
        await Promise.all(releases); // the files are really gone when sweep() returns
        await this.removeStrayFiles(now);
        return removed;
    }

    private live(): StagedUpload[] {
        return [...this.sessions.values()].filter((session) => !session.isTerminal);
    }

    private onTerminal(session: StagedUpload, error?: Error): void {
        if (this.slots.get(session.targetPath) === session) {
            this.slots.delete(session.targetPath);
        }
        try {
            if (session.phase === "committed") {
                session.hooks?.onCommit(session);
            } else if (session.phase !== "orphaned") {
                session.hooks?.onRollback(session, error ?? new UploadAbortedError("Upload of " + session.targetPath + " ended unexpectedly"));
            }
        } catch (err) {
            Log.error("[StagingArea] Hook failed for " + session.targetPath, err);
        } finally {
            // Committed: the provider has the file, the staged copy is not needed anymore.
            // Local disk failure: the bytes cannot be trusted.
            // Everything else is kept for the TTL so a resumed upload could reuse the known bytes.
            if (session.phase === "committed" || session.dataUnreliable) {
                this.forget(session);
            }
        }
    }

    /** Never rejects; the promise resolves once the staged file and its manifest are gone. */
    private forget(session: StagedUpload): Promise<void> {
        this.sessions.delete(session.id);
        return session.release().catch((err) => Log.error("[StagingArea] Failed to remove staged file of " + session.targetPath, err));
    }

    /** Runs `fn` after every previously queued call for the same path has finished. */
    private serialize<T>(path: string, fn: () => Promise<T>): Promise<T> {
        const previous = this.chains.get(path) ?? Promise.resolve();
        const next = previous.catch(() => undefined).then(fn);
        this.chains.set(path, next);
        next.finally(() => {
            if (this.chains.get(path) === next) {
                this.chains.delete(path);
            }
        }).catch(() => undefined);
        return next;
    }
}

function normalizePrefix(prefix: string): string {
    return prefix.length > 1 && prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
}

/** True when `candidate` is `prefix` itself or lies below it. */
export function isBelowOrEqual(candidate: string, prefix: string): boolean {
    const base = normalizePrefix(prefix);
    return candidate === base || candidate.startsWith(base === "/" ? "/" : base + "/");
}
