import type { App } from "obsidian";
import { MarkdownView, TFile as TFileClass, normalizePath } from "obsidian";
import { get } from "svelte/store";
import { tRaw } from "../i18n";
import {
  addChecklistItem,
  addTask,
  checklists as checklistsStore,
  kanbanBoards as kanbanBoardsStore,
  projects as projectsStore,
  removeChecklistItem,
  removeTask,
  revealAiCreatedTasks,
  tasks as tasksStore,
  timeLogs as timeLogsStore,
  toggleChecklistItem,
  updateTask,
  updateTaskStatus,
} from "../task-tracker/stores";
import type {
  IChecklistItem,
  IKanbanBoard,
  IKanbanColumnDef,
  ITask,
  TaskStatus,
  TimeLog,
} from "../task-tracker/types";
import type { WorkoutPlan } from "../workout/types";
import {
  buildLoadSummary,
  dateStrFromUID,
  type BusySlot,
  type DayLoad,
} from "../task-tracker/freeSlot";
import { addTimeLog, formatDuration, startTimer, stopTimer } from "../task-tracker/TimerManager";
import {
  customEventsStore,
  newCustomEventId,
  type ICustomEvent,
} from "./customEvents";
import type { AiToolCall, AiToolDefinition } from "./aiProvider";
import { extractDateFromUID, fmtDate, setDateUID } from "./aiScheduleOps";
import { normalizeAiDate, normalizeAiMinutes, normalizeAiTime, parseFlexibleAiDate } from "./aiQuickAdd";
import { searchWeb, formatSearchContext, type WebSearchResult } from "./webSearch";
import {
  fetchPageText,
  followPageLinks,
  isFetchablePageUrl,
  resolveMediaWikiTitles,
  withTimeout,
} from "./pageFetch";
import { formatRankedHits, rankNotes, rankPassages, formatPassageHits } from "./vaultSearch";
import { computeLineDiffStats, verifyMarkdownNoteIntegrity } from "./noteEditVerify";
import {
  analyzeGenericDataset,
  analyzeJobDataset,
  buildDeterministicAnalysisReport,
  cacheAnalyzedDataset,
  detectSourceDiscrepancies,
  extractDatasetFromJson,
  getCachedAnalyzedDataset,
  isJobRecord,
  type AnalyzeAction,
  type DataRecord,
  type SourceExcerpt,
} from "./aiDataAnalysis";

const MAX_TOOL_OUTPUT = 16000;
const MAX_FETCH_OUTPUT = 24000;
const MAX_NOTE_CHARS = 16000;
const MAX_SEARCH_RESULTS = 10;
const MAX_EXTRACT_CREATE = 20;
const MAX_SUBTASKS = 12;

export interface NoteEditRecord {
  path: string;
  action: "created" | "edited" | "appended";
  added: number;
  removed: number;
  warnings: string[];
  /** Undo closure for this specific file edit. */
  undo?: () => void | Promise<void>;
}

export interface PendingNoteEdit {
  path: string;
  action: "created" | "edited" | "appended";
  nextContent: string;
  /** Previous content (undefined if note does not exist yet). */
  prevContent?: string;
  added: number;
  removed: number;
  warnings: string[];
  /** Short human-readable summary of the change (for the Plan → Apply card). */
  preview: string;
}

export interface ChatToolExecOptions {
  /** When true, note-write tools compute diffs & integrity warnings without modifying the vault. */
  dryRunNoteEdits?: boolean;
  /** Per-turn buffer so multiple planned edits to the same note stack cleanly. */
  pendingEditsBuffer?: Map<string, PendingNoteEdit>;
}

/** Result fed back to the model; `notice` is the short localized toast for the user. */
interface ChatToolResult {
  output: string;
  notice?: string;
  /** Compact one-line summary shown in the chat tool activity log. */
  summary?: string;
  /** Inverse of a write tool — chat Undo reverts the whole last tool batch. */
  undo?: () => void | Promise<void>;
  /** Structured summary of a live note write (for diff display, clickable links & per-message undo). */
  noteEdit?: NoteEditRecord;
  /** Proposed unapplied note write when Plan → Apply mode is active. */
  pendingEdit?: PendingNoteEdit;
}

const TASK_STATUS_VALUES: TaskStatus[] = ["todo", "progress", "done", "paused", "failed"];

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function asPriority(v: unknown): "low" | "medium" | "high" | null {
  const s = str(v).toLowerCase();
  return s === "low" || s === "medium" || s === "high" ? s : null;
}

function asStatus(v: unknown): TaskStatus | null {
  const s = str(v).toLowerCase();
  return (TASK_STATUS_VALUES as string[]).includes(s) ? (s as TaskStatus) : null;
}

function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string" || typeof e === "number" || typeof e === "boolean") return String(e);
  return "unknown error";
}

function projectNameOf(id: string | null | undefined): string | null {
  if (!id) return null;
  return get(projectsStore).find((p) => p.id === id)?.name ?? null;
}

function stripProjectDecorations(name: string): string {
  return name
    .replace(/^[^\p{L}\p{N}]+/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function resolveProjectId(name: string): string | null {
  const q = name.trim().toLowerCase();
  if (!q) return null;
  const all = get(projectsStore);
  const exactId = all.find((p) => p.id.toLowerCase() === q);
  if (exactId) return exactId.id;
  const exactName = all.find((p) => p.name.toLowerCase() === q);
  if (exactName) return exactName.id;
  const cleanQ = stripProjectDecorations(q);
  if (!cleanQ) return null;
  const cleanExact = all.filter((p) => stripProjectDecorations(p.name) === cleanQ);
  if (cleanExact.length === 1) return cleanExact[0].id;
  const partial = all.filter((p) => {
    const cleanP = stripProjectDecorations(p.name);
    return cleanP.includes(cleanQ) || cleanQ.includes(cleanP);
  });
  if (partial.length === 1) return partial[0].id;
  return null;
}

/** Resolve a task by exact id, exact title, then unique title substring. */
function findTask(query: string): ITask | null {
  const q = query.trim();
  if (!q) return null;
  const all = get(tasksStore);
  const lower = q.toLowerCase();
  const exactId = all.find((t) => t.id === q);
  if (exactId) return exactId;
  const exactTitle = all.filter((t) => t.title.toLowerCase() === lower);
  if (exactTitle.length === 1) return exactTitle[0];
  const partial = all.filter((t) => t.title.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  return null;
}

function taskNotFound(query: string): string {
  const all = get(tasksStore);
  const lower = query.trim().toLowerCase();
  const hints = all
    .filter((t) => t.title.toLowerCase().includes(lower) || lower.includes(t.title.toLowerCase()))
    .slice(0, 3)
    .map((t) => `id=${t.id} "${t.title}"`);
  const tip = hints.length ? ` Did you mean: ${hints.join("; ")}?` : " Use list_tasks to see ids.";
  return `Error: no task matches "${query}".${tip}`;
}

function fmtTaskLine(t: ITask): string {
  const date = dateStrFromUID(t.dateUID) || extractDateFromUID(t.dateUID) || "-";
  const time = t.scheduledTime
    ? t.endTime
      ? `${t.scheduledTime}-${t.endTime}`
      : t.scheduledTime
    : "-";
  const proj = projectNameOf(t.projectId);
  const projPart = proj ? ` | proj=${proj}` : "";
  return `- id=${t.id} | ${date} ${time} | ${t.status} | prio=${t.priority}${projPart} | ${t.title}`;
}

/** Values the model may send to explicitly clear a date field. */
const DATE_CLEAR_VALUES = new Set(["", "none", "null", "nil", "clear", "unset", "off", "delete", "-", "—"]);

function isClearValue(raw: unknown): boolean {
  if (raw === null) return true;
  if (typeof raw === "string") return DATE_CLEAR_VALUES.has(raw.trim().toLowerCase());
  return false;
}

function truncate(text: string, max = MAX_TOOL_OUTPUT): string {
  return text.length > max ? `${text.slice(0, max)}\n…[truncated]` : text;
}

function busyFromTasks(list: ITask[]): BusySlot[] {
  return list.map((t) => ({
    scheduledTime: t.scheduledTime,
    endTime: t.endTime,
    estimatedTime: t.estimatedTime,
  }));
}

function dayLoads(dateFrom: string, dateTo: string): DayLoad[] {
  const out: DayLoad[] = [];
  const start = new Date(`${dateFrom}T00:00:00`);
  const end = new Date(`${dateTo}T00:00:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return out;
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    const date = fmtDate(d);
    const busy = busyFromTasks(
      get(tasksStore).filter((t) => dateStrFromUID(t.dateUID) === date && t.status !== "done"),
    );
    out.push({ date, busy });
  }
  return out;
}

/**
 * Tools the chat model may call (function-calling). Descriptions are English on
 * purpose — they steer the model; user-facing text is localized separately.
 */
export type PlanStepStatus = "pending" | "in_progress" | "done" | "skipped";

export interface ChatPlanStepToolRef {
  name: string;
  target?: string;
  summary?: string;
}

export interface ChatPlanStep {
  id: string;
  title: string;
  status: PlanStepStatus;
  /** What this step is doing / will do (concrete action, e.g. which note, query, or URL). */
  action?: string;
  /** What was actually accomplished once this step is done (concrete outcome / findings). */
  result?: string;
  /** Legacy/fallback step detail (kept for backward compatibility with stored chats). */
  detail?: string;
  /** Tool calls captured while this step was active (live during a turn and persisted with replies). */
  tools?: ChatPlanStepToolRef[];
}

const PLAN_STATUSES = new Set<PlanStepStatus>(["pending", "in_progress", "done", "skipped"]);

function cleanPlanText(v: unknown, maxLen = 240): string | undefined {
  if (typeof v !== "string") return undefined;
  const cleaned = v.replace(/\s+/g, " ").trim().slice(0, maxLen);
  return cleaned || undefined;
}

/** Normalize raw `update_plan` arguments into clean, bounded step items (max 8). */
export function normalizePlanSteps(raw: unknown): ChatPlanStep[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatPlanStep[] = [];
  for (let i = 0; i < raw.length && out.length < 8; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object") continue;
    const o = item as {
      id?: unknown;
      title?: unknown;
      status?: unknown;
      action?: unknown;
      doing?: unknown;
      result?: unknown;
      done?: unknown;
      summary?: unknown;
      detail?: unknown;
    };
    const title = typeof o.title === "string" ? o.title.replace(/\s+/g, " ").trim().slice(0, 80) : "";
    if (!title) continue;
    const rawStatus = typeof o.status === "string" ? o.status.trim().toLowerCase() : "";
    const status: PlanStepStatus = PLAN_STATUSES.has(rawStatus as PlanStepStatus)
      ? (rawStatus as PlanStepStatus)
      : "pending";
    const id =
      typeof o.id === "string" && o.id.trim() ? o.id.trim().slice(0, 24) : `s${out.length + 1}`;
    const detail = cleanPlanText(o.detail, 240);
    const action = cleanPlanText(o.action ?? o.doing, 240);
    const result = cleanPlanText(o.result ?? o.done ?? o.summary, 260);
    out.push({
      id,
      title,
      status,
      ...(action ? { action } : {}),
      ...(result ? { result } : {}),
      ...(detail ? { detail } : {}),
    });
  }
  return out;
}

export const UPDATE_PLAN_DEFINITION: AiToolDefinition = {
  name: "update_plan",
  description:
    "Show/update a 2–6 step plan in UI for multi-step work (skip for simple 1-step queries). Update status pending→in_progress→done; fill `action` (what step is doing) and `result` (factual outcome once done).",
  parameters: {
    type: "object",
    properties: {
      steps: {
        type: "array",
        description: "2–6 concise steps in user's language",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Short id, e.g. '1'" },
            title: { type: "string", description: "Short step title (3–8 words)" },
            status: { type: "string", enum: ["pending", "in_progress", "done", "skipped"] },
            action: { type: "string", description: "What this step is doing / will do" },
            result: { type: "string", description: "Factual outcome when status=done" },
            detail: { type: "string", description: "Optional extra detail" },
          },
          required: ["title", "status", "action"],
        },
      },
    },
    required: ["steps"],
  },
};

export const CHAT_TOOLS: AiToolDefinition[] = [
  {
    name: "create_task",
    description:
      "Create a tracker/calendar task. date: YYYY-MM-DD or relative ('tomorrow'/'завтра'); omit for today. undated:true for Inbox task without date.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        date: { type: "string", description: "YYYY-MM-DD or relative; omit for today" },
        undated: { type: "boolean", description: "Undated Inbox task" },
        scheduledTime: { type: "string", description: "HH:MM" },
        endTime: { type: "string", description: "HH:MM" },
        estimatedMinutes: { type: "number" },
        deadline: { type: "string", description: "YYYY-MM-DD" },
        deadlineTime: { type: "string", description: "HH:MM" },
        priority: { type: "string", enum: ["low", "medium", "high"] },
        description: { type: "string" },
        project: { type: "string", description: "Project name or id" },
      },
      required: ["title"],
    },
  },
  {
    name: "list_tasks",
    description: "List tasks with ids, optionally filtered by date range, status, project, or title substring.",
    parameters: {
      type: "object",
      properties: {
        dateFrom: { type: "string", description: "YYYY-MM-DD" },
        dateTo: { type: "string", description: "YYYY-MM-DD" },
        status: { type: "string", enum: ["todo", "progress", "done", "paused", "failed"] },
        project: { type: "string" },
        query: { type: "string" },
        limit: { type: "number", description: "Default 30" },
      },
      required: [],
    },
  },
  {
    name: "update_task",
    description: "Update an existing task by id or unique title. Pass '' or 'none' to clear date/time/project.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task id or unique title" },
        title: { type: "string" },
        status: { type: "string", enum: ["todo", "progress", "done", "paused", "failed"] },
        date: { type: "string", description: "YYYY-MM-DD or 'none'" },
        scheduledTime: { type: "string", description: "HH:MM or 'none'" },
        endTime: { type: "string", description: "HH:MM or 'none'" },
        priority: { type: "string", enum: ["low", "medium", "high"] },
        estimatedMinutes: { type: "number" },
        description: { type: "string" },
        project: { type: "string" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "delete_task",
    description: "Delete a task permanently. Requires explicit user request and confirm:true.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        confirm: { type: "boolean", description: "Must be true" },
      },
      required: ["taskId", "confirm"],
    },
  },
  {
    name: "list_projects",
    description: "List task-tracker projects (id, name, folder).",
    parameters: {
      type: "object",
      properties: { includeArchived: { type: "boolean" } },
      required: [],
    },
  },
  {
    name: "get_day_load",
    description: "Show busy blocks and booked hours per day in a date range.",
    parameters: {
      type: "object",
      properties: {
        dateFrom: { type: "string", description: "YYYY-MM-DD" },
        dateTo: { type: "string", description: "YYYY-MM-DD" },
      },
      required: ["dateFrom"],
    },
  },
  {
    name: "search_kanban",
    description: "Search kanban board cards by text, board, column, status, or date.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        board: { type: "string" },
        column: { type: "string" },
        status: { type: "string", enum: ["todo", "progress", "done", "paused", "failed"] },
        dateFrom: { type: "string", description: "YYYY-MM-DD" },
        dateTo: { type: "string", description: "YYYY-MM-DD" },
        limit: { type: "number", description: "Default 40" },
      },
      required: [],
    },
  },
  {
    name: "create_workout_plan",
    description:
      "Create recurring workout tasks from a questionnaire. Ask user for missing goal/level/location/daysOfWeek/sessionMinutes before calling.",
    parameters: {
      type: "object",
      properties: {
        goal: { type: "string", enum: ["strength", "muscle", "weightloss", "endurance", "health", "flexibility"] },
        level: { type: "string", enum: ["beginner", "intermediate", "advanced"] },
        location: { type: "string", enum: ["gym", "home", "outdoors"] },
        daysOfWeek: { type: "array", items: { type: "number" }, description: "0=Sun..6=Sat, e.g. [1,3,5]" },
        sessionMinutes: { type: "number" },
        equipment: { type: "string" },
        limitations: { type: "string" },
        focusAreas: { type: "string" },
        age: { type: "number" },
        weightKg: { type: "number" },
        gender: { type: "string", enum: ["male", "female"] },
        weeks: { type: "number", description: "Default 8" },
        startDate: { type: "string", description: "YYYY-MM-DD" },
        project: { type: "string" },
        scheduledTime: { type: "string", description: "HH:MM" },
        lang: { type: "string", enum: ["ru", "en"] },
      },
      required: ["goal", "level", "location", "daysOfWeek", "sessionMinutes"],
    },
  },
  {
    name: "extract_tasks",
    description: "Extract tasks from a markdown note; creates tracker tasks when create=true (default).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        startDate: { type: "string", description: "YYYY-MM-DD, default today" },
        project: { type: "string" },
        create: { type: "boolean", description: "Default true; false=preview" },
      },
      required: ["path"],
    },
  },
  {
    name: "generate_subtasks",
    description: "Split an existing task into checklist subtasks.",
    parameters: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
    },
  },
  {
    name: "summarize_notes",
    description: "Summarize one note, a folder, or provided notes.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        folder: { type: "string" },
        style: { type: "string", enum: ["brief", "detailed", "bullets", "executive"] },
      },
      required: [],
    },
  },
  {
    name: "search_notes",
    description: "Ranked search of vault markdown notes by title, heading, and body.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        folder: { type: "string" },
        limit: { type: "number", description: "Default 10" },
      },
      required: ["query"],
    },
  },
  {
    name: "read_note",
    description: "Read a vault note by path/title, optionally by startLine/endLine, offset, or heading.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "number" },
        endLine: { type: "number" },
        offset: { type: "number" },
        heading: { type: "string" },
        maxChars: { type: "number", description: "Default 16000" },
      },
      required: ["path"],
    },
  },
  {
    name: "create_note",
    description: "Create a new markdown note (creates missing folder).",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "File name without .md" },
        folder: { type: "string" },
        content: { type: "string" },
      },
      required: ["title"],
    },
  },
  {
    name: "append_note",
    description: "Append markdown text to an existing note.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_note",
    description: "Edit a note: mode=replace|append|prepend|section (under `heading`).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        mode: { type: "string", enum: ["replace", "append", "prepend", "section"] },
        heading: { type: "string", description: "Required for mode=section" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "replace_in_note",
    description: "Apply up to 30 exact find/replace edits in a note without rewriting it.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              find: { type: "string" },
              replace: { type: "string" },
              all: { type: "boolean" },
            },
            required: ["find", "replace"],
          },
        },
      },
      required: ["path", "edits"],
    },
  },
  {
    name: "set_frontmatter",
    description: "Read or update YAML frontmatter properties (`set` / `remove`).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        set: { type: "object" },
        remove: { type: "array", items: { type: "string" } },
      },
      required: ["path"],
    },
  },
  {
    name: "delete_note",
    description: "Move note to trash. Requires explicit user request and confirm:true.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        confirm: { type: "boolean", description: "Must be true" },
      },
      required: ["path", "confirm"],
    },
  },
  {
    name: "rename_move_note",
    description: "Rename or move a note to a new vault path.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        newPath: { type: "string" },
      },
      required: ["path", "newPath"],
    },
  },
  {
    name: "list_folder",
    description: "List markdown files and subfolders in a vault folder.",
    parameters: {
      type: "object",
      properties: {
        folder: { type: "string" },
        depth: { type: "number", description: "1–5, default 2" },
      },
      required: [],
    },
  },
  {
    name: "list_tags",
    description: "List vault tags with counts.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number", description: "Default 40" },
      },
      required: [],
    },
  },
  {
    name: "get_active_note",
    description: "Get path and preview of the currently active note in Obsidian.",
    parameters: {
      type: "object",
      properties: { previewChars: { type: "number", description: "Default 4000" } },
      required: [],
    },
  },
  {
    name: "open_note",
    description: "Open a note in the Obsidian workspace.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        newTab: { type: "boolean" },
      },
      required: ["path"],
    },
  },
  {
    name: "daily_note",
    description: "Resolve, create, open, or append to the daily note (default today).",
    parameters: {
      type: "object",
      properties: {
        date: { type: "string", description: "YYYY-MM-DD, default today" },
        action: { type: "string", enum: ["resolve", "create", "open", "append"] },
        content: { type: "string", description: "For action=append" },
      },
      required: [],
    },
  },
  {
    name: "get_outline",
    description: "List markdown headings (level, title, line) of a note.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        maxHeadings: { type: "number", description: "Default 80" },
      },
      required: ["path"],
    },
  },
  {
    name: "get_links",
    description: "List outgoing links and/or incoming backlinks of a note.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        direction: { type: "string", enum: ["outgoing", "incoming", "both"] },
      },
      required: ["path"],
    },
  },
  {
    name: "search_content",
    description: "Search inside note bodies (supports regex, heading, and folder filter).",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        regex: { type: "boolean" },
        heading: { type: "string" },
        folder: { type: "string" },
        limit: { type: "number", description: "Default 15" },
        contextChars: { type: "number", description: "Default 160" },
      },
      required: ["query"],
    },
  },
  {
    name: "vault_stats",
    description: "Show vault note counts, folders, tags, and recent notes.",
    parameters: {
      type: "object",
      properties: {
        folder: { type: "string" },
        recent: { type: "number", description: "Default 8" },
      },
      required: [],
    },
  },
  {
    name: "complete_task",
    description: "Mark a task as done by id or unique title.",
    parameters: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
    },
  },
  {
    name: "manage_checklist",
    description: "Manage task checklist items: list, add, toggle, remove, clear.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        action: { type: "string", enum: ["list", "add", "toggle", "remove", "clear"] },
        title: { type: "string" },
        itemId: { type: "string" },
      },
      required: ["taskId", "action"],
    },
  },
  {
    name: "manage_events",
    description: "Manage custom calendar events: list, create, update, delete (delete requires confirm:true).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "create", "update", "delete"] },
        id: { type: "string" },
        title: { type: "string" },
        startDate: { type: "string", description: "YYYY-MM-DD" },
        endDate: { type: "string", description: "YYYY-MM-DD" },
        startTime: { type: "string", description: "HH:MM" },
        endTime: { type: "string", description: "HH:MM" },
        allDay: { type: "boolean" },
        description: { type: "string" },
        location: { type: "string" },
        color: { type: "string" },
        dateFrom: { type: "string", description: "YYYY-MM-DD" },
        dateTo: { type: "string", description: "YYYY-MM-DD" },
        confirm: { type: "boolean", description: "Must be true for delete" },
      },
      required: ["action"],
    },
  },
  {
    name: "log_time",
    description: "Log work time on a task: add minutes, list logs, start, or stop timer.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "list", "start", "stop"] },
        taskId: { type: "string" },
        minutes: { type: "number" },
        date: { type: "string", description: "YYYY-MM-DD" },
        limit: { type: "number", description: "Default 20" },
      },
      required: ["action"],
    },
  },
  {
    name: "web_search",
    description: "Search the web for current facts, docs, prices, or URLs (supports site:host/path).",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "2–8 keywords or URL / site:host/path" },
        maxResults: { type: "number", description: "Default 5 (1–10)" },
      },
      required: ["query"],
    },
  },
  {
    name: "fetch_page",
    description:
      "Read one web page or JSON API URL (supports MediaWiki, SPA portals via JS-bundle API discovery, and returns page links). Use fetch_pages for 2+ URLs, follow_links to follow links.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        maxChars: { type: "number", description: "Default 2500" },
        section: { type: "string", description: "Heading filter, e.g. 'Рецепты'" },
        query: { type: "string", description: "Keyword filter for listings" },
        maxLinks: { type: "number", description: "Default 15" },
      },
      required: ["url"],
    },
  },
  {
    name: "fetch_pages",
    description: "Fetch up to 8 web/JSON URLs in parallel with compact excerpts.",
    parameters: {
      type: "object",
      properties: {
        urls: { type: "array", items: { type: "string" } },
        maxCharsPerPage: { type: "number", description: "Default 1400" },
        section: { type: "string" },
      },
      required: ["urls"],
    },
  },
  {
    name: "follow_links",
    description:
      "Read a page, list its links, optionally filter by `match`, and open top matching links in parallel.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        match: { type: "string", description: "Keyword filter for links to follow" },
        maxLinks: { type: "number", description: "Default 4 (1–8)" },
        maxCharsPerPage: { type: "number", description: "Default 1500" },
        sameDomainOnly: { type: "boolean" },
        includeIndex: { type: "boolean", description: "Default true" },
      },
      required: ["url"],
    },
  },
  {
    name: "web_research",
    description:
      "Run a web-research subagent across multiple URLs/wiki items (supports followLinks:true) and return concise facts + exact URLs.",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string" },
        items: { type: "array", items: { type: "string" } },
        urls: { type: "array", items: { type: "string" } },
        wikiBase: { type: "string" },
        section: { type: "string" },
        followLinks: { type: "boolean" },
        linkFilter: { type: "string" },
        maxFollowLinks: { type: "number", description: "Default 4" },
        maxChars: { type: "number", description: "Default 4000" },
      },
      required: ["task"],
    },
  },
  {
    name: "analyze_data",
    description:
      "Compute exact stats, filtering/ranking, comparison tables, keyword frequency, or distributions on a URL dataset (incl. SPA portals) or inline JSON `data`.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        data: { description: "Inline JSON string or array of objects" },
        title: { type: "string" },
        action: { type: "string", enum: ["summarize", "filter_and_rank", "compare", "keyword_stats", "distribution"] },
        query: { type: "string" },
        workplaceType: { type: "string", description: "remote|hybrid|office" },
        employmentType: { type: "string" },
        minSalary: { type: "number" },
        recentDays: { type: "number" },
        groupBy: { type: "string" },
        fields: { type: "array", items: { type: "string" } },
        field: { type: "string" },
        minValue: { type: "number" },
        maxValue: { type: "number" },
        limit: { type: "number", description: "Default 10 (max 30)" },
      },
      required: [],
    },
  },
  {
    name: "analyze_sources",
    description:
      "Deep multi-source analysis: fetch URLs/SPAs, compute exact dataset metrics, check cross-source discrepancies, synthesize a structured Markdown report (optional `saveToNote`).",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string" },
        urls: { type: "array", items: { type: "string" } },
        items: { type: "array", items: { type: "string" } },
        wikiBase: { type: "string" },
        query: { type: "string" },
        criteria: { type: "array", items: { type: "string" } },
        saveToNote: { type: "string", description: "Optional note title/path to save report" },
      },
      required: ["task"],
    },
  },
  UPDATE_PLAN_DEFINITION,
];

/** UI grouping for the chat tools modal — not shown as one flat list. */
interface ChatToolGroup {
  id: string;
  /** i18n key under `ai.askQa` for the group title. */
  labelKey: string;
  tools: string[];
}

export const CHAT_TOOL_GROUPS: ChatToolGroup[] = [
  {
    id: "tasks",
    labelKey: "toolsGroupTasks",
    tools: [
      "create_task",
      "list_tasks",
      "update_task",
      "delete_task",
      "complete_task",
      "generate_subtasks",
      "extract_tasks",
    ],
  },
  {
    id: "planning",
    labelKey: "toolsGroupPlanning",
    tools: [
      "list_projects",
      "get_day_load",
      "search_kanban",
      "manage_checklist",
      "manage_events",
      "log_time",
      "create_workout_plan",
      "update_plan",
    ],
  },
  {
    id: "notes",
    labelKey: "toolsGroupNotes",
    tools: [
      "search_notes",
      "read_note",
      "create_note",
      "append_note",
      "edit_note",
      "replace_in_note",
      "set_frontmatter",
      "delete_note",
      "rename_move_note",
      "summarize_notes",
    ],
  },
  {
    id: "vault",
    labelKey: "toolsGroupVault",
    tools: [
      "list_folder",
      "list_tags",
      "get_active_note",
      "open_note",
      "daily_note",
      "get_outline",
      "get_links",
      "search_content",
      "vault_stats",
    ],
  },
  {
    id: "web",
    labelKey: "toolsGroupWeb",
    tools: ["web_search", "fetch_page", "fetch_pages", "follow_links", "web_research"],
  },
  {
    id: "analysis",
    labelKey: "toolsGroupAnalysis",
    tools: ["analyze_sources", "analyze_data"],
  },
];

/** Tools offered to the model — minus the ones the user switched off. */
export function filterEnabledTools(disabled?: string[] | null): AiToolDefinition[] {
  const off = new Set(disabled ?? []);
  return CHAT_TOOLS.filter((t) => !off.has(t.name));
}

export type ChatToolGroupId = "tasks" | "planning" | "notes" | "vault" | "web" | "analysis";

/** Escape-hatch meta-tool offered whenever a turn runs with a subset of the catalog. */
export const ENABLE_TOOLS_DEFINITION: AiToolDefinition = {
  name: "enable_tools",
  description:
    "Unlock additional tool groups for this turn if you need tools not currently offered. Pass group ids: tasks, planning, notes, vault, web, analysis, or 'all'.",
  parameters: {
    type: "object",
    properties: {
      groups: {
        type: "array",
        items: { type: "string", enum: ["tasks", "planning", "notes", "vault", "web", "analysis", "all"] },
        description: "Tool groups to unlock for the remainder of this turn",
      },
    },
    required: ["groups"],
  },
};

const GROUP_IDS = new Set<ChatToolGroupId>(["tasks", "planning", "notes", "vault", "web", "analysis"]);

/** Compact subset of note tools offered when a note is attached/open without full note-editing intent. */
const COMPACT_OPEN_NOTE_TOOLS = ["read_note", "append_note", "replace_in_note", "edit_note"] as const;
/** Compact subset of read tools offered when vault excerpts were auto-retrieved into the prompt. */
const COMPACT_VAULT_READ_TOOLS = ["search_notes", "read_note"] as const;

const EXPLICIT_FULL_NOTE_ACTION_RE =
  /созда[йть]+.*заметк|удали.*заметк|переименуй|перемести.*заметк|frontmatter|сводк|саммари|summariz|edit_note|replace_in_note|append_note|create_note|delete_note|rename_move_note|set_frontmatter/i;

const KANBAN_INTENT_RE = /канбан|kanban/i;
const CHECKLIST_INTENT_RE = /чеклист|checklist/i;

const TOOL_GROUP_PATTERNS: Record<ChatToolGroupId, RegExp> = {
  tasks:
    /задач|таск|task|todo|туду|выполни|заверш|удали\s+задач|подзадач|subtask/i,
  planning:
    /календар|calendar|событ|event|встреч|meeting|распис|планир|planned|plan\b|busy|занят|свободн|проект|project|таймер|timer|потратил|log_time|тренировк|workout|план\s+на|day\s+load/i,
  notes:
    /заметк|note\b|notes\b|файл|\.md\b|викиссылк|wikilink|\[\[|прицепи|подцепи|гиперссыл|ссылк|link\b|links\b|перепиш|отредакт|edit_note|replace_in_note|допиши|вставь.*заметк|создай.*заметк|сводк|саммари|summariz/i,
  vault:
    /хранилищ|vault|папк|folder|тег|tag\b|tags\b|заголов|heading|outline|структур|backlink|найди.*заметк|поищи.*заметк|в\s+заметках|по\s+заметкам/i,
  web:
    /вики|wiki|https?:\/\/|интернет|internet|веб|web\b|сайт|site\b|погугл|загугл|новост|news\b|цен[аыу]|price|курс\s|верси[яию]|version\b|документац|docs\b|стать[яию]|article|источник|source|крафт|рецепт|гайд|guide|terrar|террар|ваканси|vacanc|работ[аыу]\s+(?:в|на)\s|перейди\s+по\s+ссылк|зайди\s+на\s|открой\s+сайт|пройди\s+по\s+ссылк|follow\s+link|crawl|browse|портал/i,
  analysis:
    /анализ|аналити|проанализир|разбер[иь]|разбор|сравни|сравнен|сопостав|метрик|статист|рейтинг|ранжир|отч[её]т|таблиц|требован|навык|стек|зарплат|вилк|инсайт|вывод(?:ы|а)?\s+(?:анализ|по\s+данн|из\s+таблиц|по\s+выборк)|корреляц|распределен|analyze|analyt|compare|comparison|statistics|stats|ranking|report|distribution/i,
};

const DATE_OVERVIEW_RE =
  /что\s+(?:у\s+меня\s+|там\s+|есть\s+)?(?:на\s+)?(?:сегодня|завтра|послезавтра|недел[юе]|выходн|день)|как(?:ой|ие)\s+(?:у\s+меня\s+)?планы\s+на\s+(?:сегодня|завтра|недел)|what(?:'s|\s+is)\s+(?:on\s+(?:my\s+)?(?:calendar|schedule|today|tomorrow)|planned\s+for\s+(?:today|tomorrow))/i;

const OPEN_NOTE_REFERENCE_RE =
  /эт(?:от|у|ой)\s+(?:заметк|файл|текст|документ)|текущ\w+\s+(?:заметк|файл|текст)|открыт\w+\s+(?:заметк|файл)|в\s+(?:этом|этой)\s+(?:файл|заметк|текст)|из\s+(?:этого|этой)\s+(?:файл|заметк)|выдел(?:енн\w+|ени\w+)|сюда(?=$|[\s,!?.…:;])|в\s+конце|в\s+начале|втор(?:ой|ую)\s+абзац|перв(?:ый|ую)\s+абзац|этот\s+абзац|переделай\s+(?:текст|абзац|раздел)|сократи\s+(?:текст|абзац)|кратко\s+перескажи|перескажи\s+(?:эт|заметк|файл|текст)|о\s+ч[её]м\s+(?:эт|заметк|файл|тут)|допиши\s+(?:сюда|в\s+конец|вывод)|дополни\s+(?:текст|заметку|файл)/i;

const CONTEXTUAL_NOTE_HINT_RE =
  /эт(?:от|ой|у)\s+(?:заметк|файл|текст|документ)|в\s+(?:этом|этой)\s+(?:файл|заметк|текст)|из\s+(?:этой|этого)\s+(?:заметк|файл)|тут(?=$|[\s,!?.…:;])|сюда(?=$|[\s,!?.…:;])|здесь(?=$|[\s,!?.…:;])|прицепи|ссылк|выдел|на\s+основе\s+(?:этого|заметк)|пункт[аеуов]*(?=$|[\s,!?.…:;])|абзац/i;

const SELF_CONTAINED_TASK_CMD_RE =
  /^(?:пожалуйста[\s,]+)?(?:добавь|создай|поставь|запиши|запланируй|перенеси|сдвинь|выполни|заверши|закрой|отметь|удали|убери|покажи|выведи|перечисли)(?=$|[\s,!?.…:;])|^(?:что\s+у\s+меня\s+в\s+задачах|список\s+задач|мои\s+задачи)(?=$|[\s,!?.…:;])/i;

const CREATOR_IDENTITY_RE =
  /кто\s+ты|ты\s+кто|кто\s+тебя\s+(?:создал|сделал)|кто\s+твой\s+(?:создатель|автор)|кто\s+(?:автор|создатель)\s+(?:тебя|плагин|этого)|кто\s+сделал\s+(?:тебя|плагин)|какая\s+у\s+тебя\s+(?:модель|нейросеть)|на\s+ч[её]м\s+ты\s+работаешь|что\s+ты\s+умеешь|что\s+умеешь|что\s+можешь|на\s+что\s+способен|what\s+(?:model|llm)\s+are\s+you|who\s+(?:are\s+you|created\s+you|made\s+(?:you|this\s+plugin))/i;

const SIMPLE_MATH_OR_GENERAL_RE =
  /^(?:сколько\s+будет\s+[\d\s+\-*/×÷().=?:]+|посчитай\s+[\d\s+\-*/×÷().=?:]+|how\s+much\s+is\s+[\d\s+\-*/×÷().=?:]+|[\d\s+\-*/×÷().=?:]+)[\s!?.…]*$/i;

const FOLLOWUP_RE =
  /^(?:работай|продолжай|собирай|делай|давай|готовь|прицепи|подцепи|допиши|исправь|закончи|перейди|открой|читай|изучи|проанализируй|сравни|да|ок|окей|бро|поехали|го)(?=$|[\s,!?.…:;])/i;

const SHORT_FOLLOWUP_HINT_RE =
  /^(?:а\s+(?:теперь|ещ[её]|почему|как|что\s+насч[её]т)|подробнее|детальнее|почему|как\s+именно|что\s+ещ[её]|покажи\s+ещ[её]|примени|подтверждаю|далее)(?=$|[\s,!?.…:;])/i;

export function isCreatorIdentityQuery(text: string): boolean {
  const t = (text || "").trim();
  if (!t || t.length > 140) return false;
  return CREATOR_IDENTITY_RE.test(t);
}

/** True when the message is a pure arithmetic / simple math question needing zero tools. */
export function isSimpleMathQuery(text: string): boolean {
  const t = (text || "").trim();
  if (!t || t.length > 80) return false;
  if (
    TOOL_GROUP_PATTERNS.tasks.test(t) ||
    TOOL_GROUP_PATTERNS.planning.test(t) ||
    TOOL_GROUP_PATTERNS.notes.test(t) ||
    TOOL_GROUP_PATTERNS.vault.test(t) ||
    TOOL_GROUP_PATTERNS.web.test(t)
  ) {
    return false;
  }
  return SIMPLE_MATH_OR_GENERAL_RE.test(t);
}

/** True when the message is pure small talk, greeting, identity question, or simple math (no tools needed). */
export function isCasualOrSimpleQuery(text: string): boolean {
  return isCasualChatMessage(text) || isSimpleMathQuery(text);
}

/** True when the user explicitly asks about the creator, assistant identity, or underlying model. */
export function referencesOpenNote(text: string): boolean {
  const t = (text || "").trim();
  if (!t) return false;
  return OPEN_NOTE_REFERENCE_RE.test(t);
}

/** True when the message is a standalone task or calendar command that does not rely on note/file context. */
export function isSelfContainedTaskOrCalendarCommand(text: string): boolean {
  const t = (text || "").trim();
  if (!t || t.length > 180) return false;
  if (CONTEXTUAL_NOTE_HINT_RE.test(t) || TOOL_GROUP_PATTERNS.vault.test(t) || TOOL_GROUP_PATTERNS.web.test(t)) {
    return false;
  }
  const isTask = TOOL_GROUP_PATTERNS.tasks.test(t);
  const isPlanning = TOOL_GROUP_PATTERNS.planning.test(t);
  if (!isTask && !isPlanning) return false;
  if (isTask && !TOOL_GROUP_PATTERNS.notes.test(t)) return true;
  if ((isTask || isPlanning) && SELF_CONTAINED_TASK_CMD_RE.test(t)) return true;
  if (isPlanning && !TOOL_GROUP_PATTERNS.notes.test(t) && !TOOL_GROUP_PATTERNS.analysis.test(t)) return true;
  return false;
}

function shouldIncludePlanTool(
  text: string,
  groups: Set<ChatToolGroupId>,
  opts: { analystMode?: boolean; needPlanTool?: boolean },
): boolean {
  if (opts.needPlanTool === false) return false;
  if (opts.analystMode || opts.needPlanTool === true) return true;
  const t = (text || "").trim();
  if (!t) return false;
  if (
    /план|по\s+шагам|пошагов|гайд|исследован|собери|проанализ|сравни|анализ|отч[её]т|таблиц|вики|wiki|ссылк|прицепи|обработ|разбер|сводк|перепиш|отредакт|нескольк|все\s+задач|поэтапно/i.test(
      t,
    )
  ) {
    return true;
  }
  if (groups.size >= 2) return true;
  if (t.length >= 120 || t.split(/\n+/).filter(Boolean).length >= 3) return true;
  if (/(?:^|[\s,(])(?:затем|потом|после\s+этого|далее|после\s+чего)(?=$|[\s,!?.…:;])/i.test(t)) return true;
  return false;
}

interface DetectedGroups {
  groups: Set<ChatToolGroupId>;
  wantCompactOpenNoteTools: boolean;
  wantCompactVaultReadTools: boolean;
  extraToolNames: Set<string>;
}

function detectGroupsInText(
  text: string,
  opts: {
    hasAttachedNotes?: boolean;
    explicitNoteContext?: boolean;
    autoFollowedNote?: boolean;
    vaultRetrieved?: boolean;
    webSearchOn?: boolean;
    analystMode?: boolean;
  },
): DetectedGroups {
  const groups = new Set<ChatToolGroupId>();
  const extraToolNames = new Set<string>();
  let wantCompactOpenNoteTools = false;
  let wantCompactVaultReadTools = false;

  const t = (text || "").trim();
  const explicitNoteContext =
    opts.explicitNoteContext ?? (Boolean(opts.hasAttachedNotes) && !opts.autoFollowedNote);
  const autoFollowedOnly =
    Boolean(opts.hasAttachedNotes) && Boolean(opts.autoFollowedNote) && !explicitNoteContext;

  if (t) {
    if (TOOL_GROUP_PATTERNS.tasks.test(t)) groups.add("tasks");
    if (TOOL_GROUP_PATTERNS.planning.test(t)) groups.add("planning");
    if (TOOL_GROUP_PATTERNS.notes.test(t)) {
      // When a note is merely auto-open in the background and user gives a quick edit/reference prompt,
      // keep note tools compact unless they explicitly requested full note management.
      if (autoFollowedOnly && !EXPLICIT_FULL_NOTE_ACTION_RE.test(t) && !TOOL_GROUP_PATTERNS.vault.test(t)) {
        wantCompactOpenNoteTools = true;
      } else {
        groups.add("notes");
      }
    }
    if (TOOL_GROUP_PATTERNS.vault.test(t)) groups.add("vault");
    if (TOOL_GROUP_PATTERNS.web.test(t)) groups.add("web");
    if (TOOL_GROUP_PATTERNS.analysis.test(t)) groups.add("analysis");
    if (KANBAN_INTENT_RE.test(t)) extraToolNames.add("search_kanban");
    if (CHECKLIST_INTENT_RE.test(t)) extraToolNames.add("manage_checklist");
    if (DATE_OVERVIEW_RE.test(t) && !TOOL_GROUP_PATTERNS.tasks.test(t)) {
      groups.add("tasks");
      groups.add("planning");
    }
  }

  // Note context handling: never drag the whole 9-tool `vault` group just because a note is open/attached.
  const standaloneTaskOrCal = isSelfContainedTaskOrCalendarCommand(t);
  if (opts.vaultRetrieved && !standaloneTaskOrCal && !isSimpleMathQuery(t)) {
    wantCompactVaultReadTools = true;
  }
  if (explicitNoteContext && !standaloneTaskOrCal && !isSimpleMathQuery(t)) {
    if (!groups.has("notes")) {
      wantCompactOpenNoteTools = true;
    }
  } else if (autoFollowedOnly && !standaloneTaskOrCal && !isSimpleMathQuery(t)) {
    if (referencesOpenNote(t) && !groups.has("notes")) {
      wantCompactOpenNoteTools = true;
    }
  }

  if (opts.analystMode) {
    groups.add("analysis");
    if (opts.webSearchOn || groups.has("web")) groups.add("web");
    if (explicitNoteContext && !standaloneTaskOrCal) {
      wantCompactOpenNoteTools = true;
    }
  }
  if (
    opts.webSearchOn &&
    (groups.has("web") ||
      groups.has("analysis") ||
      (groups.has("notes") && /ссылк|линк|вики|wiki|link|источник|source|крафт|гайд/i.test(t)))
  ) {
    groups.add("web");
  }
  return { groups, wantCompactOpenNoteTools, wantCompactVaultReadTools, extraToolNames };
}

const GREETING_WORD_RE =
  /^(?:привет(?:ик)?|здравствуй(?:те)?|доброе\s+(?:утро|день|вечер)|доброго\s+(?:утра|дня|вечера)|хай|хэй|йо|здарова|салют|hello|hi|hey|good\s+(?:morning|afternoon|evening)|howdy)(?:\s+(?:бро|друг|коллега|ассистент|ворон|помощник|всем))?[\s!?.…,:;-]*/i;

const CASUAL_CLAUSE_RE =
  /^(?:(?:ок|окей|ладно|понял[а]?|хорошо|отлично|супер|класс|круто)[\s,!.]+)?(?:(?:как\s+(?:дела|ты|поживаешь|настроение|жизнь)|что\s+нового|чем\s+занимаешься)|(?:спасибо(?:\s+большое|\s+огромное)?|благодарю|спс|thanks?(?:\s+you)?|thx)|(?:пока|до\s+свидания|до\s+встречи|доброй\s+ночи|bye|goodbye|good\s+night)|(?:кто\s+ты|ты\s+кто|кто\s+тебя\s+(?:создал|сделал)|кто\s+твой\s+(?:создатель|автор)|кто\s+автор\s+плагина|что\s+ты\s+умеешь|что\s+умеешь|что\s+можешь|на\s+что\s+способен)|(?:who\s+are\s+you|who\s+created\s+you|what\s+can\s+you\s+do))[\s!?.…,:;-]*$/i;

/** True when the message is pure small talk, greeting, thanks, or identity question (no tools needed). */
export function isCasualChatMessage(text: string): boolean {
  const t = (text || "").trim();
  if (!t || t.length > 90) return false;
  if (CASUAL_CLAUSE_RE.test(t)) return true;
  const rest = t.replace(GREETING_WORD_RE, "").trim();
  if (rest.length === 0) return true;
  if (CASUAL_CLAUSE_RE.test(rest)) return true;
  // Allow greeting + optional single first-name word (e.g. «Привет, Влад!» or «Привет Влад, кто ты?»).
  const afterOptName = rest.replace(/^[\p{L}-]{2,24}[\s!?.…,:;-]*/u, "").trim();
  if (afterOptName.length === 0 || CASUAL_CLAUSE_RE.test(afterOptName)) return true;
  return false;
}

export interface SelectToolsForTurnOptions {
  userText: string;
  /** Earlier user messages in this chat — used to inherit intent on short follow-ups. */
  priorUserTexts?: string[];
  hasAttachedNotes?: boolean;
  /** True when the attached note(s) were explicitly pinned/@-mentioned/selected rather than auto-followed. */
  explicitNoteContext?: boolean;
  /** True when the only attached note is merely open in an Obsidian tab in the background. */
  autoFollowedNote?: boolean;
  webSearchOn?: boolean;
  vaultRetrieved?: boolean;
  disabledTools?: string[] | null;
  /** When true (🔬 Анализ toggle), always include analysis tools alongside web/note tools. */
  analystMode?: boolean;
  /** Explicitly force or suppress `update_plan` on narrowed turns. */
  needPlanTool?: boolean;
  /** Skip narrowing and return the full enabled catalog. */
  forceAll?: boolean;
}

/**
 * Choose a focused subset of tools for the current turn instead of sending all
 * ~41 JSON schemas on every round. Sends ZERO tools on greetings/small talk/math,
 * includes `enable_tools` as an escape hatch whenever narrowed to a subset or on
 * open-ended general prompts, and sends only `tasks` or `planning` when just one is needed.
 */
export function selectToolsForTurn(opts: SelectToolsForTurnOptions): {
  tools: AiToolDefinition[];
  narrowed: boolean;
  groups: ChatToolGroupId[];
} {
  const allEnabled = filterEnabledTools(opts.disabledTools);
  if (allEnabled.length === 0) return { tools: [], narrowed: false, groups: [] };
  if (opts.forceAll || /(?:all\s+tools|все\s+инструменты|полный\s+набор)/i.test(opts.userText)) {
    return { tools: allEnabled, narrowed: false, groups: [...GROUP_IDS] };
  }

  const current = (opts.userText || "").trim();
  // Greetings, thanks, small talk, identity & simple arithmetic need ZERO tool schemas.
  if (!opts.analystMode && isCasualOrSimpleQuery(current)) {
    return { tools: [], narrowed: true, groups: [] };
  }

  const detected = detectGroupsInText(current, opts);
  const { groups, extraToolNames } = detected;
  let { wantCompactOpenNoteTools, wantCompactVaultReadTools } = detected;

  // Inherit domain from recent user turns ONLY on genuine follow-ups ("работай бро", "а почему?", "прицепи")
  // rather than blindly dragging prior tools into standalone short general/math questions.
  const isGenuineFollowup =
    FOLLOWUP_RE.test(current) || SHORT_FOLLOWUP_HINT_RE.test(current);
  if (isGenuineFollowup && opts.priorUserTexts?.length && !isSimpleMathQuery(current)) {
    const recentPrior = opts.priorUserTexts.slice(-2).join("\n");
    const inherited = detectGroupsInText(recentPrior, {
      hasAttachedNotes: opts.hasAttachedNotes,
      explicitNoteContext: opts.explicitNoteContext,
      autoFollowedNote: opts.autoFollowedNote,
      vaultRetrieved: false,
      webSearchOn: opts.webSearchOn,
      analystMode: opts.analystMode,
    });
    for (const g of inherited.groups) groups.add(g);
    for (const n of inherited.extraToolNames) extraToolNames.add(n);
    if (inherited.wantCompactOpenNoteTools) wantCompactOpenNoteTools = true;
    if (inherited.wantCompactVaultReadTools) wantCompactVaultReadTools = true;
  }

  // General / open-ended message with no domain signal (e.g. «как написать регулярку»):
  // send ONLY `enable_tools` escape hatch (~450 chars) instead of dumping all 41 schemas (~16.7 KB).
  if (
    groups.size === 0 &&
    !wantCompactOpenNoteTools &&
    !wantCompactVaultReadTools &&
    extraToolNames.size === 0
  ) {
    return {
      tools: [ENABLE_TOOLS_DEFINITION],
      narrowed: true,
      groups: [],
    };
  }

  // Expand selected groups and compact subsets from CHAT_TOOLS.
  const allowedNames = new Set<string>();
  if (shouldIncludePlanTool(current, groups, opts)) {
    allowedNames.add("update_plan");
  }
  for (const g of CHAT_TOOL_GROUPS) {
    if (GROUP_IDS.has(g.id as ChatToolGroupId) && groups.has(g.id as ChatToolGroupId)) {
      for (const name of g.tools) allowedNames.add(name);
    }
  }
  if (wantCompactOpenNoteTools && !groups.has("notes")) {
    for (const name of COMPACT_OPEN_NOTE_TOOLS) allowedNames.add(name);
  }
  if (wantCompactVaultReadTools) {
    for (const name of COMPACT_VAULT_READ_TOOLS) allowedNames.add(name);
  }
  for (const name of extraToolNames) allowedNames.add(name);

  const picked = allEnabled.filter((t) => allowedNames.has(t.name));
  if (picked.length >= allEnabled.length) {
    return { tools: allEnabled, narrowed: false, groups: [...groups] };
  }
  if (picked.length === 0) {
    return {
      tools: allEnabled.length > 1 ? [ENABLE_TOOLS_DEFINITION] : allEnabled,
      narrowed: true,
      groups: [...groups],
    };
  }

  return {
    tools: [...picked, ENABLE_TOOLS_DEFINITION],
    narrowed: true,
    groups: [...groups],
  };
}

/** Expand tool definitions for `enable_tools({ groups })` calls. */
export function expandToolsForGroups(
  requested: unknown,
  allEnabled: AiToolDefinition[],
  currentlyActive: AiToolDefinition[],
): { nextTools: AiToolDefinition[]; addedNames: string[] } {
  const activeNames = new Set(currentlyActive.map((t) => t.name));
  const reqList = Array.isArray(requested)
    ? requested.map((x) => String(x).trim().toLowerCase()).filter(Boolean)
    : typeof requested === "string"
      ? [requested.trim().toLowerCase()]
      : [];

  const wantAll = reqList.includes("all") || reqList.length === 0;
  const targetNames = new Set<string>();
  if (wantAll) {
    for (const t of allEnabled) targetNames.add(t.name);
  } else {
    for (const g of CHAT_TOOL_GROUPS) {
      if (reqList.includes(g.id)) {
        for (const name of g.tools) targetNames.add(name);
      }
    }
  }

  const added: AiToolDefinition[] = [];
  for (const t of allEnabled) {
    if (targetNames.has(t.name) && !activeNames.has(t.name)) {
      added.push(t);
      activeNames.add(t.name);
    }
  }

  const merged = currentlyActive.filter((t) => t.name !== "enable_tools");
  const seen = new Set(merged.map((t) => t.name));
  for (const t of added) {
    if (!seen.has(t.name)) {
      merged.push(t);
      seen.add(t.name);
    }
  }
  const allIncluded = allEnabled.every((t) => seen.has(t.name));
  if (!allIncluded && !seen.has("enable_tools")) {
    merged.push(ENABLE_TOOLS_DEFINITION);
  }
  return { nextTools: merged, addedNames: added.map((t) => t.name) };
}

// ---------------------------------------------------------------------------
// Task tools
// ---------------------------------------------------------------------------

function createTaskTool(args: Record<string, unknown>): ChatToolResult {
  const title = str(args.title);
  if (!title) return { output: "Error: title is required" };
  const rawDate = args.date ?? args.dueDate ?? args.dateUID;
  const rawDateLower = typeof rawDate === "string" ? rawDate.trim().toLowerCase() : "";
  const undated =
    args.undated === true ||
    args.inbox === true ||
    rawDateLower === "none" ||
    rawDateLower === "без даты" ||
    rawDateLower === "inbox";
  const date = undated ? null : (parseFlexibleAiDate(rawDate) ?? fmtDate(new Date()));
  const scheduledTime =
    normalizeAiTime(args.scheduledTime ?? args.startTime ?? args.time ?? args.start) ?? undefined;
  let endTime = normalizeAiTime(args.endTime ?? args.end) ?? undefined;
  const estimatedMinutes = normalizeAiMinutes(
    args.estimatedMinutes ?? args.estimatedTime ?? args.duration ?? args.estimated,
  );
  const priority = asPriority(args.priority) ?? "medium";
  const description = str(args.description) || undefined;
  const projectId = resolveProjectId(str(args.project ?? args.projectName ?? args.projectId));
  const deadlineDate = parseFlexibleAiDate(args.deadline);
  const deadlineTime = normalizeAiTime(args.deadlineTime) ?? undefined;
  if (!endTime && scheduledTime && estimatedMinutes) {
    const [h, m] = scheduledTime.split(":").map(Number);
    const total = (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0) + estimatedMinutes;
    endTime = `${String(Math.floor(total / 60) % 24).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
  }

  const created = addTask({
    title,
    description,
    completed: false,
    status: "todo",
    dateUID: date ? `day-${date}` : "",
    projectId,
    priority,
    sortOrder: 0,
    scheduledTime,
    endTime,
    estimatedTime: estimatedMinutes ?? undefined,
    deadline: deadlineDate ? `day-${deadlineDate}` : undefined,
    deadlineTime,
  });
  revealAiCreatedTasks([created]);
  const summary = date
    ? `Created task "${created.title}" (${date}${scheduledTime ? ` ${scheduledTime}` : ""})`
    : `Created undated task "${created.title}"`;
  return {
    output: `Created task: ${fmtTaskLine(created)}`,
    summary,
    notice: tRaw("ai.tools.taskCreated", { title: created.title }),
    undo: () => removeTask(created.id),
  };
}

function listTasksTool(args: Record<string, unknown>): ChatToolResult {
  const dateFrom = parseFlexibleAiDate(args.dateFrom);
  const dateTo = parseFlexibleAiDate(args.dateTo);
  const status = asStatus(args.status);
  const projectQ = str(args.project ?? args.projectName).toLowerCase();
  const query = str(args.query).toLowerCase();
  const limit = Math.max(1, Math.min(100, num(args.limit) ?? 30));

  let list = [...get(tasksStore)];
  if (status) list = list.filter((t) => t.status === status);
  if (projectQ) {
    const pid = resolveProjectId(projectQ);
    list = list.filter((t) =>
      pid ? t.projectId === pid : (projectNameOf(t.projectId) ?? "").toLowerCase().includes(projectQ),
    );
  }
  if (query) {
    list = list.filter(
      (t) =>
        t.title.toLowerCase().includes(query) ||
        (t.description ?? "").toLowerCase().includes(query),
    );
  }
  if (dateFrom || dateTo) {
    list = list.filter((t) => {
      const d = dateStrFromUID(t.dateUID) || extractDateFromUID(t.dateUID);
      if (!d) return false;
      if (dateFrom && d < dateFrom) return false;
      if (dateTo && d > dateTo) return false;
      return true;
    });
  }
  list.sort((a, b) => {
    const da = dateStrFromUID(a.dateUID) || extractDateFromUID(a.dateUID) || "";
    const db = dateStrFromUID(b.dateUID) || extractDateFromUID(b.dateUID) || "";
    if (da !== db) return da < db ? -1 : 1;
    return (a.scheduledTime || "").localeCompare(b.scheduledTime || "");
  });

  const total = list.length;
  const shown = list.slice(0, limit);
  if (total === 0) return { output: "No tasks match the filter." };
  const head = `Tasks: ${total} matching, showing ${shown.length}. Today: ${fmtDate(new Date())}`;
  return { output: truncate([head, ...shown.map(fmtTaskLine)].join("\n")) };
}

function updateTaskTool(args: Record<string, unknown>): ChatToolResult {
  const query = str(args.taskId);
  const task = findTask(query);
  if (!task) return { output: taskNotFound(query) };

  const patch: Partial<ITask> = {};
  const title = str(args.title);
  if (title) patch.title = title;
  const status = asStatus(args.status);

  // Date: explicit clear ("", "none", null) vs set (YYYY-MM-DD or relative) vs reject garbage.
  if (args.date !== undefined) {
    if (isClearValue(args.date)) {
      patch.dateUID = "";
    } else {
      const date = parseFlexibleAiDate(args.date);
      if (!date) {
        return {
          output: `Error: invalid date "${str(args.date)}" — use YYYY-MM-DD, or ""/"none"/null to clear the date.`,
        };
      }
      patch.dateUID = setDateUID(task.dateUID, date) ?? `day-${date}`;
    }
  }

  // Times: explicit clear vs set — same contract as date.
  if (args.scheduledTime !== undefined) {
    if (isClearValue(args.scheduledTime)) {
      patch.scheduledTime = undefined;
    } else {
      const scheduledTime = normalizeAiTime(args.scheduledTime);
      if (!scheduledTime) {
        return {
          output: `Error: invalid scheduledTime "${str(args.scheduledTime)}" — use HH:MM, or ""/"none"/null to clear.`,
        };
      }
      patch.scheduledTime = scheduledTime;
    }
  }
  if (args.endTime !== undefined) {
    if (isClearValue(args.endTime)) {
      patch.endTime = undefined;
    } else {
      const endTime = normalizeAiTime(args.endTime);
      if (!endTime) {
        return {
          output: `Error: invalid endTime "${str(args.endTime)}" — use HH:MM, or ""/"none"/null to clear.`,
        };
      }
      patch.endTime = endTime;
    }
  }

  const priority = asPriority(args.priority);
  if (priority) patch.priority = priority;
  if (args.estimatedMinutes !== undefined) {
    if (isClearValue(args.estimatedMinutes)) {
      patch.estimatedTime = undefined;
    } else {
      const mins = normalizeAiMinutes(args.estimatedMinutes);
      patch.estimatedTime = mins ?? undefined;
    }
  }
  if (args.description !== undefined) patch.description = str(args.description) || undefined;
  if (args.project !== undefined || args.projectName !== undefined) {
    const raw = str(args.project ?? args.projectName);
    patch.projectId = raw ? resolveProjectId(raw) : null;
  }

  if (Object.keys(patch).length === 0 && !status) {
    return { output: "Error: nothing to update — pass at least one changed field" };
  }

  const before = { ...task };
  if (Object.keys(patch).length > 0) updateTask(task.id, patch);
  if (status) updateTaskStatus(task.id, status, { autoStartTimer: false });

  const after = get(tasksStore).find((t) => t.id === task.id) ?? task;
  if (patch.dateUID !== undefined) {
    revealAiCreatedTasks([after]);
  }
  return {
    output: `Updated task: ${fmtTaskLine(after)}`,
    summary: `Updated task "${after.title}"`,
    notice: tRaw("ai.tools.taskUpdated", { title: after.title }),
    undo: () => {
      updateTask(task.id, before);
      if (status) updateTaskStatus(task.id, before.status, { autoStartTimer: false });
    },
  };
}

function deleteTaskTool(args: Record<string, unknown>): ChatToolResult {
  const query = str(args.taskId);
  const task = findTask(query);
  if (!task) return { output: taskNotFound(query) };
  if (args.confirm !== true) {
    return {
      output:
        'Error: deletion requires confirm:true from an explicit user request. Use update_task status=done to complete instead.',
    };
  }
  const snapshot = { ...task };
  removeTask(task.id);
  return {
    output: `Deleted task: ${fmtTaskLine(snapshot)}`,
    notice: tRaw("ai.tools.taskDeleted", { title: snapshot.title }),
    undo: () => {
      addTask({
        title: snapshot.title,
        description: snapshot.description,
        completed: snapshot.completed,
        status: snapshot.status,
        dateUID: snapshot.dateUID,
        projectId: snapshot.projectId,
        priority: snapshot.priority,
        sortOrder: snapshot.sortOrder,
        scheduledTime: snapshot.scheduledTime,
        endTime: snapshot.endTime,
        estimatedTime: snapshot.estimatedTime,
      });
    },
  };
}

function listProjectsTool(args: Record<string, unknown>): ChatToolResult {
  const includeArchived = args.includeArchived === true;
  const all = get(projectsStore).filter((p) => includeArchived || !p.archived);
  if (all.length === 0) return { output: "No projects." };
  const lines = all.map(
    (p) => `- ${p.name} (id=${p.id}${p.folder ? ` folder=${p.folder}` : ""}${p.archived ? " archived" : ""})`,
  );
  return { output: truncate(["Projects:", ...lines].join("\n")) };
}

function getDayLoadTool(args: Record<string, unknown>): ChatToolResult {
  const dateFrom = parseFlexibleAiDate(args.dateFrom);
  if (!dateFrom) return { output: "Error: dateFrom (YYYY-MM-DD) is required" };
  const dateTo = parseFlexibleAiDate(args.dateTo) ?? dateFrom;
  if (dateTo < dateFrom) return { output: "Error: dateTo must be >= dateFrom" };
  const loads = dayLoads(dateFrom, dateTo);
  if (loads.length === 0) return { output: "No days in range." };
  return { output: truncate(buildLoadSummary(loads)) };
}

// ---------------------------------------------------------------------------
// Kanban search
// ---------------------------------------------------------------------------

function resolveKanbanBoards(query: string): IKanbanBoard[] {
  const all = get(kanbanBoardsStore).filter((b) => b.projectId);
  const q = query.trim().toLowerCase();
  if (!q) return all;
  return all.filter((b) => {
    if (b.id.toLowerCase() === q) return true;
    if (b.name.toLowerCase().includes(q)) return true;
    const project = get(projectsStore).find((p) => p.id === b.projectId);
    return !!project && project.name.toLowerCase().includes(q);
  });
}

function kanbanColumnOf(board: IKanbanBoard, task: ITask): IKanbanColumnDef | null {
  if (task.kanbanColumnId) {
    return board.columns.find((c) => c.id === task.kanbanColumnId) ?? null;
  }
  return board.columns.find((c) => c.statuses.includes(task.status)) ?? null;
}

function boardLabel(board: IKanbanBoard): string {
  const project = get(projectsStore).find((p) => p.id === board.projectId);
  return project ? `"${board.name}" (project=${project.name})` : `"${board.name}"`;
}

function searchKanbanTool(args: Record<string, unknown>): ChatToolResult {
  const query = str(args.query).toLowerCase();
  const boardQ = str(args.board);
  const columnQ = str(args.column).toLowerCase();
  const status = asStatus(args.status);
  const dateFrom = parseFlexibleAiDate(args.dateFrom);
  const dateTo = parseFlexibleAiDate(args.dateTo);
  const limit = Math.max(1, Math.min(100, num(args.limit) ?? 40));

  const boards = resolveKanbanBoards(boardQ);
  if (boardQ && boards.length === 0) {
    const known = get(kanbanBoardsStore)
      .filter((b) => b.projectId)
      .map((b) => boardLabel(b))
      .slice(0, 8);
    return {
      output: `Error: no kanban board matches "${boardQ}".${known.length ? ` Boards: ${known.join("; ")}` : " No project boards yet."}`,
    };
  }
  if (boards.length === 0) {
    return {
      output:
        "No kanban boards yet. Boards are created per project — create a project (or open Kanban and add a board) first.",
    };
  }

  const lines: string[] = [];
  let total = 0;
  for (const board of boards) {
    const project = get(projectsStore).find((p) => p.id === board.projectId);
    const rows: string[] = [];
    for (const t of get(tasksStore)) {
      // Project boards only show their project's tasks (same rule as the UI).
      if (board.projectId && t.projectId !== board.projectId) continue;
      if (status && t.status !== status) continue;
      if (query) {
        const hay = `${t.title}\n${t.description ?? ""}`.toLowerCase();
        if (!hay.includes(query)) continue;
      }
      const date = dateStrFromUID(t.dateUID) || extractDateFromUID(t.dateUID);
      if (dateFrom && (!date || date < dateFrom)) continue;
      if (dateTo && (!date || date > dateTo)) continue;

      const col = kanbanColumnOf(board, t);
      if (columnQ) {
        const colTitle = (col?.title ?? "").toLowerCase();
        const colStatuses = (col?.statuses ?? []).join(",").toLowerCase();
        const matchesCol =
          colTitle.includes(columnQ) ||
          colStatuses.includes(columnQ) ||
          t.status === columnQ ||
          t.kanbanColumnId?.toLowerCase() === columnQ;
        if (!matchesCol) continue;
      }
      // A task parked in a free-form column that is not on this board is not shown.
      if (t.kanbanColumnId && !board.columns.some((c) => c.id === t.kanbanColumnId)) continue;

      rows.push(
        `  [${col?.title ?? t.status}] ${fmtTaskLine(t)}${project ? "" : ` | board=${boardLabel(board)}`}`,
      );
    }
    if (rows.length === 0) continue;
    total += rows.length;
    lines.push(`Board ${boardLabel(board)} — ${rows.length} card(s):`, ...rows);
    if (total >= limit) {
      lines.push(`… truncated at ${limit} cards`);
      break;
    }
  }

  if (total === 0) {
    const filters = [
      query ? `query="${query}"` : null,
      boardQ ? `board="${boardQ}"` : null,
      columnQ ? `column="${columnQ}"` : null,
      status ? `status=${status}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    return {
      output: `No kanban cards match ${filters || "the current filters"}. Try search_kanban without filters or list_tasks for the calendar list.`,
    };
  }

  return {
    output: truncate(
      [`Kanban search (${total} card${total === 1 ? "" : "s"}):`, ...lines].join("\n"),
    ),
  };
}

// ---------------------------------------------------------------------------
// Workout questionnaire → plan tasks
// ---------------------------------------------------------------------------

const WORKOUT_GOALS = ["strength", "muscle", "weightloss", "endurance", "health", "flexibility"] as const;
const WORKOUT_LEVELS = ["beginner", "intermediate", "advanced"] as const;
const WORKOUT_LOCATIONS = ["gym", "home", "outdoors"] as const;
const WORKOUT_GENDERS = ["male", "female"] as const;

function asEnum<T extends string>(v: unknown, allowed: readonly T[]): T | null {
  const s = str(v).toLowerCase();
  return (allowed as readonly string[]).includes(s) ? (s as T) : null;
}

function asDayList(v: unknown): number[] {
  const raw = Array.isArray(v) ? v : [];
  const days = raw
    .map((x) => num(x))
    .filter((n): n is number => n !== null && n >= 0 && n <= 6)
    .map((n) => Math.round(n));
  return [...new Set(days)].sort((a, b) => a - b);
}

/**
 * Collect questionnaire gaps so the chat can interview the user
 * instead of inventing a plan on half-answers.
 */
function workoutQuestionnaireGaps(args: Record<string, unknown>): string[] {
  const gaps: string[] = [];
  if (!asEnum(args.goal, WORKOUT_GOALS)) {
    gaps.push("goal: strength | muscle | weightloss | endurance | health | flexibility");
  }
  if (!asEnum(args.level, WORKOUT_LEVELS)) {
    gaps.push("level: beginner | intermediate | advanced");
  }
  if (!asEnum(args.location, WORKOUT_LOCATIONS)) {
    gaps.push("location: gym | home | outdoors");
  }
  if (asDayList(args.daysOfWeek).length === 0) {
    gaps.push("daysOfWeek: which weekdays to train (0=Sun … 6=Sat), e.g. [1,3,5]");
  }
  const mins = num(args.sessionMinutes);
  if (mins === null || mins < 15 || mins > 240) {
    gaps.push("sessionMinutes: how long is one session (15–240)");
  }
  return gaps;
}

async function createWorkoutPlanTool(args: Record<string, unknown>): Promise<ChatToolResult> {
  const gaps = workoutQuestionnaireGaps(args);
  if (gaps.length > 0) {
    return {
      output: [
        "Workout questionnaire is incomplete. Ask the user these questions (one short turn, user's language), then call create_workout_plan again:",
        ...gaps.map((g) => `- ${g}`),
        "Optional follow-ups if the user wants a better plan: equipment, limitations/injuries, focusAreas, age, weightKg, gender, weeks, startDate, preferred time, project.",
      ].join("\n"),
    };
  }

  const runtime = await loadAiRuntime();
  if (!runtime) return { output: "Error: AI is not enabled in settings" };
  if (runtime.opts.aiWorkoutEnabled === false) {
    return { output: "Error: create_workout_plan is disabled in settings" };
  }

  const goal = asEnum(args.goal, WORKOUT_GOALS) ?? "health";
  const level = asEnum(args.level, WORKOUT_LEVELS) ?? "beginner";
  const location = asEnum(args.location, WORKOUT_LOCATIONS) ?? "home";
  const daysOfWeek = asDayList(args.daysOfWeek);
  const sessionMinutes = Math.max(15, Math.min(240, Math.round(num(args.sessionMinutes) ?? 60)));
  const equipment = str(args.equipment);
  const limitations = str(args.limitations);
  const focusAreas = str(args.focusAreas) || undefined;
  const age = num(args.age);
  const weightKg = num(args.weightKg);
  const gender = asEnum(args.gender, WORKOUT_GENDERS) ?? undefined;
  const weeks = Math.max(1, Math.min(52, Math.round(num(args.weeks) ?? 8)));
  const startDateStr = normalizeAiDate(args.startDate) ?? fmtDate(new Date());
  const start = new Date(`${startDateStr}T00:00:00`);
  if (Number.isNaN(start.getTime())) return { output: `Error: bad startDate "${startDateStr}"` };
  const projectId = resolveProjectId(str(args.project ?? args.projectName));
  const scheduledTime = normalizeAiTime(args.scheduledTime) ?? undefined;
  const lang = str(args.lang).toLowerCase() === "ru" ? "ru" : "en";

  const { generateWorkoutPlan } = await import("../workout/workoutAI");
  const { createWorkoutPlanTasks } = await import("../workout/planBuilder");
  const { defaultWorkoutProfile } = await import("../workout/types");

  const profile = {
    ...defaultWorkoutProfile(),
    goal,
    level,
    location,
    daysOfWeek,
    sessionMinutes,
    equipment,
    limitations,
    focusAreas,
    age,
    weightKg,
    gender,
  };

  let plan: WorkoutPlan;
  try {
    plan = await generateWorkoutPlan({
      conn: runtime.conn,
      model: runtime.reasonModel,
      profile,
      location,
      weeks,
      lang,
    });
  } catch (e) {
    return { output: `Error generating workout plan: ${errMsg(e)}` };
  }
  if (!plan.days?.length) {
    return { output: "Error: model returned an empty workout plan" };
  }

  const created = createWorkoutPlanTasks({
    plan,
    startDate: start,
    projectId,
    scheduledTime,
    estimatedMinutes: sessionMinutes,
    lang,
  });
  const createdSet = new Set(created.parentIds);
  const createdTasks = get(tasksStore).filter((t) => createdSet.has(t.id));
  if (createdTasks.length > 0) {
    revealAiCreatedTasks(createdTasks);
  }

  const dayLines = plan.days.map((d) => {
    const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.dayOfWeek] ?? String(d.dayOfWeek);
    return `- ${dow}: ${d.title} (${d.exercises.length} exercises${d.estimatedMinutes ? `, ~${d.estimatedMinutes}m` : ""})`;
  });

  return {
    output: truncate(
      [
        `Workout plan "${plan.title}" (${weeks} weeks, ${plan.days.length} day(s)/week):`,
        ...dayLines,
        `Created ${created.parentIds.length} recurring series (${created.instanceCount} instances).`,
      ].join("\n"),
    ),
    notice: tRaw("ai.tools.workoutCreated", {
      count: String(created.parentIds.length),
      title: plan.title,
    }),
    undo: () => {
      for (const id of created.parentIds) removeTask(id);
    },
  };
}

// ---------------------------------------------------------------------------
// Web tools
// ---------------------------------------------------------------------------

async function webSearchTool(args: Record<string, unknown>, signal?: AbortSignal): Promise<ChatToolResult> {
  const query = str(args.query);
  if (!query) return { output: "Error: query is required" };
  const maxResults = Math.max(1, Math.min(10, num(args.maxResults) ?? 5));
  try {
    const resp = await searchWeb(query, maxResults, signal);
    if (!resp.ok || resp.results.length === 0) {
      return {
        output: `No web results for "${query}".${resp.error ? ` (${resp.error})` : ""} Answer from general knowledge and say live sources were unavailable.`,
      };
    }
    return {
      output: formatSearchContext(resp.results, query),
      notice: `${tRaw("ai.askQa.webSearch")}: ${resp.results.length}`,
    };
  } catch (e) {
    return { output: `Error searching the web: ${errMsg(e)}` };
  }
}

function fmtPageLinksBlock(links?: ReadonlyArray<{ text: string; url: string }>, limit = 15): string {
  if (!links || links.length === 0) return "";
  const shown = links.slice(0, limit);
  return `\n\n## Links on this page (${links.length})\n${shown
    .map((l, i) => `${i + 1}. ${l.text} — ${l.url}`)
    .join("\n")}${links.length > limit ? `\n…+${links.length - limit} more links` : ""}`;
}

async function fetchPageTool(args: Record<string, unknown>, signal?: AbortSignal): Promise<ChatToolResult> {
  const url = str(args.url);
  if (!url) return { output: "Error: url is required" };
  if (!isFetchablePageUrl(url)) {
    return { output: `Error: unsupported URL "${url}" (only http/https pages, not files)` };
  }
  const maxChars = Math.max(400, Math.min(8000, num(args.maxChars) ?? 2500));
  const section = str(args.section) || undefined;
  const query = str(args.query) || undefined;
  const maxLinksRaw = num(args.maxLinks);
  const maxLinks = maxLinksRaw !== null ? Math.max(0, Math.min(30, Math.round(maxLinksRaw))) : 15;
  try {
    let capturedRaw: { raw: string; pageUrl: string } | null = null;
    const page = await fetchPageText(url, {
      maxChars,
      signal,
      section,
      query,
      maxLinks,
      onRawJson: (raw, pageUrl) => {
        capturedRaw = { raw, pageUrl };
      },
    });
    if (!page.ok) {
      const linksHint =
        page.links && page.links.length > 0 ? fmtPageLinksBlock(page.links, 12) : "";
      return { output: `Error fetching ${url}: ${page.error || "no readable text"}${linksHint}` };
    }
    if (capturedRaw) {
      const ds = extractDatasetFromJson(capturedRaw.raw, capturedRaw.pageUrl);
      if (ds) {
        cacheAnalyzedDataset(url, {
          url,
          title: ds.title || page.title || url,
          items: ds.items,
          isJobDataset: ds.isJobDataset,
          fetchedAt: Date.now(),
        });
      }
    }
    const title = page.title ? ` — ${page.title}` : "";
    const secLabel = section ? ` (§ ${section})` : query ? ` (filter: ${query})` : "";
    const apiBadge = page.viaApi ? " [via SPA API]" : "";
    let shortTarget = url;
    try {
      const u = new URL(url);
      shortTarget = `${u.hostname.replace(/^www\./i, "")}${decodeURIComponent(u.pathname)}`;
    } catch {
      /* keep url */
    }
    const linksBlock = fmtPageLinksBlock(page.links, Math.min(maxLinks || 15, 20));
    return {
      output: truncate(`### ${url}${title}${secLabel}${apiBadge}\n${page.text}${linksBlock}`, MAX_FETCH_OUTPUT),
      summary: `Fetched ${shortTarget}${section ? ` (§ ${section})` : query ? ` (${query})` : ""}`,
      notice: tRaw("ai.tools.pageFetched", { title: page.title || url }),
    };
  } catch (e) {
    return { output: `Error fetching ${url}: ${errMsg(e)}` };
  }
}

async function followLinksTool(args: Record<string, unknown>, signal?: AbortSignal): Promise<ChatToolResult> {
  const url = str(args.url);
  if (!url) return { output: "Error: url is required" };
  if (!isFetchablePageUrl(url)) {
    return { output: `Error: unsupported URL "${url}" (only http/https pages, not files)` };
  }
  const match = str(args.match) || undefined;
  const maxLinks = Math.max(1, Math.min(8, num(args.maxLinks) ?? 4));
  const maxCharsPerPage = Math.max(300, Math.min(3000, num(args.maxCharsPerPage) ?? 1500));
  const sameDomainOnly = args.sameDomainOnly === true;
  const includeIndex = args.includeIndex !== false;
  try {
    const res = await followPageLinks(url, {
      match,
      maxLinks,
      maxCharsPerPage,
      sameDomainOnly,
      signal,
    });
    if (!res.ok) {
      return { output: `Error browsing ${url}: ${res.error || "could not read page"}` };
    }
    let hostLabel = url;
    try {
      const u = new URL(url);
      hostLabel = `${u.hostname.replace(/^www\./i, "")}${decodeURIComponent(u.pathname)}`;
    } catch {
      /* keep url */
    }

    const parts: string[] = [];
    parts.push(`### Starting page: ${res.startUrl}${res.startTitle ? ` — ${res.startTitle}` : ""}`);
    if (res.startText) {
      parts.push(res.startText.slice(0, 2000));
    }

    if (includeIndex && res.discoveredLinks.length > 0) {
      parts.push(
        `## Discovered links (${res.discoveredLinks.length})\n${res.discoveredLinks
          .slice(0, 20)
          .map((l, i) => `${i + 1}. ${l.text} — ${l.url}`)
          .join("\n")}`,
      );
    }

    if (res.followedPages.length === 0) {
      parts.push(
        match
          ? `\nNo links matching "${match}" were found to follow. Adjust the \`match\` keyword or inspect the discovered links above.`
          : "\nNo followable links were discovered on this page.",
      );
    } else {
      const okFollowed = res.followedPages.filter((p) => p.ok);
      parts.push(
        `## Followed pages (${okFollowed.length}/${res.followedPages.length}${match ? `, match="${match}"` : ""})`,
      );
      for (let i = 0; i < res.followedPages.length; i++) {
        const fp = res.followedPages[i];
        const heading = `### [${i + 1}] ${fp.title || fp.anchorText || fp.url} — ${fp.url}`;
        if (fp.ok && fp.text) {
          parts.push(`${heading}\n${fp.text}`);
        } else {
          parts.push(`${heading}\nError: ${fp.error || "could not read page"}`);
        }
      }
    }

    const okCount = res.followedPages.filter((p) => p.ok).length;
    return {
      output: truncate(parts.join("\n\n"), MAX_FETCH_OUTPUT),
      summary: `Followed ${okCount} link${okCount === 1 ? "" : "s"} on ${hostLabel}${match ? ` (${match})` : ""}`,
      notice: tRaw("ai.tools.pageFetched", { title: res.startTitle || url }),
    };
  } catch (e) {
    return { output: `Error following links on ${url}: ${errMsg(e)}` };
  }
}

async function fetchPagesTool(args: Record<string, unknown>, signal?: AbortSignal): Promise<ChatToolResult> {
  const rawUrls = Array.isArray(args.urls)
    ? args.urls.filter((u): u is string => typeof u === "string").map((u) => u.trim()).filter(Boolean)
    : [];
  const urls = [...new Set(rawUrls)].slice(0, 8);
  if (urls.length === 0) return { output: "Error: urls array is required (1–8 http(s) URLs)" };

  const maxCharsPerPage = Math.max(300, Math.min(4000, num(args.maxCharsPerPage) ?? 1400));
  const section = str(args.section) || undefined;
  const perPageTimeout = 10_000;

  const settled = await Promise.all(
    urls.map(async (u, idx) => {
      if (!isFetchablePageUrl(u)) {
        return `${idx + 1}. ${u}\nError: unsupported URL (only public http/https URLs)`;
      }
      try {
        const page = await withTimeout(
          fetchPageText(u, { maxChars: maxCharsPerPage, signal, timeoutMs: perPageTimeout, section }),
          perPageTimeout + 1000,
          signal,
        );
        if (!page.ok) {
          return `${idx + 1}. ${u}\nError: ${page.error || "no readable text"}`;
        }
        const label = page.title ? ` — ${page.title}` : "";
        return `${idx + 1}. ${u}${label}\n${page.text}`;
      } catch (e) {
        if ((e as Error)?.name === "AbortError") throw e;
        return `${idx + 1}. ${u}\nError: ${errMsg(e)}`;
      }
    }),
  );

  const okCount = settled.filter((s) => !s.includes("\nError: ")).length;
  const okLabels: string[] = [];
  for (let i = 0; i < urls.length; i++) {
    if (!settled[i].includes("\nError: ")) {
      try {
        const u = new URL(urls[i]);
        const seg = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "");
        okLabels.push(seg ? `${u.hostname.replace(/^www\./i, "")}/${seg}` : u.hostname.replace(/^www\./i, ""));
      } catch {
        okLabels.push(urls[i]);
      }
    }
  }
  const summaryPreview = okLabels.slice(0, 2).join(", ") + (okLabels.length > 2 ? ` +${okLabels.length - 2}` : "");
  const summary = summaryPreview
    ? `Fetched ${okCount}/${urls.length} pages: ${summaryPreview}`
    : `Fetched 0/${urls.length} pages`;
  return {
    output: truncate(
      `Fetched ${okCount}/${urls.length} pages in parallel${section ? ` (§ ${section})` : ""}:\n\n${settled.join("\n\n")}`,
      MAX_FETCH_OUTPUT,
    ),
    summary,
    notice: tRaw("ai.tools.pageFetched", { title: `${okCount}/${urls.length}` }),
  };
}

/** Infer a MediaWiki base URL from explicit URL/host mentions or common wiki names in the task text. */
export function detectWikiBaseFromText(text: string): string | null {
  const t = (text || "").trim();
  if (!t) return null;
  const urlMatch = /https?:\/\/([a-z0-9.-]+\/(?:[a-z]{2}(?:-[a-z]+)?)?)(?:\/wiki\/|\b)/i.exec(t);
  if (urlMatch?.[1]) return `https://${urlMatch[1].replace(/\/+$/, "")}`;
  if (/terraria\.wiki\.gg/i.test(t)) {
    return /terraria\.wiki\.gg\/(ru)\b/i.test(t) || /(?:вики|wiki)\s*(?:ру|ru)/i.test(t)
      ? "https://terraria.wiki.gg/ru"
      : "https://terraria.wiki.gg/en";
  }
  if (/(?:террари\w*|terraria).*(?:вики\s*(?:ру|ru)|ru[\s-]*вики)/i.test(t)) {
    return "https://terraria.wiki.gg/ru";
  }
  if (/ru\.wikipedia\.org/i.test(t)) return "https://ru.wikipedia.org";
  if (/en\.wikipedia\.org/i.test(t)) return "https://en.wikipedia.org";
  if (/(?:википеди\w*|wikipedia).*(?:ру|ru)/i.test(t)) return "https://ru.wikipedia.org";
  return null;
}

/** Distill gathered web/wiki evidence inside an isolated subagent LLM call (no main chat bloat). */
export async function distillResearchEvidence(opts: {
  task: string;
  items: string[];
  evidence: string;
  maxChars: number;
  signal?: AbortSignal;
  synthesize?: (system: string, user: string, signal?: AbortSignal) => Promise<string>;
}): Promise<string> {
  const evidenceClipped = opts.evidence.slice(0, 18_000);
  if (!evidenceClipped.trim()) {
    return "No sources or wiki entries could be retrieved for this query.";
  }
  let synthesize = opts.synthesize;
  if (!synthesize) {
    const runtime = await loadAiRuntime();
    if (runtime) {
      synthesize = async (system, user, sig) => {
        const { streamAiChat } = await import("./aiProvider");
        return await streamAiChat(
          runtime.conn,
          runtime.reasonModel || runtime.extractModel,
          [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          { signal: sig, think: false, temperature: 0.1, maxTokens: 2048 },
        );
      };
    }
  }

  if (synthesize) {
    try {
      const system =
        "You are a focused web-research subagent. Extract ONLY accurate facts and exact working URLs from the provided sources to answer the task. Keep it concise and structured (bullet list or compact markdown table). Never invent URLs or facts not present in the sources. Reply in the same language as the task.";
      const user = [
        `Task: ${opts.task}`,
        opts.items.length > 0 ? `Target items: ${opts.items.join(", ")}` : "",
        `Sources gathered:\n${evidenceClipped}`,
      ]
        .filter(Boolean)
        .join("\n\n");
      const out = await synthesize(system, user, opts.signal);
      if (out && out.trim()) {
        return truncate(out.trim(), opts.maxChars);
      }
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      // Fall through to raw structured evidence if subagent synthesis fails.
    }
  }

  return truncate(evidenceClipped, opts.maxChars);
}

async function webResearchTool(args: Record<string, unknown>, signal?: AbortSignal): Promise<ChatToolResult> {
  const task = str(args.task);
  if (!task) return { output: "Error: task is required" };
  const items = Array.isArray(args.items)
    ? [...new Set(args.items.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean))].slice(0, 25)
    : [];
  const urls = Array.isArray(args.urls)
    ? [...new Set(args.urls.filter((u): u is string => typeof u === "string").map((u) => u.trim()).filter(Boolean))].slice(0, 8)
    : [];
  const wikiBase = str(args.wikiBase) || detectWikiBaseFromText(task) || "";
  const maxChars = Math.max(500, Math.min(8000, num(args.maxChars) ?? 4000));
  const askedSection = str(args.section) || "";
  const followLinks = args.followLinks === true;
  const linkFilter = str(args.linkFilter) || (followLinks ? items.slice(0, 4).join(" ") : "") || undefined;
  const maxFollowLinks = Math.max(1, Math.min(8, num(args.maxFollowLinks) ?? 4));
  const isCraftQuery = /крафт|рецепт|ingredient|craft|recipe/i.test(task);
  const effectiveSection =
    askedSection ||
    (isCraftQuery ? (/\b(?:en|english)\b/i.test(wikiBase) && !/\/ru\b/i.test(wikiBase) ? "Recipes" : "Рецепты") : undefined);

  const sections: string[] = [];
  const urlsToFetch = new Set<string>(urls.filter(isFetchablePageUrl));
  let sourcesCount = 0;
  let needsPageContent = /крафт|рецепт|как\s+получить|урон|характеристик|описан|ingredient|craft|recipe|stats|details|how\s+to|описан/i.test(
    task,
  );

  // 1. MediaWiki batch title resolution (1 request for up to 25 titles!).
  if (wikiBase && items.length > 0) {
    const resolved = await resolveMediaWikiTitles(wikiBase, items, { signal });
    if (resolved && resolved.length > 0) {
      sourcesCount += 1;
      const lines: string[] = [`## MediaWiki resolution (${wikiBase})`];
      let foundCount = 0;
      for (const r of resolved) {
        if (r.found && r.url) {
          foundCount += 1;
          lines.push(`- ${r.queryTitle} → ${r.canonicalTitle} — ${r.url}`);
          if (urlsToFetch.size < 8) urlsToFetch.add(r.url);
        } else if (r.suggestions?.length) {
          const sug = r.suggestions.map((s) => `${s.title} (${s.url})`).join("; ");
          lines.push(`- ${r.queryTitle} → not found directly; closest: ${sug}`);
        } else {
          lines.push(`- ${r.queryTitle} → not found`);
        }
      }
      sections.push(lines.join("\n"));
      // If the user only asked for URLs, we still fetch a few pages if they want crafting/details.
      if (foundCount > 0 && /ссылк|url|link/i.test(task) && !needsPageContent) {
        needsPageContent = false;
      } else if (foundCount > 0 && !needsPageContent) {
        needsPageContent = /информац|факт|что|где|как|какие|список|крафт|гайд|сравн/i.test(task);
      }
    } else {
      // MediaWiki api.php unavailable/blocked — build candidate wiki URLs + fetch in parallel.
      const cleanBase = wikiBase.replace(/\/+$/, "");
      const candidates = items.slice(0, 8).map((it) => ({
        item: it,
        url: `${cleanBase}/wiki/${encodeURIComponent(it.replace(/ /g, "_"))}`,
      }));
      const lines = [`## Direct wiki lookups (${cleanBase})`];
      await Promise.all(
        candidates.map(async (c) => {
          try {
            const p = await fetchPageText(c.url, {
              maxChars: 1200,
              signal,
              timeoutMs: 8_000,
              section: effectiveSection,
            });
            sourcesCount += 1;
            if (p.ok) {
              lines.push(`- ${c.item} → ${p.title || c.item} (${c.url})\n  ${p.text.slice(0, 450)}`);
            } else {
              lines.push(`- ${c.item} → ${p.error || "failed"}`);
            }
          } catch (e) {
            if ((e as Error)?.name === "AbortError") throw e;
            lines.push(`- ${c.item} → ${errMsg(e)}`);
          }
        }),
      );
      sections.push(lines.join("\n"));
    }
  }

  // 2. Parallel page fetches (for explicit URLs, resolved wiki pages when content is needed, or link-following).
  const shouldFetchPages =
    urlsToFetch.size > 0 && (urls.length > 0 || needsPageContent || followLinks || sections.length === 0);
  if (shouldFetchPages) {
    const targetList = [...urlsToFetch].slice(0, 8);
    const fetched = await Promise.all(
      targetList.map(async (u) => {
        try {
          if (followLinks) {
            const fl = await followPageLinks(u, {
              match: linkFilter,
              maxLinks: maxFollowLinks,
              maxCharsPerPage: 1400,
              signal,
              timeoutMs: 9_000,
            });
            sourcesCount += 1 + fl.followedPages.filter((p) => p.ok).length;
            if (!fl.ok) return `### ${u}\nError: ${fl.error || "failed"}`;
            const subPages = fl.followedPages
              .filter((p) => p.ok && p.text)
              .map((p) => `#### ${p.title || p.anchorText || p.url} (${p.url})\n${p.text}`)
              .join("\n\n");
            return `### ${u}${fl.startTitle ? ` — ${fl.startTitle}` : ""}\n${fl.startText.slice(0, 1800)}${
              subPages ? `\n\n${subPages}` : ""
            }`;
          }
          const p = await fetchPageText(u, {
            maxChars: 1500,
            signal,
            timeoutMs: 9_000,
            section: effectiveSection,
          });
          sourcesCount += 1;
          if (!p.ok) return `### ${u}\nError: ${p.error || "failed"}`;
          return `### ${u}${p.title ? ` — ${p.title}` : ""}\n${p.text}`;
        } catch (e) {
          if ((e as Error)?.name === "AbortError") throw e;
          return `### ${u}\nError: ${errMsg(e)}`;
        }
      }),
    );
    if (fetched.length > 0) {
      sections.push(`## Fetched pages (${fetched.length})\n\n${fetched.join("\n\n")}`);
    }
  }

  // 3. General web search fallback when we have neither wiki resolution nor fetched pages yet.
  if (sections.length === 0) {
    const queries: string[] = [];
    if (items.length > 0) {
      for (let i = 0; i < Math.min(items.length, 6); i += 3) {
        queries.push(items.slice(i, i + 3).join(" "));
      }
    } else {
      queries.push(task.slice(0, 140));
    }
    const searchResults = await Promise.all(
      queries.map(async (q): Promise<{ q: string; hits: WebSearchResult[] }> => {
        try {
          const r = await searchWeb(q, 4, signal);
          return { q, hits: r.ok ? r.results : [] };
        } catch (e) {
          if ((e as Error)?.name === "AbortError") throw e;
          return { q, hits: [] };
        }
      }),
    );
    const uniqueHits = new Map<string, WebSearchResult>();
    for (const sr of searchResults) {
      sourcesCount += sr.hits.length;
      if (sr.hits.length > 0) {
        sections.push(formatSearchContext(sr.hits, sr.q));
        for (const h of sr.hits) {
          if (!uniqueHits.has(h.url) && isFetchablePageUrl(h.url)) uniqueHits.set(h.url, h);
        }
      }
    }
    const topUrls = [...uniqueHits.keys()].slice(0, 4);
    if (topUrls.length > 0 && !signal?.aborted) {
      const fetched = await Promise.all(
        topUrls.map(async (u) => {
          try {
            const p = await fetchPageText(u, { maxChars: 1400, signal, timeoutMs: 8_000 });
            sourcesCount += 1;
            return p.ok ? `### ${u}${p.title ? ` — ${p.title}` : ""}\n${p.text}` : "";
          } catch (e) {
            if ((e as Error)?.name === "AbortError") throw e;
            return "";
          }
        }),
      );
      const okFetched = fetched.filter(Boolean);
      if (okFetched.length > 0) {
        sections.push(`## Top source pages\n\n${okFetched.join("\n\n")}`);
      }
    }
  }

  const evidence = sections.join("\n\n").trim();
  const distilled = await distillResearchEvidence({
    task,
    items,
    evidence,
    maxChars,
    signal,
  });

  const hostLabel = wikiBase
    ? (() => {
        try {
          return new URL(wikiBase.startsWith("http") ? wikiBase : `https://${wikiBase}`).hostname.replace(/^www\./i, "");
        } catch {
          return wikiBase;
        }
      })()
    : "";
  const scopeLabel = items.length > 0 ? `${items.length} items` : hostLabel || task.slice(0, 40);
  const researchSummary = `Web research (${sourcesCount} sources): ${scopeLabel}`;

  return {
    output: distilled,
    summary: researchSummary,
    notice: `${tRaw("ai.askQa.webSearch")}: web_research (${sourcesCount})`,
  };
}

// ---------------------------------------------------------------------------
// Analysis tools (analyze_data & analyze_sources)
// ---------------------------------------------------------------------------

function normalizeAnalyzeAction(raw: unknown): AnalyzeAction {
  const s = str(raw).toLowerCase();
  if (
    s === "filter_and_rank" ||
    s === "compare" ||
    s === "keyword_stats" ||
    s === "distribution" ||
    s === "summarize"
  ) {
    return s;
  }
  if (s === "filter" || s === "rank") return "filter_and_rank";
  if (s === "table") return "compare";
  if (s === "skills" || s === "keywords") return "keyword_stats";
  if (s === "group" || s === "groupby") return "distribution";
  return "summarize";
}

function parseInlineDataset(raw: unknown): { title: string; items: DataRecord[]; isJobDataset: boolean } | null {
  if (typeof raw === "string" && raw.trim()) {
    const fromJson = extractDatasetFromJson(raw);
    if (fromJson) return fromJson;
    // Fallback: newline bullet/CSV-like rows converted into simple { title } records
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*[-*•\d.)]+\s*/, "").trim())
      .filter((l) => l.length >= 2);
    if (lines.length >= 2) {
      return {
        title: "Text list",
        items: lines.map((line) => ({ title: line })),
        isJobDataset: false,
      };
    }
    return null;
  }
  if (Array.isArray(raw)) {
    const objs = raw.filter((x): x is DataRecord => Boolean(x && typeof x === "object" && !Array.isArray(x)));
    if (objs.length > 0) {
      return { title: "Inline dataset", items: objs, isJobDataset: objs.some(isJobRecord) };
    }
    const strs = raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
    if (strs.length > 0) {
      return { title: "Inline list", items: strs.map((s) => ({ title: s.trim() })), isJobDataset: false };
    }
  }
  if (raw && typeof raw === "object") {
    return extractDatasetFromJson(JSON.stringify(raw));
  }
  return null;
}

async function analyzeDataTool(args: Record<string, unknown>, signal?: AbortSignal): Promise<ChatToolResult> {
  const url = str(args.url);
  const action = normalizeAnalyzeAction(args.action);
  const query = str(args.query) || undefined;
  const titleArg = str(args.title) || undefined;
  const workplaceType = str(args.workplaceType) || undefined;
  const employmentType = str(args.employmentType) || undefined;
  const minSalary = num(args.minSalary);
  const recentDays = num(args.recentDays);
  const groupBy = str(args.groupBy) || undefined;
  const fields = Array.isArray(args.fields)
    ? args.fields.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
    : undefined;
  const field = str(args.field) || undefined;
  const minValue = num(args.minValue);
  const maxValue = num(args.maxValue);
  const limit = Math.max(1, Math.min(30, num(args.limit) ?? 10));

  let dataset: { title: string; items: DataRecord[]; isJobDataset: boolean } | null = null;
  const sourceUrl = url || "";

  if (args.data !== undefined && args.data !== null) {
    dataset = parseInlineDataset(args.data);
  } else if (url) {
    const cached = getCachedAnalyzedDataset(url);
    if (cached) {
      dataset = { title: cached.title, items: cached.items, isJobDataset: cached.isJobDataset };
    } else {
      if (!isFetchablePageUrl(url)) {
        return { output: `Error: unsupported URL "${url}" (only public http/https URLs)` };
      }
      let capturedRaw: { raw: string; pageUrl: string } | null = null;
      const page = await fetchPageText(url, {
        maxChars: 2000,
        maxLinks: 0,
        signal,
        timeoutMs: 12_000,
        onRawJson: (raw, pageUrl) => {
          capturedRaw = { raw, pageUrl };
        },
      });
      if (capturedRaw) {
        const ds = extractDatasetFromJson(capturedRaw.raw, capturedRaw.pageUrl);
        if (ds) {
          dataset = ds;
          cacheAnalyzedDataset(url, {
            url,
            title: ds.title || page.title || url,
            items: ds.items,
            isJobDataset: ds.isJobDataset,
            fetchedAt: Date.now(),
          });
        }
      }
      if (!dataset) {
        if (!page.ok) {
          return { output: `Error fetching dataset from ${url}: ${page.error || "could not read page"}` };
        }
        // Plain-text page fallback: split readable lines into analyzable records
        const lines = page.text
          .split(/\r?\n/)
          .map((l) => l.replace(/^#+\s*/, "").replace(/^\s*[-*•]\s*/, "").trim())
          .filter((l) => l.length >= 8);
        if (lines.length === 0) {
          return { output: `No structured dataset or analyzable lines found at ${url}.` };
        }
        dataset = {
          title: page.title || url,
          items: lines.map((line) => ({ title: line })),
          isJobDataset: false,
        };
      }
    }
  }

  if (!dataset || dataset.items.length === 0) {
    return {
      output:
        "Error: pass either `url` (e.g. 'https://jobs.friend.work/skillbox') or `data` (JSON array/object) to analyze.",
    };
  }

  const effectiveTitle = titleArg || dataset.title || sourceUrl || "Dataset";
  const output = dataset.isJobDataset
    ? analyzeJobDataset(dataset.items, {
        title: effectiveTitle,
        pageUrl: sourceUrl,
        action,
        query,
        workplaceType,
        employmentType,
        minSalary: minSalary ?? undefined,
        recentDays: recentDays ?? undefined,
        groupBy,
        limit,
      })
    : analyzeGenericDataset(dataset.items, {
        title: effectiveTitle,
        pageUrl: sourceUrl,
        action,
        query,
        groupBy,
        fields,
        field,
        minValue: minValue ?? undefined,
        maxValue: maxValue ?? undefined,
        limit,
      });

  const count = dataset.items.length;
  const shortName = sourceUrl
    ? (() => {
        try {
          const u = new URL(sourceUrl);
          const seg = decodeURIComponent(u.pathname.replace(/^\/+|\/+$/g, ""));
          return seg ? `${u.hostname.replace(/^www\./i, "")}/${seg}` : u.hostname.replace(/^www\./i, "");
        } catch {
          return effectiveTitle.slice(0, 40);
        }
      })()
    : effectiveTitle.slice(0, 40);

  return {
    output: truncate(output, MAX_FETCH_OUTPUT),
    summary: `Analyzed ${count} ${dataset.isJobDataset ? "vacancies" : "items"} (${action}) · ${shortName}`,
  };
}

function sanitizeReportNotePath(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(/[\\/:*?"<>|#^[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return normalizePath(cleaned || `AI Analysis ${fmtDate(new Date())}`);
}

async function analyzeSourcesTool(
  app: App,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  execOpts?: ChatToolExecOptions,
): Promise<ChatToolResult> {
  const task = str(args.task);
  if (!task) return { output: "Error: task is required" };
  const urls = Array.isArray(args.urls)
    ? [...new Set(args.urls.filter((u): u is string => typeof u === "string").map((u) => u.trim()).filter(Boolean))].slice(0, 8)
    : [];
  const items = Array.isArray(args.items)
    ? [...new Set(args.items.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean))].slice(0, 20)
    : [];
  const wikiBase = str(args.wikiBase) || "";
  const query = str(args.query) || undefined;
  const criteria = Array.isArray(args.criteria)
    ? args.criteria.filter((c): c is string => typeof c === "string" && c.trim().length > 0).map((c) => c.trim())
    : [];
  const saveToNote = str(args.saveToNote) || "";

  // Also pull any explicit http(s) URL mentioned in `task` when `urls` wasn't passed.
  const urlMatchInTask = /https?:\/\/[^\s"'<>()[\]]+/i.exec(task);
  if (urlMatchInTask && urls.length === 0) {
    const cleanUrl = urlMatchInTask[0].replace(/[.,;:!?]+$/, "");
    if (isFetchablePageUrl(cleanUrl)) urls.push(cleanUrl);
  }

  const sources: SourceExcerpt[] = [];
  const datasetSections: string[] = [];
  let totalDatasetItems = 0;

  // 1. Fetch explicit URLs in parallel (handling SPAs & caching full JSON datasets!).
  if (urls.length > 0) {
    const fetched = await Promise.all(
      urls.map(async (u): Promise<{ source?: SourceExcerpt; analysis?: string; count: number }> => {
        if (!isFetchablePageUrl(u)) return { count: 0 };
        try {
          let capturedRaw: { raw: string; pageUrl: string } | null = null;
          const page = await fetchPageText(u, {
            maxChars: 3500,
            query,
            signal,
            timeoutMs: 10_000,
            onRawJson: (raw, pageUrl) => {
              capturedRaw = { raw, pageUrl };
            },
          });
          if (!page.ok) {
            return {
              source: { url: u, title: page.title || u, text: `Error: ${page.error || "failed"}` },
              count: 0,
            };
          }
          let analysis = "";
          let count = 0;
          if (capturedRaw) {
            const ds = extractDatasetFromJson(capturedRaw.raw, capturedRaw.pageUrl);
            if (ds) {
              count = ds.items.length;
              cacheAnalyzedDataset(u, {
                url: u,
                title: ds.title || page.title || u,
                items: ds.items,
                isJobDataset: ds.isJobDataset,
                fetchedAt: Date.now(),
              });
              analysis = ds.isJobDataset
                ? analyzeJobDataset(ds.items, {
                    title: ds.title || page.title || u,
                    pageUrl: u,
                    action: "summarize",
                    query,
                  })
                : analyzeGenericDataset(ds.items, {
                    title: ds.title || page.title || u,
                    pageUrl: u,
                    action: "summarize",
                    query,
                  });
            }
          }
          return {
            source: {
              url: u,
              title: page.title || u,
              text: page.text,
              viaApi: page.viaApi,
              rawJson: capturedRaw?.raw,
            },
            analysis,
            count,
          };
        } catch (e) {
          if ((e as Error)?.name === "AbortError") throw e;
          return { source: { url: u, title: u, text: `Error: ${errMsg(e)}` }, count: 0 };
        }
      }),
    );
    for (const f of fetched) {
      if (f.source) sources.push(f.source);
      if (f.analysis) datasetSections.push(f.analysis);
      totalDatasetItems += f.count;
    }
  }

  // 2. Optional MediaWiki batch items lookup.
  if (wikiBase && items.length > 0) {
    const resolved = await resolveMediaWikiTitles(wikiBase, items, { signal });
    if (resolved) {
      const toRead = resolved
        .filter((r): r is typeof r & { url: string } => r.found && Boolean(r.url))
        .slice(0, 6);
      const wikiPages = await Promise.all(
        toRead.map(async (r) => {
          try {
            const p = await fetchPageText(r.url, { maxChars: 2000, signal, timeoutMs: 8_000 });
            return p.ok
              ? { url: r.url, title: p.title || r.canonicalTitle || r.queryTitle, text: p.text }
              : null;
          } catch {
            return null;
          }
        }),
      );
      for (const wp of wikiPages) {
        if (wp) sources.push(wp);
      }
    }
  }

  // 3. Fallback to live web search when no URLs/items produced sources yet.
  if (sources.length === 0) {
    try {
      const searchQ = query ? `${task} ${query}` : task.slice(0, 140);
      const sr = await searchWeb(searchQ, 5, signal);
      if (sr.ok && sr.results.length > 0) {
        const top = sr.results.filter((r) => isFetchablePageUrl(r.url)).slice(0, 3);
        const pages = await Promise.all(
          top.map(async (hit) => {
            try {
              let capturedRaw: { raw: string; pageUrl: string } | null = null;
              const p = await fetchPageText(hit.url, {
                maxChars: 2200,
                signal,
                timeoutMs: 9_000,
                onRawJson: (raw, pageUrl) => {
                  capturedRaw = { raw, pageUrl };
                },
              });
              if (p.ok) {
                let analysis = "";
                let count = 0;
                if (capturedRaw) {
                  const ds = extractDatasetFromJson(capturedRaw.raw, capturedRaw.pageUrl);
                  if (ds) {
                    count = ds.items.length;
                    cacheAnalyzedDataset(hit.url, {
                      url: hit.url,
                      title: ds.title || p.title || hit.title,
                      items: ds.items,
                      isJobDataset: ds.isJobDataset,
                      fetchedAt: Date.now(),
                    });
                    analysis = ds.isJobDataset
                      ? analyzeJobDataset(ds.items, { title: ds.title || p.title || hit.title, pageUrl: hit.url, action: "summarize", query })
                      : analyzeGenericDataset(ds.items, { title: ds.title || p.title || hit.title, pageUrl: hit.url, action: "summarize", query });
                  }
                }
                totalDatasetItems += count;
                if (analysis) datasetSections.push(analysis);
                return { url: hit.url, title: p.title || hit.title, text: p.text, viaApi: p.viaApi };
              }
            } catch {
              /* keep snippet */
            }
            return { url: hit.url, title: hit.title, text: hit.snippet };
          }),
        );
        sources.push(...pages);
      }
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
    }
  }

  const datasetAnalysis = datasetSections.join("\n\n").trim();
  const discrepancies = detectSourceDiscrepancies(sources);

  // 4. Synthesize structured analytical report via isolated subagent (with deterministic fallback).
  let report = buildDeterministicAnalysisReport({
    task,
    sources,
    datasetAnalysis,
    criteria,
  });

  const runtime = await loadAiRuntime();
  if (runtime && (sources.length > 0 || datasetAnalysis)) {
    try {
      const { streamAiChat } = await import("./aiProvider");
      const system = [
        "You are a senior research and data analyst inside an Obsidian plugin.",
        "Produce a clear, accurate, structured Markdown analytical report in the SAME language as the user's task.",
        "CRITICAL RULES:",
        "- NEVER invent, alter, or round differently any exact numbers, counts, percentages, salaries, dates, or URLs from the provided deterministic data analysis and sources.",
        "- Separate verified facts from analytical conclusions/recommendations.",
        "- Structure the report cleanly using these sections (adapt naturally if fewer apply):",
        "  1. ## Краткий вывод (3–5 concrete bullet takeaways with exact numbers)",
        "  2. ## Ключевые метрики (compact table or exact numbers)",
        "  3. ## Сравнительная таблица (clean GFM Markdown table)",
        "  4. ## Навыки, закономерности и расхождения (patterns, gaps, or discrepancies across sources)",
        "  5. ## Топ рекомендации / релевантные варианты (with exact clickable URLs)",
        "  6. ## Источники (numbered list of real URLs used)",
      ].join("\n");

      const userPayload = [
        `Analytical task: ${task}`,
        query ? `Focus/filter query: ${query}` : "",
        criteria.length > 0 ? `Comparison criteria: ${criteria.join(", ")}` : "",
        datasetAnalysis ? `### EXACT COMPUTED DATASET ANALYTICS (use these numbers verbatim):\n${datasetAnalysis.slice(0, 9000)}` : "",
        discrepancies ? `### CROSS-SOURCE CHECK:\n${discrepancies}` : "",
        sources.length > 0
          ? `### SOURCES (${sources.length}):\n${sources
              .map((s, i) => `[${i + 1}] ${s.title || s.url} (${s.url})${s.viaApi ? " [via API]" : ""}\n${s.text.slice(0, 2400)}`)
              .join("\n\n")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      const synthesized = await streamAiChat(
        runtime.conn,
        runtime.reasonModel || runtime.extractModel,
        [
          { role: "system", content: system },
          { role: "user", content: userPayload },
        ],
        { signal, think: false, temperature: 0.2, maxTokens: 3072 },
      );
      if (synthesized && synthesized.trim().length >= 80) {
        report = synthesized.trim();
      }
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      // Keep deterministic fallback report
    }
  }

  // 5. Optionally persist the analytical report into an Obsidian note.
  let noteNotice = "";
  let noteEdit: NoteEditRecord | undefined;
  let pendingEdit: PendingNoteEdit | undefined;
  let undoFn: (() => void | Promise<void>) | undefined;

  if (saveToNote) {
    const noteBase = sanitizeReportNotePath(saveToNote);
    const targetPath = noteBase.toLowerCase().endsWith(".md") ? noteBase : `${noteBase}.md`;
    const existing =
      (app.vault.getAbstractFileByPath(targetPath) as TFileClass | null) ?? findNote(app, noteBase);
    const bodyContent = `# ${noteBase.replace(/\.md$/i, "")}\n\n_Дата: ${new Date().toISOString().slice(0, 10)}_\n\n${report}\n`;
    const added = bodyContent.split("\n").length;

    if (execOpts?.dryRunNoteEdits) {
      const prev = existing ? await app.vault.read(existing) : undefined;
      const diff = computeLineDiffStats(prev ?? "", bodyContent);
      const integrity = verifyMarkdownNoteIntegrity(bodyContent, prev);
      pendingEdit = {
        path: targetPath,
        action: existing ? "edited" : "created",
        nextContent: bodyContent,
        prevContent: prev,
        added: diff.added,
        removed: diff.removed,
        warnings: integrity.warnings,
        preview: buildChangePreview(prev ?? "", bodyContent),
      };
      execOpts.pendingEditsBuffer?.set(targetPath, pendingEdit);
      noteNotice = `\n\n[PLAN — report queued for note "${targetPath}", not saved yet]`;
    } else {
      try {
        if (existing) {
          const prev = await app.vault.read(existing);
          const sep = prev.endsWith("\n") ? "\n" : "\n\n";
          await app.vault.modify(existing, `${prev}${sep}${bodyContent}`);
          undoFn = async () => {
            await app.vault.modify(existing, prev);
          };
          noteEdit = { path: existing.path, action: "appended", added, removed: 0, warnings: [], undo: undoFn };
          noteNotice = `\n\nSaved analysis report to note: ${existing.path}`;
        } else {
          const folder = targetPath.includes("/") ? targetPath.slice(0, targetPath.lastIndexOf("/")) : "";
          if (folder) await ensureFolder(app, folder);
          const createdFile = await app.vault.create(targetPath, bodyContent);
          undoFn = async () => {
            const live = app.vault.getAbstractFileByPath(createdFile.path);
            if (isMdFile(live)) await app.fileManager.trashFile(live);
          };
          noteEdit = { path: createdFile.path, action: "created", added, removed: 0, warnings: [], undo: undoFn };
          noteNotice = `\n\nCreated analysis report note: ${createdFile.path}`;
        }
      } catch (e) {
        noteNotice = `\n\nNote save error (${targetPath}): ${errMsg(e)}`;
      }
    }
  }

  const summaryParts = [
    `Analyzed ${sources.length} source${sources.length === 1 ? "" : "s"}`,
    totalDatasetItems > 0 ? `${totalDatasetItems} items` : "",
    saveToNote ? `→ ${saveToNote}` : "",
  ].filter(Boolean);

  return {
    output: truncate(`${report}${noteNotice}`, MAX_FETCH_OUTPUT),
    summary: summaryParts.join(" · "),
    notice: saveToNote ? tRaw("ai.tools.noteCreated", { title: saveToNote }) : undefined,
    noteEdit,
    pendingEdit,
    undo: undoFn,
  };
}

// ---------------------------------------------------------------------------
// Notes tools
// ---------------------------------------------------------------------------

async function searchNotesTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const query = str(args.query);
  if (!query) return { output: "Error: query is required" };
  const folder = str(args.folder).replace(/^\/+|\/+$/g, "").toLowerCase();
  const limit = Math.max(1, Math.min(50, num(args.limit) ?? MAX_SEARCH_RESULTS));

  let files = app.vault.getMarkdownFiles();
  if (folder) {
    files = files.filter(
      (f) => f.path.toLowerCase().startsWith(`${folder}/`) || f.path.toLowerCase() === folder,
    );
  }

  const hits = await rankNotes(
    files.map((f) => ({ path: f.path, basename: f.basename, mtime: f.stat?.mtime })),
    (f) => {
      const file = files.find((x) => x.path === f.path);
      return file ? app.vault.cachedRead(file) : Promise.resolve("");
    },
    {
      query,
      limit,
      maxFiles: Math.min(600, Math.max(80, files.length)),
      contextChars: 180,
      contextLines: 1,
    },
  );

  return { output: truncate(formatRankedHits(query, hits, "notes")) };
}

function findNote(app: App, raw: string): TFileClass | null {
  const q = raw.trim().toLowerCase();
  if (!q) return null;
  const files = app.vault.getMarkdownFiles?.() ?? [];
  const norm = normalizePath(raw.trim());
  const byPath = files.find((f) => f.path === norm || f.path.toLowerCase() === q);
  if (byPath) return byPath;
  const exact = files.filter((f) => f.basename.toLowerCase() === q);
  if (exact.length === 1) return exact[0];
  const partial = files.filter((f) => f.basename.toLowerCase().includes(q));
  if (partial.length === 1) return partial[0];
  return null;
}

function extractHeadingRange(
  lines: string[],
  heading: string,
): { start: number; end: number; title: string } | null {
  const target = normalizeHeadingKey(heading);
  if (!target) return null;
  let start = -1;
  let startLevel = 0;
  let title = "";
  for (const pass of ["exact", "fuzzy"] as const) {
    const hits: Array<{ i: number; level: number; title: string }> = [];
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(#{1,6})\s+(.*)$/);
      if (!m) continue;
      const key = normalizeHeadingKey(m[2]);
      const ok =
        pass === "exact" ? key === target : key.includes(target) || target.includes(key);
      if (ok) hits.push({ i, level: m[1].length, title: m[2].trim() });
    }
    if (hits.length === 1) {
      start = hits[0].i;
      startLevel = hits[0].level;
      title = hits[0].title;
      break;
    }
    if (hits.length > 1) {
      // Prefer exact match among multiple fuzzy hits.
      const exact = hits.find((h) => normalizeHeadingKey(h.title) === target);
      if (exact) {
        start = exact.i;
        startLevel = exact.level;
        title = exact.title;
        break;
      }
    }
  }
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s+/);
    if (m && m[1].length <= startLevel) {
      end = i;
      break;
    }
  }
  return { start, end, title };
}

async function readNoteTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const query = str(args.path);
  const file = findNote(app, query);
  if (!file) return { output: `Error: no note matches "${query}"` };
  const maxChars = Math.max(500, Math.min(32000, num(args.maxChars) ?? MAX_NOTE_CHARS));
  const headingQuery = str(args.heading);
  const startLineArg = num(args.startLine);
  const endLineArg = num(args.endLine);
  const offsetArg = num(args.offset);
  try {
    const content = await app.vault.cachedRead(file);
    const lines = content.split(/\r?\n/);
    const totalLines = lines.length;

    if (headingQuery) {
      const range = extractHeadingRange(lines, headingQuery);
      if (!range) {
        const headings = lines
          .map((l) => /^(#{1,6})\s+(.*)$/.exec(l))
          .filter((m): m is RegExpExecArray => Boolean(m))
          .map((m) => m[2].trim())
          .slice(0, 25);
        const hint = headings.length ? ` Available headings: ${headings.join("; ")}` : "";
        return { output: `Error: heading "${headingQuery}" not found in ${file.path}.${hint}` };
      }
      const sectionLines = lines.slice(range.start, range.end);
      const sectionText = sectionLines.join("\n");
      const offset = Math.max(0, Math.min(sectionText.length, offsetArg ?? 0));
      const chunk = sectionText.slice(offset, offset + maxChars);
      const truncated = offset + chunk.length < sectionText.length;
      const header = `### ${file.path} — § ${range.title} (lines ${range.start + 1}–${range.end} of ${totalLines})`;
      const footer = truncated
        ? `\n…[truncated: showing chars ${offset}–${offset + chunk.length} of ${sectionText.length}. Call read_note with path="${file.path}", heading="${range.title}", offset=${offset + chunk.length} to continue.]`
        : "";
      return {
        output: `${header}\n${chunk}${footer}`,
        summary: `Read ${file.basename} § ${range.title} (L${range.start + 1}–${range.end})`,
      };
    }

    if (startLineArg !== null || endLineArg !== null) {
      const start = Math.max(1, Math.min(totalLines, Math.floor(startLineArg ?? 1)));
      const end = Math.max(start, Math.min(totalLines, Math.floor(endLineArg ?? totalLines)));
      const sliceText = lines.slice(start - 1, end).join("\n");
      const chunk = sliceText.slice(0, maxChars);
      const nextLine =
        sliceText.length > maxChars
          ? start + chunk.split("\n").length - 1
          : end + 1;
      const truncatedByChars = sliceText.length > maxChars;
      const moreLines = end < totalLines || truncatedByChars;
      const header = `### ${file.path} (lines ${start}–${end} of ${totalLines}, ${content.length} chars total)`;
      const footer = moreLines
        ? `\n…[truncated: call read_note with path="${file.path}", startLine=${Math.max(start + 1, nextLine)} to continue.]`
        : "";
      return {
        output: `${header}\n${chunk}${footer}`,
        summary: `Read ${file.basename} (L${start}–${end})`,
      };
    }

    const offset = Math.max(0, Math.min(content.length, offsetArg ?? 0));
    const chunk = content.slice(offset, offset + maxChars);
    const truncated = offset + chunk.length < content.length;
    const startLine = offset === 0 ? 1 : content.slice(0, offset).split(/\r?\n/).length;
    const header =
      offset > 0 || truncated
        ? `### ${file.path} (chars ${offset}–${offset + chunk.length} of ${content.length}, starting line ${startLine} of ${totalLines})`
        : `### ${file.path}`;
    const footer = truncated
      ? `\n…[truncated: showing chars ${offset}–${offset + chunk.length} of ${content.length} (lines ${totalLines} total). Call read_note with path="${file.path}", offset=${offset + chunk.length} or startLine=... or heading="..." to read the rest.]`
      : "";
    return {
      output: `${header}\n${chunk}${footer}`,
      summary:
        offset > 0 || truncated
          ? `Read ${file.basename} (from L${startLine})`
          : `Read ${file.basename}`,
    };
  } catch (e) {
    return {
      output: `Error reading ${file.path}: ${errMsg(e)}`,
    };
  }
}

/** Vault folder names can't contain these (plus path separators handled apart). */
function safeNoteTitle(raw: string): string {
  return raw
    .replace(/[\\/:*?"<>|#^[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

/** Create every missing folder segment along `folder` (nested paths supported). */
async function ensureFolder(app: App, folder: string): Promise<void> {
  const parts = folder.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    const norm = normalizePath(current);
    if (!app.vault.getAbstractFileByPath(norm)) {
      try {
        await app.vault.createFolder(norm);
      } catch {
        /* raced into existence — fine */
      }
    }
  }
}

function buildChangePreview(prev: string, next: string): string {
  const beforeLines = prev ? prev.split(/\r?\n/) : [];
  const beforeSet = new Set(beforeLines);
  const afterLines = next ? next.split(/\r?\n/) : [];
  const afterSet = new Set(afterLines);
  const out: string[] = [];
  if (prev) {
    const removed = beforeLines
      .filter((l) => l.trim() && !afterSet.has(l))
      .slice(0, 2)
      .map((l) => `- ${l.trim().slice(0, 100)}`);
    out.push(...removed);
  }
  const maxAdded = prev ? Math.max(2, 4 - out.length) : 4;
  const added = afterLines
    .filter((l) => l.trim() && !beforeSet.has(l))
    .slice(0, maxAdded)
    .map((l) => `+ ${l.trim().slice(0, 100)}`);
  out.push(...added);
  if (out.length > 0) return out.join("\n");
  const firstLine = afterLines.find((l) => l.trim());
  return firstLine ? firstLine.trim().slice(0, 100) : "";
}

function formatDiffAndWarnings(added: number, removed: number, warnings: string[]): string {
  const diffPart = added > 0 || removed > 0 ? ` (+${added} / -${removed} lines)` : "";
  const warnPart =
    warnings.length > 0
      ? `\nIntegrity warnings (${warnings.length}):\n${warnings.map((w) => `- ${w}`).join("\n")}`
      : "\nIntegrity check: OK (markdown links, tables, and code blocks valid).";
  return `${diffPart}.${warnPart}`;
}

async function createNoteTool(
  app: App,
  args: Record<string, unknown>,
  execOpts?: ChatToolExecOptions,
): Promise<ChatToolResult> {
  const titleRaw = str(args.title);
  if (!titleRaw) return { output: "Error: title is required" };
  const title = safeNoteTitle(titleRaw) || "Untitled";
  const folder = str(args.folder).replace(/^\/+|\/+$/g, "");
  const path = normalizePath(folder ? `${folder}/${title}.md` : `${title}.md`);
  if (app.vault.getAbstractFileByPath(path) || execOpts?.pendingEditsBuffer?.has(path)) {
    return { output: `Error: note already exists: ${path}` };
  }
  try {
    const body = str(args.content);
    const nextContent = body ? `${body}\n` : "";
    const diff = computeLineDiffStats("", nextContent);
    const integrity = verifyMarkdownNoteIntegrity(nextContent);
    if (execOpts?.dryRunNoteEdits) {
      const pending: PendingNoteEdit = {
        path,
        action: "created",
        nextContent,
        added: diff.added,
        removed: diff.removed,
        warnings: integrity.warnings,
        preview: buildChangePreview("", nextContent),
      };
      execOpts.pendingEditsBuffer?.set(path, pending);
      return {
        output: `[PLAN — not saved yet] Create note ${path}${formatDiffAndWarnings(diff.added, diff.removed, integrity.warnings)}`,
        pendingEdit: pending,
      };
    }
    if (folder) await ensureFolder(app, folder);
    const file = await app.vault.create(path, nextContent);
    const undoFn = async () => {
      const live = app.vault.getAbstractFileByPath(file.path);
      if (live instanceof TFileClass && app.fileManager?.trashFile) {
        await app.fileManager.trashFile(live);
      } else if (live) {
        await app.vault.modify(file, "");
      }
    };
    return {
      output: `Created note: ${file.path}${formatDiffAndWarnings(diff.added, diff.removed, integrity.warnings)}`,
      notice: tRaw("ai.tools.noteCreated", { title: file.path }),
      undo: undoFn,
      noteEdit: {
        path: file.path,
        action: "created",
        added: diff.added,
        removed: diff.removed,
        warnings: integrity.warnings,
        undo: undoFn,
      },
    };
  } catch (e) {
    return { output: `Error creating ${path}: ${errMsg(e)}` };
  }
}

async function appendNoteTool(
  app: App,
  args: Record<string, unknown>,
  execOpts?: ChatToolExecOptions,
): Promise<ChatToolResult> {
  const query = str(args.path);
  const content = str(args.content);
  if (!content) return { output: "Error: content is required" };
  const buffered = execOpts?.pendingEditsBuffer
    ? [...execOpts.pendingEditsBuffer.values()].find(
        (p) => p.path.toLowerCase() === query.replace(/\.md$/i, "").toLowerCase() || p.path.toLowerCase() === query.toLowerCase(),
      )
    : undefined;
  const file = findNote(app, query);
  if (!file && !buffered) {
    return {
      output: `Error: no note matches "${query}" — create it first with create_note`,
    };
  }
  const targetFile = file;
  const targetPath = targetFile ? targetFile.path : buffered ? buffered.path : "";
  try {
    const prev = buffered ? buffered.nextContent : targetFile ? await app.vault.read(targetFile) : "";
    const sep = prev && !prev.endsWith("\n") ? "\n" : "";
    const next = `${prev}${sep}${content}\n`;
    const origForDiff = buffered ? (buffered.prevContent ?? prev) : prev;
    const diff = computeLineDiffStats(prev, next);
    const totalDiff = computeLineDiffStats(origForDiff, next);
    const integrity = verifyMarkdownNoteIntegrity(next, origForDiff);
    if (execOpts?.dryRunNoteEdits) {
      const pending: PendingNoteEdit = {
        path: targetPath,
        action: buffered?.action === "created" ? "created" : "appended",
        nextContent: next,
        prevContent: buffered ? buffered.prevContent : prev,
        added: totalDiff.added,
        removed: totalDiff.removed,
        warnings: integrity.warnings,
        preview: buildChangePreview(prev, next),
      };
      execOpts.pendingEditsBuffer?.set(targetPath, pending);
      return {
        output: `[PLAN — not saved yet] Append to ${targetPath}${formatDiffAndWarnings(diff.added, diff.removed, integrity.warnings)}`,
        pendingEdit: pending,
      };
    }
    if (!targetFile) return { output: `Error: no note matches "${query}"` };
    await app.vault.modify(targetFile, next);
    const undoFn = async () => {
      await app.vault.modify(targetFile, prev);
    };
    return {
      output: `Appended to note: ${targetFile.path}${formatDiffAndWarnings(diff.added, diff.removed, integrity.warnings)}`,
      notice: tRaw("ai.tools.noteAppended", { title: targetFile.path }),
      undo: undoFn,
      noteEdit: {
        path: targetFile.path,
        action: "appended",
        added: diff.added,
        removed: diff.removed,
        warnings: integrity.warnings,
        undo: undoFn,
      },
    };
  } catch (e) {
    return { output: `Error appending to ${targetPath}: ${errMsg(e)}` };
  }
}

/** Apply a batch of pending Plan → Apply note edits to the vault and return undo + diff records. */
export async function applyPendingNoteEdits(
  app: App,
  pendingEdits: ReadonlyArray<PendingNoteEdit>,
): Promise<{ applied: NoteEditRecord[]; errors: string[]; undo?: () => Promise<void> }> {
  const applied: NoteEditRecord[] = [];
  const errors: string[] = [];
  const undoStack: Array<() => void | Promise<void>> = [];

  for (const edit of pendingEdits) {
    try {
      const existing = app.vault.getAbstractFileByPath(edit.path);
      if (existing) {
        const prev = await app.vault.read(existing as TFileClass);
        if (edit.nextContent !== prev) {
          await app.vault.modify(existing as TFileClass, edit.nextContent);
        }
        const diff = computeLineDiffStats(prev, edit.nextContent);
        const integrity = verifyMarkdownNoteIntegrity(edit.nextContent, prev);
        const undoFn = async () => {
          const live = app.vault.getAbstractFileByPath(edit.path);
          if (live) await app.vault.modify(live as TFileClass, prev);
        };
        undoStack.push(undoFn);
        applied.push({
          path: edit.path,
          action: edit.action,
          added: diff.added,
          removed: diff.removed,
          warnings: integrity.warnings,
          undo: undoFn,
        });
      } else if (edit.action === "created") {
        const slash = edit.path.lastIndexOf("/");
        if (slash > 0) await ensureFolder(app, edit.path.slice(0, slash));
        const created = await app.vault.create(edit.path, edit.nextContent);
        const diff = computeLineDiffStats("", edit.nextContent);
        const integrity = verifyMarkdownNoteIntegrity(edit.nextContent);
        const undoFn = async () => {
          const live = app.vault.getAbstractFileByPath(created.path);
          if (live && app.fileManager?.trashFile) {
            await app.fileManager.trashFile(live as TFileClass);
          }
        };
        undoStack.push(undoFn);
        applied.push({
          path: created.path,
          action: "created",
          added: diff.added,
          removed: diff.removed,
          warnings: integrity.warnings,
          undo: undoFn,
        });
      } else {
        errors.push(`${edit.path}: note no longer exists`);
      }
    } catch (e) {
      errors.push(`${edit.path}: ${errMsg(e)}`);
    }
  }

  const undo =
    undoStack.length > 0
      ? async () => {
          for (const fn of undoStack.reverse()) {
            await fn();
          }
        }
      : undefined;
  return { applied, errors, undo };
}

// ---------------------------------------------------------------------------
// Vault tools (edit / frontmatter / structure)
// ---------------------------------------------------------------------------

interface FrontmatterParts {
  fm: Record<string, unknown>;
  body: string;
  hadFrontmatter: boolean;
}

/** Parse a practical YAML subset used by note frontmatter. */
function parseSimpleYamlValue(raw: string): unknown {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d*\.\d+$/.test(s)) return Number(s);
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    return s.slice(1, -1);
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((part) => parseSimpleYamlValue(part));
  }
  return s;
}

function parseFrontmatterBlock(content: string): FrontmatterParts {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { fm: {}, body: content, hadFrontmatter: false };
  const fm: Record<string, unknown> = {};
  const lines = m[1].split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const kv = line.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (!kv) {
      i++;
      continue;
    }
    const key = kv[1];
    const inline = kv[2].trim();
    if (inline === "" || inline === "|" || inline === ">") {
      // Block list: "key:" followed by "  - item" lines
      const items: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const item = lines[j].match(/^\s+-\s+(.*)$/);
        if (!item) break;
        const parsedVal = parseSimpleYamlValue(item[1]);
        const valStr =
          typeof parsedVal === "string"
            ? parsedVal
            : parsedVal === null || parsedVal === undefined
              ? ""
              : JSON.stringify(parsedVal);
        items.push(valStr);
        j++;
      }
      if (items.length > 0) {
        fm[key] = items;
        i = j;
        continue;
      }
      fm[key] = null;
      i++;
      continue;
    }
    fm[key] = parseSimpleYamlValue(inline);
    i++;
  }
  return { fm, body: content.slice(m[0].length), hadFrontmatter: true };
}

function serializeYamlScalar(v: unknown): string {
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  const s = typeof v === "string" ? v : v === null || v === undefined ? "" : JSON.stringify(v);
  if (s === "" || /[:#{}[\],&*?|<>=!%@`]/.test(s) || /^\s|\s$/.test(s) || s.includes("\n")) {
    return JSON.stringify(s);
  }
  return s;
}

function serializeFrontmatter(fm: Record<string, unknown>): string {
  const keys = Object.keys(fm).filter((k) => fm[k] !== undefined);
  if (keys.length === 0) return "";
  const lines: string[] = ["---"];
  for (const key of keys) {
    const v = fm[key];
    if (v === null) continue;
    if (Array.isArray(v)) {
      if (v.length === 0) {
        lines.push(`${key}: []`);
      } else {
        lines.push(`${key}:`);
        for (const item of v) lines.push(`  - ${serializeYamlScalar(item)}`);
      }
      continue;
    }
    lines.push(`${key}: ${serializeYamlScalar(v)}`);
  }
  lines.push("---");
  return `${lines.join("\n")}\n`;
}

function joinFrontmatterBody(fm: Record<string, unknown>, body: string): string {
  const block = serializeFrontmatter(fm);
  const bodyOut = body.replace(/^\n+/, "");
  return `${block}${block ? "\n" : ""}${bodyOut}`;
}

/** Replace body under `heading` (exclusive) until next heading of same-or-higher level. */
function normalizeHeadingKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Replace the body under a markdown heading (until the next heading of the
 * same-or-higher level). Returns null when the heading is absent — callers
 * may create the section instead of failing.
 */
function replaceHeadingSection(body: string, heading: string, newContent: string): string | null {
  const target = normalizeHeadingKey(heading);
  if (!target) return null;
  const lines = body.split(/\r?\n/);
  let start = -1;
  let startLevel = 0;
  // Pass 1: exact (normalized) title. Pass 2: unique substring —
  // "План по кварталам" matches "📅 План по кварталам (Q1–Q4)".
  for (const pass of ["exact", "fuzzy"] as const) {
    const hits: Array<{ i: number; level: number }> = [];
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(#{1,6})\s+(.*)$/);
      if (!m) continue;
      const key = normalizeHeadingKey(m[2]);
      const ok =
        pass === "exact" ? key === target : key.includes(target) || target.includes(key);
      if (ok) hits.push({ i, level: m[1].length });
    }
    if (hits.length === 1) {
      start = hits[0].i;
      startLevel = hits[0].level;
      break;
    }
  }
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s+/);
    if (m && m[1].length <= startLevel) {
      end = i;
      break;
    }
  }
  const replacement = newContent.replace(/^\n+|\n+$/g, "");
  const next = [...lines.slice(0, start + 1), ...(replacement ? replacement.split(/\r?\n/) : []), ...lines.slice(end)];
  return next.join("\n");
}

/** Append a missing `## heading` section at the end of the body. */
function appendHeadingSection(body: string, heading: string, newContent: string): string {
  const title = heading.trim().replace(/^#+\s*/, "");
  const levelMatch = /^(#{1,6})\s+/.exec(heading.trim());
  const level = levelMatch ? levelMatch[1] : "##";
  const block = `${level} ${title}\n\n${newContent.replace(/^\n+|\n+$/g, "")}`.trimEnd();
  const base = body.replace(/\s+$/, "");
  return base ? `${base}\n\n${block}\n` : `${block}\n`;
}

function findBufferedPendingEdit(
  buffer: Map<string, PendingNoteEdit> | undefined,
  query: string,
): PendingNoteEdit | undefined {
  if (!buffer) return undefined;
  const q = query.trim().toLowerCase();
  const qNoExt = q.replace(/\.md$/i, "");
  return [...buffer.values()].find((p) => {
    const pLow = p.path.toLowerCase();
    return pLow === q || pLow === `${qNoExt}.md` || pLow.replace(/\.md$/i, "") === qNoExt;
  });
}

async function editNoteTool(
  app: App,
  args: Record<string, unknown>,
  execOpts?: ChatToolExecOptions,
): Promise<ChatToolResult> {
  const query = str(args.path);
  const buffered = findBufferedPendingEdit(execOpts?.pendingEditsBuffer, query);
  const file = findNote(app, query);
  if (!file && !buffered) return { output: `Error: no note matches "${query}"` };
  const targetFile = file;
  const targetPath = targetFile ? targetFile.path : buffered ? buffered.path : "";
  const mode = str(args.mode).toLowerCase() || "replace";
  const content = typeof args.content === "string" ? args.content : "";
  if (mode !== "replace" && !content.trim() && mode !== "section") {
    return { output: "Error: content is required" };
  }
  try {
    const prev = buffered ? buffered.nextContent : targetFile ? await app.vault.read(targetFile) : "";
    const origForDiff = buffered ? (buffered.prevContent ?? prev) : prev;
    const parsed = parseFrontmatterBlock(prev);
    let next: string;
    if (mode === "replace") {
      // Keep existing frontmatter unless content itself starts with a frontmatter block.
      const incoming = parseFrontmatterBlock(content);
      next = incoming.hadFrontmatter
        ? content.endsWith("\n")
          ? content
          : `${content}\n`
        : joinFrontmatterBody(parsed.fm, content.endsWith("\n") ? content : `${content}\n`);
    } else if (mode === "append") {
      const sep = parsed.body && !parsed.body.endsWith("\n") ? "\n" : "";
      next = joinFrontmatterBody(parsed.fm, `${parsed.body}${sep}${content}\n`);
    } else if (mode === "prepend") {
      const sep = content && !content.endsWith("\n") ? "\n" : "";
      next = joinFrontmatterBody(parsed.fm, `${content}${sep}${parsed.body}`);
    } else if (mode === "section") {
      const heading = str(args.heading);
      if (!heading) return { output: "Error: heading is required for mode=section" };
      const replaced = replaceHeadingSection(parsed.body, heading, content);
      if (replaced === null) {
        // Heading missing (fresh note / typo) — create the section instead of
        // failing the turn after create_note. Matches headings ignoring emoji.
        next = joinFrontmatterBody(parsed.fm, appendHeadingSection(parsed.body, heading, content));
      } else {
        next = joinFrontmatterBody(parsed.fm, replaced);
      }
    } else {
      return { output: `Error: unknown mode "${mode}"` };
    }
    if (next === prev) {
      return { output: `No changes for ${targetPath} (content already matches).` };
    }
    const diff = computeLineDiffStats(prev, next);
    const totalDiff = computeLineDiffStats(origForDiff, next);
    const integrity = verifyMarkdownNoteIntegrity(next, origForDiff);
    if (execOpts?.dryRunNoteEdits) {
      const pending: PendingNoteEdit = {
        path: targetPath,
        action: buffered?.action === "created" ? "created" : "edited",
        nextContent: next,
        prevContent: buffered ? buffered.prevContent : prev,
        added: totalDiff.added,
        removed: totalDiff.removed,
        warnings: integrity.warnings,
        preview: buildChangePreview(prev, next),
      };
      execOpts.pendingEditsBuffer?.set(targetPath, pending);
      return {
        output: `[PLAN — not saved yet] Edit ${targetPath} (mode=${mode})${formatDiffAndWarnings(diff.added, diff.removed, integrity.warnings)}`,
        pendingEdit: pending,
      };
    }
    if (!targetFile) return { output: `Error: no note matches "${query}"` };
    await app.vault.modify(targetFile, next);
    const undoFn = async () => {
      await app.vault.modify(targetFile, prev);
    };
    return {
      output: `Edited note: ${targetFile.path} (mode=${mode})${formatDiffAndWarnings(diff.added, diff.removed, integrity.warnings)}`,
      notice: tRaw("ai.tools.noteEdited", { title: targetFile.path }),
      undo: undoFn,
      noteEdit: {
        path: targetFile.path,
        action: "edited",
        added: diff.added,
        removed: diff.removed,
        warnings: integrity.warnings,
        undo: undoFn,
      },
    };
  } catch (e) {
    return { output: `Error editing ${targetPath}: ${errMsg(e)}` };
  }
}

async function replaceInNoteTool(
  app: App,
  args: Record<string, unknown>,
  execOpts?: ChatToolExecOptions,
): Promise<ChatToolResult> {
  const query = str(args.path);
  const buffered = findBufferedPendingEdit(execOpts?.pendingEditsBuffer, query);
  const file = findNote(app, query);
  if (!file && !buffered) return { output: `Error: no note matches "${query}"` };
  const targetFile = file;
  const targetPath = targetFile ? targetFile.path : buffered ? buffered.path : "";
  const rawEdits = Array.isArray(args.edits) ? args.edits : [];
  if (rawEdits.length === 0) return { output: "Error: edits array is required" };

  const edits = rawEdits
    .slice(0, 30)
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const e = item as { find?: unknown; replace?: unknown; all?: unknown };
      if (typeof e.find !== "string" || !e.find) return null;
      if (typeof e.replace !== "string") return null;
      return { find: e.find, replace: e.replace, all: e.all === true };
    })
    .filter((e): e is { find: string; replace: string; all: boolean } => e !== null);
  if (edits.length === 0) return { output: "Error: no valid {find, replace} edits provided" };

  try {
    const prev = buffered ? buffered.nextContent : targetFile ? await app.vault.read(targetFile) : "";
    const origForDiff = buffered ? (buffered.prevContent ?? prev) : prev;
    let next = prev;
    let applied = 0;
    const missed: string[] = [];
    for (const edit of edits) {
      if (!next.includes(edit.find)) {
        missed.push(edit.find.slice(0, 60));
        continue;
      }
      if (edit.all) {
        next = next.split(edit.find).join(edit.replace);
      } else {
        next = next.replace(edit.find, () => edit.replace);
      }
      applied += 1;
    }
    if (applied === 0) {
      return {
        output: `No replacements applied in ${targetPath}. Not found (${missed.length}): ${missed.join(" | ")}`,
      };
    }
    const diff = computeLineDiffStats(prev, next);
    const totalDiff = computeLineDiffStats(origForDiff, next);
    const integrity = verifyMarkdownNoteIntegrity(next, origForDiff);
    const missNote =
      missed.length > 0 ? ` Not found (${missed.length}): ${missed.join(" | ")}` : "";
    if (execOpts?.dryRunNoteEdits) {
      const pending: PendingNoteEdit = {
        path: targetPath,
        action: buffered?.action === "created" ? "created" : "edited",
        nextContent: next,
        prevContent: buffered ? buffered.prevContent : prev,
        added: totalDiff.added,
        removed: totalDiff.removed,
        warnings: integrity.warnings,
        preview: buildChangePreview(prev, next),
      };
      execOpts.pendingEditsBuffer?.set(targetPath, pending);
      return {
        output: `[PLAN — not saved yet] Replace in ${targetPath}: ${applied}/${edits.length} replacements.${missNote}${formatDiffAndWarnings(diff.added, diff.removed, integrity.warnings)}`,
        pendingEdit: pending,
      };
    }
    if (!targetFile) return { output: `Error: no note matches "${query}"` };
    if (next !== prev) {
      await app.vault.modify(targetFile, next);
    }
    const undoFn = async () => {
      await app.vault.modify(targetFile, prev);
    };
    return {
      output: `Updated ${targetFile.path}: applied ${applied}/${edits.length} replacements.${missNote}${formatDiffAndWarnings(diff.added, diff.removed, integrity.warnings)}`,
      notice: tRaw("ai.tools.noteEdited", { title: targetFile.path }),
      undo: undoFn,
      noteEdit: {
        path: targetFile.path,
        action: "edited",
        added: diff.added,
        removed: diff.removed,
        warnings: integrity.warnings,
        undo: undoFn,
      },
    };
  } catch (e) {
    return { output: `Error editing ${targetPath}: ${errMsg(e)}` };
  }
}

async function setFrontmatterTool(
  app: App,
  args: Record<string, unknown>,
  execOpts?: ChatToolExecOptions,
): Promise<ChatToolResult> {
  const query = str(args.path);
  const buffered = findBufferedPendingEdit(execOpts?.pendingEditsBuffer, query);
  const file = findNote(app, query);
  if (!file && !buffered) return { output: `Error: no note matches "${query}"` };
  const setRaw = args.set;
  const removeRaw = args.remove;
  const set =
    setRaw && typeof setRaw === "object" && !Array.isArray(setRaw)
      ? (setRaw as Record<string, unknown>)
      : null;
  const remove = Array.isArray(removeRaw)
    ? removeRaw.map((k) => String(k).trim()).filter(Boolean)
    : [];
  try {
    const prev = buffered ? buffered.nextContent : file ? await app.vault.read(file) : "";
    const targetPath = file ? file.path : buffered ? buffered.path : query;
    const parsed = parseFrontmatterBlock(prev);
    if (!set && remove.length === 0) {
      const keys = Object.keys(parsed.fm);
      if (keys.length === 0) return { output: `No frontmatter properties on ${targetPath}.` };
      return {
        output: truncate(
          [`Frontmatter of ${targetPath}:`, ...keys.map((k) => `- ${k}: ${JSON.stringify(parsed.fm[k])}`)].join(
            "\n",
          ),
        ),
      };
    }
    const fm = { ...parsed.fm };
    if (set) {
      for (const [k, v] of Object.entries(set)) {
        if (v === null || v === undefined) delete fm[k];
        else fm[k] = v;
      }
    }
    for (const k of remove) delete fm[k];
    const next = joinFrontmatterBody(fm, parsed.body);
    if (next === prev) {
      return { output: `No frontmatter changes for ${targetPath}.` };
    }
    const origForDiff = buffered ? (buffered.prevContent ?? prev) : prev;
    const totalDiff = computeLineDiffStats(origForDiff, next);
    if (execOpts?.dryRunNoteEdits) {
      const pending: PendingNoteEdit = {
        path: targetPath,
        action: buffered?.action === "created" ? "created" : "edited",
        nextContent: next,
        prevContent: buffered ? buffered.prevContent : prev,
        added: totalDiff.added,
        removed: totalDiff.removed,
        warnings: verifyMarkdownNoteIntegrity(next, origForDiff).warnings,
        preview: buildChangePreview(prev, next),
      };
      execOpts.pendingEditsBuffer?.set(targetPath, pending);
      return {
        output: `[PLAN — not saved yet] Update frontmatter on ${targetPath}. Keys: ${Object.keys(fm).join(", ") || "(none)"}`,
        pendingEdit: pending,
      };
    }
    if (!file) return { output: `Error: no note matches "${query}"` };
    await app.vault.modify(file, next);
    return {
      output: `Updated frontmatter on ${file.path}. Keys: ${Object.keys(fm).join(", ") || "(none)"}`,
      notice: tRaw("ai.tools.frontmatterUpdated", { title: file.path }),
      undo: async () => {
        await app.vault.modify(file, prev);
      },
    };
  } catch (e) {
    return { output: `Error updating frontmatter on ${file ? file.path : query}: ${errMsg(e)}` };
  }
}

async function deleteNoteTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const query = str(args.path);
  const file = findNote(app, query);
  if (!file) return { output: `Error: no note matches "${query}"` };
  if (args.confirm !== true) {
    return {
      output:
        'Error: deletion requires confirm:true from an explicit user request. Use edit_note mode=replace to clear content instead.',
    };
  }
  try {
    const prev = await app.vault.read(file);
    const path = file.path;
    await app.fileManager.trashFile(file);
    return {
      output: `Deleted note: ${path}`,
      notice: tRaw("ai.tools.noteDeleted", { title: path }),
      undo: async () => {
        if (app.vault.getAbstractFileByPath(path)) return;
        await app.vault.create(path, prev);
      },
    };
  } catch (e) {
    return { output: `Error deleting ${file.path}: ${errMsg(e)}` };
  }
}

async function renameMoveNoteTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const query = str(args.path);
  const file = findNote(app, query);
  if (!file) return { output: `Error: no note matches "${query}"` };
  const rawNew = str(args.newPath);
  if (!rawNew) return { output: "Error: newPath is required" };
  let newPath = normalizePath(rawNew.replace(/^\/+/, ""));
  if (!newPath.toLowerCase().endsWith(".md")) newPath = `${newPath}.md`;
  if (newPath === file.path) {
    return { output: `Note is already at ${file.path}.` };
  }
  if (app.vault.getAbstractFileByPath(newPath)) {
    return { output: `Error: target already exists: ${newPath}` };
  }
  try {
    const oldPath = file.path;
    await app.fileManager.renameFile(file, newPath);
    return {
      output: `Moved note: ${oldPath} → ${newPath}`,
      notice: tRaw("ai.tools.noteRenamed", { title: newPath }),
      undo: async () => {
        const live = app.vault.getAbstractFileByPath(newPath);
        if (live) await app.fileManager.renameFile(live, oldPath);
      },
    };
  } catch (e) {
    return { output: `Error renaming ${file.path}: ${errMsg(e)}` };
  }
}

function listFolderTool(app: App, args: Record<string, unknown>): ChatToolResult {
  const folder = str(args.folder).replace(/^\/+|\/+$/g, "");
  const depth = Math.max(1, Math.min(5, num(args.depth) ?? 2));
  const prefix = folder ? `${folder.toLowerCase()}/` : "";
  const files = app.vault.getMarkdownFiles().filter((f) => {
    const p = f.path.toLowerCase();
    if (!folder) return true;
    return p.startsWith(prefix);
  });
  const rootLabel = folder || "(vault root)";
  if (files.length === 0) {
    return { output: `No markdown notes under "${rootLabel}".` };
  }
  // Folder labels: parent path of each file under the requested folder.
  const folders = new Set<string>();
  for (const f of files) {
    const parts = f.path.split("/").slice(0, -1);
    for (let d = 1; d <= parts.length; d++) {
      const dir = parts.slice(0, d).join("/");
      if (!folder) {
        folders.add(dir);
      } else if (dir.toLowerCase().startsWith(folder.toLowerCase()) || dir.toLowerCase() === folder.toLowerCase()) {
        folders.add(dir);
      }
    }
  }
  const lines: string[] = [`Folder tree: ${rootLabel} (depth=${depth})`];
  type Node = { name: string; children: Map<string, Node>; files: string[] };
  const root: Node = { name: rootLabel, children: new Map(), files: [] };
  const ensure = (dirPath: string): Node => {
    const relParts = folder
      ? dirPath.slice(folder.length).replace(/^\//, "").split("/").filter(Boolean)
      : dirPath.split("/").filter(Boolean);
    let cur = root;
    for (const part of relParts) {
      let next = cur.children.get(part);
      if (!next) {
        next = { name: part, children: new Map(), files: [] };
        cur.children.set(part, next);
      }
      cur = next;
    }
    return cur;
  };
  for (const dir of folders) {
    ensure(dir);
  }
  for (const f of files) {
    const dirPath = f.path.split("/").slice(0, -1).join("/");
    ensure(dirPath).files.push(f.basename);
  }
  const render = (node: Node, indent: number, curDepth: number) => {
    const pad = "  ".repeat(indent);
    if (node !== root) lines.push(`${pad}${node.name}/`);
    if (curDepth >= depth) {
      const total = node.files.length + node.children.size;
      if (total > 0) lines.push(`${pad}  … ${total} item(s) deeper`);
      return;
    }
    for (const child of [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      render(child, indent + 1, curDepth + 1);
    }
    for (const name of node.files.sort((a, b) => a.localeCompare(b))) {
      lines.push(`${pad}  ${name}.md`);
    }
  };
  render(root, 0, 0);
  const extra = files.length > 80 ? `\n(${files.length} notes total, tree truncated for display)` : "";
  return { output: truncate(lines.join("\n") + extra) };
}

async function listTagsTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const query = str(args.query).toLowerCase().replace(/^#/, "");
  const limit = Math.max(1, Math.min(100, num(args.limit) ?? 40));
  const counts = new Map<string, number>();
  const files = app.vault.getMarkdownFiles();
  for (const f of files) {
    try {
      const text = await app.vault.cachedRead(f);
      const parsed = parseFrontmatterBlock(text);
      const fmTags = parsed.fm.tags ?? parsed.fm.tag;
      const fromFm: string[] = [];
      if (typeof fmTags === "string") fromFm.push(...fmTags.split(/[,\s]+/));
      else if (Array.isArray(fmTags)) fromFm.push(...fmTags.map((t) => String(t)));
      for (const raw of fromFm) {
        const tag = raw.replace(/^#/, "").trim();
        if (tag) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
      const body = parsed.body;
      const inline = body.match(/#([A-Za-z0-9_/-]+)/g) ?? [];
      for (const raw of inline) {
        const tag = raw.slice(1);
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    } catch {
      /* skip unreadable */
    }
  }
  let rows = [...counts.entries()].map(([tag, n]) => ({ tag, n }));
  if (query) rows = rows.filter((r) => r.tag.toLowerCase().includes(query));
  rows.sort((a, b) => b.n - a.n || a.tag.localeCompare(b.tag));
  const shown = rows.slice(0, limit);
  if (shown.length === 0) {
    return { output: query ? `No tags match "#${query}".` : "No tags found in the vault." };
  }
  return {
    output: truncate(
      [`Tags (${rows.length}${query ? ` matching "${query}"` : ""}):`, ...shown.map((r) => `- #${r.tag} (${r.n})`)].join(
        "\n",
      ),
    ),
  };
}

// ---------------------------------------------------------------------------
// Workspace + daily note tools
// ---------------------------------------------------------------------------

function isMdFile(f: unknown): f is TFileClass {
  return (
    !!f &&
    typeof f === "object" &&
    typeof (f as { path?: unknown }).path === "string" &&
    ((f as { extension?: unknown }).extension === "md" ||
      (f as { path?: string }).path?.toLowerCase().endsWith(".md"))
  );
}

function activeMarkdownFile(app: App): TFileClass | null {
  try {
    const viewFile = app.workspace.getActiveViewOfType(MarkdownView)?.file ?? null;
    if (isMdFile(viewFile)) return viewFile;
    const getActive = (app.workspace as { getActiveFile?: () => TFileClass | null }).getActiveFile;
    if (typeof getActive === "function") {
      const f: unknown = getActive.call(app.workspace);
      if (isMdFile(f)) return f;
    }
  } catch {
    /* workspace not ready */
  }
  return null;
}

async function getActiveNoteTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const file = activeMarkdownFile(app);
  if (!file) {
    return { output: "No active markdown note in the workspace." };
  }
  const previewChars = Math.max(0, Math.min(16000, num(args.previewChars) ?? 4000));
  let body = "";
  let totalChars = 0;
  try {
    const full = await app.vault.cachedRead(file);
    totalChars = full.length;
    body = full.slice(0, previewChars);
  } catch {
    body = "(unreadable)";
  }
  const tail =
    totalChars > previewChars
      ? `\n…[truncated: showing ${previewChars} of ${totalChars} chars. Use read_note with path="${file.path}" to read the rest.]`
      : "";
  return {
    output: truncate(`Active note: ${file.path}\n### ${file.path}\n${body}${tail}`),
  };
}

async function openNoteTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const query = str(args.path);
  const file = findNote(app, query);
  if (!file) return { output: `Error: no note matches "${query}"` };
  try {
    const leaf = app.workspace.getLeaf(args.newTab === true ? "tab" : false);
    await leaf.openFile(file);
    return {
      output: `Opened note: ${file.path}${args.newTab === true ? " (new tab)" : ""}`,
      notice: tRaw("ai.tools.noteOpened", { title: file.path }),
    };
  } catch (e) {
    return { output: `Error opening ${file.path}: ${errMsg(e)}` };
  }
}

/** Format an ISO date (YYYY-MM-DD) with a moment-like pattern (YYYY MM DD HH mm ss). */
function formatIsoDate(dateStr: string, format: string): string {
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  const pad = (n: number) => String(n).padStart(2, "0");
  return format
    .replace(/YYYY/g, String(d.getFullYear()))
    .replace(/MM/g, pad(d.getMonth() + 1))
    .replace(/DD/g, pad(d.getDate()))
    .replace(/HH/g, pad(d.getHours()))
    .replace(/mm/g, pad(d.getMinutes()))
    .replace(/ss/g, pad(d.getSeconds()));
}

/** Expected path for a daily note, preferring Daily Notes / Periodic Notes settings. */
async function dailyNotePath(dateStr: string): Promise<string> {
  const hasHost =
    typeof window !== "undefined" &&
    !!(window as { app?: { internalPlugins?: unknown } }).app?.internalPlugins;
  if (!hasHost) return normalizePath(`${dateStr}.md`);
  try {
    const dni = await import("obsidian-daily-notes-interface");
    const settings = dni.getDailyNoteSettings?.() ?? {};
    const folder = (settings.folder ?? "").replace(/^\/+|\/+$/g, "");
    const format = settings.format || "YYYY-MM-DD";
    const name = formatIsoDate(dateStr, format);
    return normalizePath(folder ? `${folder}/${name}.md` : `${name}.md`);
  } catch {
    return normalizePath(`${dateStr}.md`);
  }
}

async function dailyNoteTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const dateStr = normalizeAiDate(args.date) ?? fmtDate(new Date());
  const action = str(args.action).toLowerCase() || "resolve";
  const path = await dailyNotePath(dateStr);
  const file =
    (app.vault.getAbstractFileByPath(path) as TFileClass | null) ??
    findNote(app, path) ??
    findNote(app, dateStr);

  if (action === "create") {
    if (file) {
      return { output: `Daily note already exists: ${file.path}` };
    }
    try {
      const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      if (folder) await ensureFolder(app, folder);
      const created = await app.vault.create(path, `# ${dateStr}\n`);
      return {
        output: `Created daily note: ${created.path}`,
        notice: tRaw("ai.tools.noteCreated", { title: created.path }),
        undo: async () => {
          const live = app.vault.getAbstractFileByPath(created.path);
          if (isMdFile(live)) await app.fileManager.trashFile(live);
        },
      };
    } catch (e) {
      return { output: `Error creating daily note ${path}: ${errMsg(e)}` };
    }
  }

  if (!file) {
    return {
      output: `No daily note for ${dateStr} (expected ${path}). Use action=create to make it.`,
    };
  }

  if (action === "open") {
    try {
      const leaf = app.workspace.getLeaf(false);
      await leaf.openFile(file);
      return {
        output: `Opened daily note: ${file.path}`,
        notice: tRaw("ai.tools.noteOpened", { title: file.path }),
      };
    } catch (e) {
      return { output: `Error opening ${file.path}: ${errMsg(e)}` };
    }
  }

  if (action === "append") {
    const content = str(args.content);
    if (!content) return { output: "Error: content is required for action=append" };
    try {
      const prev = await app.vault.read(file);
      const sep = prev && !prev.endsWith("\n") ? "\n" : "";
      await app.vault.modify(file, `${prev}${sep}${content}\n`);
      return {
        output: `Appended to daily note: ${file.path}`,
        notice: tRaw("ai.tools.noteAppended", { title: file.path }),
        undo: async () => {
          await app.vault.modify(file, prev);
        },
      };
    } catch (e) {
      return { output: `Error appending to ${file.path}: ${errMsg(e)}` };
    }
  }

  // resolve
  const preview = (await app.vault.cachedRead(file)).slice(0, 400);
  return {
    output: truncate(`Daily note ${dateStr}: ${file.path}\n${preview}`),
  };
}

// ---------------------------------------------------------------------------
// Search & structure tools
// ---------------------------------------------------------------------------

function extractHeadings(content: string): Array<{ level: number; title: string; line: number }> {
  const out: Array<{ level: number; title: string; line: number }> = [];
  const lines = content.split(/\r?\n/);
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const fence = lines[i].match(/^\s*(```|~~~)/);
    if (fence) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = lines[i].match(/^(#{1,6})\s+(.*)$/);
    if (m) out.push({ level: m[1].length, title: m[2].trim(), line: i + 1 });
  }
  return out;
}

async function getOutlineTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const query = str(args.path);
  const file = findNote(app, query);
  if (!file) return { output: `Error: no note matches "${query}"` };
  const max = Math.max(1, Math.min(200, num(args.maxHeadings) ?? 80));
  try {
    const content = await app.vault.cachedRead(file);
    const headings = extractHeadings(content).slice(0, max);
    if (headings.length === 0) {
      return { output: `No markdown headings in ${file.path}.` };
    }
    return {
      output: truncate(
        [
          `Outline of ${file.path} (${headings.length} headings):`,
          ...headings.map((h) => `${"  ".repeat(h.level - 1)}${"#".repeat(h.level)} ${h.title}  (line ${h.line})`),
        ].join("\n"),
      ),
    };
  } catch (e) {
    return { output: `Error reading ${file.path}: ${errMsg(e)}` };
  }
}

function parseWikiAndMdLinks(content: string): Array<{ target: string; display?: string }> {
  const out: Array<{ target: string; display?: string }> = [];
  const wiki = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = wiki.exec(content))) {
    out.push({ target: m[1].trim(), display: m[2]?.trim() });
  }
  const md = /\[[^\]]*\]\(([^)]+)\)/g;
  while ((m = md.exec(content))) {
    const target = m[1].trim();
    if (/^(https?:|mailto:|#)/i.test(target)) continue;
    out.push({ target: target.replace(/\.md$/i, ""), display: undefined });
  }
  return out;
}

function noteMatchesLinkTarget(file: TFileClass, target: string): boolean {
  const t = target.replace(/\.md$/i, "").toLowerCase();
  const base = file.basename.toLowerCase();
  const pathNoExt = file.path.replace(/\.md$/i, "").toLowerCase();
  return base === t || pathNoExt === t || pathNoExt.endsWith(`/${t}`);
}

async function getLinksTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const query = str(args.path);
  const file = findNote(app, query);
  if (!file) return { output: `Error: no note matches "${query}"` };
  const direction = str(args.direction).toLowerCase() || "both";
  const lines: string[] = [`Links for ${file.path}:`];

  if (direction === "outgoing" || direction === "both") {
    try {
      const content = await app.vault.cachedRead(file);
      const links = parseWikiAndMdLinks(content);
      lines.push(
        `Outgoing (${links.length}):`,
        ...(links.length
          ? links.map((l) => `- [[${l.target}]]${l.display ? ` (${l.display})` : ""}`)
          : ["- (none)"]),
      );
    } catch (e) {
      lines.push(`Outgoing: error ${errMsg(e)}`);
    }
  }

  if (direction === "incoming" || direction === "both") {
    const incoming: string[] = [];
    const candidates = app.vault.getMarkdownFiles();
    for (const other of candidates) {
      if (other.path === file.path) continue;
      try {
        const text = await app.vault.cachedRead(other);
        const links = parseWikiAndMdLinks(text);
        if (links.some((l) => noteMatchesLinkTarget(file, l.target))) {
          incoming.push(other.path);
          if (incoming.length >= 50) break;
        }
      } catch {
        /* skip */
      }
    }
    lines.push(
      `Incoming (${incoming.length}):`,
      ...(incoming.length ? incoming.map((p) => `- ${p}`) : ["- (none)"]),
    );
  }

  return { output: truncate(lines.join("\n")) };
}

async function searchContentTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const queryRaw = str(args.query);
  if (!queryRaw) return { output: "Error: query is required" };
  const useRegex = args.regex === true;
  let re: RegExp | undefined;
  if (useRegex) {
    try {
      re = new RegExp(queryRaw, "i");
    } catch (e) {
      return { output: `Error: invalid regex — ${errMsg(e)}` };
    }
  }
  const folder = str(args.folder).replace(/^\/+|\/+$/g, "").toLowerCase();
  const limit = Math.max(1, Math.min(50, num(args.limit) ?? 15));
  const contextChars = Math.max(40, Math.min(400, num(args.contextChars) ?? 160));
  const headingFilter = str(args.heading).toLowerCase();

  const files = app.vault.getMarkdownFiles().filter((f) => {
    if (!folder) return true;
    return f.path.toLowerCase().startsWith(`${folder}/`) || f.path.toLowerCase() === folder;
  });

  const hits = await rankPassages(
    files.map((f) => ({ path: f.path, basename: f.basename, mtime: f.stat?.mtime })),
    (f) => {
      const file = files.find((x) => x.path === f.path);
      return file ? app.vault.cachedRead(file) : Promise.resolve("");
    },
    {
      query: queryRaw,
      regex: re,
      headingFilter: headingFilter || undefined,
      limit,
      maxFiles: Math.min(800, Math.max(80, files.length)),
      contextChars,
      contextLines: 1,
    },
  );

  if (hits.length === 0) {
    return {
      output: `No content matches for "${queryRaw}"${headingFilter ? ` under headings like "${headingFilter}"` : ""}.`,
    };
  }

  return {
    output: truncate(formatPassageHits(queryRaw, hits)),
  };
}

async function vaultStatsTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const folder = str(args.folder).replace(/^\/+|\/+$/g, "").toLowerCase();
  const recentN = Math.max(0, Math.min(30, num(args.recent) ?? 8));
  const files = app.vault.getMarkdownFiles().filter((f) => {
    if (!folder) return true;
    return f.path.toLowerCase().startsWith(`${folder}/`) || f.path.toLowerCase() === folder;
  });
  const folders = new Set<string>();
  let words = 0;
  let chars = 0;
  const tagCounts = new Map<string, number>();
  for (const f of files) {
    const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
    if (dir) folders.add(dir);
    try {
      const text = await app.vault.cachedRead(f);
      chars += text.length;
      words += text.split(/\s+/).filter(Boolean).length;
      const parsed = parseFrontmatterBlock(text);
      const fmTags = parsed.fm.tags ?? parsed.fm.tag;
      const fromFm: string[] = [];
      if (typeof fmTags === "string") fromFm.push(...fmTags.split(/[,\s]+/));
      else if (Array.isArray(fmTags)) fromFm.push(...fmTags.map((t) => String(t)));
      for (const raw of fromFm) {
        const tag = raw.replace(/^#/, "").trim();
        if (tag) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }
      for (const m of parsed.body.match(/#([A-Za-z0-9_/-]+)/g) ?? []) {
        const tag = m.slice(1);
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }
    } catch {
      /* skip */
    }
  }
  const recent = files
    .slice()
    .sort((a, b) => b.stat.mtime - a.stat.mtime)
    .slice(0, recentN);
  const topTags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
  return {
    output: truncate(
      [
        `Vault stats${folder ? ` (${folder})` : ""}:`,
        `- notes: ${files.length}`,
        `- folders: ${folders.size}`,
        `- words: ${words}`,
        `- chars: ${chars}`,
        `- unique tags: ${tagCounts.size}`,
        topTags.length ? `- top tags: ${topTags.map(([t, n]) => `#${t}(${n})`).join(", ")}` : `- top tags: (none)`,
        recent.length ? `Recently modified:` : null,
        ...recent.map((f) => `- ${f.path}`),
      ]
        .filter((l): l is string => l !== null)
        .join("\n"),
    ),
  };
}

// ---------------------------------------------------------------------------
// Task depth tools (checklist / timer / custom events)
// ---------------------------------------------------------------------------

function completeTaskTool(args: Record<string, unknown>): ChatToolResult {
  const query = str(args.taskId);
  const task = findTask(query);
  if (!task) return { output: taskNotFound(query) };
  if (task.status === "done") {
    return { output: `Task already done: ${fmtTaskLine(task)}` };
  }
  const before = task.status;
  updateTaskStatus(task.id, "done", { autoStartTimer: false });
  const after = get(tasksStore).find((t) => t.id === task.id) ?? task;
  return {
    output: `Completed task: ${fmtTaskLine(after)}`,
    notice: tRaw("ai.tools.taskUpdated", { title: after.title }),
    undo: () => {
      updateTaskStatus(task.id, before, { autoStartTimer: false });
    },
  };
}

function fmtChecklistItem(c: IChecklistItem): string {
  return `- id=${c.id} | ${c.checked ? "[x]" : "[ ]"} ${c.title}`;
}

function manageChecklistTool(args: Record<string, unknown>): ChatToolResult {
  const query = str(args.taskId);
  const task = findTask(query);
  if (!task) return { output: taskNotFound(query) };
  const action = str(args.action).toLowerCase() || "list";

  if (action === "list") {
    const items = get(checklistsStore).filter((c) => c.taskId === task.id);
    if (items.length === 0) {
      return { output: `No checklist items on "${task.title}".` };
    }
    return {
      output: truncate(
        [`Checklist for "${task.title}" (${items.length}):`, ...items.map(fmtChecklistItem)].join("\n"),
      ),
    };
  }

  if (action === "add") {
    const title = str(args.title);
    if (!title) return { output: "Error: title is required for action=add" };
    const item = addChecklistItem(task.id, title);
    return {
      output: `Added checklist item: ${fmtChecklistItem(item)}`,
      notice: tRaw("ai.tools.subtasksAdded", { count: "1" }),
      undo: () => removeChecklistItem(item.id),
    };
  }

  if (action === "toggle") {
    const itemId = str(args.itemId);
    const title = str(args.title);
    const items = get(checklistsStore).filter((c) => c.taskId === task.id);
    const item =
      items.find((c) => c.id === itemId) ||
      (title ? items.find((c) => c.title.toLowerCase() === title.toLowerCase()) : null);
    if (!item) {
      return { output: `Error: no checklist item matches "${itemId || title}" on "${task.title}"` };
    }
    const wasChecked = item.checked;
    toggleChecklistItem(item.id);
    return {
      output: `Toggled checklist item: ${item.title} → ${wasChecked ? "open" : "done"}`,
      undo: () => toggleChecklistItem(item.id),
    };
  }

  if (action === "remove") {
    const itemId = str(args.itemId);
    const title = str(args.title);
    const items = get(checklistsStore).filter((c) => c.taskId === task.id);
    const item =
      items.find((c) => c.id === itemId) ||
      (title ? items.find((c) => c.title.toLowerCase() === title.toLowerCase()) : null);
    if (!item) {
      return { output: `Error: no checklist item matches "${itemId || title}" on "${task.title}"` };
    }
    removeChecklistItem(item.id);
    return {
      output: `Removed checklist item: ${item.title}`,
      undo: () => {
        addChecklistItem(task.id, item.title);
      },
    };
  }

  if (action === "clear") {
    const items = get(checklistsStore).filter((c) => c.taskId === task.id);
    if (items.length === 0) return { output: `No checklist items on "${task.title}".` };
    for (const c of items) removeChecklistItem(c.id);
    return {
      output: `Cleared ${items.length} checklist item(s) on "${task.title}"`,
      undo: () => {
        for (const c of items) addChecklistItem(task.id, c.title);
      },
    };
  }

  return { output: `Error: unknown checklist action "${action}"` };
}

async function persistCustomEvents(app: App, events: ICustomEvent[]): Promise<void> {
  customEventsStore.set(events);
  try {
    const { saveModuleData } = await import("../io/vaultStorage");
    await saveModuleData(app, "events", { events, version: 1 });
  } catch {
    /* persistence unavailable (tests / locked vault) — store still updated */
  }
}

function fmtEventLine(ev: ICustomEvent): string {
  const time = ev.allDay
    ? "all-day"
    : `${ev.startTime || "?"}${ev.endTime ? `-${ev.endTime}` : ""}`;
  const span =
    ev.allDay && ev.endDate && ev.endDate > ev.startDate
      ? `${ev.startDate}..${ev.endDate}`
      : ev.startDate;
  return `- id=${ev.id} | ${span} ${time} | ${ev.title}${ev.location ? ` @ ${ev.location}` : ""}`;
}

async function manageEventsTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const action = str(args.action).toLowerCase();
  const events = [...get(customEventsStore)];

  if (action === "list") {
    const from = normalizeAiDate(args.dateFrom);
    const to = normalizeAiDate(args.dateTo);
    let list = events;
    if (from || to) {
      list = list.filter((ev) => {
        const end = ev.endDate && ev.endDate > ev.startDate ? ev.endDate : ev.startDate;
        if (from && end < from) return false;
        if (to && ev.startDate > to) return false;
        return true;
      });
    }
    list.sort((a, b) => a.startDate.localeCompare(b.startDate) || a.title.localeCompare(b.title));
    if (list.length === 0) return { output: "No events in range." };
    return {
      output: truncate([`Events (${list.length}):`, ...list.map(fmtEventLine)].join("\n")),
    };
  }

  if (action === "create") {
    const title = str(args.title);
    const startDate = normalizeAiDate(args.startDate);
    if (!title) return { output: "Error: title is required" };
    if (!startDate) return { output: "Error: startDate (YYYY-MM-DD) is required" };
    const startTime = normalizeAiTime(args.startTime);
    const endTime = normalizeAiTime(args.endTime);
    const allDay = args.allDay === true || (!startTime && args.allDay !== false);
    if (!allDay && startTime && endTime && endTime <= startTime) {
      return { output: "Error: endTime must be after startTime" };
    }
    const ev: ICustomEvent = {
      id: newCustomEventId(),
      title,
      startDate,
      allDay,
      description: str(args.description) || undefined,
      location: str(args.location) || undefined,
      color: str(args.color) || undefined,
    };
    if (allDay) {
      const endDate = normalizeAiDate(args.endDate);
      if (endDate && endDate > startDate) ev.endDate = endDate;
    } else {
      if (startTime) ev.startTime = startTime;
      if (endTime) ev.endTime = endTime;
    }
    await persistCustomEvents(app, [ev, ...events]);
    return {
      output: `Created event: ${fmtEventLine(ev)}`,
      notice: tRaw("ai.tools.eventCreated", { title: ev.title }),
      undo: async () => {
        await persistCustomEvents(app, events);
      },
    };
  }

  if (action === "update") {
    const id = str(args.id);
    const idx = events.findIndex((e) => e.id === id);
    if (idx < 0) return { output: `Error: no event with id "${id}". Use manage_events action=list.` };
    const prev = events[idx];
    const next: ICustomEvent = { ...prev };
    const title = str(args.title);
    if (title) next.title = title;
    const startDate = normalizeAiDate(args.startDate);
    if (startDate) next.startDate = startDate;
    if (args.allDay !== undefined) next.allDay = args.allDay === true;
    if (args.description !== undefined) next.description = str(args.description) || undefined;
    if (args.location !== undefined) next.location = str(args.location) || undefined;
    if (args.color !== undefined) next.color = str(args.color) || undefined;
    if (next.allDay) {
      const endDate = normalizeAiDate(args.endDate);
      if (endDate && endDate > next.startDate) next.endDate = endDate;
      else if (args.endDate === null || args.endDate === "") delete next.endDate;
      delete next.startTime;
      delete next.endTime;
    } else {
      if (args.startTime !== undefined) next.startTime = normalizeAiTime(args.startTime) ?? undefined;
      if (args.endTime !== undefined) next.endTime = normalizeAiTime(args.endTime) ?? undefined;
      delete next.endDate;
    }
    events[idx] = next;
    await persistCustomEvents(app, events);
    return {
      output: `Updated event: ${fmtEventLine(next)}`,
      notice: tRaw("ai.tools.eventUpdated", { title: next.title }),
      undo: async () => {
        await persistCustomEvents(app, [...events.slice(0, idx), prev, ...events.slice(idx + 1)]);
      },
    };
  }

  if (action === "delete") {
    const id = str(args.id);
    const idx = events.findIndex((e) => e.id === id);
    if (idx < 0) return { output: `Error: no event with id "${id}". Use manage_events action=list.` };
    if (args.confirm !== true) {
      return { output: "Error: deletion requires confirm:true from an explicit user request." };
    }
    const removed = events[idx];
    const next = events.filter((_, i) => i !== idx);
    await persistCustomEvents(app, next);
    return {
      output: `Deleted event: ${fmtEventLine(removed)}`,
      notice: tRaw("ai.tools.eventDeleted", { title: removed.title }),
      undo: async () => {
        await persistCustomEvents(app, events);
      },
    };
  }

  return { output: `Error: unknown event action "${action}"` };
}

function logTimeTool(args: Record<string, unknown>): ChatToolResult {
  const action = str(args.action).toLowerCase();

  if (action === "list") {
    const limit = Math.max(1, Math.min(100, num(args.limit) ?? 20));
    const logs = [...get(timeLogsStore)].slice(0, limit);
    if (logs.length === 0) return { output: "No time logs yet." };
    return {
      output: truncate(
        [
          `Time logs (${logs.length} of ${get(timeLogsStore).length}):`,
          ...logs.map(
            (l) =>
              `- ${l.date} | ${formatDuration(l.duration)} | ${l.taskTitle || l.taskId} (id=${l.taskId})`,
          ),
        ].join("\n"),
      ),
    };
  }

  const query = str(args.taskId);
  const task = findTask(query);
  if (!task) return { output: taskNotFound(query) };

  if (action === "start") {
    startTimer(task.id);
    return {
      output: `Started timer for "${task.title}"`,
      notice: tRaw("ai.tools.timerStarted", { title: task.title }),
      undo: () => {
        stopTimer(task.id);
      },
    };
  }

  if (action === "stop") {
    const log = stopTimer(task.id);
    if (!log) return { output: `No running timer for "${task.title}".` };
    log.taskTitle = task.title;
    const updated = addTimeLog(log, get(timeLogsStore));
    timeLogsStore.set(updated);
    return {
      output: `Stopped timer for "${task.title}": ${formatDuration(log.duration)}`,
      notice: tRaw("ai.tools.timerStopped", { title: task.title }),
      undo: () => {
        timeLogsStore.set(get(timeLogsStore).filter((l) => l.id !== log.id));
      },
    };
  }

  if (action === "add") {
    const minutes = num(args.minutes);
    if (minutes === null || minutes <= 0) {
      return { output: "Error: minutes must be a positive number" };
    }
    const date = normalizeAiDate(args.date) ?? fmtDate(new Date());
    const duration = Math.round(minutes * 60_000);
    const now = Date.now();
    const log: TimeLog = {
      id: `${now}-${Math.random().toString(36).slice(2)}`,
      taskId: task.id,
      taskTitle: task.title,
      startTime: now - duration,
      endTime: now,
      duration,
      date,
    };
    const updated = addTimeLog(log, get(timeLogsStore));
    timeLogsStore.set(updated);
    return {
      output: `Logged ${minutes} min on "${task.title}" (${date})`,
      notice: tRaw("ai.tools.timeLogged", { title: task.title, minutes: String(minutes) }),
      undo: () => {
        timeLogsStore.set(get(timeLogsStore).filter((l) => l.id !== log.id));
      },
    };
  }

  return { output: `Error: unknown time action "${action}"` };
}

// ---------------------------------------------------------------------------
// AI-backed tools (extract / subtasks / summary) — desktop AI gate applies
// ---------------------------------------------------------------------------

interface ToolAiOpts {
  ollamaEnabled?: boolean;
  aiExtractEnabled?: boolean;
  aiSubtasksEnabled?: boolean;
  aiSummaryEnabled?: boolean;
  aiWorkoutEnabled?: boolean;
  aiProvider?: "ollama" | "lmstudio" | "openai";
  ollamaUrl?: string;
  ollamaApiKey?: string;
  lmstudioUrl?: string;
  lmstudioApiKey?: string;
  openaiUrl?: string;
  openaiApiKey?: string;
  ollamaModel?: string;
  ollamaModelExtract?: string;
  lmstudioModel?: string;
  lmstudioModelExtract?: string;
  openaiModel?: string;
  openaiModelExtract?: string;
  ollamaModelMode?: "single" | "dual";
  aiSummaryPrompt?: string;
  aiSummaryStyle?: string;
  aiSummaryStyleCustom?: string;
}

async function loadAiRuntime(): Promise<{
  conn: ReturnType<typeof import("./aiProvider").resolveAiConnection>;
  extractModel: string;
  reasonModel: string;
  opts: ToolAiOpts;
} | null> {
  const { settings } = await import("../ui/stores");
  const opts = get(settings) as ToolAiOpts;
  if (!opts.ollamaEnabled) return null;
  const { resolveAiConnection } = await import("./aiProvider");
  const { resolveModel } = await import("./OllamaService");
  return {
    conn: resolveAiConnection(opts),
    extractModel: resolveModel("extract", opts),
    reasonModel: resolveModel("reason", opts),
    opts,
  };
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  d.setDate(d.getDate() + days);
  return fmtDate(d);
}

async function extractTasksTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const query = str(args.path);
  const file = findNote(app, query);
  if (!file) return { output: `Error: no note matches "${query}"` };

  const runtime = await loadAiRuntime();
  if (!runtime) return { output: "Error: AI is not enabled in settings" };
  if (runtime.opts.aiExtractEnabled === false) {
    return { output: "Error: extract_tasks is disabled in settings" };
  }

  let content = "";
  try {
    content = await app.vault.cachedRead(file);
  } catch (e) {
    return { output: `Error reading ${file.path}: ${errMsg(e)}` };
  }
  if (!content.trim()) return { output: `Error: note is empty: ${file.path}` };

  const { extractTasksFromNoteStream, computeEndTime } = await import("./OllamaService");
  const startDate = parseFlexibleAiDate(args.startDate) ?? fmtDate(new Date());
  const projectId = resolveProjectId(str(args.project ?? args.projectName));
  const create = args.create !== false;

  const all = get(tasksStore);
  const loads: DayLoad[] = [];
  for (let i = 0; i < 14; i++) {
    const date = addDays(startDate, i);
    loads.push({
      date,
      busy: busyFromTasks(all.filter((t) => dateStrFromUID(t.dateUID) === date)),
    });
  }

  let extracted: Awaited<ReturnType<typeof extractTasksFromNoteStream>>;
  try {
    extracted = await extractTasksFromNoteStream(runtime.conn, runtime.extractModel, content, 0, {
      scheduleContext: buildLoadSummary(loads),
      think: false,
    });
  } catch (e) {
    return { output: `Error extracting tasks: ${errMsg(e)}` };
  }

  const picked = extracted.tasks.filter((t) => t.selected !== false).slice(0, MAX_EXTRACT_CREATE);
  if (picked.length === 0) {
    return { output: `No tasks found in ${file.path}.` };
  }

  const createdIds: string[] = [];
  const createdTasks: ITask[] = [];
  const lines: string[] = [];
  if (create) {
    for (const t of picked) {
      const date = t.date ?? addDays(startDate, Math.max(0, t.dayIndex || 0));
      const scheduledTime = t.scheduledTime;
      const endTime =
        t.endTime ||
        (scheduledTime && t.estimatedMinutes
          ? computeEndTime(scheduledTime, t.estimatedMinutes)
          : undefined);
      const created = addTask({
        title: t.title,
        description: t.description,
        completed: false,
        status: "todo",
        dateUID: `day-${date}`,
        projectId,
        priority: t.priority,
        sortOrder: 0,
        estimatedTime: t.estimatedMinutes,
        scheduledTime,
        endTime,
        boundNotePath: file.path,
      });
      createdIds.push(created.id);
      createdTasks.push(created);
      for (const sub of t.subtasks.slice(0, MAX_SUBTASKS)) {
        addChecklistItem(created.id, sub.title);
      }
      lines.push(fmtTaskLine(created));
    }
    revealAiCreatedTasks(createdTasks);
    return {
      output: truncate(
        [`Extracted ${picked.length} tasks from ${file.path}:`, ...lines].join("\n"),
      ),
      summary: `Extracted ${picked.length} task${picked.length === 1 ? "" : "s"} from ${file.basename}`,
      notice: tRaw("ai.tools.tasksExtracted", { count: String(createdIds.length) }),
      undo: () => {
        for (const id of createdIds) removeTask(id);
      },
    };
  }

  return {
    output: truncate(
      [
        `Would extract ${picked.length} tasks from ${file.path} (create=false):`,
        ...picked.map(
          (t) =>
            `- ${t.title} | dayIndex=${t.dayIndex}${t.date ? ` date=${t.date}` : ""} | prio=${t.priority}${t.estimatedMinutes ? ` | ~${t.estimatedMinutes}m` : ""}`,
        ),
      ].join("\n"),
    ),
  };
}

async function generateSubtasksTool(args: Record<string, unknown>): Promise<ChatToolResult> {
  const query = str(args.taskId);
  const task = findTask(query);
  if (!task) return { output: taskNotFound(query) };

  const runtime = await loadAiRuntime();
  if (!runtime) return { output: "Error: AI is not enabled in settings" };
  if (runtime.opts.aiSubtasksEnabled === false) {
    return { output: "Error: generate_subtasks is disabled in settings" };
  }

  const { generateSubtasks } = await import("./OllamaService");
  const projectName = projectNameOf(task.projectId);
  let titles: string[];
  try {
    titles = await generateSubtasks(
      runtime.conn,
      runtime.extractModel,
      task.title,
      task.description || null,
      projectName,
      { think: false },
    );
  } catch (e) {
    return { output: `Error generating subtasks: ${errMsg(e)}` };
  }
  titles = titles.slice(0, MAX_SUBTASKS);
  if (titles.length === 0) return { output: `No subtasks generated for "${task.title}".` };

  const itemIds: string[] = [];
  for (const title of titles) {
    itemIds.push(addChecklistItem(task.id, title).id);
  }
  return {
    output: [
      `Added ${titles.length} subtasks to "${task.title}":`,
      ...titles.map((t) => `- ${t}`),
    ].join("\n"),
    notice: tRaw("ai.tools.subtasksAdded", { count: String(titles.length) }),
    undo: () => {
      for (const id of itemIds) removeChecklistItem(id);
    },
  };
}

async function summarizeNotesTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const path = str(args.path);
  const folder = str(args.folder).replace(/^\/+|\/+$/g, "");
  if (!path && !folder) {
    return { output: "Error: pass path or folder" };
  }

  const runtime = await loadAiRuntime();
  if (!runtime) return { output: "Error: AI is not enabled in settings" };
  if (runtime.opts.aiSummaryEnabled === false) {
    return { output: "Error: summarize_notes is disabled in settings" };
  }

  let files: TFileClass[] = [];
  if (path) {
    const file = findNote(app, path);
    if (!file) return { output: `Error: no note matches "${path}"` };
    files = [file];
  } else {
    const prefix = `${folder.toLowerCase()}/`;
    files = app.vault
      .getMarkdownFiles()
      .filter((f) => f.path.toLowerCase().startsWith(prefix) || f.path.toLowerCase() === folder.toLowerCase())
      .filter((f) => !/^summary[-_ ]/i.test(f.basename))
      .slice(0, 20);
  }
  if (files.length === 0) return { output: `No notes found for "${path || folder}".` };

  const parts: string[] = [];
  let total = 0;
  for (const file of files) {
    try {
      const content = (await app.vault.cachedRead(file)).slice(0, 4000);
      const block = `\n\`\`\`note:${file.path}\n${content}\n\`\`\`\n`;
      if (total + block.length > 16000) break;
      parts.push(block);
      total += block.length;
    } catch {
      /* skip unreadable */
    }
  }

  const { buildSummarySystem, normalizeSummaryStyle } = await import("./summaryStyle");
  const { streamAiChat } = await import("./aiProvider");
  const style = normalizeSummaryStyle(args.style);
  const system = buildSummarySystem({
    style,
    extraPrompt: runtime.opts.aiSummaryPrompt,
    customStyle: runtime.opts.aiSummaryStyleCustom,
  });

  try {
    const result = await streamAiChat(runtime.conn, runtime.reasonModel, [
      { role: "system", content: system },
      {
        role: "user",
        content:
          `Summarize ${files.length} note(s) as one document. Sources:\n` +
          files.map((f, i) => `${i + 1}. ${f.path}`).join("\n") +
          "\n\n" +
          parts.join("\n"),
      },
    ], { temperature: 0.3, think: false });
    return { output: truncate(result.trim() || "Empty summary.") };
  } catch (e) {
    return { output: `Error summarizing notes: ${errMsg(e)}` };
  }
}

/** Execute one tool call. Never throws — errors go back to the model as text. */
export async function executeChatTool(
  app: App,
  call: AiToolCall,
  signal?: AbortSignal,
  execOpts?: ChatToolExecOptions,
): Promise<ChatToolResult> {
  const args = call.args ?? {};
  try {
    switch (call.name) {
      case "create_task":
        return createTaskTool(args);
      case "list_tasks":
        return listTasksTool(args);
      case "update_task":
        return updateTaskTool(args);
      case "delete_task":
        return deleteTaskTool(args);
      case "list_projects":
        return listProjectsTool(args);
      case "get_day_load":
        return getDayLoadTool(args);
      case "search_kanban":
        return searchKanbanTool(args);
      case "create_workout_plan":
        return await createWorkoutPlanTool(args);
      case "extract_tasks":
        return await extractTasksTool(app, args);
      case "generate_subtasks":
        return await generateSubtasksTool(args);
      case "summarize_notes":
        return await summarizeNotesTool(app, args);
      case "search_notes":
        return await searchNotesTool(app, args);
      case "read_note":
        return await readNoteTool(app, args);
      case "create_note":
        return await createNoteTool(app, args, execOpts);
      case "append_note":
        return await appendNoteTool(app, args, execOpts);
      case "edit_note":
        return await editNoteTool(app, args, execOpts);
      case "replace_in_note":
        return await replaceInNoteTool(app, args, execOpts);
      case "set_frontmatter":
        return await setFrontmatterTool(app, args, execOpts);
      case "delete_note":
        return await deleteNoteTool(app, args);
      case "rename_move_note":
        return await renameMoveNoteTool(app, args);
      case "list_folder":
        return listFolderTool(app, args);
      case "list_tags":
        return await listTagsTool(app, args);
      case "get_active_note":
        return await getActiveNoteTool(app, args);
      case "open_note":
        return await openNoteTool(app, args);
      case "daily_note":
        return await dailyNoteTool(app, args);
      case "get_outline":
        return await getOutlineTool(app, args);
      case "get_links":
        return await getLinksTool(app, args);
      case "search_content":
        return await searchContentTool(app, args);
      case "vault_stats":
        return await vaultStatsTool(app, args);
      case "complete_task":
        return completeTaskTool(args);
      case "manage_checklist":
        return manageChecklistTool(args);
      case "manage_events":
        return await manageEventsTool(app, args);
      case "log_time":
        return logTimeTool(args);
      case "web_search":
        return await webSearchTool(args);
      case "fetch_page":
        return await fetchPageTool(args, signal);
      case "fetch_pages":
        return await fetchPagesTool(args, signal);
      case "follow_links":
        return await followLinksTool(args, signal);
      case "web_research":
        return await webResearchTool(args, signal);
      case "analyze_data":
        return await analyzeDataTool(args, signal);
      case "analyze_sources":
        return await analyzeSourcesTool(app, args, signal, execOpts);
      case "update_plan": {
        const steps = normalizePlanSteps(args.steps);
        return {
          output: `Plan updated (${steps.length} step${steps.length === 1 ? "" : "s"}).`,
        };
      }
      default:
        return { output: `Error: unknown tool "${call.name}"` };
    }
  } catch (e) {
    return { output: `Error running ${call.name}: ${errMsg(e)}` };
  }
}
