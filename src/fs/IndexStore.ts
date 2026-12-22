import fs from "fs";
import path from "path";
import type { DirectoryJSON } from "memfs/lib/volume.js";
import type { DiFSIndexLease } from "./DiFSIndexLock.js";
import type { DiFSMetadataSaveOptions } from "./DiFSMetadataStore.js";
import Log from "../Log.js";

/**
 * Where the filesystem index (the namespace tree image) is stored, and who may write it.
 *
 * The index is the control plane; provider chunks are the data plane, and the two are independent:
 * the index may live on one provider while chunks live anywhere. The Discord implementation keeps
 * today's behaviour exactly (the `discordfs.json` attachment of the metadata message, with the
 * optional single-writer lease claimed inside that message when index locking is enabled). A
 * local-file implementation serves tests and standalone setups. Other providers (e.g. a
 * Telegram-backed index) slot in behind this interface without touching the core.
 */
export interface IndexStore {
    /** Id of the backend holding the index ("discord", "local", …). */
    readonly providerId: string;
    /**
     * Finds the index location, creating it on a normal writer boot when missing. The returned
     * handle is opaque to callers and passed back to the other methods.
     */
    locateOrCreate(options?: { createIfMissing?: boolean }): Promise<unknown>;
    /**
     * Takes the optional single-writer lease on the index. Providers only do real locking work
     * when the app enabled index locking (--index-lock); without it this is a no-op lease.
     */
    acquireLease(location: unknown): Promise<DiFSIndexLease>;
    /** Loads the current index image. */
    load(location: unknown): Promise<DirectoryJSON>;
    /** Persists one index image (the metadata store guarantees serialized, newest-first saves). */
    persist(location: unknown, json: DirectoryJSON, options: DiFSMetadataSaveOptions): Promise<void>;
}

/** Thrown when an index backend is selected that has no implementation yet. */
export class UnsupportedIndexStoreError extends Error {
    constructor(providerId: string) {
        super("Index storage on provider '" + providerId + "' is not implemented yet (architecture stub)");
        this.name = "UnsupportedIndexStoreError";
    }
}

/**
 * Placeholder for a future provider-backed index (e.g. Telegram). Selecting it fails loudly at
 * boot instead of silently falling back to another backend's index.
 */
export class StubIndexStore implements IndexStore {
    constructor(public readonly providerId: string) {}

    public async locateOrCreate(): Promise<unknown> {
        throw new UnsupportedIndexStoreError(this.providerId);
    }

    public async acquireLease(): Promise<DiFSIndexLease> {
        throw new UnsupportedIndexStoreError(this.providerId);
    }

    public async load(): Promise<DirectoryJSON> {
        throw new UnsupportedIndexStoreError(this.providerId);
    }

    public async persist(): Promise<void> {
        throw new UnsupportedIndexStoreError(this.providerId);
    }
}

/**
 * Minimal real index backend: one JSON file on the local disk, written atomically (tmp + rename).
 * The lease is process-local (no cross-process fencing) — this backend is for tests, tooling and
 * standalone single-instance setups, not for multi-host sharing.
 */
export class LocalFileIndexStore implements IndexStore {
    public readonly providerId = "local";

    constructor(private readonly filePath: string, private readonly indexLockEnabled = false) {}

    public async locateOrCreate(options: { createIfMissing?: boolean } = {}): Promise<unknown> {
        if (!fs.existsSync(this.filePath)) {
            if (options.createIfMissing === false) {
                throw new Error("No local index file found at " + this.filePath);
            }
            fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
            fs.writeFileSync(this.filePath, "{}");
        }
        return this.filePath;
    }

    public async acquireLease(_location: unknown): Promise<DiFSIndexLease> {
        if (!this.indexLockEnabled) {
            return {
                ownerId: "index-lock-disabled",
                release: async () => undefined,
            };
        }
        let released = false;
        const lease: DiFSIndexLease = {
            ownerId: "local-" + process.pid,
            onLost: undefined,
            isLost: () => false,
            verifyStillOwned: async () => !released,
            currentLockRecord: () => undefined,
            release: async () => {
                released = true;
            },
        };
        return lease;
    }

    public async load(_location: unknown): Promise<DirectoryJSON> {
        const raw = fs.readFileSync(this.filePath, "utf8");
        return JSON.parse(raw) as DirectoryJSON;
    }

    public async persist(_location: unknown, json: DirectoryJSON, _options?: DiFSMetadataSaveOptions): Promise<void> {
        const tmp = this.filePath + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(json));
        fs.renameSync(tmp, this.filePath);
        Log.info("[LocalFileIndexStore] Index saved to " + this.filePath);
    }
}
