import os from "node:os";
import path from "node:path";
import { Client, GatewayIntentBits } from "discord.js";
import DICloudApp from "./src/DICloudApp.js";
import type { StagingOptions } from "./src/staging/types.js";
import WebdavServer, { ServerOptions } from "./src/webdav/WebdavServer.js";
import DiscordWebdavFilesystemHandler from "./src/webdav/WebdavFileSystem.js";
import { registerWebPanel } from "./src/web/WebPanel.js";
import { getEnv, loadTlsOptions } from "./src/helper/utils.js";
import { reportOrphanedAttachments } from "./src/cleanup/OrphanedAttachments.js";
import Log from "./src/Log.js";
import { v2 as webdav } from "webdav-server/"
import express from "express";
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
    enableHttps: boolean;
    enableAuth: boolean;
    users: string;
    enableEncrypt: boolean;
    encryptPassword: string;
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

    /** WebDAV mount path (without leading slash). Defaults to "dav". */
    webdavPath?: string;

    /** TLS configuration. Values can be a file path or PEM content. */
    certsDir?: string;
    tlsKey?: string;
    tlsCert?: string;
    tlsChain?: string;

    /**
     * Maintenance boot (`--clean`): load the file index, scan the files channel for leftover attachments and
     * skip WebDAV, the web panel, the staging area and the deletion ticker.
     */
    clean?: boolean;
    /** With `clean`, actually delete the orphaned attachments instead of only printing them (`--confirm-remove`). */
    cleanConfirmRemove?: boolean;
}

export interface IBootParamsParsed extends IBootParams {
    usersParsed: IUserRecord[];
}

export const REQUEST_TIMEOUT_MS = 60 * 60 * 1000 * 24; // 24 hours timeout - for long going uploads?


/**
 * Checks if the params are correct and in correct format. Function mutates the params object. Throws error if the params are not correct.
 * @param params - params to check
 * @returns - parsed params. 
 */
function bootPrecheck(params: IBootParams): IBootParamsParsed {

    if (params.enableEncrypt) {
        // TODO: add password check for downloading encrypted files in not encrypted server.
        if (!params.encryptPassword) {
            throw new Error("Please set the ENCRYPT_PASSWORD to your encryption password.");
        }

        if (params.encryptPassword.length < 1 || params.encryptPassword.length > 128) {
            throw new Error("ENCRYPT_PASSWORD env variable is not in correct format. Please set it to a password between 1 and 128 characters. Current length: " + params.encryptPassword.length);
        }
    }

    // regex: key:value,key:value,...
    if (params.enableAuth && !(/^(?:\w+:\w+,)*\w+:\w+$/i).test(params.users)) {
        throw new Error("USERS env variable is not in correct format. Please use format username1:password1,username2:password2");
    }

    const usersParsed: IUserRecord[] = params.users.split(",").map((user) => {
        const [username, password] = user.split(":");
        return { username, password };
    });

    if (params.enableAuth && usersParsed.length == 0) {
        throw new Error("USERS env variable is empty. Please set at least one user.");
    }

    if (params.saveTimeout < 1) {
        throw new Error("SAVE_TIMEOUT env variable is set to < 1ms. Please set it to at least 1ms.");
    }

    if (params.metaChannelName.toLowerCase() === params.filesChannelName.toLowerCase()) {
        throw new Error("META_CHANNEL and FILES_CHANNEL env variables are set to the same value. Please set them to different values.");
    }

    return {
        ...params,
        usersParsed,
    };
}


export async function boot(data: IBootParams): Promise<DICloudApp> {
    const client = new Client({ intents: [GatewayIntentBits.MessageContent] });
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

    const app = new DICloudApp({
        intents: [
            GatewayIntentBits.MessageContent,
        ],
        filesChannelName: params.filesChannelName,
        metaChannelName: params.metaChannelName,

        shouldEncrypt: params.enableEncrypt,
        encryptPassword: params.encryptPassword,

        saveTimeout: params.saveTimeout,
        saveToDisk: params.saveToDisk,

        discordClient: client,
        staging,
    }, params.guildId);

    Log.info("Logging in...");
    await app.login(params.token);

    if (params.clean) {
        Log.info("Clean mode: WebDAV, the web panel and uploads will not start.");
        try {
            await app.initCleanup();
            await reportOrphanedAttachments(app, { remove: params.cleanConfirmRemove });
        } catch (err) {
            // A failed clean boot must still release the gateway, otherwise the CLI would never exit.
            await app.shutdown();
            throw err;
        }
        return app;
    }

    await app.init();

    if (params.startWebdavServer) {
        const web = express();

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

        if (params.enableAuth) {
            if (params.users.length === 0) {
                Log.info("Please set the USERS to your users in format username:password,username:password or add at least one user.");
                Log.info("Adding default user: admin:admin");
                params.usersParsed.push({ username: "admin", password: "admin" });
            }

            Log.info("Detected AUTH env variable. Starting webdav server with auth enabled.");
            serverLaunchOptions.users = params.usersParsed;
            serverLaunchOptions.enableAuth = true;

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
        web.use(webdav.extensions.express("/" + relativePath, webdavServer));

        registerWebPanel(app, web, relativePath, params.zipConcurrency);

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
        Log.info("Looks like everything is ready.");

    }

    return app
}

export async function envBoot() {
    const stagingUseRamFs = process.argv.includes("--use-ram-fs");
    const clean = process.argv.includes("--clean");
    const confirmRemove = process.argv.includes("--confirm-remove");
    if (confirmRemove && !clean) {
        Log.warn("--confirm-remove only has an effect together with --clean; nothing will be deleted.");
    }
    const token = getEnv("TOKEN", "Please set the TOKEN to your bot token");
    const guildId = getEnv("GUILD_ID", "Please set the GUILD_ID to your guild id");
    const filesChannelName = getEnv("FILES_CHANNEL", "Please set the FILES_CHANNEL to your files channel name", "string", "files");
    const metaChannelName = getEnv("META_CHANNEL", "Please set the META_CHANNEL to your meta channel name", "string", "meta");

    const webdavPort = getEnv("PORT", "Please set the PORT to your webdav server port", "number", 3000) as number;

    const enableHttps = getEnv("ENABLE_HTTPS", "Please set the ENABLE_HTTPS to true or false to enable https", "boolean", false) as boolean;

    const enableAuth = getEnv("AUTH", "Please set the AUTH to true or false to enable auth", "boolean", false) as boolean;
    const users = getEnv("USERS", "Please set the USERS to your users in format username:password,username:password", "string", "") as string;

    const enableEncrypt = getEnv("ENCRYPT", "Please set the ENCRYPT to true or false to enable encryption", "boolean", false) as boolean;
    const encryptPassword = getEnv("ENCRYPT_PASS", "Please set the ENCRYPT_PASSWORD to your encryption password", "string", "") as string;

    const saveTimeout = getEnv("SAVE_TIMEOUT", "Please set the SAVE_TIMEOUT to your save timeout in ms", "number", 2000) as number;
    const saveToDisk = getEnv("SAVE_TO_DISK", "Please set the SAVE_TO_DISK to true or false to enable saving to disk", "boolean", false) as boolean;

    const stagingEnabled = getEnv("STAGING_ENABLED", "Enable the local upload staging area", "boolean", true) as boolean;
    const stagingDirectory = getEnv("STAGING_DIRECTORY", "Folder for staged upload files", "string", path.join(os.tmpdir(), "dicloud", "staging")) as string;
    const zipConcurrency = getEnv("ZIP_CONCURRENCY", "Max concurrent streams while building a ZIP", "number", 3) as number;

    const webdavPath = getEnv("WEBDAV_PATH", "WebDAV mount path (without leading slash)", "string", "dav") as string;

    const certsDir = getEnv("CERTS_DIR", "Directory with TLS cert files (privkey.pem, cert.pem, chain.pem)", "string", "") as string;
    const tlsKey = getEnv("TLS_KEY", "TLS private key (PEM content or path to file)", "string", "") as string;
    const tlsCert = getEnv("TLS_CERT", "TLS certificate (PEM content or path to file)", "string", "") as string;
    const tlsChain = getEnv("TLS_CHAIN", "TLS CA chain (PEM content or path to file, optional)", "string", "") as string;

    const app = await boot({
        token,
        guildId,
        filesChannelName,
        metaChannelName,
        webdavPort,
        enableHttps,
        enableAuth,
        users: users,
        enableEncrypt,
        encryptPassword,
        saveTimeout,
        saveToDisk,
        stagingDirectory,
        stagingEnabled,
        stagingUseRamFs,
        zipConcurrency,
        webdavPath,
        certsDir: certsDir || undefined,
        tlsKey: tlsKey || undefined,
        tlsCert: tlsCert || undefined,
        tlsChain: tlsChain || undefined,
        startWebdavServer: !clean,
        clean,
        cleanConfirmRemove: clean && confirmRemove,
    });

    if (clean) {
        // The scan is synchronous from the caller's point of view: release the gateway and exit afterwards.
        await app.shutdown();
        process.exit(0);
    }

    return app;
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

    envBoot();
}