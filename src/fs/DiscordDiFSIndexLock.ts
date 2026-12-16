import { randomUUID } from "crypto";
import os from "os";
import { DiFSIndexLockedError, type DiFSIndexLease, type DiFSIndexLock, type DiFSIndexLockInfo, type DiFSIndexLockOptions } from "./DiFSIndexLock.js";
import {
    diFSMetadataLockStampMs,
    isDiFSMetadataLockFresh,
    isDiFSMetadataLockLocallyDead,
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
    /** Content-only heartbeat edit cadence. Default 5s (message edits are cheap; a short
     *  cadence is what bounds how fast a dead owner is detected). */
    heartbeatMs?: number;
    /** A lock whose heartbeat has not advanced for this long may be taken over. Default 15s,
     *  i.e. three missed heartbeats. Clamped to at least 3x the heartbeat cadence so a live
     *  owner between beats is never mistaken for a dead one. */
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

type ForeignLockVerdict =
    | { kind: "alive"; record: DiFSMetadataLockRecord }
    | { kind: "stale" | "gone"; record: DiFSMetadataLockRecord | undefined };

/**
 * Cross-host lease on one index, claimed inside the metadata message itself (see
 * DiFSMetadataLock): visible to every host the moment it fetches the message, no extra
 * messages, no shared filesystem. A graceful release removes only *our own* token line after
 * re-reading the message — if another host's token is there now, the content is left strictly
 * alone. A crashed owner is taken over once its heartbeat goes stale.
 *
 * Dead-owner detection is built around the heartbeat, not the refusal: a challenger that
 * finds a fresh foreign token *watches* it instead of failing on the spot. Heartbeats keep
 * landing (owner alive) → refuse within one heartbeat interval. Nothing advances for the
 * stale window (owner crashed/killed, network-wedged) → take over in the same boot attempt,
 * no manual retry. Two accelerators make the common cases instant: a graceful release
 * removes the line (claim immediately), and a same-host record whose pid is provably dead
 * is stale on sight regardless of its last heartbeat's age.
 */
export default class DiscordDiFSIndexLock implements DiFSIndexLock {
    private readonly heartbeatMs: number;
    private readonly staleMs: number;
    private readonly settleMs: number;
    private readonly claimAttempts: number;
    /** Watch-loop poll cadence: stale/15 bounds dead-detection overshoot to ~7% of the window. */
    private readonly pollMs: number;

    constructor(
        private readonly host: IDiscordDiFSIndexLockHost,
        options: DiscordDiFSIndexLockOptions = {},
    ) {
        this.heartbeatMs = options.heartbeatMs ?? 5_000;
        this.staleMs = Math.max(options.staleMs ?? 15_000, this.heartbeatMs * 3);
        this.settleMs = options.settleMs ?? 1500;
        this.claimAttempts = options.claimAttempts ?? 6;
        this.pollMs = Math.min(1000, Math.max(5, Math.floor(this.staleMs / 15)));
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
            if (parsed?.token === token) {
                return this.startLease(parsed);
            }

            let claimContent = current.content;
            if (parsed && isDiFSMetadataLockFresh(parsed, current.editedAt, Date.now(), this.staleMs)) {
                const verdict = await this.watchForeignLock(token, parsed, current.editedAt);
                if (verdict.kind === "alive") {
                    throw lockedError(verdict.record, info);
                }
                Log.info(
                    "[DiscordDiFSIndexLock]",
                    verdict.kind === "gone"
                        ? "Index lock released by its owner, claiming it"
                        : "Previous index lock owner stopped heartbeating (last heartbeat " +
                          (verdict.record?.heartbeatAt ?? "unknown") + "), taking over the index lock",
                );
                // Re-read so the claim edit builds on the newest content, not the snapshot
                // taken before the watch. A *different* fresh owner may have appeared
                // meanwhile — the next iteration watches it.
                const refreshed = await this.host.readMetadataContent();
                const refreshedParsed = parseDiFSMetadataLock(refreshed.content);
                if (refreshedParsed?.token === token) {
                    return this.startLease(refreshedParsed);
                }
                if (refreshedParsed && refreshedParsed.token !== parsed.token
                    && isDiFSMetadataLockFresh(refreshedParsed, refreshed.editedAt, Date.now(), this.staleMs)) {
                    continue;
                }
                claimContent = refreshed.content;
            }

            const record: DiFSMetadataLockRecord = {
                token,
                heartbeatAt: new Date().toISOString(),
                pid: process.pid,
                host: os.hostname(),
            };
            await this.host.editMetadataContent(withDiFSIndexLockLine(claimContent, record));

            if (this.settleMs > 0) {
                await sleep(this.settleMs);
            }
            // Verify by polling: one read can miss the claim (read-after-write lag) or catch the
            // brief moment before a competing claim lands. A surviving *alive* foreign token is
            // a definitive loss and refuses; a vanished/stale/non-advancing line retries the claim.
            const pollPauseMs = this.settleMs > 0 ? Math.max(100, Math.floor(this.settleMs / 2)) : 0;
            for (let poll = 0; poll < 3; poll++) {
                const verify = await this.host.readMetadataContent();
                const verified = parseDiFSMetadataLock(verify.content);
                if (verified?.token === token) {
                    return this.startLease(record);
                }
                if (verified && isDiFSMetadataLockFresh(verified, verify.editedAt, Date.now(), this.staleMs)) {
                    const verdict = await this.watchForeignLock(token, verified, verify.editedAt);
                    if (verdict.kind === "alive") {
                        throw lockedError(verdict.record, info);
                    }
                    lastObserved = verdict.kind === "gone"
                        ? "no lock line"
                        : "stale lock (heartbeat " + (verdict.record?.heartbeatAt ?? "unknown") + ")";
                    break;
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

    /**
     * Watches a foreign lock until it can be classified, polling the message instead of
     * deciding from a single snapshot:
     * - `alive`: the stamp (editedAt or heartbeatAt) advanced — the owner demonstrably
     *   heartbeats/saves, so refuse. This is the normal second-writer path and it resolves
     *   within one heartbeat interval of starting to watch.
     * - `stale`: nothing advanced for the whole stale window (bounded both by the stamp's
     *   own age and by wall-clock since the watch started, so a future-skewed heartbeat
     *   timestamp from a skewed owner clock cannot pin the lock forever).
     * - `gone`: the line vanished (graceful release) or became ours.
     * A same-host record with a provably dead pid is `stale` on sight. A token change
     * mid-watch restarts tracking on the new owner — its own heartbeat then decides.
     */
    private async watchForeignLock(
        ourToken: string,
        firstRecord: DiFSMetadataLockRecord,
        firstEditedAt: number | null,
    ): Promise<ForeignLockVerdict> {
        if (isDiFSMetadataLockLocallyDead(firstRecord, os.hostname())) {
            return { kind: "stale", record: firstRecord };
        }
        let tracked: DiFSMetadataLockRecord = firstRecord;
        let trackedStamp = diFSMetadataLockStampMs(firstRecord, firstEditedAt);
        let stampDeadline = Number.isFinite(trackedStamp) ? trackedStamp + this.staleMs : Number.POSITIVE_INFINITY;
        let noAdvanceDeadline = Date.now() + this.staleMs;

        for (;;) {
            const now = Date.now();
            if (now >= stampDeadline || now >= noAdvanceDeadline) {
                return { kind: "stale", record: tracked };
            }
            await sleep(this.pollMs);

            let current: { content: string; editedAt: number | null };
            try {
                current = await this.host.readMetadataContent();
            } catch {
                // Transient read failure: keep watching until a deadline expires; the claim
                // edit that follows a stale verdict surfaces a real connectivity problem.
                continue;
            }
            const parsed = parseDiFSMetadataLock(current.content);
            if (!parsed || parsed.token === ourToken) {
                return { kind: "gone", record: parsed };
            }
            if (parsed.token !== tracked.token) {
                if (isDiFSMetadataLockLocallyDead(parsed, os.hostname())) {
                    return { kind: "stale", record: parsed };
                }
                tracked = parsed;
                trackedStamp = diFSMetadataLockStampMs(parsed, current.editedAt);
                stampDeadline = Number.isFinite(trackedStamp) ? trackedStamp + this.staleMs : Number.POSITIVE_INFINITY;
                noAdvanceDeadline = Date.now() + this.staleMs;
                continue;
            }
            const stamp = diFSMetadataLockStampMs(parsed, current.editedAt);
            if (parsed.heartbeatAt !== tracked.heartbeatAt || stamp !== trackedStamp) {
                return { kind: "alive", record: parsed };
            }
        }
    }

    private startLease(initialRecord: DiFSMetadataLockRecord): DiFSIndexLease {
        const state = {
            record: initialRecord,
            lost: false,
            released: false,
            timer: undefined as NodeJS.Timeout | undefined,
            // Serializes every content edit this lease makes (heartbeat and release removal),
            // so the two can never interleave: a heartbeat already queued when release()
            // starts either completes before the removal edit lands, or runs after the
            // released flag is set and does nothing. Without this a heartbeat read taken
            // before the removal could edit afterwards and resurrect a fresh zombie lock
            // line owned by a process that is already gone.
            chain: Promise.resolve() as Promise<void>,
        };

        const enqueueEdit = (op: () => Promise<void>): Promise<void> => {
            const run = state.chain.then(op, op);
            state.chain = run.then(() => undefined, () => undefined);
            return run;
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
                // The released flag flips synchronously and queued heartbeats run through the
                // same edit chain, so no in-flight heartbeat can resurrect the removed line.
                if (state.released) {
                    return;
                }
                state.released = true;
                if (state.timer) {
                    clearInterval(state.timer);
                    state.timer = undefined;
                }
                await enqueueEdit(async () => {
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
                        // writer takes over once the heartbeat stops advancing.
                        Log.error("[DiscordDiFSIndexLock]", "Failed to remove the index lock token on release", err);
                    }
                }).catch(() => undefined);
            },
        };

        const heartbeat = (): Promise<void> => enqueueEdit(async () => {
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
                if (state.released || state.lost) {
                    return;
                }
                await this.host.editMetadataContent(withDiFSIndexLockLine(current.content, state.record));
            } catch (err) {
                Log.info("[DiscordDiFSIndexLock]", "Index lock heartbeat failed, will retry:", err instanceof Error ? err.message : String(err));
            }
        }).catch(() => undefined);
        state.timer = setInterval(() => void heartbeat(), this.heartbeatMs);
        state.timer.unref?.();

        return lease;
    }
}
