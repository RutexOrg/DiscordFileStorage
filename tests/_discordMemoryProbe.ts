import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import DiscordFileProvider, { ENCRYPTION_OVERHEAD, MAX_CHUNK_SIZE } from "../src/provider/DiscordFileProvider.js";
import StagingArea from "../src/staging/StagingArea.js";
import { createVFile, IChunkInfo, IFile } from "../src/file/IFile.js";

/**
 * Memory probe for the real `DiscordFileProvider` (streaming encryption, in-memory multipart chunks,
 * REST upload), with a fake REST endpoint instead of the network. The fake consumes the body in blocks,
 * hashing only the payload, then waits before acking.
 *
 * This is deliberately separate from `_memoryProbe.ts`: the fake provider used by the staging unit tests
 * bypasses the two layers that dominate the memory profile (encryption buffers and the Discord chunk
 * buffer), so it cannot catch regressions there.
 *
 * Usage: node --expose-gc tests/_discordMemoryProbe.ts <sizeInBytes> <enc|plain>
 * Output: one JSON line on stdout.
 */
export interface DiscordMemoryProbeResult {
    size: number;
    encrypt: boolean;
    phase: string;
    sends: number;
    sentBytes: number;
    chunks: number;
    discardedChunks: number;
    /** Bytes the provider reports for the file (ciphertext size when encrypted). */
    publishedSize: number | undefined;
    /** Size the provider must have sent: plaintext plus one AES-GCM tag per encrypted record. */
    expectedStoredSize: number;
    /** Largest single upload the fake Discord saw. */
    maxSendSize: number;
    peakRss: number;
    peakArrayBuffers: number;
    peakHeapUsed: number;
    beforeRss: number;
    beforeArrayBuffers: number;
    afterRss: number;
    afterArrayBuffers: number;
    afterHeapUsed: number;
    expectedHash: string;
    providerHash: string;
}

type GarbageCollector = () => void;

const MiB = 1024 * 1024;

function resolveGc(): GarbageCollector {
    const globalGc = (globalThis as { gc?: GarbageCollector }).gc;
    if (globalGc) {
        return globalGc;
    }
    const bunGc = (globalThis as { Bun?: { gc?: (force: boolean) => void } }).Bun?.gc;
    if (bunGc) {
        return () => bunGc(true);
    }
    throw new Error("The provider memory probe needs --expose-gc");
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits for stdout to accept the whole line, so process.exit() after cleanup cannot truncate it. */
function writeLine(line: string): Promise<void> {
    return new Promise((resolve) => process.stdout.write(line, () => resolve()));
}

async function collect(gc: GarbageCollector): Promise<NodeJS.MemoryUsage> {
    gc();
    gc();
    await sleep(50);
    gc();
    return process.memoryUsage();
}

async function main(): Promise<void> {
    const size = Number(process.argv[2]);
    const encrypt = process.argv[3] !== "plain";
    if (!Number.isFinite(size) || size < 0) {
        throw new Error("Invalid size: " + process.argv[2]);
    }

    const gc = resolveGc();
    const expectedHash = crypto.createHash("sha256");
    const sentHash = crypto.createHash("sha256");
    const peak = { rss: 0, arrayBuffers: 0, heapUsed: 0 };
    const sample = () => {
        const usage = process.memoryUsage();
        peak.rss = Math.max(peak.rss, usage.rss);
        peak.arrayBuffers = Math.max(peak.arrayBuffers, usage.arrayBuffers);
        peak.heapUsed = Math.max(peak.heapUsed, usage.heapUsed);
    };

    let sends = 0;
    let sentBytes = 0;
    let maxSendSize = 0;
    let messageId = 0;

    /**
     * Consumes a multipart body chunk by chunk, without materializing a second copy of the file part.
     * Only the payload bytes are counted and hashed; the envelope is skipped. This is what makes the probe
     * measure the provider rather than a test-side copy.
     */
    const consumeMultipart = async (body: Buffer | Uint8Array | Blob, contentType: string | undefined): Promise<number> => {
        const match = contentType ? /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType) : null;
        const boundary = match?.[1] ?? match?.[2];
        if (!boundary) {
            throw new Error("Probe: REST request has no multipart boundary");
        }

        const marker = Buffer.from("\r\n--" + boundary);

        if (!(body instanceof Blob)) {
            // A Buffer body is what Bun's fetch receives from the provider. Read the payload in place: the
            // probe must measure the upload path, not an extra copy made by the fake REST endpoint.
            const view = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
            const headerEnd = view.indexOf("\r\n\r\n");
            if (headerEnd === -1) {
                throw new Error("Probe: multipart body has no header");
            }
            const payloadStart = headerEnd + 4;
            const payloadEnd = view.indexOf(marker, payloadStart);
            if (payloadEnd === -1) {
                throw new Error("Probe: multipart body has no trailer");
            }
            const payloadBuffer = view.subarray(payloadStart, payloadEnd);
            sentHash.update(payloadBuffer);
            sample();
            return payloadBuffer.length;
        }

        // A Blob body (an old file-backed upload) is streamed; only the small carry is copied.
        const slices = async function* (data: Blob): AsyncGenerator<Buffer> {
            for await (const value of data.stream()) {
                yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            }
        };

        let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
        let headerDone = false;
        let payload = 0;
        let finished = false;
        const emit = (data: Buffer) => {
            if (data.length === 0) {
                return;
            }
            payload += data.length;
            sentHash.update(data);
        };

        for await (const value of slices(body)) {
            let buffer = carry.length > 0 ? Buffer.concat([carry, value]) : value;
            carry = Buffer.alloc(0);

            if (!headerDone) {
                const headerEnd = buffer.indexOf("\r\n\r\n");
                if (headerEnd === -1) {
                    carry = buffer;
                    sample();
                    continue;
                }
                buffer = buffer.subarray(headerEnd + 4);
                headerDone = true;
            }

            if (!finished) {
                const payloadEnd = buffer.indexOf(marker);
                if (payloadEnd === -1) {
                    const keep = marker.length - 1;
                    if (buffer.length > keep) {
                        emit(buffer.subarray(0, buffer.length - keep));
                        carry = buffer.subarray(buffer.length - keep);
                    } else {
                        carry = buffer;
                    }
                } else {
                    emit(buffer.subarray(0, payloadEnd));
                    finished = true;
                }
            }

            sample();
        }

        if (!headerDone) {
            throw new Error("Probe: multipart body has no header");
        }
        return payload;
    };

    const fakeRest = {
        post: async (route: string, options: { body?: unknown; headers?: Record<string, string> }) => {
            if (!/^\/channels\/[^/]+\/messages$/.test(route)) {
                throw new Error("Probe: unexpected REST route " + route);
            }
            const body = options.body as Buffer | Uint8Array | Blob;
            const contentType = options.headers?.["Content-Type"];
            const payload = await consumeMultipart(body, contentType);

            sends++;
            sentBytes += payload;
            maxSendSize = Math.max(maxSendSize, payload);
            sample();
            await sleep(25);
            sample();
            return { id: "message-" + ++messageId, attachments: [] };
        },
    };

    // The provider builds its own transport from the client + channel supplier, exactly as in
    // production; the fake client/channel below stand in for discord.js.
    const fakeChannel = {
        id: "files-channel",
        messages: {
            fetch: async () => { throw new Error("Probe: downloads are not exercised"); },
            delete: async () => undefined,
        },
    };
    const transport = {
        postFilesChannelMessage: async (multipartBody: Buffer, boundary: string) => {
            const response = await fakeRest.post("/channels/files-channel/messages", {
                body: multipartBody,
                headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
            });
            return response.id;
        },
        fetchFilesChannelAttachmentUrl: async () => "url",
        deleteChannelMessage: async () => undefined,
    };
    const provider = new DiscordFileProvider(
        transport as never,
        { password: "provider-memory-probe", enabled: encrypt },
    );
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dicloud-provider-memory-"));
    const area = new StagingArea(
        { directory, fallbackDirectories: [], readBlockSize: MiB, flushRetryDelayMs: 10, idleTimeoutMs: 0 },
        provider,
    );

    try {
        await area.init();
        const file: IFile = createVFile("probe.bin", 0, encrypt);
        const discarded: IChunkInfo[] = [];
        const hooks = {
            onCommit: () => undefined,
            onRollback: (_session: unknown, _error: Error) => undefined,
            onDiscardChunks: (chunks: IChunkInfo[]) => { discarded.push(...chunks); },
        };

        const session = await area.startUpload({
            targetPath: "/probe/big.bin",
            declaredSize: size,
            file,
            hooks,
        });
        const writer = session.createWriter();

        const before = await collect(gc);
        const sampler = setInterval(sample, 5);
        (sampler as unknown as { unref?: () => void }).unref?.();

        const blockSize = MiB;
        let seed = 0x12345678;
        for (let offset = 0; offset < size; offset += blockSize) {
            const length = Math.min(blockSize, size - offset);
            const block = Buffer.allocUnsafe(length);
            for (let i = 0; i < length; i++) {
                // xorshift keeps the source data out of the measured baseline: no full-file buffer exists.
                seed ^= seed << 13;
                seed ^= seed >>> 17;
                seed ^= seed << 5;
                block[i] = seed & 0xff;
            }
            expectedHash.update(block);
            await new Promise<void>((resolve, reject) => {
                writer.write(block, (error) => (error ? reject(error) : resolve()));
            });
            sample();
        }
        await new Promise<void>((resolve, reject) => {
            writer.end((error?: Error | null) => (error ? reject(error) : resolve()));
        });

        const phase = await session.settled;
        sample();
        clearInterval(sampler);

        const after = await collect(gc);
        const records = size === 0 ? 0 : Math.ceil(size / MAX_CHUNK_SIZE);

        await writeLine(JSON.stringify({
            size,
            encrypt,
            phase,
            sends,
            sentBytes,
            chunks: session.file.chunks.length,
            discardedChunks: discarded.length,
            publishedSize: session.file.size,
            expectedStoredSize: size + (encrypt ? ENCRYPTION_OVERHEAD * records : 0),
            maxSendSize,
            peakRss: peak.rss,
            peakArrayBuffers: peak.arrayBuffers,
            peakHeapUsed: peak.heapUsed,
            beforeRss: before.rss,
            beforeArrayBuffers: before.arrayBuffers,
            afterRss: after.rss,
            afterArrayBuffers: after.arrayBuffers,
            afterHeapUsed: after.heapUsed,
            expectedHash: expectedHash.digest("hex"),
            providerHash: sentHash.digest("hex"),
        }) + "\n");
    } finally {
        await area.stop().catch(() => undefined);
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

main().then(
    () => process.exit(0),
    (err) => {
        console.error(err);
        process.exit(1);
    },
);
