import { Writable } from "stream";
// The promise flavour of pipeline: `stream.pipeline` without a callback throws instead of returning a promise.
import { pipeline } from "stream/promises";
import BaseProvider from "../provider/BaseProvider.js";
import Log from "../Log.js";
import StagedFileReader from "./StagedFileReader.js";
import StagedUpload from "./StagedUpload.js";
import { StagingOptions } from "./types.js";

/**
 * Pumps a staged file into the provider (`disk -> provider`) as soon as bytes land on disk, so the provider
 * upload overlaps with the client upload instead of starting after it.
 *
 * Failure handling: chunks that already reached the provider are handed back through `onDiscardChunks`
 * (they are deleted by the provider's deletion queue) and the flush is retried from byte 0 with a new
 * provider stream. When the retries are exhausted the session is marked `failed`; the owner rolls the file
 * system back and deletes the staged file.
 */
export default class UploadFlusher {
    private stopped = false;
    private current?: { reader: StagedFileReader; target: Writable };
    private wake?: () => void;
    public done: Promise<void> = Promise.resolve();

    constructor(
        private readonly session: StagedUpload,
        private readonly provider: BaseProvider,
        private readonly options: StagingOptions,
    ) {
    }

    /** Starts the flush in the background. Never throws; the outcome is published through the session. */
    public start(): void {
        this.done = this.run().catch((err) => {
            Log.error("[UploadFlusher] Unexpected error while flushing " + this.session.targetPath, err);
            this.session.finish("failed", err instanceof Error ? err : new Error(String(err)));
        });
    }

    /** Abandons the flush: destroys the active streams and prevents any further attempt or commit. */
    public stop(): void {
        this.stopped = true;
        this.wake?.();
        this.current?.reader.destroy();
        this.current?.target.destroy();
        this.current = undefined;
    }

    private async run(): Promise<void> {
        let attempt = 0;
        while (!this.stopped && !this.session.isTerminal) {
            try {
                await this.attempt();
                if (this.stopped || this.session.isTerminal) {
                    // An abort won the race: the chunks of this attempt are discarded by the owner's rollback.
                    this.discardChunks();
                    return;
                }
                Log.info("[UploadFlusher] Provider upload finished: " + this.session.targetPath);
                this.session.finish("committed");
                return;
            } catch (err) {
                // Stopped or aborted: whatever reached the provider during this attempt must be deleted as well.
                this.discardChunks();
                if (this.stopped || this.session.isTerminal) {
                    return;
                }
                const error = err instanceof Error ? err : new Error(String(err));
                attempt++;
                if (attempt > this.options.flushRetries) {
                    Log.error("[UploadFlusher] Provider upload failed for " + this.session.targetPath + " after " + attempt + " attempt(s)", error);
                    this.session.finish("failed", error);
                    return;
                }
                const delay = this.options.flushRetryDelayMs * 2 ** (attempt - 1);
                Log.info("[UploadFlusher] Provider upload attempt " + attempt + " for " + this.session.targetPath + " failed (" + error.message + "), retrying in " + delay + " ms");
                await this.sleep(delay);
            }
        }
    }

    /** One full pass over the staged file with a fresh provider stream. Never leaves streams behind. */
    private async attempt(): Promise<void> {
        let target: Writable | undefined;
        let reader: StagedFileReader | undefined;
        try {
            // The staged file already holds provider-ready bytes (encrypted when encryption is enabled), so
            // this is a pure read: no re-encryption, no second temporary copy on disk.
            target = await this.provider.createRawWriteStream(this.session.file);
            const handle = await this.session.openReader();
            reader = new StagedFileReader(this.session, handle, this.options.readBlockSize);
            this.current = { reader, target };
            await pipeline(reader, target);
        } catch (err) {
            // pipeline() already destroyed both streams in the normal error case; this covers a failure before
            // it was able to attach (a reader left to itself would wait forever, a target would hold resources).
            reader?.destroy();
            target?.destroy();
            throw err;
        } finally {
            if (this.current?.reader === reader) {
                this.current = undefined;
            }
        }
    }

    /** Chunks uploaded so far belong to an abandoned attempt: give them back for deletion and start clean. */
    private discardChunks(): void {
        const chunks = this.session.file.chunks;
        this.session.file.chunks = [];
        if (chunks.length > 0) {
            this.session.hooks?.onDiscardChunks(chunks);
        }
    }

    /**
     * Pause between two attempts. The timer keeps the process alive on purpose: a flush in progress is work
     * that must finish (or fail), unlike the housekeeping timers of the staging area.
     */
    private sleep(ms: number): Promise<void> {
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this.wake = undefined;
                resolve();
            }, ms);
            this.wake = () => {
                clearTimeout(timer);
                this.wake = undefined;
                resolve();
            };
        });
    }
}
