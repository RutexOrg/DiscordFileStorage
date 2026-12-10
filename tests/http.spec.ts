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

test("staging disabled: a newer upload of the same path still supersedes the older one", async () => {
    await withApp(async (t) => {
        const first = makeData(3 * MiB, 22);
        const second = makeData(400 * KiB, 23);

        const older = putSlowly(t.baseUrl, "/direct2/a.bin", first, { chunkSize: 64 * KiB, delayMs: 2 });
        await waitFor(() => (t.app.getStaging().getLive("/direct2/a.bin")?.committedBytes ?? 0) >= 256 * KiB, 5000, "the direct upload to be in progress");

        const newer = await put(t.baseUrl, "/direct2/a.bin", second);
        assert.ok(newer.status === 200 || newer.status === 201, "the newer upload wins, got " + newer.status);
        assert.is(putStatus(await older), 409, "the superseded upload is rejected");

        assert.is(await settle(t.app, "/direct2/a.bin"), "committed");
        const downloaded = await get(t.baseUrl, "/direct2/a.bin");
        assert.ok(downloaded.body.equals(second), "the content of the newer upload");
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

test("two uploads of the same path: the newer one wins, the older one is answered with 409", async () => {
    await withApp(async (t) => {
        const release = t.discord.holdSends();
        const first = makeData(3 * MiB, 6);
        const second = makeData(400 * KiB, 7);

        const older = putSlowly(t.baseUrl, "/dup/a.bin", first, { chunkSize: 128 * KiB, delayMs: 2 });
        await waitFor(() => (t.app.getStaging().getLive("/dup/a.bin")?.committedBytes ?? 0) >= 256 * KiB, 5000, "the first upload to be in progress");

        const newer = await put(t.baseUrl, "/dup/a.bin", second);
        assert.ok(newer.status === 200 || newer.status === 201, "200: the entry already existed, got " + newer.status);

        assert.is(putStatus(await older), 409);
        release();

        assert.is(await settle(t.app, "/dup/a.bin"), "committed");
        await expectStagingEmpty(t.stagingDirectory);
        const downloaded = await get(t.baseUrl, "/dup/a.bin");
        assert.is(downloaded.status, 200);
        assert.ok(downloaded.body.equals(second), "the content of the newer upload");
        assert.equal(filesChannelMessages(t.discord).length, 1, "only the chunks of the winning upload");
        assert.is(t.discord.storedBytes("files"), second.length);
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

        assert.is((await move(t.baseUrl, "/mv/a.bin", "/mv/renamed.bin")).status, 204);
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

        assert.is((await move(t.baseUrl, "/dir", "/dir2")).status, 204);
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
    }, { enableEncrypt: true, encryptPassword: "test-password" }, { folders: ["/enc"] });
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
    }, { enableEncrypt: true, encryptPassword: "test-password" }, { folders: ["/enc-staged"] });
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
    }, { enableEncrypt: true, encryptPassword: "test-password" }, { folders: ["/enc-direct"], staging: { enabled: false } });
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

test("no unhandled rejections or uncaught exceptions in the http suite", () => {
    assert.equal(unhandledRejections, []);
    assert.equal(uncaughtExceptions, []);
});

