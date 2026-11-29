import { execFile } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as assert from "uvu/assert";

import RangeSet from "../src/staging/RangeSet.js";
import StagedUpload from "../src/staging/StagedUpload.js";
import StagingArea from "../src/staging/StagingArea.js";
import { DEFAULT_STAGING_OPTIONS, UploadAbortedError } from "../src/staging/types.js";
import type { MemoryProbeResult } from "./_memoryProbe.js";
import {
    FakeProvider,
    destroyWriter,
    endWriter,
    expectRejection,
    listFiles,
    makeArea,
    makeData,
    sleep,
    startUpload,
    test,
    uncaughtExceptions,
    unhandledRejections,
    waitFor,
    writeToWriter,
} from "./_helpers.js";


const KiB = 1024;
const MiB = 1024 * 1024;

function hash(data: Buffer): string {
    return crypto.createHash("sha256").update(data).digest("hex");
}

function readManifest(session: StagedUpload) {
    return JSON.parse(fs.readFileSync(session.manifestPath, "utf8"));
}

/** Runs the memory probe (a 64 MiB upload in a fresh process) and returns its measurements. */
function runMemoryProbe(size: number): Promise<MemoryProbeResult> {
    return new Promise((resolve, reject) => {
        execFile(
            process.execPath,
            ["--expose-gc", path.join(__dirname, "_memoryProbe.js"), String(size)],
            { timeout: 60_000 },
            (err, stdout, stderr) => {
                if (err) {
                    reject(new Error("Memory probe failed: " + err.message + "\n" + stderr));
                    return;
                }
                try {
                    resolve(JSON.parse(stdout.trim().split("\n").pop()!) as MemoryProbeResult);
                } catch (parseErr) {
                    reject(new Error("Memory probe printed no result: " + JSON.stringify(stdout)));
                }
            },
        );
    });
}

/* ----------------------------------------------------------------------------------------- */
/* RangeSet                                                                                  */
/* ----------------------------------------------------------------------------------------- */

test("RangeSet merges adjacent ranges and knows its prefix", () => {
    const ranges = new RangeSet();
    assert.is(ranges.count, 0);
    assert.is(ranges.length, 0);
    assert.is(ranges.prefixLength, 0);

    ranges.add(5, 10);
    ranges.add(0, 5); // adjacent to the first range: one interval [0, 10)
    ranges.add(10, 12);
    assert.equal(ranges.toJSON(), [[0, 12]]);
    assert.is(ranges.prefixLength, 12);
    assert.is(ranges.length, 12);

    ranges.add(20, 25); // a gap
    assert.equal(ranges.toJSON(), [[0, 12], [20, 25]]);
    assert.is(ranges.prefixLength, 12);
    assert.is(ranges.length, 17);
    assert.ok(ranges.contains(24));
    assert.ok(ranges.contains(11));
    assert.not.ok(ranges.contains(15));

    ranges.add(12, 20); // the gap closes
    assert.equal(ranges.toJSON(), [[0, 25]]);
    ranges.add(30, 30); // empty ranges are ignored
    assert.is(ranges.count, 1);

    const copy = RangeSet.fromJSON(ranges.toJSON());
    assert.equal(copy.toJSON(), [[0, 25]]);
    assert.equal(RangeSet.fromJSON(undefined).toJSON(), []);
    copy.clear();
    assert.is(copy.count, 0);
    assert.is(copy.prefixLength, 0);
});

/* ----------------------------------------------------------------------------------------- */
/* Happy path                                                                                */
/* ----------------------------------------------------------------------------------------- */

test("upload is flushed to the provider while the body arrives and the staged file is deleted on commit", async () => {
    const { area, provider, directory, volume } = makeArea();
    await area.init();
    const data = makeData(2.5 * MiB, 7);
    const filePath = "/disk/file.bin";
    volume.addPlaceholder(filePath);
    let entryCreatedByUpload = true;
    const hooks = volume.hooksFor(provider, () => entryCreatedByUpload);

    const { session, writer } = await startUpload(area, { targetPath: filePath, declaredSize: data.length, hooks });
    assert.is(session.phase, "receiving");
    assert.is(area.getLive(filePath), session);
    assert.equal(listFiles(directory), [session.id + ".json", session.id + ".part"].sort());
    assert.equal(readManifest(session).ranges, []);

    await writeToWriter(writer, data.subarray(0, 700 * KiB), 128 * KiB, 2);

    // disk -> provider runs in parallel with network -> disk: the provider stream exists and already gets data
    // although the client is far from done
    assert.is(provider.createCalls.length, 1);
    assert.ok(provider.createCalls[0].file === session.file);
    await waitFor(() => provider.bytesOf(session.file) >= 256 * KiB, 2000, "provider receiving bytes during the upload");
    assert.is(session.phase, "receiving");

    await writeToWriter(writer, data.subarray(700 * KiB), 128 * KiB, 2);
    await endWriter(writer);

    assert.is(await session.settled, "committed");
    assert.is(session.finalSize, data.length);
    assert.equal(volume.commits, [filePath]);
    assert.equal(volume.rollbacks, []);
    const published = volume.get(filePath)!;
    assert.ok(published === session.file);
    assert.is(published.size, data.length);
    assert.equal(published.chunks.map((chunk) => chunk.size), [MiB, MiB, 0.5 * MiB]);
    assert.equal(hash(provider.contentsOf(published)), hash(data));

    // "when the file is uploaded - delete it from disk": both staged file and manifest are gone right away
    await waitFor(() => listFiles(directory).length === 0, 2000, "staged file removed after commit");
    assert.is(area.getRetained().length, 0);
    assert.is(area.getLive(filePath), undefined);
    assert.equal(volume.discarded, []);
    await area.stop();
});

test("empty file: sealed with zero bytes, committed with no chunks", async () => {
    const { area, provider, volume } = makeArea();
    await area.init();
    const filePath = "/disk/empty.bin";
    volume.addPlaceholder(filePath);
    const { session, writer } = await startUpload(area, { targetPath: filePath, declaredSize: 0, hooks: volume.hooksFor(provider, () => true) });
    await endWriter(writer);
    assert.is(await session.settled, "committed");
    assert.is(volume.get(filePath)!.size, 0);
    assert.equal(volume.get(filePath)!.chunks, []);
    await area.stop();
});

test("large file: one block in memory, data reaches the provider before the request ends", async () => {
    const size = 64 * MiB;
    // Measured in a fresh child process with a forced garbage collection, see _memoryProbe.ts.
    const probe = await runMemoryProbe(size);
    assert.is(probe.phase, "committed");
    assert.is(probe.publishedSize, size);
    assert.is(probe.chunks, 64);
    assert.is(probe.providerHash, probe.expectedHash, "content at the provider");
    // the provider had (almost) the whole file at the moment the client was done sending
    assert.ok(probe.receivedBeforeEnd >= size - 4 * MiB, "provider should follow the writer, got " + probe.receivedBeforeEnd);
    // the flusher hands the provider one block at a time, never the whole file
    assert.ok(probe.maxWriteSize <= 256 * KiB, "max write was " + probe.maxWriteSize);
    // Memory does not depend on the file size: after the upload nothing of the 64 MiB is alive
    // (a pipeline that buffered the file would keep it, or its garbage, until the commit).
    assert.ok(probe.arrayBuffersGrowth < 2 * MiB, "live array buffers grew by " + probe.arrayBuffersGrowth);
    assert.ok(probe.heapUsedGrowth < 4 * MiB, "JS heap grew by " + probe.heapUsedGrowth);
    // ... and a second upload of the same size leaves nothing behind either: the first one was released
    assert.ok(probe.arrayBuffersSecondUploadDelta < 2 * MiB, "second upload left " + probe.arrayBuffersSecondUploadDelta + " bytes of array buffers");
});

/* ----------------------------------------------------------------------------------------- */
/* Cancellation, TTL, errors                                                                 */
/* ----------------------------------------------------------------------------------------- */

test("cancelled upload: rolls back, never commits, keeps the partial for the TTL and deletes it afterwards", async () => {
    const { area, provider, directory, volume } = makeArea({ ttlMs: 1000 });
    await area.init();
    const data = makeData(3 * MiB, 11);
    const filePath = "/disk/cancelled.bin";
    volume.addPlaceholder(filePath);
    let entryCreatedByUpload = true;
    const { session, writer } = await startUpload(area, { targetPath: filePath, declaredSize: data.length, hooks: volume.hooksFor(provider, () => entryCreatedByUpload) });

    await writeToWriter(writer, data.subarray(0, 2.6 * MiB), 128 * KiB);
    const written = session.committedBytes;
    assert.is(written, Math.floor(2.6 * MiB));
    await waitFor(() => session.file.chunks.length >= 1, 2000, "provider received a chunk before the cancel");
    const chunksAtProvider = session.file.chunks.length;

    // The client goes away. webdav-server neither ends nor destroys the stream, the request watcher does:
    destroyWriter(writer, new UploadAbortedError("Client aborted the request"));
    assert.is(await session.settled, "aborted");
    assert.ok(session.abortReason instanceof UploadAbortedError);
    assert.ok(writer.destroyed);

    // the placeholder is gone, nothing was published
    await waitFor(() => volume.rollbacks.length === 1, 2000, "rollback hook");
    assert.not.ok(volume.exists(filePath));
    assert.equal(volume.commits, []);
    assert.is(area.getLive(filePath), undefined);

    // every chunk that had reached the provider for the abandoned attempt is queued for deletion exactly once
    await waitFor(() => volume.discarded.length >= chunksAtProvider, 2000, "chunks of the abandoned attempt handed back");
    assert.equal(volume.discarded.length, chunksAtProvider);
    assert.equal(session.file.chunks, []);
    await provider.processDeletionQueue();
    assert.equal(provider.deletedChunkIds.sort(), volume.discarded.map((chunk) => chunk.id).sort());

    // the partial stays on disk (manifest included) so a resumed upload could reuse it
    const retained = area.getRetained();
    assert.is(retained.length, 1);
    assert.ok(retained[0] === session);
    assert.ok(fs.existsSync(session.filePath));
    await session.persistManifest(); // the manifest write started by the abort is asynchronous
    const manifest = readManifest(session);
    assert.is(manifest.version, 1);
    assert.is(manifest.id, session.id);
    assert.is(manifest.targetPath, filePath);
    assert.is(manifest.declaredSize, data.length);
    assert.is(manifest.sealed, false);
    assert.equal(manifest.ranges, [[0, written]]);

    // "delete the file after ~2 minutes without fs access": not before the TTL, gone right after.
    // The sweeper runs every few seconds in production, so "now" is passed explicitly here.
    assert.is(await area.sweep(session.lastAccessAt + 800), 0);
    assert.ok(fs.existsSync(session.filePath));
    assert.is(await area.sweep(session.lastAccessAt + 1000), 1);
    await waitFor(() => listFiles(directory).length === 0, 2000, "staged files removed after the TTL");
    assert.is(area.getRetained().length, 0);
    await area.stop();
});

test("TTL counts from the last access: a read keeps the partial alive", async () => {
    const ttlMs = 200;
    const { area, provider, volume } = makeArea({ ttlMs, sweepIntervalMs: 3_600_000 });
    await area.init();
    const filePath = "/disk/touched.bin";
    volume.addPlaceholder(filePath);
    const { session, writer } = await startUpload(area, { targetPath: filePath, declaredSize: null, hooks: volume.hooksFor(provider, () => true) });
    await writeToWriter(writer, makeData(64 * KiB, 5));
    destroyWriter(writer, new UploadAbortedError("cancelled"));
    assert.is(await session.settled, "aborted");

    // The sweeper runs every few seconds in production and sees a file at an arbitrary moment, so "now" is
    // passed explicitly. One millisecond before the deadline the file is still there:
    const lastAccess = session.lastAccessAt;
    assert.is(await area.sweep(lastAccess + ttlMs - 1), 0);
    assert.ok(fs.existsSync(session.filePath));

    // Somebody (the search stub, a resumed upload) reads the file: every access restarts the clock, so the
    // deadline that was about to pass no longer applies.
    await sleep(5);
    session.touch();
    assert.ok(session.lastAccessAt > lastAccess);
    assert.is(await area.sweep(lastAccess + ttlMs), 0);
    assert.ok(fs.existsSync(session.filePath));
    assert.is(await area.sweep(session.lastAccessAt + ttlMs - 1), 0);
    // ... and it is deleted only when nobody touched it for a full TTL again
    assert.is(await area.sweep(session.lastAccessAt + ttlMs), 1);
    await waitFor(() => !fs.existsSync(session.filePath), 2000, "staged file removed after the TTL");
    assert.is(area.getRetained().length, 0);
    await area.stop();
});

test("a newer upload of the same path supersedes the older one; no interleaving, newest wins", async () => {
    const { area, provider, volume } = makeArea();
    await area.init();
    const filePath = "/disk/twice.bin";
    volume.addPlaceholder(filePath);
    let firstOwnsPlaceholder = true;
    const first = await startUpload(area, { targetPath: filePath, declaredSize: 3 * MiB, hooks: volume.hooksFor(provider, () => firstOwnsPlaceholder) });
    await writeToWriter(first.writer, makeData(1.2 * MiB, 1), 64 * KiB);
    await waitFor(() => first.session.file.chunks.length >= 1, 2000, "first chunk of the first upload at the provider");
    const chunksAtProvider = first.session.file.chunks.length;

    // exactly what a second PUT of the same path does first
    assert.ok(area.supersede(filePath));
    assert.is(await first.session.settled, "aborted");
    assert.match(first.session.abortReason!.message, /Superseded/);
    assert.ok(first.writer.destroyed);
    await waitFor(() => volume.rollbacks.length === 1, 2000, "rollback of the superseded upload");
    assert.not.ok(volume.exists(filePath));
    await waitFor(() => volume.discarded.length === chunksAtProvider, 2000, "chunks of the superseded upload handed back");
    // the old request cannot feed data anymore
    await expectRejection(writeToWriter(first.writer, Buffer.alloc(16)), /./, "write to a superseded upload");
    // a second supersede has nothing to do
    assert.not.ok(area.supersede(filePath));

    // the second upload re-creates the placeholder the first one removed
    volume.addPlaceholder(filePath);
    firstOwnsPlaceholder = false;
    const data = makeData(1.5 * MiB, 2);
    const second = await startUpload(area, { targetPath: filePath, declaredSize: data.length, hooks: volume.hooksFor(provider, () => true) });
    await writeToWriter(second.writer, data, 128 * KiB);
    await endWriter(second.writer);
    assert.is(await second.session.settled, "committed");

    assert.equal(volume.commits, [filePath]);
    assert.equal(hash(provider.contentsOf(volume.get(filePath)!)), hash(data));
    // chunks of the first upload that had reached the provider are deleted
    await provider.processDeletionQueue();
    for (const chunk of volume.discarded) {
        assert.not.ok(volume.get(filePath)!.chunks.some((published) => published.id === chunk.id));
    }
    await area.stop();
});

test("abortTree and retargetTree cover everything below a path and nothing else", async () => {
    const { area, provider, volume } = makeArea();
    await area.init();
    const uploads: Record<string, Awaited<ReturnType<typeof startUpload>>> = {};
    for (const filePath of ["/a/b.bin", "/a/c.bin", "/ab.bin", "/d.bin"]) {
        volume.addPlaceholder(filePath);
        uploads[filePath] = await startUpload(area, { targetPath: filePath, declaredSize: 100 * KiB, hooks: volume.hooksFor(provider, () => true) });
        await writeToWriter(uploads[filePath].writer, makeData(16 * KiB, 1), 16 * KiB);
    }

    // MOVE of a folder: live uploads follow their file
    assert.is(area.retargetTree("/a", "/x"), 2);
    assert.equal([uploads["/a/b.bin"].session.targetPath, uploads["/a/c.bin"].session.targetPath], ["/x/b.bin", "/x/c.bin"]);
    assert.is(area.getLive("/a/b.bin"), undefined);
    assert.ok(area.getLive("/x/b.bin") === uploads["/a/b.bin"].session);
    await uploads["/a/c.bin"].session.persistManifest();
    assert.is(readManifest(uploads["/a/c.bin"].session).targetPath, "/x/c.bin", "manifest follows the new path");

    // DELETE of a folder: everything below it is cancelled, "/ab.bin" and "/d.bin" are not below "/a" or "/x"
    assert.is(area.abortTree("/a"), 0);
    assert.is(area.abortTree("/x", new UploadAbortedError("Deleted while uploading")), 2);
    assert.is(await uploads["/a/b.bin"].session.settled, "aborted");
    assert.is(await uploads["/a/c.bin"].session.settled, "aborted");
    assert.match(uploads["/a/b.bin"].session.abortReason!.message, /Deleted while uploading/);
    // rolled back where the files live now (the hooks see the new path)
    assert.equal(volume.rollbacks.sort(), ["/x/b.bin", "/x/c.bin"]);
    assert.ok(area.getLive("/ab.bin"));
    assert.ok(area.getLive("/d.bin"));

    // abortTree of a file path only hits that file
    assert.is(area.abortTree("/ab.bin"), 1);
    assert.is(await uploads["/ab.bin"].session.settled, "aborted");
    assert.ok(area.getLive("/d.bin"));
    assert.is(area.abortTree("/"), 1);
    assert.is(await uploads["/d.bin"].session.settled, "aborted");
    await area.stop();
});

test("provider failure: chunks of the attempt are discarded, the flush restarts from byte 0 and commits", async () => {
    const { area, provider, volume } = makeArea({ flushRetries: 2, flushRetryDelayMs: 10 });
    await area.init();
    const data = makeData(2 * MiB, 9);
    const filePath = "/disk/retry.bin";
    volume.addPlaceholder(filePath);
    provider.writeDelayMs = 2;
    const { session, writer } = await startUpload(area, { targetPath: filePath, declaredSize: data.length, hooks: volume.hooksFor(provider, () => true) });

    await writeToWriter(writer, data.subarray(0, 1.2 * MiB), 128 * KiB);
    await waitFor(() => session.file.chunks.length >= 1, 2000, "first chunk at the provider");
    provider.failNextWrites(1);
    await writeToWriter(writer, data.subarray(1.2 * MiB), 128 * KiB);
    await endWriter(writer);

    assert.is(await session.settled, "committed");
    assert.is(provider.createCalls.length, 2);
    assert.equal(volume.commits, [filePath]);
    assert.equal(volume.rollbacks, []);
    const published = volume.get(filePath)!;
    assert.equal(hash(provider.contentsOf(published)), hash(data));
    assert.is(published.size, data.length);
    // the chunks of the failed attempt were handed back once and are not part of the published file
    assert.ok(volume.discarded.length >= 1);
    for (const chunk of volume.discarded) {
        assert.not.ok(published.chunks.some((kept) => kept.id === chunk.id));
    }
    await provider.processDeletionQueue();
    assert.equal(provider.deletedChunkIds.length, volume.discarded.length);
    await waitFor(() => listFiles(path.dirname(session.filePath)).length === 0, 2000, "staged file removed");
    await area.stop();
});

test("provider failure beyond the retries: marked failed, rolled back, partial kept until the TTL", async () => {
    const { area, provider, volume } = makeArea({ flushRetries: 2, flushRetryDelayMs: 5, ttlMs: 500 });
    await area.init();
    const data = makeData(512 * KiB, 4);
    const filePath = "/disk/broken.bin";
    volume.addPlaceholder(filePath);
    provider.failNextWrites(10);
    const { session, writer } = await startUpload(area, { targetPath: filePath, declaredSize: data.length, hooks: volume.hooksFor(provider, () => true) });
    await writeToWriter(writer, data, 128 * KiB);
    await endWriter(writer);

    assert.is(await session.settled, "failed");
    assert.match(session.abortReason!.message, /scripted write failure/);
    assert.is(provider.createCalls.length, 3); // the first attempt + 2 retries
    await waitFor(() => volume.rollbacks.length === 1, 2000, "rollback after the failed flush");
    assert.equal(volume.commits, []);
    assert.not.ok(volume.exists(filePath));
    assert.is(area.getLive(filePath), undefined);
    assert.is(area.getRetained().length, 1);
    assert.ok(fs.existsSync(session.filePath));
    // ... and after the TTL it is swept
    assert.is(await area.sweep(Date.now() + 600), 1);
    await area.stop();
});

test("a local disk failure fails the request with the mapped error and leaves nothing behind", async () => {
    const { area, provider, directory, volume } = makeArea();
    await area.init();
    // the staging folder disappears under the server (disk unmounted, cleaned by hand, ...)
    fs.rmSync(directory, { recursive: true, force: true });

    const mapped: Error[] = [];
    const filePath = "/disk/nospace.bin";
    await expectRejection(
        startUpload(area, {
            targetPath: filePath,
            hooks: volume.hooksFor(provider, () => true),
            mapError: (error) => {
                mapped.push(error);
                return new Error("mapped " + (error as NodeJS.ErrnoException).code);
            },
        }),
        /mapped ENOENT/,
        "startUpload",
    );
    assert.is(mapped.length, 1);
    assert.is((mapped[0] as NodeJS.ErrnoException).code, "ENOENT");
    assert.is(area.getLive(filePath), undefined);
    assert.is(area.getRetained().length, 0);
    assert.equal(volume.commits, []);
    assert.equal(volume.rollbacks, []);
    await area.stop();
});

test("an upload that stops receiving data is cancelled by the idle timeout", async () => {
    const { area, provider, volume } = makeArea({ idleTimeoutMs: 80 });
    await area.init();
    const filePath = "/disk/stalled.bin";
    volume.addPlaceholder(filePath);
    const { session, writer } = await startUpload(area, { targetPath: filePath, declaredSize: 10 * MiB, hooks: volume.hooksFor(provider, () => true) });
    await writeToWriter(writer, makeData(32 * KiB, 6), 32 * KiB);

    assert.is(await session.settled, "aborted");
    assert.match(session.abortReason!.message, /No data received for 80 ms/);
    assert.ok(writer.destroyed);
    await waitFor(() => volume.rollbacks.length === 1, 2000, "rollback of the stalled upload");
    assert.equal(volume.commits, []);
    await area.stop();

    // a sealed upload is not subject to the idle timeout, however slow the provider is
    const second = makeArea({ idleTimeoutMs: 80 });
    await second.area.init();
    second.provider.writeDelayMs = 40;
    const slow = "/disk/slow-provider.bin";
    second.volume.addPlaceholder(slow);
    const upload = await startUpload(second.area, { targetPath: slow, declaredSize: null, hooks: second.volume.hooksFor(second.provider, () => true) });
    await writeToWriter(upload.writer, makeData(400 * KiB, 8), 50 * KiB);
    await endWriter(upload.writer);
    assert.is(await upload.session.settled, "committed");
    await second.area.stop();
});

test("stop() cancels uploads still receiving, lets sealed ones finish and closes the area", async () => {
    const { area, provider, volume } = makeArea();
    await area.init();
    provider.writeDelayMs = 15;
    const receiving = "/disk/receiving.bin";
    const sealed = "/disk/sealed.bin";
    volume.addPlaceholder(receiving);
    volume.addPlaceholder(sealed);
    const a = await startUpload(area, { targetPath: receiving, declaredSize: 5 * MiB, hooks: volume.hooksFor(provider, () => true) });
    const b = await startUpload(area, { targetPath: sealed, declaredSize: 600 * KiB, hooks: volume.hooksFor(provider, () => true) });
    await writeToWriter(a.writer, makeData(64 * KiB, 1), 64 * KiB);
    await writeToWriter(b.writer, makeData(600 * KiB, 2), 100 * KiB);
    await endWriter(b.writer);
    assert.is(b.session.phase, "sealed");

    await area.stop(3000);
    assert.is(await a.session.settled, "aborted");
    assert.match(a.session.abortReason!.message, /shutting down/);
    assert.equal(volume.rollbacks, [receiving]);
    assert.is(await b.session.settled, "committed");
    assert.equal(volume.commits, [sealed]);

    // nothing can be started afterwards
    volume.addPlaceholder("/disk/late.bin");
    await expectRejection(startUpload(area, { targetPath: "/disk/late.bin", hooks: volume.hooksFor(provider, () => true) }), /not accepting uploads/, "startUpload after stop");
    // the partial of the cancelled upload is kept (TTL rule still applies to what is on disk)
    assert.ok(fs.existsSync(a.session.filePath));
    assert.ok(!fs.existsSync(b.session.filePath));
});

/* ----------------------------------------------------------------------------------------- */
/* Restart, search stub                                                                      */
/* ----------------------------------------------------------------------------------------- */

test("staged files of a previous process are adopted, garbage is removed and the search stub finds the partial", async () => {
    const provider = new FakeProvider();
    const first = makeArea({ ttlMs: 60_000 }, provider);
    await first.area.init();
    const filePath = "/disk/resume.bin";
    first.volume.addPlaceholder(filePath);
    const data = makeData(2.5 * MiB, 13);
    const { session, writer } = await startUpload(first.area, { targetPath: filePath, declaredSize: 5 * MiB, hooks: first.volume.hooksFor(provider, () => true) });
    await writeToWriter(writer, data, 64 * KiB);
    await waitFor(() => session.file.chunks.length >= 2, 2000, "two chunks at the provider before the cancel");
    destroyWriter(writer, new UploadAbortedError("Client aborted the request"));
    assert.is(await session.settled, "aborted");
    // the chunks of the abandoned attempt are queued for deletion (the app's tick deletes them at Discord)
    await waitFor(() => first.provider.deletionQueue.length + first.provider.deletedChunkIds.length >= 2, 2000, "chunks of the cancelled attempt queued");
    await session.persistManifest(); // the process must have written the manifest before it "dies"
    assert.equal(listFiles(first.directory), [session.id + ".json", session.id + ".part"].sort());

    // The process stops without deleting the staged bytes (a crash leaves the same folder behind): a new
    // one finds it as it is, plus some garbage. stop() only closes the descriptors and refreshes manifests.
    await first.area.stop();
    const old = new Date(Date.now() - 120_000);
    const garbage: Array<[string, string]> = [
        ["half-written.tmp", "{"], // a manifest write interrupted by a crash
        ["broken.json", "{ not json"], // an unreadable manifest and its data file
        ["broken.part", "x"],
        ["lonely.part", "x"], // a data file whose manifest never got written
        ["young.tmp", "{}"], // too young to tell from a manifest being written right now by a live instance
    ];
    for (const [name, content] of garbage) {
        fs.writeFileSync(path.join(first.directory, name), content);
    }
    for (const name of ["half-written.tmp", "broken.part", "lonely.part"]) {
        fs.utimesSync(path.join(first.directory, name), old, old);
    }

    const second = new StagingArea({ ...first.area.getOptions() }, provider);
    await second.init();
    assert.equal(listFiles(first.directory), [session.id + ".json", session.id + ".part", "young.tmp"].sort(), "old garbage removed at boot, young files left alone");
    const adopted = second.getRetained();
    assert.is(adopted.length, 1);
    assert.is(adopted[0].phase, "orphaned");
    assert.is(adopted[0].targetPath, filePath);
    assert.is(adopted[0].declaredSize, 5 * MiB);
    assert.is(adopted[0].ranges.prefixLength, data.length);
    assert.is(adopted[0].sealed, false);
    // A young file without an owner goes once it is older than the TTL: the sweeper checks every few seconds.
    fs.utimesSync(path.join(first.directory, "young.tmp"), old, old);
    assert.is(await second.sweep(Date.now()), 0, "the adopted partial itself was accessed a moment ago");
    assert.equal(listFiles(first.directory), [session.id + ".json", session.id + ".part"].sort());
    await second.stop();

});

test("provider failure beyond the retries while the client is still sending: the request fails, nothing is published", async () => {
    const { area, provider, volume } = makeArea({ flushRetries: 1, flushRetryDelayMs: 5 });
    await area.init();
    const filePath = "/disk/early-failure.bin";
    volume.addPlaceholder(filePath);
    // The provider accepts nothing from the start; the flusher tries twice (one retry) and gives up.
    const release = provider.holdCreates();
    provider.failNextCreates(2);
    const data = makeData(512 * KiB, 19);
    const { session, writer } = await startUpload(area, { targetPath: filePath, declaredSize: data.length, hooks: volume.hooksFor(provider, () => true) });
    await writeToWriter(writer, data.subarray(0, 256 * KiB), 64 * KiB);
    assert.is(session.phase, "receiving");

    // The provider gives up while the client is still sending: from that moment every write fails, so
    // webdav-server answers the request with an error instead of waiting for a commit that never comes.
    release();
    await expectRejection(writeToWriter(writer, data.subarray(256 * KiB), 64 * KiB, 2), /scripted create failure|write after a stream was destroyed/, "write after the provider gave up");
    assert.is(await session.settled, "failed");
    assert.match(session.abortReason!.message, /scripted create failure/);
    assert.ok(writer.destroyed);
    assert.is(provider.createCalls.length, 2);
    await waitFor(() => volume.rollbacks.length === 1, 2000, "rollback of the failed upload");
    assert.equal(volume.commits, []);
    assert.not.ok(volume.exists(filePath));
    assert.is(area.getLive(filePath), undefined);
    // the received bytes are kept until the TTL, exactly like after a cancel; the manifest written at the end
    // of the upload describes them (wait for that write: it is asynchronous on purpose)
    assert.ok(fs.existsSync(session.filePath));
    assert.ok(session.ranges.prefixLength <= data.length);
    await session.persistManifest();
    assert.equal(readManifest(session).ranges, session.ranges.toJSON());
    assert.equal(readManifest(session).sealed, false);
    await area.stop();
});

test("StagedUpload.fromManifest tolerates broken manifests", async () => {
    const options = { ...DEFAULT_STAGING_OPTIONS, directory: "/tmp" };
    const session = StagedUpload.fromManifest({ version: 1, id: "abc", targetPath: "/x", declaredSize: null, createdAt: 1, lastAccessAt: 2, sealed: false, finalSize: null, ranges: [[5, 5], [10], [0, 10], "x"] as never }, options);
    assert.is(session.phase, "orphaned");
    assert.equal(session.ranges.toJSON(), [[0, 10]]);
    assert.is(await session.settled, "orphaned");
    assert.throws(() => session.createWriter(), /not accepting data/);
});

test("no unhandled rejections or uncaught exceptions in the staging suite", () => {
    assert.equal(unhandledRejections, []);
    assert.equal(uncaughtExceptions, []);
});

test.run();
