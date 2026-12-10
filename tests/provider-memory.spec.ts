import { execFile } from "child_process";
import path from "path";
import { assert } from "./assert";
import { test } from "./_helpers.js";
import { MAX_CHUNK_SIZE } from "../src/provider/DiscordFileProvider.js";
import type { DiscordMemoryProbeResult } from "./_discordMemoryProbe.js";

const MiB = 1024 * 1024;
/** Discord's per-file limit; the provider may use at most this much for one upload. */
const DISCORD_FILE_LIMIT = 10_000_000;

/**
 * Runs `_discordMemoryProbe.ts` in a fresh process with a forced GC. The probe uploads through the real
 * `DiscordFileProvider` (encryption and MutableBuffer included) with a fake Discord channel, so the peak
 * here reflects the layers the staging tests intentionally replace with `FakeProvider`.
 */
function runProviderProbe(size: number, encrypt: boolean): Promise<DiscordMemoryProbeResult> {
    return new Promise((resolve, reject) => {
        execFile(
            process.execPath,
            ["--expose-gc", path.join(__dirname, "_discordMemoryProbe.ts"), String(size), encrypt ? "enc" : "plain"],
            { timeout: 120_000, maxBuffer: 4 * MiB },
            (err, stdout, stderr) => {
                if (err) {
                    reject(new Error("Provider memory probe failed: " + err.message + "\n" + stderr));
                    return;
                }
                const line = stdout.trim().split("\n").pop();
                if (!line) {
                    reject(new Error("Provider memory probe printed no result: " + JSON.stringify(stdout)));
                    return;
                }
                try {
                    resolve(JSON.parse(line) as DiscordMemoryProbeResult);
                } catch (parseErr) {
                    reject(new Error("Provider memory probe printed invalid JSON: " + line));
                }
            },
        );
    });
}

function assertCommitted(result: DiscordMemoryProbeResult): void {
    assert.is(result.phase, "committed");
    assert.is(result.sentBytes, result.expectedStoredSize);
    assert.is(result.publishedSize, result.expectedStoredSize);
    assert.is(result.discardedChunks, 0);
    assert.ok(result.maxSendSize <= DISCORD_FILE_LIMIT);
    assert.ok(result.maxSendSize > 8 * MiB, "the provider should fill its chunks, got " + result.maxSendSize);
    // The disk spool must keep the previous metadata layout: sequential cuts of exactly MAX_CHUNK_SIZE.
    assert.is(result.maxSendSize, MAX_CHUNK_SIZE, "a full chunk must stay MAX_CHUNK_SIZE bytes");
    assert.is(result.chunks, Math.ceil(result.sentBytes / MAX_CHUNK_SIZE), "chunk count must match the stored size");
    // A completed upload must not leave the file behind in memory.
    assert.ok(result.afterArrayBuffers <= 32 * MiB, "arrayBuffers after GC: " + result.afterArrayBuffers);
    assert.ok(result.afterHeapUsed <= 64 * MiB, "heapUsed after GC: " + result.afterHeapUsed);
}

test("discord provider memory: encrypted peak is bounded and does not grow with file size", async () => {
    const small = await runProviderProbe(32 * MiB, true);
    const large = await runProviderProbe(128 * MiB, true);
    assertCommitted(small);
    assertCommitted(large);

    // Live buffers are a handful of 10 MiB records, not a function of the file size. The bounds are
    // intentionally loose (measured ~52 MiB and ~76 MiB) but catch a regression to per-file buffering.
    assert.ok(large.peakArrayBuffers <= 160 * MiB, "peak arrayBuffers: " + large.peakArrayBuffers);
    assert.ok(
        large.peakArrayBuffers <= small.peakArrayBuffers + 64 * MiB,
        "peak arrayBuffers grew with the file: " + small.peakArrayBuffers + " -> " + large.peakArrayBuffers,
    );
    // RSS is more runtime/GC dependent, so this is only a sanity ceiling against hundreds of MiB of churn.
    assert.ok(large.peakRss <= 768 * MiB, "peak RSS: " + large.peakRss);
}, 120_000);

test("discord provider memory: unencrypted peak is bounded and does not grow with file size", async () => {
    const small = await runProviderProbe(32 * MiB, false);
    const large = await runProviderProbe(128 * MiB, false);
    assertCommitted(small);
    assertCommitted(large);

    assert.is(large.providerHash, large.expectedHash, "content must reach Discord unchanged");
    // Without encryption there is only the chunk buffer plus the REST copy.
    assert.ok(large.peakArrayBuffers <= 96 * MiB, "peak arrayBuffers: " + large.peakArrayBuffers);
    assert.ok(
        large.peakArrayBuffers <= small.peakArrayBuffers + 64 * MiB,
        "peak arrayBuffers grew with the file: " + small.peakArrayBuffers + " -> " + large.peakArrayBuffers,
    );
    assert.ok(large.peakRss <= 640 * MiB, "peak RSS: " + large.peakRss);
}, 120_000);
