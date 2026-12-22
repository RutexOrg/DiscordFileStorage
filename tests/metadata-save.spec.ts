import { MinimalDiscordClient } from "../src/discord/MinimalDiscordClient.js";
import DiFSMetadataStore from "../src/fs/DiFSMetadataStore.js";
import type { DirectoryJSON } from "memfs/lib/volume.js";
import { del, request, sleep, test, waitFor, withApp, type TestApp } from "./_helpers.js";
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
