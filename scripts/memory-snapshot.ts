/**
 * Boots DICloud exactly like `bun bootloader.ts`, captures process memory without relying on
 * access to `/proc` from the shell, writes a JSON report into the home folder and shuts down.
 *
 * Usage (from the repository root):
 *   bun scripts/memory-snapshot.ts
 *   MEMORY_PROBE_WAIT_MS=5000 bun scripts/memory-snapshot.ts
 *
 * The report is written to `~/dicloud-memory-snapshot.json`. Set `DICLOUD_LOG=silent` if the
 * normal boot/server logs are not needed.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { heapStats, fullGC } from "bun:jsc";
import { envBoot } from "../bootloader.js";

interface Snapshot {
    name: string;
    at: string;
    uptimeMs: number;
    memoryUsage: ReturnType<typeof process.memoryUsage>;
    memoryFootprint?: number;
    jscMemoryUsage?: unknown;
    heapStats?: {
        heapSize: number;
        heapCapacity: number;
        extraMemorySize: number;
        objectCount: number;
        protectedObjectCount: number;
        globalObjectCount: number;
        topObjectTypes: Array<[string, number]>;
    };
    resourceUsage?: ReturnType<typeof process.resourceUsage>;
    procStatus?: string;
    procSmapsRollup?: string;
}

function readIfAccessible(filePath: string): string | undefined {
    try {
        return fs.readFileSync(filePath, "utf8");
    } catch {
        return undefined;
    }
}

function takeSnapshot(name: string): Snapshot {
    const memoryUsage = process.memoryUsage();
    const snapshot: Snapshot = {
        name,
        at: new Date().toISOString(),
        uptimeMs: Math.round(process.uptime() * 1000),
        memoryUsage,
        memoryFootprint: typeof Bun.unsafe?.memoryFootprint === "function"
            ? Bun.unsafe.memoryFootprint() ?? undefined
            : undefined,
        resourceUsage: typeof process.resourceUsage === "function" ? process.resourceUsage() : undefined,
        procStatus: readIfAccessible("/proc/self/status"),
        procSmapsRollup: readIfAccessible("/proc/self/smaps_rollup"),
    };

    try {
        // `bun:jsc` exposes live/committed/peak memory without touching /proc.
        const jsc = require("bun:jsc") as typeof import("bun:jsc");
        snapshot.jscMemoryUsage = jsc.memoryUsage();
    } catch {
        // Older/other runtimes may not expose this.
    }

    try {
        const stats = heapStats();
        const topObjectTypes = Object.entries(stats.objectTypeCounts)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 20);
        snapshot.heapStats = {
            heapSize: stats.heapSize,
            heapCapacity: stats.heapCapacity,
            extraMemorySize: stats.extraMemorySize,
            objectCount: stats.objectCount,
            protectedObjectCount: stats.protectedObjectCount,
            globalObjectCount: stats.globalObjectCount,
            topObjectTypes,
        };
    } catch {
        // Heap statistics are optional diagnostics.
    }
    return snapshot;
}

function mb(bytes: number | undefined): string {
    return bytes === undefined ? "n/a" : (bytes / 1048576).toFixed(1) + " MB";
}

function printSnapshot(snapshot: Snapshot): void {
    const usage = snapshot.memoryUsage;
    console.log(
        "[memory-probe] " + snapshot.name +
        ": rss=" + mb(usage.rss) +
        " heapUsed=" + mb(usage.heapUsed) +
        " heapTotal=" + mb(usage.heapTotal) +
        " external=" + mb(usage.external) +
        " arrayBuffers=" + mb(usage.arrayBuffers) +
        (snapshot.memoryFootprint !== undefined ? " footprint=" + mb(snapshot.memoryFootprint) : "") +
        (snapshot.resourceUsage ? " maxRSS=" + snapshot.resourceUsage.maxRSS + "KB" : ""),
    );
}

function executableInfo(): { path: string; size?: number; mtime?: string } {
    const execPath = process.execPath;
    try {
        const stat = fs.statSync(execPath);
        return { path: execPath, size: stat.size, mtime: stat.mtime.toISOString() };
    } catch {
        return { path: execPath };
    }
}

const snapshots: Snapshot[] = [];
const waitMs = Number(process.env["MEMORY_PROBE_WAIT_MS"] ?? "0");
const outputPath = path.join(os.homedir(), "dicloud-memory-snapshot.json");
let app: Awaited<ReturnType<typeof envBoot>> | undefined;
let bootError: string | undefined;

const beforeBoot = takeSnapshot("before-boot");
snapshots.push(beforeBoot);
printSnapshot(beforeBoot);

try {
    app = await envBoot();
    const afterBoot = takeSnapshot("after-boot");
    snapshots.push(afterBoot);
    printSnapshot(afterBoot);

    if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        const afterWait = takeSnapshot("after-wait");
        snapshots.push(afterWait);
        printSnapshot(afterWait);
    }

    // Calling a full GC right after the snapshot shows how much of the RSS is garbage the
    // collector has not released yet versus genuinely live state.
    try {
        fullGC();
    } catch {
        Bun.gc(true);
    }
    const afterGc = takeSnapshot("after-full-gc");
    snapshots.push(afterGc);
    printSnapshot(afterGc);
} catch (err) {
    bootError = err instanceof Error ? (err.stack ?? err.message) : String(err);
    console.error("[memory-probe] boot failed:", bootError);
} finally {
    const report = {
        generatedAt: new Date().toISOString(),
        process: {
            pid: process.pid,
            ppid: process.ppid,
            cwd: process.cwd(),
            platform: process.platform,
            arch: process.arch,
            nodeVersion: process.version,
            bunVersion: process.versions.bun ?? Bun.version,
            versions: process.versions,
            executable: executableInfo(),
            argv: process.argv,
            totalMemoryBytes: os.totalmem(),
            freeMemoryBytes: os.freemem(),
            cpuCount: os.availableParallelism(),
        },
        bootError,
        snapshots,
    };
    fs.writeFileSync(outputPath, JSON.stringify(report, null, 2));
    console.log("[memory-probe] report written: " + outputPath);
    if (app) {
        await app.shutdown().catch((err) => console.error("[memory-probe] shutdown failed:", err));
    }
}
