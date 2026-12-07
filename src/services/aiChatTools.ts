import type { App } from "obsidian";
import { TFile as TFileClass, normalizePath } from "obsidian";
import { get } from "svelte/store";
import { tRaw } from "../i18n";
import {
  addChecklistItem,
  addTask,
  projects as projectsStore,
  removeChecklistItem,
  removeTask,
  tasks as tasksStore,
  updateTask,
  updateTaskStatus,
} from "../task-tracker/stores";
import type { ITask, TaskStatus } from "../task-tracker/types";
import type { WorkoutPlan } from "../workout/types";
import {
  buildLoadSummary,
  dateStrFromUID,
  type BusySlot,
  type DayLoad,
} from "../task-tracker/freeSlot";
import type { AiToolCall, AiToolDefinition } from "./aiProvider";
import { extractDateFromUID, fmtDate, setDateUID } from "./aiScheduleOps";
import { normalizeAiDate, normalizeAiMinutes, normalizeAiTime } from "./aiQuickAdd";

const MAX_TOOL_OUTPUT = 6000;
const MAX_NOTE_CHARS = 4000;
const MAX_SEARCH_RESULTS = 10;
const MAX_CONTENT_SCANNED = 150;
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
  const date = dateStrFromUID(t.dateUID) || extractDateFromUID(t.dateUID) || "?";
  const time = t.scheduledTime
    ? t.endTime
      ? `${t.scheduledTime}-${t.endTime}`
      : t.scheduledTime
    : "-";
  const proj = projectNameOf(t.projectId);
  const projPart = proj ? ` | proj=${proj}` : "";
  return `- id=${t.id} | ${date} ${time} | ${t.status} | prio=${t.priority}${projPart} | ${t.title}`;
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
        date: { type: "string", description: "New date YYYY-MM-DD" },
        scheduledTime: { type: "string", description: "New start time HH:MM" },
        endTime: { type: "string", description: "New end time HH:MM" },
        priority: { type: "string", enum: ["low", "medium", "high"] },
        estimatedMinutes: { type: "number", description: "New estimate in minutes" },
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
      "Search the user's markdown notes by name (and content for short vaults). Returns matching note paths. Follow up with read_note to get the content.",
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
];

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
  const date = normalizeAiDate(args.date);
  if (date) {
    patch.dateUID = setDateUID(task.dateUID, date) ?? `day-${date}`;
  }
  const scheduledTime = args.scheduledTime !== undefined ? normalizeAiTime(args.scheduledTime) : undefined;
  if (args.scheduledTime !== undefined) patch.scheduledTime = scheduledTime ?? undefined;
  if (args.endTime !== undefined) patch.endTime = normalizeAiTime(args.endTime) ?? undefined;
  const priority = asPriority(args.priority);
  if (priority) patch.priority = priority;
  if (args.estimatedMinutes !== undefined) {
    const mins = normalizeAiMinutes(args.estimatedMinutes ?? args.estimated);
    patch.estimatedTime = mins ?? undefined;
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
// Notes tools
// ---------------------------------------------------------------------------

async function searchNotesTool(app: App, args: Record<string, unknown>): Promise<ChatToolResult> {
  const query = str(args.query).toLowerCase();
  if (!query) return { output: "Error: query is required" };
  const folder = str(args.folder).replace(/^\/+|\/+$/g, "").toLowerCase();
  const limit = Math.max(1, Math.min(50, num(args.limit) ?? MAX_SEARCH_RESULTS));

  let files = app.vault.getMarkdownFiles();
  if (folder) {
    files = files.filter((f) => f.path.toLowerCase().startsWith(`${folder}/`));
  }
  const byName = files.filter((f) => f.basename.toLowerCase().includes(query));
  const results: typeof byName = [];
  const seen = new Set<string>();
  for (const f of byName.slice(0, limit)) {
    seen.add(f.path);
    results.push(f);
  }
  // Content scan only on smaller vaults — reading hundreds of notes is slow.
  if (results.length < limit && files.length <= MAX_CONTENT_SCANNED) {
    const recent = files
      .slice()
      .sort((a, b) => b.stat.mtime - a.stat.mtime)
      .slice(0, MAX_CONTENT_SCANNED);
    for (const f of recent) {
      if (results.length >= limit) break;
      if (seen.has(f.path)) continue;
      try {
        const text = (await app.vault.cachedRead(f)).toLowerCase();
        if (text.includes(query)) {
          seen.add(f.path);
          results.push(f);
        }
      } catch {
        /* skip unreadable */
      }
    }
  }
  if (results.length === 0) return { output: `No notes match "${query}".` };
  return {
    output: [`Notes matching "${query}":`, ...results.map((f) => `- ${f.path}`)].join("\n"),
  };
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
      default:
        return { output: `Error: unknown tool "${call.name}"` };
    }
  } catch (e) {
    return { output: `Error running ${call.name}: ${errMsg(e)}` };
  }
}
