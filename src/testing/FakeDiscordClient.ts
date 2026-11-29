import { EventEmitter } from "events";
import { ChannelType, Collection } from "discord.js";
import type { Client, FetchMessagesOptions } from "discord.js";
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
 *   client.login() -> emits "ready"; client.guilds.fetch(); guild.channels.fetch(); guild.channels.create();
 *   channel.send({ files: [AttachmentBuilder] }); message.attachments.first().url; channel.messages.fetch();
 *   channel.messages.delete(); message.edit(); client.destroy().
 *
 * Usage:  `const { client, discord } = createFakeDiscordClient();`
 *         `boot({ discordClient: client, token: "fake", guildId: FAKE_GUILD_ID, ... })`
 *
 * `client` is cast to `discord.js.Client`; anything DICloud does not use is simply not there.
 */

export const FAKE_GUILD_ID = "000000000000000001";
const FAKE_BOT_ID = "000000000000000002";

type SendOptions = { content?: string; files?: FakeFileOption[] };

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
    async fetch(idOrOptions: string | FetchMessagesOptions): Promise<FakeMessage | Collection<string, FakeMessage>> {
        if (typeof idOrOptions === "string") {
            return new FakeMessage(this.client, this.client.discord.getMessage(this.channelId, idOrOptions));
        }
        const options: FakeFetchMessagesOptions = {
            ...(idOrOptions?.limit !== undefined ? { limit: idOrOptions.limit } : {}),
            ...(idOrOptions?.before ? { before: String(idOrOptions.before) } : {}),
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
    public readonly type: ChannelType;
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

    async create(options: { name: string; type?: ChannelType; topic?: string }): Promise<FakeTextChannel> {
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
    public readonly user = { id: FAKE_BOT_ID, username: "dicloud-test-bot", bot: true, tag: "dicloud-test-bot#0001" };
    public readyTimestamp?: number;
    public readonly guildId: string;

    constructor(options: FakeDiscordOptions & { guildId?: string } = {}) {
        super();
        this.guildId = options.guildId ?? FAKE_GUILD_ID;
        this.discord = new FakeDiscord(options);
        this.discord.createGuild(this.guildId, "DICloud Test Guild");
    }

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
    client: Client;
    /** The fake client itself, in case a test needs the real object. */
    fake: FakeClient;
    /** The in-memory Discord: channels, messages, fault injection, statistics. */
    discord: FakeDiscord;
}

/** Creates a fresh fake Discord with an empty guild. Nothing is contacted. */
export function createFakeDiscordClient(options: FakeDiscordOptions & { guildId?: string } = {}): FakeDiscordHandle {
    const fake = new FakeClient(options);
    return { client: fake as unknown as Client, fake, discord: fake.discord };
}

export type { FakeGuildRecord };
