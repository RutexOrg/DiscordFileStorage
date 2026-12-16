import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { ChannelType } from "discord.js";
import { gcm } from "@noble/ciphers/aes";

import { assert } from "./assert";
import { test, FakeProvider, DEFAULT_BOOT_PARAMS, tempDir } from "./_helpers.js";
import CompositeProvider from "../src/provider/CompositeProvider.js";
import RepairService from "../src/provider/RepairService.js";
import { createVFile, type IFile } from "../src/file/IFile.js";
import {
    auditFileRecoverability,
    hasCompleteCopy,
    piecesForProvider,
    piecesOfChunk,
} from "../src/provider/chunkModel.js";
import { LocalFileIndexStore, StubIndexStore, UnsupportedIndexStoreError } from "../src/fs/IndexStore.js";
import { bootWithClient } from "../bootloader.js";
import { createFakeDiscordClient } from "../src/testing/FakeDiscordClient.js";

const stubApp = { getEncryptPassword: () => "group-test-password", shouldEncryptFiles: () => false } as never;

function composite(defs: Array<{ id: string; size: number; mode: "single" | "nas" | "parallel"; failWrites?: number; retryMs?: number }>) {
    const providers = new Map<string, FakeProvider>();
    const entries = defs.map((def) => {
        const provider = new FakeProvider(def.size, def.id);
        if (def.failWrites) {
            provider.failNextWrites(def.failWrites);
        }
        providers.set(def.id, provider);
        return { id: def.id, provider, mode: def.mode, failedUploadRetryTimeMs: def.retryMs };
    });
    return { group: new CompositeProvider(stubApp, entries), providers };
}

async function writeAll(provider: CompositeProvider, file: IFile, data: Buffer): Promise<void> {
    const stream = await provider.createWriteStream(file);
    await pipeline(Readable.from(data.length > 0 ? [data] : []), stream);
}

async function readAll(provider: CompositeProvider, file: IFile): Promise<Buffer> {
    const stream = await provider.createReadStream(file);
    const parts: Buffer[] = [];
    for await (const part of stream) {
        parts.push(Buffer.isBuffer(part) ? part : Buffer.from(part as Uint8Array));
    }
    return Buffer.concat(parts);
}

test("composite validation: mixed modes, wrong counts and id mismatches refuse", async () => {
    const a = new FakeProvider(4, "a");
    const b = new FakeProvider(4, "b");
    assert.throws(() => new CompositeProvider(stubApp, [
        { id: "a", provider: a, mode: "nas" },
        { id: "b", provider: b, mode: "parallel" },
    ]), /same mode/);
    assert.throws(() => new CompositeProvider(stubApp, [
        { id: "a", provider: a, mode: "parallel" },
    ]), /at least two/);
    assert.throws(() => new CompositeProvider(stubApp, [
        { id: "a", provider: a, mode: "single" },
        { id: "b", provider: b, mode: "single" },
    ]), /exactly one/);
    assert.throws(() => new CompositeProvider(stubApp, [
        { id: "zzz", provider: a, mode: "single" },
    ]), /does not match/);
});

test("single mode delegates unchanged and annotates chunk provider ids", async () => {
    const { group } = composite([{ id: "a", size: 4, mode: "single" }]);
    const file = createVFile("x.bin", 0, false);
    const data = Buffer.from("0123456789");
    await writeAll(group, file, data);
    assert.is(file.size, 10);
    assert.equal(file.chunks.map((c) => c.size), [4, 4, 2]);
    assert.ok(file.chunks.every((c) => c.providerId === "a"));
    assert.ok((await readAll(group, file)).equals(data));
});

test("NAS mode duplicates every logical chunk, cut per provider capacity and grouped as subChunks", async () => {
    const { group } = composite([
        { id: "a", size: 4, mode: "nas" },
        { id: "b", size: 2, mode: "nas" },
    ]);
    const file = createVFile("x.bin", 0, false);
    const data = Buffer.from("0123456789");
    await writeAll(group, file, data);

    assert.is(file.size, 10);
    assert.equal(file.chunks.map((c) => c.size), [4, 4, 2]);
    // First logical chunk: one 4-byte piece on a, two 2-byte subChunks on b.
    assert.is(file.chunks[0].providerId, "a");
    assert.equal((file.chunks[0].subChunks ?? []).map((c) => [c.providerId, c.size]), [["b", 2], ["b", 2]]);
    for (const chunk of file.chunks) {
        assert.ok(hasCompleteCopy(chunk, "a", "a"));
        assert.ok(hasCompleteCopy(chunk, "b", "a"));
    }
    assert.ok((await readAll(group, file)).equals(data));
});

test("NAS mode commits with a missing copy, warns, and repair delivers it later (server-copy)", async () => {
    const { group } = composite([
        { id: "a", size: 4, mode: "nas" },
        { id: "b", size: 2, mode: "nas", failWrites: 1 },
    ]);
    const file = createVFile("x.bin", 0, false);
    const data = Buffer.from("0123456789");
    await writeAll(group, file, data);

    assert.ok(file.copyRepair?.["b"], "a temporary repair entry was recorded for b");
    assert.is(file.copyRepair!["b"].attempts, 0);
    assert.ok((await readAll(group, file)).equals(data), "readable from the surviving copies");

    const repaired = await group.repairMissingCopy(file, "b");
    assert.ok(repaired.complete, "repair completed the missing copy: " + repaired.error?.message);
    assert.is(file.copyRepair, undefined, "the temporary repair entry is deleted after success");
    assert.ok(file.chunks.every((chunk) => hasCompleteCopy(chunk, "b", "a")));
    assert.ok((await readAll(group, file)).equals(data));
});

test("NAS mode fails the upload when no provider accepts a chunk", async () => {
    const { group } = composite([
        { id: "a", size: 4, mode: "nas", failWrites: 1 },
        { id: "b", size: 4, mode: "nas", failWrites: 1 },
    ]);
    const file = createVFile("x.bin", 0, false);
    let rejected: unknown;
    try {
        await writeAll(group, file, Buffer.from("0123"));
    } catch (err) {
        rejected = err;
    }
    assert.ok(rejected instanceof Error && /no provider accepted/.test(rejected.message), "upload failed: " + String(rejected));
});

test("parallel mode round-robins chunks over free providers (one window each) and reads back", async () => {
    const { group } = composite([
        { id: "a", size: 2, mode: "parallel" },
        { id: "b", size: 3, mode: "parallel" },
    ]);
    const file = createVFile("x.bin", 0, false);
    const data = Buffer.from("0123456789ab");
    await writeAll(group, file, data);

    assert.is(file.size, 12);
    assert.ok(file.chunks.length >= 4, "several chunks: " + file.chunks.length);
    const providersUsed = new Set<string>();
    for (const chunk of file.chunks) {
        const pieces = piecesOfChunk(chunk, "a");
        assert.is(new Set(pieces.map((p) => p.providerId)).size, 1, "each logical chunk has exactly one provider");
        providersUsed.add(pieces[0].providerId);
        const member = group.entryFor(pieces[0].providerId)!;
        assert.ok(chunk.size <= member.maxPartSize, "chunk fits its provider");
    }
    assert.is(providersUsed.size, 2, "both providers took chunks");
    assert.ok((await readAll(group, file)).equals(data));
});

test("parallel mode re-dispatches a chunk whose provider failed to the other provider", async () => {
    const { group } = composite([
        { id: "a", size: 2, mode: "parallel", failWrites: 1 },
        { id: "b", size: 3, mode: "parallel" },
    ]);
    const file = createVFile("x.bin", 0, false);
    const data = Buffer.from("01234567");
    await writeAll(group, file, data);
    assert.ok((await readAll(group, file)).equals(data));
    assert.is(file.chunks[0].providerId, "b", "the first chunk landed on b after a failed on it");
});

test("parallel encrypted files stay readable across providers (record size stored per file)", async () => {
    const { group } = composite([
        { id: "a", size: 2, mode: "parallel" },
        { id: "b", size: 3, mode: "parallel" },
    ]);
    const file = createVFile("secret.bin", 0, true);
    const data = Buffer.from("hello parallel providers");
    await writeAll(group, file, data);
    assert.is(file.encryptionRecordPlainSize, 2, "the smallest member capacity became the record size");
    assert.ok((await readAll(group, file)).equals(data));
});

test("NAS read falls back to another copy when the top copy is gone", async () => {
    const { group } = composite([
        { id: "a", size: 4, mode: "nas" },
        { id: "b", size: 2, mode: "nas" },
    ]);
    const file = createVFile("x.bin", 0, false);
    const data = Buffer.from("01234567");
    await writeAll(group, file, data);

    const broken: IFile = structuredClone(file);
    broken.chunks[0].id = "gone-on-a";
    assert.ok((await readAll(group, broken)).equals(data), "chunk 0 was served from b's subChunks");
});

test("repair service gives up on a copy after four failed attempts and deletes the temporary entry", async () => {
    const { group, providers } = composite([
        { id: "a", size: 4, mode: "nas" },
        { id: "b", size: 2, mode: "nas", failWrites: 1, retryMs: 1000 },
    ]);
    const file = createVFile("x.bin", 0, false);
    await writeAll(group, file, Buffer.from("01234567"));
    assert.ok(file.copyRepair?.["b"]);
    file.copyRepair!["b"].nextRetryAt = 0;

    const stored = new Map<string, IFile>([["/x.bin", structuredClone(file)]]);
    const host = {
        getFs: () => ({
            pathExists: (p: string) => stored.has(p),
            getFile: (p: string) => structuredClone(stored.get(p)!),
            setFile: (p: string, f: IFile) => { stored.set(p, structuredClone(f)); },
        }),
        getDiFS: () => ({
            listRecursiveFiles: () => [...stored.entries()].map(([path, f]) => ({ path, file: structuredClone(f) })),
            liveSession: () => undefined,
        }),
        getProvider: () => group,
        markForUpload: () => undefined,
        isIndexReadOnly: () => false,
    };
    const service = new RepairService(host as never);

    providers.get("b")!.failNextWrites(50);
    let now = 1_000_000;
    for (let attempt = 1; attempt <= 4; attempt++) {
        await service.processDue(now);
        now += 6_000;
        const state = stored.get("/x.bin")!.copyRepair?.["b"];
        if (attempt < 4) {
            assert.is(state?.attempts, attempt, "attempt counter persisted in the temporary entry");
        } else {
            assert.is(state, undefined, "entry deleted after the fourth failure");
        }
    }
    assert.is(service.stats().forgotten, 1);
    assert.is(service.stats().pending, 0);
});

test("boot audit distinguishes damaged chunks (only on a disabled provider) from degraded ones", async () => {
    const damagedFile: IFile = {
        ...createVFile("lost.bin", 0, false),
        size: 4,
        chunks: [{ id: "x", size: 4, providerId: "gone" }],
    };
    const degradedFile: IFile = {
        ...createVFile("ok.bin", 0, false),
        size: 4,
        chunks: [{
            id: "a1", size: 4, providerId: "a",
            subChunks: [{ id: "b1", size: 2, providerId: "b" }],
        }],
    };
    const result = auditFileRecoverability(
        [{ path: "/lost.bin", file: damagedFile }, { path: "/ok.bin", file: degradedFile }],
        new Set(["a", "b"]),
        "a",
    );
    assert.equal(result.damaged.map((d) => d.path), ["/lost.bin"]);
    assert.equal(result.degraded.map((d) => d.path), ["/ok.bin"]);
});

test("LocalFileIndexStore round-trips and StubIndexStore refuses loudly", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dicloud-indexstore-"));
    try {
        const store = new LocalFileIndexStore(path.join(dir, "index.json"));
        const location = await store.locateOrCreate();
        const lease = await store.acquireLease(location, { allowReadIndex: false });
        assert.is(lease.mode, "write");
        assert.ok(await lease.verifyStillOwned?.());
        await store.persist(location, { "/a.txt": "{}" } as never, {});
        assert.equal(await store.load(location), { "/a.txt": "{}" });
        await lease.release();
        assert.is(await lease.verifyStillOwned?.(), false);

        const stub = new StubIndexStore("telegram");
        let refused: unknown;
        try {
            await stub.locateOrCreate();
        } catch (err) {
            refused = err;
        }
        assert.ok(refused instanceof UnsupportedIndexStoreError);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

async function seedAuditDiscord(chunk: { id: string; size: number; providerId?: string; subChunks?: Array<{ id: string; size: number; providerId?: string }> }) {
    const handle = createFakeDiscordClient();
    const { discord } = handle;
    await discord.start();
    const filesChannel = discord.createChannel(DEFAULT_BOOT_PARAMS.guildId, { name: DEFAULT_BOOT_PARAMS.filesChannelName, type: ChannelType.GuildText });
    const metaChannel = discord.createChannel(DEFAULT_BOOT_PARAMS.guildId, { name: DEFAULT_BOOT_PARAMS.metaChannelName, type: ChannelType.GuildText });
    const chunkData = Buffer.from("alive");
    const message = await discord.sendMessage(filesChannel.id, { files: [{ attachment: chunkData, name: "1-alive.bin" }] });
    const resolved = {
        ...chunk,
        id: chunk.id === "REAL" ? message.id : chunk.id,
        subChunks: chunk.subChunks?.map((sub) => ({ ...sub, id: sub.id === "REAL" ? message.id : sub.id })),
    };
    const metadata = {
        "/alive.bin": JSON.stringify({
            name: "alive.bin", size: chunkData.length, chunks: [resolved],
            created: new Date().toISOString(), modified: new Date().toISOString(), iv: [], encrypted: false,
        }),
    };
    await discord.sendMessage(metaChannel.id, {
        content: "DiscordFS Metadata ✔",
        files: [{ attachment: Buffer.from(JSON.stringify(metadata)), name: "discordfs.json" }],
    });
    return handle;
}

test("boot refuses an index whose only copy is on a disabled provider, and boots a degraded one", async () => {
    const damaged = await seedAuditDiscord({ id: "REAL", size: 5, providerId: "telegram" });
    let refused: unknown;
    try {
        await bootWithClient(damaged.client, {
            ...DEFAULT_BOOT_PARAMS,
            startWebdavServer: false,
            stagingDirectory: tempDir("dicloud-audit-staging-"),
            stagingFallbackDirectories: [],
            snapshotDirectory: tempDir("dicloud-audit-snapshots-"),
            indexLockSettleMs: 0,
        });
    } catch (err) {
        refused = err;
    } finally {
        await damaged.discord.stop().catch(() => undefined);
    }
    assert.ok(refused instanceof Error && /not held completely/.test(refused.message), "boot refused: " + String(refused));

    const degraded = await seedAuditDiscord({
        id: "telegram-missing", size: 5, providerId: "telegram",
        subChunks: [{ id: "REAL", size: 5, providerId: "discord" }],
    });
    const app = await bootWithClient(degraded.client, {
        ...DEFAULT_BOOT_PARAMS,
        startWebdavServer: false,
        stagingDirectory: tempDir("dicloud-audit-staging-"),
        stagingFallbackDirectories: [],
        snapshotDirectory: tempDir("dicloud-audit-snapshots-"),
        indexLockSettleMs: 0,
        // Grouped chunks (top copy on a disabled provider, complete subChunk copy on Discord)
        // are served by the composite routing over its members.
        storageProviders: [{ id: "discord", mode: "single" }],
    });
    try {
        assert.is(app.getProviderStats().audit.degraded, 1);
        const data = Buffer.concat(await (async () => {
            const parts: Buffer[] = [];
            for await (const part of await app.getDiFS().openRead("/alive.bin").then((h) => h.stream)) {
                parts.push(Buffer.isBuffer(part) ? part : Buffer.from(part as Uint8Array));
            }
            return parts;
        })());
        assert.is(data.toString(), "alive");
    } finally {
        await app.shutdown().catch(() => undefined);
        await degraded.discord.stop().catch(() => undefined);
    }
});

test("legacy chunks without provider ids belong to Discord in a composite, regardless of member order", async () => {
    const { group } = composite([
        { id: "telegram", size: 2, mode: "nas" },
        { id: "discord", size: 4, mode: "nas" },
    ]);
    const data = Buffer.from("0123456789");
    const template = createVFile("legacy.bin", 0, false);
    const pieces = await group.uploadStoredPieces("discord", data, template);
    pieces.error && assert.ok(false, "upload failed: " + pieces.error.message);
    // The pre-multi-provider shape: no providerId anywhere, size = the physical piece size.
    const legacyFile: IFile = {
        ...createVFile("legacy.bin", 0, false),
        size: data.length,
        chunks: pieces.pieces.map((piece) => ({ id: piece.id, size: piece.size })),
    };
    const audit = auditFileRecoverability(
        [{ path: "/legacy.bin", file: legacyFile }],
        new Set(["telegram", "discord"]),
        group.defaultProviderId,
    );
    assert.equal(audit.damaged, [], "legacy chunks are served by the discord member");
    assert.ok((await readAll(group, legacyFile)).equals(data));
});

test("an old-format index (no new IFile fields at all) boots and reads plain and encrypted files", async () => {
    const password = "old-db-password";
    const chunkSize = 32; // the record size the old code derived from the provider
    const iv = new Uint8Array(crypto.randomBytes(16));
    const salt = new Uint8Array(crypto.randomBytes(16));
    const key = new Uint8Array(crypto.scryptSync(password, Buffer.from(salt), 32));
    const secretPlain = Buffer.from(Array.from({ length: 50 }, (_, i) => i));
    const records: Buffer[] = [];
    for (let offset = 0; offset < secretPlain.length; offset += chunkSize) {
        records.push(Buffer.from(gcm(key, iv).encrypt(secretPlain.subarray(offset, offset + chunkSize))));
    }
    const secretStored = Buffer.concat(records);
    const plainData = Buffer.from("alive plain");

    const handle = createFakeDiscordClient();
    const { discord } = handle;
    await discord.start();
    const filesChannel = discord.createChannel(DEFAULT_BOOT_PARAMS.guildId, { name: DEFAULT_BOOT_PARAMS.filesChannelName, type: ChannelType.GuildText });
    const metaChannel = discord.createChannel(DEFAULT_BOOT_PARAMS.guildId, { name: DEFAULT_BOOT_PARAMS.metaChannelName, type: ChannelType.GuildText });
    const plainMsg = await discord.sendMessage(filesChannel.id, { files: [{ attachment: plainData, name: "1-plain.bin" }] });
    const secretMsg = await discord.sendMessage(filesChannel.id, { files: [{ attachment: secretStored, name: "1-secret.bin.enc" }] });
    const stamp = new Date().toISOString();
    // Exactly the pre-multi-provider entry shape: no providerId, no subChunks,
    // no encryptionRecordPlainSize, no copyRepair.
    const metadata = {
        "/plain.bin": JSON.stringify({
            name: "plain.bin", size: plainData.length,
            chunks: [{ id: plainMsg.id, size: plainData.length }],
            created: stamp, modified: stamp, iv: [], encrypted: false,
        }),
        "/secret.bin": JSON.stringify({
            name: "secret.bin", size: secretStored.length,
            chunks: [{ id: secretMsg.id, size: secretStored.length }],
            created: stamp, modified: stamp,
            iv: Array.from(iv), salt: Array.from(salt), encrypted: true,
        }),
    };
    await discord.sendMessage(metaChannel.id, {
        content: "DiscordFS Metadata ✔",
        files: [{ attachment: Buffer.from(JSON.stringify(metadata)), name: "discordfs.json" }],
    });

    const app = await bootWithClient(handle.client, {
        ...DEFAULT_BOOT_PARAMS,
        startWebdavServer: false,
        stagingDirectory: tempDir("dicloud-oldformat-staging-"),
        stagingFallbackDirectories: [],
        snapshotDirectory: tempDir("dicloud-oldformat-snapshots-"),
        indexLockSettleMs: 0,
        encryptPassword: password,
        chunkSize,
    });
    try {
        assert.is(app.getFs().getFile("/secret.bin").encryptionRecordPlainSize, undefined);
        const readViaDiFS = async (p: string) => {
            const handleRead = await app.getDiFS().openRead(p);
            const parts: Buffer[] = [];
            for await (const part of handleRead.stream) {
                parts.push(Buffer.isBuffer(part) ? part : Buffer.from(part as Uint8Array));
            }
            return Buffer.concat(parts);
        };
        assert.ok((await readViaDiFS("/plain.bin")).equals(plainData));
        assert.ok((await readViaDiFS("/secret.bin")).equals(secretPlain), "legacy encrypted records (size from provider) still decrypt");
    } finally {
        await app.shutdown().catch(() => undefined);
        await discord.stop().catch(() => undefined);
    }
});
