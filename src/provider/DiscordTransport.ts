import type { Client, TextChannel } from "discord.js";

/**
 * The transport port the Discord provider needs — three operations, no application object.
 * Implemented by {@link DiscordTransport} below, inside the provider layer: the provider owns
 * its transport, the composition root only hands it a client and a way to resolve the files
 * channel (which is known only after boot preload).
 */
export interface IDiscordProviderHost {
    /** Posts one complete multipart body to the files channel; resolves with the message id. */
    postFilesChannelMessage(multipartBody: Buffer, boundary: string): Promise<string>;
    /** Resolves a chunk message id to a fresh attachment download URL. */
    fetchFilesChannelAttachmentUrl(messageId: string): Promise<string>;
    /** Deletes one message from the files channel (used by the deletion queue). */
    deleteChannelMessage(messageId: string): Promise<void>;
}

/**
 * The Discord provider's own transport: the only place in the provider layer that talks to the
 * discord.js client. Everything else (chunking, multipart format, encryption, pacing) lives in
 * `DiscordFileProvider`/`BaseProvider` and never sees the SDK.
 */
export class DiscordTransport implements IDiscordProviderHost {
    constructor(
        private readonly client: Client,
        private readonly getFilesChannel: () => TextChannel,
    ) {}

    public async postFilesChannelMessage(multipartBody: Buffer, boundary: string): Promise<string> {
        const response = await this.client.rest.post(`/channels/${this.getFilesChannel().id}/messages`, {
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
        return (await this.getFilesChannel().messages.fetch(messageId)).attachments.first()!.url;
    }

    public async deleteChannelMessage(messageId: string): Promise<void> {
        await this.getFilesChannel().messages.delete(messageId);
    }
}
