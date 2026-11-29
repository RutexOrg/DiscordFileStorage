import crypto from "crypto";
import { makeData, makeArea, startUpload, writeToWriter, endWriter, sleep } from "./_helpers.js";

/**
 * Memory probe for the large-file test of staging.spec.ts. The test runs it in a child process with
 * --expose-gc, so the measurement starts from a clean process and garbage can be collected on demand
 * (an RSS assertion inside a long-running test process is at the mercy of the garbage collector).
 *
 * It uploads the same file twice. The live memory (after a collection) must not depend on the file size,
 * and the second upload must not leave anything behind either.
 *
 * Usage: node --expose-gc out/tests/_memoryProbe.js <sizeInBytes>
 * Output: one JSON line on stdout.
 */
export interface MemoryProbeResult {
    phase: string;
    size: number;
    /** Bytes the provider had when the client finished sending (first upload). */
    receivedBeforeEnd: number;
    /** Largest single write seen by the provider stream. */
    maxWriteSize: number;
    chunks: number;
    publishedSize: number | undefined;
    /** Live memory added by the upload, measured after a full garbage collection. */
    arrayBuffersGrowth: number;
    heapUsedGrowth: number;
    /** Live array buffers added by a second upload of the same size, compared to after the first one. */
    arrayBuffersSecondUploadDelta: number;
    expectedHash: string;
    providerHash: string | undefined;
}

type GarbageCollector = () => void;

/** A full collection plus a short pause, so freed backing stores are returned before measuring. */
async function collect(gc: GarbageCollector): Promise<NodeJS.MemoryUsage> {
    gc();
    gc();
    await sleep(50);
    gc();
    return process.memoryUsage();
}

async function upload(
    area: ReturnType<typeof makeArea>["area"],
    provider: ReturnType<typeof makeArea>["provider"],
    volume: ReturnType<typeof makeArea>["volume"],
    filePath: string,
    data: Buffer,
) {
    volume.addPlaceholder(filePath);
    const upload = await startUpload(area, { targetPath: filePath, declaredSize: data.length, hooks: volume.hooksFor(provider, () => true) });
    // 512 KiB every ms: a fast client (~4 Gbit/s), still far from memory speed
    await writeToWriter(upload.writer, data, 512 * 1024, 1);
    const receivedBeforeEnd = provider.bytesOf(upload.session.file);
    await endWriter(upload.writer);
    const phase = await upload.session.settled;
    return { ...upload, phase, receivedBeforeEnd };
}

async function main(): Promise<void> {
    const size = Number(process.argv[2]);
    const gc = (globalThis as { gc?: GarbageCollector }).gc;
    if (!gc) {
        throw new Error("The memory probe needs --expose-gc");
    }

    const { area, provider, volume } = makeArea({ readBlockSize: 256 * 1024 });
    provider.retainData = false; // measure the pipeline, not the fake provider's storage
    await area.init();
    const data = makeData(size, 3);

    const before = await collect(gc);
    const first = await upload(area, provider, volume, "/disk/big.bin", data);
    const afterFirst = await collect(gc);

    const second = await upload(area, provider, volume, "/disk/big-2.bin", data);
    const afterSecond = await collect(gc);

    const result: MemoryProbeResult = {
        phase: first.phase,
        size,
        receivedBeforeEnd: first.receivedBeforeEnd,
        maxWriteSize: provider.maxWriteSize,
        chunks: first.session.file.chunks.length,
        publishedSize: volume.get("/disk/big.bin")?.size,
        arrayBuffersGrowth: afterFirst.arrayBuffers - before.arrayBuffers,
        heapUsedGrowth: afterFirst.heapUsed - before.heapUsed,
        arrayBuffersSecondUploadDelta: afterSecond.arrayBuffers - afterFirst.arrayBuffers,
        expectedHash: crypto.createHash("sha256").update(data).digest("hex"),
        providerHash: provider.hashOf(first.session.file),
    };
    if (second.phase !== "committed") {
        throw new Error("Second upload of the probe ended as " + second.phase);
    }
    await area.stop();
    // Wait for the pipe to flush: process.exit() drops stdout that was not handed over yet.
    process.stdout.write(JSON.stringify(result) + "\n", () => process.exit(0));
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
