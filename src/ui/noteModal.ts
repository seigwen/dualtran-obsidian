import { App, Modal, Setting, type TFile } from "obsidian";
import { languageOptions } from "../catalog";
import type { NoteOutputMode } from "../settings";
import { formatUsd } from "../estimate";

export interface NoteModalOptions {
  mode: NoteOutputMode;
  targetLanguage: string;
  translateFileName: boolean;
  addBacklink: boolean;
}

export interface NoteModalHost {
  app: App;
  t: (key: string, subs?: Record<string, string | number>) => string;
  languageNames: () => Record<string, string>;
  estimate: (source: string) => { chars: number; usd: number | null; free: boolean };
  translate: (source: string, file: TFile, options: NoteModalOptions) => Promise<void>;
}

/** Whole-note translation dialog: output mode, language, estimate, confirmation. */
export class TranslateNoteModal extends Modal {
  constructor(
    private host: NoteModalHost,
    private source: string,
    private file: TFile,
    private initial: NoteModalOptions
  ) {
    super(host.app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: this.host.t("noteModalTitle") });

    let mode: NoteOutputMode = this.initial.mode;
    let targetLanguage = this.initial.targetLanguage;
    let translateFileName = this.initial.translateFileName;
    let addBacklink = this.initial.addBacklink;

    new Setting(contentEl)
      .setName(this.host.t("noteOutputMode"))
      .addDropdown((dropdown) => {
        dropdown.addOption("bilingual", this.host.t("noteOutputBilingual"));
        dropdown.addOption("translation", this.host.t("noteOutputTranslation"));
        dropdown.addOption("split", this.host.t("noteOutputSplit"));
        dropdown.setValue(mode).onChange((value) => {
          mode = value as NoteOutputMode;
        });
      });

    new Setting(contentEl)
      .setName(this.host.t("settingTarget"))
      .addDropdown((dropdown) => {
        for (const option of languageOptions({ names: this.host.languageNames(), current: targetLanguage })) {
          dropdown.addOption(option.value, option.text);
        }
        dropdown.setValue(targetLanguage).onChange((value) => {
          targetLanguage = value;
        });
      });

    new Setting(contentEl)
      .setName(this.host.t("settingTranslateTitle"))
      .addToggle((toggle) =>
        toggle.setValue(translateFileName).onChange((value) => {
          translateFileName = value;
        })
      );

    new Setting(contentEl)
      .setName(this.host.t("settingBacklink"))
      .addToggle((toggle) =>
        toggle.setValue(addBacklink).onChange((value) => {
          addBacklink = value;
        })
      );

    const estimate = this.host.estimate(this.source);
    const cost = estimate.free
      ? this.host.t("costFree")
      : estimate.usd === null
        ? this.host.t("costUnknown")
        : this.host.t("costEstimate", { COST: formatUsd(estimate.usd) });
    contentEl.createEl("p", {
      cls: "dualtran-note-estimate",
      text: this.host.t("noteEstimate", { CHARS: estimate.chars, COST: cost }),
    });

    new Setting(contentEl)
      .addButton((button) =>
        button
          .setButtonText(this.host.t("btnTranslate"))
          .setCta()
          .onClick(async () => {
            this.close();
            await this.host.translate(this.source, this.file, {
              mode,
              targetLanguage,
              translateFileName,
              addBacklink,
            });
          })
      )
      .addButton((button) =>
        button.setButtonText(this.host.t("btnCancel")).onClick(() => this.close())
      );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
