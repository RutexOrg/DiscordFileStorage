import type { DirectoryJSON } from "memfs/lib/volume.js";
import VolumeEx from "../file/VolumeEx.js";
import Log from "../Log.js";

/**
 * Owns the in-memory namespace tree (a {@link VolumeEx}) and its persistence lifecycle:
 * loading the tree image, debounced dirty marking and serialized saves. Serializing saves is
 * the point of this class — the previous implementation edited the metadata message from
 * whichever caller happened to run, so two overlapping saves could land out of order.
 *
 * The actual transport of the image (one Discord message, optional local drive copy) stays in
 * the host's `persist` implementation; the store only guarantees that saves run one at a time
 * and always snapshot the newest tree.
 */
export interface DiFSMetadataSaveOptions {
    /** Write only the local drive copy, skip the backing store. */
    driveOnly?: boolean;
    /** Also write the local drive copy alongside the backing store. */
    forceDrive?: boolean;
}

export interface DiFSMetadataHost {
    /** Writes one filesystem image to the backing store. Rejections are logged by the store's caller paths. */
    persist(json: DirectoryJSON, options: DiFSMetadataSaveOptions): Promise<void>;
    /** Debounce window for markDirty saves, in milliseconds. */
    debounceMs: number;
    /** Maximum time a dirty tree may go unsaved while mutations keep arriving. Default 10 minutes. */
    maxWaitMs?: number;
    /** First retry delay after a failed save, in milliseconds. Default 1s. */
    retryDelayMs?: number;
    /** True while the index is fenced read-only: dirty marking is a no-op and saves are refused. */
    isReadOnly(): boolean;
}

const DEFAULT_MAX_WAIT_MS = 10 * 60_000;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 30_000;

export default class DiFSMetadataStore {
    private volume: VolumeEx | undefined;
    private saveChain: Promise<void> = Promise.resolve();
    private debounceTimer?: NodeJS.Timeout;
    private readonly maxWaitMs: number;
    private readonly retryDelayMs: number;
    /** Monotonic counter of dirty markings; a save only clears the dirty state if it covered the latest one. */
    private generation = 0;
    /** Highest generation successfully written to the backing store (not merely to the local drive). */
    private savedGeneration = 0;
    private dirtySince?: number;
    private retryAttempt = 0;
    private autoSaveStopped = false;

    constructor(private readonly host: DiFSMetadataHost) {
        this.maxWaitMs = host.maxWaitMs ?? Math.max(host.debounceMs, DEFAULT_MAX_WAIT_MS);
        this.retryDelayMs = Math.max(1, host.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
    }

    /** Installs the loaded tree. Called once during boot (and by tests building trees directly). */
    public setVolume(volume: VolumeEx): void {
        this.volume = volume;
    }

    /** Installs a tree from its persisted JSON image. */
    public loadFromJSON(json: DirectoryJSON): VolumeEx {
        this.volume = VolumeEx.fromJSON(json);
        return this.volume;
    }

    /** The loaded tree. Throws when the index has not been loaded yet. */
    public getVolume(): VolumeEx {
        if (!this.volume) {
            throw new Error("DiFS metadata is not loaded yet");
        }
        return this.volume;
    }

    public isLoaded(): boolean {
        return this.volume !== undefined;
    }

    public toJSON(): DirectoryJSON {
        return this.getVolume().toJSON();
    }

    public snapshotJson(): string {
        return JSON.stringify(this.toJSON());
    }

    /** Number of files in the current image (the stats the metadata message reports). */
    public fileCount(): number {
        return Object.keys(this.toJSON()).length;
    }

    /**
     * Marks the tree dirty and schedules a debounced save, coalescing bursts of mutations into
     * one write. The timer is also bounded by `maxWaitMs` since the first unsaved change, so
     * continuous activity cannot starve persistence until shutdown. A failed save is logged and
     * retried with exponential backoff until it succeeds (or the index becomes read-only).
     */
    public markDirty(): void {
        if (this.host.isReadOnly()) {
            return;
        }
        this.generation++;
        if (this.dirtySince === undefined) {
            this.dirtySince = Date.now();
        }
        if (this.autoSaveStopped) {
            // Shutdown has stopped automatic saves, but the change still has to be visible to
            // the shutdown's own save decision (e.g. an upload committing during staging stop).
            return;
        }
        const elapsed = Date.now() - this.dirtySince;
        const delay = Math.max(0, Math.min(this.host.debounceMs, this.maxWaitMs - elapsed));
        this.scheduleTimer(delay);
    }

    /**
     * True while changes have not reached the backing store yet (timer pending, retry queued,
     * save in flight, or a mutation that arrived after the last successful snapshot).
     */
    public hasPendingSave(): boolean {
        return this.generation > this.savedGeneration;
    }

    public clearPendingSave(): void {
        // Shutdown calls clearPendingSave() before its own final saveNow(). Stop automatic
        // scheduling as well, so an in-flight auto-save that fails afterwards cannot queue a
        // retry after shutdown has already saved and released the lease.
        this.autoSaveStopped = true;
        this.clearTimer();
    }

    private clearTimer(): void {
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = undefined;
        }
    }

    private scheduleTimer(delayMs: number): void {
        this.clearTimer();
        this.debounceTimer = setTimeout(() => {
            this.debounceTimer = undefined;
            void this.flushDirty();
        }, Math.max(0, delayMs));
    }

    private resetDirty(): void {
        this.dirtySince = undefined;
        this.retryAttempt = 0;
    }

    private async flushDirty(): Promise<void> {
        if (this.autoSaveStopped) {
            return;
        }
        if (this.host.isReadOnly()) {
            this.resetDirty();
            return;
        }
        const generation = this.generation;
        try {
            Log.info("[DiFSMetadataStore] Auto-saving metadata (" + this.fileCount() + " files)");
            await this.saveNow();
            if (this.generation === generation) {
                this.resetDirty();
            } else {
                // A newer mutation arrived while this save ran; its own timer is already queued.
                this.retryAttempt = 0;
            }
        } catch (err) {
            if (this.autoSaveStopped) {
                Log.error("Saving the metadata failed during shutdown before the final save", err);
                return;
            }
            if (this.host.isReadOnly()) {
                this.resetDirty();
                Log.error("Saving the metadata failed after the index became read-only", err);
                return;
            }
            const delay = Math.min(this.retryDelayMs * 2 ** this.retryAttempt, MAX_RETRY_DELAY_MS);
            this.retryAttempt++;
            Log.error("Saving the metadata failed; retrying in " + delay + "ms", err);
            this.scheduleTimer(delay);
        }
    }

    /**
     * Saves the current image now, serialized after any save already in flight. The snapshot is
     * taken when this save actually runs, so a queued save can never write an older tree over a
     * newer one.
     */
    public saveNow(options: DiFSMetadataSaveOptions = {}): Promise<void> {
        const run = async (): Promise<void> => {
            if (this.host.isReadOnly()) {
                return;
            }
            const snapshotGeneration = this.generation;
            await this.host.persist(this.toJSON(), options);
            if (options.driveOnly) {
                // A drive-only copy is a local fallback, not a provider save.
                return;
            }
            if (snapshotGeneration > this.savedGeneration) {
                this.savedGeneration = snapshotGeneration;
            }
            if (this.generation === this.savedGeneration) {
                // This save covered the latest change: a debounce/retry timer it superseded has
                // nothing left to write.
                this.clearTimer();
                this.resetDirty();
            }
        };
        const result = this.saveChain.then(run, run);
        this.saveChain = result.catch(() => undefined);
        return result;
    }
}
