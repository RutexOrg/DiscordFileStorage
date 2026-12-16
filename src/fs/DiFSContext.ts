/**
 * Who is performing an operation, in protocol-neutral terms. Every transport builds one per
 * request/connection and passes it down; DiFS enforces `canWrite` today, and the `user` field
 * is the seam the future per-user roots/read-only rules (deadline 3) will enforce against.
 * Transports must not need to change when those rules land.
 */
export type DiFSOrigin = "webdav" | "http" | "panel" | "ftp" | "internal";

export interface DiFSOperationContext {
    /** Which transport the operation arrived through (logging/audit and error flavour). */
    origin: DiFSOrigin;
    /** Authenticated principal name, when the transport authenticated one. */
    user?: string;
    /** False in read-only index mode (`--allow-read-index`): every mutation is refused. */
    canWrite: boolean;
    /** WebDAV lock tokens submitted with the request (deadline 1: carried, enforcement stays in the WebDAV adapter). */
    lockTokens?: ReadonlySet<string>;
}

export function diFSContext(origin: DiFSOrigin, extra: Partial<Omit<DiFSOperationContext, "origin">> = {}): DiFSOperationContext {
    return { origin, canWrite: true, ...extra };
}
