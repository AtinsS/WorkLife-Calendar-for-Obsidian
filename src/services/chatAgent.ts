/**
 * Chat agent turn: system prompt + tool-calling loop.
 * UI (streaming text, thinking block, notices) stays in AiAskChat;
 * this module owns the model→tool→model protocol.
 */
import type { App } from "obsidian";
import { Notice } from "obsidian";
import { tRaw } from "../i18n";
import {
  streamAiChat,
  type AiChatMessage,
  type AiConnection,
  type AiTokenUsage,
  type AiToolCall,
  type AiToolDefinition,
  type StreamChatOptions,
} from "./aiProvider";
import { CHAT_TOOLS, executeChatTool } from "./aiChatTools";

/** Cap on model→tool→model round-trips per user message (runaway guard). */
export const MAX_TOOL_ROUNDS = 5;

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

const TOOLS_SYSTEM =
  "You can call tools to work with the user's task tracker, calendar and notes. Use them when they help: list_tasks / get_day_load before scheduling, list_projects before naming a project, search_kanban to find cards on kanban boards (by text, board, column, status, date), create_task / update_task when the user asks to add or change something, complete_task when the user just wants it finished, delete_task only on an explicit delete request (confirm:true), manage_checklist for task subtasks (list|add|toggle|remove|clear), log_time to record or time work (add|list|start|stop), manage_events for calendar events (list|create|update|delete; delete needs confirm:true), extract_tasks to turn a note into tasks, generate_subtasks to split a task, summarize_notes for note overviews, create_workout_plan after interviewing the user on the workout questionnaire (goal, level, location, weekdays, session minutes, equipment, limitations), search_notes / read_note for vault content, search_content for body/regex/heading search, get_outline to see headings before editing, get_links for backlinks/outgoing links, vault_stats for vault size, list_folder / list_tags to explore the vault, create_note / append_note / edit_note to write notes (edit_note supports mode=replace|append|prepend|section), set_frontmatter for YAML properties, rename_move_note to move files, delete_note only on an explicit delete request (confirm:true), get_active_note when the user means the current file, open_note to show a note in the workspace, daily_note for the daily journal (resolve|create|open|append). For fresh outside facts (news, prices, versions, external docs) use web_search then fetch_page on 1–2 promising URLs — the plugin fetches the pages for you. Confirm ambiguous details with the user first; never invent task ids or note paths.";

export interface ChatSystemPromptInput {
  style: ChatStyle;
  about?: string;
  tone?: string;
  extraPrompt?: string;
  aiLabel?: string;
  defaultAiLabel?: string;
  toolsOn: boolean;
  webSearchOn: boolean;
  /** "ok" = snippets were injected; "empty" = search ran but found nothing. */
  webOutcome?: "off" | "skipped" | "empty" | "ok";
  /** Auto-retrieve already put relevant vault notes into the user payload. */
  vaultRetrieved?: boolean;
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
  if (tone) parts.push(`Communication style — follow these rules strictly:\n${tone}`);
  if (extra) parts.push(extra);
  if (input.aiLabel && input.aiLabel !== input.defaultAiLabel) {
    parts.push(`Your name is ${input.aiLabel}. Address yourself by this name if needed.`);
  }
  if (input.toolsOn) parts.push(TOOLS_SYSTEM);

  if (input.vaultRetrieved) {
    parts.push(
      "AUTO-RETRIEVED vault notes are already in this message (selected by the host app). Use them as primary source material. Do NOT call search_notes or read_note just to re-read those same notes — only call vault tools if you need something the retrieved excerpts do not cover.",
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
  /** Tool definitions offered to the model. Defaults to the full catalog. */
  tools?: AiToolDefinition[];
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
  onToolRunning?: (name: string) => void;
  onToolStart?: (name: string) => void;
  onToolEnd?: (name: string, summary: string) => void;
}

export interface ChatAgentResult {
  text: string;
  tools: string[];
  toolResults: string[];
  undo?: () => Promise<void>;
  usage: AiTokenUsage;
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
  } = opts;

  let toolsActive = toolsOn;
  const toolDefs = tools ?? CHAT_TOOLS;
  let toolBatches = 0;
  let text = "";
  const usedTools: string[] = [];
  const toolResults: string[] = [];
  const undoStack: Array<() => void | Promise<void>> = [];
  const usage: AiTokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

  for (;;) {
    const captured: AiToolCall[] = [];
    const allowTools = toolsActive && toolDefs.length > 0 && toolBatches < MAX_TOOL_ROUNDS;
    try {
      text = await streamAiChat(conn, model, messages, {
        signal,
        temperature,
        topP,
        maxTokens,
        contextSize,
        think,
        onReasoning,
        onDelta,
        onProgress,
        tools: allowTools ? toolDefs : undefined,
        onToolCalls: (calls) => {
          captured.push(...calls);
        },
        onUsage: (u) => {
          usage.promptTokens += u.promptTokens;
          usage.completionTokens += u.completionTokens;
          usage.totalTokens += u.totalTokens;
        },
      });
    } catch (e) {
      // Backends that reject the tools field (HTTP 4xx) get one plain retry.
      if (
        allowTools &&
        !signal.aborted &&
        /HTTP 4\d\d/.test((e as Error)?.message ?? "")
      ) {
        toolsActive = false;
        continue;
      }
      throw e;
    }
    if (captured.length === 0 || !allowTools) break;
    toolBatches += 1;
    messages.push({ role: "assistant", content: text, tool_calls: captured });
    for (const call of captured) {
      onToolRunning?.(call.name);
      onToolStart?.(call.name);
      const res = await executeChatTool(app, call);
      usedTools.push(call.name);
      const summary = res.output.split("\n")[0].slice(0, 160);
      toolResults.push(summary);
      onToolEnd?.(call.name, summary);
      if (res.undo) undoStack.push(res.undo);
      if (res.notice) new Notice(res.notice);
      messages.push({
        role: "tool",
        content: res.output,
        tool_call_id: call.id,
        name: call.name,
      });
    }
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

  return {
    text,
    tools: usedTools,
    toolResults,
    undo,
    usage,
  };
}
