/**
 * Obsidian plugins run inside a browser window. The pure-logic unit tests run
 * in Node, so provide a minimal `window` alias when it is missing. Timers and
 * fake timers still operate on the shared global object.
 */
if (typeof (globalThis as { window?: unknown }).window === "undefined") {
  (globalThis as { window?: unknown }).window = globalThis;
}
