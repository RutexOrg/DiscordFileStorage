import { assert } from "./assert";
import * as fs from "fs";

import { ENCRYPTION_OVERHEAD, MAX_CHUNK_SIZE } from "../src/provider/DiscordFileProvider.js";
import type DICloudApp from "../src/DICloudApp.js";
import type StagedUpload from "../src/staging/StagedUpload.js";
import type { IUploadSession } from "../src/staging/types.js";
import type { StagedUploadPhase } from "../src/staging/types.js";
import type { FakeDiscord } from "../src/testing/FakeDiscord.js";
import type { HttpResponse } from "./_helpers.js";
import {
    del,
    filesChannelMessages,
    flushDeletionQueue,
    get,
    head,
    listFiles,
    makeData,
    mkcol,
    move,
    put,
    putSlowly,
    request,
    sleep,
    test,
    uncaughtExceptions,
    unhandledRejections,
    waitFor,
    withApp,
} from "./_helpers.js";


const KiB = 1024;
const MiB = 1024 * 1024;

/** Number of Discord attachments the provider makes of a plain file (the last one may be shorter). */
function chunkCount(size: number): number {
    return Math.max(1, Math.ceil(size / MAX_CHUNK_SIZE));
}

/**
 * Waits for the outcome of the upload of `filePath`. A session that already committed and cleaned itself up
 * is reported as "committed" (the callers verify the content separately).
 */
async function settle(app: DICloudApp, filePath: string): Promise<StagedUploadPhase> {
    const session = app.getStaging().getLive(filePath);
    return session ? session.settled : "committed";
}

/** The session of the upload of `filePath` that is in progress. */
async function liveUpload(app: DICloudApp, filePath: string): Promise<StagedUpload> {
    let found: IUploadSession | undefined;
    await waitFor(() => {
        found = app.getStaging().getLive(filePath);
        return !!found;
    }, 5000, "the upload of " + filePath + " to start");
    return found! as StagedUpload;
}

function contentLength(headers: HttpResponse["headers"]): number {
    return Number(headers["content-length"]);
}

/** Status of a slow PUT; "aborted" when the socket died before an answer arrived. */
function putStatus(outcome: HttpResponse | "aborted"): number | "aborted" {
    return outcome === "aborted" ? "aborted" : outcome.status;
}

/** The staged file must disappear once Discord has the data. */
function expectStagingEmpty(directory: string): Promise<void> {
    return waitFor(() => listFiles(directory).length === 0, 5000, "staging directory to become empty");
}

/** Waits for a chunk that was in flight during an abort to arrive late and be queued for deletion. */
function expectLateChunkQueued(app: DICloudApp, discord: FakeDiscord): Promise<void> {
    return waitFor(() => app.getProvider().deletionQueue.length > 0 || discord.deletedMessageIds.length > 0, 5000, "the late chunk to be queued for deletion");
}


/* ----------------------------------------------------------------------------------------- */
/* The two-stage upload: network -> disk answers, disk -> Discord runs in the background      */
/* ----------------------------------------------------------------------------------------- */

test("PUT answers 201 as soon as the bytes are on disk; a GET is served from the staged copy while Discord is slow", async () => {
    await withApp(async (t) => {
        const release = t.discord.holdSends(); // Discord is slow today
        const data = makeData(2 * MiB + 500 * KiB, 1);

        const response = await put(t.baseUrl, "/early/a.bin", data);
        assert.is(response.status, 201);
        assert.equal(filesChannelMessages(t.discord), [], "nothing reached Discord yet");

        // The listing already shows the file with the size it is going to have, not an intermediate state.
        const listing = await head(t.baseUrl, "/early/a.bin");
        assert.is(listing.status, 200);
        assert.is(contentLength(listing.headers), data.length);
        assert.ok(listFiles(t.stagingDirectory).some((name) => name.endsWith(".part")), "the body is staged on disk");

        // The client is done, so the staged copy is complete: the download is served from there instead of
        // waiting for Discord, which still holds the upload.
        const downloaded = await get(t.baseUrl, "/early/a.bin");
        assert.is(downloaded.status, 200);
        assert.ok(downloaded.body.equals(data), "the download has the complete file");
        assert.equal(filesChannelMessages(t.discord), [], "the download did not wait for Discord");

        release();
        await expectStagingEmpty(t.stagingDirectory); // uploaded -> removed from the disk
        assert.equal(filesChannelMessages(t.discord).length, 1, "one attachment");
        assert.is(t.discord.storedBytes("files"), data.length);

        const after = await get(t.baseUrl, "/early/a.bin");
        assert.is(after.status, 200);
        assert.ok(after.body.equals(data), "after the commit the provider serves the same content");
        assert.is(t.app.getFs().getFile("/early/a.bin").chunks.length, 1, "the placeholder became the real entry");
    }, {}, { folders: ["/early"] });
});

test("right after PUT succeeds, a full GET returns every byte from staging while Discord is held back (multiple chunks)", async () => {
    await withApp(async (t) => {
        const release = t.discord.holdSends(); // emulated Discord delay: every send blocks until released
        // Plain file over two Discord chunks, so the staged copy (not just one attachment) must round-trip.
        const data = makeData(MAX_CHUNK_SIZE + 300 * KiB, 41);

        const response = await put(t.baseUrl, "/early-held/big.bin", data);
        assert.is(response.status, 201, "PUT succeeds as soon as the bytes are staged on disk");
        assert.equal(filesChannelMessages(t.discord), [], "nothing reached Discord yet");
        assert.ok(listFiles(t.stagingDirectory).some((name) => name.endsWith(".part")), "the complete body is waiting in staging");
        assert.is(contentLength((await head(t.baseUrl, "/early-held/big.bin")).headers), data.length, "WebDAV HEAD already reports the final size");

        // Download immediately, before Discord has the file: both the WebDAV and the HTTP endpoint
        // must serve the complete staged bytes, and neither may fetch anything from Discord.
        const downloadsBefore = t.discord.stats().downloads;
        const webdavDownloaded = await get(t.baseUrl, "/early-held/big.bin");
        assert.is(webdavDownloaded.status, 200);
        assert.ok(webdavDownloaded.body.equals(data), "the WebDAV GET before the Discord commit returns every byte");

        const httpHead = await request(t.baseUrl, "HEAD", "/http/early-held/big.bin", {});
        assert.is(Number(httpHead.headers["content-length"]), data.length, "HTTP HEAD already reports the final size");
        const httpDownloaded = await request(t.baseUrl, "GET", "/http/early-held/big.bin", {});
        assert.is(httpDownloaded.status, 200);
        assert.ok(httpDownloaded.body.equals(data), "the HTTP GET before the Discord commit returns every byte");

        assert.is(t.discord.stats().downloads - downloadsBefore, 0, "the staged downloads fetched nothing from Discord");
        assert.equal(filesChannelMessages(t.discord), [], "Discord still has nothing: both downloads came from staging");

        // Let the held-back flush through: staging drains and the same bytes are then served from Discord.
        release();
        assert.is(await settle(t.app, "/early-held/big.bin"), "committed");
        await expectStagingEmpty(t.stagingDirectory);
        assert.is(t.discord.storedBytes("files"), data.length);
        assert.is(t.app.getFs().getFile("/early-held/big.bin").chunks.length, 2, "stored as two Discord chunks");

        const downloadsBeforeAfter = t.discord.stats().downloads;
        const after = await get(t.baseUrl, "/early-held/big.bin");
        assert.is(after.status, 200);
        assert.ok(after.body.equals(data), "after the commit the provider serves the same bytes");
        assert.is(t.discord.stats().downloads - downloadsBeforeAfter, 2, "the post-commit GET fetched both chunks from Discord");
    }, {}, { folders: ["/early-held"] });
});

test("a GET that arrives while the body is still being received waits for the complete staged copy", async () => {
    await withApp(async (t) => {
        const release = t.discord.holdSends(); // keep the provider flush behind the download
        const data = makeData(4 * MiB, 19);
        const uploading = putSlowly(t.baseUrl, "/early/b.bin", data, { chunkSize: 128 * KiB, delayMs: 10 });

        const session = await liveUpload(t.app, "/early/b.bin");
        await waitFor(() => session.committedBytes >= 256 * KiB, 5000, "some bytes to arrive");

        let answered = false;
        const download = get(t.baseUrl, "/early/b.bin").then((res) => {
            answered = true;
            return res;
        });
        await sleep(100);
        assert.is(answered, false, "a partial staged file is never served");

        // The client finishes: the waiting GET is answered from the complete staged copy, without waiting
        // for Discord to accept the file.
        assert.is(putStatus(await uploading), 201);
        const downloaded = await download;
        assert.is(downloaded.status, 200);
        assert.ok(downloaded.body.equals(data));
        assert.equal(filesChannelMessages(t.discord), [], "the download did not wait for Discord");

        release();
        await expectStagingEmpty(t.stagingDirectory);
    }, {}, { folders: ["/early"] });
});

test("staging disabled: the body goes straight to the provider and still commits", async () => {
    await withApp(async (t) => {
        const data = makeData(1 * MiB + 500 * KiB, 21);
        assert.is((await put(t.baseUrl, "/direct/a.bin", data)).status, 201);
        assert.is(await settle(t.app, "/direct/a.bin"), "committed");

        const downloaded = await get(t.baseUrl, "/direct/a.bin");
        assert.is(downloaded.status, 200);
        assert.ok(downloaded.body.equals(data));
        assert.is(contentLength((await head(t.baseUrl, "/direct/a.bin")).headers), data.length);
        assert.equal(filesChannelMessages(t.discord).length, chunkCount(data.length));
        assert.equal(listFiles(t.stagingDirectory), []);
    }, {}, { folders: ["/direct"], staging: { enabled: false } });
});

test("staging disabled: a second upload of a path with a live writer is rejected (writer-lock), the first one wins", async () => {
    await withApp(async (t) => {
        const first = makeData(3 * MiB, 22);
        const second = makeData(400 * KiB, 23);

        const older = putSlowly(t.baseUrl, "/direct2/a.bin", first, { chunkSize: 64 * KiB, delayMs: 2 });
        await waitFor(() => (t.app.getStaging().getLive("/direct2/a.bin")?.committedBytes ?? 0) >= 256 * KiB, 5000, "the direct upload to be in progress");

        // The live session owns the path: the newcomer is turned away, the running upload is untouched.
        const newer = await put(t.baseUrl, "/direct2/a.bin", second);
        assert.is(newer.status, 423, "the second writer is rejected while the first is live");

        assert.is(putStatus(await older), 201, "the first upload completes normally");
        assert.is(await settle(t.app, "/direct2/a.bin"), "committed");
        const downloaded = await get(t.baseUrl, "/direct2/a.bin");
        assert.ok(downloaded.body.equals(first), "the content of the first upload");
        assert.equal(filesChannelMessages(t.discord).length, 1, "only the chunks of the winning upload");
    }, {}, { folders: ["/direct2"], staging: { enabled: false } });
});

test("a cancelled upload leaves no file and deletes the staged bytes right away", async () => {
    await withApp(async (t) => {
        const data = makeData(12 * MiB, 2);

        const uploading = putSlowly(t.baseUrl, "/cancel/a.bin", data, { chunkSize: 512 * KiB, abortAfterBytes: 2 * MiB });
        const session = await liveUpload(t.app, "/cancel/a.bin");
        await waitFor(() => session.committedBytes >= 512 * KiB, 5000, "some bytes to arrive before the cancel");
        assert.is(await uploading, "aborted");
        assert.is(await session.settled, "aborted");
        assert.ok(session.committedBytes < 6 * MiB, "the upload stopped early");

        // The file system never saw the file, Discord got nothing and the partial bytes are gone.
        assert.is((await head(t.baseUrl, "/cancel/a.bin")).status, 404);
        assert.equal(filesChannelMessages(t.discord), []);
        await expectStagingEmpty(t.stagingDirectory);
    }, {}, { folders: ["/cancel"] });
});

test("a chunk that was in flight when the client cancelled is deleted from Discord", async () => {
    await withApp(async (t) => {
        const release = t.discord.holdSends();
        const data = makeData(12 * MiB, 3);

        // Cancel as soon as the flusher has handed the first 10 MB chunk to Discord (the send is held).
        const sendsBefore = t.discord.stats().sends; // the metadata message of the boot counts as a send
        const outcome = await putSlowly(t.baseUrl, "/cancel/b.bin", data, { chunkSize: 256 * KiB, delayMs: 5, abortWhen: () => t.discord.stats().sends > sendsBefore });
        assert.is(outcome, "aborted");
        assert.equal(filesChannelMessages(t.discord), []);

        release(); // the in-flight send completes now, after the upload is gone
        await expectLateChunkQueued(t.app, t.discord);
        await flushDeletionQueue(t.app);
        assert.equal(filesChannelMessages(t.discord), [], "no orphan left in the channel");
        assert.is(t.discord.deletedMessageIds.length, 1);
        assert.is((await head(t.baseUrl, "/cancel/b.bin")).status, 404);
    }, {}, { folders: ["/cancel"] });
});

test("DELETE while the client is still sending: the upload is rejected and nothing is published", async () => {
    await withApp(async (t) => {
        const data = makeData(2 * MiB, 4);
        const uploading = putSlowly(t.baseUrl, "/del/a.bin", data, { chunkSize: 64 * KiB, delayMs: 3 });

        const session = await liveUpload(t.app, "/del/a.bin");
        await waitFor(() => session.committedBytes >= 256 * KiB, 5000, "some bytes to arrive");
        assert.is((await del(t.baseUrl, "/del/a.bin")).status, 200);

        assert.is(putStatus(await uploading), 404, "the still connected client learns that its target is gone");
        assert.is(await session.settled, "aborted");
        assert.is((session.abortReason as { kind?: string })?.kind, "removed");
        assert.is((await head(t.baseUrl, "/del/a.bin")).status, 404);
        assert.equal(filesChannelMessages(t.discord), []);
    }, {}, { folders: ["/del"] });
});

test("DELETE of an upload Discord is still receiving discards the commit and the chunks", async () => {
    await withApp(async (t) => {
        const release = t.discord.holdSends();
        const data = makeData(1 * MiB, 5);
        const sendsBefore = t.discord.stats().sends;
        assert.is((await put(t.baseUrl, "/del/b.bin", data)).status, 201);
        // The DELETE must hit an upload whose chunk send is already in flight, otherwise there is no
        // "late chunk" to discard and the test races the flusher.
        await waitFor(() => t.discord.stats().sends > sendsBefore, 5000, "the chunk send to be in flight");
        assert.is((await del(t.baseUrl, "/del/b.bin")).status, 200);

        release();
        await expectLateChunkQueued(t.app, t.discord);
        await flushDeletionQueue(t.app);
        assert.equal(filesChannelMessages(t.discord), []);
        assert.is((await head(t.baseUrl, "/del/b.bin")).status, 404);
        assert.ok(!t.app.getFs().existsSync("/del/b.bin"), "no entry is left behind");
        await expectStagingEmpty(t.stagingDirectory);
    }, {}, { folders: ["/del"] });
});

test("two uploads of the same path: the second is rejected with 423 while the first is live (writer-lock)", async () => {
    await withApp(async (t) => {
        const release = t.discord.holdSends();
        const first = makeData(3 * MiB, 6);
        const second = makeData(400 * KiB, 7);

        const older = putSlowly(t.baseUrl, "/dup/a.bin", first, { chunkSize: 128 * KiB, delayMs: 2 });
        await waitFor(() => (t.app.getStaging().getLive("/dup/a.bin")?.committedBytes ?? 0) >= 256 * KiB, 5000, "the first upload to be in progress");

        const newer = await put(t.baseUrl, "/dup/a.bin", second);
        assert.is(newer.status, 423, "the second writer is rejected, got " + newer.status);

        assert.is(putStatus(await older), 201, "the first upload is not disturbed");
        release();

        assert.is(await settle(t.app, "/dup/a.bin"), "committed");
        await expectStagingEmpty(t.stagingDirectory);
        const downloaded = await get(t.baseUrl, "/dup/a.bin");
        assert.is(downloaded.status, 200);
        assert.ok(downloaded.body.equals(first), "the content of the first upload");
        assert.equal(filesChannelMessages(t.discord).length, 1, "only the chunks of the winning upload");
        assert.is(t.discord.storedBytes("files"), first.length);
    }, {}, { folders: ["/dup"] });
});

test("a failed Discord send is retried, the client does not notice", async () => {
    await withApp(async (t) => {
        const data = makeData(1 * MiB, 8);
        t.discord.failNextSends(1);

        assert.is((await put(t.baseUrl, "/retry/a.bin", data)).status, 201);
        assert.is(await settle(t.app, "/retry/a.bin"), "committed");
        assert.is(t.discord.stats().sendFailures, 1);
        assert.equal(filesChannelMessages(t.discord).length, 1);
        const downloaded = await get(t.baseUrl, "/retry/a.bin");
        assert.ok(downloaded.body.equals(data));
    }, {}, { folders: ["/retry"] });
});

test("when Discord keeps failing after the client is done, the file is rolled back and the staged bytes deleted", async () => {
    await withApp(async (t) => {
        const data = makeData(1 * MiB, 9);
        t.discord.failNextSends(10);

        // The 201 was already sent when the bytes hit the disk (documented trade-off of the pipeline) ...
        assert.is((await put(t.baseUrl, "/fail/a.bin", data)).status, 201);
        const session = t.app.getStaging().getLive("/fail/a.bin")! as StagedUpload;
        assert.ok(session);
        assert.is(await session.settled, "failed");
        assert.ok(t.discord.stats().sendFailures >= t.app.getStaging().getOptions().flushRetries + 1, "every flush attempt failed");

        // ... so the rollback is what the client sees afterwards: no half-uploaded file.
        assert.is((await head(t.baseUrl, "/fail/a.bin")).status, 404);
        assert.equal(filesChannelMessages(t.discord), []);
        await waitFor(() => !fs.existsSync(session.filePath), 5000, "the staged bytes to be deleted");
        await expectStagingEmpty(t.stagingDirectory);
    }, {}, { folders: ["/fail"] });
});

test("when Discord keeps failing while the client is still sending, the upload is rejected right away", async () => {
    await withApp(async (t) => {
        const data = makeData(16 * MiB, 10);
        t.discord.failNextSends(10);

        // The first 10 MB chunk is handed to Discord long before the client is done; four failures in a row
        // (1 + 3 retries) end the upload while the body is still coming in.
        const outcome = await putSlowly(t.baseUrl, "/fail/b.bin", data, { chunkSize: 256 * KiB, delayMs: 20 });
        assert.is(putStatus(outcome), 500);
        assert.ok(t.discord.stats().sendFailures >= t.app.getStaging().getOptions().flushRetries + 1, "every flush attempt failed");
        assert.is((await head(t.baseUrl, "/fail/b.bin")).status, 404);
        assert.equal(filesChannelMessages(t.discord), []);
        await expectStagingEmpty(t.stagingDirectory);
    }, {}, { folders: ["/fail"] });
});

test("an upload that stalls is cancelled after the idle timeout", async () => {
    await withApp(async (t) => {
        const data = makeData(4 * MiB, 11);
        // The link dies for 800 ms after the first megabyte; the server gives up after 300 ms without data.
        const outcome = await putSlowly(t.baseUrl, "/stall/a.bin", data, { chunkSize: 512 * KiB, delayMs: 10, pauseAfterBytes: 1 * MiB, pauseMs: 800 });
        assert.is(putStatus(outcome), 404);
        assert.is((await head(t.baseUrl, "/stall/a.bin")).status, 404);
        await expectStagingEmpty(t.stagingDirectory);
    }, {}, { folders: ["/stall"], staging: { idleTimeoutMs: 300 } });
});

test("MOVE of a file while it is being uploaded: the commit lands on the new path", async () => {
    await withApp(async (t) => {
        const data = makeData(2 * MiB, 12);
        const uploading = putSlowly(t.baseUrl, "/mv/a.bin", data, { chunkSize: 64 * KiB, delayMs: 3 });
        const session = await liveUpload(t.app, "/mv/a.bin");
        await waitFor(() => session.committedBytes >= 256 * KiB, 5000, "some bytes to arrive");

        assert.is((await move(t.baseUrl, "/mv/a.bin", "/mv/renamed.bin")).status, 201, "MOVE to a new destination is 201 Created");
        assert.is(putStatus(await uploading), 201);
        assert.is(await session.settled, "committed");
        assert.is(session.targetPath, "/mv/renamed.bin");

        assert.is((await head(t.baseUrl, "/mv/a.bin")).status, 404);
        const downloaded = await get(t.baseUrl, "/mv/renamed.bin");
        assert.ok(downloaded.body.equals(data));
        await expectStagingEmpty(t.stagingDirectory);
    }, {}, { folders: ["/mv"] });
});

test("MOVE of a folder while a file inside is being uploaded moves the upload with it", async () => {
    await withApp(async (t) => {
        const data = makeData(1 * MiB, 13);
        assert.is((await mkcol(t.baseUrl, "/dir")).status, 201);
        const uploading = putSlowly(t.baseUrl, "/dir/a.bin", data, { chunkSize: 64 * KiB, delayMs: 3 });
        const session = await liveUpload(t.app, "/dir/a.bin");
        await waitFor(() => session.committedBytes >= 256 * KiB, 5000, "some bytes to arrive");

        assert.is((await move(t.baseUrl, "/dir", "/dir2")).status, 201, "MOVE to a new destination is 201 Created");
        assert.is(putStatus(await uploading), 201);
        assert.is(await session.settled, "committed");
        assert.is(session.targetPath, "/dir2/a.bin");

        assert.is((await head(t.baseUrl, "/dir/a.bin")).status, 404);
        const downloaded = await get(t.baseUrl, "/dir2/a.bin");
        assert.ok(downloaded.body.equals(data));
    });
});

test("overwriting a file: a cancelled overwrite keeps the old content, a finished one replaces it and its chunks", async () => {
    await withApp(async (t) => {
        const version1 = makeData(1 * MiB, 14);
        assert.is((await put(t.baseUrl, "/over/a.bin", version1)).status, 201);
        assert.is(await settle(t.app, "/over/a.bin"), "committed");
        const oldMessages = filesChannelMessages(t.discord);
        assert.equal(oldMessages.length, 1);

        // The user starts uploading a new version and cancels it.
        const version2 = makeData(12 * MiB, 15);
        const outcome = await putSlowly(t.baseUrl, "/over/a.bin", version2, { chunkSize: 512 * KiB, abortAfterBytes: 4 * MiB });
        assert.is(outcome, "aborted");
        await expectStagingEmpty(t.stagingDirectory);
        let downloaded = await get(t.baseUrl, "/over/a.bin");
        assert.ok(downloaded.body.equals(version1), "the previous version is still there");
        assert.equal([...filesChannelMessages(t.discord)].sort(), [...oldMessages].sort(), "and so are its chunks");

        // The second attempt succeeds: the old chunks are deleted only now.
        assert.is((await put(t.baseUrl, "/over/a.bin", version2)).status, 200);
        assert.is(await settle(t.app, "/over/a.bin"), "committed");
        downloaded = await get(t.baseUrl, "/over/a.bin");
        assert.ok(downloaded.body.equals(version2));
        await flushDeletionQueue(t.app); // the old chunks go through the (rate limited) deletion queue
        assert.equal(filesChannelMessages(t.discord).length, chunkCount(version2.length));
        for (const id of oldMessages) {
            assert.ok(t.discord.deletedMessageIds.includes(id), "old chunk " + id + " deleted");
        }
    }, {}, { folders: ["/over"] });
});

test("encrypted files round-trip and are stored bigger than the plain text", async () => {
    await withApp(async (t) => {
        const data = makeData(1 * MiB, 16);
        assert.is((await put(t.baseUrl, "/enc/a.bin", data)).status, 201);
        assert.is(await settle(t.app, "/enc/a.bin"), "committed");
        assert.is(t.discord.storedBytes("files"), data.length + ENCRYPTION_OVERHEAD, "one AES-GCM tag per chunk");

        const listing = await head(t.baseUrl, "/enc/a.bin");
        assert.is(contentLength(listing.headers), data.length, "the tag is not part of the file");
        const downloaded = await get(t.baseUrl, "/enc/a.bin");
        assert.ok(downloaded.body.equals(data));
    }, { encryptPassword: "test-password" }, { folders: ["/enc"] });
});

test("encrypted staging: the disk copy is ciphertext and the staged GET still returns plaintext", async () => {
    await withApp(async (t) => {
        const release = t.discord.holdSends(); // keep the provider flush behind the local download
        // More than one record and more than one Discord chunk, so a record also straddles a chunk boundary.
        const data = makeData(MAX_CHUNK_SIZE + 300 * KiB, 31);

        assert.is((await put(t.baseUrl, "/enc-staged/a.bin", data)).status, 201);
        const session = await liveUpload(t.app, "/enc-staged/a.bin");
        assert.ok(session.sealed, "the body reached the disk");

        // The staged file is already in provider format: plaintext plus one tag per record, not plaintext.
        const staged = fs.readFileSync(session.filePath);
        assert.is(staged.length, data.length + 2 * ENCRYPTION_OVERHEAD, "one tag per record");
        assert.not.ok(staged.subarray(0, data.length).equals(data), "the staged bytes must be encrypted");

        const downloaded = await get(t.baseUrl, "/enc-staged/a.bin");
        assert.is(downloaded.status, 200);
        assert.ok(downloaded.body.equals(data), "a GET while Discord is slow is decrypted from the staged copy");
        assert.equal(filesChannelMessages(t.discord), [], "the staged GET did not wait for Discord");

        release();
        await expectStagingEmpty(t.stagingDirectory);
        assert.is(t.discord.storedBytes("files"), data.length + 2 * ENCRYPTION_OVERHEAD);
        const after = await get(t.baseUrl, "/enc-staged/a.bin");
        assert.ok(after.body.equals(data), "after the commit the provider serves the same plaintext");
    }, { encryptPassword: "test-password" }, { folders: ["/enc-staged"] });
});

test("staging disabled: encrypted files round-trip directly through the provider", async () => {
    await withApp(async (t) => {
        const data = makeData(700 * KiB, 27);
        assert.is((await put(t.baseUrl, "/enc-direct/a.bin", data)).status, 201);
        assert.is(await settle(t.app, "/enc-direct/a.bin"), "committed");

        const downloaded = await get(t.baseUrl, "/enc-direct/a.bin");
        assert.is(downloaded.status, 200);
        assert.ok(downloaded.body.equals(data));
        assert.is(t.app.getFs().getFile("/enc-direct/a.bin").encrypted, true);
        assert.equal(listFiles(t.stagingDirectory), []);
    }, { encryptPassword: "test-password" }, { folders: ["/enc-direct"], staging: { enabled: false } });
});

test("request bodies that look like forms or JSON are stored byte for byte", async () => {
    await withApp(async (t) => {
        // express.json()/urlencoded() used to consume these bodies before the WebDAV handler saw them.
        const json = Buffer.from(JSON.stringify({ token: "a=b&c=d", nested: [1, 2, 3] }));
        assert.is((await put(t.baseUrl, "/types/data.json", json, { "Content-Type": "application/json" })).status, 201);
        const form = Buffer.from("file=1&name=%D1%84%D0%B0%D0%B9%D0%BB.bin&x=y");
        assert.is((await put(t.baseUrl, "/types/form.bin", form, { "Content-Type": "application/x-www-form-urlencoded" })).status, 201);

        assert.is(await settle(t.app, "/types/data.json"), "committed");
        assert.ok((await get(t.baseUrl, "/types/data.json")).body.equals(json));
        assert.ok((await get(t.baseUrl, "/types/form.bin")).body.equals(form));
    }, {}, { folders: ["/types"] });
});

test("a transient download failure is retried inside the server", async () => {
    await withApp(async (t) => {
        const data = makeData(512 * KiB, 17);
        assert.is((await put(t.baseUrl, "/dl/a.bin", data)).status, 201);
        assert.is(await settle(t.app, "/dl/a.bin"), "committed");

        t.discord.failNextDownloads(1, 500);
        const downloaded = await get(t.baseUrl, "/dl/a.bin");
        assert.is(downloaded.status, 200);
        assert.ok(downloaded.body.equals(data));
        assert.is(t.discord.stats().downloadFailures, 1);
    }, {}, { folders: ["/dl"] });
});

test("an empty file is stored and served", async () => {
    await withApp(async (t) => {
        const response = await put(t.baseUrl, "/empty/a.bin", Buffer.alloc(0));
        assert.is(response.status, 201);
        assert.is(await settle(t.app, "/empty/a.bin"), "committed");
        const listing = await head(t.baseUrl, "/empty/a.bin");
        assert.is(listing.status, 200);
        assert.is(contentLength(listing.headers), 0);
        const downloaded = await get(t.baseUrl, "/empty/a.bin");
        assert.is(downloaded.status, 200);
        assert.is(downloaded.body.length, 0);
        assert.equal(filesChannelMessages(t.discord), []);
    }, {}, { folders: ["/empty"] });
});

test("a chunked upload without Content-Length is accepted and served (direct)", async () => {
    await withApp(async (t) => {
        const data = makeData(300 * KiB, 19);
        const response = await putSlowly(t.baseUrl, "/chunked/a.bin", data, { chunkSize: 64 * KiB, chunked: true });
        assert.ok(response !== "aborted", "the body was accepted");
        assert.ok(response !== "aborted" && (response.status === 200 || response.status === 201), "the body was accepted");
        assert.is(await settle(t.app, "/chunked/a.bin"), "committed");

        const downloaded = await get(t.baseUrl, "/chunked/a.bin");
        assert.is(downloaded.status, 200);
        assert.ok(downloaded.body.equals(data));
        assert.equal(listFiles(t.stagingDirectory), []);
    }, {}, { folders: ["/chunked"] });
});

test("staging with insufficient free space falls back to a direct upload", async () => {
    await withApp(async (t) => {
        const data = makeData(800 * KiB, 25);
        // Pretend the staging file system is almost full: the announced file cannot fit next to the uploads
        // that are already running, so this upload must bypass staging instead of running out of space.
        t.app.getStaging().freeBytes = async () => 1024;

        assert.is((await put(t.baseUrl, "/fallback/a.bin", data)).status, 201);
        assert.is(await settle(t.app, "/fallback/a.bin"), "committed");
        assert.equal(listFiles(t.stagingDirectory), [], "no staged bytes were used");

        const downloaded = await get(t.baseUrl, "/fallback/a.bin");
        assert.is(downloaded.status, 200);
        assert.ok(downloaded.body.equals(data));
    }, {}, { folders: ["/fallback"] });
});

test("shutdown waits for an upload Discord is still receiving, then persists it", async () => {
    await withApp(async (t) => {
        const release = t.discord.holdSends();
        const data = makeData(1 * MiB, 18);
        assert.is((await put(t.baseUrl, "/down/a.bin", data)).status, 201);

        let stopped = false;
        const shutdown = t.app.shutdown().then(() => {
            stopped = true;
        });
        await sleep(100);
        assert.is(stopped, false, "the server waits for the flush (bounded by its grace period)");

        release();
        await shutdown;
        assert.ok(t.app.getFs().existsSync("/down/a.bin"), "the file was published before the metadata was saved");
        assert.equal(filesChannelMessages(t.discord).length, 1);
    }, {}, { releaseGates: false, folders: ["/down"] });
});

/* ----------------------------------------------------------------------------------------- */
/* WebDAV specification (RFC 4918)                                                           */
/* ----------------------------------------------------------------------------------------- */

test("spec: OPTIONS advertises DAV methods and PROPFIND honours Depth (0/1, missing -> 404)", async () => {
    await withApp(async (t) => {
        const data = Buffer.from("hello spec world");
        assert.is((await put(t.baseUrl, "/spec/a.txt", data)).status, 201);
        assert.is((await put(t.baseUrl, "/spec/sub/b.bin", makeData(100, 90))).status, 201);
        assert.is(await settle(t.app, "/spec/a.txt"), "committed");
        assert.is(await settle(t.app, "/spec/sub/b.bin"), "committed");

        const optFile = await request(t.baseUrl, "OPTIONS", "/dav/spec/a.txt", {});
        assert.is(optFile.status, 200);
        assert.ok(String(optFile.headers["dav"]).includes("1"), "DAV compliance class advertised: " + optFile.headers["dav"]);
        for (const method of ["GET", "PUT", "DELETE", "PROPFIND", "COPY", "MOVE", "LOCK", "UNLOCK"]) {
            assert.ok(String(optFile.headers["allow"]).includes(method), "Allow on a file advertises " + method + ": " + optFile.headers["allow"]);
        }

        const optDir = await request(t.baseUrl, "OPTIONS", "/dav/spec", {});
        assert.is(optDir.status, 200);
        assert.ok(String(optDir.headers["allow"]).includes("MKCOL"), "Allow on a collection advertises MKCOL: " + optDir.headers["allow"]);
        const optMissing = await request(t.baseUrl, "OPTIONS", "/dav/spec/newdir", {});
        assert.ok(String(optMissing.headers["allow"]).includes("MKCOL"), "Allow on a missing resource advertises MKCOL: " + optMissing.headers["allow"]);

        const depth1 = await request(t.baseUrl, "PROPFIND", "/dav/spec", { headers: { Depth: "1" } });
        assert.is(depth1.status, 207);
        const xml = depth1.body.toString();
        assert.ok(xml.includes("/dav/spec/a.txt"), "Depth:1 lists the file");
        assert.ok(xml.includes("/dav/spec/sub/"), "Depth:1 lists the sub-collection with a trailing slash");
        assert.ok(xml.includes("<D:collection/>"), "collections carry a collection resourcetype");

        const depth0 = await request(t.baseUrl, "PROPFIND", "/dav/spec/a.txt", { headers: { Depth: "0" } });
        assert.is(depth0.status, 207);
        const length = /getcontentlength>(\d+)</.exec(depth0.body.toString());
        assert.ok(length, "Depth:0 on a file reports getcontentlength");
        assert.is(Number(length![1]), data.length);

        assert.is((await request(t.baseUrl, "PROPFIND", "/dav/nope", { headers: { Depth: "0" } })).status, 404, "PROPFIND on a missing resource");
    }, {}, { folders: ["/spec", "/spec/sub"] });
});

test("spec: MKCOL and DELETE status codes (405 existing, 409 missing parent, 404 missing, 403 root)", async () => {
    await withApp(async (t) => {
        assert.is((await mkcol(t.baseUrl, "/s/dir")).status, 201);
        assert.is((await mkcol(t.baseUrl, "/s/dir")).status, 405, "MKCOL on an existing collection");
        assert.is((await put(t.baseUrl, "/s/file.txt", Buffer.from("x"))).status, 201);
        assert.is(await settle(t.app, "/s/file.txt"), "committed");
        assert.is((await mkcol(t.baseUrl, "/s/file.txt")).status, 405, "MKCOL on an existing file");
        assert.is((await mkcol(t.baseUrl, "/s/no-parent/sub")).status, 409, "MKCOL with a missing parent");
        assert.is((await del(t.baseUrl, "/s/missing.txt")).status, 404, "DELETE of a missing resource");

        assert.is((await put(t.baseUrl, "/s/dir/inner.txt", Buffer.from("inner"))).status, 201);
        assert.is(await settle(t.app, "/s/dir/inner.txt"), "committed");
        assert.is((await del(t.baseUrl, "/s/dir")).status, 200, "DELETE of a collection succeeds");
        assert.is((await head(t.baseUrl, "/s/dir/inner.txt")).status, 404, "the whole tree is gone");
        await flushDeletionQueue(t.app);
        assert.equal(filesChannelMessages(t.discord).length, 1, "only the surviving file's chunk remains in Discord");

        // RFC 4918 does not cover DELETE of the root; refusing it is our own guard against wiping the whole store.
        assert.is((await request(t.baseUrl, "DELETE", "/dav/", {})).status, 403, "DELETE of the root collection is forbidden");
    }, {}, { folders: ["/s"] });
});

test("spec: COPY and MOVE semantics (Overwrite F -> 412, T replaces, missing -> 404)", async () => {
    await withApp(async (t) => {
        const copy = (from: string, to: string, overwrite?: string) =>
            request(t.baseUrl, "COPY", "/dav" + from, {
                headers: { Destination: t.baseUrl + "/dav" + to, ...(overwrite ? { Overwrite: overwrite } : {}) },
            });
        const moveReq = (from: string, to: string, overwrite?: string) =>
            request(t.baseUrl, "MOVE", "/dav" + from, {
                headers: { Destination: t.baseUrl + "/dav" + to, ...(overwrite ? { Overwrite: overwrite } : {}) },
            });

        const a = Buffer.from("content-a");
        const b = Buffer.from("content-b-longer");
        assert.is((await put(t.baseUrl, "/c/a.txt", a)).status, 201);
        assert.is((await put(t.baseUrl, "/c/b.txt", b)).status, 201);
        assert.is(await settle(t.app, "/c/a.txt"), "committed");
        assert.is(await settle(t.app, "/c/b.txt"), "committed");

        // COPY to a new destination creates an independent copy with its own chunks.
        const created = await copy("/c/a.txt", "/c/copy.txt");
        assert.is(created.status, 201, "COPY to a new destination is 201 Created (RFC 4918 §10.5.1)");
        assert.ok((await get(t.baseUrl, "/c/copy.txt")).body.equals(a));
        // The staged copy is readable before its flush lands, but the copy session still owns the
        // path (writer-lock) until it commits — the overwrite attempts below wait for that.
        assert.is(await settle(t.app, "/c/copy.txt"), "committed");

        // Overwrite: F refuses and leaves the destination untouched; T replaces it (old chunks deleted).
        assert.is((await copy("/c/b.txt", "/c/copy.txt", "F")).status, 412, "COPY with Overwrite:F onto an existing target");
        assert.ok((await get(t.baseUrl, "/c/copy.txt")).body.equals(a), "the refused COPY changed nothing");
        const replaced = await copy("/c/b.txt", "/c/copy.txt", "T");
        assert.is(replaced.status, 204, "COPY onto an existing destination with Overwrite:T is 204 No Content");
        assert.ok((await get(t.baseUrl, "/c/copy.txt")).body.equals(b), "the destination now holds the source content");
        await flushDeletionQueue(t.app);
        assert.equal(filesChannelMessages(t.discord).length, 3, "a + b + the copy, with the replaced copy's old chunk deleted");

        assert.is((await copy("/c/nope.txt", "/c/x.txt")).status, 404, "COPY of a missing source");
        assert.is((await copy("/c/a.txt", "/c/a.txt", "T")).status, 403, "COPY onto itself");

        // MOVE mirrors COPY: F refuses with 412, T replaces and the source is gone.
        assert.is((await moveReq("/c/b.txt", "/c/a.txt", "F")).status, 412, "MOVE with Overwrite:F onto an existing target");
        assert.ok((await get(t.baseUrl, "/c/a.txt")).body.equals(a), "the refused MOVE changed nothing");
        assert.is((await moveReq("/c/b.txt", "/c/a.txt", "T")).status, 204, "MOVE with Overwrite:T");
        assert.ok((await get(t.baseUrl, "/c/a.txt")).body.equals(b));
        assert.is((await head(t.baseUrl, "/c/b.txt")).status, 404, "the source is gone after MOVE");
        await flushDeletionQueue(t.app);
        assert.equal(filesChannelMessages(t.discord).length, 2, "the replaced file's chunks were deleted; MOVE itself copies nothing");

        assert.is((await moveReq("/c/nope.txt", "/c/x.txt")).status, 404, "MOVE of a missing source");

        // COPY Depth (RFC 4918 §10.5.1): 0 = only the collection, 1 = immediate members, default = recursive.
        const copyDepth = (to: string, depth: string) =>
            request(t.baseUrl, "COPY", "/dav/c/tree", {
                headers: { Destination: t.baseUrl + "/dav" + to, Depth: depth },
            });
        assert.is((await mkcol(t.baseUrl, "/c/tree")).status, 201);
        assert.is((await mkcol(t.baseUrl, "/c/tree/sub")).status, 201);
        assert.is((await mkcol(t.baseUrl, "/c/tree/emptysub")).status, 201);
        assert.is((await put(t.baseUrl, "/c/tree/a.txt", Buffer.from("tree-a"))).status, 201);
        assert.is((await put(t.baseUrl, "/c/tree/sub/b.txt", Buffer.from("tree-b"))).status, 201);
        assert.is(await settle(t.app, "/c/tree/a.txt"), "committed");
        assert.is(await settle(t.app, "/c/tree/sub/b.txt"), "committed");
        const fsx = t.app.getFs();

        assert.is((await copyDepth("/c/copy0", "0")).status, 201);
        assert.ok(fsx.existsSync("/c/copy0") && !fsx.existsSync("/c/copy0/a.txt"), "Depth:0 creates only the empty collection");

        assert.is((await copyDepth("/c/copy1", "1")).status, 201);
        // The copy is staged and finishes in the background (like an upload): the size is the destination's
        // right away (live session), and the committed entry carries it once the flush lands.
        assert.is(t.app.getStaging().getLive("/c/copy1/a.txt")?.visibleSize ?? fsx.getFile("/c/copy1/a.txt").size, 6, "Depth:1 copies immediate files");
        assert.is(await settle(t.app, "/c/copy1/a.txt"), "committed");
        assert.is(fsx.getFile("/c/copy1/a.txt").size, 6, "Depth:1 copies immediate files");
        assert.ok(fsx.existsSync("/c/copy1/sub") && !fsx.existsSync("/c/copy1/sub/b.txt"), "Depth:1 creates sub-collections empty");
        assert.ok(fsx.existsSync("/c/copy1/emptysub"), "Depth:1 creates empty sub-collections");

        assert.is((await copyDepth("/c/copyfull", "infinity")).status, 201);
        assert.ok((await get(t.baseUrl, "/c/copyfull/sub/b.txt")).body.equals(Buffer.from("tree-b")), "Depth:infinity copies recursively");
        assert.ok(fsx.existsSync("/c/copyfull/emptysub"), "recursive COPY preserves empty sub-collections");
    }, {}, { folders: ["/c"] });
});

test("spec: LOCK/UNLOCK lifecycle and PROPPATCH dead properties", async () => {
    await withApp(async (t) => {
        assert.is((await put(t.baseUrl, "/lock/a.txt", Buffer.from("lockable"))).status, 201);
        assert.is(await settle(t.app, "/lock/a.txt"), "committed");

        // PROPPATCH sets a dead property, PROPFIND reads it back.
        const patch = await request(t.baseUrl, "PROPPATCH", "/dav/lock/a.txt", {
            body: Buffer.from(`<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><x:rating xmlns:x="urn:test">5</x:rating></D:prop></D:set></D:propertyupdate>`),
        });
        assert.is(patch.status, 207);
        assert.ok(patch.body.toString().includes("200 OK"), "PROPPATCH reports per-property success");
        const readBack = await request(t.baseUrl, "PROPFIND", "/dav/lock/a.txt", {
            headers: { Depth: "0" },
            body: Buffer.from(`<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><x:rating xmlns:x="urn:test"/></D:prop></D:propfind>`),
        });
        assert.is(readBack.status, 207);
        assert.ok(readBack.body.toString().includes(">5<"), "the dead property round-trips: " + readBack.body.toString().slice(0, 400));

        const lockBody = Buffer.from(`<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner><D:href>http://example.org/</D:href></D:owner></D:lockinfo>`);
        const locked = await request(t.baseUrl, "LOCK", "/dav/lock/a.txt", { body: lockBody });
        assert.is(locked.status, 200, "LOCK succeeds with a lockdiscovery body");
        const tokenMatch = /<D:href>([^<]+)<\/D:href>/.exec(locked.body.toString());
        assert.ok(tokenMatch, "the lock token is returned in the lockdiscovery");
        const token = tokenMatch![1];

        assert.is((await request(t.baseUrl, "LOCK", "/dav/lock/a.txt", { body: lockBody })).status, 423, "a conflicting LOCK is refused with 423 Locked");
        assert.is((await put(t.baseUrl, "/lock/a.txt", Buffer.from("sneaky"))).status, 423, "PUT under lock without the token is refused (RFC 4918 §7.5)");
        const withToken = await request(t.baseUrl, "PUT", "/dav/lock/a.txt", {
            headers: { If: `(<${token}>)` },
            body: Buffer.from("with-token"),
        });
        assert.is(withToken.status, 200, "PUT under lock with the token submitted in If succeeds");
        assert.is((await get(t.baseUrl, "/lock/a.txt")).body.toString(), "with-token");

        assert.is((await request(t.baseUrl, "UNLOCK", "/dav/lock/a.txt", {})).status, 400, "UNLOCK without a Lock-Token header");
        const wrongToken = await request(t.baseUrl, "UNLOCK", "/dav/lock/a.txt", { headers: { "Lock-Token": "<urn:uuid:00000000-0000-0000-0000-000000000000>" } });
        assert.is(wrongToken.status, 409, "UNLOCK with a token that matches no lock is 409 (RFC 4918 §9.11.1)");
        assert.is(
            (await request(t.baseUrl, "UNLOCK", "/dav/lock/a.txt", { headers: { "Lock-Token": `<${token}>` } })).status,
            204,
            "UNLOCK with the token releases the lock",
        );
        assert.is((await request(t.baseUrl, "LOCK", "/dav/lock/a.txt", { body: lockBody })).status, 200, "the resource can be locked again");
    }, {}, { folders: ["/lock"] });
});

test("spec: HEAD and ranged GET (206, suffix and open-ended ranges, 416 beyond the end)", async () => {
    await withApp(async (t) => {
        const data = Buffer.from("hello spec world");
        assert.is((await put(t.baseUrl, "/r/a.txt", data)).status, 201);
        assert.is(await settle(t.app, "/r/a.txt"), "committed");

        const headRes = await head(t.baseUrl, "/r/a.txt");
        assert.is(headRes.status, 200);
        assert.is(Number(headRes.headers["content-length"]), data.length);

        const ranged = await request(t.baseUrl, "GET", "/dav/r/a.txt", { headers: { Range: "bytes=2-5" } });
        assert.is(ranged.status, 206);
        assert.ok(String(ranged.headers["content-range"]).startsWith("bytes 2-5/"), "Content-Range echoes the slice: " + ranged.headers["content-range"]);
        assert.ok(ranged.body.equals(data.subarray(2, 6)));

        const suffix = await request(t.baseUrl, "GET", "/dav/r/a.txt", { headers: { Range: "bytes=-5" } });
        assert.is(suffix.status, 206);
        assert.ok(suffix.body.equals(Buffer.from("world")));

        const openEnded = await request(t.baseUrl, "GET", "/dav/r/a.txt", { headers: { Range: "bytes=11-" } });
        assert.is(openEnded.status, 206);
        assert.ok(openEnded.body.equals(data.subarray(11)));

        const beyond = await request(t.baseUrl, "GET", "/dav/r/a.txt", { headers: { Range: "bytes=9999-" } });
        assert.is(beyond.status, 416, "a range starting past the end is unsatisfiable (RFC 9110 §14.2)");
        assert.is(beyond.headers["content-range"], `bytes */${data.length}`);
    }, {}, { folders: ["/r"] });
});

test("spec: ranged GET fetches only the provider chunks overlapping the range", async () => {
    await withApp(async (t) => {
        const data = makeData(MAX_CHUNK_SIZE + 77_777, 93);
        assert.is((await put(t.baseUrl, "/r2/big.bin", data)).status, 201);
        assert.is(await settle(t.app, "/r2/big.bin"), "committed");
        assert.is(t.app.getFs().getFile("/r2/big.bin").chunks.length, 2, "stored as two Discord chunks");

        // A range inside the second chunk downloads only that chunk from Discord (not the preceding one).
        let before = t.discord.stats().downloads;
        const second = await request(t.baseUrl, "GET", "/dav/r2/big.bin", {
            headers: { Range: `bytes=${MAX_CHUNK_SIZE + 5000}-${MAX_CHUNK_SIZE + 5999}` },
        });
        assert.is(second.status, 206);
        assert.is(second.headers["content-range"], `bytes ${MAX_CHUNK_SIZE + 5000}-${MAX_CHUNK_SIZE + 5999}/${data.length}`);
        assert.ok(second.body.equals(data.subarray(MAX_CHUNK_SIZE + 5000, MAX_CHUNK_SIZE + 6000)));
        assert.is(t.discord.stats().downloads - before, 1, "only the overlapping chunk was downloaded");

        // A range crossing the chunk boundary downloads both overlapping chunks.
        before = t.discord.stats().downloads;
        const crossing = await request(t.baseUrl, "GET", "/dav/r2/big.bin", {
            headers: { Range: `bytes=${MAX_CHUNK_SIZE - 500}-${MAX_CHUNK_SIZE + 500}` },
        });
        assert.is(crossing.status, 206);
        assert.ok(crossing.body.equals(data.subarray(MAX_CHUNK_SIZE - 500, MAX_CHUNK_SIZE + 501)));
        assert.is(t.discord.stats().downloads - before, 2, "both overlapping chunks were downloaded");
    }, {}, { folders: ["/r2"] });
});

test("spec: conditional GET/HEAD (If-Match, If-None-Match, modified-since, If-Range)", async () => {
    await withApp(async (t) => {
        const data = Buffer.from("conditional-content");
        assert.is((await put(t.baseUrl, "/cond/a.txt", data)).status, 201);
        assert.is(await settle(t.app, "/cond/a.txt"), "committed");

        const plain = await get(t.baseUrl, "/cond/a.txt");
        assert.is(plain.status, 200);
        const etag = String(plain.headers["etag"] ?? "");
        assert.ok(etag.startsWith('"') && etag.endsWith('"'), "GET sends a quoted ETag our conditionals can use: " + etag);

        const future = new Date(Date.now() + 3600_000).toUTCString();
        const epoch = new Date(0).toUTCString();

        let r = await request(t.baseUrl, "GET", "/dav/cond/a.txt", { headers: { "If-None-Match": etag } });
        assert.is(r.status, 304, "If-None-Match with the current ETag");
        assert.is(r.body.length, 0);
        r = await request(t.baseUrl, "GET", "/dav/cond/a.txt", { headers: { "If-None-Match": "*" } });
        assert.is(r.status, 304, "If-None-Match: * on an existing resource");

        r = await request(t.baseUrl, "GET", "/dav/cond/a.txt", { headers: { "If-Match": '"bogus"' } });
        assert.is(r.status, 412, "If-Match with a non-matching ETag (RFC 9110 §13.1.1)");
        r = await request(t.baseUrl, "GET", "/dav/cond/a.txt", { headers: { "If-Match": etag } });
        assert.is(r.status, 200, "If-Match with the current ETag proceeds");
        assert.ok(r.body.equals(data));
        r = await request(t.baseUrl, "GET", "/dav/cond/a.txt", { headers: { "If-Match": "*" } });
        assert.is(r.status, 200, "If-Match: * on an existing resource proceeds");

        r = await request(t.baseUrl, "GET", "/dav/cond/a.txt", { headers: { "If-Modified-Since": future } });
        assert.is(r.status, 304, "If-Modified-Since in the future");
        r = await request(t.baseUrl, "GET", "/dav/cond/a.txt", { headers: { "If-Modified-Since": epoch } });
        assert.is(r.status, 200, "If-Modified-Since at the epoch");
        r = await request(t.baseUrl, "GET", "/dav/cond/a.txt", { headers: { "If-Unmodified-Since": epoch } });
        assert.is(r.status, 412, "If-Unmodified-Since at the epoch");

        r = await request(t.baseUrl, "HEAD", "/dav/cond/a.txt", { headers: { "If-None-Match": etag } });
        assert.is(r.status, 304, "conditional HEAD with a matching ETag");

        // If-Range: a mismatching validator ignores the Range (full representation), a matching one keeps it.
        r = await request(t.baseUrl, "GET", "/dav/cond/a.txt", { headers: { Range: "bytes=0-3", "If-Range": '"bogus"' } });
        assert.is(r.status, 200, "If-Range mismatch ignores the Range header");
        assert.ok(r.body.equals(data));
        r = await request(t.baseUrl, "GET", "/dav/cond/a.txt", { headers: { Range: "bytes=0-3", "If-Range": etag } });
        assert.is(r.status, 206, "If-Range match keeps the Range");
        assert.ok(r.body.equals(data.subarray(0, 4)));
    }, {}, { folders: ["/cond"] });
});

test("no unhandled rejections or uncaught exceptions in the http suite", () => {
    assert.equal(unhandledRejections, []);
    assert.equal(uncaughtExceptions, []);
});

