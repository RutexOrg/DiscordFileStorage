import type { DiFSMetadataLockRecord } from "./DiFSMetadataLock.js";

/**
 * The optional single-writer lease on one filesystem index (one guild + metadata channel pair).
 *
 * Locking is only used when explicitly enabled (`--index-lock` / INDEX_LOCK). With it enabled,
 * exactly one process may *write* an index: a second process that finds the lease held refuses
 * to boot. Ownership is determined solely by the lock token recorded in the metadata message
 * itself (see DiscordDiFSIndexLock); there is no host-local mechanism.
 */
export interface DiFSIndexLockInfo {
    guildId: string;
    metaChannelId: string;
}

export interface DiFSIndexLease {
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

export interface DiFSIndexLock {
    acquire(info: DiFSIndexLockInfo): Promise<DiFSIndexLease>;
}

export class DiFSIndexLockedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "DiFSIndexLockedError";
    }
}
