import fs from "fs";
import os from "os";
import { randomUUID } from "crypto";
import type { IDiscordClient, IDiscordMessage, IDiscordTextChannel } from "../discord/MinimalDiscordClient.js";
import objectHash from "object-hash";
import type { DirectoryJSON } from "memfs/lib/volume.js";

import type { IndexStore } from "./IndexStore.js";
import { DiFSIndexLockedError, type DiFSIndexLease } from "./DiFSIndexLock.js";
import DiscordDiFSIndexLock from "./DiscordDiFSIndexLock.js";
import { formatDiFSIndexLockLine } from "./DiFSMetadataLock.js";
import type { DiFSMetadataSaveOptions } from "./DiFSMetadataStore.js";
import { MAX_CHUNK_SIZE } from "../provider/DiscordFileProvider.js";
import axios from "../helper/AxiosInstance.js";
import { printAndExit } from "../helper/utils.js";
import Log from "../Log.js";

const METADATA_INFO_MESSAGE = "DiscordFS Metadata ✔";
const LOCAL_BACKUP_PATH = os.tmpdir() + "/discordfs.json";

/** Fetches every message of a channel, newest blocks first (shared with the cleanup scan). */
export async function fetchAllChannelMessages(client: IDiscordClient, channelId: string): Promise<IDiscordMessage[]> {
    const channel = await client.channels.fetch(channelId) as IDiscordTextChannel;
    let messages: IDiscordMessage[] = [];
    let last: string | undefined;

    while (true) {
        const options: { limit: number; before?: string } = { limit: 100 };
        if (last) {
            options.before = last;
        }
        const channelMessages = [...(await channel.messages.fetch(options)).values()];
        messages = messages.concat(channelMessages);
        Log.info("[getAllMessages] got block of " + channelMessages.length + " messages");
        if (channelMessages.length < 100) {
            break;
        }
        last = channelMessages.pop()!.id;
    }
    return messages;
}

/**
 * Dependencies of the Discord index store, supplied by the composition root: the client, a way to
 * resolve the metadata channel (known only after preload), and three small data callbacks into
 * the app (tree size for the persist message, the local drive fallback, and the dirty-marking
 * after a fallback load). Everything Discord-specific about the index — locating the metadata
 * message, loading its attachment, claiming/releasing the in-message lease, persisting with
 * fencing — lives here, not in the app.
 */
export interface DiscordIndexStoreDeps {
    client: IDiscordClient;
    getMetaChannel: () => IDiscordTextChannel;
    guildId: string;
    /** Used only in the refusal message when no metadata message exists. */
    metaName: string;
    settleMs?: number;
    indexLockEnabled?: boolean;
    /** Total plaintext size of the tree, for the persisted message's statistics line. */
    getTreeSizeBytes: () => number;
    /** Writes the current index image to the local fallback file (best effort). */
    saveToDriveFallback: () => void;
    /** Called after the index was recovered from the local fallback file instead of Discord. */
    onFallbackLoaded?: () => void;
}

/**
 * The index backend that has always existed: `discordfs.json` in the metadata message, with the
 * single-writer lease claimed inside that message's content (`DiscordDiFSIndexLock`). This store
 * owns the located message and the lease; the app only orchestrates boot order around it.
 */
export default class DiscordIndexStore implements IndexStore {
    public readonly providerId = "discord";

    private metadataMessage?: IDiscordMessage;
    private lease?: DiFSIndexLease;
    private readonly indexLock: DiscordDiFSIndexLock;

    constructor(private readonly deps: DiscordIndexStoreDeps) {
        this.indexLock = new DiscordDiFSIndexLock({
            readMetadataContent: async () => {
                // `force: true` is essential: a plain fetch(id) returns the *cached* message
                // object unless forced, and Message#edit patches a clone without updating that
                // cache — the lock claim would then verify against the pre-edit token forever.
                // Fetch errors deliberately propagate instead of falling back to that cache: a
                // cached copy's stale editedAt would make a live owner's heartbeat look dead
                // (false takeover) — callers that can tolerate it (heartbeat, release,
                // verifyStillOwned) already handle this rejection themselves.
                const fresh = await this.deps.getMetaChannel().messages.fetch({
                    message: this.metadataMessage!.id,
                    force: true,
                });
                return { content: fresh.content, editedAt: fresh.editedTimestamp ?? null };
            },
            editMetadataContent: async (content) => {
                this.metadataMessage = await this.metadataMessage!.edit({ content });
            },
        }, { settleMs: deps.settleMs });
    }

    public async locateOrCreate(options: { createIfMissing?: boolean } = {}): Promise<unknown> {
        const createIfMissing = options.createIfMissing ?? true;
        // Only 0 or 1 message is valid here, so fetching 2 distinguishes every case; paging
        // through the whole channel (fetchAllChannelMessages) only wasted round trips on the
        // way to the same "invalid amount" error.
        const messages = [...(await this.deps.getMetaChannel().messages.fetch({ limit: 2 })).values()];

        if (messages.length === 0) {
            if (!createIfMissing) {
                throw new Error(
                    "No metadata message found in the metadata channel (" + this.deps.metaName + "). " +
                    "Refusing to clean: without the file index every attachment would look orphaned.",
                );
            }
            this.metadataMessage = await this.deps.getMetaChannel().send({
                files: [{
                    attachment: Buffer.from("{}"), // empty json file
                    name: "discordfs.json",
                }],
                content: METADATA_INFO_MESSAGE,
            });
            return this.metadataMessage;
        } else if (messages.length === 1) {
            this.metadataMessage = messages[0] as IDiscordMessage;
            return this.metadataMessage;
        }
        throw new Error("Invalid amount of messages in metadata channel, there should only be one message. Maybe wrong channel is provided?");
    }

    public async acquireLease(_location: unknown, options: { allowReadIndex: boolean }): Promise<DiFSIndexLease> {
        if (this.deps.indexLockEnabled === false) {
            this.lease = {
                mode: "write",
                ownerId: "index-lock-disabled",
                release: async () => undefined,
            };
            return this.lease;
        }
        try {
            this.lease = await this.indexLock.acquire(
                { guildId: this.deps.guildId, metaChannelId: this.deps.getMetaChannel().id },
                { allowReadIndex: false },
            );
        } catch (err) {
            if (!options.allowReadIndex || !(err instanceof DiFSIndexLockedError)) {
                throw err;
            }
            // `--allow-read-index` explicitly bypasses a held lease: the server must start and all
            // file operations must work as usual. This process does not own the di-lock line, so it
            // cannot heartbeat or release it; saves still go through because this lease has no
            // verifyStillOwned/currentLockRecord hooks. The first save rewrites the message without
            // the foreign lock line, which fences the old owner on its next verification.
            Log.warn(
                "[DiscordIndexStore]",
                "--allow-read-index: the index is locked by another process; starting anyway in forced write mode. Concurrent writers can corrupt the index.",
            );
            this.lease = {
                mode: "write",
                ownerId: "forced-write-" + process.pid + "-" + randomUUID(),
                release: async () => undefined,
            };
        }
        return this.lease;
    }

    public async load(location: unknown): Promise<DirectoryJSON> {
        const message = location as IDiscordMessage;
        if (message.attachments.size != 1) {
            throw new Error("Invalid amount of attachments in metadata message");
        }
        const attachment = message.attachments.first()!;
        if ((attachment.name ?? attachment.filename) != "discordfs.json") {
            throw new Error("Invalid attachment name in metadata message, expected discordfs.json, got: " + (attachment.name ?? attachment.filename));
        }

        const file = await axios.get(attachment.url, { responseType: "arraybuffer" });
        try {
            return JSON.parse(file.data.toString()) as DirectoryJSON;
        } catch (e) {
            Log.error(e);
            // Recoverability: the Discord copy may be corrupted, but a local backup written by a
            // previous saveToDrive() call can still carry the last known good state.
            if (fs.existsSync(LOCAL_BACKUP_PATH)) {
                try {
                    const raw = fs.readFileSync(LOCAL_BACKUP_PATH);
                    const data = JSON.parse(raw.toString()) as DirectoryJSON;
                    Log.info("Loaded metadata from the local backup at " + LOCAL_BACKUP_PATH + "; the Discord copy will be repaired on the next save.");
                    this.deps.onFallbackLoaded?.();
                    return data;
                } catch (backupErr) {
                    Log.error("Local backup could not be parsed either", backupErr);
                }
            }
            printAndExit("Failed to parse JSON file. Is the file corrupted?");
            throw new Error("Failed to parse JSON file. Is the file corrupted?");
        }
    }

    public async persist(_location: unknown, json: DirectoryJSON, _options: DiFSMetadataSaveOptions): Promise<void> {
        const file = JSON.stringify(json);
        try {
            // Fencing: never overwrite an index another host now owns. The lease re-reads the
            // message and reports whether our token is still the one in it; a lost lease also
            // fences the owning process read-only via onLost.
            const lease = this.lease;
            if (this.deps.indexLockEnabled !== false && lease?.verifyStillOwned && !(await lease.verifyStillOwned())) {
                throw new DiFSIndexLockedError("Index lock was lost to another process; refusing to save over its index");
            }
            const lockRecord = lease?.currentLockRecord?.();

            await this.metadataMessage!.edit({
                files: [{
                    name: "discordfs.json",
                    attachment: Buffer.from(file),
                }],
                // The lock line survives every save (this edit doubles as a heartbeat), so other
                // hosts always see the current owner in the message they fetch at startup.
                content: METADATA_INFO_MESSAGE
                    + (lockRecord ? '\n' + formatDiFSIndexLockLine(lockRecord) : '')
                    + '\n\n' + 'Last saved: ' + new Date().toLocaleString()
                    + '\n' + 'Database Size: ' + file.length + ' bytes (' + Math.floor(file.length / MAX_CHUNK_SIZE * 100) + ' %)'
                    + '\n' + 'Files: ' + Object.keys(json).length + ' files'
                    + '\n' + 'Total Size: ' + (Math.floor(this.deps.getTreeSizeBytes() / 1000 / 1000)) + ' MB'
                    + '\n' + 'Hash: (' + objectHash(json) + ')',
            });
        } catch (err) {
            Log.info("Failed to save metadata message: " + err);
            this.deps.saveToDriveFallback();
            throw err;
        }
    }
}
