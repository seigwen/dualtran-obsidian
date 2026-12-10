import { MarkdownView, Platform, setIcon, type App } from "obsidian";

export interface SelectionBubbleHost {
  app: App;
  t: (key: string, subs?: Record<string, string | number>) => string;
  enabled: () => boolean;
  translate: (text: string, signal: AbortSignal) => Promise<string>;
}

/**
 * Small "translate selection" affordance for reading view. It appears only
 * after a settled selection, never on mousedown, so it cannot interrupt the
 * user's normal copy/selection workflow. Default off in settings.
 */
export class SelectionBubble {
  private button: HTMLElement | null = null;
  private panel: HTMLElement | null = null;
  private abort: AbortController | null = null;
  private timer: number | null = null;
  private text = "";
  private anchor = { left: 0, top: 0, width: 0, height: 0 };

  constructor(private host: SelectionBubbleHost) {}

  mount(): void {
    document.addEventListener("selectionchange", this.onSelectionChange);
    document.addEventListener("mouseup", this.onMouseUp, true);
    document.addEventListener("keydown", this.onKeyDown, true);
    document.addEventListener("mousedown", this.onOutsideDown, true);
    window.addEventListener("scroll", this.hide, true);
    window.addEventListener("resize", this.hide);
  }

  destroy(): void {
    document.removeEventListener("selectionchange", this.onSelectionChange);
    document.removeEventListener("mouseup", this.onMouseUp, true);
    document.removeEventListener("keydown", this.onKeyDown, true);
    document.removeEventListener("mousedown", this.onOutsideDown, true);
    window.removeEventListener("scroll", this.hide, true);
    window.removeEventListener("resize", this.hide);
    this.hide();
  }

  private onSelectionChange = (): void => {
    this.schedule();
  };

  private onMouseUp = (): void => {
    this.schedule();
  };

  private onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") this.hide();
  };

  private onOutsideDown = (event: MouseEvent): void => {
    const target = event.target as Node | null;
    if (!target) return;
    if (this.button?.contains(target) || this.panel?.contains(target)) return;
    this.hidePanel();
  };

  private schedule(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.evaluate(), 250);
  }

  private evaluate(): void {
    if (!this.host.enabled()) {
      this.hide();
      return;
    }
    if (Platform.isMobile) {
      this.hide();
      return;
    }
    const view = this.host.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.getMode() !== "preview") {
      this.hide();
      return;
    }
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      this.hide();
      return;
    }
    const text = selection.toString().trim();
    if (!text || text.length > 2000) {
      this.hide();
      return;
    }
    const range = selection.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const element = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
    if (!element || !element.closest(".markdown-preview-view")) {
      this.hide();
      return;
    }
    if (element.closest("input, textarea, .cm-editor, .dualtran-selection-panel")) {
      this.hide();
      return;
    }
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      this.hide();
      return;
    }
    this.text = text;
    this.anchor = { left: rect.right, top: rect.bottom, width: rect.width, height: rect.height };
    this.showButton();
  }

  private showButton(): void {
    if (!this.button) {
      this.button = document.body.createDiv({ cls: "dualtran-selection-bubble" });
      this.button.setAttribute("role", "button");
      this.button.tabIndex = 0;
      setIcon(this.button, "languages");
      this.button.addEventListener("mousedown", (event) => event.preventDefault());
      this.button.addEventListener("click", () => void this.translateSelection());
      this.button.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          void this.translateSelection();
        }
      });
    }
    this.button.setAttribute("aria-label", this.host.t("bubbleTranslate"));
    this.button.title = this.host.t("bubbleTranslate");
    const left = Math.max(8, Math.min(window.innerWidth - 36, this.anchor.left - 14));
    const below = this.anchor.top + 8;
    const top = below + 32 > window.innerHeight ? this.anchor.top - this.anchor.height - 32 : below;
    this.button.setCssProps({ left: `${left}px`, top: `${Math.max(8, top)}px` });
    this.button.addClass("is-visible");
  }

  private async translateSelection(): Promise<void> {
    if (!this.text) return;
    this.abort?.abort();
    this.abort = new AbortController();
    this.showPanel();
    const translationEl = this.panel?.querySelector<HTMLElement>(".dualtran-selection-translation");
    const originalEl = this.panel?.querySelector<HTMLElement>(".dualtran-selection-original");
    if (originalEl) originalEl.setText(this.text);
    if (translationEl) translationEl.setText(this.host.t("bubbleLoading"));
    try {
      const translated = await this.host.translate(this.text, this.abort.signal);
      if (this.abort?.signal.aborted) return;
      if (translationEl) translationEl.setText(translated);
    } catch (error) {
      if (this.abort?.signal.aborted) return;
      if (translationEl) {
        translationEl.setText(
          this.host.t("bubbleError", {
            ERROR: error instanceof Error ? error.message : String(error),
          })
        );
      }
    }
  }

  private showPanel(): void {
    this.hideButton();
    if (!this.panel) {
      this.panel = document.body.createDiv({ cls: "dualtran-selection-panel" });
      this.panel.createDiv({ cls: "dualtran-selection-original" });
      this.panel.createDiv({ cls: "dualtran-selection-translation" });
      const actions = this.panel.createDiv({ cls: "dualtran-selection-actions" });
      const copy = actions.createEl("button", { text: this.host.t("bubbleCopy") });
      copy.addEventListener("click", () => void this.copyTranslation());
      const close = actions.createEl("button", { text: this.host.t("bubbleClose") });
      close.addEventListener("click", () => this.hide());
    }
    const left = Math.max(8, Math.min(window.innerWidth - 360, this.anchor.left - 320));
    const top = Math.max(8, Math.min(window.innerHeight - 220, this.anchor.top + 10));
    this.panel.setCssProps({ left: `${left}px`, top: `${top}px` });
    this.panel.addClass("is-visible");
  }

  private async copyTranslation(): Promise<void> {
    const translation = this.panel?.querySelector<HTMLElement>(".dualtran-selection-translation")?.textContent || "";
    if (!translation) return;
    try {
      await navigator.clipboard.writeText(translation);
    } catch {
      const textarea = document.body.createEl("textarea");
      textarea.value = translation;
      textarea.select();
      document.execCommand("copy");
      textarea.remove();
    }
  }

  private hideButton(): void {
    this.button?.removeClass("is-visible");
  }

  private hidePanel(): void {
    this.abort?.abort();
    this.abort = null;
    this.panel?.removeClass("is-visible");
  }

  private hide = (): void => {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    this.hidePanel();
    this.hideButton();
    this.text = "";
  };
}
