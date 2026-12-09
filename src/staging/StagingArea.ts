import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import BaseProvider from "../provider/BaseProvider.js";
import { IFile } from "../file/IFile.js";
import Log from "../Log.js";
import DirectUpload from "./DirectUpload.js";
import StagedUpload from "./StagedUpload.js";
import UploadFlusher from "./UploadFlusher.js";
import {
    DEFAULT_STAGING_OPTIONS,
    IUploadHooks,
    IUploadSession,
    StagingOptions,
    UploadAbortedError,
} from "./types.js";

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

/** Answer of the preflight check that decides between the staging folder and a direct provider upload. */
export interface IStagingDecision {
    ok: boolean;
    /** Why staging cannot be used; only set when `ok` is false. */
    reason?: string;
    /**
     * Releases the space this decision reserved for the announced file. Call it once the upload is registered
     * (the running session then reserves its remaining bytes) or when the upload is abandoned.
     */
    release?: () => void;
}

/**
 * Owns every upload of this process, the staging folder and the choice between staging and a direct upload.
 *
 *  - one live upload per path: a new upload of a path supersedes (aborts) the previous one, so two uploads can
 *    never override each other or commit in the wrong order;
 *  - every upload starts from scratch. There is no manifest and no resume: whatever an interrupted process
 *    left in the folder is removed at `init()`, and the staged file of every finished upload (committed,
 *    failed or aborted) is deleted immediately;
 *  - staging is used only when it is enabled, its folder is writable and the announced size fits next to the
 *    remaining bytes of the uploads that are already running. Otherwise the upload goes straight to the
 *    provider, so a full or read-only disk never breaks uploads.
 *
 * The class knows nothing about the virtual file system: all effects on it go through `IUploadHooks`, which
 * are invoked synchronously at the moment the upload becomes terminal.
 */
export default class StagingArea {
    private readonly options: StagingOptions;
    /** Effective staging folder after the write test and fallbacks. */
    private directory: string;
    private usable = false;
    /** The upload that currently owns a path. At most one live upload per path. */
    private readonly slots = new Map<string, IUploadSession>();
    /** Every live session known to this process. Finished sessions are removed as soon as their file is gone. */
    private readonly sessions = new Map<string, IUploadSession>();
    /** Removals still in flight, so `stop()` can wait for every staged file to be gone. */
    private readonly pendingRemovals = new Set<Promise<void>>();
    /** Bytes reserved by uploads that passed the preflight but are not registered as a session yet. */
    private pendingDeclaredBytes = 0;
    /** Per-path chains that serialise `startUpload`, so concurrent uploads of one path cannot interleave. */
    private readonly chains = new Map<string, Promise<unknown>>();
    private ready = false;
    private closed = false;

    constructor(options: Partial<StagingOptions> | undefined, private readonly provider: BaseProvider) {
        this.options = { ...DEFAULT_STAGING_OPTIONS, ...(options ?? {}) };
        this.directory = this.options.directory;
    }

    public getOptions(): StagingOptions {
        return this.options;
    }

    /** Effective folder (the configured one, or the first writable fallback). */
    public getDirectory(): string {
        return this.directory;
    }

    /** True when uploads can actually be staged right now. */
    public isAvailable(): boolean {
        return this.ready && this.usable && !this.closed;
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Lifecycle                                                                                 */
    /* ----------------------------------------------------------------------------------------- */

    /**
     * Picks a writable staging folder (the configured one or a standard fallback), removes whatever a previous
     * process left there and starts accepting uploads. When nothing is writable the area stays open but every
     * upload goes directly to the provider.
     */
    public async init(): Promise<void> {
        this.closed = false;
        this.pendingDeclaredBytes = 0;
        this.usable = false;
        if (!this.options.enabled) {
            Log.info("[StagingArea] Upload staging is disabled, uploads will go straight to the provider");
            this.ready = true;
            return;
        }

        const directory = await this.findWritableDirectory();
        if (!directory) {
            Log.error("[StagingArea] No writable staging folder found, uploads will go straight to the provider");
            this.ready = true;
            return;
        }

        this.directory = directory;
        this.options.directory = directory;
        await this.clearDirectory();
        this.usable = true;
        this.ready = true;
        Log.info("[StagingArea] Staging folder: " + this.directory);
    }

    /**
     * Tries the configured folder first, then the standard fallbacks. A folder counts as writable only when
     * the server can create it and write a probe file there, not merely when it exists.
     */
    private async findWritableDirectory(): Promise<string | null> {
        const candidates = uniqueDirectories([this.options.directory, ...this.options.fallbackDirectories]);
        for (const candidate of candidates) {
            try {
                await fs.promises.mkdir(candidate, { recursive: true });
                const probe = path.join(candidate, ".dicloud-write-test-" + process.pid + "-" + randomUUID());
                const handle = await fs.promises.open(probe, "w");
                try {
                    await handle.write("ok");
                } finally {
                    await handle.close();
                    await fs.promises.rm(probe, { force: true });
                }
                if (path.resolve(candidate) !== path.resolve(this.options.directory)) {
                    Log.error("[StagingArea] Configured staging folder is not writable, using fallback: " + candidate);
                }
                return candidate;
            } catch (err) {
                Log.error(
                    "[StagingArea] Staging folder is not writable: " + candidate + " | " + (err instanceof Error ? err.message : String(err)),
                );
            }
        }
        return null;
    }

    private async clearDirectory(): Promise<void> {
        let names: string[];
        try {
            names = await fs.promises.readdir(this.directory);
        } catch (err) {
            Log.error("[StagingArea] Cannot read the staging folder " + this.directory, err);
            return;
        }
        for (const name of names) {
            const filePath = path.join(this.directory, name);
            try {
                await fs.promises.rm(filePath, { recursive: true, force: true });
                Log.info("[StagingArea] Removed leftover staging file at boot: " + name);
            } catch (err) {
                Log.error("[StagingArea] Failed to remove leftover staging file " + filePath, err);
            }
        }
    }

    /**
     * Decides whether an upload with the announced size can use the staging folder. Existing live uploads are
     * taken into account: their remaining expected bytes are reserved out of the free space, so a new upload
     * cannot consume the room they still need. With `reserve`, the announced bytes are held until `release()`
     * is called, which also covers the uploads that pass this check but are not registered yet.
     */
    public async canUseStaging(declaredSize: number | null, reserve = false): Promise<IStagingDecision> {
        if (!this.options.enabled) {
            return { ok: false, reason: "staging is disabled" };
        }
        if (!this.ready || !this.usable || this.closed) {
            return { ok: false, reason: "staging folder is not writable" };
        }
        // Staging is only used when the size is known: without a Content-Length there is nothing to compare
        // the free space against, so the upload goes straight to the provider instead of risking a full disk.
        // An explicit "Content-Length: 0" is a real empty file and is staged like any other.
        if (declaredSize === null) {
            return { ok: false, reason: "the request did not announce its body size" };
        }
        if (declaredSize === 0) {
            return { ok: true };
        }

        const free = await this.freeBytes();
        if (free === null) {
            return { ok: true };
        }
        const reserved = this.reservedBytes();
        const needed = declaredSize + reserved;
        if (free >= needed) {
            return reserve ? { ok: true, ...this.reserveBytes(declaredSize) } : { ok: true };
        }
        return {
            ok: false,
            reason:
                "not enough free space in " + this.directory + ": need " + needed + " bytes (" + declaredSize +
                " for this upload + " + reserved + " reserved by running uploads), have " + free,
        };
    }

    /** Holds `bytes` for an upload that is about to start; the returned `release` gives them back exactly once. */
    private reserveBytes(bytes: number): { release: () => void } {
        this.pendingDeclaredBytes += bytes;
        let released = false;
        return {
            release: () => {
                if (!released) {
                    released = true;
                    this.pendingDeclaredBytes = Math.max(0, this.pendingDeclaredBytes - bytes);
                }
            },
        };
    }

    /** Bytes the running uploads still expect to write, i.e. what the free-space check must leave them. */
    public reservedBytes(): number {
        let reserved = this.pendingDeclaredBytes;
        for (const session of this.live()) {
            // Direct sessions never touch the staging disk, so they do not reserve space there.
            if (!session.hasLocalCopy) {
                continue;
            }
            const expected = session.finalSize ?? session.declaredSize;
            if (expected === null) {
                continue;
            }
            reserved += Math.max(0, expected - session.committedBytes);
        }
        return reserved;
    }

    /** Free bytes available to this process on the staging file system, or null when it cannot be queried. */
    public async freeBytes(): Promise<number | null> {
        try {
            const stats = await fs.promises.statfs(this.directory);
            return Number(stats.bavail) * Number(stats.bsize);
        } catch (err) {
            Log.error("[StagingArea] Cannot read the free space of " + this.directory, err);
            return null;
        }
    }

    /**
     * Aborts every upload that is still receiving (their clients are gone anyway), gives sealed uploads a
     * chance to finish their provider flush, then aborts the rest and deletes every staged file.
     */
    public async stop(graceMs = 0): Promise<void> {
        this.closed = true;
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
        const sessions = [...this.sessions.values()];
        for (const session of sessions) {
            session.abort(reason());
        }
        // `onTerminal` already schedules a removal; awaiting every pending removal here guarantees the folder
        // is empty when shutdown resolves (idempotent, so a second call is harmless).
        await Promise.all(sessions.map((session) => this.forget(session)));
        await Promise.all([...this.pendingRemovals]);
        this.pendingDeclaredBytes = 0;
        this.ready = false;
        this.usable = false;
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
            if (!this.usable) {
                throw new UploadAbortedError("Staging folder is not available");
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
            } catch (err) {
                await this.forget(session);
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

    /**
     * Starts an upload that writes straight to the provider. Used when staging is disabled, its folder is not
     * writable or the file does not fit next to the running uploads.
     */
    public startDirectUpload(args: IStartUploadArgs): Promise<DirectUpload> {
        return this.serialize(args.targetPath, async () => {
            if (!this.ready || this.closed) {
                throw new UploadAbortedError("Staging area is not accepting uploads");
            }
            await this.supersede(args.targetPath);

            const session = new DirectUpload(
                {
                    targetPath: args.targetPath,
                    declaredSize: args.declaredSize,
                    file: args.file,
                    hooks: args.hooks,
                    idleTimeoutMs: this.options.idleTimeoutMs,
                    mapError: args.mapError,
                },
                randomUUID(),
            );
            session.onTerminal((s, error) => this.onTerminal(s, error));

            try {
                await session.open(this.provider);
            } catch (err) {
                await this.forget(session);
                throw args.mapError ? args.mapError(err instanceof Error ? err : new Error(String(err))) : err;
            }

            this.sessions.set(session.id, session);
            this.slots.set(session.targetPath, session);
            session.armIdleTimer();

            Log.info("[StagingArea] Started direct upload " + session.toDebugString());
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
            moved++;
        }
        return moved;
    }

    /** The live (not yet terminal) upload of a path. */
    public getLive(path: string): IUploadSession | undefined {
        const session = this.slots.get(path);
        return session && !session.isTerminal ? session : undefined;
    }

    /** Resolves when the live upload of a path has been committed, has failed or was aborted. */
    public async whenSettled(path: string): Promise<IUploadSession | undefined> {
        const session = this.slots.get(path);
        if (!session) {
            return undefined;
        }
        await session.settled;
        return session;
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Housekeeping                                                                              */
    /* ----------------------------------------------------------------------------------------- */

    private live(): IUploadSession[] {
        return [...this.sessions.values()].filter((session) => !session.isTerminal);
    }

    private onTerminal(session: IUploadSession, error?: Error): void {
        if (this.slots.get(session.targetPath) === session) {
            this.slots.delete(session.targetPath);
        }
        try {
            if (session.phase === "committed") {
                session.hooks?.onCommit(session);
            } else {
                session.hooks?.onRollback(session, error ?? new UploadAbortedError("Upload of " + session.targetPath + " ended unexpectedly"));
            }
        } catch (err) {
            Log.error("[StagingArea] Hook failed for " + session.targetPath, err);
        } finally {
            // Every outcome is final: the staged copy is no longer needed (committed) or never reusable
            // (failed/aborted). There is no resume, so it is deleted right away.
            this.trackRemoval(this.forget(session));
        }
    }

    /** Remembers a removal so `stop()` can wait for it, and forgets it once the file is gone. */
    private trackRemoval(removal: Promise<void>): void {
        this.pendingRemovals.add(removal);
        removal.finally(() => this.pendingRemovals.delete(removal)).catch(() => undefined);
    }

    /** Never rejects; the promise resolves once the staged file is gone (direct uploads have no file). */
    private forget(session: IUploadSession): Promise<void> {
        this.sessions.delete(session.id);
        if (session instanceof StagedUpload) {
            return session.release().catch((err) => Log.error("[StagingArea] Failed to remove staged file of " + session.targetPath, err));
        }
        return Promise.resolve();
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

function uniqueDirectories(directories: string[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const directory of directories) {
        const resolved = path.resolve(directory);
        if (!seen.has(resolved)) {
            seen.add(resolved);
            result.push(resolved);
        }
    }
    return result;
}
