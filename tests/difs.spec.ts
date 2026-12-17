import { pipeline } from "stream/promises";
import { Readable } from "stream";
import { spawn } from "child_process";
import os from "os";

import { DiFSIndexLockedError } from "../src/fs/DiFSIndexLock.js";
import DiscordDiFSIndexLock from "../src/fs/DiscordDiFSIndexLock.js";
import DiscordIndexStore from "../src/fs/DiscordIndexStore.js";
import type { Client, TextChannel } from "discord.js";
import {
    isDiFSMetadataLockLocallyDead,
    parseDiFSMetadataLock,
    withDiFSIndexLockLine,
    type DiFSMetadataLockRecord,
} from "../src/fs/DiFSMetadataLock.js";
import { DiFSError } from "../src/fs/DiFSError.js";
import { baseDiFSPath, isAtOrBelow, normalizeDiFSPath, parentDiFSPath } from "../src/fs/DiFSPath.js";
import DiFS, { type IDiFSHost } from "../src/fs/DiFS.js";
import type DICloudApp from "../src/DICloudApp.js";
import type { StagedUploadPhase } from "../src/staging/types.js";
import {
    filesChannelMessages,
    flushDeletionQueue,
    get,
    makeData,
    request,
    sleep,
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

test("chunk pins are reference-counted: deletion stays deferred until the last reader releases", async () => {
    await withApp(async (t) => {
        const data = makeData(64 * 1024, 81);
        assert.is(await uploadHttp(t.baseUrl, "/pinned.bin", data), 201);
        assert.is(await settle(t.app, "/pinned.bin"), "committed");
        const chunkId = t.app.getFs().getFile("/pinned.bin").chunks[0].id;
        const provider = t.app.getProvider();

        provider.pinChunkMessages([chunkId]);
        provider.pinChunkMessages([chunkId]);
        provider.addToDeletionQueue([chunkId]);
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

/* ----------------------------------------------------------------------------------------- */
/* Discord-backed index lock (claim lives in the metadata message content)                     */
/* ----------------------------------------------------------------------------------------- */

function fakeMetadataHost(initialContent: string, editedAt: number = Date.now()) {
    const state = {
        content: initialContent,
        editedAt,
        onEdit: undefined as ((content: string) => void) | undefined,
    };
    return {
        state,
        host: {
            readMetadataContent: async () => ({ content: state.content, editedAt: state.editedAt }),
            editMetadataContent: async (content: string) => {
                state.content = content;
                state.editedAt = Date.now();
                state.onEdit?.(content);
            },
        },
    };
}

/** Minimal discord.js-like metadata channel for DiscordIndexStore: one message whose edit updates state. */
function fakeMetaChannel(initialContent: string) {
    const state = { content: initialContent, editedAt: Date.now() };
    const message = {
        id: "meta-message-1",
        get content() {
            return state.content;
        },
        get editedTimestamp() {
            return state.editedAt;
        },
        edit: async ({ content }: { content: string }) => {
            state.content = content;
            state.editedAt = Date.now();
            return message;
        },
    };
    const channel = {
        id: "meta-channel-1",
        messages: {
            fetch: async (arg?: { message?: string } | { limit?: number } | string) => {
                if (typeof arg === "string" || (arg && typeof arg === "object" && "message" in arg)) {
                    return message;
                }
                return new Map([[message.id, message]]);
            },
        },
        send: async () => message,
    };
    return { state, channel };
}

function lockRecord(overrides: Partial<DiFSMetadataLockRecord> = {}): DiFSMetadataLockRecord {
    return { token: "token-1", heartbeatAt: new Date().toISOString(), pid: 4242, host: "test-host", ...overrides };
}

test("the di-lock line round-trips through parse/insert/replace/remove without touching other lines", async () => {
    const content = "DiscordFS Metadata ✔\n\nLast saved: someday\nHash: (abc)";
    const record = lockRecord();
    const withLock = withDiFSIndexLockLine(content, record);
    assert.equal(parseDiFSMetadataLock(withLock), record);
    // The written line carries token + heartbeatAt + the pid/host liveness fast path — no other junk.
    const lockLine = withLock.split("\n").find((line) => line.startsWith("di-lock:"))!;
    assert.equal(Object.keys(JSON.parse(lockLine.slice("di-lock:".length).trim())), ["token", "heartbeatAt", "pid", "host"]);
    // A legacy line still parses: pid/host are kept, the old junk fields (v/startedAt) are dropped.
    const legacy = 'DiscordFS Metadata ✔\ndi-lock: {"v":1,"token":"old-token","host":"h","pid":4242,"startedAt":"2026-01-01T00:00:00.000Z","heartbeatAt":"2026-01-01T00:00:00.000Z"}';
    assert.equal(parseDiFSMetadataLock(legacy), { token: "old-token", heartbeatAt: "2026-01-01T00:00:00.000Z", pid: 4242, host: "h" });
    assert.ok(withLock.includes("Last saved: someday") && withLock.includes("Hash: (abc)"), "other lines preserved");

    const replaced = withDiFSIndexLockLine(withLock, lockRecord({ token: "token-2" }));
    assert.is(parseDiFSMetadataLock(replaced)?.token, "token-2");
    assert.is(replaced.split("\n").filter((line) => line.startsWith("di-lock:")).length, 1, "still exactly one lock line");

    const removed = withDiFSIndexLockLine(replaced, null);
    assert.is(parseDiFSMetadataLock(removed), undefined);
    assert.is(removed, content, "removal restores the original content byte for byte");
});

test("Discord lock: claim, refusal of a second writer, read lease, and release removes only our token", async () => {
    const fake = fakeMetadataHost("DiscordFS Metadata ✔\n\nLast saved: x");
    // Fast heartbeat: the watching second writer proves the owner alive from its next beat.
    const lock = new DiscordDiFSIndexLock(fake.host, { settleMs: 0, heartbeatMs: 25, staleMs: 75 });
    const info = { guildId: "g1", metaChannelId: "m1" };

    const lease = await lock.acquire(info, { allowReadIndex: false });
    assert.is(lease.mode, "write");
    assert.is(parseDiFSMetadataLock(fake.state.content)?.token, lease.ownerId);
    assert.ok(fake.state.content.includes("Last saved: x"), "claim preserved the rest of the message");

    let refused: unknown;
    try {
        await lock.acquire(info, { allowReadIndex: false });
    } catch (err) {
        refused = err;
    }
    assert.ok(refused instanceof DiFSIndexLockedError, "second writer refused: " + String(refused));
    assert.not.ok(String(refused).includes("pid"), "refusal carries no pid/host diagnostics");

    const reader = await lock.acquire(info, { allowReadIndex: true });
    assert.is(reader.mode, "read");
    assert.is(parseDiFSMetadataLock(fake.state.content)?.token, lease.ownerId, "a read lease edits nothing");
    await reader.release();
    assert.is(parseDiFSMetadataLock(fake.state.content)?.token, lease.ownerId, "read release touches nothing");

    await lease.release();
    assert.is(parseDiFSMetadataLock(fake.state.content), undefined, "release removed our token line");
    assert.ok(fake.state.content.includes("Last saved: x"), "the rest of the message survived cleanup");
    await lease.release(); // idempotent
    assert.is(parseDiFSMetadataLock(fake.state.content), undefined);

    const again = await lock.acquire(info, { allowReadIndex: false });
    assert.is(again.mode, "write", "the index is claimable again after cleanup");
    await again.release();
});

test("Discord lock: read mode does not read or edit a foreign lock", async () => {
    let reads = 0;
    let edits = 0;
    const foreign = lockRecord({ token: "foreign-token", heartbeatAt: new Date().toISOString() });
    const host = {
        readMetadataContent: async () => {
            reads++;
            return { content: withDiFSIndexLockLine("DiscordFS Metadata ✔", foreign), editedAt: Date.now() };
        },
        editMetadataContent: async () => {
            edits++;
        },
    };
    const lock = new DiscordDiFSIndexLock(host, { settleMs: 0 });

    const lease = await lock.acquire({ guildId: "g1", metaChannelId: "m1" }, { allowReadIndex: true });

    assert.is(lease.mode, "read");
    assert.is(reads, 0, "read mode must not even read the metadata message for the lock");
    assert.is(edits, 0, "read mode must not edit the metadata message");
    await lease.release();
    assert.is(reads, 0);
    assert.is(edits, 0);
});

test("Discord index store: --allow-read-index takes the normal write lease when the index is free", async () => {
    const fake = fakeMetaChannel("DiscordFS Metadata ✔");
    const store = new DiscordIndexStore({
        client: {} as Client,
        getMetaChannel: () => fake.channel as unknown as TextChannel,
        guildId: "g1",
        metaChannelName: "meta",
        settleMs: 0,
        getTreeSizeBytes: () => 0,
        saveToDriveFallback: () => {},
    });
    await store.locateOrCreate();

    const lease = await store.acquireLease(undefined, { allowReadIndex: true });

    assert.is(lease.mode, "write");
    assert.is(parseDiFSMetadataLock(fake.state.content)?.token, lease.ownerId, "it owns the lock line");
    await lease.release();
    assert.is(parseDiFSMetadataLock(fake.state.content), undefined);
});

test("Discord index store: --allow-read-index starts in forced write mode when another writer holds the lock", async () => {
    const base = "DiscordFS Metadata ✔";
    const fake = fakeMetaChannel(withDiFSIndexLockLine(base, lockRecord({ token: "foreign-token" })));
    // The foreign owner is alive: its heartbeat advances, so a normal writer is refused.
    const heartbeat = setInterval(() => {
        fake.state.content = withDiFSIndexLockLine(base, lockRecord({ token: "foreign-token" }));
        fake.state.editedAt = Date.now();
    }, 50);
    try {
        const store = new DiscordIndexStore({
            client: {} as Client,
            getMetaChannel: () => fake.channel as unknown as TextChannel,
            guildId: "g1",
            metaChannelName: "meta",
            settleMs: 0,
            getTreeSizeBytes: () => 0,
            saveToDriveFallback: () => {},
        });
        await store.locateOrCreate();

        let refused: unknown;
        try {
            await store.acquireLease(undefined, { allowReadIndex: false });
        } catch (err) {
            refused = err;
        }
        assert.ok(refused instanceof DiFSIndexLockedError, "a normal writer is still refused: " + String(refused));

        const lease = await store.acquireLease(undefined, { allowReadIndex: true });
        assert.is(lease.mode, "write", "forced start is a normal writer, not a read-only inspection");
        assert.is(parseDiFSMetadataLock(fake.state.content)?.token, "foreign-token", "it does not steal the foreign lock line");
        await lease.release();
        assert.is(parseDiFSMetadataLock(fake.state.content)?.token, "foreign-token", "release leaves the foreign lock alone");
    } finally {
        clearInterval(heartbeat);
    }
});

test("Discord lock: a stale owner's token is taken over", async () => {
    const stale = lockRecord({ token: "old-token", heartbeatAt: new Date(Date.now() - 600_000).toISOString() });
    const fake = fakeMetadataHost(withDiFSIndexLockLine("DiscordFS Metadata ✔", stale), Date.now() - 600_000);
    const lock = new DiscordDiFSIndexLock(fake.host, { settleMs: 0, heartbeatMs: 60_000 });

    const lease = await lock.acquire({ guildId: "g1", metaChannelId: "m1" }, { allowReadIndex: false });
    assert.not.ok(lease.ownerId === "old-token", "a fresh token replaced the stale one");
    assert.is(parseDiFSMetadataLock(fake.state.content)?.token, lease.ownerId);
    await lease.release();
});

test("Discord lock: a fresh-but-silent owner's lock is taken over in the same attempt once its heartbeat stops", async () => {
    const fake = fakeMetadataHost("DiscordFS Metadata ✔\n\nLast saved: x");
    // Owner claims, then "crashes": its 60s heartbeat never fires during the test, so the
    // fresh stamp on its lock line never advances again.
    const ownerLock = new DiscordDiFSIndexLock(fake.host, { settleMs: 0, heartbeatMs: 60_000 });
    const ownerLease = await ownerLock.acquire({ guildId: "g1", metaChannelId: "m1" }, { allowReadIndex: false });
    assert.is(parseDiFSMetadataLock(fake.state.content)?.token, ownerLease.ownerId);

    const challenger = new DiscordDiFSIndexLock(fake.host, { settleMs: 0, heartbeatMs: 25, staleMs: 150 });
    const startedAt = Date.now();
    const lease = await challenger.acquire({ guildId: "g1", metaChannelId: "m1" }, { allowReadIndex: false });
    const elapsedMs = Date.now() - startedAt;

    assert.is(lease.mode, "write", "the challenger took over without a manual retry");
    assert.not.ok(lease.ownerId === ownerLease.ownerId, "a fresh token replaced the dead owner's");
    assert.is(parseDiFSMetadataLock(fake.state.content)?.token, lease.ownerId);
    assert.ok(elapsedMs >= 100 && elapsedMs < 5_000, "takeover waited out the stale window only (" + elapsedMs + "ms)");
    await lease.release();
});

test("Discord lock: locally-dead same-host owner is taken over instantly, without waiting out the stale window", async () => {
    // A pid that provably no longer exists on this host.
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await new Promise<void>((resolve, reject) => {
        child.once("exit", () => resolve());
        child.once("error", reject);
    });
    const deadRecord = lockRecord({ token: "dead-owner", pid: child.pid!, host: os.hostname() });
    const fake = fakeMetadataHost(withDiFSIndexLockLine("DiscordFS Metadata ✔", deadRecord), Date.now());
    assert.is(isDiFSMetadataLockLocallyDead(deadRecord, os.hostname(), () => false), true);
    assert.is(isDiFSMetadataLockLocallyDead(deadRecord, os.hostname(), () => true), false, "a live pid is never locally dead");
    assert.is(isDiFSMetadataLockLocallyDead(deadRecord, "some-other-host", () => false), false, "cross-host records are never locally dead");
    assert.is(isDiFSMetadataLockLocallyDead({ ...deadRecord, pid: process.pid }, os.hostname(), () => false), false, "our own pid is never locally dead");

    // Default-scale stale window (15s): the takeover must not wait for it.
    const lock = new DiscordDiFSIndexLock(fake.host, { settleMs: 0, heartbeatMs: 60_000 });
    const startedAt = Date.now();
    const lease = await lock.acquire({ guildId: "g1", metaChannelId: "m1" }, { allowReadIndex: false });
    const elapsedMs = Date.now() - startedAt;

    assert.is(lease.mode, "write");
    assert.not.ok(lease.ownerId === "dead-owner");
    assert.is(parseDiFSMetadataLock(fake.state.content)?.token, lease.ownerId);
    assert.ok(elapsedMs < 2_000, "dead same-host pid bypassed the stale window (" + elapsedMs + "ms)");
    await lease.release();
});

test("Discord lock: an in-flight heartbeat cannot resurrect the lock line after release", async () => {
    const fake = fakeMetadataHost("DiscordFS Metadata ✔");
    // Slow every edit so heartbeats are genuinely in flight while release() runs.
    const slowHost = {
        readMetadataContent: fake.host.readMetadataContent,
        editMetadataContent: async (content: string) => {
            await sleep(25);
            fake.state.content = content;
            fake.state.editedAt = Date.now();
        },
    };
    const lock = new DiscordDiFSIndexLock(slowHost, { settleMs: 0, heartbeatMs: 10, staleMs: 30 });
    const lease = await lock.acquire({ guildId: "g1", metaChannelId: "m1" }, { allowReadIndex: false });

    await sleep(35); // let a heartbeat get in flight
    await lease.release();
    await sleep(120); // several heartbeat cadences pass

    assert.is(parseDiFSMetadataLock(fake.state.content), undefined, "no zombie token resurrected after release");
});

test("Discord lock: a claim overwritten inside the settle window loses to the surviving token", async () => {
    const fake = fakeMetadataHost("DiscordFS Metadata ✔");
    const foreign = lockRecord({ token: "foreign-token" });
    // The winner is alive: it keeps heartbeating its token while the loser watches.
    let winnerHeartbeat: ReturnType<typeof setInterval> | undefined;
    // Simulate the other claimant's edit landing right after ours, before the verify re-read.
    fake.state.onEdit = () => {
        fake.state.onEdit = undefined;
        fake.state.content = withDiFSIndexLockLine(fake.state.content, foreign);
        fake.state.editedAt = Date.now();
        winnerHeartbeat = setInterval(() => {
            fake.state.content = withDiFSIndexLockLine(fake.state.content, lockRecord({ token: "foreign-token" }));
            fake.state.editedAt = Date.now();
        }, 10);
    };
    const lock = new DiscordDiFSIndexLock(fake.host, { settleMs: 0, heartbeatMs: 25, staleMs: 75 });

    let refused: unknown;
    try {
        await lock.acquire({ guildId: "g1", metaChannelId: "m1" }, { allowReadIndex: false });
    } catch (err) {
        refused = err;
    } finally {
        if (winnerHeartbeat) {
            clearInterval(winnerHeartbeat);
        }
    }
    assert.ok(refused instanceof DiFSIndexLockedError, "the overwritten claimant refuses: " + String(refused));
    assert.is(parseDiFSMetadataLock(fake.state.content)?.token, "foreign-token", "the winner's token is untouched");
});

test("Discord lock: losing the lock fences via verifyStillOwned and release never removes a foreign token", async () => {
    const fake = fakeMetadataHost("DiscordFS Metadata ✔");
    const lock = new DiscordDiFSIndexLock(fake.host, { settleMs: 0, heartbeatMs: 60_000 });
    const lease = await lock.acquire({ guildId: "g1", metaChannelId: "m1" }, { allowReadIndex: false });

    let lostCalls = 0;
    lease.onLost = () => { lostCalls++; };
    assert.is(await lease.verifyStillOwned?.(), true);

    // Another host takes over (its edit lands in the message).
    const foreign = lockRecord({ token: "foreign-token" });
    fake.state.content = withDiFSIndexLockLine(fake.state.content, foreign);
    fake.state.editedAt = Date.now();

    assert.is(await lease.verifyStillOwned?.(), false, "verification reports the loss");
    assert.is(lease.isLost?.(), true);
    assert.is(lostCalls, 1, "onLost fired exactly once");
    assert.is(await lease.verifyStillOwned?.(), false);
    assert.is(lostCalls, 1, "onLost does not fire again");

    await lease.release();
    assert.is(parseDiFSMetadataLock(fake.state.content)?.token, "foreign-token", "release left the foreign token alone");
});

test("the running app carries its lock token in the metadata message and removes it on shutdown", async () => {
    let metaChannel: ReturnType<DICloudApp["getMetadataChannel"]> | undefined;
    let duringContent = "";
    await withApp(async (t) => {
        metaChannel = t.app.getMetadataChannel();
        const messages = await metaChannel.messages.fetch({ limit: 1 });
        duringContent = [...messages.values()][0].content;
        assert.ok(parseDiFSMetadataLock(duringContent), "lock token present while running: " + duringContent.split("\n")[1]);
    });

    assert.ok(duringContent.includes("di-lock:"), "the token was in the message during the run");
    const messages = await metaChannel!.messages.fetch({ limit: 1 });
    const afterContent = [...messages.values()][0].content;
    assert.is(parseDiFSMetadataLock(afterContent), undefined, "shutdown cleanup removed the token line");
    assert.ok(afterContent.includes("DiscordFS Metadata"), "the metadata message itself is intact after cleanup");
});

test("Discord lock: a claim overwritten by a legacy saver (no lock line) retries and eventually sticks", async () => {
    const fake = fakeMetadataHost("DiscordFS Metadata ✔");
    let edits = 0;
    const host = {
        readMetadataContent: fake.host.readMetadataContent,
        editMetadataContent: async (content: string) => {
            edits++;
            // The first claim is overwritten by a legacy process saving the index without a
            // lock line; subsequent claims stick.
            fake.state.content = edits === 1 ? withDiFSIndexLockLine(content, null) : content;
            fake.state.editedAt = Date.now();
        },
    };
    const lock = new DiscordDiFSIndexLock(host, { settleMs: 0, heartbeatMs: 60_000 });
    const lease = await lock.acquire({ guildId: "g1", metaChannelId: "m1" }, { allowReadIndex: false });
    assert.is(lease.mode, "write");
    assert.is(parseDiFSMetadataLock(fake.state.content)?.token, lease.ownerId);
    assert.ok(edits >= 2, "the claim was retried after vanishing");
    await lease.release();
});
