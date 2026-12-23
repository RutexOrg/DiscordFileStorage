import express from "express";
import archiver from "archiver";
import path from "path";
import { Readable } from "stream";

import DICloudApp from "../DICloudApp.js";
import { DiFSError, httpStatusForDiFSError } from "../fs/DiFSError.js";
import { diFSContext } from "../fs/DiFSContext.js";
import {
    escapeHtml,
    handleHttpUpload,
    isRcloneRequest,
    normalizeVirtualPath,
    redirectToDirectory,
    safeRequestPath,
    sendDirectoryListing,
    sendHttpFile,
    serveMountPath,
    wantsDirectoryListing,
} from "./HttpEndpoint.js";

/**
 * Registers the small HTTP file browser and the on-demand ZIP download on top of an express app.
 *
 * The ZIP route used to create a read stream for every file in the folder at once, which for a large
 * folder meant hundreds of open descriptors and concurrent Discord downloads. It now keeps a sliding
 * window of at most `zipConcurrency` streams in flight, refilling a slot the moment archiver has
 * consumed the file that held it (never waiting for a whole batch).
 */
export function registerWebPanel(
    app: DICloudApp,
    web: express.Application,
    relativePath: string,
    zipConcurrency?: number,
    httpPath: string = "http",
): void {
    const concurrency = Math.max(1, zipConcurrency || 5);

    // JSON listing endpoint used by the AJAX-driven UI.
    web.get("/api/list", async (req, res) => {
        // `path` arrives already decoded by the query parser: normalize without decoding again, or a
        // name that legitimately contains `%` would be corrupted.
        const requestedPath = normalizeVirtualPath((req.query.path as string) || "/");
        if (!requestedPath) {
            res.status(400).json({ error: "Invalid path" });
            return;
        }
        const dfs = app.getDiFS();
        if (dfs.type(requestedPath) === "missing") {
            res.status(404).json({ error: "Not found" });
            return;
        }
        // DiFS.list already reports a live upload's coming size instead of its placeholder's zero.
        const files = dfs.list(requestedPath);
        const parentPath = requestedPath.split("/").slice(0, -1).join("/") || "/";
        const folderSize = dfs.type(requestedPath) === "directory" ? dfs.stat(requestedPath).size : 0;
        res.json({
            path: requestedPath,
            parent: parentPath,
            size: folderSize,
            files: files.map((f) => ({ name: f.name, file: !!f.file, size: f.size, created: f.created, modified: f.modified })),
        });
    });

    // Simple provider/repair statistics for the panel: group mode, per-provider health (down after
    // repeated failures), boot-audit outcome and NAS copies still being repaired / given up.
    web.get("/api/providers", (_req, res) => {
        res.json(app.getProviderStats());
    });

    // Raw-body upload used by the panel UI: PUT /api/upload?path=/folder/name.bin with the file as the
    // body. The answer already arrives once the bytes are on disk (the provider flush continues in the
    // background, like for a WebDAV PUT), so the XHR upload progress tracks the network side.
    web.put("/api/upload", async (req, res) => {
        const targetPath = normalizeVirtualPath((req.query.path as string) || "");
        if (!targetPath) {
            res.status(400).json({ error: "Missing or invalid path" });
            return;
        }
        await handleHttpUpload(app, req, res, targetPath);
    });

    // Move (also used for rename) and copy for the panel UI: POST /api/move?from=/a/b.txt&to=/a/c.txt
    // and POST /api/copy?from=...&to=... — paths are the already-decoded query values, like /api/list.
    // Targets are never silently overwritten: without overwrite=T an existing destination is a 409, so
    // the client must ask the user first and only then retry with overwrite=T.
    const parseOverwrite = (value: unknown): boolean => {
        const text = String(Array.isArray(value) ? value[0] ?? "" : value ?? "").trim().toLowerCase();
        return text === "t" || text === "true" || text === "1";
    };
    const queryPath = (value: unknown): string => normalizeVirtualPath(String(Array.isArray(value) ? value[0] ?? "" : value ?? "")) ?? "";

    // POST /api/move, also aliased as /api/rename (a rename is a move within the same folder).
    const moveHandler: express.RequestHandler = async (req, res) => {
        try {
            const from = queryPath(req.query.from || req.query.source);
            const to = queryPath(req.query.to || req.query.destination || req.query.dest);
            if (!from || !to) {
                res.status(400).json({ error: "Missing or invalid from/to path" });
                return;
            }
            const { overwritten } = app.getDiFS().move(from, to, { overwrite: parseOverwrite(req.query.overwrite), context: diFSContext("panel") });
            res.status(200).json({ from, to, overwritten, moved: true });
        } catch (err) {
            sendPanelOperationError(res, err);
        }
    };
    web.post("/api/move", moveHandler);
    web.post("/api/rename", moveHandler);

    web.post("/api/copy", async (req, res) => {
        try {
            const from = queryPath(req.query.from || req.query.source);
            const to = queryPath(req.query.to || req.query.destination || req.query.dest);
            if (!from || !to) {
                res.status(400).json({ error: "Missing or invalid from/to path" });
                return;
            }
            const { overwritten } = await app.getDiFS().copy(from, to, { overwrite: parseOverwrite(req.query.overwrite), context: diFSContext("panel") });
            res.status(200).json({ from, to, overwritten, copied: true });
        } catch (err) {
            sendPanelOperationError(res, err);
        }
    });

    // Delete a file or a whole folder tree: DELETE (or POST) /api/delete?path=/folder/file.txt
    const deleteHandler: express.RequestHandler = async (req, res) => {
        try {
            const target = queryPath(req.query.path);
            if (!target) {
                res.status(400).json({ error: "Missing or invalid path" });
                return;
            }
            if (target === "/") {
                res.status(403).json({ error: "The root folder cannot be deleted" });
                return;
            }
            app.getDiFS().deleteTree(target, { recursive: true, context: diFSContext("panel") });
            res.status(200).json({ path: target, deleted: true });
        } catch (err) {
            sendPanelOperationError(res, err);
        }
    };
    web.delete("/api/delete", deleteHandler);
    web.post("/api/delete", deleteHandler);

    // Conflict preflight for the panel's drag & drop / paste upload flows: POST /api/conflicts with a
    // JSON body {"paths": ["/a/b.txt", ...]} answers which of those destinations already exist in the
    // virtual filesystem, so the client can show sizes and conflicts BEFORE anything is uploaded and
    // refuse the action (unless the user holds Shift / ticks overwrite) instead of silently replacing
    // files. The body is parsed by hand so this does not depend on a JSON body parser being mounted.
    web.post("/api/conflicts", async (req, res) => {
        try {
            const chunks: Buffer[] = [];
            for await (const chunk of req) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
            }
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { paths?: unknown };
            const requested = Array.isArray(parsed.paths) ? parsed.paths : [];
            const dfs = app.getDiFS();
            const results = requested.slice(0, 1000).map((value) => {
                const p = normalizeVirtualPath(String(value ?? "")) ?? "";
                const type = p ? dfs.type(p) : "missing";
                if (!p || type === "missing") {
                    return { path: p, exists: false, isFile: false, size: null as number | null };
                }
                const isFile = type === "file";
                let size: number | null = null;
                if (isFile) {
                    try { size = dfs.stat(p).size; } catch (e) { size = null; }
                }
                return { path: p, exists: true, isFile, size };
            });
            res.json({ results });
        } catch (err) {
            res.status(400).json({ error: "Invalid conflicts request" });
        }
    });

    // Server-side ZIP archiving progress, polled by the panel while a ZIP download streams: the
    // client asks for /api/zip-progress?pid=<id> (the id travels on the .zip request itself) and
    // gets files/bytes archived so far, straight from the archiver — timely and in sync with what
    // the server is actually doing, instead of guessing from bytes that survived the network.
    interface ZipProgressJob { doneFiles: number; doneBytes: number; totalFiles: number; totalBytes: number; finished: boolean }
    const zipProgressJobs = new Map<string, ZipProgressJob>();
    web.get("/api/zip-progress", (req, res) => {
        const pid = String(req.query.pid || "");
        const job = zipProgressJobs.get(pid);
        if (!pid || !job) {
            res.status(404).json({ error: "Unknown zip job" });
            return;
        }
        res.json({ pid, ...job });
    });

    // Dedicated plain-HTTP mount for rclone and curl (default /http, see HTTP_PATH). Registered before
    // the ZIP route so that a real file called `*.zip` is served as a file there, not as an archive.
    const mount = (httpPath || "").replace(/^\/+|\/+$/g, "");
    if (mount && mount !== relativePath) {
        const prefix = "/" + mount;
        web.use(prefix, async (req, res, next) => {
            const virtualPath = safeRequestPath(req.path);
            if (!virtualPath) {
                res.status(400).send("Invalid path");
                return;
            }
            try {
                await serveMountPath(app, req, res, virtualPath, prefix);
            } catch (err) {
                next(err);
            }
        });
    } else if (mount) {
        LogSafe("HTTP_PATH is the same as WEBDAV_PATH (/" + mount + "); the dedicated HTTP mount is disabled, the root endpoint still serves rclone.");
    }

    // ZIP download of a folder (or a single file). Streams are opened through a sliding window so that a
    // folder with hundreds of files never holds hundreds of open read streams / concurrent downloads,
    // while the window stays full: a finished download is replaced immediately.
    // HEAD and rclone requests are passed through: rclone asks for `*.zip` files by name and must get
    // the file itself (with its real size), not an archive of the same-named folder.
    web.get(/.*\.zip$/, async (req, res, next) => {
        if (req.method.toUpperCase() === "HEAD" || isRcloneRequest(req)) {
            next();
            return;
        }
        const requestedPath = safeRequestPath(req.path.endsWith(".zip") ? req.path.slice(0, -4) : req.path);
        if (!requestedPath) {
            res.status(400).send("Invalid path");
            return;
        }
        LogSafe("Requested zip path:", requestedPath);

        // A real file whose name ends in .zip (e.g. /logs.zip): serve the file itself via the
        // file handler below, do not hijack it as "archive the folder of the same name" (such
        // a folder cannot coexist with the file anyway). This was the browser 404 on /logs.zip
        // while the same file downloaded fine from the /http mount. Note the check is on the
        // FULL path including .zip, not on the stripped folder path.
        const dfs = app.getDiFS();
        const fullPath = safeRequestPath(req.path);
        if (fullPath && dfs.type(fullPath) === "file") {
            next();
            return;
        }

        if (dfs.type(requestedPath) === "missing") {
            res.status(404).send("Not found");
            return;
        }

        const zip = archiver("zip");
        zip.on("error", (err) => {
            LogSafe("Zip error:", err);
            if (!res.headersSent) {
                res.status(500).send("Zip failed");
            } else {
                res.destroy(err);
            }
        });

        res.setHeader("Content-Type", "application/zip");
        zip.pipe(res);

        const entries = dfs.listRecursiveFiles(requestedPath).map(({ path: filePath, file }) => ({
            name: filePath.replace(requestedPath, ""),
            path: filePath,
            file,
        }));
        // Total uncompressed size of everything in the archive, so the panel's ZIP progress can
        // show downloaded bytes out of the total of all files instead of a bare byte count.
        const totalUncompressed = entries.reduce((sum, entry) => {
            try { return sum + dfs.stat(entry.path).size; } catch (e) { return sum + (entry.file.size || 0); }
        }, 0);
        if (totalUncompressed > 0) {
            res.setHeader("X-Uncompressed-Size", String(totalUncompressed));
        }

        const zipPid = typeof req.query.pid === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(req.query.pid) ? req.query.pid : null;
        const zipJob: ZipProgressJob | null = zipPid ? { doneFiles: 0, doneBytes: 0, totalFiles: entries.length, totalBytes: totalUncompressed, finished: false } : null;
        if (zipPid && zipJob) {
            zipProgressJobs.set(zipPid, zipJob);
            zip.on("entry", () => { zipJob.doneFiles++; });
            const finishJob = () => {
                if (zipJob.finished) return;
                zipJob.finished = true;
                setTimeout(() => { zipProgressJobs.delete(zipPid); }, 15000).unref?.();
            };
            res.on("finish", finishJob);
            res.on("close", finishJob);
        }

        try {
            // Sliding window instead of batches: keep up to `concurrency` downloads/streams in flight and
            // open the next one the moment archiver has consumed (emitted the 'entry' for) any single one
            // of them — never wait for a whole batch of `concurrency` files to finish first.
            let consumed = 0;
            let awaited = 0;
            let zipFailed = false;
            const entryWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
            const activeStreams = new Set<Readable>();
            const onClientClose = () => {
                zipFailed = true;
                for (const stream of activeStreams) {
                    stream.destroy();
                }
                for (const waiter of entryWaiters.splice(0)) {
                    waiter.reject(new Error("Client disconnected while building zip"));
                }
            };
            zip.on("entry", () => {
                consumed++;
                entryWaiters.shift()?.resolve();
            });
            zip.on("error", () => {
                zipFailed = true;
                for (const waiter of entryWaiters.splice(0)) {
                    waiter.reject(new Error("Zip failed"));
                }
            });
            res.once("close", onClientClose);
            const waitForNextEntry = async (): Promise<void> => {
                while (consumed <= awaited) {
                    if (zipFailed) {
                        throw new Error("Zip failed");
                    }
                    await new Promise<void>((resolve, reject) => entryWaiters.push({ resolve, reject }));
                }
                awaited++;
            };

            let nextToOpen = 0;
            while (nextToOpen < entries.length || consumed < nextToOpen) {
                while (nextToOpen < entries.length && nextToOpen - consumed < concurrency && !zipFailed) {
                    const entry = entries[nextToOpen++];
                    // Pinned snapshot read: deleting/overwriting the path while the ZIP builds
                    // cannot pull chunks away from this entry.
                    const handle = await dfs.openReadSnapshot(entry.file);
                    const stream = handle.stream;
                    activeStreams.add(stream);
                    stream.once("close", () => {
                        activeStreams.delete(stream);
                        handle.close();
                    });
                    if (zipJob) {
                        stream.on("data", (chunk: Buffer) => { zipJob.doneBytes += chunk.length; });
                    }
                    zip.append(stream, { name: entry.name });
                }
                if (consumed < nextToOpen) {
                    await waitForNextEntry();
                }
            }
            res.removeListener("close", onClientClose);
        } catch (err) {
            LogSafe("Failed to build zip:", err);
            zip.abort();
            if (!res.headersSent) {
                res.status(500).send("Zip failed");
            }
            return;
        }

        zip.finalize();
    });

    // Raw-body upload straight onto the panel root: PUT /folder/name.bin (the same endpoint rclone
    // reads from). Parent folders are created as needed.
    web.put("/*", async (req, res, next) => {
        const virtualPath = safeRequestPath(req.path);
        if (!virtualPath || virtualPath.startsWith("/api/")) {
            next();
            return;
        }
        await handleHttpUpload(app, req, res, virtualPath);
    });

    // Everything else on the root: a file is served as itself (the direct-download URL the README
    // promises, and what rclone's http backend expects), a folder is either the panel page for
    // browsers or the rclone-parseable listing for rclone/curl.
    web.get("/*", async (req, res, next) => {
        const requestedPath = safeRequestPath(req.path);
        if (!requestedPath) {
            res.status(400).send("Invalid path");
            return;
        }
        LogSafe("Requested path:", requestedPath);

        if (app.getDiFS().type(requestedPath) === "missing") {
            res.status(404).send("Not found");
            return;
        }

        try {
            if (app.getDiFS().type(requestedPath) === "file") {
                await sendHttpFile(app, req, res, requestedPath);
                return;
            }

            if (wantsDirectoryListing(req)) {
                if (!req.path.endsWith("/") && requestedPath !== "/") {
                    redirectToDirectory(req, res, requestedPath, "");
                    return;
                }
                sendDirectoryListing(app, req, res, requestedPath);
                return;
            }

            res.send(buildShellHtml(relativePath));
        } catch (err) {
            next(err);
        }
    });
}

/** An expected panel-operation failure carrying the HTTP status the API should answer with. */
class PanelOperationError extends Error {
    constructor(public readonly status: number, message: string) {
        super(message);
    }
}

function sendPanelOperationError(res: express.Response, err: unknown): void {
    if (err instanceof PanelOperationError) {
        res.status(err.status).json({ error: err.message });
        return;
    }
    if (err instanceof DiFSError) {
        res.status(httpStatusForDiFSError(err)).json({ error: err.message });
        return;
    }
    LogSafe("Panel operation failed:", err);
    res.status(500).json({ error: err instanceof Error ? err.message : "Operation failed" });
}

function LogSafe(...args: unknown[]): void {
    // eslint-disable-next-line no-console
    console.log(...args);
}

function buildShellHtml(relativePath: string): string {
    const safeRelative = escapeHtml(relativePath);
    return `<!DOCTYPE html>
<html lang="en" class="h-full dark">
<head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DICloud Files</title>
    <script src="https://cdn.tailwindcss.com"></script>
    <script>
        tailwind.config = { darkMode: 'class' };
    </script>
    <link href="https://cdn.jsdelivr.net/npm/flowbite@2.5.2/dist/flowbite.min.css" rel="stylesheet" />
    <link href="https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/codemirror.min.css" rel="stylesheet" />
    <link href="https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/theme/material-darker.min.css" rel="stylesheet" />
    <script src="https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/codemirror.min.js"></script>
</head>
<body class="bg-[#0a0f1e] min-h-screen text-slate-100">
    <nav class="bg-[#0d1324]/90 backdrop-blur border-b border-[#1e293b] sticky top-0 z-10 shadow-lg shadow-black/30">
        <div class="max-w-screen-xl w-full min-w-0 flex flex-wrap items-center justify-between gap-3 mx-auto p-4">
            <a href="#/" data-nav="/" class="flex shrink-0 items-center space-x-3 rtl:space-x-reverse cursor-pointer">
                <span class="inline-flex items-center justify-center w-9 h-9 rounded-xl bg-gradient-to-br from-indigo-500 to-indigo-700 text-white shadow-md shadow-indigo-900/50 ring-1 ring-indigo-400/30">
                    ${cloudIcon()}
                </span>
                <span class="self-center text-lg font-bold tracking-tight">DICloud Files</span>
            </a>
            <div class="flex flex-wrap gap-1.5 min-w-0 justify-end">
                <button type="button" id="btn-home" data-nav="/" data-drop-path="/" class="nav-btn" title="Home — also a drop target for moving files here">
                    ${homeIcon()} Home
                </button>
                <button type="button" id="btn-parent" class="nav-btn">
                    ${parentIcon()} Parent
                </button>
                <button type="button" id="btn-refresh" class="nav-btn">
                    ${refreshIcon()} Refresh
                </button>
                <button type="button" id="btn-upload" class="nav-btn nav-btn-indigo">
                    ${uploadIcon()} Upload files
                </button>
                <button type="button" id="btn-upload-folder" class="nav-btn nav-btn-indigo">
                    ${folderUploadIcon()} Upload folder
                </button>
                <button type="button" id="btn-new-folder" class="nav-btn">
                    ${folderPlusIcon()} New folder
                </button>
                <button type="button" id="btn-new-file" class="nav-btn">
                    ${fileIcon()} New file
                </button>
                <input type="file" id="input-files" class="hidden" multiple />
                <input type="file" id="input-folder" class="hidden" multiple webkitdirectory directory />
                <a id="btn-zip" href="#" class="nav-btn nav-btn-emerald hidden">
                    ${downloadIcon()} Download ZIP
                </a>
            </div>
        </div>
    </nav>

    <div class="max-w-screen-xl w-full min-w-0 mx-auto p-4">
        <nav class="flex mb-3 items-center justify-between gap-3" aria-label="Breadcrumb">
            <ol id="breadcrumb" class="inline-flex flex-wrap items-center space-x-1 md:space-x-2 rtl:space-x-reverse text-sm font-medium text-slate-400 min-w-0">
                <li>/</li>
            </ol>
            <input type="search" id="filter-input" placeholder="Filter files…" class="shrink min-w-0 w-48 max-w-[40vw] rounded-lg bg-[#1e293b] border border-[#475569] px-2.5 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/40" />
        </nav>

        <div id="loading" class="hidden fixed left-1/2 top-[4.75rem] -translate-x-1/2 z-40 pointer-events-none flex items-center gap-2 rounded-full border border-indigo-500/40 bg-[#0f172a]/95 px-3.5 py-1.5 text-sm text-indigo-300 shadow-xl" aria-live="polite">
            <svg class="w-4 h-4 animate-spin" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"></path></svg>
            Loading…
        </div>
        <div class="table-scroll relative shadow-2xl sm:rounded-2xl border border-[#1e293b] bg-[#0f172a]/70 min-h-[60vh]">
            <table class="w-full text-sm text-left text-slate-400 table-fixed">
                <colgroup>
                    <col style="width:22%"><col style="width:7%"><col style="width:8%"><col style="width:11%"><col style="width:12%"><col style="width:40%">
                </colgroup>
                <thead class="text-xs text-slate-300 uppercase bg-slate-800/80">
                    <tr>
                        <th scope="col" class="px-6 py-3 cursor-pointer select-none whitespace-nowrap" data-sort="name">Name <span class="sort-ind" data-key="name"></span></th>
                        <th scope="col" class="px-6 py-3 cursor-pointer select-none whitespace-nowrap" data-sort="type">Type <span class="sort-ind" data-key="type"></span></th>
                        <th scope="col" class="px-6 py-3 text-right cursor-pointer select-none whitespace-nowrap" data-sort="size">Size <span class="sort-ind" data-key="size"></span></th>
                        <th scope="col" class="px-6 py-3 cursor-pointer select-none whitespace-nowrap" data-sort="created">Created <span class="sort-ind" data-key="created"></span></th>
                        <th scope="col" class="px-6 py-3 cursor-pointer select-none whitespace-nowrap" data-sort="modified">Modified <span class="sort-ind" data-key="modified"></span></th>
                        <th scope="col" class="px-6 py-3 text-right whitespace-nowrap">Actions</th>
                    </tr>
                </thead>
                <tbody id="listing">
                    <tr class="skeleton-row"><td colspan="6" class="px-6 py-4"><div class="h-4 rounded bg-slate-700/40 animate-pulse" style="width:40%"></div></td></tr><tr class="skeleton-row"><td colspan="6" class="px-6 py-4"><div class="h-4 rounded bg-slate-700/40 animate-pulse" style="width:47%"></div></td></tr><tr class="skeleton-row"><td colspan="6" class="px-6 py-4"><div class="h-4 rounded bg-slate-700/40 animate-pulse" style="width:54%"></div></td></tr><tr class="skeleton-row"><td colspan="6" class="px-6 py-4"><div class="h-4 rounded bg-slate-700/40 animate-pulse" style="width:61%"></div></td></tr><tr class="skeleton-row"><td colspan="6" class="px-6 py-4"><div class="h-4 rounded bg-slate-700/40 animate-pulse" style="width:68%"></div></td></tr><tr class="skeleton-row"><td colspan="6" class="px-6 py-4"><div class="h-4 rounded bg-slate-700/40 animate-pulse" style="width:75%"></div></td></tr><tr class="skeleton-row"><td colspan="6" class="px-6 py-4"><div class="h-4 rounded bg-slate-700/40 animate-pulse" style="width:82%"></div></td></tr><tr class="skeleton-row"><td colspan="6" class="px-6 py-4"><div class="h-4 rounded bg-slate-700/40 animate-pulse" style="width:89%"></div></td></tr>
                </tbody>
            </table>
        </div>
    </div>

    <div id="delete-modal" class="hidden fixed inset-0 z-50 bg-black/60 backdrop-blur-sm items-center justify-center p-4">
        <div class="w-full max-w-md rounded-2xl border border-[#1e293b] bg-[#0f172a] shadow-2xl p-5">
            <h2 class="text-base font-bold text-slate-100 mb-1">Delete <span id="delete-kind">file</span></h2>
            <p class="text-sm text-slate-400 mb-2">Type this path exactly to delete it:</p>
            <p id="delete-path" class="font-mono text-sm text-red-300 break-all rounded-lg bg-slate-800/70 border border-slate-700 px-3 py-2 mb-3"></p>
            <input type="text" id="delete-confirm-input" autocomplete="off" spellcheck="false" placeholder="Type the path above" class="w-full rounded-lg bg-[#1e293b] border border-[#475569] px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-red-500/40 mb-1" />
            <p id="delete-hint" class="text-xs text-slate-500 mb-4">The OK button stays disabled until the typed path matches exactly.</p>
            <div class="flex justify-end gap-2">
                <button type="button" id="btn-delete-cancel" class="nav-btn">Cancel</button>
                <button type="button" id="btn-delete-confirm" class="nav-btn" disabled>OK</button>
            </div>
        </div>
    </div>

    <div id="delete-confirm-modal" class="hidden fixed inset-0 z-50 bg-black/60 backdrop-blur-sm items-center justify-center p-4">
        <div class="w-full max-w-md rounded-2xl border border-[#1e293b] bg-[#0f172a] shadow-2xl p-5">
            <h2 class="text-base font-bold text-slate-100 mb-1">Are you sure?</h2>
            <p class="text-sm text-slate-400 mb-2">Delete this path for good?</p>
            <p id="delete-path-2" class="font-mono text-sm text-red-300 break-all rounded-lg bg-slate-800/70 border border-slate-700 px-3 py-2 mb-4"></p>
            <div class="flex justify-end gap-2">
                <button type="button" id="btn-delete2-cancel" class="nav-btn">Cancel</button>
                <button type="button" id="btn-delete2-confirm" class="nav-btn">OK</button>
            </div>
        </div>
    </div>

    <div id="prompt-modal" class="hidden fixed inset-0 z-50 bg-black/60 backdrop-blur-sm items-center justify-center p-4">
        <div class="w-full max-w-md rounded-2xl border border-[#1e293b] bg-[#0f172a] shadow-2xl p-5">
            <h2 id="prompt-title" class="text-base font-bold text-slate-100 mb-2"></h2>
            <p id="prompt-label" class="text-sm text-slate-400 mb-2"></p>
            <input type="text" id="prompt-input" autocomplete="off" spellcheck="false" class="w-full rounded-lg bg-[#1e293b] border border-[#475569] px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 mb-4" />
            <div class="flex justify-end gap-2">
                <button type="button" id="btn-prompt-cancel" class="nav-btn">Cancel</button>
                <button type="button" id="btn-prompt-ok" class="nav-btn nav-btn-indigo">OK</button>
            </div>
        </div>
    </div>

    <div id="upload-confirm-modal" class="hidden fixed inset-0 z-50 bg-black/60 backdrop-blur-sm items-center justify-center p-4">
        <div class="w-full max-w-lg rounded-2xl border border-[#1e293b] bg-[#0f172a] shadow-2xl p-5 max-h-[85vh] flex flex-col">
            <h2 id="upload-confirm-title" class="text-base font-bold text-slate-100 mb-1">Upload files?</h2>
            <p id="upload-confirm-sub" class="text-sm text-slate-400 mb-3"></p>
            <ul id="upload-confirm-list" class="overflow-y-auto divide-y divide-slate-800 rounded-lg border border-slate-700 mb-3"></ul>
            <label id="upload-confirm-overwrite-row" class="hidden items-center gap-2 text-sm text-red-300 mb-3 cursor-pointer">
                <input type="checkbox" id="upload-confirm-overwrite" class="accent-red-500" />
                <span>Overwrite existing files (or hold Shift and press Enter / click Upload)</span>
            </label>
            <p class="text-xs text-slate-500 mb-3">Press Enter to confirm, Esc to cancel. Conflicting names are saved under a new name automatically, unless overwrite is allowed (Shift).</p>
            <div class="flex justify-end gap-2">
                <button type="button" id="btn-upload-confirm-cancel" class="nav-btn">Cancel</button>
                <button type="button" id="btn-upload-confirm-ok" class="nav-btn nav-btn-indigo" disabled>Upload</button>
            </div>
        </div>
    </div>

    <div id="preview-modal" class="hidden fixed inset-0 z-50 bg-black/70 backdrop-blur-sm items-center justify-center p-4">
        <div class="w-full max-w-4xl rounded-2xl border border-[#1e293b] bg-[#0f172a] shadow-2xl p-5 flex flex-col" style="height:88vh">
            <div class="flex items-start justify-between gap-2 mb-3">
                <div class="min-w-0">
                    <h2 id="preview-title" class="text-base font-bold text-slate-100 truncate"></h2>
                    <div id="preview-meta" class="text-xs text-slate-500 truncate"></div>
                </div>
                <span class="flex gap-2 shrink-0">
                    <button type="button" id="btn-preview-download" class="nav-btn nav-btn-emerald shrink-0">Download</button>
                    <button type="button" id="btn-preview-save" class="nav-btn nav-btn-indigo shrink-0 hidden" disabled title="Save (Ctrl+S)">Save</button>
                    <button type="button" id="btn-preview-close" class="nav-btn shrink-0">Close</button>
                </span>
            </div>
            <div id="preview-body" class="preview-scroll flex-1 min-h-0 overflow-auto rounded-xl bg-[#020617] border border-slate-800"></div>
        </div>
    </div>

    <div id="toasts" class="fixed bottom-4 left-4 z-[60] space-y-2 w-80 max-w-[calc(100vw-2rem)] pointer-events-none"></div>

    <div id="upload-panel" class="hidden fixed bottom-4 right-4 z-30 w-80 max-w-[calc(100vw-2rem)] rounded-2xl border border-[#1e293b] bg-[#0f172a]/95 shadow-2xl overflow-hidden">
        <div class="flex items-center justify-between px-4 py-2.5 bg-slate-800/80 border-b border-[#1e293b]">
            <span class="text-sm font-semibold text-slate-200">Transfers</span>
            <button type="button" id="btn-upload-close" class="text-slate-400 hover:text-white text-lg leading-none px-1" title="Hide">&times;</button>
        </div>
        <ul id="upload-list" class="max-h-72 overflow-y-auto divide-y divide-slate-800"></ul>
    </div>

    <style>
        html, body { width: 100%; max-width: 100vw; overflow-x: hidden; }
        *, *::before, *::after { box-sizing: border-box; }
        svg { max-width: 100%; }
        img, video { max-width: 100%; }
        /* Icons must never stretch a layout: fixed small size everywhere (the hugeicons render
           without width/height otherwise), and flex items may shrink instead of overflowing. */
        .nav-btn svg, .row-link svg, td svg, th svg { width: 1.05rem; height: 1.05rem; flex: none; }
        td svg { width: 1.25rem; height: 1.25rem; }
        .table-scroll { overflow-x: hidden; max-width: 100%; }
        .nav-btn {
            display: inline-flex; align-items: center; gap: 0.3rem;
            color: #e2e8f0; background: #1e293b;
            border: 1px solid #475569; border-radius: 0.5rem;
            font-size: 0.75rem; font-weight: 600; white-space: nowrap;
            padding: 0.3rem 0.55rem;
            box-shadow: none; transition: background-color 0.15s, border-color 0.15s, color 0.15s;
            cursor: pointer;
        }
        @media (max-width: 640px) {
            .nav-btn { padding: 0.25rem 0.45rem; font-size: 0.7rem; }
        }
        .nav-btn:hover { background: #334155; border-color: #64748b; color: #fff; }
        .nav-btn:focus { outline: none; box-shadow: 0 0 0 3px rgba(99,102,241,0.35); }
        .nav-btn-emerald { color: #6ee7b7; border-color: #10b981; background: rgba(16,185,129,0.12); }
        .nav-btn-emerald:hover { background: rgba(16,185,129,0.22); color: #a7f3d0; }
        .nav-btn-indigo { color: #c7d2fe; border-color: #6366f1; background: rgba(99,102,241,0.14); }
        .nav-btn-indigo:hover { background: rgba(99,102,241,0.26); color: #e0e7ff; }
        .row-link { display: inline-flex; align-items: center; gap: 0.5rem; }
        /* No grab hand on mere hover: the grabbing cursor appears only while a drag is actually
           running (body.dnd-active, set on dragstart and removed by cleanupMoveDrag). */
        body.dnd-active, body.dnd-active * { cursor: grabbing !important; }
        tr.dragging { opacity: 0.45; }
        .drop-target { outline: 2px dashed rgba(99,102,241,0.8); outline-offset: -2px; background: rgba(99,102,241,0.12) !important; border-radius: 0.5rem; }
        .drop-target-conflict { outline: 2px dashed rgba(248,113,113,0.9); outline-offset: -2px; background: rgba(248,113,113,0.14) !important; border-radius: 0.5rem; }
        tr:selected, tr.row-selected { background: rgba(99,102,241,0.18) !important; box-shadow: inset 3px 0 0 #6366f1; }
        .row-selected { background: rgba(99,102,241,0.18) !important; }
        #preview-body img { max-width: 100%; max-height: 100%; object-fit: contain; }
        .preview-scroll { scrollbar-width: thin; scrollbar-color: #475569 #0f172a; }
        .preview-scroll::-webkit-scrollbar { width: 10px; height: 10px; }
        .preview-scroll::-webkit-scrollbar-thumb { background: #334155; border-radius: 999px; border: 2px solid #020617; }
        .preview-scroll::-webkit-scrollbar-track { background: transparent; }
        .preview-frame { width: 100%; height: 100%; min-height: 60vh; border: 0; background: #fff; display: block; }
        .preview-codeblock { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; line-height: 1.55; padding: 0.75rem 0; min-width: max-content; }
        .preview-line { display: flex; }
        .preview-line:hover { background: rgba(99,102,241,0.08); }
        .preview-lineno { width: 3.25rem; flex: none; text-align: right; padding-right: 0.75rem; margin-right: 0.75rem; color: #475569; user-select: none; border-right: 1px solid #1e293b; }
        .preview-code { white-space: pre; color: #e2e8f0; padding-right: 1rem; }
        /* Editor inside Preview must look like Preview itself: identical background, gutter,
           font and line height as the streamed code block above it. */
        #preview-body .CodeMirror { background: #020617; color: #e2e8f0; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; line-height: 1.55; height: 100%; }
        #preview-body .CodeMirror-gutters { background: #020617; border-right: 1px solid #1e293b; }
        #preview-body .CodeMirror-linenumber { color: #475569; }
        #preview-body .CodeMirror-cursor { border-left-color: #e2e8f0; }
        #preview-body .CodeMirror-selected { background: rgba(99,102,241,0.25); }
        #preview-body .CodeMirror-activeline-background { background: rgba(99,102,241,0.07); }
        .preview-center { display: flex; align-items: center; justify-content: center; min-height: 100%; padding: 1rem; }
        .CodeMirror { height: 100%; font-size: 13px; }
        #btn-upload-confirm-ok:disabled { opacity: 0.45; cursor: not-allowed; }
        .row-action { display: inline-flex; align-items: center; justify-content: center; width: 100%; height: 100%; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: #cbd5e1; border: 1px solid #475569; background: rgba(30,41,59,0.7); border-radius: 0.5rem; font-size: 0.6875rem; font-weight: 600; line-height: 1.4; padding: 0.2rem 0.45rem; cursor: pointer; white-space: nowrap; transition: background-color 0.15s, color 0.15s; }
        .row-action:hover { background: #334155; color: #fff; }
        .row-action-danger { color: #fca5a5; border-color: rgba(239,68,68,0.45); background: rgba(239,68,68,0.10); }
        .row-action-danger:hover { background: rgba(239,68,68,0.22); color: #fecaca; }
        /* Six fixed slots — Download/ZIP, URL, Preview, Rename, Copy, Delete. Every row uses
           the same grid, and a missing button leaves its slot empty, so the buttons that do
           exist sit at identical x positions and sizes in every row (both edges converge). */
        .row-actions-row { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 0.375rem; width: 100%; align-items: stretch; }
        .row-actions-row .zip-link { width: 100%; height: 100%; justify-content: center; }
        .action-slot { min-width: 0; min-height: 1px; }
        .row-action-download { color: #6ee7b7; border-color: rgba(16,185,129,0.45); background: rgba(16,185,129,0.10); }
        .row-action-download:hover { background: rgba(16,185,129,0.22); color: #a7f3d0; }
        .row-action-url { color: #c7d2fe; border-color: rgba(99,102,241,0.45); background: rgba(99,102,241,0.10); }
        .row-action-url:hover { background: rgba(99,102,241,0.22); color: #e0e7ff; }
        .url-split { display: flex; width: 100%; height: 100%; gap: 2px; min-width: 0; }
        .url-split .row-action { flex: 1 1 auto; padding-left: 0.25rem; padding-right: 0.25rem; }
        .url-split .url-caret { flex: 0 0 1.15rem; padding: 0; font-size: 0.6rem; }
        .url-menu { position: fixed; z-index: 70; min-width: 13rem; padding: 0.25rem; border: 1px solid #334155; border-radius: 0.65rem; background: #0f172a; box-shadow: 0 14px 34px rgba(0,0,0,0.55); }
        .url-menu button { display: flex; flex-direction: column; align-items: flex-start; width: 100%; padding: 0.4rem 0.55rem; border: 0; border-radius: 0.4rem; background: transparent; color: #cbd5e1; font-size: 0.72rem; font-weight: 600; text-align: left; cursor: pointer; }
        .url-menu button:hover, .url-menu button:focus { background: rgba(99,102,241,0.18); color: #fff; outline: none; }
        .url-menu .url-menu-note { margin-top: 0.1rem; color: #64748b; font-size: 0.62rem; font-weight: 500; }
        #btn-delete-confirm:disabled, #btn-delete2-confirm:disabled { opacity: 0.45; cursor: not-allowed; }
        #btn-delete-confirm:not(:disabled), #btn-delete2-confirm { color: #fecaca; border-color: rgba(239,68,68,0.5); background: rgba(239,68,68,0.14); }
        #btn-delete-confirm:not(:disabled):hover, #btn-delete2-confirm:hover { background: rgba(239,68,68,0.25); color: #fff; }
        .crumb-btn { color: #94a3b8; border-radius: 0.375rem; padding: 0.125rem 0.375rem; }
        tbody tr { user-select: none; -webkit-user-select: none; }
        body.dnd-active, body.dnd-active * { user-select: none !important; -webkit-user-select: none !important; }
        .toast { pointer-events: auto; cursor: pointer; border-radius: 0.75rem; border: 1px solid #334155; background: rgba(15,23,42,0.97); color: #e2e8f0; font-size: 0.75rem; padding: 0.5rem 0.75rem; box-shadow: 0 10px 25px rgba(0,0,0,0.45); animation: toastIn .18s ease both; }
        .toast-ok { border-color: rgba(16,185,129,0.55); }
        .toast-error { border-color: rgba(239,68,68,0.6); color: #fecaca; }
        .toast-info { border-color: rgba(99,102,241,0.55); }
        @keyframes toastIn { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
        .crumb-btn:hover { color: #e0e7ff; background: rgba(99,102,241,0.18); }
        .skeleton-row td { height: 3.5rem; }
        .row-fade { animation: rowFade .45s ease both; }
        @keyframes rowFade { from { opacity: 0; } to { opacity: 1; } }
        .nav-btn { transition: background-color .15s, border-color .15s, color .15s, transform .15s, box-shadow .15s; }
        .nav-btn:active { transform: translateY(1px) scale(.98); }
    </style>

    <script type="module">
        import Folder01Icon from 'https://unpkg.com/@hugeicons/core-free-icons@4.4.0/dist/esm/Folder01Icon.js';
        import Image01Icon from 'https://unpkg.com/@hugeicons/core-free-icons@4.4.0/dist/esm/Image01Icon.js';
        import Video01Icon from 'https://unpkg.com/@hugeicons/core-free-icons@4.4.0/dist/esm/Video01Icon.js';
        import MusicNote01Icon from 'https://unpkg.com/@hugeicons/core-free-icons@4.4.0/dist/esm/MusicNote01Icon.js';
        import Archive01Icon from 'https://unpkg.com/@hugeicons/core-free-icons@4.4.0/dist/esm/Archive01Icon.js';
        import CodeIcon from 'https://unpkg.com/@hugeicons/core-free-icons@4.4.0/dist/esm/CodeIcon.js';
        import Pdf01Icon from 'https://unpkg.com/@hugeicons/core-free-icons@4.4.0/dist/esm/Pdf01Icon.js';
        import File01Icon from 'https://unpkg.com/@hugeicons/core-free-icons@4.4.0/dist/esm/File01Icon.js';
        const REL = ${JSON.stringify(relativePath)};
        const WEBDAV_PATH = ${JSON.stringify(relativePath.replace(/^\/+|\/+$/g, ""))};
        function pathFromLocation() {
            let p = location.hash ? location.hash.slice(1) : (location.pathname || "/");
            try { p = decodeURIComponent(p); } catch (e) {}
            if (p === "") p = "/";
            return p;
        }
        let currentPath = pathFromLocation();
        let currentSize = 0;
        let sortKey = "name";
        let sortDir = 1; // 1 asc, -1 desc
        let lastListing = null;
        let draggedEntry = null;
        let internalDragActive = false;
        let uploadZoneSince = 0;
        const MOVE_TYPE = "application/x-dicloud-entry";
        // Selection + internal clipboard (Ctrl+C / Ctrl+X / Ctrl+V without leaving the panel).
        const selectedPaths = new Set();
        let anchorEntry = null;
        let lastOrder = [];
        let internalClipboard = null; // { mode: "copy" | "cut", paths: string[] }
        const folderNamesCache = new Map();
        let previewEditorInstance = null;
        let previewEditorTextarea = null;
        let previewEditing = false;
        let previewDirty = false;

        const tbody = document.getElementById("listing");
        const breadcrumb = document.getElementById("breadcrumb");
        const btnParent = document.getElementById("btn-parent");
        const btnRefresh = document.getElementById("btn-refresh");
        const btnZip = document.getElementById("btn-zip");
        const btnUpload = document.getElementById("btn-upload");
        const btnUploadFolder = document.getElementById("btn-upload-folder");
        const btnNewFolder = document.getElementById("btn-new-folder");
        const btnNewFile = document.getElementById("btn-new-file");
        const filterInput = document.getElementById("filter-input");
        const inputFiles = document.getElementById("input-files");
        const inputFolder = document.getElementById("input-folder");
        const uploadPanel = document.getElementById("upload-panel");
        const uploadList = document.getElementById("upload-list");
        const promptModal = document.getElementById("prompt-modal");
        const promptTitle = document.getElementById("prompt-title");
        const promptLabel = document.getElementById("prompt-label");
        const promptInput = document.getElementById("prompt-input");
        const uploadConfirmModal = document.getElementById("upload-confirm-modal");
        const uploadConfirmTitle = document.getElementById("upload-confirm-title");
        const uploadConfirmSub = document.getElementById("upload-confirm-sub");
        const uploadConfirmList = document.getElementById("upload-confirm-list");
        const uploadConfirmOverwriteRow = document.getElementById("upload-confirm-overwrite-row");
        const uploadConfirmOverwrite = document.getElementById("upload-confirm-overwrite");
        const uploadConfirmOk = document.getElementById("btn-upload-confirm-ok");
        const previewModal = document.getElementById("preview-modal");
        const previewTitle = document.getElementById("preview-title");
        const previewMeta = document.getElementById("preview-meta");
        const previewBody = document.getElementById("preview-body");

        function esc(s) {
            return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
        }

        function encodeVirtualPath(p) {
            return String(p || "/").split("/").filter(function (seg) { return seg.length > 0; })
                .map(function (seg) { return encodeURIComponent(seg); }).join("/");
        }
        function urlForEntry(p) { return "/" + encodeVirtualPath(p); }

        function absoluteEntryUrl(entryPath, format) {
            const origin = location.origin && location.origin !== "null"
                ? location.origin
                : (location.protocol + "//" + location.host);
            const path = urlForEntry(entryPath);
            if (format === "webdav" && WEBDAV_PATH) {
                return origin + "/" + WEBDAV_PATH + path;
            }
            return origin + path;
        }

        function copyTextToClipboard(text) {
            try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return legacyCopyText(text); });
                }
            } catch (e) {}
            return Promise.resolve(legacyCopyText(text));
        }

        function legacyCopyText(text) {
            try {
                const ta = document.createElement("textarea");
                ta.value = text;
                ta.setAttribute("readonly", "");
                ta.style.position = "fixed";
                ta.style.top = "-1000px";
                ta.style.opacity = "0";
                document.body.appendChild(ta);
                ta.select();
                const ok = document.execCommand("copy");
                ta.remove();
                return ok;
            } catch (e) {
                return false;
            }
        }

        function copyEntryUrl(entryPath, format) {
            const url = absoluteEntryUrl(entryPath, format);
            const label = format === "webdav" ? "WebDAV URL" : "HTTP GET URL";
            copyTextToClipboard(url).then(function (ok) {
                if (ok) toast("Copied " + label + ": " + url, "ok");
                else toast("Could not copy URL: " + url, "error");
            });
        }

        let urlMenuEl = null;
        function closeUrlMenu() {
            if (urlMenuEl) {
                urlMenuEl.remove();
                urlMenuEl = null;
            }
        }
        function openUrlMenu(anchor, entryPath) {
            closeUrlMenu();
            const menu = document.createElement("div");
            menu.className = "url-menu";
            menu.setAttribute("role", "menu");
            const options = [
                { format: "http", label: "HTTP GET URL", note: "Direct download (default)" },
                { format: "webdav", label: "WebDAV URL", note: "Full URL including protocol" }
            ];
            options.forEach(function (opt) {
                const item = document.createElement("button");
                item.type = "button";
                item.setAttribute("role", "menuitem");
                item.setAttribute("data-url-format", opt.format);
                const title = document.createElement("span");
                title.textContent = opt.label;
                const note = document.createElement("span");
                note.className = "url-menu-note";
                note.textContent = opt.note;
                item.appendChild(title);
                item.appendChild(note);
                item.addEventListener("click", function (ev) {
                    ev.stopPropagation();
                    closeUrlMenu();
                    copyEntryUrl(entryPath, opt.format);
                });
                menu.appendChild(item);
            });
            document.body.appendChild(menu);
            const rect = anchor.getBoundingClientRect();
            const menuWidth = menu.offsetWidth || 208;
            const menuHeight = menu.offsetHeight || 84;
            let left = Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8);
            left = Math.max(8, left);
            let top = rect.bottom + 4;
            if (top + menuHeight > window.innerHeight - 8) {
                top = Math.max(8, rect.top - menuHeight - 4);
            }
            menu.style.left = left + "px";
            menu.style.top = top + "px";
            urlMenuEl = menu;
        }
        document.addEventListener("click", function (e) {
            if (urlMenuEl && !(e.target && urlMenuEl.contains(e.target))) closeUrlMenu();
        });
        document.addEventListener("keydown", function (e) {
            if (e.key === "Escape") closeUrlMenu();
        });

        // Download a file without navigating the panel away: a synthetic anchor with the
        // download attribute. The panel never does a static navigation — the only URL state
        // is the #hash used for back/forward.
        // Short status notifications for every user action (ok / error / info), auto-dismissed.
        // Clicking a toast dismisses it immediately.
        function toast(message, kind) {
            const box = document.getElementById("toasts");
            if (!box) return;
            const el = document.createElement("div");
            el.className = "toast toast-" + (kind || "info");
            el.textContent = message;
            el.addEventListener("click", function () { el.remove(); });
            box.appendChild(el);
            while (box.children.length > 4) box.firstChild.remove();
            setTimeout(function () { if (el.parentNode) el.remove(); }, kind === "error" ? 6000 : 3500);
        }

        function downloadEntryFile(entryPath) {
            toast("Downloading " + entryPath, "info");
            const a = document.createElement("a");
            a.href = urlForEntry(entryPath);
            a.download = baseNameOf(entryPath);
            document.body.appendChild(a);
            a.click();
            a.remove();
        }

        function isTypingTarget(e) {
            const t = e && e.target;
            return !!(t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable ||
                (t.closest && t.closest(".CodeMirror"))));
        }
        function isAnyModalOpen() {
            return [promptModal, uploadConfirmModal, previewModal,
                document.getElementById("delete-modal"), document.getElementById("delete-confirm-modal")]
                .some(function (el) { return el && !el.classList.contains("hidden"); });
        }

        async function checkConflicts(paths) {
            const map = new Map();
            if (!paths.length) return map;
            try {
                const r = await fetch("/api/conflicts", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ paths: paths })
                });
                if (!r.ok) return map;
                const j = await r.json();
                (j.results || []).forEach(function (res) { map.set(res.path, res); });
            } catch (e) {}
            return map;
        }

        /* Automatic free-name suggestion for conflicts: "file.txt" → "file (1).txt" → "file (2).txt"
           (and "folder" → "folder (1)"), skipping names that exist on the server and names already
           used inside the same batch. Returns { conflicts, suggestions } keyed by destination path. */
        function splitBaseName(name) {
            const dot = String(name || "").lastIndexOf(".");
            if (dot > 0) return { stem: String(name).slice(0, dot), ext: String(name).slice(dot) };
            return { stem: String(name || ""), ext: "" };
        }
        function suggestedPathFor(dest, taken) {
            const dirIdx = String(dest).lastIndexOf("/");
            const dir = dirIdx >= 0 ? String(dest).slice(0, dirIdx) : "";
            const parts = splitBaseName(String(dest).slice(dirIdx + 1));
            for (let n = 1; n < 10000; n++) {
                const candidate = (dir ? dir + "/" : "") + parts.stem + " (" + n + ")" + parts.ext;
                if (!taken.has(candidate)) return candidate;
            }
            return dest;
        }
        async function suggestDestNames(destPaths) {
            const conflicts = await checkConflicts(destPaths);
            const taken = new Set();
            conflicts.forEach(function (c, p) { if (c && c.exists) taken.add(p); });
            const suggestions = new Map();
            const seen = new Set();
            for (const dest of destPaths) {
                const c = conflicts.get(dest);
                if ((c && c.exists) || seen.has(dest)) {
                    const suggestion = suggestedPathFor(dest, taken);
                    suggestions.set(dest, suggestion);
                    taken.add(suggestion);
                }
                seen.add(dest);
            }
            return { conflicts: conflicts, suggestions: suggestions };
        }

        /* Generic text prompt modal (replaces window.prompt, which can be blocked or lose focus):
           resolves with the typed text, or null on cancel/Esc. Enter confirms. */
        let promptResolve = null;
        function askText(title, label, initial) {
            return new Promise(function (resolve) {
                promptResolve = resolve;
                promptTitle.textContent = title || "";
                promptLabel.textContent = label || "";
                promptInput.value = initial || "";
                showModal(promptModal);
                setTimeout(function () { promptInput.focus(); promptInput.select(); }, 0);
            });
        }
        function settlePrompt(value) {
            if (!promptResolve) return;
            const resolve = promptResolve;
            promptResolve = null;
            hideModal(promptModal);
            resolve(value);
        }
        document.getElementById("btn-prompt-cancel").addEventListener("click", function () { settlePrompt(null); });
        document.getElementById("btn-prompt-ok").addEventListener("click", function () { settlePrompt(promptInput.value); });
        promptInput.addEventListener("keydown", function (e) {
            if (e.key === "Enter") { e.preventDefault(); settlePrompt(promptInput.value); }
            if (e.key === "Escape") { e.preventDefault(); settlePrompt(null); }
        });

        /* Preflight confirmation for uploads / pastes / drag & drop: lists every item with its
           size and destination, flags conflicts, and refuses to confirm while a conflict exists
           unless overwrite is allowed (checkbox, or Shift+Enter / Shift+click). Resolves to
           { overwrite: boolean } or null when cancelled. Enter confirms. */
        let uploadConfirmResolve = null;
        let uploadConfirmRerenderFn = null;
        function renderUploadConfirmLines(lines) {
            uploadConfirmList.innerHTML = (lines || []).map(function (line) {
                const badge = line.badge
                    ? '<span class="ml-2 text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40">' + esc(line.badge) + "</span>"
                    : line.conflict
                    ? '<span class="ml-2 text-[10px] font-bold px-1.5 py-0.5 rounded bg-red-500/20 text-red-300 ring-1 ring-red-500/40">CONFLICT' + (line.conflictSize != null ? " · exists " + line.conflictSize : "") + "</span>"
                    : "";
                return '<li class="px-3 py-2"><div class="text-xs text-slate-200 break-all">' + esc(line.main) + badge + "</div>" +
                    (line.detail ? '<div class="text-[11px] text-slate-500 break-all">' + esc(line.detail) + "</div>" : "") + "</li>";
            }).join("");
        }
        function askUploadConfirm(opts) {
            return new Promise(function (resolve) {
                uploadConfirmResolve = resolve;
                uploadConfirmRerenderFn = opts.rerenderLines || null;
                uploadConfirmTitle.textContent = opts.title || "Are you sure?";
                uploadConfirmSub.textContent = opts.sub || "";
                renderUploadConfirmLines(opts.lines || []);
                const hasConflict = (opts.lines || []).some(function (l) { return l.conflict; });
                const showOverwrite = opts.showOverwrite != null ? opts.showOverwrite : hasConflict;
                uploadConfirmOverwriteRow.classList.toggle("hidden", !showOverwrite);
                uploadConfirmOverwriteRow.classList.toggle("flex", showOverwrite);
                uploadConfirmOverwrite.checked = !!opts.startOverwrite;
                uploadConfirmOk.textContent = opts.confirmLabel || "Upload";
                uploadConfirmOk.disabled = true;
                showModal(uploadConfirmModal);
                refreshUploadConfirmOk(hasConflict);
            });
        }
        function refreshUploadConfirmOk(hasConflict) {
            const overwrite = uploadConfirmOverwrite.checked;
            uploadConfirmOk.disabled = hasConflict && !overwrite;
        }
        function settleUploadConfirm(value) {
            if (!uploadConfirmResolve) return;
            const resolve = uploadConfirmResolve;
            uploadConfirmResolve = null;
            uploadConfirmRerenderFn = null;
            hideModal(uploadConfirmModal);
            resolve(value);
        }
        uploadConfirmOverwrite.addEventListener("change", function () {
            if (uploadConfirmRerenderFn) {
                // Caller re-renders the lines for the new mode (auto-renamed vs overwrite) and
                // reports whether anything still blocks confirmation.
                const blocking = uploadConfirmRerenderFn(uploadConfirmOverwrite.checked);
                refreshUploadConfirmOk(!!blocking);
                return;
            }
            const hasConflict = !!uploadConfirmList.querySelector(".bg-red-500\\/20");
            refreshUploadConfirmOk(hasConflict);
        });
        document.getElementById("btn-upload-confirm-cancel").addEventListener("click", function () { settleUploadConfirm(null); });
        uploadConfirmOk.addEventListener("click", function (e) {
            if (uploadConfirmOk.disabled && !e.shiftKey) return;
            settleUploadConfirm({ overwrite: uploadConfirmOverwrite.checked || !!e.shiftKey });
        });
        uploadConfirmModal.addEventListener("keydown", function (e) {
            if (e.key === "Enter") {
                e.preventDefault();
                if (!uploadConfirmOk.disabled || e.shiftKey) {
                    settleUploadConfirm({ overwrite: uploadConfirmOverwrite.checked || e.shiftKey });
                }
            }
            if (e.key === "Escape") { e.preventDefault(); settleUploadConfirm(null); }
        });

        function askConfirm(title, message) {
            return askUploadConfirm({ title: title, sub: message, lines: [], confirmLabel: "OK" })
                .then(function (v) { return !!v; });
        }

        /* Preview + editor. Preview is a small built-in modal in the panel's own style (image,
           video, audio, PDF, or plain text); the editor is CodeMirror 5 from CDN (a single mature
           script, dark theme matched to the panel, with syntax modes loaded on demand) and falls
           back to a plain textarea when the CDN is unreachable. Saving goes through the same
           PUT /api/upload pipeline as every other upload. */
        function extOf(name) {
            const parts = String(name || "").toLowerCase().split(".");
            return parts.length > 1 ? parts.pop() : "";
        }
        function previewKindFor(name) {
            const ext = extOf(name);
            if (["png","jpg","jpeg","gif","webp","svg","bmp","ico","avif"].indexOf(ext) >= 0) return "image";
            if (["mp4","webm","mov","m4v"].indexOf(ext) >= 0) return "video";
            if (["mp3","wav","ogg","m4a","flac"].indexOf(ext) >= 0) return "audio";
            if (ext === "pdf") return "pdf";
            if (ext === "html" || ext === "htm") return "html";
            if (isEditableName(name)) return "text";
            return null;
        }
        function isEditableName(name) {
            const ext = extOf(name);
            return ["txt","md","markdown","json","js","mjs","ts","tsx","jsx","py","go","rs","java","c","h","cc","cpp","hpp","cs","css","scss","html","htm","xml","svg","yml","yaml","ini","log","csv","sh","bash","toml","sql","php","rb","pl","lua","vue"].indexOf(ext) >= 0;
        }
        let currentPreviewPath = null;
        let previewObjectUrl = null;
        const PREVIEW_SIZE_GATE = 25 * 1024 * 1024;
        /* Native preview handlers by MIME type: formats the browser loads itself through a
           src attribute (media players, images, the built-in PDF viewer, HTML rendering)
           must NOT be fetched by JS first — the browser streams them (range requests,
           progressive rendering, its own buffering/controls). JS fetching with a progress
           bar is only for text, which has to be decoded and edited in the page. */
        function makeAudioPreviewEl() {
            const el = document.createElement("audio");
            el.controls = true;
            el.preload = "metadata";
            return el;
        }
        function makeVideoPreviewEl() {
            const el = document.createElement("video");
            el.controls = true;
            el.preload = "metadata";
            el.style.maxWidth = "100%";
            el.style.maxHeight = "100%";
            return el;
        }
        function makeImagePreviewEl(url, entryPath) {
            const el = document.createElement("img");
            el.alt = baseNameOf(entryPath);
            return el;
        }
        function makePdfPreviewEl() {
            const el = document.createElement("iframe");
            el.className = "preview-frame";
            el.title = "PDF preview";
            return el;
        }
        function makeHtmlPreviewEl() {
            const el = document.createElement("iframe");
            el.className = "preview-frame";
            el.title = "HTML preview";
            el.setAttribute("sandbox", "");
            return el;
        }
        const PREVIEW_MIME_HANDLERS = {
            "image/png": makeImagePreviewEl, "image/jpeg": makeImagePreviewEl, "image/gif": makeImagePreviewEl,
            "image/webp": makeImagePreviewEl, "image/svg+xml": makeImagePreviewEl, "image/bmp": makeImagePreviewEl,
            "image/avif": makeImagePreviewEl, "image/x-icon": makeImagePreviewEl, "image/vnd.microsoft.icon": makeImagePreviewEl,
            "audio/mpeg": makeAudioPreviewEl, "audio/mp3": makeAudioPreviewEl, "audio/wav": makeAudioPreviewEl,
            "audio/x-wav": makeAudioPreviewEl, "audio/ogg": makeAudioPreviewEl, "audio/mp4": makeAudioPreviewEl,
            "audio/flac": makeAudioPreviewEl, "audio/webm": makeAudioPreviewEl,
            "video/mp4": makeVideoPreviewEl, "video/webm": makeVideoPreviewEl, "video/quicktime": makeVideoPreviewEl,
            "video/x-m4v": makeVideoPreviewEl, "video/ogg": makeVideoPreviewEl,
            "application/pdf": makePdfPreviewEl,
            "text/html": makeHtmlPreviewEl
        };
        const PREVIEW_MIME_BY_EXT = {
            png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
            svg: "image/svg+xml", bmp: "image/bmp", avif: "image/avif", ico: "image/x-icon",
            mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", flac: "audio/flac",
            mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", m4v: "video/x-m4v",
            pdf: "application/pdf", html: "text/html", htm: "text/html"
        };
        function nativePreviewElementFor(entryPath) {
            const handler = PREVIEW_MIME_HANDLERS[PREVIEW_MIME_BY_EXT[extOf(entryPath)] || ""];
            return handler ? handler(null, entryPath) : null;
        }
        function mountNativePreviewElement(el, centered, url) {
            const holder = document.createElement("div");
            holder.className = centered ? "preview-center" : "";
            if (!centered) holder.style.height = "100%";
            holder.appendChild(el);
            previewBody.innerHTML = "";
            previewBody.appendChild(holder);
            // src only after insertion: a detached iframe never starts loading, and the
            // element is visible immediately (the browser shows its own loading state).
            el.src = url;
        }
        async function renderTextPreviewStreamed(url, entryPath, expectedSize) {
            previewBody.innerHTML =
                '<div id="preview-progress-header" class="px-4 pt-3 pb-2 border-b border-slate-800">' +
                '<div class="h-1.5 rounded-full bg-slate-800 overflow-hidden mb-1.5"><div id="preview-dl-bar" class="h-full bg-emerald-500 transition-all" style="width:0%"></div></div>' +
                '<div id="preview-dl-text" class="text-[11px] text-slate-500">Downloading…</div></div>' +
                '<div id="preview-text-lines" class="preview-codeblock"></div>';
            const host = document.getElementById("preview-text-lines");
            const r = await fetch(url);
            if (!r.ok || !r.body) throw new Error("HTTP " + r.status);
            const total = Number(r.headers.get("content-length") || 0) || expectedSize || 0;
            const reader = r.body.getReader();
            const decoder = new TextDecoder();
            let loaded = 0;
            let buffer = "";
            const fullParts = [];
            let lineNo = 0;
            let appendedChars = 0;
            let truncated = false;
            const appendLine = function (line) {
                lineNo++;
                appendedChars += line.length + 1;
                const row = document.createElement("div");
                row.className = "preview-line";
                const no = document.createElement("span");
                no.className = "preview-lineno";
                no.textContent = String(lineNo);
                const code = document.createElement("span");
                code.className = "preview-code";
                code.textContent = line.length ? line : " ";
                row.appendChild(no);
                row.appendChild(code);
                host.appendChild(row);
                fullParts.push(line);
            };
            const updateProgress = function () {
                const bar = document.getElementById("preview-dl-bar");
                const txt = document.getElementById("preview-dl-text");
                if (bar) bar.style.width = (total > 0 ? Math.min(100, Math.round(loaded / total * 100)) : 0) + "%";
                if (txt) txt.textContent = fmtBytes(loaded) + (total > 0 ? " / " + fmtBytes(total) : "") + " downloaded";
            };
            let jsonText = extOf(entryPath) === "json";
            let allText = jsonText ? "" : null;
            for (;;) {
                const chunk = await reader.read();
                if (chunk.done) break;
                loaded += chunk.value.length;
                updateProgress();
                const text = decoder.decode(chunk.value, { stream: true });
                if (jsonText) {
                    allText += text;
                    if (allText.length > 200000) { truncated = true; await reader.cancel(); break; }
                    continue;
                }
                buffer += text;
                let nl = buffer.indexOf("\\n");
                const batch = [];
                while (nl >= 0) {
                    batch.push(buffer.slice(0, nl));
                    buffer = buffer.slice(nl + 1);
                    nl = buffer.indexOf("\\n");
                }
                for (const line of batch) {
                    appendLine(line);
                    if (appendedChars > 200000) { truncated = true; break; }
                }
                if (truncated) { await reader.cancel(); break; }
            }
            if (jsonText && !truncated) {
                const tail = decoder.decode();
                if (tail) allText += tail;
            } else if (!jsonText) {
                buffer += decoder.decode();
                if (!truncated && buffer.length) appendLine(buffer.replace(/\\r$/, ""));
                if (truncated) appendLine("… truncated — use Download for the full file");
            }
            if (jsonText && truncated) appendLine("… truncated (use Download for the full file)");
            // A fully-consumed stream delivered the whole body: reconcile the counter with the
            // advertised total so the final label never sticks at e.g. "260 / 273" after the
            // last chunk was already rendered.
            if (!truncated && total > 0) loaded = total;
            const txt = document.getElementById("preview-dl-text");
            if (txt) txt.textContent = truncated ? "Preview truncated — use Download for the full file." : "Loaded " + fmtBytes(loaded) + (total > 0 ? " / " + fmtBytes(total) : "");
            const bar = document.getElementById("preview-dl-bar");
            if (bar) bar.style.width = "100%";
            // Fully downloaded and not truncated: swap the streamed line view for the editor
            // in the same preview window (progress header stays visible above it).
            if (!truncated && currentPreviewPath === entryPath) {
                await mountPreviewEditor(jsonText ? allText : fullParts.join("\\n"), entryPath);
            }
        }
        async function renderPreviewContent(kind, url, entryPath, blobText, expectedSize) {
            const nativeEl = nativePreviewElementFor(entryPath);
            if (nativeEl) {
                mountNativePreviewElement(nativeEl, kind !== "pdf" && kind !== "html", url);
            } else if (blobText != null) {
                // Whole file already downloaded (large-file gate): go straight to the editor
                // in the preview window with the full text.
                await mountPreviewEditor(blobText, entryPath);
            } else {
                await renderTextPreviewStreamed(url, entryPath, expectedSize || null);
            }
        }
        async function downloadWholeForPreview(entryPath, kind, size) {
            const url = urlForEntry(entryPath);
            previewBody.innerHTML =
                '<div class="preview-center"><div class="w-full max-w-md text-center">' +
                '<div class="text-sm text-slate-300 mb-3">Downloading ' + esc(baseNameOf(entryPath)) + " (" + fmtBytes(size) + ")…</div>" +
                '<div class="h-2 rounded-full bg-slate-700 overflow-hidden mb-2"><div id="preview-dl-bar" class="h-full bg-emerald-500" style="width:0%"></div></div>' +
                '<div id="preview-dl-text" class="text-xs text-slate-400">0 B / ' + fmtBytes(size) + "</div></div></div>";
            const r = await fetch(url);
            if (!r.ok || !r.body) throw new Error("HTTP " + r.status);
            const reader = r.body.getReader();
            const parts = [];
            let loaded = 0;
            for (;;) {
                const chunk = await reader.read();
                if (chunk.done) break;
                parts.push(chunk.value);
                loaded += chunk.value.length;
                const bar = document.getElementById("preview-dl-bar");
                const txt = document.getElementById("preview-dl-text");
                if (bar) bar.style.width = (size > 0 ? Math.min(100, Math.round(loaded / size * 100)) : 100) + "%";
                if (txt) txt.textContent = fmtBytes(loaded) + " / " + fmtBytes(size);
            }
            const blob = new Blob(parts, { type: kind === "pdf" ? "application/pdf" : "text/plain;charset=utf-8" });
            if (previewObjectUrl) URL.revokeObjectURL(previewObjectUrl);
            previewObjectUrl = URL.createObjectURL(blob);
            if (currentPreviewPath !== entryPath) return;
            if (kind === "pdf" || kind === "html") {
                await renderPreviewContent(kind, previewObjectUrl, entryPath, null);
            } else {
                await renderPreviewContent(kind, previewObjectUrl, entryPath, await blob.text());
            }
            toast("Preview ready: " + entryPath, "ok");
        }
        async function openPreview(entryPath, knownSize) {
            const kind = previewKindFor(entryPath) || "text";
            const url = urlForEntry(entryPath);
            currentPreviewPath = entryPath;
            if (previewObjectUrl) { URL.revokeObjectURL(previewObjectUrl); previewObjectUrl = null; }
            previewTitle.textContent = baseNameOf(entryPath);
            previewBody.innerHTML = "";
            showModal(previewModal);
            try {
                // Media (image/video/audio) previews stream immediately via range-capable
                // elements. Large text/PDF files are gated: downloading megabytes into the
                // page just to look at them would freeze the tab, so ask first.
                const isMedia = kind === "image" || kind === "video" || kind === "audio";
                let size = typeof knownSize === "number" ? knownSize : null;
                if (!isMedia && !size) {
                    try {
                        const head = await fetch(url, { method: "HEAD" });
                        const len = Number(head.headers.get("content-length") || 0);
                        if (len > 0) size = len;
                    } catch (e) {}
                }
                if (previewMeta) previewMeta.textContent = kind.toUpperCase() + (size ? " · " + fmtBytes(size) : "");
                if (!isMedia && size && size > PREVIEW_SIZE_GATE) {
                    previewBody.innerHTML =
                        '<div class="preview-center"><div class="text-center">' +
                        '<div class="text-slate-200 font-semibold mb-1">This file is ' + fmtBytes(size) + " — larger than the 25 MB preview limit.</div>" +
                        '<div class="text-sm text-slate-500 mb-4">Download it in full to preview it here, or use Download (top right) to save it as-is.</div>' +
                        '<button type="button" id="btn-preview-large" class="nav-btn nav-btn-emerald">Download and preview</button>' +
                        "</div></div>";
                    const btn = document.getElementById("btn-preview-large");
                    if (btn) btn.addEventListener("click", function () {
                        btn.disabled = true;
                        downloadWholeForPreview(entryPath, kind, size).catch(function (e) {
                            previewBody.textContent = "Could not download for preview: " + e.message;
                            toast("Could not download for preview: " + e.message, "error");
                        });
                    });
                    return;
                }
                await renderPreviewContent(kind, url, entryPath, null, size);
            } catch (e) {
                previewBody.textContent = "Could not preview: " + e.message;
                toast("Could not preview: " + e.message, "error");
            }
        }
        function closePreview() {
            if (previewEditing && previewDirty && !window.confirm("Discard unsaved changes to " + currentPreviewPath + "?")) return;
            hideModal(previewModal);
            currentPreviewPath = null;
            previewEditing = false;
            previewDirty = false;
            previewEditorInstance = null;
            previewEditorTextarea = null;
            const saveBtn = document.getElementById("btn-preview-save");
            if (saveBtn) { saveBtn.classList.add("hidden"); saveBtn.disabled = true; }
            if (previewObjectUrl) { URL.revokeObjectURL(previewObjectUrl); previewObjectUrl = null; }
            // Destroy the content, do not just hide it: removing the media/iframe/editor DOM
            // stops playback, unloads documents and frees the editor instead of leaving a
            // hidden player running behind the closed window.
            previewBody.innerHTML = "";
            previewTitle.textContent = "";
            if (previewMeta) previewMeta.textContent = "";
        }
        document.getElementById("btn-preview-close").addEventListener("click", closePreview);
        // Click on the backdrop itself (outside the preview window) closes it, like Close.
        previewModal.addEventListener("click", function (e) {
            if (e.target === previewModal) closePreview();
        });
        document.getElementById("btn-preview-download").addEventListener("click", function () {
            if (currentPreviewPath) downloadEntryFile(currentPreviewPath);
        });

        const cmModeByExt = {
            js: "javascript", mjs: "javascript", ts: "javascript", json: "javascript",
            html: "xml", htm: "xml", xml: "xml", svg: "xml",
            css: "css", scss: "css", py: "python", sh: "shell", bash: "shell",
            md: "markdown", markdown: "markdown", yml: "yaml", yaml: "yaml", toml: "toml"
        };
        const cmModesLoaded = {};
        function loadCmMode(mode) {
            if (!mode || cmModesLoaded[mode]) return Promise.resolve();
            cmModesLoaded[mode] = true;
            return new Promise(function (resolve) {
                const s = document.createElement("script");
                s.src = "https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/mode/" + mode + "/" + mode + ".min.js";
                s.onload = function () { resolve(); };
                s.onerror = function () { resolve(); };
                document.head.appendChild(s);
            });
        }
        /* Editing inside Preview: for text files the preview window IS the editor (same window,
           same header/progress styling as Preview, CodeMirror functionality as the old editor
           modal). The streamed download with progress runs first; when the full text arrived
           it is swapped into CodeMirror in place of the line-numbered view. */
        async function mountPreviewEditor(text, entryPath) {
            let host = document.getElementById("preview-text-lines");
            if (!host) {
                previewBody.innerHTML =
                    '<div id="preview-progress-header" class="px-4 pt-3 pb-2 border-b border-slate-800">' +
                    '<div class="h-1.5 rounded-full bg-slate-800 overflow-hidden mb-1.5"><div class="h-full bg-emerald-500" style="width:100%"></div></div>' +
                    '<div class="text-[11px] text-slate-500">Loaded</div></div>' +
                    '<div id="preview-text-lines"></div>';
                host = document.getElementById("preview-text-lines");
            }
            const progressHeader = previewBody.querySelector("#preview-progress-header") || previewBody.firstElementChild;
            host.innerHTML = "";
            host.className = "";
            host.style.cssText = "height:" + Math.max(200, previewBody.clientHeight - (progressHeader ? progressHeader.offsetHeight : 0)) + "px";
            const saveBtn = document.getElementById("btn-preview-save");
            const markDirty = function () {
                previewDirty = true;
                if (saveBtn) saveBtn.disabled = false;
            };
            previewEditing = true;
            previewDirty = false;
            previewEditorTextarea = null;
            previewEditorInstance = null;
            if (window.CodeMirror) {
                const mode = cmModeByExt[extOf(entryPath)] || null;
                await loadCmMode(mode);
                if (currentPreviewPath !== entryPath) return;
                try {
                    previewEditorInstance = window.CodeMirror(host, {
                        value: text, mode: mode, theme: "material-darker",
                        lineNumbers: true, indentUnit: 4, tabSize: 4, lineWrapping: true
                    });
                    previewEditorInstance.on("change", markDirty);
                    setTimeout(function () { if (previewEditorInstance) previewEditorInstance.refresh(); }, 30);
                } catch (e) { /* fall through to the textarea */ }
            }
            if (!previewEditorInstance) {
                const ta = document.createElement("textarea");
                ta.spellcheck = false;
                ta.value = text;
                ta.className = "w-full h-full bg-[#020617] px-3 py-2 text-sm font-mono text-slate-100 focus:outline-none";
                ta.addEventListener("input", markDirty);
                host.appendChild(ta);
                previewEditorTextarea = ta;
            }
            if (saveBtn) {
                saveBtn.classList.remove("hidden");
                saveBtn.disabled = true;
            }
        }
        async function savePreviewEdit() {
            if (!currentPreviewPath || !previewEditing) return;
            const content = previewEditorInstance ? previewEditorInstance.getValue() : (previewEditorTextarea ? previewEditorTextarea.value : null);
            if (content === null) return;
            const btn = document.getElementById("btn-preview-save");
            if (btn) btn.disabled = true;
            try {
                const r = await fetch("/api/upload?path=" + encodeURIComponent(currentPreviewPath), {
                    method: "PUT", headers: { "Content-Type": "text/plain; charset=utf-8" }, body: content
                });
                if (!r.ok) throw new Error(await panelApiError(r));
                previewDirty = false;
                toast("Saved " + currentPreviewPath, "ok");
                load(currentPath, false);
            } catch (e) {
                toast("Could not save: " + e.message, "error");
                if (btn) btn.disabled = false;
            }
        }
        document.getElementById("btn-preview-save").addEventListener("click", savePreviewEdit);

        function renderBreadcrumbs(path) {
            const segments = String(path || "/").split("/").filter(function (seg) { return seg.length > 0; });
            let html = '<li><button type="button" class="crumb-btn" data-nav="/" data-drop-path="/">/</button></li>';
            let acc = "";
            segments.forEach(function (seg) {
                acc += "/" + seg;
                html += '<li aria-hidden="true" class="text-slate-600">/</li>' +
                    '<li><button type="button" class="crumb-btn" data-nav="' + esc(acc) + '" data-drop-path="' + esc(acc) + '">' + esc(seg) + '</button></li>';
            });
            breadcrumb.innerHTML = html;
        }

        let loadSeq = 0;
        async function load(path, push) {
            // Sequence guard: rapid action-triggered refreshes must not let a slower earlier
            // response overwrite a newer listing. Same-path reloads (after move/copy/delete/…)
            // preserve selection, clipboard, filter and transfers state by construction.
            const mySeq = ++loadSeq;
            // Selection is per-folder, but the internal clipboard deliberately survives navigation:
            // copy in one folder, open another, Ctrl+V there.
            if (path !== currentPath) { selectedPaths.clear(); anchorEntry = null; }
            folderNamesCache.clear();
            cachedFolderNames.clear();
            currentPath = path;
            // update URL with hash for back/forward navigation
            try {
                if (push) history.pushState({path: path}, "", "#" + encodeURIComponent(path));
                else history.replaceState({path: path}, "", "#" + encodeURIComponent(path));
            } catch (e) {}
            renderBreadcrumbs(path);
            const loading = document.getElementById("loading");
            if (loading) loading.classList.remove("hidden");
            tbody.style.transition = "none";
            if (!lastListing) {
                // First load only: skeleton placeholders. Later navigations keep the current
                // listing on screen (dimmed) until the AJAX answer arrives — the content window
                // must not blink/reload on every folder change; all navigation is AJAX with
                // only the #hash changing for back/forward.
                tbody.style.opacity = "1";
                tbody.innerHTML = (function(){ let h=""; for(let i=0;i<8;i++) h += '<tr class="skeleton-row"><td colspan="6" class="px-6 py-4"><div class="h-4 rounded bg-slate-700/40 animate-pulse" style="width:' + (40 + (i*7)%50) + '%"></div></td></tr>'; return h; })();
            } else {
                tbody.style.opacity = "0.55";
            }
            try {
                const r = await fetch("/api/list?path=" + encodeURIComponent(path));
                if (!r.ok) throw new Error("HTTP " + r.status);
                const data = await r.json();
                if (mySeq !== loadSeq) return;
                render(data);
            } catch (err) {
                if (mySeq !== loadSeq) return;
                tbody.innerHTML = '<tr class="bg-slate-900"><td colspan="6" class="px-6 py-8 text-center text-red-400">Failed to load: ' + esc(err.message) + '</td></tr>';
                toast("Could not load " + path + ": " + err.message, "error");
            } finally {
                if (mySeq === loadSeq) {
                    const loading2 = document.getElementById("loading");
                    if (loading2) loading2.classList.add("hidden");
                    tbody.style.opacity = "1";
                }
            }
        }

        function render(data) {
            currentSize = data.size || 0;
            lastListing = data;
            const filterText = filterInput ? filterInput.value.trim().toLowerCase() : "";
            const visible = filterText ? (data.files || []).filter(function (f) { return f.name.toLowerCase().indexOf(filterText) >= 0; }) : (data.files || []);
            const sorted = visible.slice().sort(function (a, b) {
                let va, vb;
                if (sortKey === "name") { va = a.name.toLowerCase(); vb = b.name.toLowerCase(); }
                else if (sortKey === "type") { va = a.file ? 1 : 0; vb = b.file ? 1 : 0; }
                else if (sortKey === "size") { va = a.size || 0; vb = b.size || 0; }
                else if (sortKey === "created") { va = a.created || 0; vb = b.created || 0; }
                else if (sortKey === "modified") { va = a.modified || 0; vb = b.modified || 0; }
                if (va < vb) return -1 * sortDir;
                if (va > vb) return 1 * sortDir;
                return 0;
            });
            lastOrder = sorted.map(function (f) {
                const cp = data.path === "/" ? "" : data.path;
                return cp + "/" + f.name;
            });
            const rows = sorted.map(function (f) {
                const currentPath = data.path === "/" ? "" : data.path;
                const filePath = f.file ? ("/" + REL + currentPath + "/" + f.name) : (currentPath + "/" + f.name);
                const entryPath = currentPath + "/" + f.name;
                const zipPath = !f.file ? (currentPath + "/" + f.name + ".zip") : null;
                const typeBadge = f.file
                    ? '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-slate-700/60 text-slate-300 ring-1 ring-slate-600">File</span>'
                    : '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30">Folder</span>';
                const icon = f.file ? fileIconFor(f.name) : folderSvg;
                const navAttr = f.file ? "" : 'data-nav="' + esc(filePath) + '"';
                const kind = previewKindFor(f.name);
                // draggable="false" on the links: a link is its own drag source in browsers, so without
                // this a drag starting on the name becomes a native link drag and the row never moves.
                // With it, the whole row (draggable="true" below) is the one drag source.
                const nameCell = f.file
                    ? '<a href="' + esc(urlForEntry(entryPath)) + '" download="' + esc(f.name) + '" draggable="false" data-file-link="' + esc(entryPath) + '" ' + (kind ? 'data-preview-link="' + esc(entryPath) + '" data-preview-size="' + (f.size || 0) + '" ' : "") + 'title="' + esc(f.name) + '" class="flex items-center gap-3 text-slate-100 hover:text-indigo-400 font-medium row-link min-w-0">' + icon + '<span class="truncate">' + esc(f.name) + '</span></a>'
                    : '<a href="#' + esc(encodeURIComponent(entryPath)) + '" draggable="false" data-nav="' + esc(entryPath) + '" title="' + esc(f.name) + '" class="flex items-center gap-3 text-slate-100 hover:text-indigo-400 font-medium row-link min-w-0 cursor-pointer">' + icon + '<span class="truncate">' + esc(f.name) + '</span></a>';
                const zipCell = zipPath
                    ? '<a href="' + esc(zipPath) + '" data-zip="' + esc(zipPath) + '" class="zip-link inline-flex items-center gap-1.5 text-emerald-300 hover:text-emerald-200 text-xs font-semibold bg-emerald-500/10 hover:bg-emerald-500/20 px-2.5 py-1 rounded-lg ring-1 ring-emerald-500/30 transition-colors">' + zipIconInline() + ' ZIP</a>'
                    : "";
                const previewBtn = f.file && kind
                    ? '<button type="button" class="row-action" data-preview="' + esc(entryPath) + '" data-preview-size="' + (f.size || 0) + '" title="' + (kind === "text" ? "Preview / Edit" : "Preview") + '">Preview</button>' : "";
                const downloadBtn = f.file
                    ? '<button type="button" class="row-action row-action-download" data-download="' + esc(entryPath) + '" title="Download">Download</button>' : "";
                const urlBtn = f.file
                    ? '<span class="url-split">' +
                        '<button type="button" class="row-action row-action-url" data-copy-url="' + esc(entryPath) + '" title="Copy HTTP GET URL">URL</button>' +
                        '<button type="button" class="row-action row-action-url url-caret" data-url-menu="' + esc(entryPath) + '" aria-label="Choose URL format" title="Choose URL format">&#9662;</button>' +
                      '</span>' : "";
                const renameBtn = '<button type="button" class="row-action" data-rename="' + esc(entryPath) + '" title="Rename">Rename</button>';
                const copyBtn = '<button type="button" class="row-action" data-copy="' + esc(entryPath) + '" data-copy-file="' + (f.file ? "1" : "0") + '" title="Copy">Copy</button>';
                const deleteBtn = '<button type="button" class="row-action row-action-danger" data-delete="' + esc(entryPath) + '" data-delete-file="' + (f.file ? "1" : "0") + '" title="Delete (Shift+click deletes immediately)">Delete</button>';
                // Fixed six slots in every row (ZIP occupies the Download slot for folders);
                // editing lives inside Preview for text files, so there is no separate Edit button.
                // an absent action renders an empty slot so all rows align on the same grid.
                const slot = function (content) { return content || '<span class="action-slot" aria-hidden="true"></span>'; };
                const actions = slot(f.file ? downloadBtn : zipCell) + slot(urlBtn) + slot(previewBtn) + slot(renameBtn) + slot(copyBtn) + slot(deleteBtn);
                function fmtSize(n) {
                    if (n == null) return "—";
                    if (n < 1024) return n + " B";
                    if (n < 1024*1024) return (n/1024).toFixed(1) + " KB";
                    if (n < 1024*1024*1024) return (n/1024/1024).toFixed(1) + " MB";
                    return (n/1024/1024/1024).toFixed(1) + " GB";
                }
                function fmtDate(ms) {
                    if (!ms) return "—";
                    try { return new Date(ms).toLocaleString(); } catch (e) { return "—"; }
                }
                return '<tr class="border-b border-slate-800/60 hover:bg-slate-800/40 transition-colors' + (selectedPaths.has(entryPath) ? " row-selected selected" : "") + '" draggable="true" data-entry-path="' + esc(entryPath) + '" data-entry-name="' + esc(f.name) + '" data-entry-file="' + (f.file ? "1" : "0") + '">' +
                    '<td class="px-6 py-4 overflow-hidden">' + nameCell + '</td>' +
                    '<td class="px-6 py-4 whitespace-nowrap">' + typeBadge + '</td>' +
                    '<td class="px-6 py-4 text-right text-slate-300 whitespace-nowrap">' + fmtSize(f.size) + '</td>' +
                    '<td class="px-6 py-4 text-slate-400 text-xs whitespace-nowrap">' + fmtDate(f.created) + '</td>' +
                    '<td class="px-6 py-4 text-slate-400 text-xs whitespace-nowrap">' + fmtDate(f.modified) + '</td>' +
                    '<td class="px-6 py-4 text-right"><span class="row-actions-row">' + actions + '</span></td>' +
                    '</tr>';
            }).join("");
            const minRows = 8;
            let pad = "";
            const rowCount = sorted.length;
            if (rowCount < minRows) {
                for (let i = rowCount; i < minRows; i++) {
                    pad += '<tr class="skeleton-row" style="opacity:0"><td colspan="6" class="px-6 py-4"><div class="h-4 rounded bg-transparent"></div></td></tr>';
                }
            }
            tbody.style.transition = "opacity .25s ease";
            tbody.style.opacity = "1";
            const emptyText = filterText ? "No files match the filter" : "Empty folder";
            // ".." parent row: the obvious "move up" target (click to go up, drop a dragged entry
            // here to move it into the parent folder), in addition to the Parent button and the
            // breadcrumb segments.
            const parentRow = data.path !== "/"
                ? '<tr class="border-b border-slate-800/60 hover:bg-slate-800/40 transition-colors parent-row" data-drop-path="' + esc(data.parent || "/") + '" data-nav="' + esc(data.parent || "/") + '" title="Parent folder — click to go up, or drop a dragged file/folder here to move it up">' +
                    '<td class="px-6 py-4 overflow-hidden"><a href="#' + esc(encodeURIComponent(data.parent || "/")) + '" draggable="false" data-nav="' + esc(data.parent || "/") + '" class="flex items-center gap-3 text-slate-300 hover:text-indigo-400 font-medium row-link min-w-0 cursor-pointer">' + folderSvg + '<span class="truncate">.. (parent folder)</span></a></td>' +
                    '<td class="px-6 py-4 whitespace-nowrap"><span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30">Folder</span></td>' +
                    '<td class="px-6 py-4"></td><td class="px-6 py-4"></td><td class="px-6 py-4"></td>' +
                    '<td class="px-6 py-4 text-right text-[11px] text-slate-500">Drop here to move up</td></tr>'
                : "";
            tbody.innerHTML = parentRow + (rows || '<tr class="bg-slate-900"><td colspan="6" class="px-6 py-8 text-center text-slate-500">' + emptyText + '</td></tr>') + pad;
            tbody.style.opacity = "1";

            // parent button
            btnParent.onclick = function () { load(data.parent || "/", true); };
            btnParent.setAttribute("data-drop-path", data.parent || "/");

            // zip button
            if (data.path !== "/") {
                btnZip.href = data.path + ".zip";
                btnZip.classList.remove("hidden");
            } else {
                btnZip.classList.add("hidden");
            }

            // sort indicators
            document.querySelectorAll(".sort-ind").forEach(function (sp) {
                sp.textContent = sp.getAttribute("data-key") === sortKey ? (sortDir === 1 ? "▲" : "▼") : "";
            });

            // folder link delegation
            tbody.querySelectorAll("a[data-nav]").forEach(function (a) {
                a.addEventListener("click", function (e) {
                    e.preventDefault();
                    load(a.getAttribute("data-nav"), true);
                });
            });
        }

        function renderHuge(icon, color) {
            const inner = icon.map(function (entry) {
                const tag = entry[0];
                const attrs = entry[1] || {};
                const parts = [];
                Object.keys(attrs).forEach(function (k) {
                    if (k === "key") return;
                    const v = attrs[k];
                    const name = k.replace(/([A-Z])/g, "-$1").toLowerCase();
                    parts.push(name + '="' + String(v).replace(/"/g, "&quot;") + '"');
                });
                return "<" + tag + " " + parts.join(" ") + "/>";
            }).join("");
            return '<svg class="w-5 h-5 ' + color + '" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">' + inner + '</svg>';
        }
        const folderSvg = renderHuge(Folder01Icon, "text-amber-300");

        function fileIconFor(name) {
            const ext = (name.split(".").pop() || "").toLowerCase();
            const img = new Set(["png","jpg","jpeg","gif","svg","webp","bmp","ico"]);
            const vid = new Set(["mp4","mkv","avi","mov","webm"]);
            const aud = new Set(["mp3","wav","flac","ogg","m4a"]);
            const arc = new Set(["zip","rar","7z","tar","gz"]);
            const code = new Set(["js","ts","tsx","jsx","py","go","rs","java","c","cpp","h","css","html","json","xml","yml","yaml","md"]);
            const pdf = new Set(["pdf"]);
            const doc = new Set(["doc","docx","xls","xlsx","ppt","pptx","txt","rtf"]);
            if (img.has(ext)) return renderHuge(Image01Icon, "text-pink-300");
            if (vid.has(ext)) return renderHuge(Video01Icon, "text-violet-300");
            if (aud.has(ext)) return renderHuge(MusicNote01Icon, "text-fuchsia-300");
            if (arc.has(ext)) return renderHuge(Archive01Icon, "text-amber-300");
            if (code.has(ext)) return renderHuge(CodeIcon, "text-cyan-300");
            if (pdf.has(ext)) return renderHuge(Pdf01Icon, "text-rose-300");
            if (doc.has(ext)) return renderHuge(File01Icon, "text-rose-300");
            return renderHuge(File01Icon, "text-slate-300");
        }

        function zipIconInline() {
            return '<svg class="w-3 h-3 inline" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 16 20"><path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 1v11m0 0 4-4m-4 4L4 8m-3 9h14"/></svg>';
        }

        // nav buttons
        document.querySelectorAll("button[data-nav]").forEach(function (b) {
            b.addEventListener("click", function () { load(b.getAttribute("data-nav"), true); });
        });
        document.querySelectorAll("a[data-nav]").forEach(function (a) {
            a.addEventListener("click", function (e) { e.preventDefault(); load(a.getAttribute("data-nav"), true); });
        });

        btnRefresh.addEventListener("click", function () { load(currentPath, true); });

        btnZip.addEventListener("click", function (e) {
            e.preventDefault();
            if (currentSize > 250 * 1024 * 1024) {
                const mb = (currentSize / 1024 / 1024).toFixed(0);
                if (!window.confirm("This folder is about " + mb + " MB. Download as ZIP?")) return;
            }
            downloadZip(currentPath + ".zip", baseNameOf(currentPath) + ".zip");
        });

        // sortable headers
        document.querySelectorAll("th[data-sort]").forEach(function (th) {
            th.addEventListener("click", function () {
                const key = th.getAttribute("data-sort");
                if (sortKey === key) sortDir = -sortDir;
                else { sortKey = key; sortDir = 1; }
                load(currentPath, true);
            });
        });


        /* --------------------------------------------------------------------------------- */
        /* Uploads: raw-body PUT to /api/upload?path=... (the server streams it into the same  */
        /* staging/commit pipeline as a WebDAV PUT and answers once the bytes are on disk).    */
        /* --------------------------------------------------------------------------------- */
        const uploadItems = [];
        const activeUploads = new Map();
        const UPLOAD_CONCURRENCY = 2;

        function fmtBytes(n) {
            if (n == null) return "—";
            if (n < 1024) return n + " B";
            if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
            if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
            return (n / 1024 / 1024 / 1024).toFixed(1) + " GB";
        }

        function targetPathFor(item) {
            const base = item.basePath === "/" ? "" : item.basePath;
            return base + "/" + item.relPath;
        }

        function enqueueUploads(items) {
            if (!items.length) return;
            items.forEach(function (it) {
                uploadItems.push(Object.assign({ status: "queued", loaded: 0, total: it.file.size, error: "", xhr: null }, it));
            });
            transfersManuallyHidden = false;
            uploadPanel.classList.remove("hidden");
            renderUploads();
            pumpUploads();
        }

        function pumpUploads() {
            for (let i = 0; i < uploadItems.length && activeUploads.size < UPLOAD_CONCURRENCY; i++) {
                if (uploadItems[i].status === "queued") startUpload(uploadItems[i]);
            }
        }

        function startUpload(item) {
            item.status = "uploading";
            activeUploads.set(item, item);
            const xhr = new XMLHttpRequest();
            item.xhr = xhr;
            xhr.open("PUT", "/api/upload?path=" + encodeURIComponent(targetPathFor(item)), true);
            xhr.upload.onprogress = function (e) {
                item.loaded = e.loaded;
                if (e.lengthComputable) item.total = e.total;
                renderUploads();
            };
            xhr.onload = function () {
                activeUploads.delete(item);
                item.xhr = null;
                if (xhr.status >= 200 && xhr.status < 300) {
                    item.status = "done";
                    item.loaded = item.file.size;
                } else {
                    item.status = "error";
                    item.error = uploadErrorText(xhr);
                    toast("Upload failed: " + item.relPath + " — " + item.error, "error");
                }
                renderUploads();
                pumpUploads();
                if (item.status === "done" && item.basePath === currentPath) load(currentPath, false);
            };
            xhr.onerror = function () {
                activeUploads.delete(item);
                item.xhr = null;
                item.status = "error";
                item.error = "Network error";
                toast("Upload failed: " + item.relPath + " — network error", "error");
                renderUploads();
                pumpUploads();
            };
            xhr.onabort = function () {
                activeUploads.delete(item);
                item.xhr = null;
                item.status = "cancelled";
                renderUploads();
                pumpUploads();
            };
            renderUploads();
            xhr.send(item.file);
            if (item.basePath === currentPath && String(item.relPath).indexOf("/") >= 0) {
                // The server creates the staged placeholder (and parent folder) as soon as the
                // PUT starts: refresh shortly after so the new folder shows up immediately,
                // not only after the first big file has finished uploading.
                setTimeout(function () { if (item.basePath === currentPath) load(currentPath, false); }, 800);
            }
        }

        function uploadErrorText(xhr) {
            try {
                const j = JSON.parse(xhr.responseText);
                if (j && j.error) return String(j.error);
            } catch (e) {}
            return "HTTP " + xhr.status;
        }

        let transfersHideTimer = null;
        let transfersManuallyHidden = false;
        function scheduleTransfersAutoHide() {
            if (transfersHideTimer) { clearTimeout(transfersHideTimer); transfersHideTimer = null; }
            const active = uploadItems.some(function (i) {
                return i.status === "queued" || i.status === "uploading" || i.status === "downloading";
            });
            if (active || !uploadItems.length || transfersManuallyHidden) return;
            // Everything is done: hide the little Transfers window after 5 s of inactivity
            // (every renderUploads call re-arms the timer, so ongoing activity keeps it open).
            transfersHideTimer = setTimeout(function () {
                transfersHideTimer = null;
                for (let i = uploadItems.length - 1; i >= 0; i--) {
                    const st = uploadItems[i].status;
                    if (st !== "queued" && st !== "uploading" && st !== "downloading") uploadItems.splice(i, 1);
                }
                if (!uploadItems.length) uploadPanel.classList.add("hidden");
            }, 5000);
        }

        function renderUploads() {
            if (!uploadItems.length) {
                if (transfersHideTimer) { clearTimeout(transfersHideTimer); transfersHideTimer = null; }
                uploadPanel.classList.add("hidden");
                return;
            }
            scheduleTransfersAutoHide();
            if (!transfersManuallyHidden) uploadPanel.classList.remove("hidden");
            uploadList.innerHTML = uploadItems.map(function (item, idx) {
                const pct = item.total > 0 ? Math.min(100, Math.round((item.loaded / item.total) * 100)) : (item.status === "done" ? 100 : 0);
                const barColor = (item.status === "error" || item.status === "cancelled") ? "bg-red-500" : (item.status === "done" ? "bg-emerald-500" : "bg-indigo-500");
                const label = item.kind === "zip" ? ("Download ZIP: " + item.zipName) : item.relPath;
                const statusText = item.status === "done" ? "Done"
                    : item.status === "error" ? esc(item.error || "Failed")
                    : item.status === "cancelled" ? "Cancelled"
                    : item.status === "queued" ? "Queued"
                    : item.kind === "zip"
                        ? (item.serverTotalFiles != null
                            ? "Archiving " + item.serverFiles + "/" + item.serverTotalFiles + " files · " + fmtBytes(item.serverBytes) + " / " + fmtBytes(item.serverTotalBytes)
                            : fmtBytes(item.loaded) + (item.total > 0 ? " / " + fmtBytes(item.total) + " (" + pct + "%)" : " downloaded"))
                        : fmtBytes(item.loaded) + " / " + fmtBytes(item.file.size) + " (" + pct + "%)";
                const cancelBtn = (item.status === "queued" || item.status === "uploading" || (item.status === "downloading" && item.kind !== "zip"))
                    ? '<button type="button" data-cancel="' + idx + '" class="text-xs text-slate-400 hover:text-red-300 font-semibold shrink-0">Cancel</button>'
                    : "";
                return '<li class="px-4 py-2.5">' +
                    '<div class="flex items-center justify-between gap-2 mb-1.5">' +
                    '<span class="text-xs font-medium text-slate-200 truncate" title="' + esc(label) + '">' + esc(label) + '</span>' + cancelBtn +
                    '</div>' +
                    '<div class="h-1.5 rounded-full bg-slate-700/70 overflow-hidden mb-1"><div class="h-full ' + barColor + ' transition-all" style="width:' + pct + '%"></div></div>' +
                    '<div class="text-[11px] text-slate-400">' + statusText + '</div>' +
                    '</li>';
            }).join("");
        }

        uploadList.addEventListener("click", function (e) {
            const btn = e.target && e.target.closest ? e.target.closest("[data-cancel]") : null;
            if (!btn) return;
            const item = uploadItems[Number(btn.getAttribute("data-cancel"))];
            if (!item) return;
            if (item.status === "queued") {
                item.status = "cancelled";
                renderUploads();
            } else if (item.kind === "zip" && item.abortCtrl) {
                item.abortCtrl.abort();
            } else if (item.xhr) {
                item.xhr.abort();
            }
        });

        /* ZIP download: the browser downloads natively (a plain anchor click on the server's
           streaming .zip endpoint, so the file lands in the browser's own Downloads UI exactly
           like any other download — no fetch interception, no blobs, no save-picker tricks).
           In parallel the panel polls the server's archiving counters for this pid and shows
           them in Transfers ("Archiving: N/M files · X/Y bytes") until the server has sent
           the whole archive. */
        function downloadZip(zipUrlPath, zipName) {
            const item = {
                kind: "zip", zipName: zipName, status: "downloading",
                loaded: 0, total: 0, error: "", xhr: null, abortCtrl: null,
                serverFiles: null, serverTotalFiles: null, serverBytes: null, serverTotalBytes: null
            };
            uploadItems.push(item);
            transfersManuallyHidden = false;
            uploadPanel.classList.remove("hidden");
            renderUploads();
            toast("Downloading ZIP " + zipName + " (server archiving in parallel)", "info");

            const zipPid = "zip" + Date.now().toString(36) + Math.floor(Math.random() * 1e9).toString(36);
            let missedPolls = 0;
            const pollTimer = setInterval(async function () {
                try {
                    const pr = await fetch("/api/zip-progress?pid=" + encodeURIComponent(zipPid));
                    if (!pr.ok) {
                        if (++missedPolls > 40) {
                            clearInterval(pollTimer);
                            item.status = "error";
                            item.error = "No archiving job appeared on the server";
                            toast("Could not download " + zipName + ": " + item.error, "error");
                            renderUploads();
                        }
                        return;
                    }
                    missedPolls = 0;
                    const j = await pr.json();
                    item.serverFiles = j.doneFiles;
                    item.serverTotalFiles = j.totalFiles;
                    item.serverBytes = j.doneBytes;
                    item.serverTotalBytes = j.totalBytes;
                    if (j.finished) {
                        clearInterval(pollTimer);
                        item.status = "done";
                        toast("Archive fully sent by the server: " + zipName + " (the browser is saving it)", "ok");
                    }
                    renderUploads();
                } catch (e) {}
            }, 250);

            const a = document.createElement("a");
            a.href = urlForEntry(zipUrlPath) + "?pid=" + encodeURIComponent(zipPid);
            a.download = zipName;
            document.body.appendChild(a);
            a.click();
            a.remove();
        }

        document.getElementById("btn-upload-close").addEventListener("click", function () {
            for (let i = uploadItems.length - 1; i >= 0; i--) {
                if (uploadItems[i].status !== "queued" && uploadItems[i].status !== "uploading" && uploadItems[i].status !== "downloading") uploadItems.splice(i, 1);
            }
            // Hide even while transfers are running: progress renders must not force the
            // window back open. It reappears when a new upload/download starts.
            transfersManuallyHidden = true;
            uploadPanel.classList.add("hidden");
        });

        btnUpload.addEventListener("click", function () { inputFiles.click(); });
        btnUploadFolder.addEventListener("click", function () { inputFolder.click(); });

        /* Preflight for every upload path (file picker, drag & drop, OS-clipboard paste): show what
           will land where, with sizes and conflicts, and only upload on confirmation. While any
           destination exists the action is refused unless overwrite is allowed (Shift held at
           drop/paste, Shift+Enter/click, or the modal checkbox). Returns true when confirmed. */
        async function confirmUploads(items, opts) {
            opts = opts || {};
            const destPaths = items.map(function (it) { return targetPathFor(it); });
            const checked = await suggestDestNames(destPaths);
            const conflicts = checked.conflicts;
            const suggestions = checked.suggestions;
            const computed = items.map(function (it, i) {
                const dest = destPaths[i];
                const c = conflicts.get(dest);
                const conflict = !!(c && c.exists) || suggestions.has(dest);
                return {
                    item: it, dest: dest, conflict: conflict,
                    conflictSize: c && c.exists ? c.size : null,
                    suggested: suggestions.get(dest) || dest
                };
            });
            const totalSize = items.reduce(function (sum, it) { return sum + (it.file.size || 0); }, 0);
            const nConflicts = computed.filter(function (x) { return x.conflict; }).length;
            function linesFor(overwrite) {
                return computed.map(function (x) {
                    if (!x.conflict) {
                        return { main: x.item.relPath + "  (" + fmtBytes(x.item.file.size) + ")", detail: "→ " + x.dest };
                    }
                    return overwrite
                        ? { main: x.item.relPath + "  (" + fmtBytes(x.item.file.size) + ")", detail: "→ " + x.dest + " (overwrite)", conflict: true, conflictSize: x.conflictSize != null ? fmtBytes(x.conflictSize) : null }
                        : { main: x.item.relPath + "  (" + fmtBytes(x.item.file.size) + ")", detail: "→ " + x.suggested + " (name taken, automatically renamed)", badge: "RENAMED" };
                });
            }
            const verdict = await askUploadConfirm({
                title: opts.title || "Upload " + items.length + (items.length === 1 ? " file" : " files") + "?",
                sub: "Total " + fmtBytes(totalSize) + " into " + (opts.destFolder || currentPath) +
                    (nConflicts ? " — " + nConflicts + " conflict(s): they will be saved under a new name automatically, unless overwrite is ticked (or Shift is held)" : " — no conflicts"),
                lines: linesFor(!!opts.startOverwrite),
                confirmLabel: "Upload",
                startOverwrite: !!opts.startOverwrite,
                showOverwrite: nConflicts > 0,
                rerenderLines: function (overwrite) {
                    renderUploadConfirmLines(linesFor(overwrite));
                    return overwrite && nConflicts > 0;
                }
            });
            if (verdict && !verdict.overwrite) {
                // Apply the automatic renames to the queued items.
                for (const x of computed) {
                    if (!x.conflict) continue;
                    const prefix = (x.item.basePath === "/" ? "" : x.item.basePath) + "/";
                    x.item.relPath = x.suggested.indexOf(prefix) === 0
                        ? x.suggested.slice(prefix.length)
                        : baseNameOf(x.suggested);
                }
            }
            return verdict;
        }

        async function uploadItemsWithConfirm(items, opts) {
            if (!items.length) return;
            const verdict = await confirmUploads(items, opts);
            if (!verdict) return;
            // Create destination subfolders up front (MKCOL, existing ones answer 405 and are
            // ignored) so a dropped/picked folder tree is visible in the listing immediately,
            // instead of only appearing once its first file has finished uploading.
            const dirs = new Set();
            for (const it of items) {
                const relParts = String(it.relPath).split("/").filter(function (s) { return s.length > 0; });
                for (let i = 1; i < relParts.length; i++) {
                    const sub = relParts.slice(0, i).join("/");
                    dirs.add(((it.basePath === "/" ? "" : it.basePath) + "/" + sub).replace(/\\/{2,}/g, "/"));
                }
            }
            for (const dir of Array.from(dirs).sort()) {
                const encoded = dir.split("/").filter(function (s) { return s.length > 0; }).map(function (seg) { return encodeURIComponent(seg); }).join("/");
                try { await fetch("/" + REL + encoded, { method: "MKCOL" }); } catch (e) {}
            }
            toast("Uploading " + items.length + " file(s) to " + ((opts && opts.destFolder) || currentPath) + "…", "info");
            enqueueUploads(items);
            if (items.some(function (it) { return it.basePath === currentPath; })) load(currentPath, false);
        }

        function filesFromSelection(list) {
            const out = [];
            Array.prototype.forEach.call(list || [], function (f) {
                out.push({ file: f, relPath: f.webkitRelativePath || f.name, basePath: currentPath });
            });
            return out;
        }

        inputFiles.addEventListener("change", function () {
            const items = filesFromSelection(inputFiles.files);
            inputFiles.value = "";
            uploadItemsWithConfirm(items, {});
        });
        inputFolder.addEventListener("change", function () {
            const items = filesFromSelection(inputFolder.files);
            inputFolder.value = "";
            uploadItemsWithConfirm(items, {});
        });

        btnNewFolder.addEventListener("click", async function () {
            const name = await askText("New folder", "Folder name in " + currentPath, "");
            if (!name) return;
            const clean = name.trim();
            if (!clean || clean.indexOf("/") >= 0 || clean === "." || clean === "..") {
                toast("Please enter a single folder name.", "error");
                return;
            }
            const target = (currentPath === "/" ? "" : currentPath) + "/" + clean;
            const encoded = target.split("/").map(function (seg) { return encodeURIComponent(seg); }).join("/");
            try {
                const r = await fetch("/" + REL + encoded, { method: "MKCOL" });
                if (r.ok || r.status === 201) { toast("Created folder " + target, "ok"); load(currentPath, false); }
                else toast("Could not create folder (HTTP " + r.status + ")", "error");
            } catch (e) {
                toast("Could not create folder: " + e.message, "error");
            }
        });

        /* --------------------------------------------------------------------------------- */
        /* Entry actions: filter, breadcrumbs, move (drag & drop and rename), copy, delete,    */
        /* and creating an empty file. Move/copy/delete go through the /api/move, /api/copy    */
        /* and /api/delete endpoints; a 409 there means the destination exists, so the user    */
        /* is asked before anything is overwritten.                                            */
        /* --------------------------------------------------------------------------------- */

        function baseNameOf(p) {
            return String(p || "").split("/").filter(function (seg) { return seg.length > 0; }).pop() || "";
        }
        function parentPathOf(p) {
            const idx = String(p || "").lastIndexOf("/");
            return idx <= 0 ? "/" : String(p).slice(0, idx);
        }
        function joinPath(dir, name) {
            return (dir === "/" ? "" : dir) + "/" + name;
        }

        async function panelApiError(r) {
            try {
                const j = await r.json();
                if (j && j.error) return String(j.error);
            } catch (e) {}
            return "HTTP " + r.status;
        }

        // opts.overwrite: true = overwrite silently (Shift held), false = refuse on conflict
        // without asking, undefined = ask the user on a 409 (rename/copy buttons).
        async function panelMove(from, to, opts) {
            const overwrite = opts ? opts.overwrite : undefined;
            let r = null;
            try {
                r = await fetch("/api/move?from=" + encodeURIComponent(from) + "&to=" + encodeURIComponent(to) + "&overwrite=" + (overwrite ? "T" : "F"), { method: "POST" });
                if (r.status === 409 && overwrite === undefined && window.confirm('"' + to + '" already exists. Overwrite it?')) {
                    r = await fetch("/api/move?from=" + encodeURIComponent(from) + "&to=" + encodeURIComponent(to) + "&overwrite=T", { method: "POST" });
                }
            } catch (e) {
                toast("Could not move: " + e.message, "error");
                return false;
            }
            if (r.ok) {
                if (selectedPaths.has(from)) { selectedPaths.delete(from); selectedPaths.add(to); }
                if (!(opts && opts.quiet)) toast("Moved " + from + " → " + to, "ok");
                load(currentPath, false);
                return true;
            }
            if (!(r.status === 409 && overwrite === false)) {
                toast("Could not move: " + (await panelApiError(r)), "error");
            }
            return false;
        }

        async function panelCopy(from, to, opts) {
            const overwrite = opts ? opts.overwrite : undefined;
            let r = null;
            // A folder copy can take a while (every file streams through the provider): show
            // that it started right away, and refresh the listing periodically so the growing
            // destination folder/files appear as they commit instead of all at the end (or
            // only after F5). The refresh is a same-path AJAX reload: selection, clipboard,
            // filter and transfers state all survive it.
            if (!(opts && opts.quiet)) toast("Copying " + from + " → " + to + "…", "info");
            const copyPoll = setInterval(function () { load(currentPath, false); }, 1500);
            try {
                r = await fetch("/api/copy?from=" + encodeURIComponent(from) + "&to=" + encodeURIComponent(to) + "&overwrite=" + (overwrite ? "T" : "F"), { method: "POST" });
                if (r.status === 409 && overwrite === undefined && window.confirm('"' + to + '" already exists. Overwrite it?')) {
                    r = await fetch("/api/copy?from=" + encodeURIComponent(from) + "&to=" + encodeURIComponent(to) + "&overwrite=T", { method: "POST" });
                }
            } catch (e) {
                clearInterval(copyPoll);
                toast("Could not copy: " + e.message, "error");
                return false;
            }
            clearInterval(copyPoll);
            if (r.ok) {
                if (!(opts && opts.quiet)) toast("Copied " + from + " → " + to, "ok");
                load(currentPath, false);
                return true;
            }
            if (!(r.status === 409 && overwrite === false)) {
                toast("Could not copy: " + (await panelApiError(r)), "error");
            }
            return false;
        }

        async function renameEntry(entryPath) {
            const oldName = baseNameOf(entryPath);
            const name = await askText("Rename", oldName + " →", oldName);
            if (name === null || name === undefined) return;
            const clean = name.trim();
            if (!clean || clean.indexOf("/") >= 0 || clean === "." || clean === "..") {
                toast("Please enter a single name without a slash.", "error");
                return;
            }
            if (clean === oldName) return;
            await panelMove(entryPath, joinPath(parentPathOf(entryPath), clean));
        }

        async function copyEntry(entryPath, isFile) {
            const oldName = baseNameOf(entryPath);
            let suggested;
            if (isFile) {
                const dot = oldName.lastIndexOf(".");
                suggested = dot > 0 ? oldName.slice(0, dot) + " copy" + oldName.slice(dot) : oldName + " copy";
            } else {
                suggested = oldName + " copy";
            }
            const dest = await askText("Copy", "Copy " + entryPath + " to:", joinPath(parentPathOf(entryPath), suggested));
            if (dest === null || dest === undefined) return;
            const clean = dest.trim();
            if (!clean) {
                toast("Please enter a destination path.", "error");
                return;
            }
            await panelCopy(entryPath, clean.charAt(0) === "/" ? clean : "/" + clean);
        }

        /* Delete: type the full path exactly, press OK, then press OK once more to confirm. */
        const deleteModal = document.getElementById("delete-modal");
        const deleteConfirmModal = document.getElementById("delete-confirm-modal");
        const deleteKind = document.getElementById("delete-kind");
        const deletePathEl = document.getElementById("delete-path");
        const deletePath2El = document.getElementById("delete-path-2");
        const deleteInput = document.getElementById("delete-confirm-input");
        const deleteHint = document.getElementById("delete-hint");
        const deleteConfirmBtn = document.getElementById("btn-delete-confirm");
        const delete2ConfirmBtn = document.getElementById("btn-delete2-confirm");
        let deleteTarget = null;
        let deleteTargets = [];

        function showModal(el) { el.classList.remove("hidden"); el.classList.add("flex"); }
        function hideModal(el) { el.classList.add("hidden"); el.classList.remove("flex"); }
        function closeDeleteModals() {
            hideModal(deleteModal);
            hideModal(deleteConfirmModal);
            deleteTarget = null;
            deleteTargets = [];
        }
        function openDelete(entryPath, isFile) {
            const paths = Array.isArray(entryPath) ? entryPath : [entryPath];
            deleteTargets = paths;
            deleteTarget = paths[0];
            deleteKind.textContent = paths.length > 1 ? paths.length + " items" : (isFile ? "file" : "folder");
            deletePathEl.textContent = paths.join("\\n");
            deleteInput.value = "";
            deleteConfirmBtn.disabled = true;
            deleteHint.textContent = paths.length > 1
                ? "Type the first path exactly to enable OK, then confirm once more. (Shift+Delete skips this.)"
                : "The OK button stays disabled until the typed path matches exactly. (Shift+Delete deletes immediately.)";
            showModal(deleteModal);
            setTimeout(function () { deleteInput.focus(); }, 0);
        }
        deleteInput.addEventListener("input", function () {
            deleteConfirmBtn.disabled = !deleteTarget || deleteInput.value.trim() !== deleteTarget;
        });
        document.getElementById("btn-delete-cancel").addEventListener("click", closeDeleteModals);
        document.getElementById("btn-delete2-cancel").addEventListener("click", closeDeleteModals);
        deleteConfirmBtn.addEventListener("click", function () {
            if (!deleteTarget || deleteConfirmBtn.disabled) return;
            deletePath2El.textContent = deleteTargets.join("\\n");
            hideModal(deleteModal);
            showModal(deleteConfirmModal);
        });
        async function deleteEntryNow(target) {
            const r = await fetch("/api/delete?path=" + encodeURIComponent(target), { method: "DELETE" });
            if (!r.ok) throw new Error(await panelApiError(r));
        }
        delete2ConfirmBtn.addEventListener("click", async function () {
            const targets = deleteTargets.slice();
            if (!targets.length) return;
            delete2ConfirmBtn.disabled = true;
            try {
                for (const target of targets) {
                    await deleteEntryNow(target);
                    selectedPaths.delete(target);
                }
                closeDeleteModals();
                toast("Deleted " + (targets.length === 1 ? targets[0] : targets.length + " items"), "ok");
                load(currentPath, false);
            } catch (e) {
                toast("Could not delete: " + e.message, "error");
            } finally {
                delete2ConfirmBtn.disabled = false;
            }
        });
        document.addEventListener("keydown", function (e) {
            if (e.key === "Escape") closeDeleteModals();
        });

        function applySelectionVisuals() {
            tbody.querySelectorAll("tr[data-entry-path]").forEach(function (tr) {
                const on = selectedPaths.has(tr.getAttribute("data-entry-path"));
                tr.classList.toggle("row-selected", on);
                tr.classList.toggle("selected", on);
            });
        }
        function selectRow(entryPath, e) {
            if (e.shiftKey && anchorEntry && lastOrder.indexOf(anchorEntry) >= 0 && lastOrder.indexOf(entryPath) >= 0) {
                const a = lastOrder.indexOf(anchorEntry);
                const b = lastOrder.indexOf(entryPath);
                const lo = Math.min(a, b), hi = Math.max(a, b);
                if (!e.ctrlKey && !e.metaKey) selectedPaths.clear();
                for (let i = lo; i <= hi; i++) selectedPaths.add(lastOrder[i]);
            } else if (e.ctrlKey || e.metaKey) {
                if (selectedPaths.has(entryPath)) selectedPaths.delete(entryPath);
                else selectedPaths.add(entryPath);
                anchorEntry = entryPath;
            } else {
                selectedPaths.clear();
                selectedPaths.add(entryPath);
                anchorEntry = entryPath;
            }
            applySelectionVisuals();
        }
        function selectedOrEntry(entryPath) {
            return selectedPaths.has(entryPath) && selectedPaths.size > 0
                ? Array.from(selectedPaths) : [entryPath];
        }

        tbody.addEventListener("click", function (e) {
            // Middle click (and other non-left buttons) keep native behavior: on a file name
            // the browser opens the file in a new tab from its href, nothing is intercepted.
            if (typeof e.button === "number" && e.button !== 0) return;
            const closest = function (sel) { return e.target && e.target.closest ? e.target.closest(sel) : null; };
            const dl = closest("[data-download]");
            if (dl) { downloadEntryFile(dl.getAttribute("data-download")); return; }
            const urlCopy = closest("[data-copy-url]");
            if (urlCopy) { copyEntryUrl(urlCopy.getAttribute("data-copy-url"), "http"); return; }
            const urlMenu = closest("[data-url-menu]");
            if (urlMenu) {
                e.preventDefault();
                e.stopPropagation();
                openUrlMenu(urlMenu, urlMenu.getAttribute("data-url-menu"));
                return;
            }
            const del = closest("[data-delete]");
            if (del) {
                const p = del.getAttribute("data-delete");
                if (e.shiftKey) {
                    // Shift+Delete button: delete immediately, no typed confirmation.
                    deleteEntryNow(p).then(function () {
                        selectedPaths.delete(p);
                        toast("Deleted " + p, "ok");
                        load(currentPath, false);
                    }).catch(function (err) { toast("Could not delete: " + err.message, "error"); });
                } else {
                    openDelete(p, del.getAttribute("data-delete-file") === "1");
                }
                return;
            }
            const ren = closest("[data-rename]");
            if (ren) { renameEntry(ren.getAttribute("data-rename")); return; }
            const cop = closest("[data-copy]");
            if (cop) { copyEntry(cop.getAttribute("data-copy"), cop.getAttribute("data-copy-file") === "1"); return; }
            const zip = closest("[data-zip]");
            if (zip) {
                e.preventDefault();
                const zp = zip.getAttribute("data-zip");
                downloadZip(zp, baseNameOf(zp.replace(/\.zip$/, "")) + ".zip");
                return;
            }
            const prv = closest("[data-preview]");
            if (prv) {
                e.preventDefault();
                openPreview(prv.getAttribute("data-preview"), Number(prv.getAttribute("data-preview-size") || 0) || null);
                return;
            }
            const fl = closest("[data-file-link], [data-preview-link]");
            if (fl) {
                // Left click on a file name only selects the row. Opening is double-click
                // (preview/download), the Download button, or middle-click → new tab (native,
                // handled by the button guard above via the anchor href). Downloading on every
                // single click made double-click fire several downloads at once (the error).
                e.preventDefault();
                selectRow(fl.getAttribute("data-file-link") || fl.getAttribute("data-preview-link"), e);
                return;
            }
            const tr = closest("tr[data-entry-path]");
            if (tr) selectRow(tr.getAttribute("data-entry-path"), e);
        });

        // Double-click: open the entry (folder → navigate, previewable file → preview,
        // other file → download), instead of the second click merely re-selecting it.
        tbody.addEventListener("dblclick", function (e) {
            const tr = e.target && e.target.closest ? e.target.closest("tr[data-entry-path]") : null;
            if (!tr) {
                // The ".." parent row has no data-entry-path (it is not a listing entry):
                // double-clicking it goes to the parent folder like any other folder row.
                const parentRow = e.target && e.target.closest ? e.target.closest("tr.parent-row") : null;
                if (parentRow) load(parentRow.getAttribute("data-drop-path") || parentPathOf(currentPath), true);
                return;
            }
            const p = tr.getAttribute("data-entry-path");
            if (tr.getAttribute("data-entry-file") === "1") {
                if (previewKindFor(p)) {
                    const found = lastListing && (lastListing.files || []).find(function (f) { return f.name === tr.getAttribute("data-entry-name"); });
                    openPreview(p, found ? found.size || null : null);
                }
                else downloadEntryFile(p);
            } else {
                load(p, true);
            }
        });

        /* Drag & drop move: drag a row onto a folder row, onto the current listing, onto a
           breadcrumb segment, or onto the Parent button. Files dragged from the OS (the upload
           drag) carry the "Files" type and never take this path. */
        function isMoveDrag(e) {
            if (internalDragActive || draggedEntry) return true;
            const types = e.dataTransfer && e.dataTransfer.types ? Array.prototype.slice.call(e.dataTransfer.types) : [];
            return types.indexOf(MOVE_TYPE) >= 0 || (types.indexOf("text/plain") >= 0 && types.indexOf("Files") < 0);
        }
        function isExternalFilesDrag(e) {
            return !isMoveDrag(e) && !!(e.dataTransfer && e.dataTransfer.types && Array.prototype.indexOf.call(e.dataTransfer.types, "Files") >= 0);
        }
        function draggedPathFromEvent(e) {
            if (draggedEntry && draggedEntry.path) return draggedEntry.path;
            try { return e.dataTransfer.getData(MOVE_TYPE) || e.dataTransfer.getData("text/plain"); } catch (err) { return ""; }
        }
        function clearDropTargets() {
            document.querySelectorAll(".drop-target, .drop-target-conflict").forEach(function (el) {
                el.classList.remove("drop-target"); el.classList.remove("drop-target-conflict");
            });
        }
        // Names inside a folder, fetched lazily for drag-over conflict checks (so dropping onto a
        // folder that already contains the name is refused unless Shift is held).
        function folderNames(folder) {
            if (folderNamesCache.has(folder)) return folderNamesCache.get(folder);
            const promise = fetch("/api/list?path=" + encodeURIComponent(folder)).then(function (r) {
                return r.ok ? r.json() : { files: [] };
            }).then(function (j) {
                return new Set((j.files || []).map(function (f) { return f.name; }));
            }).catch(function () { return new Set(); });
            folderNamesCache.set(folder, promise);
            return promise;
        }
        let cachedFolderNames = new Map();
        function noteFolderNames(folder, names) { cachedFolderNames.set(folder, names); }
        function draggedSources() {
            if (draggedEntry && draggedEntry.paths && draggedEntry.paths.length) return draggedEntry.paths.slice();
            return draggedEntry && draggedEntry.path ? [draggedEntry.path] : [];
        }
        function moveConflictFor(folder) {
            const names = cachedFolderNames.get(folder);
            if (!names) return null; // unknown yet (fetch in flight)
            return draggedSources().some(function (src) {
                const dest = joinPath(folder, baseNameOf(src));
                return dest !== src && names.has(baseNameOf(src));
            });
        }

        let moveGhostEl = null;

        // No full-screen overlay windows any more (neither for moves nor for uploads): like
        // Windows Explorer, the feedback is the highlighted target itself — the folder row,
        // the ".." row, a breadcrumb segment, Parent/Home, or the whole listing. These two
        // names stay as no-ops so the drag handlers keep one cleanup path.
        function showMoveOverlay(text) { /* explorer-style: target highlight only, no overlay */ }
        function hideMoveOverlay() { /* explorer-style: target highlight only, no overlay */ }
        function removeMoveGhost() {
            if (moveGhostEl && moveGhostEl.parentNode) moveGhostEl.parentNode.removeChild(moveGhostEl);
            moveGhostEl = null;
        }
        function showMoveGhost(name) {
            removeMoveGhost();
            moveGhostEl = document.createElement("div");
            moveGhostEl.textContent = name;
            moveGhostEl.style.cssText = "position:fixed;left:0;top:0;pointer-events:none;background:#1e293b;color:#e0e7ff;border:1px solid #6366f1;border-radius:9999px;padding:6px 12px;font-size:13px;font-weight:600;max-width:240px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
            document.body.appendChild(moveGhostEl);
            return moveGhostEl;
        }
        // The one place that ends every visual trace of a move drag: row dimming, drop-target
        // outlines, the grabbing cursor, the move overlay and the drag ghost. Called on drop and
        // on dragend (row and document level), so nothing can stay stuck after the mouse is released.
        function cleanupMoveDrag() {
            draggedEntry = null;
            internalDragActive = false;
            uploadZoneSince = 0;
            clearDropTargets();
            document.querySelectorAll("tr.dragging").forEach(function (el) { el.classList.remove("dragging"); });
            document.body.classList.remove("dnd-active");
            hideMoveOverlay();
            removeMoveGhost();
        }
        function moveTargetForEvent(e) {
            const withDrop = e.target && e.target.closest ? e.target.closest("[data-drop-path]") : null;
            if (withDrop) return { folder: withDrop.getAttribute("data-drop-path") || "/", el: withDrop };
            const tr = e.target && e.target.closest ? e.target.closest("tr[data-entry-path]") : null;
            if (tr && tr.getAttribute("data-entry-file") === "0") return { folder: tr.getAttribute("data-entry-path"), el: tr };
            return { folder: currentPath, el: tbody };
        }
        async function moveDraggedToFolder(source, destFolder, overwrite, destsOverride) {
            const sources = Array.isArray(source) ? source : [source];
            for (let idx = 0; idx < sources.length; idx++) {
                const src = sources[idx];
                const name = baseNameOf(src);
                if (!name || !src) continue;
                const dest = (destsOverride && destsOverride[idx]) || joinPath(destFolder, name);
                if (dest === src) continue;
                if (destFolder === src || destFolder.indexOf(src + "/") === 0) {
                    toast("A folder cannot be moved into itself.", "error");
                    continue;
                }
                await panelMove(src, dest, { overwrite: !!overwrite });
            }
            folderNamesCache.delete(destFolder);
            cachedFolderNames.delete(destFolder);
            // Selection survives the refresh (panelMove already remapped it to the new paths).
            load(currentPath, false);
        }
        function onMoveDragOver(e) {
            if (!isMoveDrag(e)) return;
            e.preventDefault();
            const t = moveTargetForEvent(e);
            // Resolve the target folder's contents (cached) so a name conflict is visible live:
            // without Shift the drop is refused (dropEffect none + red target), with Shift it
            // overwrites. While the list is still loading, kick the fetch and re-check on arrival.
            if (!cachedFolderNames.has(t.folder)) {
                folderNames(t.folder).then(function (names) {
                    noteFolderNames(t.folder, names);
                    if (draggedEntry) showMoveOverlay("Move to " + t.folder);
                });
            }
            const conflict = moveConflictFor(t.folder);
            if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
            clearDropTargets();
            if (t.el) t.el.classList.add(conflict === true && !e.shiftKey ? "drop-target-conflict" : "drop-target");
            let hintText;
            if (conflict === null) hintText = "Move to " + t.folder + " (checking conflicts…)";
            else if (conflict && e.shiftKey) hintText = "Overwrite in " + t.folder + " (Shift held)";
            else if (conflict) {
                const names = cachedFolderNames.get(t.folder);
                const fresh = names ? suggestedPathFor(joinPath(t.folder, baseNameOf(draggedSources()[0] || "")), new Set(Array.from(names).map(function (n) { return joinPath(t.folder, n); }))) : null;
                hintText = "Name exists in " + t.folder + (fresh ? " — it will be saved as " + fresh : "") + "; hold Shift to overwrite instead";
            } else hintText = "Move to " + t.folder;
            showMoveOverlay(hintText);
        }
        // Shared drop tail for internal moves (targeted drop and plain window drop): a name
        // conflict is never a silent overwrite — Shift overwrites, otherwise the entry is saved
        // under an automatically suggested free name ("name (1).txt").
        async function dropInternalMove(sources, destFolder, overwrite) {
            const destPaths = sources.map(function (s) { return joinPath(destFolder, baseNameOf(s)); });
            if (overwrite) {
                await moveDraggedToFolder(sources, destFolder, true);
                return;
            }
            const checked = await suggestDestNames(destPaths);
            const effDests = destPaths.map(function (d) { return checked.suggestions.get(d) || d; });
            await moveDraggedToFolder(sources, destFolder, false, effDests);
        }
        function onMoveDrop(e) {
            if (!isMoveDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();
            const t = moveTargetForEvent(e);
            const sources = draggedSources();
            const src = sources.length ? sources : (draggedPathFromEvent(e) ? [draggedPathFromEvent(e)] : []);
            const overwrite = !!e.shiftKey;
            cleanupMoveDrag();
            if (!src.length) return;
            dropInternalMove(src, t.folder, overwrite);
        }
        // Capture-phase dragstart on any listing row (including its buttons/links): from this
        // instant the drag is provably an internal move, so the OS-upload overlay can never
        // appear for it, whatever types the browser puts on the DataTransfer.
        document.addEventListener("dragstart", function (e) {
            const tr = e.target && e.target.closest ? e.target.closest("tr[data-entry-path]") : null;
            if (!tr) return;
            internalDragActive = true;
            uploadZoneSince = 0;
            hideDrop();
            dragDepth = 0;
        }, true);
        document.addEventListener("dragend", function () { internalDragActive = false; }, true);

        tbody.addEventListener("dragstart", function (e) {
            const tr = e.target && e.target.closest ? e.target.closest("tr[data-entry-path]") : null;
            if (!tr) return;
            const startPath = tr.getAttribute("data-entry-path");
            if (!selectedPaths.has(startPath)) { selectedPaths.clear(); selectedPaths.add(startPath); anchorEntry = startPath; applySelectionVisuals(); }
            const dragPaths = Array.from(selectedPaths);
            draggedEntry = {
                path: startPath,
                paths: dragPaths,
                name: dragPaths.length > 1 ? dragPaths.length + " items" : tr.getAttribute("data-entry-name"),
                isFile: tr.getAttribute("data-entry-file") === "1"
            };
            if (e.dataTransfer) {
                try {
                    e.dataTransfer.setData(MOVE_TYPE, draggedEntry.path);
                    e.dataTransfer.setData("text/plain", draggedEntry.path);
                } catch (err) {}
                e.dataTransfer.effectAllowed = "move";
                try {
                    if (e.dataTransfer.setDragImage) {
                        e.dataTransfer.setDragImage(showMoveGhost(draggedEntry.name), 12, 12);
                        // The snapshot is taken by setDragImage: park the chip offscreen so it does
                        // not sit visible in the corner for the rest of the drag.
                        if (moveGhostEl) { moveGhostEl.style.left = "-9999px"; moveGhostEl.style.top = "-9999px"; }
                    }
                } catch (err) {}
            }
            tr.classList.add("dragging");
            document.body.classList.add("dnd-active");
            showMoveOverlay("Move " + draggedEntry.name + " — drop on a folder row, the .. row, a breadcrumb segment, Parent or Home");
        });
        tbody.addEventListener("dragend", cleanupMoveDrag);
        // dragend also bubbles to the document whatever the drag source was: clean up there too, so
        // releasing the mouse anywhere (row, overlay, outside the panel) never leaves effects behind.
        document.addEventListener("dragend", cleanupMoveDrag);
        tbody.addEventListener("dragover", onMoveDragOver);
        tbody.addEventListener("dragleave", function (e) {
            const tr = e.target && e.target.closest ? e.target.closest("tr[data-entry-path]") : null;
            if (tr) tr.classList.remove("drop-target");
        });
        tbody.addEventListener("drop", onMoveDrop);
        breadcrumb.addEventListener("dragover", onMoveDragOver);
        breadcrumb.addEventListener("drop", onMoveDrop);
        btnParent.addEventListener("dragover", onMoveDragOver);
        btnParent.addEventListener("drop", onMoveDrop);
        const btnHome = document.getElementById("btn-home");
        if (btnHome) {
            btnHome.addEventListener("dragover", onMoveDragOver);
            btnHome.addEventListener("drop", onMoveDrop);
        }

        breadcrumb.addEventListener("click", function (e) {
            const b = e.target && e.target.closest ? e.target.closest("[data-nav]") : null;
            if (b) { e.preventDefault(); load(b.getAttribute("data-nav"), true); }
        });

        if (filterInput) {
            filterInput.addEventListener("input", function () {
                if (lastListing) render(lastListing);
            });
        }

        if (btnNewFile) {
            btnNewFile.addEventListener("click", async function () {
                const name = await askText("New file", "File name in " + currentPath, "");
                if (name === null || name === undefined) return;
                const clean = name.trim();
                if (!clean || clean.indexOf("/") >= 0 || clean === "." || clean === "..") {
                    toast("Please enter a single file name.", "error");
                    return;
                }
                const target = joinPath(currentPath, clean);
                // Ask the server, not the (possibly filtered/stale) listing, whether the name is taken.
                const conflicts = await checkConflicts([target]);
                const hit = conflicts.get(target);
                if (hit && hit.exists && !hit.isFile) {
                    toast('A folder named "' + clean + '" already exists here.', "error");
                    return;
                }
                if (hit && hit.exists && !(await askConfirm("File exists", '"' + clean + '" already exists. Replace it with an empty file?'))) return;
                try {
                    const r = await fetch("/api/upload?path=" + encodeURIComponent(target), { method: "PUT", body: "" });
                    if (!r.ok) {
                        toast("Could not create file: " + (await panelApiError(r)), "error");
                        return;
                    }
                } catch (e) {
                    toast("Could not create file: " + e.message, "error");
                    return;
                }
                toast("Created file " + target, "ok");
                // Reload, then verify the new file actually shows up in the listing (a staged
                // placeholder can lag a moment); retry the reload a few times before giving up.
                await load(currentPath, false);
                for (let attempt = 0; attempt < 4; attempt++) {
                    const listed = lastListing && (lastListing.files || []).some(function (f) { return f.name === clean; });
                    if (listed) break;
                    await new Promise(function (resolve) { setTimeout(resolve, 250); });
                    await load(currentPath, false);
                }
            });
        }

        /* Drag & drop: walk dropped entries so folders keep their relative paths. */
        let dragDepth = 0;
        // Explorer-style upload feedback: highlight the would-be target (folder row, ".." row,
        // breadcrumb, Parent/Home, or the listing for the current folder). No overlay window.
        function highlightUploadZone(e) {
            const t = moveTargetForEvent(e);
            clearDropTargets();
            if (t.el) t.el.classList.add("drop-target");
            return t;
        }
        function showDrop() { /* kept as a no-op name; highlightUploadZone does the visual work */ }
        function hideDrop() { clearDropTargets(); }
        function isFilesDrag(e) {
            return !!(e.dataTransfer && e.dataTransfer.types && Array.prototype.indexOf.call(e.dataTransfer.types, "Files") >= 0);
        }
        function uploadDropFolderForEvent(e) {
            const t = e.target && e.target.closest ? e.target.closest("tbody, #breadcrumb, #btn-parent, #btn-home, [data-drop-path]") : null;
            return t ? moveTargetForEvent(e).folder : null;
        }
        window.addEventListener("dragenter", function (e) {
            // Upload highlighting is only for files coming from the OS into the panel: never for
            // an internal move drag. The highlight itself is applied on dragover, explorer-style.
            if (isExternalFilesDrag(e)) {
                const folder = uploadDropFolderForEvent(e);
                if (folder !== null) dragDepth++;
            }
        });
        window.addEventListener("dragover", function (e) {
            e.preventDefault();
            if (!e.dataTransfer) return;
            if (isMoveDrag(e)) {
                e.dataTransfer.dropEffect = "move";
                const insideTarget = e.target && e.target.closest &&
                    (e.target.closest("tbody") || e.target.closest("#breadcrumb") || e.target.closest("#btn-parent") || e.target.closest("#btn-home"));
                if (!insideTarget) {
                    // Outside every specific target a drop still means "current folder":
                    // highlight the listing itself, explorer-style, instead of any overlay.
                    clearDropTargets();
                    tbody.classList.add("drop-target");
                }
            } else if (isExternalFilesDrag(e)) {
                const folder = uploadDropFolderForEvent(e);
                if (folder !== null) {
                    e.dataTransfer.dropEffect = "copy";
                    highlightUploadZone(e);
                } else {
                    e.dataTransfer.dropEffect = "none";
                    hideDrop();
                }
            } else {
                e.dataTransfer.dropEffect = "copy";
            }
        });
        window.addEventListener("dragleave", function (e) {
            if (isExternalFilesDrag(e)) {
                dragDepth = Math.max(0, dragDepth - 1);
                if (dragDepth === 0) { uploadZoneSince = 0; hideDrop(); }
            }
        });
        window.addEventListener("drop", async function (e) {
            e.preventDefault();
            dragDepth = 0;
            uploadZoneSince = 0;
            hideDrop();
            if (isMoveDrag(e)) {
                // An internal move released outside every specific drop target (folder row,
                // breadcrumb, Parent, the ".." row): it still counts as a drop into the current
                // folder, and it must never be treated as an upload. Same conflict rule as a
                // targeted drop: an existing destination refuses unless Shift is held.
                const sources = draggedSources().length ? draggedSources() : (draggedPathFromEvent(e) ? [draggedPathFromEvent(e)] : []);
                const destFolder = currentPath;
                const overwrite = !!e.shiftKey;
                cleanupMoveDrag();
                if (!sources.length) return;
                await dropInternalMove(sources, destFolder, overwrite);
                return;
            }
            const destFolder2 = moveTargetForEvent(e).folder;
            const dropped = await collectDroppedFiles(e.dataTransfer, destFolder2);
            await uploadItemsWithConfirm(dropped, { destFolder: destFolder2, startOverwrite: !!e.shiftKey });
        });

        async function collectDroppedFiles(dt, destFolder) {
            const out = [];
            const base = destFolder || currentPath;
            try {
                const entries = [];
                const itemsArr = dt && dt.items ? Array.prototype.slice.call(dt.items) : [];
                for (const dtItem of itemsArr) {
                    if (dtItem.kind === "file" && dtItem.webkitGetAsEntry) {
                        const entry = dtItem.webkitGetAsEntry();
                        if (entry) entries.push(entry);
                    }
                }
                for (const entry of entries) await walkEntry(entry, "", out, base);
            } catch (e) {}
            if (!out.length && dt && dt.files) {
                return Array.prototype.map.call(dt.files, function (f) {
                    return { file: f, relPath: f.webkitRelativePath || f.name, basePath: base };
                });
            }
            return out;
        }

        async function walkEntry(entry, prefix, out, base) {
            if (entry.isFile) {
                const f = await new Promise(function (resolve, reject) { entry.file(resolve, reject); });
                out.push({ file: f, relPath: prefix + f.name, basePath: base || currentPath });
            } else if (entry.isDirectory) {
                const children = await readEntryBatch(entry.createReader());
                for (const child of children) await walkEntry(child, prefix + entry.name + "/", out, base);
            }
        }

        function readEntryBatch(reader) {
            return new Promise(function (resolve, reject) {
                const all = [];
                function nextBatch() {
                    reader.readEntries(function (entries) {
                        if (!entries.length) { resolve(all); return; }
                        for (const entry of entries) all.push(entry);
                        nextBatch();
                    }, reject);
                }
                nextBatch();
            });
        }

        /* Keyboard navigation + internal clipboard: Ctrl click toggles rows, Shift click ranges,
           Ctrl+A selects all, arrows move, Enter opens, Delete asks (Shift+Delete deletes at once),
           Backspace or "\" goes to the parent folder, and Ctrl+C/X/V copy/cut/paste inside the
           panel. Ctrl+V with files copied in the OS file manager uploads them instead (the paste
           event below), after a confirmation listing sizes and conflicts — Enter confirms. */
        function clipboardSourcePaths() {
            if (selectedPaths.size) return Array.from(selectedPaths);
            return anchorEntry ? [anchorEntry] : [];
        }
        function copySelectionToClipboard(mode) {
            const paths = clipboardSourcePaths();
            if (!paths.length) return;
            internalClipboard = { mode: mode, paths: paths.slice() };
            toast((mode === "cut" ? "Cut " : "Copied ") + paths.length + " item(s) — Ctrl+V to paste here or in another folder", "info");
            try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(paths.join("\\n")).catch(function () {});
                }
            } catch (e) {}
        }
        async function pasteInternalClipboard(startOverwrite) {
            if (!internalClipboard || !internalClipboard.paths.length) return;
            const mode = internalClipboard.mode;
            const sources = internalClipboard.paths.slice();
            const dests = sources.map(function (s) { return joinPath(currentPath, baseNameOf(s)); });
            const checked = await suggestDestNames(dests);
            const suggestions = checked.suggestions;
            const anyConflict = sources.some(function (s, i) { return suggestions.has(dests[i]); });
            function effectiveDest(i, overwrite) {
                return overwrite ? dests[i] : (suggestions.get(dests[i]) || dests[i]);
            }
            function linesFor(overwrite) {
                return sources.map(function (s, i) {
                    const eff = effectiveDest(i, overwrite);
                    if (!suggestions.has(dests[i])) {
                        return { main: (mode === "cut" ? "Move " : "Copy ") + s, detail: "→ " + eff };
                    }
                    return overwrite
                        ? { main: (mode === "cut" ? "Move " : "Copy ") + s, detail: "→ " + eff + " (overwrite)", conflict: true, conflictSize: null }
                        : { main: (mode === "cut" ? "Move " : "Copy ") + s, detail: "→ " + eff + " (name taken, automatically renamed)", badge: "RENAMED" };
                });
            }
            const verdict = await askUploadConfirm({
                title: (mode === "cut" ? "Move" : "Copy") + " " + sources.length + (sources.length === 1 ? " item" : " items") + " here?",
                sub: "Into " + currentPath + (anyConflict ? " — conflicts get a new name automatically, unless overwrite is ticked (or Shift held)" : ""),
                lines: linesFor(!!startOverwrite),
                confirmLabel: mode === "cut" ? "Move" : "Paste",
                startOverwrite: !!startOverwrite,
                showOverwrite: anyConflict,
                rerenderLines: function (overwrite) {
                    renderUploadConfirmLines(linesFor(overwrite));
                    return overwrite && anyConflict;
                }
            });
            if (!verdict) return;
            let allOk = true;
            for (let i = 0; i < sources.length; i++) {
                const effDest = effectiveDest(i, verdict.overwrite);
                if (effDest === sources[i]) continue;
                const ok = mode === "cut"
                    ? await panelMove(sources[i], effDest, { overwrite: verdict.overwrite, quiet: true })
                    : await panelCopy(sources[i], effDest, { overwrite: verdict.overwrite, quiet: true });
                if (!ok) allOk = false;
            }
            if (mode === "cut" && allOk) internalClipboard = null;
            if (allOk && sources.length) toast((mode === "cut" ? "Moved " : "Pasted ") + sources.length + " item(s) into " + currentPath, "ok");
            load(currentPath, false);
        }

        async function deleteSelectedNow() {
            const paths = clipboardSourcePaths();
            if (!paths.length) return;
            try {
                for (const p of paths) await deleteEntryNow(p);
                selectedPaths.clear();
                toast("Deleted " + (paths.length === 1 ? paths[0] : paths.length + " items"), "ok");
                load(currentPath, false);
            } catch (e) {
                toast("Could not delete: " + e.message, "error");
            }
        }

        document.addEventListener("keydown", function (e) {
            const mod = e.ctrlKey || e.metaKey;
            // Editor: Ctrl+S saves from anywhere inside the modal.
            if (mod && (e.key === "s" || e.key === "S" || e.code === "KeyS") && previewEditing && !previewModal.classList.contains("hidden")) {
                e.preventDefault();
                savePreviewEdit();
                return;
            }
            if (isAnyModalOpen()) {
                if (e.key === "Escape") {
                    closeDeleteModals();
                    closePreview();
                    settlePrompt(null);
                    settleUploadConfirm(null);
                }
                return;
            }
            if (isTypingTarget(e)) return;
            const key = e.key;
            if (mod && (key === "c" || key === "C" || e.code === "KeyC")) { e.preventDefault(); copySelectionToClipboard("copy"); return; }
            if (mod && (key === "x" || key === "X" || e.code === "KeyX")) { e.preventDefault(); copySelectionToClipboard("cut"); return; }
            if (mod && (key === "v" || key === "V" || e.code === "KeyV")) {
                if (internalClipboard) { e.preventDefault(); pasteInternalClipboard(e.shiftKey); }
                // Without an internal clipboard, let the paste event handle OS-copied files.
                return;
            }
            if (mod && (key === "a" || key === "A" || e.code === "KeyA")) {
                e.preventDefault();
                selectedPaths.clear();
                lastOrder.forEach(function (p) { selectedPaths.add(p); });
                if (lastOrder.length) anchorEntry = lastOrder[0];
                applySelectionVisuals();
                return;
            }
            if (key === "Backspace" || key === "\\\\") {
                e.preventDefault();
                if (currentPath !== "/") load(parentPathOf(currentPath), true);
                return;
            }
            if (key === "Delete") {
                e.preventDefault();
                const paths = clipboardSourcePaths();
                if (!paths.length) return;
                if (e.shiftKey) deleteSelectedNow();
                else openDelete(paths, false);
                return;
            }
            if (key === "ArrowDown" || key === "ArrowUp") {
                e.preventDefault();
                if (!lastOrder.length) return;
                let idx = anchorEntry ? lastOrder.indexOf(anchorEntry) : -1;
                if (idx < 0) idx = selectedPaths.size ? lastOrder.indexOf(Array.from(selectedPaths)[0]) : 0;
                idx = key === "ArrowDown" ? Math.min(lastOrder.length - 1, idx + 1) : Math.max(0, idx - 1);
                selectRow(lastOrder[idx], { shiftKey: e.shiftKey, ctrlKey: false, metaKey: false });
                const tr = tbody.querySelector('tr[data-entry-path="' + CSS.escape(lastOrder[idx]) + '"]');
                if (tr) tr.scrollIntoView({ block: "nearest" });
                return;
            }
            if (key === "Enter") {
                const target = anchorEntry || (selectedPaths.size ? Array.from(selectedPaths)[0] : null);
                if (!target || !lastListing) return;
                const entry = (lastListing.files || []).find(function (f) {
                    return (data_path_of(target) + "/" + f.name) === target;
                });
                function data_path_of(p) { const i = p.lastIndexOf("/"); return i <= 0 ? "" : p.slice(0, i); }
                if (!entry) return;
                e.preventDefault();
                if (!entry.file) load(target, true);
                else if (previewKindFor(entry.name)) openPreview(target, entry.size || null);
                else downloadEntryFile(target);
            }
        });

        // Files copied in the OS clipboard (Ctrl+C in Explorer/Finder, then Ctrl+V here): ask first,
        // with sizes and conflicts, Enter confirms. Our own internal clipboard is handled above and
        // never reaches this event because its Ctrl+V is prevented.
        document.addEventListener("paste", function (e) {
            const files = e.clipboardData && e.clipboardData.files ? Array.prototype.slice.call(e.clipboardData.files) : [];
            if (!files.length) return;
            if (isAnyModalOpen() || isTypingTarget(e)) return;
            e.preventDefault();
            const items = files.map(function (f) { return { file: f, relPath: f.name, basePath: currentPath }; });
            uploadItemsWithConfirm(items, { title: "Upload pasted files?", destFolder: currentPath });
        });

        // popstate for back/forward
        window.addEventListener("popstate", function () { load(pathFromLocation(), false); });

        load(currentPath, false);
    </script>

    <script src="https://cdn.jsdelivr.net/npm/flowbite@2.5.2/dist/flowbite.min.js"></script>
</body>
</html>`;
}

function folderIcon(): string {
    return `<svg class="w-5 h-5 text-amber-400" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="currentColor" viewBox="0 0 20 20"><path d="M2 4a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v1H2V4zm0 4h16v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8z"/></svg>`;
}

function fileIcon(): string {
    return `<svg class="w-5 h-5 text-slate-400" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="currentColor" viewBox="0 0 20 20"><path d="M4 2a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7l-5-5H4zm7 1.5L16.5 9H11V3.5z"/></svg>`;
}

function homeIcon(): string {
    return `<svg class="w-3.5 h-3.5" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 20 20"><path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="m4 12 8-8 8 8M6 10.5V19a1 1 0 0 0 1 1h3v-4a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v4h3a1 1 0 0 0 1-1v-8.5"/></svg>`;
}

function parentIcon(): string {
    return `<svg class="w-3.5 h-3.5" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 14 10"><path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 5H1m0 0 4 4M1 5l4-4"/></svg>`;
}

function refreshIcon(): string {
    return `<svg class="w-3.5 h-3.5" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 18 20"><path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M16 1v5h-5M2 19v-5h5m10-4a8 8 0 0 1-14.947 3.97M1 10a8 8 0 0 1 14.947-3.97"/></svg>`;
}

function downloadIcon(): string {
    return `<svg class="w-3.5 h-3.5" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 16 18"><path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 1v11m0 0 4-4m-4 4L4 8m-3 9h14"/></svg>`;
}

function uploadIcon(): string {
    return `<svg class="w-3.5 h-3.5" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 20 20"><path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 13V3m0 0L4.5 8.5M10 3l5.5 5.5M3 17h14"/></svg>`;
}

function folderUploadIcon(): string {
    return `<svg class="w-3.5 h-3.5" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 20 20"><path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 17V5a1 1 0 0 1 1-1h4l2 2h6a1 1 0 0 1 1 1v10M3 17h14M10 14v-5m0 0L7.5 11.5M10 9l2.5 2.5"/></svg>`;
}

function folderPlusIcon(): string {
    return `<svg class="w-3.5 h-3.5" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 20 20"><path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2 5a1 1 0 0 1 1-1h4l2 2h8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5zm8 6v4m-2-2h4"/></svg>`;
}

function cloudIcon(): string {
    return `<svg class="w-5 h-5" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 20 18"><path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 14v-4m0 0 2 2m-2-2-2 2M5 14a4 4 0 0 1-1-7.874V6a4 4 0 0 1 7.75-1.344A3.5 3.5 0 0 1 16.5 8.5a3.5 3.5 0 0 1-1.5 6.5H5z"/></svg>`;
}