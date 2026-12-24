import type { App } from "obsidian";
import { CustomModal } from "../ui/CustomModal";
import { tRaw } from "../i18n";

export interface ChatInfoModeState {
  webSearchOn: boolean;
  vaultRetrieveOn: boolean;
  thinkingOn: boolean;
  planNoteEditsOn: boolean;
  analystModeOn: boolean;
  voiceOn: boolean;
}

export interface ChatBriefingItem {
  id: string;
  icon: string;
  title: string;
  desc: string;
}

export interface ChatInfoModalOptions {
  modes: ChatInfoModeState;
}

/** Localized plain-language capability items displayed inside ChatInfoModal. */
export function getChatBriefingItems(): ChatBriefingItem[] {
  return [
    {
      id: "web",
      icon: "🔍",
      title: tRaw("ai.askQa.infoCap1Title"),
      desc: tRaw("ai.askQa.infoCap1Desc"),
    },
    {
      id: "analysis",
      icon: "🔬",
      title: tRaw("ai.askQa.infoCap2Title"),
      desc: tRaw("ai.askQa.infoCap2Desc"),
    },
    {
      id: "notes",
      icon: "📝",
      title: tRaw("ai.askQa.infoCap3Title"),
      desc: tRaw("ai.askQa.infoCap3Desc"),
    },
    {
      id: "tasks",
      icon: "✅",
      title: tRaw("ai.askQa.infoCap4Title"),
      desc: tRaw("ai.askQa.infoCap4Desc"),
    },
    {
      id: "plan",
      icon: "📋",
      title: tRaw("ai.askQa.infoCap5Title"),
      desc: tRaw("ai.askQa.infoCap5Desc"),
    },
    {
      id: "context",
      icon: "💬",
      title: tRaw("ai.askQa.infoCap6Title"),
      desc: tRaw("ai.askQa.infoCap6Desc"),
    },
    {
      id: "voice",
      icon: "🎤",
      title: tRaw("ai.askQa.infoCap7Title"),
      desc: tRaw("ai.askQa.infoCap7Desc"),
    },
  ];
}

/**
 * Compact briefing modal opened from the header `ℹ` button:
 * shows active modes and a plain-language overview of what the AI chat can do.
 */
export class ChatInfoModal extends CustomModal {
  private opts: ChatInfoModalOptions;

  constructor(app: App, opts: ChatInfoModalOptions) {
    super(app);
    this.opts = opts;
  }

  onOpen(): void {
    this.containerEl.addClass("ai-info-modal-wrap");
    this.contentEl.addClass("ai-info-modal");

    // Header
    const head = this.contentEl.createDiv({ cls: "ai-info-head" });
    const titleEl = head.createEl("h2", {
      cls: "ai-info-title",
      text: `✨ ${tRaw("ai.askQa.infoTitle")}`,
    });
    titleEl.id = "ai-info-modal-title";
    this.contentEl.createDiv({
      cls: "ai-info-subtitle",
      text: tRaw("ai.askQa.infoSubtitle"),
    });

    // Active modes indicator strip
    const modes = this.opts.modes;
    const modesRow = this.contentEl.createDiv({ cls: "ai-info-modes" });
    const modeChips: Array<{ icon: string; label: string; on: boolean }> = [
      { icon: "🌐", label: tRaw("ai.askQa.infoModeWeb"), on: modes.webSearchOn },
      { icon: "📚", label: tRaw("ai.askQa.infoModeVault"), on: modes.vaultRetrieveOn },
      { icon: "💡", label: tRaw("ai.askQa.infoModeThinking"), on: modes.thinkingOn },
      { icon: "📋", label: tRaw("ai.askQa.planModeBtn"), on: modes.planNoteEditsOn },
      { icon: "🔬", label: tRaw("ai.askQa.analystModeBtn"), on: modes.analystModeOn },
      { icon: "🎤", label: tRaw("ai.askQa.infoModeVoice"), on: modes.voiceOn },
    ];
    for (const chip of modeChips) {
      const el = modesRow.createSpan({
        cls: `ai-info-mode-chip${chip.on ? " is-on" : ""}`,
        attr: { "data-mode-on": chip.on ? "true" : "false" },
      });
      el.createSpan({ cls: "ai-info-mode-icon", text: chip.icon });
      el.createSpan({ cls: "ai-info-mode-label", text: chip.label });
      el.createSpan({
        cls: "ai-info-mode-state",
        text: chip.on ? tRaw("ai.askQa.infoModeOn") : tRaw("ai.askQa.infoModeOff"),
      });
    }

    // Plain-language capabilities list
    const list = this.contentEl.createDiv({ cls: "ai-info-list" });
    const items = getChatBriefingItems();
    for (const item of items) {
      const card = list.createDiv({
        cls: "ai-info-item",
        attr: { "data-cap-id": item.id },
      });
      const iconEl = card.createDiv({ cls: "ai-info-item-icon", text: item.icon });
      iconEl.setAttribute("aria-hidden", "true");
      const bodyEl = card.createDiv({ cls: "ai-info-item-body" });
      bodyEl.createDiv({ cls: "ai-info-item-title", text: item.title });
      bodyEl.createDiv({ cls: "ai-info-item-desc", text: item.desc });
    }
  }
}

export function openChatInfoModal(app: App, opts: ChatInfoModalOptions): ChatInfoModal {
  const modal = new ChatInfoModal(app, opts);
  modal.open();
  return modal;
}
