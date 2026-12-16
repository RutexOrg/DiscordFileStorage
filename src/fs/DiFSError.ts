/**
 * Protocol-agnostic filesystem errors. Transports (WebDAV, HTTP/panel, future FTP) map these
 * codes onto their own status vocabularies; the codes themselves never carry HTTP semantics.
 */
export type DiFSErrorCode =
    | "not-found"
    | "exists"
    | "is-directory"
    | "not-directory"
    | "not-empty"
    | "locked"
    | "aborted"
    | "read-only"
    | "invalid"
    | "io"
    | "unsupported";

export class DiFSError extends Error {
    constructor(
        public readonly code: DiFSErrorCode,
        message: string,
    ) {
        super(message);
        this.name = "DiFSError";
    }

    public static notFound(p: string): DiFSError {
        return new DiFSError("not-found", "Not found: " + p);
    }

    public static locked(p: string): DiFSError {
        return new DiFSError("locked", "Path is locked by a live upload: " + p);
    }

    public static aborted(p: string): DiFSError {
        return new DiFSError("aborted", "Upload aborted while reading: " + p);
    }
}

/** HTTP status a transport answers for a DiFS error (WebDAV/panel/HTTP share these). */
export function httpStatusForDiFSError(error: unknown): number {
    if (!(error instanceof DiFSError)) {
        return 500;
    }
    switch (error.code) {
        case "not-found": return 404;
        case "exists": return 409;
        case "is-directory":
        case "not-directory": return 409;
        case "not-empty": return 409;
        case "locked": return 423;
        case "aborted": return 409;
        case "read-only": return 403;
        case "invalid": return 400;
        case "unsupported": return 501;
        default: return 500;
    }
}
