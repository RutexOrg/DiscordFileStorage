import path from "path";
import BaseProvider, { type IByteRange } from "./BaseProvider.js";
import HttpStreamPool from '../HttpStreamPool.js';

import { TextChannel, type Client } from "discord.js";
import { Writable, Readable } from "stream";
import { truncate } from "../helper/utils.js";
import { IFile } from "../file/IFile.js";
import { createMultipartEnvelope } from "./MultipartBody.js";
import type { IProviderHost } from "./BaseProvider.js";

/** The narrow host port the Discord provider needs; `DICloudApp` satisfies it structurally. */
export interface IDiscordProviderHost extends IProviderHost {
    getDiscordClient(): Client;
    getFilesChannel(): TextChannel;
}

import Log from "../Log.js";

export const MAX_MB_CHUNK_SIZE = 10; // megabytes chunk size. Discord allows 10MB per file.
export const ENCRYPTION_OVERHEAD = 16; // 16 bytes for encryption metadata

export const MAX_CHUNK_SIZE = (MAX_MB_CHUNK_SIZE * 1000 * 1000) - ENCRYPTION_OVERHEAD;

export default class DiscordFileProvider extends BaseProvider {
    /** Plaintext bytes per provider chunk (and per encryption record). Defaults to the Discord limit; tests use smaller values. */
    private readonly chunkSize: number;

    constructor(app: IDiscordProviderHost, chunkSize: number = MAX_CHUNK_SIZE) {
        super(app, "discord");
        if (!Number.isInteger(chunkSize) || chunkSize <= ENCRYPTION_OVERHEAD) {
            throw new Error("Invalid provider chunk size: " + chunkSize);
        }
        this.chunkSize = chunkSize;
    }

    /** This provider's narrow host port (the app narrowed to what Discord storage needs). */
    private get discordHost(): IDiscordProviderHost {
        return this.client as IDiscordProviderHost;
    }

    /**
     * Sends one complete multipart body that already lives in a memory buffer.
     *
     * `passThroughBody` keeps `@discordjs/rest` from wrapping the body again: the buffer is handed to Bun's
     * fetch as-is. No temporary file is written, so a staged upload is read from disk exactly once (and an
     * encrypted staging file is never encrypted twice). The buffer stays valid until this call resolves,
     * which is what makes the REST layer's own retries able to resend it.
     */
    private async sendChunkBuffer(
        channel: TextChannel,
        multipartBody: Buffer,
        payloadSize: number,
        boundary: string,
        file: IFile,
        chunkNumber: number,
        isAbandoned: () => boolean,
    ): Promise<void> {
        const response = await this.discordHost.getDiscordClient().rest.post(`/channels/${channel.id}/messages`, {
            body: multipartBody,
            passThroughBody: true,
            headers: {
                "Content-Type": `multipart/form-data; boundary=${boundary}`,
                "Content-Length": String(multipartBody.length),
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
    }

    public async createRawReadStream(file: IFile, range?: IByteRange): Promise<Readable> {
        return (await (new HttpStreamPool(file, range).getDownloadStream(async (id) => {
            return (await this.discordHost.getFilesChannel().messages.fetch(id)).attachments.first()!.url;
        })));
    }

    /**
     * Uploads ciphertext (or plaintext when encryption is disabled) chunk by chunk.
     *
     * Every Discord message is one `MAX_CHUNK_SIZE` block, copied straight into the multipart body buffer as
     * the bytes arrive and sent from memory. There is no intermediate file: a staged upload therefore reads
     * its disk copy once and writes nothing else, which keeps the provider I/O at a single read. Memory per
     * running upload is bounded by one `MAX_CHUNK_SIZE` body, independent of the file size. The chunk
     * boundaries are identical to the previous implementation (`MAX_CHUNK_SIZE` bytes of the raw stream per
     * message), so `file.size` and `file.chunks` keep their old meaning.
     */
    public async createRawWriteStream(file: IFile): Promise<Writable> {
        Log.info(".createRawWriteStream() - file: " + file.name);

        const channel = this.discordHost.getFilesChannel();
        const baseName = path.parse(truncate(file.name, 15)).name;

        let chunkId = 1;
        let totalFileSize = 0;
        let abandoned = false;
        const isAbandoned = () => abandoned;

        /** One multipart body, reused for every chunk: header + room for one full payload + trailer. */
        let body: Buffer | undefined;
        let headerLength = 0;
        let trailer: Buffer | undefined;
        let boundary: string | undefined;
        let payloadSize = 0;
        let chunkOpen = false;

        // Serializes writes and the final flush. The Writable itself already invokes `_write` serially, but
        // the chain also keeps `destroy` from tearing the buffer down while a REST request still uses it.
        let chain: Promise<void> = Promise.resolve();
        const enqueue = (operation: () => Promise<void>): Promise<void> => {
            const result = chain.then(operation, operation);
            chain = result.catch(() => undefined);
            return result;
        };

        const openNextChunk = () => {
            const chunkName = `${chunkId}-${baseName}${file.encrypted ? ".enc" : ""}`;
            const envelope = createMultipartEnvelope(chunkName);
            // The payload is copied directly into its final place in the body, so no full-chunk concat is
            // needed when the chunk is sent. The buffer is reused for every chunk: only one allocation per
            // stream (and one chunk of live memory), no matter how large the file is.
            const needed = envelope.header.length + this.chunkSize + envelope.trailer.length;
            if (!body || body.length < needed) {
                body = Buffer.allocUnsafe(needed);
            }
            envelope.header.copy(body, 0);
            headerLength = envelope.header.length;
            trailer = envelope.trailer;
            boundary = envelope.boundary;
            payloadSize = 0;
            chunkOpen = true;
        };

        const sendCurrentChunk = async () => {
            const currentBody = body;
            const currentTrailer = trailer;
            const currentBoundary = boundary;
            if (!currentBody || !currentTrailer || !currentBoundary) {
                throw new Error("Provider upload: chunk buffer is not open");
            }

            const currentPayloadSize = payloadSize;
            currentTrailer.copy(currentBody, headerLength + currentPayloadSize);
            const end = headerLength + currentPayloadSize + currentTrailer.length;

            // The next chunk may overwrite the buffer only after this request has consumed it: `await` below
            // is what makes the reuse safe. The allocation is kept for the next chunk.
            payloadSize = 0;
            chunkOpen = false;

            await this.sendChunkBuffer(
                channel,
                currentBody.subarray(0, end),
                currentPayloadSize,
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
                if (!chunkOpen) {
                    openNextChunk();
                }

                const take = Math.min(data.length - offset, this.chunkSize - payloadSize);
                data.copy(body!, headerLength + payloadSize, offset, offset + take);
                payloadSize += take;
                totalFileSize += take;
                offset += take;

                if (payloadSize === this.chunkSize) {
                    await sendCurrentChunk();
                }
            }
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
                        await sendCurrentChunk();
                    }
                    file.size = totalFileSize;
                    body = undefined;
                    trailer = undefined;
                    boundary = undefined;
                    chunkOpen = false;
                }).then(
                    () => callback(),
                    (err) => callback(err instanceof Error ? err : new Error(String(err))),
                );
            },
            destroy: (err, callback) => {
                abandoned = true;
                body = undefined;
                trailer = undefined;
                boundary = undefined;
                chunkOpen = false;
                // Wait for a REST request that is already using the buffer, then report the destroy.
                enqueue(async () => undefined).then(
                    () => callback(err),
                    () => callback(err),
                );
            },
        });
    }

    public async processDeletionQueue(): Promise<void> {
        if (this.deletionQueue.length > 0) {
            const info = this.deletionQueue.shift()!;
            const channel = this.discordHost.getDiscordClient().channels.cache.get(info.channel) as TextChannel;

            Log.info(
                "[provider] Deleting message " + info.message + " in channel " + info.channel +
                " (" + this.deletionQueue.length + " left in queue)",
            );

            if (!channel) {
                Log.error("Failed to find channel: " + info.channel);
                return;
            }
            try {
                await channel.messages.delete(info.message);
                Log.info("[provider] Deleted message " + info.message + " in channel " + info.channel);
            } catch (e) {
                Log.error(e);
                Log.error("Failed to delete message: " + info.message + " in channel: " + info.channel);
            }
        }
    }

    calculateProviderMaxSize(): number {
        return this.chunkSize;
    }

    calculateSavedFileSize(): number {
        return this.chunkSize + ENCRYPTION_OVERHEAD;
    }
}
