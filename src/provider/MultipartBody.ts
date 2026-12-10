import { randomBytes } from "crypto";

/**
 * Envelope of a one-file Discord multipart message.
 *
 * The body is written to disk as `header + payload + trailer`, then sent with
 * `REST.post({ body: Bun.file(path), passThroughBody: true })`. Bun streams a file-backed body from disk,
 * so the REST layer never has to copy the 10 MB chunk into a `Blob` or a `FormData`.
 */
export interface IMultipartEnvelope {
    boundary: string;
    header: Buffer;
    trailer: Buffer;
}

/** Keeps the header well-formed even if a WebDAV name contains quotes or a newline. */
function escapeFilename(filename: string): string {
    return filename.replace(/["\\\r\n]/g, "_");
}

/**
 * Discord expects the file part under `files[<index>]` and the matching entry in `payload_json`. This
 * mirrors what `@discordjs/rest` builds for `channel.send({ files: [...] })`.
 */
export function createMultipartEnvelope(filename: string, fileIndex: number = 0): IMultipartEnvelope {
    const boundary = "----dicloud" + randomBytes(16).toString("hex");
    const header = Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="files[${fileIndex}]"; filename="${escapeFilename(filename)}"\r\n` +
        `Content-Type: application/octet-stream\r\n` +
        `\r\n`,
        "utf8",
    );
    const trailer = Buffer.from(
        `\r\n--${boundary}\r\n` +
        `Content-Disposition: form-data; name="payload_json"\r\n` +
        `Content-Type: application/json\r\n` +
        `\r\n` +
        JSON.stringify({ attachments: [{ id: String(fileIndex) }] }) +
        `\r\n--${boundary}--\r\n`,
        "utf8",
    );

    return { boundary, header, trailer };
}
