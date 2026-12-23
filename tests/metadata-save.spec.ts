import fs from "fs";
import path from "path";

import { MinimalDiscordClient } from "../src/discord/MinimalDiscordClient.js";
import DiFSMetadataStore from "../src/fs/DiFSMetadataStore.js";
import type { DirectoryJSON } from "memfs/lib/volume.js";
import { del, listFiles, request, sleep, startTestApp, test, waitFor, withApp, type TestApp } from "./_helpers.js";
import { assert } from "./assert";

function metadataJson(t: TestApp): DirectoryJSON {
    const channel = t.discord.findChannelByName("000000000000000001", "meta");
    assert.ok(channel, "metadata channel exists");
    const message = t.discord.getMessages(channel!.id).find((candidate) => candidate.attachments.some((attachment) => attachment.name === "discordfs.json"));
    assert.ok(message, "metadata message with discordfs.json attachment exists");
    const attachment = message!.attachments.find((candidate) => candidate.name === "discordfs.json")!;
    return JSON.parse(attachment.data.toString()) as DirectoryJSON;
}

test("MinimalDiscordClient message.edit sends files as multipart/form-data, not JSON", async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        if (init?.method === "GET" && url.includes("/messages/m1")) {
            return new Response(JSON.stringify({ id: "m1", channel_id: "c1", content: "old", attachments: [] }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }
        if (init?.method === "GET" && url.endsWith("/channels/c1")) {
            return new Response(JSON.stringify({ id: "c1", type: 0, name: "meta" }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }
        return new Response(JSON.stringify({ id: "m1", channel_id: "c1", content: "new", attachments: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
        });
    }) as typeof fetch;

    try {
        const client = new MinimalDiscordClient();
        client.token = "test-token";
        const channel = await client.channels.fetch("c1");
        const message = await channel.messages.fetch({ message: "m1", force: true });
        const attachmentBytes = Buffer.from('{"a":1}');
        await message.edit({
            content: "DiscordFS Metadata ✔",
            files: [{ name: "discordfs.json", attachment: attachmentBytes }],
        });

        const patch = calls.find((call) => call.init?.method === "PATCH");
        assert.ok(patch, "a PATCH request was made");
        const headers = (patch!.init?.headers ?? {}) as Record<string, string>;
        const contentType = Object.entries(headers).find(([key]) => key.toLowerCase() === "content-type")?.[1];
        assert.ok(!contentType || !contentType.toLowerCase().includes("application/json"), "multipart Content-Type is not application/json");
        assert.ok(patch!.init?.body instanceof FormData, "edit body is FormData");

        const form = patch!.init!.body as FormData;
        const payload = JSON.parse(String(form.get("payload_json"))) as { content: string; attachments: Array<{ id: number; filename: string }> };
        assert.is(payload.content, "DiscordFS Metadata ✔");
        assert.equal(payload.attachments, [{ id: 0, filename: "discordfs.json" }]);
        const file = form.get("files[0]");
        assert.ok(file instanceof Blob, "files[0] is a Blob part");
        assert.ok(Buffer.from(await (file as Blob).arrayBuffer()).equals(attachmentBytes), "attachment bytes preserved");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("MinimalDiscordClient messages.fetch(id) returns the message with its attachments", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/channels/c1/messages/m1")) {
            return new Response(JSON.stringify({
                id: "m1",
                channel_id: "c1",
                attachments: [{ id: "a1", filename: "chunk.bin", size: 4, url: "https://cdn.example/chunk.bin" }],
            }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.endsWith("/channels/c1")) {
            return new Response(JSON.stringify({ id: "c1", type: 0, name: "files" }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }
        // A buggy string fetch falls through to the list endpoint; returning messages here would
        // reproduce the old `undefined.attachments` crash instead of failing the URL assertion.
        return new Response(JSON.stringify([{ id: "m1", channel_id: "c1", attachments: [] }]), {
            status: 200,
            headers: { "content-type": "application/json" },
        });
    }) as typeof fetch;

    try {
        const client = new MinimalDiscordClient();
        client.token = "test-token";
        const channel = await client.channels.fetch("c1");
        const message = await channel.messages.fetch("m1");
        assert.is(message.id, "m1", "single message id is preserved");
        assert.is(message.attachments.first()?.url, "https://cdn.example/chunk.bin", "attachment URL is readable");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("DiFSMetadataStore coalesces changes into one debounced save after inactivity", async () => {
    let saves = 0;
    const store = new DiFSMetadataStore({
        persist: async () => {
            saves++;
        },
        debounceMs: 100,
        maxWaitMs: 2_000,
        isReadOnly: () => false,
    });
    store.loadFromJSON({});

    store.markDirty();
    await sleep(30);
    store.markDirty();
    await sleep(30);
    assert.is(saves, 0, "still inside the debounce window after the last change");
    await waitFor(() => saves === 1, 1_000, "debounced save");
    await sleep(150);
    assert.is(saves, 1, "one coalesced save for the burst");
    store.clearPendingSave();
});

test("DiFSMetadataStore flushes while mutations keep arriving longer than maxWaitMs", async () => {
    let saves = 0;
    const store = new DiFSMetadataStore({
        persist: async () => {
            saves++;
        },
        debounceMs: 5_000,
        maxWaitMs: 80,
        isReadOnly: () => false,
    });
    store.loadFromJSON({});

    // Every change resets the 5s inactivity debounce, but the 80ms max-wait bound must fire.
    const startedAt = Date.now();
    while (Date.now() - startedAt < 140) {
        store.markDirty();
        await sleep(15);
    }
    assert.ok(saves >= 1, "a save happened despite continuous mutations and a long debounce window");
    await waitFor(() => saves >= 2, 1_000, "the post-save dirty period also flushes within maxWait");
    store.clearPendingSave();
});

test("DiFSMetadataStore retries failed saves with backoff without another change", async () => {
    let attempts = 0;
    let succeeded = 0;
    const store = new DiFSMetadataStore({
        persist: async () => {
            attempts++;
            if (attempts <= 2) {
                throw new Error("transient Discord error");
            }
            succeeded++;
        },
        debounceMs: 20,
        maxWaitMs: 2_000,
        retryDelayMs: 15,
        isReadOnly: () => false,
    });
    store.loadFromJSON({});

    store.markDirty();
    await waitFor(() => attempts === 3 && succeeded === 1, 2_000, "retry to succeed without another mutation");
    await sleep(100);
    assert.is(attempts, 3, "no extra attempts after success");
    assert.is(succeeded, 1);
    store.clearPendingSave();
});

test("the app auto-saves the index after upload and delete, before shutdown", async () => {
    await withApp(async (t) => {
        const put = await request(t.baseUrl, "PUT", "/http/auto.txt", { body: Buffer.from("auto-saved") });
        assert.is(put.status, 201);
        await waitFor(() => Object.hasOwn(metadataJson(t), "/auto.txt"), 3_000, "metadata attachment to contain the uploaded file");

        const removed = await del(t.baseUrl, "/auto.txt");
        assert.is(removed.status, 200);
        await waitFor(() => !Object.hasOwn(metadataJson(t), "/auto.txt"), 3_000, "metadata attachment to drop the deleted file");
    }, { saveTimeout: 50 });
}, 20_000);

test("DiFSMetadataStore tracks pending provider saves across debounce, explicit and drive-only saves", async () => {
    let providerSaves = 0;
    const store = new DiFSMetadataStore({
        persist: async (_json, options) => {
            if (!options.driveOnly) {
                providerSaves++;
            }
        },
        debounceMs: 100,
        maxWaitMs: 2_000,
        isReadOnly: () => false,
    });
    store.loadFromJSON({});
    assert.is(store.hasPendingSave(), false, "freshly loaded index is clean");

    store.markDirty();
    assert.is(store.hasPendingSave(), true, "dirty change is pending before its debounce timer");
    await store.saveNow();
    assert.is(store.hasPendingSave(), false, "explicit provider save covers the latest change");
    await sleep(150);
    assert.is(providerSaves, 1, "explicit save cancelled the superseded debounce timer");

    store.markDirty();
    await store.saveNow({ driveOnly: true });
    assert.is(store.hasPendingSave(), true, "drive-only save does not mark the provider as saved");
    assert.is(providerSaves, 1, "drive-only save did not touch the provider");

    await waitFor(() => providerSaves === 2, 1_000, "auto-save of the change whose drive-only save was superseded");
    assert.is(store.hasPendingSave(), false, "successful auto-save clears the pending state");

    store.markDirty();
    store.clearPendingSave();
    assert.is(store.hasPendingSave(), true, "stopping auto-save does not discard pending changes");
    store.markDirty();
    assert.is(store.hasPendingSave(), true, "changes during shutdown are still tracked");
    await store.saveNow();
    assert.is(store.hasPendingSave(), false);
    assert.is(providerSaves, 3);
    await sleep(150);
    assert.is(providerSaves, 3, "no auto-save is scheduled after auto-save was stopped");
});

test("shutdown skips the provider metadata save when auto-save is up to date, but still backs up the filesystem", async () => {
    const t = await startTestApp({ snapshotEnabled: true, snapshotKeep: 2, saveTimeout: 20 });
    const metadataChannel = t.discord.findChannelByName("000000000000000001", "meta")!;
    try {
        const put = await request(t.baseUrl, "PUT", "/http/kept.txt", { body: Buffer.from("kept") });
        assert.is(put.status, 201);
        await waitFor(() => Object.hasOwn(metadataJson(t), "/kept.txt"), 3_000, "auto-save to persist the uploaded file");

        const editsBeforeShutdown = t.discord.stats().edits;
        const contentBeforeShutdown = t.discord.getMessages(metadataChannel.id)[0].content;
        await t.discord.stop();
        await t.app.shutdown();
        await t.discord.stop();

        assert.is(
            t.discord.stats().edits,
            editsBeforeShutdown,
            "no shutdown edit at all with index locking off",
        );
        const metadataMessage = t.discord.getMessages(metadataChannel.id)[0];
        assert.is(
            metadataMessage.content,
            contentBeforeShutdown,
            "metadata content was left untouched at shutdown",
        );

        const names = listFiles(t.snapshotDirectory);
        assert.ok(names.some((name) => name.startsWith("shutdown-")), "shutdown filesystem backup was still written");
        const latest = JSON.parse(fs.readFileSync(path.join(t.snapshotDirectory, "discordfs-latest.json"), "utf8")) as Record<string, unknown>;
        assert.ok(Object.hasOwn(latest, "/kept.txt"), "shutdown backup contains the uploaded file");
    } finally {
        await t.discord.stop();
        await t.app.shutdown().catch(() => undefined);
        fs.rmSync(t.stagingDirectory, { recursive: true, force: true });
        fs.rmSync(t.snapshotDirectory, { recursive: true, force: true });
    }
}, 20_000);

test("shutdown saves the provider metadata when dirty changes are still queued", async () => {
    const t = await startTestApp({ snapshotEnabled: true, snapshotKeep: 2, saveTimeout: 60_000 });
    try {
        const put = await request(t.baseUrl, "PUT", "/http/pending.txt", { body: Buffer.from("pending") });
        assert.is(put.status, 201);
        const live = t.app.getStaging().getLive("/pending.txt");
        assert.is(await (live ? live.settled : "committed"), "committed");
        assert.ok(!Object.hasOwn(metadataJson(t), "/pending.txt"), "auto-save has not fired yet");

        await t.discord.stop();
        await t.app.shutdown();
        await t.discord.stop();

        assert.ok(Object.hasOwn(metadataJson(t), "/pending.txt"), "shutdown persisted the queued dirty change");
    } finally {
        await t.discord.stop();
        await t.app.shutdown().catch(() => undefined);
        fs.rmSync(t.stagingDirectory, { recursive: true, force: true });
        fs.rmSync(t.snapshotDirectory, { recursive: true, force: true });
    }
}, 20_000);
