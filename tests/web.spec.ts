import http from "http";
import { assert } from "./assert";
import {
    filesChannelMessages,
    flushDeletionQueue,
    get,
    head,
    listFiles,
    makeData,
    request,
    sleep,
    test,
    uncaughtExceptions,
    unhandledRejections,
    waitFor,
    withApp,
    type HttpResponse,
} from "./_helpers.js";
import { MAX_CHUNK_SIZE } from "../src/provider/DiscordFileProvider.js";
import type DICloudApp from "../src/DICloudApp.js";
import type { StagedUploadPhase } from "../src/staging/types.js";

const RCLONE_UA = "rclone/v1.76.1";

/** Small provider chunk size for the ranged-download tests (5 MB file = 52 chunks). */
const SMALL_CHUNK = 100 * 1024;

/** Deterministic LCG so the random ranges are stable between runs. Returns integers in [0, n). */
function makeRng(seed: number): (n: number) => number {
    let state = seed >>> 0;
    return (n: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state % n;
    };
}

function randomRanges(rng: (n: number) => number, size: number, count: number, maxLen: number): Array<{ start: number; end: number }> {
    const ranges: Array<{ start: number; end: number }> = [];
    for (let i = 0; i < count; i++) {
        const start = rng(size);
        const len = 1 + rng(Math.min(maxLen, size - start));
        ranges.push({ start, end: start + len - 1 });
    }
    return ranges;
}

/** Provider chunks overlapping [start, end] when every chunk but the last is `chunk` bytes. */
function overlappingChunks(start: number, end: number, chunk: number): number {
    return Math.floor(end / chunk) - Math.floor(start / chunk) + 1;
}

/** Waits for the outcome of the upload of `filePath` (a session that already committed counts as committed). */
async function settle(app: DICloudApp, filePath: string): Promise<StagedUploadPhase> {
    const session = app.getStaging().getLive(filePath);
    return session ? session.settled : "committed";
}

/** The staged file must disappear once Discord has the data. */
function expectStagingEmpty(directory: string): Promise<void> {
    return waitFor(() => listFiles(directory).length === 0, 5000, "staging directory to become empty");
}

/** Every `href` of a listing page, in document order — how rclone's http backend discovers entries. */
function listingHrefs(body: Buffer): string[] {
    return [...body.toString().matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]);
}

/** PUTs to the panel upload endpoint (`/api/upload?path=...`) with a raw body, like the panel's XHR does. */
function uploadViaPanel(baseUrl: string, targetPath: string, body: Buffer): Promise<HttpResponse> {
    return request(baseUrl, "PUT", "/api/upload?path=" + encodeURIComponent(targetPath), { body });
}

/**
 * PUTs slowly to an arbitrary URL path and destroys the socket after `abortAfterBytes` (or at the end).
 * Resolves to "aborted" when the socket died before an answer arrived.
 */
function putSlowlyTo(baseUrl: string, urlPath: string, data: Buffer, options: { chunkSize?: number; delayMs?: number; abortAfterBytes?: number } = {}): Promise<HttpResponse | "aborted"> {
    return new Promise((resolve, reject) => {
        let aborted = false;
        let answered = false;
        const req = http.request(baseUrl + urlPath, {
            method: "PUT",
            headers: { "Content-Length": String(data.length) },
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
                if (options.abortAfterBytes !== undefined && sent >= options.abortAfterBytes) {
                    aborted = true;
                    await sleep(20);
                    req.destroy();
                    return;
                }
                if (options.delayMs) {
                    await sleep(options.delayMs);
                }
            }
            req.end();
        })().catch(reject);
    });
}

test("the panel page carries the upload UI and the listing endpoint still works", async () => {
    await withApp(async (t) => {
        const shell = await request(t.baseUrl, "GET", "/", { headers: { Accept: "text/html" } });
        assert.is(shell.status, 200);
        const html = shell.body.toString();
        assert.ok(html.includes('id="btn-upload"'), "upload files button");
        assert.ok(html.includes('id="btn-upload-folder"'), "upload folder button");
        assert.ok(html.includes('id="btn-new-folder"'), "new folder button");
        assert.ok(html.includes('id="input-files"'), "file input");
        assert.ok(html.includes('id="input-folder"'), "folder input");
        assert.ok(html.includes('id="drop-overlay"'), "drag & drop overlay");
        assert.ok(html.includes('id="upload-panel"'), "upload progress panel");
        assert.ok(html.includes("/api/upload"), "client uploads through the panel endpoint");

        const listing = await request(t.baseUrl, "GET", "/api/list?path=" + encodeURIComponent("/"), {});
        assert.is(listing.status, 200);
        assert.equal((JSON.parse(listing.body.toString()) as { files: unknown[] }).files, []);
    });
});

test("PUT /api/upload stores the file; it is then served identically by /http, the root and WebDAV", async () => {
    await withApp(async (t) => {
        const data = makeData(300 * 1024, 41);
        const uploaded = await uploadViaPanel(t.baseUrl, "/up/hello.txt", data);
        assert.is(uploaded.status, 201);
        const answer = JSON.parse(uploaded.body.toString()) as { path: string; size: number };
        assert.is(answer.path, "/up/hello.txt");
        assert.is(answer.size, data.length);
        assert.is(await settle(t.app, "/up/hello.txt"), "committed");
        await expectStagingEmpty(t.stagingDirectory);

        for (const via of ["/http/up/hello.txt", "/up/hello.txt"]) {
            const got = await request(t.baseUrl, "GET", via, {});
            assert.is(got.status, 200, via);
            assert.ok(got.body.equals(data), via + " serves the uploaded bytes");
        }
        assert.ok((await get(t.baseUrl, "/up/hello.txt")).body.equals(data), "WebDAV sees the same file");

        // A folder whose name contains a literal `%`: the decoded-once query path must not be decoded again.
        const pct = await uploadViaPanel(t.baseUrl, "/a%b/x.txt", Buffer.from("pct"));
        assert.is(pct.status, 201);
        assert.is(await settle(t.app, "/a%b/x.txt"), "committed");
        const listing = await request(t.baseUrl, "GET", "/api/list?path=" + encodeURIComponent("/a%b"), {});
        assert.is(listing.status, 200);
        assert.equal((JSON.parse(listing.body.toString()) as { files: { name: string }[] }).files.map((f) => f.name), ["x.txt"]);
    });
});

test("PUT on the rclone mount and on the root create parent folders and accept chunked bodies", async () => {
    await withApp(async (t) => {
        const nested = Buffer.from("nested-bytes");
        const viaMount = await request(t.baseUrl, "PUT", "/http/deep/deeper/file.txt", { body: nested });
        assert.is(viaMount.status, 201);
        assert.is(await settle(t.app, "/deep/deeper/file.txt"), "committed");
        assert.ok((await request(t.baseUrl, "GET", "/http/deep/deeper/file.txt", {})).body.equals(nested));

        const viaRoot = await putSlowlyTo(t.baseUrl, "/direct.bin", makeData(200 * 1024, 42), { chunkSize: 32 * 1024, delayMs: 1 });
        assert.ok(viaRoot !== "aborted" && (viaRoot.status === 200 || viaRoot.status === 201), "chunked PUT accepted");
        assert.is(await settle(t.app, "/direct.bin"), "committed");
    });
});

test("rclone flow: listing links are single-level, HEAD gives size/modtime, ranged GET honours the range", async () => {
    await withApp(async (t) => {
        const text = Buffer.from("hello rclone world");
        const bin = makeData(64 * 1024, 43);
        assert.is((await request(t.baseUrl, "PUT", "/http/docs/readme.txt", { body: text })).status, 201);
        assert.is((await request(t.baseUrl, "PUT", "/http/docs/data.bin", { body: bin })).status, 201);
        assert.is((await request(t.baseUrl, "PUT", "/http/docs/a%20b%25c%23.txt", { body: Buffer.from("special") })).status, 201);
        assert.is((await request(t.baseUrl, "PUT", "/http/docs/sub/inner.txt", { body: Buffer.from("inner") })).status, 201);
        assert.is(await settle(t.app, "/docs/readme.txt"), "committed");
        assert.is(await settle(t.app, "/docs/data.bin"), "committed");
        assert.is(await settle(t.app, "/docs/a b%c#.txt"), "committed");
        assert.is(await settle(t.app, "/docs/sub/inner.txt"), "committed");

        // Exactly what rclone readDir does: GET the directory, require text/html, take every <a href>.
        const listing = await request(t.baseUrl, "GET", "/http/docs/", { headers: { "User-Agent": RCLONE_UA } });
        assert.is(listing.status, 200);
        assert.ok(String(listing.headers["content-type"]).startsWith("text/html"), "listing is text/html");
        const hrefs = listingHrefs(listing.body);
        // Single level only, folders keep a trailing slash: rclone rejects anything else.
        assert.equal(hrefs.sort(), ["a%20b%25c%23.txt", "data.bin", "readme.txt", "sub/"]);

        // And what rclone List does next: HEAD every file for size + modtime.
        const readmeHead = await request(t.baseUrl, "HEAD", "/http/docs/readme.txt", { headers: { "User-Agent": RCLONE_UA } });
        assert.is(readmeHead.status, 200);
        assert.is(Number(readmeHead.headers["content-length"]), text.length);
        assert.ok(String(readmeHead.headers["content-type"]).startsWith("text/plain"), "mime type by extension");
        assert.ok(!Number.isNaN(Date.parse(String(readmeHead.headers["last-modified"]))), "parseable Last-Modified");
        assert.is(readmeHead.body.length, 0);

        const dataHead = await request(t.baseUrl, "HEAD", "/http/docs/data.bin", {});
        assert.is(Number(dataHead.headers["content-length"]), bin.length);

        // Open with a seek: Range must be honoured byte-exactly, including the suffix form.
        const ranged = await request(t.baseUrl, "GET", "/http/docs/readme.txt", { headers: { Range: "bytes=6-11" } });
        assert.is(ranged.status, 206);
        assert.is(ranged.headers["content-range"], `bytes 6-11/${text.length}`);
        assert.ok(ranged.body.equals(text.subarray(6, 12)));

        const suffix = await request(t.baseUrl, "GET", "/http/docs/readme.txt", { headers: { Range: "bytes=-5" } });
        assert.is(suffix.status, 206);
        assert.ok(suffix.body.equals(Buffer.from("world")));

        const unsatisfiable = await request(t.baseUrl, "GET", "/http/docs/readme.txt", { headers: { Range: "bytes=9999-" } });
        assert.is(unsatisfiable.status, 416);
        assert.is(unsatisfiable.headers["content-range"], `bytes */${text.length}`);

        // Multi-range is ignored (full body), which HTTP allows and rclone never sends.
        const multi = await request(t.baseUrl, "GET", "/http/docs/readme.txt", { headers: { Range: "bytes=0-2,4-6" } });
        assert.is(multi.status, 200);
        assert.ok(multi.body.equals(text));
    });
});

test("a directory without a trailing slash redirects, so rclone's HEAD probe sees a directory", async () => {
    await withApp(async (t) => {
        assert.is((await request(t.baseUrl, "PUT", "/http/probe/a.txt", { body: Buffer.from("a") })).status, 201);
        assert.is(await settle(t.app, "/probe/a.txt"), "committed");

        const headMount = await request(t.baseUrl, "HEAD", "/http/probe", { headers: { "User-Agent": RCLONE_UA } });
        assert.is(headMount.status, 301);
        assert.is(headMount.headers["location"], "/http/probe/");

        const getRoot = await request(t.baseUrl, "GET", "/probe", { headers: { "User-Agent": RCLONE_UA } });
        assert.is(getRoot.status, 301);
        assert.is(getRoot.headers["location"], "/probe/");

        // The mount root itself needs no redirect, and a missing path is a plain 404.
        const rootListing = await request(t.baseUrl, "GET", "/http/", { headers: { "User-Agent": RCLONE_UA } });
        assert.is(rootListing.status, 200);
        assert.ok(listingHrefs(rootListing.body).includes("probe/"));
        assert.is((await request(t.baseUrl, "GET", "/http/nope/", { headers: { "User-Agent": RCLONE_UA } })).status, 404);
    });
});

test("the panel root serves files directly and folders as panel (browser) or listing (rclone)", async () => {
    await withApp(async (t) => {
        const data = Buffer.from("root-file-bytes");
        assert.is((await uploadViaPanel(t.baseUrl, "/rooted.txt", data)).status, 201);
        assert.is(await settle(t.app, "/rooted.txt"), "committed");

        const direct = await request(t.baseUrl, "GET", "/rooted.txt", { headers: { Accept: "text/html" } });
        assert.is(direct.status, 200);
        assert.ok(direct.body.equals(data), "a direct file URL serves the file, not the panel shell");

        const browserRoot = await request(t.baseUrl, "GET", "/", { headers: { Accept: "text/html" } });
        assert.ok(browserRoot.body.toString().includes("DICloud Files"), "browser at / still gets the panel");

        const rcloneRoot = await request(t.baseUrl, "GET", "/", { headers: { "User-Agent": RCLONE_UA } });
        assert.ok(String(rcloneRoot.headers["content-type"]).startsWith("text/html"));
        assert.ok(listingHrefs(rcloneRoot.body).includes("rooted.txt"), "rclone at / gets the listing");

        const curlDir = await request(t.baseUrl, "GET", "/http/", {});
        assert.ok(listingHrefs(curlDir.body).includes("rooted.txt"), "the dedicated mount lists for any client");
    });
});

test("a real *.zip file is served as a file to rclone/HEAD, while browsers still get the folder ZIP", async () => {
    await withApp(async (t) => {
        const zipBytes = Buffer.from("PK-not-really-a-zip-just-bytes");
        assert.is((await request(t.baseUrl, "PUT", "/http/real.zip", { body: zipBytes })).status, 201);
        assert.is((await request(t.baseUrl, "PUT", "/http/folder/inner.txt", { body: Buffer.from("inner") })).status, 201);
        assert.is(await settle(t.app, "/real.zip"), "committed");
        assert.is(await settle(t.app, "/folder/inner.txt"), "committed");

        const asRclone = await request(t.baseUrl, "GET", "/real.zip", { headers: { "User-Agent": RCLONE_UA } });
        assert.ok(asRclone.body.equals(zipBytes), "rclone GET of a .zip file is the file, not an archive");

        const asHead = await request(t.baseUrl, "HEAD", "/http/real.zip", {});
        assert.is(Number(asHead.headers["content-length"]), zipBytes.length);

        const asBrowser = await request(t.baseUrl, "GET", "/folder.zip", { headers: { Accept: "text/html" } });
        assert.is(asBrowser.status, 200);
        assert.ok(asBrowser.body.subarray(0, 2).equals(Buffer.from("PK")), "browser .zip download is still the folder archive");
    });
});

test("an aborted panel upload leaves no file behind and no staged bytes", async () => {
    await withApp(async (t) => {
        const data = makeData(4 * 1024 * 1024, 44);
        const outcome = await putSlowlyTo(t.baseUrl, "/api/upload?path=" + encodeURIComponent("/gone/a.bin"), data, {
            chunkSize: 256 * 1024,
            delayMs: 10,
            abortAfterBytes: 512 * 1024,
        });
        assert.is(outcome, "aborted");
        await expectStagingEmpty(t.stagingDirectory);
        assert.is((await head(t.baseUrl, "/gone/a.bin")).status, 404);
        assert.equal(filesChannelMessages(t.discord), []);
    });
});

test("overwriting through the panel replaces the content and deletes the old chunks", async () => {
    await withApp(async (t) => {
        const v1 = makeData(200 * 1024, 45);
        const v2 = makeData(150 * 1024, 46);
        assert.is((await uploadViaPanel(t.baseUrl, "/over/a.txt", v1)).status, 201);
        assert.is(await settle(t.app, "/over/a.txt"), "committed");
        const oldMessages = filesChannelMessages(t.discord);
        assert.equal(oldMessages.length, 1);

        const again = await uploadViaPanel(t.baseUrl, "/over/a.txt", v2);
        assert.is(again.status, 200, "an overwrite answers 200, not 201");
        assert.is(await settle(t.app, "/over/a.txt"), "committed");
        assert.ok((await request(t.baseUrl, "GET", "/http/over/a.txt", {})).body.equals(v2));

        await flushDeletionQueue(t.app);
        assert.equal(filesChannelMessages(t.discord).length, 1);
        for (const id of oldMessages) {
            assert.ok(t.discord.deletedMessageIds.includes(id), "old chunk deleted");
        }
    });
});

test("upload validation: a directory target is 409, a target-less PUT is 400, empty files work", async () => {
    await withApp(async (t) => {
        assert.is((await request(t.baseUrl, "PUT", "/http/adir/file.txt", { body: Buffer.from("x") })).status, 201);
        assert.is(await settle(t.app, "/adir/file.txt"), "committed");

        const toDir = await uploadViaPanel(t.baseUrl, "/adir", Buffer.from("nope"));
        assert.is(toDir.status, 409);
        assert.ok(JSON.parse(toDir.body.toString()).error, "error is JSON");

        const noTarget = await request(t.baseUrl, "PUT", "/api/upload?path=" + encodeURIComponent("/"), { body: Buffer.from("nope") });
        assert.is(noTarget.status, 400);

        const empty = await uploadViaPanel(t.baseUrl, "/empty.bin", Buffer.alloc(0));
        assert.is(empty.status, 201);
        assert.is(await settle(t.app, "/empty.bin"), "committed");
        const got = await request(t.baseUrl, "GET", "/http/empty.bin", {});
        assert.is(got.status, 200);
        assert.is(got.body.length, 0);
        const headEmpty = await request(t.baseUrl, "HEAD", "/http/empty.bin", {});
        assert.is(Number(headEmpty.headers["content-length"]), 0);
    });
});

test("encrypted uploads round-trip through the HTTP endpoint with plaintext HEAD sizes", async () => {
    await withApp(async (t) => {
        const data = makeData(300 * 1024, 47);
        assert.is((await uploadViaPanel(t.baseUrl, "/enc/secret.bin", data)).status, 201);
        assert.is(await settle(t.app, "/enc/secret.bin"), "committed");

        const headEnc = await request(t.baseUrl, "HEAD", "/http/enc/secret.bin", {});
        assert.is(Number(headEnc.headers["content-length"]), data.length, "HEAD reports the plaintext size, not the ciphertext");
        assert.ok((await request(t.baseUrl, "GET", "/http/enc/secret.bin", {})).body.equals(data));
        assert.is(t.app.getFs().getFile("/enc/secret.bin").encrypted, true);
    }, { encryptPassword: "test-password" });
});

test("ranged GET on the HTTP endpoint downloads only the chunks overlapping the range", async () => {
    await withApp(async (t) => {
        const data = makeData(MAX_CHUNK_SIZE + 77_777, 49);
        assert.is((await request(t.baseUrl, "PUT", "/http/big2.bin", { body: data })).status, 201);
        assert.is(await settle(t.app, "/big2.bin"), "committed");
        assert.is(t.app.getFs().getFile("/big2.bin").chunks.length, 2, "stored as two Discord chunks");

        const before = t.discord.stats().downloads;
        const second = await request(t.baseUrl, "GET", "/http/big2.bin", {
            headers: { Range: `bytes=${MAX_CHUNK_SIZE + 5000}-${MAX_CHUNK_SIZE + 5999}` },
        });
        assert.is(second.status, 206);
        assert.is(second.headers["content-range"], `bytes ${MAX_CHUNK_SIZE + 5000}-${MAX_CHUNK_SIZE + 5999}/${data.length}`);
        assert.ok(second.body.equals(data.subarray(MAX_CHUNK_SIZE + 5000, MAX_CHUNK_SIZE + 6000)));
        assert.is(t.discord.stats().downloads - before, 1, "only the second chunk was downloaded from Discord");
    });
});

test("encrypted ranged GET fetches only the overlapping encryption records", async () => {
    await withApp(async (t) => {
        const data = makeData(MAX_CHUNK_SIZE + 3000, 50);
        assert.is((await request(t.baseUrl, "PUT", "/http/enc/big.bin", { body: data })).status, 201);
        assert.is(await settle(t.app, "/enc/big.bin"), "committed");
        assert.is(t.app.getFs().getFile("/enc/big.bin").encrypted, true);

        // Inside the second encryption record: only its ciphertext chunk is downloaded.
        let before = t.discord.stats().downloads;
        const inside = await request(t.baseUrl, "GET", "/http/enc/big.bin", {
            headers: { Range: `bytes=${MAX_CHUNK_SIZE + 1000}-${MAX_CHUNK_SIZE + 1999}` },
        });
        assert.is(inside.status, 206);
        assert.ok(inside.body.equals(data.subarray(MAX_CHUNK_SIZE + 1000, MAX_CHUNK_SIZE + 2000)));
        assert.is(t.discord.stats().downloads - before, 1, "only the chunk holding the second record was downloaded");

        // Crossing the record boundary downloads both records' chunks and still returns plaintext.
        before = t.discord.stats().downloads;
        const crossing = await request(t.baseUrl, "GET", "/http/enc/big.bin", {
            headers: { Range: `bytes=${MAX_CHUNK_SIZE - 500}-${MAX_CHUNK_SIZE + 500}` },
        });
        assert.is(crossing.status, 206);
        assert.ok(crossing.body.equals(data.subarray(MAX_CHUNK_SIZE - 500, MAX_CHUNK_SIZE + 501)));
        assert.is(t.discord.stats().downloads - before, 2, "both overlapping chunks were downloaded");
    }, { encryptPassword: "test-password" });
});

test("while Discord is slow, a ranged GET on the HTTP endpoint is served from the staged copy", async () => {
    await withApp(async (t) => {
        const release = t.discord.holdSends();
        const data = makeData(1024 * 1024, 48);
        assert.is((await request(t.baseUrl, "PUT", "/http/staged.bin", { body: data })).status, 201);
        assert.equal(filesChannelMessages(t.discord), [], "nothing reached Discord yet");

        const ranged = await request(t.baseUrl, "GET", "/http/staged.bin", { headers: { Range: "bytes=1000-1999" } });
        assert.is(ranged.status, 206);
        assert.ok(ranged.body.equals(data.subarray(1000, 2000)), "the staged copy serves the exact slice");

        release();
        await expectStagingEmpty(t.stagingDirectory);
        assert.ok((await request(t.baseUrl, "GET", "/http/staged.bin", {})).body.equals(data));
    });
});

test("small chunks: random ranged GETs on the HTTP endpoint download only overlapping chunks", async () => {
    await withApp(async (t) => {
        const data = makeData(5 * 1024 * 1024, 71);
        assert.is((await request(t.baseUrl, "PUT", "/http/small/r.bin", { body: data })).status, 201);
        assert.is(await settle(t.app, "/small/r.bin"), "committed");
        assert.is(t.app.getFs().getFile("/small/r.bin").chunks.length, Math.ceil(data.length / SMALL_CHUNK), "stored as 52 small chunks");

        const edge: Array<{ start: number; end: number }> = [
            { start: 0, end: 0 },
            { start: 0, end: SMALL_CHUNK - 1 },
            { start: SMALL_CHUNK - 1, end: SMALL_CHUNK },
            { start: SMALL_CHUNK, end: SMALL_CHUNK },
            { start: data.length - 1, end: data.length - 1 },
            { start: 0, end: data.length - 1 },
        ];
        const ranges = [...edge, ...randomRanges(makeRng(12345), data.length, 40, 3 * SMALL_CHUNK)];
        for (const { start, end } of ranges) {
            const before = t.discord.stats().downloads;
            const r = await request(t.baseUrl, "GET", "/http/small/r.bin", { headers: { Range: `bytes=${start}-${end}` } });
            assert.is(r.status, 206, `range ${start}-${end}`);
            assert.is(r.headers["content-range"], `bytes ${start}-${end}/${data.length}`);
            assert.ok(r.body.equals(data.subarray(start, end + 1)), `bytes ${start}-${end}`);
            assert.is(t.discord.stats().downloads - before, overlappingChunks(start, end, SMALL_CHUNK), `chunks for ${start}-${end}`);
        }

        const suffixStart = data.length - 12345;
        const before = t.discord.stats().downloads;
        const suffix = await request(t.baseUrl, "GET", "/http/small/r.bin", { headers: { Range: "bytes=-12345" } });
        assert.is(suffix.status, 206);
        assert.ok(suffix.body.equals(data.subarray(suffixStart)));
        assert.is(t.discord.stats().downloads - before, overlappingChunks(suffixStart, data.length - 1, SMALL_CHUNK));
    }, { chunkSize: SMALL_CHUNK });
});

test("small chunks: random ranged GETs via the panel root and WebDAV download only overlapping chunks", async () => {
    await withApp(async (t) => {
        const data = makeData(5 * 1024 * 1024, 72);
        assert.is((await request(t.baseUrl, "PUT", "/http/small/r.bin", { body: data })).status, 201);
        assert.is(await settle(t.app, "/small/r.bin"), "committed");

        const rng = makeRng(6789);
        for (const { start, end } of randomRanges(rng, data.length, 12, 2 * SMALL_CHUNK)) {
            const before = t.discord.stats().downloads;
            const r = await request(t.baseUrl, "GET", "/small/r.bin", { headers: { Range: `bytes=${start}-${end}` } });
            assert.is(r.status, 206, `panel-root range ${start}-${end}`);
            assert.ok(r.body.equals(data.subarray(start, end + 1)));
            assert.is(t.discord.stats().downloads - before, overlappingChunks(start, end, SMALL_CHUNK));
        }

        for (const { start, end } of randomRanges(rng, data.length, 12, 2 * SMALL_CHUNK)) {
            const before = t.discord.stats().downloads;
            const r = await request(t.baseUrl, "GET", "/dav/small/r.bin", { headers: { Range: `bytes=${start}-${end}` } });
            assert.is(r.status, 206, `webdav range ${start}-${end}`);
            assert.is(r.headers["content-range"], `bytes ${start}-${end}/${data.length}`);
            assert.ok(r.body.equals(data.subarray(start, end + 1)));
            assert.is(t.discord.stats().downloads - before, overlappingChunks(start, end, SMALL_CHUNK));
        }
    }, { chunkSize: SMALL_CHUNK });
});

test("small chunks: encrypted random ranged GETs download only overlapping records", async () => {
    await withApp(async (t) => {
        const data = makeData(5 * 1024 * 1024, 73);
        assert.is((await request(t.baseUrl, "PUT", "/http/enc/r.bin", { body: data })).status, 201);
        assert.is(await settle(t.app, "/enc/r.bin"), "committed");
        assert.is(t.app.getFs().getFile("/enc/r.bin").encrypted, true);

        // Sizes are plaintext sizes on both endpoints, even though records/chunks do not align.
        assert.is(Number((await request(t.baseUrl, "HEAD", "/http/enc/r.bin", {})).headers["content-length"]), data.length);
        assert.is(Number((await request(t.baseUrl, "HEAD", "/dav/enc/r.bin", {})).headers["content-length"]), data.length);

        const records = Math.ceil(data.length / SMALL_CHUNK);
        const savedRecord = SMALL_CHUNK + 16;
        const cipherSize = data.length + 16 * records;
        const expectedDownloads = (start: number, end: number): number => {
            const cipherStart = Math.floor(start / SMALL_CHUNK) * savedRecord;
            const cipherEnd = Math.min(cipherSize - 1, (Math.floor(end / SMALL_CHUNK) + 1) * savedRecord - 1);
            return Math.floor(cipherEnd / SMALL_CHUNK) - Math.floor(cipherStart / SMALL_CHUNK) + 1;
        };

        for (const { start, end } of randomRanges(makeRng(4242), data.length, 16, 2 * SMALL_CHUNK)) {
            const before = t.discord.stats().downloads;
            const r = await request(t.baseUrl, "GET", "/http/enc/r.bin", { headers: { Range: `bytes=${start}-${end}` } });
            assert.is(r.status, 206, `encrypted range ${start}-${end}`);
            assert.is(r.headers["content-range"], `bytes ${start}-${end}/${data.length}`);
            assert.ok(r.body.equals(data.subarray(start, end + 1)), `bytes ${start}-${end}`);
            assert.is(t.discord.stats().downloads - before, expectedDownloads(start, end), `chunks for ${start}-${end}`);
        }
    }, { chunkSize: SMALL_CHUNK, encryptPassword: "test-password" });
});

test("no unhandled rejections or uncaught exceptions in the web suite", () => {
    assert.equal(unhandledRejections, []);
    assert.equal(uncaughtExceptions, []);
});
