import http from "http";
import type { AddressInfo } from "net";
import { ChannelType } from "discord.js";

/**
 * In-memory stand-in for the slice of Discord that DICloud uses: guilds, text channels, messages with file
 * attachments and the CDN that serves those attachments. Nothing leaves the process: attachments are kept as
 * buffers and are served by a local HTTP server, so the real download path (axios against the attachment URL)
 * is exercised as well. No token, no guild, no network.
 *
 * Fault injection makes slow, failing and cancelled uploads testable deterministically:
 *   - `setLatency()` / `setSendDelay()` / `setDownloadDelay()` add artificial delays;
 *   - `failNextSends()` / `failNextDownloads()` make the next calls fail like the Discord API would;
 *   - `holdSends()` / `holdDownloads()` block calls until the returned function is called.
 *
 * Everything is in memory and lives as long as the instance: a restart starts with an empty Discord.
 */

export interface FakeDiscordOptions {
    /** Artificial latency of every call, in ms. Default: 0. */
    latencyMs?: number;
    /** Latency of a single message send (file uploads are the slow calls of the real API). Replaces `latencyMs`. */
    sendDelayMs?: number | ((channelName: string, fileName: string) => number);
    /** Latency of a single attachment download, ms. */
    downloadDelayMs?: number;
    /** Attachments above this size are rejected, as the real API rejects them. Default: 10 MiB. */
    maxAttachmentBytes?: number;
    /** Start the local attachment server in the constructor. Default: true. */
    startServer?: boolean;
}

export interface FakeAttachmentRecord {
    id: string;
    name: string;
    /** URL of the local server standing in for the CDN. */
    url: string;
    size: number;
    contentType?: string;
    data: Buffer;
}

export interface FakeMessageRecord {
    id: string;
    channelId: string;
    content: string;
    attachments: FakeAttachmentRecord[];
    authorId: string;
    createdTimestamp: number;
    editedTimestamp?: number;
}

export interface FakeChannelRecord {
    id: string;
    guildId: string;
    name: string;
    type: ChannelType;
    /** Insertion ordered, as the real API returns the newest message last. */
    messages: Map<string, FakeMessageRecord>;
}

export interface FakeGuildRecord {
    id: string;
    name: string;
    channels: Map<string, FakeChannelRecord>;
}

/** What DICloud passes to `channel.send()` / `message.edit()`: `AttachmentBuilder` objects or `{ attachment, name }`. */
export interface FakeFileOption {
    attachment: unknown;
    name?: string | null;
}

export interface FakeMessageOptions {
    content?: string;
    files?: FakeFileOption[];
}

export interface FakeFetchMessagesOptions {
    limit?: number;
    before?: string;
}

export interface FakeDiscordStats {
    sends: number;
    sendFailures: number;
    edits: number;
    deletes: number;
    downloads: number;
    downloadFailures: number;
    uploadedBytes: number;
}

const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** Discord snowflakes are milliseconds since this epoch shifted left by 22 bits. */
const DISCORD_EPOCH = 1420070400000n;

export class FakeDiscord {
    public readonly guilds = new Map<string, FakeGuildRecord>();

    private readonly started: boolean;
    private readonly maxAttachmentBytes: number;
    private latencyMs: number;
    private sendDelayMs?: number | ((channelName: string, fileName: string) => number);
    private downloadDelayMs: number;

    private server?: http.Server;
    private baseUrl = "";
    private idCounter = 0n;

    private readonly scriptedSendErrors: Error[] = [];
    private readonly scriptedDownloadStatuses: number[] = [];
    private sendGate?: Promise<void>;
    private sendGateRelease?: () => void;
    private downloadGate?: Promise<void>;
    private downloadGateRelease?: () => void;

    private readonly counters: FakeDiscordStats = {
        sends: 0,
        sendFailures: 0,
        edits: 0,
        deletes: 0,
        downloads: 0,
        downloadFailures: 0,
        uploadedBytes: 0,
    };

    /** Ids of every deleted message, in order. */
    public readonly deletedMessageIds: string[] = [];

    constructor(options: FakeDiscordOptions = {}) {
        this.latencyMs = options.latencyMs ?? 0;
        this.sendDelayMs = options.sendDelayMs;
        this.downloadDelayMs = options.downloadDelayMs ?? 0;
        this.maxAttachmentBytes = options.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
        this.started = options.startServer !== false;
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Lifecycle                                                                                 */
    /* ----------------------------------------------------------------------------------------- */

    /** Starts the local server that serves attachments. A no-op when it is already running. */
    public async start(): Promise<void> {
        if (this.server) {
            return;
        }
        this.server = http.createServer((req, res) => {
            this.handleDownload(req, res).catch((err) => {
                res.statusCode = 500;
                res.end(String(err));
            });
        });
        await new Promise<void>((resolve, reject) => {
            this.server!.once("error", reject);
            this.server!.listen(0, "127.0.0.1", () => {
                this.server!.removeListener("error", reject);
                resolve();
            });
        });
        const address = this.server.address() as AddressInfo;
        this.baseUrl = "http://127.0.0.1:" + address.port;
    }

    /** Stops the local server and releases every held call, so no test can hang on a gate. */
    public async stop(): Promise<void> {
        this.releaseSendGate();
        this.releaseDownloadGate();
        const server = this.server;
        this.server = undefined;
        if (!server) {
            return;
        }
        await new Promise<void>((resolve) => {
            server.close(() => resolve());
            const withConnections = server as unknown as { closeAllConnections?: () => void };
            withConnections.closeAllConnections?.();
        });
    }

    /** Base URL of the local attachment server, e.g. `http://127.0.0.1:54321`. */
    public get attachmentBaseUrl(): string {
        return this.baseUrl;
    }

    /** True when the server was started (or constructed with `startServer: false` and started manually). */
    public get isRunning(): boolean {
        return !!this.server;
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Fault injection                                                                           */
    /* ----------------------------------------------------------------------------------------- */

    /** Latency of every call that has no specific delay. */
    public setLatency(ms: number): void {
        this.latencyMs = ms;
    }

    /** Delay of a single send; a function receives the channel and file name (e.g. to slow down big files). */
    public setSendDelay(delay: number | ((channelName: string, fileName: string) => number) | undefined): void {
        this.sendDelayMs = delay;
    }

    public setDownloadDelay(ms: number): void {
        this.downloadDelayMs = ms;
    }

    /** Makes the next `count` sends throw `error` (a generic Discord-like error by default). */
    public failNextSends(count: number, error: Error = new Error("FakeDiscord: send failed (scripted failure)")): void {
        for (let i = 0; i < count; i++) {
            this.scriptedSendErrors.push(error);
        }
    }

    /** Makes the next `count` attachment downloads answer with `status`. */
    public failNextDownloads(count: number, status: number = 500): void {
        for (let i = 0; i < count; i++) {
            this.scriptedDownloadStatuses.push(status);
        }
    }

    /**
     * Blocks every send until the returned function is called. Use it to keep the provider busy while the
     * client is already done ("the upload is still being flushed to Discord").
     */
    public holdSends(): () => void {
        if (!this.sendGate) {
            this.sendGate = new Promise<void>((resolve) => {
                this.sendGateRelease = resolve;
            });
        }
        return () => this.releaseSendGate();
    }

    /** Blocks every attachment download until the returned function is called. */
    public holdDownloads(): () => void {
        if (!this.downloadGate) {
            this.downloadGate = new Promise<void>((resolve) => {
                this.downloadGateRelease = resolve;
            });
        }
        return () => this.releaseDownloadGate();
    }

    /** Snapshot of the call counters. */
    public stats(): FakeDiscordStats {
        return { ...this.counters };
    }

    public resetStats(): void {
        for (const key of Object.keys(this.counters) as Array<keyof FakeDiscordStats>) {
            this.counters[key] = 0;
        }
        this.deletedMessageIds.length = 0;
    }

    /** Forgets the scripted failures and releases the gates, so calls after a test behave normally again. */
    public resetFaults(): void {
        this.scriptedSendErrors.length = 0;
        this.scriptedDownloadStatuses.length = 0;
        this.releaseSendGate();
        this.releaseDownloadGate();
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Guilds and channels                                                                       */
    /* ----------------------------------------------------------------------------------------- */

    public createGuild(id: string, name: string): FakeGuildRecord {
        const guild: FakeGuildRecord = { id, name, channels: new Map() };
        this.guilds.set(id, guild);
        return guild;
    }

    public getGuild(id: string): FakeGuildRecord {
        const guild = this.guilds.get(id);
        if (!guild) {
            throw new Error("FakeDiscord: Unknown Guild (" + id + ")");
        }
        return guild;
    }

    public createChannel(guildId: string, options: { name: string; type?: ChannelType; topic?: string }): FakeChannelRecord {
        const guild = this.getGuild(guildId);
        const channel: FakeChannelRecord = {
            id: this.nextId(),
            guildId,
            name: options.name,
            type: options.type ?? ChannelType.GuildText,
            messages: new Map(),
        };
        guild.channels.set(channel.id, channel);
        return channel;
    }

    public getChannel(id: string): FakeChannelRecord {
        for (const guild of this.guilds.values()) {
            const channel = guild.channels.get(id);
            if (channel) {
                return channel;
            }
        }
        throw new Error("FakeDiscord: Unknown Channel (" + id + ")");
    }

    public findChannelByName(guildId: string, name: string): FakeChannelRecord | undefined {
        const guild = this.getGuild(guildId);
        for (const channel of guild.channels.values()) {
            if (channel.name === name) {
                return channel;
            }
        }
        return undefined;
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Messages                                                                                  */
    /* ----------------------------------------------------------------------------------------- */

    /** Every message of a channel, newest first. The records are read-only. */
    public getMessages(channelId: string): FakeMessageRecord[] {
        return [...this.getChannel(channelId).messages.values()].reverse();
    }

    /** Like the real API: newest first, at most `limit` messages older than `before`. */
    public fetchMessages(channelId: string, options?: FakeFetchMessagesOptions): FakeMessageRecord[] {
        let messages = this.getMessages(channelId);
        if (options?.before) {
            const before = BigInt(options.before);
            messages = messages.filter((message) => BigInt(message.id) < before);
        }
        const limit = options?.limit ?? 50;
        return messages.slice(0, limit);
    }

    public getMessage(channelId: string, messageId: string): FakeMessageRecord {
        const message = this.getChannel(channelId).messages.get(messageId);
        if (!message) {
            throw new Error("FakeDiscord: Unknown Message (" + messageId + ")");
        }
        return message;
    }

    /** Sends a message with optional file attachments, like `TextChannel.send()`. */
    public async sendMessage(channelId: string, options: FakeMessageOptions): Promise<FakeMessageRecord> {
        this.counters.sends++;
        await this.waitLatency();
        await this.waitForSendGate();

        const channel = this.getChannel(channelId);
        const files = options.files ?? [];
        for (const file of files) {
            const size = this.resolveAttachmentData(file.attachment).length;
            if (size > this.maxAttachmentBytes) {
                throw new Error(
                    "FakeDiscord: attachment \"" + (file.name ?? "?") + "\" is " + size + " bytes, the limit is " + this.maxAttachmentBytes
                );
            }
        }

        const failure = this.scriptedSendErrors.shift();
        if (failure) {
            this.counters.sendFailures++;
            throw failure;
        }

        const delay = typeof this.sendDelayMs === "function"
            ? this.sendDelayMs(channel.name, files[0]?.name ?? "")
            : this.sendDelayMs ?? this.latencyMs;
        await sleep(delay);

        const message: FakeMessageRecord = {
            id: this.nextId(),
            channelId,
            content: options.content ?? "",
            attachments: [],
            authorId: "fake-bot",
            createdTimestamp: Date.now(),
        };
        for (const file of files) {
            const data = this.resolveAttachmentData(file.attachment);
            const name = file.name ?? "unknown";
            const attachmentId = this.nextId();
            const attachment: FakeAttachmentRecord = {
                id: attachmentId,
                name,
                url: this.attachmentUrl(channelId, message.id, attachmentId, name),
                size: data.length,
                contentType: "application/octet-stream",
                data,
            };
            message.attachments.push(attachment);
            this.counters.uploadedBytes += data.length;
        }
        channel.messages.set(message.id, message);
        return message;
    }

    /** Edits a message; as with the real API the attachments are replaced as a whole. */
    public async editMessage(channelId: string, messageId: string, options: FakeMessageOptions): Promise<FakeMessageRecord> {
        this.counters.edits++;
        await this.waitLatency();
        await this.waitForSendGate();

        const message = this.getMessage(channelId, messageId);
        const failure = this.scriptedSendErrors.shift();
        if (failure) {
            this.counters.sendFailures++;
            throw failure;
        }
        await sleep(typeof this.sendDelayMs === "function" ? this.sendDelayMs(this.getChannel(channelId).name, options.files?.[0]?.name ?? "") : this.sendDelayMs ?? this.latencyMs);

        // Like the real API, attachments are only replaced when the edit sends new ones;
        // a content-only edit (e.g. an index-lock heartbeat) leaves them untouched.
        if (options.files === undefined) {
            if (options.content !== undefined) {
                message.content = options.content;
            }
            message.editedTimestamp = Date.now();
            return message;
        }
        message.attachments = [];
        for (const file of options.files) {
            const data = this.resolveAttachmentData(file.attachment);
            const name = file.name ?? "unknown";
            const attachmentId = this.nextId();
            message.attachments.push({
                id: attachmentId,
                name,
                url: this.attachmentUrl(channelId, message.id, attachmentId, name),
                size: data.length,
                contentType: "application/octet-stream",
                data,
            });
            this.counters.uploadedBytes += data.length;
        }
        if (options.content !== undefined) {
            message.content = options.content;
        }
        message.editedTimestamp = Date.now();
        return message;
    }

    /** Deletes a message; throws like the real API when the message does not exist. */
    public async deleteMessage(channelId: string, messageId: string): Promise<void> {
        await this.waitLatency();
        const channel = this.getChannel(channelId);
        if (!channel.messages.delete(messageId)) {
            throw new Error("FakeDiscord: Unknown Message (" + messageId + ")");
        }
        this.counters.deletes++;
        this.deletedMessageIds.push(messageId);
    }

    /** Total size of every attachment currently stored. */
    /** Bytes stored in attachments; `channelName` limits the count to one channel (e.g. "files"). */
    public storedBytes(channelName?: string): number {
        let total = 0;
        for (const guild of this.guilds.values()) {
            for (const channel of guild.channels.values()) {
                if (channelName !== undefined && channel.name !== channelName) {
                    continue;
                }
                for (const message of channel.messages.values()) {
                    total += message.attachments.reduce((sum, attachment) => sum + attachment.data.length, 0);
                }
            }
        }
        return total;
    }

    /** Number of attachments currently stored. */
    public storedAttachments(): number {
        let total = 0;
        for (const guild of this.guilds.values()) {
            for (const channel of guild.channels.values()) {
                for (const message of channel.messages.values()) {
                    total += message.attachments.length;
                }
            }
        }
        return total;
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Attachment server (the "CDN")                                                             */
    /* ----------------------------------------------------------------------------------------- */

    private attachmentUrl(channelId: string, messageId: string, attachmentId: string, name: string): string {
        return this.baseUrl + "/attachments/" + channelId + "/" + messageId + "/" + attachmentId + "/" + encodeURIComponent(name);
    }

    private async handleDownload(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        this.counters.downloads++;
        const match = /^\/attachments\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/.exec(req.url ?? "");
        if (!match) {
            res.statusCode = 404;
            res.end("Not found");
            return;
        }
        const [, channelId, messageId, attachmentId] = match;
        const message = this.getChannel(channelId).messages.get(messageId);
        const attachment = message?.attachments.find((candidate) => candidate.id === attachmentId);
        if (!attachment) {
            res.statusCode = 404;
            res.end("Not found");
            return;
        }

        const status = this.scriptedDownloadStatuses.shift();
        if (status !== undefined) {
            this.counters.downloadFailures++;
            res.statusCode = status;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ code: 0, message: "FakeDiscord: scripted failure" }));
            return;
        }

        if (this.downloadGate) {
            await this.downloadGate;
        }
        await sleep(this.downloadDelayMs);

        res.statusCode = 200;
        res.setHeader("Content-Type", attachment.contentType ?? "application/octet-stream");
        res.setHeader("Content-Length", String(attachment.data.length));
        res.end(attachment.data);
    }

    /* ----------------------------------------------------------------------------------------- */

    private async waitLatency(): Promise<void> {
        await sleep(this.latencyMs);
    }

    private async waitForSendGate(): Promise<void> {
        if (this.sendGate) {
            await this.sendGate;
        }
    }

    private releaseSendGate(): void {
        const release = this.sendGateRelease;
        this.sendGate = undefined;
        this.sendGateRelease = undefined;
        release?.();
    }

    private releaseDownloadGate(): void {
        const release = this.downloadGateRelease;
        this.downloadGate = undefined;
        this.downloadGateRelease = undefined;
        release?.();
    }

    /** Only in-memory buffers are supported: DICloud never sends paths or streams. */
    private resolveAttachmentData(attachment: unknown): Buffer {
        if (Buffer.isBuffer(attachment)) {
            return Buffer.from(attachment);
        }
        if (attachment instanceof Uint8Array) {
            return Buffer.from(attachment);
        }
        throw new Error("FakeDiscord: only Buffer attachments are supported, got " + typeof attachment);
    }

    private nextId(): string {
        return (((BigInt(Date.now()) - DISCORD_EPOCH) << 22n) + (this.idCounter++ & 4095n)).toString();
    }
}

export function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
