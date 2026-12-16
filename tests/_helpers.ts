import crypto from "crypto";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { Readable, Writable } from "stream";
import { test as bunTest } from "bun:test";

import BaseProvider from "../src/provider/BaseProvider.js";
import { IChunkInfo, IFile } from "../src/file/IFile.js";
import StagingArea from "../src/staging/StagingArea.js";
import { StagingOptions } from "../src/staging/types.js";
import { createFakeDiscordClient } from "../src/testing/FakeDiscordClient.js";
import { boot, bootWithClient, IBootParams } from "../bootloader.js";
import type DICloudApp from "../src/DICloudApp.js";
import type { FakeDiscord } from "../src/testing/FakeDiscord.js";

// Keep the test output readable: the server logs every request several times.
process.env["DICLOUD_LOG"] ??= "silent";

/* ----------------------------------------------------------------------------------------- */
/* Shared plumbing                                                                           */
/* ----------------------------------------------------------------------------------------- */

/**
 * `bun:test` with a per-test timeout. A test that waits for something that never happens fails with its
 * name instead of stalling the whole run. The timer also keeps the event loop alive while a test runs:
 * the staging timers are unref'd by design, which is fine next to a listening HTTP server but lets a bare
 * test process exit early.
 */
type TestFn = () => void | boolean | Promise<void | boolean>;

function withFilter(name: string, fn: TestFn): TestFn {
    // TEST_ONLY=<part of the name> runs just the matching tests.
    if (process.env["TEST_ONLY"] && !name.includes(process.env["TEST_ONLY"])) {
        return () => {};
    }
    return fn;
}

/** bun:test ignores a test function's return value at runtime, but its types only admit promise/void. */
function asBunTest(fn: TestFn): (done: (err?: unknown) => void) => Promise<unknown> {
    return fn as unknown as (done: (err?: unknown) => void) => Promise<unknown>;
}

export const test = Object.assign(
    (name: string, fn: TestFn, timeoutMs = 30_000) => bunTest(name, asBunTest(withFilter(name, fn)), timeoutMs),
    {
        only: (name: string, fn: TestFn, timeoutMs = 30_000) => bunTest.only(name, asBunTest(withFilter(name, fn)), timeoutMs),
        skip: (name: string, fn: TestFn, timeoutMs = 30_000) => bunTest.skip(name, asBunTest(withFilter(name, fn)), timeoutMs),
    },
);

export function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Deterministic pseudo random data: same seed, same bytes (no crypto overhead for big test files). */
export function makeData(size: number, seed = 1): Buffer {
    const buffer = Buffer.allocUnsafe(size);
    let state = (seed * 2654435761) >>> 0;
    for (let i = 0; i < size; i++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        buffer[i] = state >>> 24;
    }
    return buffer;
}

/** Every unhandled rejection / uncaught exception is recorded here; the last test of a suite asserts that both lists are empty. */
export const unhandledRejections: unknown[] = [];
process.on("unhandledRejection", (reason) => {
    unhandledRejections.push(reason);
    console.error("\n[TEST] UNHANDLED REJECTION:", reason);
});
export const uncaughtExceptions: unknown[] = [];
process.on("uncaughtException", (err) => {
    // Recorded and reported as a failure instead of killing the whole run before the results are printed.
    uncaughtExceptions.push(err);
    console.error("\n[TEST] UNCAUGHT EXCEPTION:", err);
});

export async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5000, label = "condition"): Promise<void> {
    const start = Date.now();
    while (!(await check())) {
        if (Date.now() - start > timeoutMs) {
            throw new Error("Timed out waiting for " + label);
        }
        await sleep(5);
    }
}

export function tempDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function listFiles(directory: string): string[] {
    return fs.existsSync(directory) ? fs.readdirSync(directory).sort() : [];
}

/** Awaits a rejection and checks its message. */
export async function expectRejection(promise: Promise<unknown>, matcher: RegExp, label = "promise"): Promise<Error> {
    try {
        await promise;
    } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (!matcher.test(error.message)) {
            throw new Error(label + ": rejected with an unexpected error: " + error.message);
        }
        return error;
    }
    throw new Error(label + ": expected the promise to reject, but it resolved");
}

/* ----------------------------------------------------------------------------------------- */
/* FakeProvider: provider used by the staging unit tests                                     */
/* ----------------------------------------------------------------------------------------- */

const FAKE_PROVIDER_CHUNK_SIZE = 1024 * 1024;

/**
 * In-memory `BaseProvider` with the same contract as the Discord one: the stream is created per attempt, the
 * `IFile` passed to it is filled with chunks, failures are reported through the stream. Delays and failures
 * are scripted by the test.
 */
export class FakeProvider extends BaseProvider {
    public readonly chunkSize: number;
    /** Every `IFile` handed to `createWriteStream`, one entry per attempt. */
    public readonly createCalls: Array<{ file: IFile; at: number }> = [];
    /** Chunks that reached the provider and were discarded by the owner afterwards (should be deleted). */
    public readonly discardedChunks: IChunkInfo[] = [];
    public readonly deletedChunkIds: string[] = [];
    /** Largest single write seen by the provider stream. */
    public maxWriteSize = 0;
    public createDelayMs = 0;
    public writeDelayMs = 0;
    /** Keep the uploaded bytes in memory (`contentsOf`). Off for the memory probe, so it measures the pipeline only. */
    public retainData = true;

    private readonly contents = new WeakMap<object, Buffer[]>();
    private readonly received = new WeakMap<object, number>();
    private readonly hashes = new WeakMap<object, string>();
    private readonly chunkData = new Map<string, Buffer>();
    private readonly createFailures: Error[] = [];
    private readonly writeFailures: Error[] = [];
    private createGate?: Promise<void>;
    private idCounter = 0;

    constructor(chunkSize = FAKE_PROVIDER_CHUNK_SIZE, providerId = "fake") {
        super({ password: "" }, providerId);
        this.chunkSize = chunkSize;
    }

    public failNextCreates(count: number, error: Error = new Error("FakeProvider: scripted create failure")): void {
        for (let i = 0; i < count; i++) {
            this.createFailures.push(error);
        }
    }

    public failNextWrites(count: number, error: Error = new Error("FakeProvider: scripted write failure")): void {
        for (let i = 0; i < count; i++) {
            this.writeFailures.push(error);
        }
    }

    /**
     * Makes every following `createWriteStream` call wait until the returned function is called, like a
     * provider that is slow to accept an upload. Delays and scripted failures apply after the wait.
     */
    public holdCreates(): () => void {
        let release!: () => void;
        this.createGate = new Promise<void>((resolve) => {
            release = resolve;
        });
        return release;
    }

    /** Everything the provider received for `file`, in order. */
    public contentsOf(file: object): Buffer {
        return Buffer.concat(this.contents.get(file) ?? []);
    }

    /** Bytes that reached the provider for `file` so far (completed chunks and the chunk being assembled). */
    public bytesOf(file: object): number {
        return this.received.get(file) ?? 0;
    }

    /** SHA-256 of everything the provider received for `file` in its last stream (once that stream finished). */
    public hashOf(file: object): string | undefined {
        return this.hashes.get(file);
    }

    public chunkDataOf(id: string): Buffer | undefined {
        return this.chunkData.get(id);
    }

    /* ----------------------------------------------------------------------------------------- */

    public async createRawReadStream(file: IFile): Promise<Readable> {
        const chunks = file.chunks.map((chunk) => {
            const data = this.chunkData.get(chunk.id);
            if (!data) {
                throw new Error("FakeProvider: chunk " + chunk.id + " is gone");
            }
            return data;
        });
        return Readable.from(chunks);
    }

    public async createRawWriteStream(file: IFile): Promise<Writable> {
        this.createCalls.push({ file, at: Date.now() });
        if (this.createGate) {
            await this.createGate;
        }
        if (this.createDelayMs > 0) {
            await sleep(this.createDelayMs);
        }
        const failure = this.createFailures.shift();
        if (failure) {
            throw failure;
        }

        const chunks: Buffer[] = [];
        this.contents.set(file, chunks);
        this.received.set(file, 0);
        const hasher = crypto.createHash("sha256");
        let pending: Buffer[] = [];
        let pendingSize = 0;

        const flush = () => {
            if (pendingSize === 0) {
                return;
            }
            const data = Buffer.concat(pending);
            const id = "fake-chunk-" + (++this.idCounter);
            if (this.retainData) {
                this.chunkData.set(id, data);
                chunks.push(data);
            }
            file.chunks.push({ id, size: data.length });
            pending = [];
            pendingSize = 0;
        };

        return new Writable({
            highWaterMark: this.chunkSize,
            write: async (chunk: Buffer, _encoding, callback) => {
                try {
                    const failure = this.writeFailures.shift();
                    if (failure) {
                        throw failure;
                    }
                    this.maxWriteSize = Math.max(this.maxWriteSize, chunk.length);
                    this.received.set(file, (this.received.get(file) ?? 0) + chunk.length);
                    hasher.update(chunk);
                    let offset = 0;
                    while (offset < chunk.length) {
                        const left = this.chunkSize - pendingSize;
                        const slice = chunk.subarray(offset, offset + left);
                        pending.push(slice);
                        pendingSize += slice.length;
                        offset += slice.length;
                        if (pendingSize >= this.chunkSize) {
                            flush();
                        }
                    }
                    if (this.writeDelayMs > 0) {
                        await sleep(this.writeDelayMs);
                    }
                    callback();
                } catch (err) {
                    callback(err instanceof Error ? err : new Error(String(err)));
                }
            },
            final: (callback) => {
                flush();
                file.size = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
                if (!this.retainData) {
                    file.size = this.received.get(file) ?? 0;
                }
                this.hashes.set(file, hasher.digest("hex"));
                callback();
            },
        });
    }

    public async processDeletionQueue(): Promise<void> {
        while (this.deletionQueue.length > 0) {
            this.deletedChunkIds.push(this.deletionQueue.shift()!.message);
        }
    }

    calculateProviderMaxSize(): number {
        return this.chunkSize;
    }

    calculateSavedFileSize(): number {
        return this.chunkSize;
    }
}

/** A stand-in for the virtual file system: the hooks publish or roll back exactly like WebdavFileSystem does. */
export class FakeVolume {
    public readonly files = new Map<string, IFile>();
    public readonly commits: string[] = [];
    public readonly rollbacks: string[] = [];

    public exists(filePath: string): boolean {
        return this.files.has(filePath);
    }

    public get(filePath: string): IFile | undefined {
        return this.files.get(filePath);
    }

    /** Like the real file system: an upload of a new path creates a placeholder that is removed on rollback. */
    public addPlaceholder(filePath: string): IFile {
        const placeholder: IFile = {
            name: path.parse(filePath).base,
            size: 0,
            chunks: [],
            created: new Date(),
            modified: new Date(),
            iv: new Uint8Array(0),
            salt: new Uint8Array(0),
            encrypted: false,
        };
        this.files.set(filePath, placeholder);
        return placeholder;
    }

    public hooksFor(provider: BaseProvider, entryCreatedByUpload: () => boolean) {
        return {
            onCommit: (session: { targetPath: string; file: IFile }) => {
                this.commits.push(session.targetPath);
                this.files.set(session.targetPath, session.file);
            },
            onRollback: (session: { targetPath: string }) => {
                this.rollbacks.push(session.targetPath);
                if (entryCreatedByUpload()) {
                    this.files.delete(session.targetPath);
                }
            },
            onDiscardChunks: (chunks: IChunkInfo[]) => {
                this.discarded.push(...chunks);
                provider.addToDeletionQueue(chunks.map((chunk) => ({ message: chunk.id })));
            },
        };
    }

    public readonly discarded: IChunkInfo[] = [];
}

/** A staging area in a fresh temporary folder with fast timings, plus a volume wired to it. */
export function makeArea(options: Partial<StagingOptions> = {}, provider: FakeProvider = new FakeProvider()) {
    const directory = tempDir("dicloud-staging-test-");
    const area = new StagingArea(
        {
            directory,
            // The temp folder of the test is the only candidate: a default disk fallback would win over a
            // RAM-backed temp directory and the test would stop looking at the folder it prepared.
            fallbackDirectories: [],
            flushRetryDelayMs: 10,
            readBlockSize: 256 * 1024,
            ...options,
        },
        provider,
    );
    const volume = new FakeVolume();
    return { area, provider, directory, volume };
}

export interface StartArgs {
    targetPath: string;
    declaredSize?: number | null;
    hooks: ReturnType<FakeVolume["hooksFor"]>;
    mapError?: (error: Error) => Error;
}

/** Starts an upload exactly as `_openWriteStream` does and returns the session and its disk writer. */
export async function startUpload(area: StagingArea, args: StartArgs) {
    const session = await area.startUpload({
        targetPath: args.targetPath,
        declaredSize: args.declaredSize === undefined ? null : args.declaredSize,
        file: {
            name: path.parse(args.targetPath).base,
            size: 0,
            chunks: [],
            created: new Date(),
            modified: new Date(),
            iv: new Uint8Array(0),
            salt: new Uint8Array(0),
            encrypted: false,
        },
        hooks: args.hooks,
        mapError: args.mapError,
    });
    const writer = session.createWriter();
    // webdav-server's Put command attaches an error listener right away (it maps the error to a status code).
    writer.on("error", () => undefined);
    return { session, writer };
}

/** Writes `data` to the disk writer in blocks of `blockSize`, optionally pausing between blocks. */
export async function writeToWriter(writer: Writable, data: Buffer, blockSize = 256 * 1024, delayMs = 0): Promise<void> {
    for (let offset = 0; offset < data.length; offset += blockSize) {
        await new Promise<void>((resolve, reject) => {
            writer.write(data.subarray(offset, offset + blockSize), (err) => (err ? reject(err) : resolve()));
        });
        if (delayMs > 0) {
            await sleep(delayMs);
        }
    }
}

export function endWriter(writer: Writable): Promise<void> {
    return new Promise((resolve, reject) => {
        writer.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
}

/**
 * Destroys the disk writer the way the request watcher does when the client goes away. The resulting
 * 'error' event is swallowed exactly as webdav-server's Put command swallows it (it only sets the status).
 */
export function destroyWriter(writer: Writable, reason: Error): void {
    writer.on("error", () => undefined);
    writer.destroy(reason);
}

/* ----------------------------------------------------------------------------------------- */
/* Whole application on top of the fake Discord                                             */
/* ----------------------------------------------------------------------------------------- */

export interface TestApp {
    app: DICloudApp;
    discord: FakeDiscord;
    baseUrl: string;
    stagingDirectory: string;
    snapshotDirectory: string;
}

export const DEFAULT_BOOT_PARAMS: Omit<IBootParams, "discordClient" | "stagingDirectory"> = {
    token: "fake-token",
    guildId: "000000000000000001",
    filesChannelName: "files",
    metaChannelName: "meta",
    webdavPort: 0,
    startWebdavServer: true,
    enableHttps: false,
    saveTimeout: 30,
    saveToDisk: false,
    // Boot/shutdown backups are opt-in per test (with its own folder below); they stay off by default
    // so the other suites keep writing to exactly the folders they assert on.
    snapshotEnabled: false,
    // Tests stage in their own temp folder; the default disk fallback must not replace it on hosts whose
    // temp directory lives on tmpfs.
    stagingFallbackDirectories: [],
};

/** Boots the real server (express + webdav-server + DICloudApp) against a fresh fake Discord. */
export async function startTestApp(
    overrides: Partial<IBootParams> = {},
    discordOptions: Parameters<typeof createFakeDiscordClient>[0] = {},
    stagingOverrides: Partial<StagingOptions> = {},
): Promise<TestApp> {
    const handle = createFakeDiscordClient(discordOptions);
    const stagingDirectory = tempDir("dicloud-app-test-");
    const snapshotDirectory = overrides.snapshotDirectory ?? tempDir("dicloud-snapshot-test-");
    const app = await bootWithClient(handle.client, {
        ...DEFAULT_BOOT_PARAMS,
        ...overrides,
        stagingEnabled: stagingOverrides.enabled ?? overrides.stagingEnabled,
        stagingDirectory: stagingOverrides.directory ?? stagingDirectory,
        stagingFallbackDirectories: stagingOverrides.fallbackDirectories ?? overrides.stagingFallbackDirectories ?? [],
        snapshotDirectory,
        // The index lock is claimed in the metadata message; tests do not wait out its settle window.
        indexLockSettleMs: overrides.indexLockSettleMs ?? 0,
        // Short retry delays: the tests should not wait seconds for what production tolerates.
        stagingFlushRetryDelayMs: stagingOverrides.flushRetryDelayMs ?? 20,
        uploadIdleTimeoutMs: stagingOverrides.idleTimeoutMs,
    });
    if (!app.getHttpPort()) {
        throw new Error("Test server did not start listening");
    }
    return { app, discord: handle.discord, baseUrl: "http://127.0.0.1:" + app.getHttpPort(), stagingDirectory, snapshotDirectory };
}

/**
 * Boots an app for one test and always shuts it down afterwards. DICloudApp is a singleton (the WebDAV layer
 * reaches it through `DICloudApp.instance`), so every test has to close its app before the next one boots.
 * The shutdown waits for uploads still being flushed to Discord, so the fake's gates are released first
 * unless the test wants to exercise exactly that (`releaseGates: false`). `folders` are created with MKCOL
 * before the test runs (a PUT needs its parent collection, as anywhere in WebDAV).
 */
export async function withApp<T>(
    fn: (handle: TestApp) => Promise<T>,
    overrides: Partial<IBootParams> = {},
    options: {
        discord?: Parameters<typeof createFakeDiscordClient>[0];
        releaseGates?: boolean;
        folders?: string[];
        staging?: Partial<StagingOptions>;
    } = {},
): Promise<T> {
    const handle = await startTestApp(overrides, options.discord ?? {}, options.staging ?? {});
    try {
        for (const folder of options.folders ?? []) {
            const response = await mkcol(handle.baseUrl, folder);
            if (response.status !== 201) {
                throw new Error("MKCOL " + folder + " answered " + response.status);
            }
        }
        return await fn(handle);
    } finally {
        if (options.releaseGates !== false) {
            await handle.discord.stop();
        }
        // Scripted failures left over from the test must not hit the metadata save of the shutdown.
        handle.discord.resetFaults();
        await handle.app.shutdown();
        // Also stops the fake's attachment server, otherwise the test process would never exit.
        await handle.discord.stop();
        fs.rmSync(handle.stagingDirectory, { recursive: true, force: true });
        fs.rmSync(handle.snapshotDirectory, { recursive: true, force: true });
    }
}

export interface HttpResponse {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
}

export function request(
    baseUrl: string,
    method: string,
    filePath: string,
    options: { body?: Buffer; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<HttpResponse> {
    return new Promise((resolve, reject) => {
        const req = http.request(baseUrl + filePath, {
            method,
            headers: {
                ...(options.body ? { "Content-Length": String(options.body.length) } : {}),
                ...options.headers,
            },
            timeout: options.timeoutMs ?? 20_000,
        }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("error", reject);
            res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.on("timeout", () => req.destroy(new Error("Test client timed out")));
        req.on("error", reject);
        if (options.body) {
            req.write(options.body);
        }
        req.end();
    });
}

/** PUT of a WebDAV path. */
export function put(baseUrl: string, filePath: string, body: Buffer, headers: Record<string, string> = {}): Promise<HttpResponse> {
    return request(baseUrl, "PUT", "/dav" + filePath, { body, headers });
}

/** GET of a WebDAV path. */
export function get(baseUrl: string, filePath: string, timeoutMs?: number): Promise<HttpResponse> {
    return request(baseUrl, "GET", "/dav" + filePath, { timeoutMs });
}

/** HEAD of a WebDAV path (webdav-server also answers it with the file size). */
export function head(baseUrl: string, filePath: string): Promise<HttpResponse> {
    return request(baseUrl, "HEAD", "/dav" + filePath);
}

export function del(baseUrl: string, filePath: string): Promise<HttpResponse> {
    return request(baseUrl, "DELETE", "/dav" + filePath);
}

export function mkcol(baseUrl: string, filePath: string): Promise<HttpResponse> {
    return request(baseUrl, "MKCOL", "/dav" + filePath);
}

/** MOVE of a WebDAV path; `overwrite` defaults to true, as most clients send it. */
export function move(baseUrl: string, from: string, to: string, overwrite = true): Promise<HttpResponse> {
    return request(baseUrl, "MOVE", "/dav" + from, { headers: { Destination: baseUrl + "/dav" + to, Overwrite: overwrite ? "T" : "F" } });
}

/**
 * PUTs slowly to an arbitrary URL path (not just /dav) and destroys the socket after `abortAfterBytes`
 * (or when `abortWhen` turns true). Resolves to "aborted" when the socket died before an answer arrived.
 * For panel/HTTP endpoint uploads; `putSlowly` below is the WebDAV-shaped twin.
 */
export function putSlowlyTo(
    baseUrl: string,
    urlPath: string,
    data: Buffer,
    options: {
        chunkSize?: number;
        delayMs?: number;
        abortAfterBytes?: number;
        abortWhen?: () => boolean;
        pauseAfterBytes?: number;
        pauseMs?: number;
        chunked?: boolean;
    } = {},
): Promise<HttpResponse | "aborted"> {
    return new Promise((resolve, reject) => {
        let aborted = false;
        let answered = false;
        const req = http.request(baseUrl + urlPath, {
            method: "PUT",
            headers: options.chunked ? {} : { "Content-Length": String(data.length) },
        }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
                answered = true;
                resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) });
            });
        });
        req.on("error", (err) => (aborted ? resolve("aborted") : reject(err)));
        (async () => {
            const chunkSize = options.chunkSize ?? 64 * 1024;
            for (let offset = 0; offset < data.length; offset += chunkSize) {
                if (answered) {
                    return;
                }
                const sent = Math.min(offset + chunkSize, data.length);
                req.write(data.subarray(offset, sent));
                const abortNow = (options.abortAfterBytes !== undefined && sent >= options.abortAfterBytes)
                    || options.abortWhen?.() === true;
                if (abortNow) {
                    aborted = true;
                    await sleep(20);
                    req.destroy();
                    return;
                }
                if (options.delayMs) {
                    await sleep(options.delayMs);
                }
                if (options.pauseAfterBytes !== undefined && sent === options.pauseAfterBytes && options.pauseMs) {
                    await sleep(options.pauseMs);
                }
            }
            req.end();
        })().catch(reject);
    });
}

/**
 * PUT that sends the body block by block with pauses, like a real client with a slow link. With
 * `abortAfterBytes` the socket is destroyed once that many bytes were sent (the user cancelled the upload);
 * with `abortWhen` once the predicate returns true (e.g. "the first chunk reached Discord"). In both cases
 * the promise resolves to "aborted".
 */
export function putSlowly(
    baseUrl: string,
    filePath: string,
    data: Buffer,
    options: {
        chunkSize?: number;
        delayMs?: number;
        abortAfterBytes?: number;
        abortWhen?: () => boolean;
        /** The client stalls for `pauseMs` once that many bytes were sent (a bad link). */
        pauseAfterBytes?: number;
        pauseMs?: number;
        /** Send the body without a Content-Length header (chunked transfer), like a client that did not size it. */
        chunked?: boolean;
    } = {},
): Promise<HttpResponse | "aborted"> {
    return new Promise((resolve, reject) => {
        let aborted = false;
        let answered = false;
        const req = http.request(baseUrl + "/dav" + filePath, {
            method: "PUT",
            headers: options.chunked ? {} : { "Content-Length": String(data.length) },
        }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
                answered = true;
                resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) });
            });
        });
        req.on("error", (err) => {
            if (aborted) {
                resolve("aborted");
            } else {
                reject(err);
            }
        });
        (async () => {
            const chunkSize = options.chunkSize ?? 64 * 1024;
            for (let offset = 0; offset < data.length; offset += chunkSize) {
                if (answered) {
                    return; // the server already rejected the upload (e.g. the file was deleted meanwhile)
                }
                const sent = Math.min(offset + chunkSize, data.length);
                req.write(data.subarray(offset, sent));
                const abortNow = (options.abortAfterBytes !== undefined && sent >= options.abortAfterBytes)
                    || options.abortWhen?.() === true;
                if (abortNow) {
                    aborted = true;
                    // Give the kernel a moment to hand the bytes to the server, as a real cancelled upload would.
                    await sleep(20);
                    req.destroy();
                    return;
                }
                if (options.delayMs) {
                    await sleep(options.delayMs);
                }
                if (options.pauseAfterBytes !== undefined && sent === options.pauseAfterBytes && options.pauseMs) {
                    await sleep(options.pauseMs);
                }
            }
            req.end();
        })().catch(reject);
    });
}

/** Drains the provider deletion queue (normally one entry per second by the app's tick). */
export async function flushDeletionQueue(app: DICloudApp): Promise<void> {
    const queue = app.getProvider().deletionQueue;
    while (queue.length > 0) {
        const before = queue.length;
        await app.getProvider().processDeletionQueue();
        if (queue.length === before) {
            // The provider paces its own deletions (1/sec for Discord); wait for its next slot.
            await sleep(1100);
        }
    }
}

/** Message ids currently stored in the fake files channel, newest first. */
export function filesChannelMessages(discord: FakeDiscord, channelName = "files"): string[] {
    const channel = discord.findChannelByName("000000000000000001", channelName);
    return channel ? discord.getMessages(channel.id).map((message) => message.id) : [];
}
