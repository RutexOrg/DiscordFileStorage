import { Readable, Writable } from "stream";
import { ResourceType, v2, Errors } from "webdav-server";
import { LocalLockManager, LocalPropertyManager } from "webdav-server/lib/index.v2.js";
import type { IncomingMessage, ServerResponse } from "http";


import mime from "mime-types";
import path from "path";
import { createVFile, IChunkInfo, IFile } from "../file/IFile";

import DICloudApp from "../DICloudApp.js";
import VolumeEx from "../file/VolumeEx.js";
import Log from "../Log.js";
import { ENCRYPTION_OVERHEAD } from "../provider/DiscordFileProvider";
import { UploadAbortedError } from "../staging/types.js";
import type { IUploadSession } from "../staging/types.js";


class VirtualDiscordFileSystemSerializer implements v2.FileSystemSerializer {
    uid(): string { return "virtual-discord-file-system@1.0.0"; }
    serialize(fs: v2.FileSystem, callback: v2.ReturnCallback<any>): void { throw new Error("Method not implemented."); }
    unserialize(serializedData: any, callback: v2.ReturnCallback<v2.FileSystem>): void { throw new Error("Method not implemented."); }
}

export default class DiscordWebdavFilesystemHandler extends v2.FileSystem {
    private client: DICloudApp;
    private fs: VolumeEx;

    private locks: Map<string, LocalLockManager> = new Map();
    private properties: Map<string, LocalPropertyManager> = new Map();

    constructor(client: DICloudApp) {
        super(new VirtualDiscordFileSystemSerializer());
        this.client = client;
        this.fs = client.getFs();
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
     * Opens a read stream for a source path, preferring the staged copy of an upload that is still being
     * flushed (so a server-side copy does not wait for Discord). Falls back to the provider once the upload
     * has settled, exactly like a normal download.
     */
    private async openSourceReadStream(filePath: string): Promise<Readable> {
        const live = this.client.getStaging().getLive(filePath);
        if (live) {
            const complete = live.sealed || (live.declaredSize !== null && await live.waitUntilSealed());
            if (complete && !live.isTerminal && live.hasLocalCopy && live.finalSize !== null && this.client.getStaging().getLive(filePath) === live) {
                try {
                    return await live.createCompleteReadStream!();
                } catch (err) {
                    Log.info(".copy", "Staged copy is gone, falling back to the provider: " + filePath, err ?? "");
                }
            }
        }

        await this.client.getStaging().whenSettled(filePath);
        await this.client.getDownloadStaging().whenSettled(filePath);

        if (!this.fs.pathExists(filePath)) {
            throw new Error("Source file is gone: " + filePath);
        }
        const stat = this.fs.statSync(filePath);
        if (!stat.isFile()) {
            throw new Error("Source is not a file: " + filePath);
        }
        const file = this.fs.getFile(filePath);
        if (file.size === 0 || file.chunks.length === 0) {
            return Readable.from([]);
        }
        return await this.client.createReadStream(file);
    }

    private queueChunksForDeletion(chunks: IChunkInfo[]) {
        if (chunks.length === 0) {
            return;
        }
        this.client.getProvider().addToDeletionQueue(chunks.map(chunk => ({
            channel: this.client.getFilesChannel().id,
            message: chunk.id
        })));
    }

    /** The provider has the file: publish it, replacing whatever the path held before. */
    private commitUpload(session: IUploadSession, previous: IFile) {
        const filePath = session.targetPath;
        if (!this.fs.pathExists(filePath) || !this.fs.statSync(filePath).isFile()) {
            // Deleted (or turned into a folder) while the upload was running: the data must not come back.
            Log.info(".commitUpload", "Target is gone, discarding uploaded chunks: " + filePath);
            this.queueChunksForDeletion(session.file.chunks);
            return;
        }

        // The chunks of the content being replaced are only deleted now, when the new content is complete.
        // A cancelled or failed overwrite therefore leaves the previous file intact.
        this.queueChunksForDeletion(this.fs.getFile(filePath).chunks);

        const file = session.file;
        file.name = path.parse(filePath).base;
        file.created = previous.created ?? file.created;
        file.modified = new Date();
        this.fs.setFile(filePath, file);
        this.client.markForUpload();
        Log.info(".commitUpload", "Committed " + filePath + " (" + file.chunks.length + " chunks, " + file.size + " bytes)");
    }

    /** The upload will never be committed: remove the placeholder, keep the previous content. */
    private rollbackUpload(session: { targetPath: string }, entryCreatedByUpload: boolean) {
        const filePath = session.targetPath;
        if (!entryCreatedByUpload) {
            return; // an overwrite never touched the previous entry, so there is nothing to restore
        }
        Log.info(".rollbackUpload", "Removing placeholder entry: " + filePath);
        this.fs.rmSync(filePath, { force: true });
        this.cleanupLocksAndProperties(new v2.Path(filePath));
        this.client.markForUpload();
    }

    /**
     * Lets an upload error surface as the most fitting HTTP status (a full disk is 507, not 500).
     * webdav-server picks the status by the identity of its shared error objects, so an upload cancelled
     * because its target was deleted is reported as 404 and one replaced by a newer upload as 409.
     */
    private mapWriteError(error: Error): Error {
        if ((error as NodeJS.ErrnoException).code === "ENOSPC") {
            return Errors.InsufficientStorage;
        }
        if (error instanceof UploadAbortedError) {
            Log.info(".openWriteStream", "Upload cancelled while the client was sending: " + error.message);
            return error.kind === "superseded" ? Errors.ResourceAlreadyExists : Errors.ResourceNotFound;
        }
        return error;
    }

    /**
     * webdav-server only pipes the request body into our stream. When the client goes away it neither ends
     * nor destroys that stream, so the disconnect is detected here and the upload is cancelled.
     */
    private watchRequest(session: IUploadSession, ctx: v2.OpenWriteStreamInfo, writer: Writable) {
        const request = (ctx.context as unknown as { request?: IncomingMessage }).request;
        if (!request || typeof request.once !== "function") {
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

    /* ----------------------------------------------------------------------------------------- */

    protected _size(path: v2.Path, ctx: v2.SizeInfo, callback: v2.ReturnCallback<number>): void {
        // Log.info(".size", path.toString(), getContext(ctx));

        const stat = this.fs.statSync(path.toString());

        if (stat.isFile()) {
            // While an upload is running the entry still holds the previous content. Report the size the file
            // is going to have, so the client does not see an intermediate state.
            const live = this.client.getStaging().getLive(path.toString());
            if (live && live.visibleSize !== null) {
                return callback(undefined, live.visibleSize);
            }

            const file = this.fs.getFile(path.toString());

            if(file.encrypted){
                return callback(undefined, file.size - (ENCRYPTION_OVERHEAD * file.chunks.length)); // -16 bytes for each chunk for encryption metadata. client side will wait for full file, so if we provide size with metadata, which exists only on the server, the client will wait for the metadata to be downloaded which will never happen.
            }
            return callback(undefined, file.size);
        }
        return callback(undefined, this.fs.getTreeSizeRecursive(path.toString()));
    }

    protected _readDir(path: v2.Path, ctx: v2.ReadDirInfo, callback: v2.ReturnCallback<string[] | v2.Path[]>): void {
        Log.info(".readDir", path.toString(), getContext(ctx));

        const stat = this.fs.statSync(path.toString());

        if (stat.isDirectory()) {
            return callback(undefined, this.fs.readdirSync(path.toString()) as string[]);
        }

        return callback(Errors.ResourceNotFound);
    }

    protected _type(path: v2.Path, ctx: v2.TypeInfo, callback: v2.ReturnCallback<v2.ResourceType>): void {
        // Log.info(".type", path.toString(), getContext(ctx));

        const stat = this.fs.statSync(path.toString());

        if (stat.isFile()) {
            return callback(undefined, ResourceType.File);
        } else if (stat.isDirectory()) {
            return callback(undefined, ResourceType.Directory);
        }

        return callback(undefined, ResourceType.NoResource);
    }

    protected _mimeType(path: v2.Path, ctx: v2.MimeTypeInfo, callback: v2.ReturnCallback<string>): void {
        // Log.info(".mimeType", path.toString(), getContext(ctx));
        const stat = this.fs.statSync(path.toString());

        if (stat.isFile()) {
            return callback(undefined, this.getMimeType(path.toString()));
        }

        return callback(Errors.NoMimeTypeForAFolder);
    }

    protected _fastExistCheck(ctx: v2.RequestContext, path: v2.Path, callback: (exists: boolean) => void): void {
        // Log.info(".fastExistCheck", path.toString(), getContext(ctx));

        return callback(this.fs.existsSync(path.toString()));
    }

    _create(path: v2.Path, ctx: v2.CreateInfo, callback: v2.SimpleCallback): void {
        Log.info(".create", path.toString(), getContext(ctx));

        if (ctx.type.isDirectory) {
            this.fs.mkdirSync(path.toString(), { recursive: true });
        }

        if (ctx.type.isFile) {
            this.fs.setFile(path.toString(), createVFile(path.fileName(), 0, this.client.shouldEncryptFiles()));
        }

        this.client.markForUpload();
        return callback();
    }


    // called on file download.
    async _openReadStream(path: v2.Path, ctx: v2.OpenReadStreamInfo, callback: v2.ReturnCallback<Readable>): Promise<void> {
        const filePath = path.toString();
        // Log.info(".openReadStream (path, estimatedSize, ctx)", filePath, ctx.estimatedSize, getContext(ctx));

        try {
            const response = (ctx.context as unknown as { response?: ServerResponse }).response;

            // While the provider flush is still running the complete file already sits in the staging folder:
            // serve it from there instead of making the client wait for Discord. The staged file is only a
            // prefix while the body is still arriving, so it is used once the upload is sealed — and only
            // when the size `_size` reported (webdav-server already put it into Content-Length) is final.
            const live = this.client.getStaging().getLive(filePath);
            if (live) {
                const complete = live.sealed || (live.declaredSize !== null && await live.waitUntilSealed());
                if (complete && !live.isTerminal && live.hasLocalCopy && live.finalSize !== null && this.client.getStaging().getLive(filePath) === live) {
                    if (response?.destroyed) {
                        Log.info(".openReadStream", "Client is gone, not opening a stream: " + filePath);
                        return callback(new Error("Client disconnected"));
                    }
                    if (!this.fs.pathExists(filePath) || !this.fs.statSync(filePath).isFile()) {
                        return callback(Errors.ResourceNotFound);
                    }
                    try {
                        const stream = await live.createCompleteReadStream!();
                        // webdav-server pipes the stream into the response but does not destroy it when the
                        // client goes away: close the local handle together with the response.
                        response?.once("close", () => stream.destroy());
                        Log.info(".openReadStream", "Serving the staged copy: " + filePath);
                        return callback(undefined, stream);
                    } catch (err) {
                        // The commit won the race and removed the staged file: the provider has it by now.
                        Log.info(".openReadStream", "Staged copy is gone, falling back to the provider: " + filePath);
                    }
                }
            }

            // Otherwise (no live upload, or it ended before the copy was complete) wait for the upload to
            // settle instead of serving half of a file. Downloads themselves stay direct (see DownloadStaging).
            await this.client.getStaging().whenSettled(filePath);
            await this.client.getDownloadStaging().whenSettled(filePath);

            if (response?.destroyed) {
                Log.info(".openReadStream", "Client is gone, not opening a stream: " + filePath);
                return callback(new Error("Client disconnected"));
            }

            if (!this.fs.pathExists(filePath)) {
                return callback(Errors.ResourceNotFound);
            }
            const stat = this.fs.statSync(filePath);
            if (!stat.isFile()) {
                return callback(Errors.ResourceNotFound);
            }

            const file = this.fs.getFile(filePath);
            if (file.size == 0 || file.chunks.length == 0) {
                Log.info(".openReadStream", "File has no chunks: " + filePath);
                return callback(undefined, Readable.from([]));
            }

            Log.info(".openReadStream, creating read stream: ", file);
            const readStream = await this.client.createReadStream(file);
            // Log.info(".openReadStream", "Stream opened: " + filePath);
            return callback(undefined, readStream);
        } catch (err) {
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

        const staging = this.client.getStaging();
        const decision = await staging.canUseStaging(declaredSize, true);
        if (!decision.ok) {
            Log.warn(
                ".openWriteStream",
                "Staging is not used for " + filePath + ": " + decision.reason + ". Uploading directly to the provider",
            );
        }

        let session: IUploadSession;
        try {
            const stat = this.fs.statSync(filePath);
            if (!stat.isFile()) {
                return callback(Errors.InvalidOperation);
            }

            // A second upload of the same path supersedes the first one. Its rollback may remove the placeholder
            // entry it created, so the entry is checked again right after.
            await staging.supersede(filePath);

            let entryCreatedByUpload = mode === "mustCreate";
            if (!this.fs.pathExists(filePath)) {
                this.fs.setFile(filePath, createVFile(path.fileName(), 0, this.client.shouldEncryptFiles()));
                entryCreatedByUpload = true;
                this.client.markForUpload();
            }
            const previous = this.fs.getFile(filePath);

            const startArgs = {
                targetPath: filePath,
                declaredSize,
                file: createVFile(path.fileName(), 0, this.client.shouldEncryptFiles()),
                mapError: (error: Error) => this.mapWriteError(error),
                hooks: {
                    onCommit: (s: IUploadSession) => this.commitUpload(s, previous),
                    onRollback: (s: IUploadSession) => this.rollbackUpload(s, entryCreatedByUpload),
                    onDiscardChunks: (chunks: IChunkInfo[]) => this.queueChunksForDeletion(chunks),
                },
            };
            try {
                session = decision.ok ? await staging.startUpload(startArgs) : await staging.startDirectUpload(startArgs);
            } catch (err) {
                // Nothing was published: drop the placeholder this request may have created.
                this.rollbackUpload({ targetPath: filePath }, entryCreatedByUpload);
                throw err;
            }
        } catch (err) {
            Log.error(".openWriteStream", "Failed to start upload of " + filePath, err);
            return callback(err instanceof Error ? err : new Error(String(err)));
        } finally {
            // The session now reserves its own remaining bytes (or staging was not used at all): the
            // preflight reservation must not keep the space of this upload twice.
            decision.release?.();
        }

        let writer: Writable;
        try {
            writer = session.createWriter();
        } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            session.abort(error);
            return callback(this.mapWriteError(error));
        }
        this.watchRequest(session, ctx, writer);

        writer.on("finish", () => {
            Log.info(".openWriteStream", "Body received: " + filePath + " | " + session.toDebugString());
        });

        writer.on("error", (err) => {
            Log.info(".openWriteStream", "Stream error: " + filePath + " | " + err);
        });
        // Log.info(".openWriteStream", "Stream opened: " + filePath);

        return callback(undefined, writer);
    }


    async _delete(path: v2.Path, ctx: v2.DeleteInfo, callback: v2.SimpleCallback): Promise<void> {
        Log.info(".delete", path.toString(), getContext(ctx));

        if (path.toString() == "/") {
            return callback(Errors.InvalidOperation);
        }

        const stat = this.fs.statSync(path.toString());
        const filesToDelete: string[] = [];

        if (stat.isFile()) {
            filesToDelete.push(path.toString());
        }

        if (stat.isDirectory()) {
            filesToDelete.push(...this.fs.getPathsRecursive(path.toString()));
        }

        for (const fileToDelete of filesToDelete) {
            for (const chunk of this.fs.getFile(fileToDelete).chunks) {
                this.client.getProvider().addToDeletionQueue([{
                    channel: this.client.getFilesChannel().id,
                    message: chunk.id
                }]);
            }
        }

        this.fs.rmSync(path.toString(), { recursive: true });
        this.client.markForUpload();

        // Uploads of the deleted file (or of anything below the deleted folder) must not come back to life.
        this.client.getStaging().abortTree(path.toString(), new UploadAbortedError("Deleted while uploading: " + path.toString(), "removed"));

        for (const fileToDelete of filesToDelete) {
            this.cleanupLocksAndProperties(new v2.Path(fileToDelete));
        }
        this.cleanupLocksAndProperties(path);


        return callback();
    }

    /**
     * Copies a file from pathFrom to pathTo. Automatically marks the client as dirty and updates the file system.
     * Resolves to false when the copy could not be started or failed, in which case the partial target is removed.
     * @param pathFrom
     * @param pathTo
     * @returns
     */
    private copyFile(pathFrom: v2.Path, pathTo: v2.Path): Promise<boolean> {
        return new Promise(async (resolve) => {
            const from = pathFrom.toString();
            const to = pathTo.toString();
            // Filled in once the source file is known, so an encrypted copy gets its own IV/salt.
            let newFile: IFile | undefined;

            const fail = (reason: string, err?: unknown) => {
                Log.info(".copy", reason + ": " + to, err ?? "");
                if (newFile) {
                    this.queueChunksForDeletion(newFile.chunks);
                }
                if (this.fs.pathExists(to) && this.fs.getFile(to).chunks.length === 0) {
                    this.fs.rmSync(to, { force: true });
                }
                resolve(false);
            };

            try {
                if (!this.fs.existsSync(from) || from == to) {
                    return resolve(false);
                }

                this.fs.mkdirSync(path.parse(to).dir, { recursive: true });

                // Source may still be uploading: read it the same way a download does, from the staged copy
                // once the client body is complete, instead of waiting for the provider flush to finish.
                const encrypted = this.fs.pathExists(from) ? this.fs.getFile(from).encrypted : this.client.shouldEncryptFiles();
                newFile = createVFile(pathTo.fileName(), 0, encrypted);

                const readStream = await this.openSourceReadStream(from);
                const writeStream = await this.client.getProvider().createWriteStream(newFile);

                writeStream.on("error", (err) => {
                    fail("Stream error", err);
                });

                readStream.on("error", (err) => {
                    fail("Stream error (read)", err);
                    writeStream.destroy();
                });

                writeStream.on("finish", () => {
                    Log.info(".copy", "Stream finished: " + to);
                    this.fs.setFile(to, newFile!);

                    this.locks.set(to, new LocalLockManager());
                    const oldProps = this.properties.get(from);
                    if (oldProps) {
                        this.properties.set(to, oldProps);
                    }


                    this.client.markForUpload();

                    return resolve(true);
                });

                readStream.pipe(writeStream);
            } catch (err) {
                fail("Failed to copy", err);
            }
        });
    }

    // serverside copy
    async _copy(pathFrom: v2.Path, pathTo: v2.Path, ctx: v2.CopyInfo, callback: v2.ReturnCallback<boolean>): Promise<void> {
        Log.info(".copy", pathFrom + " | " + pathTo);

        const sourceExists = this.fs.existsSync(pathFrom.toString());
        const targetExists = this.fs.existsSync(pathTo.toString());

        if (!sourceExists || targetExists) {
            return callback(Errors.Forbidden);
        }

        const sourceStat = this.fs.statSync(pathFrom.toString());

        if (sourceStat.isDirectory()) {
            let files = this.fs.getFilesWithPathRecursive(pathFrom.toString());
            for (let oldPath in files) {
                let newPath = pathTo.toString() + oldPath.substr(pathFrom.toString().length);
                if (!await this.copyFile(new v2.Path(oldPath), new v2.Path(newPath))) {
                    return callback(Errors.InvalidOperation);
                }
            }
        }

        if (sourceStat.isFile()) {
            if (!await this.copyFile(pathFrom, pathTo)) {
                return callback(Errors.InvalidOperation);
            }
        }

        return callback(undefined, true);
    }

    async _move(pathFrom: v2.Path, pathTo: v2.Path, ctx: v2.MoveInfo, callback: v2.ReturnCallback<boolean>): Promise<void> {
        const from = pathFrom.toString();
        const to = pathTo.toString();
        Log.info(".move", from, to, getContext(ctx));

        if (ctx.overwrite) {
            // Uploads of the file being replaced must stop before anything is removed, otherwise one of them
            // could commit afterwards and bring the old content back.
            this.client.getStaging().abortTree(to, new UploadAbortedError("Replaced by a move from " + from, "superseded"));
        }

        const sourceExists = this.fs.existsSync(from);
        const targetExists = this.fs.existsSync(to);

        if (!sourceExists || (targetExists && !ctx.overwrite)) {
            return callback(Errors.InvalidOperation);
        }


        if(ctx.overwrite && targetExists){
            const targetStat = this.fs.statSync(to);
            if(targetStat.isFile()){
                // The replaced content is not referenced anymore: delete its chunks as well.
                this.queueChunksForDeletion(this.fs.getFile(to).chunks);
                this.fs.rmSync(to, { force: true });
            } else {
                return callback(Errors.InvalidOperation);
            }
        }

        // Uploads still running for the source (or for anything below it) follow the file to its new path,
        // so the commit lands on the file the user sees.
        this.client.getStaging().retargetTree(from, to);

        this.fs.renameSync(from, to);
        this.client.markForUpload();

        this.locks.set(to, new LocalLockManager());
        const oldProps = this.properties.get(from);
        if (oldProps) {
            this.properties.set(to, oldProps);
        }
        this.cleanupLocksAndProperties(pathFrom);

        return callback(undefined, true);
    }

    _rename(pathFrom: v2.Path, newName: string, ctx: v2.RenameInfo, callback: v2.ReturnCallback<boolean>): void {
        Log.info(".rename", pathFrom.toString(), newName, getContext(ctx));

        const oldPath = pathFrom.toString();
        const newPath = pathFrom.parentName() + "/" + newName;

        if (!this.fs.existsSync(oldPath)) {
            return callback(Errors.ResourceNotFound);
        }

        if (this.fs.existsSync(newPath)) {
            return callback(Errors.ResourceAlreadyExists);
        }

        this.locks.set(newPath, new LocalLockManager());
        const oldProps = this.properties.get(oldPath);
        if (oldProps) {
            this.properties.set(newPath, oldProps);
        }
        this.cleanupLocksAndProperties(pathFrom);

        // An upload that is still running for this path keeps going under the new name.
        this.client.getStaging().retargetTree(oldPath, newPath);

        this.fs.renameSync(oldPath, newPath);
        this.client.markForUpload();

        callback(undefined, true);
    }

    protected _lastModifiedDate(path: v2.Path, ctx: v2.LastModifiedDateInfo, callback: v2.ReturnCallback<number>): void {
        // Log.info(".lastModifiedDate", path.toString(), getContext(ctx));

        if (this.fs.statSync(path.toString()).isDirectory()) {
            return callback(undefined, new Date().getTime());
        }

        const live = this.client.getStaging().getLive(path.toString());
        if (live) {
            return callback(undefined, live.createdAt);
        }

        const file = this.fs.getFile(path.toString());
        return callback(undefined, file.modified.getTime());
    }

    protected _creationDate(path: v2.Path, ctx: v2.CreationDateInfo, callback: v2.ReturnCallback<number>): void {
        // Log.info(".creationDate", path.toString(), getContext(ctx));

        if (this.fs.statSync(path.toString()).isDirectory()) {
            return callback(undefined, new Date().getTime());
        }

        const file = this.fs.getFile(path.toString());
        return callback(undefined, file.created.getTime());
    }


    protected _etag(path: v2.Path, ctx: v2.ETagInfo, callback: v2.ReturnCallback<string>): void {
        // Log.info(".etag", path.toString());

        const stat = this.fs.statSync(path.toString());

        if (stat.isDirectory()) {
            return callback(undefined, "0");
        }

        // While an upload is running the content is about to change: a unique tag per upload forces clients
        // to refetch instead of trusting a cached copy of the previous content.
        const live = this.client.getStaging().getLive(path.toString());
        if (live) {
            return callback(undefined, "upload-" + live.id);
        }

        return callback(undefined, this.fs.getFile(path.toString()).modified.getTime().toString());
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
