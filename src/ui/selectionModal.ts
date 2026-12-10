import { App, Modal, Setting } from "obsidian";

export interface SelectionModalHost {
  app: App;
  t: (key: string, subs?: Record<string, string | number>) => string;
}

/** Read-only translation result with a copy button; never touches the note. */
export class SelectionModal extends Modal {
  constructor(
    private host: SelectionModalHost,
    private text: string
  ) {
    super(host.app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: this.host.t("selectionModalTitle") });
    const body = contentEl.createDiv({ cls: "dualtran-selection-text", text: this.text });
    body.setAttribute("tabindex", "0");

    new Setting(contentEl)
      .addButton((button) =>
        button.setButtonText(this.host.t("btnCopy")).onClick(async () => {
          try {
            await navigator.clipboard.writeText(this.text);
            button.setButtonText(this.host.t("btnCopied"));
          } catch {
            button.setButtonText(this.host.t("btnCopyFailed"));
          }
        })
      )
      .addButton((button) => button.setButtonText(this.host.t("btnClose")).onClick(() => this.close()));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
