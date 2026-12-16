import DICloudApp from "../DICloudApp";
import MutableBuffer from "../helper/MutableBuffer";

import { createVFile, IFile } from "../file/IFile";
import { Readable, Writable } from "stream";
import { gcm } from '@noble/ciphers/aes';
import { Cipher, utf8ToBytes } from '@noble/ciphers/utils';
import { withResolvers, ensureStringLength } from "../helper/utils";
import { scryptSync } from "crypto";
import { createDecryptingStream, createRecordEncryptor, IRecordEncryptor } from "./FileCipher.js";

import Log from "../Log";

/** A staged upload whose bytes are already in provider format (encrypted) when encryption is enabled. */
export interface IStagedCipher {
    /** Null for an unencrypted file: the staged bytes are the plaintext. */
    readonly encryptor: IRecordEncryptor | null;
    /** Turns the provider-ready staged stream back into plaintext for a local WebDAV GET. */
    decrypt(source: Readable): Readable;
}
export interface IDelayedDeletionEntry {
    channel: string;
    message: string;
}

/**
 * An inclusive byte range. For {@link BaseProvider.createReadStream} the offsets are plaintext offsets;
 * for `createRawReadStream` they are offsets into the stored (possibly encrypted) byte stream.
 */
export interface IByteRange {
    start: number;
    end: number;
}

export default abstract class BaseProvider {
    private static readonly KEY_CACHE_LIMIT = 64;

    private _app: DICloudApp;
    private fileDeletionQueue: Array<IDelayedDeletionEntry> = [];
    /**
     * Provider chunk ids whose physical deletion is deferred because an in-flight reader (a server-side
     * copy, a download, a ZIP entry) is still reading them. Deleting the source (or overwriting it) while
     * such a reader runs queues the old chunks here instead of the deletion queue, so the reader can never
     * lose the bytes it needs; {@link unpinChunkMessages} releases them once the last reader is done.
     * Pins are reference-counted: two readers of the same source pin independently, and the chunks are
     * only released when the count reaches zero.
     */
    private readonly pinnedChunkMessages = new Map<string, number>();
    private deferredDeletions: Array<IDelayedDeletionEntry> = [];
    /**
     * Derived scrypt keys by salt. A file keeps one salt, so the same key is needed by its upload, later
     * downloads and server-side copies; caching it avoids paying for scrypt (and its transient ~16 MiB
     * allocation) again. Only the 32-byte keys are kept, never the password or any file content.
     */
    private readonly keyCache = new Map<string, Uint8Array>();

    public constructor(app: DICloudApp) {
        this._app = app;
    }

    public get client() {
        return this._app;
    }

    public addToDeletionQueue(info: IDelayedDeletionEntry[]) {
        for (const entry of info) {
            if (this.pinnedChunkMessages.has(entry.message)) {
                this.deferredDeletions.push(entry);
            } else {
                this.fileDeletionQueue.push(entry);
            }
        }
    }

    /** True while at least one reader still needs this chunk's bytes. */
    public isChunkPinned(id: string): boolean {
        return (this.pinnedChunkMessages.get(id) ?? 0) > 0;
    }

    /** Defers physical deletion of the given chunk ids until {@link unpinChunkMessages} releases them. */
    public pinChunkMessages(ids: Iterable<string>): void {
        for (const id of ids) {
            this.pinnedChunkMessages.set(id, (this.pinnedChunkMessages.get(id) ?? 0) + 1);
        }
        // Entries queued just before the pin (a delete racing the copy start) are held back too.
        const stillQueued: Array<IDelayedDeletionEntry> = [];
        for (const entry of this.fileDeletionQueue) {
            if (this.pinnedChunkMessages.has(entry.message)) {
                this.deferredDeletions.push(entry);
            } else {
                stillQueued.push(entry);
            }
        }
        this.fileDeletionQueue = stillQueued;
    }

    /** Releases one pin per id; chunk deletions deferred by it move to the normal deletion queue at zero. */
    public unpinChunkMessages(ids: Iterable<string>): void {
        for (const id of ids) {
            const count = (this.pinnedChunkMessages.get(id) ?? 0) - 1;
            if (count > 0) {
                this.pinnedChunkMessages.set(id, count);
            } else {
                this.pinnedChunkMessages.delete(id);
            }
        }
        const stillDeferred: Array<IDelayedDeletionEntry> = [];
        for (const entry of this.deferredDeletions) {
            if (this.pinnedChunkMessages.has(entry.message)) {
                stillDeferred.push(entry);
            } else {
                this.fileDeletionQueue.push(entry);
            }
        }
        this.deferredDeletions = stillDeferred;
    }


    public get deletionQueue() {
        return this.fileDeletionQueue;
    }


    private createCipher(iv: Uint8Array, salt?: Uint8Array): Cipher {
        return gcm(this.keyFor(salt), iv);
    }

    /**
     * The AES key of one file. New files derive it with scrypt from their salt; files written before the
     * KDF change have no salt and keep the zero-padded password key, so every existing file stays readable.
     */
    private keyFor(salt?: Uint8Array): Uint8Array {
        const password = this.client.getEncryptPassword();
        if (!salt || salt.length === 0) {
            return utf8ToBytes(ensureStringLength(password, 32));
        }
        return this.deriveKey(password, salt);
    }

    /**
     * Encryption counterpart of {@link createCipher} for the write path is the shared record encryptor
     * ({@link createRecordEncryptor}); it writes byte-for-byte the same `ciphertext || tag` records.
     */

    /**
     * Cipher used by the staging writer. The staged file then holds exactly the bytes the provider will
     * upload (ciphertext when encryption is on), so flushing it is a pure read and retries never re-encrypt.
     * A local GET still gets plaintext through {@link decryptStagedStream}.
     */
    public createStagedCipher(file: IFile): IStagedCipher {
        if (!file.encrypted) {
            return { encryptor: null, decrypt: (source) => source };
        }
        return {
            encryptor: createRecordEncryptor(this.keyFor(file.salt), file.iv, this.calculateProviderMaxSize()),
            decrypt: (source) => this.decryptStagedStream(source, file),
        };
    }

    /** Wraps a provider-ready stream (the staged file) with decryption for a local WebDAV GET. */
    public decryptStagedStream(source: Readable, file: IFile): Readable {
        if (!file.encrypted) {
            return source;
        }
        return createDecryptingStream(source, this.createCipher(file.iv, file.salt), this.calculateSavedFileSize());
    }

    /**
     * Derives the AES key with scrypt, memoized by salt for the lifetime of this provider (one password).
     * The cache is bounded and stores only 32-byte keys; the KDF parameters are unchanged, so files stay
     * compatible with every existing reader/writer.
     */
    private deriveKey(password: string, salt: Uint8Array): Uint8Array {
        const cacheKey = Buffer.from(salt).toString("base64");
        const cached = this.keyCache.get(cacheKey);
        if (cached) {
            // Simple LRU: refresh the entry so long-lived files are not evicted by a burst of new ones.
            this.keyCache.delete(cacheKey);
            this.keyCache.set(cacheKey, cached);
            return cached;
        }

        const key = new Uint8Array(scryptSync(password, Buffer.from(salt), 32));
        this.keyCache.set(cacheKey, key);
        if (this.keyCache.size > BaseProvider.KEY_CACHE_LIMIT) {
            const oldest = this.keyCache.keys().next().value;
            if (oldest !== undefined) {
                this.keyCache.delete(oldest);
            }
        }
        return key;
    }

    private async createReadStreamWithDecryption(file: IFile, range?: IByteRange): Promise<Readable> {
        if (!range) {
            const readStream = await this.createRawReadStream(file);
            return this.decryptStagedStream(readStream, file);
        }
        // Only the encryption records overlapping the plaintext range are fetched from the provider.
        // Records are fixed-size and restart with the same IV (the file format), so a record can be
        // decrypted on its own; the exact range is then cut out of the decrypted records.
        const plainRecord = this.calculateProviderMaxSize();
        const savedRecord = this.calculateSavedFileSize();
        const firstRecord = Math.floor(range.start / plainRecord);
        const lastRecord = Math.floor(range.end / plainRecord);
        const cipherStart = firstRecord * savedRecord;
        const cipherEnd = Math.min(file.size - 1, (lastRecord + 1) * savedRecord - 1);
        const rawStream = await this.createRawReadStream(file, { start: cipherStart, end: cipherEnd });
        const decrypted = this.decryptStagedStream(rawStream, file);
        return sliceByteRange(decrypted, range.start - firstRecord * plainRecord, range.end - range.start + 1);
    }


    /**
     * Resolves when the stream is ready for the next write. Keeps the memory of an upload bounded: the disk is
     * much faster than the provider, so without this the whole file would pile up in the stream's buffer.
     */
    private waitForDrain(stream: Writable): Promise<void> {
        return new Promise((resolve, reject) => {
            const cleanup = () => {
                stream.removeListener("drain", onDrain);
                stream.removeListener("error", onError);
                stream.removeListener("close", onClose);
            };
            const onDrain = () => { cleanup(); resolve(); };
            const onError = (err: Error) => { cleanup(); reject(err); };
            const onClose = () => { cleanup(); reject(new Error("Provider stream closed before it accepted the data")); };
            stream.on("drain", onDrain).on("error", onError).on("close", onClose);
        });
    }

    private async writeToRaw(rawWriteStream: Writable, data: Uint8Array, getError: () => Error | undefined): Promise<void> {
        if (rawWriteStream.destroyed) {
            throw getError() ?? new Error("Provider stream is closed");
        }
        if (!rawWriteStream.write(data)) {
            await this.waitForDrain(rawWriteStream);
        }
    }

    private async createWriteStreamWithEncryption(file: IFile): Promise<Writable> {
        const rawWriteStream = await this.createRawWriteStream(file);
        const encryptor = createRecordEncryptor(this.keyFor(file.salt), file.iv, this.calculateProviderMaxSize());
        const writeStreamAwaiter = withResolvers();

        let rawError: Error | undefined;

        rawWriteStream.on("finish", () => {
            writeStreamAwaiter.resolve();
        });

        rawWriteStream.on("error", (err) => {
            rawError = err instanceof Error ? err : new Error(String(err));
            writeStreamAwaiter.reject(rawError);
        });

        const getError = () => rawError;

        return new Writable({
            write: async (chunk: Buffer, encoding, callback) => {
                try {
                    if (rawError) {
                        throw rawError;
                    }
                    // Records on the provider must be exactly `maxSize` plaintext bytes: the reader decrypts
                    // fixed size records. The encryptor splits a write that straddles a boundary.
                    for (const piece of encryptor.update(chunk)) {
                        await this.writeToRaw(rawWriteStream, piece, getError);
                    }
                    callback();
                } catch (err) {
                    callback(err instanceof Error ? err : new Error(String(err)));
                }
            },
            final: async (callback) => {
                Log.info("[BaseProvider] final() Finalizing upload.");
                try {
                    // Only the last, shorter record is finished here. A file whose length is a multiple of
                    // the record size already closed its last record in write(), so no empty record is
                    // produced (that matches the previous format exactly).
                    for (const piece of encryptor.finish()) {
                        await this.writeToRaw(rawWriteStream, piece, getError);
                    }
                    rawWriteStream.end();
                    await writeStreamAwaiter.promise; // we have to wait for rawWriteStream to finish, otherwise client will close connection too early thinking that upload is finished
                    callback();
                } catch (err) {
                    callback(err instanceof Error ? err : new Error(String(err)));
                }
            },
            destroy: (err, callback) => {
                Log.info("[BaseProvider] destroy() Destroying write stream (error: " + err + ")");
                // The raw stream must go too, otherwise an upload cancelled by the client keeps sending chunks.
                rawWriteStream.destroy(err ?? undefined);
                callback(err);
            }
        });

    }



    /**
   * Method that should be used to implement queue for deleting files from provider. Queue is used to prevent ratelimiting and other blocking issues.
   */
    public abstract processDeletionQueue(): Promise<void>;

    /**
     * Method that should provide raw read stream for downloading files from provider. Only basic read stream from provider, no decryption or anything else.
     * @param file - File which should be downloaded.
     * @param range - Optional inclusive range of the *stored* bytes. A provider that can seek fetches
     *   only the provider chunks overlapping it; the stream then holds exactly those bytes.
     */
    public abstract createRawReadStream(file: IFile, range?: IByteRange): Promise<Readable>;
    /**
     * Method that should provide raw write stream for uploading files to provider. Only basic write stream to provider, no encryption or anything else.
     * @param file - File which should be uploaded.
     * @param callbacks  - Callbacks for write stream.
     */
    public abstract createRawWriteStream(file: IFile): Promise<Writable>;


    /**
     * Custom provider should implement this method to provide max file size.
     */
    abstract calculateProviderMaxSize(): number;
    abstract calculateSavedFileSize(): number;

    /**
     * Plaintext size of a stored file. Encrypted files carry one 16-byte GCM tag per encryption
     * *record* — not per provider chunk (chunk boundaries need not align with record boundaries) — so
     * the record count is derived from the stored size and the saved record size.
     */
    public plaintextSize(file: IFile): number {
        if (!file.encrypted || file.size === 0) {
            return file.size;
        }
        const records = Math.max(1, Math.ceil((file.size - 16) / this.calculateSavedFileSize()));
        return Math.max(0, file.size - 16 * records);
    }


    /* ----------------------------------------------------------------------------------------- */


    /**
     * Main method that should be used to download files from provider.
     * Creates read stream for downloading files from provider. Handles decryption if enabled.
     * Does not handle with any fs operations, only downloads from provider.
     * @param file 
     * @returns 
     */
    async createReadStream(file: IFile, range?: IByteRange): Promise<Readable> {
        if (file.encrypted) {
            return await this.createReadStreamWithDecryption(file, range);
        }

        return await this.createRawReadStream(file, range);
    }

    /**
     * Main method that should be used to upload files to provider.
     * Creates write stream for uploading files to provider. Handles encryption if enabled.
     * Does not handle with any fs operations, only uploads to provider.
     * Mutates the file object (chunks and size)
     * @param file - file to upload
     * @param callbacks - callbacks for write stream. 
     * @returns write stream
     */
    async createWriteStream(file: IFile): Promise<Writable> {
        if (file.encrypted) {
            return await this.createWriteStreamWithEncryption(file);
        }

        return await this.createRawWriteStream(file);
    }

    /**
     * Convinient buffer upload function
     * @param buffer Buffer with file data
     * @param name Filename. Not really used, but can be used for logging or other purposes.
     * @returns created file struct with all data about file.
     */
    public async uploadFile(buffer: Buffer, name: string): Promise<IFile> {
        const file = createVFile(name, 0, this.client.shouldEncryptFiles());
        const stream = await this.createWriteStream(file);

        return new Promise(async (resolve, reject) => {
            stream.on("finish", () => {
                resolve(file);
            });

            stream.on("error", (err) => {
                reject(err);
            });
            Readable.from(buffer).pipe(stream);
        });
    }

    /**
     * Convinient download function that downloads file from provider and returns it as buffer.
     * @param file valid file struct
     * @returns Buffer with file data
     */
    public async downloadFile(file: IFile): Promise<Buffer> {
        const stream = await this.createReadStream(file);
        const size = this.plaintextSize(file);

        return new Promise((resolve, reject) => {
            const buffer = new MutableBuffer(size);
            stream.on("data", (chunk) => {
                buffer.write(chunk)
            });

            stream.on("end", () => {
                resolve(buffer.flushAndDestory());
            });

            stream.on("error", (err) => {
                buffer.destroy();
                reject(err);
            });
        });
    }

}
/** A read stream limited to `length` bytes after discarding the first `skip` bytes, without buffering. */
export function sliceByteRange(source: Readable, skip: number, length: number): Readable {
    if (length <= 0) {
        source.destroy();
        return Readable.from([]);
    }
    async function* slice(): AsyncGenerator<Buffer> {
        let skipped = 0;
        let sent = 0;
        for await (const chunk of source) {
            let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            if (skipped < skip) {
                const drop = Math.min(buf.length, skip - skipped);
                buf = buf.subarray(drop);
                skipped += drop;
            }
            if (buf.length > 0) {
                const take = Math.min(buf.length, length - sent);
                yield buf.subarray(0, take);
                sent += take;
                if (sent >= length) {
                    break;
                }
            }
        }
    }
    return Readable.from(slice(), { objectMode: false });
}
