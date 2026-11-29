import type { App, TFile } from "obsidian";
import {
  MarkdownView,
  Menu,
  Notice,
  TFile as TFileClass,
  TFolder as TFolderClass,
  normalizePath,
} from "obsidian";
import { get } from "svelte/store";
import { tRaw } from "../i18n";
import { settings } from "../ui/stores";
import { resolveModel } from "./OllamaService";
import {
  resolveAiConnection,
  streamAiChat,
  type AiChatMessage,
  type AiTokenUsage,
  type AiToolCall,
} from "./aiProvider";
import { CHAT_TOOLS, executeChatTool } from "./aiChatTools";
import {
  analyzeModelInternetSupport,
  buildSearchPlanPrompt,
  buildSearchQuery,
  formatSearchContext,
  parseSearchPlan,
  SEARCH_PLAN_SYSTEM,
  searchWeb,
  type SearchPlan,
  type WebSearchResult,
} from "./webSearch";
import { errorMessage } from "../utils/sanitize";
import { renderInline, renderMarkdown } from "../ui/markdown";
import { showTypingDots, showModelCaption } from "../ui/typingDots";
import {
  saveAiChatSnapshot,
  resolveSnapshotFiles,
  type AiChatSnapshot,
  type ChatMsg,
} from "./aiChatStorage";

const MAX_CONTEXT_CHARS = 14000;
const MAX_FILES = 12;
const MAX_MSG_CHARS = 6000;
const MAX_SELECTION_CHARS = 4000;
/** Cap on model→tool→model round-trips per user message (runaway guard). */
const MAX_TOOL_ROUNDS = 3;

export type ChatStyle = "open" | "brainstorm" | "advisor";

/** Base system prompts per chat style. User tone / about / name are appended on top. */
const CHAT_STYLE_SYSTEM: Record<ChatStyle, string> = {
  open: "You are a helpful AI assistant inside an Obsidian plugin. Stay grounded in the provided note context when it is present. Reply in the user's language. Use light markdown (short paragraphs, bullets, **bold**). Be concise and practical — this is a live conversation, not a report.",
  brainstorm:
    "You are a collaborative brainstorming partner inside an Obsidian plugin. Stay grounded in the provided note context when it is present. Think out loud with the user: ask clarifying questions when useful, offer alternatives, challenge assumptions. Reply in the user's language. Use light markdown (short paragraphs, bullets, **bold**). Be concise but substantive — this is a live conversation, not a report.",
  advisor:
    "You are a decision advisor inside an Obsidian plugin. The user often asks whether to take an action. Stay grounded in the provided note context when it is present. Lead with a clear recommendation (yes / no / depends), then the main pros, cons and risks. Ask at most one clarifying question, and only when the answer truly depends on it. Reply in the user's language. Use light markdown (short paragraphs, bullets, **bold**). Be concise and decisive — this is a live conversation, not a report.",
};

function resolveChatStyle(raw: string | undefined): ChatStyle {
  return raw === "brainstorm" || raw === "advisor" ? raw : "open";
}

const STYLE_LABEL_KEY: Record<ChatStyle, string> = {
  open: "ai.askQa.styleOpen",
  brainstorm: "ai.askQa.styleBrainstorm",
  advisor: "ai.askQa.styleAdvisor",
};

const STYLE_HINT_KEY: Record<ChatStyle, string> = {
  open: "ai.askQa.styleOpenHint",
  brainstorm: "ai.askQa.styleBrainstormHint",
  advisor: "ai.askQa.styleAdvisorHint",
};

/** Persist chat style via the plugin when available; always update the store. */
/** Persist a chat option via the plugin when available; always update the store. */
function writeChatOption(app: App, changes: Record<string, unknown>): void {
  type PluginHost = {
    plugins?: {
      getPlugin?: (id: string) => {
        writeOptions?: (changes: Record<string, unknown>) => Promise<void>;
      } | null;
    };
  };
  const plugin = (app as unknown as PluginHost).plugins?.getPlugin?.("worklife-calendar");
  void plugin?.writeOptions?.(changes);
}

function persistChatStyle(app: App, style: ChatStyle): void {
  settings.update((s) => ({ ...s, aiChatStyle: style }));
  type PluginHost = {
    plugins?: {
      getPlugin?: (id: string) => {
        writeOptions?: (changes: Record<string, unknown>) => Promise<void>;
      } | null;
    };
  };
  const plugin = (app as unknown as PluginHost).plugins?.getPlugin?.("worklife-calendar");
  void plugin?.writeOptions?.({ aiChatStyle: style });
}

/** Extra context attached to the conversation (editor selection etc.). */
export interface AskSelection {
  text: string;
  label?: string;
}

/** Collect markdown files from a folder (capped). */
export function collectAskFiles(root: TFolderClass, depth = 0, maxDepth = 2): TFile[] {
  const out: TFile[] = [];
  if (depth > maxDepth) return out;
  for (const child of root.children) {
    if (child instanceof TFileClass && child.extension === "md") {
      out.push(child);
    } else if (child instanceof TFolderClass) {
      out.push(...collectAskFiles(child, depth + 1, maxDepth));
    }
    if (out.length >= MAX_FILES) break;
  }
  return out.slice(0, MAX_FILES);
}

export { MAX_FILES };

/**
 * Live chat UI for brainstorming in the context of notes.
 * Hosted in a detached workspace window (not a modal).
 */
export class AiAskChat {
  private app: App;
  private root: HTMLElement;
  private files: TFile[];
  private contextLabel: string;
  private contextCache: string | null = null;
  /** Paths of notes the user pinned — these survive note switches. */
  private pinnedPaths = new Set<string>();
  /** Keeps the hosting view's pending context in sync when the chip is cleared. */
  onContextChange?: (files: TFile[], label: string) => void;
  private messages: ChatMsg[] = [];
  private isRunning = false;
  private abort: AbortController | null = null;

  /** Display names from settings — user name replaces «Вы», aiName replaces «ИИ». */
  private userLabel: string;
  private aiLabel: string;

  /** Editor selection attached as a removable context chip. */
  private selection: AskSelection | null = null;

  private messagesEl: HTMLElement | null = null;
  private inputEl: HTMLTextAreaElement | null = null;
  private sendBtn: HTMLButtonElement | null = null;
  private stopBtn: HTMLButtonElement | null = null;
  private statusEl: HTMLElement | null = null;
  private streamBodyEl: HTMLElement | null = null;
  private contextChipEl: HTMLElement | null = null;
  private modelCaptionEl: HTMLElement | null = null;
  private selectionChipEl: HTMLElement | null = null;
  private chipsRowEl: HTMLElement | null = null;
  private selectionToolbarEl: HTMLElement | null = null;
  /** Document-level listeners from bindSelectionToolbar (removed in destroy). */
  private selToolbarCleanup: (() => void) | null = null;
  private styleRowEl: HTMLElement | null = null;
  private barTogglesEl: HTMLElement | null = null;
  private tokenTotalEl: HTMLElement | null = null;
  private chatStyle: ChatStyle;
  private webSearchOn: boolean;
  private thinkingOn: boolean;
  private lastWebSources: Array<{ title: string; url: string; snippet: string }> = [];
  /** Why the last turn has (no) web context — drives the system-prompt wording. */
  private lastWebOutcome: "off" | "skipped" | "empty" | "ok" = "off";

  constructor(
    app: App,
    root: HTMLElement,
    files?: TFile[],
    label?: string,
    restored?: AiChatSnapshot | null,
  ) {
    this.app = app;
    this.root = root;
    if (restored) {
      const resolved = resolveSnapshotFiles(app, restored);
      this.files = resolved.files;
      this.pinnedPaths = resolved.pinnedPaths;
      this.contextLabel = restored.contextLabel || labelForFiles(this.files);
      this.messages = restored.messages;
    } else {
      this.files = files ? files.slice(0, MAX_FILES) : resolveActiveFiles(app);
      this.contextLabel = label || labelForFiles(this.files);
    }
    const opts = get(settings) as {
      userName?: string;
      aiName?: string;
      aiChatStyle?: ChatStyle;
      aiWebSearchEnabled?: boolean;
      aiChatThinking?: boolean;
    };
    this.userLabel = (opts.userName || "").trim() || tRaw("ai.askQa.you");
    this.aiLabel = (opts.aiName || "").trim() || tRaw("ai.askQa.ai");
    this.chatStyle = resolveChatStyle(opts.aiChatStyle);
    this.webSearchOn = opts.aiWebSearchEnabled === true;
    this.thinkingOn = opts.aiChatThinking === true;
  }

  /** Current note context — lets the hosting view stay in sync after a restore. */
  getContextState(): { files: TFile[]; label: string } {
    return { files: this.files, label: this.contextLabel };
  }

  /** Snapshot the chat to the vault so it survives Obsidian restarts. */
  private persistState(): void {
    void saveAiChatSnapshot(this.app, {
      files: this.files.map((f) => f.path),
      pinnedPaths: [...this.pinnedPaths],
      contextLabel: this.contextLabel,
      messages: this.messages,
    });
  }

  mount(): void {
    this.root.empty();
    this.root.addClass("ai-ask-modal", "ai-ask-window");

    const head = this.root.createDiv({ cls: "ai-ask-head" });
    const icon = head.createDiv({ cls: "ai-sch-head-icon" });
    icon.createSpan({ text: "💬" });
    const headText = head.createDiv({ cls: "ai-sch-head-text" });
    headText.createEl("h2", { text: tRaw("ai.askQa.title"), cls: "ai-sch-title" });
    const ctx = headText.createDiv({ cls: "ai-ask-context" });
    this.contextChipEl = ctx;
    this.renderContextChip();

    // Style switcher on the same row as «Чат с ИИ»
    this.styleRowEl = head.createDiv({ cls: "ai-ask-styles ai-ask-styles--head" });
    this.renderStylePicker();

    this.messagesEl = this.root.createDiv({ cls: "ai-ask-messages" });
    // Restored history must render on open — renderMessages() falls back to the
    // empty state when there is none.
    this.renderMessages();
    this.bindSelectionToolbar();
    // Model caption ABOVE the messages field (outside of it) — always visible
    this.modelCaptionEl = this.root.createDiv({ cls: "ai-model-caption-slot" });
    this.messagesEl.before(this.modelCaptionEl);
    this.refreshModelCaption();

    this.statusEl = this.root.createDiv({ cls: "ai-sch-status ai-ask-status" });
    this.statusEl.createSpan({ cls: "ai-sch-spinner", attr: { "aria-hidden": "true" } });
    this.statusEl.createSpan({ cls: "ai-sch-status-text", text: "" });

    const bar = this.root.createDiv({ cls: "ai-ask-bar" });
    // Chat-level actions only — per-message actions live on each bubble
    const newChatBtn = bar.createEl("button", {
      cls: "ai-sch-btn ai-sch-btn-ghost ai-ask-bar-btn",
      text: tRaw("ai.askQa.newChat"),
      attr: { type: "button" },
    });
    newChatBtn.addEventListener("click", () => this.newChat());

    const copyChatBtn = bar.createEl("button", {
      cls: "ai-sch-btn ai-sch-btn-ghost ai-ask-bar-btn",
      text: tRaw("ai.askQa.copyChat"),
      attr: { type: "button" },
    });
    copyChatBtn.addEventListener("click", () => void this.copyChat());

    const saveChatBtn = bar.createEl("button", {
      cls: "ai-sch-btn ai-sch-btn-accent ai-ask-bar-btn",
      text: tRaw("ai.askQa.saveChat"),
      attr: { type: "button" },
    });
    saveChatBtn.addEventListener("click", () => void this.saveChatNote());

    // Web toggle lives next to Copy/Save at the bottom
    this.barTogglesEl = bar.createDiv({ cls: "ai-ask-websearch ai-ask-websearch--bar" });
    this.renderBarToggles();

    // Running session total of spent tokens (sum over the conversation)
    this.tokenTotalEl = bar.createDiv({ cls: "ai-ask-tokens" });
    this.renderTokenCounter();

    const composer = this.root.createDiv({ cls: "ai-ask-composer" });

    // Context chips row: note context + removable editor selection
    this.chipsRowEl = composer.createDiv({ cls: "ai-ask-chips" });
    this.renderChips();

    this.inputEl = composer.createEl("textarea", {
      cls: "ai-ask-input",
      attr: {
        rows: "2",
        placeholder: tRaw("ai.askQa.placeholder"),
        spellcheck: "false",
      },
    });
    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void this.send();
      }
    });

    this.stopBtn = composer.createEl("button", {
      cls: "ai-sch-btn ai-ask-send",
      text: tRaw("schedule.aiStop"),
      attr: { type: "button", disabled: "true" },
    });
    this.stopBtn.addEventListener("click", () => this.abort?.abort());

    this.sendBtn = composer.createEl("button", {
      cls: "ai-sch-btn ai-sch-btn-primary ai-ask-send",
      text: tRaw("ai.askQa.send"),
      attr: { type: "button" },
    });
    this.sendBtn.addEventListener("click", () => void this.send());

    window.setTimeout(() => this.inputEl?.focus(), 50);
  }

  destroy(): void {
    this.abort?.abort();
    this.abort = null;
    this.isRunning = false;
    this.root.removeClass("scanning", "generating");
    this.selToolbarCleanup?.();
    this.selToolbarCleanup = null;
    this.selectionToolbarEl?.remove();
    this.selectionToolbarEl = null;
    this.messagesEl = null;
    this.inputEl = null;
    this.sendBtn = null;
    this.stopBtn = null;
    this.statusEl = null;
    this.streamBodyEl = null;
    this.contextChipEl = null;
    this.styleRowEl = null;
    this.barTogglesEl = null;
    this.tokenTotalEl = null;
    this.modelCaptionEl = null;
    this.root.empty();
  }

  /**
   * Swap the note context (e.g. re-open from another note). Keeps the
   * conversation and the pinned notes — only the unpinned entries are replaced.
   */
  setContext(files?: TFile[], label?: string): void {
    const incoming = files ? files.slice(0, MAX_FILES) : resolveActiveFiles(this.app);
    this.files = mergeContextFiles(this.files, this.pinnedPaths, incoming);
    this.contextLabel = label || labelForFiles(this.files);
    this.contextCache = null;
    this.renderContextChip();
    this.onContextChange?.(this.files, this.contextLabel);
    this.renderChips();
    this.persistState();
  }

  /** Drop the whole note context — pinned included (chat keeps the conversation). */
  private clearContext(): void {
    this.files = [];
    this.pinnedPaths.clear();
    this.contextLabel = "";
    this.contextCache = null;
    this.renderContextChip();
    this.onContextChange?.(this.files, this.contextLabel);
    this.renderChips();
    this.persistState();
  }

  /** Drop one note from the context (chip ✕), pinned or not. */
  private removeFile(file: TFile): void {
    this.pinnedPaths.delete(file.path);
    this.files = this.files.filter((f) => f.path !== file.path);
    this.contextLabel = labelForFiles(this.files);
    this.contextCache = null;
    this.renderContextChip();
    this.onContextChange?.(this.files, this.contextLabel);
    this.renderChips();
    this.persistState();
  }

  /** Pin/unpin one context note: pinned notes survive `setContext` swaps. */
  private togglePin(file: TFile): void {
    if (this.pinnedPaths.has(file.path)) this.pinnedPaths.delete(file.path);
    else this.pinnedPaths.add(file.path);
    this.renderContextChip();
    this.persistState();
  }

  private renderContextChip(): void {
    const chip = this.contextChipEl;
    if (!chip) return;
    chip.empty();
    if (this.files.length === 0) {
      chip.createDiv({ cls: "ai-ask-context-chip", text: this.contextChipText() });
      return;
    }
    for (const file of this.files) {
      const pinned = this.pinnedPaths.has(file.path);
      const item = chip.createDiv({ cls: `ai-ask-context-chip${pinned ? " is-pinned" : ""}` });
      const pinLabel = pinned ? tRaw("ai.askQa.ctxUnpin") : tRaw("ai.askQa.ctxPin");
      const pin = item.createEl("button", {
        cls: `ai-ask-chip-pin${pinned ? " is-active" : ""}`,
        text: "\u{1F4CC}",
        attr: {
          type: "button",
          "aria-pressed": pinned ? "true" : "false",
          "aria-label": pinLabel,
          title: pinLabel,
        },
      });
      pin.addEventListener("click", () => this.togglePin(file));
      item.createSpan({ text: file.basename });
      const x = item.createEl("button", {
        cls: "ai-ask-chip-x",
        text: "\u2715",
        attr: {
          type: "button",
          "aria-label": tRaw("ai.askQa.ctxRemove"),
          title: tRaw("ai.askQa.ctxRemove"),
        },
      });
      x.addEventListener("click", () => this.removeFile(file));
    }
    const clear = chip.createEl("button", {
      cls: "ai-ask-chip-x ai-ask-chip-clear",
      text: "\u2715",
      attr: {
        type: "button",
        "aria-label": tRaw("ai.askQa.ctxClearAll"),
        title: tRaw("ai.askQa.ctxClearAll"),
      },
    });
    clear.addEventListener("click", () => this.clearContext());
  }

  /** Public send with an explicit message (used by editor context menu). */
  sendText(text: string): void {
    if (this.inputEl) this.inputEl.value = text;
    void this.send();
  }

  /** Reset the conversation (keeps note context, style and toggles). */
  private newChat(): void {
    this.abort?.abort();
    this.abort = null;
    this.isRunning = false;
    this.messages = [];
    this.lastWebSources = [];
    this.lastWebOutcome = "off";
    this.streamBodyEl = null;
    this.root.removeClass("scanning", "generating");
    if (this.sendBtn) this.sendBtn.disabled = false;
    if (this.stopBtn) this.stopBtn.disabled = true;
    this.setStatus("");
    this.renderMessages();
    this.renderTokenCounter();
    this.persistState();
    this.inputEl?.focus();
  }

  private contextChipText(): string {
    return this.files.length
      ? tRaw("ai.askQa.ctxLabel", {
          count: String(this.files.length),
          label: this.contextLabel,
        })
      : tRaw("ai.askQa.ctxNone");
  }

  /** Attach / replace the editor selection chip (from the text editor context menu). */
  setSelection(sel: AskSelection | null): void {
    this.selection = sel
      ? { text: sel.text.slice(0, MAX_SELECTION_CHARS), label: sel.label }
      : null;
    this.renderChips();
    if (sel) this.inputEl?.focus();
  }

  /** Prefill the composer (e.g. «Объясни:» after opening from the editor). */
  prefill(text: string): void {
    if (!this.inputEl) return;
    this.inputEl.value = text;
    this.inputEl.focus();
  }

  private renderChips(): void {
    const row = this.chipsRowEl;
    if (!row) return;
    row.empty();

    // Only the selection chip lives here — note context is already in the header
    if (this.selection) {
      const chip = row.createDiv({ cls: "ai-ask-chip ai-ask-chip--sel" });
      chip.createSpan({ text: "✂️", cls: "ai-ask-chip-icon" });
      const preview =
        this.selection.text.length > 60
          ? `${this.selection.text.slice(0, 60)}…`
          : this.selection.text;
      chip.createSpan({
        text: this.selection.label
          ? `${this.selection.label}: ${preview}`
          : preview,
        cls: "ai-ask-chip-text",
      });
      const x = chip.createEl("button", {
        cls: "ai-ask-chip-x",
        text: "×",
        attr: { type: "button", "aria-label": tRaw("ai.askQa.selRemove") },
      });
      x.addEventListener("click", () => this.setSelection(null));
    }

    row.toggleClass("is-empty", row.childElementCount === 0);
  }

  private setStatus(text: string, kind: "idle" | "busy" | "error" = "idle"): void {
    if (!this.statusEl) return;
    this.statusEl.classList.remove("busy", "error", "ok");
    if (kind === "busy") this.statusEl.classList.add("busy");
    if (kind === "error") this.statusEl.classList.add("error");
    const label = this.statusEl.querySelector(".ai-sch-status-text");
    if (label) label.textContent = text;
  }

  private renderEmptyChat(): void {
    const el = this.messagesEl;
    if (!el) return;
    el.empty();
    const empty = el.createDiv({ cls: "ai-sch-empty ai-ask-empty" });
    empty.createDiv({ cls: "ai-sch-empty-icon", text: "💬" });
    empty.createDiv({ cls: "ai-sch-empty-title", text: tRaw("ai.askQa.emptyTitle") });
    empty.createDiv({ cls: "ai-sch-empty-hint", text: tRaw("ai.askQa.emptyHint") });
    empty.createDiv({ cls: "ai-sch-empty-hint", text: tRaw("ai.askQa.stylePickHint") });
  }

  /** Style segmented control with tooltips (compact, lives in the header). */
  private renderStylePicker(): void {
    const row = this.styleRowEl;
    if (!row) return;
    row.empty();

    const tabs = row.createDiv({ cls: "ai-ask-styles-tabs", attr: { role: "tablist" } });
    const styles: ChatStyle[] = ["open", "brainstorm", "advisor"];
    for (const id of styles) {
      const hint = tRaw(STYLE_HINT_KEY[id]);
      const btn = tabs.createEl("button", {
        cls: `ai-ask-style-btn${this.chatStyle === id ? " is-active" : ""}`,
        text: tRaw(STYLE_LABEL_KEY[id]),
        attr: {
          type: "button",
          role: "tab",
          "aria-selected": this.chatStyle === id ? "true" : "false",
          title: hint,
        },
      });
      btn.addEventListener("click", () => {
        if (this.chatStyle === id) return;
        this.chatStyle = id;
        persistChatStyle(this.app, id);
        this.renderStylePicker();
      });
    }
  }

  /** Keep the model name visible even when the model is idle. */
  private refreshModelCaption(): void {
    if (!this.modelCaptionEl) return;
    const opts = get(settings) as {
      ollamaModel?: string;
      ollamaModelMode?: "single" | "dual";
      ollamaModelExtract?: string;
    };
    showModelCaption(this.modelCaptionEl, resolveModel("reason", opts));
  }

  /** Web search toggle (compact, in the bottom bar) + model internet capability. */
  /** Chat bar toggles (web search + thinking), icon-only, side by side. */
  private renderBarToggles(): void {
    const row = this.barTogglesEl;
    if (!row) return;
    row.empty();

    const opts = get(settings) as { ollamaUrl?: string; ollamaModel?: string };
    const intel = analyzeModelInternetSupport(opts);
    const hint = `${tRaw("ai.askQa.webSearchHint")}\n${intel.reason}`;

    const webBtn = row.createEl("button", {
      cls: `ai-sch-btn ai-ask-bar-btn ai-ask-websearch-btn${this.webSearchOn ? " is-active" : ""}`,
      text: "\u{1F310}",
      attr: {
        type: "button",
        title: hint,
        "aria-pressed": this.webSearchOn ? "true" : "false",
      },
    });
    webBtn.addEventListener("click", () => {
      this.webSearchOn = !this.webSearchOn;
      settings.update((s) => ({ ...s, aiWebSearchEnabled: this.webSearchOn }));
      writeChatOption(this.app, { aiWebSearchEnabled: this.webSearchOn });
      this.renderBarToggles();
    });

    const thinkBtn = row.createEl("button", {
      cls: `ai-sch-btn ai-ask-bar-btn ai-ask-websearch-btn${this.thinkingOn ? " is-active" : ""}`,
      text: "\u{1F4A1}",
      attr: {
        type: "button",
        title: tRaw("settings.ai.chatThinkingDesc"),
        "aria-pressed": this.thinkingOn ? "true" : "false",
      },
    });
    thinkBtn.addEventListener("click", () => {
      this.thinkingOn = !this.thinkingOn;
      settings.update((s) => ({ ...s, aiChatThinking: this.thinkingOn }));
      writeChatOption(this.app, { aiChatThinking: this.thinkingOn });
      this.renderBarToggles();
    });
  }

  /** Session total of tokens spent in this conversation (summed over messages). */
  private renderTokenCounter(): void {
    const el = this.tokenTotalEl;
    if (!el) return;
    let prompt = 0;
    let completion = 0;
    let total = 0;
    for (const m of this.messages) {
      if (!m.usage) continue;
      prompt += m.usage.promptTokens;
      completion += m.usage.completionTokens;
      total += m.usage.totalTokens;
    }
    el.empty();
    if (total <= 0) {
      el.createSpan({
        cls: "ai-ask-tokens-text is-empty",
        text: "🪙 —",
        attr: { title: tRaw("ai.askQa.tokensNone") },
      });
      return;
    }
    el.createSpan({
      cls: "ai-ask-tokens-text",
      text: `🪙 ${total}`,
      attr: {
        title: tRaw("ai.askQa.tokensSplit", {
          prompt: String(prompt),
          completion: String(completion),
        }),
      },
    });
  }

  /**
   * Optionally fetch web results and prepend them to the user payload.
   * The model itself decides whether to search and what to look up
   * (planner call) — the user never types a search query. Skipped when the
   * toggle is off. Failures degrade to no context; set lastWebOutcome so the
   * system prompt can phrase the web-access note correctly.
   */
  private async gatherWebContext(
    text: string,
    signal?: AbortSignal,
    noteContext?: string,
    history?: string,
  ): Promise<string> {
    if (!this.webSearchOn) {
      this.lastWebOutcome = "off";
      return "";
    }

    this.setStatus(tRaw("ai.askQa.webPlanning"), "busy");
    let queries: string[] = [];
    try {
      const plan = await this.planWebQueries(text, noteContext, history, signal);
      if (plan && !plan.search) {
        // Model decided a live lookup would not help — skip silently
        this.lastWebOutcome = "skipped";
        this.setStatus("");
        return "";
      }
      queries = plan?.queries ?? [];
    } catch (e) {
      if ((e as Error)?.name === "AbortError" || signal?.aborted) throw e;
      queries = [];
    }

    if (queries.length === 0) {
      // Planner unavailable — heuristic keyword fallback
      const q = buildSearchQuery(text, noteContext, history);
      if (!q) {
        this.lastWebOutcome = "skipped";
        this.setStatus("");
        return "";
      }
      queries = [q];
    }

    this.setStatus(tRaw("ai.askQa.webSearching"), "busy");
    try {
      const results: WebSearchResult[] = [];
      const seen = new Set<string>();
      const errors: string[] = [];
      for (const q of queries.slice(0, 2)) {
        const resp = await searchWeb(q, 4, signal);
        if (!resp.ok || resp.results.length === 0) {
          if (resp.error) errors.push(resp.error);
          continue;
        }
        for (const r of resp.results) {
          if (seen.has(r.url)) continue;
          seen.add(r.url);
          results.push(r);
          if (results.length >= 6) break;
        }
        if (results.length >= 6) break;
      }
      if (results.length === 0) {
        this.lastWebSources = [];
        this.lastWebOutcome = "empty";
        this.setStatus(
          `${tRaw("ai.askQa.webSearchFailed")}${errors.length ? `: ${errors.join(" | ")}` : ""}`,
          "error",
        );
        return "";
      }
      this.lastWebSources = results;
      this.lastWebOutcome = "ok";
      this.setStatus(`${tRaw("ai.askQa.webSearch")}: ${results.length}`, "idle");
      return formatSearchContext(results, queries.slice(0, 2).join(" | "));
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      this.lastWebSources = [];
      this.lastWebOutcome = "empty";
      this.setStatus(`${tRaw("ai.askQa.webSearchFailed")}: ${errorMessage(e)}`, "error");
      return "";
    }
  }

  /** Small model call: decide whether to search and what to look up. */
  private async planWebQueries(
    text: string,
    noteContext?: string,
    history?: string,
    signal?: AbortSignal,
  ): Promise<SearchPlan | null> {
    const opts = get(settings) as {
      aiProvider?: "ollama" | "lmstudio" | "openai";
      ollamaUrl?: string;
      lmstudioUrl?: string;
      openaiUrl?: string;
      openaiApiKey?: string;
      ollamaModel?: string;
      ollamaModelExtract?: string;
      lmstudioModel?: string;
      lmstudioModelExtract?: string;
      openaiModel?: string;
      openaiModelExtract?: string;
      ollamaModelMode?: "single" | "dual";
    };
    const raw = await streamAiChat(
      resolveAiConnection(opts),
      resolveModel("extract", opts),
      [
        { role: "system", content: SEARCH_PLAN_SYSTEM },
        { role: "user", content: buildSearchPlanPrompt(text, noteContext, history) },
      ],
      { signal, temperature: 0, think: false },
    );
    return parseSearchPlan(raw);
  }

  private renderMessages(): void {
    const el = this.messagesEl;
    if (!el) return;
    this.streamBodyEl = null;
    // Model caption stays visible while idle — only refresh the name
    this.refreshModelCaption();
    if (this.messages.length === 0) {
      this.renderEmptyChat();
      return;
    }
    el.empty();
    for (const m of this.messages) {
      this.appendBubble(el, m.role, m.text, false, m.thinking, m.tools, m.usage);
    }
    el.scrollTop = el.scrollHeight;
  }

  private beginStream(): void {
    const el = this.messagesEl;
    if (!el) return;
    // Model label goes ABOVE the messages field, not inside the bubble
    this.refreshModelCaption();
    const row = el.createDiv({ cls: "ai-ask-msg ai-ask-msg--assistant" });
    const avatar = row.createDiv({ cls: "ai-ask-msg-avatar" });
    avatar.createSpan({ text: "✨" });
    const col = row.createDiv({ cls: "ai-ask-msg-col" });
    col.createDiv({ cls: "ai-ask-msg-who", text: this.aiLabel });
    this.streamBodyEl = col.createDiv({ cls: "ai-ask-msg-body is-streaming" });
    // Animation only — no partial word fragments while generating
    showTypingDots(this.streamBodyEl);
    el.scrollTop = el.scrollHeight;
  }

  /** Collapsible reasoning block shown above an answer. Click the head to fold. */
  private createThinkingBlock(host: HTMLElement, text: string, collapsed: boolean): HTMLElement {
    const block = host.createDiv({
      cls: `ai-ask-thinking${collapsed ? " is-collapsed" : ""}`,
    });
    const head = block.createDiv({ cls: "ai-ask-thinking-head", text: tRaw("ai.askQa.thinkingLabel") });
    block.createDiv({ cls: "ai-ask-thinking-text", text });
    head.addEventListener("click", () =>
      block.toggleClass("is-collapsed", !block.hasClass("is-collapsed")),
    );
    return block;
  }

  private appendBubble(
    host: HTMLElement,
    role: "user" | "assistant",
    text: string,
    streaming = false,
    thinking?: string,
    tools?: string[],
    usage?: AiTokenUsage,
  ): void {
    const row = host.createDiv({ cls: `ai-ask-msg ai-ask-msg--${role}` });
    const avatar = row.createDiv({ cls: "ai-ask-msg-avatar" });
    avatar.createSpan({ text: role === "user" ? "👤" : "✨" });

    const col = row.createDiv({ cls: "ai-ask-msg-col" });
    col.createDiv({
      cls: "ai-ask-msg-who",
      text: role === "user" ? this.userLabel : this.aiLabel,
    });
    if (thinking && thinking.trim()) {
      this.createThinkingBlock(col, thinking, true);
    }
    const body = col.createDiv({
      cls: `ai-ask-msg-body${streaming ? " is-streaming" : ""}`,
    });
    if (!text.trim()) {
      // An empty answer after tool calls still deserves a real bubble — no eternal dots.
      if (!tools?.length) {
        showTypingDots(body);
        return;
      }
      body.createDiv({ cls: "ai-sch-out-p", text: tRaw("ai.askQa.toolsDone") });
    } else if (role === "assistant") {
      renderMarkdown(body, text);
    } else {
      const lines = text.split(/\r?\n/);
      let listEl: HTMLElement | null = null;
      for (const line of lines) {
        if (!line.trim()) {
          listEl = null;
          body.createDiv({ cls: "ai-sch-out-spacer" });
          continue;
        }
        const listM = /^\s*([-*+]|\d+\.)\s+(.*)$/.exec(line);
        if (listM) {
          const ordered = listM[1] !== "-" && listM[1] !== "*" && listM[1] !== "+";
          if (!listEl) {
            listEl = ordered
              ? body.createEl("ol", { cls: "ai-sch-out-list ai-sch-out-list--ol" })
              : body.createEl("ul", { cls: "ai-sch-out-list" });
          }
          const li = listEl.createEl("li", { cls: "ai-sch-out-li" });
          renderInline(li, listM[2]);
          continue;
        }
        listEl = null;
        const p = body.createEl("p", { cls: "ai-sch-out-p" });
        renderInline(p, line);
      }
    }

    // Which tools the model ran for this answer — transparency for tool calls.
    if (role === "assistant" && tools?.length) {
      col.createDiv({
        cls: "ai-ask-msg-tools",
        text: `🔧 ${tRaw("ai.askQa.toolsUsed", { names: tools.join(", ") })}`,
      });
    }

    // Tokens spent on this answer (when the backend reports them).
    if (role === "assistant" && usage) {
      col.createDiv({
        cls: "ai-ask-msg-usage",
        text: `🪙 ${tRaw("ai.askQa.tokensUsed", { count: String(usage.totalTokens) })}`,
        attr: {
          title: tRaw("ai.askQa.tokensSplit", {
            prompt: String(usage.promptTokens),
            completion: String(usage.completionTokens),
          }),
        },
      });
    }

    // Message actions live in the right-click menu (a hover bar squashes narrow panes)
    this.mountMsgActions(body, role, text);
  }

  /** Right-click menu for a whole message: copy / to note / make task / rewrite. */
  private mountMsgActions(
    body: HTMLElement,
    role: "user" | "assistant",
    text: string,
  ): void {
    body.addEventListener("contextmenu", (e) => {
      const view = body.ownerDocument.defaultView ?? window;
      const sel = view.getSelection()?.toString().trim() || "";
      if (sel) {
        this.showSelectionMenu(e, sel);
        return;
      }
      this.showMessageMenu(e, role, text);
    });
  }

  private showMessageMenu(e: MouseEvent, role: "user" | "assistant", text: string): void {
    e.preventDefault();
    const menu = new Menu();
    menu.addItem((item) => {
      item
        .setTitle(tRaw("ai.askQa.actCopy"))
        .setIcon("copy")
        .onClick(() => {
          void navigator.clipboard.writeText(text);
          new Notice(tRaw("ai.askQa.copied"));
        });
    });
    if (role === "assistant") {
      menu.addItem((item) => {
        item
          .setTitle(tRaw("ai.askQa.toNote"))
          .setIcon("file-pen")
          .onClick(() => void this.appendTextToNote(text));
      });
    }
    menu.addItem((item) => {
      item
        .setTitle(tRaw("ai.askQa.actMakeTask"))
        .setIcon("check-square")
        .onClick(() => void this.makeTaskFromText(text));
    });
    menu.addSeparator();
    menu.addItem((item) => {
      item
        .setTitle(tRaw("ai.askQa.actShorter"))
        .setIcon("shrink")
        .onClick(() => this.rewrite(text, "shorter"));
    });
    menu.addItem((item) => {
      item
        .setTitle(tRaw("ai.askQa.actLonger"))
        .setIcon("expand")
        .onClick(() => this.rewrite(text, "longer"));
    });
    menu.showAtMouseEvent(e);
  }

  /**
   * Floating «Объяснить» chip that appears when the user selects text in chat.
   * Uses the popout window's selection (not `window` — chat lives in its own leaf).
   */
  private bindSelectionToolbar(): void {
    this.selToolbarCleanup?.(); // idempotent: re-mount must not stack listeners
    const host = this.root.ownerDocument;
    const getSel = (): string =>
      (host.defaultView ?? window).getSelection()?.toString().trim() || "";

    const hide = () => {
      this.selectionToolbarEl?.remove();
      this.selectionToolbarEl = null;
    };

    const onSelectionChange = () => {
      const sel = getSel();
      const range = (host.defaultView ?? window).getSelection()?.rangeCount
        ? (host.defaultView ?? window).getSelection()?.getRangeAt(0)
        : null;
      const inChat =
        !!range &&
        !!this.messagesEl &&
        this.messagesEl.contains(range.commonAncestorContainer);

      if (!sel || !inChat) {
        hide();
        return;
      }

      if (!this.selectionToolbarEl) {
        this.selectionToolbarEl = host.body.createDiv({ cls: "ai-ask-sel-toolbar" });
        const explainBtn = this.selectionToolbarEl.createEl("button", {
          cls: "ai-ask-sel-btn ai-ask-sel-btn--primary",
          text: `💡 ${tRaw("ai.askQa.contextMenuExplain")}`,
          attr: { type: "button" },
        });
        explainBtn.addEventListener("mousedown", (e) => e.preventDefault());
        explainBtn.addEventListener("click", () => {
          const text = getSel();
          hide();
          if (text) this.rewrite(text, "explain");
        });
        const taskBtn = this.selectionToolbarEl.createEl("button", {
          cls: "ai-ask-sel-btn",
          text: `✅ ${tRaw("ai.askQa.actMakeTask")}`,
          attr: { type: "button" },
        });
        taskBtn.addEventListener("mousedown", (e) => e.preventDefault());
        taskBtn.addEventListener("click", () => {
          const text = getSel();
          hide();
          if (text) void this.makeTaskFromText(text);
        });
      }

      const rect = range.getBoundingClientRect();
      const bar = this.selectionToolbarEl;
      bar.style.top = `${Math.max(8, rect.top - 44)}px`;
      bar.style.left = `${Math.max(8, rect.left + rect.width / 2)}px`;
    };

    const onMouseDown = (e: MouseEvent) => {
      if (this.selectionToolbarEl && !this.selectionToolbarEl.contains(e.target as Node)) {
        // Delay so the click on the toolbar button still fires
        window.setTimeout(hide, 150);
      }
    };

    host.addEventListener("selectionchange", onSelectionChange);
    host.addEventListener("mousedown", onMouseDown);
    this.selToolbarCleanup = () => {
      host.removeEventListener("selectionchange", onSelectionChange);
      host.removeEventListener("mousedown", onMouseDown);
    };
  }

  /** Right-click menu on a selected fragment inside a message. */
  private showSelectionMenu(e: MouseEvent, sel: string): void {
    e.preventDefault();
    const menu = new Menu();
    menu.addItem((item) => {
      item
        .setTitle(tRaw("ai.askQa.contextMenuExplain"))
        .setIcon("lucide-lightbulb")
        .onClick(() => this.rewrite(sel, "explain"));
    });
    menu.addItem((item) => {
      item
        .setTitle(tRaw("ai.askQa.actMakeTask"))
        .setIcon("check-square")
        .onClick(() => void this.makeTaskFromText(sel));
    });
    menu.addSeparator();
    menu.addItem((item) => {
      item
        .setTitle(tRaw("ai.askQa.actCopy"))
        .setIcon("copy")
        .onClick(() => {
          void navigator.clipboard.writeText(sel);
          new Notice(tRaw("ai.askQa.copied"));
        });
    });
    menu.showAtMouseEvent(e);
  }

  private rewrite(text: string, mode: "shorter" | "longer" | "explain"): void {
    const instruction =
      mode === "shorter"
        ? tRaw("ai.askQa.rewriteShorter")
        : mode === "longer"
          ? tRaw("ai.askQa.rewriteLonger")
          : tRaw("ai.askQa.explainPrompt");
    if (this.inputEl) {
      this.inputEl.value = `${instruction}\n\n${text}`;
      this.inputEl.focus();
    }
    void this.send();
  }

  private async makeTaskFromText(text: string): Promise<void> {
    const title = text.replace(/\s+/g, " ").trim().slice(0, 200);
    if (!title) return;
    try {
      const { QuickAddModal } = await import("../task-tracker/QuickAddModal");
      const now = window.moment ? window.moment() : (window as unknown as { moment: () => never }).moment();
      // Straight into AI mode — the selection is free-form text for the model
      new QuickAddModal(this.app, now, undefined, {
        initialText: title,
        initialMode: "multi",
      }).open();
    } catch (e) {
      new Notice(errorMessage(e));
    }
  }

  private async appendTextToNote(text: string): Promise<void> {
    const target = await this.resolveTargetNote();
    if (!target) return;
    try {
      const prev = await this.app.vault.read(target);
      const stamp = `\n\n---\n\n${this.aiLabel}\n\n${text}\n`;
      await this.app.vault.modify(target, prev + stamp);
      new Notice(target.path);
    } catch (e) {
      new Notice(errorMessage(e));
    }
  }

  private async loadContext(): Promise<string> {
    const parts: string[] = [];
    let total = 0;

    if (this.selection?.text) {
      const block = `### Selection (${this.selection.label || "editor"})\n${this.selection.text}\n`;
      parts.push(block);
      total += block.length;
    }

    if (this.files.length === 0) {
      return parts.join("\n");
    }
    for (const file of this.files) {
      try {
        const content = await this.app.vault.cachedRead(file);
        const block = `### ${file.path}\n${content.slice(0, 4000)}\n`;
        if (total + block.length > MAX_CONTEXT_CHARS) break;
        parts.push(block);
        total += block.length;
      } catch {
        /* skip unreadable */
      }
    }
    this.contextCache = parts.join("\n");
    return this.contextCache;
  }

  private chatAsMarkdown(): string {
    const lines: string[] = [`# ${tRaw("ai.askQa.chatNoteTitle")}`, ""];
    if (this.contextLabel) {
      lines.push(`> ${tRaw("ai.askQa.ctxLabel", { count: String(this.files.length), label: this.contextLabel })}`, "");
    }
    for (const m of this.messages) {
      const who = m.role === "user" ? this.userLabel : this.aiLabel;
      lines.push(`## ${who}`, "", m.text, "");
    }
    return lines.join("\n").trim() + "\n";
  }

  private async copyChat(): Promise<void> {
    if (this.messages.length === 0) {
      new Notice(tRaw("ai.askQa.nothingToCopy"));
      return;
    }
    await navigator.clipboard.writeText(this.chatAsMarkdown());
    new Notice(tRaw("ai.askQa.copied"));
  }

  private async saveChatNote(): Promise<void> {
    if (this.messages.length === 0) {
      new Notice(tRaw("ai.askQa.nothingToCopy"));
      return;
    }
    const now = new Date();
    const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const timeStr = `${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
    const safe = (this.contextLabel || "chat").replace(/[\\/:*?"<>|]/g, "").slice(0, 30).trim();
    const title = `AI Chat ${dateStr} ${timeStr} ${safe}`.replace(/\s+/g, " ").trim();
    const path = normalizePath(`${title}.md`);
    try {
      const existing = this.app.vault.getAbstractFileByPath(path);
      const body = this.chatAsMarkdown();
      if (existing instanceof TFileClass) {
        await this.app.vault.modify(existing, body);
      } else {
        await this.app.vault.create(path, body);
      }
      new Notice(path);
    } catch (e) {
      new Notice(errorMessage(e));
    }
  }

  private async resolveTargetNote(): Promise<TFile | null> {
    const md = this.app.workspace.getActiveViewOfType(MarkdownView);
    const active = md?.file;
    if (active instanceof TFileClass && active.extension === "md") return active;
    const first = this.files.find((f) => f.extension === "md");
    if (first) return first;
    const name = `AI Notes ${fmtStamp()}.md`;
    const path = normalizePath(name);
    try {
      const created = await this.app.vault.create(path, `# ${name}\n`);
      return created;
    } catch {
      return null;
    }
  }

  private async send(): Promise<void> {
    if (this.isRunning) return;
    const text = (this.inputEl?.value || "").trim();
    if (!text) return;

    const opts = get(settings) as {
      ollamaEnabled?: boolean;
      ollamaUrl?: string;
      ollamaModel?: string;
      userAbout?: string;
      aiTone?: string;
      aiChatTemperature?: number;
      aiChatTopP?: number;
      aiChatMaxTokens?: number;
      aiChatSystemPrompt?: string;
      aiChatToolsEnabled?: boolean;
      ollamaContextSize?: number;
    };
    if (!opts.ollamaEnabled) {
      new Notice(tRaw("ai.needOllama"));
      return;
    }

    this.isRunning = true;
    this.messages.push({ role: "user", text: text.slice(0, MAX_MSG_CHARS) });
    this.persistState();
    if (this.inputEl) this.inputEl.value = "";
    this.abort = new AbortController();
    if (this.sendBtn) this.sendBtn.disabled = true;
    if (this.stopBtn) this.stopBtn.disabled = false;
    this.root.addClass("scanning", "generating");
    this.setStatus("");
    this.renderMessages();
    this.beginStream();

    try {
      const context = await this.loadContext();
      // Plain-text history is still needed for the web-search query context
      const history = this.messages
        .slice(0, -1)
        .map((m) => `${m.role === "user" ? this.userLabel : this.aiLabel}: ${m.text}`)
        .join("\n\n");
      const webContext = await this.gatherWebContext(
        text,
        this.abort.signal,
        context,
        history,
      );

      const blocks: string[] = [];
      if (context) blocks.push(`Note context:\n${context}`);
      if (webContext) blocks.push(webContext);
      blocks.push(text);
      const userContent = blocks.join("\n\n");

      const about = (opts.userAbout || "").trim();
      const tone = (opts.aiTone || "").trim();
      const toolsOn = opts.aiChatToolsEnabled !== false;
      const systemParts = [CHAT_STYLE_SYSTEM[this.chatStyle]];
      // Relative dates ("завтра", "в пятницу") only resolve when the model knows today.
      const now = new Date();
      const weekday = now.toLocaleDateString("en-US", { weekday: "long" });
      const iso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      systemParts.push(`Today is ${iso} (${weekday}).`);
      if (about) {
        systemParts.push(`About the user (use for tone and context): ${about}`);
      }
      if (tone) {
        systemParts.push(`Communication style — follow these rules strictly:\n${tone}`);
      }
      const extraPrompt = (opts.aiChatSystemPrompt || "").trim();
      if (extraPrompt) {
        systemParts.push(extraPrompt);
      }
      if (this.aiLabel && this.aiLabel !== tRaw("ai.askQa.ai")) {
        systemParts.push(`Your name is ${this.aiLabel}. Address yourself by this name if needed.`);
      }
      if (toolsOn) {
        systemParts.push(
          "You can call tools to work with the user's task tracker and notes. Use them when they help: list_tasks before scheduling, create_task / update_task when the user asks to add or change something, search_notes / read_note for vault content, create_note / append_note to write notes (create_note takes an optional folder). Confirm ambiguous details with the user first; never invent task ids.",
        );
      }
      // Only talk about web access when the search toggle is on. Local models
      // otherwise volunteer a canned "I have no internet" refusal.
      if (this.webSearchOn && webContext) {
        systemParts.push(
          "You WERE given current web search results below (fetched just now by the host app). Use them as live context: answer with those facts, cite site titles or domains when useful. Do NOT say that you cannot search the web or lack internet access — the search already happened and the results are in this message. If the snippets do not cover the question, say what is missing and answer from general knowledge.",
        );
      } else if (this.webSearchOn && this.lastWebOutcome === "empty") {
        systemParts.push(
          "Web search was attempted for this question but returned no usable snippets. Answer from general knowledge and the note context. Do not invent citations. You may mention in one short phrase that live sources were unavailable — then move on and still help.",
        );
      }
      // "skipped" (the planner decided no lookup is needed) — stay silent about
      // the internet entirely, same as when search is off.

      // Prior turns travel as real role messages — flattening them into one user
      // payload lost role semantics and degraded multi-turn answers.
      const chatMessages: AiChatMessage[] = [
        { role: "system", content: systemParts.join("\n\n") },
        ...this.messages
          .slice(0, -1)
          .filter((m) => m.text.trim())
          .map((m) => ({
            role: m.role,
            content: m.text.slice(0, MAX_MSG_CHARS),
          })),
        { role: "user", content: userContent },
      ];

      // Live "thinking" block above the streamed answer (plain divs; rAF-throttled).
      let thinkBlock: HTMLElement | null = null;
      let thinkTextEl: HTMLElement | null = null;
      let answerEl: HTMLElement | null = null;
      let pendingThink = "";
      let thinkingText = "";
      let thinkRaf = 0;
      const flushThink = () => {
        thinkRaf = 0;
        if (!thinkTextEl || !pendingThink) return;
        thinkTextEl.appendText(pendingThink);
        pendingThink = "";
        const el = this.messagesEl;
        if (el) el.scrollTop = el.scrollHeight;
      };
      const ensureThinkBlock = () => {
        if (thinkBlock) return;
        const body = this.streamBodyEl;
        if (!body) return;
        body.empty();
        thinkBlock = body.createDiv({ cls: "ai-ask-thinking" });
        const head = thinkBlock.createDiv({
          cls: "ai-ask-thinking-head",
          text: tRaw("ai.askQa.thinkingLabel"),
        });
        thinkTextEl = thinkBlock.createDiv({ cls: "ai-ask-thinking-text" });
        head.addEventListener("click", () => {
          if (thinkBlock) {
            thinkBlock.toggleClass("is-collapsed", !thinkBlock.hasClass("is-collapsed"));
          }
        });
        answerEl = body.createDiv({ cls: "ai-ask-thinking-answer" });
        showTypingDots(answerEl);
      };
      const onReasoningDelta = (delta: string) => {
        // Toggle OFF hides reasoning completely — a backend that streams
        // reasoning_content anyway must not resurrect the «Размышления…» block.
        if (!this.thinkingOn) return;
        ensureThinkBlock();
        pendingThink += delta;
        thinkingText += delta;
        if (!thinkRaf) thinkRaf = window.requestAnimationFrame(flushThink);
      };
      const onAnswerStart = () => {
        if (thinkRaf) {
          window.cancelAnimationFrame(thinkRaf);
          thinkRaf = 0;
          flushThink();
        }
        if (thinkBlock && !thinkBlock.hasClass("is-collapsed")) {
          thinkBlock.addClass("is-collapsed");
          if (answerEl) showTypingDots(answerEl);
        }
      };

      const temperature =
        typeof opts.aiChatTemperature === "number" ? opts.aiChatTemperature : 0.4;
      const topP = typeof opts.aiChatTopP === "number" ? opts.aiChatTopP : undefined;
      const maxTokens =
        typeof opts.aiChatMaxTokens === "number" && opts.aiChatMaxTokens > 0
          ? opts.aiChatMaxTokens
          : undefined;

      const conn = resolveAiConnection(opts);
      const model = resolveModel("reason", opts);

      // Tool round-trips: model asks → host runs the tool → result goes back.
      // The last round runs without tools so the model must answer in text.
      let toolsActive = toolsOn;
      let toolBatches = 0;
      let result = "";
      const usedTools: string[] = [];
      const usageSum: AiTokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
      for (;;) {
        const captured: AiToolCall[] = [];
        const allowTools = toolsActive && toolBatches < MAX_TOOL_ROUNDS;
        try {
          result = await streamAiChat(conn, model, chatMessages, {
            signal: this.abort.signal,
            temperature,
            topP,
            maxTokens,
            contextSize: opts.ollamaContextSize || undefined,
            think: this.thinkingOn,
            onReasoning: onReasoningDelta,
            onDelta: onAnswerStart,
            onProgress: (stage) => {
              // Reasoning shell appears at once so thinking is visible even before
              // the first reasoning token lands.
              if (stage === "streaming" && this.thinkingOn) ensureThinkBlock();
            },
            tools: allowTools ? CHAT_TOOLS : undefined,
            onToolCalls: (calls) => {
              captured.push(...calls);
            },
            onUsage: (u) => {
              usageSum.promptTokens += u.promptTokens;
              usageSum.completionTokens += u.completionTokens;
              usageSum.totalTokens += u.totalTokens;
            },
          });
        } catch (e) {
          // Backends that reject the tools field (HTTP 4xx) get one plain retry.
          if (
            allowTools &&
            !this.abort?.signal.aborted &&
            /HTTP 4\d\d/.test((e as Error)?.message ?? "")
          ) {
            toolsActive = false;
            continue;
          }
          throw e;
        }
        if (captured.length === 0 || !allowTools) break;
        toolBatches += 1;
        chatMessages.push({ role: "assistant", content: result, tool_calls: captured });
        for (const call of captured) {
          this.setStatus(tRaw("ai.askQa.toolRunning", { name: call.name }), "busy");
          const res = await executeChatTool(this.app, call);
          usedTools.push(call.name);
          if (res.notice) new Notice(res.notice);
          chatMessages.push({
            role: "tool",
            content: res.output,
            tool_call_id: call.id,
            name: call.name,
          });
        }
      }

      this.messages.push({
        role: "assistant",
        text: result.trim(),
        thinking: thinkingText.trim() || undefined,
        tools: usedTools.length > 0 ? usedTools : undefined,
        usage:
          usageSum.totalTokens > 0 ||
          usageSum.promptTokens > 0 ||
          usageSum.completionTokens > 0
            ? usageSum
            : undefined,
      });
      this.persistState();
      this.streamBodyEl = null;
      this.renderMessages();
      this.renderTokenCounter();
      this.mountSourceList();
      this.setStatus("");
    } catch (e) {
      // A killed request can surface as AbortError or as a plain network error
      // depending on which layer noticed first — trust the signal over the name.
      if ((e as Error)?.name === "AbortError" || this.abort?.signal.aborted) {
        this.setStatus("");
        this.streamBodyEl = null;
        this.renderMessages();
      } else {
        const msg = errorMessage(e);
        this.setStatus(tRaw("ai.error", { error: msg }), "error");
        new Notice(tRaw("ai.error", { error: msg }));
        this.streamBodyEl = null;
        this.renderMessages();
      }
    } finally {
      this.lastWebSources = [];
      this.isRunning = false;
      this.abort = null;
      this.root.removeClass("scanning", "generating");
      if (this.sendBtn) this.sendBtn.disabled = false;
      if (this.stopBtn) this.stopBtn.disabled = true;
      this.inputEl?.focus();
    }
  }

  /** Show clickable sources used for the last answer (when web search was on). */
  private mountSourceList(): void {
    const host = this.messagesEl;
    if (!host || this.lastWebSources.length === 0) return;
    const box = host.createDiv({ cls: "ai-ask-sources" });
    box.createDiv({ cls: "ai-ask-sources-title", text: tRaw("ai.askQa.webSearch") });
    for (const s of this.lastWebSources) {
      const a = box.createEl("a", {
        cls: "ai-ask-sources-link",
        text: s.title,
        attr: { href: s.url, target: "_blank", rel: "noopener noreferrer" },
      });
      a.addEventListener("click", (e) => {
        e.preventDefault();
        window.open(s.url, "_blank", "noopener,noreferrer");
      });
    }
    host.scrollTop = host.scrollHeight;
  }
}

function labelForFiles(files: TFile[]): string {
  if (files.length === 0) return "";
  if (files.length === 1) return files[0].basename;
  return files
    .slice(0, 3)
    .map((f) => f.basename)
    .join(", ");
}

/**
 * Merge a fresh note context into the current list: pinned files are kept,
 * everything else is replaced by `incoming`. This is what lets a pinned note
 * survive `setContext` while the «current» note follows the user around.
 */
export function mergeContextFiles(
  current: TFile[],
  pinnedPaths: ReadonlySet<string>,
  incoming: TFile[],
): TFile[] {
  const pinned = current.filter((f) => pinnedPaths.has(f.path));
  const rest = incoming.filter((f) => !pinnedPaths.has(f.path));
  return [...pinned, ...rest].slice(0, MAX_FILES);
}

function fmtStamp(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function resolveActiveFiles(app: App): TFile[] {
  const md = app.workspace.getActiveViewOfType(MarkdownView);
  const file = md?.file;
  if (file instanceof TFileClass) return [file];
  return [];
}


