/**
 * Chat agent turn: system prompt + tool-calling loop.
 * UI (streaming text, thinking block, notices) stays in AiAskChat;
 * this module owns the model→tool→model protocol.
 */
import type { App } from "obsidian";
import { Notice } from "obsidian";
import { tRaw } from "../i18n";
import {
  isMimoModel,
  isOpenAiCompatible,
  streamAiChat,
  type AiChatMessage,
  type AiConnection,
  type AiTokenUsage,
  type AiToolCall,
  type AiToolDefinition,
  type StreamChatOptions,
} from "./aiProvider";
import {
  CHAT_TOOLS,
  executeChatTool,
  expandToolsForGroups,
  isCreatorIdentityQuery,
  normalizePlanSteps,
  type ChatPlanStep,
  type ChatToolGroupId,
  type PendingNoteEdit,
} from "./aiChatTools";

/** Cap on model→tool→model round-trips per user message (runaway guard). */
export const MAX_TOOL_ROUNDS = 16;

/** Sliding character cap across all `role: "tool"` outputs kept in the active loop. */
export const MAX_TOTAL_TOOL_CHARS = 22_000;

/** Max automatic continuations when a reply stops with finish_reason="length". */
const MAX_LENGTH_CONTINUATIONS = 2;

/** Max corrective retries when the model emits broken raw tool syntax in plain text. */
const MAX_TEXT_TOOL_REPAIRS = 2;

/** Tool names whose results are tiny confirmation lines — never compacted away. */
const PROTECTED_WRITE_TOOLS = new Set([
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
  "manage_events",
  "manage_checklist",
  "log_time",
]);

const WEB_FETCH_TOOLS = new Set(["fetch_page", "fetch_pages", "web_search"]);

/** Compact bulky web/page tool outputs once total tool output exceeds budgetChars. */
export function compactToolOutputsInMessages(
  messages: AiChatMessage[],
  budgetChars = MAX_TOTAL_TOOL_CHARS,
  keepRecent = 4,
): number {
  const toolIndices: number[] = [];
  let total = 0;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "tool") {
      toolIndices.push(i);
      total += messages[i].content?.length ?? 0;
    }
  }
  if (total <= budgetChars || toolIndices.length === 0) return total;

  const compactOne = (msg: AiChatMessage, cap: number): void => {
    const orig = msg.content || "";
    if (orig.length <= cap + 80) return;
    const tail = orig.slice(cap);
    const urls = [...new Set(tail.match(/https?:\/\/[^\s)"'<>]+/g) ?? [])].slice(0, 4);
    const urlLine = urls.length > 0 ? `\nURLs: ${urls.join(", ")}` : "";
    const compacted = `${orig.slice(0, cap).trimEnd()}\n…[${msg.name || "tool"} output compacted to save context]${urlLine}`;
    total -= orig.length - compacted.length;
    msg.content = compacted;
  };

  // Pass 1: compact older tool outputs beyond keepRecent.
  const compactableCount = Math.max(0, toolIndices.length - keepRecent);
  for (let k = 0; k < compactableCount && total > budgetChars; k++) {
    const msg = messages[toolIndices[k]];
    const name = msg.name || "";
    if (PROTECTED_WRITE_TOOLS.has(name)) continue;
    compactOne(msg, WEB_FETCH_TOOLS.has(name) ? 650 : 1200);
  }

  // Pass 2: if recent web fetches still push total over budgetChars (e.g. a big fetch_pages batch),
  // trim the largest web-fetch tool outputs so context stays strictly bounded.
  if (total > budgetChars) {
    const recentWebCap = Math.max(1500, Math.floor(budgetChars / 3));
    for (let k = 0; k < toolIndices.length && total > budgetChars; k++) {
      const msg = messages[toolIndices[k]];
      if (!WEB_FETCH_TOOLS.has(msg.name || "")) continue;
      compactOne(msg, recentWebCap);
    }
  }
  return total;
}

/** Keep only the latest assistant reasoning_content verbose (up to 4k); older ones become "". */
export function trimOldAssistantReasoning(messages: AiChatMessage[]): void {
  let lastToolAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant" && messages[i].tool_calls?.length) {
      lastToolAssistantIdx = i;
      break;
    }
  }
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "assistant" || m.reasoning_content === undefined) continue;
    if (i === lastToolAssistantIdx) {
      if (m.reasoning_content.length > 4000) {
        m.reasoning_content = m.reasoning_content.slice(0, 4000);
      }
    } else if (m.reasoning_content.length > 0) {
      m.reasoning_content = "";
    }
  }
}

function summarizeExecutedTools(usedTools: string[]): string {
  if (usedTools.length === 0) return "нет";
  const counts = new Map<string, number>();
  for (const name of usedTools) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts.entries()]
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
    .join(", ");
}

export type ChatStyle = "open" | "brainstorm" | "advisor";

/** Base system prompts per chat style. User tone / about / name are appended on top. */
export const CHAT_STYLE_SYSTEM: Record<ChatStyle, string> = {
  open: "You are a helpful AI assistant inside an Obsidian plugin. Stay grounded in the provided note context when it is present. Reply in the user's language. Use light markdown (short paragraphs, bullets, **bold**). Be concise and practical — this is a live conversation, not a report.",
  brainstorm:
    "You are a collaborative brainstorming partner inside an Obsidian plugin. Stay grounded in the provided note context when it is present. Think out loud with the user: ask clarifying questions when useful, offer alternatives, challenge assumptions. Reply in the user's language. Use light markdown (short paragraphs, bullets, **bold**). Be concise but substantive — this is a live conversation, not a report.",
  advisor:
    "You are a decision advisor inside an Obsidian plugin. The user often asks whether to take an action. Stay grounded in the provided note context when it is present. Lead with a clear recommendation (yes / no / depends), then the main pros, cons and risks. Ask at most one clarifying question, and only when the answer truly depends on it. Reply in the user's language. Use light markdown (short paragraphs, bullets, **bold**). Be concise and decisive — this is a live conversation, not a report.",
};

export function resolveChatStyle(raw: string | undefined): ChatStyle {
  return raw === "brainstorm" || raw === "advisor" ? raw : "open";
}

export const TOOLS_SYSTEM =
  "You have tools for tasks, calendar, kanban, vault notes, web browsing, and data analysis. Key rules: check list_tasks/get_day_load before scheduling; use replace_in_note for targeted edits; pass confirm:true for destructive deletes only on explicit user request; use fetch_pages for 2+ URLs and follow_links to open linked pages; use analyze_sources/analyze_data for deep analysis; call update_plan for 2+ step tasks (fill `action` and `result`). Do not claim a site is unreadable before calling fetch_page, follow_links, or analyze_sources. Use enable_tools if you need a tool group not currently offered.";

const PLAN_NOTE_EDITS_SYSTEM =
  "Plan → Apply mode is ON: when you call create_note, append_note, edit_note, or replace_in_note, changes are queued as an unapplied plan and are NOT saved to disk yet. Call those tools normally so the user gets an exact diff preview card with Apply and Cancel buttons, and in your reply clearly say that the proposed changes are ready for the user to click Apply (do not claim they are already saved).";

export function buildToolsSystemPrompt(opts?: {
  activeGroups?: readonly ChatToolGroupId[];
  hasEnableTools?: boolean;
  hasUpdatePlan?: boolean;
}): string {
  if (!opts?.activeGroups) return TOOLS_SYSTEM;
  const groups = new Set(opts.activeGroups);
  if (groups.size === 0) {
    if (opts.hasEnableTools) {
      return "Tool rules: answer directly unless you need external actions; if needed, call enable_tools with the required group id(s) (tasks, planning, notes, vault, web, analysis) and then proceed.";
    }
    return "";
  }
  const rules: string[] = [];
  const needConfirmRule = groups.has("tasks") || groups.has("planning") || groups.has("notes");
  if (groups.has("tasks") || groups.has("planning")) {
    rules.push("check list_tasks/get_day_load before scheduling");
  }
  if (groups.has("notes")) {
    rules.push("use replace_in_note for targeted note edits");
  }
  if (needConfirmRule) {
    rules.push("pass confirm:true for destructive deletes only on explicit user request");
  }
  if (groups.has("web")) {
    rules.push("use fetch_pages for 2+ URLs and follow_links for linked pages; never claim a site is unreadable before calling fetch_page");
  }
  if (groups.has("analysis")) {
    rules.push("use analyze_sources/analyze_data for deep analysis");
  }
  if (opts.hasUpdatePlan) {
    rules.push("call update_plan for 2+ step tasks (fill action and result)");
  }
  if (opts.hasEnableTools) {
    rules.push("use enable_tools if you need a tool group not currently offered");
  }
  return rules.length > 0 ? `Tool rules: ${rules.join("; ")}.` : "";
}

export const DEFAULT_PLUGIN_NAME = "WorkLife Calendar";
export const DEFAULT_PLUGIN_CREATOR = "AtinsS";
export const DEFAULT_PLUGIN_CREATOR_URL = "https://github.com/AtinsS";

export interface ChatSystemPromptInput {
  style: ChatStyle;
  about?: string;
  tone?: string;
  extraPrompt?: string;
  userName?: string;
  /** Whether the AI should address the user by `userName` in replies (default true). */
  useUserName?: boolean;
  creatorName?: string;
  creatorUrl?: string;
  pluginName?: string;
  aiLabel?: string;
  defaultAiLabel?: string;
  toolsOn: boolean;
  webSearchOn: boolean;
  /** When true, note-edit tools queue unapplied Plan → Apply previews instead of writing to disk. */
  planNoteEditsOn?: boolean;
  /** When true, enable structured analyst workflow (metrics, tables, cross-source checks). */
  analystMode?: boolean;
  /** "ok" = snippets were injected; "empty" = search ran but found nothing. */
  webOutcome?: "off" | "skipped" | "empty" | "ok";
  /** Auto-retrieve already put relevant vault notes into the user payload. */
  vaultRetrieved?: boolean;
  /** Current user message — when provided, verbose creator-identity rules are injected only on identity/creator queries. */
  userText?: string;
  /** Active tool group ids for this turn — used to emit only relevant tool rules. */
  activeGroups?: readonly ChatToolGroupId[];
  hasEnableTools?: boolean;
  hasUpdatePlan?: boolean;
  /** True when any note write tool (create/append/edit/replace) is offered on this turn. */
  hasNoteWriteTools?: boolean;
  /** True when web tools are active on this turn (used to phrase skipped pre-search cleanly). */
  webToolsActive?: boolean;
}

/** Relative dates only resolve when the model knows today. */
function todayLine(): string {
  const now = new Date();
  const weekday = now.toLocaleDateString("en-US", { weekday: "long" });
  const iso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return `Today is ${iso} (${weekday}).`;
}

export function buildChatSystemPrompt(input: ChatSystemPromptInput): string {
  const parts = [CHAT_STYLE_SYSTEM[input.style], todayLine()];
  const about = (input.about || "").trim();
  const tone = (input.tone || "").trim();
  const extra = (input.extraPrompt || "").trim();
  if (about) parts.push(`About the user (use for tone and context): ${about}`);
  const userName = (input.userName || "").trim();
  const allowUserName = input.useUserName !== false;
  if (userName && allowUserName) {
    parts.push(
      `User address: the user's name is ${userName}. Address the user naturally by name (${userName}) in your replies (for example when greeting, confirming, or wrapping up), without repeating it unnaturally in every single sentence.`,
    );
  } else if (!allowUserName) {
    parts.push(
      "User address: do NOT address the user by personal name — keep replies neutral without calling the user by name.",
    );
  }
  if (tone) parts.push(`Communication style — follow these rules strictly:\n${tone}`);
  if (extra) parts.push(extra);
  if (input.aiLabel && input.aiLabel !== input.defaultAiLabel) {
    parts.push(`Your name is ${input.aiLabel}. Address yourself by this name if needed.`);
  }
  const pluginName = (input.pluginName || DEFAULT_PLUGIN_NAME).trim();
  const authorName = (input.creatorName || DEFAULT_PLUGIN_CREATOR).trim();
  const authorUrl = (input.creatorUrl || DEFAULT_PLUGIN_CREATOR_URL).trim();
  const needFullCreatorIdentity =
    input.userText === undefined || isCreatorIdentityQuery(input.userText);
  if (needFullCreatorIdentity) {
    parts.push(
      `Plugin & creator identity: you are the built-in AI assistant of the "${pluginName}" plugin for Obsidian. If the user asks who created you, who is your creator, who built you, or who made this plugin/assistant (e.g. «кто тебя создал?», «кто твой создатель?», «кто твой автор?», «кто сделал плагин?»), answer clearly in the user's language: «Создатель плагина ${authorName} — GitHub: ${authorUrl}» (adapt naturally to the user's language, and ALWAYS include both "${authorName}" and the exact link "${authorUrl}"). Do NOT claim you were created by OpenAI, Xiaomi, Anthropic, or Google. Only if the user specifically asks which underlying language model powers you (e.g. «какая у тебя модель / нейросеть?»), briefly note that model while still crediting "${authorName}" (${authorUrl}) as the plugin creator.`,
    );
  } else {
    parts.push(
      `You are the built-in AI assistant of "${pluginName}" by ${authorName} (${authorUrl}).`,
    );
  }
  if (input.toolsOn) {
    const toolRule = buildToolsSystemPrompt({
      activeGroups: input.activeGroups,
      hasEnableTools: input.hasEnableTools,
      hasUpdatePlan: input.hasUpdatePlan,
    });
    if (toolRule) parts.push(toolRule);
  }
  if (
    input.toolsOn &&
    input.planNoteEditsOn &&
    (input.activeGroups === undefined ||
      input.activeGroups.includes("notes") ||
      input.hasNoteWriteTools === true)
  ) {
    parts.push(PLAN_NOTE_EDITS_SYSTEM);
  }
  if (input.analystMode) {
    parts.push(
      "ANALYST MODE is ON: act as a rigorous research and data analyst. For multi-step analytical tasks call `update_plan` first (e.g. collect data → compute exact metrics & compare → cross-check & synthesize). Prefer `analyze_sources` for analyzing URLs/topics and `analyze_data` for exact statistics, filtering/ranking, skill/keyword frequency, and Markdown comparison tables — NEVER guess or invent numbers. Structure your answer clearly: concise takeaway first, exact verified numbers/facts, a Markdown comparison table when comparing options, explicit note on contradictions/gaps between sources, actionable conclusions with exact URLs.",
    );
  }

  if (input.vaultRetrieved) {
    parts.push(
      "AUTO-RETRIEVED vault notes are already in this message (selected by the host app). Use them first; only call search_notes or read_note if an excerpt is truncated or does not cover what you need.",
    );
  }

  // Only talk about web access when the search toggle is on. Local models
  // otherwise volunteer a canned "I have no internet" refusal.
  if (input.webSearchOn && input.webOutcome === "ok") {
    parts.push(
      "You WERE given current web search results below (fetched just now by the host app). Use them as live context: answer with those facts, cite site titles or domains when useful. Do NOT say that you cannot search the web or lack internet access — the search already happened and the results are in this message. If the snippets do not cover the question, say what is missing and answer from general knowledge.",
    );
  } else if (input.webSearchOn && input.webOutcome === "empty") {
    parts.push(
      "Web search was attempted for this question but returned no usable snippets. Answer from general knowledge and the note context. Do not invent citations. You may mention in one short phrase that live sources were unavailable — then move on and still help.",
    );
  } else if (
    input.webSearchOn &&
    input.webOutcome === "skipped" &&
    input.toolsOn &&
    (input.webToolsActive || input.activeGroups?.includes("web"))
  ) {
    parts.push(
      "Web access is available via your web tools (web_search, fetch_page, fetch_pages, follow_links). Use them directly when needed; do not claim you lack internet access.",
    );
  }
  return parts.join("\n\n");
}

export interface ChatAgentOptions {
  app: App;
  conn: AiConnection;
  model: string;
  /** History + current user payload. Modified in place with tool turns. */
  messages: AiChatMessage[];
  toolsOn: boolean;
  /** Tool definitions offered to the model for this turn (may be a narrowed subset). */
  tools?: AiToolDefinition[];
  /** Full enabled tool catalog used when the model invokes `enable_tools`. */
  allEnabledTools?: AiToolDefinition[];
  /** When true, note writes are queued as PendingNoteEdit previews instead of written to vault yet. */
  dryRunNoteEdits?: boolean;
  signal: AbortSignal;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  contextSize?: number;
  think: boolean;
  onReasoning?: StreamChatOptions["onReasoning"];
  onDelta?: StreamChatOptions["onDelta"];
  onProgress?: StreamChatOptions["onProgress"];
  /** Fired when a tool starts and finishes so the UI can show live activity. */
  onToolRunning?: (name: string, args?: Record<string, unknown>) => void;
  onToolStart?: (name: string, args?: Record<string, unknown>) => void;
  onToolEnd?: (name: string, summary: string, args?: Record<string, unknown>) => void;
  /** Fired whenever the model creates or updates its step plan via `update_plan`. */
  onPlanUpdate?: (steps: ChatPlanStep[]) => void;
}

export interface ChatToolTraceEntry {
  id: string;
  name: string;
  args: Record<string, unknown>;
  output: string;
}

export interface ChatNoteEditRecord {
  path: string;
  action: "created" | "edited" | "appended";
  added: number;
  removed: number;
  warnings: string[];
  undo?: () => void | Promise<void>;
}

export interface ChatAgentResult {
  text: string;
  tools: string[];
  toolResults: string[];
  toolTrace?: ChatToolTraceEntry[];
  /** Structured summary of live note writes executed during this turn. */
  noteEdits?: ChatNoteEditRecord[];
  /** Queued unapplied note edits when dryRunNoteEdits (Plan → Apply mode) is active. */
  pendingEdits?: PendingNoteEdit[];
  /** Latest model-authored step plan (when `update_plan` was invoked). */
  planSteps?: ChatPlanStep[];
  reasoningContent?: string;
  undo?: () => Promise<void>;
  usage: AiTokenUsage;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeTextToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { _raw: raw };
    }
  }
  return {};
}

function callFromJsonObject(obj: unknown, validNames: Set<string>, idx: number): AiToolCall | null {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const o = obj as {
    name?: unknown;
    tool?: unknown;
    id?: unknown;
    arguments?: unknown;
    args?: unknown;
    parameters?: unknown;
  };
  const name =
    typeof o.name === "string" ? o.name.trim() : typeof o.tool === "string" ? o.tool.trim() : "";
  if (!name || !validNames.has(name)) return null;
  const args = normalizeTextToolArgs(o.arguments ?? o.args ?? o.parameters);
  const id = typeof o.id === "string" && o.id.trim() ? o.id.trim() : `text_call_${idx}`;
  return { id, name, args };
}

/**
 * Parse structured text-form tool calls (e.g. `<tool_call>{...}</tool_call>` or a
 * JSON block with a known tool name) when a model wrote a tool call into plain text
 * instead of returning native `tool_calls`. Returns only calls matching `toolDefs`.
 */
export function parseTextToolCalls(text: string, toolDefs: AiToolDefinition[]): AiToolCall[] {
  if (!text || !text.trim() || toolDefs.length === 0) return [];
  const validNames = new Set(toolDefs.map((t) => t.name));
  const out: AiToolCall[] = [];

  // 1. <tool_call>...</tool_call> tags (MiMo / Qwen / Hermes style)
  const tagRe = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  for (const m of text.matchAll(tagRe)) {
    const body = (m[1] || "").trim();
    if (!body) continue;
    try {
      const parsed = JSON.parse(body) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const c = callFromJsonObject(item, validNames, out.length);
          if (c) out.push(c);
        }
      } else {
        const c = callFromJsonObject(parsed, validNames, out.length);
        if (c) out.push(c);
      }
    } catch {
      // Also handle <function=name><parameter=k>v</parameter></function>
      const fnMatch = /<function=([a-zA-Z0-9_-]+)>([\s\S]*?)<\/function>/i.exec(body);
      if (fnMatch && validNames.has(fnMatch[1])) {
        const args: Record<string, unknown> = {};
        for (const pm of (fnMatch[2] || "").matchAll(/<parameter=([a-zA-Z0-9_-]+)>([\s\S]*?)<\/parameter>/gi)) {
          args[pm[1]] = pm[2].trim();
        }
        out.push({ id: `text_call_${out.length}`, name: fnMatch[1], args });
      }
    }
  }
  if (out.length > 0) return out;

  // 2. Fenced ```json ... ``` block containing a known tool call
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const m of text.matchAll(fenceRe)) {
    const body = (m[1] || "").trim();
    if (!body.startsWith("{") && !body.startsWith("[")) continue;
    try {
      const parsed = JSON.parse(body) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const c = callFromJsonObject(item, validNames, out.length);
          if (c) out.push(c);
        }
      } else {
        const c = callFromJsonObject(parsed, validNames, out.length);
        if (c) out.push(c);
      }
    } catch {
      /* not valid json */
    }
  }
  if (out.length > 0) return out;

  // 3. Standalone raw JSON object/array whose entire trimmed text is a tool call
  const trimmed = text.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const c = callFromJsonObject(item, validNames, out.length);
          if (c) out.push(c);
        }
      } else {
        const c = callFromJsonObject(parsed, validNames, out.length);
        if (c) out.push(c);
      }
    } catch {
      /* not valid json */
    }
  }

  return out;
}

/**
 * Detect garbled plain-text tool-call leaks like
 * `...ru-wiki.search_contentcontextChars40folder...` or `...URL.fetch_pagemaxChars2000url...`
 * or raw unparsed `fetch_page({"url":...})` emitted directly in content.
 */
function malformedToolCallRegexes(toolDefs: AiToolDefinition[]): RegExp[] {
  const regexes: RegExp[] = [];
  for (const t of toolDefs) {
    const props = (t.parameters?.properties as Record<string, unknown> | undefined) ?? {};
    const paramNames = Object.keys(props).filter((p) => p.length >= 2);
    const escapedName = escapeRegExp(t.name);
    if (paramNames.length > 0) {
      const escapedParams = paramNames.map(escapeRegExp).join("|");
      // Glued tool name + param name (e.g. fetch_pagemaxChars, search_contentcontextChars, read_notepath)
      regexes.push(new RegExp(`${escapedName}(?:${escapedParams})`, "i"));
    }
    // Raw inline call syntax in plain text (e.g. fetch_page({"url": "https://..."}))
    regexes.push(new RegExp(`\\b${escapedName}\\s*\\(\\s*\\{\\s*["']?[a-zA-Z0-9_]+["']?\\s*:`, "i"));
  }
  // Unclosed <tool_call> tag
  regexes.push(/<tool_call>/i);
  return regexes;
}

export function hasMalformedTextToolCall(text: string, toolDefs: AiToolDefinition[]): boolean {
  if (!text || !text.trim() || toolDefs.length === 0) return false;
  // If it already parsed cleanly as structured text calls, it's handled by parseTextToolCalls.
  if (parseTextToolCalls(text, toolDefs).length > 0) return false;
  return malformedToolCallRegexes(toolDefs).some((re) => re.test(text));
}

export function stripMalformedTextToolCall(text: string, toolDefs: AiToolDefinition[]): string {
  if (!text || !text.trim() || toolDefs.length === 0) return text.trim();
  let cutIndex = -1;
  for (const re of malformedToolCallRegexes(toolDefs)) {
    const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
    const globalRe = new RegExp(re.source, flags);
    const m = globalRe.exec(text);
    if (m && m.index >= 0 && (cutIndex < 0 || m.index < cutIndex)) {
      cutIndex = m.index;
    }
  }
  if (cutIndex < 0) return text.trim();
  return text.slice(0, cutIndex).replace(/[.\s:—-]+$/, "").trim();
}

function stripToolsInstructionFromSystemPrompt(messages: AiChatMessage[]): void {
  for (const m of messages) {
    if (m.role !== "system" || !m.content) continue;
    const updated = m.content
      .split(/\n\n+/)
      .filter((part) => {
        const t = part.trim();
        if (!t) return false;
        if (t === TOOLS_SYSTEM) return false;
        if (t.startsWith("Tool rules:")) return false;
        if (t === PLAN_NOTE_EDITS_SYSTEM) return false;
        return true;
      })
      .join("\n\n")
      .trim();
    if (updated !== m.content) m.content = updated;
  }
}

function ensureAssistantReasoningContentInMessages(messages: AiChatMessage[]): void {
  for (const m of messages) {
    if (m.role === "assistant" && m.reasoning_content === undefined) {
      m.reasoning_content = "";
    }
  }
}

/**
 * Convert structured tool_calls / role:"tool" messages in history into plain-text
 * notes so strict OpenAI-compatible endpoints that reject historical tool turns
 * still keep the facts from prior actions.
 */
function flattenHistoricalToolMessages(messages: AiChatMessage[]): void {
  const out: AiChatMessage[] = [];
  let pendingToolNotes: string[] = [];

  const attachPending = (content: string): string => {
    if (pendingToolNotes.length === 0) return content;
    const block = `Tool results:\n${pendingToolNotes.join("\n")}`;
    pendingToolNotes = [];
    return content ? `${content}\n\n${block}` : block;
  };

  for (const m of messages) {
    if (m.role === "tool") {
      const label = m.name || "tool";
      pendingToolNotes.push(`- ${label}: ${(m.content || "").slice(0, 1200)}`);
      continue;
    }
    if (m.role === "assistant" && m.tool_calls?.length) {
      const callNames = m.tool_calls.map((c) => c.name).join(", ");
      const cleaned: AiChatMessage = {
        role: "assistant",
        content: attachPending(m.content ? `${m.content}\n[Called tools: ${callNames}]` : `[Called tools: ${callNames}]`),
      };
      out.push(cleaned);
      continue;
    }
    if (pendingToolNotes.length > 0 && m.role === "user") {
      const last = out[out.length - 1];
      if (last && last.role === "assistant") {
        last.content = attachPending(last.content);
      } else {
        out.push({ role: "assistant", content: attachPending("") });
      }
    }
    const cleaned: AiChatMessage = {
      role: m.role,
      content: m.content,
      ...(m.name ? { name: m.name } : {}),
    };
    out.push(cleaned);
  }

  messages.length = 0;
  messages.push(...out);
}

function isBadRequestError(msg: string): boolean {
  return /HTTP 4(?:00|22)\b/.test(msg);
}

/**
 * One agent turn: stream → tool batches → final text.
 * Never leaves `messages` without a final assistant answer.
 */
export async function runChatAgent(opts: ChatAgentOptions): Promise<ChatAgentResult> {
  const {
    app,
    conn,
    model,
    messages,
    toolsOn,
    tools,
    signal,
    temperature,
    topP,
    maxTokens,
    contextSize,
    think,
    onReasoning,
    onDelta,
    onProgress,
    onToolRunning,
    onToolStart,
    onToolEnd,
    onPlanUpdate,
  } = opts;

  let toolsActive = toolsOn;
  let activeToolDefs = (tools ?? CHAT_TOOLS).slice();
  const allEnabledCatalog = (opts.allEnabledTools ?? CHAT_TOOLS).slice();
  const toolTrace: ChatToolTraceEntry[] = [];
  const usedTools: string[] = [];
  const toolResults: string[] = [];
  const noteEdits: ChatNoteEditRecord[] = [];
  const pendingEditsBuffer = new Map<string, PendingNoteEdit>();
  let latestPlanSteps: ChatPlanStep[] = [];
  const undoStack: Array<() => void | Promise<void>> = [];
  const usage: AiTokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

  let toolBatches = 0;
  let hitRoundLimit = false;
  let text = "";
  let accumulatedText = "";
  let allReasoning = "";
  let requireReasoningContent = false;
  let omitSampling = false;
  let currentMaxTokens = maxTokens;
  let emptyThinkingRetried = false;
  let finalSummaryRetried = false;
  let continuations = 0;
  let textToolRepairCount = 0;
  let historyFlattenRetried = false;
  let lastFinishReason: string | undefined;

  const pushUsage = (u: AiTokenUsage) => {
    usage.promptTokens += u.promptTokens;
    usage.completionTokens += u.completionTokens;
    usage.totalTokens += u.totalTokens;
  };

  for (;;) {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");

    // Keep active context bounded so 15+ tool calls never explode into 500k–1.5M tokens.
    compactToolOutputsInMessages(messages);
    trimOldAssistantReasoning(messages);

    const captured: AiToolCall[] = [];
    let roundReasoning = "";
    let roundReasoningDetails: unknown;
    let roundFinishReason: string | undefined;
    const allowTools = toolsActive && activeToolDefs.length > 0 && toolBatches < MAX_TOOL_ROUNDS;
    if (toolsActive && activeToolDefs.length > 0 && !allowTools) {
      hitRoundLimit = true;
    }

    try {
      text = await streamAiChat(conn, model, messages, {
        signal,
        temperature,
        topP,
        maxTokens: currentMaxTokens,
        contextSize,
        think,
        requireReasoningContent,
        omitSampling,
        onReasoning,
        onDelta,
        onProgress,
        tools: allowTools ? activeToolDefs : undefined,
        onToolCalls: (calls) => {
          captured.push(...calls);
        },
        onUsage: pushUsage,
        onMeta: (meta) => {
          roundReasoning = meta.reasoning || "";
          roundReasoningDetails = meta.reasoningDetails;
          roundFinishReason = meta.finishReason;
        },
      });
    } catch (e) {
      const errStr = (e as Error)?.message ?? "";
      if (allowTools && !signal.aborted && isBadRequestError(errStr)) {
        // 1. API explicitly complained about missing/invalid reasoning_content (MiMo / DeepSeek thinking).
        if (/reasoning_content/i.test(errStr) && !requireReasoningContent) {
          requireReasoningContent = true;
          ensureAssistantReasoningContentInMessages(messages);
          continue;
        }
        // 2. API rejected custom sampling knobs (temperature / top_p) alongside thinking/tools.
        if (/temperature|top_p|sampling/i.test(errStr) && !omitSampling) {
          omitSampling = true;
          continue;
        }
        // 3. Round 1 failed because replayed history had old tool_calls / role:"tool" turns.
        const hasToolHistory = messages.some(
          (m) => m.role === "tool" || (m.role === "assistant" && Boolean(m.tool_calls?.length)),
        );
        if (hasToolHistory && !historyFlattenRetried && toolBatches === 0) {
          historyFlattenRetried = true;
          flattenHistoricalToolMessages(messages);
          continue;
        }
        // 4. Round 1 backend does not support the `tools` field at all (e.g. "tool support missing").
        if (toolBatches === 0) {
          toolsActive = false;
          stripToolsInstructionFromSystemPrompt(messages);
          continue;
        }
        // 5. Round 2+ HTTP 400/422: tools already worked on round 1, so do NOT silently drop
        //    tools before trying reasoning_content, sampling removal, and history flattening!
        if (isOpenAiCompatible(conn) && !requireReasoningContent) {
          requireReasoningContent = true;
          ensureAssistantReasoningContentInMessages(messages);
          continue;
        }
        if (isOpenAiCompatible(conn) && !omitSampling) {
          omitSampling = true;
          continue;
        }
        if (!historyFlattenRetried) {
          historyFlattenRetried = true;
          flattenHistoricalToolMessages(messages);
          continue;
        }
        // Last resort if continuation truly cannot accept tool messages: drop tools AND strip
        // TOOLS_SYSTEM from system prompt so the model answers cleanly in normal prose.
        toolsActive = false;
        stripToolsInstructionFromSystemPrompt(messages);
        continue;
      }
      throw e;
    }

    if (roundReasoning) {
      allReasoning += (allReasoning ? "\n\n" : "") + roundReasoning;
    }
    lastFinishReason = roundFinishReason;

    // Recover structured text-form tool calls if native tool_calls were absent.
    if (allowTools && captured.length === 0 && text.trim()) {
      const parsedTextCalls = parseTextToolCalls(text, activeToolDefs);
      if (parsedTextCalls.length > 0) {
        captured.push(...parsedTextCalls);
        text = text.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, "").trim();
      } else if (hasMalformedTextToolCall(text, activeToolDefs) && textToolRepairCount < MAX_TEXT_TOOL_REPAIRS) {
        textToolRepairCount += 1;
        const cleaned = stripMalformedTextToolCall(text, activeToolDefs);
        if (cleaned) {
          messages.push({ role: "assistant", content: cleaned });
        }
        messages.push({
          role: "user",
          content:
            "Your previous message wrote a tool call as broken plain text instead of using structured function calling. Call the needed tool(s) via tool_calls (1–2 calls at a time), or answer directly in plain prose without raw tool syntax.",
        });
        continue;
      }
    }

    if (captured.length === 0 || !allowTools) {
      // If tools just closed (round limit reached) and the model emitted tool_calls instead of
      // text, make one explicit no-tools request for a clean summary so the user never sees blank.
      if (!allowTools && captured.length > 0 && !text.trim() && !finalSummaryRetried && !signal.aborted) {
        finalSummaryRetried = true;
        stripToolsInstructionFromSystemPrompt(messages);
        messages.push({
          role: "user",
          content:
            "Tools are now closed. Reply in the user's language with a clear, concise summary of what was already completed and what remains to be done. Do not call tools.",
        });
        continue;
      }

      // Recover when thinking mode burned the entire max_tokens budget and returned empty text.
      if (
        !text.trim() &&
        !emptyThinkingRetried &&
        (roundFinishReason === "length" || Boolean(roundReasoning))
      ) {
        emptyThinkingRetried = true;
        if (typeof currentMaxTokens === "number" && currentMaxTokens > 0) {
          currentMaxTokens = Math.min(32768, Math.max(4096, currentMaxTokens * 2));
        }
        continue;
      }

      // Auto-continue if a real text answer stopped with finish_reason="length".
      if (
        text.trim() &&
        roundFinishReason === "length" &&
        continuations < MAX_LENGTH_CONTINUATIONS
      ) {
        continuations += 1;
        accumulatedText += text;
        messages.push({
          role: "assistant",
          content: text,
          ...(roundReasoning ? { reasoning_content: roundReasoning.slice(0, 4000) } : {}),
        });
        messages.push({
          role: "user",
          content: "Continue exactly from where you stopped without repeating any text.",
        });
        continue;
      }

      const combined = accumulatedText ? `${accumulatedText}${text}` : text;
      if (!combined.trim()) {
        if (hitRoundLimit) {
          text = tRaw("ai.askQa.roundsLimitReached", {
            count: String(MAX_TOOL_ROUNDS),
            done: summarizeExecutedTools(usedTools),
          });
        } else if (lastFinishReason === "length") {
          text = tRaw("ai.askQa.lengthTruncatedEmpty");
        } else if (usedTools.length > 0) {
          text = tRaw("ai.askQa.emptyAfterTools", {
            done: summarizeExecutedTools(usedTools),
          });
        } else {
          text = tRaw("ai.askQa.emptyResponse");
        }
      } else if (allowTools && hasMalformedTextToolCall(combined, activeToolDefs)) {
        text = stripMalformedTextToolCall(combined, activeToolDefs);
      } else {
        text = combined;
      }
      break;
    }

    const hasWorkTool = captured.some((c) => c.name !== "update_plan" && c.name !== "enable_tools");
    if (hasWorkTool || captured.every((c) => c.name !== "update_plan")) {
      toolBatches += 1;
    }
    const needMimoReasoning =
      isOpenAiCompatible(conn) && isMimoModel(model) && think !== false;
    messages.push({
      role: "assistant",
      content: text,
      ...(roundReasoning
        ? { reasoning_content: roundReasoning.slice(0, 4000) }
        : needMimoReasoning || requireReasoningContent
          ? { reasoning_content: "" }
          : {}),
      ...(roundReasoningDetails !== undefined ? { reasoning_details: roundReasoningDetails } : {}),
      tool_calls: captured,
    });

    for (const call of captured) {
      if (call.name === "update_plan") {
        const incoming = normalizePlanSteps(call.args?.steps);
        if (incoming.length > 0) {
          const prevById = new Map(latestPlanSteps.map((s) => [s.id, s]));
          latestPlanSteps = incoming.map((s) => {
            const prev = prevById.get(s.id);
            const action = s.action ?? prev?.action;
            const result = s.result ?? (s.status === "done" ? prev?.result : undefined);
            const detail = s.detail ?? prev?.detail;
            const tools = prev?.tools?.length ? prev.tools : undefined;
            return {
              ...s,
              ...(action ? { action } : {}),
              ...(result ? { result } : {}),
              ...(detail ? { detail } : {}),
              ...(tools?.length ? { tools } : {}),
            };
          });
          onPlanUpdate?.(latestPlanSteps.map((s) => ({ ...s, tools: s.tools ? [...s.tools] : undefined })));
        }
        messages.push({
          role: "tool",
          content:
            incoming.length > 0
              ? `Plan updated (${incoming.length} step${incoming.length === 1 ? "" : "s"}). Continue with the active step.`
              : "Error: steps array with {title, status, action} is required for update_plan.",
          tool_call_id: call.id,
          name: call.name,
        });
        continue;
      }

      onToolRunning?.(call.name, call.args);
      onToolStart?.(call.name, call.args);
      let res: {
        output: string;
        notice?: string;
        summary?: string;
        undo?: () => void | Promise<void>;
        noteEdit?: ChatNoteEditRecord;
        pendingEdit?: PendingNoteEdit;
      };
      if (call.name === "enable_tools") {
        const expanded = expandToolsForGroups(call.args?.groups, allEnabledCatalog, activeToolDefs);
        activeToolDefs = expanded.nextTools;
        res = {
          output:
            expanded.addedNames.length > 0
              ? `Enabled additional tools (${expanded.addedNames.length}): ${expanded.addedNames.join(", ")}`
              : "Requested tool groups are already enabled.",
        };
      } else {
        res = await executeChatTool(app, call, signal, {
          dryRunNoteEdits: opts.dryRunNoteEdits,
          pendingEditsBuffer,
        });
      }

      // Attach executed work tools to the currently active plan step so the user can inspect them.
      const cleanSummary = (res.summary || res.output.split("\n")[0] || "").replace(/^#+\s*/, "").trim().slice(0, 140);
      if (call.name !== "enable_tools" && latestPlanSteps.length > 0) {
        const activeIdx = latestPlanSteps.findIndex((s) => s.status === "in_progress");
        if (activeIdx >= 0) {
          const step = latestPlanSteps[activeIdx];
          const targetVal =
            typeof call.args?.path === "string"
              ? call.args.path.replace(/\.md$/i, "").split("/").pop()
              : typeof call.args?.query === "string"
                ? call.args.query.trim().slice(0, 36)
                : typeof call.args?.url === "string"
                  ? call.args.url.trim().slice(0, 48)
                  : typeof call.args?.title === "string"
                    ? call.args.title.trim().slice(0, 36)
                    : typeof call.args?.task === "string"
                      ? call.args.task.trim().slice(0, 36)
                      : undefined;
          const stepTools = step.tools ? [...step.tools] : [];
          stepTools.push({
            name: call.name,
            ...(targetVal ? { target: targetVal } : {}),
            summary: cleanSummary.slice(0, 100),
          });
          latestPlanSteps[activeIdx] = { ...step, tools: stepTools.slice(-8) };
          onPlanUpdate?.(latestPlanSteps.map((s) => ({ ...s, tools: s.tools ? [...s.tools] : undefined })));
        }
      }

      usedTools.push(call.name);
      const summary = cleanSummary || res.output.split("\n")[0].slice(0, 160);
      toolResults.push(summary);
      toolTrace.push({
        id: call.id,
        name: call.name,
        args: call.args ?? {},
        output: res.output.slice(0, 1200),
      });
      onToolEnd?.(call.name, summary, call.args);
      if (res.noteEdit) {
        noteEdits.push(res.noteEdit);
      }
      if (res.undo) undoStack.push(res.undo);
      if (res.notice) new Notice(res.notice);
      messages.push({
        role: "tool",
        content: res.output,
        tool_call_id: call.id,
        name: call.name,
      });
    }

    // Warn the model 2 rounds before tools close so it applies pending edits (e.g. replace_in_note)
    // instead of getting cut off right before editing notes.
    if (hasWorkTool && toolBatches === MAX_TOOL_ROUNDS - 2 && messages.length > 0) {
      const last = messages[messages.length - 1];
      if (last.role === "tool") {
        const actionHint = opts.dryRunNoteEdits
          ? "Queue any remaining note edit plans (edit_note / replace_in_note) now and prepare your final reply."
          : "Complete any remaining note edits (edit_note / replace_in_note) now and prepare your final reply.";
        last.content = `${last.content}\n\n[System notice: 2 tool rounds remain before tools close. ${actionHint}]`;
      }
    }
    compactToolOutputsInMessages(messages);
    trimOldAssistantReasoning(messages);
  }

  const undo =
    undoStack.length > 0
      ? async () => {
          for (const fn of undoStack.reverse()) {
            await fn();
          }
          new Notice(tRaw("ai.askQa.toolsUndone"));
        }
      : undefined;

  const compactTrace = toolTrace.length > 0 ? toolTrace.slice(-16) : undefined;
  const pendingList = [...pendingEditsBuffer.values()];
  return {
    text,
    tools: usedTools,
    toolResults,
    toolTrace: compactTrace,
    noteEdits: noteEdits.length > 0 ? noteEdits : undefined,
    pendingEdits: pendingList.length > 0 ? pendingList : undefined,
    planSteps: latestPlanSteps.length > 0 ? latestPlanSteps : undefined,
    reasoningContent: allReasoning || undefined,
    undo,
    usage,
  };
}
