import path from "path";

/**
 * Canonical virtual paths for DiFS: always rooted at `/`, `/` separated, no trailing slash
 * (except the root itself). Structural normalization is exactly what the transports have always
 * done (`\` -> `/`, `.`/`..` collapsed by posix.normalize), so existing stored names keep
 * resolving the same way. Unicode NFC and control-character rejection are applied only to
 * newly created names ({@link normalizeForCreate}); lookups of already stored names are never
 * rewritten, so a legacy non-NFC name stays reachable.
 */
export type DiFSPath = string & { readonly __diFSPath?: unique symbol };

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Structural normalization of an already-decoded path. Returns null for paths that cannot be represented safely (NUL). */
export function normalizeDiFSPath(input: string): DiFSPath | null {
    if (input.includes("\u0000")) {
        return null;
    }
    const normalized = path.posix.normalize(input.replace(/\\/g, "/"));
    if (normalized === "" || normalized === ".") {
        return "/" as DiFSPath;
    }
    const rooted = normalized.startsWith("/") ? normalized : "/" + normalized;
    return (rooted.length > 1 ? rooted.replace(/\/+$/, "") : rooted) as DiFSPath;
}

/**
 * Normalization for a path that is about to be created: structural normalization plus NFC and
 * rejection of control characters (they break FTP LIST-style listings and logs). Returns null
 * when the name cannot be created safely.
 */
export function normalizeForCreate(input: string): DiFSPath | null {
    const normalized = normalizeDiFSPath(input.normalize("NFC"));
    if (!normalized || CONTROL_CHARS.test(normalized)) {
        return null;
    }
    return normalized;
}

/** Parent path of a canonical path (`/a/b` -> `/a`, `/a` -> `/`). */
export function parentDiFSPath(p: string): DiFSPath {
    const parent = path.posix.dirname(p === "" ? "/" : p);
    return (parent === "." ? "/" : parent) as DiFSPath;
}

/** Final segment of a canonical path (`/a/b.txt` -> `b.txt`). */
export function baseDiFSPath(p: string): string {
    return path.posix.basename(p);
}

/** True when `candidate` is `prefix` itself or lies below it. */
export function isAtOrBelow(candidate: string, prefix: string): boolean {
    const base = prefix.length > 1 ? prefix.replace(/\/+$/, "") : prefix;
    return candidate === base || candidate.startsWith(base === "/" ? "/" : base + "/");
}

/** Joins a child name onto a canonical directory path. */
export function joinDiFSPath(dir: string, name: string): DiFSPath {
    return normalizeDiFSPath((dir === "/" ? "" : dir) + "/" + name) as DiFSPath;
}
