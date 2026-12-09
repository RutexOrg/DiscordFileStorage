import { expect } from "bun:test";

/**
 * Small assertion helper backed by Bun's `expect`, kept for the call sites that use `assert.is/equal/...`.
 * Assertion messages are dropped (Bun prints its own).
 */
export const assert = {
    is: (actual: unknown, expected: unknown, _message?: string) => {
        expect(actual).toBe(expected);
    },
    equal: (actual: unknown, expected: unknown, _message?: string) => {
        expect(actual).toEqual(expected);
    },
    ok: (value: unknown, _message?: string) => {
        expect(value).toBeTruthy();
    },
    not: {
        ok: (value: unknown, _message?: string) => {
            expect(value).toBeFalsy();
        },
    },
    match: (value: string, matcher: string | RegExp, _message?: string) => {
        expect(value).toMatch(matcher);
    },
    throws: (fn: () => unknown, matcher?: string | RegExp, _message?: string) => {
        expect(fn).toThrow(matcher);
    },
};