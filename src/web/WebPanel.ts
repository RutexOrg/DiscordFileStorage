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
        const requestedPath = req.path.replace(".zip", "");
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
        const requestedPath = req.path;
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

function LogSafe(...args: unknown[]): void {
    // Avoid importing Log here to keep this module free of side effects; console is fine for the browser.
    // eslint-disable-next-line no-console
    console.log(...args);
}

function buildListingHtml(requestedPath: string, parentPath: string, files: IEntry[], relativePath: string): string {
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
            <a href="${parentPath}" class="menu-item">Parent</a>
            <a href="${requestedPath}" class="menu-item">Refresh</a>
            ${requestedPath !== "/" ? `<a href="${requestedPath}.zip" class="menu-item">Download ZIP</a>` : ""}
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
                <a href="${filePath}">${file.file ? "" : "dir "}${file.name}</a>
                ${zipPath ? `<a href="${zipPath}" class="zip-link">zip</a>` : ""}
            </li>`;
                })
                .join("")}
        </ul>
    </body>
</html>`;
}
