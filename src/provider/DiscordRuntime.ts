import { MinimalDiscordClient, type IDiscordClient, type IDiscordGuild, type IDiscordTextChannel } from "../discord/MinimalDiscordClient.js";
import DiscordIndexStore, { fetchAllChannelMessages } from "../fs/DiscordIndexStore.js";
import type { IndexStore } from "../fs/IndexStore.js";
import { printAndExit } from "../helper/utils.js";
import Log from "../Log.js";
import type { IProviderRuntime } from "../runtime/IRuntime.js";
import { LocalFileIndexStore, StubIndexStore } from "../fs/IndexStore.js";
import path from "path";
import os from "os";
import { createStorageProvider } from "./ProviderFactory.js";
import type { IDiscordProviderHost } from "./DiscordFileProvider.js";

export interface DiscordRuntimeOptions {
    discordClient?: any;
    guildId: string;
    metaName: string;
    filesName: string;
}

export class DiscordRuntime implements IProviderRuntime, IDiscordProviderHost {
    public client: any;
    public guildId: string;
    public metaName: string;
    private filesName: string;
    private guild: any;
    private metaChannel: any;
    private filesChannel: any;

    constructor(options: DiscordRuntimeOptions) {
        this.client = options.discordClient ?? new MinimalDiscordClient();
        this.guildId = options.guildId;
        this.metaName = options.metaName;
        this.filesName = options.filesName;
    }

    public isReady(): boolean {
        return this.client.isReady();
    }

    public async login(token: string): Promise<void> {
        const startedAt = Date.now();
        await this.client.login(token);
        Log.info("Logged in in " + (Date.now() - startedAt) + " ms");
    }

    public async waitForReady(timeoutMs = 3_000): Promise<void> {
        if (this.client.isReady()) return;
        const targetGuildReady = (): boolean => {
            const guild = this.client.guilds.cache.get(this.guildId);
            return !!guild && (guild.available || guild.channels.cache.size > 0);
        };
        if (targetGuildReady()) return;
        return new Promise((resolve) => {
            let timer: NodeJS.Timeout | undefined;
            const onReady = () => settle();
            const onGuild = (guild: any) => {
                if (guild.id === this.guildId && targetGuildReady()) settle();
            };
            const settle = (): void => {
                if (timer) clearTimeout(timer);
                this.client.off("ready", onReady);
                this.client.off("guildCreate", onGuild);
                this.client.off("guildAvailable", onGuild);
                resolve();
            };
            this.client.once("ready", onReady);
            this.client.on("guildCreate", onGuild);
            this.client.on("guildAvailable", onGuild);
            timer = setTimeout(settle, timeoutMs);
            timer.unref?.();
            if (targetGuildReady() || this.client.isReady()) settle();
        });
    }

    public async preload(createMissingChannels = true): Promise<void> {
        const startedAt = Date.now();
        const guild = this.client.guilds.cache.get(this.guildId);
        if (!guild) {
            printAndExit("Provided guild not found. Is the bot in the guild?");
        }
        this.guild = guild;
        Log.info("Guild found: " + (this.guild.name ?? this.guild.id));

        const findChannels = () => {
            const channels = [...guild.channels.cache.values()].filter((c: any) => c.type === 0);
            return {
                meta: channels.find((c: any) => c.name == this.metaName),
                files: channels.find((c: any) => c.name == this.filesName),
            };
        };
        let { meta: metaChannel, files: filesChannel } = findChannels();

        if (!metaChannel || !filesChannel) {
            Log.info("Channels not in cache, fetching from Discord...");
            await guild.channels.fetch();
            ({ meta: metaChannel, files: filesChannel } = findChannels());
        }

        if (createMissingChannels) {
            if (!metaChannel) {
                Log.info("Creating channel: " + this.metaName);
                metaChannel = await guild.channels.create({ name: this.metaName, type: 0 });
            }
            if (!filesChannel) {
                Log.info("Creating channel: " + this.filesName);
                filesChannel = await guild.channels.create({ name: this.filesName, type: 0 });
            }
        }

        this.metaChannel = metaChannel;
        this.filesChannel = filesChannel;

        if (!this.metaChannel) printAndExit("Metadata channel not found: " + this.metaName);
        if (!this.filesChannel && createMissingChannels) printAndExit("Files channel not found: " + this.filesName);
        if (!this.filesChannel) Log.warn("Files channel not found, there is nothing to clean: " + this.filesName);

        if (createMissingChannels) {
            // tick interval handled by app; nothing here
        }
        Log.info("Preload took " + (Date.now() - startedAt) + " ms");
    }

    public getGuild(): any { return this.guild; }
    public getMetadataChannel(): any { return this.metaChannel; }
    public getFilesChannel(): any { return this.filesChannel; }
    public getClient(): any { return this.client; }
    public getDiscordClient(): any { return this.client; }

    public async getAllMessages(channelId: string): Promise<any[]> {
        return fetchAllChannelMessages(this.client, channelId);
    }

    public async destroy(): Promise<void> {
        await this.client.destroy();
    }

    public getTransport(): any {
        return this;
    }

    public async postFilesChannelMessage(multipartBody: Buffer, boundary: string): Promise<string> {
        const response = await this.client.rest.post(`/channels/${this.filesChannel.id}/messages`, {
            body: multipartBody,
            passThroughBody: true,
            headers: {
                "Content-Type": `multipart/form-data; boundary=${boundary}`,
                "Content-Length": String(multipartBody.length),
            },
        }) as { id: string };
        return response?.id;
    }

    public async fetchFilesChannelAttachmentUrl(messageId: string): Promise<string> {
        return (await this.filesChannel.messages.fetch(messageId)).attachments.first()!.url;
    }

    public async deleteChannelMessage(messageId: string): Promise<void> {
        await this.filesChannel.messages.delete(messageId);
    }
    public getProvider(configs: any, options: any): any {
        return this.createStorageProvider(configs, options);
    }
    public createStorageProvider(configs: any, options: any): any {
        return createStorageProvider(configs, {
            transport: this.getTransport(),
            encryption: options.encryption,
            chunkSize: options.chunkSize,
            encryptionRecordPlainSize: options.encryptionRecordPlainSize,
        });
    }
    
    public createIndexStore(deps: any): any {
        const indexProviderId = deps.indexProvider ?? "discord";
        if (indexProviderId === "discord") {
            return new DiscordIndexStore({
                client: this.client,
                getMetaChannel: () => this.metaChannel,
                guildId: deps.guildId,
                metaName: deps.metaName,
                settleMs: deps.settleMs,
                indexLockEnabled: deps.indexLockEnabled,
                getTreeSizeBytes: deps.getTreeSizeBytes,
                saveToDriveFallback: deps.saveToDriveFallback,
                onFallbackLoaded: deps.onFallbackLoaded,
            });
        } else if (indexProviderId === "local") {
            return new LocalFileIndexStore(
                deps.indexLocalPath ?? path.join(os.tmpdir(), "dicloud", "index.json"),
                deps.indexLockEnabled === true,
            );
        }
        return new StubIndexStore(indexProviderId);
    }
    public createDiscordIndexStore(deps: any): IndexStore {
        return new DiscordIndexStore({
            client: this.client,
            getMetaChannel: () => this.metaChannel,
            ...deps,
        });
    }
}