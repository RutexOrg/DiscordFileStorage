import fs from "fs";
import os from "os";
import path from "path";
import { randomUUID } from "crypto";
import Log from "../Log.js";

/** Backup copies of the filesystem image (`discordfs.json`): where they go and how many are kept. */
export interface SnapshotOptions {
    /** When false, no boot/shutdown backups are written. Default true. */
    enabled: boolean;
    /** Preferred backup folder; empty means "pick automatically" (see {@link SnapshotStore}). */
    directory: string;
    /** How many dated backups are kept; older ones are removed. Default 10. */
    keep: number;
}

export const DEFAULT_SNAPSHOT_OPTIONS: SnapshotOptions = {
    enabled: true,
    directory: "",
    keep: 10,
};

const RAM_FS_MAGIC = new Set([0x01021994, 0x858458f6]); // TMPFS_MAGIC, RAMFS_MAGIC (Linux statfs)

/**
 * Writes backup copies of the server filesystem image (the serialised `VolumeEx`, i.e. `discordfs.json`)
 * to the real filesystem: one dated file per boot and per shutdown, plus a `discordfs-latest.json` that
 * always holds the newest copy. Writing is best-effort — a backup that cannot be written never prevents
 * the server from booting or shutting down.
 *
 * Folder choice (when none is configured): backups must survive a reboot, so a disk-backed folder always
 * wins over a RAM-backed one (tmpfs `/tmp` vanishes with the machine). Candidates, in order:
 *
 *   1. `$XDG_DATA_HOME/dicloud/snapshots`, else `~/.local/share/dicloud/snapshots` (the XDG data home —
 *      always on the user's disk, no root needed);
 *   2. `~/dicloud/snapshots` (next to the other dicloud folders);
 *   3. `./dicloud-data/snapshots` in the working directory (handy in a container with a mounted volume);
 *   4. `<os.tmpdir()>/dicloud/snapshots` — last resort; survives a process restart but maybe not a reboot.
 *
 * Every candidate is probed by actually writing a test file, so a read-only home directory simply falls
 * through to the next candidate.
 */
export default class SnapshotStore {
    private readonly options: SnapshotOptions;
    private directory: string | undefined;
    private sequence = 0;

    constructor(options?: Partial<SnapshotOptions>) {
        this.options = { ...DEFAULT_SNAPSHOT_OPTIONS };
        if (options) for (const [key, value] of Object.entries(options)) if (value !== undefined) (this.options as any)[key] = value;
        if (!Number.isFinite(this.options.keep) || this.options.keep < 1) {
            this.options.keep = DEFAULT_SNAPSHOT_OPTIONS.keep;
        }
    }

    public getOptions(): SnapshotOptions {
        return this.options;
    }

    /** The folder backups go to, once {@link init} has picked one (undefined when backups are unusable). */
    public getDirectory(): string | undefined {
        return this.directory;
    }

    /** Probes the candidate folders and picks the backup folder. Never throws. */
    public async init(): Promise<void> {
        if (!this.options.enabled) {
            Log.info("[SnapshotStore] Filesystem image backups are disabled");
            return;
        }
        const configured = this.options.directory.trim();
        const candidates = configured
            ? [path.resolve(configured), ...this.defaultCandidates()]
            : this.defaultCandidates();
        // Candidates are independent folders: probe them concurrently (each probe writes its own
        // uniquely-named test file), keeping the candidate order for the choice below.
        const probed = (await Promise.all(candidates.map(async (directory) => {
            return (await this.probe(directory))
                ? { directory, ramBacked: await isRamBacked(directory) }
                : undefined;
        }))).filter((entry) => entry !== undefined);
        const chosen = configured && probed.some((p) => p.directory === path.resolve(configured))
            ? probed.find((p) => p.directory === path.resolve(configured))
            : probed.find((p) => !p.ramBacked) ?? probed[0];
        if (!chosen) {
            Log.error("[SnapshotStore] No writable folder for filesystem image backups; skipping backups");
            return;
        }
        this.directory = chosen.directory;
        if (chosen.ramBacked) {
            Log.warn("[SnapshotStore] Backup folder is on RAM-backed storage and will not survive a reboot: " + chosen.directory);
        }
        Log.info("[SnapshotStore] Backup folder: " + chosen.directory);
    }

    /**
     * Writes one backup of `contents` (the serialised filesystem image) labelled `boot` or `shutdown`,
     * refreshes `discordfs-latest.json`, and prunes older backups beyond the keep count. Returns the
     * dated file's path, or undefined when backups are disabled/unavailable. Never throws.
     */
    public backup(label: "boot" | "shutdown", contents: string): string | undefined {
        if (!this.options.enabled || !this.directory) {
            return undefined;
        }
        try {
            const stamp = new Date().toISOString().replace(/[:.]/g, "-") + "-" + String(++this.sequence).padStart(2, "0");
            const filePath = path.join(this.directory, label + "-" + stamp + "-" + randomUUID().slice(0, 8) + ".json");
            this.writeAtomic(filePath, contents);
            this.writeAtomic(path.join(this.directory, "discordfs-latest.json"), contents);
            this.prune();
            Log.info("[SnapshotStore] Filesystem image backup written: " + filePath);
            return filePath;
        } catch (err) {
            Log.error("[SnapshotStore] Failed to back up the filesystem image", err);
            return undefined;
        }
    }

    private defaultCandidates(): string[] {
        const xdgData = process.env["XDG_DATA_HOME"]?.trim();
        const home = os.homedir();
        return uniquePaths([
            xdgData ? path.join(xdgData, "dicloud", "snapshots") : path.join(home, ".local", "share", "dicloud", "snapshots"),
            path.join(home, "dicloud", "snapshots"),
            path.join(process.cwd(), "dicloud-data", "snapshots"),
            path.join(os.tmpdir(), "dicloud", "snapshots"),
        ]);
    }

    private async probe(directory: string): Promise<boolean> {
        try {
            await fs.promises.mkdir(directory, { recursive: true });
            const probeFile = path.join(directory, ".dicloud-write-test-" + process.pid + "-" + randomUUID());
            const handle = await fs.promises.open(probeFile, "w");
            try {
                await handle.write("ok");
            } finally {
                await handle.close();
                await fs.promises.rm(probeFile, { force: true });
            }
            return true;
        } catch {
            return false;
        }
    }

    /** Atomic write (temp file + rename in the same folder), so a crash never leaves a torn backup. */
    private writeAtomic(filePath: string, contents: string): void {
        const tmp = filePath + ".tmp-" + randomUUID();
        fs.writeFileSync(tmp, contents);
        fs.renameSync(tmp, filePath);
    }

    private prune(): void {
        if (!this.directory) {
            return;
        }
        // Oldest first by modification time (the label prefix would sort all boots before all shutdowns).
        const backups = fs.readdirSync(this.directory)
            .filter((name) => /^(boot|shutdown)-.*\.json$/.test(name))
            .map((name) => ({ name, mtimeMs: fs.statSync(path.join(this.directory!, name)).mtimeMs, seq: Number(/-(\d+)-[0-9a-f]{8}\.json$/.exec(name)?.[1] ?? 0) }))
            .sort((a, b) => a.mtimeMs - b.mtimeMs || a.seq - b.seq || a.name.localeCompare(b.name))
            .map((entry) => entry.name);
        for (const name of backups.slice(0, Math.max(0, backups.length - this.options.keep))) {
            try {
                fs.rmSync(path.join(this.directory, name), { force: true });
            } catch (err) {
                Log.error("[SnapshotStore] Failed to remove old backup " + name, err);
            }
        }
    }
}

function uniquePaths(paths: string[]): string[] {
    return [...new Set(paths.map((p) => path.resolve(p)))];
}

async function isRamBacked(directory: string): Promise<boolean> {
    if (process.platform !== "linux") {
        return false;
    }
    let current = path.resolve(directory);
    while (true) {
        try {
            const stats = await fs.promises.statfs(current);
            return RAM_FS_MAGIC.has(Number(stats.type));
        } catch {
            const parent = path.dirname(current);
            if (parent === current) {
                return false;
            }
            current = parent;
        }
    }
}
