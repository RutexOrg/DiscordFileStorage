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

    // Plain file listing page.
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

        const files = app.getFs().getFilesAndFolders(requestedPath);
        const parentPath = requestedPath.split("/").slice(0, -1).join("/") || "/";

        const html = buildListingHtml(requestedPath, parentPath, files, relativePath);
        res.send(html);
    });
}

function safeRequestPath(input: string): string | null {
    let decoded: string;
    try {
        decoded = decodeURIComponent(input);
    } catch {
        return null;
    }
    // Normalize separators and collapse traversal segments; the virtual FS is rooted at "/" so a normalized
    // path can never escape the managed tree, but we still reject anything that decodes to a null byte.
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
    // Avoid importing Log here to keep this module free of side effects; console is fine for the browser.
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

function buildListingHtml(requestedPath: string, parentPath: string, files: IEntry[], relativePath: string): string {
    const safeRequested = escapeHtml(requestedPath);
    const safeParent = escapeHtml(parentPath);
    const safeRelative = escapeHtml(relativePath);
    return `
<!DOCTYPE html>
<html>
    <head>
        <title>DICloud Files</title>
        <style>
            body { font-family: 'Segoe UI', Arial, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px; background-color: #f5f5f5; }
            h1 { color: #2c3e50; text-align: center; margin-bottom: 30px; padding-bottom: 10px; border-bottom: 2px solid #3498db; }
            .menu { display: flex; gap: 10px; margin-bottom: 20px; justify-content: center; }
            .menu-item { padding: 8px 16px; background-color: #3498db; color: white; text-decoration: none; border-radius: 4px; }
            .menu-item:hover { background-color: #2980b9; }
            ul { list-style: none; padding: 0; }
            .file { background-color: white; margin: 10px 0; padding: 12px 20px; border-radius: 5px; box-shadow: 0 2px 5px rgba(0,0,0,0.1); transition: transform 0.2s ease; display: flex; justify-content: space-between; align-items: center; }
            .file:hover { transform: translateX(5px); box-shadow: 0 4px 8px rgba(0,0,0,0.15); }
            .file a { color: #2980b9; text-decoration: none; font-size: 16px; }
            .file a:hover { color: #3498db; }
            .zip-link { color: #27ae60; padding-left: 15px; }
            .back-button { display: inline-block; padding: 8px 16px; background-color: #3498db; color: white; text-decoration: none; border-radius: 4px; margin-bottom: 20px; }
            .back-button:hover { background-color: #2980b9; }
        </style>
    </head>
    <body>
        <div class="menu">
            <a href="/" class="menu-item">Home</a>
            <a href="${safeParent}" class="menu-item">Parent</a>
            <a href="${safeRequested}" class="menu-item">Refresh</a>
            ${requestedPath !== "/" ? `<a href="${safeRequested}.zip" class="menu-item">Download ZIP</a>` : ""}
        </div>
        <h1>DICloud Files</h1>
        <ul>
            ${files
                .map((file) => {
                    const currentPath = requestedPath === "/" ? "" : requestedPath;
                    const filePath = file.file ? `/${relativePath}${currentPath}/${file.name}` : `${currentPath}/${file.name}`;
                    const zipPath = !file.file ? `${currentPath}/${file.name}.zip` : null;
                    return `
            <li class="file">
                <a href="${escapeHtml(filePath)}">${file.file ? "" : "dir "}${escapeHtml(file.name)}</a>
                ${zipPath ? `<a href="${escapeHtml(zipPath)}" class="zip-link">zip</a>` : ""}
            </li>`;
                })
                .join("")}
        </ul>
    </body>
</html>`;
}
