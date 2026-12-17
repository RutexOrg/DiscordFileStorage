import os from "node:os";
import path from "node:path";
import { Client, GatewayIntentBits } from "discord.js";
import DICloudApp, { type DICloudProviderConfig } from "./src/DICloudApp.js";
import type { StagingOptions } from "./src/staging/types.js";
import type { SnapshotOptions } from "./src/backup/SnapshotStore.js";
import WebdavServer, { ServerOptions } from "./src/webdav/WebdavServer.js";
import DiscordWebdavFilesystemHandler, { createWebDavPreconditionsMiddleware } from "./src/webdav/WebdavFileSystem.js";
import { registerWebPanel } from "./src/web/WebPanel.js";
import { getEnv, loadTlsOptions } from "./src/helper/utils.js";
import { reportOrphanedAttachments } from "./src/cleanup/OrphanedAttachments.js";
import Log from "./src/Log.js";
import { v2 as webdav } from "webdav-server/"
import express from "express";
import type { NextFunction, Request, Response } from "express";
import https from "node:https";
import type { Server as HttpServer } from "node:http";


export interface IUserRecord {
    username: string;
    password: string;
}

export interface IBootParams {
    token: string;
    guildId: string;
    filesChannelName: string;
    metaChannelName: string;
    webdavPort: number;
    startWebdavServer: boolean;
    enableHttps?: boolean;
    /** If set, basic auth is enabled with these users (`username:password,...`). If not set, there is no auth. */
    users?: string;
    /** If set, files are stored encrypted with this password. If not set, files are stored as-is. */
    encryptPassword?: string;
    saveTimeout: number;
    saveToDisk: boolean;

    /** Upload staging overrides (tests use their own folder and short timings). */
    stagingEnabled?: boolean;
    stagingDirectory?: string;
    stagingFallbackDirectories?: string[];
    /** Ignore the disk-vs-RAM preference and stage wherever the most free space is (`--use-ram-fs`). */
    stagingUseRamFs?: boolean;
    stagingFlushRetryDelayMs?: number;
    uploadIdleTimeoutMs?: number;
    zipConcurrency?: number;
    /** Boot/shutdown filesystem-image backups on the real filesystem. Defaults: enabled, automatic folder. */
    snapshotEnabled?: boolean;
    snapshotDirectory?: string;
    snapshotKeep?: number;
    /** Provider chunk size in bytes (tests use small values to exercise multi-chunk logic). */
    chunkSize?: number;

    /** WebDAV mount path (without leading slash). Defaults to "dav". */
    webdavPath?: string;

    /**
     * Plain-HTTP mount path (without leading slash) for rclone/curl reads and PUT uploads.
     * Defaults to "http" (`http://host:3000/http/`); an empty string disables the dedicated mount
     * (the panel root still serves the same endpoint).
     */
    httpPath?: string;

    /** TLS configuration. Values can be a file path or PEM content. */
    tlsKey?: string;
    tlsCert?: string;
    tlsChain?: string;

    /**
     * Maintenance boot (`--clean`): load the file index, scan the files channel for leftover attachments and
     * skip WebDAV, the web panel, the staging area and the deletion ticker.
     */
    clean?: boolean;
    /** With `clean`, actually delete the orphaned attachments instead of only printing them (`--confirm-clean`). */
    cleanConfirm?: boolean;
    /**
     * Start even if another process holds the filesystem index lock (`--allow-read-index`).
     * The server and all file operations run normally; this process just does not own the
     * di-lock line in that case (the flag explicitly accepts the concurrent-writer risk).
     */
    allowReadIndex?: boolean;
    /** Settle pause between claiming the Discord index lock and verifying it stuck, in ms. Tests pass 0. */
    indexLockSettleMs?: number;
    /** Set false to skip the index lease entirely. */
    indexLockEnabled?: boolean;

    /**
     * Storage providers for this instance. Absent = the historical single Discord provider. All
     * entries must declare the same mode (single/nas/parallel) or boot refuses.
     */
    storageProviders?: DICloudProviderConfig[];
    /** Encryption record size for new files written through a composite provider. */
    encryptionRecordPlainSize?: number;
    /** Index backend: "discord" (default), "local", or a future provider id (stub). */
    indexProvider?: string;
    indexLocalPath?: string;
}

export interface IBootParamsParsed extends IBootParams {
    usersParsed: IUserRecord[];
}

export const REQUEST_TIMEOUT_MS = 60 * 60 * 1000 * 24; // 24 hours timeout - for long going uploads?


/**
 * CORS for browser clients.
 *
 * Must be mounted before the USERS auth middleware: preflight OPTIONS requests do not carry
 * credentials, and an auth 401 would otherwise fail the preflight. Preflights are answered here for
 * every path; non-preflight OPTIONS for the WebDAV mount is left to webdav-server, which uses it for
 * discovery and must keep advertising DAV/Allow.
 *
 * Default: allow every origin. Current auth is HTTP Basic, which is sent as the `Authorization`
 * request header (allowed below), so `credentials: 'include'` is not required. If cookie-based
 * auth / `credentials: 'include'` is added later, set CORS_ALLOW_CREDENTIALS=true and an explicit
 * CORS_ORIGINS list; a wildcard with credentials is rejected (the browser would not accept it
 * anyway).
 */
function corsMiddleware(webdavPath: string) {
    const origins = (process.env.CORS_ORIGINS ?? "*").split(",").map((origin) => origin.trim()).filter(Boolean);
    const allowAllOrigins = origins.length === 1 && origins[0] === "*";
    const allowCredentials = process.env.CORS_ALLOW_CREDENTIALS === "true";
    // "*" with credentials is invalid for the browser; require an explicit origin list then.
    const wildcardOrigin = allowAllOrigins && !allowCredentials;
    const davPath = webdavPath ? "/" + webdavPath.replace(/^\/+|\/+$/g, "") : null;

    return (req: Request, res: Response, next: NextFunction): void => {
        const origin = req.headers.origin;
        if (origin) {
            let allowOrigin: string | undefined;
            if (wildcardOrigin) {
                allowOrigin = "*";
            } else if (origins.includes(origin)) {
                allowOrigin = origin;
            }
            if (allowOrigin) {
                res.setHeader("Access-Control-Allow-Origin", allowOrigin);
                res.vary("Origin");
                if (allowCredentials) {
                    res.setHeader("Access-Control-Allow-Credentials", "true");
                }
            }
        }

        res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, PUT, POST, DELETE, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Content-Length, Overwrite, Depth, DAV, If, Lock-Token, Timeout, Range, If-Match, If-None-Match, If-Modified-Since");
        res.setHeader("Access-Control-Expose-Headers", "ETag, Last-Modified, Content-Range, Accept-Ranges, X-Uncompressed-Size");
        res.setHeader("Access-Control-Max-Age", "86400");

        if (req.method === "OPTIONS") {
            const isPreflight = !!req.headers["access-control-request-method"];
            const isWebdav = davPath !== null && (req.path === davPath || req.path.startsWith(davPath + "/"));
            if (isPreflight || !isWebdav) {
                // Preflight success; the actual request is handled by the routes below.
                res.status(204).end();
                return;
            }
        }
        next();
    };
}


/**
 * Checks if the params are correct and in correct format. Function mutates the params object. Throws error if the params are not correct.
 * @param params - params to check
 * @returns - parsed params. 
 */
function bootPrecheck(params: IBootParams): IBootParamsParsed {

    // Encryption is on exactly when a password is set.
    if (params.encryptPassword) {
        if (params.encryptPassword.length < 1 || params.encryptPassword.length > 128) {
            throw new Error("ENCRYPT_PASS env variable is not in correct format. Please set it to a password between 1 and 128 characters. Current length: " + params.encryptPassword.length);
        }
    }

    // Auth is on exactly when users are set.
    // regex: key:value,key:value,...
    const users = params.users?.trim() ?? "";
    if (users && !(/^(?:\w+:\w+,)*\w+:\w+$/i).test(users)) {
        throw new Error("USERS env variable is not in correct format. Please use format username1:password1,username2:password2");
    }

    const usersParsed: IUserRecord[] = users ? users.split(",").map((user) => {
        const [username, password] = user.split(":");
        return { username, password };
    }) : [];

    if (params.saveTimeout < 1) {
        throw new Error("SAVE_TIMEOUT env variable is set to < 1ms. Please set it to at least 1ms.");
    }

    if (params.snapshotKeep !== undefined && params.snapshotKeep < 1) {
        throw new Error("SNAPSHOT_KEEP env variable is set to < 1. Please set it to at least 1.");
    }

    if (params.metaChannelName.toLowerCase() === params.filesChannelName.toLowerCase()) {
        throw new Error("META_CHANNEL and FILES_CHANNEL env variables are set to the same value. Please set them to different values.");
    }

    if (params.storageProviders) {
        for (const provider of params.storageProviders) {
            if (!["single", "nas", "parallel"].includes(provider.mode)) {
                throw new Error("Storage provider " + provider.id + " has invalid mode '" + provider.mode + "' (expected single|nas|parallel)");
            }
        }
    }
    if (params.encryptionRecordPlainSize !== undefined && params.encryptionRecordPlainSize < 1) {
        throw new Error("ENCRYPTION_RECORD_PLAIN_SIZE must be at least 1");
    }

    return {
        ...params,
        usersParsed,
    };
}


export async function boot(data: IBootParams): Promise<DICloudApp> {
    // Guilds intent: without it the gateway only sends unavailable-guild stubs in READY and the
    // channel list has to be REST-fetched after login. With it, GUILD_CREATE (channels included)
    // arrives during login and preload reads the cache. waitGuildTimeout caps how long `ready`
    // waits for guilds that never arrive (unavailable in other guilds); DICloudApp falls back to
    // a REST channel fetch on a cache miss, so a short cap cannot lose our own guild's channels.
    const client = new Client({
        intents: [GatewayIntentBits.Guilds, GatewayIntentBits.MessageContent],
        waitGuildTimeout: 5_000,
    });
    return bootWithClient(client, data);
}

export async function bootWithClient(client: Client, data: IBootParams): Promise<DICloudApp> {
    Log.info(`NodeJS version: ${process.version}`);
    Log.info("Starting DICloud...");
    const params = bootPrecheck(data);

    const staging = Object.fromEntries(
        Object.entries({
            enabled: params.stagingEnabled,
            directory: params.stagingDirectory,
            fallbackDirectories: params.stagingFallbackDirectories,
            useRamFs: params.stagingUseRamFs,
            flushRetryDelayMs: params.stagingFlushRetryDelayMs,
            idleTimeoutMs: params.uploadIdleTimeoutMs,
        }).filter(([, value]) => value !== undefined),
    ) as Partial<StagingOptions>;

    const snapshots = Object.fromEntries(
        Object.entries({
            enabled: params.snapshotEnabled,
            directory: params.snapshotDirectory,
            keep: params.snapshotKeep,
        }).filter(([, value]) => value !== undefined),
    ) as Partial<SnapshotOptions>;

    const app = new DICloudApp({
        intents: [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.MessageContent,
        ],
        // See boot(): bound the ready wait for never-arriving guilds; preload REST-fetches on a cache miss.
        waitGuildTimeout: 5_000,
        filesChannelName: params.filesChannelName,
        metaChannelName: params.metaChannelName,

        encryptPassword: params.encryptPassword,

        saveTimeout: params.saveTimeout,
        saveToDisk: params.saveToDisk,

        discordClient: client,
        staging,
        snapshots,
        chunkSize: params.chunkSize,
        allowReadIndex: params.allowReadIndex,
        indexLockSettleMs: params.indexLockSettleMs,
        indexLockEnabled: params.indexLockEnabled,
        storageProviders: params.storageProviders,
        encryptionRecordPlainSize: params.encryptionRecordPlainSize,
        indexProvider: params.indexProvider,
        indexLocalPath: params.indexLocalPath,
    }, params.guildId);

    Log.info("Logging in...");
    await app.login(params.token);

    if (params.clean) {
        Log.info("Clean mode: WebDAV, the web panel and uploads will not start.");
        try {
            await app.initCleanup();
            const remove = params.cleanConfirm && !params.allowReadIndex;
            if (params.cleanConfirm && params.allowReadIndex) {
                Log.warn("--confirm-clean is ignored with --allow-read-index: the clean scan is report-only, nothing will be deleted.");
            }
            await reportOrphanedAttachments(app, { remove });
        } catch (err) {
            // A failed clean boot must still release the gateway, otherwise the CLI would never exit.
            await app.shutdown();
            throw err;
        }
        return app;
    }

    try {
        await app.init();
    } catch (err) {
        // A failed normal boot (e.g. the index is owned by another process, or the boot audit
        // refused a damaged index) must release everything the half-booted app took — gateway,
        // servers, lease and the DICloudApp singleton — otherwise the process hangs around
        // logged in doing nothing, and no other app could ever boot in this process again.
        await app.abortFailedBoot().catch(() => undefined);
        throw err;
    }

    if (params.allowReadIndex) {
        Log.info("--allow-read-index: forced start enabled; if another process holds the index lock, the server still starts and writes are allowed.");
    }

    if (params.startWebdavServer) {
        const web = express();

        // Before the auth middleware: preflights must not be answered with 401.
        web.use(corsMiddleware(params.webdavPath || "dav"));

        const serverLaunchOptions: ServerOptions = {
            port: params.webdavPort,
            rootFileSystem: new DiscordWebdavFilesystemHandler(app),
        }

        let tlsOptions: https.ServerOptions | undefined;
        if (params.enableHttps) {
            Log.info("Detected ENABLE_HTTPS env variable. Starting web server with https enabled.");
            const { key, cert, ca } = loadTlsOptions(params);
            tlsOptions = { key, cert };
            if (ca) {
                tlsOptions.ca = ca;
            }
        }


        web.get("/health", (_req, res) => {
            const ready = !!app.getFs();
            res.status(ready ? 200 : 503).json({ status: ready ? "ok" : "loading" });
        });

        if (params.usersParsed.length > 0) {
            Log.info("USERS is set. Starting webdav server with auth enabled.");
            serverLaunchOptions.users = params.usersParsed;

            web.use((req, res, next) => {
                if (!req.headers.authorization) {
                    res.setHeader("WWW-Authenticate", 'Basic realm="DICloud Server"');
                    res.status(401).end();
                    return;
                }

                const auth = req.headers.authorization.split(" ")[1];
                const [username, password] = Buffer.from(auth, "base64").toString().split(":");

                const user = params.usersParsed.find((user) => user.username === username && user.password === password);
                if (!user) {
                    res.setHeader("WWW-Authenticate", 'Basic realm="DICloud Server"');
                    res.status(401).end();
                    return;
                }

                next();
            });
        }

        Log.info("Starting webdav server...");
        const webdavServer = WebdavServer.createServer(serverLaunchOptions, app);


        const relativePath = (params.webdavPath || "dav").replace(/^\/+/, "");
        // Conditional GET/HEAD evaluation, range unsatisfiability (416) and OPTIONS (RFC 9110 §13/§14
        // and §9.3.7/§10.2.1) live here: webdav-server enforces none of them. Registered before the WebDAV
        // handler so it can answer 304/412/416 itself; everything else falls through untouched.
        web.use("/" + relativePath, createWebDavPreconditionsMiddleware(app));
        web.use(webdav.extensions.express("/" + relativePath, webdavServer));

        registerWebPanel(app, web, relativePath, params.zipConcurrency, params.httpPath ?? "http");

        await new Promise<void>((resolve, reject) => {
            let httpServer: HttpServer;
            if (tlsOptions) {
                httpServer = https.createServer(tlsOptions, web) as HttpServer;
                httpServer.requestTimeout = REQUEST_TIMEOUT_MS;
                httpServer.headersTimeout = REQUEST_TIMEOUT_MS;
                httpServer.listen(params.webdavPort, () => {
                    Log.info("WebDAV server started at port", params.webdavPort);
                    app.setHttpServer(httpServer);
                    resolve();
                }).on("error", (err: Error) => {
                    reject(err);
                });
            } else {
                httpServer = web.listen(params.webdavPort, () => {
                    Log.info("WebDAV server started at port", params.webdavPort);
                    app.setHttpServer(httpServer);
                    resolve();
                }).on("error", (err: Error) => {
                    reject(err);
                }) as HttpServer;
                httpServer.requestTimeout = REQUEST_TIMEOUT_MS;
                httpServer.headersTimeout = REQUEST_TIMEOUT_MS;
            }
        });

        // debug logging for requests and responses
        webdavServer.beforeRequest((arg, next) => {
            Log.info("[S] IN [" + arg.request.socket.remoteAddress + "] > " + arg.request.method + ", " + arg.request.url);
            next();
        });

        webdavServer.afterRequest((arg, next) => {
            // Log.info("[S] OUT [" + arg.request.socket.remoteAddress + "] >", "(" + arg.response.statusCode + ") " + arg.responseBody);
            next();
        });

        app.setWebdavServer(webdavServer);
        const baseUrl = (params.enableHttps ? "https" : "http") + "://localhost:" + (app.getHttpPort() ?? params.webdavPort);
        // Same normalization registerWebPanel applies to HTTP_PATH: no dedicated mount (empty, or
        // the WebDAV path itself) means rclone/curl use the root endpoint instead.
        const httpMount = (params.httpPath ?? "http").replace(/^\/+|\/+$/g, "");
        const httpUrl = httpMount && httpMount !== relativePath ? baseUrl + "/" + httpMount + "/" : baseUrl + "/";
        Log.info([
            "",
            "╔═══════════════════════════════════════════╗",
            "║ ██████╗ ███████╗ █████╗ ██████╗ ██╗   ██╗ ║",
            "║ ██╔══██╗██╔════╝██╔══██╗██╔══██╗╚██╗ ██╔╝ ║",
            "║ ██████╔╝█████╗  ███████║██║  ██║ ╚████╔╝  ║",
            "║ ██╔══██╗██╔══╝  ██╔══██║██║  ██║  ╚██╔╝   ║",
            "║ ██║  ██║███████╗██║  ██║██████╔╝   ██║    ║",
            "║ ╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝╚═════╝    ╚═╝    ║",
            "╚═══════════════════════════════════════════╝",
            "",
            "Web panel:     " + baseUrl + "/",
            "WebDAV:        " + baseUrl + "/" + relativePath,
            "HTTP (rclone): " + httpUrl,
            "",
        ].join("\n"));

    }

    return app
}

export async function envBoot() {
    const stagingUseRamFs = process.argv.includes("--use-ram-fs");
    const clean = process.argv.includes("--clean");
    const confirmClean = process.argv.includes("--confirm-clean");
    const allowReadIndex = process.argv.includes("--allow-read-index")
        || (getEnv("ALLOW_READ_INDEX", "Load the filesystem index read-only instead of taking the writer lease", "boolean", false) as boolean);
    if (confirmClean && !clean) {
        Log.warn("--confirm-clean only has an effect together with --clean; nothing will be deleted.");
    }
    if (allowReadIndex && clean) {
        Log.info("--clean with --allow-read-index: the scan will be report-only.");
    }
    const token = getEnv("TOKEN", "Please set the TOKEN to your bot token");
    const guildId = getEnv("GUILD_ID", "Please set the GUILD_ID to your guild id");
    const filesChannelName = getEnv("FILES_CHANNEL", "Please set the FILES_CHANNEL to your files channel name", "string", "files");
    const metaChannelName = getEnv("META_CHANNEL", "Please set the META_CHANNEL to your meta channel name", "string", "meta");

    const webdavPort = getEnv("PORT", "Please set the PORT to your webdav server port", "number", 3000) as number;

    const enableHttps = getEnv("ENABLE_HTTPS", "Please set the ENABLE_HTTPS to true or false to enable https", "boolean", false) as boolean;

    const users = getEnv("USERS", "Users in format username:password,username:password; if set, auth is enabled", "string", "") as string;

    const encryptPassword = getEnv("ENCRYPT_PASS", "Encryption password; if set, files are stored encrypted", "string", "") as string;

    const saveTimeout = getEnv("SAVE_TIMEOUT", "Please set the SAVE_TIMEOUT to your save timeout in ms", "number", 2000) as number;
    const indexLockSettleMs = getEnv("INDEX_LOCK_SETTLE_MS", "Pause in ms between claiming the Discord index lock and verifying it stuck; lower boots faster but weakens simultaneous-claim detection", "number", 1500) as number;
    const saveToDisk = getEnv("SAVE_TO_DISK", "Please set the SAVE_TO_DISK to true or false to enable saving to disk", "boolean", false) as boolean;

    const stagingEnabled = getEnv("STAGING_ENABLED", "Enable the local upload staging area", "boolean", true) as boolean;
    const stagingDirectory = getEnv("STAGING_DIRECTORY", "Folder for staged upload files", "string", path.join(os.tmpdir(), "dicloud", "staging")) as string;
    const zipConcurrency = getEnv("ZIP_CONCURRENCY", "Max concurrent streams while building a ZIP", "number", 5) as number;

    const snapshotEnabled = getEnv("SNAPSHOT_ENABLED", "Back up the filesystem image on boot and shutdown", "boolean", true) as boolean;
    const snapshotDirectory = getEnv("SNAPSHOT_DIRECTORY", "Folder for filesystem image backups; empty picks a persistent folder automatically", "string", "") as string;
    const snapshotKeep = getEnv("SNAPSHOT_KEEP", "How many filesystem image backups to keep", "number", 25) as number;

    const webdavPath = getEnv("WEBDAV_PATH", "WebDAV mount path (without leading slash)", "string", "dav") as string;
    const httpPathSetting = getEnv("HTTP_PATH", "Plain-HTTP (rclone) mount path (without leading slash), none disables the dedicated mount", "string", "http") as string;
    const httpPath = httpPathSetting.toLowerCase() === "none" ? "" : httpPathSetting;

    const tlsKey = getEnv("TLS_KEY", "TLS private key (PEM content or path to file)", "string", "") as string;
    const tlsCert = getEnv("TLS_CERT", "TLS certificate (PEM content or path to file)", "string", "") as string;
    const tlsChain = getEnv("TLS_CHAIN", "TLS CA chain (PEM content or path to file, optional)", "string", "") as string;

    // Provider composition is code-level for now (boot params / DICloudApp options), deliberately
    // not env-driven: the env boot always runs the historical single Discord provider + Discord index.
    const app = await boot({
        token,
        guildId,
        filesChannelName,
        metaChannelName,
        webdavPort,
        enableHttps,
        users: users,
        encryptPassword,
        saveTimeout,
        saveToDisk,
        indexLockSettleMs,
        stagingDirectory,
        stagingEnabled,
        stagingUseRamFs,
        zipConcurrency,
        snapshotEnabled,
        snapshotDirectory: snapshotDirectory || undefined,
        snapshotKeep,
        webdavPath,
        httpPath,
        tlsKey: tlsKey || undefined,
        tlsCert: tlsCert || undefined,
        tlsChain: tlsChain || undefined,
        startWebdavServer: !clean,
        clean,
        cleanConfirm: clean && confirmClean,
        allowReadIndex,
    });

    if (clean) {
        // The scan is synchronous from the caller's point of view: release the gateway and exit afterwards.
        await app.shutdown();
        process.exit(0);
    }

    if (allowReadIndex) {
        Log.info("--allow-read-index: starting normally; a held index lock does not block startup.");
    }

    // Graceful stop on SIGINT/SIGTERM (Ctrl+C, `docker stop`, systemd): without a handler the process
    // would die on the spot, losing the debounced metadata save and the shutdown filesystem backup.
    // `app.shutdown()` persists the metadata, flushes sealed uploads and writes the shutdown backup.
    installShutdownSignalHandlers(app);

    return app;
}

/** Runs the app's graceful shutdown on SIGINT/SIGTERM, exactly once, then exits. */
export function installShutdownSignalHandlers(app: DICloudApp): void {
    let shuttingDown = false;
    const onSignal = (signal: string) => {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        Log.info("Received " + signal + ", shutting down gracefully...");
        app.shutdown()
            .catch((err) => Log.error("Graceful shutdown failed", err))
            .finally(() => process.exit(0));
    };
    process.once("SIGINT", () => onSignal("SIGINT"));
    process.once("SIGTERM", () => onSignal("SIGTERM"));
}


if (require.main === module) {
    process.on("uncaughtException", (err) => {
        console.log("Uncaught exception");
        console.trace(err)
        // printAndExit("Uncaught exception, to prevent data loss, the app will be closed.");
    });

    process.on("unhandledRejection", (reason, promise) => {
        console.trace(reason);
    });

    envBoot().catch((err) => {
        console.trace(err);
        process.exit(1);
    });
}