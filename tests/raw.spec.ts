import dotenv from "dotenv";
dotenv.config();

import * as assert from "uvu/assert";

import { boot, bootWithClient, envBoot } from "../bootloader.js";
import DICloudApp from "../src/DICloudApp.js";
import { createFakeDiscordClient } from "../src/testing/FakeDiscordClient.js";
import type { FakeDiscord } from "../src/testing/FakeDiscord.js";
import { DEFAULT_BOOT_PARAMS, tempDir, test, uncaughtExceptions, unhandledRejections } from "./_helpers.js";

/**
 * Provider round trips through the whole app (DICloudApp.uploadFile / downloadFile).
 * Runs against the fake Discord (src/testing), so no credentials are needed; set USE_REAL_DISCORD=1 with
 * TOKEN / GUILD_ID in .env to run the same checks against a real guild.
 */

let app: DICloudApp;
let discord: FakeDiscord | undefined;
let encryptionOffset = 0;

test("server boot", async () => {
    if (process.env["USE_REAL_DISCORD"] === "1") {
        app = await envBoot();
    } else {
        const handle = createFakeDiscordClient();
        discord = handle.discord;
        app = await bootWithClient(handle.client, { ...DEFAULT_BOOT_PARAMS, startWebdavServer: false, stagingDirectory: tempDir("dicloud-raw-") });
    }

    if (app.shouldEncryptFiles()) {
        encryptionOffset = 16; // AES-GCM tag per chunk
    }

    assert.ok(app);
});

test("create and read small file", async () => {
    const content = "Hello, World!";
    const uploadedFile = await app.uploadFile(Buffer.from(content), "test-small.txt");
    assert.is(uploadedFile.size - encryptionOffset, Buffer.byteLength(content));
    assert.is((await app.downloadFile(uploadedFile)).toString(), content);
});

test("create and read big", async () => {
    const fileSize = 15_000_000; // 15 MB, two chunks
    const content = Buffer.alloc(fileSize, 0).toString();

    const uploadedFile = await app.uploadFile(Buffer.from(content), "test-big.txt");
    assert.is(uploadedFile.size - (encryptionOffset * uploadedFile.chunks.length), Buffer.byteLength(content));
    assert.is(uploadedFile.chunks.length, 2);
    assert.is((await app.downloadFile(uploadedFile)).toString(), content);
});

test("create and read empty file", async () => {
    const uploadedFile = await app.uploadFile(Buffer.from(""), "empty.txt");
    assert.is(uploadedFile.size, 0);
    assert.is((await app.downloadFile(uploadedFile)).toString(), "");
});

test("shutdown", async () => {
    await app.shutdown();
    await discord?.stop(); // the fake's attachment server keeps the process alive otherwise
    assert.is(DICloudApp.instance, undefined);
});

test("no unhandled rejections or uncaught exceptions in the raw suite", () => {
    assert.equal(unhandledRejections, []);
    assert.equal(uncaughtExceptions, []);
});

test.run();
