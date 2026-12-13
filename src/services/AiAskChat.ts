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
import { locale, tRaw } from "../i18n";
import { settings } from "../ui/stores";
import { resolveModel } from "./OllamaService";
import {
  resolveAiConnection,
  streamAiChat,
  type AiChatMessage,
  type AiTokenUsage,
} from "./aiProvider";
import {
  buildChatSystemPrompt,
  resolveChatStyle,
  runChatAgent,
  type ChatStyle,
} from "./chatAgent";
import { filterEnabledTools } from "./aiChatTools";
import { openChatPicker } from "./ChatPickerModal";
import { openChatToolsModal } from "./ChatToolsModal";
import {
  classifySpeechError,
  detectSpeechLang,
  detectSpeechLangIso,
  hasLocalStt,
  isFatalSpeechErrorCode,
  mergeSpeechText,
  pickSttEngine,
  sttBaseUrl,
  startAudioRecording,
  startBrowserSpeech,
  toSttError,
  transcribeWithWhisper,
  type RecorderHandle,
  type SpeechSession,
  type SttErrorCode,
  type SttPreference,
} from "./speechToText";
import { transcribeWithWasm } from "./wasmWhisper";
import { transcribeWithVosk } from "./voskStt";
import { ensureSttServerRunning } from "./sttServer";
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
import { fetchTopPages, withTimeout } from "./pageFetch";
import { retrieveVaultContext } from "./vaultSearch";
import { errorMessage } from "../utils/sanitize";
import { renderInline, renderMarkdown } from "../ui/markdown";
import { showTypingDots, showModelCaption } from "../ui/typingDots";
import {
  saveAiChatSession,
  deleteAiChatSession,
  createAiChatSession,
  resolveSnapshotFiles,
  sessionTitleFrom,
  type AiChatSession,
  type AiChatStore,
  type AiChatSnapshot,
  type ChatMsg,
} from "./aiChatStorage";

const MAX_CONTEXT_CHARS = 14000;
const MAX_FILES = 12;
const MAX_MSG_CHARS = 6000;
const MAX_SELECTION_CHARS = 4000;

const STYLE_LABEL_KEY: Record<ChatStyle, string> = {
  open: "ai.askQa.styleOpen",
  brainstorm: "ai.askQa.styleBrainstorm",
  advisor: "ai.askQa.styleAdvisor",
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
  /** When set, the next send() replaces this user message instead of appending. */
  private pendingEditIndex: number | null = null;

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
  private vaultRetrieveOn: boolean;
  private thinkingOn: boolean;
  private lastWebSources: Array<{ title: string; url: string; snippet: string }> = [];
  /** Why the last turn has (no) web context — drives the system-prompt wording. */
  private lastWebOutcome: "off" | "skipped" | "empty" | "ok" = "off";
  /** Inverse of the last successful write-tool batch (chat Undo). */
  private lastToolUndo: (() => void | Promise<void>) | null = null;
  private undoBtnEl: HTMLElement | null = null;
  /** Multi-session store (persisted as calendar-data/aiChat.json). */
  private store: AiChatStore = { version: 2, activeId: null, sessions: [] };
  private sessionId = "";
  private sessionPickerEl: HTMLElement | null = null;
  private liveToolsEl: HTMLElement | null = null;
  /** @-mention popup over the composer. */
  private mentionEl: HTMLElement | null = null;
  private mentionQuery = "";
  private mentionIndex = 0;
  private mentionItems: TFile[] = [];
  /** Voice input (browser speech or Whisper). */
  private micBtn: HTMLButtonElement | null = null;
  private speechSession: SpeechSession | null = null;
  private speechRecorder: RecorderHandle | null = null;
  private speechState: "idle" | "listening" | "recording" | "transcribing" = "idle";
  private speechBaseText = "";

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
      aiVaultRetrieveEnabled?: boolean;
      aiChatThinking?: boolean;
    };
    this.userLabel = (opts.userName || "").trim() || tRaw("ai.askQa.you");
    this.aiLabel = (opts.aiName || "").trim() || tRaw("ai.askQa.ai");
    this.chatStyle = resolveChatStyle(opts.aiChatStyle);
    this.webSearchOn = opts.aiWebSearchEnabled === true;
    this.vaultRetrieveOn = opts.aiVaultRetrieveEnabled !== false;
    this.thinkingOn = opts.aiChatThinking === true;
  }

  /** Current note context — lets the hosting view stay in sync after a restore. */
  getContextState(): { files: TFile[]; label: string } {
    return { files: this.files, label: this.contextLabel };
  }

  /** Snapshot the active session so it survives Obsidian restarts. */
  private persistState(): void {
    const session: AiChatSession = createAiChatSession({
      id: this.sessionId || undefined,
      title: sessionTitleFrom(this.messages, this.contextLabel),
      files: this.files.map((f) => f.path),
      pinnedPaths: [...this.pinnedPaths],
      contextLabel: this.contextLabel,
      messages: this.messages,
      updatedAt: Date.now(),
    });
    this.sessionId = session.id;
    void saveAiChatSession(this.app, this.store, session).then((next) => {
      this.store = next;
      this.renderSessionPicker();
    });
  }

  /** Attach the multi-session store (called once from the view after load). */
  attachStore(store: AiChatStore, sessionId?: string): void {
    this.store = store;
    const active =
      store.sessions.find((s) => s.id === (sessionId ?? store.activeId)) ??
      store.sessions[0] ??
      null;
    if (active) {
      this.sessionId = active.id;
      const resolved = resolveSnapshotFiles(this.app, active);
      this.files = resolved.files;
      this.pinnedPaths = resolved.pinnedPaths;
      this.contextLabel = active.contextLabel || labelForFiles(this.files);
      this.messages = active.messages;
    } else if (!this.sessionId) {
      this.sessionId = createAiChatSession({
        files: [],
        pinnedPaths: [],
        contextLabel: "",
        messages: [],
      }).id;
    }
  }

  /** Start a fresh conversation (keeps note context, style and toggles). */
  private newChat(): void {
    this.abort?.abort();
    this.abort = null;
    this.isRunning = false;
    this.messages = [];
    this.lastWebSources = [];
    this.lastWebOutcome = "off";
    this.lastToolUndo = null;
    this.streamBodyEl = null;
    this.sessionId = createAiChatSession({
      files: this.files.map((f) => f.path),
      pinnedPaths: [...this.pinnedPaths],
      contextLabel: this.contextLabel,
      messages: [],
    }).id;
    this.root.removeClass("scanning", "generating");
    this.setSendRunning(false);
    this.setStatus("");
    this.renderMessages();
    this.renderTokenCounter();
    this.renderUndoButton();
    this.renderSessionPicker();
    this.persistState();
    this.inputEl?.focus();
  }

  private async switchSession(id: string): Promise<void> {
    if (id === this.sessionId) return;
    if (this.isRunning) {
      this.abort?.abort();
      this.abort = null;
      this.isRunning = false;
    }
    const session = this.store.sessions.find((s) => s.id === id);
    if (!session) return;
    this.sessionId = session.id;
    const resolved = resolveSnapshotFiles(this.app, session);
    this.files = resolved.files;
    this.pinnedPaths = resolved.pinnedPaths;
    this.contextLabel = session.contextLabel || labelForFiles(this.files);
    this.messages = session.messages;
    this.lastWebSources = [];
    this.lastWebOutcome = "off";
    this.lastToolUndo = null;
    this.streamBodyEl = null;
    this.root.removeClass("scanning", "generating");
    this.setSendRunning(false);
    this.setStatus("");
    this.renderContextChip();
    this.renderChips();
    this.renderMessages();
    this.renderTokenCounter();
    this.renderUndoButton();
    this.renderSessionPicker();
    this.store = { ...this.store, activeId: session.id };
    this.persistState();
    this.inputEl?.focus();
  }

  private async removeSession(id: string): Promise<void> {
    if (this.store.sessions.length <= 1) {
      // Last conversation — just clear it in place.
      if (id === this.sessionId) this.newChat();
      return;
    }
    if (id === this.sessionId) {
      const next = this.store.sessions.find((s) => s.id !== id);
      if (next) await this.switchSession(next.id);
    }
    this.store = await deleteAiChatSession(this.app, this.store, id);
    this.renderSessionPicker();
  }

  private renderSessionPicker(): void {
    const el = this.sessionPickerEl;
    if (!el) return;
    el.empty();
    const current =
      this.store.sessions.find((s) => s.id === this.sessionId) ?? this.store.sessions[0];
    const title = current?.title || tRaw("ai.askQa.emptyTitle");
    const btn = el.createEl("button", {
      cls: "ai-ask-session-btn",
      attr: {
        type: "button",
        title: tRaw("ai.askQa.sessions"),
        "aria-label": tRaw("ai.askQa.sessions"),
      },
    });
    btn.createSpan({ cls: "ai-ask-session-icon", text: "💬" });
    btn.createSpan({ cls: "ai-ask-session-title", text: title });
    btn.createSpan({ cls: "ai-ask-session-caret", text: "▾" });
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      openChatPicker(
        this.app,
        this.store.sessions,
        this.sessionId,
        (res) => {
          if (res.newChat) {
            this.newChat();
            return;
          }
          if (res.sessionId) void this.switchSession(res.sessionId);
        },
        (id) => {
          void this.removeSession(id);
        },
      );
    });
  }

  private openOverflowMenu(e: MouseEvent): void {
    const menu = new Menu();
    menu.addItem((item) => {
      item
        .setTitle(tRaw("ai.askQa.copyChat"))
        .setIcon("copy")
        .onClick(() => void this.copyChat());
    });
    menu.addItem((item) => {
      item
        .setTitle(tRaw("ai.askQa.saveChat"))
        .setIcon("file-down")
        .onClick(() => void this.saveChatNote());
    });
    menu.addSeparator();
    const styles: ChatStyle[] = ["open", "brainstorm", "advisor"];
    for (const id of styles) {
      const active = id === this.chatStyle;
      menu.addItem((item) => {
        item
          .setTitle(`${active ? "✓ " : ""}${tRaw(STYLE_LABEL_KEY[id])}`)
          .setIcon("sparkle")
          .onClick(() => {
            if (this.chatStyle === id) return;
            this.chatStyle = id;
            persistChatStyle(this.app, id);
            this.renderStylePicker();
          });
      });
    }
    menu.showAtMouseEvent(e);
  }

  mount(): void {
    this.root.empty();
    this.root.addClass("ai-ask-modal", "ai-ask-window");

    const head = this.root.createDiv({ cls: "ai-ask-head" });

    // Row 1 — session picker is the primary control; actions sit right.
    const headBar = head.createDiv({ cls: "ai-ask-head-bar" });
    this.sessionPickerEl = headBar.createDiv({ cls: "ai-ask-session" });
    this.renderSessionPicker();

    const actions = headBar.createDiv({ cls: "ai-ask-head-actions" });
    const newChatBtn = actions.createEl("button", {
      cls: "ai-sch-btn ai-ask-icon-btn",
      text: "＋",
      attr: {
        type: "button",
        title: tRaw("ai.askQa.newChat"),
        "aria-label": tRaw("ai.askQa.newChat"),
      },
    });
    newChatBtn.addEventListener("click", () => this.newChat());

    const overflowBtn = actions.createEl("button", {
      cls: "ai-sch-btn ai-ask-icon-btn",
      text: "⋯",
      attr: {
        type: "button",
        title: tRaw("ai.askQa.more"),
        "aria-label": tRaw("ai.askQa.more"),
      },
    });
    overflowBtn.addEventListener("click", (e) => {
      e.preventDefault();
      this.openOverflowMenu(e);
    });

    this.styleRowEl = head.createDiv({ cls: "ai-ask-styles ai-ask-styles--head mcp-hidden" });
    this.renderStylePicker();

    this.messagesEl = this.root.createDiv({ cls: "ai-ask-messages" });
    this.renderMessages();
    this.bindSelectionToolbar();
    this.modelCaptionEl = this.root.createDiv({ cls: "ai-model-caption-slot" });
    this.messagesEl.before(this.modelCaptionEl);
    this.refreshModelCaption();

    this.statusEl = this.root.createDiv({ cls: "ai-sch-status ai-ask-status" });
    this.statusEl.createSpan({ cls: "ai-sch-spinner", attr: { "aria-hidden": "true" } });
    this.statusEl.createSpan({ cls: "ai-sch-status-text", text: "" });

    // ── Solid unified composer (Claude/ChatGPT-style shell, not glass) ──
    // Note/selection chips live OUTSIDE the input box so the field stays clean.
    const footer = this.root.createDiv({ cls: "ai-ask-footer" });
    this.chipsRowEl = footer.createDiv({ cls: "ai-ask-chips" });
    this.renderChips();

    const composer = footer.createDiv({ cls: "ai-ask-composer-shell" });

    this.inputEl = composer.createEl("textarea", {
      cls: "ai-ask-input",
      attr: {
        rows: "1",
        placeholder: tRaw("ai.askQa.placeholder"),
        spellcheck: "false",
      },
    });
    this.inputEl.addEventListener("input", () => {
      this.autoGrowInput();
      this.onComposerInput();
    });
    this.inputEl.addEventListener("keydown", (e) => this.onComposerKeyDown(e));
    this.inputEl.addEventListener("blur", () => {
      // Let a click on the popup land before it unmounts.
      window.setTimeout(() => this.hideMentionPopup(), 150);
    });

    const toolsRow = composer.createDiv({ cls: "ai-ask-composer-row" });

    const mentionBtn = toolsRow.createEl("button", {
      cls: "ai-ask-tools-btn",
      text: "@",
      attr: {
        type: "button",
        title: tRaw("ai.askQa.mentionBtn"),
        "aria-label": tRaw("ai.askQa.mentionBtn"),
      },
    });
    mentionBtn.addEventListener("click", () => {
      const el = this.inputEl;
      if (!el) return;
      const caret = el.selectionStart ?? el.value.length;
      const needsSpace = caret > 0 && !/\s$/.test(el.value.slice(0, caret));
      const insert = `${needsSpace ? " " : ""}@`;
      el.value = el.value.slice(0, caret) + insert + el.value.slice(caret);
      const pos = caret + insert.length;
      el.setSelectionRange(pos, pos);
      el.focus();
      this.autoGrowInput();
      this.showMentionPopup("");
    });

    const voiceOn = (get(settings) as { voiceControlEnabled?: boolean }).voiceControlEnabled !== false;
    if (voiceOn) {
      this.micBtn = toolsRow.createEl("button", {
        cls: "ai-ask-tools-btn ai-ask-mic",
        text: "🎤",
        attr: {
          type: "button",
          title: tRaw("ai.askQa.micBtn"),
          "aria-label": tRaw("ai.askQa.micBtn"),
        },
      });
      this.micBtn.addEventListener("click", () => {
        void this.toggleSpeech();
      });
    }

    const toolsBtn = toolsRow.createEl("button", {
      cls: "ai-ask-tools-btn",
      text: tRaw("ai.askQa.toolsMenu"),
      attr: {
        type: "button",
        title: tRaw("ai.askQa.toolsMenu"),
        "aria-label": tRaw("ai.askQa.toolsMenu"),
      },
    });
    toolsBtn.addEventListener("click", (e) => {
      e.preventDefault();
      this.openToolsModal();
    });

    this.barTogglesEl = toolsRow.createDiv({ cls: "ai-ask-websearch ai-ask-websearch--bar" });
    this.renderBarToggles();

    this.undoBtnEl = toolsRow.createDiv({ cls: "ai-ask-undo mcp-hidden" });
    this.renderUndoButton();

    this.tokenTotalEl = toolsRow.createDiv({ cls: "ai-ask-tokens" });
    this.renderTokenCounter();

    this.sendBtn = toolsRow.createEl("button", {
      cls: "ai-sch-btn ai-sch-btn-primary ai-ask-send",
      text: tRaw("ai.askQa.send"),
      attr: { type: "button", disabled: "true" },
    });
    this.sendBtn.addEventListener("click", () => {
      if (this.isRunning) {
        this.abort?.abort();
        return;
      }
      void this.send();
    });
    this.stopBtn = this.sendBtn;

    window.setTimeout(() => this.inputEl?.focus(), 50);
  }

  destroy(): void {
    this.cancelSpeech(false);
    this.abort?.abort();
    this.abort = null;
    this.isRunning = false;
    this.root.removeClass("scanning", "generating");
    this.hideMentionPopup();
    this.selToolbarCleanup?.();
    this.selToolbarCleanup = null;
    this.selectionToolbarEl?.remove();
    this.selectionToolbarEl = null;
    this.messagesEl = null;
    this.inputEl = null;
    this.sendBtn = null;
    this.stopBtn = null;
    this.micBtn = null;
    this.statusEl = null;
    this.streamBodyEl = null;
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
    // Context notes live in the composer chip row (with the selection chip).
    this.renderChips();
  }

  /** Public send with an explicit message (used by editor context menu). */
  sendText(text: string): void {
    if (this.inputEl) {
      this.inputEl.value = text;
      this.autoGrowInput();
    }
    void this.send();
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
    this.autoGrowInput();
    this.inputEl.focus();
  }

  /** Textarea grows with content up to a cap (composer never jumps sideways). */
  private autoGrowInput(): void {
    const el = this.inputEl;
    if (!el) return;
    el.style.height = "auto";
    // Keep in sync with `max-height` on `.ai-ask-composer-shell .ai-ask-input`.
    const max = Math.min(420, Math.round(window.innerHeight * 0.45));
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
    if (this.sendBtn && !this.isRunning) {
      this.sendBtn.disabled = !el.value.trim();
    }
  }

  // ── Voice input (browser speech / Whisper) ───────────────────────────────

  private updateMicUi(): void {
    const btn = this.micBtn;
    if (!btn) return;
    btn.classList.toggle("is-live", this.speechState === "listening" || this.speechState === "recording");
    btn.classList.toggle("is-busy", this.speechState === "transcribing");
    if (this.speechState === "idle") {
      btn.textContent = "🎤";
      btn.setAttribute("title", tRaw("ai.askQa.micBtn"));
      btn.setAttribute("aria-label", tRaw("ai.askQa.micBtn"));
      return;
    }
    btn.textContent = this.speechState === "transcribing" ? "…" : "⏹";
    const label =
      this.speechState === "transcribing"
        ? tRaw("ai.askQa.micTranscribing")
        : this.speechState === "recording"
          ? tRaw("ai.askQa.micRecording")
          : tRaw("ai.askQa.micListening");
    btn.setAttribute("title", label);
    btn.setAttribute("aria-label", label);
  }

  private setSpeechState(state: "idle" | "listening" | "recording" | "transcribing"): void {
    this.speechState = state;
    this.updateMicUi();
    if (state === "listening") this.setStatus(tRaw("ai.askQa.micListening"), "busy");
    else if (state === "recording") this.setStatus(tRaw("ai.askQa.micRecording"), "busy");
    else if (state === "transcribing") this.setStatus(tRaw("ai.askQa.micTranscribing"), "busy");
  }

  private applySpeechFragment(text: string, replaceBase: boolean): void {
    const el = this.inputEl;
    if (!el) return;
    const base = replaceBase ? this.speechBaseText : el.value;
    el.value = mergeSpeechText(base, text);
    this.autoGrowInput();
  }

  private cancelSpeech(notify = true): void {
    this.speechSession?.cancel();
    this.speechSession = null;
    this.speechRecorder?.cancel();
    this.speechRecorder = null;
    if (this.speechState !== "idle") {
      this.speechState = "idle";
      this.updateMicUi();
    }
    if (notify) this.setStatus("", "idle");
  }

  private sttNotice(code: SttErrorCode, detail?: string): void {
    const map: Record<string, string> = {
      network: "ai.askQa.micErrNetwork",
      "not-allowed": "ai.askQa.micErrDenied",
      "service-not-allowed": "ai.askQa.micErrService",
      "audio-capture": "ai.askQa.micErrNoMic",
      "api-key": "ai.askQa.micErrApiKey",
      empty: "ai.askQa.micTooShort",
      "no-speech": "ai.askQa.micTooShort",
      unsupported: "ai.askQa.micUnsupported",
    };
    const key = map[code] || "ai.askQa.micError";
    new Notice(tRaw(key, { msg: detail || code }));
  }

  private async toggleSpeech(): Promise<void> {
    if (this.speechState !== "idle") {
      if (this.speechState === "listening") {
        this.speechSession?.finish();
      } else if (this.speechState === "recording") {
        await this.finishRecording();
      } else {
        this.cancelSpeech();
      }
      return;
    }

    const opts = get(settings) as {
      sttUrl?: string;
      sttModel?: string;
      sttApiKey?: string;
      sttWasmEnabled?: boolean;
      sttWasmModel?: string;
      sttEngine?: SttPreference;
    };
    const local = hasLocalStt(opts);
    const wasm = opts.sttWasmEnabled === true;
    const engine = pickSttEngine({
      preference: opts.sttEngine,
      hasWasm: wasm,
      hasLocalStt: local,
    });
    if (!engine) {
      new Notice(tRaw("ai.askQa.micUnsupported"));
      return;
    }

    this.speechBaseText = this.inputEl?.value ?? "";

    if (engine === "browser") {
      try {
        this.speechSession = startBrowserSpeech({
          lang: detectSpeechLang(get(locale)),
          onPartial: (text) => this.applySpeechFragment(text, true),
          onFinal: (text) => {
            this.applySpeechFragment(text, true);
            this.speechBaseText = this.inputEl?.value ?? "";
          },
          onError: (code) => {
            this.speechSession = null;
            const fatal = isFatalSpeechErrorCode(code);
            // Web Speech dies with `network` in Electron — try WASM/local if available.
            if (fatal && (wasm || local)) {
              this.speechState = "idle";
              void this.startLocalRecording();
              return;
            }
            this.sttNotice(classifySpeechError(code), code);
            this.cancelSpeech(false);
            this.setStatus("", "idle");
          },
          onEnd: () => {
            this.speechSession = null;
            if (this.speechState === "listening") {
              this.speechState = "idle";
              this.updateMicUi();
              this.setStatus("", "idle");
              this.inputEl?.focus();
            }
          },
        });
        this.setSpeechState("listening");
      } catch {
        this.sttNotice("unsupported");
        this.cancelSpeech();
      }
      return;
    }

    await this.startLocalRecording();
  }

  private async startLocalRecording(): Promise<void> {
    try {
      this.speechBaseText = this.speechBaseText || this.inputEl?.value || "";
      this.speechRecorder = await startAudioRecording({ maxSeconds: 120 });
      this.setSpeechState("recording");
    } catch (e) {
      const err = toSttError(e);
      this.sttNotice(err.code, err.detail);
      this.cancelSpeech(false);
      this.setStatus("", "idle");
    }
  }

  private async finishRecording(): Promise<void> {
    const recorder = this.speechRecorder;
    if (!recorder) return;
    this.speechRecorder = null;
    this.setSpeechState("transcribing");
    try {
      const blob = await recorder.stop();
      if (!blob.size) {
        this.sttNotice("empty");
        this.cancelSpeech();
        return;
      }
      const opts = get(settings) as {
        sttUrl?: string;
        sttModel?: string;
        sttApiKey?: string;
        voskEnabled?: boolean;
        voskLang?: "ru" | "en";
        voskModelPath?: string;
        voskModelUrl?: string;
        sttWasmEnabled?: boolean;
        sttWasmModel?: string;
      };
      // Vosk (offline WASM) → local whisper-server → WASM Whisper.
      let text = "";
      let lastErr: string | undefined;

      if (opts.voskEnabled !== false) {
        try {
          this.setStatus(tRaw("ai.askQa.micTranscribing"), "busy");
          console.log("[stt] trying vosk…");
          text = await transcribeWithVosk({
            blob,
            lang: opts.voskLang === "en" ? "en" : "ru",
            modelPath: opts.voskModelPath || undefined,
            modelUrl: opts.voskModelUrl || undefined,
            onProgress: (status) => this.setStatus(status, "busy"),
          });
          console.log("[stt] vosk →", JSON.stringify(text?.slice?.(0, 80) ?? text));
        } catch (e) {
          lastErr = errorMessage(e);
          console.log("[stt] vosk failed:", lastErr);
          text = "";
        }
      }

      if (!text) {
        try {
          console.log("[stt] trying whisper-server…");
          // Auto-start local whisper if paths exist and the port is dead.
          const sOpts = get(settings) as {
            sttServerBin?: string;
            sttServerModel?: string;
            sttServerHost?: string;
            sttServerPort?: number;
          };
          if ((sOpts.sttServerBin || "").trim() && (sOpts.sttServerModel || "").trim()) {
            await ensureSttServerRunning({
              bin: sOpts.sttServerBin,
              model: sOpts.sttServerModel,
              host: sOpts.sttServerHost || "127.0.0.1",
              port: sOpts.sttServerPort || 8080,
            });
          }
          text = await transcribeWithWhisper({
            blob,
            baseUrl: sttBaseUrl(opts),
            apiKey: (opts.sttApiKey || "").trim() || undefined,
            model: (opts.sttModel || "").trim() || "whisper-1",
            langIso: detectSpeechLangIso(get(locale)),
          });
          console.log("[stt] whisper →", JSON.stringify(text?.slice?.(0, 80) ?? text));
        } catch (e) {
          lastErr = lastErr || errorMessage(e);
          console.log("[stt] whisper failed:", errorMessage(e));
          text = "";
        }
      }

      if (!text && opts.sttWasmEnabled === true) {
        try {
          console.log("[stt] trying wasm whisper…");
          text = await transcribeWithWasm({
            blob,
            model: opts.sttWasmModel || "Xenova/whisper-tiny",
            langIso: detectSpeechLangIso(get(locale)),
            onProgress: (status) => this.setStatus(status, "busy"),
          });
        } catch (e) {
          lastErr = lastErr || errorMessage(e);
          console.log("[stt] wasm failed:", errorMessage(e));
          text = "";
        }
      }

      if (!text) {
        if (lastErr) throw new Error(lastErr);
        this.sttNotice("empty");
        this.cancelSpeech();
        return;
      }
      this.applySpeechFragment(text, false);
      this.speechState = "idle";
      this.updateMicUi();
      this.setStatus("", "idle");
      this.inputEl?.focus();
    } catch (e) {
      const err = toSttError(e);
      this.sttNotice(err.code, err.detail);
      this.cancelSpeech(false);
      this.setStatus("", "idle");
    }
  }

  /** Toggles for the tools the agent may call, grouped by category. */
  private openToolsModal(): void {
    const opts = get(settings) as { aiChatDisabledTools?: string[] };
    openChatToolsModal(this.app, opts.aiChatDisabledTools ?? [], (disabled) => {
      settings.update((s) => ({ ...s, aiChatDisabledTools: disabled }));
      writeChatOption(this.app, { aiChatDisabledTools: disabled });
    });
  }

  // ── @-mentions: pin a note into chat context from the composer ────────────

  /** `@query` immediately before the caret, if any. */
  private mentionTokenAtCaret(): { start: number; query: string } | null {
    const el = this.inputEl;
    if (!el) return null;
    const caret = el.selectionStart ?? el.value.length;
    const before = el.value.slice(0, caret);
    const m = /(^|[\s(])@([^\s@]{0,60})$/.exec(before);
    if (!m) return null;
    return { start: caret - m[2].length - 1, query: m[2] };
  }

  private onComposerInput(): void {
    const token = this.mentionTokenAtCaret();
    if (!token) {
      this.hideMentionPopup();
      return;
    }
    this.showMentionPopup(token.query);
  }

  private onComposerKeyDown(e: KeyboardEvent): void {
    if (this.mentionEl) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        this.mentionIndex = Math.min(this.mentionIndex + 1, this.mentionItems.length - 1);
        this.renderMentionList();
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        this.mentionIndex = Math.max(this.mentionIndex - 1, 0);
        this.renderMentionList();
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this.applyMention(this.mentionItems[this.mentionIndex]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        this.hideMentionPopup();
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (this.isRunning) return;
      void this.send();
    }
  }

  private showMentionPopup(query: string): void {
    this.mentionQuery = query;
    const files = this.app.vault.getMarkdownFiles();
    const q = query.trim().toLowerCase();
    const matches = files
      .filter((f) => !q || f.basename.toLowerCase().includes(q))
      .sort((a, b) => {
        // Prefix matches first, then shorter names.
        const ap = a.basename.toLowerCase().startsWith(q) ? 0 : 1;
        const bp = b.basename.toLowerCase().startsWith(q) ? 0 : 1;
        if (ap !== bp) return ap - bp;
        return a.basename.length - b.basename.length;
      })
      .slice(0, 8);
    this.mentionItems = matches;
    this.mentionIndex = 0;
    if (!this.mentionEl) {
      const host = this.inputEl?.closest(".ai-ask-composer-shell") ?? this.root;
      this.mentionEl = host.createDiv({ cls: "ai-ask-mention" });
    }
    this.renderMentionList();
  }

  private renderMentionList(): void {
    const el = this.mentionEl;
    if (!el) return;
    el.empty();
    if (this.mentionItems.length === 0) {
      el.createDiv({
        cls: "ai-ask-mention-item",
        text: tRaw("ai.askQa.mentionEmpty"),
      });
      return;
    }
    this.mentionItems.forEach((file, i) => {
      const item = el.createEl("button", {
        cls: `ai-ask-mention-item${i === this.mentionIndex ? " is-active" : ""}`,
        attr: { type: "button" },
      });
      item.createSpan({ text: "📄" });
      item.createSpan({ text: file.basename });
      item.createSpan({
        cls: "ai-ask-mention-path",
        text: file.path.replace(/\.md$/i, ""),
      });
      item.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        this.applyMention(file);
      });
    });
  }

  private applyMention(file: TFile | undefined): void {
    if (!file) return;
    const el = this.inputEl;
    if (!el) return;
    const token = this.mentionTokenAtCaret();
    const caret = el.selectionStart ?? el.value.length;
    const insert = `@${file.basename} `;
    if (token) {
      el.value = el.value.slice(0, token.start) + insert + el.value.slice(caret);
      const pos = token.start + insert.length;
      el.setSelectionRange(pos, pos);
    } else {
      el.value = el.value.slice(0, caret) + insert + el.value.slice(caret);
      const pos = caret + insert.length;
      el.setSelectionRange(pos, pos);
    }
    // Pin the mentioned note into chat context (survives note switches).
    if (!this.files.some((f) => f.path === file.path)) {
      this.files = [...this.files, file].slice(0, MAX_FILES);
    }
    this.pinnedPaths.add(file.path);
    this.contextLabel = labelForFiles(this.files);
    this.contextCache = null;
    this.renderContextChip();
    this.renderChips();
    this.persistState();
    this.hideMentionPopup();
    this.autoGrowInput();
    el.focus();
  }

  private hideMentionPopup(): void {
    this.mentionEl?.remove();
    this.mentionEl = null;
    this.mentionItems = [];
  }

  /** One morphing control: Send when idle, Stop while the model runs. */
  private setSendRunning(running: boolean): void {
    const btn = this.sendBtn;
    if (!btn) return;
    if (running) {
      btn.disabled = false;
      btn.textContent = tRaw("ai.askQa.stop");
      btn.classList.remove("ai-sch-btn-primary");
      btn.classList.add("ai-ask-send--stop");
    } else {
      btn.textContent = tRaw("ai.askQa.send");
      btn.classList.add("ai-sch-btn-primary");
      btn.classList.remove("ai-ask-send--stop");
      btn.disabled = !this.inputEl?.value.trim();
    }
  }

  /** Composer chip row: pinned notes + removable editor selection. */
  private renderChips(): void {
    const row = this.chipsRowEl;
    if (!row) return;
    row.empty();

    for (const file of this.files) {
      const pinned = this.pinnedPaths.has(file.path);
      const item = row.createDiv({
        cls: `ai-ask-chip ai-ask-chip--note${pinned ? " is-pinned" : ""}`,
      });
      item.createSpan({ text: file.basename, cls: "ai-ask-chip-text" });
      const pinLabel = pinned ? tRaw("ai.askQa.ctxUnpin") : tRaw("ai.askQa.ctxPin");
      const pin = item.createEl("button", {
        cls: `ai-ask-chip-pin${pinned ? " is-active" : ""}`,
        text: "📌",
        attr: {
          type: "button",
          "aria-pressed": pinned ? "true" : "false",
          "aria-label": pinLabel,
          title: pinLabel,
        },
      });
      pin.addEventListener("click", () => this.togglePin(file));
      const x = item.createEl("button", {
        cls: "ai-ask-chip-x",
        text: "✕",
        attr: {
          type: "button",
          "aria-label": tRaw("ai.askQa.ctxRemove"),
          title: tRaw("ai.askQa.ctxRemove"),
        },
      });
      x.addEventListener("click", () => this.removeFile(file));
    }

    if (this.files.length > 1) {
      const clear = row.createEl("button", {
        cls: "ai-ask-chip-clear-all",
        text: tRaw("ai.askQa.ctxClearAll"),
        attr: { type: "button", title: tRaw("ai.askQa.ctxClearAll") },
      });
      clear.addEventListener("click", () => this.clearContext());
    }

    if (this.selection) {
      const chip = row.createDiv({ cls: "ai-ask-chip ai-ask-chip--sel" });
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
        text: "✕",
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

  /** Compact style dropdown in the header (open / brainstorm / advisor). */
  private renderStylePicker(): void {
    const row = this.styleRowEl;
    if (!row) return;
    row.empty();
    const btn = row.createEl("button", {
      cls: "ai-ask-style-menu-btn",
      attr: {
        type: "button",
        title: tRaw("ai.askQa.styleLabel"),
        "aria-label": tRaw("ai.askQa.styleLabel"),
      },
    });
    btn.createSpan({ text: tRaw(STYLE_LABEL_KEY[this.chatStyle]) });
    btn.createSpan({ cls: "ai-ask-style-menu-caret", text: "▾" });
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      const menu = new Menu();
      const styles: ChatStyle[] = ["open", "brainstorm", "advisor"];
      for (const id of styles) {
        const active = id === this.chatStyle;
        menu.addItem((item) => {
          item
            .setTitle(`${active ? "● " : ""}${tRaw(STYLE_LABEL_KEY[id])}`)
            .setDisabled(false)
            .onClick(() => {
              if (this.chatStyle === id) return;
              this.chatStyle = id;
              persistChatStyle(this.app, id);
              this.renderStylePicker();
            });
        });
      }
      menu.showAtMouseEvent(e);
    });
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

    const vaultBtn = row.createEl("button", {
      cls: `ai-sch-btn ai-ask-bar-btn ai-ask-websearch-btn${this.vaultRetrieveOn ? " is-active" : ""}`,
      text: "\u{1F4DA}",
      attr: {
        type: "button",
        title: tRaw("ai.askQa.vaultRetrieveHint"),
        "aria-pressed": this.vaultRetrieveOn ? "true" : "false",
      },
    });
    vaultBtn.addEventListener("click", () => {
      this.vaultRetrieveOn = !this.vaultRetrieveOn;
      settings.update((s) => ({ ...s, aiVaultRetrieveEnabled: this.vaultRetrieveOn }));
      writeChatOption(this.app, { aiVaultRetrieveEnabled: this.vaultRetrieveOn });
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

  /** Undo control for the last write-tool batch (create/update/delete/notes). */
  private renderUndoButton(): void {
    const el = this.undoBtnEl;
    if (!el) return;
    el.empty();
    if (!this.lastToolUndo) {
      el.addClass("mcp-hidden");
      return;
    }
    el.removeClass("mcp-hidden");
    const btn = el.createEl("button", {
      cls: "ai-sch-btn ai-sch-btn-ghost ai-ask-bar-btn",
      text: tRaw("ai.askQa.toolsUndo"),
      attr: { type: "button", title: tRaw("ai.askQa.toolsUndoHint") },
    });
    btn.addEventListener("click", () => {
      const undo = this.lastToolUndo;
      this.lastToolUndo = null;
      this.renderUndoButton();
      void undo?.();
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
   * Auto-retrieve top vault notes for this message and inject them into the
   * prompt. Saves the model a search_notes/read_note tool round-trip.
   */
  private async gatherVaultContext(
    text: string,
    noteContext?: string,
  ): Promise<string> {
    if (!this.vaultRetrieveOn) return "";
    const exclude = new Set<string>(this.files.map((f) => f.path));
    // Query = the user's words, lightly grounded in the attached note topic.
    const topic = (noteContext || "").split(/\n/).slice(0, 3).join(" ");
    const query = `${text} ${topic}`.trim().slice(0, 400);

    try {
      const { context, paths } = await retrieveVaultContext({
        files: this.app.vault.getMarkdownFiles().map((f) => ({
          path: f.path,
          basename: f.basename,
          mtime: f.stat?.mtime,
        })),
        read: (f) => {
          const file = this.app.vault.getMarkdownFiles().find((x) => x.path === f.path);
          return file
            ? this.app.vault.cachedRead(file)
            : Promise.resolve("");
        },
        query,
        excludePaths: exclude,
        limit: 3,
        maxCharsPerNote: 1200,
      });
      if (!context) return "";
      this.setStatus(`${tRaw("ai.askQa.vaultRetrieved")}: ${paths.length}`, "idle");
      return context;
    } catch {
      return "";
    }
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

      // Perplexity-style deep read: pull main text of the top hits so the
      // model answers from page content, not just search snippets.
      // Hard budget — a dead host must not stall the chat for minutes.
      this.setStatus(tRaw("ai.askQa.webReading"), "busy");
      let pages: Array<{ url: string; title?: string; text: string }> = [];
      try {
        pages = await withTimeout(
          fetchTopPages(
            results.map((r) => r.url),
            { maxPages: 2, maxChars: 2500, signal, timeoutMs: 6000 },
          ),
          10_000,
          signal,
        );
      } catch (e) {
        if ((e as Error)?.name === "AbortError" || signal?.aborted) throw e;
        pages = [];
      }

      this.setStatus(
        `${tRaw("ai.askQa.webSearch")}: ${results.length}${pages.length ? ` + ${pages.length} ${tRaw("ai.askQa.webPagesRead")}` : ""}`,
        "idle",
      );
      return formatSearchContext(results, queries.slice(0, 2).join(" | "), pages);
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
    for (let i = 0; i < this.messages.length; i++) {
      const m = this.messages[i];
      this.appendBubble(el, m.role, m.text, false, m.thinking, m.tools, m.usage, m.toolResults, i);
    }
    el.scrollTop = el.scrollHeight;
  }

  /** Load a user message into the composer and drop later turns on the next send. */
  private editUserMessage(index: number): void {
    if (this.isRunning) return;
    const msg = this.messages[index];
    if (!msg || msg.role !== "user") return;
    if (this.inputEl) {
      this.inputEl.value = msg.text;
      this.autoGrowInput();
      this.inputEl.focus();
    }
    this.pendingEditIndex = index;
    this.setStatus(tRaw("ai.askQa.editPending"), "idle");
  }

  /** Drop the assistant reply (and later turns) and re-run the turn after the last user message. */
  private async regenerateAssistant(index: number): Promise<void> {
    if (this.isRunning) return;
    const msg = this.messages[index];
    if (!msg || msg.role !== "assistant") return;

    // Walk back to the user prompt that produced this reply.
    let userIndex = index - 1;
    while (userIndex >= 0 && this.messages[userIndex].role !== "user") userIndex--;
    if (userIndex < 0) return;

    this.messages = this.messages.slice(0, index); // keep through user, drop this answer
    this.persistState();
    this.renderMessages();
    await this.runTurn();
  }

  private beginStream(): void {
    const el = this.messagesEl;
    if (!el) return;
    // Model label goes ABOVE the messages field, not inside the bubble
    this.refreshModelCaption();
    this.liveToolsEl = null;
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
    toolResults?: string[],
    msgIndex?: number,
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
      const toolsEl = col.createDiv({
        cls: "ai-ask-msg-tools",
        text: `🔧 ${tRaw("ai.askQa.toolsUsed", { names: tools.join(", ") })}`,
      });
      if (toolResults?.length) {
        const list = toolsEl.createEl("ul", { cls: "ai-ask-msg-tools-list" });
        for (const line of toolResults) {
          list.createEl("li", { cls: "ai-ask-msg-tools-li", text: line });
        }
      }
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
    this.mountMsgActions(body, role, text, msgIndex);
  }

  /** Right-click menu for a whole message: copy / edit / regenerate / to note / rewrite. */
  private mountMsgActions(
    body: HTMLElement,
    role: "user" | "assistant",
    text: string,
    msgIndex?: number,
  ): void {
    body.addEventListener("contextmenu", (e) => {
      const view = body.ownerDocument.defaultView ?? window;
      const sel = view.getSelection()?.toString().trim() || "";
      if (sel) {
        this.showSelectionMenu(e, sel);
        return;
      }
      this.showMessageMenu(e, role, text, msgIndex);
    });
  }

  private showMessageMenu(
    e: MouseEvent,
    role: "user" | "assistant",
    text: string,
    msgIndex?: number,
  ): void {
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
    if (role === "user" && msgIndex != null && !this.isRunning) {
      menu.addItem((item) => {
        item
          .setTitle(tRaw("ai.askQa.actEdit"))
          .setIcon("pencil")
          .onClick(() => this.editUserMessage(msgIndex));
      });
    }
    if (role === "assistant" && msgIndex != null && !this.isRunning) {
      menu.addItem((item) => {
        item
          .setTitle(tRaw("ai.askQa.actRegenerate"))
          .setIcon("refresh-cw")
          .onClick(() => void this.regenerateAssistant(msgIndex));
      });
    }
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
      aiChatDisabledTools?: string[];
      ollamaContextSize?: number;
    };
    if (!opts.ollamaEnabled) {
      new Notice(tRaw("ai.needOllama"));
      return;
    }

    this.hideMentionPopup();
    const trimmed = text.slice(0, MAX_MSG_CHARS);

    if (this.pendingEditIndex != null) {
      // Edit-in-place: keep earlier turns, replace the edited user message, drop the rest.
      const idx = Math.max(0, Math.min(this.pendingEditIndex, this.messages.length - 1));
      this.messages = this.messages.slice(0, idx);
      this.messages.push({ role: "user", text: trimmed });
      this.pendingEditIndex = null;
    } else {
      this.messages.push({ role: "user", text: trimmed });
    }
    this.persistState();
    if (this.inputEl) {
      this.inputEl.value = "";
      this.autoGrowInput();
    }
    await this.runTurn();
  }

  /** Stream one assistant turn for `this.messages` ending with a user message. */
  private async runTurn(): Promise<void> {
    if (this.isRunning) return;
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
      aiChatDisabledTools?: string[];
      ollamaContextSize?: number;
    };
    if (!opts.ollamaEnabled) {
      new Notice(tRaw("ai.needOllama"));
      return;
    }
    const text = this.messages[this.messages.length - 1]?.text ?? "";
    if (!text.trim()) return;

    this.isRunning = true;
    this.abort = new AbortController();
    this.setSendRunning(true);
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
      const vaultContext = await this.gatherVaultContext(text, context);

      const blocks: string[] = [];
      if (context) blocks.push(`Note context:\n${context}`);
      if (vaultContext) blocks.push(vaultContext);
      if (webContext) blocks.push(webContext);
      blocks.push(text);
      const userContent = blocks.join("\n\n");

      const toolsOn = opts.aiChatToolsEnabled !== false;
      const enabledTools = toolsOn ? filterEnabledTools(opts.aiChatDisabledTools) : [];
      const systemPrompt = buildChatSystemPrompt({
        style: this.chatStyle,
        about: opts.userAbout,
        tone: opts.aiTone,
        extraPrompt: opts.aiChatSystemPrompt,
        aiLabel: this.aiLabel,
        defaultAiLabel: tRaw("ai.askQa.ai"),
        toolsOn: enabledTools.length > 0,
        webSearchOn: this.webSearchOn,
        webOutcome: webContext ? "ok" : this.lastWebOutcome,
        vaultRetrieved: Boolean(vaultContext),
      });

      // Prior turns travel as real role messages — flattening them into one user
      // payload lost role semantics and degraded multi-turn answers.
      const chatMessages: AiChatMessage[] = [
        { role: "system", content: systemPrompt },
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

      const agent = await runChatAgent({
        app: this.app,
        conn,
        model,
        messages: chatMessages,
        toolsOn: enabledTools.length > 0,
        tools: enabledTools,
        signal: this.abort.signal,
        temperature,
        topP,
        maxTokens,
        contextSize: opts.ollamaContextSize || undefined,
        think: this.thinkingOn,
        onReasoning: onReasoningDelta,
        onDelta: onAnswerStart,
        onProgress: (stage) => {
          if (stage === "streaming" && this.thinkingOn) ensureThinkBlock();
        },
        onToolStart: (name) => {
          this.setStatus(tRaw("ai.askQa.toolRunning", { name }), "busy");
          this.appendLiveTool(name, "running");
        },
        onToolEnd: (name, summary) => {
          this.updateLiveTool(name, summary);
        },
        onToolRunning: (name) => {
          this.setStatus(tRaw("ai.askQa.toolRunning", { name }), "busy");
        },
      });

      this.lastToolUndo = agent.undo ?? null;
      if (agent.undo) this.renderUndoButton();

      this.messages.push({
        role: "assistant",
        text: agent.text.trim(),
        thinking: thinkingText.trim() || undefined,
        tools: agent.tools.length > 0 ? agent.tools : undefined,
        toolResults: agent.toolResults.length > 0 ? agent.toolResults : undefined,
        usage:
          agent.usage.totalTokens > 0 ||
          agent.usage.promptTokens > 0 ||
          agent.usage.completionTokens > 0
            ? agent.usage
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
      this.setSendRunning(false);
      this.inputEl?.focus();
    }
  }

  /** Live tool-call activity block inside the streaming bubble. */
  private ensureLiveToolsEl(): HTMLElement | null {
    const body = this.streamBodyEl;
    if (!body) return null;
    if (this.liveToolsEl && body.contains(this.liveToolsEl)) return this.liveToolsEl;
    this.liveToolsEl = body.createDiv({ cls: "ai-ask-live-tools" });
    return this.liveToolsEl;
  }

  private appendLiveTool(name: string, state: "running" | "done"): void {
    const host = this.ensureLiveToolsEl();
    if (!host) return;
    const row = host.createDiv({
      cls: `ai-ask-live-tool is-${state}`,
      attr: { "data-tool": name },
    });
    row.createSpan({ cls: "ai-ask-live-tool-icon", text: state === "done" ? "✓" : "…" });
    row.createSpan({ cls: "ai-ask-live-tool-name", text: name });
    row.createSpan({ cls: "ai-ask-live-tool-status", text: "" });
    const el = this.messagesEl;
    if (el) el.scrollTop = el.scrollHeight;
  }

  private updateLiveTool(name: string, summary: string): void {
    const host = this.liveToolsEl;
    if (!host) {
      this.appendLiveTool(name, "done");
      return;
    }
    const rows = host.querySelectorAll(".ai-ask-live-tool");
    let row: HTMLElement | null = null;
    for (const r of Array.from(rows)) {
      if ((r as HTMLElement).getAttribute("data-tool") === name) {
        row = r as HTMLElement;
        break;
      }
    }
    if (row) {
      row.classList.remove("is-running");
      row.classList.add("is-done");
      const icon = row.querySelector(".ai-ask-live-tool-icon");
      if (icon) icon.textContent = "✓";
      const status = row.querySelector(".ai-ask-live-tool-status");
      if (status) status.textContent = summary;
    } else {
      this.appendLiveTool(name, "done");
    }
    const el = this.messagesEl;
    if (el) el.scrollTop = el.scrollHeight;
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


