/**
 * Jest setup file
 * Provides global polyfills needed for tests
 */

import { TextEncoder, TextDecoder } from 'util';
import crypto from 'crypto';

// Polyfill TextEncoder/TextDecoder for Node.js environment
global.TextEncoder = TextEncoder;
global.TextDecoder = TextDecoder as typeof global.TextDecoder;

// Polyfill crypto for content fingerprint tests.
Object.defineProperty(global, 'crypto', {
    value: {
        getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr),
        randomUUID: () => crypto.randomUUID(),
        subtle: crypto.webcrypto.subtle,
    },
});

// Polyfill `activeDocument`. Obsidian exposes this global to make code work
// across the main window and popout windows; in the renderer it points at
// whichever document currently has focus. In tests we proxy it to the
// current `document` so any per-test `document` mock automatically satisfies
// `activeDocument` reads.
Object.defineProperty(global, 'activeDocument', {
    configurable: true,
    get: () => (global as { document?: Document }).document,
});
