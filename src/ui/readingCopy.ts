import { MarkdownView, Platform, setIcon, type App } from "obsidian";
import { copyButtonPosition, tableRowsToMarkdown, translationFromDataset, type TableCopyCell } from "../readingCopy";

export interface ReadingCopyHost {
  app: App;
  t: (key: string) => string;
  enabled: () => boolean;
  notice: (text: string) => void;
}

/**
 * A single copy affordance for reading-view translations. Translations live in
 * `data-dualtran-tr` (CSS ::after), so the button copies that attribute rather
 * than retranslating or opening a copy note.
 *
 * The button is one fixed overlay, not a child of the block: reading view
 * virtualizes blocks and would discard injected siblings.
 */
export class ReadingCopyButton {
  private button: HTMLElement | null = null;
  private target: HTMLElement | null = null;
  private table: HTMLTableElement | null = null;
  private targetKind: "block" | "table" = "block";
  private hideTimer: number | null = null;
  private attached = false;

  constructor(private host: ReadingCopyHost) {}

  mount(): void {
    this.sync();
  }

  destroy(): void {
    this.detach();
    this.button?.remove();
    this.button = null;
    this.target = null;
    this.table = null;
  }

  /** Re-read the setting after the settings pane changes it. */
  refresh(): void {
    this.sync();
    if (!this.host.enabled()) this.hide();
  }

  private sync(): void {
    const shouldAttach = this.host.enabled() && !Platform.isMobile;
    if (shouldAttach && !this.attached) this.attach();
    if (!shouldAttach && this.attached) this.detach();
  }

  private attach(): void {
    if (this.attached) return;
    this.attached = true;
    document.addEventListener("mouseover", this.onMouseOver, true);
    document.addEventListener("mouseout", this.onMouseOut, true);
    document.addEventListener("focusin", this.onFocusIn, true);
    document.addEventListener("focusout", this.onFocusOut, true);
    document.addEventListener("selectionchange", this.onSelectionChange);
    document.addEventListener("keydown", this.onKeyDown, true);
    window.addEventListener("scroll", this.hide, true);
    window.addEventListener("resize", this.hide);
    window.addEventListener("blur", this.hide);
  }

  private detach(): void {
    if (!this.attached) return;
    this.attached = false;
    document.removeEventListener("mouseover", this.onMouseOver, true);
    document.removeEventListener("mouseout", this.onMouseOut, true);
    document.removeEventListener("focusin", this.onFocusIn, true);
    document.removeEventListener("focusout", this.onFocusOut, true);
    document.removeEventListener("selectionchange", this.onSelectionChange);
    document.removeEventListener("keydown", this.onKeyDown, true);
    window.removeEventListener("scroll", this.hide, true);
    window.removeEventListener("resize", this.hide);
    window.removeEventListener("blur", this.hide);
    this.hide();
  }

  private onMouseOver = (event: MouseEvent): void => {
    if (!this.host.enabled() || Platform.isMobile || this.hasSelection()) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest(".dualtran-reading-copy, .dualtran-selection-panel")) return;
    const table = target.closest<HTMLTableElement>("table");
    if (table) {
      if (this.isEligibleTable(table)) this.showTable(table);
      else this.scheduleHide();
      return;
    }
    const block = target.closest<HTMLElement>("[data-dualtran-tr]");
    if (!block || !this.isEligible(block)) {
      this.scheduleHide();
      return;
    }
    this.show(block);
  };

  private onMouseOut = (event: MouseEvent): void => {
    const related = event.relatedTarget;
    if (related instanceof Node) {
      if (this.target?.contains(related) || this.table?.contains(related) || this.button?.contains(related)) return;
    }
    this.scheduleHide();
  };

  private onFocusIn = (event: FocusEvent): void => {
    if (!this.host.enabled() || Platform.isMobile || this.hasSelection()) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const table = target.closest<HTMLTableElement>("table");
    if (table && this.isEligibleTable(table)) {
      this.showTable(table);
      return;
    }
    const block = target.closest<HTMLElement>("[data-dualtran-tr]");
    if (block && this.isEligible(block)) this.show(block);
  };

  private onFocusOut = (event: FocusEvent): void => {
    const related = event.relatedTarget;
    if (related instanceof Node) {
      if (this.target?.contains(related) || this.table?.contains(related) || this.button?.contains(related)) return;
    }
    this.scheduleHide();
  };

  private hasSelection(): boolean {
    const selection = window.getSelection();
    return !!selection && !selection.isCollapsed;
  }

  private onSelectionChange = (): void => {
    if (this.hasSelection()) this.hide();
  };

  private onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") this.hide();
  };

  private isEligible(block: HTMLElement): boolean {
    if (block.closest("th, td, input, textarea, .cm-editor, .dualtran-selection-panel")) return false;
    if (!block.closest(".markdown-preview-view")) return false;
    const view = this.host.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.getMode() !== "preview" || !view.containerEl.contains(block)) return false;
    return !!translationFromDataset(block.dataset);
  }

  private isEligibleTable(table: HTMLTableElement): boolean {
    if (!table.closest(".markdown-preview-view")) return false;
    const view = this.host.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.getMode() !== "preview" || !view.containerEl.contains(table)) return false;
    if (table.querySelector("th[colspan], td[colspan], th[rowspan], td[rowspan]")) return false;
    return Array.from(table.querySelectorAll<HTMLElement>("th, td")).some((cell) =>
      !!translationFromDataset(cell.dataset)
    );
  }

  private ensureButton(): HTMLElement {
    if (this.button) return this.button;
    this.button = document.body.createDiv({ cls: "dualtran-reading-copy" });
    this.button.setAttribute("role", "button");
    this.button.tabIndex = 0;
    setIcon(this.button, "copy");
    this.button.addEventListener("mousedown", (event) => event.preventDefault());
    this.button.addEventListener("click", () => void this.copy());
    this.button.addEventListener("mouseleave", this.scheduleHide);
    this.button.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        void this.copy();
      }
    });
    return this.button;
  }

  private place(rect: DOMRect, label: string, placement: "inside" | "outside-right" = "inside"): void {
    const button = this.ensureButton();
    button.setAttribute("aria-label", label);
    button.title = label;
    const position = copyButtonPosition(rect, { width: window.innerWidth, height: window.innerHeight }, placement);
    button.style.left = `${position.left}px`;
    button.style.top = `${position.top}px`;
    button.addClass("is-visible");
  }

  private show(block: HTMLElement): void {
    this.cancelHide();
    this.targetKind = "block";
    this.target = block;
    this.table = null;
    this.place(block.getBoundingClientRect(), this.host.t("btnCopy"));
  }

  private showTable(table: HTMLTableElement): void {
    this.cancelHide();
    this.targetKind = "table";
    this.target = null;
    this.table = table;
    this.place(table.getBoundingClientRect(), this.host.t("btnCopyTable"), "outside-right");
  }

  private scheduleHide = (): void => {
    this.cancelHide();
    this.hideTimer = window.setTimeout(() => {
      this.hideTimer = null;
      this.hide();
    }, 120);
  };

  private cancelHide(): void {
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }

  hide = (): void => {
    this.cancelHide();
    this.target = null;
    this.table = null;
    this.button?.removeClass("is-visible");
  };

  private async copy(): Promise<void> {
    let text: string | null = null;
    if (this.targetKind === "table") {
      if (this.table) text = tableCopyMarkdown(this.table);
    } else {
      text = translationFromDataset(this.target?.dataset ?? {});
    }
    if (!text) {
      this.host.notice(this.host.t("btnCopyFailed"));
      this.hide();
      return;
    }
    const copied = await writeClipboard(text);
    this.host.notice(this.host.t(copied ? "btnCopied" : "btnCopyFailed"));
    this.hide();
  }
}

const MAX_TABLE_COPY_CHARS = 100_000;

function tableCopyMarkdown(table: HTMLTableElement): string | null {
  const rows: TableCopyCell[][] = Array.from(table.rows).map((row) =>
    Array.from(row.cells).map((cell) => ({
      text: (cell.textContent || "").trim(),
      translation: cell.dataset.dualtranTr || "",
    }))
  );
  const markdown = tableRowsToMarkdown(rows);
  if (!markdown || markdown.length > MAX_TABLE_COPY_CHARS) return null;
  return markdown;
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the textarea path; Electron can deny the async API.
  }
  try {
    const textarea = document.body.createEl("textarea", { cls: "dualtran-clipboard-fallback" });
    textarea.value = text;
    textarea.select();
    const copied = document.execCommand("copy");
    textarea.remove();
    return copied;
  } catch {
    return false;
  }
}
