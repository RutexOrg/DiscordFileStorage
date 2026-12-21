import type DICloudApp from "../src/DICloudApp.js";
import {
    del,
    endWriter,
    filesChannelMessages,
    flushDeletionQueue,
    makeArea,
    makeData,
    request,
    sleep,
    startUpload,
    test,
    waitFor,
    withApp,
    writeToWriter,
} from "./_helpers.js";
import { assert } from "./assert";

/* ----------------------------------------------------------------------------------------- */
/* The deletion queue must never compete with real work (uploads/copies/reads): the app's tick  */
/* skips `processDeletionQueue` while `isBusy()` is true, so a big transfer is never starved    */
/* behind a backlog of chunk deletions (the observed "uploads only start after the queue        */
/* emptied" behaviour).                                                                        */
/* ----------------------------------------------------------------------------------------- */

/** The app's periodic deletion tick (private on purpose: the tests drive it deterministically). */
function runTick(app: DICloudApp): Promise<void> {
    return (app as unknown as { tick(): Promise<void> }).tick();
}

function queueOf(app: DICloudApp): string[] {
    return app.getProvider().deletionQueue;
}

async function uploadFile(baseUrl: string, filePath: string, data: Buffer): Promise<void> {
    const response = await request(baseUrl, "PUT", "/http" + filePath, { body: data });
    assert.is(response.status, 201, "upload of " + filePath);
}

async function settle(app: DICloudApp, filePath: string): Promise<string> {
    const session = app.getStaging().getLive(filePath);
    return session ? await session.settled : "committed";
}

/** Uploads a file, waits for its commit and returns the id of its (single) provider chunk. */
async function commitFile(
    handle: { baseUrl: string; app: DICloudApp },
    filePath: string,
    data: Buffer,
): Promise<string> {
    await uploadFile(handle.baseUrl, filePath, data);
    assert.is(await settle(handle.app, filePath), "committed", "commit of " + filePath);
    return handle.app.getFs().getFile(filePath).chunks[0].id;
}

/** Deletes a committed file so its chunks land in the provider deletion queue. */
async function queueDeletion(handle: { baseUrl: string; app: DICloudApp }, filePath: string): Promise<void> {
    assert.is((await del(handle.baseUrl, filePath)).status, 200, "DELETE " + filePath);
    await waitFor(() => queueOf(handle.app).length > 0, 3000, "a queued deletion");
}

/** Drives the tick a few times and asserts the queue did not move. */
async function assertQueueFrozen(app: DICloudApp, expected: number, label: string): Promise<void> {
    for (let i = 0; i < 3; i++) {
        await runTick(app);
    }
    assert.is(queueOf(app).length, expected, "the queue must stay untouched (" + label + ")");
}

/* ----------------------------------------------------------------------------------------- */
/* [ok] Correctness of the new activity tracking                                               */
/* ----------------------------------------------------------------------------------------- */

test("[ok] StagingArea.hasLiveUploads covers the whole window from receiving to the provider commit", async () => {
    const { area, provider, volume } = makeArea();
    await area.init();
    // Block the provider stream so the flush (disk -> provider) cannot finish while we look at it.
    const releaseProvider = provider.holdCreates();
    const data = makeData(4096, 21);

    const { session, writer } = await startUpload(area, {
        targetPath: "/flush.bin",
        declaredSize: data.length,
        hooks: volume.hooksFor(provider, () => true),
    });
    assert.ok(area.hasLiveUploads(), "a receiving upload counts as live");

    await writeToWriter(writer, data);
    await endWriter(writer);
    assert.is(session.phase, "sealed", "the client is done");
    assert.not.ok(session.isTerminal, "the session is still flushing to the provider");
    assert.ok(area.hasLiveUploads(), "the sealed upload is still counted while its flush runs");

    releaseProvider();
    assert.is(await session.settled, "committed");
    await waitFor(() => !area.hasLiveUploads(), 3000, "the committed upload to be forgotten");
});

test("[ok] read handles release the busy flag exactly once (end + close cannot corrupt the counter)", async () => {
    await withApp(async (t) => {
        await commitFile(t, "/read.bin", makeData(64 * 1024, 31));
        const dfs = t.app.getDiFS();
        const file = t.app.getFs().getFile("/read.bin");

        const first = await dfs.openReadSnapshot(file);
        assert.ok(dfs.hasActiveReads, "an open read counts as active work");
        assert.ok(t.app.isBusy(), "an open read makes the app busy");
        for await (const _chunk of first.stream) {
            // Consume to the end: the stream releases itself on "end".
        }
        assert.not.ok(dfs.hasActiveReads, "the end of the stream released the handle");
        first.close(); // A second release must be a no-op, not a negative counter.
        assert.not.ok(dfs.hasActiveReads, "close after end changes nothing");

        const second = await dfs.openReadSnapshot(file);
        assert.ok(dfs.hasActiveReads, "the counter is intact: a new read is counted again");
        second.close();
        assert.not.ok(dfs.hasActiveReads, "and the close released it");
    });
});

test("[ok] isBusy clears again after an aborted upload and a closed read", async () => {
    await withApp(async (t) => {
        const dfs = t.app.getDiFS();
        assert.not.ok(t.app.isBusy(), "a fresh app is idle");

        const started = await dfs.beginWrite({ targetPath: "/cancel.bin", declaredSize: 16 });
        started.writer.write(Buffer.from("partial"));
        assert.ok(t.app.isBusy(), "a receiving upload is active work");

        assert.ok(dfs.cancelWrite("/cancel.bin"));
        assert.is(await started.session.settled, "aborted");
        await waitFor(() => !t.app.isBusy(), 3000, "busy to clear after the abort");

        await commitFile(t, "/readable.bin", makeData(32 * 1024, 32));
        const handle = await dfs.openRead("/readable.bin");
        assert.ok(t.app.isBusy(), "an open read is active work");
        handle.close();
        await waitFor(() => !t.app.isBusy(), 3000, "busy to clear after the read closes");
    });
});

test("[ok] the periodic tick drains the queue by itself once nothing is busy", async () => {
    await withApp(async (t) => {
        const chunkId = await commitFile(t, "/gone.bin", makeData(32 * 1024, 41));
        assert.not.ok(t.app.isBusy(), "nothing is running");

        await queueDeletion(t, "/gone.bin");
        // No manual flush: the app's own 1s tick must empty the queue on its own. The queue entry is
        // shifted before the DELETE resolves, so the message disappearing is the reliable signal.
        await waitFor(
            () => !filesChannelMessages(t.discord).includes(chunkId),
            6000,
            "the chunk message to be deleted by the idle tick",
        );
        assert.is(queueOf(t.app).length, 0, "the queue is empty");
    });
});

/* ----------------------------------------------------------------------------------------- */
/* [gate] The deletion queue must not move while work is active                               */
/* (These fail when the `isBusy()` gate in `DICloudApp.tick` is removed.)                      */
/* ----------------------------------------------------------------------------------------- */

test("[gate] tick keeps the deletion queue untouched while an upload is receiving", async () => {
    await withApp(async (t) => {
        const chunkId = await commitFile(t, "/victim.bin", makeData(32 * 1024, 51));
        const dfs = t.app.getDiFS();

        const started = await dfs.beginWrite({ targetPath: "/incoming.bin", declaredSize: 1024 });
        started.writer.write(Buffer.alloc(512));
        assert.ok(t.app.isBusy(), "the upload keeps the system busy");

        await queueDeletion(t, "/victim.bin");
        await assertQueueFrozen(t.app, 1, "upload receiving");
        assert.ok(filesChannelMessages(t.discord).includes(chunkId), "the chunk is still in the channel");

        assert.ok(dfs.cancelWrite("/incoming.bin"));
        assert.is(await started.session.settled, "aborted");
        await flushDeletionQueue(t.app);
        assert.is(queueOf(t.app).length, 0, "deletions resume once the work is done");
        assert.not.ok(filesChannelMessages(t.discord).includes(chunkId));
    });
});

test("[gate] tick keeps the deletion queue untouched while a sealed upload is still flushing to the provider", async () => {
    await withApp(async (t) => {
        const chunkId = await commitFile(t, "/victim.bin", makeData(32 * 1024, 61));

        // The client finishes instantly; the provider is blocked, so the session stays sealed-but-live —
        // exactly the staged -> provider window of the original 500 MB scenario.
        const releaseSends = t.discord.holdSends();
        const dfs = t.app.getDiFS();
        const data = makeData(24 * 1024, 62);
        const started = await dfs.beginWrite({ targetPath: "/flushing.bin", declaredSize: data.length });
        await writeToWriter(started.writer, data);
        await endWriter(started.writer);
        assert.is(started.session.phase, "sealed", "the client is done");
        assert.ok(t.app.isBusy(), "the sealed upload is still flushing, so the app is busy");
        await sleep(50); // let the flusher hit the blocked provider send

        await queueDeletion(t, "/victim.bin");
        await assertQueueFrozen(t.app, 1, "provider flush in flight");
        assert.ok(filesChannelMessages(t.discord).includes(chunkId), "the chunk is still in the channel");

        releaseSends();
        assert.is(await started.session.settled, "committed");
        await waitFor(() => !t.app.isBusy(), 5000, "idle after the flush");
        await flushDeletionQueue(t.app);
        assert.is(queueOf(t.app).length, 0, "deletions resume once the flush is done");
    });
});

test("[gate] tick keeps the deletion queue untouched while a read handle is open", async () => {
    await withApp(async (t) => {
        await commitFile(t, "/reader.bin", makeData(64 * 1024, 71));
        const chunkId = await commitFile(t, "/victim.bin", makeData(32 * 1024, 72));
        const dfs = t.app.getDiFS();

        const handle = await dfs.openRead("/reader.bin");
        assert.ok(t.app.isBusy(), "the open read keeps the system busy");

        await queueDeletion(t, "/victim.bin");
        await assertQueueFrozen(t.app, 1, "read handle open");
        assert.ok(filesChannelMessages(t.discord).includes(chunkId), "the chunk is still in the channel");

        handle.close();
        await waitFor(() => !t.app.isBusy(), 3000, "idle after the read closes");
        await flushDeletionQueue(t.app);
        assert.is(queueOf(t.app).length, 0, "deletions resume once the read is closed");
        assert.not.ok(filesChannelMessages(t.discord).includes(chunkId));
    });
});

test("[gate] tick keeps the deletion queue untouched while a copy is running", async () => {
    await withApp(async (t) => {
        await uploadFile(t.baseUrl, "/src.bin", makeData(64 * 1024, 81));
        assert.is(await settle(t.app, "/src.bin"), "committed");
        const chunkId = await commitFile(t, "/victim.bin", makeData(32 * 1024, 82));
        const dfs = t.app.getDiFS();

        // Block the provider sends so the copy's destination session stays live while we observe it.
        const releaseSends = t.discord.holdSends();
        const { settled } = await dfs.copy("/src.bin", "/dst.bin");
        await settled; // the destination is staged; its flush to the provider is blocked
        assert.ok(t.app.getStaging().hasLiveUploads(), "the copy session is live");
        assert.ok(t.app.isBusy(), "the copy keeps the system busy");

        await queueDeletion(t, "/victim.bin");
        await assertQueueFrozen(t.app, 1, "copy running");
        assert.ok(filesChannelMessages(t.discord).includes(chunkId), "the chunk is still in the channel");

        releaseSends();
        await waitFor(() => !dfs.liveSession("/dst.bin"), 5000, "the copy session to settle");
        assert.ok(t.app.getFs().pathExists("/dst.bin"), "the copy committed");
        await waitFor(() => !t.app.isBusy(), 5000, "idle after the copy");
        await flushDeletionQueue(t.app);
        assert.is(queueOf(t.app).length, 0, "deletions resume once the copy is done");
    });
});
