/**
 * Typed entry point for the shared structure note generator (171 W7).
 *
 * The implementation lives in `noteGenerator.mjs` so plain-node e2e scripts
 * (`e2e/matrix.mjs`) and the vitest suite use the exact same seeded generator
 * without depending on TypeScript type-stripping support in CI's Node build.
 */
import * as implementation from "./noteGenerator.mjs";

export interface GeneratedStructureNote {
  id: string;
  seed: number;
  index: number;
  source: string;
  kinds: string[];
}

export const STRUCTURE_BLOCK_KINDS: string[] = implementation.STRUCTURE_BLOCK_KINDS;
export const BLANK_UNIT_BLOCK_KINDS: string[] = implementation.BLANK_UNIT_BLOCK_KINDS;
export const createRng: (seed: number) => () => number = implementation.createRng;
export const generateStructureNote: (seed?: number, index?: number) => GeneratedStructureNote =
  implementation.generateStructureNote as (seed?: number, index?: number) => GeneratedStructureNote;
export const generateStructureCorpus: (seed?: number, count?: number) => GeneratedStructureNote[] =
  implementation.generateStructureCorpus as (seed?: number, count?: number) => GeneratedStructureNote[];
export const calloutBlankNote: (options?: { title?: string }) => string = implementation.calloutBlankNote as (
  options?: { title?: string }
) => string;
export const blankQuoteNote: () => string = implementation.blankQuoteNote;
export const inlineMathNote: () => string = implementation.inlineMathNote;
