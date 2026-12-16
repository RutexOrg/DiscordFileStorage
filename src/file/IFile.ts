import { randomBytes } from '@noble/ciphers/webcrypto';

export interface IFile {
    name: string; // name is used only for raw provider, not for webdav. Webdav uses paths.
    /** Stored size in bytes (ciphertext when encrypted), summed over logical chunks. */
    size: number;
    chunks: IChunkInfo[]
    created: Date;
    modified: Date;
    iv: Uint8Array
    /** Random salt used to derive the encryption key for this file (empty/missing for legacy files). */
    salt?: Uint8Array
    // uploaded: boolean;
    encrypted: boolean;
    /**
     * Plaintext bytes per encryption record for this file. Older files do not carry it: their record
     * size is derived from the provider that stored their chunks (the historical Discord behaviour).
     * New multi-provider files record it explicitly so their bytes stay readable regardless of which
     * providers currently serve them.
     */
    encryptionRecordPlainSize?: number;
    /**
     * Temporary NAS repair state per provider id: present only while a copy on that provider is
     * missing and being re-uploaded in the background. Deleted when the copy completes, or after
     * four failed repair attempts for this file (the file then stays committed with fewer copies).
     */
    copyRepair?: Record<string, ICopyRepairState>;
}

/** Temporary, per-file state of one missing NAS copy. See {@link IFile.copyRepair}. */
export interface ICopyRepairState {
    /** Consecutive failed repair attempts for this copy. */
    attempts: number;
    /** Epoch ms of the next allowed repair attempt (per-provider retry delay after a failure). */
    nextRetryAt: number;
    lastError?: string;
}

export interface IChunkInfo {
    /**
     * Locator of the first physical piece of this chunk, encoding its provider: the bare
     * provider-native id for the default provider (Discord: message id), or
     * `<providerId>:<nativeId>` for any other provider (see `chunkModel`). Opaque to the rest of
     * the system: only the owning provider interprets the native part. Older indexes may carry a
     * separate `providerId` field instead — readers honour it and drop it on the next save.
     */
    id: string;
    /**
     * Stored bytes of this logical chunk. In the legacy single-provider layout this is also the
     * physical piece size; with subChunks it is the whole range they (together with `id`) cover.
     */
    size: number;
    /**
     * The remaining physical pieces covering this chunk's byte range, in stored order per provider:
     * further pieces of the same provider when it cuts the chunk smaller, and/or copies held by
     * other providers (NAS duplication). Absent in the legacy layout (one piece per chunk).
     */
    subChunks?: IChunkInfo[];
}


export type IFilesDesc = Record<string, IFile>;


/**
     * Returns file struct, no remote operations are done.
     */
export function createVFile(name: string, size: number = 0, encrypted: boolean, encryptionRecordPlainSize?: number): IFile {
    return {
        name,
        size,
        chunks: [],
        created: new Date(),
        modified: new Date(),
        encrypted,
        iv: encrypted ? randomBytes(16) : new Uint8Array(0),
        salt: encrypted ? randomBytes(16) : new Uint8Array(0),
        ...(encrypted && encryptionRecordPlainSize ? { encryptionRecordPlainSize } : {}),
    };
}