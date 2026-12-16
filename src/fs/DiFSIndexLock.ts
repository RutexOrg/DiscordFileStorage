import type { DiFSMetadataLockRecord } from "./DiFSMetadataLock.js";

/**
 * The single-writer lease on one filesystem index (one guild + metadata channel pair).
 *
 * Exactly one process may *write* an index. A second process that finds the lease held refuses
 * to boot — unless it was started with `--allow-read-index`, in which case it loads the index
 * read-only for inspection. Ownership is determined solely by the lock token recorded in the
 * metadata message itself (see DiscordDiFSIndexLock); there is no host-local mechanism.
 */
export interface DiFSIndexLockInfo {
    guildId: string;
    metaChannelId: string;
}

export type DiFSIndexLeaseMode = "write" | "read";

export interface DiFSIndexLease {
    readonly mode: DiFSIndexLeaseMode;
    readonly ownerId: string;
    release(): Promise<void>;
    /**
     * Fencing hooks for leases that can be lost to another host (the Discord-backed lease).
     * `onLost` fires once when the lease discovers another token owns the index; owners should
     * fence themselves read-only in response. `verifyStillOwned` re-reads the backing store and
     * reports whether this lease still holds it (transient read errors count as still-owned —
     * the write that follows will surface a real failure). `currentLockRecord` returns the
     * record to embed in the next index save, refreshing its heartbeat.
     */
    onLost?: () => void;
    isLost?: () => boolean;
    verifyStillOwned?: () => Promise<boolean>;
    currentLockRecord?: () => DiFSMetadataLockRecord | undefined;
}

export interface DiFSIndexLockOptions {
    /** Load the index read-only instead of refusing when another process owns it. */
    allowReadIndex: boolean;
}

export interface DiFSIndexLock {
    acquire(info: DiFSIndexLockInfo, options: DiFSIndexLockOptions): Promise<DiFSIndexLease>;
}

export class DiFSIndexLockedError extends Error {
    constructor(
        message: string,
        public readonly ownerPid?: number,
        public readonly ownerStartedAt?: string,
    ) {
        super(message);
        this.name = "DiFSIndexLockedError";
    }
}
