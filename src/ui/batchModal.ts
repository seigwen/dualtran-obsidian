import { App, Modal, Setting } from "obsidian";
import { languageOptions } from "../catalog";
import type { BatchOptions } from "../batch";
import type { NoteOutputMode } from "../settings";
import { formatUsd } from "../estimate";

export interface BatchPreview {
  count: number;
  chars: number;
  usd: number | null;
  free: boolean;
  overLimit: boolean;
}

export interface BatchModalHost {
  app: App;
  t: (key: string, subs?: Record<string, string | number>) => string;
  languageNames: () => Record<string, string>;
  folders: () => string[];
  preview: (options: BatchOptions) => Promise<BatchPreview>;
  start: (options: BatchOptions) => void;
}

/** Folder batch dialog: scope, output mode, target, preflight cost and confirm. */
export class BatchTranslateModal extends Modal {
  private options: BatchOptions;
  private estimateEl: HTMLElement | null = null;
  private startButton: { setDisabled: (disabled: boolean) => unknown } | null = null;
  private refreshToken = 0;

  constructor(
    private host: BatchModalHost,
    initial: BatchOptions
  ) {
    super(host.app);
    this.options = { ...initial };
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: this.host.t("batchModalTitle") });

    new Setting(contentEl)
      .setName(this.host.t("batchFolder"))
      .addDropdown((dropdown) => {
        for (const folder of this.host.folders()) {
          dropdown.addOption(folder, folder || this.host.t("batchRootFolder"));
        }
        dropdown.setValue(this.options.folder).onChange((value) => {
          this.options.folder = value;
          void this.refresh();
        });
      });

    new Setting(contentEl)
      .setName(this.host.t("batchRecursive"))
      .addToggle((toggle) =>
        toggle.setValue(this.options.recursive).onChange((value) => {
          this.options.recursive = value;
          void this.refresh();
        })
      );

    new Setting(contentEl)
      .setName(this.host.t("noteOutputMode"))
      .addDropdown((dropdown) => {
        dropdown.addOption("bilingual", this.host.t("noteOutputBilingual"));
        dropdown.addOption("translation", this.host.t("noteOutputTranslation"));
        dropdown.addOption("split", this.host.t("noteOutputSplit"));
        dropdown.setValue(this.options.mode).onChange((value) => {
          this.options.mode = value as NoteOutputMode;
          void this.refresh();
        });
      });

    new Setting(contentEl)
      .setName(this.host.t("settingTarget"))
      .addDropdown((dropdown) => {
        for (const option of languageOptions({ names: this.host.languageNames(), current: this.options.targetLanguage })) {
          dropdown.addOption(option.value, option.text);
        }
        dropdown.setValue(this.options.targetLanguage).onChange((value) => {
          this.options.targetLanguage = value;
          void this.refresh();
        });
      });

    new Setting(contentEl)
      .setName(this.host.t("batchSkipExisting"))
      .setDesc(this.host.t("batchSkipExistingDesc"))
      .addToggle((toggle) =>
        toggle.setValue(this.options.skipExisting).onChange((value) => {
          this.options.skipExisting = value;
          void this.refresh();
        })
      );

    this.estimateEl = contentEl.createEl("p", { cls: "dualtran-note-estimate", text: this.host.t("batchCalculating") });

    new Setting(contentEl)
      .addButton((button) => {
        this.startButton = button;
        button
          .setButtonText(this.host.t("batchStart"))
          .setCta()
          .onClick(() => {
            this.close();
            this.host.start(this.options);
          });
      })
      .addButton((button) => button.setButtonText(this.host.t("btnCancel")).onClick(() => this.close()));

    void this.refresh();
  }

  private async refresh(): Promise<void> {
    const token = ++this.refreshToken;
    if (!this.estimateEl) return;
    this.estimateEl.setText(this.host.t("batchCalculating"));
    const preview = await this.host.preview(this.options);
    if (token !== this.refreshToken || !this.estimateEl) return;
    if (preview.overLimit) {
      this.estimateEl.setText(
        this.host.t("batchOverLimit", { COUNT: preview.count, LIMIT: this.options.limit })
      );
      this.startButton?.setDisabled(true);
      return;
    }
    const cost = preview.free
      ? this.host.t("costFree")
      : preview.usd === null
        ? this.host.t("costUnknown")
        : this.host.t("costEstimate", { COST: formatUsd(preview.usd) });
    this.estimateEl.setText(
      this.host.t("batchEstimate", {
        COUNT: preview.count,
        CHARS: preview.chars,
        COST: cost,
      })
    );
    this.startButton?.setDisabled(preview.count === 0);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
