import { App, Modal, Setting } from "obsidian";
import { REVIEW_STORE_URL } from "../review";

export interface ReviewModalHost {
  app: App;
  t: (key: string, subs?: Record<string, string | number>) => string;
  prompted: () => Promise<void>;
  dontAsk: () => Promise<void>;
  closed: () => void;
}

/** One soft review ask; all state stays in the local data.json. */
export class ReviewPromptModal extends Modal {
  private dontAsk = false;

  constructor(private host: ReviewModalHost) {
    super(host.app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: this.host.t("reviewTitle") });
    contentEl.createEl("p", { text: this.host.t("reviewBody") });

    new Setting(contentEl).addToggle((toggle) =>
      toggle.setValue(false).onChange((value) => {
        this.dontAsk = value;
      })
    ).setName(this.host.t("reviewDontAsk"));

    new Setting(contentEl)
      .addButton((button) =>
        button
          .setButtonText(this.host.t("reviewGo"))
          .setCta()
          .onClick(async () => {
            window.open(REVIEW_STORE_URL, "_blank");
            await this.host.prompted();
            if (this.dontAsk) await this.host.dontAsk();
            this.close();
          })
      )
      .addButton((button) =>
        button.setButtonText(this.host.t("reviewLater")).onClick(async () => {
          await this.host.prompted();
          if (this.dontAsk) await this.host.dontAsk();
          this.close();
        })
      );
  }

  onClose(): void {
    this.host.closed();
    this.contentEl.empty();
  }
}
