import type DICloudApp from "../DICloudApp.js";
import Log from "../Log.js";

/** One attachment of the files channel that no file in the metadata references. */
export interface IOrphanedAttachment {
    messageId: string;
    attachmentId: string;
    name: string;
    size: number;
    url: string;
}

/** Result of scanning the files channel against the file index. */
export interface IOrphanScan {
    /** Files in the metadata (every chunk of every file). */
    files: number;
    /** Chunk message ids referenced by the metadata. */
    chunks: number;
    /** Messages found in the files channel. */
    messages: number;
    /** Attachments found in the files channel. */
    attachments: number;
    /** Attachments whose message id is not referenced by any file. */
    orphans: IOrphanedAttachment[];
    /** Distinct messages the orphaned attachments belong to. */
    orphanedMessages: number;
    /** Bytes that deleting the orphaned attachments would free. */
    orphanedBytes: number;
}

/**
 * Reads the file index and the files channel and returns every attachment that is not part of a file.
 *
 * A chunk is stored as one Discord message and `IFile.chunks[].id` is that message id, so a message is
 * referenced when any file contains its id. Attachments of an unreferenced message are leftovers: the upload
 * finished but the metadata save did not, or a file was deleted from the index while the deletion of its
 * chunks was interrupted by a shutdown.
 *
 * This function only reports. The caller decides whether to delete anything.
 */
export async function scanOrphanedAttachments(app: DICloudApp): Promise<IOrphanScan> {
    if (!app.getMetadataStore().isLoaded()) {
        throw new Error("The file index is not loaded");
    }

    const fileEntries = app.getDiFS().listRecursiveFiles("/");
    const referencedChunks = new Set<string>();
    for (const { file } of fileEntries) {
        for (const chunk of file.chunks) {
            referencedChunks.add(chunk.id);
        }
    }

    const channel = app.getRuntime().getFilesChannel?.();
    if (!channel) {
        Log.warn("[clean] Files channel is missing, no attachments to scan");
        return {
            files: fileEntries.length,
            chunks: referencedChunks.size,
            messages: 0,
            attachments: 0,
            orphans: [],
            orphanedMessages: 0,
            orphanedBytes: 0,
        };
    }

    Log.info(
        "[clean] File index: " + fileEntries.length + " files, " +
        referencedChunks.size + " referenced chunk messages",
    );

    const messages = await app.getRuntime().getAllMessages?.(channel.id) ?? [];
    const orphans: IOrphanedAttachment[] = [];
    const orphanedMessageIds = new Set<string>();
    let attachmentCount = 0;

    for (const message of messages) {
        if (message.attachments.size === 0) {
            continue;
        }
        attachmentCount += message.attachments.size;

        if (referencedChunks.has(message.id)) {
            continue;
        }

        orphanedMessageIds.add(message.id);
        const attachment = message.attachments.first();
        if (!attachment) continue;
        for (const _ of [attachment]) {
            Log.info(
                "[clean] Orphaned attachment: " + attachment.name +
                " (message " + message.id + ", " + attachment.size + " bytes)",
            );
            orphans.push({
                messageId: message.id,
                attachmentId: attachment.id,
                name: attachment.name,
                size: attachment.size,
                url: attachment.url,
            });
        }
    }

    const orphanedBytes = orphans.reduce((sum, attachment) => sum + attachment.size, 0);
    Log.info(
        "[clean] Files channel: " + messages.length + " messages, " + attachmentCount + " attachments, " +
        orphanedMessageIds.size + " orphaned messages, " + orphans.length + " orphaned attachments (" +
        orphanedBytes + " bytes)",
    );
    if (orphans.length === 0) {
        Log.info("[clean] No orphaned attachments found");
    }

    return {
        files: fileEntries.length,
        chunks: referencedChunks.size,
        messages: messages.length,
        attachments: attachmentCount,
        orphans,
        orphanedMessages: orphanedMessageIds.size,
        orphanedBytes,
    };
}

export interface IOrphanReportOptions {
    /** Delete the reported messages from the provider (`--confirm-clean`). */
    remove?: boolean;
}

/**
 * Scans the files channel and prints the leftover attachment names. With `remove` the messages that hold
 * them are deleted from the provider through the normal deletion queue, so the same logging and error
 * handling as for any other chunk deletion applies.
 */
export async function reportOrphanedAttachments(
    app: DICloudApp,
    options: IOrphanReportOptions = {},
): Promise<IOrphanScan> {
    const result = await scanOrphanedAttachments(app);
    for (const orphan of result.orphans) {
        Log.info(orphan.name);
    }

    if (options.remove && result.orphans.length > 0) {
        const provider = app.getProvider();
        const messageIds = [...new Set(result.orphans.map((orphan) => orphan.messageId))];
        Log.info(
            "[clean] Removing " + messageIds.length + " orphaned messages (" +
            result.orphans.length + " attachments) from the provider...",
        );
        provider.addToDeletionQueue(messageIds);
        // The core drives provider work: tick through DiFS and let the provider pace itself.
        while (provider.deletionQueue.length > 0) {
            const before = provider.deletionQueue.length;
            await app.getDiFS().tick();
            if (provider.deletionQueue.length === before) {
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
        }
        Log.info(
            "[clean] Removal pass finished. Orphaned attachments: " + result.orphans.length +
            " in " + messageIds.length + " messages, " + result.orphanedBytes + " bytes.",
        );
        return result;
    }

    Log.info(
        "[clean] Done. Orphaned attachments: " + result.orphans.length +
        " in " + result.orphanedMessages + " messages, " + result.orphanedBytes + " bytes. Nothing was deleted.",
    );
    return result;
}
