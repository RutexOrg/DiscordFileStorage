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
    v: 1;
    /** Random per-boot fencing token. Whoever's token is in the message owns the index. */
    token: string;
    host: string;
    pid: number;
    startedAt: string;
    heartbeatAt: string;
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
            if (typeof parsed.token === "string" && typeof parsed.heartbeatAt === "string") {
                return {
                    v: 1,
                    token: parsed.token,
                    host: typeof parsed.host === "string" ? parsed.host : "",
                    pid: typeof parsed.pid === "number" ? parsed.pid : 0,
                    startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
                    heartbeatAt: parsed.heartbeatAt,
                };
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
 * Whether a lock should be considered held right now. Freshness is judged by the message's
 * server-side `editedAt` when available (same clock for every host), falling back to the
 * record's own heartbeat timestamp.
 */
export function isDiFSMetadataLockFresh(record: DiFSMetadataLockRecord, editedAtMs: number | null, nowMs: number, staleMs: number): boolean {
    const stamp = editedAtMs ?? Date.parse(record.heartbeatAt);
    if (!Number.isFinite(stamp)) {
        return false;
    }
    return nowMs - stamp <= staleMs;
}
