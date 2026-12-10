/**
 * Translation index: source-path → output path + source hash + timestamp.
 * Lives in `DualTran/index.json` so it travels with the vault. Pure logic is
 * split from Obsidian so the stale checks stay unit-testable.
 */
import type { NoteOutputMode } from "./settings";

export interface IndexEntry {
  outputPath: string;
  sourceHash: string;
  translatedAt: number;
  targetLanguage: string;
  mode: NoteOutputMode;
}

export interface IndexData {
  version: 1;
  entries: Record<string, IndexEntry>;
}

export interface IndexAdapter {
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

export type StaleStatus = "ok" | "stale" | "missing";

export function staleStatus(entry: IndexEntry, currentHash: string, outputExists: boolean): StaleStatus {
  if (!outputExists) return "missing";
  return entry.sourceHash === currentHash ? "ok" : "stale";
}

export class TranslationIndex {
  private entries = new Map<string, IndexEntry>();
  private dirty = false;

  constructor(
    private adapter: IndexAdapter,
    private path: string,
    private maxEntries = 5000
  ) {}

  async load(): Promise<void> {
    try {
      if (!(await this.adapter.exists(this.path))) return;
      const parsed = JSON.parse(await this.adapter.read(this.path)) as Partial<IndexData>;
      if (!parsed || parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== "object") return;
      for (const [source, entry] of Object.entries(parsed.entries)) {
        if (
          entry &&
          typeof entry.outputPath === "string" &&
          typeof entry.sourceHash === "string" &&
          typeof entry.translatedAt === "number" &&
          typeof entry.targetLanguage === "string" &&
          typeof entry.mode === "string"
        ) {
          this.entries.set(source, entry);
        }
      }
    } catch {
      this.entries.clear();
    }
  }

  get(sourcePath: string): IndexEntry | undefined {
    return this.entries.get(sourcePath);
  }

  all(): Array<[string, IndexEntry]> {
    return Array.from(this.entries.entries());
  }

  get size(): number {
    return this.entries.size;
  }

  set(sourcePath: string, entry: IndexEntry): void {
    this.entries.delete(sourcePath);
    this.entries.set(sourcePath, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.dirty = true;
  }

  remove(sourcePath: string): void {
    if (this.entries.delete(sourcePath)) this.dirty = true;
  }

  async flush(): Promise<void> {
    if (!this.dirty) return;
    const data: IndexData = { version: 1, entries: Object.fromEntries(this.entries) };
    await this.adapter.write(this.path, JSON.stringify(data, null, 2));
    this.dirty = false;
  }
}
