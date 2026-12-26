import { App, PluginSettingTab, Setting, TFolder, Notice, TextComponent, setIcon } from "obsidian";
import type { SettingDefinitionItem } from "obsidian";
import { appHasDailyNotesPluginLoaded } from "obsidian-daily-notes-interface";
import type { ILocaleOverride } from "obsidian-calendar-ui";
import { get } from "svelte/store";

import { DEFAULT_WORDS_PER_DOT } from "src/constants";
import {
  clearNotificationHistory,
  loadNotificationDiagnostics,
} from "./services/notificationTelemetry";

import type CalendarPlugin from "./main";
import { fetchWeekWeather, getWeatherAttribution, type WeatherProvider } from "./services/weatherService";
import { initLocale, tRaw } from "./i18n";
import {
  resolveAiConnection,
  testAiConnection,
  testAiModel,
  isAiProviderId,
  AI_PROVIDER_DEFAULT_URL,
  type AiProviderId,
} from "./services/aiProvider";
import { normalizeSummaryStyle, summaryStyleDesc } from "./services/summaryStyle";
import {
  checkSttServer,
  startSttServer,
  stopSttServer,
  sttServerBaseUrl,
} from "./services/sttServer";
import {
  defaultSttUrl,
  installWhisperStack,
  notifyInstallResult,
} from "./services/sttInstall";
import {
  checkForPluginUpdate,
  fetchLatestRelease,
  openPluginRelease,
  updatePluginNow,
  getCachedRelease,
  compareVersions,
  pluginUpdateInfo,
  type LatestRelease,
} from "./services/updateCheck";
import { errorMessage } from "./utils/sanitize";
import {
  type ICalendarSubscription,
  subscriptionStatus,
  refreshSubscription,
  refreshAllSubscriptions,
  forgetSubscription,
  ruHolidaysSubscription,
  nextCalendarColor,
} from "./services/calendarSubscriptions";
import type { ICustomEvent } from "./services/customEvents";

export interface ISettings {
  wordsPerDot: number;
  shouldConfirmBeforeCreate: boolean;

  // Language & locale
  language: "ru" | "en" | "system";
  startOfWeek: "monday" | "sunday" | "system";

  // Weekly Note settings
  showWeeklyNote: boolean;
  weeklyNoteFormat: string;
  weeklyNoteTemplate: string;
  weeklyNoteFolder: string;

  localeOverride: ILocaleOverride;

  // Task Tracker settings
  taskTrackerCollapsed: boolean;

  // Dashboard widget settings
  dashboardShowTasks?: boolean;
  dashboardShowHabits?: boolean;
  dashboardShowGoals?: boolean;

  // Hello view settings
  userName?: string;
  /** How the AI assistant is named in chat / prompts */
  aiName?: string;
  /** Creator / author credited when asked who built the assistant. */
  aiCreatorName?: string;
  /** Whether the AI addresses the user by `userName` in chat replies (default true). */
  aiUseUserName?: boolean;
  /** Free-form info about the user for AI context */
  userAbout?: string;
  /** How the AI should talk to the user (tone / style rules) */
  aiTone?: string;
  /** Chat personality preset: open (default) | brainstorm | advisor */
  aiChatStyle?: "open" | "brainstorm" | "advisor";
  /** Plugin-side web search for the chat (Ollama models cannot browse) */
  aiWebSearchEnabled?: boolean;
  /** Optional Brave Search API key for reliable chat web search. */
  braveSearchApiKey?: string;
  /** Optional Tavily Search API key for chat search & research. */
  tavilyApiKey?: string;
  /** Optional self-hosted SearXNG base URL for chat web search. */
  searxngUrl?: string;
  /** Auto-retrieve relevant vault notes into chat context (saves tool-round tokens) */
  aiVaultRetrieveEnabled?: boolean;
  helloShowTasksBtn?: boolean;
  helloShowAnalyticsBtn?: boolean;
  helloShowFinanceBtn?: boolean;
  helloShowScheduleBtn?: boolean;
  helloShowSearch?: boolean;
  helloShowWeight?: boolean;
  /** Порядок nav-кнопок в hello: "tasks" | "analytics" | "finance" | "schedule" */
  helloNavOrder?: string[];

  // Data cleanup
  autoCleanupThreshold: number;
  timeLogCleanupThreshold: number;

  // Habit Tracker settings
  showHabitTracker?: boolean;
  /** "separate" — вкладка в переключателе; "hidden" — скрыть */
  habitTrackerMode?: "separate" | "hidden";
  habitLogCleanupThreshold: number;

  /** Видимость переключателя Задачи/Канбан/Расписание/Привычки */
  viewSwitcherMode?: "everywhere" | "desktop" | "mobile" | "hidden";
  /** Порядок вкладок в переключателе видов (drag & drop) */
  viewSwitcherOrder?: string[];
  /** Kanban board shown when the Kanban view opens ("default" = built-in status board). */
  defaultKanbanBoardId?: string;

  // Weight control
  weightControlEnabled?: boolean;

  // Sync settings
  syncToVault: boolean;
  /** Автоочистка *.sync-conflict-* (Syncthing) при запуске */
  syncConflictCleanupEnabled: boolean;

  // ── LAN sync (phone ⇄ plugin, direct) ──
  /** Server on/off. */
  lanSyncEnabled?: boolean;
  /** TCP port for the LAN sync server. */
  lanSyncPort?: number;
  /** Bearer token the phone must present. */
  lanSyncToken?: string;

  // Notification settings
  notificationsEnabled: boolean;
  reminderMinutesBefore: number;
  checkIntervalMs: number;
  notifyReminders: boolean;
  notifyOverdue: boolean;
  notifyEstimateExceeded: boolean;
  notifyDeadlines: boolean;
  /** Напоминания о событиях из подключённых ICS-календарей */
  notifyCalendarEvents: boolean;
  /** За сколько единиц (дней/часов) оповещать заранее (0 — только в день события) */
  notifyCalendarBefore?: number;
  notifyCalendarBeforeUnit?: "days" | "hours";
  /** Во сколько оповещать в день события (час 0–23) */
  notifyCalendarHour?: number;
  /** @deprecated legacy split fields — migrated into notifyCalendarBefore(+Unit) */
  notifyCalendarDaysBefore?: number;
  /** @deprecated */
  notifyCalendarHoursBefore?: number;

  // ntfy.sh settings
  ntfyEnabled: boolean;
  ntfyTopic: string;
  ntfyScheduledEnabled: boolean;
  ntfyDailyDigestEnabled: boolean;
  /** Digest delivery time, "HH:mm". Default 06:00. */
  ntfyDigestTime: string;
  /** Send the digest as a delayed ntfy push (arrives even if Obsidian is closed). */
  ntfyDigestDelayed?: boolean;

  /** Daily GitHub release check → notice when plugin update is available */
  checkPluginUpdates: boolean;

  // Work task settings
  defaultPaymentType: "hour" | "day";
  defaultRate: number;

  // Finance settings
  /** Currency symbol override (e.g. ₽, $, €). Empty = locale default. */
  financeCurrency?: string;
  /** Folder for month-summary MD export. Empty = vault root. */
  financeExportFolder?: string;
  /** Folder for month-summary Excel export. Empty = falls back to financeExportFolder, then vault root. */
  financeExcelExportFolder?: string;
  /** AI tips section inside the month summary (requires Ollama). */
  aiFinanceInsightsEnabled?: boolean;

  // GitHub Gist sync settings
  githubToken?: string;
  gistId?: string;
  gistUrl?: string;
  gistRawUrl?: string;
  gistAutoSync?: boolean;

  // Appearance
  accentColor?: string;
  glassBgColor?: string;
  glassOpacity?: number;
  /** Panel corner radius in px (maps --mcp-radius*) */
  panelRadius?: number;
  /** Backdrop blur in px (maps --mcp-blur) */
  panelBlur?: number;
  /** Extra panel padding scale: 0 = compact, 100 = airy */
  panelDensity?: number;

  // Overdue task carry-over
  carryOverOverdue?: boolean;
  /** When false, moving a task to «В работе» does not auto-start the work timer. */
  autoStartTimerOnWork?: boolean;

  // Color settings
  bgColor?: string;
  surfaceColor?: string;
  surface2Color?: string;
  surfaceHoverColor?: string;
  successColor?: string;
  dangerColor?: string;
  warningColor?: string;
  amberColor?: string;
  glassBorderColor?: string;
  glassHighlightColor?: string;
  textColor?: string;
  textMutedColor?: string;
  textFaintColor?: string;

  // Schedule display settings
  scheduleShowTime: boolean;
  scheduleShowStatus: boolean;
  scheduleShowPriority: boolean;
  scheduleShowWorkBadge: boolean;
  scheduleShowNoteBadge: boolean;
  scheduleShowDeadline: boolean;
  scheduleShowOverdue: boolean;
  scheduleShowDescription: boolean;
  scheduleShowNowIndicator: boolean;
  scheduleShowDeadlineEvents: boolean;

  /** Подключаемые ICS-календари (праздники и т.п.), отображаются в Расписании */
  calendarSubscriptions?: ICalendarSubscription[];
  /** Свои события пользователя («Мои события») */
  customEvents?: ICustomEvent[];

  // Weather settings
  weatherEnabled: boolean;
  weatherLatitude: number;
  weatherLongitude: number;
  weatherProvider?: string; // WeatherProvider: 'open-meteo' | 'openweathermap' | 'weatherapi' | 'visual-crossing'
  weatherApiKey?: string;

  // Status bar
  showStatusBar: boolean;
  dtwShowOnAllPages: boolean;

  // AI settings
  ollamaEnabled: boolean;
  /** Active AI backend. "ollama" (default), "lmstudio" or "openai" (both OpenAI-compatible). */
  aiProvider?: "ollama" | "lmstudio" | "openai";
  ollamaUrl: string;
  ollamaModel: string;
  /** LM Studio base URL, OpenAI-compatible (typically http://localhost:1234/v1). */
  lmstudioUrl: string;
  lmstudioModel: string;
  /** Model for structured extraction on LM Studio. Used only in "dual" mode. */
  lmstudioModelExtract?: string;
  /** OpenAI base URL, OpenAI-compatible (typically https://api.openai.com/v1). */
  openaiUrl: string;
  /** OpenAI API key (Bearer). Required by the OpenAI API. */
  openaiApiKey: string;
  openaiModel: string;
  /** Model for structured extraction on OpenAI. Used only in "dual" mode. */
  openaiModelExtract?: string;
  /**
   * Local speech-to-text endpoint (OpenAI-compatible `/audio/transcriptions`).
   * e.g. http://127.0.0.1:8080/v1 — works offline, no API key required.
   */
  sttUrl: string;
  /** Model name sent to the local STT server (whisper-1, tiny, base…). */
  sttModel: string;
  /** Optional Bearer for a local STT server that wants one. */
  sttApiKey: string;
  /** Master switch: voice input (mic) in AI chat. */
  voiceControlEnabled: boolean;
  /** Vosk offline STT (WASM) — alternative/complement to whisper-server. */
  voskEnabled: boolean;
  /** Vosk model language: ru | en. */
  voskLang: "ru" | "en";
  /** Optional custom URL for the Vosk model zip (alphacephei may be unreachable). */
  voskModelUrl: string;
  /** Optional local path to vosk-model-*.zip on desktop. */
  voskModelPath: string;
  /** Path to whisper.cpp `whisper-server` binary (desktop voice helper). */
  sttServerBin: string;
  /** Path to ggml model for whisper-server. */
  sttServerModel: string;
  /** Host for the local voice server. */
  sttServerHost: string;
  /** Port for the local voice server. */
  sttServerPort: number;
  /** Where auto-install puts whisper-server + model (ASCII path). */
  sttInstallDir: string;
  /** "single" — one model for all roles; "dual" — separate model for structured extraction. */
  ollamaModelMode?: "single" | "dual";
  /** Model for structured extraction (JSON parsing). Used only in "dual" mode. */
  ollamaModelExtract?: string;
  ollamaContextSize: number;
  /** Извлечение задач из заметок (ПКМ → заметка) */
  aiExtractEnabled: boolean;
  /** Живой чат «Задать вопрос ИИ» */
  aiChatEnabled?: boolean;
  /** Model reasoning (thinking) in AI chat: requested on/off and shown live. */
  aiChatThinking?: boolean;
  /** Preview note edits as a Plan → Apply card before saving to the vault. */
  aiPlanNoteEdits?: boolean;
  /** Analyst mode in AI chat: structured metrics, comparisons, cross-source checks & report actions. */
  aiChatAnalystMode?: boolean;
  /** Chat sampling temperature (0–2). Undefined = 0.4. */
  aiChatTemperature?: number;
  /** Chat nucleus sampling top_p (0–1). Undefined = model default. */
  aiChatTopP?: number;
  /** Max response tokens in chat. 0 / undefined = model default. */
  aiChatMaxTokens?: number;
  /** Extra instructions appended to the chat system prompt. */
  aiChatSystemPrompt?: string;
  /** Let the chat model call app tools (tasks, notes). */
  aiChatToolsEnabled?: boolean;
  /** Tool names hidden from the chat agent (per-tool switches in the Tools modal). */
  aiChatDisabledTools?: string[];
  /** Саммари заметок (ПКМ → папка / выделение) */
  aiSummaryEnabled: boolean;
  /** Разбить задачу на подзадачи (ПКМ → задача) */
  aiSubtasksEnabled: boolean;
  /** Кнопка «Действия с ИИ» в расписании */
  aiScheduleActionsEnabled?: boolean;
  /** Умное быстрое добавление задач (ИИ: работа / заметка / повтор / мульти) */
  aiQuickAddEnabled: boolean;
  /** Предварительное согласование AI-задач перед добавлением */
  aiConfirmBeforeAdd: boolean;
  /** Стиль саммари заметок */
  aiSummaryStyle?: "brief" | "detailed" | "bullets" | "executive" | "custom";
  /** Пользовательский стиль (когда aiSummaryStyle === "custom") */
  aiSummaryCustomStyle?: string;
  /** Доп. инструкции к промпту саммари */
  aiSummaryPrompt?: string;
  /** AI workout plan generator */
  aiWorkoutEnabled: boolean;
  /** Answers to the workout questionnaire (reused across plans). */
  workoutProfile?: import("./workout/types").WorkoutProfile;
}

export const defaultSettings = Object.freeze({
  shouldConfirmBeforeCreate: true,

  wordsPerDot: DEFAULT_WORDS_PER_DOT,

  language: "system" as const,
  startOfWeek: "system" as const,

  calendarInMainView: false,

  showWeeklyNote: false,
  weeklyNoteFormat: "",
  weeklyNoteTemplate: "",
  weeklyNoteFolder: "",

  localeOverride: "system-default",

  dashboardShowTasks: true,
  dashboardShowHabits: true,
  dashboardShowGoals: true,
  helloShowTasksBtn: true,
  helloShowAnalyticsBtn: true,
  helloShowFinanceBtn: true,
  helloShowScheduleBtn: true,
  helloShowSearch: true,
  helloShowWeight: true,
  helloNavOrder: ["tasks", "analytics", "finance", "schedule"],

  taskTrackerCollapsed: false,

  autoCleanupThreshold: 180,
  timeLogCleanupThreshold: 180,

  showHabitTracker: true,
  habitTrackerMode: "separate" as const,
  habitLogCleanupThreshold: 1000,
  weightControlEnabled: true,
  viewSwitcherMode: "everywhere" as const,
  viewSwitcherOrder: ["tasks", "kanban", "schedule", "habits"],
  defaultKanbanBoardId: "default",

  syncToVault: true,
  syncConflictCleanupEnabled: true,

  lanSyncEnabled: false,
  lanSyncPort: 27123,
  lanSyncToken: "",

  notificationsEnabled: false,
  reminderMinutesBefore: 5,
  checkIntervalMs: 60000,
  notifyReminders: true,
  notifyOverdue: true,
  notifyEstimateExceeded: true,
  notifyDeadlines: true,
  notifyCalendarEvents: true,
  notifyCalendarBefore: 0,
  notifyCalendarBeforeUnit: "days" as const,
  notifyCalendarHour: 9,

  ntfyEnabled: false,
  ntfyTopic: "",
  ntfyScheduledEnabled: false,
  ntfyDailyDigestEnabled: false,
  ntfyDigestTime: "06:00",
  ntfyDigestDelayed: true,

  checkPluginUpdates: true,

  defaultPaymentType: "hour" as const,
  defaultRate: 0,

  financeCurrency: "",
  financeExportFolder: "",
  financeExcelExportFolder: "",
  aiFinanceInsightsEnabled: true,

  accentColor: "#5f99e1",
  glassBgColor: "#1e2332",
  glassOpacity: 55,
  panelRadius: 16,
  panelBlur: 0,
  panelDensity: 50,

  carryOverOverdue: true,
  autoStartTimerOnWork: true,

  // Color defaults
  bgColor: "#0E0F13",
  surfaceColor: "#171A21",
  surface2Color: "#1E222B",
  surfaceHoverColor: "#252A36",
  successColor: "#3DD68C",
  dangerColor: "#F06565",
  warningColor: "#F5A623",
  amberColor: "#F5A623",
  glassBorderColor: "rgba(255, 255, 255, 0.06)",
  glassHighlightColor: "rgba(255, 255, 255, 0.02)",
  textColor: "#E8ECF0",
  textMutedColor: "#b7b8bb",
  textFaintColor: "#3A3F4B",

  scheduleShowTime: true,
  scheduleShowStatus: true,
  scheduleShowPriority: true,
  scheduleShowWorkBadge: true,
  scheduleShowNoteBadge: true,
  scheduleShowDeadline: true,
  scheduleShowOverdue: true,
  scheduleShowDescription: true,
  scheduleShowNowIndicator: true,
  scheduleShowDeadlineEvents: true,

  calendarSubscriptions: [],

  weatherEnabled: false,
  weatherLatitude: 55.75,
  weatherLongitude: 37.62,

  showStatusBar: true,
  dtwShowOnAllPages: false,

  // AI defaults
  ollamaEnabled: false,
  aiProvider: "ollama" as const,
  ollamaUrl: "http://localhost:11434",
  ollamaModel: "llama3.1",
  lmstudioUrl: "http://localhost:1234/v1",
  lmstudioModel: "",
  lmstudioModelExtract: "",
  openaiUrl: "https://api.openai.com/v1",
  openaiApiKey: "",
  openaiModel: "",
  openaiModelExtract: "",
  sttUrl: "http://127.0.0.1:8080",
  sttModel: "whisper-1",
  sttApiKey: "",
  voiceControlEnabled: true,
  voskEnabled: true,
  voskLang: "ru",
  voskModelUrl: "",
  voskModelPath: "",
  sttServerBin: "",
  sttServerModel: "",
  sttServerHost: "127.0.0.1",
  sttServerPort: 8080,
  sttInstallDir: "C:\\worklife-whisper",
  ollamaModelMode: "single" as const,
  ollamaModelExtract: "",
  ollamaContextSize: 0,
  aiExtractEnabled: true,
  aiChatEnabled: true,
  aiChatThinking: false,
  aiCreatorName: "",
  aiUseUserName: true,
  aiChatTemperature: 0.4,
  aiChatTopP: 1,
  aiChatMaxTokens: 0,
  aiChatSystemPrompt: "",
  aiChatToolsEnabled: true,
  aiChatDisabledTools: [] as string[],
  aiChatStyle: "open" as const,
  aiWebSearchEnabled: true,
  braveSearchApiKey: "",
  tavilyApiKey: "",
  searxngUrl: "",
  aiVaultRetrieveEnabled: true,
  aiPlanNoteEdits: true,
  aiSummaryEnabled: true,
  aiSubtasksEnabled: true,
  aiScheduleActionsEnabled: true,
  aiQuickAddEnabled: true,
  aiConfirmBeforeAdd: true,
  aiSummaryStyle: "detailed" as const,
  aiSummaryPrompt: "", // 0 = unlimited
  aiWorkoutEnabled: true,
});

/**
 * Fold the pre-split legacy notification lead fields into the unified
 * notifyCalendarBefore(+Unit) pair, then drop the legacy keys.
 *
 * Reads the fields off the raw loaded record rather than through ISettings, so
 * the deprecated declarations are never referenced by the typed API. Runs once
 * at load time (see CalendarPlugin.loadOptions) instead of at every read site.
 */
export function migrateLegacyNotifyCalendarBefore(raw: Record<string, unknown>): void {
  const days = raw.notifyCalendarDaysBefore;
  const hours = raw.notifyCalendarHoursBefore;
  if (days === undefined && hours === undefined) return;

  const daysN = typeof days === "number" ? days : 0;
  const hoursN = typeof hours === "number" ? hours : 0;
  if (raw.notifyCalendarBefore === undefined) {
    raw.notifyCalendarBefore = daysN || hoursN || 0;
  }
  if (raw.notifyCalendarBeforeUnit === undefined) {
    raw.notifyCalendarBeforeUnit = hoursN ? "hours" : "days";
  }
  delete raw.notifyCalendarDaysBefore;
  delete raw.notifyCalendarHoursBefore;
}

export function applyAccentColor(hex: string): void {
  const root = document.documentElement;
  // Parse hex to rgb
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);

  root.style.setProperty("--mcp-accent", `rgba(${r}, ${g}, ${b}, 0.55)`);
  root.style.setProperty("--mcp-accent-dim", `rgba(${r}, ${g}, ${b}, 0.10)`);
  root.style.setProperty("--mcp-accent-faint", `rgba(${r}, ${g}, ${b}, 0.15)`);
  root.style.setProperty(
    "--mcp-accent-ultra-dim",
    `rgba(${r}, ${g}, ${b}, 0.08)`,
  );
  root.style.setProperty("--mcp-accent-hover", `rgba(${r}, ${g}, ${b}, 0.18)`);
  root.style.setProperty("--mcp-accent-glow", `rgba(${r}, ${g}, ${b}, 0.18)`);

  // Also set Obsidian's --interactive-accent so finance/analytics views follow the color
  root.style.setProperty(
    "--interactive-accent",
    `rgba(${r}, ${g}, ${b}, 0.55)`,
  );
  root.style.setProperty("--text-accent", `rgba(${r}, ${g}, ${b}, 0.9)`);

  // Calendar nav arrows and title
  root.style.setProperty("--color-arrow", `rgba(${r}, ${g}, ${b}, 0.7)`);
  root.style.setProperty("--color-text-title", `rgba(${r}, ${g}, ${b}, 0.9)`);
}

export function applyGlassBgColor(hex: string, opacity?: number): void {
  const root = document.documentElement;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const alpha = opacity != null ? opacity / 100 : 0.55;

  root.style.setProperty("--mcp-glass-bg", `rgba(${r}, ${g}, ${b}, ${alpha})`);
  root.style.setProperty(
    "--mcp-glass-highlight",
    `rgba(${r + 5}, ${g + 5}, ${b + 5}, ${Math.max(0.01, alpha * 0.05)})`,
  );
}

/** Panel shape: radius / blur / density — applied to every glass panel & modal. */
export function applyPanelShape(options: {
  panelRadius?: number;
  panelBlur?: number;
  panelDensity?: number;
}): void {
  const root = document.documentElement;
  const radius = options.panelRadius ?? 16;
  const blur = options.panelBlur ?? 0;
  const density = options.panelDensity ?? 50;

  root.style.setProperty("--mcp-radius", `${radius}px`);
  root.style.setProperty("--mcp-radius-lg", `${Math.round(radius * 1.25)}px`);
  root.style.setProperty("--mcp-radius-sm", `${Math.max(4, Math.round(radius * 0.75))}px`);
  root.style.setProperty("--mcp-blur", blur > 0 ? `blur(${blur}px)` : "blur(0px)");
  // Density 0..100 → padding scale 0.75..1.35 used by panel CSS
  const padScale = 0.75 + (density / 100) * 0.6;
  root.style.setProperty("--mcp-panel-pad-scale", String(Number(padScale.toFixed(2))));
}

/** User message bubble colors are static (CSS `--mcp-chat-user-bg`) — no settings. */

export function applyAllColors(options: ISettings): void {
  const root = document.documentElement;

  const setIfHas = (cssVar: string, value?: string) => {
    if (value) root.style.setProperty(cssVar, value);
  };

  setIfHas("--mcp-bg", options.bgColor);
  setIfHas("--mcp-surface", options.surfaceColor);
  setIfHas("--mcp-surface-2", options.surface2Color);
  setIfHas("--mcp-surface-hover", options.surfaceHoverColor);
  setIfHas("--mcp-success", options.successColor);
  setIfHas("--mcp-danger", options.dangerColor);
  setIfHas("--mcp-warning", options.warningColor);
  setIfHas("--mcp-amber", options.amberColor);
  setIfHas("--mcp-text", options.textColor);
  setIfHas("--mcp-text-muted", options.textMutedColor);
  setIfHas("--mcp-text-faint", options.textFaintColor);

  if (options.glassBorderColor) {
    root.style.setProperty("--mcp-glass-border", options.glassBorderColor);
  }
  if (options.glassHighlightColor) {
    root.style.setProperty("--mcp-glass-highlight", options.glassHighlightColor);
  }
}

export function appHasPeriodicNotesPluginLoaded(): boolean {
  // Undocumented periodic-notes plugin API
  const appWithPlugins = window.app as unknown as {
    plugins: {
      getPlugin: (id: string) => {
        settings?: { weekly?: { enabled?: boolean } };
      };
    };
  };
  const periodicNotes = appWithPlugins.plugins.getPlugin("periodic-notes");
  return !!periodicNotes?.settings?.weekly?.enabled;
}

export class CalendarSettingsTab extends PluginSettingTab {
  private plugin: CalendarPlugin;
  private activeTab = "general";
  private ntfyTopicText: TextComponent | null = null;

  constructor(app: App, plugin: CalendarPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    // Rich custom UI (tabs, banners, color pickers) is imperative, so it is
    // mounted from a single custom row. PluginSettingTab.display() is
    // deprecated since Obsidian 1.13 and must not be used at minAppVersion 1.13.
    return [
      {
        type: "group",
        cls: "worklife-settings-host",
        items: [
          {
            name: tRaw("settings.general.tabGeneral"),
            searchable: false,
            render: (setting: Setting) => {
              this.renderInto(setting.settingEl);
            },
          },
        ],
      },
    ];
  }

  private renderInto(host: HTMLElement): void {
    host.empty();
    host.addClass("worklife-settings-ui");
    this.render(host);
  }

  /** Card-style section: icon + title + optional desc, returns body for settings rows. */
  private section(
    parent: HTMLElement,
    opts: { title: string; desc?: string; icon?: string; tone?: "default" | "warning" | "accent" },
  ): HTMLElement {
    const card = parent.createDiv({
      cls: `wl-settings-card${opts.tone && opts.tone !== "default" ? ` wl-settings-card--${opts.tone}` : ""}`,
    });
    const head = card.createDiv({ cls: "wl-settings-card-head" });
    if (opts.icon) {
      const iconEl = head.createDiv({ cls: "wl-settings-card-icon" });
      setIcon(iconEl, opts.icon);
    }
    const titles = head.createDiv({ cls: "wl-settings-card-titles" });
    titles.createDiv({ cls: "wl-settings-card-title", text: opts.title });
    if (opts.desc) {
      titles.createDiv({ cls: "wl-settings-card-desc", text: opts.desc });
    }
    return card.createDiv({ cls: "wl-settings-card-body" });
  }

  /** Compact note / callout under a section. */
  private note(parent: HTMLElement, text: string, cls = "wl-settings-note"): HTMLElement {
    const el = parent.createDiv({ cls });
    el.setText(text);
    return el;
  }

  /** Code sample block (```hello``` / ```dashboard```). */
  private codeSample(parent: HTMLElement, code: string): HTMLElement {
    const pre = parent.createEl("pre", { cls: "mcp-code-block wl-settings-code" });
    pre.createEl("code", { text: code });
    return pre;
  }

  private render(containerEl: HTMLElement = this.containerEl): void {
    containerEl.empty();

    if (!appHasDailyNotesPluginLoaded()) {
      const banner = containerEl.createDiv({ cls: "wl-settings-banner wl-settings-banner--warn" });
      banner.createDiv({
        cls: "wl-settings-banner-title",
        text: tRaw("settings.general.dailyNotesWarning"),
      });
      banner.createEl("p", {
        cls: "wl-settings-banner-desc",
        text: tRaw("settings.general.dailyNotesWarningDesc"),
      });
    }

    // ── Tab shell: icon rail + content ──
    const shell = containerEl.createDiv({ cls: "wl-settings-shell" });
    const tabBar = shell.createDiv({ cls: "wl-settings-tabs" });
    const tabs: { key: string; label: string; icon: string }[] = [
      { key: "general", label: tRaw("settings.tabs.general"), icon: "sliders-horizontal" },
      { key: "interface", label: tRaw("settings.tabs.interface"), icon: "layout-dashboard" },
      { key: "dashboard", label: tRaw("settings.tabs.dashboard"), icon: "gauge" },
      { key: "schedule", label: tRaw("settings.tabs.schedule"), icon: "calendar-days" },
      { key: "finance", label: tRaw("settings.tabs.finance"), icon: "wallet" },
      { key: "weather", label: tRaw("settings.tabs.weather"), icon: "cloud-sun" },
      { key: "appearance", label: tRaw("settings.tabs.appearance"), icon: "palette" },
      { key: "sync", label: tRaw("settings.tabs.sync"), icon: "refresh-cw" },
      { key: "notifications", label: tRaw("settings.tabs.notifications"), icon: "bell" },
      { key: "ai", label: tRaw("settings.tabs.ai"), icon: "sparkles" },
    ];

    const tabButtons: Record<string, HTMLButtonElement> = {};
    const tabContainers: Record<string, HTMLDivElement> = {};
    const contentWrap = shell.createDiv({ cls: "wl-settings-content" });

    for (const tab of tabs) {
      const btn = tabBar.createEl("button", {
        cls: "wl-settings-tab",
        attr: { type: "button", "data-tab": tab.key },
      });
      const iconEl = btn.createSpan({ cls: "wl-settings-tab-icon" });
      setIcon(iconEl, tab.icon);
      btn.createSpan({ cls: "wl-settings-tab-label", text: tab.label });
      tabButtons[tab.key] = btn;
      btn.addEventListener("click", () => this.switchTab(tab.key));
    }

    for (const tab of tabs) {
      const container = contentWrap.createDiv({
        cls: "wl-settings-panel",
      });
      container.style.display = tab.key === this.activeTab ? "" : "none";
      const descKey = `settings.tabs.${tab.key}Desc`;
      const desc = tRaw(descKey);
      if (desc && desc !== descKey) {
        container.createEl("p", { cls: "wl-settings-panel-desc", text: desc });
      }
      tabContainers[tab.key] = container;
    }

    tabButtons[this.activeTab]?.addClass("active");

    // ── General ──
    const general = tabContainers["general"];

    const identity = this.section(general, {
      title: tRaw("settings.general.sectionIdentity"),
      desc: tRaw("settings.general.sectionIdentityDesc"),
      icon: "user-round",
    });

    this.addUserNameSetting(identity);

    new Setting(identity)
      .setName(tRaw("settings.general.languageLabel"))
      .setDesc(tRaw("settings.general.languageDesc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("system", tRaw("settings.general.languageSystem"));
        dropdown.addOption("ru", tRaw("settings.general.languageRu"));
        dropdown.addOption("en", tRaw("settings.general.languageEn"));
        dropdown.setValue(this.plugin.options.language || "system");
        dropdown.onChange(async (value: "ru" | "en" | "system") => {
          await this.plugin.writeOptions({ language: value });
          initLocale(value);
          this.render();
          new Notice(tRaw("settings.language.restartNotice"));
        });
      });

    new Setting(identity)
      .setName(tRaw("settings.general.startOfWeekLabel"))
      .setDesc(tRaw("settings.general.startOfWeekDesc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("system", tRaw("settings.general.startOfWeekSystem"));
        dropdown.addOption("monday", tRaw("settings.general.startOfWeekMonday"));
        dropdown.addOption("sunday", tRaw("settings.general.startOfWeekSunday"));
        dropdown.setValue(this.plugin.options.startOfWeek || "system");
        dropdown.onChange(async (value: "monday" | "sunday" | "system") => {
          await this.plugin.writeOptions({ startOfWeek: value });
        });
      });

    const updates = this.section(general, {
      title: tRaw("settings.general.sectionUpdates"),
      desc: tRaw("settings.update.checkEnabledDesc"),
      icon: "download",
    });
    new Setting(updates)
      .setName(tRaw("settings.update.checkEnabled"))
      .setDesc(tRaw("settings.update.checkEnabledDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.checkPluginUpdates !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ checkPluginUpdates: value });
        });
      });
    const updateRow = updates.createDiv({ cls: "wl-settings-actions" });
    new Setting(updateRow)
      .setName(tRaw("settings.update.checkNow"))
      .addButton((btn) => {
        btn.setButtonText(tRaw("settings.update.checkNow"));
        btn.onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText(tRaw("settings.update.checking"));
          try {
            const latest = await checkForPluginUpdate(this.plugin, { force: true });
            const current = this.plugin.manifest.version;
            if (!latest) {
              new Notice(tRaw("settings.update.upToDate", { version: current }));
            }
          } catch {
            new Notice(tRaw("settings.update.checkFailed"));
          } finally {
            btn.setDisabled(false);
            btn.setButtonText(tRaw("settings.update.checkNow"));
          }
        });
      })
      .addButton((btn) => {
        let updating = false;
        const setEnabled = (enabled: boolean) => {
          if (updating) return;
          btn.setDisabled(!enabled);
          btn.buttonEl.toggleClass("is-disabled", !enabled);
          btn.buttonEl.toggleClass("mod-cta", enabled);
          btn.setButtonText(tRaw("settings.update.updateNow"));
        };
        setEnabled(Boolean(get(pluginUpdateInfo).version));
        const unsub = pluginUpdateInfo.subscribe((info) => {
          setEnabled(Boolean(info.version));
        });
        btn.onClick(async () => {
          if (btn.disabled || updating) return;
          updating = true;
          btn.setDisabled(true);
          btn.setButtonText(tRaw("settings.update.updating"));
          try {
            let latest: LatestRelease | null = null;
            try {
              latest = (await fetchLatestRelease()) ?? getCachedRelease();
            } catch {
              latest = getCachedRelease();
            }
            const current = this.plugin.manifest.version;
            if (!latest) {
              new Notice(tRaw("settings.update.checkFailed"));
              return;
            }
            if (compareVersions(latest.version, current) <= 0) {
              pluginUpdateInfo.set({ version: null });
              new Notice(tRaw("settings.update.upToDate", { version: current }));
              return;
            }
            const result = await updatePluginNow(this.plugin, latest);
            if (result.ok) {
              new Notice(tRaw("settings.update.updateSuccess", { version: latest.version }));
              if (result.error === "reload-required") {
                new Notice(tRaw("settings.update.reloadRequired"));
              }
            } else {
              new Notice(`${tRaw("settings.update.updateFailed")}: ${result.error || ""}`);
            }
          } catch (e) {
            new Notice(`${tRaw("settings.update.updateFailed")}: ${errorMessage(e)}`);
          } finally {
            updating = false;
            setEnabled(Boolean(get(pluginUpdateInfo).version));
          }
        });
        void unsub;
      })
      .addButton((btn) => {
        const setEnabled = (enabled: boolean) => {
          btn.setDisabled(!enabled);
          btn.buttonEl.toggleClass("is-disabled", !enabled);
          btn.buttonEl.toggleClass("mod-cta", false);
          btn.setButtonText(tRaw("settings.update.openRelease"));
        };
        setEnabled(Boolean(get(pluginUpdateInfo).version));
        const unsub = pluginUpdateInfo.subscribe((info) => {
          setEnabled(Boolean(info.version));
        });
        btn.onClick(async () => {
          if (btn.disabled) return;
          try {
            let latest: LatestRelease | null = null;
            try {
              latest = (await fetchLatestRelease()) ?? getCachedRelease();
            } catch {
              latest = getCachedRelease();
            }
            const current = this.plugin.manifest.version;
            if (!latest) {
              new Notice(tRaw("settings.update.checkFailed"));
              return;
            }
            if (compareVersions(latest.version, current) <= 0) {
              pluginUpdateInfo.set({ version: null });
              new Notice(tRaw("settings.update.upToDate", { version: current }));
              return;
            }
            openPluginRelease(latest);
          } catch {
            new Notice(tRaw("settings.update.checkFailed"));
          }
        });
        void unsub;
      });

    const dataCard = this.section(general, {
      title: tRaw("settings.general.sectionDataCleanup"),
      desc: tRaw("settings.general.sectionDataCleanupDesc"),
      icon: "database",
    });
    this.addDataCleanupSettings(dataCard);

    // ── Interface ──
    const iface = tabContainers["interface"];

    const panels = this.section(iface, {
      title: tRaw("settings.general.sectionPanels"),
      desc: tRaw("settings.general.sectionPanelsDesc"),
      icon: "panel-top",
    });
    this.addShowStatusBarSetting(panels);
    this.addDtwShowOnAllPagesSetting(panels);
    this.addViewSwitcherModeSetting(panels);
    this.addHabitTrackerModeSetting(panels);
    this.addWeightControlSetting(panels);

    const taskBehavior = this.section(iface, {
      title: tRaw("settings.general.sectionTaskBehavior"),
      desc: tRaw("settings.general.sectionTaskBehaviorDesc"),
      icon: "list-checks",
    });
    this.addCarryOverOverdueSetting(taskBehavior);

    // ── Dashboard ──
    const dashboard = tabContainers["dashboard"];

    const widgets = this.section(dashboard, {
      title: tRaw("settings.dashboard.sectionWidgets"),
      desc: tRaw("settings.dashboard.sectionWidgetsDesc"),
      icon: "layout-grid",
    });
    new Setting(widgets)
      .setName(tRaw("settings.dashboard.showTasks"))
      .setDesc(tRaw("settings.dashboard.showTasksDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.dashboardShowTasks !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ dashboardShowTasks: value });
        });
      });
    new Setting(widgets)
      .setName(tRaw("settings.dashboard.showHabits"))
      .setDesc(tRaw("settings.dashboard.showHabitsDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.dashboardShowHabits !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ dashboardShowHabits: value });
        });
      });
    new Setting(widgets)
      .setName(tRaw("settings.dashboard.showGoals"))
      .setDesc(tRaw("settings.dashboard.showGoalsDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.dashboardShowGoals !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ dashboardShowGoals: value });
        });
      });

    const helloCard = this.section(dashboard, {
      title: tRaw("settings.dashboard.sectionHello"),
      desc: tRaw("settings.general.sectionHelloDesc"),
      icon: "hand",
    });
    this.addHelloButtonSettings(helloCard);

    const dashBlock = this.section(dashboard, {
      title: tRaw("settings.dashboard.blockTitle"),
      desc: tRaw("settings.dashboard.blockDesc"),
      icon: "code-2",
    });
    this.codeSample(dashBlock, "```dashboard\n```");
    this.note(dashBlock, tRaw("settings.dashboard.blockHint"));

    // ── Schedule ──
    const schedule = tabContainers["schedule"];
    const scheduleCard = this.section(schedule, {
      title: tRaw("settings.schedule.sectionDisplay"),
      desc: tRaw("settings.schedule.sectionDisplayDesc"),
      icon: "eye",
    });
    this.addScheduleDisplaySettings(scheduleCard);

    // ── Finance ──
    const finance = tabContainers["finance"];
    this.addFinanceSettings(finance);

    // ── Weather ──
    const weather = tabContainers["weather"];
    this.addWeatherSettings(weather);

    // ── Appearance ──
    const appearance = tabContainers["appearance"];

    const quick = this.section(appearance, {
      title: tRaw("settings.appearance.sectionQuick"),
      desc: tRaw("settings.appearance.intro"),
      icon: "sparkles",
    });
    this.addAccentColorSetting(quick);
    this.addGlassBgColorSetting(quick);
    this.addPanelShapeSettings(quick);

    const advanced = this.section(appearance, {
      title: tRaw("settings.appearance.sectionAdvanced"),
      desc: tRaw("settings.appearance.sectionAdvancedDesc"),
      icon: "palette",
    });
    this.addColorSettings(advanced);

    // ── Sync ──
    const sync = tabContainers["sync"];

    const vaultCard = this.section(sync, {
      title: tRaw("settings.sync.sectionVault"),
      desc: tRaw("settings.sync.sectionVaultDesc"),
      icon: "hard-drive",
    });
    this.addSyncConflictCleanupSetting(vaultCard);

    this.addLanSyncSettings(sync);

    this.addGitHubGistSettings(sync);

    // Подключаемые ICS-календари — источник внешних данных, как и Gist-синхронизация
    const calendarsCard = this.section(sync, {
      title: tRaw("settings.calendars.section"),
      desc: tRaw("settings.calendars.sectionDesc"),
      icon: "calendar-plus",
    });
    this.addCalendarSubscriptionsSettings(calendarsCard);

    // ── Notifications ──
    const notif = tabContainers["notifications"];
    this.addNotificationSettings(notif);

    // ── AI ──
    const ai = tabContainers["ai"];
    this.addOllamaSettings(ai);

    // Support footer (quiet, after all tabs)
    const footer = containerEl.createDiv({ cls: "wl-settings-footer" });
    const footerText = footer.createDiv({ cls: "wl-settings-footer-text" });
    footerText.createDiv({
      cls: "wl-settings-footer-title",
      text: tRaw("settings.general.supportTitle"),
    });
    footerText.createEl("p", {
      cls: "wl-settings-footer-desc",
      text: tRaw("settings.general.supportDesc"),
    });
    const footerActions = footer.createDiv({ cls: "wl-settings-footer-actions" });
    const coffeeBtn = footerActions.createEl("a", {
      cls: "wl-settings-footer-btn",
      text: tRaw("settings.general.supportBtn"),
      href: "https://boosty.to/atins/donate",
    });
    coffeeBtn.setAttribute("target", "_blank");
    coffeeBtn.setAttribute("rel", "noopener");
    const starBtn = footerActions.createEl("a", {
      cls: "wl-settings-footer-btn wl-settings-footer-btn--ghost",
      text: tRaw("settings.general.githubStarBtn"),
      href: "https://github.com/AtinsS/WorkLife-Calendar-for-Obsidian",
    });
    starBtn.setAttribute("target", "_blank");
    starBtn.setAttribute("rel", "noopener");

    this._tabButtons = tabButtons;
    this._tabContainers = tabContainers;
  }

  private _tabButtons: Record<string, HTMLButtonElement> = {};
  private _tabContainers: Record<string, HTMLDivElement> = {};

  private switchTab(key: string): void {
    this.activeTab = key;
    for (const [k, btn] of Object.entries(this._tabButtons)) {
      btn.toggleClass("active", k === key);
    }
    for (const [k, container] of Object.entries(this._tabContainers)) {
      container.style.display = k === key ? "" : "none";
    }
  }

  addUserNameSetting(container: HTMLElement): void {
    new Setting(container)
      .setName(tRaw("settings.general.userName"))
      .setDesc(tRaw("settings.general.userNameDesc"))
      .addText((text) => {
        text
          .setPlaceholder(tRaw("settings.general.userNamePlaceholder"))
          .setValue(this.plugin.options.userName || "")
          .onChange(async (value) => {
            await this.plugin.writeOptions({ userName: value });
          });
        text.inputEl.addClass("mcp-input-lg");
      });
  }

  addHelloButtonSettings(container: HTMLElement): void {
    new Setting(container)
      .setName(tRaw("settings.general.showTasksBtn"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.helloShowTasksBtn !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ helloShowTasksBtn: value });
        });
      });

    new Setting(container)
      .setName(tRaw("settings.general.showAnalyticsBtn"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.helloShowAnalyticsBtn !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ helloShowAnalyticsBtn: value });
        });
      });

    new Setting(container)
      .setName(tRaw("settings.general.showFinanceBtn"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.helloShowFinanceBtn !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ helloShowFinanceBtn: value });
        });
      });

    new Setting(container)
      .setName(tRaw("settings.general.showScheduleBtn"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.helloShowScheduleBtn !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ helloShowScheduleBtn: value });
        });
      });

    new Setting(container)
      .setName(tRaw("settings.general.showSearch"))
      .setDesc(tRaw("settings.general.showSearchDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.helloShowSearch !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ helloShowSearch: value });
        });
      });

    new Setting(container)
      .setName(tRaw("settings.general.showWeight"))
      .setDesc(tRaw("settings.general.showWeightDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.helloShowWeight !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ helloShowWeight: value });
        });
      });

    this.note(container, tRaw("settings.general.helloBlockDesc"));
    this.codeSample(container, "```hello\n```");
    this.note(container, tRaw("settings.general.helloBlockHint"));
  }

  addShowStatusBarSetting(container: HTMLElement): void {
    new Setting(container)
      .setName(tRaw("settings.general.statusBar"))
      .setDesc(tRaw("settings.general.statusBarDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.showStatusBar);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ showStatusBar: value });
          // Toggle visibility in real-time
          const el = document.querySelector(".mcp-dtw-global");
          if (el) (el as HTMLElement).style.display = value ? "" : "none";
        });
      });
  }

  addDtwShowOnAllPagesSetting(container: HTMLElement): void {
    new Setting(container)
      .setName(tRaw("settings.general.statusBarAllPages"))
      .setDesc(tRaw("settings.general.statusBarAllPagesDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.dtwShowOnAllPages);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ dtwShowOnAllPages: value });
        });
      });
  }

  addHabitTrackerModeSetting(container: HTMLElement): void {
    new Setting(container)
      .setName(tRaw("settings.general.habitTrackerMode"))
      .setDesc(tRaw("settings.general.habitTrackerModeDesc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("separate", tRaw("settings.general.habitModeSeparate"));
        dropdown.addOption("hidden", tRaw("settings.general.habitModeHidden"));
        // Старый режим "panel" → "separate" (привычки больше не в панели задач)
        const raw = this.plugin.options.habitTrackerMode;
        const current = raw === "hidden" ? "hidden" : "separate";
        dropdown.setValue(current);
        dropdown.onChange(async (value: string) => {
          await this.plugin.writeOptions({
            habitTrackerMode: value === "hidden" ? "hidden" : "separate",
          });
        });
      });
  }

  addViewSwitcherModeSetting(container: HTMLElement): void {
    new Setting(container)
      .setName(tRaw("settings.general.viewSwitcherMode"))
      .setDesc(tRaw("settings.general.viewSwitcherModeDesc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("everywhere", tRaw("settings.general.viewSwitcherEverywhere"));
        dropdown.addOption("desktop", tRaw("settings.general.viewSwitcherDesktop"));
        dropdown.addOption("mobile", tRaw("settings.general.viewSwitcherMobile"));
        dropdown.addOption("hidden", tRaw("settings.general.viewSwitcherHidden"));
        const raw = this.plugin.options.viewSwitcherMode;
        dropdown.setValue(
          raw === "desktop" || raw === "mobile" || raw === "hidden" ? raw : "everywhere",
        );
        dropdown.onChange(async (value: string) => {
          await this.plugin.writeOptions({
            viewSwitcherMode:
              value === "desktop" || value === "mobile" || value === "hidden"
                ? value
                : "everywhere",
          });
        });
      });
  }

  addWeightControlSetting(container: HTMLElement): void {
    new Setting(container)
      .setName(tRaw("settings.general.weightControl"))
      .setDesc(tRaw("settings.general.weightControlDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.weightControlEnabled !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ weightControlEnabled: value });
        });
      });
  }

  private getVaultFolders(): string[] {
    const folders: string[] = [];
    const root = this.app.vault.getRoot();
    const walk = (folder: TFolder) => {
      for (const child of folder.children || []) {
        if (child instanceof TFolder) {
          folders.push(child.path);
          walk(child);
        }
      }
    };
    walk(root);
    return folders.sort();
  }

  addScheduleDisplaySettings(container: HTMLElement): void {
    const opts = this.plugin.options;
    const items: { key: string; name: string; desc: string }[] = [
      {
        key: "scheduleShowTime",
        name: tRaw("settings.schedule.showTime"),
        desc: tRaw("settings.schedule.showTimeDesc"),
      },
      {
        key: "scheduleShowStatus",
        name: tRaw("settings.schedule.showStatus"),
        desc: tRaw("settings.schedule.showStatusDesc"),
      },
      {
        key: "scheduleShowPriority",
        name: tRaw("settings.schedule.showPriority"),
        desc: tRaw("settings.schedule.showPriorityDesc"),
      },
      {
        key: "scheduleShowWorkBadge",
        name: tRaw("settings.schedule.showWorkBadge"),
        desc: tRaw("settings.schedule.showWorkBadgeDesc"),
      },
      {
        key: "scheduleShowNoteBadge",
        name: tRaw("settings.schedule.showNoteBadge"),
        desc: tRaw("settings.schedule.showNoteBadgeDesc"),
      },
      {
        key: "scheduleShowDeadline",
        name: tRaw("settings.schedule.showDeadline"),
        desc: tRaw("settings.schedule.showDeadlineDesc"),
      },
      {
        key: "scheduleShowOverdue",
        name: tRaw("settings.schedule.showOverdue"),
        desc: tRaw("settings.schedule.showOverdueDesc"),
      },
      {
        key: "scheduleShowDescription",
        name: tRaw("settings.schedule.showDescription"),
        desc: tRaw("settings.schedule.showDescriptionDesc"),
      },
      {
        key: "scheduleShowNowIndicator",
        name: tRaw("settings.schedule.showNowIndicator"),
        desc: tRaw("settings.schedule.showNowIndicatorDesc"),
      },
      {
        key: "scheduleShowDeadlineEvents",
        name: tRaw("settings.schedule.showDeadlineEvents"),
        desc: tRaw("settings.schedule.showDeadlineEventsDesc"),
      },
    ];
    for (const item of items) {
      new Setting(container)
        .setName(item.name)
        .setDesc(item.desc)
        .addToggle((toggle) => {
          toggle.setValue(opts[item.key as keyof typeof opts] as boolean);
          toggle.onChange(async (value) => {
            await this.plugin.writeOptions({ [item.key]: value });
          });
        });
    }
  }

  /** Подключаемые ICS-календари: список, добавление (в т.ч. пресет «Праздники РФ»), обновление. */
  addCalendarSubscriptionsSettings(container: HTMLElement): void {
    const wrapper = container.createDiv({ cls: "wl-cal-subs" });

    // ── add form ──
    const form = wrapper.createDiv({ cls: "wl-cal-sub-form" });
    const nameInput = form.createEl("input", {
      cls: "wl-cal-sub-input",
      attr: {
        type: "text",
        placeholder: tRaw("settings.calendars.namePlaceholder"),
        maxlength: "60",
      },
    });
    const urlInput = form.createEl("input", {
      cls: "wl-cal-sub-input wl-cal-sub-input-url",
      attr: {
        type: "url",
        placeholder: tRaw("settings.calendars.urlPlaceholder"),
        spellcheck: "false",
      },
    });

    const addBtn = form.createEl("button", {
      cls: "mod-cta",
      text: tRaw("settings.calendars.add"),
      attr: { type: "button" },
    });
    const presetBtn = form.createEl("button", {
      text: tRaw("settings.calendars.addRuHolidays"),
      attr: { type: "button" },
    });
    const refreshAllBtn = form.createEl("button", {
      text: tRaw("settings.calendars.refreshAll"),
      attr: { type: "button" },
    });

    const listEl = wrapper.createDiv({ cls: "wl-cal-sub-list" });

    const subsOf = (): ICalendarSubscription[] => this.plugin.options.calendarSubscriptions ?? [];

    const saveSubs = async (subs: ICalendarSubscription[]): Promise<void> => {
      await this.plugin.writeOptions({ calendarSubscriptions: subs });
    };

    const renderList = (): void => {
      listEl.empty();
      const subs = subsOf();
      const statusMap = get(subscriptionStatus);

      if (subs.length === 0) {
        listEl.createDiv({ cls: "wl-cal-sub-empty", text: tRaw("settings.calendars.empty") });
        return;
      }

      for (const sub of subs) {
        const row = listEl.createDiv({ cls: "wl-cal-sub-row" });
        row.style.setProperty("--cal-color", sub.color);

        const colorWrap = row.createDiv({ cls: "wl-cal-sub-color" });
        const colorInput = colorWrap.createEl("input", {
          attr: { type: "color", value: sub.color, title: tRaw("settings.calendars.color") },
        });
        colorInput.addEventListener("input", () => {
          row.style.setProperty("--cal-color", colorInput.value);
        });
        colorInput.addEventListener("change", () => {
          void (async () => {
            const next = subsOf().map((s) => (s.id === sub.id ? { ...s, color: colorInput.value } : s));
            await saveSubs(next);
            renderList();
          })();
        });

        const info = row.createDiv({ cls: "wl-cal-sub-info" });
        const titleRow = info.createDiv({ cls: "wl-cal-sub-title-row" });
        titleRow.createSpan({ text: sub.name, cls: "wl-cal-sub-name" });
        const enabledLabel = titleRow.createEl("label", { cls: "wl-cal-sub-toggle" });
        const enabledInput = enabledLabel.createEl("input", {
          attr: { type: "checkbox", ...(sub.enabled ? { checked: "true" } : {}) },
        });
        enabledLabel.createSpan({ text: tRaw("settings.calendars.enabled") });
        enabledInput.addEventListener("change", () => {
          void (async () => {
            const next = subsOf().map((s) => (s.id === sub.id ? { ...s, enabled: enabledInput.checked } : s));
            await saveSubs(next);
            if (enabledInput.checked) {
              await refreshSubscription(this.app, { ...sub, enabled: true }, true);
            } else {
              forgetSubscription(sub.id);
            }
            renderList();
          })();
        });

        info.createDiv({ cls: "wl-cal-sub-url", text: sub.url });

        const st = statusMap[sub.id];
        const statusEl = info.createDiv({ cls: "wl-cal-sub-status" });
        if (st?.loading) {
          statusEl.setText(tRaw("settings.calendars.loading"));
        } else if (st?.lastError) {
          statusEl.setText(tRaw("settings.calendars.error", { message: st.lastError }));
          statusEl.addClass("is-error");
        } else if (st?.lastFetched) {
          const time = new Date(st.lastFetched).toLocaleString();
          statusEl.setText(
            tRaw("settings.calendars.lastUpdated", {
              time,
              count: st.eventCount ?? 0,
            }),
          );
        } else {
          statusEl.setText(tRaw("settings.calendars.neverFetched"));
        }

        const actions = row.createDiv({ cls: "wl-cal-sub-actions" });
        const refreshBtn = actions.createEl("button", {
          cls: "wl-cal-sub-btn",
          text: tRaw("settings.calendars.refresh"),
          attr: { type: "button", title: tRaw("settings.calendars.refresh") },
        });
        refreshBtn.addEventListener("click", () => {
          void (async () => {
            refreshBtn.disabled = true;
            await refreshSubscription(this.app, sub, true);
            renderList();
          })();
        });

        const deleteBtn = actions.createEl("button", {
          cls: "wl-cal-sub-btn wl-cal-sub-btn-danger",
          text: tRaw("common.delete"),
          attr: { type: "button", title: tRaw("common.delete") },
        });
        deleteBtn.addEventListener("click", () => {
          void (async () => {
            forgetSubscription(sub.id);
            await saveSubs(subsOf().filter((s) => s.id !== sub.id));
            renderList();
          })();
        });
      }
    };

    const addSubscription = async (sub: ICalendarSubscription): Promise<void> => {
      const subs = subsOf();
      if (subs.some((s) => s.url === sub.url)) {
        new Notice(tRaw("settings.calendars.duplicateUrl"));
        return;
      }
      await saveSubs([...subs, sub]);
      nameInput.value = "";
      urlInput.value = "";
      await refreshSubscription(this.app, sub, true);
      renderList();
    };

    addBtn.addEventListener("click", () => {
      const name = nameInput.value.trim() || tRaw("settings.calendars.defaultName");
      const url = urlInput.value.trim();
      if (!/^https?:\/\//i.test(url)) {
        new Notice(tRaw("settings.calendars.invalidUrl"));
        urlInput.focus();
        return;
      }
      void addSubscription({
        id: `cal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        name,
        url,
        color: nextCalendarColor(subsOf()),
        enabled: true,
      });
    });

    presetBtn.addEventListener("click", () => {
      void addSubscription(ruHolidaysSubscription());
    });

    refreshAllBtn.addEventListener("click", () => {
      void (async () => {
        refreshAllBtn.disabled = true;
        await refreshAllSubscriptions(this.app, subsOf(), true);
        refreshAllBtn.disabled = false;
        renderList();
      })();
    });

    renderList();
  }

  addWeatherSettings(container: HTMLElement): void {
    const opts = this.plugin.options;

    const weatherCard = this.section(container, {
      title: tRaw("settings.weather.showWeather"),
      desc: tRaw("settings.weather.showWeatherDesc"),
      icon: "cloud-sun",
    });

    new Setting(weatherCard)
      .setName(tRaw("settings.weather.showWeather"))
      .setDesc(tRaw("settings.weather.showWeatherDesc"))
      .addToggle((toggle) => {
        toggle.setValue(opts.weatherEnabled);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ weatherEnabled: value });
        });
      });

    new Setting(weatherCard)
      .setName(tRaw("settings.weather.provider"))
      .setDesc(tRaw("settings.weather.providerDesc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("open-meteo", tRaw("settings.weather.providerOpenMeteo"));
        dropdown.addOption("openweathermap", tRaw("settings.weather.providerOpenWeatherMap"));
        dropdown.addOption("weatherapi", tRaw("settings.weather.providerWeatherAPI"));
        dropdown.addOption("visual-crossing", tRaw("settings.weather.providerVisualCrossing"));
        dropdown.setValue(opts.weatherProvider || "open-meteo");
        dropdown.onChange(async (value) => {
          await this.plugin.writeOptions({ weatherProvider: value });
          this.render(); // refresh to show/hide API key field
        });
      });

    const provider = (opts.weatherProvider || "open-meteo") as WeatherProvider;
    const needsKey = provider !== "open-meteo";

    // Attribution notice
    const attribution = getWeatherAttribution(provider);
    if (attribution) {
      this.note(weatherCard, attribution);
    }

    // WeatherAPI disclaimer (required by their TOS)
    if (provider === "weatherapi") {
      this.note(weatherCard, tRaw("settings.weather.disclaimer"));
    }

    if (needsKey) {
      const providerNames: Record<string, string> = {
        "openweathermap": "OpenWeatherMap (openweathermap.org)",
        "weatherapi": "WeatherAPI (weatherapi.com)",
        "visual-crossing": "Visual Crossing (visualcrossing.com)",
      };
      new Setting(weatherCard)
        .setName(tRaw("settings.weather.apiKey"))
        .setDesc(tRaw("settings.weather.apiKeyDesc", { provider: providerNames[provider] || provider }))
        .addText((text) => {
          text
            .setPlaceholder(tRaw("settings.weather.apiKeyPlaceholder"))
            .setValue(opts.weatherApiKey || "")
            .onChange(async (value) => {
              await this.plugin.writeOptions({ weatherApiKey: value });
            });
          text.inputEl.type = "password";
          text.inputEl.addClass("mcp-input-xl");
        });
    }

    new Setting(weatherCard)
      .setName(tRaw("settings.weather.latitude"))
      .setDesc(tRaw("settings.weather.latitudeDesc"))
      .addText((text) => {
        text
          .setPlaceholder("55.75")
          .setValue(String(opts.weatherLatitude ?? 55.75))
          .onChange(async (value) => {
            const num = parseFloat(value);
            if (!isNaN(num) && num >= -90 && num <= 90) {
              await this.plugin.writeOptions({ weatherLatitude: num });
            }
          });
        text.inputEl.type = "number";
        text.inputEl.min = "-90";
        text.inputEl.max = "90";
        text.inputEl.step = "0.01";
        text.inputEl.addClass("mcp-input-md");
      });

    new Setting(weatherCard)
      .setName(tRaw("settings.weather.longitude"))
      .setDesc(tRaw("settings.weather.longitudeDesc"))
      .addText((text) => {
        text
          .setPlaceholder("37.62")
          .setValue(String(opts.weatherLongitude ?? 37.62))
          .onChange(async (value) => {
            const num = parseFloat(value);
            if (!isNaN(num) && num >= -180 && num <= 180) {
              await this.plugin.writeOptions({ weatherLongitude: num });
            }
          });
        text.inputEl.type = "number";
        text.inputEl.min = "-180";
        text.inputEl.max = "180";
        text.inputEl.step = "0.01";
        text.inputEl.addClass("mcp-input-md");
      });

    // Test & confirm buttons
    const btnRow = weatherCard.createDiv({ cls: "mcp-btn-row" });

    const testBtn = btnRow.createEl("button", { text: tRaw("settings.weather.checkConnection") });
    testBtn.addClass("mcp-btn");
    testBtn.addEventListener("click", () => {
      void (async () => {
        testBtn.disabled = true;
        testBtn.textContent = tRaw("settings.weather.checking");
        testBtn.removeClass("mcp-color-success", "mcp-color-danger");
        const current = this.plugin.options;
        const lat = current.weatherLatitude ?? 55.75;
        const lon = current.weatherLongitude ?? 37.62;
        const prov = (current.weatherProvider || "open-meteo") as WeatherProvider;
        const key = current.weatherApiKey;
        const today = new Date().toISOString().slice(0, 10);
        try {
          const days = await fetchWeekWeather(lat, lon, today, today, prov, key, { skipCache: true, throwOnError: true });
          if (days.length > 0) {
            testBtn.textContent = `✓ ${days[0].icon} ${days[0].tempMin}..${days[0].tempMax}° ${days[0].label}`;
            testBtn.addClass("mcp-color-success");
          } else {
            testBtn.textContent = tRaw("settings.weather.noData");
            testBtn.addClass("mcp-color-danger");
          }
        } catch (e: unknown) {
          testBtn.textContent = `✗ ${e instanceof Error ? e.message : tRaw("settings.weather.connectionError")}`;
          testBtn.addClass("mcp-color-danger");
        }
        window.setTimeout(() => {
          testBtn.disabled = false;
          testBtn.removeClass("mcp-color-success", "mcp-color-danger");
          testBtn.textContent = tRaw("settings.weather.checkConnection");
        }, 5000);
      })();
    });

    // Weather animation previews
    const previews = this.section(container, {
      title: tRaw("settings.weather.previewTitle"),
      desc: tRaw("settings.weather.previewDesc"),
      icon: "eye",
    });
    this.addWeatherPreviews(previews);
  }

  private addWeatherPreviews(container: HTMLElement): void {
    const wrapper = container.createDiv({ cls: "weather-previews" });

    const cards = [
      { cls: "wp-sun", emoji: "☀️", label: tRaw("weather.preview.sunny"), code: "0", anim: "sun" },
      { cls: "wp-partly", emoji: "🌤️", label: tRaw("weather.preview.partly"), code: "1", anim: "partly" },
      { cls: "wp-clouds", emoji: "⛅", label: tRaw("weather.preview.cloudy"), code: "2", anim: "clouds" },
      { cls: "wp-gloom", emoji: "☁️", label: tRaw("weather.preview.overcast"), code: "3", anim: "gloom" },
      { cls: "wp-fog", emoji: "🌫️", label: tRaw("weather.preview.fog"), code: "45,48", anim: "fog" },
      { cls: "wp-rain", emoji: "🌧️", label: tRaw("weather.preview.rain"), code: "51–67", anim: "rain" },
      { cls: "wp-snow", emoji: "🌨️", label: tRaw("weather.preview.snow"), code: "71–77,85", anim: "snow" },
      { cls: "wp-storm", emoji: "⛈️", label: tRaw("weather.preview.storm"), code: "95–99", anim: "storm" },
    ];

    for (const c of cards) {
      const card = wrapper.createDiv({ cls: `wp-card ${c.cls}` });

      if (c.anim === "sun") {
        const sun = card.createDiv({ cls: "wp-sun-obj wp-sun-obj--minimal" });
        sun.createDiv({ cls: "wp-sun-core" });
      }
      if (c.anim === "partly") {
        const sun = card.createDiv({ cls: "wp-sun-obj wp-sun-obj--minimal" });
        sun.createDiv({ cls: "wp-sun-core" });
        for (let i = 0; i < 2; i++) {
          const cl = card.createDiv({ cls: "wp-cloud" });
          cl.style.setProperty("--wp-top", `${25 + i * 28}%`);
          cl.style.setProperty("--wp-delay", `${i * 3.5}s`);
          cl.style.setProperty("--wp-opacity", String(0.12 + Math.random() * 0.1));
        }
      }
      if (c.anim === "clouds") {
        for (let i = 0; i < 3; i++) {
          const cl = card.createDiv({ cls: "wp-cloud" });
          cl.style.setProperty("--wp-top", `${15 + i * 25}%`);
          cl.style.setProperty("--wp-delay", `${i * 3}s`);
          cl.style.setProperty("--wp-opacity", String(0.15 + Math.random() * 0.15));
        }
      }
      if (c.anim === "gloom") {
        card.createDiv({ cls: "wp-gloom-overlay" });
      }
      if (c.anim === "fog") {
        for (let i = 0; i < 4; i++) {
          const fl = card.createDiv({ cls: "wp-fog-layer" });
          fl.style.setProperty("--wp-top", `${10 + i * 20}%`);
          fl.style.setProperty("--wp-delay", `${i * 2}s`);
          fl.style.setProperty("--wp-duration", `${10 + i * 3}s`);
          fl.style.setProperty("--wp-opacity", String(0.15 + i * 0.08));
        }
      }
      if (c.anim === "rain") {
        for (let i = 0; i < 20; i++) {
          const d = card.createDiv({ cls: "wp-drop" });
          d.style.setProperty("--wp-left", `${Math.random() * 100}%`);
          d.style.setProperty("--wp-delay", `${Math.random() * 2}s`);
          d.style.setProperty("--wp-duration", `${0.4 + Math.random() * 0.4}s`);
        }
      }
      if (c.anim === "storm") {
        for (let i = 0; i < 30; i++) {
          const d = card.createDiv({ cls: "wp-drop h" });
          d.style.setProperty("--wp-left", `${Math.random() * 100}%`);
          d.style.setProperty("--wp-delay", `${Math.random() * 1.5}s`);
          d.style.setProperty("--wp-duration", `${0.3 + Math.random() * 0.3}s`);
        }
      }
      if (c.anim === "snow") {
        for (let i = 0; i < 25; i++) {
          const s = card.createDiv({ cls: "wp-snowflake" });
          s.textContent = "*";
          s.style.setProperty("--wp-left", `${Math.random() * 100}%`);
          s.style.setProperty("--wp-delay", `${Math.random() * 4}s`);
          s.style.setProperty("--wp-duration", `${2 + Math.random() * 3}s`);
          s.style.setProperty("--wp-size", `${8 + Math.random() * 8}px`);
          s.style.setProperty("--wp-opacity", String(0.4 + Math.random() * 0.4));
        }
      }

      const emoji = card.createDiv({ cls: "wp-emoji" });
      emoji.textContent = c.emoji;
      const label = card.createDiv({ cls: "wp-label" });
      label.textContent = `${c.label} (${c.code})`;
    }
  }

  addPanelShapeSettings(container: HTMLElement): void {
    const opts = this.plugin.options;
    const radius = opts.panelRadius ?? 16;
    const blur = opts.panelBlur ?? 0;
    const density = opts.panelDensity ?? 50;

    // ── Corner radius ──
    new Setting(container)
      .setName(`${tRaw("settings.appearance.panelRadius")} · ${radius}px`)
      .setDesc(tRaw("settings.appearance.panelRadiusDesc"))
      .addSlider((slider) => {
        slider
          .setLimits(0, 28, 2)
          .setValue(radius)
          .onChange(async (value) => {
            await this.plugin.writeOptions({ panelRadius: value });
            applyPanelShape({
              panelRadius: value,
              panelBlur: this.plugin.options.panelBlur,
              panelDensity: this.plugin.options.panelDensity,
            });
            slider.sliderEl
              .closest(".setting-item")
              ?.querySelector(".setting-item-name")
              ?.setText(`${tRaw("settings.appearance.panelRadius")} · ${value}px`);
          });
      });

    // ── Blur ──
    new Setting(container)
      .setName(`${tRaw("settings.appearance.panelBlur")} · ${blur}px`)
      .setDesc(tRaw("settings.appearance.panelBlurDesc"))
      .addSlider((slider) => {
        slider
          .setLimits(0, 30, 2)
          .setValue(blur)
          .onChange(async (value) => {
            await this.plugin.writeOptions({ panelBlur: value });
            applyPanelShape({
              panelRadius: this.plugin.options.panelRadius,
              panelBlur: value,
              panelDensity: this.plugin.options.panelDensity,
            });
            slider.sliderEl
              .closest(".setting-item")
              ?.querySelector(".setting-item-name")
              ?.setText(`${tRaw("settings.appearance.panelBlur")} · ${value}px`);
          });
      });

    // ── Density ──
    new Setting(container)
      .setName(`${tRaw("settings.appearance.panelDensity")} · ${density}`)
      .setDesc(tRaw("settings.appearance.panelDensityDesc"))
      .addSlider((slider) => {
        slider
          .setLimits(0, 100, 10)
          .setValue(density)
          .onChange(async (value) => {
            await this.plugin.writeOptions({ panelDensity: value });
            applyPanelShape({
              panelRadius: this.plugin.options.panelRadius,
              panelBlur: this.plugin.options.panelBlur,
              panelDensity: value,
            });
            slider.sliderEl
              .closest(".setting-item")
              ?.querySelector(".setting-item-name")
              ?.setText(`${tRaw("settings.appearance.panelDensity")} · ${value}`);
          });
      });

    // Reset shape to defaults
    new Setting(container)
      .setName(tRaw("settings.appearance.resetShape"))
      .setDesc(tRaw("settings.appearance.resetShapeDesc"))
      .addButton((btn) =>
        btn.setButtonText(tRaw("common.reset")).onClick(async () => {
          await this.plugin.writeOptions({
            panelRadius: 16,
            panelBlur: 0,
            panelDensity: 50,
          });
          applyPanelShape({ panelRadius: 16, panelBlur: 0, panelDensity: 50 });
          this.softRefresh();
        }),
      );
  }

  addAccentColorSetting(container: HTMLElement): void {
    const currentColor = this.plugin.options.accentColor || "#5f99e1";

    const setting = new Setting(container)
      .setName(tRaw("settings.appearance.accentColor"))
      .setDesc(tRaw("settings.appearance.accentColorDesc"))
      .addColorPicker((picker) => {
        picker.setValue(currentColor).onChange(async (value) => {
          await this.plugin.writeOptions({ accentColor: value });
          applyAccentColor(value);
        });
      });

    // Add a reset button
    setting.addButton((btn) =>
      btn
        .setButtonText(tRaw("common.reset"))
        .setTooltip(tRaw("settings.appearance.resetColors"))
        .onClick(async () => {
          const defaultColor = "#5f99e1";
          await this.plugin.writeOptions({ accentColor: defaultColor });
          applyAccentColor(defaultColor);
          this.softRefresh();
        }),
    );
  }

  addGlassBgColorSetting(container: HTMLElement): void {
    const currentColor = this.plugin.options.glassBgColor || "#1e2332";
    const currentOpacity = this.plugin.options.glassOpacity ?? 55;

    const setting = new Setting(container)
      .setName(tRaw("settings.appearance.glassBgColor"))
      .setDesc(tRaw("settings.appearance.glassBgColorDesc"))
      .addColorPicker((picker) => {
        picker.setValue(currentColor).onChange(async (value) => {
          await this.plugin.writeOptions({ glassBgColor: value });
          applyGlassBgColor(value, this.plugin.options.glassOpacity);
        });
      });

    setting.addButton((btn) =>
      btn
        .setButtonText(tRaw("common.reset"))
        .setTooltip(tRaw("settings.appearance.resetColors"))
        .onClick(async () => {
          const defaultColor = "#1e2332";
          await this.plugin.writeOptions({
            glassBgColor: defaultColor,
            glassOpacity: 55,
          });
          applyGlassBgColor(defaultColor, 55);
          this.softRefresh();
        }),
    );

    new Setting(container)
      .setName(`${tRaw("settings.appearance.glassOpacity")} · ${currentOpacity}%`)
      .setDesc(tRaw("settings.appearance.glassOpacityDesc", { value: currentOpacity }))
      .addSlider((slider) => {
        slider
          .setLimits(0, 100, 5)
          .setValue(currentOpacity)
          .onChange(async (value) => {
            await this.plugin.writeOptions({ glassOpacity: value });
            applyGlassBgColor(
              this.plugin.options.glassBgColor || "#1e2332",
              value,
            );
            const item = slider.sliderEl.closest(".setting-item");
            item
              ?.querySelector(".setting-item-name")
              ?.setText(`${tRaw("settings.appearance.glassOpacity")} · ${value}%`);
            item
              ?.querySelector(".setting-item-description")
              ?.setText(tRaw("settings.appearance.glassOpacityDesc", { value }));
          });
      });
  }

  addColorSettings(container: HTMLElement): void {
    // Main colors
    const mainColors = this.section(container, {
      title: tRaw("settings.appearance.sectionMainColors"),
      icon: "paint-bucket",
    });

    this.addColorPickerSetting(
      mainColors,
      tRaw("settings.appearance.bgColor"),
      tRaw("settings.appearance.bgColorDesc"),
      "bgColor",
      "#0E0F13"
    );

    this.addColorPickerSetting(
      mainColors,
      tRaw("settings.appearance.surfaceColor"),
      tRaw("settings.appearance.surfaceColorDesc"),
      "surfaceColor",
      "#171A21"
    );

    this.addColorPickerSetting(
      mainColors,
      tRaw("settings.appearance.surface2Color"),
      tRaw("settings.appearance.surface2ColorDesc"),
      "surface2Color",
      "#1E222B"
    );

    this.addColorPickerSetting(
      mainColors,
      tRaw("settings.appearance.surfaceHoverColor"),
      tRaw("settings.appearance.surfaceHoverColorDesc"),
      "surfaceHoverColor",
      "#252A36"
    );

    // Semantic colors
    const semanticColors = this.section(container, {
      title: tRaw("settings.appearance.sectionSemanticColors"),
      icon: "tags",
    });

    this.addColorPickerSetting(
      semanticColors,
      tRaw("settings.appearance.successColor"),
      tRaw("settings.appearance.successColorDesc"),
      "successColor",
      "#3DD68C"
    );

    this.addColorPickerSetting(
      semanticColors,
      tRaw("settings.appearance.dangerColor"),
      tRaw("settings.appearance.dangerColorDesc"),
      "dangerColor",
      "#F06565"
    );

    this.addColorPickerSetting(
      semanticColors,
      tRaw("settings.appearance.warningColor"),
      tRaw("settings.appearance.warningColorDesc"),
      "warningColor",
      "#F5A623"
    );

    this.addColorPickerSetting(
      semanticColors,
      tRaw("settings.appearance.amberColor"),
      tRaw("settings.appearance.amberColorDesc"),
      "amberColor",
      "#F5A623"
    );

    // Text colors
    const textColors = this.section(container, {
      title: tRaw("settings.appearance.sectionTextColors"),
      icon: "type",
    });

    this.addColorPickerSetting(
      textColors,
      tRaw("settings.appearance.textColor"),
      tRaw("settings.appearance.textColorDesc"),
      "textColor",
      "#E8ECF0"
    );

    this.addColorPickerSetting(
      textColors,
      tRaw("settings.appearance.textMutedColor"),
      tRaw("settings.appearance.textMutedColorDesc"),
      "textMutedColor",
      "#b7b8bb"
    );

    this.addColorPickerSetting(
      textColors,
      tRaw("settings.appearance.textFaintColor"),
      tRaw("settings.appearance.textFaintColorDesc"),
      "textFaintColor",
      "#3A3F4B"
    );

    // Glass panel colors
    const glassColors = this.section(container, {
      title: tRaw("settings.appearance.sectionGlass"),
      icon: "layers",
    });

    this.addColorPickerSetting(
      glassColors,
      tRaw("settings.appearance.glassBorderColor"),
      tRaw("settings.appearance.glassBorderColorDesc"),
      "glassBorderColor",
      "rgba(255, 255, 255, 0.06)"
    );

    this.addColorPickerSetting(
      glassColors,
      tRaw("settings.appearance.glassHighlightColor"),
      tRaw("settings.appearance.glassHighlightColorDesc"),
      "glassHighlightColor",
      "rgba(255, 255, 255, 0.02)"
    );

    // Reset all button
    const resetRow = container.createDiv({ cls: "wl-settings-actions" });
    new Setting(resetRow)
      .setName(tRaw("settings.appearance.resetAllColors"))
      .setDesc(tRaw("settings.appearance.resetAllColorsDesc"))
      .addButton((btn) =>
        btn
          .setButtonText(tRaw("settings.appearance.resetAllColors"))
          .setDestructive()
          .onClick(async () => {
            await this.plugin.writeOptions({
              bgColor: "#0E0F13",
              surfaceColor: "#171A21",
              surface2Color: "#1E222B",
              surfaceHoverColor: "#252A36",
              successColor: "#3DD68C",
              dangerColor: "#F06565",
              warningColor: "#F5A623",
              amberColor: "#F5A623",
              glassBorderColor: "rgba(255, 255, 255, 0.06)",
              glassHighlightColor: "rgba(255, 255, 255, 0.02)",
              textColor: "#E8ECF0",
              textMutedColor: "#b7b8bb",
              textFaintColor: "#3A3F4B",
            });
            this.render();
          }),
      );
  }

  private addColorPickerSetting(
    container: HTMLElement,
    name: string,
    desc: string,
    key: string,
    defaultValue: string
  ): void {
    const currentColor = (this.plugin.options as unknown as Record<string, string | undefined>)[key] || defaultValue;

    new Setting(container)
      .setName(name)
      .setDesc(desc)
      .addColorPicker((picker) => {
        picker.setValue(currentColor).onChange(async (value) => {
          await this.plugin.writeOptions({ [key]: value });
          applyAllColors(this.plugin.options);
        });
      })
      .addButton((btn) =>
        btn
          .setButtonText(tRaw("common.reset"))
          .setTooltip(tRaw("settings.appearance.resetColors"))
          .onClick(async () => {
            await this.plugin.writeOptions({ [key]: defaultValue });
            applyAllColors(this.plugin.options);
            this.render();
          })
      );
  }

  addWorkTaskSettings(container: HTMLElement): void {
    new Setting(container)
      .setName(tRaw("settings.general.defaultPaymentType"))
      .setDesc(tRaw("settings.general.defaultPaymentTypeDesc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("hour", tRaw("settings.general.paymentTypeHour"));
        dropdown.addOption("day", tRaw("settings.general.paymentTypeDay"));
        dropdown.setValue(this.plugin.options.defaultPaymentType);
        dropdown.onChange(async (value) => {
          await this.plugin.writeOptions({
            defaultPaymentType: value as "hour" | "day",
          });
        });
      });

    new Setting(container)
      .setName(tRaw("settings.general.defaultRate"))
      .setDesc(tRaw("settings.general.defaultRateDesc"))
      .addText((text) => {
        text
          .setPlaceholder("0")
          .setValue(String(this.plugin.options.defaultRate || ""))
          .onChange(async (value) => {
            await this.plugin.writeOptions({ defaultRate: parseFloat(value) || 0 });
          });
        text.inputEl.type = "number";
        text.inputEl.min = "0";
        text.inputEl.addClass("mcp-input-md");
      });
  }

  /** Finance: currency, work-task defaults, month-summary export folders. */
  addFinanceSettings(container: HTMLElement): void {
    const currency = this.section(container, {
      title: tRaw("settings.finance.sectionCurrency"),
      desc: tRaw("settings.finance.currencyDesc"),
      icon: "coins",
    });

    new Setting(currency)
      .setName(tRaw("settings.finance.currency"))
      .setDesc(tRaw("settings.finance.currencyDesc"))
      .addDropdown((dropdown) => {
        const presets = [
          { value: "", label: tRaw("settings.finance.currencyDefault") },
          { value: "₽", label: "₽ — RUB" },
          { value: "$", label: "$ — USD" },
          { value: "€", label: "€ — EUR" },
          { value: "£", label: "£ — GBP" },
          { value: "₸", label: "₸ — KZT" },
          { value: "₴", label: "₴ — UAH" },
          { value: "₺", label: "₺ — TRY" },
          { value: "¥", label: "¥ — CNY/JPY" },
          { value: "₮", label: "₮ — MNT" },
          { value: "₾", label: "₾ — GEL" },
          { value: "₿", label: "₿ — BTC" },
        ];
        for (const p of presets) dropdown.addOption(p.value, p.label);
        const current = this.plugin.options.financeCurrency ?? "";
        if (current && !presets.some((p) => p.value === current)) {
          dropdown.addOption(current, `${current} — ${tRaw("settings.finance.currencyCustom")}`);
        }
        dropdown.setValue(current);
        dropdown.onChange(async (value) => {
          await this.plugin.writeOptions({ financeCurrency: value });
        });
      });

    new Setting(currency)
      .setName(tRaw("settings.finance.currencyCustom"))
      .setDesc(tRaw("settings.finance.currencyCustomDesc"))
      .addText((text) => {
        text
          .setPlaceholder("₽")
          .setValue(this.plugin.options.financeCurrency ?? "")
          .onChange(async (value) => {
            await this.plugin.writeOptions({ financeCurrency: value.trim() });
          });
        text.inputEl.addClass("mcp-input-md");
      });

    const work = this.section(container, {
      title: tRaw("settings.general.sectionWorkTasks"),
      desc: tRaw("settings.general.sectionWorkTasksDesc"),
      icon: "briefcase",
    });
    this.addWorkTaskSettings(work);

    const exportCard = this.section(container, {
      title: tRaw("settings.finance.sectionExport"),
      desc: tRaw("settings.finance.sectionExportDesc"),
      icon: "folder-output",
    });

    new Setting(exportCard)
      .setName(tRaw("settings.finance.exportFolderMd"))
      .setDesc(tRaw("settings.finance.exportFolderMdDesc"))
      .addText((text) => {
        text
          .setPlaceholder(tRaw("settings.finance.exportFolderPlaceholder"))
          .setValue(this.plugin.options.financeExportFolder ?? "")
          .onChange(async (value) => {
            await this.plugin.writeOptions({ financeExportFolder: value.trim() });
          });
        text.inputEl.addClass("mcp-input-md");
      })
      .addExtraButton((btn) => {
        btn
          .setIcon("folder")
          .setTooltip(tRaw("settings.finance.exportFolderPick"))
          .onClick(() => {
            void import("./modals/FolderSuggestModal").then(({ FolderSuggestModal }) => {
              new FolderSuggestModal(this.app, (folder) => {
                void this.plugin.writeOptions({ financeExportFolder: folder });
                this.render();
              }).open();
            });
          });
      });

    new Setting(exportCard)
      .setName(tRaw("settings.finance.exportFolderExcel"))
      .setDesc(tRaw("settings.finance.exportFolderExcelDesc"))
      .addText((text) => {
        text
          .setPlaceholder(tRaw("settings.finance.exportFolderPlaceholder"))
          .setValue(this.plugin.options.financeExcelExportFolder ?? "")
          .onChange(async (value) => {
            await this.plugin.writeOptions({ financeExcelExportFolder: value.trim() });
          });
        text.inputEl.addClass("mcp-input-md");
      })
      .addExtraButton((btn) => {
        btn
          .setIcon("folder")
          .setTooltip(tRaw("settings.finance.exportFolderPick"))
          .onClick(() => {
            void import("./modals/FolderSuggestModal").then(({ FolderSuggestModal }) => {
              new FolderSuggestModal(this.app, (folder) => {
                void this.plugin.writeOptions({ financeExcelExportFolder: folder });
                this.render();
              }).open();
            });
          });
      });
  }

  addCarryOverOverdueSetting(container: HTMLElement): void {
    new Setting(container)
      .setName(tRaw("settings.general.carryOverOverdue"))
      .setDesc(tRaw("settings.general.carryOverOverdueDesc"))
      .addToggle((toggle) => {
        toggle.setValue(!!this.plugin.options.carryOverOverdue);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ carryOverOverdue: value });
        });
      });

    new Setting(container)
      .setName(tRaw("settings.general.autoStartTimerOnWork"))
      .setDesc(tRaw("settings.general.autoStartTimerOnWorkDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.autoStartTimerOnWork !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ autoStartTimerOnWork: value });
        });
      });
  }

  /** Лимиты автоочистки — намеренно вне вкладки «Синхронизация». */
  addDataCleanupSettings(container: HTMLElement): void {
    new Setting(container)
      .setName(tRaw("settings.general.autoCleanupThreshold"))
      .setDesc(
        tRaw("settings.general.autoCleanupThresholdDesc"),
      )
      .addText((text) => {
        text
          .setPlaceholder("1000")
          .setValue(String(this.plugin.options.autoCleanupThreshold || 1000))
          .onChange(async (value) => {
            const num = parseInt(value);
            if (!isNaN(num) && num >= 10) {
              await this.plugin.writeOptions({ autoCleanupThreshold: num });
            }
          });
        text.inputEl.type = "number";
        text.inputEl.min = "10";
        text.inputEl.max = "10000";
        text.inputEl.addClass("mcp-input-sm");
      });

    new Setting(container)
      .setName(tRaw("settings.general.timeLogCleanupThreshold"))
      .setDesc(
        tRaw("settings.general.timeLogCleanupThresholdDesc"),
      )
      .addText((text) => {
        text
          .setPlaceholder("1000")
          .setValue(String(this.plugin.options.timeLogCleanupThreshold || 1000))
          .onChange(async (value) => {
            const num = parseInt(value);
            if (!isNaN(num) && num >= 10) {
              await this.plugin.writeOptions({ timeLogCleanupThreshold: num });
            }
          });
        text.inputEl.type = "number";
        text.inputEl.min = "10";
        text.inputEl.max = "10000";
        text.inputEl.addClass("mcp-input-sm");
      });

    this.note(container, tRaw("settings.general.formatCleanup"));
  }

  addSyncConflictCleanupSetting(container: HTMLElement): void {
    new Setting(container)
      .setName(tRaw("settings.sync.syncConflictCleanup"))
      .setDesc(tRaw("settings.sync.syncConflictCleanupDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.syncConflictCleanupEnabled !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ syncConflictCleanupEnabled: value });
        });
      });
  }

  /** LAN sync server — direct phone ⇄ plugin channel (desktop only). */
  addLanSyncSettings(container: HTMLElement): void {
    const card = this.section(container, {
      title: tRaw("settings.sync.sectionLan"),
      desc: tRaw("settings.sync.sectionLanDesc"),
      icon: "wifi",
    });
    this.note(card, tRaw("settings.sync.lanSecurityNote"), "wl-settings-note");

    new Setting(card)
      .setName(tRaw("settings.sync.lanEnabled"))
      .setDesc(tRaw("settings.sync.lanEnabledDesc"))
      .addToggle((toggle) => {
        toggle.setValue(!!this.plugin.options.lanSyncEnabled);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ lanSyncEnabled: value });
          this.render();
        });
      });

    if (!this.plugin.options.lanSyncEnabled) return;

    new Setting(card)
      .setName(tRaw("settings.sync.lanPort"))
      .setDesc(tRaw("settings.sync.lanPortDesc"))
      .addText((text) => {
        text
          .setPlaceholder("27123")
          .setValue(String(this.plugin.options.lanSyncPort ?? 27123))
          .onChange(async (value) => {
            const port = parseInt(value, 10);
            if (Number.isFinite(port) && port > 0 && port < 65536) {
              await this.plugin.writeOptions({ lanSyncPort: port });
            }
          });
        text.inputEl.type = "number";
        text.inputEl.addClass("mcp-input-sm");
      });

    new Setting(card)
      .setName(tRaw("settings.sync.lanToken"))
      .setDesc(tRaw("settings.sync.lanTokenDesc"))
      .addText((text) => {
        text
          .setPlaceholder("…")
          .setValue(this.plugin.options.lanSyncToken || "")
          .onChange(async (value) => {
            await this.plugin.writeOptions({ lanSyncToken: value.trim() });
          });
        text.inputEl.type = "text";
        text.inputEl.addClass("mcp-input-xl");
      })
      .addButton((btn) => {
        btn.setButtonText(tRaw("settings.sync.lanTokenGenerate")).onClick(async () => {
          const bytes = new Uint8Array(16);
          (window.crypto ?? ({} as Crypto)).getRandomValues?.(bytes);
          const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
          await this.plugin.writeOptions({ lanSyncToken: token });
          this.render();
        });
      });

    const status = this.plugin.lanSync?.getStatus();
    if (status?.running) {
      this.note(card, tRaw("settings.sync.lanRunning"), "wl-settings-note");
      for (const url of status.urls ?? []) {
        this.note(card, url, "wl-settings-note wl-settings-note-mono");
      }
    } else if (status?.error) {
      this.note(card, `${tRaw("settings.sync.lanError")}: ${status.error}`, "wl-settings-note");
    }
    this.note(card, tRaw("settings.sync.lanHowTo"), "wl-settings-note");
  }

  addGitHubGistSettings(container: HTMLElement): void {
    const gist = this.section(container, {
      title: tRaw("settings.sync.sectionGithubGist"),
      desc: tRaw("settings.sync.gistDesc1"),
      icon: "github",
    });

    const howTo = gist.createDiv({ cls: "wl-settings-note" });
    const gistB = howTo.createEl("b");
    gistB.textContent = tRaw("settings.sync.gistHowTo");
    howTo.createEl("br");
    howTo.appendText("1. GitHub → Settings → Credentials");
    howTo.createEl("br");
    howTo.appendText("2. Personal access tokens → Tokens (classic)");
    howTo.createEl("br");
    howTo.appendText(`3. ${tRaw("settings.sync.gistHowToStep1")}`);
    howTo.createEl("br");
    howTo.appendText(`4. ${tRaw("settings.sync.gistHowToStep2")}`);

    new Setting(gist)
      .setName(tRaw("settings.sync.githubToken"))
      .setDesc(tRaw("settings.sync.githubTokenDesc"))
      .addText((text) => {
        text
          .setPlaceholder("ghp_...")
          .setValue(this.plugin.options.githubToken || "")
          .onChange(async (value) => {
            await this.plugin.writeOptions({ githubToken: value });
          });
        text.inputEl.type = "password";
        text.inputEl.addClass("mcp-input-xl");
      });

    new Setting(gist)
      .setName(tRaw("settings.sync.gistSyncBtn"))
      .setDesc(tRaw("settings.sync.gistSyncBtnDesc"))
      .addButton((btn) =>
        btn
          .setButtonText(tRaw("settings.sync.gistSync"))
          .setCta()
          .onClick(async () => {
            const { syncToGist, gistSyncStatus, connectGist } =
              await import("./services/GistSyncService");
            const token = this.plugin.options.githubToken;

            if (!token) {
              new Notice(tRaw("settings.sync.gistTokenRequired"));
              return;
            }

            // Check token permissions first
            const connectResult = await connectGist(token);
            if (connectResult.warning) {
              new Notice(connectResult.warning);
              return;
            }
            if (!connectResult.success) {
              new Notice(tRaw("settings.general.errorPrefix", { error: connectResult.error }));
              return;
            }

            const result = await syncToGist();
            if (result.success) {
              const status = get(gistSyncStatus);
              // Re-render settings to show the URL field
              this.render();
              new Notice(
                tRaw("settings.sync.gistSyncComplete", { url: status.rawUrl }),
              );
            } else {
              new Notice(tRaw("settings.general.errorPrefix", { error: result.error }));
            }
          }),
      );

    new Setting(gist)
      .setName(tRaw("settings.sync.gistAutoSync"))
      .setDesc(
        tRaw("settings.sync.gistAutoSyncDesc"),
      )
      .addToggle((toggle) => {
        toggle.setValue(!!this.plugin.options.gistAutoSync);
        toggle.onChange(async (value) => {
          const { setAutoSync } = await import("./services/GistSyncService");
          await this.plugin.writeOptions({ gistAutoSync: value });
          setAutoSync(value);
          if (value) {
            // Show status
            const statusEl = document.getElementById("gist-auto-sync-status");
            if (statusEl)
              statusEl.textContent = tRaw("settings.sync.gistAutoSyncOn");
          }
        });
      });

    // Auto-sync status indicator
    const statusDesc = createDiv({ cls: "mcp-gist-sync-status" });
    statusDesc.id = "gist-auto-sync-status";
    statusDesc.textContent = this.plugin.options.gistAutoSync
      ? tRaw("settings.sync.gistAutoSyncOn")
      : tRaw("settings.sync.gistAutoSyncOff");
    gist
      .querySelector(".setting-item:last-child")
      ?.appendChild(statusDesc);

    if (this.plugin.options.gistRawUrl) {
      new Setting(gist)
        .setName(tRaw("settings.sync.gistCalendarUrl"))
        .setDesc(tRaw("settings.sync.gistCalendarUrlDesc"))
        .addText((text) => {
          text.setValue(this.plugin.options.gistRawUrl || "").setDisabled(true);
          text.inputEl.addClass("mcp-input-full");
        });
    }
  }

  addNotificationSettings(container: HTMLElement): void {
    const local = this.section(container, {
      title: tRaw("settings.notifications.sectionGeneral"),
      desc: tRaw("settings.notifications.enabledDesc"),
      icon: "bell-ring",
    });

    new Setting(local)
      .setName(tRaw("settings.notifications.enabled"))
      .setDesc(tRaw("settings.notifications.enabledDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.notificationsEnabled);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ notificationsEnabled: value });
          this.plugin.notificationService?.restart();
        });
      });

    new Setting(local)
      .setName(tRaw("settings.notifications.reminderMinutes"))
      .setDesc(tRaw("settings.notifications.reminderMinutesDesc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("1", tRaw("settings.sync.intervalMinutes", { n: 1 }));
        dropdown.addOption("5", tRaw("settings.sync.intervalMinutes", { n: 5 }));
        dropdown.addOption("10", tRaw("settings.sync.intervalMinutes", { n: 10 }));
        dropdown.addOption("15", tRaw("settings.sync.intervalMinutes", { n: 15 }));
        dropdown.addOption("30", tRaw("settings.sync.intervalMinutes", { n: 30 }));
        dropdown.addOption("60", tRaw("settings.sync.intervalHour"));
        dropdown.setValue(String(this.plugin.options.reminderMinutesBefore));
        dropdown.onChange(async (value) => {
          await this.plugin.writeOptions({ reminderMinutesBefore: parseInt(value) });
        });
      });

    const types = this.section(container, {
      title: tRaw("settings.notifications.typesTitle"),
      desc: tRaw("settings.notifications.typesDesc"),
      icon: "list-filter",
    });

    new Setting(types)
      .setName(tRaw("settings.notifications.notifyReminders"))
      .setDesc(tRaw("settings.notifications.notifyRemindersDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.notifyReminders);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ notifyReminders: value });
        });
      });

    new Setting(types)
      .setName(tRaw("settings.notifications.notifyOverdue"))
      .setDesc(tRaw("settings.notifications.notifyOverdueDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.notifyOverdue);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ notifyOverdue: value });
        });
      });

    new Setting(types)
      .setName(tRaw("settings.notifications.notifyEstimateExceeded"))
      .setDesc(tRaw("settings.notifications.notifyEstimateExceededDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.notifyEstimateExceeded);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ notifyEstimateExceeded: value });
        });
      });

    new Setting(types)
      .setName(tRaw("settings.notifications.notifyDeadlines"))
      .setDesc(tRaw("settings.notifications.notifyDeadlinesDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.notifyDeadlines);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ notifyDeadlines: value });
        });
      });

    new Setting(types)
      .setName(tRaw("settings.notifications.notifyCalendarEvents"))
      .setDesc(tRaw("settings.notifications.notifyCalendarEventsDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.notifyCalendarEvents !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ notifyCalendarEvents: value });
        });
      });

    new Setting(types)
      .setName(tRaw("settings.notifications.notifyCalendarBefore"))
      .setDesc(tRaw("settings.notifications.notifyCalendarBeforeDesc"))
      .addText((text) => {
        text.inputEl.type = "number";
        text.inputEl.min = "0";
        text.inputEl.max = "30";
        const current = this.plugin.options.notifyCalendarBefore
          ?? defaultSettings.notifyCalendarBefore;
        text.setValue(String(current));
        text.onChange(async (value) => {
          const num = Math.max(0, Math.min(30, parseInt(value, 10) || 0));
          await this.plugin.writeOptions({ notifyCalendarBefore: num });
        });
      })
      .addDropdown((dropdown) => {
        dropdown.addOption("days", tRaw("settings.notifications.notifyCalendarBeforeUnitDays"));
        dropdown.addOption("hours", tRaw("settings.notifications.notifyCalendarBeforeUnitHours"));
        const unit = this.plugin.options.notifyCalendarBeforeUnit
          ?? defaultSettings.notifyCalendarBeforeUnit;
        dropdown.setValue(unit);
        dropdown.onChange(async (value) => {
          await this.plugin.writeOptions({
            notifyCalendarBeforeUnit: value === "hours" ? "hours" : "days",
          });
        });
      });

    new Setting(types)
      .setName(tRaw("settings.notifications.notifyCalendarHour"))
      .setDesc(tRaw("settings.notifications.notifyCalendarHourDesc"))
      .addDropdown((dropdown) => {
        for (let h = 0; h < 24; h += 1) {
          dropdown.addOption(String(h), `${String(h).padStart(2, "0")}:00`);
        }
        dropdown.setValue(String(this.plugin.options.notifyCalendarHour ?? 9));
        dropdown.onChange(async (value) => {
          await this.plugin.writeOptions({ notifyCalendarHour: parseInt(value, 10) || 9 });
        });
      });

    const ntfy = this.section(container, {
      title: tRaw("settings.notifications.sectionNtfy"),
      desc: tRaw("settings.notifications.ntfyEnabledDesc"),
      icon: "smartphone",
    });

    new Setting(ntfy)
      .setName(tRaw("settings.notifications.ntfyEnabled"))
      .setDesc(tRaw("settings.notifications.ntfyEnabledDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.ntfyEnabled);
        toggle.onChange(async (value) => {
          if (value && !this.plugin.options.ntfyTopic) {
            const uuid = crypto.randomUUID();
            await this.plugin.writeOptions({ ntfyEnabled: value, ntfyTopic: uuid });
            this.ntfyTopicText?.setValue(uuid);
          } else {
            await this.plugin.writeOptions({ ntfyEnabled: value });
          }
          this.plugin.notificationService?.restart();
        });
      });

    this.note(ntfy, tRaw("settings.notifications.ntfyPrivacyNote"), "wl-settings-note");

    new Setting(ntfy)
      .setName(tRaw("settings.notifications.ntfyTopic"))
      .setDesc(tRaw("settings.notifications.ntfyTopicDesc"))
      .addText((text) => {
        this.ntfyTopicText = text;
        text
          .setPlaceholder("a7f9b2c4-8e1d-4f3a-9c5b-2d6e8f0a1b3c")
          .setValue(this.plugin.options.ntfyTopic)
          .onChange(async (value) => {
            await this.plugin.writeOptions({ ntfyTopic: value });
          });
        text.inputEl.addClass("mcp-input-lg");
      });

    new Setting(ntfy)
      .setName(tRaw("settings.notifications.ntfyScheduled"))
      .setDesc(tRaw("settings.notifications.ntfyScheduledDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.ntfyScheduledEnabled);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ ntfyScheduledEnabled: value });
          if (value) {
            this.plugin.notificationService?.scheduleNtfyPush();
            // Auto-test scheduled push (skip if this device is excluded from scheduling)
            if (!this.plugin.notificationService?.isNtfyScheduledDisabledOnThisDevice()) {
              const result = await this.plugin.notificationService?.testNtfyScheduled();
              if (!result?.ok) {
                new Notice(`ntfy.sh scheduled test failed: ${result?.error || "unknown"}`);
              }
            }
          }
        });
      });

    new Setting(ntfy)
      .setName(tRaw("settings.notifications.ntfyScheduledSkipDevice"))
      .setDesc(tRaw("settings.notifications.ntfyScheduledSkipDeviceDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.notificationService?.isNtfyScheduledDisabledOnThisDevice() ?? false);
        toggle.onChange((value) => {
          this.plugin.notificationService?.setNtfyScheduledDisabledOnThisDevice(value);
          if (!value) {
            this.plugin.notificationService?.scheduleNtfyPush();
          }
        });
      });

    new Setting(ntfy)
      .setName(tRaw("settings.notifications.ntfyDailyDigest"))
      .setDesc(tRaw("settings.notifications.ntfyDailyDigestDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.ntfyDailyDigestEnabled);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ ntfyDailyDigestEnabled: value });
          if (value) {
            void this.plugin.notificationService?.scheduleNtfyDailyDigest();
          } else {
            this.plugin.notificationService?.cancelScheduledDigest();
          }
        });
      });

    new Setting(ntfy)
      .setName(tRaw("settings.notifications.ntfyDigestDelayed"))
      .setDesc(tRaw("settings.notifications.ntfyDigestDelayedDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.ntfyDigestDelayed !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ ntfyDigestDelayed: value });
          if (this.plugin.options.ntfyDailyDigestEnabled) {
            void this.plugin.notificationService?.scheduleNtfyDailyDigest();
          }
        });
      });

    new Setting(ntfy)
      .setName(tRaw("settings.notifications.ntfyDigestTime"))
      .setDesc(tRaw("settings.notifications.ntfyDigestTimeDesc"))
      .addText((text) => {
        text.inputEl.type = "time";
        text.setValue(this.plugin.options.ntfyDigestTime || "06:00");
        text.onChange(async (value) => {
          const time = /^\d{2}:\d{2}$/.test(value) ? value : "06:00";
          await this.plugin.writeOptions({ ntfyDigestTime: time });
          if (this.plugin.options.ntfyDailyDigestEnabled) {
            void this.plugin.notificationService?.scheduleNtfyDailyDigest();
          }
        });
      });

    new Setting(ntfy)
      .setName(tRaw("settings.notifications.ntfyDigestCommand"))
      .setDesc(tRaw("settings.notifications.ntfyDigestCommandDesc"))
      .addButton((btn) => {
        btn.setButtonText(tRaw("settings.notifications.ntfyDigestSendNow"));
        btn.onClick(async () => {
          const result = await this.plugin.notificationService?.sendDigestNow();
          if (!result?.ok) {
            new Notice(result?.error || "ntfy.sh digest failed");
          } else {
            new Notice(tRaw("settings.notifications.ntfyDigestSent"));
          }
        });
      });

    this.addNotificationDiagnostics(container);
  }

  private addNotificationDiagnostics(container: HTMLElement): void {
    const diag = this.section(container, {
      title: tRaw("settings.notifications.sectionDiagnostics"),
      icon: "activity",
    });

    const panel = diag.createDiv({ cls: "mcp-notif-panel" });

    const render = async () => {
      panel.empty();
      const diagnostics = await loadNotificationDiagnostics(this.app);
      const permission = "Notification" in window
        ? Notification.permission
        : "unavailable";

      const toolbar = panel.createDiv({ cls: "mcp-notif-toolbar" });
      toolbar.createDiv({
        text: tRaw("settings.notifications.diagnosticsChannels"),
        cls: "setting-item-name",
      });
      const actions = toolbar.createDiv({ cls: "mcp-notif-actions" });
      const refreshBtn = actions.createEl("button", { text: tRaw("settings.notifications.diagnosticsRefresh") });
      refreshBtn.addClass("mod-cta");
      refreshBtn.addEventListener("click", () => void render());
      const clearBtn = actions.createEl("button", { text: tRaw("settings.notifications.diagnosticsClear") });
      clearBtn.addEventListener("click", () => {
        void (async () => {
          await clearNotificationHistory(this.app);
          await render();
        })();
      });

      const grid = panel.createDiv({ cls: "mcp-notif-grid" });

      const addMetric = (label: string, value: string, tone: "ok" | "warn" | "bad" | "muted") => {
        const item = grid.createDiv({ cls: "mcp-notif-metric" });
        item.createDiv({
          text: label,
          cls: "setting-item-description mcp-notif-metric-label",
        });
        const toneClass = `mcp-notif-metric-${tone}`;
        item.createDiv({ text: value, cls: `mcp-notif-metric-value ${toneClass}` });
      };

      addMetric(
        tRaw("settings.notifications.diagnosticsLocal"),
        `${this.plugin.options.notificationsEnabled ? tRaw("common.enabled") : tRaw("common.disabled")} · ${this.formatNotificationPermission(permission)}`,
        this.plugin.options.notificationsEnabled && permission === "granted" ? "ok" : "warn"
      );

      addMetric(
        "ntfy.sh",
        this.plugin.options.ntfyEnabled
          ? `${tRaw("common.enabled")} · ${this.plugin.options.ntfyTopic || "—"}`
          : tRaw("common.disabled"),
        this.plugin.options.ntfyEnabled ? "ok" : "muted"
      );

      addMetric(
        tRaw("settings.notifications.ntfyScheduled"),
        this.plugin.options.ntfyScheduledEnabled ? tRaw("common.enabled") : tRaw("common.disabled"),
        this.plugin.options.ntfyScheduledEnabled ? "ok" : "muted"
      );

      addMetric(
        tRaw("settings.notifications.ntfyDailyDigest"),
        this.plugin.options.ntfyDailyDigestEnabled ? tRaw("common.enabled") : tRaw("common.disabled"),
        this.plugin.options.ntfyDailyDigestEnabled ? "ok" : "muted"
      );

      // Test buttons
      if (this.plugin.options.ntfyEnabled && this.plugin.options.ntfyTopic) {
        const testRow = panel.createDiv({ cls: "mcp-notif-toolbar" });
        const testActions = testRow.createDiv({ cls: "mcp-notif-actions" });

        const testNowBtn = testActions.createEl("button", { text: tRaw("settings.notifications.testNow") });
        testNowBtn.addClass("mod-cta");
        testNowBtn.addEventListener("click", () => {
          void (async () => {
            testNowBtn.disabled = true;
            testNowBtn.textContent = "...";
            const result = await this.plugin.notificationService?.testNtfyImmediate();
            testNowBtn.textContent = result?.ok ? "✓" : `✗ ${result?.error || ""}`;
            window.setTimeout(() => {
              testNowBtn.disabled = false;
              testNowBtn.textContent = tRaw("settings.notifications.testNow");
            }, 3000);
          })();
        });

        const testLaterBtn = testActions.createEl("button", { text: tRaw("settings.notifications.testScheduled") });
        testLaterBtn.addEventListener("click", () => {
          void (async () => {
            testLaterBtn.disabled = true;
            testLaterBtn.textContent = "...";
            const result = await this.plugin.notificationService?.testNtfyScheduled();
            testLaterBtn.textContent = result?.ok ? "✓ (1 min)" : `✗ ${result?.error || ""}`;
            window.setTimeout(() => {
              testLaterBtn.disabled = false;
              testLaterBtn.textContent = tRaw("settings.notifications.testScheduled");
            }, 3000);
          })();
        });
      }

      panel.createDiv({
        text: tRaw("settings.notifications.diagnosticsHistory"),
        cls: "setting-item-name mcp-notif-history-heading",
      });

      const historyWrap = panel.createDiv({ cls: "mcp-notif-history" });

      if (diagnostics.history.length === 0) {
        historyWrap.createDiv({
          text: tRaw("settings.notifications.diagnosticsEmpty"),
          cls: "setting-item-description mcp-notif-history-empty",
        });
        return;
      }

      for (const entry of diagnostics.history.slice(0, 12)) {
        const row = historyWrap.createDiv({ cls: "mcp-notif-history-row" });
        row.createDiv({
          text: this.formatTelemetryDate(entry.createdAt),
          cls: "mcp-notif-history-date",
        });

        const content = row.createDiv();
        content.createDiv({ text: entry.title, cls: "mcp-notif-history-title" });
        content.createDiv({ text: entry.body, cls: "mcp-notif-history-body" });
        if (entry.error) {
          content.createDiv({ text: entry.error, cls: "mcp-notif-history-error" });
        }

        const badgeClass = entry.status === "sent"
          ? "mcp-notif-badge-sent"
          : entry.status === "failed"
            ? "mcp-notif-badge-failed"
            : "mcp-notif-badge-muted";
        row.createDiv({ text: `${entry.channel} · ${entry.status}`, cls: `mcp-notif-history-badge ${badgeClass}` });
      }
    };

    void render();
  }

  private formatNotificationPermission(permission: string): string {
    if (permission === "granted") return tRaw("settings.notifications.permissionAllowed");
    if (permission === "denied") return tRaw("settings.notifications.permissionDenied");
    if (permission === "default") return tRaw("settings.notifications.permissionNeeded");
    return tRaw("settings.notifications.permissionUnavailable");
  }

  private formatTelemetryDate(value?: string): string {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return date.toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  addOllamaSettings(container: HTMLElement): void {
    // AI is desktop-only: hide the whole surface on mobile (user rule)
    const isMobile = typeof window !== "undefined" && window.innerWidth <= 768;
    if (isMobile) {
      const mobileCard = this.section(container, {
        title: tRaw("settings.ai.sectionOllama"),
        icon: "sparkles",
      });
      this.note(mobileCard, tRaw("settings.ai.mobileOnlyDesktop"));
      return;
    }

    // ── 1. On / off ──────────────────────────────────────────────────────
    const power = this.section(container, {
      title: tRaw("settings.ai.sectionOllama"),
      desc: tRaw("settings.ai.enabledDesc"),
      icon: "sparkles",
    });
    new Setting(power)
      .setName(tRaw("settings.ai.enabled"))
      .setDesc(tRaw("settings.ai.enabledDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.options.ollamaEnabled);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ ollamaEnabled: value });
          this.render();
        });
      });

    if (!this.plugin.options.ollamaEnabled) {
      this.note(power, tRaw("settings.ai.howToSteps"));
      this.note(power, tRaw("settings.ai.howToStepsLmstudio"));
      this.note(power, tRaw("settings.ai.howToStepsOpenai"));
      return;
    }

    // ── 2. Connection ────────────────────────────────────────────────────
    const connection = this.section(container, {
      title: tRaw("settings.ai.sectionConnection"),
      icon: "plug",
    });

    const provider: AiProviderId = isAiProviderId(this.plugin.options.aiProvider)
      ? this.plugin.options.aiProvider
      : "ollama";
    const isLmstudio = provider === "lmstudio";
    const isOpenai = provider === "openai";
    const urlKey = isLmstudio ? "lmstudioUrl" : isOpenai ? "openaiUrl" : "ollamaUrl";
    const urlDefault = AI_PROVIDER_DEFAULT_URL[provider];
    const urlDesc = isLmstudio
      ? tRaw("settings.ai.urlDescLmstudio")
      : isOpenai
        ? tRaw("settings.ai.urlDescOpenai")
        : tRaw("settings.ai.urlDesc");

    new Setting(connection)
      .setName(tRaw("settings.ai.provider"))
      .setDesc(tRaw("settings.ai.providerDesc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("ollama", tRaw("settings.ai.providerOllama"));
        dropdown.addOption("lmstudio", tRaw("settings.ai.providerLmstudio"));
        dropdown.addOption("openai", tRaw("settings.ai.providerOpenai"));
        dropdown.setValue(provider);
        dropdown.onChange(async (value) => {
          await this.plugin.writeOptions({
            aiProvider: isAiProviderId(value) ? value : "ollama",
          });
          this.render();
        });
      });

    new Setting(connection)
      .setName(tRaw("settings.ai.url"))
      .setDesc(urlDesc)
      .addText((text) => {
        text
          .setPlaceholder(urlDefault)
          .setValue(this.plugin.options[urlKey] || urlDefault)
          .onChange(async (value) => {
            await this.plugin.writeOptions({ [urlKey]: value });
          });
        text.inputEl.addClass("mcp-input-xl");
      });

    if (isOpenai) {
      new Setting(connection)
        .setName(tRaw("settings.ai.apiKey"))
        .setDesc(tRaw("settings.ai.apiKeyDesc"))
        .addText((text) => {
          text
            .setPlaceholder(tRaw("settings.ai.apiKeyPlaceholder"))
            .setValue(this.plugin.options.openaiApiKey || "")
            .onChange(async (value) => {
              await this.plugin.writeOptions({ openaiApiKey: value });
            });
          text.inputEl.type = "password";
          text.inputEl.addClass("mcp-input-xl");
        });
    }

    const btnRow = connection.createDiv({ cls: "mcp-btn-row" });
    this.addTestConnectionButton(btnRow);
    this.addTestAiButton(btnRow);

    // ── Voice / Whisper — own frame, not mixed with AI connection ───────
    const voice = this.section(container, {
      title: tRaw("settings.ai.sectionVoice"),
      icon: "mic",
    });

    new Setting(voice)
      .setName(tRaw("settings.ai.voiceControl"))
      .setDesc(tRaw("settings.ai.voiceControlDesc"))
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.options.voiceControlEnabled !== false)
          .onChange(async (value) => {
            await this.plugin.writeOptions({ voiceControlEnabled: value });
            this.render();
          });
      });

    if (this.plugin.options.voiceControlEnabled !== false) {
    // Vosk — offline WASM STT (no server process). Whisper stays available below.
    new Setting(voice)
      .setName(tRaw("settings.ai.voskEnabled"))
      .setDesc(tRaw("settings.ai.voskEnabledDesc"))
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.options.voskEnabled !== false)
          .onChange(async (value) => {
            await this.plugin.writeOptions({ voskEnabled: value });
            this.render();
          });
      });

    if (this.plugin.options.voskEnabled !== false) {
      new Setting(voice)
        .setName(tRaw("settings.ai.voskLang"))
        .setDesc(tRaw("settings.ai.voskLangDesc"))
        .addDropdown((dropdown) => {
          dropdown.addOption("ru", "Русский (small)");
          dropdown.addOption("en", "English (small)");
          dropdown.setValue(this.plugin.options.voskLang === "en" ? "en" : "ru");
          dropdown.onChange(async (value) => {
            await this.plugin.writeOptions({ voskLang: value === "en" ? "en" : "ru" });
          });
        });

      new Setting(voice)
        .setName(tRaw("settings.ai.voskModelPath"))
        .setDesc(tRaw("settings.ai.voskModelPathDesc"))
        .addText((text) => {
          text
            .setPlaceholder("D:\\models\\vosk-model-small-ru-0.22.zip")
            .setValue(this.plugin.options.voskModelPath || "")
            .onChange(async (value) => {
              await this.plugin.writeOptions({ voskModelPath: value });
            });
          text.inputEl.addClass("mcp-input-xl");
        });

      new Setting(voice)
        .setName(tRaw("settings.ai.voskModelUrl"))
        .setDesc(tRaw("settings.ai.voskModelUrlDesc"))
        .addText((text) => {
          text
            .setPlaceholder("https://…/vosk-model-small-ru-0.22.zip")
            .setValue(this.plugin.options.voskModelUrl || "")
            .onChange(async (value) => {
              await this.plugin.writeOptions({ voskModelUrl: value });
            });
          text.inputEl.addClass("mcp-input-xl");
        });
    }

    // Local whisper.cpp mode: install + server controls.
    {
      new Setting(voice)
        .setName(tRaw("settings.ai.sttHelpTitle"))
        .setDesc(tRaw("settings.ai.sttHelpBody"));

      let installModelId = "base";

      new Setting(voice)
        .setName(tRaw("settings.ai.sttInstallDir"))
        .setDesc(tRaw("settings.ai.sttInstallDirDesc"))
        .addText((text) => {
          text
            .setPlaceholder("C:\\worklife-whisper")
            .setValue(this.plugin.options.sttInstallDir || "C:\\worklife-whisper")
            .onChange(async (value) => {
              await this.plugin.writeOptions({ sttInstallDir: value });
            });
          text.inputEl.addClass("mcp-input-xl");
        });

      new Setting(voice)
        .setName(tRaw("settings.ai.sttInstallModel"))
        .setDesc(tRaw("settings.ai.sttInstallModelDesc"))
        .addDropdown((dropdown) => {
          dropdown.addOption("tiny", "tiny (~75 MB)");
          dropdown.addOption("base", "base (~142 MB)");
          dropdown.addOption("small", "small (~466 MB)");
          dropdown.setValue("base");
          dropdown.onChange((value) => {
            installModelId = value;
          });
        });

      new Setting(voice)
        .setName(tRaw("settings.ai.sttInstallAuto"))
        .setDesc(tRaw("settings.ai.sttInstallAutoDesc"))
        .addButton((btn) =>
          btn
            .setButtonText(tRaw("settings.ai.sttInstallRun"))
            .setCta()
            .onClick(async () => {
              const installDir = (this.plugin.options.sttInstallDir || "").trim() || "C:\\worklife-whisper";
              if (/[^ -~]/.test(installDir)) {
                new Notice(tRaw("settings.ai.sttInstallDirAscii"));
                return;
              }
              const statusEl = voice.createDiv({
                cls: "mcp-btn-row",
                text: tRaw("settings.ai.sttInstallRunning"),
              });
              try {
                const res = await installWhisperStack({
                  installDir,
                  modelId: installModelId,
                  onProgress: (s) => {
                    statusEl.setText(s);
                  },
                });
                await this.plugin.writeOptions({
                  sttServerBin: res.bin,
                  sttServerModel: res.model,
                  sttUrl: defaultSttUrl(),
                  sttInstallDir: installDir,
                });
                notifyInstallResult(res);
                statusEl.setText(tRaw("settings.ai.sttInstallDone"));
                this.render();
              } catch (e) {
                statusEl.setText(String(e instanceof Error ? e.message : e));
                new Notice(String(e instanceof Error ? e.message : e));
              }
            }),
        );

      new Setting(voice)
        .setName(tRaw("settings.ai.sttServerBin"))
        .setDesc(tRaw("settings.ai.sttServerBinDesc"))
        .addText((text) => {
          text
            .setPlaceholder("C:\\whisper\\whisper-bin-x64\\Release\\whisper-server.exe")
            .setValue(this.plugin.options.sttServerBin || "")
            .onChange(async (value) => {
              await this.plugin.writeOptions({ sttServerBin: value });
            });
          text.inputEl.addClass("mcp-input-xl");
        });

      new Setting(voice)
        .setName(tRaw("settings.ai.sttServerModel"))
        .setDesc(tRaw("settings.ai.sttServerModelDesc"))
        .addText((text) => {
          text
            .setPlaceholder("C:\\whisper\\whisper.cpp\\models\\ggml-base.bin")
            .setValue(this.plugin.options.sttServerModel || "")
            .onChange(async (value) => {
              await this.plugin.writeOptions({ sttServerModel: value });
            });
          text.inputEl.addClass("mcp-input-xl");
        });

      new Setting(voice)
        .setName(tRaw("settings.ai.sttServerPort"))
        .setDesc(tRaw("settings.ai.sttServerPortDesc"))
        .addText((text) => {
          text
            .setPlaceholder("8080")
            .setValue(String(this.plugin.options.sttServerPort ?? 8080))
            .onChange(async (value) => {
              const n = Number(value);
              await this.plugin.writeOptions({ sttServerPort: Number.isFinite(n) && n > 0 ? n : 8080 });
            });
          text.inputEl.addClass("mcp-input-xl");
        });

      const sttBtnRow = voice.createDiv({ cls: "mcp-btn-row" });
      new Setting(sttBtnRow)
        .addButton((btn) =>
          btn
            .setButtonText(tRaw("settings.ai.sttServerStart"))
            .setCta()
            .onClick(async () => {
              const host = this.plugin.options.sttServerHost || "127.0.0.1";
              const port = this.plugin.options.sttServerPort || 8080;
              const ok = await startSttServer({
                bin: this.plugin.options.sttServerBin || "",
                model: this.plugin.options.sttServerModel || "",
                host,
                port,
              });
              if (ok) {
                await this.plugin.writeOptions({ sttUrl: sttServerBaseUrl({ host, port }) });
              }
            }),
        )
        .addButton((btn) =>
          btn.setButtonText(tRaw("settings.ai.sttServerStop")).onClick(() => {
            new Notice(stopSttServer() ? tRaw("settings.ai.sttServerStopped") : tRaw("settings.ai.sttServerNotRunning"));
          }),
        )
        .addButton((btn) =>
          btn.setButtonText(tRaw("settings.ai.sttServerTest")).onClick(async () => {
            const base = sttServerBaseUrl({
              host: this.plugin.options.sttServerHost || "127.0.0.1",
              port: this.plugin.options.sttServerPort || 8080,
            });
            const res = await checkSttServer(base);
            new Notice(res.ok ? tRaw("settings.ai.sttServerOk") : `${tRaw("settings.ai.sttServerFail")}: ${res.detail}`);
          }),
        );
    }
    } // end voiceControlEnabled

    // ── 3. Models ────────────────────────────────────────────────────────
    const models = this.section(container, {
      title: tRaw("settings.ai.sectionModels"),
      icon: "cpu",
    });

    const modelMode = this.plugin.options.ollamaModelMode === "dual" ? "dual" : "single";

    new Setting(models)
      .setName(tRaw("settings.ai.modelMode"))
      .setDesc(tRaw("settings.ai.modelModeDesc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("single", tRaw("settings.ai.modelModeSingle"));
        dropdown.addOption("dual", tRaw("settings.ai.modelModeDual"));
        dropdown.setValue(modelMode);
        dropdown.onChange(async (value) => {
          await this.plugin.writeOptions({
            ollamaModelMode: value === "dual" ? "dual" : "single",
          });
          this.render();
        });
      });

    // Main model — always visible
    this.addModelPicker(models, {
      name: tRaw("settings.ai.model"),
      desc: tRaw("settings.ai.modelDesc"),
      getValue: () =>
        isLmstudio
          ? this.plugin.options.lmstudioModel || ""
          : isOpenai
            ? this.plugin.options.openaiModel || ""
            : this.plugin.options.ollamaModel || "llama3.1",
      setValue: (v) =>
        this.plugin.writeOptions(
          isLmstudio
            ? { lmstudioModel: v }
            : isOpenai
              ? { openaiModel: v }
              : { ollamaModel: v },
        ),
    });

    // Extract model — only in dual mode
    if (modelMode === "dual") {
      this.addModelPicker(models, {
        name: tRaw("settings.ai.modelExtract"),
        desc: tRaw("settings.ai.modelExtractDesc"),
        getValue: () =>
          isLmstudio
            ? this.plugin.options.lmstudioModelExtract || ""
            : isOpenai
              ? this.plugin.options.openaiModelExtract || ""
              : this.plugin.options.ollamaModelExtract || "",
        setValue: (v) =>
          this.plugin.writeOptions(
            isLmstudio
              ? { lmstudioModelExtract: v }
              : isOpenai
                ? { openaiModelExtract: v }
                : { ollamaModelExtract: v },
          ),
        emptyLabel: tRaw("settings.ai.modelExtractSame"),
      });
    }

    // Cloud / remote models help
    this.note(models, `${tRaw("settings.ai.cloudModelsTitle")} — ${tRaw("settings.ai.cloudModelsDesc")}`);

    // ── 4. Actions ───────────────────────────────────────────────────────
    const actionsTasks = this.section(container, {
      title: tRaw("settings.ai.sectionActionsTasks"),
      icon: "list-checks",
    });
    this.addCompactToggle(actionsTasks, "aiExtractEnabled", "extractEnabled", "extractEnabledDesc");
    this.addCompactToggle(actionsTasks, "aiSubtasksEnabled", "subtasksEnabled", "subtasksEnabledDesc");
    this.addCompactToggle(actionsTasks, "aiQuickAddEnabled", "quickAddEnabled", "quickAddEnabledDesc", {
      onAfter: () => this.render(),
    });
    if (this.plugin.options.aiQuickAddEnabled !== false) {
      this.addCompactToggle(actionsTasks, "aiConfirmBeforeAdd", "confirmBeforeAdd", "confirmBeforeAddDesc");
      this.note(actionsTasks, tRaw("settings.ai.quickAddHowTo"));
    }

    // ── Chat ─────────────────────────────────────────────────────────────
    const actionsChat = this.section(container, {
      title: tRaw("settings.ai.sectionActionsChat"),
      icon: "message-circle",
    });
    this.addCompactToggle(actionsChat, "aiChatEnabled", "chatEnabled", "chatEnabledDesc", {
      onAfter: () => this.render(),
    });
    if (this.plugin.options.aiChatEnabled !== false) {
      this.addChatSettings(actionsChat);
    }

    const actionsNotes = this.section(container, {
      title: tRaw("settings.ai.sectionActionsNotes"),
      icon: "file-text",
    });
    this.addCompactToggle(actionsNotes, "aiSummaryEnabled", "summaryEnabled", "summaryEnabledDesc", {
      onAfter: () => this.render(),
    });
    if (this.plugin.options.aiSummaryEnabled !== false) {
      new Setting(actionsNotes)
        .setName(tRaw("settings.ai.summaryStyle"))
        .setDesc(tRaw("settings.ai.summaryStyleDesc"))
        .addDropdown((dropdown) => {
          dropdown.addOption("brief", tRaw("settings.ai.summaryStyleBrief"));
          dropdown.addOption("detailed", tRaw("settings.ai.summaryStyleDetailed"));
          dropdown.addOption("bullets", tRaw("settings.ai.summaryStyleBullets"));
          dropdown.addOption("executive", tRaw("settings.ai.summaryStyleExecutive"));
          dropdown.addOption("custom", tRaw("settings.ai.summaryStyleCustom"));
          const raw = this.plugin.options.aiSummaryStyle;
          dropdown.setValue(
            raw === "brief" ||
              raw === "bullets" ||
              raw === "executive" ||
              raw === "custom"
              ? raw
              : "detailed",
          );
          dropdown.onChange(async (value: string) => {
            await this.plugin.writeOptions({
              aiSummaryStyle:
                value === "brief" ||
                value === "bullets" ||
                value === "executive" ||
                value === "custom"
                  ? value
                  : "detailed",
            });
            this.render();
          });
        });

      // One-line explanation of the chosen style
      const style = normalizeSummaryStyle(this.plugin.options.aiSummaryStyle);
      this.note(actionsNotes, summaryStyleDesc(style));

      if (style === "custom") {
        new Setting(actionsNotes)
          .setName(tRaw("settings.ai.summaryStyleCustom"))
          .setDesc(tRaw("settings.ai.summaryStyleCustomDesc"))
          .addTextArea((area) => {
            area
              .setPlaceholder(tRaw("settings.ai.summaryStyleCustomPlaceholder"))
              .setValue(this.plugin.options.aiSummaryCustomStyle || "")
              .onChange(async (value) => {
                await this.plugin.writeOptions({ aiSummaryCustomStyle: value });
              });
            area.inputEl.rows = 3;
            area.inputEl.addClass("mcp-input-xl");
          });
      }

      new Setting(actionsNotes)
        .setName(tRaw("settings.ai.summaryPrompt"))
        .setDesc(tRaw("settings.ai.summaryPromptDesc"))
        .addTextArea((area) => {
          area
            .setPlaceholder(tRaw("settings.ai.summaryPromptPlaceholder"))
            .setValue(this.plugin.options.aiSummaryPrompt || "")
            .onChange(async (value) => {
              await this.plugin.writeOptions({ aiSummaryPrompt: value });
            });
          area.inputEl.rows = 2;
          area.inputEl.addClass("mcp-input-xl");
        });
    }

    const actionsFinance = this.section(container, {
      title: tRaw("settings.ai.sectionActionsFinance"),
      icon: "coins",
    });
    this.addCompactToggle(actionsFinance, "aiFinanceInsightsEnabled", "financeInsights", "financeInsightsDesc");

    const actionsSchedule = this.section(container, {
      title: tRaw("settings.ai.sectionActionsSchedule"),
      icon: "calendar-check",
    });
    this.addCompactToggle(actionsSchedule, "aiWorkoutEnabled", "workoutEnabled", "workoutEnabledDesc");

    // ── 5. Privacy ───────────────────────────────────────────────────────
    const url = resolveAiConnection(this.plugin.options).url.toLowerCase();
    const isLocal = url.includes("localhost") || url.includes("127.0.0.1");
    const privacy = this.section(container, {
      title: tRaw("settings.ai.sectionPrivacy"),
      desc: isLocal ? undefined : tRaw("settings.ai.cloudWarningDesc"),
      icon: "shield",
      tone: isLocal ? "default" : "warning",
    });
    this.note(privacy, `${tRaw("settings.ai.dataSentTitle")}: ${tRaw("settings.ai.dataSentDesc")}`);
    if (!isLocal) {
      this.note(privacy, tRaw("settings.ai.cloudWarning"));
    }

    // ── 6. How-to ────────────────────────────────────────────────────────
    const howToCard = this.section(container, {
      title: tRaw("settings.ai.howToTitle"),
      icon: "help-circle",
    });
    this.note(howToCard, tRaw("settings.ai.howToSteps"));
    this.note(howToCard, tRaw("settings.ai.howToStepsLmstudio"));
    this.note(howToCard, tRaw("settings.ai.howToStepsOpenai"));
  }

  /** Chat identity + tone — lives under AI settings (moved from General). */
  private addChatSettings(container: HTMLElement): void {

    new Setting(container)
      .setName(tRaw("settings.general.aiName"))
      .setDesc(tRaw("settings.general.aiNameDesc"))
      .addText((text) => {
        text
          .setPlaceholder(tRaw("settings.general.aiNamePlaceholder"))
          .setValue(this.plugin.options.aiName || "")
          .onChange(async (value) => {
            await this.plugin.writeOptions({ aiName: value });
          });
        text.inputEl.addClass("mcp-input-lg");
      });

    new Setting(container)
      .setName(tRaw("settings.general.aiCreatorName"))
      .setDesc(tRaw("settings.general.aiCreatorNameDesc"))
      .addText((text) => {
        text
          .setPlaceholder(tRaw("settings.general.aiCreatorNamePlaceholder"))
          .setValue(this.plugin.options.aiCreatorName || "")
          .onChange(async (value) => {
            await this.plugin.writeOptions({ aiCreatorName: value });
          });
        text.inputEl.addClass("mcp-input-lg");
      });

    new Setting(container)
      .setName(tRaw("settings.general.userAbout"))
      .setDesc(tRaw("settings.general.userAboutDesc"))
      .addTextArea((area) => {
        area
          .setPlaceholder(tRaw("settings.general.userAboutPlaceholder"))
          .setValue(this.plugin.options.userAbout || "")
          .onChange(async (value) => {
            await this.plugin.writeOptions({ userAbout: value });
          });
        area.inputEl.rows = 3;
        area.inputEl.addClass("mcp-input-lg");
      });

    new Setting(container)
      .setName(tRaw("settings.ai.useUserName"))
      .setDesc(tRaw("settings.ai.useUserNameDesc"))
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.options.aiUseUserName !== false)
          .onChange(async (value) => {
            await this.plugin.writeOptions({ aiUseUserName: value });
          });
      });

    new Setting(container)
      .setName(tRaw("settings.general.aiTone"))
      .setDesc(tRaw("settings.general.aiToneDesc"))
      .addTextArea((area) => {
        area
          .setPlaceholder(tRaw("settings.general.aiTonePlaceholder"))
          .setValue(this.plugin.options.aiTone || "")
          .onChange(async (value) => {
            await this.plugin.writeOptions({ aiTone: value });
          });
        area.inputEl.rows = 3;
        area.inputEl.addClass("mcp-input-lg");
      });

    // ── Sampling / generation ──
    const temperature = this.plugin.options.aiChatTemperature ?? 0.4;
    new Setting(container)
      .setName(`${tRaw("settings.ai.chatTemperature")} · ${temperature}`)
      .setDesc(tRaw("settings.ai.chatTemperatureDesc"))
      .addSlider((slider) => {
        slider
          .setLimits(0, 2, 0.1)
          .setValue(temperature)
          .onChange(async (value) => {
            await this.plugin.writeOptions({ aiChatTemperature: value });
            slider.sliderEl
              .closest(".setting-item")
              ?.querySelector(".setting-item-name")
              ?.setText(`${tRaw("settings.ai.chatTemperature")} · ${value}`);
          });
      });

    const topP = this.plugin.options.aiChatTopP ?? 1;
    new Setting(container)
      .setName(`${tRaw("settings.ai.chatTopP")} · ${topP}`)
      .setDesc(tRaw("settings.ai.chatTopPDesc"))
      .addSlider((slider) => {
        slider
          .setLimits(0, 1, 0.05)
          .setValue(topP)
          .onChange(async (value) => {
            await this.plugin.writeOptions({ aiChatTopP: value });
            slider.sliderEl
              .closest(".setting-item")
              ?.querySelector(".setting-item-name")
              ?.setText(`${tRaw("settings.ai.chatTopP")} · ${value}`);
          });
      });

    new Setting(container)
      .setName(tRaw("settings.ai.chatMaxTokens"))
      .setDesc(tRaw("settings.ai.chatMaxTokensDesc"))
      .addText((text) => {
        text
          .setPlaceholder("0")
          .setValue(String(this.plugin.options.aiChatMaxTokens || 0))
          .onChange(async (value) => {
            const n = parseInt(value);
            if (!isNaN(n) && n >= 0) {
              await this.plugin.writeOptions({ aiChatMaxTokens: n });
            }
          });
        text.inputEl.type = "number";
        text.inputEl.min = "0";
        text.inputEl.addClass("mcp-input-md");
      });

    // Context window — Ollama only; LM Studio / OpenAI own it server-side.
    const provider: AiProviderId = isAiProviderId(this.plugin.options.aiProvider)
      ? this.plugin.options.aiProvider
      : "ollama";
    if (provider === "ollama") {
      new Setting(container)
        .setName(tRaw("settings.ai.contextSize"))
        .setDesc(tRaw("settings.ai.contextSizeDesc"))
        .addText((text) => {
          text
            .setPlaceholder("0")
            .setValue(String(this.plugin.options.ollamaContextSize || 0))
            .onChange(async (value) => {
              const num = parseInt(value);
              if (!isNaN(num) && num >= 0) {
                await this.plugin.writeOptions({ ollamaContextSize: num });
              }
            });
          text.inputEl.type = "number";
          text.inputEl.min = "0";
          text.inputEl.addClass("mcp-input-md");
        });
    } else {
      this.note(
        container,
        tRaw(
          provider === "lmstudio"
            ? "settings.ai.contextSizeLmstudio"
            : "settings.ai.contextSizeOpenai",
        ),
      );
    }

    new Setting(container)
      .setName(tRaw("settings.ai.chatSystemPrompt"))
      .setDesc(tRaw("settings.ai.chatSystemPromptDesc"))
      .addTextArea((area) => {
        area
          .setPlaceholder(tRaw("settings.ai.chatSystemPromptPlaceholder"))
          .setValue(this.plugin.options.aiChatSystemPrompt || "")
          .onChange(async (value) => {
            await this.plugin.writeOptions({ aiChatSystemPrompt: value });
          });
        area.inputEl.rows = 3;
        area.inputEl.addClass("mcp-input-xl");
      });

    this.addCompactToggle(container, "aiChatToolsEnabled", "chatTools", "chatToolsDesc");
    this.addCompactToggle(
      container,
      "aiVaultRetrieveEnabled",
      "vaultRetrieve",
      "vaultRetrieveDesc",
    );

    new Setting(container)
      .setName(tRaw("settings.ai.braveSearchKey"))
      .setDesc(tRaw("settings.ai.braveSearchKeyDesc"))
      .addText((text) => {
        text
          .setPlaceholder("BSA...")
          .setValue(this.plugin.options.braveSearchApiKey || "")
          .onChange(async (value) => {
            await this.plugin.writeOptions({ braveSearchApiKey: value.trim() });
          });
        text.inputEl.addClass("mcp-input-lg");
      });

    new Setting(container)
      .setName(tRaw("settings.ai.tavilySearchKey"))
      .setDesc(tRaw("settings.ai.tavilySearchKeyDesc"))
      .addText((text) => {
        text
          .setPlaceholder("tvly-...")
          .setValue(this.plugin.options.tavilyApiKey || "")
          .onChange(async (value) => {
            await this.plugin.writeOptions({ tavilyApiKey: value.trim() });
          });
        text.inputEl.addClass("mcp-input-lg");
      });

    new Setting(container)
      .setName(tRaw("settings.ai.searxngUrl"))
      .setDesc(tRaw("settings.ai.searxngUrlDesc"))
      .addText((text) => {
        text
          .setPlaceholder("http://localhost:8080")
          .setValue(this.plugin.options.searxngUrl || "")
          .onChange(async (value) => {
            await this.plugin.writeOptions({ searxngUrl: value.trim() });
          });
        text.inputEl.addClass("mcp-input-lg");
      });
  }

  /** Small helper: toggle with short label, one-line desc. */
  private addCompactToggle(
    container: HTMLElement,
    key:
      | "aiExtractEnabled"
      | "aiChatEnabled"
      | "aiChatToolsEnabled"
      | "aiVaultRetrieveEnabled"
      | "aiSubtasksEnabled"
      | "aiWorkoutEnabled"
      | "aiQuickAddEnabled"
      | "aiConfirmBeforeAdd"
      | "aiScheduleActionsEnabled"
      | "aiSummaryEnabled"
      | "aiFinanceInsightsEnabled",
    nameKey: string,
    descKey: string,
    opts?: { onAfter?: () => void },
  ): void {
    new Setting(container)
      .setName(tRaw(`settings.ai.${nameKey}`))
      .setDesc(tRaw(`settings.ai.${descKey}`))
      .addToggle((toggle) => {
        const current = (this.plugin.options as unknown as Record<string, unknown>)[key];
        toggle.setValue(current !== false);
        toggle.onChange(async (value) => {
          await this.plugin.writeOptions({ [key]: value });
          if (opts?.onAfter) this.softRefresh();
        });
      });
  }

  /** Re-render the AI tab without jumping to top (toggles used to "restart" the section). */
  private softRefresh(): void {
    const scroller =
      this.containerEl.closest(".vertical-tab-content") ?? this.containerEl.parentElement;
    const top = scroller ? scroller.scrollTop : 0;
    this.render();
    if (scroller) scroller.scrollTop = top;
  }

  /** Model dropdown + "Find models" button. */
  private addModelPicker(
    container: HTMLElement,
    opts: {
      name: string;
      desc: string;
      getValue: () => string;
      setValue: (v: string) => Promise<void>;
      emptyLabel?: string;
    },
  ): void {
    const row = container.createDiv({ cls: "setting-item" });
    const info = row.createDiv({ cls: "setting-item-info" });
    info.createDiv({ cls: "setting-item-name", text: opts.name });
    info.createDiv({ cls: "setting-item-description", text: opts.desc });
    const control = row.createDiv({ cls: "setting-item-control" });

    const select = control.createEl("select", { cls: "dropdown" });
    const fill = (models: string[], selected: string) => {
      select.empty();
      if (opts.emptyLabel) {
        select.createEl("option", { value: "", text: opts.emptyLabel });
      }
      for (const name of models) {
        select.createEl("option", { value: name, text: name });
      }
      // Keep a non-empty saved value visible even if it's not in the fetched list.
      if (selected && !models.includes(selected)) {
        select.createEl("option", { value: selected, text: selected });
      }
      select.value = selected;
    };

    const current = opts.getValue();
    fill(current ? [current] : [], current);
    select.addEventListener("change", () => {
      void opts.setValue(select.value);
    });

    const findBtn = control.createEl("button", { text: tRaw("settings.ai.findModels") });
    findBtn.addClass("mod-cta");
    findBtn.addEventListener("click", () => {
      void (async () => {
        findBtn.disabled = true;
        findBtn.textContent = tRaw("settings.ai.finding");
        const conn = resolveAiConnection(this.plugin.options);
        const result = await testAiConnection(conn);
        findBtn.disabled = false;
        findBtn.textContent = tRaw("settings.ai.findModels");
        if (result.ok && result.models && result.models.length > 0) {
          fill(result.models, opts.getValue());
        }
      })();
    });
  }

  private addTestConnectionButton(btnRow: HTMLElement): void {
    const testBtn = btnRow.createEl("button", { text: tRaw("settings.ai.testConnection") });
    testBtn.addClass("mcp-btn");
    testBtn.addEventListener("click", () => {
      void (async () => {
        testBtn.disabled = true;
        testBtn.textContent = tRaw("settings.ai.checking");
        testBtn.removeClass("mcp-color-success", "mcp-color-danger");

        const conn = resolveAiConnection(this.plugin.options);
        const result = await testAiConnection(conn);

        if (result.ok && result.models) {
          const modelCount = result.models.length;
          if (modelCount > 0) {
            testBtn.textContent = tRaw("settings.ai.modelsFound", { count: String(modelCount) });
            testBtn.addClass("mcp-color-success");
          } else {
            testBtn.textContent = tRaw(
              conn.provider === "lmstudio"
                ? "settings.ai.noModelsLmstudio"
                : conn.provider === "openai"
                  ? "settings.ai.noModelsOpenai"
                  : "settings.ai.noModels",
            );
            testBtn.addClass("mcp-color-danger");
          }
        } else {
          testBtn.textContent = `${tRaw("settings.ai.connectionError")}${result.error ? `: ${result.error}` : ""}`;
          testBtn.addClass("mcp-color-danger");
        }

        window.setTimeout(() => {
          testBtn.disabled = false;
          testBtn.removeClass("mcp-color-success", "mcp-color-danger");
          testBtn.textContent = tRaw("settings.ai.testConnection");
        }, 5000);
      })();
    });
  }

  private addTestAiButton(btnRow: HTMLElement): void {
    const aiTestBtn = btnRow.createEl("button", { text: tRaw("settings.ai.testAI") });
    aiTestBtn.addClass("mcp-btn");
    aiTestBtn.addEventListener("click", () => {
      void (async () => {
        aiTestBtn.disabled = true;
        aiTestBtn.textContent = tRaw("settings.ai.testing");
        aiTestBtn.removeClass("mcp-color-success", "mcp-color-danger");

        const { resolveModel } = await import("./services/OllamaService");
        const model = resolveModel("reason", this.plugin.options);
        const result = await testAiModel(resolveAiConnection(this.plugin.options), model);

        if (result.ok) {
          aiTestBtn.textContent = `✓ ${result.model}: "${(result.response || "").slice(0, 60)}"`;
          aiTestBtn.addClass("mcp-color-success");
        } else {
          aiTestBtn.textContent = `✗ ${result.error || "failed"}`;
          aiTestBtn.addClass("mcp-color-danger");
        }

        window.setTimeout(() => {
          aiTestBtn.disabled = false;
          aiTestBtn.removeClass("mcp-color-success", "mcp-color-danger");
          aiTestBtn.textContent = tRaw("settings.ai.testAI");
        }, 8000);
      })();
    });
  }
}
