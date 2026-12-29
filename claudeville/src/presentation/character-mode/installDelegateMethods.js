/**
 * Install borrowed-`this` methods from named delegate objects onto a class
 * prototype as non-enumerable, writable, configurable methods.
 *
 * Rules:
 * - Own methods already defined on `proto` (class methods, overrides, or
 *   explicit public hooks) are preserved and skipped.
 * - Collisions between two delegate objects defining the same un-overridden
 *   method throw immediately so duplicate definitions never mask each other.
 * - Pass named delegate object literals (never `import * as ns`) so
 *   `scripts/smoke/check-exports.mjs` preserves exact export analysis.
 *
 * @param {object} proto - Target class prototype (`Class.prototype`).
 * @param {Array<object | { methods: object, skip?: Iterable<string> }>} delegates
 */
export function installDelegateMethods(proto, delegates) {
    if (!proto || typeof proto !== 'object') {
        throw new TypeError('installDelegateMethods requires a target prototype object');
    }
    const installed = new Set();
    for (const entry of delegates || []) {
        if (!entry) continue;
        const methods = entry.methods ?? entry;
        const skip = entry.skip ? new Set(entry.skip) : null;
        for (const [key, value] of Object.entries(methods)) {
            if (typeof value !== 'function') continue;
            if (skip?.has(key)) continue;
            if (installed.has(key)) {
                throw new Error(`Duplicate delegate method "${key}" for ${proto.constructor?.name || 'prototype'}`);
            }
            if (Object.hasOwn(proto, key)) continue;
            installed.add(key);
            Object.defineProperty(proto, key, {
                value,
                writable: true,
                enumerable: false,
                configurable: true,
            });
        }
    }
}
