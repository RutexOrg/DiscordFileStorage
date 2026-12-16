import type { Client, TextChannel } from "discord.js";

import BaseProvider, { type ProviderEncryptionConfig } from "./BaseProvider.js";
import CompositeProvider, { type CompositeProviderEntryConfig, type ProviderMode } from "./CompositeProvider.js";
import DiscordFileProvider from "./DiscordFileProvider.js";

/** One storage provider taking part in an app, by declarative config. */
export interface StorageProviderConfig {
    id: string;
    mode: ProviderMode;
    /** Pre-built provider instance (tests/fakes). When absent, the factory builds it by id. */
    provider?: BaseProvider;
    /** Discord chunk size override (only for the built-in Discord provider). */
    chunkSize?: number;
    maxPartSize?: number;
    uploadConcurrency?: number;
    failedUploadRetryTimeMs?: number;
}

/**
 * Everything provider construction needs from the composition root: the Discord client, a way to
 * resolve the files channel (known only after boot preload), and the encryption credentials.
 * The factory — not the app, not the bootloader — knows how built-in providers are assembled.
 */
export interface StorageProviderDeps {
    discordClient: Client;
    getDiscordFilesChannel: () => TextChannel;
    encryption: ProviderEncryptionConfig;
    /** Fallback Discord chunk size for providers without their own override. */
    discordChunkSize?: number;
    /** Encryption record size for new files written through a composite provider. */
    encryptionRecordPlainSize?: number;
}

function createBuiltInProvider(id: string, deps: StorageProviderDeps, chunkSize?: number): BaseProvider {
    if (id === "discord") {
        return new DiscordFileProvider(deps.discordClient, deps.getDiscordFilesChannel, deps.encryption, chunkSize);
    }
    throw new Error("Storage provider '" + id + "' is not implemented yet (architecture stub)");
}

/**
 * Builds the app's storage provider: the historical single Discord provider when no configs are
 * given, otherwise a {@link CompositeProvider} over the configured members (mode validation and
 * composition rules live in the composite).
 */
export function createStorageProvider(
    configs: readonly StorageProviderConfig[] | undefined,
    deps: StorageProviderDeps,
): BaseProvider {
    if (!configs?.length) {
        return createBuiltInProvider("discord", deps, deps.discordChunkSize);
    }
    const entries: CompositeProviderEntryConfig[] = configs.map((cfg) => ({
        id: cfg.id,
        mode: cfg.mode,
        provider: cfg.provider ?? createBuiltInProvider(cfg.id, deps, cfg.chunkSize ?? deps.discordChunkSize),
        maxPartSize: cfg.maxPartSize,
        uploadConcurrency: cfg.uploadConcurrency,
        failedUploadRetryTimeMs: cfg.failedUploadRetryTimeMs,
    }));
    return new CompositeProvider(deps.encryption, entries, {
        encryptionRecordPlainSize: deps.encryptionRecordPlainSize,
    });
}
