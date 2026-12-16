import { Readable, Writable } from "stream";
import { ResourceType, v2, Errors } from "webdav-server";
import { LocalLockManager, LocalPropertyManager } from "webdav-server/lib/index.v2.js";
import type { IncomingMessage, ServerResponse } from "http";
import type { NextFunction, Request, Response } from "express";


import mime from "mime-types";
import path from "path";

import DICloudApp from "../DICloudApp.js";
import DiFS from "../fs/DiFS.js";
import { DiFSError } from "../fs/DiFSError.js";
import { diFSContext } from "../fs/DiFSContext.js";
import Log from "../Log.js";
import { UploadAbortedError, UploadLockedError } from "../staging/types.js";
import { UploadTargetDirectoryError } from "../upload/UploadService.js";
import { parseRangeHeader, sendHttpFile } from "../web/HttpEndpoint.js";


class VirtualDiscordFileSystemSerializer implements v2.FileSystemSerializer {
    uid(): string { return "virtual-discord-file-system@1.0.0"; }
    serialize(fs: v2.FileSystem, callback: v2.ReturnCallback<any>): void { throw new Error("Method not implemented."); }
    unserialize(serializedData: any, callback: v2.ReturnCallback<v2.FileSystem>): void { throw new Error("Method not implemented."); }
}

export default class DiscordWebdavFilesystemHandler extends v2.FileSystem {
    private client: DICloudApp;
    private dfs: DiFS;

    private locks: Map<string, LocalLockManager> = new Map();
    private properties: Map<string, LocalPropertyManager> = new Map();

    constructor(client: DICloudApp) {
        super(new VirtualDiscordFileSystemSerializer());
        this.client = client;
        this.dfs = client.getDiFS();
        // Upload publishing/rollback is shared with the HTTP endpoints (see UploadService); the only
        // WebDAV-local state a rollback must drop is this handler's locks and properties for the path.
        client.getUploads().onEntryRemoved = (filePath) => this.cleanupLocksAndProperties(new v2.Path(filePath));
    }


    protected _lockManager(path: v2.Path, ctx: v2.LockManagerInfo, callback: v2.ReturnCallback<v2.ILockManager>): void {
        return callback(undefined, this.createOrGetLockManager(path));
    }

    protected _propertyManager(path: v2.Path, ctx: v2.PropertyManagerInfo, callback: v2.ReturnCallback<v2.IPropertyManager>): void {
        return callback(undefined, this.getOrCreatePropManager(path));
    }

    private createOrGetLockManager(path: v2.Path): LocalLockManager {
        if (!this.locks.has(path.toString())) {
            this.locks.set(path.toString(), new LocalLockManager());
        }

        return this.locks.get(path.toString())!;
    }

    private getOrCreatePropManager(path: v2.Path): LocalPropertyManager {
        if (!this.properties.has(path.toString())) {
            this.properties.set(path.toString(), new LocalPropertyManager());
        }

        return this.properties.get(path.toString())!;
    }

    private cleanupLocksAndProperties(path: v2.Path) {
        this.locks.delete(path.toString());
        this.properties.delete(path.toString());
    }

    /**
     * Returns the mime type of the file according to the file extension. (Not by the file content)
     * @param filename
     * @returns
     */
    private getMimeType(rPath: string): string {
        return mime.lookup(path.parse(rPath).base) || "application/octet-stream";
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Upload pipeline (network -> disk -> provider)                                             */
    /* ----------------------------------------------------------------------------------------- */

    /**
     * Lock tokens submitted with this request (the `If` and `Lock-Token` headers), each stored both as
     * written and without the `urn:uuid:` prefix. Null when there is no HTTP request (external context):
     * enforcement then does not apply, as only HTTP clients can submit a token at all.
     */
    private submittedLockTokens(ctx: { context: unknown }): Set<string> | null {
        const request = (ctx.context as { request?: IncomingMessage }).request;
        if (!request?.headers) {
            return null;
        }
        const tokens = new Set<string>();
        for (const value of [request.headers.if, request.headers["lock-token"]]) {
            if (!value) {
                continue;
            }
            const text = Array.isArray(value) ? value.join(" ") : value;
            for (const match of text.matchAll(/<([^>]+)>/g)) {
                const token = match[1].trim();
                tokens.add(token);
                tokens.add(token.replace(/^urn:uuid:/i, ""));
            }
        }
        return tokens;
    }

    /**
     * True when a write to `filePath` must be refused because a lock covering it (the resource itself,
     * or an ancestor collection locked with Depth: infinity — Depth: 1 also covers immediate children)
     * has no token among those submitted. webdav-server only evaluates a *submitted* If header, so
     * without this check a writer that submits nothing at all would silently succeed under a lock
     * (RFC 4918 §7.5/§10.4 require 423 Locked unless the token is demonstrated).
     */
    private lockBlock(filePath: string, ctx: { context: unknown }): boolean {
        const tokens = this.submittedLockTokens(ctx);
        if (!tokens) {
            return false;
        }
        let current = filePath;
        let isSelf = true;
        while (true) {
            const manager = this.locks.get(current);
            if (manager) {
                for (const lock of manager.locks) {
                    if (lock.expired()) {
                        continue;
                    }
                    const covers = isSelf || lock.depth === -1
                        || (lock.depth === 1 && path.posix.dirname(filePath) === current);
                    if (!covers) {
                        continue;
                    }
                    if (!tokens.has(lock.uuid) && !tokens.has(lock.uuid.replace(/^urn:uuid:/i, ""))) {
                        return true;
                    }
                }
            }
            if (current === "/") {
                break;
            }
            const parent = path.posix.dirname(current);
            if (parent === current) {
                break;
            }
            current = parent;
            isSelf = false;
        }
        return false;
    }

    /** True when any of `paths` is write-locked for this request. */
    private anyLockBlocked(paths: string[], ctx: { context: unknown }): boolean {
        return paths.some((p) => this.lockBlock(p, ctx));
    }

    /**
     * Lets an upload error surface as the most fitting HTTP status (a full disk is 507, not 500).
     * webdav-server picks the status by the identity of its shared error objects, so an upload cancelled
     * because its target was deleted is reported as 404 and one replaced by a newer upload as 409.
     */
    private mapWriteError(error: Error): Error {
        if (error instanceof UploadLockedError) {
            return Errors.Locked;
        }
        if ((error as NodeJS.ErrnoException).code === "ENOSPC") {
            return Errors.InsufficientStorage;
        }
        if (error instanceof UploadAbortedError) {
            Log.info(".openWriteStream", "Upload cancelled while the client was sending: " + error.message);
            return error.kind === "superseded" ? Errors.ResourceAlreadyExists : Errors.ResourceNotFound;
        }
        return error;
    }

    /* ----------------------------------------------------------------------------------------- */

    protected _size(path: v2.Path, ctx: v2.SizeInfo, callback: v2.ReturnCallback<number>): void {
        // DiFS reports plaintext sizes, with a live upload's coming size while it runs.
        return callback(undefined, this.dfs.stat(path.toString()).size);
    }

    protected _readDir(path: v2.Path, ctx: v2.ReadDirInfo, callback: v2.ReturnCallback<string[] | v2.Path[]>): void {
        Log.info(".readDir", path.toString(), getContext(ctx));

        try {
            return callback(undefined, this.dfs.list(path.toString()).map((entry) => entry.name));
        } catch (err) {
            if (err instanceof DiFSError && (err.code === "not-found" || err.code === "not-directory")) {
                return callback(Errors.ResourceNotFound);
            }
            throw err;
        }
    }

    protected _type(path: v2.Path, ctx: v2.TypeInfo, callback: v2.ReturnCallback<v2.ResourceType>): void {
        const type = this.dfs.type(path.toString());
        if (type === "file") {
            return callback(undefined, ResourceType.File);
        }
        if (type === "directory") {
            return callback(undefined, ResourceType.Directory);
        }
        return callback(undefined, ResourceType.NoResource);
    }

    protected _mimeType(path: v2.Path, ctx: v2.MimeTypeInfo, callback: v2.ReturnCallback<string>): void {
        if (this.dfs.type(path.toString()) === "file") {
            return callback(undefined, this.getMimeType(path.toString()));
        }
        return callback(Errors.NoMimeTypeForAFolder);
    }

    protected _fastExistCheck(ctx: v2.RequestContext, path: v2.Path, callback: (exists: boolean) => void): void {
        return callback(this.dfs.exists(path.toString()));
    }

    _create(path: v2.Path, ctx: v2.CreateInfo, callback: v2.SimpleCallback): void {
        Log.info(".create", path.toString(), getContext(ctx));

        if (this.lockBlock(path.toString(), ctx)) {
            return callback(Errors.Locked);
        }

        try {
            if (ctx.type.isDirectory) {
                this.dfs.mkdir(path.toString(), diFSContext("webdav"));
            }

            if (ctx.type.isFile) {
                this.dfs.createPlaceholder(path.toString(), undefined, diFSContext("webdav"));
            }
        } catch (err) {
            if (err instanceof DiFSError && err.code === "locked") {
                return callback(Errors.Locked);
            }
            return callback(err instanceof Error ? err : new Error(String(err)));
        }

        return callback();
    }


    // called on file download.
    async _openReadStream(path: v2.Path, ctx: v2.OpenReadStreamInfo, callback: v2.ReturnCallback<Readable>): Promise<void> {
        const filePath = path.toString();
        // Log.info(".openReadStream (path, estimatedSize, ctx)", filePath, ctx.estimatedSize, getContext(ctx));

        try {
            const response = (ctx.context as unknown as { response?: ServerResponse }).response;

            // DiFS picks one coherent generation: the sealed staged copy while its upload is still
            // flushing, otherwise the committed file under a chunk lease. webdav-server already put
            // the size `_size` reported into Content-Length, and DiFS's size agrees with it.
            const handle = await this.dfs.openRead(filePath, { context: diFSContext("webdav") });

            if (response?.destroyed) {
                Log.info(".openReadStream", "Client is gone, not opening a stream: " + filePath);
                handle.close();
                return callback(new Error("Client disconnected"));
            }

            // webdav-server pipes the stream into the response but does not destroy it when the
            // client goes away: close the read handle together with the response.
            response?.once("close", () => handle.close());
            return callback(undefined, handle.stream);
        } catch (err) {
            if (err instanceof DiFSError) {
                if (err.code === "not-found" || err.code === "is-directory") {
                    return callback(Errors.ResourceNotFound);
                }
                if (err.code === "aborted") {
                    // The upload this read waited on was cancelled: the generation changed under us.
                    return callback(Errors.ResourceAlreadyExists);
                }
            }
            Log.error(".openReadStream", "Failed to open read stream for " + filePath, err);
            return callback(err instanceof Error ? err : new Error(String(err)));
        }
    }


    /**
     * PUT. The body normally goes through the local staging area: it is written to disk and the request ends as
     * soon as the last byte is there, while the provider upload continues in the background (see src/staging).
     * When staging is disabled, not writable or too small for the announced file, the body goes straight to the
     * provider instead. The file system entry is only touched when the provider has the complete file, so a
     * failed or cancelled upload never leaves a half-written file behind.
     */
    async _openWriteStream(path: v2.Path, ctx: v2.OpenWriteStreamInfo, callback: v2.ReturnCallback<Writable>): Promise<void> {
        const { targetSource, mode } = ctx;
        const filePath = path.toString();
        const declaredSize = getDeclaredSize(ctx);
        Log.info(".openWriteStream", targetSource, declaredSize, mode);

        if (this.lockBlock(filePath, ctx)) {
            return callback(Errors.Locked);
        }

        try {
            const request = (ctx.context as unknown as { request?: IncomingMessage }).request;
            const { writer } = await this.dfs.beginWrite({
                targetPath: filePath,
                declaredSize,
                request,
                // `_create` already made the placeholder for a mustCreate PUT: a failed upload owns it.
                entryCreatedHint: mode === "mustCreate",
                mapError: (error: Error) => this.mapWriteError(error),
                context: diFSContext("webdav"),
            });
            return callback(undefined, writer);
        } catch (err) {
            if (err instanceof DiFSError && err.code === "locked") {
                return callback(Errors.Locked);
            }
            if (err instanceof DiFSError && err.code === "is-directory") {
                return callback(Errors.InvalidOperation);
            }
            if (err instanceof UploadTargetDirectoryError) {
                return callback(Errors.InvalidOperation);
            }
            const error = err instanceof Error ? err : new Error(String(err));
            Log.error(".openWriteStream", "Failed to start upload of " + filePath, error);
            return callback(this.mapWriteError(error));
        }
    }

    async _delete(path: v2.Path, ctx: v2.DeleteInfo, callback: v2.SimpleCallback): Promise<void> {
        Log.info(".delete", path.toString(), getContext(ctx));

        if (path.toString() == "/") {
            return callback(Errors.Forbidden);
        }

        const targetType = this.dfs.type(path.toString());
        const filesToDelete = targetType === "missing" ? [] : this.dfs.pathsInTree(path.toString());

        if (this.anyLockBlocked([path.toString(), ...filesToDelete], ctx)) {
            return callback(Errors.Locked);
        }

        try {
            // DiFS deletes the tree, queues the chunks and cancels any live uploads inside it, so
            // nothing deleted can come back to life.
            this.dfs.deleteTree(path.toString(), { recursive: true, context: diFSContext("webdav") });
        } catch (err) {
            if (err instanceof DiFSError && err.code === "locked") {
                return callback(Errors.Locked);
            }
            return callback(err instanceof Error ? err : new Error(String(err)));
        }

        for (const fileToDelete of filesToDelete) {
            this.cleanupLocksAndProperties(new v2.Path(fileToDelete));
        }
        this.cleanupLocksAndProperties(path);

        return callback();
    }

    // Server-side copy: delegated to CopyService, which snapshots the source, pins its chunks, starts a
    // staged upload session at the destination and pumps the bytes in the background. This request is
    // answered as soon as the copy is staged (the destination already shows the copied size and serves
    // the staged bytes), not when the provider has the copy — the same contract as a staged PUT.
    async _copy(pathFrom: v2.Path, pathTo: v2.Path, ctx: v2.CopyInfo, callback: v2.ReturnCallback<boolean>): Promise<void> {
        const from = pathFrom.toString();
        const to = pathTo.toString();
        Log.info(".copy", from + " | " + to);

        if (this.lockBlock(to, ctx)) {
            return callback(Errors.Locked);
        }

        // COPY Depth (RFC 4918 \u00a710.5.1): 0 copies only the collection itself, 1 also its immediate
        // members (files copied, sub-collections created empty), anything else \u2014 including the default
        // when no Depth header is sent \u2014 copies recursively. webdav-server never forwards the Depth
        // header into CopyInfo (it always arrives as -1), so read the raw header here.
        const rawDepth = (ctx.context as unknown as { request?: IncomingMessage }).request?.headers.depth;
        const depthHeader = rawDepth === undefined ? undefined : String(rawDepth).trim().toLowerCase();
        const depth = depthHeader === "0" ? 0 : depthHeader === "1" ? 1 : depthHeader === undefined ? (ctx.depth ?? -1) : -1;

        try {
            const started = await this.dfs.copy(from, to, { overwrite: ctx.overwrite, depth, context: diFSContext("webdav") });
            // Dead properties follow the copy root, as they did when the copy finished synchronously.
            const oldProps = this.properties.get(from);
            if (oldProps) {
                this.properties.set(to, oldProps);
            }
            this.locks.set(to, new LocalLockManager());
            Log.info(".copy", "Staged: " + from + " -> " + to + " (" + started.sessions.length + " file(s))");
            // The boolean is the library's "destination existed and was overwritten" flag (204 vs 201).
            return callback(undefined, started.overwritten);
        } catch (err) {
            if (err instanceof DiFSError) {
                Log.info(".copy", err.message);
                if (err.code === "locked") {
                    return callback(Errors.Locked);
                }
                if (err.code === "not-found") {
                    return callback(Errors.ResourceNotFound);
                }
                return callback(Errors.Forbidden);
            }
            Log.error(".copy", "Failed to start copy " + from + " -> " + to, err);
            return callback(Errors.InvalidOperation);
        }
    }

    async _move(pathFrom: v2.Path, pathTo: v2.Path, ctx: v2.MoveInfo, callback: v2.ReturnCallback<boolean>): Promise<void> {
        const from = pathFrom.toString();
        const to = pathTo.toString();
        Log.info(".move", from, to, getContext(ctx));

        {
            const srcPaths = this.dfs.type(from) === "directory"
                ? [from, ...this.dfs.pathsInTree(from)]
                : [from];
            if (this.anyLockBlocked([...srcPaths, to], ctx)) {
                return callback(Errors.Locked);
            }
        }

        // DiFS cancels the replaced destination's uploads, retargets the source's live uploads to
        // the new path and queues the replaced content's chunks — the move cannot resurrect either.
        let overwritten = false;
        try {
            ({ overwritten } = this.dfs.move(from, to, { overwrite: ctx.overwrite, context: diFSContext("webdav") }));
        } catch (err) {
            if (err instanceof DiFSError && err.code === "locked") {
                return callback(Errors.Locked);
            }
            return callback(Errors.InvalidOperation);
        }

        this.locks.set(to, new LocalLockManager());
        const oldProps = this.properties.get(from);
        if (oldProps) {
            this.properties.set(to, oldProps);
        }
        this.cleanupLocksAndProperties(pathFrom);

        // The boolean is the library's "destination existed and was overwritten" flag (204 vs 201).
        return callback(undefined, overwritten);
    }

    _rename(pathFrom: v2.Path, newName: string, ctx: v2.RenameInfo, callback: v2.ReturnCallback<boolean>): void {
        Log.info(".rename", pathFrom.toString(), newName, getContext(ctx));

        const oldPath = pathFrom.toString();
        const newPath = pathFrom.parentName() + "/" + newName;

        if (this.lockBlock(oldPath, ctx) || this.lockBlock(newPath, ctx)) {
            return callback(Errors.Locked);
        }

        try {
            // An upload still running for this path keeps going under the new name (DiFS retargets it).
            this.dfs.move(oldPath, newPath, { overwrite: false, context: diFSContext("webdav") });
        } catch (err) {
            if (err instanceof DiFSError && err.code === "not-found") {
                return callback(Errors.ResourceNotFound);
            }
            if (err instanceof DiFSError && err.code === "exists") {
                return callback(Errors.ResourceAlreadyExists);
            }
            if (err instanceof DiFSError && err.code === "locked") {
                return callback(Errors.Locked);
            }
            return callback(err instanceof Error ? err : new Error(String(err)));
        }

        this.locks.set(newPath, new LocalLockManager());
        const oldProps = this.properties.get(oldPath);
        if (oldProps) {
            this.properties.set(newPath, oldProps);
        }
        this.cleanupLocksAndProperties(pathFrom);

        callback(undefined, true);
    }

    protected _lastModifiedDate(path: v2.Path, ctx: v2.LastModifiedDateInfo, callback: v2.ReturnCallback<number>): void {
        if (this.dfs.type(path.toString()) === "directory") {
            return callback(undefined, new Date().getTime());
        }
        // DiFS reports the live upload's start while writing, else the entry's modification time.
        return callback(undefined, this.dfs.stat(path.toString()).modified);
    }

    protected _creationDate(path: v2.Path, ctx: v2.CreationDateInfo, callback: v2.ReturnCallback<number>): void {
        if (this.dfs.type(path.toString()) === "directory") {
            return callback(undefined, new Date().getTime());
        }
        return callback(undefined, this.dfs.stat(path.toString()).created);
    }


    protected _etag(path: v2.Path, ctx: v2.ETagInfo, callback: v2.ReturnCallback<string>): void {
        // While an upload is running the content is about to change: DiFS's per-upload tag forces
        // clients to refetch instead of trusting a cached copy of the previous content.
        return callback(undefined, this.dfs.stat(path.toString()).etag);
    }

}

function getContext(ctx: v2.IContextInfo) {
    return {
        host: ctx.context.headers.host,
        contentLength: ctx.context.headers.contentLength,
        useragent: ctx.context.headers.find("user-agent", "unkown useragent"),
        uri: ctx.context.requested.uri,
    }
}

/**
 * Size the client announced for the request body, or null when it did not announce one (chunked transfer).
 *
 * webdav-server derives `estimatedSize` from `Content-Length` and reports 0 both for an explicit
 * `Content-Length: 0` (an empty file) and for a missing header, so the raw request header is consulted when
 * the context comes from HTTP. A real empty file is therefore distinguishable from an unknown size.
 */
function getDeclaredSize(ctx: v2.OpenWriteStreamInfo): number | null {
    const request = (ctx.context as v2.HTTPRequestContext | undefined)?.request;
    const raw = request?.headers["content-length"];
    if (raw !== undefined) {
        const value = Array.isArray(raw) ? raw[0] : raw;
        const parsed = Number.parseInt(value, 10);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
    }
    // No HTTP request (an external context) or no Content-Length: fall back to what webdav-server estimated.
    return ctx.estimatedSize > 0 ? ctx.estimatedSize : null;
}

/* ----------------------------------------------------------------------------------------- */
/* Preconditions middleware (mounted in front of the WebDAV endpoint)                        */
/* ----------------------------------------------------------------------------------------- */

/**
 * Express middleware registered for the WebDAV mount *before* webdav-server's own handler. It covers
 * the parts of HTTP that webdav-server does not implement itself:
 *
 *  - conditional GET/HEAD evaluation (RFC 9110 §13): `If-Match` and `If-Unmodified-Since` failures
 *    answer 412, matching `If-None-Match` / `If-Modified-Since` answers 304 — the library never sends
 *    an ETag and ignores these headers, so clients cannot revalidate against it at all as shipped;
 *  - unsatisfiable ranges answer 416 with the complete length in `Content-Range` (RFC 9110 §14.2
 *    says the server SHOULD send 416; the library clamps instead and returns an empty 206);
 *  - a non-matching `If-Range` drops the Range header so the full representation is served (§13.1.5);
 *  - a satisfiable single-range GET is answered here, by range: the provider then fetches only the
 *    chunks overlapping the range, instead of the whole file being sliced by the library (multi-range
 *    requests still go to the library);
 *  - `OPTIONS` answers with an `Allow` list per resource kind: webdav-server omits MKCOL for existing
 *    collections, although creating members sits behind that very method.
 *
 * Everything else (missing paths, collections, non-GET/HEAD methods) is passed through untouched.
 * The ETag it sets is the same value `_etag` reports to PROPFIND: the modification time in ms, or
 * `upload-<id>` while an upload of the file is in flight.
 */
export function createWebDavPreconditionsMiddleware(app: DICloudApp) {
    return (req: Request, res: Response, next: NextFunction): void => {
        const filePath = decodeMountRemainder(req.path);
        if (!filePath) {
            next();
            return;
        }
        const dfs = app.getDiFS();

        if (req.method === "OPTIONS") {
            const kind = dfs.type(filePath) === "missing" ? "missing"
                : dfs.type(filePath) === "directory" ? "dir" : "file";
            const allow = kind === "file"
                ? "OPTIONS, GET, HEAD, PUT, DELETE, COPY, MOVE, PROPFIND, PROPPATCH, LOCK, UNLOCK"
                : kind === "dir"
                    ? "OPTIONS, MKCOL, DELETE, COPY, MOVE, PROPFIND, PROPPATCH, LOCK, UNLOCK"
                    : "OPTIONS, MKCOL, PUT, LOCK, PROPFIND";
            res.setHeader("Allow", allow);
            res.setHeader("DAV", "1, 2");
            res.setHeader("Content-Length", "0");
            res.status(200).end();
            return;
        }

        if (req.method !== "GET" && req.method !== "HEAD") {
            next();
            return;
        }
        if (dfs.type(filePath) !== "file") {
            next();
            return;
        }

        const stat = dfs.stat(filePath);
        const etagHeader = `"${stat.etag}"`;
        const modifiedSec = Math.floor(stat.modified / 1000);
        const size = stat.size;
        res.setHeader("ETag", etagHeader);

        const headers = req.headers;
        // Evaluation order per RFC 9110 §13.2.2 (the If-Range/Range pair is handled below).
        const ifMatch = headers["if-match"];
        if (ifMatch !== undefined) {
            if (!etagListMatches(String(ifMatch), etagHeader, true)) {
                res.status(412).end();
                return;
            }
        } else {
            const since = parseHttpDateSeconds(headers["if-unmodified-since"]);
            if (since !== null && modifiedSec > since) {
                res.status(412).end();
                return;
            }
        }

        const ifNoneMatch = headers["if-none-match"];
        if (ifNoneMatch !== undefined) {
            if (etagListMatches(String(ifNoneMatch), etagHeader, false)) {
                res.status(304).end();
                return;
            }
        } else {
            const since = parseHttpDateSeconds(headers["if-modified-since"]);
            if (since !== null && modifiedSec <= since) {
                res.status(304).end();
                return;
            }
        }

        const range = headers.range;
        if (typeof range === "string" && range.trim() !== "") {
            const ifRange = headers["if-range"];
            if (ifRange !== undefined && !ifRangeMatches(String(ifRange), etagHeader, modifiedSec)) {
                // The validator does not match: ignore the Range header entirely (full representation).
                delete req.headers.range;
            } else if (rangeIsUnsatisfiable(range, size)) {
                res.setHeader("Content-Range", `bytes */${size}`);
                res.status(416).end();
                return;
            }
        }

        if (req.method === "GET" && typeof req.headers.range === "string") {
            const parsed = parseRangeHeader(req.headers.range, size);
            if (parsed && parsed !== "unsatisfiable") {
                void sendHttpFile(app, req, res, filePath, { etag: etagHeader }).catch((err) => {
                    Log.error("[WebdavFileSystem]", "Ranged GET failed for " + filePath, err ?? "");
                    if (!res.headersSent) {
                        res.status(500).end();
                    } else {
                        res.destroy();
                    }
                });
                return;
            }
        }

        next();
    };
}

function decodeMountRemainder(input: string): string | null {
    let decoded: string;
    try {
        decoded = decodeURIComponent(input);
    } catch {
        return null;
    }
    if (decoded.includes(String.fromCharCode(0))) {
        return null;
    }
    const normalized = path.posix.normalize(decoded.replace(/\\/g, "/"));
    if (normalized === "" || normalized === ".") {
        return "/";
    }
    return normalized.startsWith("/") ? normalized : "/" + normalized;
}

function parseHttpDateSeconds(value: string | string[] | undefined): number | null {
    if (typeof value !== "string") {
        return null;
    }
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

/**
 * Whether any entry of an If-Match / If-None-Match list matches the current ETag. `*` matches because
 * this runs only for a selected representation that exists. Strong comparison (If-Match) requires the
 * exact quoted form, so a weak `W/"…"` entry never matches; weak comparison (If-None-Match) strips
 * the weak prefix from both sides.
 */
function etagListMatches(headerValue: string, etagHeader: string, strong: boolean): boolean {
    for (const raw of headerValue.split(",")) {
        const entry = raw.trim();
        if (entry === "*") {
            return true;
        }
        if (strong ? entry === etagHeader : entry.replace(/^W\//i, "") === etagHeader) {
            return true;
        }
    }
    return false;
}

function ifRangeMatches(value: string, etagHeader: string, modifiedSec: number): boolean {
    const trimmed = value.trim();
    if (trimmed.startsWith('"') || trimmed.startsWith("W/")) {
        return trimmed === etagHeader;
    }
    const date = parseHttpDateSeconds(trimmed);
    return date !== null && modifiedSec <= date;
}

/**
 * True when every range-spec of a `Range: bytes=…` header is unsatisfiable for a representation of
 * `size` bytes (RFC 9110 §14.1/§14.2). Malformed headers and unsupported units return false — the
 * Range header is then left for the downstream handler to deal with.
 */
function rangeIsUnsatisfiable(range: string, size: number): boolean {
    const match = /^bytes=(.+)$/i.exec(range.trim());
    if (!match) {
        return false;
    }
    let sawSpec = false;
    for (const part of match[1].split(",")) {
        const spec = /^\s*(\d*)-(\d*)\s*$/.exec(part);
        if (!spec || (spec[1] === "" && spec[2] === "")) {
            return false;
        }
        sawSpec = true;
        if (spec[1] === "") {
            // Suffix range: satisfiable when there is at least one byte to take from the end.
            if (Number.parseInt(spec[2], 10) > 0 && size > 0) {
                return false;
            }
            continue;
        }
        const start = Number.parseInt(spec[1], 10);
        if (spec[2] !== "" && start > Number.parseInt(spec[2], 10)) {
            return false; // invalid range-spec: ignore the header
        }
        if (start < size) {
            return false; // this spec can be served (its end is clamped downstream)
        }
    }
    return sawSpec;
}
