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
        assert.not.ok(html.includes('id="drop-overlay"'), "no full-screen upload overlay window (explorer-style target highlight instead)");
        assert.ok(html.includes('id="upload-panel"'), "upload progress panel");
        assert.ok(html.includes("/api/upload"), "client uploads through the panel endpoint");
        assert.ok(html.includes('id="btn-new-file"'), "new file button");
        assert.ok(html.includes('id="filter-input"'), "filter input");
        assert.ok(html.includes('id="delete-modal"'), "delete confirmation modal");
        assert.ok(html.includes('id="delete-confirm-input"'), "delete path input");
        assert.ok(html.includes('id="btn-delete-confirm"'), "delete first OK button");
        assert.ok(html.includes('id="delete-confirm-modal"'), "second delete confirmation modal");
        assert.ok(html.includes('id="btn-delete2-confirm"'), "delete second OK button");
        assert.ok(html.includes("data-delete"), "row delete buttons");
        assert.ok(html.includes("data-rename"), "row rename buttons");
        assert.ok(html.includes("data-copy"), "row copy buttons");
        assert.ok(html.includes("data-entry-path"), "draggable rows carry their path");
        assert.ok(html.includes("draggable"), "rows are draggable for move by dragging");
        assert.ok(html.includes("/api/move"), "client moves through the panel move endpoint");
        assert.ok(html.includes("/api/copy"), "client copies through the panel copy endpoint");
        assert.ok(html.includes("/api/delete"), "client deletes through the panel delete endpoint");
        assert.not.ok(html.includes('id="move-overlay"'), "no full-screen move overlay window either (explorer-style target highlight)");
        assert.ok(html.includes('draggable="false"'), "row links are not drag sources themselves, so the row drag is not hijacked as a link drag");
        assert.ok(html.includes("setDragImage"), "the dragged entry gets a drag ghost");
        assert.ok(html.includes("cleanupMoveDrag"), "one cleanup path removes every move-drag effect");
        assert.ok(html.includes("dnd-active"), "the grabbing cursor is scoped to an actual drag");
        assert.not.ok(html.includes("tr[data-entry-path] { cursor: grab; }"), "no grab hand on mere hover over rows");
        assert.ok(html.includes('id="preview-modal"'), "preview modal");
        assert.not.ok(html.includes('id="editor-modal"'), "no separate editor modal any more");
        assert.ok(html.includes('id="btn-preview-save"'), "preview window carries the editor Save button for text files");
        assert.ok(html.includes("codemirror"), "CodeMirror editor is embedded");
        assert.ok(html.includes('id="prompt-modal"'), "modal text prompts instead of window.prompt");
        assert.ok(html.includes('id="upload-confirm-modal"'), "upload preflight confirmation modal");
        assert.ok(html.includes('id="upload-confirm-overwrite"'), "overwrite opt-in in the preflight modal");
        assert.ok(html.includes("row-selected"), "multi-selection visual state");
        assert.ok(html.includes("internalClipboard"), "internal copy/cut clipboard");
        assert.ok(html.includes("clipboardData"), "OS clipboard paste (files) is handled");
        assert.ok(html.includes("pasteInternalClipboard"), "Ctrl+V pastes the internal clipboard");
        assert.ok(html.includes("downloadZip"), "ZIP downloads stream with progress");
        assert.ok(html.includes("data-preview"), "preview buttons on previewable rows");
        assert.not.ok(html.includes("data-edit"), "no separate Edit button: editing is enabled inside Preview for text files");
        assert.ok(html.includes("(parent folder)"), "the .. parent row is a move-up target");
        assert.ok(html.includes('id="btn-home"'), "Home button is a move target");
        assert.ok(html.includes("/api/conflicts"), "client preflight-checks destinations");
        assert.ok(html.includes("drop-target-conflict"), "conflicting drop targets are marked");
        assert.ok(html.includes('key === "Backspace"'), "Backspace navigates to the parent");
        assert.ok(html.includes("serverBytes"), "the panel shows the server's archiving counters in parallel with the native browser download");
        assert.ok(html.includes("suggestedPathFor"), "conflicts get an automatic new name");
        assert.ok(html.includes("scheduleTransfersAutoHide"), "the transfers window auto-closes when idle");
        assert.ok(html.includes("5000"), "auto-close after 5 s of inactivity");
        assert.ok(html.includes("internalDragActive"), "internal drags are flagged so the upload overlay never shows for them");
        assert.ok(html.includes("isExternalFilesDrag"), "the upload overlay is only for OS files dragged into the panel");
        assert.not.ok(html.includes("internalClipboard = null; }\n            folderNamesCache"), "navigation does not drop the internal clipboard");
        assert.ok(html.includes("highlightUploadZone"), "upload drag highlights the target zone explorer-style");
        assert.ok(html.includes("dblclick"), "double-click opens entries");
        assert.ok(html.includes("downloadEntryFile"), "files download without navigating the panel away");
        assert.not.ok(html.includes("window.location.href = urlForEntry"), "no static navigation for file downloads");
        assert.ok(html.includes("/api/zip-progress"), "client polls server-side archiving progress");
        assert.ok(html.includes("Archiving "), "transfers panel shows archiving state while zipping");
        assert.ok(html.includes('id="toasts"'), "status toast notifications");
        assert.ok(html.includes("function toast("), "toast helper for action outcomes");
        assert.ok(html.includes("data-download"), "every file row has a Download button");
        assert.ok(html.includes("user-select: none"), "rows do not text-select the whole window on click/drag");
        assert.not.ok(html.includes("showSaveFilePicker"), "ZIP saving is left to the browser's native download, not intercepted");
        assert.not.ok(html.includes("blobParts"), "the ZIP is not accumulated in browser memory");
        assert.ok(html.includes(".download = zipName"), "ZIP download is a native anchor download (visible in the browser Downloads UI)");
        assert.ok(html.includes('id="btn-preview-download"'), "preview window has a download button");
        assert.ok(html.includes("Download and preview"), "large non-media previews offer download-and-preview");
        assert.ok(html.includes("PREVIEW_SIZE_GATE"), "the 25 MB preview gate for text/PDF");
        assert.ok(html.includes("row-action-download"), "row Download buttons are green like Download ZIP");
        assert.ok(html.includes("max-width: 100vw"), "the page is capped at viewport width regardless of content");
        assert.ok(html.includes("table-scroll"), "the table is clipped to its card (overflow-x: hidden), never the whole window");
        assert.ok(html.includes("td svg"), "row icons have a fixed size and cannot stretch the layout");
        assert.ok(html.includes("row-actions-row"), "row actions stay on one line (no wrap)");
        assert.ok(html.includes("grid-template-columns: repeat(5, minmax(0, 1fr))"), "actions use five fixed slots so every row aligns on the same grid");
        assert.ok(html.includes("action-slot"), "absent actions render an empty slot instead of shifting the rest");
        assert.not.ok(html.includes("fitActionsColumn"), "no JS measuring hacks for the actions layout");
        assert.ok(html.includes('>Download</button>'), "action buttons keep their text labels");
        assert.ok(html.includes("preview-scroll"), "preview has its own styled scroll area");
        assert.ok(html.includes("preview-lineno"), "text previews show line numbers");
        assert.ok(html.includes('setAttribute("sandbox", "")'), "HTML previews render in a sandboxed iframe");
        assert.ok(html.includes('id="preview-meta"'), "preview header shows type and size");
        assert.ok(html.includes("closePreview"), "preview closes via Close, Escape and backdrop click");
        assert.ok(html.includes("TextDecoder"), "text previews stream-decode incrementally instead of downloading the whole file first");
        assert.ok(html.includes("renderTextPreviewStreamed"), "text preview renders lines as chunks arrive, with progress");
        assert.ok(html.includes("Loading preview…"), "media/PDF/HTML previews show a loading state until the element loads");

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

test("panel move API moves files and folders, renames, and refuses overwrites without overwrite=T", async () => {
    await withApp(async (t) => {
        const fileData = makeData(120 * 1024, 61);
        const nestedData = makeData(80 * 1024, 62);
        assert.is((await uploadViaPanel(t.baseUrl, "/move-src/a.txt", fileData)).status, 201);
        assert.is((await uploadViaPanel(t.baseUrl, "/move-src/sub/b.txt", nestedData)).status, 201);
        assert.is((await request(t.baseUrl, "MKCOL", "/dav/move-src/empty-dir", {})).status, 201);
        assert.is(await settle(t.app, "/move-src/a.txt"), "committed");
        assert.is(await settle(t.app, "/move-src/sub/b.txt"), "committed");

        const move = (from: string, to: string, overwrite?: boolean) =>
            request(t.baseUrl, "POST", `/api/move?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${overwrite ? "&overwrite=T" : ""}`, {});

        // A file moves into the subfolder (what dragging it onto the folder row sends).
        const movedFile = await move("/move-src/a.txt", "/move-src/sub/a.txt");
        assert.is(movedFile.status, 200);
        assert.is((JSON.parse(movedFile.body.toString()) as { moved: boolean }).moved, true);
        assert.is((JSON.parse(movedFile.body.toString()) as { overwritten: boolean }).overwritten, false);
        assert.ok(!t.app.getFs().existsSync("/move-src/a.txt"), "the old path is gone");
        assert.ok((await request(t.baseUrl, "GET", "/http/move-src/sub/a.txt", {})).body.equals(fileData));

        // A whole folder moves, including its files (and an empty subfolder would follow by rename).
        assert.is((await move("/move-src/sub", "/moved-sub")).status, 200);
        assert.ok(!t.app.getFs().existsSync("/move-src/sub"));
        assert.ok((await request(t.baseUrl, "GET", "/http/moved-sub/a.txt", {})).body.equals(fileData));
        assert.ok((await request(t.baseUrl, "GET", "/http/moved-sub/b.txt", {})).body.equals(nestedData));

        // Rename is a move within the same folder, through its alias endpoint.
        const renamed = await request(t.baseUrl, "POST", `/api/rename?from=${encodeURIComponent("/moved-sub/b.txt")}&to=${encodeURIComponent("/moved-sub/renamed.txt")}`, {});
        assert.is(renamed.status, 200);
        assert.ok((await request(t.baseUrl, "GET", "/http/moved-sub/renamed.txt", {})).body.equals(nestedData));

        // An empty folder moves too.
        assert.is((await move("/move-src/empty-dir", "/moved-empty")).status, 200);
        assert.ok(t.app.getFs().existsSync("/moved-empty") && t.app.getFs().statSync("/moved-empty").isDirectory());

        // Moving onto an existing path is refused without overwrite=T and leaves both files intact.
        assert.is((await uploadViaPanel(t.baseUrl, "/blocker.txt", Buffer.from("blocker"))).status, 201);
        assert.is((await uploadViaPanel(t.baseUrl, "/other.txt", Buffer.from("other-data"))).status, 201);
        assert.is(await settle(t.app, "/blocker.txt"), "committed");
        assert.is(await settle(t.app, "/other.txt"), "committed");
        assert.is((await move("/other.txt", "/blocker.txt")).status, 409, "existing destination without overwrite");
        assert.is((await request(t.baseUrl, "GET", "/http/blocker.txt", {})).body.toString(), "blocker");
        assert.is((await request(t.baseUrl, "GET", "/http/other.txt", {})).body.toString(), "other-data");

        const overwritten = await move("/other.txt", "/blocker.txt", true);
        assert.is(overwritten.status, 200);
        assert.is((JSON.parse(overwritten.body.toString()) as { overwritten: boolean }).overwritten, true);
        assert.is((await request(t.baseUrl, "GET", "/http/blocker.txt", {})).body.toString(), "other-data");
        assert.ok(!t.app.getFs().existsSync("/other.txt"));

        // Nonsense moves are refused: into itself, the root, a missing source, and no-op.
        assert.is((await move("/moved-sub", "/moved-sub/inner")).status, 400, "a folder into itself");
        assert.is((await move("/", "/root-copy")).status, 400, "the root cannot be moved");
        assert.is((await move("/no-such.txt", "/x.txt")).status, 404, "missing source");
        assert.is((await move("/moved-sub/a.txt", "/moved-sub/a.txt")).status, 400, "same source and destination");
    });
});

test("panel copy API copies files and folders byte for byte and refuses overwrites without overwrite=T", async () => {
    await withApp(async (t) => {
        const fileData = makeData(150 * 1024, 63);
        const nestedData = Buffer.from("nested copy content");
        assert.is((await uploadViaPanel(t.baseUrl, "/copy-src/f.bin", fileData)).status, 201);
        assert.is((await uploadViaPanel(t.baseUrl, "/copy-src/dir/g.txt", nestedData)).status, 201);
        assert.is((await request(t.baseUrl, "MKCOL", "/dav/copy-src/dir/empty", {})).status, 201);
        assert.is(await settle(t.app, "/copy-src/f.bin"), "committed");
        assert.is(await settle(t.app, "/copy-src/dir/g.txt"), "committed");

        const copy = (from: string, to: string, overwrite?: boolean) =>
            request(t.baseUrl, "POST", `/api/copy?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${overwrite ? "&overwrite=T" : ""}`, {});

        const copiedFile = await copy("/copy-src/f.bin", "/copy-dst/f.bin");
        assert.is(copiedFile.status, 200);
        assert.is((JSON.parse(copiedFile.body.toString()) as { copied: boolean }).copied, true);
        assert.is((JSON.parse(copiedFile.body.toString()) as { overwritten: boolean }).overwritten, false);
        assert.ok((await request(t.baseUrl, "GET", "/http/copy-dst/f.bin", {})).body.equals(fileData), "the copy has every byte");
        assert.ok((await request(t.baseUrl, "GET", "/http/copy-src/f.bin", {})).body.equals(fileData), "the source is intact");

        assert.is((await copy("/copy-src/dir", "/copy-dst/dir")).status, 200);
        assert.ok((await request(t.baseUrl, "GET", "/http/copy-dst/dir/g.txt", {})).body.equals(nestedData));
        assert.ok(t.app.getFs().existsSync("/copy-dst/dir/empty"), "empty subfolders are copied as folders");

        assert.is((await copy("/copy-src/f.bin", "/copy-dst/f.bin")).status, 409, "existing destination without overwrite");
        const overwritten = await copy("/copy-src/dir/g.txt", "/copy-dst/f.bin", true);
        assert.is(overwritten.status, 200);
        assert.is((JSON.parse(overwritten.body.toString()) as { overwritten: boolean }).overwritten, true);
        assert.ok((await request(t.baseUrl, "GET", "/http/copy-dst/f.bin", {})).body.equals(nestedData));

        assert.is((await copy("/copy-src/dir", "/copy-src/dir/inner")).status, 400, "a folder into itself");
        assert.is((await copy("/missing.txt", "/x.txt")).status, 404, "missing source");
    });

    // Encrypted sources stay encrypted in the copy (with the copy's own key material).
    await withApp(async (t) => {
        const data = makeData(90 * 1024, 64);
        assert.is((await uploadViaPanel(t.baseUrl, "/enc-src/a.bin", data)).status, 201);
        assert.is(await settle(t.app, "/enc-src/a.bin"), "committed");
        const copied = await request(t.baseUrl, "POST", `/api/copy?from=${encodeURIComponent("/enc-src/a.bin")}&to=${encodeURIComponent("/enc-dst/a.bin")}`, {});
        assert.is(copied.status, 200);
        assert.is(t.app.getFs().getFile("/enc-dst/a.bin").encrypted, true);
        assert.ok((await request(t.baseUrl, "GET", "/http/enc-dst/a.bin", {})).body.equals(data));
    }, { encryptPassword: "test-password" });
});

test("panel delete API removes files and folder trees, queues chunk deletion, and refuses the root", async () => {
    await withApp(async (t) => {
        assert.is((await uploadViaPanel(t.baseUrl, "/del/a.txt", Buffer.from("aaaa"))).status, 201);
        assert.is((await uploadViaPanel(t.baseUrl, "/del/sub/b.txt", Buffer.from("bbbb"))).status, 201);
        assert.is(await settle(t.app, "/del/a.txt"), "committed");
        assert.is(await settle(t.app, "/del/sub/b.txt"), "committed");
        assert.is(filesChannelMessages(t.discord).length, 2, "two attachments reached Discord");

        const del = (path: string) => request(t.baseUrl, "DELETE", "/api/delete?path=" + encodeURIComponent(path), {});

        const removedTree = await del("/del/sub");
        assert.is(removedTree.status, 200);
        assert.is((JSON.parse(removedTree.body.toString()) as { deleted: boolean }).deleted, true);
        assert.ok(!t.app.getFs().existsSync("/del/sub"), "the folder tree is gone");
        assert.is((await request(t.baseUrl, "GET", "/http/del/sub/b.txt", {})).status, 404);
        await flushDeletionQueue(t.app);
        assert.is(filesChannelMessages(t.discord).length, 1, "the deleted file's chunk was removed from Discord");

        assert.is((await del("/del/missing.txt")).status, 404, "missing path");
        assert.is((await del("/")).status, 403, "the root cannot be deleted");
        assert.ok(t.app.getFs().existsSync("/del/a.txt"), "refused deletes removed nothing");

        assert.is((await del("/del/a.txt")).status, 200);
        assert.ok(!t.app.getFs().existsSync("/del/a.txt"));
        await flushDeletionQueue(t.app);
        assert.equal(filesChannelMessages(t.discord), [], "all chunks are gone from Discord");

        // Deleting a file whose upload is still being flushed (Discord held back) must not resurrect it.
        const release = t.discord.holdSends();
        assert.is((await uploadViaPanel(t.baseUrl, "/del-staged/x.bin", makeData(200 * 1024, 65))).status, 201, "staged on disk, Discord still held");
        assert.ok(t.app.getStaging().getLive("/del-staged/x.bin"), "the upload is still flushing");
        assert.is((await del("/del-staged/x.bin")).status, 200);
        release();
        await expectStagingEmpty(t.stagingDirectory);
        assert.ok(!t.app.getFs().existsSync("/del-staged/x.bin"), "the deleted staged file did not come back");
        // A chunk that was already in flight when the delete landed is discarded by the aborted
        // flush and queued for deletion, exactly like a WebDAV DELETE of a staged upload.
        await flushDeletionQueue(t.app);
        await waitFor(() => filesChannelMessages(t.discord).length === 0, 5000, "the discarded chunk to be deleted from Discord");
        assert.equal(filesChannelMessages(t.discord), [], "nothing of the deleted staged upload remains in Discord");
    });
});

test("PUT /api/upload with an empty body creates an empty file (panel New file)", async () => {
    await withApp(async (t) => {
        const created = await uploadViaPanel(t.baseUrl, "/newdir/empty.txt", Buffer.alloc(0));
        assert.is(created.status, 201);
        assert.is(await settle(t.app, "/newdir/empty.txt"), "committed");

        const got = await request(t.baseUrl, "GET", "/http/newdir/empty.txt", {});
        assert.is(got.status, 200);
        assert.is(got.body.length, 0);
        const head = await request(t.baseUrl, "HEAD", "/http/newdir/empty.txt", {});
        assert.is(Number(head.headers["content-length"]), 0);
    });
});

test("POST /api/conflicts reports which destinations exist (panel upload/drop preflight)", async () => {
    await withApp(async (t) => {
        assert.is((await uploadViaPanel(t.baseUrl, "/cf/exists.txt", Buffer.from("12345"))).status, 201);
        assert.is((await request(t.baseUrl, "MKCOL", "/dav/cf/adir", {})).status, 201);
        assert.is(await settle(t.app, "/cf/exists.txt"), "committed");

        const check = (paths: string[]) => request(t.baseUrl, "POST", "/api/conflicts", {
            headers: { "Content-Type": "application/json" },
            body: Buffer.from(JSON.stringify({ paths }))
        });
        const r = await check(["/cf/exists.txt", "/cf/adir", "/cf/missing.txt", "/"]);
        assert.is(r.status, 200);
        const results = (JSON.parse(r.body.toString()) as { results: Array<{ path: string; exists: boolean; isFile: boolean; size: number | null }> }).results;
        assert.equal(results, [
            { path: "/cf/exists.txt", exists: true, isFile: true, size: 5 },
            { path: "/cf/adir", exists: true, isFile: false, size: null },
            { path: "/cf/missing.txt", exists: false, isFile: false, size: null },
            { path: "/", exists: true, isFile: false, size: null },
        ]);

        const bad = await request(t.baseUrl, "POST", "/api/conflicts", { body: Buffer.from("not json") });
        assert.is(bad.status, 400, "a malformed body is refused, not guessed");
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

        const asBrowserFile = await request(t.baseUrl, "GET", "/real.zip", { headers: { Accept: "text/html" } });
        assert.is(asBrowserFile.status, 200);
        assert.ok(asBrowserFile.body.equals(zipBytes), "browser GET of a real .zip file at the root serves the file itself, not a 404 and not the same-named folder archive");

        const asHead = await request(t.baseUrl, "HEAD", "/http/real.zip", {});
        assert.is(Number(asHead.headers["content-length"]), zipBytes.length);

        const asBrowser = await request(t.baseUrl, "GET", "/folder.zip", { headers: { Accept: "text/html" } });
        assert.is(asBrowser.status, 200);
        assert.ok(asBrowser.body.subarray(0, 2).equals(Buffer.from("PK")), "browser .zip download is still the folder archive");
        assert.is(Number(asBrowser.headers["x-uncompressed-size"]), 5, "the ZIP response carries the total uncompressed size of all files for the panel progress denominator");

        // Server-side archiving progress for the panel: a pid on the .zip request registers a job
        // the client polls while the archive streams.
        const withPid = await request(t.baseUrl, "GET", "/folder.zip?pid=progress1", { headers: { Accept: "text/html" } });
        assert.is(withPid.status, 200);
        let progress: { doneFiles: number; totalFiles: number; totalBytes: number; finished: boolean } | null = null;
        await waitFor(async () => {
            const p = await request(t.baseUrl, "GET", "/api/zip-progress?pid=progress1", {});
            if (p.status !== 200) return false;
            progress = JSON.parse(p.body.toString()) as typeof progress;
            return !!progress && progress.finished && progress.doneFiles === progress.totalFiles;
        }, 5000, "the zip progress job to finish");
        assert.ok(progress);
        assert.is(progress!.totalFiles, 1);
        assert.is(progress!.totalBytes, 5);
        assert.is((await request(t.baseUrl, "GET", "/api/zip-progress?pid=nope", {})).status, 404, "unknown zip jobs are 404");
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
