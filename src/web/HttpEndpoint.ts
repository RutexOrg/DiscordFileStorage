import path from "path";
import type { Request, Response } from "express";
import { Readable } from "stream";
import mime from "mime-types";

import DICloudApp from "../DICloudApp.js";
import { DiFSError, httpStatusForDiFSError } from "../fs/DiFSError.js";
import { diFSContext } from "../fs/DiFSContext.js";
import type { DiFSStartedWrite } from "../fs/DiFS.js";
import Log from "../Log.js";

/**
 * Plain-HTTP file endpoint: the transport rclone's `http` backend reads (https://rclone.org/http/),
 * and the one the web panel uploads through.
 *
 * rclone's http backend is read-only, but it is a picky reader:
 *
 *  - a directory is an HTML page (`Content-Type: text/html`) whose `<a href>` links are the entries.
 *    Only single-level names survive its parser, so the listing emits exactly one relative link per
 *    entry (folders with a trailing `/`) and nothing else — no sort links, no parent link;
 *  - every file is then `HEAD`-ed for its size and `Last-Modified`, so both must be exact (plaintext
 *    sizes, with the encryption overhead of the stored chunks subtracted);
 *  - files are read with `Range` requests when seeking/multi-threading, so ranges are honoured;
 *  - a path without a trailing slash is probed with `HEAD`: a 2xx answer means "that is a file", so a
 *    directory answered without a trailing slash would be mistaken for one. Directories therefore
 *    redirect to their trailing-slash URL.
 *
 * `PUT` is accepted on the same paths (rclone itself will never send one — its http remote is read
 * only), which makes the endpoint usable with `curl -T` and from the web panel, through the exact same
 * staging/commit pipeline as a WebDAV PUT.
 */

/* ----------------------------------------------------------------------------------------- */
/* Paths                                                                                     */
/* ----------------------------------------------------------------------------------------- */

/**
 * Decodes and normalizes a URL path taken from the request line (`req.path`-style, still encoded).
 * Returns null for paths that cannot be represented safely (bad percent-encoding, NUL). The result is
 * always rooted at `/` and cannot escape the virtual file system.
 */
export function safeRequestPath(input: string): string | null {
    let decoded: string;
    try {
        decoded = decodeURIComponent(input);
    } catch {
        return null;
    }
    return normalizeVirtualPath(decoded);
}

/**
 * Normalizes a path that is already decoded (e.g. a query parameter, which express has decoded once).
 * Decoding again would corrupt names that legitimately contain `%`.
 */
export function normalizeVirtualPath(input: string): string | null {
    if (input.includes("\u0000")) {
        return null;
    }
    const normalized = path.posix.normalize(input.replace(/\\/g, "/"));
    if (normalized === "" || normalized === ".") {
        return "/";
    }
    return normalized.startsWith("/") ? normalized : "/" + normalized;
}

/** Percent-encodes a virtual path segment by segment, keeping the `/` separators. */
export function encodeVirtualPath(virtualPath: string): string {
    return virtualPath
        .split("/")
        .map((segment) => (segment === "" ? "" : encodeURIComponent(segment)))
        .join("/");
}

export function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/* ----------------------------------------------------------------------------------------- */
/* Request classification                                                                    */
/* ----------------------------------------------------------------------------------------- */

/** True for clients speaking like rclone (its http backend sends `User-Agent: rclone/vX.Y.Z`). */
export function isRcloneRequest(req: Request): boolean {
    const ua = req.headers["user-agent"];
    return typeof ua === "string" && /(?:^|\s)rclone\//i.test(ua);
}

/** True when the client asked for the machine-readable listing instead of the panel page. */
export function wantsDirectoryListing(req: Request): boolean {
    if (isRcloneRequest(req)) {
        return true;
    }
    const query = req.query as Record<string, unknown>;
    if (query["raw"] === "1" || query["format"] === "listing" || query["list"] === "1") {
        return true;
    }
    // curl, wget and friends ask for `*/*`, browsers for `text/html,...`: only a browser gets the panel.
    const accept = req.headers.accept;
    return !accept || !accept.includes("text/html");
}

/** Size announced in Content-Length, or null for chunked bodies (mirrors the WebDAV declared-size rule). */
export function declaredSize(req: Request): number | null {
    const raw = req.headers["content-length"];
    if (raw === undefined) {
        return null;
    }
    const value = Array.isArray(raw) ? raw[0] : raw;
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/* ----------------------------------------------------------------------------------------- */
/* Dedicated mount (e.g. /http)                                                              */
/* ----------------------------------------------------------------------------------------- */

/**
 * Serves one request against the dedicated rclone mount. `virtualPath` is the request path with the
 * mount prefix already stripped (`/` for the mount root), `urlPrefix` is the mount itself
 * (e.g. `/http`, used to build redirect targets).
 */
export async function serveMountPath(app: DICloudApp, req: Request, res: Response, virtualPath: string, urlPrefix: string): Promise<void> {
    const method = req.method.toUpperCase();

    if (method === "PUT") {
        await handleHttpUpload(app, req, res, virtualPath);
        return;
    }
    if (method !== "GET" && method !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD, PUT");
        res.status(405).send("Method not allowed");
        return;
    }

    const dfs = app.getDiFS();
    const pathType = dfs.type(virtualPath);
    if (pathType === "missing") {
        res.status(404).send("Not found");
        return;
    }
    if (pathType === "directory") {
        if (!req.path.endsWith("/") && virtualPath !== "/") {
            redirectToDirectory(req, res, virtualPath, urlPrefix);
            return;
        }
        sendDirectoryListing(app, req, res, virtualPath);
        return;
    }
    await sendHttpFile(app, req, res, virtualPath);
}

/** 301 to the trailing-slash URL of a directory (rclone's HEAD probe treats a 200 there as a file). */
export function redirectToDirectory(req: Request, res: Response, virtualPath: string, urlPrefix: string): void {
    const queryIndex = req.originalUrl.indexOf("?");
    const query = queryIndex >= 0 ? req.originalUrl.slice(queryIndex) : "";
    res.redirect(301, urlPrefix + encodeVirtualPath(virtualPath) + "/" + query);
}

/* ----------------------------------------------------------------------------------------- */
/* Directory listing                                                                         */
/* ----------------------------------------------------------------------------------------- */

/**
 * The rclone-parseable listing page. Deliberately plain: one relative `<a href>` per entry and no other
 * links anywhere in the document (rclone collects every anchor and rejects names that are not a single
 * level below the listed directory), plus a human-readable date and exact byte size per file.
 */
export function sendDirectoryListing(app: DICloudApp, req: Request, res: Response, dirPath: string): void {
    const displayPath = dirPath.endsWith("/") ? dirPath : dirPath + "/";
    const rows = app.getDiFS().list(dirPath).map((entry) => {
        const href = encodeURIComponent(entry.name) + (entry.file ? "" : "/");
        const label = escapeHtml(entry.name + (entry.file ? "" : "/"));
        const when = formatListingDate(entry.modified ?? entry.created);
        const size = entry.file ? String(entry.size ?? 0) : "-";
        return `<tr><td><a href="${href}">${label}</a></td><td>${when}</td><td>${size}</td></tr>`;
    }).join("\n");

    const body = [
        "<!DOCTYPE html>",
        `<html><head><meta charset="utf-8" /><title>Index of ${escapeHtml(displayPath)}</title></head><body>`,
        `<h1>Index of ${escapeHtml(displayPath)}</h1>`,
        "<table>",
        "<tr><th>Name</th><th>Last modified</th><th>Size</th></tr>",
        rows,
        "</table>",
        "</body></html>",
        "",
    ].join("\n");

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Length", Buffer.byteLength(body));
    res.setHeader("Cache-Control", "no-store");
    if (req.method.toUpperCase() === "HEAD") {
        res.end();
    } else {
        res.send(body);
    }
}

const LISTING_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Apache-style listing date (`02-Jan-2026 15:04`), or `-` when unknown. Purely cosmetic for rclone. */
function formatListingDate(ms: number | undefined): string {
    if (!ms) {
        return "-";
    }
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${pad(d.getUTCDate())}-${LISTING_MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/* ----------------------------------------------------------------------------------------- */
/* Files                                                                                     */
/* ----------------------------------------------------------------------------------------- */

/**
 * Serves a file for GET/HEAD, with single-range support, through DiFS.openRead: a live upload is
 * awaited until sealed and served from its staged copy (ranges cut locally), a committed file is
 * fetched from the provider by range under a chunk lease. A HEAD never waits: DiFS.stat reports the
 * size the file is going to have.
 */
export async function sendHttpFile(app: DICloudApp, req: Request, res: Response, filePath: string, options: { etag?: string } = {}): Promise<void> {
    const dfs = app.getDiFS();
    if (dfs.type(filePath) !== "file") {
        res.status(404).send("Not found");
        return;
    }

    const isHead = req.method.toUpperCase() === "HEAD";
    const stat = dfs.stat(filePath);

    if (isHead) {
        setFileHeaders(req, res, filePath, stat.size, new Date(stat.modified), options.etag);
        res.end();
        return;
    }

    const range = parseRangeHeader(req.headers.range, stat.size);
    if (range === "unsatisfiable") {
        setFileHeaders(req, res, filePath, 0, new Date(stat.modified), options.etag);
        res.setHeader("Content-Range", `bytes */${stat.size}`);
        res.status(416).end();
        return;
    }

    let handle;
    try {
        handle = await dfs.openRead(filePath, {
            range: range ?? undefined,
            context: diFSContext("http"),
        });
    } catch (err) {
        if (resDestroyed(res)) {
            return;
        }
        if (err instanceof DiFSError) {
            res.status(httpStatusForDiFSError(err)).send(err.message);
            return;
        }
        throw err;
    }

    if (resDestroyed(res)) {
        handle.close();
        return;
    }

    const modified = handle.modified;
    const size = handle.size;
    if (range) {
        setFileHeaders(req, res, filePath, range.end - range.start + 1, modified, options.etag);
        res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
        res.status(206);
    } else {
        setFileHeaders(req, res, filePath, size, modified, options.etag);
        res.status(200);
    }

    handle.stream.on("error", (err) => {
        Log.error("[HttpEndpoint]", "Failed to stream " + filePath, err);
        if (!res.headersSent) {
            res.status(500).send("Failed to read file");
        } else {
            res.destroy(err instanceof Error ? err : new Error(String(err)));
        }
    });
    res.on("close", () => {
        handle.close();
    });

    handle.stream.pipe(res);
}

function setFileHeaders(_req: Request, res: Response, filePath: string, size: number, modified: Date, etag?: string): void {
    // Content-Type by extension (same rule as the WebDAV handler); rclone stores it as metadata.
    res.setHeader("Content-Type", contentTypeFor(filePath));
    res.setHeader("Content-Length", size);
    res.setHeader("Last-Modified", modified.toUTCString());
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("ETag", etag ?? `"${modified.getTime()}-${size}"`);
}

function contentTypeFor(filePath: string): string {
    return mime.lookup(path.posix.basename(filePath)) || "application/octet-stream";
}

function resDestroyed(res: Response): boolean {
    return res.writableEnded || (res as unknown as { destroyed?: boolean }).destroyed === true;
}

/**
 * Parses a single `Range: bytes=a-b` / `bytes=a-` / `bytes=-b` header against `size`.
 * Returns null when there is no usable range (absent, malformed or multi-range: the full body is
 * served, which HTTP explicitly permits), or "unsatisfiable" for a range outside the file.
 */
export function parseRangeHeader(header: string | string[] | undefined, size: number): { start: number; end: number } | "unsatisfiable" | null {
    if (typeof header !== "string" || size === 0) {
        return size === 0 && typeof header === "string" && header.trim() !== "" ? "unsatisfiable" : null;
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if (!match || (match[1] === "" && match[2] === "")) {
        return null;
    }
    let start: number;
    let end: number;
    if (match[1] === "") {
        // Suffix range: the last N bytes.
        const suffix = Number.parseInt(match[2], 10);
        if (!Number.isFinite(suffix) || suffix <= 0) {
            return "unsatisfiable";
        }
        start = Math.max(0, size - suffix);
        end = size - 1;
    } else {
        start = Number.parseInt(match[1], 10);
        end = match[2] === "" ? size - 1 : Math.min(Number.parseInt(match[2], 10), size - 1);
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
            return "unsatisfiable";
        }
    }
    return { start, end };
}

/* ----------------------------------------------------------------------------------------- */
/* Upload (PUT)                                                                              */
/* ----------------------------------------------------------------------------------------- */

/**
 * Handles one `PUT` upload to `targetPath`: the body is streamed into the shared upload pipeline
 * (staging/commit/rollback, see UploadService) and the answer is sent as soon as the body is fully
 * received — for a staged upload the provider flush continues in the background, exactly like a
 * WebDAV PUT. Answers `201` for a new file, `200` for an overwrite, with a small JSON body.
 */
export async function handleHttpUpload(app: DICloudApp, req: Request, res: Response, targetPath: string): Promise<void> {
    const uploads = app.getUploads();
    const target = normalizeVirtualPath(targetPath)?.replace(/\/+$/, "") || "";
    if (!target || target === "/" || path.posix.basename(target) === "") {
        sendUploadError(req, res, new Error("PUT requires a file path"), 400);
        return;
    }

    let started: DiFSStartedWrite;
    try {
        started = await app.getDiFS().beginWrite({
            targetPath: target,
            declaredSize: declaredSize(req),
            request: req,
            context: diFSContext("http"),
        });
    } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        // The body was never consumed: drain it so the connection can close cleanly after the answer.
        req.resume();
        const status = err instanceof DiFSError
            ? (err.code === "is-directory" ? 409 : httpStatusForDiFSError(err))
            : uploads.statusForError(error);
        sendUploadError(req, res, error, status);
        return;
    }

    const { session, writer, created } = started;
    let responded = false;
    writer.on("error", (err) => {
        if (responded || resDestroyed(res) || res.headersSent) {
            return;
        }
        responded = true;
        const error = err instanceof Error ? err : new Error(String(err));
        sendUploadError(req, res, error, uploads.statusForError(error));
    });
    writer.on("finish", () => {
        if (responded || resDestroyed(res)) {
            return;
        }
        responded = true;
        res.status(created ? 201 : 200).json({
            path: target,
            name: path.posix.basename(target),
            size: session.visibleSize ?? session.receivedBytes,
        });
    });

    req.pipe(writer);
}

function sendUploadError(_req: Request, res: Response, error: Error, status: number): void {
    if (resDestroyed(res) || res.headersSent) {
        return;
    }
    res.status(status).json({ error: error.message });
}
