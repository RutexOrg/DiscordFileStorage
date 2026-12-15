import { spawn, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { assert } from "./assert";
import {
    del,
    filesChannelMessages,
    flushDeletionQueue,
    head,
    listFiles,
    makeData,
    mkcol,
    move,
    put,
    putSlowly,
    putSlowlyTo,
    request,
    test,
    uncaughtExceptions,
    unhandledRejections,
    waitFor,
    withApp,
    type TestApp,
} from "./_helpers.js";
import { MAX_CHUNK_SIZE } from "../src/provider/DiscordFileProvider.js";

let rcloneAvailable: boolean | undefined;

/**
 * Whether a real `rclone` binary is on PATH. The integration test below returns `false` (and passes)
 * when it is not, so the suite stays green on machines without rclone instead of failing.
 */
function hasRclone(): boolean {
    rcloneAvailable ??= (() => {
        try {
            const result = spawnSync("rclone", ["version"], { encoding: "utf8", timeout: 10_000 });
            return result.status === 0 && (result.stdout ?? "").includes("rclone v");
        } catch {
            return false;
        }
    })();
    return rcloneAvailable;
}

interface RcloneResult {
    code: number;
    out: string;
    err: string;
}

/** Runs rclone with an isolated (nonexistent) config file, so the developer's own remotes cannot interfere. */
function runRclone(args: string[]): Promise<RcloneResult> {
    return new Promise((resolve, reject) => {
        const child = spawn("rclone", args, {
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, RCLONE_CONFIG: path.join(os.tmpdir(), "dicloud-rclone-test-nonexistent.conf") },
        });
        let out = "";
        let err = "";
        const killer = setTimeout(() => child.kill("SIGKILL"), 30_000);
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        child.on("error", (e) => {
            clearTimeout(killer);
            reject(e);
        });
        child.on("close", (code) => {
            clearTimeout(killer);
            resolve({ code: code ?? -1, out, err });
        });
    });
}

function expectRcloneOk(label: string, result: RcloneResult): RcloneResult {
    assert.is(result.code, 0, label + " failed: " + (result.err || result.out).slice(0, 400));
    return result;
}

/** True (and logs why) when rclone is unavailable, so a test can `return false` instead of failing. */
function rcloneMissing(label: string): boolean {
    if (hasRclone()) {
        return false;
    }
    console.log("[rclone.spec] rclone is not installed, skipping: " + label);
    return true;
}

/** The staged file must disappear once Discord has the data. */
async function expectStagingEmpty(t: TestApp): Promise<void> {
    await waitFor(() => listFiles(t.stagingDirectory).length === 0, 10_000, "staging directory to become empty");
}

/** Creates a tracked temp destination directory (removed by the caller's `finally`). */
function tempDest(prefix: string, into: string[]): string {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    into.push(dest);
    return dest;
}

test("hasRclone reports a boolean (false when rclone is not installed)", () => {
    assert.equal(typeof hasRclone(), "boolean");
});

test("the real rclone http backend reads the endpoint (lsd/ls/cat/size/copy, mount, root, connection string)", async () => {
    if (!hasRclone()) {
        // No rclone on this machine: report false instead of failing the suite.
        console.log("[rclone.spec] rclone is not installed, skipping the rclone integration test");
        return false;
    }

    const destinations: string[] = [];
    try {
        await withApp(async (t) => {
            const text = Buffer.from("hello rclone world\n".repeat(100));
            const bin = makeData(300 * 1024, 51);
            const special = Buffer.from("special name");
            const marker = Buffer.from("x");
            const seeded: Array<[string, Buffer]> = [
                ["/http/notes/readme.txt", text],
                ["/http/notes/blob.bin", bin],
                ["/http/notes/a%20b%25c.txt", special],
                ["/http/notes/sub/inner.txt", Buffer.from("inner")],
            ];
            for (const [p, body] of seeded) {
                assert.is((await request(t.baseUrl, "PUT", p, { body })).status, 201, "seed PUT " + p);
            }
            assert.is((await request(t.baseUrl, "PUT", "/http/marker.txt", { body: marker })).status, 201);
            await waitFor(() => listFiles(t.stagingDirectory).length === 0, 10_000, "seeded uploads to flush to Discord");

            const mount = ["--http-url", t.baseUrl + "/http/"];
            const mountNoSlash = ["--http-url", t.baseUrl + "/http"];
            const root = ["--http-url", t.baseUrl + "/"];

            // Directory discovery, both URL spellings of the configured endpoint.
            let r = expectRcloneOk("lsd mount/", await runRclone(["lsd", ...mount, ":http:"]));
            assert.ok(r.out.includes("notes"), "lsd lists the notes folder: " + r.out);
            r = expectRcloneOk("lsd mount (no trailing slash)", await runRclone(["lsd", ...mountNoSlash, ":http:"]));
            assert.ok(r.out.includes("notes"), "lsd without trailing slash on the URL: " + r.out);

            // File listing: sizes come from HEAD, names (incl. spaces/% ) round-trip through the listing.
            r = expectRcloneOk("ls mount subdir", await runRclone(["ls", ...mount, ":http:notes"]));
            assert.ok(r.out.includes("readme.txt"), "ls shows readme.txt: " + r.out);
            assert.ok(r.out.includes("blob.bin"), "ls shows blob.bin: " + r.out);
            assert.ok(r.out.includes("a b%c.txt"), "ls shows the special name: " + r.out);
            assert.ok(r.out.includes(String(text.length)), "ls shows the exact byte size: " + r.out);

            // Metadata of a single file comes from its HEAD answer.
            r = expectRcloneOk("lsjson single file", await runRclone(["lsjson", "--no-traverse", ...mount, ":http:notes/readme.txt"]));
            const info = JSON.parse(r.out) as Array<{ Path: string; Size: number; MimeType?: string }>;
            assert.equal(info.map((i) => i.Path), ["readme.txt"]);
            assert.is(info[0].Size, text.length);
            assert.is(info[0].MimeType, "text/plain");

            r = expectRcloneOk("cat", await runRclone(["cat", ...mount, ":http:notes/readme.txt"]));
            assert.ok(r.out.startsWith("hello rclone world"), "cat returns the file content");

            const totalBytes = text.length + bin.length + special.length + Buffer.byteLength("inner") + marker.length;
            r = expectRcloneOk("size mount/", await runRclone(["size", ...mount, ":http:"]));
            assert.ok(r.out.includes(String(totalBytes)), "size totals every file: " + r.out + " expected bytes " + totalBytes);

            // A plain copy downloads byte-identical files.
            const dest = fs.mkdtempSync(path.join(os.tmpdir(), "dicloud-rclone-copy-"));
            destinations.push(dest);
            expectRcloneOk("copy notes", await runRclone(["copy", ...mount, ":http:notes", dest]));
            assert.ok(fs.readFileSync(path.join(dest, "readme.txt")).equals(text), "readme.txt copied byte-identical");
            assert.ok(fs.readFileSync(path.join(dest, "blob.bin")).equals(bin), "blob.bin copied byte-identical");
            assert.is(fs.readFileSync(path.join(dest, "a b%c.txt"), "utf8"), "special name", "special-named file copied");
            assert.is(fs.readFileSync(path.join(dest, "sub/inner.txt"), "utf8"), "inner");

            // Multi-threaded copy exercises ranged reads against the endpoint.
            const dest2 = fs.mkdtempSync(path.join(os.tmpdir(), "dicloud-rclone-copy-mt-"));
            destinations.push(dest2);
            expectRcloneOk("copy --multi-thread-streams", await runRclone(["copy", "--multi-thread-streams", "4", ...mount, ":http:", dest2]));
            assert.ok(fs.readFileSync(path.join(dest2, "notes/blob.bin")).equals(bin), "multi-thread copy is byte-identical");

            // The panel root serves the same endpoint for rclone (no :http mount needed).
            r = expectRcloneOk("ls root endpoint", await runRclone(["ls", ...root, ":http:notes"]));
            assert.ok(r.out.includes("readme.txt"), "root endpoint lists the same files: " + r.out);

            // The connection-string spelling documented in the README.
            r = expectRcloneOk("connection string form", await runRclone(["ls", `:http,url='${t.baseUrl}/http/':notes`]));
            assert.ok(r.out.includes("readme.txt"), "connection string form works: " + r.out);
        });
    } finally {
        for (const dest of destinations) {
            fs.rmSync(dest, { recursive: true, force: true });
        }
    }
}, 120_000);

/* ----------------------------------------------------------------------------------------- */
/* Empty and multi-chunk files                                                               */
/* ----------------------------------------------------------------------------------------- */

test("rclone downloads empty, exactly-one-chunk and multi-chunk files byte-identical", async () => {
    if (rcloneMissing("empty/multi-chunk download")) return false;

    const destinations: string[] = [];
    try {
        await withApp(async (t) => {
            const empty = Buffer.alloc(0);
            const exactOneChunk = makeData(MAX_CHUNK_SIZE, 61);
            const multiChunk = makeData(MAX_CHUNK_SIZE + 77_777, 62);
            const small = Buffer.from("small");
            const seeded: Array<[string, Buffer]> = [
                ["/http/big/empty.bin", empty],
                ["/http/big/exact.bin", exactOneChunk],
                ["/http/big/multi.bin", multiChunk],
                ["/http/big/small.txt", small],
            ];
            for (const [p, body] of seeded) {
                assert.is((await request(t.baseUrl, "PUT", p, { body })).status, 201, "seed PUT " + p);
            }
            await expectStagingEmpty(t);

            // On Discord the files really are stored as 0 / 1 / 2 provider chunks.
            assert.is(t.app.getFs().getFile("/big/empty.bin").chunks.length, 0, "empty file has no chunks");
            assert.is(t.app.getFs().getFile("/big/exact.bin").chunks.length, 1, "one full chunk");
            assert.is(t.app.getFs().getFile("/big/multi.bin").chunks.length, 2, "spills into a second chunk");
            assert.is(filesChannelMessages(t.discord).length, 4, "1 + 2 + 1 attachments");

            const mount = ["--http-url", t.baseUrl + "/http/"];
            const r = expectRcloneOk("lsjson --recursive", await runRclone(["lsjson", "--recursive", ...mount, ":http:big"]));
            const byPath = new Map((JSON.parse(r.out) as Array<{ Path: string; Size: number }>).map((i) => [i.Path, i.Size]));
            assert.is(byPath.get("empty.bin"), 0, "querying reports the empty file at size 0");
            assert.is(byPath.get("exact.bin"), exactOneChunk.length);
            assert.is(byPath.get("multi.bin"), multiChunk.length, "querying reports the multi-chunk size exactly");
            assert.is(byPath.get("small.txt"), small.length);

            const catEmpty = expectRcloneOk("cat empty file", await runRclone(["cat", ...mount, ":http:big/empty.bin"]));
            assert.is(catEmpty.out, "", "cat of an empty file is empty, exit 0");

            const dest = tempDest("dicloud-rclone-big-", destinations);
            expectRcloneOk("copy big/", await runRclone(["copy", ...mount, ":http:big", dest]));
            assert.is(fs.readFileSync(path.join(dest, "empty.bin")).length, 0, "empty file downloads as zero bytes");
            assert.ok(fs.readFileSync(path.join(dest, "exact.bin")).equals(exactOneChunk), "one-chunk file identical");
            assert.ok(fs.readFileSync(path.join(dest, "multi.bin")).equals(multiChunk), "multi-chunk file identical across chunk boundaries");
            assert.ok(fs.readFileSync(path.join(dest, "small.txt")).equals(small));
        });
    } finally {
        for (const dest of destinations) fs.rmSync(dest, { recursive: true, force: true });
    }
}, 120_000);

/* ----------------------------------------------------------------------------------------- */
/* Querying                                                                                  */
/* ----------------------------------------------------------------------------------------- */

test("rclone querying: recursive listings, empty folders, missing paths, about", async () => {
    if (rcloneMissing("querying")) return false;

    try {
        await withApp(async (t) => {
            assert.is((await request(t.baseUrl, "PUT", "/http/q/a.txt", { body: Buffer.from("a") })).status, 201);
            assert.is((await request(t.baseUrl, "PUT", "/http/q/sub/b.txt", { body: Buffer.from("bb") })).status, 201);
            assert.is((await mkcol(t.baseUrl, "/q/emptydir")).status, 201, "an empty folder exists");
            await expectStagingEmpty(t);

            const mount = ["--http-url", t.baseUrl + "/http/"];

            let r = expectRcloneOk("lsd q", await runRclone(["lsd", ...mount, ":http:q"]));
            assert.ok(r.out.includes("sub") && r.out.includes("emptydir"), "lsd shows subfolders and the empty folder: " + r.out);

            r = expectRcloneOk("lsf --recursive", await runRclone(["lsf", "--recursive", ...mount, ":http:q"]));
            for (const name of ["a.txt", "sub/b.txt", "sub/", "emptydir/"]) {
                assert.ok(r.out.includes(name), "recursive lsf includes " + name + ": " + r.out);
            }

            r = expectRcloneOk("lsf --dirs-only", await runRclone(["lsf", "--dirs-only", ...mount, ":http:q"]));
            assert.ok(r.out.includes("sub") && !r.out.includes("a.txt"), "dirs-only lists folders only: " + r.out);

            r = expectRcloneOk("lsl", await runRclone(["lsl", ...mount, ":http:q"]));
            assert.ok(r.out.includes("a.txt") && r.out.includes("sub/b.txt"), "long listing shows sizes and names: " + r.out);

            r = expectRcloneOk("tree", await runRclone(["tree", ...mount, ":http:q"]));
            assert.ok(r.out.includes("a.txt") && r.out.includes("emptydir"), "tree renders the folder structure: " + r.out);

            r = expectRcloneOk("lsjson --recursive", await runRclone(["lsjson", "--recursive", ...mount, ":http:q"]));
            const paths = (JSON.parse(r.out) as Array<{ Path: string; IsDir: boolean }>).map((i) => i.Path).sort();
            assert.equal(paths, ["a.txt", "emptydir", "sub", "sub/b.txt"], "lsjson --recursive enumerates everything");

            // Missing paths are errors, not empty listings.
            const missingDir = await runRclone(["ls", ...mount, ":http:nope"]);
            assert.ok(missingDir.code !== 0, "ls of a missing folder fails");
            const missingFile = await runRclone(["cat", ...mount, ":http:q/nope.txt"]);
            assert.ok(missingFile.code !== 0, "cat of a missing file fails");

            // `rclone about` needs backend support the http backend documents as unsupported.
            const about = await runRclone(["about", ...mount, ":http:"]);
            assert.ok(about.code !== 0, "about is unsupported on the http backend: " + about.out + about.err);
        });
    } catch (err) {
        throw err;
    }
}, 120_000);

/* ----------------------------------------------------------------------------------------- */
/* Uploading: rclone http is read-only; the endpoint's PUT and WebDAV are the write paths     */
/* ----------------------------------------------------------------------------------------- */

test("uploading: rclone http refuses writes, PUT/panel/WebDAV uploads are then readable by rclone", async () => {
    if (rcloneMissing("uploading")) return false;

    const destinations: string[] = [];
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "dicloud-rclone-src-"));
    try {
        const upText = Buffer.from("uploaded locally, sent three ways\n".repeat(20));
        const upBin = makeData(50 * 1024, 63);
        fs.writeFileSync(path.join(srcDir, "up.txt"), upText);
        fs.writeFileSync(path.join(srcDir, "bin.dat"), upBin);

        await withApp(async (t) => {
            const mount = ["--http-url", t.baseUrl + "/http/"];

            // rclone's http backend cannot write: a copy *to* it fails (first on a missing
            // destination, then — once the folder exists — with its read-only error).
            let r = await runRclone(["copy", ...mount, srcDir, ":http:ro"]);
            assert.ok(r.code !== 0, "rclone copy to a new http folder fails: " + r.out + r.err);
            assert.is((await request(t.baseUrl, "PUT", "/http/ro/.keep", { body: Buffer.alloc(0) })).status, 201);
            await expectStagingEmpty(t);
            r = await runRclone(["copy", ...mount, srcDir, ":http:ro"]);
            assert.ok(r.code !== 0, "rclone copy to an existing http folder fails");
            assert.ok((r.err + r.out).toLowerCase().includes("read only"), "the failure is the documented read-only error: " + r.err);
            r = expectRcloneOk("ls ro/", await runRclone(["ls", ...mount, ":http:ro"]));
            assert.ok(!r.out.includes("up.txt"), "nothing was written by the refused rclone copy: " + r.out);

            // The endpoint's own PUT (what the panel and curl use) uploads fine, and rclone reads it back.
            for (const [p, body] of [[`/http/up/up.txt`, upText], [`/http/up/bin.dat`, upBin]] as Array<[string, Buffer]>) {
                assert.is((await request(t.baseUrl, "PUT", p, { body })).status, 201, "PUT " + p);
            }
            const viaPanel = await request(t.baseUrl, "PUT", "/api/upload?path=" + encodeURIComponent("/up/panel.txt"), { body: Buffer.from("via panel") });
            assert.is(viaPanel.status, 201, "panel upload endpoint");
            await expectStagingEmpty(t);

            const dest = tempDest("dicloud-rclone-up-", destinations);
            expectRcloneOk("copy back PUT uploads", await runRclone(["copy", ...mount, ":http:up", dest]));
            assert.ok(fs.readFileSync(path.join(dest, "up.txt")).equals(upText), "PUT upload downloads byte-identical via rclone");
            assert.ok(fs.readFileSync(path.join(dest, "bin.dat")).equals(upBin));
            assert.is(fs.readFileSync(path.join(dest, "panel.txt"), "utf8"), "via panel", "panel upload is visible to rclone");

            // And the full rclone round trip: upload *with* rclone over WebDAV, download over http.
            expectRcloneOk("rclone webdav upload", await runRclone(["copy", srcDir, `:webdav,url='${t.baseUrl}/dav':via-webdav`]));
            await expectStagingEmpty(t);
            const dest2 = tempDest("dicloud-rclone-wd-", destinations);
            expectRcloneOk("rclone http download of webdav upload", await runRclone(["copy", ...mount, ":http:via-webdav", dest2]));
            assert.ok(fs.readFileSync(path.join(dest2, "up.txt")).equals(upText), "webdav upload -> http download round trip");
            assert.ok(fs.readFileSync(path.join(dest2, "bin.dat")).equals(upBin));
        });
    } finally {
        fs.rmSync(srcDir, { recursive: true, force: true });
        for (const dest of destinations) fs.rmSync(dest, { recursive: true, force: true });
    }
}, 120_000);

/* ----------------------------------------------------------------------------------------- */
/* Streaming uploads                                                                         */
/* ----------------------------------------------------------------------------------------- */

test("streaming: rclone querying reports the announced size while the body is still arriving", async () => {
    if (rcloneMissing("streaming")) return false;

    const destinations: string[] = [];
    try {
        await withApp(async (t) => {
            const data = makeData(4 * 1024 * 1024, 71);
            const uploading = putSlowlyTo(t.baseUrl, "/http/stream/big.bin", data, { chunkSize: 64 * 1024, delayMs: 20 });
            await waitFor(
                () => (t.app.getStaging().getLive("/stream/big.bin")?.committedBytes ?? 0) >= 512 * 1024,
                10_000,
                "the streamed upload to be in flight",
            );

            const mount = ["--http-url", t.baseUrl + "/http/"];
            const r = expectRcloneOk("lsjson mid-stream", await runRclone(["lsjson", "--no-traverse", ...mount, ":http:stream/big.bin"]));
            const info = JSON.parse(r.out) as Array<{ Size: number }>;
            assert.is(info[0].Size, data.length, "mid-stream HEAD already reports the final size, not a prefix");

            const putRes = await uploading;
            assert.ok(putRes !== "aborted" && putRes.status === 201, "streamed PUT completes with 201");
            await expectStagingEmpty(t);

            const dest = tempDest("dicloud-rclone-stream-", destinations);
            expectRcloneOk("copy streamed file", await runRclone(["copyto", ...mount, ":http:stream/big.bin", path.join(dest, "big.bin")]));
            assert.ok(fs.readFileSync(path.join(dest, "big.bin")).equals(data), "streamed upload downloads byte-identical");
        });
    } finally {
        for (const dest of destinations) fs.rmSync(dest, { recursive: true, force: true });
    }
}, 120_000);

/* ----------------------------------------------------------------------------------------- */
/* Staging support                                                                           */
/* ----------------------------------------------------------------------------------------- */

test("staging: rclone is served from the sealed staged copy while Discord is held, then from Discord", async () => {
    if (rcloneMissing("staging staged copy")) return false;

    const destinations: string[] = [];
    try {
        await withApp(async (t) => {
            const release = t.discord.holdSends(); // Discord accepts nothing until released below
            const data = makeData(1024 * 1024, 72);
            assert.is((await request(t.baseUrl, "PUT", "/http/staged.bin", { body: data })).status, 201);
            assert.equal(filesChannelMessages(t.discord), [], "the upload is staged, nothing reached Discord");
            assert.ok(listFiles(t.stagingDirectory).some((n) => n.endsWith(".part")), "the staged file is on disk");

            const mount = ["--http-url", t.baseUrl + "/http/"];
            const dest = tempDest("dicloud-rclone-staged-", destinations);
            expectRcloneOk("copy from staged copy", await runRclone(["copyto", ...mount, ":http:staged.bin", path.join(dest, "staged.bin")]));
            assert.ok(fs.readFileSync(path.join(dest, "staged.bin")).equals(data), "rclone downloaded the complete staged copy");
            assert.equal(filesChannelMessages(t.discord), [], "the download did not wait for Discord");

            release();
            await expectStagingEmpty(t);
            assert.equal(filesChannelMessages(t.discord).length, 1, "after release the provider has the file");

            const dest2 = tempDest("dicloud-rclone-staged2-", destinations);
            expectRcloneOk("copy from provider", await runRclone(["copyto", ...mount, ":http:staged.bin", path.join(dest2, "staged.bin")]));
            assert.ok(fs.readFileSync(path.join(dest2, "staged.bin")).equals(data), "same bytes from Discord after the flush");
        });
    } finally {
        for (const dest of destinations) fs.rmSync(dest, { recursive: true, force: true });
    }
}, 120_000);

test("staging disabled and staging-full both fall back to direct uploads rclone can read", async () => {
    if (rcloneMissing("staging fallback")) return false;

    const destinations: string[] = [];
    try {
        await withApp(async (t) => {
            const data = Buffer.from("direct-upload-bytes ".repeat(1000));
            assert.is((await request(t.baseUrl, "PUT", "/http/direct.bin", { body: data })).status, 201);
            await waitFor(() => t.app.getStaging().getLive("/direct.bin") === undefined, 10_000, "direct upload to settle");
            assert.equal(listFiles(t.stagingDirectory), [], "no staged bytes were used");

            const mount = ["--http-url", t.baseUrl + "/http/"];
            const dest = tempDest("dicloud-rclone-direct-", destinations);
            expectRcloneOk("copy direct upload", await runRclone(["copyto", ...mount, ":http:direct.bin", path.join(dest, "direct.bin")]));
            assert.ok(fs.readFileSync(path.join(dest, "direct.bin")).equals(data));
        }, {}, { staging: { enabled: false } });

        await withApp(async (t) => {
            // Pretend the staging file system is nearly full: the announced file cannot fit, so the
            // upload must bypass staging instead of failing (same trick as the WebDAV suite).
            t.app.getStaging().freeBytes = async () => 1024;
            const data = Buffer.from("fallback-bytes ".repeat(1000));
            assert.is((await request(t.baseUrl, "PUT", "/http/fallback.bin", { body: data })).status, 201);
            await waitFor(() => t.app.getStaging().getLive("/fallback.bin") === undefined, 10_000, "fallback upload to settle");
            assert.equal(listFiles(t.stagingDirectory), [], "no staged bytes were used");

            const mount = ["--http-url", t.baseUrl + "/http/"];
            const dest = tempDest("dicloud-rclone-fallback-", destinations);
            expectRcloneOk("copy fallback upload", await runRclone(["copyto", ...mount, ":http:fallback.bin", path.join(dest, "fallback.bin")]));
            assert.ok(fs.readFileSync(path.join(dest, "fallback.bin")).equals(data));
        });
    } finally {
        for (const dest of destinations) fs.rmSync(dest, { recursive: true, force: true });
    }
}, 120_000);

/* ----------------------------------------------------------------------------------------- */
/* Aborting                                                                                  */
/* ----------------------------------------------------------------------------------------- */

test("aborting a streamed upload (client gone / deleted mid-flush) leaves nothing for rclone", async () => {
    if (rcloneMissing("abort")) return false;

    try {
        await withApp(async (t) => {
            const mount = ["--http-url", t.baseUrl + "/http/"];

            // Client disappears mid-body: rollback, no placeholder, no staged bytes, no Discord chunks.
            const data = makeData(4 * 1024 * 1024, 73);
            const outcome = await putSlowlyTo(t.baseUrl, "/http/gone/a.bin", data, {
                chunkSize: 256 * 1024,
                delayMs: 10,
                abortAfterBytes: 512 * 1024,
            });
            assert.is(outcome, "aborted");
            await expectStagingEmpty(t);
            assert.is((await head(t.baseUrl, "/gone/a.bin")).status, 404, "no file entry was left behind");
            assert.equal(filesChannelMessages(t.discord), [], "nothing reached Discord");
            let r = expectRcloneOk("ls root after abort", await runRclone(["ls", ...mount, ":http:"]));
            assert.ok(!r.out.includes("a.bin"), "rclone does not see the aborted upload: " + r.out);
            r = expectRcloneOk("ls gone/ (empty folder remains)", await runRclone(["ls", ...mount, ":http:gone"]));
            assert.ok(!r.out.includes("a.bin"), "the folder the aborted upload created is empty: " + r.out);

            // Deleted (via WebDAV) while Discord is still receiving the sealed upload: the commit is
            // discarded and the in-flight chunk is deleted from Discord afterwards.
            const release = t.discord.holdSends();
            const sendsBefore = t.discord.stats().sends;
            assert.is((await request(t.baseUrl, "PUT", "/http/gone2/b.bin", { body: makeData(1024 * 1024, 74) })).status, 201);
            await waitFor(() => t.discord.stats().sends > sendsBefore, 10_000, "the chunk send to be in flight");
            assert.is((await del(t.baseUrl, "/gone2/b.bin")).status, 200);
            release();
            await waitFor(
                () => t.app.getProvider().deletionQueue.length > 0 || t.discord.deletedMessageIds.length > 0,
                10_000,
                "the late chunk to be queued for deletion",
            );
            await flushDeletionQueue(t.app);
            await expectStagingEmpty(t);
            assert.equal(filesChannelMessages(t.discord), [], "no orphaned chunks remain");
            r = expectRcloneOk("ls root after delete-during-flush", await runRclone(["ls", ...mount, ":http:"]));
            assert.ok(!r.out.includes("gone2"), "rclone does not see the deleted upload: " + r.out);
        });
    } catch (err) {
        throw err;
    }
}, 120_000);

/* ----------------------------------------------------------------------------------------- */
/* Live manipulation while transfers run                                                     */
/* ----------------------------------------------------------------------------------------- */

test("live manipulation: MOVE lands a streaming upload on the new path, DELETE cancels it, rclone cat waits for the seal", async () => {
    if (rcloneMissing("live manipulation")) return false;

    const destinations: string[] = [];
    try {
        await withApp(async (t) => {
            const mount = ["--http-url", t.baseUrl + "/http/"];

            // MOVE (WebDAV) while the body is still streaming: the commit follows the file.
            const data = makeData(2 * 1024 * 1024, 75);
            const uploading = putSlowlyTo(t.baseUrl, "/http/live/a.bin", data, { chunkSize: 32 * 1024, delayMs: 10 });
            await waitFor(
                () => (t.app.getStaging().getLive("/live/a.bin")?.committedBytes ?? 0) >= 256 * 1024,
                10_000,
                "the upload to be streaming",
            );
            assert.is((await move(t.baseUrl, "/live/a.bin", "/live/renamed.bin")).status, 201, "MOVE to a new destination is 201 Created");
            const putRes = await uploading;
            assert.ok(putRes !== "aborted" && putRes.status === 201, "the moved upload still completes");
            await expectStagingEmpty(t);

            let r = expectRcloneOk("ls live/", await runRclone(["ls", ...mount, ":http:live"]));
            assert.ok(r.out.includes("renamed.bin") && !r.out.includes("a.bin"), "rclone sees the file at its new path only: " + r.out);
            const dest = tempDest("dicloud-rclone-live-", destinations);
            expectRcloneOk("copy moved file", await runRclone(["copyto", ...mount, ":http:live/renamed.bin", path.join(dest, "renamed.bin")]));
            assert.ok(fs.readFileSync(path.join(dest, "renamed.bin")).equals(data), "moved upload downloaded byte-identical");

            // DELETE while streaming: the still-connected uploader is answered 404 and nothing is published.
            const uploading2 = putSlowlyTo(t.baseUrl, "/http/live2/b.bin", makeData(2 * 1024 * 1024, 76), { chunkSize: 32 * 1024, delayMs: 10 });
            await waitFor(
                () => (t.app.getStaging().getLive("/live2/b.bin")?.committedBytes ?? 0) >= 256 * 1024,
                10_000,
                "the second upload to be streaming",
            );
            assert.is((await del(t.baseUrl, "/live2/b.bin")).status, 200);
            const putRes2 = await uploading2;
            assert.ok(putRes2 !== "aborted" && putRes2.status === 404, "deleted target answers the uploader with 404");
            await expectStagingEmpty(t);
            r = expectRcloneOk("ls live2/", await runRclone(["ls", ...mount, ":http:live2"]));
            assert.ok(!r.out.includes("b.bin"), "rclone never sees the deleted upload: " + r.out);

            // An rclone download started *while* an overwrite streams in waits for the seal and then
            // returns the complete new content — never the old version and never a prefix of the new one.
            const v1 = Buffer.from("version-one");
            assert.is((await request(t.baseUrl, "PUT", "/http/over/a.txt", { body: v1 })).status, 201);
            await expectStagingEmpty(t);
            const release = t.discord.holdSends();
            const v2 = Buffer.from("version-two-".repeat(20_000));
            const uploading3 = putSlowlyTo(t.baseUrl, "/http/over/a.txt", v2, { chunkSize: 32 * 1024, delayMs: 10 });
            await waitFor(
                () => (t.app.getStaging().getLive("/over/a.txt")?.committedBytes ?? 0) >= 128 * 1024,
                10_000,
                "the overwrite to be streaming",
            );
            const catPromise = runRclone(["cat", ...mount, ":http:over/a.txt"]);
            const putRes3 = await uploading3;
            assert.ok(putRes3 !== "aborted" && putRes3.status === 200, "overwrite answers 200");
            const cat = expectRcloneOk("cat during overwrite", await catPromise);
            assert.is(cat.out, v2.toString(), "the concurrent download returns the complete new version");
            release();
            await expectStagingEmpty(t);
            const cat2 = expectRcloneOk("cat after overwrite settles", await runRclone(["cat", ...mount, ":http:over/a.txt"]));
            assert.is(cat2.out, v2.toString());
        });
    } finally {
        for (const dest of destinations) fs.rmSync(dest, { recursive: true, force: true });
    }
}, 120_000);

test("uploading single-chunk and multi-chunk files with rclone, then downloading them over http", async () => {
    if (rcloneMissing("single/multi-chunk upload")) return false;

    const destinations: string[] = [];
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "dicloud-rclone-upsrc-"));
    try {
        const small = makeData(100 * 1024, 81);
        const exactOneChunk = makeData(MAX_CHUNK_SIZE, 82);
        const multiChunk = makeData(MAX_CHUNK_SIZE + 77_777, 83);
        fs.writeFileSync(path.join(srcDir, "small.bin"), small);
        fs.writeFileSync(path.join(srcDir, "exact.bin"), exactOneChunk);
        fs.writeFileSync(path.join(srcDir, "multi.bin"), multiChunk);

        await withApp(async (t) => {
            // Upload with rclone itself (its webdav backend — the http backend is read-only upstream).
            expectRcloneOk(
                "rclone webdav upload (single + multi-chunk)",
                await runRclone(["copy", srcDir, `:webdav,url='${t.baseUrl}/dav':rclone-up`]),
            );
            await expectStagingEmpty(t);

            // Stored on Discord as 1 / 1 / 2 chunks respectively.
            assert.is(t.app.getFs().getFile("/rclone-up/small.bin").chunks.length, 1, "small upload is one chunk");
            assert.is(t.app.getFs().getFile("/rclone-up/exact.bin").chunks.length, 1, "a full-size upload is one chunk");
            assert.is(t.app.getFs().getFile("/rclone-up/multi.bin").chunks.length, 2, "the oversized upload spans two chunks");
            assert.is(filesChannelMessages(t.discord).length, 4, "1 + 1 + 2 attachments in Discord");

            // And rclone's http backend downloads all three back byte-identical.
            const mount = ["--http-url", t.baseUrl + "/http/"];
            const r = expectRcloneOk("lsjson uploaded sizes", await runRclone(["lsjson", "--no-traverse", ...mount, ":http:rclone-up/multi.bin"]));
            assert.is((JSON.parse(r.out) as Array<{ Size: number }>)[0].Size, multiChunk.length, "querying reports the multi-chunk size");

            const dest = tempDest("dicloud-rclone-updown-", destinations);
            expectRcloneOk("rclone http download of uploads", await runRclone(["copy", ...mount, ":http:rclone-up", dest]));
            assert.ok(fs.readFileSync(path.join(dest, "small.bin")).equals(small), "single-chunk (small) upload round-trips");
            assert.ok(fs.readFileSync(path.join(dest, "exact.bin")).equals(exactOneChunk), "single-chunk (full) upload round-trips");
            assert.ok(fs.readFileSync(path.join(dest, "multi.bin")).equals(multiChunk), "multi-chunk upload round-trips across the chunk boundary");
        });
    } finally {
        fs.rmSync(srcDir, { recursive: true, force: true });
        for (const dest of destinations) fs.rmSync(dest, { recursive: true, force: true });
    }
}, 180_000);

/* ----------------------------------------------------------------------------------------- */
/* The same suite through rclone's webdav backend (remote: .../dav)                          */
/* ----------------------------------------------------------------------------------------- */

/** Connection-string remote for rclone's webdav backend against this server. */
function webdavRemote(t: TestApp, subPath = ""): string {
    return `:webdav,url='${t.baseUrl}/dav':${subPath}`;
}

test("webdav remote querying and downloading: listings, sizes, tree, missing paths, about/hashsum", async () => {
    if (rcloneMissing("webdav querying/downloading")) return false;

    const destinations: string[] = [];
    try {
        await withApp(async (t) => {
            const text = Buffer.from("hello webdav world\n".repeat(50));
            const bin = makeData(300 * 1024, 92);
            assert.is((await request(t.baseUrl, "PUT", "/dav/q/a.txt", { body: text })).status, 201);
            assert.is((await request(t.baseUrl, "PUT", "/dav/q/sub/b.bin", { body: bin })).status, 201);
            assert.is((await mkcol(t.baseUrl, "/q/emptydir")).status, 201);
            await expectStagingEmpty(t);
            const wd = (sub = "") => webdavRemote(t, sub);

            let r = expectRcloneOk("webdav lsd q", await runRclone(["lsd", wd("q")]));
            assert.ok(r.out.includes("sub") && r.out.includes("emptydir"), "lsd shows subfolders and the empty folder: " + r.out);

            r = expectRcloneOk("webdav ls q", await runRclone(["ls", wd("q")]));
            assert.ok(r.out.includes("a.txt") && r.out.includes(String(text.length)), "ls shows the file with its exact size: " + r.out);

            r = expectRcloneOk("webdav lsf --recursive", await runRclone(["lsf", "--recursive", wd("q")]));
            for (const name of ["a.txt", "sub/b.bin", "sub/", "emptydir/"]) {
                assert.ok(r.out.includes(name), "recursive lsf includes " + name + ": " + r.out);
            }

            r = expectRcloneOk("webdav lsl", await runRclone(["lsl", wd("q")]));
            assert.ok(r.out.includes("a.txt"), "long listing shows the file: " + r.out);

            r = expectRcloneOk("webdav lsjson --recursive", await runRclone(["lsjson", "--recursive", wd("q")]));
            const entries = JSON.parse(r.out) as Array<{ Path: string; Size: number; IsDir: boolean }>;
            assert.equal(entries.map((i) => i.Path).sort(), ["a.txt", "emptydir", "sub", "sub/b.bin"], "lsjson --recursive enumerates everything");
            assert.is(entries.find((i) => i.Path === "a.txt")!.Size, text.length);
            assert.is(entries.find((i) => i.Path === "sub/b.bin")!.Size, bin.length);

            r = expectRcloneOk("webdav tree", await runRclone(["tree", wd("q")]));
            assert.ok(r.out.includes("a.txt") && r.out.includes("emptydir"), "tree renders the structure: " + r.out);

            r = expectRcloneOk("webdav cat", await runRclone(["cat", wd("q/a.txt")]));
            assert.ok(r.out.startsWith("hello webdav world"), "cat returns the content");

            r = expectRcloneOk("webdav size", await runRclone(["size", wd("q")]));
            assert.ok(r.out.includes(String(text.length + bin.length)), "size totals every file: " + r.out);

            expectRcloneOk("webdav about", await runRclone(["about", wd("")]));

            const hash = await runRclone(["hashsum", "md5", wd("q/a.txt")]);
            assert.ok(hash.code !== 0 && (hash.err + hash.out).toLowerCase().includes("hash unsupported"),
                "hashes are unsupported over webdav (ETag is not a content hash): " + hash.err);

            const missingDir = await runRclone(["ls", wd("nope")]);
            assert.ok(missingDir.code !== 0, "ls of a missing folder fails");
            const missingFile = await runRclone(["cat", wd("q/nope.txt")]);
            assert.ok(missingFile.code !== 0, "cat of a missing file fails");

            const dest = tempDest("dicloud-rclone-wd-dl-", destinations);
            expectRcloneOk("webdav copy q", await runRclone(["copy", wd("q"), dest]));
            assert.ok(fs.readFileSync(path.join(dest, "a.txt")).equals(text), "downloaded text is byte-identical");
            assert.ok(fs.readFileSync(path.join(dest, "sub/b.bin")).equals(bin), "downloaded binary is byte-identical");

            const one = tempDest("dicloud-rclone-wd-one-", destinations);
            expectRcloneOk("webdav copyto multi-thread", await runRclone(["copyto", "--multi-thread-streams", "4", wd("q/sub/b.bin"), path.join(one, "b.bin")]));
            assert.ok(fs.readFileSync(path.join(one, "b.bin")).equals(bin), "multi-thread download is byte-identical");
        }, {}, { folders: ["/q", "/q/sub"] });
    } finally {
        for (const dest of destinations) fs.rmSync(dest, { recursive: true, force: true });
    }
}, 120_000);

test("webdav remote uploading: empty files, overwrites, single-file copyto, sync deletes remote extras", async () => {
    if (rcloneMissing("webdav uploading")) return false;

    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "dicloud-rclone-wd-src-"));
    try {
        fs.writeFileSync(path.join(srcDir, "a.txt"), "alpha");
        fs.writeFileSync(path.join(srcDir, "empty.bin"), Buffer.alloc(0));

        await withApp(async (t) => {
            const wd = (sub = "") => webdavRemote(t, sub);

            expectRcloneOk("webdav upload", await runRclone(["copy", srcDir, wd("up")]));
            await expectStagingEmpty(t);
            assert.is(t.app.getFs().getFile("/up/a.txt").chunks.length, 1);
            assert.is(t.app.getFs().getFile("/up/empty.bin").chunks.length, 0, "an uploaded empty file has no chunks");
            assert.is((await request(t.baseUrl, "GET", "/dav/up/a.txt", {})).body.toString(), "alpha");

            // Overwriting the same file with rclone replaces the content and deletes the old chunks.
            fs.writeFileSync(path.join(srcDir, "a.txt"), "alpha-version-two-longer");
            expectRcloneOk("webdav overwrite upload", await runRclone(["copy", srcDir, wd("up")]));
            await expectStagingEmpty(t);
            assert.is((await request(t.baseUrl, "GET", "/dav/up/a.txt", {})).body.toString(), "alpha-version-two-longer");
            await flushDeletionQueue(t.app);
            assert.equal(filesChannelMessages(t.discord).length, 1, "only the new version's chunk remains in Discord");
            assert.is((await request(t.baseUrl, "GET", "/http/up/a.txt", {})).body.toString(), "alpha-version-two-longer", "the same file is readable over http");

            // Single-file upload to an exact destination path.
            fs.writeFileSync(path.join(srcDir, "one.txt"), "one-file");
            expectRcloneOk("webdav copyto upload", await runRclone(["copyto", path.join(srcDir, "one.txt"), wd("one.txt")]));
            await expectStagingEmpty(t);
            assert.is((await request(t.baseUrl, "GET", "/dav/one.txt", {})).body.toString(), "one-file");

            // sync local -> webdav also removes files that only exist on the remote.
            assert.is((await request(t.baseUrl, "PUT", "/dav/up/extra.txt", { body: Buffer.from("extra") })).status, 201);
            await expectStagingEmpty(t);
            expectRcloneOk("webdav sync upload", await runRclone(["sync", srcDir, wd("up")]));
            await expectStagingEmpty(t);
            assert.is((await request(t.baseUrl, "GET", "/dav/up/extra.txt", {})).status, 404, "sync deleted the remote-only file");
            const listed = expectRcloneOk("webdav lsf after sync", await runRclone(["lsf", wd("up")]));
            assert.ok(listed.out.includes("a.txt") && !listed.out.includes("extra.txt"), "sync result matches the local tree: " + listed.out);
        });
    } finally {
        fs.rmSync(srcDir, { recursive: true, force: true });
    }
}, 120_000);

test("webdav remote staging and streaming: staged copy downloads while Discord is held, sizes visible mid-stream", async () => {
    if (rcloneMissing("webdav staging/streaming")) return false;

    const destinations: string[] = [];
    try {
        await withApp(async (t) => {
            const wd = (sub = "") => webdavRemote(t, sub);

            // Staged: PUT answers before Discord accepts anything; a webdav GET is served from disk.
            const release = t.discord.holdSends();
            const staged = makeData(1024 * 1024, 93);
            assert.is((await put(t.baseUrl, "/staged.bin", staged)).status, 201);
            assert.equal(filesChannelMessages(t.discord), [], "nothing reached Discord yet");
            const dest = tempDest("dicloud-rclone-wd-staged-", destinations);
            expectRcloneOk("webdav copy from staged copy", await runRclone(["copyto", wd("staged.bin"), path.join(dest, "staged.bin")]));
            assert.ok(fs.readFileSync(path.join(dest, "staged.bin")).equals(staged), "downloaded the complete staged copy");
            assert.equal(filesChannelMessages(t.discord), [], "the download did not wait for Discord");
            release();
            await expectStagingEmpty(t);

            // Streaming: while the body is still arriving, querying already reports the final size.
            const data = makeData(4 * 1024 * 1024, 94);
            const uploading = putSlowly(t.baseUrl, "/stream/big.bin", data, { chunkSize: 64 * 1024, delayMs: 20 });
            await waitFor(
                () => (t.app.getStaging().getLive("/stream/big.bin")?.committedBytes ?? 0) >= 512 * 1024,
                10_000,
                "the streamed upload to be in flight",
            );
            const r = expectRcloneOk("webdav lsjson mid-stream", await runRclone(["lsjson", "--no-traverse", wd("stream/big.bin")]));
            assert.is((JSON.parse(r.out) as Array<{ Size: number }>)[0].Size, data.length, "mid-stream PROPFIND reports the final size");
            const putRes = await uploading;
            assert.ok(putRes !== "aborted" && putRes.status === 201, "streamed PUT completes with 201");
            await expectStagingEmpty(t);

            const dest2 = tempDest("dicloud-rclone-wd-stream-", destinations);
            expectRcloneOk("webdav copy streamed file", await runRclone(["copyto", wd("stream/big.bin"), path.join(dest2, "big.bin")]));
            assert.ok(fs.readFileSync(path.join(dest2, "big.bin")).equals(data), "streamed upload downloads byte-identical");
        }, {}, { folders: ["/stream"] });
    } finally {
        for (const dest of destinations) fs.rmSync(dest, { recursive: true, force: true });
    }
}, 120_000);

test("webdav remote aborting: client gone mid-body and DELETE during the provider flush leave nothing behind", async () => {
    if (rcloneMissing("webdav abort")) return false;

    try {
        await withApp(async (t) => {
            const wd = (sub = "") => webdavRemote(t, sub);

            const outcome = await putSlowlyTo(t.baseUrl, "/dav/gone/a.bin", makeData(4 * 1024 * 1024, 95), {
                chunkSize: 256 * 1024,
                delayMs: 10,
                abortAfterBytes: 512 * 1024,
            });
            assert.is(outcome, "aborted");
            await expectStagingEmpty(t);
            assert.is((await head(t.baseUrl, "/gone/a.bin")).status, 404, "no file entry was left behind");
            assert.equal(filesChannelMessages(t.discord), [], "nothing reached Discord");
            let r = expectRcloneOk("webdav ls root after abort", await runRclone(["ls", wd("")]));
            assert.ok(!r.out.includes("a.bin"), "rclone webdav does not see the aborted upload: " + r.out);

            const release = t.discord.holdSends();
            const sendsBefore = t.discord.stats().sends;
            assert.is((await put(t.baseUrl, "/gone2/b.bin", makeData(1024 * 1024, 96))).status, 201);
            await waitFor(() => t.discord.stats().sends > sendsBefore, 10_000, "the chunk send to be in flight");
            assert.is((await del(t.baseUrl, "/gone2/b.bin")).status, 200);
            release();
            await waitFor(
                () => t.app.getProvider().deletionQueue.length > 0 || t.discord.deletedMessageIds.length > 0,
                10_000,
                "the late chunk to be queued for deletion",
            );
            await flushDeletionQueue(t.app);
            await expectStagingEmpty(t);
            assert.equal(filesChannelMessages(t.discord), [], "no orphaned chunks remain");
            r = expectRcloneOk("webdav ls root after delete-during-flush", await runRclone(["ls", wd("")]));
            assert.ok(!r.out.includes("gone2"), "rclone webdav does not see the deleted upload: " + r.out);
        }, {}, { folders: ["/gone", "/gone2"] });
    } catch (err) {
        throw err;
    }
}, 120_000);

test("webdav remote live manipulation: MOVE/DELETE during streaming, download waiting for the seal of an overwrite", async () => {
    if (rcloneMissing("webdav live manipulation")) return false;

    const destinations: string[] = [];
    try {
        await withApp(async (t) => {
            const wd = (sub = "") => webdavRemote(t, sub);

            const data = makeData(2 * 1024 * 1024, 97);
            const uploading = putSlowly(t.baseUrl, "/live/a.bin", data, { chunkSize: 32 * 1024, delayMs: 10 });
            await waitFor(
                () => (t.app.getStaging().getLive("/live/a.bin")?.committedBytes ?? 0) >= 256 * 1024,
                10_000,
                "the upload to be streaming",
            );
            assert.is((await move(t.baseUrl, "/live/a.bin", "/live/renamed.bin")).status, 201, "MOVE to a new destination is 201 Created");
            const putRes = await uploading;
            assert.ok(putRes !== "aborted" && putRes.status === 201, "the moved upload still completes");
            await expectStagingEmpty(t);
            let r = expectRcloneOk("webdav ls live/", await runRclone(["ls", wd("live")]));
            assert.ok(r.out.includes("renamed.bin") && !r.out.includes("a.bin"), "webdav sees the file at its new path only: " + r.out);
            const dest = tempDest("dicloud-rclone-wd-live-", destinations);
            expectRcloneOk("webdav copyto moved file", await runRclone(["copyto", wd("live/renamed.bin"), path.join(dest, "renamed.bin")]));
            assert.ok(fs.readFileSync(path.join(dest, "renamed.bin")).equals(data), "moved upload downloads byte-identical");

            const uploading2 = putSlowly(t.baseUrl, "/live2/b.bin", makeData(2 * 1024 * 1024, 98), { chunkSize: 32 * 1024, delayMs: 10 });
            await waitFor(
                () => (t.app.getStaging().getLive("/live2/b.bin")?.committedBytes ?? 0) >= 256 * 1024,
                10_000,
                "the second upload to be streaming",
            );
            assert.is((await del(t.baseUrl, "/live2/b.bin")).status, 200);
            const putRes2 = await uploading2;
            assert.ok(putRes2 !== "aborted" && putRes2.status === 404, "deleted target answers the uploader with 404");
            await expectStagingEmpty(t);
            r = expectRcloneOk("webdav ls live2/", await runRclone(["ls", wd("live2")]));
            assert.ok(!r.out.includes("b.bin"), "webdav never sees the deleted upload: " + r.out);

            // A webdav download started while an overwrite streams in waits for the seal and returns
            // the complete new content (never the old version, never a prefix).
            assert.is((await put(t.baseUrl, "/over/a.txt", Buffer.from("version-one"))).status, 201);
            await expectStagingEmpty(t);
            const release = t.discord.holdSends();
            const v2 = Buffer.from("version-two-".repeat(20_000));
            const uploading3 = putSlowly(t.baseUrl, "/over/a.txt", v2, { chunkSize: 32 * 1024, delayMs: 10 });
            await waitFor(
                () => (t.app.getStaging().getLive("/over/a.txt")?.committedBytes ?? 0) >= 128 * 1024,
                10_000,
                "the overwrite to be streaming",
            );
            const catPromise = runRclone(["cat", wd("over/a.txt")]);
            const putRes3 = await uploading3;
            assert.ok(putRes3 !== "aborted" && putRes3.status === 200, "overwrite answers 200");
            const cat = expectRcloneOk("webdav cat during overwrite", await catPromise);
            assert.is(cat.out, v2.toString(), "the concurrent download returns the complete new version");
            release();
            await expectStagingEmpty(t);
            const cat2 = expectRcloneOk("webdav cat after overwrite settles", await runRclone(["cat", wd("over/a.txt")]));
            assert.is(cat2.out, v2.toString());
        }, {}, { folders: ["/live", "/live2", "/over"] });
    } finally {
        for (const dest of destinations) fs.rmSync(dest, { recursive: true, force: true });
    }
}, 120_000);

test("small chunks: rclone multi-thread ranged copies over http and webdav are byte-identical", async () => {
    if (rcloneMissing("small-chunk ranged copies")) return false;

    const destinations: string[] = [];
    try {
        await withApp(async (t) => {
            const data = makeData(5 * 1024 * 1024, 95);
            assert.is((await request(t.baseUrl, "PUT", "/http/small/big.bin", { body: data })).status, 201);
            await expectStagingEmpty(t);
            assert.is(t.app.getFs().getFile("/small/big.bin").chunks.length, 52, "stored as 52 chunks of 100 KiB");

            const multi = ["--multi-thread-streams", "4", "--multi-thread-cutoff", "1"];
            const destHttp = tempDest("dicloud-rclone-small-http-", destinations);
            expectRcloneOk("rclone http multi-thread copy", await runRclone(["copy", ...multi, "--http-url", t.baseUrl + "/http/", ":http:small/big.bin", destHttp]));
            assert.ok(fs.readFileSync(path.join(destHttp, "big.bin")).equals(data), "http multi-thread copy is byte-identical");

            const destDav = tempDest("dicloud-rclone-small-dav-", destinations);
            expectRcloneOk("rclone webdav multi-thread copyto", await runRclone(["copyto", ...multi, `:webdav,url='${t.baseUrl}/dav':small/big.bin`, path.join(destDav, "big.bin")]));
            assert.ok(fs.readFileSync(path.join(destDav, "big.bin")).equals(data), "webdav multi-thread copy is byte-identical");
        }, { chunkSize: 100 * 1024 });
    } finally {
        for (const dest of destinations) fs.rmSync(dest, { recursive: true, force: true });
    }
}, 180_000);

test("no unhandled rejections or uncaught exceptions in the rclone suite", () => {
    assert.equal(unhandledRejections, []);
    assert.equal(uncaughtExceptions, []);
});
