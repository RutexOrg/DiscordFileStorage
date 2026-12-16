/**
 * The index lock record that lives inside the metadata message itself.
 *
 * The record is one `di-lock:` line in the message *content* (not in the `discordfs.json`
 * attachment), so the persisted index format is untouched: older readers ignore the line and
 * snapshots/backups stay compatible. Any host loading the index sees the lock in the message
 * object it already fetched — no extra message, no extra download — and a refused boot does
 * not even need the attachment.
 */
export interface DiFSMetadataLockRecord {
    /** Random per-boot fencing token. Whoever's token is in the message owns the index. */
    token: string;
    /** Heartbeat timestamp; freshness fallback when the message's editedAt is unavailable. */
    heartbeatAt: string;
    /**
     * Owner pid/hostname, when recorded (records written before this field existed lack them).
     * Purely a same-host liveness fast path: a challenger on the recorded host whose pid is
     * provably dead can take over instantly instead of waiting out the stale window. Never
     * trusted cross-host (pid namespaces / differing hostnames make it meaningless there) and
     * never used as diagnostics in refusal messages.
     */
    pid?: number;
    host?: string;
}

const LOCK_LINE_PREFIX = "di-lock:";

/** Parses the lock line out of a metadata message's content, or undefined when absent/malformed. */
export function parseDiFSMetadataLock(content: string): DiFSMetadataLockRecord | undefined {
    for (const line of content.split("\n")) {
        if (!line.startsWith(LOCK_LINE_PREFIX)) {
            continue;
        }
        try {
            const parsed = JSON.parse(line.slice(LOCK_LINE_PREFIX.length).trim()) as Partial<DiFSMetadataLockRecord>;
            // Unknown extra fields from other record versions are ignored on read and dropped
            // on the next write; pid/host are kept (same-host liveness fast path, see above).
            if (typeof parsed.token === "string" && typeof parsed.heartbeatAt === "string") {
                const record: DiFSMetadataLockRecord = {
                    token: parsed.token,
                    heartbeatAt: parsed.heartbeatAt,
                };
                if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
                    record.pid = parsed.pid;
                }
                if (typeof parsed.host === "string" && parsed.host.length > 0) {
                    record.host = parsed.host;
                }
                return record;
            }
        } catch {
            return undefined;
        }
        return undefined;
    }
    return undefined;
}

export function formatDiFSIndexLockLine(record: DiFSMetadataLockRecord): string {
    return LOCK_LINE_PREFIX + " " + JSON.stringify(record);
}

/**
 * Returns `content` with the lock line inserted (right after the first line), replaced (same
 * place), or removed (record null). Every other line is preserved verbatim, which is what makes
 * content-only heartbeat/claim/release edits safe to interleave with index saves.
 */
export function withDiFSIndexLockLine(content: string, record: DiFSMetadataLockRecord | null): string {
    const lines = content.split("\n");
    const existing = lines.findIndex((line) => line.startsWith(LOCK_LINE_PREFIX));
    if (record) {
        const line = formatDiFSIndexLockLine(record);
        if (existing >= 0) {
            lines[existing] = line;
        } else {
            lines.splice(1, 0, line);
        }
    } else if (existing >= 0) {
        lines.splice(existing, 1);
    }
    return lines.join("\n");
}

/**
 * The effective last-beat instant of a lock: the message's server-side `editedAt` when
 * available (same clock for every host, immune to owner clock skew), else the record's own
 * heartbeat timestamp. NaN when neither parses.
 */
export function diFSMetadataLockStampMs(record: DiFSMetadataLockRecord, editedAtMs: number | null): number {
    return editedAtMs ?? Date.parse(record.heartbeatAt);
}

/**
 * Whether a lock should be considered held right now. Freshness is judged by the message's
 * server-side `editedAt` when available (same clock for every host), falling back to the
 * record's own heartbeat timestamp.
 */
export function isDiFSMetadataLockFresh(record: DiFSMetadataLockRecord, editedAtMs: number | null, nowMs: number, staleMs: number): boolean {
    const stamp = diFSMetadataLockStampMs(record, editedAtMs);
    if (!Number.isFinite(stamp)) {
        return false;
    }
    return nowMs - stamp <= staleMs;
}

/** Default same-host pid liveness probe: any signal-0 success (or EPERM) means the pid exists. */
export function defaultPidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
    }
}

/**
 * Whether the recorded owner is provably dead *on this host*: the record names this host and
 * a pid that no longer exists here. Only ever an acceleration of the stale takeover — cross
 * host (or for records without pid/host) it is always false and the heartbeat-staleness
 * verdict governs. A reused pid reads as alive, which merely falls back to that same
 * staleness path; it can never cause a wrongful takeover of a live same-host owner.
 */
export function isDiFSMetadataLockLocallyDead(
    record: DiFSMetadataLockRecord,
    currentHost: string,
    pidAlive: (pid: number) => boolean = defaultPidAlive,
): boolean {
    return record.host !== undefined
        && record.host === currentHost
        && typeof record.pid === "number"
        && Number.isInteger(record.pid)
        && record.pid > 0
        && record.pid !== process.pid
        && !pidAlive(record.pid);
}
