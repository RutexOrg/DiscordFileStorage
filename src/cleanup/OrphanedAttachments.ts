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
    const fs = app.getFs();
    if (!fs) {
        throw new Error("The file index is not loaded");
    }

    const files = fs.getFilesWithPathRecursive("/");
    const referencedChunks = new Set<string>();
    for (const file of Object.values(files)) {
        for (const chunk of file.chunks) {
            referencedChunks.add(chunk.id);
        }
    }

    const channel = app.getFilesChannel();
    if (!channel) {
        Log.warn("[clean] Files channel is missing, no attachments to scan");
        return {
            files: Object.keys(files).length,
            chunks: referencedChunks.size,
            messages: 0,
            attachments: 0,
            orphans: [],
            orphanedMessages: 0,
            orphanedBytes: 0,
        };
    }

    Log.info(
        "[clean] File index: " + Object.keys(files).length + " files, " +
        referencedChunks.size + " referenced chunk messages",
    );

    const messages = await app.getAllMessages(channel.id);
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
        for (const attachment of message.attachments.values()) {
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
        files: Object.keys(files).length,
        chunks: referencedChunks.size,
        messages: messages.length,
        attachments: attachmentCount,
        orphans,
        orphanedMessages: orphanedMessageIds.size,
        orphanedBytes,
    };
}

export interface IOrphanReportOptions {
    /** Delete the reported messages from the provider (`--confirm-remove`). */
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
        const channel = app.getFilesChannel();
        const provider = app.getProvider();
        const messageIds = [...new Set(result.orphans.map((orphan) => orphan.messageId))];
        Log.info(
            "[clean] Removing " + messageIds.length + " orphaned messages (" +
            result.orphans.length + " attachments) from the provider...",
        );
        provider.addToDeletionQueue(messageIds.map((message) => ({
            channel: channel.id,
            message,
        })));
        while (provider.deletionQueue.length > 0) {
            await provider.processDeletionQueue();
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
