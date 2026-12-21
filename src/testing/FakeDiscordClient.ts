import { EventEmitter } from "events";
import type { IDiscordClient } from "../discord/MinimalDiscordClient.js";
import { Collection } from "@discordjs/collection";
import {
    FakeAttachmentRecord,
    FakeChannelRecord,
    FakeDiscord,
    FakeDiscordOptions,
    FakeFetchMessagesOptions,
    FakeFileOption,
    FakeGuildRecord,
    FakeMessageOptions,
    FakeMessageRecord,
} from "./FakeDiscord.js";

/**
 * discord.js look-alike over a `FakeDiscord`. It offers exactly the surface DICloud uses, with the same method
 * names, the same real `Collection` class and the same call order, so `DICloudApp` runs unchanged:
 *
 *   client.login() -> emits "ready"; guild/channels are read from cache (guilds.cache,
 *   guild.channels.cache), with guild.channels.fetch()/create() only as cache-miss fallbacks;
 *   channel.send({ files: [AttachmentBuilder] }); client.rest.post("/channels/:id/messages", { body });
 *   message.attachments.first().url; channel.messages.fetch(); channel.messages.delete(); message.edit();
 *   client.destroy().
 *
 * Usage:  `const { client, discord } = createFakeDiscordClient();`
 *         `boot({ discordClient: client, token: "fake", guildId: FAKE_GUILD_ID, ... })`
 *
 * `client` is cast to `discord.js.Client`; anything DICloud does not use is simply not there.
 */

export const FAKE_GUILD_ID = "000000000000000001";
const FAKE_BOT_ID = "000000000000000002";

type SendOptions = { content?: string; files?: FakeFileOption[] };

/** The subset of `@discordjs/rest` that DICloud uses directly (multipart chunk uploads). */
type RestRequestOptions = {
    body?: unknown;
    headers?: Record<string, string>;
};

interface MultipartPart {
    name?: string;
    filename?: string;
    data: Buffer;
}

function findHeader(headers: Record<string, string> | undefined, name: string): string | undefined {
    if (!headers) {
        return undefined;
    }
    const wanted = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === wanted) {
            return value;
        }
    }
    return undefined;
}

/** Reads a REST body. The provider sends one `Buffer` multipart body per chunk. */
async function readRestBody(body: unknown): Promise<Buffer> {
    if (Buffer.isBuffer(body)) {
        return body;
    }
    if (body instanceof Uint8Array) {
        return Buffer.from(body);
    }
    if (body && typeof (body as { arrayBuffer?: unknown }).arrayBuffer === "function") {
        return Buffer.from(await (body as Blob).arrayBuffer());
    }
    throw new Error("FakeClient: unsupported REST body " + typeof body);
}

/** Minimal multipart/form-data parser: enough for the one-file + payload_json bodies DICloud sends. */
function parseMultipart(body: Buffer, boundary: string): MultipartPart[] {
    const delimiter = Buffer.from("--" + boundary);
    const headerSeparator = Buffer.from("\r\n\r\n");
    const parts: MultipartPart[] = [];
    let index = body.indexOf(delimiter);

    while (index !== -1) {
        let start = index + delimiter.length;
        if (body[start] === 0x2d && body[start + 1] === 0x2d) { // closing "--"
            break;
        }
        if (body[start] === 0x0d && body[start + 1] === 0x0a) {
            start += 2;
        }

        const headerEnd = body.indexOf(headerSeparator, start);
        if (headerEnd === -1) {
            break;
        }
        const headerText = body.subarray(start, headerEnd).toString("utf8");
        const dataStart = headerEnd + headerSeparator.length;
        const next = body.indexOf(delimiter, dataStart);
        if (next === -1) {
            break;
        }

        let dataEnd = next;
        if (dataEnd >= 2 && body[dataEnd - 2] === 0x0d && body[dataEnd - 1] === 0x0a) {
            dataEnd -= 2;
        }

        const disposition = /content-disposition:\s*form-data;([^\r\n]*)/i.exec(headerText)?.[1] ?? "";
        parts.push({
            name: /name="([^"]*)"/i.exec(disposition)?.[1],
            filename: /filename="([^"]*)"/i.exec(disposition)?.[1],
            data: body.subarray(dataStart, dataEnd),
        });
        index = next;
    }

    return parts;
}

/** Matches `discord.js.Attachment` for the fields DICloud reads. */
export class FakeAttachment {
    constructor(
        public readonly id: string,
        public readonly name: string,
        public readonly url: string,
        public readonly size: number,
        public readonly contentType?: string,
    ) {}
}

/** Matches `discord.js.Message` for the fields DICloud reads. */
export class FakeMessage {
    public readonly id: string;
    public readonly channelId: string;
    public content: string;
    public attachments: Collection<string, FakeAttachment>;

    constructor(private readonly client: FakeClient, private record: FakeMessageRecord) {
        this.id = record.id;
        this.channelId = record.channelId;
        this.content = record.content;
        this.attachments = FakeMessage.toCollection(record.attachments);
    }

    get url(): string {
        return "https://discord.com/channels/" + this.guildId + "/" + this.channelId + "/" + this.id;
    }

    get guildId(): string {
        return this.client.discord.getChannel(this.channelId).guildId;
    }

    get createdTimestamp(): number {
        return this.record.createdTimestamp;
    }

    get editedTimestamp(): number | undefined {
        return this.record.editedTimestamp;
    }

    get channel(): FakeTextChannel {
        return this.client.channel(this.channelId);
    }

    async edit(options: SendOptions): Promise<FakeMessage> {
        this.record = await this.client.discord.editMessage(this.channelId, this.id, options);
        this.content = this.record.content;
        this.attachments = FakeMessage.toCollection(this.record.attachments);
        return this;
    }

    private static toCollection(records: FakeAttachmentRecord[]): Collection<string, FakeAttachment> {
        return new Collection(records.map((record) => [record.id, new FakeAttachment(record.id, record.name, record.url, record.size, record.contentType)]));
    }
}

/** Matches `discord.js.MessageManager` for `fetch()` and `delete()`. */
export class FakeMessageManager {
    constructor(private readonly client: FakeClient, private readonly channelId: string) {}

    get cache(): Collection<string, FakeMessage> {
        return new Collection(this.client.discord.getMessages(this.channelId).map((record) => [record.id, new FakeMessage(this.client, record)]));
    }

    /** With a message id returns that message, with options returns a collection (newest first). */
    async fetch(idOrOptions: string | any | { message?: string; force?: boolean }): Promise<FakeMessage | Collection<string, FakeMessage>> {
        if (typeof idOrOptions === "string") {
            return new FakeMessage(this.client, this.client.discord.getMessage(this.channelId, idOrOptions));
        }
        // Single-message fetch by options object (discord.js: { message, force }) — like the real
        // manager, always built from the current record, never a stale cached object.
        if (typeof (idOrOptions as { message?: unknown })?.message === "string") {
            const messageId = (idOrOptions as { message: string }).message;
            return new FakeMessage(this.client, this.client.discord.getMessage(this.channelId, messageId));
        }
        const manyOptions = idOrOptions as any;
        const options: FakeFetchMessagesOptions = {
            ...(manyOptions?.limit !== undefined ? { limit: manyOptions.limit } : {}),
            ...(manyOptions?.before ? { before: String(manyOptions.before) } : {}),
        };
        const records = this.client.discord.fetchMessages(this.channelId, options);
        return new Collection(records.map((record) => [record.id, new FakeMessage(this.client, record)]));
    }

    async delete(id: string): Promise<void> {
        await this.client.discord.deleteMessage(this.channelId, id);
    }
}

/** Matches `discord.js.TextChannel` for the fields and methods DICloud uses. */
export class FakeTextChannel {
    public readonly id: string;
    public readonly name: string;
    public readonly type: number;
    public readonly guildId: string;
    public readonly messages: FakeMessageManager;
    private readonly client: FakeClient;

    constructor(client: FakeClient, record: FakeChannelRecord) {
        this.client = client;
        this.id = record.id;
        this.name = record.name;
        this.type = record.type;
        this.guildId = record.guildId;
        this.messages = new FakeMessageManager(client, record.id);
    }

    toString(): string {
        return "<#" + this.id + ">";
    }

    async send(options: SendOptions): Promise<FakeMessage> {
        const record = await this.client.discord.sendMessage(this.id, options);
        return new FakeMessage(this.client, record);
    }
}

/** Matches `discord.js.GuildChannelManager` (`guild.channels`). */
export class FakeGuildChannelManager {
    constructor(private readonly client: FakeClient, private readonly guildId: string) {}

    get cache(): Collection<string, FakeTextChannel> {
        return this.client.channelsOf(this.guildId);
    }

    async fetch(): Promise<Collection<string, FakeTextChannel>> {
        this.client.discord.getGuild(this.guildId);
        return this.cache;
    }

    async create(options: { name: string; type?: number; topic?: string }): Promise<FakeTextChannel> {
        const record = this.client.discord.createChannel(this.guildId, options);
        return this.client.channel(record.id);
    }
}

/** Matches `discord.js.Guild` for the fields and methods DICloud uses. */
export class FakeGuild {
    public readonly id: string;
    public readonly channels: FakeGuildChannelManager;

    constructor(private readonly client: FakeClient, id: string) {
        this.id = id;
        this.channels = new FakeGuildChannelManager(client, id);
    }

    get name(): string {
        return this.client.discord.getGuild(this.id).name;
    }

    async fetch(): Promise<FakeGuild> {
        this.client.discord.getGuild(this.id);
        return this;
    }

    toString(): string {
        return "<@" + this.id + ">";
    }
}

/** Matches `discord.js.GuildManager` (`client.guilds`). */
export class FakeGuildManager {
    constructor(private readonly client: FakeClient) {}

    get cache(): Collection<string, FakeGuild> {
        return new Collection([...this.client.discord.guilds.keys()].map((id) => [id, new FakeGuild(this.client, id)]));
    }

    async fetch(): Promise<Collection<string, FakeGuild>>;
    async fetch(id: string): Promise<FakeGuild>;
    async fetch(id?: string): Promise<FakeGuild | Collection<string, FakeGuild>> {
        if (id !== undefined) {
            return new FakeGuild(this.client, this.client.discord.getGuild(id).id);
        }
        return this.cache;
    }
}

/** Matches `discord.js.ChannelManager` (`client.channels`). */
export class FakeChannelManager {
    constructor(private readonly client: FakeClient) {}

    get cache(): Collection<string, FakeTextChannel> {
        return new Collection(
            [...this.client.discord.guilds.values()].flatMap((guild) =>
                this.client.channelsOf(guild.id).toJSON().map((channel) => [channel.id, channel] as [string, FakeTextChannel]),
            ),
        );
    }

    async fetch(id: string): Promise<FakeTextChannel> {
        return this.client.channel(id);
    }
}

/** Matches `discord.js.Client` for the fields and methods DICloud uses. */
export class FakeClient extends EventEmitter {
    public readonly discord: FakeDiscord;
    public readonly guilds = new FakeGuildManager(this);
    public readonly channels = new FakeChannelManager(this);
    /**
     * Stand-in for the `rest` property of a real discord.js `Client`. DICloud uploads chunks directly through
     * `rest.post()` (a file-backed multipart body streamed by Bun) instead of `channel.send()`, so the fake
     * parses that body and feeds the same in-memory Discord, including latency, gates and fault injection.
     */
    public readonly rest = {
        post: async (route: string, options: RestRequestOptions = {}): Promise<unknown> => {
            const match = /^(?:\/v\d+)?\/channels\/([^/]+)\/messages$/.exec(route);
            if (!match) {
                throw new Error("FakeClient: unsupported REST route " + route);
            }
            const channelId = match[1];

            const contentType = findHeader(options.headers, "content-type");
            const boundary = contentType ? /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType) : null;
            const boundaryValue = boundary?.[1] ?? boundary?.[2];
            if (!boundaryValue) {
                throw new Error("FakeClient: REST request has no multipart boundary");
            }

            const body = await readRestBody(options.body);
            const parts = parseMultipart(body, boundaryValue);
            const file = parts.find((part) => part.filename !== undefined);
            if (!file) {
                throw new Error("FakeClient: REST request has no file part");
            }

            const record = await this.discord.sendMessage(channelId, {
                files: [{ attachment: file.data, name: file.filename }],
            });
            return {
                id: record.id,
                attachments: record.attachments.map((attachment) => ({
                    id: attachment.id,
                    filename: attachment.name,
                    size: attachment.size,
                    url: attachment.url,
                })),
            };
        },
    };
    public readonly user = { id: FAKE_BOT_ID, username: "dicloud-test-bot", bot: true, tag: "dicloud-test-bot#0001" };
    public readyTimestamp?: number;
    public readonly guildId: string;

    constructor(options: FakeDiscordOptions & { guildId?: string } = {}) {
        super();
        this.guildId = options.guildId ?? FAKE_GUILD_ID;
        this.discord = new FakeDiscord(options);
        this.discord.createGuild(this.guildId, "DICloud Test Guild");
    }

    public token: string | null = null;
    isReady(): boolean {
        return this.readyTimestamp !== undefined;
    }

    get uptime(): number | null {
        return this.readyTimestamp === undefined ? null : Date.now() - this.readyTimestamp;
    }

    /** Starts the attachment server and emits "ready" on the next tick, like the gateway would a moment later. */
    async login(token: string = "fake-token"): Promise<string> {
        await this.discord.start();
        await new Promise<void>((resolve) => setImmediate(resolve));
        this.readyTimestamp = Date.now();
        this.emit("ready", this);
        return token;
    }

    async destroy(): Promise<void> {
        this.readyTimestamp = undefined;
        await this.discord.stop();
        this.removeAllListeners();
    }

    /** Internal: wraps a channel record. Throws like the real API when the channel does not exist. */
    channel(id: string): FakeTextChannel {
        return new FakeTextChannel(this, this.discord.getChannel(id));
    }

    /** Internal: all channels of a guild. */
    channelsOf(guildId: string): Collection<string, FakeTextChannel> {
        return new Collection(
            [...this.discord.getGuild(guildId).channels.values()].map((record) => {
                const channel = new FakeTextChannel(this, record);
                return [channel.id, channel] as [string, FakeTextChannel];
            }),
        );
    }
}

export interface FakeDiscordHandle {
    /** The stand-in for the discord.js client, to pass as `DICloudAppOptions.discordClient` / `IBootParams.discordClient`. */
    client: IDiscordClient;
    /** The fake client itself, in case a test needs the real object. */
    fake: FakeClient;
    /** The in-memory Discord: channels, messages, fault injection, statistics. */
    discord: FakeDiscord;
}

/** Creates a fresh fake Discord with an empty guild. Nothing is contacted. */
export function createFakeDiscordClient(options: FakeDiscordOptions & { guildId?: string } = {}): FakeDiscordHandle {
    const fake = new FakeClient(options);
    return { client: fake as unknown as IDiscordClient, fake, discord: fake.discord };
}

export type { FakeGuildRecord };
