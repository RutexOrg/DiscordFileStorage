import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import DiscordFileProvider, { ENCRYPTION_OVERHEAD, MAX_CHUNK_SIZE } from "../src/provider/DiscordFileProvider.js";
import StagingArea from "../src/staging/StagingArea.js";
import { createVFile, IChunkInfo, IFile } from "../src/file/IFile.js";

/**
 * Memory probe for the real `DiscordFileProvider` (encryption, MutableBuffer, 10 MiB chunking), with a
 * fake Discord channel instead of the network. The fake `send` behaves like the REST layer: it hashes and
 * copies the payload it is given, then waits before acknowledging the request.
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

    const channel = {
        id: "files-channel",
        send: async (options: { files: Array<{ attachment: Buffer }> }) => {
            const data = options.files[0].attachment;
            sends++;
            sentBytes += data.length;
            maxSendSize = Math.max(maxSendSize, data.length);
            sentHash.update(data);
            sample();
            // Discord.js wraps the buffer in a Blob/FormData before the network write; that layer makes
            // its own snapshot. Keep it alive across the simulated network delay, like a real request.
            const copy = Buffer.from(data);
            sample();
            await sleep(25);
            if (copy.length !== data.length) {
                throw new Error("Fake Discord: payload changed while the send was in flight");
            }
            sample();
            return { id: "message-" + ++messageId };
        },
    };

    const app = {
        getEncryptPassword: () => "provider-memory-probe",
        shouldEncryptFiles: () => encrypt,
        getFilesChannel: () => channel,
        getDiscordClient: () => ({ channels: { cache: new Map() } }),
    };
    const provider = new DiscordFileProvider(app as never);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dicloud-provider-memory-"));
    const area = new StagingArea(
        { directory, readBlockSize: MiB, flushRetryDelayMs: 10, idleTimeoutMs: 0 },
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
