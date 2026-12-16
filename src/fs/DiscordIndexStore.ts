import type { DirectoryJSON } from "memfs/lib/volume.js";
import type { IndexStore } from "./IndexStore.js";
import type { DiFSIndexLease } from "./DiFSIndexLock.js";
import type { DiFSMetadataSaveOptions } from "./DiFSMetadataStore.js";

/**
 * Host operations the Discord index store needs from `DICloudApp`. They are declared structurally
 * (like the other host interfaces) so this module does not import the app that owns the Discord
 * client, channels and metadata message. The app supplies the closures; behaviour is unchanged.
 */
export interface IDiscordIndexStoreHost {
    locateMetadataMessage(createIfMissing: boolean): Promise<unknown>;
    /** Loads (and installs, as today) the index from a located metadata message; returns its JSON. */
    loadFromMessage(location: unknown): Promise<DirectoryJSON>;
    acquireIndexLease(allowReadIndex: boolean): Promise<DiFSIndexLease>;
    persistToDiscord(json: DirectoryJSON, options: DiFSMetadataSaveOptions): Promise<void>;
}

/**
 * The index backend that has always existed: `discordfs.json` in the metadata message, with the
 * single-writer lease claimed inside that message's content (`DiscordDiFSIndexLock`). This adapter
 * only gives that arrangement the common {@link IndexStore} shape.
 */
export default class DiscordIndexStore implements IndexStore {
    public readonly providerId = "discord";

    constructor(private readonly host: IDiscordIndexStoreHost) {}

    public async locateOrCreate(options: { createIfMissing?: boolean } = {}): Promise<unknown> {
        return this.host.locateMetadataMessage(options.createIfMissing ?? true);
    }

    public async acquireLease(_location: unknown, options: { allowReadIndex: boolean }): Promise<DiFSIndexLease> {
        return this.host.acquireIndexLease(options.allowReadIndex);
    }

    public async load(location: unknown): Promise<DirectoryJSON> {
        return this.host.loadFromMessage(location);
    }

    public async persist(_location: unknown, json: DirectoryJSON, options: DiFSMetadataSaveOptions): Promise<void> {
        return this.host.persistToDiscord(json, options);
    }
}
