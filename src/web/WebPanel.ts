import express from "express";
import archiver from "archiver";
import path from "path";

import DICloudApp from "../DICloudApp.js";
import { IEntry } from "../file/VolumeEx.js";

/**
 * Registers the small HTTP file browser and the on-demand ZIP download on top of an express app.
 *
 * The ZIP route used to create a read stream for every file in the folder at once, which for a large
 * folder meant hundreds of open descriptors and concurrent Discord downloads. It now opens at most
 * `zipConcurrency` streams at a time.
 */
export function registerWebPanel(
    app: DICloudApp,
    web: express.Application,
    relativePath: string,
    zipConcurrency?: number,
): void {
    const concurrency = Math.max(1, zipConcurrency || 5);

    // JSON listing endpoint used by the AJAX-driven UI.
    web.get("/api/list", async (req, res) => {
        const requestedPath = safeRequestPath((req.query.path as string) || "/");
        if (!requestedPath) {
            res.status(400).json({ error: "Invalid path" });
            return;
        }
        if (!app.getFs().existsSync(requestedPath)) {
            res.status(404).json({ error: "Not found" });
            return;
        }
        const files = app.getFs().getFilesAndFolders(requestedPath);
        const parentPath = requestedPath.split("/").slice(0, -1).join("/") || "/";
        let folderSize = 0;
        try { folderSize = (app.getFs() as any).getTreeSizeRecursive(requestedPath); } catch (e) {}
        res.json({
            path: requestedPath,
            parent: parentPath,
            size: folderSize,
            files: files.map((f) => ({ name: f.name, file: !!f.file, size: f.size, created: f.created, modified: f.modified })),
        });
    });

    // ZIP download of a folder (or a single file). Streams are opened in batches so that a folder with
    // hundreds of files never holds hundreds of open read streams / concurrent provider downloads.
    web.get(/.*\.zip$/, async (req, res) => {
        const requestedPath = safeRequestPath(req.path.endsWith(".zip") ? req.path.slice(0, -4) : req.path);
        if (!requestedPath) {
            res.status(400).send("Invalid path");
            return;
        }
        LogSafe("Requested zip path:", requestedPath);

        if (!app.getFs().existsSync(requestedPath)) {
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

        const files = app.getFs().getFilesWithPathRecursive(requestedPath);
        const entries = Object.entries(files).map(([filePath, file]) => ({
            name: filePath.replace(requestedPath, ""),
            file,
        }));

        try {
            for (let i = 0; i < entries.length; i += concurrency) {
                const batch = entries.slice(i, i + concurrency);
                const streams = await Promise.all(batch.map((entry) => app.getProvider().createReadStream(entry.file)));
                streams.forEach((stream, index) => {
                    zip.append(stream, { name: batch[index].name });
                });
                // Wait until archiver has consumed every stream in this batch before opening the next one.
                for (let j = 0; j < batch.length; j++) {
                    await new Promise<void>((resolve) => {
                        zip.once("entry", () => resolve());
                    });
                }
            }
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

    // Plain file listing page (shell; content loaded via AJAX).
    web.get("/*", async (req, res) => {
        const requestedPath = safeRequestPath(req.path);
        if (!requestedPath) {
            res.status(400).send("Invalid path");
            return;
        }
        LogSafe("Requested path:", requestedPath);

        if (!app.getFs().existsSync(requestedPath)) {
            res.status(404).send("Not found");
            return;
        }

        res.send(buildShellHtml(relativePath));
    });
}

function safeRequestPath(input: string): string | null {
    let decoded: string;
    try {
        decoded = decodeURIComponent(input);
    } catch {
        return null;
    }
    const normalized = path.posix.normalize(decoded.replace(/\\/g, "/"));
    if (normalized.includes("\u0000")) {
        return null;
    }
    if (normalized === "" ) {
        return "/";
    }
    return normalized;
}

function LogSafe(...args: unknown[]): void {
    // eslint-disable-next-line no-console
    console.log(...args);
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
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
</head>
<body class="bg-[#0a0f1e] min-h-screen text-slate-100">
    <nav class="bg-[#0d1324]/90 backdrop-blur border-b border-[#1e293b] sticky top-0 z-10 shadow-lg shadow-black/30">
        <div class="max-w-screen-xl flex flex-wrap items-center justify-between mx-auto p-4">
            <a href="/" data-nav="/" class="flex items-center space-x-3 rtl:space-x-reverse cursor-pointer">
                <span class="inline-flex items-center justify-center w-9 h-9 rounded-xl bg-gradient-to-br from-indigo-500 to-indigo-700 text-white shadow-md shadow-indigo-900/50 ring-1 ring-indigo-400/30">
                    ${cloudIcon()}
                </span>
                <span class="self-center text-lg font-bold tracking-tight">DICloud Files</span>
            </a>
            <div class="flex flex-wrap gap-2">
                <button type="button" data-nav="/" class="nav-btn">
                    ${homeIcon()} Home
                </button>
                <button type="button" id="btn-parent" class="nav-btn">
                    ${parentIcon()} Parent
                </button>
                <button type="button" id="btn-refresh" class="nav-btn">
                    ${refreshIcon()} Refresh
                </button>
                <a id="btn-zip" href="#" class="nav-btn nav-btn-emerald hidden">
                    ${downloadIcon()} Download ZIP
                </a>
            </div>
        </div>
    </nav>

    <div class="max-w-screen-xl mx-auto p-4">
        <nav class="flex mb-3" aria-label="Breadcrumb">
            <ol class="inline-flex items-center space-x-1 md:space-x-2 rtl:space-x-reverse">
                <li class="inline-flex items-center">
                    <span id="breadcrumb" class="text-sm font-medium text-slate-400">/</span>
                </li>
            </ol>
        </nav>

        <div id="loading" class="hidden mb-3 flex items-center gap-2 text-sm text-indigo-300">
            <svg class="w-4 h-4 animate-spin" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"></path></svg>
            Loading…
        </div>
        <div class="relative shadow-2xl sm:rounded-2xl border border-[#1e293b] bg-[#0f172a]/70 overflow-hidden min-h-[60vh]">
            <table class="w-full text-sm text-left text-slate-400 table-fixed">
                <colgroup>
                    <col style="width:34%"><col style="width:10%"><col style="width:10%"><col style="width:16%"><col style="width:16%"><col style="width:14%">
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

    <style>
        .nav-btn {
            display: inline-flex; align-items: center; gap: 0.375rem;
            color: #e2e8f0; background: #1e293b;
            border: 1px solid #475569; border-radius: 0.625rem;
            font-size: 0.8125rem; font-weight: 600;
            padding: 0.375rem 0.75rem;
            box-shadow: none; transition: background-color 0.15s, border-color 0.15s, color 0.15s;
            cursor: pointer;
        }
        .nav-btn:hover { background: #334155; border-color: #64748b; color: #fff; }
        .nav-btn:focus { outline: none; box-shadow: 0 0 0 3px rgba(99,102,241,0.35); }
        .nav-btn-emerald { color: #6ee7b7; border-color: #10b981; background: rgba(16,185,129,0.12); }
        .nav-btn-emerald:hover { background: rgba(16,185,129,0.22); color: #a7f3d0; }
        .row-link { display: inline-flex; align-items: center; gap: 0.5rem; }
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

        const tbody = document.getElementById("listing");
        const breadcrumb = document.getElementById("breadcrumb");
        const btnParent = document.getElementById("btn-parent");
        const btnRefresh = document.getElementById("btn-refresh");
        const btnZip = document.getElementById("btn-zip");

        function esc(s) {
            return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
        }

        async function load(path, push) {
            currentPath = path;
            // update URL with hash for back/forward navigation
            try {
                if (push) history.pushState({path: path}, "", "#" + encodeURIComponent(path));
                else history.replaceState({path: path}, "", "#" + encodeURIComponent(path));
            } catch (e) {}
            breadcrumb.textContent = path;
            const loading = document.getElementById("loading");
            if (loading) loading.classList.remove("hidden");
            tbody.style.transition = "none";
            tbody.style.opacity = "1";
            tbody.innerHTML = (function(){ let h=""; for(let i=0;i<8;i++) h += '<tr class="skeleton-row"><td colspan="6" class="px-6 py-4"><div class="h-4 rounded bg-slate-700/40 animate-pulse" style="width:' + (40 + (i*7)%50) + '%"></div></td></tr>'; return h; })();
            try {
                const r = await fetch("/api/list?path=" + encodeURIComponent(path));
                if (!r.ok) throw new Error("HTTP " + r.status);
                const data = await r.json();
                render(data);
            } catch (err) {
                tbody.innerHTML = '<tr class="bg-slate-900"><td colspan="6" class="px-6 py-8 text-center text-red-400">Failed to load: ' + esc(err.message) + '</td></tr>';
            } finally {
                const loading2 = document.getElementById("loading");
                if (loading2) loading2.classList.add("hidden");
                tbody.style.opacity = "1";
            }
        }

        function render(data) {
            currentSize = data.size || 0;
            const sorted = (data.files || []).slice().sort(function (a, b) {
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
            const rows = sorted.map(function (f) {
                const currentPath = data.path === "/" ? "" : data.path;
                const filePath = f.file ? ("/" + REL + currentPath + "/" + f.name) : (currentPath + "/" + f.name);
                const zipPath = !f.file ? (currentPath + "/" + f.name + ".zip") : null;
                const typeBadge = f.file
                    ? '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-slate-700/60 text-slate-300 ring-1 ring-slate-600">File</span>'
                    : '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30">Folder</span>';
                const icon = f.file ? fileIconFor(f.name) : folderSvg;
                const navAttr = f.file ? "" : 'data-nav="' + esc(filePath) + '"';
                const nameCell = f.file
                    ? '<a href="' + esc(filePath) + '" title="' + esc(f.name) + '" class="flex items-center gap-3 text-slate-100 hover:text-indigo-400 font-medium row-link min-w-0">' + icon + '<span class="truncate">' + esc(f.name) + '</span></a>'
                    : '<a href="' + esc(filePath) + '" data-nav="' + esc(filePath) + '" title="' + esc(f.name) + '" class="flex items-center gap-3 text-slate-100 hover:text-indigo-400 font-medium row-link min-w-0 cursor-pointer">' + icon + '<span class="truncate">' + esc(f.name) + '</span></a>';
                const zipCell = zipPath
                    ? '<a href="' + esc(zipPath) + '" class="inline-flex items-center gap-1.5 text-emerald-300 hover:text-emerald-200 text-xs font-semibold bg-emerald-500/10 hover:bg-emerald-500/20 px-2.5 py-1 rounded-lg ring-1 ring-emerald-500/30 transition-colors">' + zipIconInline() + ' ZIP</a>'
                    : "";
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
                return '<tr class="border-b border-slate-800/60 hover:bg-slate-800/40 transition-colors">' +
                    '<td class="px-6 py-4 overflow-hidden">' + nameCell + '</td>' +
                    '<td class="px-6 py-4 whitespace-nowrap">' + typeBadge + '</td>' +
                    '<td class="px-6 py-4 text-right text-slate-300 whitespace-nowrap">' + fmtSize(f.size) + '</td>' +
                    '<td class="px-6 py-4 text-slate-400 text-xs whitespace-nowrap">' + fmtDate(f.created) + '</td>' +
                    '<td class="px-6 py-4 text-slate-400 text-xs whitespace-nowrap">' + fmtDate(f.modified) + '</td>' +
                    '<td class="px-6 py-4 text-right whitespace-nowrap">' + zipCell + '</td>' +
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
            tbody.style.transition = "opacity .5s ease";
            tbody.style.opacity = "0";
            tbody.innerHTML = (rows || '<tr class="bg-slate-900"><td colspan="6" class="px-6 py-8 text-center text-slate-500">Empty folder</td></tr>') + pad;
            requestAnimationFrame(function () { requestAnimationFrame(function () { tbody.style.opacity = "1"; }); });

            // parent button
            btnParent.onclick = function () { load(data.parent || "/", true); };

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
            if (currentSize > 250 * 1024 * 1024) {
                const mb = (currentSize / 1024 / 1024).toFixed(0);
                if (!confirm("This folder is about " + mb + " MB. Download as ZIP?")) {
                    e.preventDefault();
                }
            }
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

function cloudIcon(): string {
    return `<svg class="w-5 h-5" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 20 18"><path stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 14v-4m0 0 2 2m-2-2-2 2M5 14a4 4 0 0 1-1-7.874V6a4 4 0 0 1 7.75-1.344A3.5 3.5 0 0 1 16.5 8.5a3.5 3.5 0 0 1-1.5 6.5H5z"/></svg>`;
}