import path from "path";
import os from "os";
import { promises as fsPromises } from "fs";
import type { FileHandle } from "fs/promises";
import BaseProvider from "./BaseProvider.js";
import HttpStreamPool from '../HttpStreamPool.js';

import { TextChannel } from "discord.js";
import { Writable, Readable } from "stream";
import { truncate } from "../helper/utils.js";
import { IFile } from "../file/IFile.js";
import { createMultipartEnvelope } from "./MultipartBody.js";

import Log from "../Log.js";

export const MAX_MB_CHUNK_SIZE = 10; // megabytes chunk size. Discord allows 10MB per file.
export const ENCRYPTION_OVERHEAD = 16; // 16 bytes for encryption metadata

export const MAX_CHUNK_SIZE = (MAX_MB_CHUNK_SIZE * 1000 * 1000) - ENCRYPTION_OVERHEAD;

/** Writes the whole buffer, even if the file system accepts only part of it in one call. */
async function writeAll(handle: FileHandle, data: Uint8Array): Promise<void> {
    let offset = 0;
    while (offset < data.length) {
        const { bytesWritten } = await handle.write(data, offset, data.length - offset);
        if (bytesWritten === 0) {
            throw new Error("Provider spool: the file accepted no bytes");
        }
        offset += bytesWritten;
    }
}

export default class DiscordFileProvider extends BaseProvider {

    /**
     * Sends one already completed multipart file through `@discordjs/rest`.
     *
     * `passThroughBody` keeps Bun from rebuilding the body as `FormData`: a file-backed `Blob` is streamed
     * from disk, so neither the REST layer nor the encryption code holds a copy of the chunk. The temp file
     * is removed afterwards, whatever happens. `@discordjs/rest` still owns authentication, rate limits and
     * retries; the body is a file, so a retry can read it again.
     */
    private async sendChunkFile(
        channel: TextChannel,
        chunkPath: string,
        payloadSize: number,
        bodySize: number,
        boundary: string,
        file: IFile,
        chunkNumber: number,
        isAbandoned: () => boolean,
    ): Promise<void> {
        try {
            const response = await this.client.getDiscordClient().rest.post(`/channels/${channel.id}/messages`, {
                body: Bun.file(chunkPath),
                passThroughBody: true,
                headers: {
                    "Content-Type": `multipart/form-data; boundary=${boundary}`,
                    "Content-Length": String(bodySize),
                },
            }) as { id: string };

            if (!response || typeof response.id !== "string") {
                throw new Error("Discord did not return a message id for the uploaded chunk");
            }

            if (isAbandoned()) {
                Log.info(`[${file.name}] Chunk ${chunkNumber} arrived after the upload was abandoned, deleting it.`);
                this.addToDeletionQueue([{ channel: channel.id, message: response.id }]);
                return;
            }

            file.chunks.push({ id: response.id, size: payloadSize });
            Log.info(`[${file.name}] Chunk ${chunkNumber} added.`);
        } finally {
            await fsPromises.rm(chunkPath, { force: true }).catch(() => undefined);
        }
    }

    public async createRawReadStream(file: IFile): Promise<Readable> {
        return (await (new HttpStreamPool(file).getDownloadStream(async (id) => {
            return (await this.client.getFilesChannel().messages.fetch(id)).attachments.first()!.url;
        })));
    }

    /**
     * Uploads ciphertext (or plaintext when encryption is disabled) chunk by chunk.
     *
     * Every Discord message is backed by a temp file containing a complete multipart body. The bytes are
     * written to that file as they arrive and the file is handed to the REST layer as soon as it reaches
     * `MAX_CHUNK_SIZE`; memory stays at the block size of the caller, independent of the file size. The
     * chunk boundaries are identical to the previous in-memory implementation (`MAX_CHUNK_SIZE` bytes of
     * the raw stream per message), so `file.size` and `file.chunks` keep their old meaning.
     */
    public async createRawWriteStream(file: IFile): Promise<Writable> {
        Log.info(".createRawWriteStream() - file: " + file.name);

        const channel = this.client.getFilesChannel();
        const baseName = path.parse(truncate(file.name, 15)).name;
        const spoolDirectory = await fsPromises.mkdtemp(path.join(os.tmpdir(), "dicloud-spool-"));

        let chunkId = 1;
        let totalFileSize = 0;
        let abandoned = false;
        const isAbandoned = () => abandoned;

        let handle: FileHandle | undefined;
        let chunkPath: string | undefined;
        let boundary: string | undefined;
        let trailer: Buffer | undefined;
        let bodySize = 0;
        let payloadSize = 0;

        // Serializes writes, the final flush and the destroy cleanup. The Writable itself already invokes
        // `_write` serially, but `_destroy` can race with an in-flight REST request; this chain makes sure
        // the temp file is not removed while Bun is still streaming it.
        let chain: Promise<void> = Promise.resolve();
        const enqueue = (operation: () => Promise<void>): Promise<void> => {
            const result = chain.then(operation, operation);
            chain = result.catch(() => undefined);
            return result;
        };

        const closeHandle = async () => {
            const current = handle;
            handle = undefined;
            if (current) {
                await current.close().catch(() => undefined);
            }
        };

        const openNextChunk = async () => {
            const chunkName = `${chunkId}-${baseName}${file.encrypted ? ".enc" : ""}`;
            const envelope = createMultipartEnvelope(chunkName);
            chunkPath = path.join(spoolDirectory, `chunk-${chunkId}.multipart`);
            boundary = envelope.boundary;
            trailer = envelope.trailer;
            bodySize = envelope.header.length + envelope.trailer.length;
            payloadSize = 0;
            handle = await fsPromises.open(chunkPath, "w");
            await writeAll(handle, envelope.header);
        };

        const finishChunk = async () => {
            if (!handle || !chunkPath || !boundary) {
                return;
            }

            const currentHandle = handle;
            const currentPath = chunkPath;
            const currentBoundary = boundary;
            const currentTrailer = trailer;
            const currentPayloadSize = payloadSize;
            const currentBodySize = bodySize + currentPayloadSize;

            if (!currentTrailer) {
                throw new Error("Provider spool: chunk has no multipart trailer");
            }

            // The trailer is the last part of the body, so the file is complete once it is written.
            await writeAll(currentHandle, currentTrailer);
            await currentHandle.close();

            handle = undefined;
            chunkPath = undefined;
            boundary = undefined;
            trailer = undefined;
            bodySize = 0;
            payloadSize = 0;

            await this.sendChunkFile(
                channel,
                currentPath,
                currentPayloadSize,
                currentBodySize,
                currentBoundary,
                file,
                chunkId,
                isAbandoned,
            );
            chunkId++;
        };

        const append = async (data: Buffer) => {
            let offset = 0;
            while (offset < data.length) {
                if (abandoned) {
                    throw new Error("Upload abandoned");
                }
                if (!handle) {
                    await openNextChunk();
                }

                const take = Math.min(data.length - offset, MAX_CHUNK_SIZE - payloadSize);
                if (take > 0) {
                    await writeAll(handle!, data.subarray(offset, offset + take));
                    payloadSize += take;
                    totalFileSize += take;
                    offset += take;
                }

                if (payloadSize === MAX_CHUNK_SIZE) {
                    await finishChunk();
                }
            }
        };

        const cleanup = async () => {
            await closeHandle();
            await fsPromises.rm(spoolDirectory, { recursive: true, force: true }).catch(() => undefined);
        };

        return new Writable({
            write: (chunk: Buffer, encoding, callback) => {
                enqueue(() => append(chunk)).then(
                    () => callback(),
                    (err) => callback(err instanceof Error ? err : new Error(String(err))),
                );
            },
            final: (callback) => {
                enqueue(async () => {
                    if (payloadSize > 0) {
                        await finishChunk();
                    }
                    file.size = totalFileSize;
                }).then(
                    () => cleanup().then(() => callback(), (err) => callback(err)),
                    (err) => cleanup().then(
                        () => callback(err instanceof Error ? err : new Error(String(err))),
                        () => callback(err instanceof Error ? err : new Error(String(err))),
                    ),
                );
            },
            destroy: (err, callback) => {
                abandoned = true;
                enqueue(async () => undefined).then(
                    () => cleanup().then(() => callback(err), () => callback(err)),
                    () => cleanup().then(() => callback(err), () => callback(err)),
                );
            },
        });
    }

    public async processDeletionQueue(): Promise<void> {
        if (this.deletionQueue.length > 0) {
            const info = this.deletionQueue.shift()!;
            const channel = this.client.getDiscordClient().channels.cache.get(info.channel) as TextChannel;

            if (!channel) {
                Log.error("Failed to find channel: " + info.channel);
                return;
            }
            try {
                await channel.messages.delete(info.message);
            } catch (e) {
                Log.error(e);
                Log.error("Failed to delete message: " + info.message + " in channel: " + info.channel);
            }
        }
    }

    calculateProviderMaxSize(): number {
        return MAX_CHUNK_SIZE;
    }

    calculateSavedFileSize(): number {
        return MAX_CHUNK_SIZE + ENCRYPTION_OVERHEAD;
    }
}
