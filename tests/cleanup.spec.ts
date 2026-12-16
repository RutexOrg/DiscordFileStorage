import fs from "fs";
import { ChannelType } from "discord.js";

import { assert } from "./assert";
import { scanOrphanedAttachments } from "../src/cleanup/OrphanedAttachments.js";
import type DICloudApp from "../src/DICloudApp.js";
import { bootWithClient } from "../bootloader.js";
import { createFakeDiscordClient } from "../src/testing/FakeDiscordClient.js";
import {
    DEFAULT_BOOT_PARAMS,
    listFiles,
    makeData,
    put,
    tempDir,
    test,
    waitFor,
    withApp,
} from "./_helpers.js";

const MiB = 1024 * 1024;

/**
 * A fake Discord with one real file (its chunk message is referenced by the metadata) and one message that
 * no file references. The attachment server is running, so a clean boot can download the metadata.
 */
async function seedCleanupDiscord() {
    const handle = createFakeDiscordClient();
    const { discord } = handle;
    await discord.start();

    const filesChannel = discord.createChannel(DEFAULT_BOOT_PARAMS.guildId, {
        name: DEFAULT_BOOT_PARAMS.filesChannelName,
        type: ChannelType.GuildText,
    });
    const metaChannel = discord.createChannel(DEFAULT_BOOT_PARAMS.guildId, {
        name: DEFAULT_BOOT_PARAMS.metaChannelName,
        type: ChannelType.GuildText,
    });

    const chunkData = Buffer.from("alive");
    const chunk = await discord.sendMessage(filesChannel.id, {
        files: [{ attachment: chunkData, name: "1-alive.bin" }],
    });
    const orphan = await discord.sendMessage(filesChannel.id, {
        files: [{ attachment: Buffer.from("stale"), name: "1-stale.bin.enc" }],
    });

    const metadata = {
        "/alive.bin": JSON.stringify({
            name: "alive.bin",
            size: chunkData.length,
            chunks: [{ id: chunk.id, size: chunkData.length }],
            created: new Date().toISOString(),
            modified: new Date().toISOString(),
            iv: [],
            encrypted: false,
        }),
    };
    const metadataAttachment = Buffer.from(JSON.stringify(metadata));
    await discord.sendMessage(metaChannel.id, {
        content: "DiscordFS Metadata ✔",
        files: [{ attachment: metadataAttachment, name: "discordfs.json" }],
    });

    return { handle, filesChannel, metaChannel, orphan, metadataAttachment };
}

function cleanBootParams(stagingDirectory: string) {
    return {
        ...DEFAULT_BOOT_PARAMS,
        startWebdavServer: false,
        clean: true,
        stagingEnabled: false,
        stagingDirectory,
        stagingFallbackDirectories: [],
        webdavPort: 0,
        indexLockSettleMs: 0,
    };
}

test("clean scan reports attachments whose message no file references", async () => {
    await withApp(async (t) => {
        const data = makeData(2 * MiB, 11);
        const response = await put(t.baseUrl, "/alive.bin", data);
        assert.is(response.status, 201);

        await waitFor(() => {
            const file = t.app.getFs().pathExists("/alive.bin") ? t.app.getFs().getFile("/alive.bin") : undefined;
            return !!file && file.chunks.length > 0;
        }, 5000, "the uploaded chunk to be referenced by the file");

        const filesChannel = t.app.getFilesChannel();
        const orphan = await t.discord.sendMessage(filesChannel.id, {
            files: [{ attachment: Buffer.from("leftover-chunk"), name: "1-leftover.bin.enc" }],
        });

        const result = await scanOrphanedAttachments(t.app);
        assert.is(result.files, 1);
        assert.is(result.chunks, 1);
        assert.is(result.attachments, 2);
        assert.is(result.orphans.length, 1);
        assert.is(result.orphans[0].messageId, orphan.id);
        assert.is(result.orphans[0].name, "1-leftover.bin.enc");
        assert.is(result.orphanedMessages, 1);
        assert.is(result.orphanedBytes, orphan.attachments[0].size);

        // Dry run: the scan must not delete anything.
        assert.is(t.discord.stats().deletes, 0);
        assert.ok(t.discord.getMessage(filesChannel.id, orphan.id));
    }, {}, { folders: [] });
});

test("--clean boots without WebDAV/staging, finds leftovers and leaves the metadata untouched", async () => {
    const { handle, filesChannel, metaChannel, orphan, metadataAttachment } = await seedCleanupDiscord();
    const { discord } = handle;

    const editsBefore = discord.stats().edits;
    const stagingDirectory = tempDir("dicloud-clean-boot-");
    let app: DICloudApp | undefined;
    try {
        app = await bootWithClient(handle.client, cleanBootParams(stagingDirectory));

        assert.is(app.getHttpPort(), undefined);
        assert.is(app.getWebdavServer(), undefined);
        assert.is(app.getStaging().isAvailable(), false);
        assert.equal(listFiles(stagingDirectory), [], "clean mode does not initialize the staging folder");

        const result = await scanOrphanedAttachments(app);
        assert.is(result.files, 1);
        assert.is(result.chunks, 1);
        assert.is(result.attachments, 2);
        assert.is(result.orphans.length, 1);
        assert.is(result.orphans[0].messageId, orphan.id);
        assert.is(result.orphans[0].name, "1-stale.bin.enc");
    } finally {
        await app?.shutdown();
        fs.rmSync(stagingDirectory, { recursive: true, force: true });
    }

    // The index lock claim+release are the only edits: content ends up byte-identical (token line
    // gone) and the discordfs.json attachment is never rewritten by a clean boot.
    assert.is(discord.stats().edits, editsBefore + 2, "only the lock claim and its cleanup edited the message");
    const metadataAfter = discord.getMessages(metaChannel.id)[0];
    assert.is(metadataAfter.content, "DiscordFS Metadata ✔", "no lock token is left behind in the content");
    assert.ok(metadataAfter.attachments[0].data.equals(metadataAttachment), "the index attachment is untouched");
    assert.is(discord.stats().deletes, 0, "clean mode is a dry run");
    assert.ok(discord.getMessage(filesChannel.id, orphan.id));
});

test("--clean --confirm-clean deletes the orphaned messages from the provider", async () => {
    const { handle, filesChannel, metaChannel, orphan, metadataAttachment } = await seedCleanupDiscord();
    const { discord } = handle;

    const editsBefore = discord.stats().edits;
    const stagingDirectory = tempDir("dicloud-clean-remove-");
    let app: DICloudApp | undefined;
    try {
        app = await bootWithClient(handle.client, {
            ...cleanBootParams(stagingDirectory),
            cleanConfirm: true,
        });

        assert.is(app.getStaging().isAvailable(), false);
        assert.is(discord.stats().deletes, 1);
        assert.throws(
            () => discord.getMessage(filesChannel.id, orphan.id),
            /Unknown Message/,
            "the orphaned message is gone",
        );
    } finally {
        await app?.shutdown();
        fs.rmSync(stagingDirectory, { recursive: true, force: true });
    }

    assert.is(discord.stats().edits, editsBefore + 2, "only the lock claim and its cleanup edited the message");
    const metadataAfter = discord.getMessages(metaChannel.id)[0];
    assert.is(metadataAfter.content, "DiscordFS Metadata ✔", "no lock token is left behind in the content");
    assert.ok(metadataAfter.attachments[0].data.equals(metadataAttachment), "the index attachment is untouched");
    assert.is(discord.stats().deletes, 1);
});
