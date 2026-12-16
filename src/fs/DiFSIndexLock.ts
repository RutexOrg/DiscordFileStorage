import { createHash, randomUUID } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

/**
 * The single-writer lease on one filesystem index (one guild + metadata channel pair).
 *
 * Exactly one process may *write* an index. A second process that finds the lease held refuses
 * to boot — unless it was started with `--allow-read-index`, in which case it loads the index
 * read-only for inspection. This interface is the seam: the local-file implementation below
 * protects against accidental double boots on one host today; a future implementation can back
 * the same lease with a Discord-visible claim without changing callers.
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

interface IIndexLockRecord {
    pid: number;
    hostname: string;
    token: string;
    startedAt: string;
    heartbeatAt: string;
    mode: DiFSIndexLeaseMode;
}

function pidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
    }
}

/** Same-host lease backed by one JSON file per index in `directory`, created with `O_EXCL`. */
export class LocalDiFSIndexLock implements DiFSIndexLock {
    constructor(private readonly directory: string = path.join(os.tmpdir(), "dicloud", "index-locks")) {}

    public getLockDirectory(): string {
        return this.directory;
    }

    private lockFile(info: DiFSIndexLockInfo): string {
        const key = createHash("sha256").update(info.guildId + "\n" + info.metaChannelId).digest("hex").slice(0, 32);
        return path.join(this.directory, key + ".lock.json");
    }

    public async acquire(info: DiFSIndexLockInfo, options: DiFSIndexLockOptions): Promise<DiFSIndexLease> {
        if (options.allowReadIndex) {
            // Read leases are shared and own no file: any number of inspectors may coexist with
            // (or without) the writer. They simply never write.
            return {
                mode: "read",
                ownerId: "read-" + process.pid + "-" + randomUUID(),
                release: async () => undefined,
            };
        }

        await fs.promises.mkdir(this.directory, { recursive: true });
        const file = this.lockFile(info);
        const record: IIndexLockRecord = {
            pid: process.pid,
            hostname: os.hostname(),
            token: randomUUID(),
            startedAt: new Date().toISOString(),
            heartbeatAt: new Date().toISOString(),
            mode: "write",
        };

        const handle = await fs.promises.open(file, "wx").catch((err: NodeJS.ErrnoException) => {
            if (err.code !== "EEXIST") {
                throw err;
            }
            return undefined;
        });
        if (!handle) {
            const owner = await this.readRecord(file);
            if (owner && owner.hostname === os.hostname() && owner.pid === process.pid) {
                throw new DiFSIndexLockedError("This process already owns the index lock for guild " + info.guildId, owner.pid, owner.startedAt);
            }
            if (owner && owner.hostname === os.hostname() && pidAlive(owner.pid)) {
                throw new DiFSIndexLockedError(
                    "Filesystem index for guild " + info.guildId + " is owned by pid " + owner.pid + " (started " + owner.startedAt + "). " +
                    "Refusing to load it in a second writer; use --allow-read-index for a read-only inspection.",
                    owner.pid,
                    owner.startedAt,
                );
            }
            // Stale record from a dead process on this host (or unreadable): take over by rename.
            const tmp = file + "." + record.token + ".tmp";
            await fs.promises.writeFile(tmp, JSON.stringify(record));
            await fs.promises.rename(tmp, file);
        } else {
            try {
                await handle.writeFile(JSON.stringify(record));
            } finally {
                await handle.close();
            }
        }
        return this.lease(file, record);
    }

    private async readRecord(file: string): Promise<IIndexLockRecord | undefined> {
        try {
            return JSON.parse(await fs.promises.readFile(file, "utf8")) as IIndexLockRecord;
        } catch {
            return undefined;
        }
    }

    private lease(file: string, record: IIndexLockRecord): DiFSIndexLease {
        let released = false;
        const heartbeat = setInterval(() => {
            void (async () => {
                const current = await this.readRecord(file).catch(() => undefined);
                if (current && current.token === record.token) {
                    const tmp = file + "." + record.token + ".tmp";
                    await fs.promises.writeFile(tmp, JSON.stringify({ ...record, heartbeatAt: new Date().toISOString() })).catch(() => undefined);
                    await fs.promises.rename(tmp, file).catch(() => undefined);
                }
            })();
        }, 5000);
        heartbeat.unref?.();

        return {
            mode: "write",
            ownerId: record.token,
            release: async () => {
                if (released) {
                    return;
                }
                released = true;
                clearInterval(heartbeat);
                const current = await this.readRecord(file).catch(() => undefined);
                if (current && current.token === record.token) {
                    await fs.promises.rm(file, { force: true }).catch(() => undefined);
                }
            },
        };
    }
}
