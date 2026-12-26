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
import { VIEW_TYPE_MOBILE_TASKS, VIEW_TYPE_TASKS } from "../constants";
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
import {
  filterEnabledTools,
  isCasualOrSimpleQuery,
  isSelfContainedTaskOrCalendarCommand,
  referencesOpenNote,
  selectToolsForTurn,
  applyPendingNoteEdits,
  type ChatPlanStep,
  type PendingNoteEdit,
} from "./aiChatTools";
import { formatDiffBadge } from "./noteEditVerify";
import { openChatPicker } from "./ChatPickerModal";
import { openChatInfoModal } from "./ChatInfoModal";
import { openChatToolsModal } from "./ChatToolsModal";
import {
  openNoteEditPreviewModal,
  type NoteEditPreviewModal,
} from "./NoteEditPreviewModal";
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
  shouldSkipPreTurnWebSearch,
  type SearchPlan,
  type WebSearchResult,
} from "./webSearch";
import { fetchTopPages, withTimeout } from "./pageFetch";
import {
  hasExplicitVaultIntent,
  retrieveVaultContext,
  shouldSkipVaultAutoRetrieve,
} from "./vaultSearch";
import { errorMessage } from "../utils/sanitize";
import { renderInline, renderMarkdown, renderStreamingMarkdown } from "../ui/markdown";
import {
  showModelCaption,
  showAgentProgress,
  updateAgentProgress,
  removeAgentProgress,
  formatElapsedSeconds,
} from "../ui/typingDots";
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
  type ChatNoteEditMeta,
  type ChatPlanStepMeta,
} from "./aiChatStorage";

const MAX_CONTEXT_CHARS = 40000;
const MAX_CONTEXT_NOTE_CHARS = 20000;
const MAX_AUTO_NOTE_CHARS = 6000;
const MAX_FILES = 12;
const MAX_MSG_CHARS = 6000;
const MAX_SELECTION_CHARS = 8000;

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
  private planNoteEditsOn: boolean;
  private analystModeOn: boolean;
  /** Per-message undo handlers keyed by ChatMsg object (persists across re-renders in session). */
  private msgToolUndo = new WeakMap<ChatMsg, () => Promise<void>>();
  /** Pending unapplied Plan → Apply note edits keyed by ChatMsg object. */
  private pendingPlansByMsg = new WeakMap<ChatMsg, PendingNoteEdit[]>();
  /** Currently open note preview modal (if any) so switching chat / applying closes it cleanly. */
  private activePreviewModal: NoteEditPreviewModal | null = null;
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
  /** Snapshots of attached notes already injected in full during this runtime chat. */
  private injectedNoteStamps = new Map<string, InjectedNoteStamp>();
  /** Tracks which user message carried each full note injection so history truncation invalidates stale stamps. */
  private injectedNoteMsgByPath = new Map<string, ChatMsg>();
  /** Auto-followed Obsidian active-tab note paths (not explicitly pinned / @-mentioned / asked). */
  private autoFollowedPaths = new Set<string>();
  /** Auto-retrieved vault notes already injected into the active history window (prevents turn-to-turn duplication). */
  private injectedVaultStamps = new Map<string, { mtime: number; length: number; msg: ChatMsg }>();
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
      this.autoFollowedPaths.clear();
    } else {
      this.files = files ? files.slice(0, MAX_FILES) : resolveActiveFiles(app);
      this.contextLabel = label || labelForFiles(this.files);
      if (!files) {
        for (const f of this.files) {
          if (!this.pinnedPaths.has(f.path)) this.autoFollowedPaths.add(f.path);
        }
      }
    }
    const opts = get(settings) as {
      userName?: string;
      aiName?: string;
      aiChatStyle?: ChatStyle;
      aiWebSearchEnabled?: boolean;
      aiVaultRetrieveEnabled?: boolean;
      aiChatThinking?: boolean;
      aiPlanNoteEdits?: boolean;
      aiChatAnalystMode?: boolean;
    };
    this.userLabel = (opts.userName || "").trim() || tRaw("ai.askQa.you");
    this.aiLabel = (opts.aiName || "").trim() || tRaw("ai.askQa.ai");
    this.chatStyle = resolveChatStyle(opts.aiChatStyle);
    this.webSearchOn = opts.aiWebSearchEnabled === true;
    this.vaultRetrieveOn = opts.aiVaultRetrieveEnabled !== false;
    this.thinkingOn = opts.aiChatThinking === true;
    this.planNoteEditsOn = opts.aiPlanNoteEdits !== false;
    this.analystModeOn = opts.aiChatAnalystMode === true;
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
    this.activePreviewModal?.close();
    this.activePreviewModal = null;
    this.injectedNoteStamps.clear();
    this.injectedNoteMsgByPath.clear();
    this.injectedVaultStamps.clear();
    this.msgToolUndo = new WeakMap();
    this.pendingPlansByMsg = new WeakMap();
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
      this.autoFollowedPaths.clear();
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
    this.activePreviewModal?.close();
    this.activePreviewModal = null;
    this.messages = [];
    this.injectedNoteStamps.clear();
    this.injectedNoteMsgByPath.clear();
    this.injectedVaultStamps.clear();
    this.msgToolUndo = new WeakMap();
    this.pendingPlansByMsg = new WeakMap();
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
    this.activePreviewModal?.close();
    this.activePreviewModal = null;
    this.injectedNoteStamps.clear();
    this.injectedNoteMsgByPath.clear();
    this.injectedVaultStamps.clear();
    this.msgToolUndo = new WeakMap();
    this.pendingPlansByMsg = new WeakMap();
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
        .setTitle(`＋ ${tRaw("ai.askQa.newChat")}`)
        .setIcon("plus")
        .onClick(() => this.newChat());
    });
    menu.addSeparator();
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

  private openInfoModal(): void {
    const voiceOn =
      (get(settings) as { voiceControlEnabled?: boolean }).voiceControlEnabled !== false;
    openChatInfoModal(this.app, {
      modes: {
        webSearchOn: this.webSearchOn,
        vaultRetrieveOn: this.vaultRetrieveOn,
        thinkingOn: this.thinkingOn,
        planNoteEditsOn: this.planNoteEditsOn,
        analystModeOn: this.analystModeOn,
        voiceOn,
      },
    });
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
    const infoBtn = actions.createEl("button", {
      cls: "ai-sch-btn ai-ask-icon-btn ai-ask-info-btn",
      text: "ℹ",
      attr: {
        type: "button",
        title: tRaw("ai.askQa.infoTitle"),
        "aria-label": tRaw("ai.askQa.infoTitle"),
      },
    });
    infoBtn.addEventListener("click", () => this.openInfoModal());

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
    this.activePreviewModal?.close();
    this.activePreviewModal = null;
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
  setContext(files?: TFile[], label?: string, opts?: { autoFollowed?: boolean }): void {
    const incoming = files ? files.slice(0, MAX_FILES) : resolveActiveFiles(this.app);
    const prevPaths = new Set(this.files.map((f) => f.path));
    this.files = mergeContextFiles(this.files, this.pinnedPaths, incoming);
    if (opts?.autoFollowed === true) {
      for (const f of incoming) {
        if (!this.pinnedPaths.has(f.path)) this.autoFollowedPaths.add(f.path);
      }
    } else if (opts?.autoFollowed === false || files) {
      for (const f of incoming) {
        this.autoFollowedPaths.delete(f.path);
      }
    } else {
      for (const f of incoming) {
        if (!this.pinnedPaths.has(f.path)) this.autoFollowedPaths.add(f.path);
      }
    }
    const activePaths = new Set(this.files.map((f) => f.path));
    for (const p of [...this.autoFollowedPaths]) {
      if (!activePaths.has(p)) this.autoFollowedPaths.delete(p);
    }
    for (const p of prevPaths) {
      if (!activePaths.has(p)) {
        this.injectedNoteStamps.delete(p);
        this.injectedNoteMsgByPath.delete(p);
      }
    }
    this.contextLabel = label || labelForFiles(this.files);
    this.contextCache = null;
    this.renderContextChip();
    this.onContextChange?.(this.files, this.contextLabel);
    this.renderChips();
    this.persistState();
  }

  /** True when at least one attached note/selection was explicitly pinned, @-mentioned, or chosen by the user. */
  hasExplicitNoteContext(): boolean {
    if (this.selection?.text?.trim()) return true;
    if (this.pinnedPaths.size > 0) return true;
    return this.files.some((f) => !this.autoFollowedPaths.has(f.path));
  }

  /** Drop the whole note context — pinned included (chat keeps the conversation). */
  private clearContext(): void {
    this.files = [];
    this.pinnedPaths.clear();
    this.autoFollowedPaths.clear();
    this.injectedNoteStamps.clear();
    this.injectedNoteMsgByPath.clear();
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
    this.autoFollowedPaths.delete(file.path);
    this.injectedNoteStamps.delete(file.path);
    this.injectedNoteMsgByPath.delete(file.path);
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
    else {
      this.pinnedPaths.add(file.path);
      this.autoFollowedPaths.delete(file.path);
    }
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
    el.setCssProps({ height: "auto" });
    // Keep in sync with `max-height` on `.ai-ask-composer-shell .ai-ask-input`.
    const max = Math.min(420, Math.round(window.innerHeight * 0.45));
    el.setCssProps({ height: `${Math.min(el.scrollHeight, max)}px` });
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
      sttEngine?: SttPreference;
    };
    const local = hasLocalStt(opts);
    const engine = pickSttEngine({
      preference: opts.sttEngine,
      hasWasm: false,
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
            // Web Speech dies with `network` in Electron — fall back to local server.
            if (fatal && local) {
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
      };
      // Vosk (offline WASM) → local whisper-server.
      let text = "";
      let lastErr: string | undefined;

      if (opts.voskEnabled !== false) {
        try {
          this.setStatus(tRaw("ai.askQa.micTranscribing"), "busy");
          text = await transcribeWithVosk({
            blob,
            lang: opts.voskLang === "en" ? "en" : "ru",
            modelPath: opts.voskModelPath || undefined,
            modelUrl: opts.voskModelUrl || undefined,
            onProgress: (status) => this.setStatus(status, "busy"),
          });
        } catch (e) {
          lastErr = errorMessage(e);
          text = "";
        }
      }

      if (!text) {
        try {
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
        } catch (e) {
          lastErr = lastErr || errorMessage(e);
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
    this.autoFollowedPaths.delete(file.path);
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
    this.statusEl.setAttribute("data-kind", kind);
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

    const planBtn = row.createEl("button", {
      cls: `ai-sch-btn ai-ask-bar-btn ai-ask-websearch-btn${this.planNoteEditsOn ? " is-active" : ""}`,
      text: "\u{1F4CB}",
      attr: {
        type: "button",
        title: `${tRaw("ai.askQa.planModeBtn")} — ${tRaw("ai.askQa.planModeHint")}`,
        "aria-label": tRaw("ai.askQa.planModeBtn"),
        "aria-pressed": this.planNoteEditsOn ? "true" : "false",
      },
    });
    planBtn.addEventListener("click", () => {
      this.planNoteEditsOn = !this.planNoteEditsOn;
      settings.update((s) => ({ ...s, aiPlanNoteEdits: this.planNoteEditsOn }));
      writeChatOption(this.app, { aiPlanNoteEdits: this.planNoteEditsOn });
      this.renderBarToggles();
    });

    const analystBtn = row.createEl("button", {
      cls: `ai-sch-btn ai-ask-bar-btn ai-ask-websearch-btn ai-ask-analyst-btn${this.analystModeOn ? " is-active" : ""}`,
      text: "\u{1F52C}",
      attr: {
        type: "button",
        title: `${tRaw("ai.askQa.analystModeBtn")} — ${tRaw("ai.askQa.analystModeHint")}`,
        "aria-label": tRaw("ai.askQa.analystModeBtn"),
        "aria-pressed": this.analystModeOn ? "true" : "false",
      },
    });
    analystBtn.addEventListener("click", () => {
      this.analystModeOn = !this.analystModeOn;
      if (this.analystModeOn && !this.webSearchOn) {
        this.webSearchOn = true;
        settings.update((s) => ({ ...s, aiWebSearchEnabled: true, aiChatAnalystMode: true }));
        writeChatOption(this.app, { aiWebSearchEnabled: true, aiChatAnalystMode: true });
      } else {
        settings.update((s) => ({ ...s, aiChatAnalystMode: this.analystModeOn }));
        writeChatOption(this.app, { aiChatAnalystMode: this.analystModeOn });
      }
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
   * prompt. Skips task/calendar/math/code/web commands, avoids mixing unrelated
   * auto-open note tabs into the search query, and deduplicates notes already
   * injected earlier in the active history window.
   */
  private async gatherVaultContext(
    text: string,
    noteContext?: string,
    opts?: { explicitNoteContext?: boolean; currentUserMsg?: ChatMsg },
  ): Promise<string> {
    if (!this.vaultRetrieveOn) return "";
    if (shouldSkipVaultAutoRetrieve(text)) return "";

    const explicitVault = hasExplicitVaultIntent(text);
    const exclude = new Set<string>(this.files.map((f) => f.path));
    const allMdFiles = this.app.vault.getMarkdownFiles();
    const fileByPath = new Map(allMdFiles.map((f) => [f.path, f]));
    for (const [injectedPath, stamp] of this.injectedVaultStamps) {
      const file = fileByPath.get(injectedPath);
      if (file && (file.stat?.mtime ?? 0) === stamp.mtime) {
        exclude.add(injectedPath);
      }
    }

    // Only ground a short follow-up in noteContext when the note was explicitly attached (never auto-followed background tabs).
    const trimmedText = (text || "").trim();
    const allowTopic =
      Boolean(opts?.explicitNoteContext) &&
      Boolean(noteContext?.trim()) &&
      !isSelfContainedTaskOrCalendarCommand(trimmedText) &&
      (trimmedText.length <= 50 ||
        /^(?:а\s+|как\s+это|что\s+насч[её]т|сравни|как\s+соотносится)/i.test(trimmedText));
    const topic = allowTopic ? (noteContext || "").split(/\n/).slice(0, 3).join(" ") : "";
    const query = `${trimmedText} ${topic}`.trim().slice(0, 400);

    try {
      const { context, paths } = await retrieveVaultContext({
        files: allMdFiles.map((f) => ({
          path: f.path,
          basename: f.basename,
          mtime: f.stat?.mtime,
        })),
        read: (f) => {
          const file = fileByPath.get(f.path);
          return file ? this.app.vault.cachedRead(file) : Promise.resolve("");
        },
        query,
        excludePaths: exclude,
        limit: explicitVault ? 3 : 2,
        maxCharsPerNote: explicitVault ? 1200 : 900,
      });
      if (!context) return "";
      if (opts?.currentUserMsg) {
        for (const p of paths) {
          const f = fileByPath.get(p);
          if (!f) continue;
          try {
            const content = await this.app.vault.cachedRead(f);
            this.injectedVaultStamps.set(p, {
              mtime: typeof f.stat?.mtime === "number" ? f.stat.mtime : 0,
              length: content.length,
              msg: opts.currentUserMsg,
            });
          } catch {
            /* skip unreadable */
          }
        }
      }
      this.setStatus(`${tRaw("ai.askQa.vaultRetrieved")}: ${paths.length}`, "idle");
      return context;
    } catch {
      return "";
    }
  }

  /**
   * Optionally fetch web results and prepend them to the user payload.
   * Skips pre-turn planner & search when the request is a task/calendar/note/math/code
   * command, contains an explicit URL, or explicitly calls for web/analysis tools.
   * Failures degrade to no context; set lastWebOutcome so the system prompt can phrase
   * the web-access note correctly.
   */
  private async gatherWebContext(
    text: string,
    signal?: AbortSignal,
    noteContext?: string,
    history?: string,
    opts?: { vaultIntent?: boolean; explicitNoteContext?: boolean },
  ): Promise<string> {
    if (!this.webSearchOn) {
      this.lastWebOutcome = "off";
      return "";
    }
    // Skip pre-turn web search in Analyst Mode, on explicit URLs, or when the message is clearly
    // a task/calendar/note/vault/math/code/tool-driven command that does not need pre-fetched web pages.
    const safeNoteCtx = opts?.explicitNoteContext ? noteContext : "";
    if (
      this.analystModeOn ||
      shouldSkipPreTurnWebSearch(text, {
        vaultIntent: opts?.vaultIntent,
        analystMode: this.analystModeOn,
      })
    ) {
      this.lastWebOutcome = "skipped";
      this.setStatus("");
      return "";
    }

    this.setStatus(tRaw("ai.askQa.webPlanning"), "busy");
    let queries: string[] = [];
    try {
      const plan = await this.planWebQueries(text, safeNoteCtx, history, signal);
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
      const q = buildSearchQuery(text, safeNoteCtx, history);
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
      this.appendBubble(el, m.role, m.text, false, m.thinking, m.tools, m.usage, m.toolResults, i, m);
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
    const row = el.createDiv({
      cls: "ai-ask-msg ai-ask-msg--assistant is-streaming-row",
    });
    const avatar = row.createDiv({ cls: "ai-ask-msg-avatar" });
    avatar.createSpan({ text: "✨" });
    const col = row.createDiv({ cls: "ai-ask-msg-col" });
    col.createDiv({ cls: "ai-ask-msg-who", text: this.aiLabel });
    this.streamBodyEl = col.createDiv({ cls: "ai-ask-msg-body is-streaming has-live-layout" });
    showAgentProgress(this.streamBodyEl, { statusText: tRaw("ai.askQa.agentConnecting") });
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
    msgObj?: ChatMsg,
  ): void {
    const row = host.createDiv({
      cls: `ai-ask-msg ai-ask-msg--${role}${streaming ? " is-streaming-row" : ""}`,
    });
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
        showAgentProgress(body, { statusText: tRaw("ai.askQa.agentWaiting") });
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

    // Model-authored step plan (expandable step chips) saved on completed messages.
    if (role === "assistant" && msgObj?.planSteps?.length && !streaming) {
      this.renderMessagePlanSteps(col, msgObj.planSteps);
    }

    // Transparent note edits: clickable edited-note chips, +N/-M diff stats,
    // markdown integrity warnings, per-message Undo, and Plan → Apply card.
    if (role === "assistant" && msgObj && !streaming) {
      const pendingPlan = this.pendingPlansByMsg.get(msgObj);
      if (pendingPlan && pendingPlan.length > 0) {
        this.renderPendingPlanCard(col, msgObj, pendingPlan);
      }
      const noteEdits = msgObj.noteEdits;
      const hasUndo = this.msgToolUndo.has(msgObj);
      if (noteEdits?.length || hasUndo) {
        this.renderNoteEditsBlock(col, msgObj, noteEdits ?? [], hasUndo);
      }
    }

    // Quick jump to the Task list when AI created/updated tasks in this reply.
    if (
      role === "assistant" &&
      !streaming &&
      tools?.some((t) => AI_TASK_MUTATION_TOOLS.has(t)) &&
      !(msgObj?.noteEdits?.length && msgObj.noteEdits.every((e) => e.undone) && !this.msgToolUndo.has(msgObj))
    ) {
      const openTasksBtn = col.createEl("button", {
        cls: "ai-sch-btn ai-sch-btn-ghost ai-ask-open-tasks-btn",
        attr: {
          type: "button",
          title: tRaw("ai.askQa.openTasksListHint"),
        },
      });
      openTasksBtn.createSpan({ cls: "ai-ask-open-tasks-icon", text: "📋" });
      openTasksBtn.createSpan({ text: tRaw("ai.askQa.openTasksList") });
      openTasksBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.openTasksView();
      });
    }

    // Actionable analytical report bar: save report to a note or turn findings into tasks.
    const isAnalyticalReply =
      role === "assistant" &&
      !streaming &&
      text.trim().length >= 80 &&
      Boolean(
        tools?.some((t) => ANALYSTICAL_TOOLS.has(t)) ||
          (this.analystModeOn && tools?.length),
      );
    if (isAnalyticalReply) {
      const actionsBar = col.createDiv({ cls: "ai-ask-report-actions" });
      const saveReportBtn = actionsBar.createEl("button", {
        cls: "ai-sch-btn ai-sch-btn-ghost ai-ask-report-action-btn",
        attr: {
          type: "button",
          title: tRaw("ai.askQa.saveReportToNoteHint"),
        },
      });
      saveReportBtn.createSpan({ text: `📝 ${tRaw("ai.askQa.saveReportToNote")}` });
      saveReportBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        void this.saveAnalysisReportToNote(text, saveReportBtn);
      });

      const makeTasksBtn = actionsBar.createEl("button", {
        cls: "ai-sch-btn ai-sch-btn-ghost ai-ask-report-action-btn",
        attr: {
          type: "button",
          title: tRaw("ai.askQa.tasksFromAnalysis"),
        },
      });
      makeTasksBtn.createSpan({ text: `✅ ${tRaw("ai.askQa.tasksFromAnalysis")}` });
      makeTasksBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const prompt = tRaw("ai.askQa.tasksFromAnalysisPrompt");
        if (!this.isRunning) {
          this.sendText(prompt);
        } else {
          this.prefill(prompt);
        }
      });
    }

    // Collapsible tool activity summary — hidden by default, expandable on click.
    if (role === "assistant" && tools?.length) {
      this.renderToolsSummaryAccordion(col, tools, toolResults);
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

  /** Render collapsible tool-activity accordion (collapsed by default, expands on click). */
  private renderToolsSummaryAccordion(
    col: HTMLElement,
    tools: ReadonlyArray<string>,
    toolResults?: ReadonlyArray<string>,
  ): void {
    const toolsEl = col.createDiv({ cls: "ai-ask-msg-tools is-collapsed" });
    const items = buildToolActivitySummary(tools, toolResults);
    const groupedNames = groupToolNameCounts(tools);
    const hasDetails = items.length > 0;

    const toggle = toolsEl.createEl("button", {
      cls: "ai-ask-msg-tools-toggle",
      attr: {
        type: "button",
        "aria-expanded": "false",
        title: tRaw("ai.askQa.toolsToggleHint"),
      },
    });
    toggle.createSpan({ cls: "ai-ask-msg-tools-icon", text: "🔧" });

    const pills = toggle.createSpan({ cls: "ai-ask-msg-tools-pills" });
    for (const { name, count } of groupedNames) {
      pills.createSpan({
        cls: "ai-ask-tool-pill",
        text: count > 1 ? `${name} ×${count}` : name,
      });
    }

    if (hasDetails) {
      const meta = toggle.createSpan({ cls: "ai-ask-msg-tools-meta" });
      meta.createSpan({
        cls: "ai-ask-msg-tools-count",
        text: String(items.length),
      });
      const caret = meta.createSpan({ cls: "ai-ask-msg-tools-caret", text: "▸" });

      const body = toolsEl.createDiv({ cls: "ai-ask-msg-tools-body is-collapsed" });
      body.hidden = true;
      const list = body.createEl("ul", { cls: "ai-ask-msg-tools-list" });
      for (const item of items) {
        const li = list.createEl("li", {
          cls: `ai-ask-msg-tools-li is-${item.kind}`,
          attr: item.title ? { title: item.title } : undefined,
        });
        li.createSpan({ cls: "ai-ask-msg-tools-li-icon", text: item.icon });
        li.createSpan({ cls: "ai-ask-msg-tools-li-text", text: item.text });
        if (item.count && item.count > 1) {
          li.createSpan({ cls: "ai-ask-msg-tools-li-count", text: `×${item.count}` });
        }
      }

      toggle.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const nowCollapsed = !toolsEl.hasClass("is-collapsed");
        toolsEl.toggleClass("is-collapsed", nowCollapsed);
        body.toggleClass("is-collapsed", nowCollapsed);
        body.hidden = nowCollapsed;
        toggle.setAttribute("aria-expanded", nowCollapsed ? "false" : "true");
        caret.textContent = nowCollapsed ? "▸" : "▾";
      });
    }
  }

  /** Render saved model-authored step plan as interactive expandable chips on a finished message. */
  private renderMessagePlanSteps(col: HTMLElement, steps: ReadonlyArray<ChatPlanStepMeta>): void {
    let expandedId: string | null = null;
    const host = col.createDiv({ cls: "ai-ask-msg-plan" });
    const draw = () => {
      renderPlanStepsWidget(host, steps, {
        expandedId,
        onToggleStep: (stepId) => {
          expandedId = expandedId === stepId ? null : stepId;
          draw();
        },
      });
    };
    draw();
  }

  /** Activate the Task list view showing the newly created/updated tasks. */
  private openTasksView(): void {
    const ws = this.app.workspace;
    const isMobile = typeof window !== "undefined" && window.innerWidth <= 768;
    const viewType = isMobile ? VIEW_TYPE_MOBILE_TASKS : VIEW_TYPE_TASKS;
    try {
      const existing = ws.getLeavesOfType(viewType);
      if (existing.length > 0) {
        void ws.revealLeaf(existing[0]);
        return;
      }
      const leaf = ws.getLeaf("tab");
      if (leaf) {
        void leaf.setViewState({ type: viewType, active: true });
        void ws.revealLeaf(leaf);
      }
    } catch {
      /* workspace unavailable in unit tests */
    }
  }

  /** Open a created/edited vault note in Obsidian (falls back silently if deleted). */
  private openEditedNote(path: string): void {
    const clean = path.trim();
    if (!clean) return;
    const vaultAny = this.app.vault as unknown as {
      getAbstractFileByPath?: (p: string) => unknown;
    };
    const file = vaultAny.getAbstractFileByPath?.(clean) ?? null;
    if (!file) return;
    const leaf = this.app.workspace.getLeaf(false);
    void leaf.openFile(file as TFile);
  }

  /** Save an analytical report reply directly into a dated markdown note in the vault. */
  private async saveAnalysisReportToNote(
    reportText: string,
    btn?: HTMLButtonElement,
  ): Promise<void> {
    try {
      // Derive a clean filename from the first heading or recent user question.
      const headingMatch = /^#{1,3}\s+(.+)$/m.exec(reportText);
      const recentUser = [...this.messages].reverse().find((m) => m.role === "user")?.text ?? "";
      const rawTopic = (headingMatch?.[1] || recentUser || "AI Анализ")
        .replace(/https?:\/\/\S+/gi, "")
        .replace(/[\\/:*?"<>|#^[\]]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 64) || "AI Анализ";
      const stamp = new Date().toISOString().slice(0, 16).replace("T", " ").replace(/:/g, "-");
      const baseName = `${rawTopic} — ${stamp}`;
      const targetPath = normalizePath(`${baseName}.md`);
      const file = await this.app.vault.create(targetPath, `${reportText.trim()}\n`);
      new Notice(tRaw("ai.askQa.reportSavedToNote", { path: file.path }));
      if (btn) {
        btn.empty();
        btn.createSpan({ text: `✓ ${file.basename.slice(0, 32)}` });
        btn.disabled = true;
      }
    } catch (e) {
      new Notice(errorMessage(e));
    }
  }

  /** Render clickable edited-note chips, +N/−M diff stats, integrity warnings, and per-message Undo. */
  private renderNoteEditsBlock(
    col: HTMLElement,
    msg: ChatMsg,
    noteEdits: ReadonlyArray<ChatNoteEditMeta>,
    hasUndo: boolean,
  ): void {
    const box = col.createDiv({ cls: "ai-ask-msg-edits" });
    const anyUndone = noteEdits.length > 0 && noteEdits.every((e) => e.undone);
    if (anyUndone) box.addClass("is-undone");

    if (noteEdits.length > 0) {
      const header = box.createDiv({ cls: "ai-ask-msg-edits-head" });
      header.createSpan({
        cls: "ai-ask-msg-edits-title",
        text: `📝 ${tRaw("ai.askQa.noteEditsTitle")}`,
      });
      if (hasUndo && !anyUndone) {
        const undoBtn = header.createEl("button", {
          cls: "ai-sch-btn ai-sch-btn-ghost ai-ask-msg-edit-undo",
          text: `↶ ${tRaw("ai.askQa.noteEditUndo")}`,
          attr: { type: "button", title: tRaw("ai.askQa.noteEditUndo") },
        });
        undoBtn.addEventListener("click", () => {
          void this.undoEditsForMsg(msg);
        });
      }

      const list = box.createDiv({ cls: "ai-ask-msg-edits-list" });
      const allWarnings: string[] = [];
      for (const edit of noteEdits) {
        const chip = list.createEl("button", {
          cls: `ai-ask-note-edit-chip${edit.undone ? " is-undone" : ""}`,
          attr: { type: "button", title: `${tRaw("ai.askQa.noteOpenHint")}: ${edit.path}` },
        });
        const icon = edit.action === "created" ? "＋" : edit.action === "appended" ? "↳" : "✎";
        const baseName = edit.path.replace(/\.md$/i, "").split("/").pop() || edit.path;
        chip.createSpan({ cls: "ai-ask-note-edit-icon", text: icon });
        chip.createSpan({ cls: "ai-ask-note-edit-name", text: baseName });
        const badge = formatDiffBadge(edit);
        if (badge) {
          chip.createSpan({
            cls: "ai-ask-note-edit-diff",
            text: badge,
          });
        }
        chip.addEventListener("click", () => this.openEditedNote(edit.path));
        if (edit.warnings?.length) allWarnings.push(...edit.warnings);
      }

      if (allWarnings.length > 0) {
        const warnBox = box.createDiv({ cls: "ai-ask-edit-warnings" });
        warnBox.createSpan({
          cls: "ai-ask-edit-warnings-label",
          text: `⚠ ${tRaw("ai.askQa.integrityWarn")}: `,
        });
        warnBox.createSpan({ text: allWarnings.slice(0, 4).join("; ") });
      }
    } else if (hasUndo && !anyUndone) {
      const undoBtn = box.createEl("button", {
        cls: "ai-sch-btn ai-sch-btn-ghost ai-ask-msg-edit-undo",
        text: `↶ ${tRaw("ai.askQa.noteEditUndo")}`,
        attr: { type: "button", title: tRaw("ai.askQa.noteEditUndo") },
      });
      undoBtn.addEventListener("click", () => {
        void this.undoEditsForMsg(msg);
      });
    }
  }

  /** Render interactive Plan → Apply preview card for unapplied note edits. */
  private renderPendingPlanCard(
    col: HTMLElement,
    msg: ChatMsg,
    plan: ReadonlyArray<PendingNoteEdit>,
  ): void {
    const card = col.createDiv({ cls: "ai-ask-plan-card" });
    const head = card.createDiv({ cls: "ai-ask-plan-head" });
    head.createSpan({
      cls: "ai-ask-plan-title",
      text: `📋 ${tRaw("ai.askQa.planTitle")} (${plan.length})`,
    });

    const list = card.createDiv({ cls: "ai-ask-plan-list" });
    plan.forEach((edit, idx) => {
      const item = list.createDiv({ cls: "ai-ask-plan-item" });
      const row = item.createDiv({ cls: "ai-ask-plan-item-row" });
      const nameBtn = row.createEl("button", {
        cls: "ai-ask-note-edit-chip",
        attr: {
          type: "button",
          title: `${tRaw("ai.askQa.planPreviewBtn")}: ${edit.path}`,
        },
      });
      const baseName = edit.path.replace(/\.md$/i, "").split("/").pop() || edit.path;
      nameBtn.createSpan({ cls: "ai-ask-note-edit-name", text: baseName });
      const badge = formatDiffBadge(edit);
      if (badge) nameBtn.createSpan({ cls: "ai-ask-note-edit-diff", text: badge });
      nameBtn.addEventListener("click", () => this.openNoteEditPreview(msg, idx));

      if (edit.preview) {
        const previewLines = item.createDiv({ cls: "ai-ask-plan-preview" });
        for (const line of edit.preview.split("\n")) {
          const trimmed = line.trimStart();
          const lineCls = trimmed.startsWith("+")
            ? "ai-ask-plan-preview-line is-add"
            : trimmed.startsWith("-") || trimmed.startsWith("−")
              ? "ai-ask-plan-preview-line is-remove"
              : "ai-ask-plan-preview-line";
          previewLines.createDiv({ cls: lineCls, text: line });
        }
      }
      if (edit.warnings.length > 0) {
        item.createDiv({
          cls: "ai-ask-edit-warnings",
          text: `⚠ ${tRaw("ai.askQa.integrityWarn")}: ${edit.warnings.slice(0, 3).join("; ")}`,
        });
      }
    });

    const actions = card.createDiv({ cls: "ai-ask-plan-actions" });
    const previewBtn = actions.createEl("button", {
      cls: "ai-sch-btn ai-sch-btn-ghost ai-ask-plan-preview-btn",
      text: `👁 ${tRaw("ai.askQa.planPreviewBtn")}`,
      attr: { type: "button" },
    });
    previewBtn.addEventListener("click", () => {
      this.openNoteEditPreview(msg, 0);
    });

    const applyBtn = actions.createEl("button", {
      cls: "ai-sch-btn ai-sch-btn-primary ai-ask-plan-apply",
      text: `✓ ${tRaw("ai.askQa.planApply")}`,
      attr: { type: "button" },
    });
    applyBtn.addEventListener("click", () => {
      void this.applyPendingPlanForMsg(msg);
    });
    const cancelBtn = actions.createEl("button", {
      cls: "ai-sch-btn ai-sch-btn-ghost ai-ask-plan-cancel",
      text: tRaw("ai.askQa.planCancel"),
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => {
      this.cancelPendingPlanForMsg(msg);
    });
  }

  private openNoteEditPreview(msg: ChatMsg, initialIndex = 0): void {
    const plan = this.pendingPlansByMsg.get(msg);
    if (!plan || plan.length === 0) return;
    this.activePreviewModal?.close();
    this.activePreviewModal = openNoteEditPreviewModal(this.app, {
      edits: plan,
      initialIndex,
      onApply: async (editsToApply) => {
        await this.applyPendingPlanForMsg(msg, editsToApply);
      },
      onCancel: () => {
        this.cancelPendingPlanForMsg(msg);
      },
    });
  }

  private async applyPendingPlanForMsg(
    msg: ChatMsg,
    overridePlan?: ReadonlyArray<PendingNoteEdit>,
  ): Promise<void> {
    if (this.isRunning) return;
    this.activePreviewModal?.close();
    this.activePreviewModal = null;
    const existingPlan = this.pendingPlansByMsg.get(msg);
    if (!existingPlan || existingPlan.length === 0) return;
    const plan = overridePlan && overridePlan.length > 0 ? overridePlan : existingPlan;
    const appliedPaths = new Set(plan.map((p) => p.path));
    const remaining = existingPlan.filter((p) => !appliedPaths.has(p.path));
    if (remaining.length > 0) {
      this.pendingPlansByMsg.set(msg, remaining);
    } else {
      this.pendingPlansByMsg.delete(msg);
    }

    const res = await applyPendingNoteEdits(this.app, plan);
    this.injectedNoteStamps.clear();
    this.injectedNoteMsgByPath.clear();
    if (res.applied.length > 0) {
      const existing = msg.noteEdits ?? [];
      msg.noteEdits = [
        ...existing,
        ...res.applied.map((a) => ({
          path: a.path,
          action: a.action,
          added: a.added,
          removed: a.removed,
          ...(a.warnings.length > 0 ? { warnings: a.warnings } : {}),
        })),
      ];
      if (res.undo) {
        const prevUndo = this.msgToolUndo.get(msg);
        this.msgToolUndo.set(
          msg,
          prevUndo
            ? async () => {
                await res.undo?.();
                await prevUndo();
              }
            : res.undo,
        );
        this.lastToolUndo = async () => {
          await this.undoEditsForMsg(msg, false);
        };
        this.renderUndoButton();
      }
      new Notice(tRaw("ai.askQa.planApplied", { count: String(res.applied.length) }));
    }
    if (res.errors.length > 0) {
      new Notice(res.errors.join("; "));
    }
    this.persistState();
    this.renderMessages();
  }

  private cancelPendingPlanForMsg(msg: ChatMsg): void {
    this.activePreviewModal?.close();
    this.activePreviewModal = null;
    this.pendingPlansByMsg.delete(msg);
    new Notice(tRaw("ai.askQa.planCancelled"));
    this.renderMessages();
  }

  private async undoEditsForMsg(msg: ChatMsg, notify = true): Promise<void> {
    const undoFn = this.msgToolUndo.get(msg);
    this.msgToolUndo.delete(msg);
    if (undoFn) {
      await undoFn();
      this.injectedNoteStamps.clear();
    }
    if (msg.noteEdits?.length) {
      msg.noteEdits = msg.noteEdits.map((e) => ({ ...e, undone: true }));
    }
    if (notify) new Notice(tRaw("ai.askQa.noteEditUndone"));
    this.persistState();
    this.renderMessages();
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

  private async loadContext(opts?: { maxNoteChars?: number; currentUserMsg?: ChatMsg }): Promise<string> {
    const parts: string[] = [];
    let total = 0;
    const maxNoteChars = opts?.maxNoteChars ?? MAX_CONTEXT_NOTE_CHARS;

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
        const res = formatAttachedNoteContext({
          path: file.path,
          content,
          mtime: file.stat?.mtime,
          alreadyInjected: this.injectedNoteStamps.get(file.path),
          maxNoteChars,
        });
        if (total + res.text.length > MAX_CONTEXT_CHARS) break;
        parts.push(res.text);
        total += res.text.length;
        this.injectedNoteStamps.set(file.path, res.stamp);
        if (opts?.currentUserMsg) {
          this.injectedNoteMsgByPath.set(file.path, opts.currentUserMsg);
        }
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
      this.injectedNoteStamps.clear();
      this.injectedNoteMsgByPath.clear();
      this.injectedVaultStamps.clear();
      this.msgToolUndo = new WeakMap();
      this.pendingPlansByMsg = new WeakMap();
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
      userName?: string;
      aiUseUserName?: boolean;
      userAbout?: string;
      aiTone?: string;
      aiCreatorName?: string;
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
    const currentUserMsg = this.messages[this.messages.length - 1];
    const text = currentUserMsg?.text ?? "";
    if (!text.trim()) return;

    this.isRunning = true;
    this.abort = new AbortController();
    this.setSendRunning(true);
    this.root.addClass("scanning", "generating");
    this.setStatus("");
    this.renderMessages();
    this.beginStream();

    try {
      const toolsOn = opts.aiChatToolsEnabled !== false;
      const allEnabledTools = toolsOn ? filterEnabledTools(opts.aiChatDisabledTools) : [];
      const isPureCasual = !this.analystModeOn && isCasualOrSimpleQuery(text);
      const explicitNoteContext = this.hasExplicitNoteContext();
      const hasAttachedNotes = this.files.length > 0;
      const priorMsgs = this.messages.slice(0, -1).filter((m) => m.text.trim());

      // Invalidate note/vault stamps whose carrying message fell out of the sliding history window,
      // was compacted, or aged past the intact recent window in a trimmed conversation.
      if (this.injectedNoteStamps.size > 0 || this.injectedVaultStamps.size > 0) {
        const preRetention = buildChatHistoryMessagesWithMeta(priorMsgs, {
          replayToolHistory: toolsOn && !isPureCasual,
          keepRecentReasoning: this.thinkingOn,
        }).retention;
        const intactWindowStart = Math.max(0, priorMsgs.length - 4);
        const isStampStale = (msg: ChatMsg): boolean => {
          const idx = priorMsgs.indexOf(msg);
          if (idx < 0) return true;
          if (!preRetention.keptIndices.has(idx) || preRetention.compactedUserIndices.has(idx)) return true;
          if (preRetention.wasTrimmed && idx < intactWindowStart) return true;
          return false;
        };
        for (const [path, msg] of this.injectedNoteMsgByPath) {
          if (isStampStale(msg)) {
            this.injectedNoteStamps.delete(path);
            this.injectedNoteMsgByPath.delete(path);
          }
        }
        for (const [path, entry] of this.injectedVaultStamps) {
          if (isStampStale(entry.msg)) {
            this.injectedVaultStamps.delete(path);
          }
        }
      }

      const useNoteContext =
        !isPureCasual &&
        shouldUseAttachedNoteContext(text, {
          explicitNoteContext,
          hasAttachedNotes,
          alreadyInjectedInChat: this.injectedNoteStamps.size > 0,
        });
      const context = useNoteContext
        ? await this.loadContext({
            maxNoteChars: explicitNoteContext ? MAX_CONTEXT_NOTE_CHARS : MAX_AUTO_NOTE_CHARS,
            currentUserMsg,
          })
        : "";
      const priorUserTexts = priorMsgs
        .filter((m) => m.role === "user" && m.text.trim())
        .map((m) => m.text);
      const vaultIntent = hasExplicitVaultIntent(text);
      const skipPreWeb =
        isPureCasual ||
        !this.webSearchOn ||
        shouldSkipPreTurnWebSearch(text, {
          vaultIntent,
          analystMode: this.analystModeOn,
        });
      let recentHistoryForWeb = "";
      if (!skipPreWeb) {
        const tail = priorMsgs
          .slice(-4)
          .map((m) => `${m.role === "user" ? this.userLabel : this.aiLabel}: ${m.text}`)
          .join("\n\n");
        recentHistoryForWeb = tail.slice(-800);
      }
      const webContext = skipPreWeb
        ? ((this.lastWebOutcome = this.webSearchOn && !isPureCasual ? "skipped" : "off"), "")
        : await this.gatherWebContext(
            text,
            this.abort.signal,
            context,
            recentHistoryForWeb,
            { vaultIntent, explicitNoteContext },
          );
      const vaultContext = isPureCasual
        ? ""
        : await this.gatherVaultContext(text, context, {
            explicitNoteContext,
            currentUserMsg,
          });

      const blocks: string[] = [];
      if (context) blocks.push(`Note context:\n${context}`);
      if (vaultContext) blocks.push(vaultContext);
      if (webContext) blocks.push(webContext);
      blocks.push(text);
      const userContent = blocks.join("\n\n");

      const selected =
        toolsOn && !isPureCasual
          ? selectToolsForTurn({
              userText: text,
              priorUserTexts,
              hasAttachedNotes,
              explicitNoteContext,
              autoFollowedNote: hasAttachedNotes && !explicitNoteContext,
              webSearchOn: this.webSearchOn,
              vaultRetrieved: Boolean(vaultContext),
              disabledTools: opts.aiChatDisabledTools,
              analystMode: this.analystModeOn,
            })
          : { tools: [], narrowed: true, groups: [] };
      const enabledTools = selected.tools;
      const pluginManifest = (
        this.app as unknown as {
          plugins?: {
            getPlugin?: (id: string) => {
              manifest?: { name?: string; author?: string; authorUrl?: string };
            } | null;
          };
        }
      ).plugins?.getPlugin?.("worklife-calendar")?.manifest;
      const useUserName = opts.aiUseUserName !== false;
      const systemPrompt = buildChatSystemPrompt({
        style: this.chatStyle,
        about: opts.userAbout,
        tone: opts.aiTone,
        extraPrompt: opts.aiChatSystemPrompt,
        userName: useUserName ? opts.userName : undefined,
        useUserName,
        creatorName: opts.aiCreatorName || pluginManifest?.author,
        creatorUrl: pluginManifest?.authorUrl,
        pluginName: pluginManifest?.name,
        aiLabel: this.aiLabel,
        defaultAiLabel: tRaw("ai.askQa.ai"),
        toolsOn: enabledTools.length > 0,
        webSearchOn: this.webSearchOn,
        planNoteEditsOn: this.planNoteEditsOn,
        analystMode: this.analystModeOn,
        webOutcome: webContext ? "ok" : this.lastWebOutcome,
        vaultRetrieved: Boolean(vaultContext),
        userText: text,
        activeGroups: selected.groups,
        hasEnableTools: enabledTools.some((t) => t.name === "enable_tools"),
        hasUpdatePlan: enabledTools.some((t) => t.name === "update_plan"),
        hasNoteWriteTools: enabledTools.some(
          (t) =>
            t.name === "create_note" ||
            t.name === "append_note" ||
            t.name === "edit_note" ||
            t.name === "replace_in_note",
        ),
        webToolsActive:
          selected.groups.includes("web") || enabledTools.some((t) => t.name === "web_search"),
      });

      // Prior turns travel as real role messages — bounded by a sliding window so long chats stay compact.
      const historyBuild = buildChatHistoryMessagesWithMeta(priorMsgs, {
        replayToolHistory: enabledTools.length > 0,
        keepRecentReasoning: this.thinkingOn,
      });
      const chatMessages: AiChatMessage[] = [
        { role: "system", content: systemPrompt },
        ...historyBuild.messages,
        { role: "user", content: userContent },
      ];

      // Live streaming layout inside the assistant bubble:
      // [thinking block (optional)] → [compact live tool steps] → [streamed answer text / typing dots].
      let thinkBlock: HTMLElement | null = null;
      let thinkTextEl: HTMLElement | null = null;
      let livePlanEl: HTMLElement | null = null;
      let answerEl: HTMLElement | null = null;
      let currentPlanSteps: ChatPlanStep[] = [];
      let expandedPlanStepId: string | null = null;
      let userPickedPlanStep = false;
      let pendingThink = "";
      let thinkingText = "";
      let thinkRaf = 0;
      let pendingAnswerText = "";
      let lastRenderedStreamText = "";
      let answerRaf = 0;
      let liveLayoutReady = false;
      const turnStartedAt = Date.now();
      let currentAgentPhrase = tRaw("ai.askQa.agentConnecting");
      let currentAgentStep = 0;
      let hasToolRound = false;
      const elapsedLabel = (): string => {
        const sec = Math.floor((Date.now() - turnStartedAt) / 1000);
        if (sec < 1) return "";
        const shortUnit = get(locale) === "ru" ? "с" : "s";
        return formatElapsedSeconds(sec, shortUnit);
      };
      const renderProgressInBubble = (phrase: string, stepNum = currentAgentStep) => {
        currentAgentPhrase = phrase;
        const target = answerEl && this.streamBodyEl?.contains(answerEl) ? answerEl : this.streamBodyEl;
        if (!target) return;
        const stepText =
          stepNum > 0 ? tRaw("ai.askQa.agentStep", { n: String(stepNum) }) : "";
        showAgentProgress(target, {
          statusText: currentAgentPhrase,
          stepText,
          elapsedText: elapsedLabel(),
        });
      };
      const timerId = window.setInterval(() => {
        const target = answerEl && this.streamBodyEl?.contains(answerEl) ? answerEl : this.streamBodyEl;
        if (target && target.querySelector(".ai-answer-progress")) {
          updateAgentProgress(target, { elapsedText: elapsedLabel() });
        }
      }, 1000);

      const liveToolSteps = new Map<
        string,
        { running: number; done: number; lastSummary: string; lastArgs?: Record<string, unknown>; planned?: boolean }
      >();
      const liveToolOrder: string[] = [];

      const scheduleRaf = (fn: () => void): number => {
        if (typeof window.requestAnimationFrame === "function") {
          return window.requestAnimationFrame(fn);
        }
        fn();
        return 0;
      };
      const cancelRaf = (id: number): void => {
        if (id && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(id);
        }
      };
      const scrollToBottom = () => {
        const el = this.messagesEl;
        if (el) el.scrollTop = el.scrollHeight;
      };
      const ensureLiveLayout = (): HTMLElement | null => {
        const body = this.streamBodyEl;
        if (!body) return null;
        if (!liveLayoutReady) {
          liveLayoutReady = true;
          body.addClass("has-thinking");
          body.addClass("has-live-layout");
          body.empty();
        }
        return body;
      };
      const ensureAnswerEl = (): HTMLElement | null => {
        const body = ensureLiveLayout();
        if (!body) return null;
        if (!answerEl || !body.contains(answerEl)) {
          const existingProgress = body.querySelector(".ai-answer-progress") as HTMLElement | null;
          if (existingProgress) {
            // First text delta arrived directly from beginStream(): wrap cleanly into answerEl without flicker.
            body.empty();
            answerEl = body.createDiv({ cls: "ai-ask-thinking-answer" });
            answerEl.appendChild(existingProgress);
          } else {
            answerEl = body.createDiv({ cls: "ai-ask-thinking-answer" });
          }
        }
        return answerEl;
      };
      const ensureLiveToolsInLayout = (): HTMLElement | null => {
        const body = ensureLiveLayout();
        if (!body) return null;
        if (!this.liveToolsEl || !body.contains(this.liveToolsEl)) {
          this.liveToolsEl = body.createDiv({ cls: "ai-ask-live-tools" });
        }
        // Keep deterministic order: thinkBlock → livePlanEl → liveToolsEl → answerEl.
        if (answerEl && body.contains(answerEl)) {
          body.insertBefore(this.liveToolsEl, answerEl);
        } else {
          body.appendChild(this.liveToolsEl);
        }
        return this.liveToolsEl;
      };
      const ensureLivePlanInLayout = (): HTMLElement | null => {
        const body = ensureLiveLayout();
        if (!body) return null;
        if (!livePlanEl || !body.contains(livePlanEl)) {
          livePlanEl = body.createDiv({ cls: "ai-ask-live-plan" });
        }
        // Insert below thinkBlock (if any) and above liveToolsEl / answerEl.
        if (this.liveToolsEl && body.contains(this.liveToolsEl)) {
          body.insertBefore(livePlanEl, this.liveToolsEl);
        } else if (answerEl && body.contains(answerEl)) {
          body.insertBefore(livePlanEl, answerEl);
        } else {
          body.appendChild(livePlanEl);
        }
        return livePlanEl;
      };
      const activeAutoPlanStepId = (): string | null => {
        if (userPickedPlanStep) return expandedPlanStepId;
        const inProg = currentPlanSteps.find((s) => s.status === "in_progress");
        if (inProg) return inProg.id;
        for (let i = currentPlanSteps.length - 1; i >= 0; i--) {
          if (currentPlanSteps[i].status === "done") return currentPlanSteps[i].id;
        }
        return null;
      };
      const renderLivePlan = () => {
        if (currentPlanSteps.length === 0) {
          livePlanEl?.remove();
          livePlanEl = null;
          return;
        }
        const host = ensureLivePlanInLayout();
        if (!host) return;
        const effectiveExpandedId = activeAutoPlanStepId();
        renderPlanStepsWidget(host, currentPlanSteps, {
          expandedId: effectiveExpandedId,
          onToggleStep: (stepId) => {
            userPickedPlanStep = true;
            expandedPlanStepId = effectiveExpandedId === stepId ? null : stepId;
            renderLivePlan();
          },
        });
        scrollToBottom();
      };
      const PLAN_NOTE_TOOLS = new Set([
        "create_note",
        "append_note",
        "edit_note",
        "replace_in_note",
        "set_frontmatter",
      ]);
      const renderLiveTools = () => {
        const host = ensureLiveToolsInLayout();
        if (!host) return;
        host.empty();
        for (const name of liveToolOrder) {
          const st = liveToolSteps.get(name);
          if (!st) continue;
          const isRunning = st.running > 0;
          const total = st.running + st.done;
          const isPlanned = Boolean(st.planned);
          const row = host.createDiv({
            cls: `ai-ask-live-tool ${isRunning ? "is-running" : "is-done"}${isPlanned ? " is-planned" : ""}`,
            attr: { "data-tool": name },
          });
          row.createSpan({
            cls: "ai-ask-live-tool-icon",
            text: isRunning ? "…" : isPlanned ? "📋" : "✓",
          });
          const label = isPlanned ? `${name} (${tRaw("ai.askQa.planModeBtn").toLowerCase()})` : name;
          row.createSpan({
            cls: "ai-ask-live-tool-name",
            text: total > 1 ? `${label} ×${total}` : label,
          });
          const statusText = isRunning ? "" : st.lastSummary.slice(0, 90);
          if (statusText) {
            row.createSpan({ cls: "ai-ask-live-tool-status", text: statusText });
          }
        }
        scrollToBottom();
      };

      const flushThink = () => {
        thinkRaf = 0;
        if (!this.isRunning || !thinkTextEl || !pendingThink) return;
        thinkTextEl.appendText(pendingThink);
        pendingThink = "";
        scrollToBottom();
      };
      const flushAnswer = () => {
        answerRaf = 0;
        if (!this.isRunning || !this.streamBodyEl) return;
        const target = answerEl;
        if (!target || !pendingAnswerText) return;
        if (pendingAnswerText === lastRenderedStreamText && target.hasClass("is-streaming-text")) {
          return;
        }
        lastRenderedStreamText = pendingAnswerText;
        removeAgentProgress(target);
        target.addClass("is-streaming-text");
        renderStreamingMarkdown(target, pendingAnswerText);
        // Answer text is visibly streaming in the bubble — keep bottom status bar clean.
        this.setStatus("");
        scrollToBottom();
      };
      const ensureThinkBlock = () => {
        if (thinkBlock) return;
        const body = ensureLiveLayout();
        if (!body) return;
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
        // Keep thinking block above liveToolsEl and answerEl.
        if (body.firstChild) body.insertBefore(thinkBlock, body.firstChild);
        ensureAnswerEl();
        if (answerEl && !answerEl.hasChildNodes()) {
          renderProgressInBubble(tRaw("ai.askQa.agentThinking"));
        }
      };
      const onReasoningDelta = (delta: string) => {
        // Toggle OFF hides reasoning completely — a backend that streams
        // reasoning_content anyway must not resurrect the «Размышления…» block.
        if (!this.thinkingOn) return;
        ensureThinkBlock();
        pendingThink += delta;
        thinkingText += delta;
        if (!answerEl?.hasClass("is-streaming-text")) {
          renderProgressInBubble(tRaw("ai.askQa.agentThinking"));
        }
        if (!thinkRaf) thinkRaf = scheduleRaf(flushThink);
      };
      const onAnswerDelta = (_delta: string, full: string) => {
        if (thinkRaf) {
          cancelRaf(thinkRaf);
          thinkRaf = 0;
          flushThink();
        }
        if (thinkBlock && !thinkBlock.hasClass("is-collapsed")) {
          thinkBlock.addClass("is-collapsed");
        }
        const target = ensureAnswerEl();
        if (!full.trim()) {
          renderProgressInBubble(
            hasToolRound ? tRaw("ai.askQa.agentProcessingTools") : tRaw("ai.askQa.agentWaiting"),
          );
          return;
        }
        if (target) {
          removeAgentProgress(target);
          target.removeClass("ai-answer-progress-host");
        }
        pendingAnswerText = full;
        if (!answerRaf) answerRaf = scheduleRaf(flushAnswer);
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

      let agent: Awaited<ReturnType<typeof runChatAgent>>;
      try {
        agent = await runChatAgent({
          app: this.app,
          conn,
          model,
          messages: chatMessages,
          toolsOn: enabledTools.length > 0,
          tools: enabledTools,
          allEnabledTools,
          dryRunNoteEdits: this.planNoteEditsOn,
          signal: this.abort.signal,
          temperature,
          topP,
          maxTokens,
          contextSize: opts.ollamaContextSize || undefined,
          think: this.thinkingOn,
          onReasoning: onReasoningDelta,
          onDelta: onAnswerDelta,
          onProgress: (stage) => {
            if (stage === "connecting") {
              renderProgressInBubble(tRaw("ai.askQa.agentConnecting"));
            } else if (stage === "streaming") {
              if (this.thinkingOn) ensureThinkBlock();
              if (!answerEl?.hasClass("is-streaming-text")) {
                const phrase = hasToolRound
                  ? tRaw("ai.askQa.agentProcessingTools")
                  : this.thinkingOn
                    ? tRaw("ai.askQa.agentThinking")
                    : tRaw("ai.askQa.agentWaiting");
                renderProgressInBubble(phrase);
              }
            }
          },
          onToolStart: (name, args) => {
            hasToolRound = true;
            currentAgentStep += 1;
            const isPlannedTool = this.planNoteEditsOn && PLAN_NOTE_TOOLS.has(name);
            const toolPhrase = describeAgentToolStatus(name, args, { planMode: this.planNoteEditsOn });
            if (!answerEl?.hasClass("is-streaming-text")) {
              this.setStatus(toolPhrase, "busy");
            }
            cancelRaf(answerRaf);
            answerRaf = 0;
            pendingAnswerText = "";
            lastRenderedStreamText = "";
            const target = ensureAnswerEl();
            if (target) {
              target.empty();
              target.removeClass("is-streaming-text");
            }
            if (!liveToolSteps.has(name)) liveToolOrder.push(name);
            const cur = liveToolSteps.get(name) ?? { running: 0, done: 0, lastSummary: "" };
            cur.running += 1;
            cur.lastArgs = args;
            if (isPlannedTool) cur.planned = true;
            liveToolSteps.set(name, cur);
            renderLiveTools();
            renderProgressInBubble(toolPhrase, currentAgentStep);
          },
          onToolEnd: (name, summary) => {
            const cur = liveToolSteps.get(name) ?? { running: 0, done: 0, lastSummary: "" };
            cur.running = Math.max(0, cur.running - 1);
            cur.done += 1;
            cur.lastSummary = summary;
            liveToolSteps.set(name, cur);
            renderLiveTools();
            const nextRunning = liveToolOrder.find((n) => (liveToolSteps.get(n)?.running ?? 0) > 0);
            if (nextRunning) {
              const nextSt = liveToolSteps.get(nextRunning);
              renderProgressInBubble(
                describeAgentToolStatus(nextRunning, nextSt?.lastArgs, { planMode: this.planNoteEditsOn }),
                currentAgentStep,
              );
            } else if (!answerEl?.hasClass("is-streaming-text")) {
              renderProgressInBubble(tRaw("ai.askQa.agentProcessingTools"), currentAgentStep);
            }
          },
          onToolRunning: (name, args) => {
            if (!answerEl?.hasClass("is-streaming-text")) {
              this.setStatus(
                describeAgentToolStatus(name, args, { planMode: this.planNoteEditsOn }),
                "busy",
              );
            }
          },
          onPlanUpdate: (steps) => {
            currentPlanSteps = steps;
            if (expandedPlanStepId && !steps.some((s) => s.id === expandedPlanStepId)) {
              expandedPlanStepId = null;
            }
            renderLivePlan();
          },
        });
      } finally {
        window.clearInterval(timerId);
        cancelRaf(answerRaf);
        answerRaf = 0;
        cancelRaf(thinkRaf);
        thinkRaf = 0;
      }

      const persistedPlanSteps = agent.planSteps?.length
        ? agent.planSteps.map((s) => ({
            id: s.id,
            title: s.title,
            status: s.status,
            ...(s.action ? { action: s.action } : {}),
            ...(s.result ? { result: s.result } : {}),
            ...(s.detail && s.detail !== s.action ? { detail: s.detail } : {}),
            ...(s.tools?.length ? { tools: s.tools } : {}),
          }))
        : undefined;
      const noteEditsMeta = buildNoteEditMetas(agent.noteEdits);
      const assistantMsg: ChatMsg = {
        role: "assistant",
        text: agent.text.trim(),
        thinking: thinkingText.trim() || undefined,
        ...(agent.reasoningContent
          ? { reasoning_content: agent.reasoningContent.slice(0, 800) }
          : {}),
        tools: agent.tools.filter((t) => t !== "enable_tools").length > 0
          ? agent.tools.filter((t) => t !== "enable_tools")
          : undefined,
        toolResults: agent.toolResults.length > 0 ? agent.toolResults : undefined,
        ...(agent.toolTrace?.length ? { toolTrace: agent.toolTrace } : {}),
        ...(persistedPlanSteps?.length ? { planSteps: persistedPlanSteps } : {}),
        ...(noteEditsMeta?.length ? { noteEdits: noteEditsMeta } : {}),
        usage:
          agent.usage.totalTokens > 0 ||
          agent.usage.promptTokens > 0 ||
          agent.usage.completionTokens > 0
            ? agent.usage
            : undefined,
      };
      this.messages.push(assistantMsg);

      if (agent.undo) {
        this.msgToolUndo.set(assistantMsg, agent.undo);
        this.lastToolUndo = async () => {
          await this.undoEditsForMsg(assistantMsg, false);
        };
        this.renderUndoButton();
      } else {
        this.lastToolUndo = null;
        this.renderUndoButton();
      }
      if (agent.pendingEdits?.length) {
        this.pendingPlansByMsg.set(assistantMsg, agent.pendingEdits);
      }

      // If any live write tool modified a note during this turn, force the next turn
      // to re-read attached note content in full so the model never sees stale text.
      if (
        !this.planNoteEditsOn &&
        (agent.tools.some((name) => HISTORY_WRITE_TOOLS.has(name)) ||
          agent.toolTrace?.some((t) => HISTORY_WRITE_TOOLS.has(t.name)))
      ) {
        this.injectedNoteStamps.clear();
      }
      this.persistState();
      this.streamBodyEl = null;
      this.liveToolsEl = null;
      this.renderMessages();
      this.renderTokenCounter();
      this.mountSourceList();
      this.setStatus("");
      if (agent.pendingEdits?.length && this.root?.isConnected) {
        this.openNoteEditPreview(assistantMsg, 0);
      }
    } catch (e) {
      // A killed request can surface as AbortError or as a plain network error
      // depending on which layer noticed first — trust the signal over the name.
      if ((e as Error)?.name === "AbortError" || this.abort?.signal.aborted) {
        this.setStatus("");
        this.streamBodyEl = null;
        this.liveToolsEl = null;
        this.renderMessages();
      } else {
        const msg = errorMessage(e);
        this.setStatus(tRaw("ai.error", { error: msg }), "error");
        new Notice(tRaw("ai.error", { error: msg }));
        this.streamBodyEl = null;
        this.liveToolsEl = null;
        this.renderMessages();
      }
    } finally {
      this.lastWebSources = [];
      this.isRunning = false;
      this.abort = null;
      this.root.removeClass("scanning", "generating");
      if (this.statusEl?.hasClass("busy")) {
        this.setStatus("");
      }
      this.setSendRunning(false);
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

/** Strip in-memory undo closures from agent note edits for persistence on ChatMsg. */
export function buildNoteEditMetas(
  edits: ReadonlyArray<{ path: string; action: "created" | "edited" | "appended"; added: number; removed: number; warnings?: string[] }> | undefined,
): ChatNoteEditMeta[] | undefined {
  if (!edits || edits.length === 0) return undefined;
  return edits.map((e) => ({
    path: e.path,
    action: e.action,
    added: e.added,
    removed: e.removed,
    ...(e.warnings?.length ? { warnings: e.warnings } : {}),
  }));
}

export interface InjectedNoteStamp {
  mtime: number;
  length: number;
}

/**
 * Format an attached note for injection into the current turn. When the exact
 * same note (same mtime + length) was already sent earlier in this active chat,
 * return a 1-line pointer instead of re-sending up to 20KB on every follow-up.
 */
export function formatAttachedNoteContext(opts: {
  path: string;
  content: string;
  mtime?: number;
  alreadyInjected?: InjectedNoteStamp;
  maxNoteChars?: number;
}): { text: string; skippedUnchanged: boolean; stamp: InjectedNoteStamp } {
  const maxNoteChars = opts.maxNoteChars ?? MAX_CONTEXT_NOTE_CHARS;
  const mtime = typeof opts.mtime === "number" ? opts.mtime : 0;
  const stamp: InjectedNoteStamp = { mtime, length: opts.content.length };

  if (
    opts.alreadyInjected &&
    stamp.length > 0 &&
    opts.alreadyInjected.length === stamp.length &&
    opts.alreadyInjected.mtime === stamp.mtime
  ) {
    return {
      text: `### ${opts.path} (unchanged — full content was already provided earlier in this conversation; call read_note if you need to re-check lines)\n`,
      skippedUnchanged: true,
      stamp,
    };
  }

  const truncatedNote =
    opts.content.length > maxNoteChars
      ? `${opts.content.slice(0, maxNoteChars)}\n…[Note truncated to first ${maxNoteChars} of ${opts.content.length} chars — call read_note with offset/startLine/heading to read the rest.]`
      : opts.content;
  return {
    text: `### ${opts.path}\n${truncatedNote}\n`,
    skippedUnchanged: false,
    stamp,
  };
}

/**
 * Decide whether attached/open note content should be injected into the current turn.
 * Never injects on small talk, simple math, or standalone task/calendar commands.
 * Auto-followed background Obsidian tabs are injected only when the user explicitly refers
 * to the note/file/text or continues a short follow-up on a note already used in this chat.
 */
export function shouldUseAttachedNoteContext(
  text: string,
  opts: {
    explicitNoteContext: boolean;
    hasAttachedNotes: boolean;
    alreadyInjectedInChat?: boolean;
  },
): boolean {
  if (!opts.hasAttachedNotes) return false;
  const t = (text || "").trim();
  if (!t) return false;
  if (isCasualOrSimpleQuery(t)) return false;
  if (isSelfContainedTaskOrCalendarCommand(t)) return false;
  if (opts.explicitNoteContext) return true;
  if (referencesOpenNote(t)) return true;
  if (
    opts.alreadyInjectedInChat &&
    (t.length <= 64 || /^(?:а\s+|подробнее|детальнее|почему|как\s+именно|что\s+ещ[её]|продолжи|расскажи)/i.test(t))
  ) {
    return true;
  }
  return false;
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

const HISTORY_WRITE_TOOLS = new Set([
  "create_note",
  "append_note",
  "edit_note",
  "replace_in_note",
  "set_frontmatter",
  "delete_note",
  "rename_move_note",
  "create_task",
  "update_task",
  "delete_task",
  "complete_task",
  "analyze_sources",
]);

const AI_TASK_MUTATION_TOOLS = new Set([
  "create_task",
  "extract_tasks",
  "create_workout_plan",
  "update_task",
]);

const ANALYSTICAL_TOOLS = new Set(["analyze_sources", "analyze_data"]);

const HISTORY_WEB_TOOLS = new Set(["fetch_page", "fetch_pages", "follow_links", "web_search", "analyze_data"]);

/** Collapse repeated tool names into compact counts: `read_note ×4, fetch_pages ×3`. */
export function formatToolNamesSummary(tools: ReadonlyArray<string>): string {
  const counts = new Map<string, number>();
  const order: string[] = [];
  for (const raw of tools) {
    const name = raw.trim();
    if (!name) continue;
    if (!counts.has(name)) order.push(name);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return order
    .map((name) => {
      const n = counts.get(name) ?? 1;
      return n > 1 ? `${name} ×${n}` : name;
    })
    .join(", ");
}

/**
 * Select a compact subset of a turn's toolTrace for replay into follow-up turns:
 * prioritizes write actions & note reads over bulk web fetches, and enforces a
 * tight total character budget so history never explodes token usage.
 */
function selectCompactToolTrace(
  trace: NonNullable<ChatMsg["toolTrace"]>,
  maxCalls: number,
  maxTotalChars: number,
): Array<{ id: string; name: string; args: Record<string, unknown>; output: string }> {
  const selected: Array<{ entry: NonNullable<ChatMsg["toolTrace"]>[number]; origIdx: number; cap: number; prio: number }> = [];
  let webCount = 0;

  for (let idx = 0; idx < trace.length; idx++) {
    const entry = trace[idx];
    if (HISTORY_WRITE_TOOLS.has(entry.name)) {
      selected.push({ entry, origIdx: idx, cap: 600, prio: 0 });
    } else if (HISTORY_WEB_TOOLS.has(entry.name)) {
      webCount += 1;
      if (webCount <= 3) {
        selected.push({ entry, origIdx: idx, cap: 450, prio: 2 });
      }
    } else {
      selected.push({ entry, origIdx: idx, cap: 900, prio: 1 });
    }
  }

  // Keep highest-priority (writes & note reads first), then restore chronological order.
  selected.sort((a, b) => a.prio - b.prio || b.origIdx - a.origIdx);
  const picked = selected.slice(0, maxCalls).sort((a, b) => a.origIdx - b.origIdx);

  let budget = maxTotalChars;
  const out: Array<{ id: string; name: string; args: Record<string, unknown>; output: string }> = [];
  for (let i = 0; i < picked.length; i++) {
    const { entry, cap } = picked[i];
    const limit = Math.min(cap, Math.max(120, budget));
    const output = (entry.output || "").slice(0, limit);
    budget = Math.max(0, budget - output.length);
    out.push({
      id: entry.id || `hist_call_${i}`,
      name: entry.name,
      args: entry.args ?? {},
      output,
    });
  }
  return out;
}

export const MAX_HISTORY_TOTAL_CHARS = 14_000;
export const MAX_RECENT_MSG_CHARS = 4_000;
export const MAX_OLD_ASSISTANT_CHARS = 600;
export const MAX_OLD_USER_CHARS = 1_000;
export const MAX_TOOL_ARG_CHARS = 800;
export const MAX_TOOL_ARGS_TOTAL_CHARS = 1_200;
export const MAX_TOOL_HISTORY_CHARS = 4_000;

export interface BuildChatHistoryOptions {
  replayToolHistory: boolean;
  maxRecentToolTurns?: number;
  maxCallsPerTurn?: number;
  maxTotalToolChars?: number;
  /** Total character budget across all returned history messages (default: 14000). */
  maxTotalHistoryChars?: number;
  /** Number of most recent user→assistant turns kept in full (default: 2). */
  keepRecentFullTurns?: number;
  /** Character cap for older assistant replies outside `keepRecentFullTurns` (default: 600). */
  maxOldAssistantChars?: number;
  /** Character cap for older user messages outside `keepRecentFullTurns` (default: 1000). */
  maxOldUserChars?: number;
  /** Character cap for recent user/assistant messages (default: 4000). */
  maxRecentMsgChars?: number;
  /** Character cap per string arg value in replayed tool calls (default: 800). */
  maxToolArgChars?: number;
  /** Keep reasoning_content on the single latest replayed tool turn (default: true). */
  keepRecentReasoning?: boolean;
}

export interface HistoryWindowRetention {
  /** Original indices into `priorMessages` whose content survived into the built history. */
  keptIndices: Set<number>;
  /** Original indices of user messages whose text was shortened/compacted. */
  compactedUserIndices: Set<number>;
  /** True when history exceeded budget and older turns were dropped or shortened. */
  wasTrimmed: boolean;
  /** Total character size of returned history messages. */
  totalChars: number;
}

export function compactHistoryText(text: string, maxChars: number, preserveTail: boolean): string {
  const clean = text || "";
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 80) return clean.slice(0, maxChars);
  if (!preserveTail) {
    const marker = "\n…[усечено]";
    const headLen = Math.max(20, maxChars - marker.length);
    return `${clean.slice(0, headLen).trimEnd()}${marker}`;
  }
  const marker = "\n…[ответ сокращён]\n";
  if (maxChars <= marker.length + 60) {
    return clean.slice(0, maxChars);
  }
  const usable = maxChars - marker.length;
  const headLen = Math.max(20, Math.floor(usable * 0.72));
  const tailLen = Math.max(20, usable - headLen);
  return `${clean.slice(0, headLen).trimEnd()}${marker}${clean.slice(-tailLen).trimStart()}`;
}

/** Compact oversized tool-call argument values (e.g. full note edits or inline JSON datasets) before replay. */
export function compactToolCallArgs(
  args: Record<string, unknown>,
  maxArgChars = MAX_TOOL_ARG_CHARS,
): Record<string, unknown> {
  let serialized = "";
  try {
    serialized = JSON.stringify(args);
  } catch {
    return {};
  }
  if (serialized.length <= MAX_TOOL_ARGS_TOTAL_CHARS) return args;

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string") {
      out[k] =
        v.length > maxArgChars
          ? `${v.slice(0, maxArgChars)}…[truncated ${v.length} chars]`
          : v;
    } else if (Array.isArray(v)) {
      if (JSON.stringify(v).length <= maxArgChars) {
        out[k] = v;
      } else {
        out[k] = v.slice(0, 4).map((item) => {
          if (typeof item === "string") {
            return item.length > 160 ? `${item.slice(0, 160)}…` : item;
          }
          if (item && typeof item === "object") {
            const rec = item as Record<string, unknown>;
            const compactObj: Record<string, unknown> = {};
            for (const [ik, iv] of Object.entries(rec)) {
              compactObj[ik] = typeof iv === "string" && iv.length > 200 ? `${iv.slice(0, 200)}…` : iv;
            }
            return compactObj;
          }
          return item;
        });
      }
    } else if (v && typeof v === "object") {
      if (JSON.stringify(v).length <= maxArgChars) {
        out[k] = v;
      } else {
        const rec = v as Record<string, unknown>;
        const compactObj: Record<string, unknown> = {};
        for (const [ik, iv] of Object.entries(rec)) {
          compactObj[ik] = typeof iv === "string" && iv.length > 200 ? `${iv.slice(0, 200)}…` : iv;
        }
        out[k] = compactObj;
      }
    } else {
      out[k] = v;
    }
  }
  return out;
}

interface HistoryTurnGroup {
  origIndices: number[];
  role: "user" | "assistant";
  messages: AiChatMessage[];
  origChars: number;
  chars: number;
  isFirstUser: boolean;
  isRecent: boolean;
  userCompacted: boolean;
  hasReplayedTools: boolean;
}

function messageListChars(msgs: ReadonlyArray<AiChatMessage>): number {
  let total = 0;
  for (const m of msgs) {
    total += m.content?.length ?? 0;
    if (m.reasoning_content) total += m.reasoning_content.length;
    if (m.tool_calls?.length) {
      for (const c of m.tool_calls) {
        total += c.name.length + JSON.stringify(c.args ?? {}).length + 32;
      }
    }
  }
  return total;
}

/**
 * Reconstruct prior conversation turns as provider messages using a bounded sliding
 * window: compacts older replies, caps oversized tool args, drops old reasoning_content,
 * preserves the initial user anchor + recent turns, and never breaks user/assistant/tool pairing.
 */
export function buildChatHistoryMessagesWithMeta(
  priorMessages: ReadonlyArray<ChatMsg>,
  opts: BuildChatHistoryOptions,
): { messages: AiChatMessage[]; retention: HistoryWindowRetention } {
  const maxRecent = Math.max(0, opts.maxRecentToolTurns ?? 2);
  const maxCalls = Math.max(1, opts.maxCallsPerTurn ?? 5);
  const maxTotalToolChars = Math.max(400, opts.maxTotalToolChars ?? MAX_TOOL_HISTORY_CHARS);
  const maxTotalHistoryChars = Math.max(800, opts.maxTotalHistoryChars ?? MAX_HISTORY_TOTAL_CHARS);
  const keepRecentFullTurns = Math.max(1, opts.keepRecentFullTurns ?? 2);
  const maxOldAssistantChars = Math.max(200, opts.maxOldAssistantChars ?? MAX_OLD_ASSISTANT_CHARS);
  const maxOldUserChars = Math.max(200, opts.maxOldUserChars ?? MAX_OLD_USER_CHARS);
  const maxRecentMsgChars = Math.max(500, opts.maxRecentMsgChars ?? MAX_RECENT_MSG_CHARS);
  const maxToolArgChars = Math.max(120, opts.maxToolArgChars ?? MAX_TOOL_ARG_CHARS);
  const keepRecentReasoning = opts.keepRecentReasoning !== false;

  const userIndices: number[] = [];
  for (let i = 0; i < priorMessages.length; i++) {
    if (priorMessages[i].role === "user") userIndices.push(i);
  }
  const recentStartIdx =
    userIndices.length > keepRecentFullTurns
      ? userIndices[userIndices.length - keepRecentFullTurns]
      : 0;

  const toolTurnIndices: number[] = [];
  if (opts.replayToolHistory) {
    for (let i = 0; i < priorMessages.length; i++) {
      const m = priorMessages[i];
      if (m.role === "assistant" && m.toolTrace?.length) {
        toolTurnIndices.push(i);
      }
    }
  }
  const recentToolIndices = new Set(toolTurnIndices.slice(-maxRecent));
  const latestToolTurnIdx = toolTurnIndices.length > 0 ? toolTurnIndices[toolTurnIndices.length - 1] : -1;
  let remainingToolBudget = maxTotalToolChars;

  const groups: HistoryTurnGroup[] = [];
  let seenFirstUser = false;

  for (let i = 0; i < priorMessages.length; i++) {
    const m = priorMessages[i];
    if (m.role === "user") {
      const isRecent = i >= recentStartIdx;
      const isFirstUser = !seenFirstUser;
      seenFirstUser = true;
      const cap = isRecent
        ? maxRecentMsgChars
        : isFirstUser
          ? Math.min(maxOldUserChars + 400, 1400)
          : maxOldUserChars;
      const origText = m.text || "";
      const content = compactHistoryText(origText, cap, false);
      const userCompacted = content.length < origText.length;

      // Strict Ollama/Jinja templates reject consecutive `user` messages — merge if needed.
      const prev = groups[groups.length - 1];
      if (prev && prev.role === "user") {
        const mergedRaw = `${prev.messages[0].content}\n\n${origText}`;
        const mergedCap = prev.isRecent ? maxRecentMsgChars : cap;
        const mergedContent = compactHistoryText(mergedRaw, mergedCap, false);
        prev.origIndices.push(i);
        prev.messages = [{ role: "user", content: mergedContent }];
        prev.origChars += origText.length;
        prev.chars = mergedContent.length;
        prev.isRecent = prev.isRecent || isRecent;
        prev.userCompacted = true;
      } else {
        groups.push({
          origIndices: [i],
          role: "user",
          messages: [{ role: "user", content }],
          origChars: origText.length,
          chars: content.length,
          isFirstUser,
          isRecent,
          userCompacted,
          hasReplayedTools: false,
        });
      }
      continue;
    }

    // Skip orphan leading assistant messages so history always begins with role:"user".
    if (groups.length === 0) continue;

    const isRecent = i >= recentStartIdx;
    const effectiveAssistantText =
      m.text.trim() ||
      (m.tools?.length ? `[Выполнены инструменты: ${formatToolNamesSummary(m.tools)}]` : "");

    if (opts.replayToolHistory && m.toolTrace?.length && recentToolIndices.has(i) && remainingToolBudget > 200) {
      const compactSlice = selectCompactToolTrace(
        m.toolTrace,
        maxCalls,
        Math.min(remainingToolBudget, Math.floor(maxTotalToolChars / Math.max(1, maxRecent))),
      );
      const calls = compactSlice.map((entry, idx) => ({
        id: `${entry.id}_${i}_${idx}`,
        name: entry.name,
        args: compactToolCallArgs(entry.args, maxToolArgChars),
      }));
      // Keep reasoning_content only on the single latest tool turn (never on older turns).
      const compactReasoning =
        keepRecentReasoning && i === latestToolTurnIdx && m.reasoning_content !== undefined
          ? m.reasoning_content.slice(0, 600)
          : undefined;
      const turnMsgs: AiChatMessage[] = [
        {
          role: "assistant",
          content: "",
          ...(compactReasoning !== undefined ? { reasoning_content: compactReasoning } : {}),
          tool_calls: calls,
        },
      ];
      for (let j = 0; j < compactSlice.length; j++) {
        remainingToolBudget = Math.max(0, remainingToolBudget - compactSlice[j].output.length);
        turnMsgs.push({
          role: "tool",
          tool_call_id: calls[j].id,
          name: calls[j].name,
          content: compactSlice[j].output,
        });
      }
      turnMsgs.push({
        role: "assistant",
        content: effectiveAssistantText.slice(0, maxRecentMsgChars),
        ...(compactReasoning !== undefined ? { reasoning_content: compactReasoning } : {}),
      });
      groups.push({
        origIndices: [i],
        role: "assistant",
        messages: turnMsgs,
        origChars: messageListChars(turnMsgs),
        chars: messageListChars(turnMsgs),
        isFirstUser: false,
        isRecent: true,
        userCompacted: false,
        hasReplayedTools: true,
      });
      continue;
    }

    const cap = isRecent ? maxRecentMsgChars : maxOldAssistantChars;
    const textContent = compactHistoryText(effectiveAssistantText, cap, !isRecent);
    const contentWithOldTools =
      m.toolResults?.length && !recentToolIndices.has(i)
        ? `${textContent}\n[Earlier tool summary: ${m.toolResults.slice(-4).join(" | ").slice(0, 300)}]`
        : textContent;
    const turnMsgs: AiChatMessage[] = [{ role: "assistant", content: contentWithOldTools }];
    groups.push({
      origIndices: [i],
      role: "assistant",
      messages: turnMsgs,
      origChars: (m.text?.length ?? 0) + (m.toolResults?.length ? 300 : 0),
      chars: contentWithOldTools.length,
      isFirstUser: false,
      isRecent,
      userCompacted: false,
      hasReplayedTools: false,
    });
  }

  const calcTotal = (list: ReadonlyArray<HistoryTurnGroup>): number =>
    list.reduce((sum, g) => sum + g.chars, 0);

  let totalChars = calcTotal(groups);

  // Step 1: tighten non-recent messages slightly before dropping any turns.
  if (totalChars > maxTotalHistoryChars) {
    const tightOldAssistant = Math.min(maxOldAssistantChars, 400);
    const tightOldUser = Math.min(maxOldUserChars, 600);
    for (const g of groups) {
      if (g.isRecent) continue;
      if (g.role === "assistant" && !g.hasReplayedTools) {
        const cur = g.messages[0].content || "";
        const compacted = compactHistoryText(cur, tightOldAssistant, true);
        if (compacted.length < cur.length) {
          g.messages = [{ role: "assistant", content: compacted }];
          g.chars = compacted.length;
        }
      } else if (g.role === "user" && !g.isFirstUser) {
        const cur = g.messages[0].content || "";
        const compacted = compactHistoryText(cur, tightOldUser, false);
        if (compacted.length < cur.length) {
          g.messages = [{ role: "user", content: compacted }];
          g.chars = compacted.length;
          g.userCompacted = true;
        }
      }
    }
    totalChars = calcTotal(groups);
  }

  // Step 2: if still over budget, drop oldest middle turns while keeping first-user anchor + latest turns.
  const BRIDGE_NOTE = "[Более ранние сообщения диалога опущены для экономии контекста]";
  let selectedGroups: HistoryTurnGroup[] = groups;
  let anchorKept = false;
  let keptSuffixStart = 0;

  if (totalChars > maxTotalHistoryChars && groups.length > 0) {
    const hasFirstUserAnchor = groups[0].isFirstUser;
    const anchorCap = Math.min(600, maxOldUserChars);
    let anchorMsg: AiChatMessage[] | null = null;
    let anchorChars = 0;
    let anchorGroupCopy: HistoryTurnGroup | null = null;

    if (hasFirstUserAnchor && groups.length >= 2) {
      const rawAnchor = groups[0].messages[0].content || "";
      const compactedAnchor = compactHistoryText(rawAnchor, anchorCap, false);
      anchorMsg = [{ role: "user", content: compactedAnchor }];
      anchorChars = compactedAnchor.length;
      anchorGroupCopy = {
        ...groups[0],
        messages: anchorMsg,
        origChars: groups[0].origChars,
        chars: anchorChars,
        userCompacted: groups[0].userCompacted || compactedAnchor.length < rawAnchor.length,
      };
    }

    const bridgeCost = BRIDGE_NOTE.length;
    const canAffordAnchorWithLatest =
      Boolean(anchorGroupCopy) &&
      anchorChars + bridgeCost + calcTotal(groups.slice(-2)) <= maxTotalHistoryChars;

    const budgetLeft = maxTotalHistoryChars - (canAffordAnchorWithLatest ? anchorChars + bridgeCost : 0);
    let startIdx = groups.length;
    let used = 0;

    // Always keep at least the last exchange (final user + assistant), then pull backwards whole turns.
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i];
      const mustKeep = startIdx >= groups.length - 1 && g.role === "user" ? true : used === 0 || (i >= groups.length - 2);
      if (mustKeep) {
        used += g.chars;
        startIdx = i;
        continue;
      }
      if (g.isFirstUser && canAffordAnchorWithLatest) break;
      if (used + g.chars <= budgetLeft) {
        used += g.chars;
        startIdx = i;
      } else {
        break;
      }
    }

    // Align startIdx to a `user` boundary so history never begins with assistant/tool.
    while (startIdx < groups.length && groups[startIdx].role !== "user") {
      startIdx += 1;
    }

    if (startIdx < groups.length) {
      const suffix = groups.slice(startIdx);
      if (canAffordAnchorWithLatest && anchorGroupCopy && startIdx > 1) {
        selectedGroups = [anchorGroupCopy, ...suffix];
        anchorKept = true;
        keptSuffixStart = 1; // suffix starts at index 1 in selectedGroups (after anchor)
      } else {
        selectedGroups = suffix;
        anchorKept = false;
        keptSuffixStart = 0;
      }
    } else if (anchorGroupCopy) {
      selectedGroups = [anchorGroupCopy];
    }

    totalChars = calcTotal(selectedGroups) + (anchorKept ? bridgeCost : 0);
  }

  // Step 3: if recent turns alone still exceed budget, collapse older replayed tool turns & tighten recent text.
  if (totalChars > maxTotalHistoryChars && selectedGroups.length > 0) {
    // First collapse any replayed tool turns except the very last assistant message.
    for (let i = 0; i < selectedGroups.length - 1; i++) {
      const g = selectedGroups[i];
      if (!g.hasReplayedTools) continue;
      const lastMsg = g.messages[g.messages.length - 1];
      const text = compactHistoryText(lastMsg?.content || "", 900, true);
      const fallback = text || "[Предыдущие вызовы инструментов выполнены]";
      g.messages = [{ role: "assistant", content: fallback }];
      g.chars = fallback.length;
      g.hasReplayedTools = false;
    }
    totalChars = calcTotal(selectedGroups) + (anchorKept ? BRIDGE_NOTE.length : 0);
  }

  if (totalChars > maxTotalHistoryChars && selectedGroups.length > 0) {
    // Try compacting anchor tighter, or dropping anchor if recent turns alone exceed budget.
    if (anchorKept) {
      const anchor = selectedGroups[0];
      const rawAnchor = anchor.messages[0]?.content || "";
      const tighter = compactHistoryText(rawAnchor, 320, false);
      const nextAnchorChars = tighter.length;
      const restChars = totalChars - anchor.chars - BRIDGE_NOTE.length;
      if (nextAnchorChars + BRIDGE_NOTE.length + restChars <= maxTotalHistoryChars) {
        anchor.messages = [{ role: "user", content: tighter }];
        anchor.chars = nextAnchorChars;
        anchor.userCompacted = true;
        totalChars = nextAnchorChars + BRIDGE_NOTE.length + restChars;
      } else {
        selectedGroups = selectedGroups.slice(1);
        anchorKept = false;
        keptSuffixStart = 0;
        totalChars = calcTotal(selectedGroups);
      }
    }
  }

  if (totalChars > maxTotalHistoryChars && selectedGroups.length > 0) {
    // Proportionally compact oversized non-tool recent messages (preserving the very last user turn).
    const lastIdx = selectedGroups.length - 1;
    const nonToolTextIndices: number[] = [];
    let fixedChars = anchorKept ? BRIDGE_NOTE.length : 0;
    for (let i = 0; i < selectedGroups.length; i++) {
      const g = selectedGroups[i];
      const isLastUser = i === lastIdx && g.role === "user";
      if (!g.hasReplayedTools && !isLastUser) {
        nonToolTextIndices.push(i);
      } else {
        fixedChars += g.chars;
      }
    }
    if (nonToolTextIndices.length > 0) {
      const perMsgBudget = Math.max(300, Math.floor((maxTotalHistoryChars - fixedChars) / nonToolTextIndices.length));
      for (const idx of nonToolTextIndices) {
        const g = selectedGroups[idx];
        if (g.chars <= perMsgBudget) continue;
        const raw = g.messages[0]?.content || "";
        const compacted = compactHistoryText(raw, perMsgBudget, g.role === "assistant");
        g.messages = [{ role: g.role, content: compacted }];
        g.chars = compacted.length;
        if (g.role === "user") g.userCompacted = true;
      }
      totalChars = calcTotal(selectedGroups) + (anchorKept ? BRIDGE_NOTE.length : 0);
    }
  }

  // Assemble final provider message list + retention metadata.
  const out: AiChatMessage[] = [];
  const keptIndices = new Set<number>();
  const compactedUserIndices = new Set<number>();
  const wasTrimmed =
    selectedGroups.length < groups.length ||
    selectedGroups.some((g) => g.userCompacted || g.chars < g.origChars);

  for (let i = 0; i < selectedGroups.length; i++) {
    const g = selectedGroups[i];
    if (i === keptSuffixStart && anchorKept) {
      out.push({ role: "assistant", content: BRIDGE_NOTE });
    }
    for (const origIdx of g.origIndices) {
      keptIndices.add(origIdx);
      if (g.role === "user" && g.userCompacted) {
        compactedUserIndices.add(origIdx);
      }
    }
    out.push(...g.messages);
  }

  return {
    messages: out,
    retention: {
      keptIndices,
      compactedUserIndices,
      wasTrimmed,
      totalChars: messageListChars(out),
    },
  };
}

/**
 * Reconstruct prior conversation turns as provider messages, replaying compact structured
 * tool_calls + role:"tool" outputs for the most recent assistant tool turns so
 * follow-up prompts retain note paths and edits without exploding token counts.
 */
export function buildChatHistoryMessages(
  priorMessages: ReadonlyArray<ChatMsg>,
  opts: BuildChatHistoryOptions,
): AiChatMessage[] {
  return buildChatHistoryMessagesWithMeta(priorMessages, opts).messages;
}

function clipTarget(raw: string, maxLen = 34): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function noteTargetFromArgs(args?: Record<string, unknown>): string {
  if (!args) return "";
  const raw =
    (typeof args.path === "string" && args.path) ||
    (typeof args.title === "string" && args.title) ||
    "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const base = trimmed.replace(/\.md$/i, "").split("/").pop() || trimmed;
  return clipTarget(base);
}

function stringArg(v: unknown, maxLen = 34): string {
  return typeof v === "string" ? clipTarget(v, maxLen) : "";
}

function urlHostLabel(raw: string): string {
  try {
    const u = new URL(raw.trim());
    const host = u.hostname.replace(/^www\./i, "");
    const lastSeg = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "")
      .replace(/_/g, " ")
      .trim();
    if (lastSeg && lastSeg.length <= 24) {
      return clipTarget(`${host}/${lastSeg}`, 34);
    }
    return clipTarget(host, 30);
  } catch {
    return clipTarget(raw.trim(), 32);
  }
}

/** Human-readable localized status phrase for a tool currently running in the agent loop. */
export function describeAgentToolStatus(
  name: string,
  args?: Record<string, unknown>,
  opts?: { planMode?: boolean },
): string {
  const noteTarget = noteTargetFromArgs(args);
  const planMode = Boolean(opts?.planMode);

  if (planMode) {
    if (name === "create_note") {
      return noteTarget
        ? tRaw("ai.askQa.agentPlanCreateTarget", { target: noteTarget })
        : tRaw("ai.askQa.agentPlanGeneric");
    }
    if (name === "append_note" || name === "edit_note" || name === "replace_in_note") {
      return noteTarget
        ? tRaw("ai.askQa.agentPlanEditTarget", { target: noteTarget })
        : tRaw("ai.askQa.agentPlanGeneric");
    }
  }

  switch (name) {
    case "search_notes": {
      const q = stringArg(args?.query);
      return q
        ? tRaw("ai.askQa.agentToolSearchNotesTarget", { target: q })
        : tRaw("ai.askQa.agentToolSearchNotes");
    }
    case "list_folder": {
      const folder = stringArg(args?.folder || args?.path);
      return folder
        ? tRaw("ai.askQa.agentToolFolderTarget", { target: folder })
        : tRaw("ai.askQa.agentToolSearchNotes");
    }
    case "list_tags":
    case "vault_stats":
      return tRaw("ai.askQa.agentToolSearchNotes");
    case "read_note":
    case "get_outline":
    case "get_links":
      return noteTarget
        ? tRaw("ai.askQa.agentToolReadNoteTarget", { target: noteTarget })
        : tRaw("ai.askQa.agentToolReadNote");
    case "get_active_note":
      return tRaw("ai.askQa.agentToolReadNote");
    case "search_content": {
      const q = stringArg(args?.query);
      return q
        ? tRaw("ai.askQa.agentToolSearchContentTarget", { target: q })
        : tRaw("ai.askQa.agentToolSearchContent");
    }
    case "create_note":
      return noteTarget
        ? tRaw("ai.askQa.agentToolCreateNoteTarget", { target: noteTarget })
        : tRaw("ai.askQa.agentToolCreateNote");
    case "edit_note":
      return noteTarget
        ? tRaw("ai.askQa.agentToolEditNoteTarget", { target: noteTarget })
        : tRaw("ai.askQa.agentToolEditNote");
    case "replace_in_note":
      return noteTarget
        ? tRaw("ai.askQa.agentToolReplaceInNoteTarget", { target: noteTarget })
        : tRaw("ai.askQa.agentToolReplaceInNote");
    case "append_note":
    case "daily_note":
    case "set_frontmatter":
    case "rename_move_note":
    case "delete_note":
      return noteTarget
        ? tRaw("ai.askQa.agentToolAppendNoteTarget", { target: noteTarget })
        : tRaw("ai.askQa.agentToolAppendNote");
    case "web_search": {
      const q = stringArg(args?.query);
      return q
        ? tRaw("ai.askQa.agentToolWebSearchTarget", { target: q })
        : tRaw("ai.askQa.agentToolWebSearch");
    }
    case "fetch_page": {
      const u = typeof args?.url === "string" ? urlHostLabel(args.url) : "";
      return u
        ? tRaw("ai.askQa.agentToolFetchPageTarget", { target: u })
        : tRaw("ai.askQa.agentToolFetchPage");
    }
    case "fetch_pages": {
      const urls = Array.isArray(args?.urls) ? args.urls.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
      if (urls.length > 0) {
        const host = urlHostLabel(urls[0]).split("/")[0];
        return tRaw("ai.askQa.agentToolFetchPagesCount", { count: String(urls.length), target: host });
      }
      return tRaw("ai.askQa.agentToolFetchPages");
    }
    case "follow_links": {
      const u = typeof args?.url === "string" ? urlHostLabel(args.url) : "";
      return u
        ? tRaw("ai.askQa.agentToolFollowLinksTarget", { target: u })
        : tRaw("ai.askQa.agentToolFollowLinks");
    }
    case "analyze_sources":
      return tRaw("ai.askQa.agentToolAnalyze");
    case "analyze_data":
      return tRaw("ai.askQa.agentToolAnalyzeData");
    case "web_research": {
      const items = Array.isArray(args?.items) ? args.items.filter(Boolean) : [];
      if (items.length > 0) {
        return tRaw("ai.askQa.agentToolWebResearchItems", { count: String(items.length) });
      }
      const task = stringArg(args?.task, 30);
      return task
        ? tRaw("ai.askQa.agentToolWebResearchTarget", { target: task })
        : tRaw("ai.askQa.agentToolWebResearch");
    }
    case "create_task":
    case "update_task":
    case "complete_task":
    case "delete_task":
    case "log_time": {
      const t = stringArg(args?.title || args?.taskId);
      return t
        ? tRaw("ai.askQa.agentToolTaskTarget", { target: t })
        : tRaw("ai.askQa.agentToolTasks");
    }
    case "list_tasks":
    case "manage_checklist":
    case "generate_subtasks":
    case "extract_tasks":
      return tRaw("ai.askQa.agentToolTasks");
    case "manage_events": {
      const t = stringArg(args?.title);
      return t
        ? tRaw("ai.askQa.agentToolEventTarget", { target: t })
        : tRaw("ai.askQa.agentToolSchedule");
    }
    case "get_day_load":
    case "list_projects":
    case "search_kanban":
      return tRaw("ai.askQa.agentToolSchedule");
    case "create_workout_plan":
      return tRaw("ai.askQa.agentToolWorkout");
    case "enable_tools":
      return tRaw("ai.askQa.agentToolEnable");
    default:
      return tRaw("ai.askQa.agentToolGeneric", { name });
  }
}

export interface ToolActivityDisplayItem {
  icon: string;
  text: string;
  title?: string;
  kind: "read" | "write" | "web" | "error" | "info";
  count?: number;
}

/** Group repeated tool names preserving first-seen order. */
export function groupToolNameCounts(
  tools: ReadonlyArray<string>,
): Array<{ name: string; count: number }> {
  const counts = new Map<string, number>();
  const order: string[] = [];
  for (const raw of tools) {
    const name = raw.trim();
    if (!name) continue;
    if (!counts.has(name)) order.push(name);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return order.map((name) => ({ name, count: counts.get(name) ?? 1 }));
}

function shortenNotePathLabel(rawPath: string): string {
  const clean = rawPath.replace(/^\/+/, "").trim();
  const noExt = clean.replace(/\.md$/i, "");
  const parts = noExt.split("/").filter(Boolean);
  if (parts.length <= 2) return noExt;
  return `…/${parts.slice(-2).join("/")}`;
}

/**
 * Normalize raw tool call names & result lines into a clean, deduplicated, grouped
 * activity list suitable for the collapsible tools accordion (works for both new and
 * previously persisted messages).
 */
export function buildToolActivitySummary(
  tools: ReadonlyArray<string>,
  toolResults?: ReadonlyArray<string>,
): ToolActivityDisplayItem[] {
  const results = toolResults ?? [];
  const entries: Array<{ name: string; raw: string }> = [];
  if (results.length > 0) {
    for (let i = 0; i < results.length; i++) {
      entries.push({ name: (tools[i] || "tool").trim(), raw: (results[i] || "").trim() });
    }
  } else {
    return groupToolNameCounts(tools).map(({ name, count }) => ({
      icon: toolKindIcon(name),
      text: name,
      kind: toolKindOf(name),
      ...(count > 1 ? { count } : {}),
    }));
  }

  const ordered: ToolActivityDisplayItem[] = [];
  const readNotes = new Map<string, ToolActivityDisplayItem>();
  const editNotes = new Map<string, ToolActivityDisplayItem>();
  const generic = new Map<string, ToolActivityDisplayItem>();
  let legacyFetchPagesCount = 0;
  let legacyFetchPagesCalls = 0;
  let legacyWebResearchCalls = 0;

  const pushGeneric = (icon: string, text: string, kind: ToolActivityDisplayItem["kind"], title?: string) => {
    const key = `${kind}::${text}`;
    const existing = generic.get(key);
    if (existing) {
      existing.count = (existing.count ?? 1) + 1;
      return;
    }
    const item: ToolActivityDisplayItem = { icon, text, kind, ...(title ? { title } : {}) };
    generic.set(key, item);
    ordered.push(item);
  };

  for (const { name, raw } of entries) {
    const clean = raw.replace(/^#+\s*/, "").trim();

    if (!clean) {
      pushGeneric(toolKindIcon(name), name, toolKindOf(name));
      continue;
    }

    if (/^Error\b/i.test(clean)) {
      pushGeneric("⚠", clean.slice(0, 140), "error", clean);
      continue;
    }

    if (name === "read_note" || name === "get_outline" || name === "get_links" || name === "get_active_note") {
      // Handle both new (`Read Воин (L1–150)`) and legacy (`📚 .../⚔️ Воин.md (lines 1–150 of 150, ...)`).
      const legacyMatch = /^(.*?\.md)\s*(?:\(([^)]+)\))?$/i.exec(clean);
      const newReadMatch = /^Read\s+(.+?)(?:\s*(\([^)]+\)))?$/i.exec(clean);
      const rawTarget = legacyMatch
        ? legacyMatch[1].trim()
        : newReadMatch
          ? newReadMatch[1].trim()
          : clean.replace(/^Read\s+/i, "").trim();
      const shortName = shortenNotePathLabel(rawTarget);
      const detail = (legacyMatch?.[2] || newReadMatch?.[2] || "").replace(/^lines\s+/i, "L").trim();
      const existing = readNotes.get(shortName.toLowerCase());
      if (existing) {
        existing.count = (existing.count ?? 1) + 1;
        if (detail && !existing.text.includes(detail)) {
          existing.text = shortName;
        }
      } else {
        const item: ToolActivityDisplayItem = {
          icon: "📄",
          text: detail ? `${shortName} (${detail})` : shortName,
          title: rawTarget,
          kind: "read",
        };
        readNotes.set(shortName.toLowerCase(), item);
        ordered.push(item);
      }
      continue;
    }

    if (
      name === "edit_note" ||
      name === "replace_in_note" ||
      name === "create_note" ||
      name === "append_note" ||
      name === "delete_note" ||
      name === "set_frontmatter" ||
      name === "rename_move_note"
    ) {
      // e.g. `Edited note: 📚 .../⚔️ Воин.md (mode=replace) (+93 / -77 lines).`
      const editMatch =
        /^(?:Edited note|Updated|Created note|Appended to note|Updated frontmatter):\s*(.+?\.md)\s*(?:\([^)]*\))?\s*(?:\((\+\d+\s*\/\s*-\d+\s*lines)\))?/i.exec(
          clean,
        );
      if (editMatch) {
        const fullPath = editMatch[1].trim();
        const shortName = shortenNotePathLabel(fullPath);
        const diffPart = editMatch[2] ? editMatch[2].replace(/lines/i, "строк") : "";
        const key = `${name}:${shortName.toLowerCase()}`;
        const existing = editNotes.get(key);
        if (existing) {
          existing.count = (existing.count ?? 1) + 1;
          if (diffPart) existing.text = `${shortName} — ${diffPart}`;
        } else {
          const item: ToolActivityDisplayItem = {
            icon: "✎",
            text: diffPart ? `${shortName} — ${diffPart}` : shortName,
            title: clean,
            kind: "write",
          };
          editNotes.set(key, item);
          ordered.push(item);
        }
      } else {
        pushGeneric("✎", clean.replace(/\.$/, "").slice(0, 120), "write", clean);
      }
      continue;
    }

    if (name === "fetch_pages") {
      const legacyFetched = /^Fetched\s+(\d+)\/(\d+)\s+pages\s+in\s+parallel:?$/i.exec(clean);
      if (legacyFetched) {
        legacyFetchPagesCount += Number(legacyFetched[1]) || 0;
        legacyFetchPagesCalls += 1;
        continue;
      }
      pushGeneric("🌐", clean.slice(0, 120), "web", clean);
      continue;
    }

    if (name === "follow_links") {
      pushGeneric("🔗", clean.slice(0, 120), "web", clean);
      continue;
    }

    if (name === "analyze_sources") {
      pushGeneric("🔬", clean.slice(0, 120), "web", clean);
      continue;
    }

    if (name === "analyze_data") {
      pushGeneric("📊", clean.slice(0, 120), "web", clean);
      continue;
    }

    if (name === "fetch_page" || name === "web_search") {
      pushGeneric("🌐", clean.slice(0, 120), "web", clean);
      continue;
    }

    if (name === "web_research") {
      const isNewSummary = /^Web research\s*\(/i.test(clean);
      if (isNewSummary) {
        pushGeneric("🔍", clean.slice(0, 120), "web", clean);
      } else {
        // Legacy stored messages kept the first prose line of the subagent answer.
        legacyWebResearchCalls += 1;
      }
      continue;
    }

    pushGeneric(toolKindIcon(name), clean.replace(/\.$/, "").slice(0, 120), toolKindOf(name), clean);
  }

  if (legacyFetchPagesCalls > 0) {
    ordered.push({
      icon: "🌐",
      text: tRaw("ai.askQa.toolsFetchedPagesSummary", {
        pages: String(legacyFetchPagesCount),
        calls: String(legacyFetchPagesCalls),
      }),
      kind: "web",
    });
  }
  if (legacyWebResearchCalls > 0) {
    ordered.push({
      icon: "🔍",
      text: "web_research",
      kind: "web",
      count: legacyWebResearchCalls,
    });
  }

  return ordered;
}

function toolKindOf(name: string): ToolActivityDisplayItem["kind"] {
  if (
    name === "edit_note" ||
    name === "replace_in_note" ||
    name === "create_note" ||
    name === "append_note" ||
    name === "delete_note" ||
    name === "set_frontmatter" ||
    name === "rename_move_note" ||
    name.endsWith("_task") ||
    name === "manage_events"
  ) {
    return "write";
  }
  if (name === "read_note" || name === "get_outline" || name === "get_links" || name === "get_active_note") {
    return "read";
  }
  if (
    name === "fetch_page" ||
    name === "fetch_pages" ||
    name === "follow_links" ||
    name === "web_search" ||
    name === "web_research" ||
    name === "analyze_sources" ||
    name === "analyze_data"
  ) {
    return "web";
  }
  return "info";
}

function toolKindIcon(name: string): string {
  if (name === "analyze_sources") return "🔬";
  if (name === "analyze_data") return "📊";
  switch (toolKindOf(name)) {
    case "read":
      return "📄";
    case "write":
      return "✎";
    case "web":
      return "🌐";
    default:
      return "🔧";
  }
}

export function planStepIcon(status: ChatPlanStep["status"]): string {
  switch (status) {
    case "done":
      return "✓";
    case "in_progress":
      return "●";
    case "skipped":
      return "—";
    default:
      return "○";
  }
}

export function planStepStatusLabel(status: ChatPlanStep["status"]): string {
  switch (status) {
    case "done":
      return tRaw("ai.askQa.planStepDone");
    case "in_progress":
      return tRaw("ai.askQa.planStepInProgress");
    case "skipped":
      return tRaw("ai.askQa.planStepSkipped");
    default:
      return tRaw("ai.askQa.planStepPending");
  }
}

/**
 * Render a model-authored step plan as compact interactive chips where clicking any chip
 * expands its detail panel (model detail + tool actions captured during this step).
 */
export function renderPlanStepsWidget(
  host: HTMLElement,
  steps: ReadonlyArray<ChatPlanStepMeta>,
  opts: {
    expandedId: string | null;
    onToggleStep: (stepId: string) => void;
  },
): void {
  host.empty();
  if (steps.length === 0) return;

  const doneCount = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const head = host.createDiv({ cls: "ai-ask-live-plan-head" });
  head.createSpan({
    cls: "ai-ask-live-plan-title",
    text: `📋 ${tRaw("ai.askQa.livePlanTitle")}`,
  });
  head.createSpan({
    cls: "ai-ask-live-plan-count",
    text: tRaw("ai.askQa.livePlanProgress", {
      done: String(doneCount),
      total: String(steps.length),
    }),
  });

  const chipsRow = host.createDiv({ cls: "ai-ask-plan-chips" });
  let activeStep: ChatPlanStepMeta | undefined;
  let activeIndex = -1;

  steps.forEach((step, idx) => {
    const isExpanded = opts.expandedId === step.id;
    if (isExpanded) {
      activeStep = step;
      activeIndex = idx;
    }
    const chip = chipsRow.createEl("button", {
      cls: `ai-ask-step-chip is-${step.status}${isExpanded ? " is-expanded" : ""}`,
      attr: {
        type: "button",
        "data-step-id": step.id,
        "aria-expanded": isExpanded ? "true" : "false",
        title: tRaw("ai.askQa.planStepInspectHint"),
      },
    });
    chip.createSpan({
      cls: "ai-ask-step-chip-icon",
      text: planStepIcon(step.status),
    });
    chip.createSpan({
      cls: "ai-ask-step-chip-label",
      text: `${idx + 1}. ${step.title}`,
    });
    if (step.tools?.length) {
      chip.createSpan({
        cls: "ai-ask-step-chip-tools-count",
        text: String(step.tools.length),
        attr: { title: tRaw("ai.askQa.planStepDidActions") },
      });
    } else if (step.status === "done" && (step.result || "").trim()) {
      chip.createSpan({
        cls: "ai-ask-step-chip-has-result",
        text: "✓",
        attr: { title: step.result },
      });
    }
    chip.createSpan({
      cls: "ai-ask-step-chip-caret",
      text: isExpanded ? "▴" : "▾",
    });
    chip.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      opts.onToggleStep(step.id);
    });
  });

  if (activeStep) {
    const step = activeStep;
    const detailBox = host.createDiv({
      cls: `ai-ask-step-detail is-${step.status}`,
      attr: { "data-step-detail": step.id },
    });
    const dHead = detailBox.createDiv({ cls: "ai-ask-step-detail-head" });
    dHead.createSpan({
      cls: "ai-ask-step-detail-title",
      text: `${planStepIcon(step.status)} ${activeIndex + 1}. ${step.title}`,
    });
    dHead.createSpan({
      cls: `ai-ask-step-detail-status is-${step.status}`,
      text: planStepStatusLabel(step.status),
    });

    const actionText = (step.action || step.detail || "").trim();
    const resultText = (step.result || "").trim();
    const hasTools = Boolean(step.tools?.length);

    const addStepRow = (kind: "doing" | "planned" | "done", label: string, text: string) => {
      const row = detailBox.createDiv({
        cls: `ai-ask-step-row is-${kind}`,
        attr: { "data-step-row": kind },
      });
      row.createSpan({ cls: "ai-ask-step-row-label", text: label });
      row.createSpan({ cls: "ai-ask-step-row-text ai-ask-step-detail-text", text });
    };

    if (step.status === "in_progress") {
      if (actionText) {
        addStepRow("doing", `▶ ${tRaw("ai.askQa.planStepDoing")}`, actionText);
      }
      if (resultText) {
        addStepRow("done", `✓ ${tRaw("ai.askQa.planStepDid")}`, resultText);
      }
    } else if (step.status === "done") {
      if (resultText) {
        addStepRow("done", `✓ ${tRaw("ai.askQa.planStepDid")}`, resultText);
      }
      if (actionText && (!resultText || actionText !== resultText)) {
        addStepRow("planned", `▸ ${tRaw("ai.askQa.planStepPlanned")}`, actionText);
      }
    } else if (step.status === "skipped") {
      if (actionText) {
        addStepRow("planned", `— ${tRaw("ai.askQa.planStepPlanned")}`, actionText);
      }
      if (resultText) {
        addStepRow("done", `✓ ${tRaw("ai.askQa.planStepDid")}`, resultText);
      }
    } else {
      if (actionText) {
        addStepRow("planned", `○ ${tRaw("ai.askQa.planStepPlanned")}`, actionText);
      }
    }

    if (hasTools && step.tools) {
      const toolsBox = detailBox.createDiv({ cls: "ai-ask-step-tools" });
      toolsBox.createDiv({
        cls: "ai-ask-step-tools-title",
        text:
          step.status === "done"
            ? `✓ ${tRaw("ai.askQa.planStepDidActions")}`
            : `⚙ ${tRaw("ai.askQa.planStepToolsLabel")}`,
      });
      const list = toolsBox.createEl("ul", { cls: "ai-ask-step-tools-list" });
      for (const t of step.tools) {
        const li = list.createEl("li", { cls: "ai-ask-step-tool-item" });
        const label = t.target ? `${t.name} — ${t.target}` : t.name;
        li.createSpan({ cls: "ai-ask-step-tool-name", text: label });
        if (t.summary) {
          li.createSpan({ cls: "ai-ask-step-tool-summary", text: t.summary });
        }
      }
    }

    if (!actionText && !resultText && !hasTools) {
      detailBox.createDiv({
        cls: "ai-ask-step-detail-text",
        text: tRaw("ai.askQa.planStepNoDetail"),
      });
    }
  }
}


