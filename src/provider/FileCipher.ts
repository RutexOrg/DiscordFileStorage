import { CipherGCM, createCipheriv } from "crypto";
import { Readable } from "stream";
import { gcm } from "@noble/ciphers/aes";

import MutableBuffer from "../helper/MutableBuffer";
import Log from "../Log";

/**
 * Streaming AES-256-GCM encoder for the fixed-size file records.
 *
 * One instance writes the same bytes the provider used to encrypt inline: for every `recordSize` plaintext
 * bytes a new cipher is started, `ciphertext || tag` is emitted, and no empty record is produced for a file
 * whose length is an exact multiple of `recordSize`. Because the bytes are the file format itself, the
 * encoder can also run while the body is written to the staging file: the file on disk is then ready to be
 * uploaded, and a retry does not re-encrypt anything.
 */
export interface IRecordEncryptor {
    /** Encrypts a piece of plaintext. Returns the ciphertext pieces (plus a tag when a record closes). */
    update(chunk: Uint8Array): Uint8Array[];
    /** Closes the last, shorter record. Returns nothing when the input ended on a record boundary. */
    finish(): Uint8Array[];
}

class RecordEncryptor implements IRecordEncryptor {
    private cipher: CipherGCM;
    private recordPlain = 0;

    constructor(
        private readonly key: Uint8Array,
        private readonly iv: Uint8Array,
        private readonly recordSize: number,
    ) {
        this.cipher = createCipheriv("aes-256-gcm", key, iv);
    }

    public update(chunk: Uint8Array): Uint8Array[] {
        const output: Uint8Array[] = [];
        let offset = 0;
        while (offset < chunk.length) {
            const take = Math.min(chunk.length - offset, this.recordSize - this.recordPlain);
            const ciphertext = this.cipher.update(chunk.subarray(offset, offset + take));
            offset += take;
            this.recordPlain += take;
            if (ciphertext.length > 0) {
                output.push(ciphertext);
            }
            if (this.recordPlain === this.recordSize) {
                output.push(this.closeRecord());
            }
        }
        return output;
    }

    public finish(): Uint8Array[] {
        // A file whose length is a multiple of the record size already closed its last record in update(),
        // so no empty record is produced (this matches the old writer exactly).
        if (this.recordPlain === 0) {
            return [];
        }
        return [this.closeRecord()];
    }

    /** Emits the cipher tail and the tag, then starts a fresh record with the same IV (the file format). */
    private closeRecord(): Uint8Array {
        const tail = this.cipher.final();
        const tag = this.cipher.getAuthTag();
        const result = tail.length > 0 ? Buffer.concat([tail, tag]) : tag;
        this.cipher = createCipheriv("aes-256-gcm", this.key, this.iv);
        this.recordPlain = 0;
        return result;
    }
}

export function createRecordEncryptor(key: Uint8Array, iv: Uint8Array, recordSize: number): IRecordEncryptor {
    return new RecordEncryptor(key, iv, recordSize);
}

/**
 * Decrypts a provider-ready byte stream (the concatenated records) back to plaintext.
 *
 * This is the same buffering the download path used before: one fixed-size record is collected, decrypted
 * with `@noble/ciphers`, and the consumer's backpressure pauses the source. It is used both for downloads
 * from Discord and for serving the sealed staging copy while the provider is still catching up.
 */
export function createDecryptingStream(source: Readable, decipher: ReturnType<typeof gcm>, recordSize: number): Readable {
    const decryptedRead = new Readable({
        read: () => source.resume(),
    });
    const buffer = new MutableBuffer(recordSize);

    const fail = (err: unknown) => {
        decryptedRead.destroy(err instanceof Error ? err : new Error(String(err)));
        source.destroy();
        buffer.destroy();
    };

    source.on("data", (chunk: Buffer) => {
        try {
            let offset = 0;
            while (offset < chunk.length) {
                const left = recordSize - buffer.size;
                const take = Math.min(chunk.length - offset, left);
                buffer.write(chunk.subarray(offset, offset + take));
                offset += take;
                if (buffer.size === recordSize) {
                    const decrypted = decipher.decrypt(buffer.cloneNativeBuffer());
                    buffer.clear();
                    if (!decryptedRead.push(decrypted)) {
                        source.pause();
                    }
                }
            }
        } catch (err) {
            fail(err);
        }
    });

    source.on("end", () => {
        try {
            if (buffer.size > 0) {
                const decrypted = decipher.decrypt(buffer.cloneNativeBuffer());
                decryptedRead.push(decrypted);
            }
            buffer.destroy();
            decryptedRead.push(null);
        } catch (err) {
            fail(err);
        }
    });

    source.on("error", (err) => {
        Log.info("[FileCipher] Source stream failed while decrypting: " + err.message);
        fail(err);
    });

    decryptedRead.on("close", () => {
        source.destroy();
        buffer.destroy();
    });

    return decryptedRead;
}
