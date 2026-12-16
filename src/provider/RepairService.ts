import type { IFile } from "../file/IFile.js";
import type CompositeProvider from "./CompositeProvider.js";
import { heldBytes } from "./chunkModel.js";
import Log from "../Log.js";

/**
 * The subset of `DICloudApp` the repair worker needs, declared structurally (like the other
 * services) so this module does not import the app that owns it.
 */
export interface IRepairHost {
    getFs(): {
        pathExists(path: string): boolean;
        getFile(path: string): IFile;
        setFile(path: string, file: IFile): void;
    };
    getDiFS(): {
        listRecursiveFiles(path: string): Array<{ path: string; file: IFile }>;
        liveSession(path: string): unknown;
    };
    getProvider(): CompositeProvider;
    markForUpload(): void;
    isIndexReadOnly(): boolean;
}

export interface RepairStats {
    /** Copies still being repaired (a `copyRepair` entry exists). */
    pending: number;
    /** Copies given up after four failed attempts since this process started. */
    forgotten: number;
    /** Files with at least one pending or forgotten copy (pending only; forgotten entries are gone). */
    degradedFiles: number;
}

const MAX_REPAIR_ATTEMPTS = 4;
const MIN_SCAN_INTERVAL_MS = 5_000;

/**
 * Background NAS repair: for every file whose copy on some provider is missing (a `copyRepair`
 * entry written at upload time), uploads the missing ranges from a complete copy — a server-side
 * copy inside the provider layer. One failure increments the file's attempts; after four, the
 * entry is deleted and the file stays committed with fewer copies (the temporary state is gone,
 * exactly like a completed repair deletes it). A provider marked down (15 failures/hour) is
 * skipped until its background probe succeeds; its pending entries simply wait.
 */
export default class RepairService {
    private lastScanAt = 0;
    private scanning = false;
    private forgottenCount = 0;

    constructor(private readonly host: IRepairHost) {}

    public stats(): RepairStats {
        let pending = 0;
        let degradedFiles = 0;
        try {
            for (const { file } of this.host.getDiFS().listRecursiveFiles("/")) {
                const entries = Object.keys(file.copyRepair ?? {}).length;
                if (entries > 0) {
                    pending += entries;
                    degradedFiles++;
                }
            }
        } catch {
            // Index not loaded yet: report what we know (nothing).
        }
        return { pending, forgotten: this.forgottenCount, degradedFiles };
    }

    /** Runs one scan of due repairs. Cheap enough to call from the app tick; throttled internally. */
    public async processDue(now = Date.now()): Promise<void> {
        if (this.scanning || now - this.lastScanAt < MIN_SCAN_INTERVAL_MS) {
            return;
        }
        if (this.host.isIndexReadOnly()) {
            return;
        }
        this.scanning = true;
        this.lastScanAt = now;
        try {
            const provider = this.host.getProvider();
            let entries: Array<{ path: string; file: IFile }> = [];
            try {
                entries = this.host.getDiFS().listRecursiveFiles("/");
            } catch {
                return; // index not loaded yet
            }
            for (const { path, file } of entries) {
                if (!file.copyRepair) {
                    continue;
                }
                for (const providerId of Object.keys(file.copyRepair)) {
                    const due = file.copyRepair[providerId];
                    if (!due || due.nextRetryAt > now || provider.isProviderDown(providerId)) {
                        continue;
                    }
                    await this.repairOneCopy(path, providerId, now);
                }
            }
        } finally {
            this.scanning = false;
        }
    }

    private async repairOneCopy(filePath: string, providerId: string, now: number): Promise<void> {
        const provider = this.host.getProvider();
        const fs = this.host.getFs();
        if (!fs.pathExists(filePath) || this.host.getDiFS().liveSession(filePath)) {
            return; // gone, or being overwritten right now — a later scan will retry
        }
        const before = fs.getFile(filePath);
        const generation = JSON.stringify(before.chunks) + "|" + JSON.stringify(before.copyRepair ?? {});
        const candidate: IFile = structuredClone(before);
        const state = candidate.copyRepair?.[providerId];
        if (!state) {
            return;
        }

        const result = await provider.repairMissingCopy(candidate, providerId);

        // Publish only if the entry is still the generation we repaired from: a concurrent
        // overwrite/delete/move must not be clobbered by our stale clone.
        if (!fs.pathExists(filePath)) {
            return;
        }
        const current = fs.getFile(filePath);
        const currentGeneration = JSON.stringify(current.chunks) + "|" + JSON.stringify(current.copyRepair ?? {});
        if (currentGeneration !== generation) {
            Log.info("[RepairService] " + filePath + " changed while repairing its copy on " + providerId + "; discarding this repair");
            return;
        }

        if (result.complete) {
            if (candidate.copyRepair?.[providerId]) {
                delete candidate.copyRepair[providerId];
                if (Object.keys(candidate.copyRepair).length === 0) {
                    delete candidate.copyRepair;
                }
            }
            Log.info("[RepairService] Copy of " + filePath + " on " + providerId + " repaired");
        } else {
            state.attempts++;
            const errorText = result.error?.message ?? "unknown error";
            if (state.attempts >= MAX_REPAIR_ATTEMPTS) {
                delete candidate.copyRepair![providerId];
                if (Object.keys(candidate.copyRepair!).length === 0) {
                    delete candidate.copyRepair;
                }
                this.forgottenCount++;
                Log.error(
                    "[RepairService] Giving up on the copy of " + filePath + " on " + providerId +
                    " after " + state.attempts + " attempts (" + errorText + "); the file stays committed with its other copies",
                );
            } else {
                const entry = provider.entryFor(providerId);
                state.nextRetryAt = now + (entry?.failedUploadRetryTimeMs ?? 30_000);
                state.lastError = errorText;
                Log.warn(
                    "[RepairService] Repair of " + filePath + " on " + providerId + " failed (attempt " +
                    state.attempts + "/" + MAX_REPAIR_ATTEMPTS + "): " + errorText,
                );
            }
        }
        candidate.modified = before.modified;
        fs.setFile(filePath, candidate);
        this.host.markForUpload();
    }

    /** True when `file` has a complete copy on `providerId` (used by tests/diagnostics). */
    public hasCompleteCopy(file: IFile, providerId: string): boolean {
        const provider = this.host.getProvider();
        return file.chunks.every((chunk) => heldBytes(chunk, providerId, provider.defaultProviderId) >= chunk.size);
    }
}
