import Log from "./Log.js";
// Bun provides a global structuredClone; no polyfill needed.
import client from "./helper/AxiosInstance.js";

import { AxiosError } from "axios";
import { IChunkInfo, IFile } from "./file/IFile.js";
import { Readable, PassThrough, Transform, type TransformCallback } from "stream";
import type { IByteRange } from "./provider/BaseProvider.js";
// import { patchEmitter } from "./helper/EventPatcher.js";


export default class HttpStreamPool {
    private chunks: IChunkInfo[];
    private totalSize: number;
    private gotSize = 0;
    private currentUrlIndex = 0;
    private userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0.0.0 Safari/537.36"
    private downloadingFileName: string;
    private isCancelled = false;
    /** Bytes to discard at the start of the selected chunks (range begins inside the first one). */
    private skipBytes = 0;
    /** Bytes to emit at most; fetching stops once this many bytes went through. */
    private byteLimit = Number.POSITIVE_INFINITY;
    private limitReached = false;

    constructor(file: IFile, range?: IByteRange, userAgent?: string) {
        file = structuredClone(file);

        this.chunks = file.chunks;
        this.totalSize = file.size;
        this.downloadingFileName = file.name;

        if (range) {
            // Fetch only the provider chunks overlapping the requested byte range of the stored stream.
            // Chunk sizes are known, so the selection is exact; the edges are trimmed while streaming.
            const total = this.chunks.reduce((sum, chunk) => sum + chunk.size, 0);
            const end = Math.min(range.end, total - 1);
            const selected: IChunkInfo[] = [];
            let offset = 0;
            let firstOffset: number | undefined;
            for (const chunk of this.chunks) {
                const chunkEnd = offset + chunk.size - 1;
                if (chunk.size > 0 && chunkEnd >= range.start && offset <= end) {
                    firstOffset ??= offset;
                    selected.push(chunk);
                }
                offset += chunk.size;
            }
            this.chunks = selected;
            this.skipBytes = firstOffset === undefined ? 0 : Math.max(0, range.start - firstOffset);
            this.byteLimit = selected.length > 0 ? Math.max(0, end - range.start + 1) : 0;
        }

        if (userAgent) {
            this.userAgent = userAgent;
        }

        Log.info("[HttpStreamPool] Downloading file: " + file.name);
    }

    public async getDownloadStream(resolver: (id: string) => Promise<string>): Promise<Readable> {
        if (this.chunks.length == 0) {
            Log.info("[HttpStreamPool] No urls to download, returning empty stream");
            return Readable.from([]);
        }

        const stream = new PassThrough();
        const trim = new ByteRangeTrimTransform(this.skipBytes, this.byteLimit);
        // Attached once: each attachment pipes into the same trim in turn, and trim pipes onward here.
        trim.pipe(stream, { end: false });
        let currentSource: Readable | undefined;
        trim.once("limit", () => {
            // The requested range is complete: stop fetching this attachment and any later ones.
            this.limitReached = true;
            currentSource?.destroy();
            this.cleanupStream(stream);
        });
        const next = async () => {
            if (this.isCancelled || this.limitReached) { // extra check against race conditions, since we are using async functions.
                Log.info("[HttpStreamPool] Downloading cancelled: " + this.downloadingFileName);
                this.cleanupStream(stream);
                return;
            }

            if (this.currentUrlIndex >= this.chunks.length) {
                Log.info("[HttpStreamPool] Downloading finished: " + this.downloadingFileName);
                // patchEmitter(stream, "HttpStreamPool", [/progress/]);
                this.cleanupStream(stream);
                return;
            }

            if (stream.closed || stream.destroyed) {
                Log.info("[HttpStreamPool] Stream closed; aborting");
                this.cleanupStream(stream);
                return;
            }

            try {
                if (this.isCancelled) {
                    Log.info("[HttpStreamPool] Download cancelled before starting chunk");
                    this.cleanupStream(stream);
                    return;
                }

                // Log.info("Resolving attachment URL for message: " + this.chunks[this.currentUrlIndex].id);
                const url = await resolver(this.chunks[this.currentUrlIndex].id);

                const res = await client.get<Readable>(url, {
                    responseType: "stream",
                    headers: {
                        "User-Agent": this.userAgent,
                    },
                    timeout: 10000,
                });

                res.data.on("data", (chunk: Buffer) => {
                    this.gotSize += chunk.length;
                    const progress = this.totalSize > 0 ? this.gotSize / this.totalSize : 0;
                    stream.emit("progress", this.gotSize, this.totalSize, progress);
                });

                res.data.on("end", () => {
                    this.currentUrlIndex++;
                    next();
                });

                res.data.on("error", (err: Error) => {
                    this.handleError(err, stream);
                });

                currentSource = res.data;
                res.data.pipe(trim, { end: false });
            } catch (err) {
                this.handleError(err, stream);
            }
        };

        next();
        return stream;
    }

    private handleError(err: unknown, stream: PassThrough) {
        if (err instanceof AxiosError && err.code === 'ECONNABORTED') {
            Log.error("[HttpStreamPool] Request timeout:", err.message);
            stream.emit("error", new Error("Request timeout"));
        } else {
            Log.error("[HttpStreamPool] Error:", err);
            stream.emit("error", err instanceof Error ? err : new Error("Unknown error occurred"));
        }
        this.cleanupStream(stream);
    }

    private cleanupStream(stream: PassThrough) {
        stream.end();
        this.cancelDownload();
    }

    public cancelDownload() {
        this.isCancelled = true;
    }
}
/**
 * Drops the first `skip` bytes and passes at most `limit` bytes after them, chunk by chunk. Once the
 * limit is emitted it fires `limit` so the pool can stop downloading further attachments.
 */
class ByteRangeTrimTransform extends Transform {
    private skipped = 0;
    private sent = 0;
    private done = false;

    constructor(private readonly skip: number, private readonly limit: number) {
        super();
    }

    override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
        if (this.done) {
            return callback();
        }
        let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        if (this.skipped < this.skip) {
            const drop = Math.min(buf.length, this.skip - this.skipped);
            buf = buf.subarray(drop);
            this.skipped += drop;
        }
        if (buf.length > 0 && this.sent < this.limit) {
            const take = Math.min(buf.length, this.limit - this.sent);
            this.sent += take;
            this.push(buf.subarray(0, take));
            if (this.sent >= this.limit) {
                this.done = true;
                this.push(null);
                this.emit("limit");
            }
        }
        callback();
    }
}
