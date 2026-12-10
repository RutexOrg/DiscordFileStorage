import { Writable } from "stream";
import BaseProvider from "../provider/BaseProvider.js";
import { IFile } from "../file/IFile.js";
import Log from "../Log.js";
import {
    IUploadHooks,
    IUploadSession,
    StagedUploadPhase,
    UploadAbortedError,
    isTerminalPhase,
} from "./types.js";

export interface IDirectUploadArgs {
    targetPath: string;
    declaredSize: number | null;
    file: IFile;
    hooks: IUploadHooks;
    /** A receiving upload that gets no data for this long is cancelled. 0 disables the timeout. */
    idleTimeoutMs: number;
    /** Translates an upload error into the error the client should see. */
    mapError?: (error: Error) => Error;
}

/**
 * Upload session that writes the request body straight into the provider.
 *
 * Used when the local staging folder is disabled, cannot be written to, or does not have enough free space
 * for the announced file size. It keeps the same state machine as `StagedUpload`, so conflicts (a newer
 * upload of the same path, DELETE/MOVE during the upload) and rollbacks work exactly the same way; the only
 * difference is that there is no local copy to resume from or to serve a GET from while the provider catches up.
 */
export default class DirectUpload implements IUploadSession {
    public readonly id: string;
    public targetPath: string;
    public readonly declaredSize: number | null;
    public readonly file: IFile;
    public phase: StagedUploadPhase = "receiving";
    public abortReason?: Error;
    public hooks: IUploadHooks;
    public readonly createdAt: number;
    public readonly settled: Promise<StagedUploadPhase>;
    /** There is no local copy: a GET waits for the provider commit instead of being served from disk. */
    public readonly hasLocalCopy = false;

    private target?: Writable;
    private writer?: Writable;
    private writePosition = 0;
    private finalSizeValue: number | null = null;
    private aborting = false;
    private idleTimer?: NodeJS.Timeout;
    private readonly idleTimeoutMs: number;
    private readonly mapError: (error: Error) => Error;
    private readonly sealWaiters: Array<() => void> = [];
    private readonly terminalListeners: Array<(session: IUploadSession, error?: Error) => void> = [];
    private settleResolve!: (phase: StagedUploadPhase) => void;

    constructor(args: IDirectUploadArgs, id: string) {
        this.id = id;
        this.targetPath = args.targetPath;
        this.declaredSize = args.declaredSize;
        this.file = args.file;
        this.hooks = args.hooks;
        this.idleTimeoutMs = args.idleTimeoutMs;
        this.mapError = args.mapError ?? ((error) => error);
        this.createdAt = Date.now();
        this.settled = new Promise((resolve) => {
            this.settleResolve = resolve;
        });
    }

    /* ----------------------------------------------------------------------------------------- */
    /* State                                                                                     */
    /* ----------------------------------------------------------------------------------------- */

    public get isTerminal(): boolean {
        return isTerminalPhase(this.phase);
    }

    public get sealed(): boolean {
        return this.finalSizeValue !== null;
    }

    public get finalSize(): number | null {
        return this.finalSizeValue;
    }

    public get committedBytes(): number {
        return this.writePosition;
    }

    /** Direct uploads are not encrypted here: the provider stream sees the same bytes the client sends. */
    public get receivedBytes(): number {
        return this.writePosition;
    }

    public get visibleSize(): number | null {
        if (this.finalSizeValue !== null) {
            return this.finalSizeValue;
        }
        if (this.phase === "receiving") {
            return this.declaredSize ?? this.writePosition;
        }
        return null;
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Provider                                                                                  */
    /* ----------------------------------------------------------------------------------------- */

    /** Opens the provider stream. Must be called before `createWriter()`. */
    public async open(provider: BaseProvider): Promise<void> {
        this.target = await provider.createWriteStream(this.file);
        this.target.once("finish", () => this.finish("committed"));
        this.target.once("error", (error) => {
            this.finish(this.isTerminal ? this.phase : "failed", error instanceof Error ? error : new Error(String(error)));
        });
    }

    /**
     * The stream the request body is piped into. It counts the bytes so the listing can report the final size
     * immediately, and forwards everything to the provider stream.
     */
    public createWriter(): Writable {
        if (this.writer) {
            throw new Error("Upload already has a writer: " + this.targetPath);
        }
        if (this.phase !== "receiving") {
            throw this.abortReason ?? new UploadAbortedError("Upload is not accepting data: " + this.targetPath);
        }
        const target = this.target;
        if (!target) {
            throw new Error("Provider stream is not open: " + this.targetPath);
        }

        const session = this;
        let targetError: Error | undefined;
        target.on("error", (error) => {
            targetError = error instanceof Error ? error : new Error(String(error));
        });

        const writer = new Writable({
            write: (chunk: Buffer, _encoding, callback) => {
                if (session.isTerminal) {
                    callback(session.abortReason ?? new UploadAbortedError("Upload is not accepting data: " + session.targetPath));
                    return;
                }
                if (targetError) {
                    callback(targetError);
                    return;
                }
                session.armIdleTimer();
                session.writePosition += chunk.length;
                try {
                    if (target.write(chunk)) {
                        callback();
                    } else {
                        // Wait for the provider to catch up, but do not wait for a drain that never comes when
                        // the provider fails: an error must fail the request instead of hanging it.
                        const onDrain = () => {
                            target.removeListener("error", onError);
                            callback(targetError);
                        };
                        const onError = (error: Error) => {
                            target.removeListener("drain", onDrain);
                            callback(targetError ?? error);
                        };
                        target.once("drain", onDrain);
                        target.once("error", onError);
                    }
                } catch (error) {
                    callback(error instanceof Error ? error : new Error(String(error)));
                }
            },
            final: (callback) => {
                session.markSealed();
                if (targetError) {
                    callback(targetError);
                    return;
                }
                const onFinish = () => {
                    target.removeListener("error", onError);
                    callback();
                };
                const onError = (error: Error) => {
                    target.removeListener("finish", onFinish);
                    callback(error);
                };
                target.once("finish", onFinish);
                target.once("error", onError);
                target.end();
            },
            destroy: (error, callback) => {
                target.destroy(error ?? undefined);
                callback(error);
            },
        });
        this.writer = writer;
        return writer;
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Transitions                                                                               */
    /* ----------------------------------------------------------------------------------------- */

    public abort(reason: Error = new UploadAbortedError("Upload aborted: " + this.targetPath)): boolean {
        if (this.isTerminal || this.aborting) {
            return false;
        }
        this.aborting = true;
        Log.info("[DirectUpload] Aborting upload of " + this.targetPath + " | " + reason.message);
        this.finish("aborted", reason);
        const writer = this.writer;
        if (writer && !writer.destroyed) {
            writer.destroy(this.mapError(reason));
        } else {
            this.target?.destroy(this.mapError(reason));
        }
        return true;
    }

    public finish(phase: StagedUploadPhase, error?: Error): void {
        if (this.isTerminal) {
            return;
        }
        this.phase = phase;
        this.abortReason = error;
        this.clearIdleTimer();
        if (phase === "committed" && this.finalSizeValue === null) {
            this.finalSizeValue = this.writePosition;
        }
        this.resolveSealWaiters();
        this.settleResolve(phase);
        if (phase !== "committed") {
            // Whatever reached the provider for an abandoned attempt must be deleted there, just like for a
            // staged upload whose flusher is stopped.
            this.discardChunks();
        }
        if (phase === "failed") {
            const writer = this.writer;
            if (writer && !writer.destroyed) {
                writer.destroy(this.mapError(error ?? new Error("Provider upload failed: " + this.targetPath)));
            }
        }
        for (const listener of this.terminalListeners) {
            try {
                listener(this, error);
            } catch (err) {
                Log.error("[DirectUpload] Terminal listener failed for " + this.targetPath, err);
            }
        }
    }

    public onTerminal(listener: (session: IUploadSession, error?: Error) => void): void {
        this.terminalListeners.push(listener);
    }

    public async waitUntilSealed(): Promise<boolean> {
        if (this.sealed) {
            return true;
        }
        if (this.isTerminal) {
            return false;
        }
        await new Promise<void>((resolve) => this.sealWaiters.push(resolve));
        return this.sealed;
    }

    private markSealed(): void {
        if (this.phase === "receiving") {
            this.phase = "sealed";
            this.finalSizeValue = this.writePosition;
            this.clearIdleTimer();
            this.resolveSealWaiters();
        }
    }

    /** Starts (or restarts) the no-data timer of a receiving upload. */
    public armIdleTimer(): void {
        if (this.idleTimeoutMs <= 0) {
            return;
        }
        this.clearIdleTimer();
        this.idleTimer = setTimeout(() => {
            this.idleTimer = undefined;
            this.abort(new UploadAbortedError("No data received for " + this.idleTimeoutMs + " ms: " + this.targetPath));
        }, this.idleTimeoutMs);
        this.idleTimer.unref();
    }

    private clearIdleTimer(): void {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
        }
    }

    /** Chunks uploaded so far belong to an abandoned attempt: give them back for deletion. */
    private discardChunks(): void {
        const chunks = this.file.chunks;
        this.file.chunks = [];
        if (chunks.length > 0) {
            this.hooks.onDiscardChunks(chunks);
        }
    }

    private resolveSealWaiters(): void {
        for (const resolve of this.sealWaiters.splice(0)) {
            resolve();
        }
    }

    public toDebugString(): string {
        return this.targetPath + " [" + this.phase + ", direct] committed=" + this.writePosition + " declared=" + (this.declaredSize ?? "?") + " id=" + this.id;
    }
}
