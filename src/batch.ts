/**
 * Batch queue planning: pure helpers for selecting notes, skipping generated
 * output, and persisting a resumable queue. Vault I/O lives in main.ts.
 */
import type { NoteOutputMode } from "./settings";

export interface BatchOptions {
  folder: string;
  recursive: boolean;
  mode: NoteOutputMode;
  targetLanguage: string;
  skipExisting: boolean;
  limit: number;
}

export type BatchFileStatus = "pending" | "done" | "skipped" | "failed";

export interface BatchFileState {
  path: string;
  status: BatchFileStatus;
  output?: string;
  error?: string;
}

export interface BatchState {
  version: 1;
  createdAt: number;
  options: BatchOptions;
  files: BatchFileState[];
  done: boolean;
}

export const MAX_BATCH_FILES = 20;

/** A generated DualTran output; never translate these as source notes. */
export function isGeneratedOutput(path: string): boolean {
  return /\.bilingual\.md$/.test(path) || / \(\d+\)\.md$/.test(path);
}

function inFolder(path: string, folder: string, recursive: boolean): boolean {
  const normalized = folder.replace(/\/+$/, "");
  if (!normalized) return recursive || !path.includes("/");
  if (path === normalized) return false;
  const prefix = `${normalized}/`;
  if (path.startsWith(prefix)) {
    return recursive || !path.slice(prefix.length).includes("/");
  }
  return false;
}

/** All matching markdown sources, sorted; no cap (preflight needs the total). */
export function listBatchFiles(paths: string[], options: BatchOptions): string[] {
  return paths
    .filter((path) => path.toLowerCase().endsWith(".md"))
    .filter((path) => !isGeneratedOutput(path))
    .filter((path) => inFolder(path, options.folder, options.recursive))
    .sort((a, b) => a.localeCompare(b));
}

/** Select markdown sources under a folder, sorted and capped. */
export function selectBatchFiles(paths: string[], options: BatchOptions): string[] {
  return listBatchFiles(paths, options).slice(0, Math.min(MAX_BATCH_FILES, Math.max(1, options.limit)));
}

export function createBatchState(options: BatchOptions, paths: string[], now = Date.now()): BatchState {
  return {
    version: 1,
    createdAt: now,
    options,
    files: paths.map((path) => ({ path, status: "pending" as const })),
    done: false,
  };
}

export function pendingFiles(state: BatchState): BatchFileState[] {
  return state.files.filter((file) => file.status === "pending");
}

export function nextPending(state: BatchState): BatchFileState | undefined {
  return state.files.find((file) => file.status === "pending");
}

export function markFile(
  state: BatchState,
  path: string,
  status: BatchFileStatus,
  extra: { output?: string; error?: string } = {}
): void {
  const file = state.files.find((entry) => entry.path === path);
  if (!file) return;
  file.status = status;
  if (extra.output) file.output = extra.output;
  if (extra.error) file.error = extra.error;
  if (state.files.every((entry) => entry.status !== "pending")) state.done = true;
}

export function summarizeBatch(state: BatchState): {
  done: number;
  skipped: number;
  failed: number;
  pending: number;
} {
  return {
    done: state.files.filter((file) => file.status === "done").length,
    skipped: state.files.filter((file) => file.status === "skipped").length,
    failed: state.files.filter((file) => file.status === "failed").length,
    pending: state.files.filter((file) => file.status === "pending").length,
  };
}

export function isValidBatchState(value: unknown): value is BatchState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<BatchState>;
  if (state.version !== 1 || !Array.isArray(state.files)) return false;
  if (!state.options || typeof state.options !== "object") return false;
  return state.files.every(
    (file) =>
      file &&
      typeof file.path === "string" &&
      ["pending", "done", "skipped", "failed"].includes(String(file.status))
  );
}
