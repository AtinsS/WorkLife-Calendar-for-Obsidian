import { writable, get } from "svelte/store";
import { momentFn, type Moment } from "../utils/moment";

import type CalendarPlugin from "src/main";
import { getDateUID } from "obsidian-daily-notes-interface";

import type { ITask, IProject, ITaskTrackerData, IChecklistItem, TimeLog, TaskStatus, TaskTab, DateUID, IKanbanBoard, IKanbanColumnDef, RecurrenceConfig } from "./types";
import { TASK_TRACKER_DATA_VERSION, migrateBoardsToProjects } from "./types";
import { loadTaskData, saveTaskData, generateId } from "./storage";
import { startTimer, resumeTimer, stopTimer, addTimeLog } from "./TimerManager";
import { settings } from "../ui/stores";
import { tRaw } from "../i18n";

let pluginInstance: CalendarPlugin | null = null;
let saveTimeout: number | null = null;
let loaded = false;

const DEFAULT_AUTO_CLEANUP_THRESHOLD = 180;

function notifyStatusChange(taskTitle: string, statusLabel: string): void {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const n = new Notification(tRaw("taskStore.notificationTitle"), {
    body: tRaw("taskStore.statusChanged", { title: taskTitle, label: statusLabel }),
  });
  n.onclick = () => { window.focus(); n.close(); };
  window.setTimeout(() => n.close(), 5000);
}

function autoCleanupCompleted(): void {
  const allTasks = get(tasks);
  const completed = allTasks
    .filter((t) => t.completed)
    .sort((a, b) => a.updatedAt - b.updatedAt);

  const threshold = get(settings).autoCleanupThreshold || DEFAULT_AUTO_CLEANUP_THRESHOLD;

  if (completed.length <= threshold) return;

  const toRemove = completed.slice(0, completed.length - threshold);
  const removeIds = new Set(toRemove.map((t) => t.id));

  tasks.update((current) => current.filter((t) => !removeIds.has(t.id)));
  debouncedSave();
}

export const tasks = writable<ITask[]>([]);
export const projects = writable<IProject[]>([]);
export const selectedDate = writable<DateUID | null>(null);
export const activeTab = writable<TaskTab>("all");
export const taskFilter = writable<{
  projectId: string | null;
}>({
  projectId: null,
});

export const timeLogs = writable<TimeLog[]>([]);
export const checklists = writable<IChecklistItem[]>([]);
export const kanbanBoards = writable<IKanbanBoard[]>([]);

function buildTrackerData(): ITaskTrackerData {
  return {
    tasks: get(tasks),
    projects: get(projects),
    timeLogs: get(timeLogs),
    checklists: get(checklists),
    kanbanBoards: get(kanbanBoards),
    version: TASK_TRACKER_DATA_VERSION,
  };
}

function debouncedSave(): void {
  if (!loaded) return;
  if (saveTimeout) {
    window.clearTimeout(saveTimeout);
  }
  saveTimeout = window.setTimeout(() => {
    if (pluginInstance) {
      void saveTaskData(pluginInstance, buildTrackerData());
    }
  }, 300);
}

export function immediateSave(): void {
  if (!loaded || !pluginInstance) return;
  if (saveTimeout) {
    window.clearTimeout(saveTimeout);
    saveTimeout = null;
  }
  void saveTaskData(pluginInstance, buildTrackerData());
}

let lastCarryOverDate: string | null = null;

/** Test helper: clear the once-per-day carry-over guard. */
export function resetCarryOverGuardForTests(): void {
  lastCarryOverDate = null;
}

export function carryOverOverdueTasks(): void {
  // Single gate for every caller (init, TaskPanel, Schedule, Kanban, interval).
  // Matches the settings toggle (truthy = on). Default is enabled.
  if (!get(settings).carryOverOverdue) return;

  const now = momentFn();
  const todayStr = now.format("YYYY-MM-DD");

  // Only run once per day
  if (lastCarryOverDate === todayStr) return;
  lastCarryOverDate = todayStr;

  const todayUID = getDateUID(now, "day");
  const allTasks = get(tasks);
  let changed = false;

  // Build set of titles already on today to avoid duplicates (e.g. recurring)
  const todayTitles = new Set(
    allTasks.filter((t) => t.dateUID === todayUID).map((t) => t.title)
  );

  const updated = allTasks.map((task) => {
    // Only carry over "todo" tasks (not done, progress, or paused)
    if (task.status !== "todo") return task;
    // Skip if already on today
    if (task.dateUID === todayUID) return task;

    // Parse the task date
    const match = /^day-(\d{4}-\d{2}-\d{2})/.exec(task.dateUID);
    if (!match) return task;

    const taskDate = momentFn(match[1], "YYYY-MM-DD");
    if (!taskDate.isValid()) return task;

    // Only carry over if the task date is before today
    if (taskDate.isSameOrAfter(now, "day")) return task;

    // Skip if a task with the same title already exists on today (recurring instance)
    if (todayTitles.has(task.title)) return task;

    changed = true;
    return { ...task, dateUID: todayUID, carriedOverFrom: task.dateUID, updatedAt: Date.now() };
  });

  if (changed) {
    tasks.set(updated);
    debouncedSave();
  }
}

export async function initTaskStores(plugin: CalendarPlugin): Promise<void> {
  pluginInstance = plugin;

  async function doLoad(): Promise<void> {
    const data = await loadTaskData(plugin);
    tasks.set(data.tasks);
    projects.set(data.projects);
    timeLogs.set(data.timeLogs || []);
    checklists.set(data.checklists || []);
    kanbanBoards.set(migrateBoardsToProjects(data.kanbanBoards || []));
    loaded = true;

    // Only run cleanup if we actually loaded data (prevents overwriting vault with empty arrays
    // if vault wasn't ready yet during load)
    if (data.tasks.length > 0) {
      autoCleanupCompleted();
    }

    // Auto-resume timers for tasks that were in "progress" when Obsidian closed
    const inProgress = data.tasks.filter(
      (t) => t.status === "progress" && t.timerStartedAt
    );
    for (const task of inProgress) {
      resumeTimer(task.id, task.timerStartedAt);
    }

    // Carry over overdue tasks
    carryOverOverdueTasks();

    // Генерируем повторяющиеся задачи до конца месяца
    window.setTimeout(() => generateAllMonthlyRecurringTasks(), 100);
  }

  await doLoad();

  // Retry after 2s if initial load returned empty (vault cache may not have been ready)
  window.setTimeout(() => {
    if (get(tasks).length === 0) {
      loaded = false;
      void doLoad();
    }
  }, 2000);

  // Check for day change every 60s and carry over if enabled
  window.setInterval(() => {
    if (!loaded) return;
    // Setting is enforced inside carryOverOverdueTasks()
    carryOverOverdueTasks();
  }, 60_000);
}

export function reloadTaskStores(plugin: CalendarPlugin): void {
  void loadTaskData(plugin).then((data) => {
    tasks.set(data.tasks);
    projects.set(data.projects);
    timeLogs.set(data.timeLogs || []);
    checklists.set(data.checklists || []);
    kanbanBoards.set(migrateBoardsToProjects(data.kanbanBoards || []));
    if (data.tasks.length > 0) {
      autoCleanupCompleted();
    }

    // Auto-resume timers for tasks in "progress" that don't have an active timer yet
    const inProgress = data.tasks.filter(
      (t) => t.status === "progress" && t.timerStartedAt
    );
    for (const task of inProgress) {
      resumeTimer(task.id, task.timerStartedAt);
    }
  });
}

export function addTask(
  taskData: Omit<ITask, "id" | "createdAt" | "updatedAt">
): ITask {
  const now = Date.now();
  const task: ITask = {
    ...taskData,
    id: generateId(),
    createdAt: now,
    updatedAt: now,
  };
  tasks.update((current) => [...current, task]);
  debouncedSave();

  // Если задача с повторением и не является экземпляром — генерируем до конца месяца
  if (task.recurrence && !task.isRecurringInstance) {
    // Даём время на обновление store, затем генерируем
    window.setTimeout(() => generateMonthlyRecurringTasks(task.id), 50);
  }

  return task;
}

export function updateTask(id: string, changes: Partial<ITask>): void {
  // Keep completed in sync when only status flips to/from done.
  const patch: Partial<ITask> = { ...changes };
  if (patch.status !== undefined && patch.completed === undefined) {
    patch.completed = patch.status === "done";
  }
  tasks.update((current) =>
    current.map((t) =>
      t.id === id ? { ...t, ...patch, updatedAt: Date.now() } : t
    )
  );
  debouncedSave();

  // Only run cleanup check if we're approaching the threshold
  if (patch.completed !== undefined || changes.status !== undefined) {
    const allTasks = get(tasks);
    const completedCount = allTasks.filter((t) => t.completed).length;
    const threshold = get(settings).autoCleanupThreshold || DEFAULT_AUTO_CLEANUP_THRESHOLD;
    if (completedCount > threshold - 20) {
      autoCleanupCompleted();
    }
  }
}

/** Fields unique to a single occurrence — must not be copied across a recurring series. */
const RECURRING_INSTANCE_ONLY_KEYS = new Set<keyof ITask>([
  "id",
  "createdAt",
  "updatedAt",
  "dateUID",
  "status",
  "completed",
  "totalWorkTime",
  "timerStartedAt",
  "pausedAt",
  "pausedWorkTime",
  "isRecurringInstance",
  "parentTaskId",
  "carriedOverFrom",
  "sortOrder",
]);

/**
 * Applies shared edits (project, title, schedule, pay, …) to a recurring parent
 * and every already-generated instance of that series.
 */
export function updateRecurringSeries(parentId: string, changes: Partial<ITask>): void {
  const sharedChanges: Partial<ITask> = {};
  for (const key of Object.keys(changes) as (keyof ITask)[]) {
    if (!RECURRING_INSTANCE_ONLY_KEYS.has(key)) {
      (sharedChanges as Record<string, unknown>)[key] = changes[key];
    }
  }

  const now = Date.now();
  tasks.update((current) =>
    current.map((t) => {
      if (t.id === parentId) {
        return { ...t, ...changes, updatedAt: now };
      }
      if (t.isRecurringInstance && t.parentTaskId === parentId) {
        return { ...t, ...sharedChanges, updatedAt: now };
      }
      return t;
    })
  );
  debouncedSave();
}

function startTaskTimer(id: string): void {
  const allTasks = get(tasks);
  const task = allTasks.find((t) => t.id === id);

  // If task was paused, resume from where it left off
  if (task?.status === "paused" && task.pausedAt && task.pausedWorkTime) {
    startTimer(id);
    tasks.update((current) =>
      current.map((t) =>
        t.id === id
          ? {
              ...t,
              status: "progress",
              completed: false,
              timerStartedAt: Date.now(),
              pausedAt: undefined,
              pausedWorkTime: undefined,
              updatedAt: Date.now(),
            }
          : t
      )
    );
    return;
  }

  // Fresh start from todo/done — reset accumulated work time
  startTimer(id);
  tasks.update((current) =>
    current.map((t) =>
      t.id === id
        ? { ...t, status: "progress", completed: false, timerStartedAt: Date.now(), totalWorkTime: 0, updatedAt: Date.now() }
        : t
    )
  );
}

function stopTaskTimerAndLog(id: string, status: TaskStatus): void {
  const allTasks = get(tasks);
  const task = allTasks.find((t) => t.id === id);
  const log = stopTimer(id);
  if (log && task) {
    log.taskTitle = task.title;
    const updatedLogs = addTimeLog(log, get(timeLogs));
    timeLogs.set(updatedLogs);
    tasks.update((current) =>
      current.map((t) =>
        t.id === id
          ? {
              ...t,
              status,
              completed: status === "done",
              totalWorkTime: (t.totalWorkTime || 0) + log.duration,
              timerStartedAt: undefined,
              carriedOverFrom: status === "done" ? undefined : t.carriedOverFrom,
              updatedAt: Date.now(),
            }
          : t
      )
    );
  } else {
    tasks.update((current) =>
      current.map((t) =>
        t.id === id
          ? { ...t, status, completed: status === "done", timerStartedAt: undefined, carriedOverFrom: status === "done" ? undefined : t.carriedOverFrom, updatedAt: Date.now() }
          : t
      )
    );
  }
}

function pauseTaskTimer(id: string): void {
  const allTasks = get(tasks);
  const task = allTasks.find((t) => t.id === id);
  if (!task || task.status !== "progress") return;

  // Stop the timer and log the work time
  const log = stopTimer(id);
  if (log && task) {
    log.taskTitle = task.title;
    const updatedLogs = addTimeLog(log, get(timeLogs));
    timeLogs.set(updatedLogs);

    tasks.update((current) =>
      current.map((t) =>
        t.id === id
          ? {
              ...t,
              status: "paused",
              completed: false,
              totalWorkTime: (t.totalWorkTime || 0) + log.duration,
              pausedWorkTime: (t.totalWorkTime || 0) + log.duration,
              pausedAt: Date.now(),
              timerStartedAt: undefined,
              updatedAt: Date.now(),
            }
          : t
      )
    );
  } else {
    tasks.update((current) =>
      current.map((t) =>
        t.id === id
          ? {
              ...t,
              status: "paused",
              completed: false,
              pausedAt: Date.now(),
              pausedWorkTime: t.totalWorkTime,
              timerStartedAt: undefined,
              updatedAt: Date.now(),
            }
          : t
      )
    );
  }
}

function setTaskStatus(id: string, status: TaskStatus): void {
  tasks.update((current) =>
    current.map((t) =>
      t.id === id
        ? {
            ...t,
            status,
            completed: status === "done",
            // Status-column placement wins over free-form column placement
            kanbanColumnId: undefined,
            carriedOverFrom: status === "done" || status === "failed" ? undefined : t.carriedOverFrom,
            updatedAt: Date.now(),
          }
        : t
    )
  );
}

export function updateTaskStatus(
  id: string,
  status: TaskStatus,
  opts?: { autoStartTimer?: boolean }
): void {
  const allTasks = get(tasks);
  const task = allTasks.find((t) => t.id === id);
  const oldStatus = task?.status;
  const autoStartTimer =
    opts?.autoStartTimer !== undefined
      ? opts.autoStartTimer
      : get(settings).autoStartTimerOnWork !== false;

  if (oldStatus !== "progress" && status === "progress") {
    if (autoStartTimer) {
      startTaskTimer(id);
    } else {
      // Status change only — timer stays off (user setting)
      setTaskStatus(id, status);
    }
    notifyStatusChange(task?.title || tRaw("taskStore.defaultTaskTitle"), tRaw("taskStore.statusToWork"));
  } else if (oldStatus === "progress" && status === "paused") {
    pauseTaskTimer(id);
    notifyStatusChange(task?.title || tRaw("taskStore.defaultTaskTitle"), tRaw("taskStore.statusToPause"));
  } else if (oldStatus === "progress" && status !== "progress") {
    stopTaskTimerAndLog(id, status);
  } else if (oldStatus === "paused" && status === "progress") {
    if (autoStartTimer) {
      startTaskTimer(id);
    } else {
      setTaskStatus(id, status);
    }
    notifyStatusChange(task?.title || tRaw("taskStore.defaultTaskTitle"), tRaw("taskStore.statusResumed"));
  } else {
    setTaskStatus(id, status);
  }

  debouncedSave();
}

/** Place a task in a status-less kanban column (and clear status-column placement). */
export function setTaskKanbanColumn(taskId: string, columnId: string | null): void {
  tasks.update((current) =>
    current.map((t) =>
      t.id === taskId ? { ...t, kanbanColumnId: columnId ?? undefined } : t
    )
  );
  debouncedSave();
}

export function removeTask(id: string): void {
  stopTimer(id);
  tasks.update((current) => current.filter((t) => t.id !== id));
  // Deletions save immediately: the 300ms debounce meant quitting Obsidian right
  // after a delete lost it, and the task "came back" on the next start.
  immediateSave();
}

/**
 * Remember a user-deleted occurrence on the recurring parent so the generators
 * (generateMonthlyRecurringTasks / createNextRecurringInstance) never recreate it.
 */
export function tombstoneOccurrenceDate(parentId: string, date: string): void {
  if (!parentId || !date) return;
  tasks.update((current) =>
    current.map((t) => {
      if (t.id !== parentId || !t.recurrence) return t;
      const deleted = t.recurrence.deletedDates ?? [];
      if (deleted.includes(date)) return t;
      return {
        ...t,
        recurrence: { ...t.recurrence, deletedDates: [...deleted, date] },
        updatedAt: Date.now(),
      };
    }),
  );
  immediateSave();
}

/**
 * Delete a whole recurring series: the parent (template) and every generated instance.
 * Used by the delete confirmation flow and mirrors clearAllRecurringTasks' shape.
 */
export function clearRecurringSeries(rootId: string): { parentCount: number; instanceCount: number } {
  const allTasks = get(tasks);
  const idsToRemove = new Set<string>([rootId]);
  // Instances can chain off other instances (createNextRecurringInstance uses the
  // completed task's id as parent) — sweep the whole chain iteratively.
  let grew = true;
  while (grew) {
    grew = false;
    for (const t of allTasks) {
      if (t.isRecurringInstance && t.parentTaskId && idsToRemove.has(t.parentTaskId) && !idsToRemove.has(t.id)) {
        idsToRemove.add(t.id);
        grew = true;
      }
    }
  }

  const removed = allTasks.filter((t) => idsToRemove.has(t.id));
  const parentCount = removed.filter((t) => !t.isRecurringInstance).length;
  const instanceCount = removed.length - parentCount;

  for (const t of removed) stopTimer(t.id);
  tasks.update((current) => current.filter((t) => !idsToRemove.has(t.id)));
  immediateSave();
  return { parentCount, instanceCount };
}

export function resetTaskTimer(id: string): void {
  // Stop active timer if running
  stopTimer(id);

  // Reset task timer fields and return to todo status
  tasks.update((current) =>
    current.map((t) =>
      t.id === id
        ? {
            ...t,
            status: "todo",
            completed: false,
            totalWorkTime: 0,
            timerStartedAt: undefined,
            pausedAt: undefined,
            pausedWorkTime: undefined,
            updatedAt: Date.now(),
          }
        : t
    )
  );

  // Remove time logs for this task
  timeLogs.update((current) => current.filter((l) => l.taskId !== id));

  debouncedSave();
}

/**
 * Recurrence config of the series ROOT. Instances carry a copy of the parent's
 * config taken at creation time — tombstones (deletedDates) live on the root only,
 * so look them up through the parent chain, never from a stale instance copy.
 */
function rootRecurrence(task: ITask): RecurrenceConfig | undefined {
  let cur: ITask | undefined = task;
  const seen = new Set<string>();
  while (cur && cur.isRecurringInstance && cur.parentTaskId && !seen.has(cur.id)) {
    seen.add(cur.id);
    const pid = cur.parentTaskId;
    cur = get(tasks).find((t) => t.id === pid);
  }
  return cur?.recurrence ?? task.recurrence;
}

export function createNextRecurringInstance(taskId: string): void {
  const allTasks = get(tasks);
  const task = allTasks.find((t) => t.id === taskId);
  if (!task || !task.recurrence) return;

  const dateMatch = /^day-(\d{4}-\d{2}-\d{2})/.exec(task.dateUID);
  if (!dateMatch) return;

  const currentDate = momentFn(dateMatch[1], "YYYY-MM-DD");
  if (!currentDate.isValid()) return;

  let nextDate = currentDate.clone();

  switch (task.recurrence.type) {
    case "daily":
      nextDate.add(task.recurrence.interval || 1, "days");
      break;
    case "weekly":
      if (
        task.recurrence.daysOfWeek &&
        task.recurrence.daysOfWeek.length > 0
      ) {
        const currentDow = currentDate.day();
        const sortedDays = [...task.recurrence.daysOfWeek].sort(
          (a, b) => a - b
        );
        let foundNext = false;
        for (let offset = 1; offset <= 7; offset++) {
          const candidateDow = (currentDow + offset) % 7;
          if (sortedDays.includes(candidateDow)) {
            nextDate = currentDate.clone().add(offset, "days");
            foundNext = true;
            break;
          }
        }
        if (!foundNext) {
          const daysUntilNextWeek = 7 - currentDow + sortedDays[0];
          nextDate.add(daysUntilNextWeek, "days");
        }
      } else {
        nextDate.add(task.recurrence.interval || 1, "weeks");
      }
      break;
    case "monthly":
      nextDate.add(task.recurrence.interval || 1, "months");
      break;
  }

  // Проверка: не выходит ли следующая дата за пределы until
  if (task.recurrence.until) {
    const untilMoment = momentFn(task.recurrence.until.replace(/^day-/, ""), "YYYY-MM-DD");
    if (untilMoment.isValid() && nextDate.isAfter(untilMoment)) {
      return; // повторение завершено
    }
  }

  // Дата удалена пользователем — не воссоздаём (надгробия живут на корне серии)
  const rootRec = rootRecurrence(task);
  if (rootRec?.deletedDates?.includes(nextDate.format("YYYY-MM-DD"))) {
    return;
  }

  const newDateUID = getDateUID(nextDate, "day");

  const existingTask = allTasks.find(
    (t) => t.title === task.title && t.dateUID === newDateUID && t.parentTaskId === task.id
  );
  if (existingTask) return;

  const created = addTask({
    title: task.title,
    description: task.description,
    completed: false,
    status: "todo",
    dateUID: newDateUID,
    projectId: task.projectId,
    boundNotePath: task.boundNotePath ?? null,
    priority: task.priority,
    sortOrder: 0,
    recurrence: task.recurrence,
    scheduledTime: task.scheduledTime,
    endTime: task.endTime,
    estimatedTime: task.estimatedTime,
    totalWorkTime: 0,
    isRecurringInstance: true,
    parentTaskId: task.id,
    isWorkTask: task.isWorkTask,
    paymentType: task.paymentType,
    rate: task.rate,
    overtimeStart: task.overtimeStart,
    overtimeMultiplier: task.overtimeMultiplier,
    deadline: task.deadline,
    deadlineTime: task.deadlineTime,
    kind: task.kind,
    workoutLocation: task.workoutLocation,
    workoutDayKey: task.workoutDayKey,
  });

  // Carry exercise checklist onto the new session.
  const parentChecklist = getChecklistForTask(task.id);
  if (parentChecklist.length) {
    setChecklistForTask(created.id, parentChecklist.map((c) => c.title));
  }
}

/**
 * Генерирует все экземпляры повторяющейся задачи до даты until (или конца месяца если until не задан).
 * Вызывается при создании задачи с recurrence или при загрузке плагина.
 */
export function generateMonthlyRecurringTasks(taskId: string): void {
  const allTasks = get(tasks);
  const task = allTasks.find((t) => t.id === taskId);
  if (!task || !task.recurrence) return;

  const dateMatch = /^day-(\d{4}-\d{2}-\d{2})/.exec(task.dateUID);
  if (!dateMatch) return;

  const startDate = momentFn(dateMatch[1], "YYYY-MM-DD");
  if (!startDate.isValid()) return;

  // Конец периода: until если задана, иначе конец текущего месяца
  let endOfPeriod: Moment;
  if (task.recurrence.until) {
    const untilMoment = momentFn(task.recurrence.until.replace(/^day-/, ""), "YYYY-MM-DD");
    endOfPeriod = untilMoment.isValid() ? untilMoment : startDate.clone().endOf("month");
  } else {
    endOfPeriod = startDate.clone().endOf("month");
  }

  let currentDate = startDate.clone();
  let created = 0;
  const maxInstances = 366; // максимум — год ежедневных задач

  while (currentDate.isBefore(endOfPeriod) && created < maxInstances) {
    // Вычисляем следующую дату
    let nextDate = currentDate.clone();

    switch (task.recurrence.type) {
      case "daily":
        nextDate.add(task.recurrence.interval || 1, "days");
        break;
      case "weekly":
        if (task.recurrence.daysOfWeek && task.recurrence.daysOfWeek.length > 0) {
          const currentDow = currentDate.day();
          const sortedDays = [...task.recurrence.daysOfWeek].sort((a, b) => a - b);
          let foundNext = false;
          for (let offset = 1; offset <= 7; offset++) {
            const candidateDow = (currentDow + offset) % 7;
            if (sortedDays.includes(candidateDow)) {
              nextDate = currentDate.clone().add(offset, "days");
              foundNext = true;
              break;
            }
          }
          if (!foundNext) {
            // Переходим на следующую неделю
            nextDate = currentDate.clone().add(7 - currentDow + sortedDays[0], "days");
          }
        } else {
          nextDate.add(task.recurrence.interval || 1, "weeks");
        }
        break;
      case "monthly":
        nextDate.add(task.recurrence.interval || 1, "months");
        break;
    }

    // Если следующая дата выходит за пределы периода — останавливаемся
    if (nextDate.isAfter(endOfPeriod)) break;

    // Даты, которые пользователь удалил, не воссоздаём
    if (task.recurrence.deletedDates?.includes(nextDate.format("YYYY-MM-DD"))) {
      currentDate = nextDate;
      continue;
    }

    const newDateUID = getDateUID(nextDate, "day");

    // Проверяем, нет ли уже такой задачи
    const existing = allTasks.find(
      (t) => t.title === task.title && t.dateUID === newDateUID && t.parentTaskId === task.id
    );

    if (!existing) {
      addTask({
        title: task.title,
        description: task.description,
        completed: false,
        status: "todo",
        dateUID: newDateUID,
        projectId: task.projectId,
        boundNotePath: task.boundNotePath ?? null,
        priority: task.priority,
        sortOrder: 0,
        recurrence: task.recurrence,
        scheduledTime: task.scheduledTime,
        endTime: task.endTime,
        estimatedTime: task.estimatedTime,
        totalWorkTime: 0,
        isRecurringInstance: true,
        parentTaskId: task.id,
        isWorkTask: task.isWorkTask,
        paymentType: task.paymentType,
        rate: task.rate,
        overtimeStart: task.overtimeStart,
        overtimeMultiplier: task.overtimeMultiplier,
        deadline: task.deadline,
        deadlineTime: task.deadlineTime,
        kind: task.kind,
        workoutLocation: task.workoutLocation,
        workoutDayKey: task.workoutDayKey,
      });
      created++;
    }

    currentDate = nextDate;
  }
}

/**
 * Генерирует повторяющиеся задачи для всех активных recurring задач до конца месяца.
 * Вызывается при загрузке плагина.
 */
export function generateAllMonthlyRecurringTasks(): void {
  const allTasks = get(tasks);
  const recurringTasks = allTasks.filter(
    (t) => t.recurrence && !t.isRecurringInstance
  );

  for (const task of recurringTasks) {
    generateMonthlyRecurringTasks(task.id);
  }
}

export function addProject(
  projectData: Omit<IProject, "id" | "createdAt">
): IProject {
  const project: IProject = {
    ...projectData,
    id: generateId(),
    createdAt: Date.now(),
  };
  projects.update((current) => [...current, project]);
  debouncedSave();
  return project;
}

export function updateProject(id: string, changes: Partial<IProject>): void {
  projects.update((current) =>
    current.map((p) => (p.id === id ? { ...p, ...changes } : p))
  );
  debouncedSave();
}

export function removeProject(id: string): void {
  projects.update((current) => current.filter((p) => p.id !== id));
  tasks.update((current) =>
    current.map((t) => (t.projectId === id ? { ...t, projectId: null } : t))
  );
  // the project's kanban board dies with it
  kanbanBoards.update((current) => current.filter((b) => b.projectId !== id));
  debouncedSave();
}

export function reorderProjects(orderedIds: string[]): void {
  projects.update((current) => {
    const map = new Map(current.map((p) => [p.id, p]));
    return orderedIds
      .map((id, i) => {
        const p = map.get(id);
        if (p) return { ...p, sortOrder: i };
        return null;
      })
      .filter((p): p is IProject => p !== null);
  });
  debouncedSave();
}

/** Persist a reordered/renested project list in one write (tree DnD). */
export function saveProjects(list: IProject[]): void {
  projects.set(list);
  debouncedSave();
}

// --- Custom kanban boards ---

export function addKanbanBoard(
  boardData: Omit<IKanbanBoard, "id" | "createdAt"> & { id?: string }
): IKanbanBoard {
  const board: IKanbanBoard = {
    ...boardData,
    id: boardData.id ?? generateId(),
    createdAt: Date.now(),
  };
  kanbanBoards.update((current) => [...current, board]);
  debouncedSave();
  return board;
}

export function updateKanbanBoard(id: string, changes: Partial<IKanbanBoard>): void {
  kanbanBoards.update((current) =>
    current.map((b) => (b.id === id ? { ...b, ...changes } : b))
  );
  debouncedSave();
}

/** Persist the filter snapshot for a board (mode / date / project). */
export function saveKanbanBoardFilters(
  id: string,
  filters: NonNullable<IKanbanBoard["filters"]>,
): void {
  kanbanBoards.update((current) =>
    current.map((b) => (b.id === id ? { ...b, filters: { ...b.filters, ...filters } } : b))
  );
  debouncedSave();
}

export function removeKanbanBoard(id: string): void {
  kanbanBoards.update((current) => current.filter((b) => b.id !== id));
  debouncedSave();
}

export function addKanbanColumn(boardId: string, column: IKanbanColumnDef): void {
  kanbanBoards.update((current) =>
    current.map((b) =>
      b.id === boardId ? { ...b, columns: [...b.columns, column] } : b
    )
  );
  debouncedSave();
}

export function updateKanbanColumn(
  boardId: string,
  columnId: string,
  changes: Partial<IKanbanColumnDef>
): void {
  kanbanBoards.update((current) =>
    current.map((b) =>
      b.id === boardId
        ? {
            ...b,
            columns: b.columns.map((c) =>
              c.id === columnId ? { ...c, ...changes } : c
            ),
          }
        : b
    )
  );
  debouncedSave();
}

export function removeKanbanColumn(boardId: string, columnId: string): void {
  kanbanBoards.update((current) =>
    current.map((b) =>
      b.id === boardId
        ? { ...b, columns: b.columns.filter((c) => c.id !== columnId) }
        : b
    )
  );
  debouncedSave();
}

export function clearAllRecurringTasks(): { parentCount: number; instanceCount: number } {
  const allTasks = get(tasks);
  const parentIds = new Set(
    allTasks.filter((t) => t.recurrence && !t.isRecurringInstance).map((t) => t.id)
  );
  const recurringInstances = allTasks.filter(
    (t) => t.isRecurringInstance && t.parentTaskId
  );

  const parentCount = parentIds.size;
  const instanceCount = recurringInstances.length;

  const idsToRemove = new Set([
    ...parentIds,
    ...recurringInstances.map((t) => t.id),
  ]);
  tasks.update((current) => current.filter((t) => !idsToRemove.has(t.id)));
  debouncedSave();

  return { parentCount, instanceCount };
}

export function clearRecurringByProject(projectId: string): { parentCount: number; instanceCount: number } {
  const allTasks = get(tasks);
  const recurringParents = allTasks.filter(
    (t) => t.recurrence && !t.isRecurringInstance && t.projectId === projectId
  );
  const parentIds = new Set(recurringParents.map((t) => t.id));
  const recurringInstances = allTasks.filter(
    (t) => t.isRecurringInstance && t.parentTaskId && parentIds.has(t.parentTaskId)
  );

  const idsToRemove = new Set([
    ...parentIds,
    ...recurringInstances.map((t) => t.id),
  ]);
  tasks.update((current) => current.filter((t) => !idsToRemove.has(t.id)));
  debouncedSave();

  return { parentCount: parentIds.size, instanceCount: recurringInstances.length };
}

export function clearRecurringByName(title: string): { parentCount: number; instanceCount: number } {
  const allTasks = get(tasks);
  const recurringParents = allTasks.filter(
    (t) => t.recurrence && !t.isRecurringInstance && t.title === title
  );
  const parentIds = new Set(recurringParents.map((t) => t.id));
  const recurringInstances = allTasks.filter(
    (t) => t.isRecurringInstance && t.parentTaskId && parentIds.has(t.parentTaskId)
  );

  const idsToRemove = new Set([
    ...parentIds,
    ...recurringInstances.map((t) => t.id),
  ]);
  tasks.update((current) => current.filter((t) => !idsToRemove.has(t.id)));
  debouncedSave();

  return { parentCount: parentIds.size, instanceCount: recurringInstances.length };
}

export function calculateTaskEarnings(task: ITask): number {
  if (!task.isWorkTask || !task.rate || task.status !== "done") return 0;
  if (task.paymentType === "hour") {
    // Priority: totalWorkTime (actual) > estimatedTime (declared) > timeLogs fallback
    let effectiveMs = task.totalWorkTime || 0;
    if (effectiveMs <= 0 && task.estimatedTime && task.estimatedTime > 0) {
      effectiveMs = task.estimatedTime * 60000;
    }
    if (effectiveMs <= 0) {
      const allLogs = get(timeLogs);
      effectiveMs = allLogs.filter(l => l.taskId === task.id).reduce((s, l) => s + l.duration, 0);
    }
    if (effectiveMs <= 0) return 0;

    const totalHours = effectiveMs / 3600000;
    const overtimeStart = task.overtimeStart || 0;
    const overtimeMultiplier = task.overtimeMultiplier || 1;

    if (overtimeStart > 0 && overtimeMultiplier > 1 && totalHours > overtimeStart) {
      const regularHours = overtimeStart;
      const overtimeHours = totalHours - overtimeStart;
      return Math.round(task.rate * (regularHours + overtimeHours * overtimeMultiplier));
    }

    return Math.round(task.rate * totalHours);
  }
  if (task.paymentType === "day") {
    return task.rate;
  }
  return 0;
}

export function getEarningsForMonth(year: number, month: number): number {
  const allTasks = get(tasks);
  return allTasks
    .filter((t) => {
      if (!t.isWorkTask || !t.rate || t.status !== "done") return false;
      const match = /^day-(\d{4})-(\d{2})/.exec(t.dateUID);
      if (!match) return false;
      return parseInt(match[1]) === year && parseInt(match[2]) === month;
    })
    .reduce((sum, t) => sum + calculateTaskEarnings(t), 0);
}

export function getEarningsForYear(year: number): number {
  const allTasks = get(tasks);
  return allTasks
    .filter((t) => {
      if (!t.isWorkTask || !t.rate || t.status !== "done") return false;
      const match = /^day-(\d{4})/.exec(t.dateUID);
      if (!match) return false;
      return parseInt(match[1]) === year;
    })
    .reduce((sum, t) => sum + calculateTaskEarnings(t), 0);
}

export function getMonthlyEarningsForYear(year: number): { month: number; amount: number }[] {
  const result: { month: number; amount: number }[] = [];
  for (let m = 1; m <= 12; m++) {
    result.push({ month: m, amount: getEarningsForMonth(year, m) });
  }
  return result;
}

export function calculateExpectedTaskEarnings(task: ITask, avgTimeMs?: number): number {
  if (!task.isWorkTask || !task.rate) return 0;
  if (task.paymentType === "hour") {
    const timeMs = (task.estimatedTime && task.estimatedTime > 0 ? task.estimatedTime * 60000 : null) || avgTimeMs || 0;
    const hours = timeMs / 3600000;
    return Math.round(task.rate * hours);
  }
  if (task.paymentType === "day") {
    return task.rate;
  }
  return 0;
}

export function getExpectedEarningsForMonth(year: number, month: number): number {
  const allTasks = get(tasks);
  const monthTasks = allTasks.filter((t) => {
    if (!t.isWorkTask || !t.rate) return false;
    const match = /^day-(\d{4})-(\d{2})/.exec(t.dateUID);
    if (!match) return false;
    return parseInt(match[1]) === year && parseInt(match[2]) === month;
  });

  if (monthTasks.length === 0) return 0;

  // Calculate average time per project for tasks without estimate
  const projectAvgTime = new Map<string, { total: number; count: number }>();
  const doneWithTime = allTasks.filter(
    (t) => t.isWorkTask && t.paymentType === "hour" && t.totalWorkTime && t.totalWorkTime > 0
  );
  for (const t of doneWithTime) {
    const key = t.projectId || "__none__";
    const existing = projectAvgTime.get(key) || { total: 0, count: 0 };
    existing.total += t.totalWorkTime;
    existing.count += 1;
    projectAvgTime.set(key, existing);
  }
  const avgByProject = new Map<string, number>();
  for (const [key, val] of projectAvgTime) {
    avgByProject.set(key, val.total / val.count);
  }

  let total = 0;
  for (const task of monthTasks) {
    const avgTime = task.projectId ? avgByProject.get(task.projectId) : undefined;
    total += calculateExpectedTaskEarnings(task, avgTime);
  }
  return total;
}

// --- Checklist CRUD ---

export function addChecklistItem(taskId: string, title: string): IChecklistItem {
  const items = get(checklists).filter((c) => c.taskId === taskId);
  const item: IChecklistItem = {
    id: generateId(),
    taskId,
    title,
    checked: false,
    sortOrder: items.length,
    updatedAt: Date.now(),
  };
  checklists.update((current) => [...current, item]);
  debouncedSave();
  return item;
}

export function updateChecklistItem(id: string, changes: Partial<IChecklistItem>): void {
  checklists.update((current) =>
    current.map((c) => (c.id === id ? { ...c, ...changes, updatedAt: Date.now() } : c))
  );
  debouncedSave();
}

export function toggleChecklistItem(id: string): void {
  checklists.update((current) =>
    current.map((c) => (c.id === id ? { ...c, checked: !c.checked, updatedAt: Date.now() } : c))
  );
  debouncedSave();
}

export function removeChecklistItem(id: string): void {
  checklists.update((current) => current.filter((c) => c.id !== id));
  debouncedSave();
}

export function removeChecklistForTask(taskId: string): void {
  checklists.update((current) => current.filter((c) => c.taskId !== taskId));
  debouncedSave();
}

export function getChecklistForTask(taskId: string): IChecklistItem[] {
  return get(checklists)
    .filter((c) => c.taskId === taskId)
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

/** Replace the task checklist with the given titles (keeps checked state for matching titles). */
export function setChecklistForTask(taskId: string, titles: string[]): void {
  const trimmed = titles.map((t) => t.trim()).filter(Boolean);
  const existing = get(checklists).filter((c) => c.taskId === taskId);
  const next: IChecklistItem[] = trimmed.map((title, i) => {
    const prev = existing.find((c) => c.title === title);
    return prev
      ? { ...prev, title, sortOrder: i, updatedAt: Date.now() }
      : {
          id: generateId(),
          taskId,
          title,
          checked: false,
          sortOrder: i,
          updatedAt: Date.now(),
        };
  });
  checklists.update((current) => [
    ...current.filter((c) => c.taskId !== taskId),
    ...next,
  ]);
  debouncedSave();
}
