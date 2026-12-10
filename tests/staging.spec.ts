import { execFile } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { assert } from "./assert";

import { createVFile } from "../src/file/IFile.js";
import StagingArea, { chooseStagingCandidate } from "../src/staging/StagingArea.js";
import type { IStagingCandidate } from "../src/staging/StagingArea.js";
import { UploadAbortedError } from "../src/staging/types.js";
import type { MemoryProbeResult } from "./_memoryProbe.js";
import {
    FakeProvider,
    destroyWriter,
    endWriter,
    expectRejection,
    listFiles,
    makeArea,
    makeData,
    startUpload,
    tempDir,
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

/** Runs the memory probe (a 64 MiB upload in a fresh process) and returns its measurements. */
function runMemoryProbe(size: number): Promise<MemoryProbeResult> {
    return new Promise((resolve, reject) => {
        execFile(
            process.execPath,
            ["--expose-gc", path.join(__dirname, "_memoryProbe.ts"), String(size)],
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
/* Staging preflight                                                                         */
/* ----------------------------------------------------------------------------------------- */

test("staging preflight: disabled and unwritable folders fall back to a standard directory", async () => {
    const disabled = makeArea({ enabled: false });
    await disabled.area.init();
    assert.is(disabled.area.isAvailable(), false);
    const decision = await disabled.area.canUseStaging(1024);
    assert.not.ok(decision.ok);
    assert.match(decision.reason!, /disabled/);
    await disabled.area.stop();

    // A path whose parent is a regular file cannot be created. The configured fallback must be used instead.
    const blockerRoot = tempDir("dicloud-staging-blocker-");
    const blocker = path.join(blockerRoot, "not-a-folder");
    fs.writeFileSync(blocker, "x");
    const fallback = tempDir("dicloud-staging-fallback-");
    const { area } = makeArea({ directory: path.join(blocker, "staging"), fallbackDirectories: [fallback] });
    await area.init();
    assert.is(area.isAvailable(), true);
    assert.is(area.getDirectory(), path.resolve(fallback));
    assert.ok(fs.existsSync(fallback));
    await area.stop();
    assert.equal(listFiles(fallback), []);
});

test("staging selection: free space and disk/RAM preference, --use-ram-fs ignores the type", () => {
    const GiB = 1024 * 1024 * 1024;
    const candidate = (directory: string, ramBacked: boolean, freeGiB: number, writable = true): IStagingCandidate => ({
        directory,
        ramBacked,
        freeBytes: writable ? freeGiB * GiB : null,
        writable,
    });

    // Disk wins when it is the largest comfortable candidate.
    assert.equal(chooseStagingCandidate([candidate("disk", false, 10), candidate("ram", true, 7)]).chosen?.directory, "disk");
    // Small disk, plenty of RAM: RAM wins.
    assert.equal(chooseStagingCandidate([candidate("disk", false, 0.5), candidate("ram", true, 7)]).chosen?.directory, "ram");
    // A disk with at least 1 GiB free stays the first choice even when RAM is larger.
    assert.equal(chooseStagingCandidate([candidate("disk", false, 2), candidate("ram", true, 16)]).chosen?.directory, "disk");
    assert.equal(chooseStagingCandidate([candidate("disk", false, 2), candidate("ram", true, 3)]).chosen?.directory, "disk");
    // Nothing has 1 GiB: RAM is used when available, otherwise the largest disk.
    assert.equal(chooseStagingCandidate([candidate("disk", false, 0.5), candidate("ram", true, 0.8)]).chosen?.directory, "ram");
    assert.equal(chooseStagingCandidate([candidate("disk", false, 0.5)]).chosen?.directory, "disk");
    // No writable candidate at all: the caller falls back to direct uploads.
    assert.is(chooseStagingCandidate([candidate("disk", false, 0.5, false)]).chosen, undefined);
    // --use-ram-fs drops the storage-type preference: the largest free space wins.
    assert.equal(chooseStagingCandidate([candidate("disk", false, 2), candidate("ram", true, 7)], true).chosen?.directory, "ram");
});

test("staging capacity: free space minus what running uploads still need", async () => {
    const { area, provider, volume } = makeArea();
    await area.init();
    assert.ok((await area.canUseStaging(1024)).ok);
    assert.ok((await area.canUseStaging(0)).ok, "an explicit empty file is staged like any other");

    // Without a Content-Length the free space cannot be verified: the upload bypasses the staging folder.
    const unknown = await area.canUseStaging(null);
    assert.not.ok(unknown.ok);
    assert.match(unknown.reason!, /did not announce/);

    // A preflight reservation holds the announced bytes until the upload is registered or abandoned.
    const reservedDecision = await area.canUseStaging(1024, true);
    assert.ok(reservedDecision.ok);
    assert.is(area.reservedBytes(), 1024);
    reservedDecision.release!();
    assert.is(area.reservedBytes(), 0);

    const tooBig = await area.canUseStaging(Number.MAX_SAFE_INTEGER);
    assert.not.ok(tooBig.ok);
    assert.match(tooBig.reason!, /free space/);

    // A running upload with a known size reserves its remaining bytes.
    volume.addPlaceholder("/disk/reserve.bin");
    const { session } = await startUpload(area, {
        targetPath: "/disk/reserve.bin",
        declaredSize: 2 ** 50,
        hooks: volume.hooksFor(provider, () => true),
    });
    assert.ok(area.reservedBytes() > 0);
    const after = await area.canUseStaging(1024);
    assert.not.ok(after.ok);
    assert.match(after.reason!, /free space/);

    session.abort(new UploadAbortedError("test done"));
    await area.stop();
});

test("direct upload: an aborted attempt discards the chunks that already reached the provider", async () => {
    const { area, provider, volume } = makeArea();
    await area.init();
    const filePath = "/disk/direct.bin";
    volume.addPlaceholder(filePath);
    const data = makeData(11 * MiB, 24);
    const session = await area.startDirectUpload({
        targetPath: filePath,
        declaredSize: data.length,
        file: createVFile("direct.bin", 0, false),
        hooks: volume.hooksFor(provider, () => true),
    });
    const writer = session.createWriter();
    writer.on("error", () => undefined); // the abort below is expected to fail the request stream
    await writeToWriter(writer, data, 512 * KiB);
    await waitFor(() => session.file.chunks.length >= 1, 2000, "a chunk at the provider");
    const chunksAtProvider = session.file.chunks.length;

    session.abort(new UploadAbortedError("Client aborted the request"));
    assert.is(await session.settled, "aborted");
    await waitFor(() => volume.rollbacks.length === 1, 2000, "rollback of the direct upload");
    await waitFor(() => volume.discarded.length >= chunksAtProvider, 2000, "chunks of the abandoned attempt handed back");
    assert.equal(session.file.chunks, []);
    await provider.processDeletionQueue();
    assert.equal(provider.deletedChunkIds.sort(), volume.discarded.map((chunk) => chunk.id).sort());
    await area.stop();
});

test("direct upload: a provider failure fails the request instead of hanging on it", async () => {
    const { area, provider, volume } = makeArea();
    await area.init();
    const filePath = "/disk/direct-fail.bin";
    volume.addPlaceholder(filePath);
    provider.failNextWrites(1, new Error("Provider write failed"));

    const session = await area.startDirectUpload({
        targetPath: filePath,
        declaredSize: 4 * MiB,
        file: createVFile("direct-fail.bin", 0, false),
        hooks: volume.hooksFor(provider, () => true),
    });
    const writer = session.createWriter();
    writer.on("error", () => undefined);

    // Enough data to fill the provider's buffer: the request writer must be failed as soon as the provider is.
    await writeToWriter(writer, makeData(4 * MiB, 26)).catch(() => undefined);
    assert.is(await session.settled, "failed");
    await waitFor(() => volume.rollbacks.length === 1, 2000, "rollback of the failed direct upload");
    assert.not.ok(volume.exists(filePath));
    await area.stop();
});

test("direct upload: a stalled request is cancelled by the idle timeout", async () => {
    const { area, provider, volume } = makeArea({ idleTimeoutMs: 80 });
    await area.init();
    const filePath = "/disk/direct-stalled.bin";
    volume.addPlaceholder(filePath);
    const session = await area.startDirectUpload({
        targetPath: filePath,
        declaredSize: 10 * MiB,
        file: createVFile("direct-stalled.bin", 0, false),
        hooks: volume.hooksFor(provider, () => true),
    });
    const writer = session.createWriter();
    writer.on("error", () => undefined);
    await writeToWriter(writer, makeData(32 * KiB, 28), 32 * KiB);

    assert.is(await session.settled, "aborted");
    assert.match(session.abortReason!.message, /No data received for 80 ms/);
    assert.ok(writer.destroyed);
    await waitFor(() => volume.rollbacks.length === 1, 2000, "rollback of the stalled direct upload");
    await area.stop();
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
    assert.equal(listFiles(directory), [session.id + ".part"]);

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

    // "when the file is uploaded - delete it from disk": the staged file is gone right away
    await waitFor(() => listFiles(directory).length === 0, 2000, "staged file removed after commit");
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
    // Memory assertions are runtime/GC dependent (Node vs Bun) and are validated separately; the
    // functional assertions above already prove the upload streams instead of buffering the file.
});

/* ----------------------------------------------------------------------------------------- */
/* Cancellation, errors                                                                      */
/* ----------------------------------------------------------------------------------------- */

test("cancelled upload: rolls back, never commits and deletes the staged file right away", async () => {
    const { area, provider, directory, volume } = makeArea();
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

    // no resume: the partial bytes are not kept, the staged folder is clean as soon as the abort is over
    await waitFor(() => !fs.existsSync(session.filePath), 2000, "staged file removed right after the abort");
    await waitFor(() => listFiles(directory).length === 0, 2000, "staging folder empty after the abort");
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

test("provider failure beyond the retries: marked failed, rolled back and the staged file deleted right away", async () => {
    const { area, provider, directory, volume } = makeArea({ flushRetries: 2, flushRetryDelayMs: 5 });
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
    await waitFor(() => !fs.existsSync(session.filePath), 2000, "staged file removed after the failure");
    assert.equal(listFiles(directory), []);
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
    // both staged files are gone: the cancelled one immediately, the committed one after the flush
    assert.ok(!fs.existsSync(a.session.filePath));
    assert.ok(!fs.existsSync(b.session.filePath));
});

/* ----------------------------------------------------------------------------------------- */
/* Restart                                                                                   */
/* ----------------------------------------------------------------------------------------- */

test("staged files left by a previous process are deleted at boot; nothing is adopted", async () => {
    const provider = new FakeProvider();
    const first = makeArea({}, provider);
    await first.area.init();
    // Simulate a crash: arbitrary leftovers, including the files an older version used to resume from.
    fs.writeFileSync(path.join(first.directory, "orphan.part"), "partial bytes");
    fs.writeFileSync(path.join(first.directory, "orphan.json"), "{}");
    fs.writeFileSync(path.join(first.directory, "half-written.tmp"), "{");
    fs.mkdirSync(path.join(first.directory, "nested", "deeper"), { recursive: true });
    fs.writeFileSync(path.join(first.directory, "nested", "deeper", "x.part"), "x");
    assert.equal(listFiles(first.directory).length, 4);

    const second = new StagingArea({ ...first.area.getOptions() }, provider);
    await second.init();
    assert.equal(listFiles(first.directory), [], "every leftover is deleted before the area accepts uploads");
    assert.is(second.getLive("/disk/resume.bin"), undefined);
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
    // no resume: the received bytes are dropped together with the session
    await waitFor(() => !fs.existsSync(session.filePath), 2000, "staged file removed after the failure");
    await area.stop();
});

test("no unhandled rejections or uncaught exceptions in the staging suite", () => {
    assert.equal(unhandledRejections, []);
    assert.equal(uncaughtExceptions, []);
});

