import { randomUUID } from "crypto";
import { DiFSIndexLockedError, type DiFSIndexLease, type DiFSIndexLock, type DiFSIndexLockInfo, type DiFSIndexLockOptions } from "./DiFSIndexLock.js";
import {
    isDiFSMetadataLockFresh,
    parseDiFSMetadataLock,
    withDiFSIndexLockLine,
    type DiFSMetadataLockRecord,
} from "./DiFSMetadataLock.js";
import Log from "../Log.js";

/** Reads/edits the metadata message's content — the only surface this lock needs. */
export interface IDiscordDiFSIndexLockHost {
    readMetadataContent(): Promise<{ content: string; editedAt: number | null }>;
    editMetadataContent(content: string): Promise<void>;
}

export interface DiscordDiFSIndexLockOptions {
    /** Content-only heartbeat edit cadence. Default 20s. */
    heartbeatMs?: number;
    /** A lock older than this (by message editedAt) may be taken over. Default 90s. */
    staleMs?: number;
    /**
     * Pause between claiming the lock and verifying it still carries our token. This is what
     * resolves simultaneous claims: both claimants edit inside the window, both re-read after
     * it, and only the token that survived in the message wins. Default 1500ms; tests use 0.
     */
    settleMs?: number;
    /** Claim attempts before giving up (a lock line vanishing mid-claim triggers a retry). Default 6. */
    claimAttempts?: number;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function lockedError(record: DiFSMetadataLockRecord, info: DiFSIndexLockInfo): DiFSIndexLockedError {
    return new DiFSIndexLockedError(
        "Filesystem index for guild " + info.guildId + " is owned by another process " +
        "(lock heartbeat " + record.heartbeatAt + "). " +
        "Refusing to load it in a second writer; use --allow-read-index for a read-only inspection.",
    );
}

/**
 * Cross-host lease on one index, claimed inside the metadata message itself (see
 * DiFSMetadataLock): visible to every host the moment it fetches the message, no extra
 * messages, no shared filesystem. A graceful release removes only *our own* token line after
 * re-reading the message — if another host's token is there now, the content is left strictly
 * alone. A crashed owner is taken over once its heartbeat goes stale.
 */
export default class DiscordDiFSIndexLock implements DiFSIndexLock {
    private readonly heartbeatMs: number;
    private readonly staleMs: number;
    private readonly settleMs: number;
    private readonly claimAttempts: number;

    constructor(
        private readonly host: IDiscordDiFSIndexLockHost,
        options: DiscordDiFSIndexLockOptions = {},
    ) {
        this.heartbeatMs = options.heartbeatMs ?? 20_000;
        this.staleMs = options.staleMs ?? 90_000;
        this.settleMs = options.settleMs ?? 1500;
        this.claimAttempts = options.claimAttempts ?? 6;
    }

    public async acquire(info: DiFSIndexLockInfo, options: DiFSIndexLockOptions): Promise<DiFSIndexLease> {
        if (options.allowReadIndex) {
            // Read leases own nothing and edit nothing: unlimited inspectors may watch a writer.
            return {
                mode: "read",
                ownerId: "read-" + process.pid + "-" + randomUUID(),
                release: async () => undefined,
            };
        }

        const token = randomUUID();
        let lastObserved = "no lock line";
        for (let attempt = 0; attempt < this.claimAttempts; attempt++) {
            const current = await this.host.readMetadataContent();
            const parsed = parseDiFSMetadataLock(current.content);
            if (parsed && parsed.token !== token && isDiFSMetadataLockFresh(parsed, current.editedAt, Date.now(), this.staleMs)) {
                throw lockedError(parsed, info);
            }
            if (parsed && parsed.token === token) {
                return this.startLease(parsed);
            }

            const now = new Date().toISOString();
            const record: DiFSMetadataLockRecord = {
                token,
                heartbeatAt: now,
            };
            await this.host.editMetadataContent(withDiFSIndexLockLine(current.content, record));

            if (this.settleMs > 0) {
                await sleep(this.settleMs);
            }
            // Verify by polling: one read can miss the claim (read-after-write lag) or catch the
            // brief moment before a competing claim lands. A surviving *fresh foreign* token is a
            // definitive loss and refuses immediately; a vanished/stale line retries the claim.
            const pollPauseMs = this.settleMs > 0 ? Math.max(100, Math.floor(this.settleMs / 2)) : 0;
            for (let poll = 0; poll < 3; poll++) {
                const verify = await this.host.readMetadataContent();
                const verified = parseDiFSMetadataLock(verify.content);
                if (verified?.token === token) {
                    return this.startLease(record);
                }
                if (verified && isDiFSMetadataLockFresh(verified, verify.editedAt, Date.now(), this.staleMs)) {
                    throw lockedError(verified, info);
                }
                lastObserved = verified
                    ? "stale lock (heartbeat " + verified.heartbeatAt + ")"
                    : "no lock line";
                if (poll < 2) {
                    await sleep(pollPauseMs);
                }
            }
            // The line vanished (released, or a legacy process saved over it without a lock line):
            // pause briefly so we do not re-claim into the same overwrite window, then claim again.
            Log.info(
                "[DiscordDiFSIndexLock]", "Index lock claim did not stick (last observed: " + lastObserved + "), retrying",
            );
            if (attempt + 1 < this.claimAttempts && this.settleMs > 0) {
                await sleep(Math.min(500, this.settleMs));
            }
        }
        throw new DiFSIndexLockedError(
            "Could not verify the index lock claim for guild " + info.guildId + " after " + this.claimAttempts +
            " attempts (last observed: " + lastObserved + "). Another process is likely overwriting the metadata " +
            "message without a lock line (e.g. a legacy instance still saving the index) — stop it and retry.",
        );
    }

    private startLease(initialRecord: DiFSMetadataLockRecord): DiFSIndexLease {
        const state = {
            record: initialRecord,
            lost: false,
            released: false,
            timer: undefined as NodeJS.Timeout | undefined,
        };

        const markLost = (): void => {
            if (state.lost || state.released) {
                return;
            }
            state.lost = true;
            if (state.timer) {
                clearInterval(state.timer);
                state.timer = undefined;
            }
            Log.error("[DiscordDiFSIndexLock]", "Index lock lost: another process owns the index now; fencing this process read-only");
            lease.onLost?.();
        };

        const verifyStillOwned = async (): Promise<boolean> => {
            if (state.released || state.lost) {
                return false;
            }
            try {
                const current = await this.host.readMetadataContent();
                const parsed = parseDiFSMetadataLock(current.content);
                if (!parsed || parsed.token !== state.record.token) {
                    markLost();
                    return false;
                }
                state.record = parsed;
                return true;
            } catch (err) {
                // A transient read failure must not fence a healthy owner; the write that
                // follows a verification will surface any real connectivity problem.
                Log.info("[DiscordDiFSIndexLock]", "Lock verification read failed, assuming still owned:", err instanceof Error ? err.message : String(err));
                return true;
            }
        };

        const lease: DiFSIndexLease = {
            mode: "write",
            ownerId: state.record.token,
            isLost: () => state.lost,
            verifyStillOwned,
            currentLockRecord: () => {
                if (state.released || state.lost) {
                    return undefined;
                }
                state.record = { ...state.record, heartbeatAt: new Date().toISOString() };
                return { ...state.record };
            },
            release: async () => {
                // Token cleanup, exactly once, and only ever our own token: re-read first and
                // touch the content solely when it still carries our token. If the lock was
                // taken over (or already released), another owner's line stays untouched.
                if (state.released) {
                    return;
                }
                state.released = true;
                if (state.timer) {
                    clearInterval(state.timer);
                    state.timer = undefined;
                }
                if (state.lost) {
                    return;
                }
                try {
                    const current = await this.host.readMetadataContent();
                    const parsed = parseDiFSMetadataLock(current.content);
                    if (parsed?.token === state.record.token) {
                        await this.host.editMetadataContent(withDiFSIndexLockLine(current.content, null));
                        Log.info("[DiscordDiFSIndexLock]", "Index lock released (token removed from the metadata message)");
                    }
                } catch (err) {
                    // Best effort: a failed release edit leaves a stale lock that the next
                    // writer takes over after the heartbeat timeout.
                    Log.error("[DiscordDiFSIndexLock]", "Failed to remove the index lock token on release", err);
                }
            },
        };

        const heartbeat = async (): Promise<void> => {
            if (state.released || state.lost) {
                return;
            }
            try {
                const current = await this.host.readMetadataContent();
                const parsed = parseDiFSMetadataLock(current.content);
                if (!parsed || parsed.token !== state.record.token) {
                    markLost();
                    return;
                }
                state.record = { ...parsed, heartbeatAt: new Date().toISOString() };
                await this.host.editMetadataContent(withDiFSIndexLockLine(current.content, state.record));
            } catch (err) {
                Log.info("[DiscordDiFSIndexLock]", "Index lock heartbeat failed, will retry:", err instanceof Error ? err.message : String(err));
            }
        };
        state.timer = setInterval(() => void heartbeat(), this.heartbeatMs);
        state.timer.unref?.();

        return lease;
    }
}
