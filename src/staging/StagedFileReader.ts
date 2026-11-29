import { Readable } from "stream";
import StagedUpload from "./StagedUpload.js";
import { UploadAbortedError } from "./types.js";

/**
 * Reads a staged file while it is still being written: it streams `[0, committedBytes)` and then waits for
 * the writer to commit more bytes, until the upload is sealed (and the stream ends) or aborted (and the
 * stream fails). This is the "disk -> provider" half of the pipeline.
 *
 * Memory: one block of `blockSize` bytes at a time, plus whatever the consumer is buffering, regardless of
 * the file size. Backpressure comes for free: `push()` returning false stops reads until the consumer drains.
 */
export default class StagedFileReader extends Readable {
    private position = 0;
    private reading = false;
    private readAgain = false;

    constructor(
        private readonly session: StagedUpload,
        private readonly handle: import("fs").promises.FileHandle,
        private readonly blockSize: number,
    ) {
        super({ highWaterMark: blockSize, autoDestroy: true });
    }

    _read(): void {
        if (this.reading) {
            // Called while a block is still being read from disk: remember and loop once it is done.
            this.readAgain = true;
            return;
        }
        this.reading = true;
        this.readLoop()
            .catch((err) => this.destroy(err))
            .finally(() => {
                this.reading = false;
            });
    }

    private async readLoop(): Promise<void> {
        do {
            this.readAgain = false;

            if (this.position >= this.session.committedBytes) {
                if (this.session.isTerminal) {
                    throw this.session.abortReason ?? new UploadAbortedError("Upload ended before the file was complete: " + this.session.targetPath);
                }
                if (this.session.sealed) {
                    // `committedBytes` is final and we consumed all of it.
                    this.push(null);
                    return;
                }
                await this.session.waitForProgress();
                // The stream machinery will not call `_read()` again as long as nothing was pushed, so the
                // new bytes are read in this pass.
                this.readAgain = true;
                continue;
            }

            const length = Math.min(this.blockSize, this.session.committedBytes - this.position);
            const block = Buffer.allocUnsafe(length);
            const { bytesRead } = await this.handle.read(block, 0, length, this.position);
            if (this.destroyed) {
                // The upload ended while the block was being read: nothing is left to deliver.
                return;
            }
            if (bytesRead === 0) {
                throw new Error("Staged file is shorter than expected: " + this.session.filePath);
            }
            this.session.touch();
            this.position += bytesRead;
            this.push(block.subarray(0, bytesRead));
        } while (this.readAgain);
    }

    _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
        this.session.releaseReader(this.handle);
        this.handle.close().catch(() => undefined).then(() => callback(error));
    }
}
