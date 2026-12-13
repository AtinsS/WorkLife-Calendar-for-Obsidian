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
import { normalizeAiDate, normalizeAiMinutes, normalizeAiTime } from "./aiQuickAdd";
import { searchWeb, formatSearchContext } from "./webSearch";
import { fetchPageText, isFetchablePageUrl } from "./pageFetch";
import { formatRankedHits, rankNotes, rankPassages, formatPassageHits } from "./vaultSearch";

const MAX_TOOL_OUTPUT = 6000;
const MAX_NOTE_CHARS = 4000;
const MAX_SEARCH_RESULTS = 10;
const MAX_EXTRACT_CREATE = 20;
const MAX_SUBTASKS = 12;

/** Result fed back to the model; `notice` is the short localized toast for the user. */
export interface ChatToolResult {
  output: string;
  notice?: string;
  /** Inverse of a write tool — chat Undo reverts the whole last tool batch. */
  undo?: () => void | Promise<void>;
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

function resolveProjectId(name: string): string | null {
  const q = name.trim().toLowerCase();
  if (!q) return null;
  return get(projectsStore).find((p) => p.name.toLowerCase() === q)?.id ?? null;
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
export const CHAT_TOOLS: AiToolDefinition[] = [
  {
    name: "create_task",
    description:
      "Create a task in the user's task tracker / calendar. Call when the user asks to add, schedule or plan something. Today is injected in the system prompt; use YYYY-MM-DD for the date field.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short task title" },
        date: {
          type: "string",
          description: "Due date YYYY-MM-DD. Omit for today.",
        },
        scheduledTime: { type: "string", description: "Start time HH:MM (24h), optional" },
        endTime: { type: "string", description: "End time HH:MM (24h), optional" },
        estimatedMinutes: { type: "number", description: "Estimated duration in minutes, optional" },
        priority: { type: "string", enum: ["low", "medium", "high"], description: "Default medium" },
        description: { type: "string", description: "Longer task description, optional" },
        project: { type: "string", description: "Existing project name, optional" },
      },
      required: ["title"],
    },
  },
  {
    name: "list_tasks",
    description:
      "List tasks from the task tracker. Use before scheduling to see what is already planned, or when the user asks what is on a day. Returns one line per task with its id.",
    parameters: {
      type: "object",
      properties: {
        dateFrom: { type: "string", description: "YYYY-MM-DD inclusive, optional" },
        dateTo: { type: "string", description: "YYYY-MM-DD inclusive, optional" },
        status: {
          type: "string",
          enum: ["todo", "progress", "done", "paused", "failed"],
          description: "Filter by status, optional",
        },
        project: { type: "string", description: "Filter by project name, optional" },
        query: { type: "string", description: "Case-insensitive title substring, optional" },
        limit: { type: "number", description: "Max rows, default 30" },
      },
      required: [],
    },
  },
  {
    name: "update_task",
    description:
      "Update an existing task: move its date, change time, status, priority, title, project or description. taskId accepts the exact id from list_tasks, or a unique title. Prefer this over creating a duplicate task.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task id or unique title" },
        title: { type: "string", description: "New title" },
        status: {
          type: "string",
          enum: ["todo", "progress", "done", "paused", "failed"],
          description: "New status",
        },
        date: {
          type: "string",
          description: 'New date YYYY-MM-DD. Pass "" or "none" (or null) to clear the date.',
        },
        scheduledTime: {
          type: "string",
          description: 'New start time HH:MM. Pass "" or "none" to clear the time.',
        },
        endTime: {
          type: "string",
          description: 'New end time HH:MM. Pass "" or "none" to clear.',
        },
        priority: { type: "string", enum: ["low", "medium", "high"] },
        estimatedMinutes: {
          type: "number",
          description: 'New estimate in minutes. Pass "" or "none" to clear.',
        },
        description: { type: "string", description: "New description" },
        project: { type: "string", description: "Existing project name, or empty string to clear" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "delete_task",
    description:
      "Permanently delete a task. DESTRUCTIVE — call only when the user explicitly asked to delete, and pass confirm:true. Do not use for completing a task (use update_task status=done).",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task id or unique title" },
        confirm: {
          type: "boolean",
          description: "Must be true. The call fails when the user did not confirm deletion.",
        },
      },
      required: ["taskId", "confirm"],
    },
  },
  {
    name: "list_projects",
    description:
      "List task-tracker projects (id, name, folder). Use before create_task/update_task when the user mentions a project, so you pass an existing name.",
    parameters: {
      type: "object",
      properties: {
        includeArchived: { type: "boolean", description: "Include archived projects, default false" },
      },
      required: [],
    },
  },
  {
    name: "get_day_load",
    description:
      "Show calendar load for a date range: busy blocks and booked hours per day. Use before scheduling so you do not double-book. Prefer this over guessing free time.",
    parameters: {
      type: "object",
      properties: {
        dateFrom: { type: "string", description: "YYYY-MM-DD inclusive" },
        dateTo: { type: "string", description: "YYYY-MM-DD inclusive. Omit to match dateFrom." },
      },
      required: ["dateFrom"],
    },
  },
  {
    name: "search_kanban",
    description:
      "Search tasks on kanban boards by text, board, column, status or date. Shows which board/column each task is on. Use when the user asks about the board, a column (todo/done/…), or to find a card. Omit query to list matching cards; omit board to search every project board.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Case-insensitive title/description substring. Omit to list without text filter.",
        },
        board: {
          type: "string",
          description: "Board name, project name or board id. Omit for all project boards.",
        },
        column: {
          type: "string",
          description: "Column title (e.g. 'In progress', 'Done') or status name",
        },
        status: {
          type: "string",
          enum: ["todo", "progress", "done", "paused", "failed"],
          description: "Filter by task status, optional",
        },
        dateFrom: { type: "string", description: "YYYY-MM-DD inclusive, optional" },
        dateTo: { type: "string", description: "YYYY-MM-DD inclusive, optional" },
        limit: { type: "number", description: "Max rows, default 40" },
      },
      required: [],
    },
  },
  {
    name: "create_workout_plan",
    description:
      "Run the workout questionnaire and materialize a training plan as recurring calendar tasks. INTERVIEW the user first for any missing answers (goal, level, location, training weekdays, session minutes, equipment, limitations). Call only when the questionnaire is complete (or the user says to use defaults). Creates one weekly task series per training day with exercises as a checklist.",
    parameters: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          enum: ["strength", "muscle", "weightloss", "endurance", "health", "flexibility"],
          description: "Primary goal",
        },
        level: {
          type: "string",
          enum: ["beginner", "intermediate", "advanced"],
          description: "Training experience",
        },
        location: {
          type: "string",
          enum: ["gym", "home", "outdoors"],
          description: "Where the user trains",
        },
        daysOfWeek: {
          type: "array",
          items: { type: "number" },
          description: "Training weekdays 0=Sun .. 6=Sat, e.g. [1,3,5]",
        },
        sessionMinutes: { type: "number", description: "Session length in minutes, e.g. 60" },
        equipment: {
          type: "string",
          description: "Available equipment (free text). Empty/none = bodyweight only.",
        },
        limitations: {
          type: "string",
          description: "Injuries / contraindications. Empty if none.",
        },
        focusAreas: { type: "string", description: "Optional focus (glutes, back…)", },
        age: { type: "number", description: "Optional age" },
        weightKg: { type: "number", description: "Optional bodyweight in kg" },
        gender: { type: "string", enum: ["male", "female"], description: "Optional" },
        weeks: { type: "number", description: "Plan length in weeks, default 8" },
        startDate: { type: "string", description: "Plan start YYYY-MM-DD, default today" },
        project: { type: "string", description: "Existing project name, optional" },
        scheduledTime: { type: "string", description: "Preferred session start HH:MM, optional" },
        lang: { type: "string", enum: ["ru", "en"], description: "Exercise titles language, default en" },
      },
      required: ["goal", "level", "location", "daysOfWeek", "sessionMinutes"],
    },
  },
  {
    name: "extract_tasks",
    description:
      "Extract actionable tasks from a markdown note (study plans, meeting notes, checklists). Creates tasks in the tracker when create=true (default). Returns every extracted title. Use when the user asks to turn a note into tasks.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Note path or unique title" },
        startDate: {
          type: "string",
          description: "First day for relative dayIndex placement, YYYY-MM-DD. Default today.",
        },
        project: { type: "string", description: "Existing project name for created tasks, optional" },
        create: {
          type: "boolean",
          description: "Create tasks in the tracker (default true). false = preview only.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "generate_subtasks",
    description:
      "Break a task into checklist subtasks and attach them to that task. Use when the user asks to split, decompose or plan steps for an existing task.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task id or unique title" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "summarize_notes",
    description:
      "Generate a unified markdown summary of one or more notes (or every note in a folder). Returns the summary text. Use when the user asks for a summary/overview of notes.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Single note path, optional" },
        folder: { type: "string", description: "Folder path to summarize (all .md inside), optional" },
        style: {
          type: "string",
          enum: ["brief", "detailed", "bullets", "executive"],
          description: "Summary style, default detailed",
        },
      },
      required: [],
    },
  },
  {
    name: "search_notes",
    description:
      "Ranked search of the user's markdown notes. Scores title, headings and body (exact phrase > terms), returns best-first with section snippets. Follow up with read_note on a path for the full content.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Name or text to look for" },
        folder: { type: "string", description: "Restrict search to this folder, optional" },
        limit: { type: "number", description: "Max results, default 10" },
      },
      required: ["query"],
    },
  },
  {
    name: "read_note",
    description:
      "Read a markdown note from the vault. Accepts a full path from search_notes or a unique note title. Content is truncated if very long.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Note path or unique title" },
      },
      required: ["path"],
    },
  },
  {
    name: "create_note",
    description:
      "Create a new markdown note in the vault, optionally inside a specific folder (the folder is created when missing). Use when the user asks to write something down as a note.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Note title (file name without .md)" },
        folder: {
          type: "string",
          description: "Vault folder path like 'Projects/Work'. Omit for the vault root.",
        },
        content: { type: "string", description: "Note body in markdown. Omit for an empty note." },
      },
      required: ["title"],
    },
  },
  {
    name: "append_note",
    description:
      "Append text to the end of an existing markdown note. Accepts a full path or a unique note title. Errors when the note does not exist — use create_note first.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Note path or unique title" },
        content: { type: "string", description: "Text to append (markdown)" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_note",
    description:
      "Edit an existing markdown note. mode=replace overwrites the body (frontmatter kept unless overwritten separately), append/prepend add at end/start of body, mode=section replaces the body under a markdown heading until the next heading of same-or-higher level (creates the heading at the end if missing). Use read_note first when you need to preserve structure.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Note path or unique title" },
        content: { type: "string", description: "Markdown content for the chosen mode" },
        mode: {
          type: "string",
          enum: ["replace", "append", "prepend", "section"],
          description: "How to apply content. Default replace.",
        },
        heading: {
          type: "string",
          description: "Heading text (without #). Required for mode=section.",
        },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "set_frontmatter",
    description:
      "Read or update YAML frontmatter properties of a note. Pass set for keys to add/overwrite (string, number, boolean or array) and remove for keys to delete. With neither set nor remove, returns the current properties.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Note path or unique title" },
        set: {
          type: "object",
          description: "Properties to set, e.g. {status: \"open\", tags: [\"a\",\"b\"], rating: 5}",
        },
        remove: {
          type: "array",
          items: { type: "string" },
          description: "Property names to delete",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "delete_note",
    description:
      "Move a note to the system trash. Requires confirm:true from an explicit user request. Prefer edit_note to clear content when the user only wants a rewrite.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Note path or unique title" },
        confirm: {
          type: "boolean",
          description: "Must be true — only when the user explicitly asked to delete",
        },
      },
      required: ["path", "confirm"],
    },
  },
  {
    name: "rename_move_note",
    description:
      "Rename a note or move it to another folder. newPath is the full vault path (extension optional). Updates wikilinks when the host supports it.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Current note path or unique title" },
        newPath: {
          type: "string",
          description: "New full path, e.g. 'Projects/Work/Roadmap.md' or 'Roadmap'",
        },
      },
      required: ["path", "newPath"],
    },
  },
  {
    name: "list_folder",
    description:
      "List the vault folder tree (markdown notes and subfolders). Use to explore structure before search_notes or when the user asks what is in a folder.",
    parameters: {
      type: "object",
      properties: {
        folder: {
          type: "string",
          description: "Folder path to list. Omit for the vault root.",
        },
        depth: {
          type: "number",
          description: "How deep to list, 1-5. Default 2.",
        },
      },
      required: [],
    },
  },
  {
    name: "list_tags",
    description:
      "List tags used across the vault (frontmatter tags and inline #tags) with usage counts. Use when the user asks about tags or wants notes filtered by topic.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Filter tags by substring, optional" },
        limit: { type: "number", description: "Max tags to return, default 40" },
      },
      required: [],
    },
  },
  {
    name: "get_active_note",
    description:
      "Report the note currently focused in the Obsidian workspace (path + short preview). Use when the user says 'this note' / 'current file' without naming a path.",
    parameters: {
      type: "object",
      properties: {
        previewChars: {
          type: "number",
          description: "How much content to include, default 1200",
        },
      },
      required: [],
    },
  },
  {
    name: "open_note",
    description:
      "Open a note in the Obsidian workspace (reuses the current tab unless newTab is true). Use after creating or editing a note when the user wants to see it.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Note path or unique title" },
        newTab: { type: "boolean", description: "Open in a new tab instead of the current leaf" },
      },
      required: ["path"],
    },
  },
  {
    name: "daily_note",
    description:
      "Work with the daily note for a date (default today). action=resolve reports path/preview, create makes it if missing, open shows it in the workspace, append adds text. Uses the Daily Notes / Periodic Notes settings when available.",
    parameters: {
      type: "object",
      properties: {
        date: { type: "string", description: "YYYY-MM-DD. Defaults to today." },
        action: {
          type: "string",
          enum: ["resolve", "create", "open", "append"],
          description: "Default resolve.",
        },
        content: { type: "string", description: "Text to append when action=append" },
      },
      required: [],
    },
  },
  {
    name: "get_outline",
    description:
      "Return the markdown heading outline of a note (level, title, line). Use to navigate long notes before read_note or to pick a section for edit_note.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Note path or unique title" },
        maxHeadings: { type: "number", description: "Cap the outline size, default 80" },
      },
      required: ["path"],
    },
  },
  {
    name: "get_links",
    description:
      "List wikilinks/markdown links for a note. direction=outgoing lists links inside the note, incoming lists notes that link here (backlinks), both lists both.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Note path or unique title" },
        direction: {
          type: "string",
          enum: ["outgoing", "incoming", "both"],
          description: "Default both.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "search_content",
    description:
      "Ranked search inside note bodies with optional regex and heading filter. Returns best-first matches with the section heading and a short snippet (score in [brackets]). Stronger than search_notes for exact text hunting.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text or regex to find" },
        regex: { type: "boolean", description: "Treat query as a JavaScript regular expression" },
        heading: {
          type: "string",
          description: "Only search inside sections whose heading contains this text",
        },
        folder: { type: "string", description: "Restrict to a folder, optional" },
        limit: { type: "number", description: "Max matches, default 15" },
        contextChars: {
          type: "number",
          description: "Snippet length around the match, default 160",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "vault_stats",
    description:
      "Summarize vault size: note counts, folders, tags, total words and recently modified notes. Use for orientation or when the user asks about the vault overall.",
    parameters: {
      type: "object",
      properties: {
        folder: { type: "string", description: "Limit stats to a folder, optional" },
        recent: { type: "number", description: "How many recent notes to list, default 8" },
      },
      required: [],
    },
  },
  {
    name: "complete_task",
    description:
      "Mark a task as done (status=done). Faster alternative to update_task when the user just says to finish/complete something. Undo restores the previous status.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task id or unique title" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "manage_checklist",
    description:
      "Operate on a task's checklist/subtasks. action=list shows items, add appends a title, toggle flips done, remove deletes by item id or title, clear removes all.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task id or unique title" },
        action: {
          type: "string",
          enum: ["list", "add", "toggle", "remove", "clear"],
          description: "Default list.",
        },
        title: { type: "string", description: "Item title for add / remove by title" },
        itemId: { type: "string", description: "Checklist item id for toggle / remove" },
      },
      required: ["taskId", "action"],
    },
  },
  {
    name: "manage_events",
    description:
      "Work with user calendar events («My events»). action=list filters by date range, create adds an event, update patches by id, delete removes by id (confirm:true). Use for meetings, trips, holidays the user wants on the calendar.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "create", "update", "delete"],
          description: "Required.",
        },
        id: { type: "string", description: "Event id for update/delete" },
        title: { type: "string", description: "Event title" },
        startDate: { type: "string", description: "YYYY-MM-DD" },
        endDate: {
          type: "string",
          description: "YYYY-MM-DD exclusive end day (all-day events)",
        },
        startTime: { type: "string", description: "HH:MM when not allDay" },
        endTime: { type: "string", description: "HH:MM when not allDay" },
        allDay: { type: "boolean", description: "Default true when no start/end time" },
        description: { type: "string", description: "Optional description" },
        location: { type: "string", description: "Optional location" },
        color: { type: "string", description: "Optional hex color" },
        dateFrom: { type: "string", description: "list: filter start range from (YYYY-MM-DD)" },
        dateTo: { type: "string", description: "list: filter start range to (YYYY-MM-DD)" },
        confirm: { type: "boolean", description: "Must be true for action=delete" },
      },
      required: ["action"],
    },
  },
  {
    name: "log_time",
    description:
      "Track work time on a task. action=add records minutes manually, list shows logs, start/stop run a live timer. Use when the user says they worked N minutes or wants to time a task.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["add", "list", "start", "stop"],
          description: "Required.",
        },
        taskId: { type: "string", description: "Task id or unique title" },
        minutes: { type: "number", description: "For action=add — minutes worked" },
        date: { type: "string", description: "For action=add — YYYY-MM-DD, default today" },
        limit: { type: "number", description: "For action=list — max rows, default 20" },
      },
      required: ["action"],
    },
  },
  {
    name: "web_search",
    description:
      "Search the live web (DuckDuckGo/Wikipedia via the plugin — the model has no internet of its own). Use for current events, prices, versions, docs, external products. Returns titled snippets with URLs. Follow up with fetch_page to read a promising source in full. Skip for the user's own notes/tasks.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query — 2–8 keywords in the user's language",
        },
        maxResults: {
          type: "number",
          description: "Max hits to return, default 5 (clamped 1–10)",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "fetch_page",
    description:
      "Download a web page and return its readable main text (chrome/menus stripped). Use after web_search when snippets are not enough — open 1–2 of the most relevant URLs. Content is truncated; call again with a higher maxChars if needed.",
    parameters: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Full http(s) URL from web_search or the user",
        },
        maxChars: {
          type: "number",
          description: "Max characters of extracted text, default 6000 (clamped 200–20000)",
        },
      },
      required: ["url"],
    },
  },
];

/** UI grouping for the chat tools modal — not shown as one flat list. */
export interface ChatToolGroup {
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
    tools: ["web_search", "fetch_page"],
  },
];

/** Tools offered to the model — minus the ones the user switched off. */
export function filterEnabledTools(disabled?: string[] | null): AiToolDefinition[] {
  const off = new Set(disabled ?? []);
  return CHAT_TOOLS.filter((t) => !off.has(t.name));
}

// ---------------------------------------------------------------------------
// Task tools
// ---------------------------------------------------------------------------

function createTaskTool(args: Record<string, unknown>): ChatToolResult {
  const title = str(args.title);
  if (!title) return { output: "Error: title is required" };
  const date = normalizeAiDate(args.date) ?? fmtDate(new Date());
  const scheduledTime = normalizeAiTime(args.scheduledTime ?? args.start) ?? undefined;
  let endTime = normalizeAiTime(args.endTime ?? args.end) ?? undefined;
  const estimatedMinutes = normalizeAiMinutes(args.estimatedMinutes ?? args.estimated);
  const priority = asPriority(args.priority) ?? "medium";
  const description = str(args.description) || undefined;
  const projectId = resolveProjectId(str(args.project ?? args.projectName));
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
    dateUID: `day-${date}`,
    projectId,
    priority,
    sortOrder: 0,
    scheduledTime,
    endTime,
    estimatedTime: estimatedMinutes ?? undefined,
  });
  return {
    output: `Created task: ${fmtTaskLine(created)}`,
    notice: tRaw("ai.tools.taskCreated", { title: created.title }),
    undo: () => removeTask(created.id),
  };
}

function listTasksTool(args: Record<string, unknown>): ChatToolResult {
  const dateFrom = normalizeAiDate(args.dateFrom);
  const dateTo = normalizeAiDate(args.dateTo);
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

  // Date: explicit clear ("", "none", null) vs set (YYYY-MM-DD) vs reject garbage.
  if (args.date !== undefined) {
    if (isClearValue(args.date)) {
      patch.dateUID = "";
    } else {
      const date = normalizeAiDate(args.date);
      if (!date) {
        return {
          output: `Error: invalid date "${String(args.date)}" — use YYYY-MM-DD, or ""/"none"/null to clear the date.`,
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
          output: `Error: invalid scheduledTime "${String(args.scheduledTime)}" — use HH:MM, or ""/"none"/null to clear.`,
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
          output: `Error: invalid endTime "${String(args.endTime)}" — use HH:MM, or ""/"none"/null to clear.`,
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
      const mins = normalizeAiMinutes(args.estimatedMinutes ?? args.estimated);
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
  return {
    output: `Updated task: ${fmtTaskLine(after)}`,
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
  const dateFrom = normalizeAiDate(args.dateFrom);
  if (!dateFrom) return { output: "Error: dateFrom (YYYY-MM-DD) is required" };
  const dateTo = normalizeAiDate(args.dateTo) ?? dateFrom;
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
  const dateFrom = normalizeAiDate(args.dateFrom);
  const dateTo = normalizeAiDate(args.dateTo);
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

async function fetchPageTool(args: Record<string, unknown>, signal?: AbortSignal): Promise<ChatToolResult> {
  const url = str(args.url);
  if (!url) return { output: "Error: url is required" };
  if (!isFetchablePageUrl(url)) {
    return { output: `Error: unsupported URL "${url}" (only http/https pages, not files)` };
  }
  const maxChars = Math.max(200, Math.min(20000, num(args.maxChars) ?? 6000));
  try {
    const page = await fetchPageText(url, { maxChars, signal });
    if (!page.ok) {
      return { output: `Error fetching ${url}: ${page.error || "no readable text"}` };
    }
    const title = page.title ? ` — ${page.title}` : "";
    return {
      output: truncate(`### ${url}${title}\n${page.text}`),
      notice: tRaw("ai.tools.pageFetched", { title: page.title || url }),
    };
  } catch (e) {
    return { output: `Error fetching ${url}: ${errMsg(e)}` };
  }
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
  const files = app.vault.getMarkdownFiles();
  const norm = normalizePath(raw.trim());
  const byPath = files.find((f) => f.path === norm || f.path.toLowerCase() === q);
  if (byPath) return byPath;
  const exact = files.filter((f) => f.basename.toLowerCase() === q);
  if (exact.length === 1) return exact[0];
  const partial = files.filter((f) => f.basename.toLowerCase().includes(q));
  if (partial.length === 1) return partial[0];
  return null;
}

async function readNoteTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const query = str(args.path);
  const file = findNote(app, query);
  if (!file) return { output: `Error: no note matches "${query}"` };
  try {
    const content = await app.vault.cachedRead(file);
    return { output: truncate(`### ${file.path}\n${content.slice(0, MAX_NOTE_CHARS)}`) };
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

async function createNoteTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const titleRaw = str(args.title);
  if (!titleRaw) return { output: "Error: title is required" };
  const title = safeNoteTitle(titleRaw) || "Untitled";
  const folder = str(args.folder).replace(/^\/+|\/+$/g, "");
  const path = normalizePath(folder ? `${folder}/${title}.md` : `${title}.md`);
  if (app.vault.getAbstractFileByPath(path)) {
    return { output: `Error: note already exists: ${path}` };
  }
  try {
    if (folder) await ensureFolder(app, folder);
    const body = str(args.content);
    const file = await app.vault.create(path, body ? `${body}\n` : "");
    return {
      output: `Created note: ${file.path}`,
      notice: tRaw("ai.tools.noteCreated", { title: file.path }),
      undo: async () => {
        const live = app.vault.getAbstractFileByPath(file.path);
        if (live instanceof TFileClass) await app.fileManager.trashFile(live);
      },
    };
  } catch (e) {
    return { output: `Error creating ${path}: ${errMsg(e)}` };
  }
}

async function appendNoteTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const query = str(args.path);
  const content = str(args.content);
  if (!content) return { output: "Error: content is required" };
  const file = findNote(app, query);
  if (!file) {
    return {
      output: `Error: no note matches "${query}" — create it first with create_note`,
    };
  }
  try {
    const prev = await app.vault.read(file);
    const sep = prev && !prev.endsWith("\n") ? "\n" : "";
    await app.vault.modify(file, `${prev}${sep}${content}\n`);
    return {
      output: `Appended to note: ${file.path}`,
      notice: tRaw("ai.tools.noteAppended", { title: file.path }),
      undo: async () => {
        await app.vault.modify(file, prev);
      },
    };
  } catch (e) {
    return { output: `Error appending to ${file.path}: ${errMsg(e)}` };
  }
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
        items.push(String(parseSimpleYamlValue(item[1])));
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
  const s = String(v);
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

async function editNoteTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const query = str(args.path);
  const file = findNote(app, query);
  if (!file) return { output: `Error: no note matches "${query}"` };
  const mode = str(args.mode).toLowerCase() || "replace";
  const content = typeof args.content === "string" ? args.content : "";
  if (mode !== "replace" && !content.trim() && mode !== "section") {
    return { output: "Error: content is required" };
  }
  try {
    const prev = await app.vault.read(file);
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
      return { output: `No changes for ${file.path} (content already matches).` };
    }
    await app.vault.modify(file, next);
    return {
      output: `Edited note: ${file.path} (mode=${mode})`,
      notice: tRaw("ai.tools.noteEdited", { title: file.path }),
      undo: async () => {
        await app.vault.modify(file, prev);
      },
    };
  } catch (e) {
    return { output: `Error editing ${file.path}: ${errMsg(e)}` };
  }
}

async function setFrontmatterTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const query = str(args.path);
  const file = findNote(app, query);
  if (!file) return { output: `Error: no note matches "${query}"` };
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
    const prev = await app.vault.read(file);
    const parsed = parseFrontmatterBlock(prev);
    if (!set && remove.length === 0) {
      const keys = Object.keys(parsed.fm);
      if (keys.length === 0) return { output: `No frontmatter properties on ${file.path}.` };
      return {
        output: truncate(
          [`Frontmatter of ${file.path}:`, ...keys.map((k) => `- ${k}: ${JSON.stringify(parsed.fm[k])}`)].join(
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
      return { output: `No frontmatter changes for ${file.path}.` };
    }
    await app.vault.modify(file, next);
    return {
      output: `Updated frontmatter on ${file.path}. Keys: ${Object.keys(fm).join(", ") || "(none)"}`,
      notice: tRaw("ai.tools.frontmatterUpdated", { title: file.path }),
      undo: async () => {
        await app.vault.modify(file, prev);
      },
    };
  } catch (e) {
    return { output: `Error updating frontmatter on ${file.path}: ${errMsg(e)}` };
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
  const rootLabel = folder || "(vault root)";
  const lines: string[] = [`Folder tree: ${rootLabel} (depth=${depth})`];
  type Node = { name: string; path: string; children: Map<string, Node>; files: string[] };
  const root: Node = { name: rootLabel, path: folder, children: new Map(), files: [] };
  const ensure = (dirPath: string): Node => {
    const relParts = folder
      ? dirPath.slice(folder.length).replace(/^\//, "").split("/").filter(Boolean)
      : dirPath.split("/").filter(Boolean);
    let cur = root;
    let acc = folder;
    for (const part of relParts) {
      acc = acc ? `${acc}/${part}` : part;
      if (!cur.children.has(part)) {
        cur.children.set(part, { name: part, path: acc, children: new Map(), files: [] });
      }
      cur = cur.children.get(part)!;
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
  if (files.length === 0 && folders.size === 0) {
    return { output: `No markdown notes under "${rootLabel}".` };
  }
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
      const f = getActive.call(app.workspace);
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
  const previewChars = Math.max(0, Math.min(4000, num(args.previewChars) ?? 1200));
  let body = "";
  try {
    body = (await app.vault.cachedRead(file)).slice(0, previewChars);
  } catch {
    body = "(unreadable)";
  }
  return {
    output: truncate(`Active note: ${file.path}\n### ${file.path}\n${body}`),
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
async function dailyNotePath(_app: App, dateStr: string): Promise<{ path: string; via: string }> {
  const hasHost =
    typeof window !== "undefined" &&
    !!(window as { app?: { internalPlugins?: unknown } }).app?.internalPlugins;
  if (!hasHost) {
    return { path: normalizePath(`${dateStr}.md`), via: "iso-fallback" };
  }
  try {
    const dni = await import("obsidian-daily-notes-interface");
    const settings = dni.getDailyNoteSettings?.() ?? {};
    const folder = (settings.folder ?? "").replace(/^\/+|\/+$/g, "");
    const format = settings.format || "YYYY-MM-DD";
    const name = formatIsoDate(dateStr, format);
    const path = normalizePath(folder ? `${folder}/${name}.md` : `${name}.md`);
    return { path, via: "daily-notes-settings" };
  } catch {
    return { path: normalizePath(`${dateStr}.md`), via: "iso-fallback" };
  }
}

async function dailyNoteTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const dateStr = normalizeAiDate(args.date) ?? fmtDate(new Date());
  const action = str(args.action).toLowerCase() || "resolve";
  const { path } = await dailyNotePath(app, dateStr);
  let file =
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
      file = await app.vault.create(path, `# ${dateStr}\n`);
      return {
        output: `Created daily note: ${file.path}`,
        notice: tRaw("ai.tools.noteCreated", { title: file.path }),
        undo: async () => {
          const live = app.vault.getAbstractFileByPath(file!.path);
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
  const startDate = normalizeAiDate(args.startDate) ?? fmtDate(new Date());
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
      for (const sub of t.subtasks.slice(0, MAX_SUBTASKS)) {
        addChecklistItem(created.id, sub.title);
      }
      lines.push(fmtTaskLine(created));
    }
    return {
      output: truncate(
        [`Extracted ${picked.length} tasks from ${file.path}:`, ...lines].join("\n"),
      ),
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

async function generateSubtasksTool(_app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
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
  const opts = runtime.opts as { aiSummaryPrompt?: string; aiSummaryStyle?: string; aiSummaryStyleCustom?: string };
  const system = buildSummarySystem({
    style,
    extraPrompt: opts.aiSummaryPrompt,
    customStyle: opts.aiSummaryStyleCustom,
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
export async function executeChatTool(app: App, call: AiToolCall): Promise<ChatToolResult> {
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
        return await generateSubtasksTool(app, args);
      case "summarize_notes":
        return await summarizeNotesTool(app, args);
      case "search_notes":
        return await searchNotesTool(app, args);
      case "read_note":
        return await readNoteTool(app, args);
      case "create_note":
        return await createNoteTool(app, args);
      case "append_note":
        return await appendNoteTool(app, args);
      case "edit_note":
        return await editNoteTool(app, args);
      case "set_frontmatter":
        return await setFrontmatterTool(app, args);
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
        return await fetchPageTool(args);
      default:
        return { output: `Error: unknown tool "${call.name}"` };
    }
  } catch (e) {
    return { output: `Error running ${call.name}: ${errMsg(e)}` };
  }
}
