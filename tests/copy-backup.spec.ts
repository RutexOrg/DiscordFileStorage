import fs from "fs";
import path from "path";

import SnapshotStore from "../src/backup/SnapshotStore.js";
import type DICloudApp from "../src/DICloudApp.js";
import type { StagedUploadPhase } from "../src/staging/types.js";
import {
    filesChannelMessages,
    flushDeletionQueue,
    get,
    listFiles,
    makeData,
    request,
    startTestApp,
    tempDir,
    test,
    waitFor,
    withApp,
} from "./_helpers.js";
import { assert } from "./assert";

/** Waits for the outcome of the upload/copy of `filePath` (a settled session counts as committed). */
async function settle(app: DICloudApp, filePath: string): Promise<StagedUploadPhase> {
    const session = app.getStaging().getLive(filePath);
    return session ? session.settled : "committed";
}

async function uploadHttp(baseUrl: string, filePath: string, data: Buffer): Promise<number> {
    return (await request(baseUrl, "PUT", "/http" + filePath, { body: data })).status;
}

function webdavCopy(baseUrl: string, from: string, to: string, overwrite?: string): Promise<{ status: number }> {
    return request(baseUrl, "COPY", "/dav" + from, {
        headers: { Destination: baseUrl + "/dav" + to, ...(overwrite ? { Overwrite: overwrite } : {}) },
    });
}

test("COPY answers as soon as the copy is staged and serves the staged bytes while the provider flush is held", async () => {
    await withApp(async (t) => {
        const data = makeData(300 * 1024, 71);
        assert.is(await uploadHttp(t.baseUrl, "/src/a.bin", data), 201);
        assert.is(await settle(t.app, "/src/a.bin"), "committed");

        const releaseSends = t.discord.holdSends();
        const started = Date.now();
        const copied = await webdavCopy(t.baseUrl, "/src/a.bin", "/dst/a.bin");
        assert.is(copied.status, 201);
        assert.ok(Date.now() - started < 5000, "COPY did not wait for the held provider upload");

        const live = t.app.getStaging().getLive("/dst/a.bin");
        assert.ok(live, "the copy is a live staged session at the destination");
        assert.is(live!.visibleSize, data.length, "the destination already reports the copied size");

        // The provider still has nothing, but the staged copy is complete and readable.
        const stagedGet = await get(t.baseUrl, "/dst/a.bin");
        assert.ok(stagedGet.body.equals(data), "GET is served from the staged copy while the flush is held");

        releaseSends();
        assert.is(await settle(t.app, "/dst/a.bin"), "committed");
        assert.ok((await get(t.baseUrl, "/dst/a.bin")).body.equals(data), "the committed copy has every byte");
        assert.ok((await get(t.baseUrl, "/src/a.bin")).body.equals(data), "the source is intact");
    });
});

test("deleting the source while a copy is still reading it does not delete the bytes the copy needs", async () => {
    await withApp(async (t) => {
        const data = makeData(200 * 1024, 72);
        assert.is(await uploadHttp(t.baseUrl, "/src.bin", data), 201);
        assert.is(await settle(t.app, "/src.bin"), "committed");
        const sourceChunkId = t.app.getFs().getFile("/src.bin").chunks[0].id;

        const releaseDownloads = t.discord.holdDownloads();
        const copied = await webdavCopy(t.baseUrl, "/src.bin", "/dst.bin");
        assert.is(copied.status, 201, "the copy is staged without waiting for its source download");

        // Deleting the source is allowed and takes effect immediately...
        assert.is((await request(t.baseUrl, "DELETE", "/dav/src.bin", {})).status, 200);
        assert.ok(!t.app.getFs().existsSync("/src.bin"));
        // ...but the physical chunks survive until the copy has read them (they are pinned).
        await flushDeletionQueue(t.app);
        assert.ok(filesChannelMessages(t.discord).includes(sourceChunkId), "source chunks are pinned while the copy reads them");

        releaseDownloads();
        assert.is(await settle(t.app, "/dst.bin"), "committed");
        assert.ok((await get(t.baseUrl, "/dst.bin")).body.equals(data), "the copy holds the source bytes from copy start");
        assert.is((await request(t.baseUrl, "HEAD", "/dav/src.bin", {})).status, 404, "the deleted source is not resurrected by the copy");

        await flushDeletionQueue(t.app);
        assert.not.ok(filesChannelMessages(t.discord).includes(sourceChunkId), "source chunks are deleted once the copy releases them");
    });
});

test("deleting the destination while its copy is still reading aborts the copy for good", async () => {
    await withApp(async (t) => {
        const data = makeData(120 * 1024, 73);
        assert.is(await uploadHttp(t.baseUrl, "/src.bin", data), 201);
        assert.is(await settle(t.app, "/src.bin"), "committed");

        const releaseDownloads = t.discord.holdDownloads();
        assert.is((await webdavCopy(t.baseUrl, "/src.bin", "/dst.bin")).status, 201);
        const session = t.app.getStaging().getLive("/dst.bin");
        assert.ok(session, "the copy session exists");

        assert.is((await request(t.baseUrl, "DELETE", "/dav/dst.bin", {})).status, 200);
        assert.is(await session!.settled, "aborted", "deleting the destination aborts the copy session");

        releaseDownloads();
        // The session is already terminal-aborted, so it can never commit however the released
        // download now arrives; wait until that download actually happened before asserting.
        await waitFor(() => t.discord.stats().downloads > 0, 5000, "the released source download to arrive");
        assert.ok(!t.app.getFs().existsSync("/dst.bin"), "the destination does not come back after the download arrives");
        assert.ok((await request(t.baseUrl, "GET", "/dav/dst.bin", {})).status === 404);
        assert.ok((await get(t.baseUrl, "/src.bin")).body.equals(data), "the source is untouched");
    });
});

test("overwriting a file by COPY keeps the old content until the copy commits", async () => {
    await withApp(async (t) => {
        const oldData = Buffer.from("old-content");
        const newData = makeData(150 * 1024, 74);
        assert.is(await uploadHttp(t.baseUrl, "/dst.bin", oldData), 201);
        assert.is(await uploadHttp(t.baseUrl, "/src.bin", newData), 201);
        assert.is(await settle(t.app, "/dst.bin"), "committed");
        assert.is(await settle(t.app, "/src.bin"), "committed");
        const oldChunkIds = t.app.getFs().getFile("/dst.bin").chunks.map((c) => c.id);

        const releaseDownloads = t.discord.holdDownloads();
        assert.is((await webdavCopy(t.baseUrl, "/src.bin", "/dst.bin", "T")).status, 204);
        assert.equal(
            t.app.getFs().getFile("/dst.bin").chunks.map((c) => c.id),
            oldChunkIds,
            "the previous destination entry is untouched while the copy is staged",
        );

        releaseDownloads();
        assert.is(await settle(t.app, "/dst.bin"), "committed");
        assert.ok((await get(t.baseUrl, "/dst.bin")).body.equals(newData), "the destination holds the copy after commit");
        await flushDeletionQueue(t.app);
        for (const id of oldChunkIds) {
            assert.not.ok(filesChannelMessages(t.discord).includes(id), "the replaced content's chunks are deleted after commit");
        }
    });
});

test("ZIP building keeps its download window full: a finished download is replaced immediately, not at the end of a batch", async () => {
    await withApp(async (t) => {
        // 1-a finishes after one delayed chunk, 2-b needs many chunks (the window is 2), so the third
        // download can only start early if a freed slot is refilled right away.
        assert.is(await uploadHttp(t.baseUrl, "/folder/1-a.bin", makeData(8 * 1024, 75)), 201);
        assert.is(await uploadHttp(t.baseUrl, "/folder/2-b.bin", makeData(1024 * 1024, 76)), 201);
        assert.is(await uploadHttp(t.baseUrl, "/folder/3-c.bin", makeData(8 * 1024, 77)), 201);
        assert.is(await uploadHttp(t.baseUrl, "/folder/4-d.bin", makeData(8 * 1024, 78)), 201);
        for (const name of ["1-a.bin", "2-b.bin", "3-c.bin", "4-d.bin"]) {
            assert.is(await settle(t.app, "/folder/" + name), "committed");
        }

        const downloadsBefore = t.discord.stats().downloads;
        const zipRequest = request(t.baseUrl, "GET", "/folder.zip?pid=slidingwindow1", { headers: { Accept: "text/html" } });
        // State-based, not wall-clock: the third download must have started while archiver has consumed
        // only the first file (doneFiles < 2, the big second file is still downloading). With batching,
        // the third download would start only after doneFiles reached 2.
        let thirdDownloadStartedEarly = false;
        await waitFor(async () => {
            if (t.discord.stats().downloads < downloadsBefore + 3) {
                return false;
            }
            const progress = await request(t.baseUrl, "GET", "/api/zip-progress?pid=slidingwindow1", {});
            const doneFiles = (JSON.parse(progress.body.toString()) as { doneFiles: number }).doneFiles;
            thirdDownloadStartedEarly = doneFiles < 2;
            return true;
        }, 5000, "the third ZIP download to start");
        assert.ok(thirdDownloadStartedEarly, "the third download started after the first file finished, not after the whole first batch");

        const zip = await zipRequest;
        assert.is(zip.status, 200);
        assert.ok(zip.body.subarray(0, 2).equals(Buffer.from("PK")), "the response is a zip archive");
    }, { zipConcurrency: 2, chunkSize: 64 * 1024 }, { discord: { downloadDelayMs: 40 } });
});

test("boot and shutdown each back up the filesystem image to the snapshot folder", async () => {
    const t = await startTestApp({ snapshotEnabled: true, snapshotKeep: 2 });
    try {
        const bootBackups = listFiles(t.snapshotDirectory).filter((name) => name.startsWith("boot-"));
        assert.is(bootBackups.length, 1, "one boot backup was written");
        const latestAtBoot = JSON.parse(fs.readFileSync(path.join(t.snapshotDirectory, "discordfs-latest.json"), "utf8")) as Record<string, unknown>;
        assert.equal(Object.keys(latestAtBoot), [], "the boot backup holds the filesystem as loaded");

        assert.is(await uploadHttp(t.baseUrl, "/snap.txt", Buffer.from("snapshot-me")), 201);
        assert.is(await settle(t.app, "/snap.txt"), "committed");
    } finally {
        await t.discord.stop();
        await t.app.shutdown();
        await t.discord.stop();
    }
    try {
        const names = listFiles(t.snapshotDirectory);
        assert.ok(names.some((name) => name.startsWith("shutdown-")), "a shutdown backup was written");
        assert.ok(names.includes("discordfs-latest.json"), "the latest backup pointer exists");
        const latest = JSON.parse(fs.readFileSync(path.join(t.snapshotDirectory, "discordfs-latest.json"), "utf8")) as {
            [filePath: string]: { name: string };
        };
        assert.ok(latest["/snap.txt"], "the shutdown backup contains the uploaded file");
        assert.ok(names.filter((name) => /^(boot|shutdown)-.*\.json$/.test(name)).length <= 2, "old backups are pruned to the keep count");
    } finally {
        fs.rmSync(t.stagingDirectory, { recursive: true, force: true });
        fs.rmSync(t.snapshotDirectory, { recursive: true, force: true });
    }
});

test("SnapshotStore keeps only the newest backups and always refreshes the latest copy", async () => {
    const directory = tempDir("dicloud-snapshot-store-");
    try {
        const store = new SnapshotStore({ enabled: true, directory, keep: 3 });
        await store.init();
        assert.is(store.getDirectory(), directory);
        for (let i = 0; i < 7; i++) {
            const written = store.backup(i % 2 === 0 ? "boot" : "shutdown", JSON.stringify({ ["/f" + i]: {} }));
            assert.ok(written && fs.existsSync(written), "backup " + i + " exists right after being written");
        }
        const names = listFiles(directory);
        assert.is(names.filter((name) => /^(boot|shutdown)-.*\.json$/.test(name)).length, 3, "only the newest three backups are kept");
        const latest = JSON.parse(fs.readFileSync(path.join(directory, "discordfs-latest.json"), "utf8")) as Record<string, unknown>;
        assert.ok(latest["/f6"], "discordfs-latest.json holds the newest image");
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
