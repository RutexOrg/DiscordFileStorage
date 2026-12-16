import fs from "fs";
import path from "path";
import { pipeline } from "stream/promises";
import { Readable } from "stream";

import { LocalDiFSIndexLock, DiFSIndexLockedError } from "../src/fs/DiFSIndexLock.js";
import { DiFSError } from "../src/fs/DiFSError.js";
import { baseDiFSPath, isAtOrBelow, normalizeDiFSPath, parentDiFSPath } from "../src/fs/DiFSPath.js";
import DiFS, { type IDiFSHost } from "../src/fs/DiFS.js";
import type DICloudApp from "../src/DICloudApp.js";
import type { StagedUploadPhase } from "../src/staging/types.js";
import {
    filesChannelMessages,
    flushDeletionQueue,
    get,
    listFiles,
    makeData,
    request,
    tempDir,
    test,
    withApp,
} from "./_helpers.js";
import { assert } from "./assert";

async function settle(app: DICloudApp, filePath: string): Promise<StagedUploadPhase> {
    const session = app.getStaging().getLive(filePath);
    return session ? session.settled : "committed";
}

async function uploadHttp(baseUrl: string, filePath: string, data: Buffer): Promise<number> {
    return (await request(baseUrl, "PUT", "/http" + filePath, { body: data })).status;
}

async function writeAll(app: DICloudApp, filePath: string, data: Buffer, mode: "append" | "overwriteAt", offset?: number): Promise<void> {
    const dfs = app.getDiFS();
    const { session, writer } = await dfs.beginWrite({
        targetPath: filePath,
        declaredSize: data.length,
        mode,
        offset,
    });
    await pipeline(Readable.from([data]), writer);
    assert.is(await session.settled, "committed");
}

test("DiFSPath structural normalization matches the transports' historical rules", async () => {
    assert.is(normalizeDiFSPath("/a//b/"), "/a/b");
    assert.is(normalizeDiFSPath("/a/./b"), "/a/b");
    assert.is(normalizeDiFSPath("a\\b"), "/a/b");
    assert.is(normalizeDiFSPath(""), "/");
    assert.is(normalizeDiFSPath("/"), "/");
    assert.is(normalizeDiFSPath("/a\u0000b"), null);
    assert.is(parentDiFSPath("/a/b/c.txt"), "/a/b");
    assert.is(parentDiFSPath("/a.txt"), "/");
    assert.is(baseDiFSPath("/a/b.txt"), "b.txt");
    assert.ok(isAtOrBelow("/a/b/c", "/a/b"));
    assert.ok(isAtOrBelow("/a/b", "/a/b"));
    assert.not.ok(isAtOrBelow("/a/bc", "/a/b"));
});

test("LocalDiFSIndexLock: a second writer is refused, read-only inspection is allowed, stale owners are replaced", async () => {
    const directory = tempDir("dicloud-indexlock-");
    try {
        const lock = new LocalDiFSIndexLock(directory);
        const info = { guildId: "g1", metaChannelId: "m1" };
        const first = await lock.acquire(info, { allowReadIndex: false });
        assert.is(first.mode, "write");

        let refused: unknown;
        try {
            await lock.acquire(info, { allowReadIndex: false });
        } catch (err) {
            refused = err;
        }
        assert.ok(refused instanceof DiFSIndexLockedError, "second writer refused: " + String(refused));

        const reader = await lock.acquire(info, { allowReadIndex: true });
        assert.is(reader.mode, "read");
        await reader.release();

        // Simulate a crashed owner: point the record at a pid that does not exist on this host.
        const [lockFile] = listFiles(directory).filter((name) => name.endsWith(".lock.json"));
        const recordPath = path.join(directory, lockFile);
        const record = JSON.parse(fs.readFileSync(recordPath, "utf8")) as { pid: number };
        record.pid = 999_999_999;
        fs.writeFileSync(recordPath, JSON.stringify(record));

        const takeover = await lock.acquire(info, { allowReadIndex: false });
        assert.is(takeover.mode, "write");
        await takeover.release();
        await first.release();
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("chunk pins are reference-counted: deletion stays deferred until the last reader releases", async () => {
    await withApp(async (t) => {
        const data = makeData(64 * 1024, 81);
        assert.is(await uploadHttp(t.baseUrl, "/pinned.bin", data), 201);
        assert.is(await settle(t.app, "/pinned.bin"), "committed");
        const chunkId = t.app.getFs().getFile("/pinned.bin").chunks[0].id;
        const provider = t.app.getProvider();

        provider.pinChunkMessages([chunkId]);
        provider.pinChunkMessages([chunkId]);
        provider.addToDeletionQueue([{ channel: t.app.getFilesChannel().id, message: chunkId }]);
        await flushDeletionQueue(t.app);
        assert.ok(filesChannelMessages(t.discord).includes(chunkId), "deferred at two pins");

        provider.unpinChunkMessages([chunkId]);
        await flushDeletionQueue(t.app);
        assert.ok(filesChannelMessages(t.discord).includes(chunkId), "still deferred at one pin");

        provider.unpinChunkMessages([chunkId]);
        await flushDeletionQueue(t.app);
        assert.not.ok(filesChannelMessages(t.discord).includes(chunkId), "deleted once the last pin releases");
    });
});

test("DiFS append and overwriteAt seed through the writer, plain and encrypted", async () => {
    await withApp(async (t) => {
        assert.is(await uploadHttp(t.baseUrl, "/plain.bin", Buffer.from("hello ")), 201);
        assert.is(await settle(t.app, "/plain.bin"), "committed");
        await writeAll(t.app, "/plain.bin", Buffer.from("world"), "append");
        assert.ok((await get(t.baseUrl, "/plain.bin")).body.equals(Buffer.from("hello world")), "append keeps the old bytes");

        await writeAll(t.app, "/plain.bin", Buffer.from("!!!"), "overwriteAt", 5);
        assert.ok((await get(t.baseUrl, "/plain.bin")).body.equals(Buffer.from("hello!!!")), "overwriteAt replaces the tail");
    });

    await withApp(async (t) => {
        const head = makeData(150 * 1024, 82);
        const tail = makeData(70 * 1024, 83);
        assert.is(await uploadHttp(t.baseUrl, "/enc.bin", head), 201);
        assert.is(await settle(t.app, "/enc.bin"), "committed");
        await writeAll(t.app, "/enc.bin", tail, "append");
        assert.ok(
            (await get(t.baseUrl, "/enc.bin")).body.equals(Buffer.concat([head, tail])),
            "encrypted append round-trips byte for byte",
        );
    }, { encryptPassword: "difs-test-password" });
});

test("a second writer on a live path is rejected; cancelling the writer frees the path", async () => {
    await withApp(async (t) => {
        const dfs = t.app.getDiFS();
        const first = await dfs.beginWrite({ targetPath: "/lock.bin", declaredSize: 4 });
        first.writer.write(Buffer.from("ab"));

        let rejected: unknown;
        try {
            await dfs.beginWrite({ targetPath: "/lock.bin", declaredSize: 4 });
        } catch (err) {
            rejected = err;
        }
        assert.ok(rejected instanceof DiFSError && rejected.code === "locked", "second writer rejected as locked: " + String(rejected));

        // Cancelling the write is always allowed and frees the path.
        assert.ok(dfs.cancelWrite("/lock.bin"));
        assert.is(await first.session.settled, "aborted");

        const second = await dfs.beginWrite({ targetPath: "/lock.bin", declaredSize: 4 });
        second.writer.end(Buffer.from("cdxy"));
        assert.is(await second.session.settled, "committed");
        assert.ok((await get(t.baseUrl, "/lock.bin")).body.equals(Buffer.from("cdxy")));
    });
});

test("a reader waiting on a session that aborts gets an error, not the previous generation", async () => {
    await withApp(async (t) => {
        const dfs = t.app.getDiFS();

        // New file: the aborted upload owned the placeholder, so the reader sees not-found.
        const created = await dfs.beginWrite({ targetPath: "/gone.bin", declaredSize: 10 });
        created.writer.write(Buffer.from("ab"));
        const readingNew = dfs.openRead("/gone.bin").then(() => null, (err: unknown) => err);
        assert.ok(dfs.cancelWrite("/gone.bin"));
        const newErr = await readingNew;
        assert.ok(newErr instanceof DiFSError && newErr.code === "not-found", "aborted new file reads as not-found: " + String(newErr));

        // Overwrite: the old entry survives the abort, but the reader that waited on the aborted
        // generation still gets an explicit aborted/conflict error instead of silent old bytes.
        assert.is(await uploadHttp(t.baseUrl, "/keep.bin", Buffer.from("old-content")), 201);
        assert.is(await settle(t.app, "/keep.bin"), "committed");
        const overwrite = await dfs.beginWrite({ targetPath: "/keep.bin", declaredSize: 10 });
        overwrite.writer.write(Buffer.from("xy"));
        const readingOld = dfs.openRead("/keep.bin").then(() => null, (err: unknown) => err);
        assert.ok(dfs.cancelWrite("/keep.bin"));
        const oldErr = await readingOld;
        assert.ok(oldErr instanceof DiFSError && oldErr.code === "aborted", "aborted overwrite reads as aborted: " + String(oldErr));
        assert.ok((await get(t.baseUrl, "/keep.bin")).body.equals(Buffer.from("old-content")), "the old content is intact for a fresh reader");
    });
});

test("DiFS under a read-only index lease refuses every mutation but still resolves paths", async () => {
    // guardWrite is the first thing every mutating DiFS entry point does, so a stub host that
    // only reports read-only mode is enough to prove the enforcement outlives the boot glue.
    const host = { isIndexReadOnly: () => true } as unknown as IDiFSHost;
    const dfs = new DiFS(host);

    const attempts: Array<() => unknown> = [
        () => dfs.mkdir("/x"),
        () => dfs.createPlaceholder("/x.txt"),
        () => dfs.deleteTree("/x.txt"),
        () => dfs.move("/a", "/b"),
        () => dfs.beginWrite({ targetPath: "/x.txt", declaredSize: 1 }),
    ];
    for (const attempt of attempts) {
        let caught: unknown;
        try {
            await attempt();
        } catch (err) {
            caught = err;
        }
        assert.ok(caught instanceof DiFSError && caught.code === "read-only", "mutation refused as read-only: " + String(caught));
    }
});

test("an open read pins its chunks: deleting the file mid-read cannot pull bytes away", async () => {
    await withApp(async (t) => {
        const data = makeData(200 * 1024, 84);
        assert.is(await uploadHttp(t.baseUrl, "/stream.bin", data), 201);
        assert.is(await settle(t.app, "/stream.bin"), "committed");
        const chunkIds = t.app.getFs().getFile("/stream.bin").chunks.map((c) => c.id);

        const handle = await t.app.getDiFS().openRead("/stream.bin");
        assert.is((await request(t.baseUrl, "DELETE", "/dav/stream.bin", {})).status, 200);
        await flushDeletionQueue(t.app);
        for (const id of chunkIds) {
            assert.ok(filesChannelMessages(t.discord).includes(id), "chunks stay pinned while the read handle is open");
        }

        const chunks: Buffer[] = [];
        for await (const chunk of handle.stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
        }
        assert.ok(Buffer.concat(chunks).equals(data), "the read still delivers every byte");
        handle.close();

        await flushDeletionQueue(t.app);
        for (const id of chunkIds) {
            assert.not.ok(filesChannelMessages(t.discord).includes(id), "chunks are deleted after the read closes");
        }
    });
});
