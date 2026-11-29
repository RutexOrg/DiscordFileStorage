/**
 * Set of byte offsets known for a staged file, stored as a sorted list of disjoint half-open intervals
 * `[start, end)` where adjacent intervals are merged.
 *
 * A sequential upload is a single interval `[0, n)`, so the structure costs a few bytes regardless of the file
 * size. A client that sends arbitrary ranges costs one interval per gap, which is why this representation was
 * chosen over a per-block bitmap.
 */
export default class RangeSet {
    private ranges: Array<[number, number]> = [];

    public add(start: number, end: number): void {
        if (!(end > start)) {
            return;
        }

        // Skip the intervals that end before `start` (a shared boundary still means "adjacent", so `<` and not `<=`).
        let first = 0;
        while (first < this.ranges.length && this.ranges[first][1] < start) {
            first++;
        }

        let mergedStart = start;
        let mergedEnd = end;
        let last = first;
        while (last < this.ranges.length && this.ranges[last][0] <= mergedEnd) {
            mergedStart = Math.min(mergedStart, this.ranges[last][0]);
            mergedEnd = Math.max(mergedEnd, this.ranges[last][1]);
            last++;
        }

        this.ranges.splice(first, last - first, [mergedStart, mergedEnd]);
    }

    /** Number of intervals. Useful for tests and for judging how fragmented a partial upload is. */
    public get count(): number {
        return this.ranges.length;
    }

    /** Total number of known bytes. */
    public get length(): number {
        return this.ranges.reduce((acc, [start, end]) => acc + (end - start), 0);
    }

    /** Length of the contiguous run of known bytes starting at offset 0. */
    public get prefixLength(): number {
        const first = this.ranges[0];
        return first && first[0] === 0 ? first[1] : 0;
    }

    public contains(offset: number): boolean {
        let low = 0;
        let high = this.ranges.length - 1;
        while (low <= high) {
            const mid = (low + high) >> 1;
            const [start, end] = this.ranges[mid];
            if (offset < start) {
                high = mid - 1;
            } else if (offset >= end) {
                low = mid + 1;
            } else {
                return true;
            }
        }
        return false;
    }

    public clear(): void {
        this.ranges = [];
    }

    public toJSON(): Array<[number, number]> {
        return this.ranges.map(([start, end]) => [start, end]);
    }

    public static fromJSON(ranges: Array<[number, number]> | undefined | null): RangeSet {
        const set = new RangeSet();
        for (const range of ranges ?? []) {
            if (Array.isArray(range) && range.length === 2 && Number.isFinite(range[0]) && Number.isFinite(range[1])) {
                set.add(range[0], range[1]);
            }
        }
        return set;
    }
}
