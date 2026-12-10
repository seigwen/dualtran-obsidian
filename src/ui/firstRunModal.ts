import { App, Modal, Setting } from "obsidian";

export interface FirstRunHost {
  app: App;
  t: (key: string, subs?: Record<string, string | number>) => string;
  choose: (targetLanguage: string) => Promise<void>;
  later: () => Promise<void>;
}

/** One-time prompt for Chinese users whose target language is still the default "en". */
export class FirstRunModal extends Modal {
  constructor(private host: FirstRunHost) {
    super(host.app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: this.host.t("firstRunTitle") });
    contentEl.createEl("p", { text: this.host.t("firstRunBody") });

    new Setting(contentEl)
      .addButton((button) =>
        button
          .setButtonText(this.host.t("firstRunYes"))
          .setCta()
          .onClick(async () => {
            this.close();
            await this.host.choose("zh-CN");
          })
      )
      .addButton((button) =>
        button.setButtonText(this.host.t("firstRunNo")).onClick(async () => {
          this.close();
          await this.host.choose("en");
        })
      );

    const later = contentEl.createEl("button", {
      cls: "dualtran-first-run-later",
      text: this.host.t("firstRunLater"),
    });
    later.addEventListener("click", () => {
      this.close();
      void this.host.later();
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
