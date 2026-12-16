import { Readable, Writable } from "stream";
import { pipeline } from "stream/promises";

import BaseProvider, {
    sliceByteRange,
    type IByteRange,
    type IStagedCipher,
} from "./BaseProvider.js";
import { createVFile, type IChunkInfo, type IFile } from "../file/IFile.js";
import {
    appendPiecesToChunk,
    assembleLogicalChunk,
    canonicalizeChunkLocators,
    chunkProviderId,
    evenPieceSizes,
    flattenFileChunks,
    hasCompleteCopy,
    heldBytes,
    locatorFor,
    nativeIdOfLocator,
    piecesForProvider,
    piecesOfChunk,
    providerOfLocator,
    type IPhysicalChunk,
} from "./chunkModel.js";
import Log from "../Log.js";

export type ProviderMode = "single" | "nas" | "parallel";

/** One real provider taking part in a composite group, with its own settings. */
export interface CompositeProviderEntryConfig {
    /** Must match `provider.providerId`; encoded as the `<id>:` prefix of stored chunk locators. */
    id: string;
    provider: BaseProvider;
    mode: ProviderMode;
    /** Stored-object capacity override; defaults to the provider's own maximum. */
    maxPartSize?: number;
    /** Uploads in flight to this provider at once. Default 1 (one window per provider). */
    uploadConcurrency?: number;
    /** Delay before a failed copy on this provider is retried by the repair worker. */
    failedUploadRetryTimeMs?: number;
}

export interface CompositeProviderOptions {
    /** Group id used as this composite's own providerId (its members keep their ids). */
    groupId?: string;
    /** Encryption record size for new files; defaults to the smallest member capacity. */
    encryptionRecordPlainSize?: number;
    /** Logical chunk size in NAS mode; defaults to the largest member capacity. */
    logicalChunkSize?: number;
}

export interface ProviderRuntimeState {
    id: string;
    mode: ProviderMode;
    /** Marked down after 15 failures within an hour without a success; uploads skip it meanwhile. */
    down: boolean;
    downSince?: number;
    failuresLastHour: number;
    maxPartSize: number;
    uploadConcurrency: number;
    deletionQueueLength: number;
    pinnedChunks: number;
}

interface RuntimeEntry {
    id: string;
    provider: BaseProvider;
    mode: ProviderMode;
    maxPartSize: number;
    uploadConcurrency: number;
    failedUploadRetryTimeMs: number;
    failures: number[];
    down: boolean;
    downSince?: number;
}

interface IGroupUploadResult {
    pieces: IPhysicalChunk[];
    error?: Error;
}

interface IGroupResult {
    size: number;
    perProvider: Map<string, IPhysicalChunk[]>;
    completeProviders: Set<string>;
}

const FAILURE_WINDOW_MS = 60 * 60 * 1000;
const DOWN_AFTER_FAILURES = 15;

/**
 * A {@link BaseProvider} composed of several real providers, in one of three modes:
 *
 *  - `single`: exactly one member; calls delegate unchanged (the historical behaviour).
 *  - `nas`: every logical chunk is uploaded to **every** member, each cutting it into pieces of
 *    its own capacity. A chunk is committed when at least one member holds it completely; missing
 *    copies are recorded (`IFile.copyRepair`) and re-uploaded later by the repair worker.
 *  - `parallel`: each logical chunk goes to one member sized to that member — the next free
 *    member (one in-flight upload per member by default) takes the next chunk, sliding-window
 *    style. A chunk whose member fails is re-dispatched to another member.
 *
 * Members never see the composite's file object for group uploads: they receive a shadow file per
 * piece, and the composite assembles the logical chunks in stored order. That keeps completion
 * order from corrupting chunk order, and keeps providers independent of `DICloudApp`.
 */
export default class CompositeProvider extends BaseProvider {
    public readonly mode: ProviderMode;
    private readonly entries: RuntimeEntry[];
    private readonly encryptionRecordPlainSize: number;
    private readonly logicalChunkSize: number;

    constructor(encryption: ConstructorParameters<typeof BaseProvider>[0], entries: CompositeProviderEntryConfig[], options: CompositeProviderOptions = {}) {
        super(encryption, options.groupId ?? "composite");
        if (entries.length === 0) {
            throw new Error("CompositeProvider needs at least one provider");
        }
        const modes = new Set(entries.map((entry) => entry.mode));
        if (modes.size !== 1) {
            throw new Error(
                "CompositeProvider: all providers must declare the same mode, got " +
                entries.map((entry) => entry.id + "=" + entry.mode).join(", "),
            );
        }
        this.mode = entries[0].mode;
        if (this.mode === "single" && entries.length !== 1) {
            throw new Error("CompositeProvider: single mode needs exactly one provider, got " + entries.length);
        }
        if (this.mode === "parallel" && entries.length < 2) {
            throw new Error("CompositeProvider: parallel mode needs at least two providers");
        }
        const seen = new Set<string>();
        this.entries = entries.map((entry) => {
            if (seen.has(entry.id)) {
                throw new Error("CompositeProvider: duplicate provider id " + entry.id);
            }
            seen.add(entry.id);
            if (!entry.id || entry.id.includes(":")) {
                // Stored chunk locators encode the provider as a "<providerId>:" prefix, so a
                // colon in the id itself would make the encoding ambiguous.
                throw new Error("CompositeProvider: provider id '" + entry.id + "' must be non-empty and contain no ':'");
            }
            if (entry.provider.providerId !== entry.id) {
                throw new Error(
                    "CompositeProvider: entry id " + entry.id + " does not match provider.providerId " +
                    entry.provider.providerId,
                );
            }
            return {
                id: entry.id,
                provider: entry.provider,
                mode: entry.mode,
                maxPartSize: entry.maxPartSize ?? entry.provider.calculateProviderMaxSize(),
                uploadConcurrency: Math.max(1, entry.uploadConcurrency ?? 1),
                failedUploadRetryTimeMs: entry.failedUploadRetryTimeMs ?? 30_000,
                failures: [],
                down: false,
            };
        });
        this.encryptionRecordPlainSize = options.encryptionRecordPlainSize
            ?? Math.min(...this.entries.map((entry) => entry.maxPartSize));
        this.logicalChunkSize = options.logicalChunkSize
            ?? Math.max(...this.entries.map((entry) => entry.maxPartSize));
    }

    /** Member ids in config order; the first is the default for legacy chunk references. */
    public get providerIds(): string[] {
        return this.entries.map((entry) => entry.id);
    }

    public override get defaultProviderId(): string {
        // Legacy chunk entries (written before providers had ids) were all stored by Discord, the
        // only provider that existed then — when Discord is a member, that is where they belong,
        // regardless of member order. Only a group that never had Discord defaults to its primary.
        return this.entries.some((entry) => entry.id === "discord") ? "discord" : this.entries[0].id;
    }

    public override calculateProviderMaxSize(): number {
        return Math.min(...this.entries.map((entry) => entry.maxPartSize));
    }

    public override calculateSavedFileSize(): number {
        return this.calculateProviderMaxSize() + 16;
    }

    protected override legacyEncryptionRecordPlainSize(file: IFile): number {
        const first = file.chunks[0];
        const ownerId = first ? chunkProviderId(first, this.defaultProviderId) : undefined;
        const owner = ownerId ? this.entries.find((entry) => entry.id === ownerId) : undefined;
        return owner?.provider.calculateProviderMaxSize() ?? this.encryptionRecordPlainSize;
    }

    public override createStagedCipher(file: IFile): IStagedCipher {
        if (file.encrypted && !file.encryptionRecordPlainSize) {
            file.encryptionRecordPlainSize = this.encryptionRecordPlainSize;
        }
        return super.createStagedCipher(file);
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Health                                                                                    */
    /* ----------------------------------------------------------------------------------------- */

    public entryFor(id: string): RuntimeEntry | undefined {
        return this.entries.find((entry) => entry.id === id);
    }

    public recordProviderFailure(id: string, error?: Error): void {
        const entry = this.entryFor(id);
        if (!entry) {
            return;
        }
        const now = Date.now();
        entry.failures = entry.failures.filter((at) => now - at < FAILURE_WINDOW_MS);
        entry.failures.push(now);
        if (!entry.down && entry.failures.length >= DOWN_AFTER_FAILURES) {
            entry.down = true;
            entry.downSince = now;
            Log.error(
                "[CompositeProvider] Provider " + id + " marked down after " + entry.failures.length +
                " failures within an hour (last error: " + (error?.message ?? "unknown") + "); uploads skip it until a background probe succeeds",
            );
        }
    }

    public recordProviderSuccess(id: string): void {
        const entry = this.entryFor(id);
        if (!entry) {
            return;
        }
        entry.failures = [];
        if (entry.down) {
            entry.down = false;
            entry.downSince = undefined;
            Log.info("[CompositeProvider] Provider " + id + " is reachable again; resuming uploads and repairs");
        }
    }

    public isProviderDown(id: string): boolean {
        return this.entryFor(id)?.down ?? false;
    }

    public getProviderStates(): ProviderRuntimeState[] {
        const now = Date.now();
        return this.entries.map((entry) => ({
            id: entry.id,
            mode: entry.mode,
            down: entry.down,
            downSince: entry.downSince,
            failuresLastHour: entry.failures.filter((at) => now - at < FAILURE_WINDOW_MS).length,
            maxPartSize: entry.maxPartSize,
            uploadConcurrency: entry.uploadConcurrency,
            deletionQueueLength: entry.provider.deletionQueue.length,
            pinnedChunks: entry.provider.pinnedChunkCount,
        }));
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Pins and deletion routing                                                                 */
    /* ----------------------------------------------------------------------------------------- */

    /**
     * The member holding a stored-form locator: the provider encoded in its `<providerId>:`
     * prefix, or the default provider for a bare locator. Members only ever receive the native
     * part after the prefix (see {@link nativeIdOfLocator}).
     */
    private entryForRef(ref: string): RuntimeEntry {
        return this.entryFor(providerOfLocator(ref, this.defaultProviderId)) ?? this.entries[0];
    }

    public override pinChunkMessages(ids: Iterable<string>): void {
        const byProvider = new Map<string, string[]>();
        for (const ref of ids) {
            const entry = this.entryForRef(ref);
            byProvider.set(entry.id, [...(byProvider.get(entry.id) ?? []), nativeIdOfLocator(ref)]);
        }
        for (const [id, memberIds] of byProvider) {
            this.entryFor(id)!.provider.pinChunkMessages(memberIds);
        }
    }

    public override unpinChunkMessages(ids: Iterable<string>): void {
        const byProvider = new Map<string, string[]>();
        for (const ref of ids) {
            const entry = this.entryForRef(ref);
            byProvider.set(entry.id, [...(byProvider.get(entry.id) ?? []), nativeIdOfLocator(ref)]);
        }
        for (const [id, memberIds] of byProvider) {
            this.entryFor(id)!.provider.unpinChunkMessages(memberIds);
        }
    }

    public override isChunkPinned(id: string): boolean {
        return this.entryForRef(id).provider.isChunkPinned(nativeIdOfLocator(id));
    }

    public override get pinnedChunkCount(): number {
        return this.entries.reduce((sum, entry) => sum + entry.provider.pinnedChunkCount, 0);
    }

    public override addToDeletionQueue(info: string[]): void {
        const byProvider = new Map<string, string[]>();
        for (const locator of info) {
            const target = this.entryForRef(locator);
            byProvider.set(target.id, [...(byProvider.get(target.id) ?? []), nativeIdOfLocator(locator)]);
        }
        for (const [id, entries] of byProvider) {
            this.entryFor(id)!.provider.addToDeletionQueue(entries);
        }
    }

    /** Stored-form locators across all members (member-native ids re-encoded with their prefix). */
    public override get deletionQueue(): string[] {
        return this.entries.flatMap((entry) =>
            entry.provider.deletionQueue.map((nativeId) => locatorFor(entry.id, nativeId, this.defaultProviderId)));
    }

    public override async processDeletionQueue(): Promise<void> {
        for (const entry of this.entries) {
            await entry.provider.processDeletionQueue();
        }
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Piece upload (one stored object on one member)                                            */
    /* ----------------------------------------------------------------------------------------- */

    /**
     * Uploads one piece of stored bytes to one member and returns the physical pieces it recorded.
     * Failures are reported, not thrown (the caller decides: skip this copy, re-dispatch, or fail),
     * and pieces that completed before the failure are still returned.
     */
    private async uploadPieceTo(
        entry: RuntimeEntry,
        bytes: Buffer,
        file: IFile,
        activeStreams?: Set<Writable>,
    ): Promise<IGroupUploadResult> {
        if (bytes.length === 0) {
            return { pieces: [] };
        }
        const shadow = createVFile(file.name, 0, file.encrypted, file.encryptionRecordPlainSize);
        let stream: Writable;
        try {
            stream = await entry.provider.createRawWriteStream(shadow);
        } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            this.recordProviderFailure(entry.id, error);
            return { pieces: [], error };
        }
        activeStreams?.add(stream);
        // The member recorded native ids on the shadow file; re-encode them in stored form
        // (prefixed with this member's id unless it is the group's default provider).
        const storedPieces = (): IPhysicalChunk[] =>
            flattenFileChunks(shadow, entry.id).map((piece) => ({
                id: locatorFor(entry.id, nativeIdOfLocator(piece.id), this.defaultProviderId),
                size: piece.size,
            }));
        try {
            await pipeline(Readable.from([bytes]), stream);
            this.recordProviderSuccess(entry.id);
            return { pieces: storedPieces() };
        } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            this.recordProviderFailure(entry.id, error);
            return { pieces: storedPieces(), error };
        } finally {
            activeStreams?.delete(stream);
        }
    }

    /** Uploads one logical chunk's bytes to one member, cut into that member's own piece sizes. */
    private async uploadChunkTo(
        entry: RuntimeEntry,
        bytes: Buffer,
        file: IFile,
        activeStreams?: Set<Writable>,
    ): Promise<IGroupUploadResult> {
        const pieceCount = Math.max(1, Math.ceil(bytes.length / entry.maxPartSize));
        const sizes = evenPieceSizes(bytes.length, pieceCount);
        const pieces: IPhysicalChunk[] = [];
        let offset = 0;
        for (const size of sizes) {
            const result = await this.uploadPieceTo(entry, bytes.subarray(offset, offset + size), file, activeStreams);
            pieces.push(...result.pieces);
            offset += size;
            if (result.error) {
                return { pieces, error: result.error };
            }
        }
        return { pieces };
    }

    /**
     * Uploads stored bytes to one member as pieces of its capacity (used by NAS repair, where the
     * source is a range of an already-committed file). Partial successes are returned with the error.
     */
    public async uploadStoredPieces(
        providerId: string,
        bytes: Buffer,
        file: IFile,
    ): Promise<IGroupUploadResult> {
        const entry = this.entryFor(providerId);
        if (!entry) {
            throw new Error("CompositeProvider: unknown provider " + providerId);
        }
        return this.uploadChunkTo(entry, bytes, file);
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Writes                                                                                    */
    /* ----------------------------------------------------------------------------------------- */

    public override async createRawWriteStream(file: IFile): Promise<Writable> {
        if (this.mode === "single") {
            return this.createSingleWriteStream(file);
        }
        return this.mode === "nas" ? this.createNasWriteStream(file) : this.createParallelWriteStream(file);
    }

    private async createSingleWriteStream(file: IFile): Promise<Writable> {
        const entry = this.entries[0];
        const stream = await entry.provider.createRawWriteStream(file);
        stream.once("finish", () => {
            canonicalizeChunkLocators(file.chunks, entry.id, this.defaultProviderId);
            this.recordProviderSuccess(entry.id);
        });
        stream.once("error", (err) => this.recordProviderFailure(entry.id, err instanceof Error ? err : new Error(String(err))));
        return stream;
    }

    private assembleResults(results: Array<IGroupResult | undefined>, file: IFile): void {
        const chunks: IChunkInfo[] = [];
        for (const result of results) {
            if (!result) {
                continue;
            }
            const assembled = assembleLogicalChunk(result.size, result.perProvider, this.providerIds, this.defaultProviderId);
            if (assembled) {
                chunks.push(assembled);
            }
        }
        file.chunks = chunks;
    }

    private createNasWriteStream(file: IFile): Writable {
        const groupSize = this.logicalChunkSize;
        const results: Array<IGroupResult | undefined> = [];
        const activeStreams = new Set<Writable>();
        let pending: Buffer[] = [];
        let pendingBytes = 0;
        let totalBytes = 0;
        let aborted = false;
        let chain: Promise<void> = Promise.resolve();
        const enqueue = (operation: () => Promise<void>): Promise<void> => {
            const result = chain.then(operation, operation);
            chain = result.catch(() => undefined);
            return result;
        };

        const take = (count: number): Buffer => {
            const parts: Buffer[] = [];
            let remaining = count;
            while (remaining > 0 && pending.length > 0) {
                const head = pending[0];
                if (head.length <= remaining) {
                    parts.push(head);
                    remaining -= head.length;
                    pendingBytes -= head.length;
                    pending.shift();
                } else {
                    parts.push(head.subarray(0, remaining));
                    pending[0] = head.subarray(remaining);
                    pendingBytes -= remaining;
                    remaining = 0;
                }
            }
            return Buffer.concat(parts);
        };

        const processGroup = async (bytes: Buffer): Promise<void> => {
            const perProvider = new Map<string, IPhysicalChunk[]>();
            const completeProviders = new Set<string>();
            const tasks = this.entries
                .filter((entry) => !entry.down)
                .map(async (entry) => {
                    const result = await this.uploadChunkTo(entry, bytes, file, activeStreams);
                    perProvider.set(entry.id, result.pieces);
                    if (!result.error && result.pieces.reduce((sum, piece) => sum + piece.size, 0) >= bytes.length) {
                        completeProviders.add(entry.id);
                    } else if (result.error) {
                        Log.warn(
                            "[CompositeProvider] NAS copy of " + file.name + " on " + entry.id +
                            " failed (" + result.error.message + "); continuing with the other copies, repair queued",
                        );
                    }
                });
            await Promise.all(tasks);
            results.push({ size: bytes.length, perProvider, completeProviders });
            if (completeProviders.size === 0) {
                this.assembleResults(results, file);
                throw new Error("NAS upload of " + file.name + ": no provider accepted chunk of " + bytes.length + " bytes");
            }
        };

        const writer = new Writable({
            write: (chunk: Buffer, _encoding, callback) => {
                enqueue(async () => {
                    if (aborted) {
                        throw new Error("Upload abandoned");
                    }
                    pending.push(Buffer.from(chunk));
                    pendingBytes += chunk.length;
                    totalBytes += chunk.length;
                    while (pendingBytes >= groupSize) {
                        await processGroup(take(groupSize));
                    }
                }).then(() => callback(), (err) => callback(err instanceof Error ? err : new Error(String(err))));
            },
            final: (callback) => {
                enqueue(async () => {
                    while (pendingBytes > 0) {
                        await processGroup(take(Math.min(groupSize, pendingBytes)));
                    }
                    // Record which copies are missing. Complete providers lose any repair entry;
                    // incomplete ones get (or keep) a pending one the repair worker will retry.
                    for (const entry of this.entries) {
                        const complete = results.every((result) => result?.completeProviders.has(entry.id));
                        if (complete) {
                            if (file.copyRepair?.[entry.id]) {
                                delete file.copyRepair[entry.id];
                            }
                        } else {
                            file.copyRepair = {
                                ...(file.copyRepair ?? {}),
                                [entry.id]: file.copyRepair?.[entry.id] ?? {
                                    attempts: 0,
                                    nextRetryAt: Date.now() + entry.failedUploadRetryTimeMs,
                                },
                            };
                        }
                    }
                    if (file.copyRepair && Object.keys(file.copyRepair).length === 0) {
                        delete file.copyRepair;
                    }
                    this.assembleResults(results, file);
                    file.size = totalBytes;
                }).then(() => callback(), (err) => callback(err instanceof Error ? err : new Error(String(err))));
            },
            destroy: (err, callback) => {
                aborted = true;
                for (const stream of activeStreams) {
                    stream.destroy(err ?? undefined);
                }
                enqueue(async () => {
                    this.assembleResults(results, file);
                    file.size = totalBytes;
                }).then(() => callback(err), () => callback(err));
            },
        });
        return writer;
    }

    private createParallelWriteStream(file: IFile): Writable {
        interface IGroupTask {
            seq: number;
            bytes: Buffer;
            attempted: Set<string>;
        }
        const results: Array<IGroupResult | undefined> = [];
        const activeStreams = new Set<Writable>();
        const busyByProvider = new Map<string, number>(this.entries.map((entry) => [entry.id, 0]));
        const pending: Buffer[] = [];
        let pendingBytes = 0;
        let totalBytes = 0;
        let ended = false;
        let aborted = false;
        let fatal: Error | undefined;
        let nextSeq = 0;
        let rotation = 0;
        const dispatchQueue: IGroupTask[] = [];
        const activeUploads = new Set<Promise<void>>();
        let waiters: Array<() => void> = [];
        let drainWaiters: Array<() => void> = [];

        const notify = () => {
            const pendingWaiters = waiters;
            waiters = [];
            for (const resolve of pendingWaiters) {
                resolve();
            }
            if (pendingBytes <= bufferCap()) {
                const drain = drainWaiters;
                drainWaiters = [];
                for (const resolve of drain) {
                    resolve();
                }
            }
        };
        const waitForChange = (): Promise<void> => new Promise((resolve) => waiters.push(resolve));
        const bufferCap = (): number =>
            Math.max(...this.entries.map((entry) => entry.maxPartSize)) * Math.max(1, this.entries.length) * 2;

        const take = (count: number): Buffer => {
            const parts: Buffer[] = [];
            let remaining = count;
            while (remaining > 0 && pending.length > 0) {
                const head = pending[0];
                if (head.length <= remaining) {
                    parts.push(head);
                    remaining -= head.length;
                    pendingBytes -= head.length;
                    pending.shift();
                } else {
                    parts.push(head.subarray(0, remaining));
                    pending[0] = head.subarray(remaining);
                    pendingBytes -= remaining;
                    remaining = 0;
                }
            }
            notify();
            return Buffer.concat(parts);
        };

        const findFreeEntry = (attempted?: Set<string>): RuntimeEntry | undefined => {
            for (let i = 0; i < this.entries.length; i++) {
                const entry = this.entries[(rotation + i) % this.entries.length];
                if (entry.down || attempted?.has(entry.id)) {
                    continue;
                }
                if ((busyByProvider.get(entry.id) ?? 0) < entry.uploadConcurrency) {
                    rotation = (rotation + i + 1) % this.entries.length;
                    return entry;
                }
            }
            return undefined;
        };

        const failFatal = (error: Error) => {
            if (fatal) {
                return;
            }
            fatal = error;
            aborted = true;
            for (const stream of activeStreams) {
                stream.destroy(error);
            }
            notify();
        };

        const startUpload = (task: IGroupTask, entry: RuntimeEntry) => {
            busyByProvider.set(entry.id, (busyByProvider.get(entry.id) ?? 0) + 1);
            const promise = (async () => {
                const result = await this.uploadChunkTo(entry, task.bytes, file, activeStreams);
                if (result.error || result.pieces.reduce((sum, piece) => sum + piece.size, 0) < task.bytes.length) {
                    // Abandoned pieces must not leak: queue them for deletion on the member that got them.
                    if (result.pieces.length > 0) {
                        entry.provider.addToDeletionQueue(
                            result.pieces.map((piece) => nativeIdOfLocator(piece.id)),
                        );
                    }
                    task.attempted.add(entry.id);
                    if (!aborted) {
                        if (this.entries.every((candidate) => candidate.down || task.attempted.has(candidate.id))) {
                            failFatal(result.error ?? new Error("Parallel upload of " + file.name + ": chunk " + task.seq + " failed on every provider"));
                        } else {
                            dispatchQueue.push(task);
                        }
                    }
                    return;
                }
                results[task.seq] = {
                    size: task.bytes.length,
                    perProvider: new Map([[entry.id, result.pieces]]),
                    completeProviders: new Set([entry.id]),
                };
            })()
                .catch((err) => {
                    failFatal(err instanceof Error ? err : new Error(String(err)));
                })
                .finally(() => {
                    busyByProvider.set(entry.id, Math.max(0, (busyByProvider.get(entry.id) ?? 1) - 1));
                    activeUploads.delete(promise);
                    notify();
                });
            activeUploads.add(promise);
        };

        const runPromise = (async () => {
            while (!aborted) {
                let progressed = true;
                while (progressed && !aborted) {
                    progressed = false;
                    for (const task of [...dispatchQueue]) {
                        const entry = findFreeEntry(task.attempted);
                        if (entry) {
                            dispatchQueue.splice(dispatchQueue.indexOf(task), 1);
                            startUpload(task, entry);
                            progressed = true;
                        }
                    }
                    if (dispatchQueue.length === 0 && pendingBytes > 0) {
                        const entry = findFreeEntry();
                        if (entry && (ended || pendingBytes >= entry.maxPartSize)) {
                            // Form the chunk sized for this provider and dispatch it to the same
                            // provider: a chunk's size is its destination's capacity by design.
                            // (Only re-dispatched chunks may exceed a smaller member's capacity;
                            // that member then simply cuts it into smaller pieces.)
                            const size = Math.min(entry.maxPartSize, pendingBytes);
                            startUpload({ seq: nextSeq++, bytes: take(size), attempted: new Set() }, entry);
                            progressed = true;
                        }
                    }
                }
                if (ended && dispatchQueue.length === 0 && pending.length === 0 && activeUploads.size === 0) {
                    break;
                }
                if (ended && dispatchQueue.length === 0 && activeUploads.size === 0 && pendingBytes > 0 && !findFreeEntry()) {
                    // Nobody can take the remaining bytes (every provider is marked down):
                    // fail loudly instead of waiting forever for a slot that cannot free up.
                    failFatal(new Error("Parallel upload of " + file.name + ": no provider is available (all marked down)"));
                    break;
                }
                await waitForChange();
            }
            await Promise.allSettled([...activeUploads]);
            if (fatal) {
                throw fatal;
            }
            if (aborted) {
                throw new Error("Upload abandoned");
            }
        })();
        // A destroy() without final() never awaits this promise; keep its rejection from going
        // unhandled in that path (final() still observes it through the original promise).
        runPromise.catch(() => undefined);

        const writer = new Writable({
            write: (chunk: Buffer, _encoding, callback) => {
                if (aborted) {
                    callback(fatal ?? new Error("Upload abandoned"));
                    return;
                }
                pending.push(Buffer.from(chunk));
                pendingBytes += chunk.length;
                totalBytes += chunk.length;
                notify();
                if (pendingBytes <= bufferCap()) {
                    callback();
                } else {
                    const check = () => {
                        if (aborted) {
                            callback(fatal ?? new Error("Upload abandoned"));
                        } else if (pendingBytes <= bufferCap()) {
                            callback();
                        } else {
                            drainWaiters.push(check);
                        }
                    };
                    drainWaiters.push(check);
                }
            },
            final: async (callback) => {
                ended = true;
                notify();
                try {
                    await runPromise;
                    this.assembleResults(results, file);
                    file.size = totalBytes;
                    callback();
                } catch (err) {
                    this.assembleResults(results, file);
                    file.size = totalBytes;
                    callback(err instanceof Error ? err : new Error(String(err)));
                }
            },
            destroy: (err, callback) => {
                aborted = true;
                for (const stream of activeStreams) {
                    stream.destroy(err ?? undefined);
                }
                notify();
                this.assembleResults(results, file);
                callback(err);
            },
        });
        return writer;
    }

    /* ----------------------------------------------------------------------------------------- */
    /* Reads                                                                                       */
    /* ----------------------------------------------------------------------------------------- */

    /** Member preference for serving one chunk: its top provider first, then config order. */
    private servingOrder(chunk: IChunkInfo): string[] {
        const top = chunkProviderId(chunk, this.defaultProviderId);
        return [top, ...this.providerIds.filter((id) => id !== top)];
    }

    /** Reads one whole logical chunk (stored bytes) from the first member that can serve it completely. */
    private async readLogicalChunkStored(
        chunk: IChunkInfo,
        preferredProviderId?: string,
    ): Promise<Buffer> {
        const order = preferredProviderId
            ? [preferredProviderId, ...this.servingOrder(chunk).filter((id) => id !== preferredProviderId)]
            : this.servingOrder(chunk);
        let lastError: Error | undefined;
        for (const providerId of order) {
            if (!hasCompleteCopy(chunk, providerId, this.defaultProviderId)) {
                continue;
            }
            const entry = this.entryFor(providerId);
            if (!entry) {
                continue;
            }
            const pieces = piecesForProvider(chunk, providerId, this.defaultProviderId);
            try {
                const pseudoFile: IFile = {
                    name: "chunk",
                    size: pieces.reduce((sum, piece) => sum + piece.size, 0),
                    chunks: pieces.map((piece) => ({ id: nativeIdOfLocator(piece.id), size: piece.size })),
                    created: new Date(),
                    modified: new Date(),
                    iv: new Uint8Array(0),
                    encrypted: false,
                };
                const stream = await entry.provider.createRawReadStream(pseudoFile);
                const parts: Buffer[] = [];
                for await (const part of stream) {
                    parts.push(Buffer.isBuffer(part) ? part : Buffer.from(part as Uint8Array));
                }
                const data = Buffer.concat(parts);
                if (data.length < chunk.size) {
                    throw new Error("provider " + providerId + " returned " + data.length + " of " + chunk.size + " stored bytes");
                }
                this.recordProviderSuccess(providerId);
                return data.subarray(0, chunk.size);
            } catch (err) {
                lastError = err instanceof Error ? err : new Error(String(err));
                this.recordProviderFailure(providerId, lastError);
                Log.warn("[CompositeProvider] Reading a chunk from " + providerId + " failed (" + lastError.message + "), trying the next copy");
            }
        }
        throw lastError ?? new Error("No enabled provider holds this chunk completely");
    }

    /** Stored bytes of a range of the file, assembled chunk by chunk from complete copies. */
    public async readStoredRange(
        file: IFile,
        range: { start: number; end: number },
        preferredProviderId?: string,
    ): Promise<Buffer> {
        const parts: Buffer[] = [];
        let offset = 0;
        for (const chunk of file.chunks) {
            const chunkStart = offset;
            const chunkEnd = offset + chunk.size - 1;
            offset += chunk.size;
            if (chunk.size === 0 || chunkEnd < range.start || chunkStart > range.end) {
                continue;
            }
            const data = await this.readLogicalChunkStored(chunk, preferredProviderId);
            const from = Math.max(0, range.start - chunkStart);
            const to = Math.min(chunk.size - 1, range.end - chunkStart);
            parts.push(data.subarray(from, to + 1));
        }
        return Buffer.concat(parts);
    }

    public override async createRawReadStream(file: IFile, range?: IByteRange): Promise<Readable> {
        if (this.mode === "single" && !(file.chunks[0]?.subChunks?.length || file.chunks.some((chunk) => chunkProviderId(chunk, this.defaultProviderId) !== this.entries[0].id))) {
            // Delegate unchanged apart from the locator form: the member addresses pieces by
            // their native ids, so strip any "<providerId>:" prefix before handing the file over.
            const nativeFile: IFile = {
                ...file,
                chunks: file.chunks.map((chunk) => ({ id: nativeIdOfLocator(chunk.id), size: chunk.size })),
            };
            return this.entries[0].provider.createRawReadStream(nativeFile, range);
        }
        const self = this;
        async function* generate(): AsyncGenerator<Buffer> {
            let offset = 0;
            for (const chunk of file.chunks) {
                const chunkStart = offset;
                offset += chunk.size;
                if (chunk.size === 0) {
                    continue;
                }
                if (range && (offset - 1 < range.start || chunkStart > range.end)) {
                    continue;
                }
                const data = await self.readLogicalChunkStored(chunk);
                if (!range) {
                    yield data;
                } else {
                    const from = Math.max(0, range.start - chunkStart);
                    const to = Math.min(chunk.size - 1, range.end - chunkStart);
                    yield data.subarray(from, to + 1);
                }
            }
        }
        return Readable.from(generate(), { objectMode: false });
    }

    /* ----------------------------------------------------------------------------------------- */
    /* NAS repair                                                                                  */
    /* ----------------------------------------------------------------------------------------- */

    /**
     * Uploads the missing ranges of a file's copy on `providerId` from whichever members hold the
     * chunks completely, and appends the new pieces to the (cloned) file passed in. The caller owns
     * publishing the clone (generation check + tree write + dirty marking). On failure the pieces
     * uploaded so far stay appended, so partial progress is never orphaned.
     */
    public async repairMissingCopy(file: IFile, providerId: string): Promise<{ complete: boolean; error?: Error }> {
        const entry = this.entryFor(providerId);
        if (!entry) {
            throw new Error("CompositeProvider: unknown provider " + providerId);
        }
        let offset = 0;
        for (const chunk of file.chunks) {
            const held = heldBytes(chunk, providerId, this.defaultProviderId);
            const chunkStart = offset;
            offset += chunk.size;
            if (held >= chunk.size) {
                continue;
            }
            let bytes: Buffer;
            try {
                bytes = await this.readStoredRange(file, {
                    start: chunkStart + held,
                    end: chunkStart + chunk.size - 1,
                });
            } catch (err) {
                return { complete: false, error: err instanceof Error ? err : new Error(String(err)) };
            }
            const uploaded = await this.uploadStoredPieces(providerId, bytes, file);
            appendPiecesToChunk(chunk, uploaded.pieces);
            if (uploaded.error) {
                return { complete: false, error: uploaded.error };
            }
        }
        if (file.chunks.every((chunk) => hasCompleteCopy(chunk, providerId, this.defaultProviderId))) {
            if (file.copyRepair?.[providerId]) {
                delete file.copyRepair[providerId];
                if (Object.keys(file.copyRepair).length === 0) {
                    delete file.copyRepair;
                }
            }
            return { complete: true };
        }
        return { complete: false, error: new Error("repair did not complete the copy on " + providerId) };
    }

    /** Provider ids that currently hold any piece of this file (for statistics and audits). */
    public providerIdsHolding(file: IFile): string[] {
        const ids = new Set<string>();
        for (const piece of flattenFileChunks(file, this.defaultProviderId)) {
            ids.add(providerOfLocator(piece.id, this.defaultProviderId));
        }
        return [...ids];
    }

    /** True when a logical chunk is held completely by at least one member (used by audits/tests). */
    public chunkRecoverable(chunk: IChunkInfo): boolean {
        return this.entries.some((entry) => hasCompleteCopy(chunk, entry.id, this.defaultProviderId));
    }
}
