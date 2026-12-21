/**
 * Minimal runtime stub for the type-only `obsidian` package.
 *
 * Unit tests run in Node, where `obsidian` has no runtime entry point. Only the
 * symbols that a tested module actually touches at runtime need to exist here;
 * `MarkdownView` is referenced by `readingMode.ts` as the class passed to
 * `workspace.getActiveViewOfType`.
 */
export class MarkdownView {}
