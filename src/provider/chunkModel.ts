import type { IFile, IChunkInfo } from "../file/IFile.js";

/**
 * The chunk model shared by every provider arrangement.
 *
 * One {@link IChunkInfo} entry is one *logical chunk*: a contiguous range of the stored byte stream.
 * The range is physically held as one or more pieces: the entry's own `id` is the first piece, and
 * `subChunks` are the remaining pieces — further pieces of the same provider when it cuts the chunk
 * smaller than the logical range, and/or copies of the same range held by other providers (NAS
 * duplication). Legacy single-provider files have one piece per chunk and no `subChunks`.
 *
 * A provider's copy of a chunk is *complete* when the sizes of its pieces (the top piece when it
 * belongs to that provider, plus its subChunks) add up to the chunk size.
 */

export interface IPhysicalChunk {
    /** Provider-native locator, opaque outside its provider. */
    id: string;
    /** Stored bytes held by this piece. */
    size: number;
    providerId: string;
}

/** A reference to one physical piece: which provider holds it, and its locator there. */
export interface IChunkRef {
    providerId: string;
    id: string;
}

/** The provider id of a chunk entry, falling back to the default (legacy entries carry none). */
export function chunkProviderId(chunk: IChunkInfo, defaultProviderId: string): string {
    return chunk.providerId ?? defaultProviderId;
}

/**
 * Stored size of the entry's own (first) piece. The entry `size` is the logical range, so the first
 * piece is whatever of the range its provider's other pieces (`subChunks` of the same provider) do
 * not already cover. For legacy entries this is simply `size`.
 */
export function topPieceSize(chunk: IChunkInfo, defaultProviderId: string): number {
    const own = chunkProviderId(chunk, defaultProviderId);
    let rest = 0;
    for (const sub of chunk.subChunks ?? []) {
        if (chunkProviderId(sub, defaultProviderId) === own) {
            rest += sub.size;
        }
    }
    const top = chunk.size - rest;
    return top > 0 ? top : 0;
}

/** Every physical piece of one logical chunk, in stored order per provider (top piece first). */
export function piecesOfChunk(chunk: IChunkInfo, defaultProviderId: string): IPhysicalChunk[] {
    const pieces: IPhysicalChunk[] = [];
    const topSize = topPieceSize(chunk, defaultProviderId);
    if (chunk.id && topSize > 0) {
        pieces.push({ id: chunk.id, size: topSize, providerId: chunkProviderId(chunk, defaultProviderId) });
    }
    for (const sub of chunk.subChunks ?? []) {
        pieces.push({ id: sub.id, size: sub.size, providerId: chunkProviderId(sub, defaultProviderId) });
    }
    return pieces;
}

/** The pieces of one logical chunk held by one provider, in stored order. */
export function piecesForProvider(chunk: IChunkInfo, providerId: string, defaultProviderId: string): IPhysicalChunk[] {
    return piecesOfChunk(chunk, defaultProviderId).filter((piece) => piece.providerId === providerId);
}

/** True when `providerId` holds a complete copy of this logical chunk. */
export function hasCompleteCopy(chunk: IChunkInfo, providerId: string, defaultProviderId: string): boolean {
    if (chunk.size === 0) {
        return true;
    }
    const held = piecesForProvider(chunk, providerId, defaultProviderId).reduce((sum, piece) => sum + piece.size, 0);
    return held >= chunk.size;
}

/** Stored bytes of this chunk already held by `providerId` (its pieces are a prefix of the range). */
export function heldBytes(chunk: IChunkInfo, providerId: string, defaultProviderId: string): number {
    return Math.min(
        chunk.size,
        piecesForProvider(chunk, providerId, defaultProviderId).reduce((sum, piece) => sum + piece.size, 0),
    );
}

/** Every physical piece of every logical chunk of a file, flattened (for pins and deletions). */
export function flattenFileChunks(file: IFile, defaultProviderId: string): IPhysicalChunk[] {
    return flattenChunks(file.chunks, defaultProviderId);
}

/** Every physical piece of a list of logical chunks, flattened (for pins and deletions). */
export function flattenChunks(chunks: readonly IChunkInfo[], defaultProviderId: string): IPhysicalChunk[] {
    return chunks.flatMap((chunk) => piecesOfChunk(chunk, defaultProviderId));
}

/** References to every physical piece of a file (pin/deletion input). */
export function chunkRefsOf(file: IFile, defaultProviderId: string): IChunkRef[] {
    return flattenFileChunks(file, defaultProviderId).map((piece) => ({ providerId: piece.providerId, id: piece.id }));
}

/**
 * Appends physical pieces (stored order, all covering the next bytes of the range) to a logical
 * chunk — used when a repair upload extends a partial copy. The pieces land in `subChunks`; the
 * top piece stays the first piece ever recorded. {@link topPieceSize} recomputes from the totals,
 * so appending never needs to touch the top entry.
 */
export function appendPiecesToChunk(chunk: IChunkInfo, pieces: IPhysicalChunk[]): void {
    if (pieces.length === 0) {
        return;
    }
    chunk.subChunks = [...(chunk.subChunks ?? []), ...pieces];
}

/**
 * Builds one logical chunk entry from the physical pieces recorded for its range. `orderedProviders`
 * is the preference order: the first provider with a complete copy becomes the top entry (its first
 * piece is `id`, the rest follow in `subChunks`), then every other provider's pieces in order.
 * Returns undefined when no piece was recorded at all.
 */
export function assembleLogicalChunk(
    size: number,
    piecesByProvider: ReadonlyMap<string, IPhysicalChunk[]>,
    orderedProviders: readonly string[],
): IChunkInfo | undefined {
    const ordered = [...orderedProviders.filter((id) => (piecesByProvider.get(id)?.length ?? 0) > 0)];
    for (const id of piecesByProvider.keys()) {
        if (!ordered.includes(id) && (piecesByProvider.get(id)?.length ?? 0) > 0) {
            ordered.push(id);
        }
    }
    if (ordered.length === 0) {
        return undefined;
    }
    const complete = ordered.find((id) =>
        (piecesByProvider.get(id) ?? []).reduce((sum, piece) => sum + piece.size, 0) >= size);
    const topProvider = complete ?? ordered[0];
    const topPieces = piecesByProvider.get(topProvider) ?? [];
    const first = topPieces[0];
    if (!first) {
        return undefined;
    }
    const subChunks: IChunkInfo[] = [];
    for (const piece of topPieces.slice(1)) {
        subChunks.push({ id: piece.id, size: piece.size, providerId: piece.providerId });
    }
    for (const id of ordered) {
        if (id === topProvider) {
            continue;
        }
        for (const piece of piecesByProvider.get(id) ?? []) {
            subChunks.push({ id: piece.id, size: piece.size, providerId: piece.providerId });
        }
    }
    return {
        id: first.id,
        size,
        providerId: topProvider,
        ...(subChunks.length > 0 ? { subChunks } : {}),
    };
}

/** Even piece sizes summing to `total` over `count` pieces (sizes differ by at most one byte). */
export function evenPieceSizes(total: number, count: number): number[] {
    if (count <= 0 || total <= 0) {
        return [];
    }
    const base = Math.floor(total / count);
    const remainder = total % count;
    return Array.from({ length: count }, (_, i) => base + (i < remainder ? 1 : 0));
}

export interface IBootAuditResult {
    /** Files with at least one chunk no enabled provider can serve completely. Boot must refuse. */
    damaged: Array<{ path: string; chunks: number[] }>;
    /** Files readable, but with copies missing/partial on some referenced (or repair-tracked) provider. */
    degraded: Array<{ path: string; details: string[] }>;
}

/**
 * Boot audit: decides, per file, whether every logical chunk is completely held by at least one
 * *enabled* provider. A chunk held completely only by a disabled provider (or by nobody) makes its
 * file damaged. Files that remain readable but have partial/missing copies on referenced providers
 * are reported degraded. This is purely a function of the index and the enabled set — no network.
 */
export function auditFileRecoverability(
    entries: ReadonlyArray<{ path: string; file: IFile }>,
    enabledProviderIds: ReadonlySet<string>,
    defaultProviderId: string,
): IBootAuditResult {
    const damaged: IBootAuditResult["damaged"] = [];
    const degraded: IBootAuditResult["degraded"] = [];
    for (const { path, file } of entries) {
        const badChunks: number[] = [];
        const details: string[] = [];
        file.chunks.forEach((chunk, index) => {
            const pieces = piecesOfChunk(chunk, defaultProviderId);
            const referenced = new Set(pieces.map((piece) => piece.providerId));
            const served = [...enabledProviderIds].some((id) => hasCompleteCopy(chunk, id, defaultProviderId));
            if (!served) {
                badChunks.push(index);
                return;
            }
            for (const providerId of referenced) {
                if (!enabledProviderIds.has(providerId)) {
                    details.push("chunk " + index + ": copy on disabled provider " + providerId + " is not reachable (other copies serve)");
                } else if (!hasCompleteCopy(chunk, providerId, defaultProviderId)) {
                    details.push("chunk " + index + ": partial copy on provider " + providerId);
                }
            }
        });
        for (const providerId of Object.keys(file.copyRepair ?? {})) {
            details.push("copy on provider " + providerId + " is being repaired (attempts " + file.copyRepair![providerId].attempts + ")");
        }
        if (badChunks.length > 0) {
            damaged.push({ path, chunks: badChunks });
        } else if (details.length > 0) {
            degraded.push({ path, details });
        }
    }
    return { damaged, degraded };
}
