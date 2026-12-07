import type { App } from "obsidian";
import { CustomModal } from "../ui/CustomModal";
import { tRaw } from "../i18n";
import type { AiChatSession } from "./aiChatStorage";

export interface ChatPickerResult {
  sessionId?: string;
  /** True when the user asked for a fresh conversation. */
  newChat?: boolean;
}

/**
 * Chat history picker: searchable list of stored conversations.
 * Returns the chosen session via `onPick`.
 */
export class ChatPickerModal extends CustomModal {
  private sessions: AiChatSession[];
  private activeId: string | null;
  private onPick: (result: ChatPickerResult) => void;
  private onDelete: (id: string) => void;
  private query = "";
  private listEl: HTMLElement | null = null;
  private searchEl: HTMLInputElement | null = null;

  constructor(
    app: App,
    sessions: AiChatSession[],
    activeId: string | null,
    onPick: (result: ChatPickerResult) => void,
    onDelete: (id: string) => void,
  ) {
    super(app);
    this.sessions = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
    this.activeId = activeId;
    this.onPick = onPick;
    this.onDelete = onDelete;
  }

  onOpen(): void {
    this.contentEl.addClass("ai-chat-picker");
    this.contentEl.createEl("h2", {
      cls: "ai-chat-picker-title",
      text: tRaw("ai.askQa.sessions"),
    });

    const searchWrap = this.contentEl.createDiv({ cls: "ai-chat-picker-search" });
    this.searchEl = searchWrap.createEl("input", {
      cls: "ai-chat-picker-input",
      attr: {
        type: "search",
        placeholder: tRaw("ai.askQa.sessionSearch"),
        spellcheck: "false",
      },
    });
    this.searchEl.addEventListener("input", () => {
      this.query = this.searchEl?.value || "";
      this.renderList();
    });

    this.listEl = this.contentEl.createDiv({ cls: "ai-chat-picker-list" });
    this.renderList();

    const foot = this.contentEl.createDiv({ cls: "ai-chat-picker-foot" });
    const newBtn = foot.createEl("button", {
      cls: "ai-sch-btn ai-sch-btn-primary ai-chat-picker-new",
      text: tRaw("ai.askQa.newChat"),
      attr: { type: "button" },
    });
    newBtn.addEventListener("click", () => {
      this.onPick({ newChat: true });
      this.close();
    });

    window.setTimeout(() => this.searchEl?.focus(), 30);
  }

  private relTime(ts: number): string {
    const diff = Date.now() - ts;
    const min = Math.floor(diff / 60000);
    if (min < 1) return tRaw("ai.askQa.timeNow");
    if (min < 60) return tRaw("ai.askQa.timeMin", { count: String(min) });
    const hours = Math.floor(min / 60);
    if (hours < 24) return tRaw("ai.askQa.timeHour", { count: String(hours) });
    const days = Math.floor(hours / 24);
    if (days === 1) return tRaw("ai.askQa.timeYesterday");
    if (days < 7) return tRaw("ai.askQa.timeDay", { count: String(days) });
    return new Date(ts).toLocaleDateString();
  }

  private preview(s: AiChatSession): string {
    const last = [...s.messages].reverse().find((m) => m.text.trim());
    return last ? last.text.replace(/\s+/g, " ").slice(0, 80) : "";
  }

  private renderList(): void {
    const el = this.listEl;
    if (!el) return;
    el.empty();
    const q = this.query.trim().toLowerCase();
    const rows = this.sessions.filter((s) => {
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.messages.some((m) => m.text.toLowerCase().includes(q))
      );
    });

    if (rows.length === 0) {
      el.createDiv({
        cls: "ai-chat-picker-empty",
        text: this.sessions.length
          ? tRaw("ai.askQa.sessionSearchEmpty")
          : tRaw("ai.askQa.sessionSearchNone"),
      });
      return;
    }

    for (const s of rows) {
      const active = s.id === this.activeId;
      const row = el.createDiv({
        cls: `ai-chat-picker-item${active ? " is-active" : ""}`,
      });
      const main = row.createDiv({ cls: "ai-chat-picker-item-main" });
      main.createDiv({ cls: "ai-chat-picker-item-title", text: s.title });
      const preview = this.preview(s);
      if (preview) {
        main.createDiv({ cls: "ai-chat-picker-item-preview", text: preview });
      }
      main.createDiv({
        cls: "ai-chat-picker-item-meta",
        text: `${this.relTime(s.updatedAt)} · ${s.messages.length}`,
      });
      row.addEventListener("click", () => {
        this.onPick({ sessionId: s.id });
        this.close();
      });

      const del = row.createEl("button", {
        cls: "ai-chat-picker-item-del",
        text: "✕",
        attr: {
          type: "button",
          title: tRaw("ai.askQa.sessionDelete"),
          "aria-label": tRaw("ai.askQa.sessionDelete"),
        },
      });
      del.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.sessions = this.sessions.filter((x) => x.id !== s.id);
        this.onDelete(s.id);
        this.renderList();
      });
    }
  }
}

/** Open the picker and run one callback on choice. */
export function openChatPicker(
  app: App,
  sessions: AiChatSession[],
  activeId: string | null,
  onPick: (result: ChatPickerResult) => void,
  onDelete: (id: string) => void,
): void {
  new ChatPickerModal(app, sessions, activeId, onPick, onDelete).open();
}
