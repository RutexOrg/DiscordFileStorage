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
    /** True in read-only index mode: dirty marking is a no-op and saves are refused. */
    isReadOnly(): boolean;
}

export default class DiFSMetadataStore {
    private volume: VolumeEx | undefined;
    private saveChain: Promise<void> = Promise.resolve();
    private debounceTimer?: NodeJS.Timeout;

    constructor(private readonly host: DiFSMetadataHost) {}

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
     * one write. A failed save is logged and retried with the next dirty marking — never an
     * unhandled rejection.
     */
    public markDirty(): void {
        if (this.host.isReadOnly()) {
            return;
        }
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = undefined;
        }
        this.debounceTimer = setTimeout(() => {
            this.debounceTimer = undefined;
            this.saveNow().catch((err) => Log.error("Saving the metadata failed; will retry with the next change", err));
        }, this.host.debounceMs);
    }

    public clearPendingSave(): void {
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = undefined;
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
            await this.host.persist(this.toJSON(), options);
        };
        const result = this.saveChain.then(run, run);
        this.saveChain = result.catch(() => undefined);
        return result;
    }
}
