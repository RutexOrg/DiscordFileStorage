import crypto from "crypto";
import { Readable, Writable } from "stream";
import { gcm } from "@noble/ciphers/aes";

import BaseProvider from "../src/provider/BaseProvider.js";
import { ENCRYPTION_OVERHEAD, MAX_CHUNK_SIZE } from "../src/provider/DiscordFileProvider.js";
import { IFile } from "../src/file/IFile.js";
import { assert } from "./assert";
import { test } from "./_helpers.js";

const PASSWORD = "encryption-format-password";

/**
 * Provider that only collects the bytes the encryption layer writes. Everything else (chunking and REST)
 * is irrelevant here: the test protects the on-disk format itself.
 */
class CollectingProvider extends BaseProvider {
    public readonly output: Buffer[] = [];

    public async createRawWriteStream(): Promise<Writable> {
        return new Writable({
            write: (chunk: Buffer, _encoding, callback) => {
                this.output.push(Buffer.from(chunk));
                callback();
            },
        });
    }

    public async createRawReadStream(): Promise<Readable> {
        throw new Error("not used");
    }

    public async processDeletionQueue(): Promise<void> {
        // no deletion queue in this test
    }

    public calculateProviderMaxSize(): number {
        return MAX_CHUNK_SIZE;
    }

    public calculateSavedFileSize(): number {
        return MAX_CHUNK_SIZE + ENCRYPTION_OVERHEAD;
    }
}

/** The format written by the previous `@noble/ciphers` implementation: one independent record per chunk. */
function referenceCiphertext(plain: Buffer, key: Uint8Array, iv: Uint8Array): Buffer {
    if (plain.length === 0) {
        return Buffer.alloc(0);
    }
    const records: Buffer[] = [];
    for (let offset = 0; offset < plain.length; offset += MAX_CHUNK_SIZE) {
        const record = plain.subarray(offset, offset + MAX_CHUNK_SIZE);
        records.push(Buffer.from(gcm(key, iv).encrypt(record)));
    }
    return Buffer.concat(records);
}

async function encryptWithProvider(plain: Buffer, salt?: Uint8Array): Promise<{ ciphertext: Buffer; file: IFile }> {
    const provider = new CollectingProvider({ getEncryptPassword: () => PASSWORD } as never);
    const iv = new Uint8Array(crypto.randomBytes(16));
    const file: IFile = {
        name: "format.bin",
        size: 0,
        chunks: [],
        created: new Date(),
        modified: new Date(),
        iv,
        salt,
        encrypted: true,
    };

    const stream = await provider.createWriteStream(file);
    // Deliberately use blocks that do not line up with the record size, so record straddling is covered.
    for (let offset = 0; offset < plain.length; offset += 12_345) {
        const block = plain.subarray(offset, offset + 12_345);
        await new Promise<void>((resolve, reject) => {
            stream.write(block, (error?: Error | null) => (error ? reject(error) : resolve()));
        });
    }
    await new Promise<void>((resolve, reject) => {
        stream.end((error?: Error | null) => (error ? reject(error) : resolve()));
    });

    return { ciphertext: Buffer.concat(provider.output), file };
}

const MiB = 1024 * 1024;

test("streaming encryption is byte-for-byte the noble format at every record boundary", async () => {
    const salt = new Uint8Array(crypto.randomBytes(16));
    const key = new Uint8Array(crypto.scryptSync(PASSWORD, Buffer.from(salt), 32));

    for (const size of [0, 1, 1024, MAX_CHUNK_SIZE - 1, MAX_CHUNK_SIZE, MAX_CHUNK_SIZE + 1, (2 * MAX_CHUNK_SIZE) + 17, (3 * MiB) + 7]) {
        const plain = crypto.randomBytes(size);
        const { ciphertext, file } = await encryptWithProvider(plain, salt);
        const expected = referenceCiphertext(plain, key, file.iv);

        assert.equal(ciphertext.length, expected.length, "ciphertext length for " + size + " bytes");
        assert.ok(ciphertext.equals(expected), "ciphertext bytes for " + size + " bytes");
    }
});

test("legacy files without a salt still use the zero-padded password key", async () => {
    const plain = crypto.randomBytes((MiB * 3) + 11);
    const { ciphertext, file } = await encryptWithProvider(plain, undefined);
    const legacyKey = new Uint8Array(Buffer.from(PASSWORD.padStart(32, "0").slice(0, 32), "utf8"));
    const expected = referenceCiphertext(plain, legacyKey, file.iv);

    assert.ok(ciphertext.equals(expected), "legacy ciphertext must stay identical");
});

test("stored ciphertext is plaintext plus exactly one tag per record", async () => {
    const plain = crypto.randomBytes((MiB * 2) + 5);
    const salt = new Uint8Array(crypto.randomBytes(16));
    const { ciphertext } = await encryptWithProvider(plain, salt);
    const expectedSize = plain.length + (ENCRYPTION_OVERHEAD * Math.ceil(plain.length / MAX_CHUNK_SIZE));

    assert.equal(ciphertext.length, expectedSize, "stored size");
});
