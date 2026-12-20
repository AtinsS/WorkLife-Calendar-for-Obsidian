/**
 * Mapping between the plugin's runtime stores and the LAN-sync wire state.
 *
 * The wire state is a flattened view of the same collections the app's
 * syncService exchanges over calendar-data files — the channel replaces the
 * files, the shapes stay identical.
 *
 * Read: live plugin stores (authoritative while Obsidian is open).
 * Write: merged result → plugin stores → their debounced saves persist to
 * calendar-data/ (Syncthing fallback stays coherent).
 */

import { get } from "svelte/store";
import type CalendarPlugin from "../../main";
import {
  tasks,
  projects,
  timeLogs,
  checklists,
  kanbanBoards,
  immediateSave as immediateTaskSave,
} from "../../task-tracker/stores";
import type { ITask, IProject, TimeLog, IChecklistItem, IKanbanBoard } from "../../task-tracker/types";
import { habits, habitLogs, immediateSave as immediateHabitSave } from "../../habit-tracker/stores";
import type { IHabit, IHabitLog } from "../../habit-tracker/types";
import {
  customEventsStore,
  saveCustomEvents,
  type ICustomEvent,
} from "../customEvents";
import {
  financeData,
  immediateFinanceSave,
  getCustomExpenseCategories,
  saveCustomExpenseCategories,
} from "../../finance/storage";
import type { ExpenseCategoryDef } from "../../finance/expenseCategories";
import {
  financialAnalyticsData,
  immediateAnalyticsSave,
  type ManualIncomeSource,
} from "../../finance/financialAnalyticsStorage";
import {
  emptyState,
  type SyncModuleName,
  type SyncState,
  type Tombstone,
  type WireRecord,
} from "./protocol";

// module name ↔ collection: tombstones live inside the two tracker files
const TASK_TOMBSTONE_MODULES = new Set(["tasks", "projects", "timeLogs", "checklists", "kanbanBoards"]);
const HABIT_TOMBSTONE_MODULES = new Set(["habits", "habitLogs"]);

/** Snapshot the plugin's live stores into a wire state. */
export function readStateFromStores(): SyncState {
  const state = emptyState();
  state.records.tasks = get(tasks) as unknown as WireRecord[];
  state.records.projects = get(projects) as unknown as WireRecord[];
  state.records.timeLogs = get(timeLogs) as unknown as WireRecord[];
  state.records.checklists = get(checklists) as unknown as WireRecord[];
  state.records.kanbanBoards = get(kanbanBoards) as unknown as WireRecord[];
  state.records.habits = get(habits) as unknown as WireRecord[];
  state.records.habitLogs = get(habitLogs) as unknown as WireRecord[];

  state.unions.customEvents = get(customEventsStore) as unknown as WireRecord[];
  state.unions.expenseCategories = getCustomExpenseCategories() as unknown as WireRecord[];
  state.unions.manualIncomes = (get(financialAnalyticsData).manualIncomeSources ??
    []) as unknown as WireRecord[];
  state.incomeCategories = get(financialAnalyticsData).incomeCategories ?? [];

  const fd = get(financeData) ?? {};
  for (const [k, v] of Object.entries(fd)) {
    if (k.startsWith("_")) continue; // _archive / _expenseCategories — not months
    if (v && typeof v === "object") state.financeMonths[k] = v as unknown as Record<string, unknown>;
  }
  return state;
}

export interface StoreWriteResult {
  /** True when the plugin UI should reload (foreign records landed). */
  reload: boolean;
}

export interface ApplyStateOptions {
  /**
   * Restrict writes & calendar-data/ flushes to ONLY the listed modules.
   * When omitted, all four modules are written (v1 compatibility).
   */
  changedModules?: ReadonlySet<SyncModuleName> | readonly SyncModuleName[];
}

/**
 * Apply a merged wire state to the plugin stores (and let their debounced
 * saves persist to calendar-data/).
 */
export async function applyStateToStores(
  state: SyncState,
  plugin: CalendarPlugin,
  opts?: ApplyStateOptions,
): Promise<StoreWriteResult> {
  const allow = (mod: SyncModuleName): boolean => {
    if (!opts?.changedModules) return true;
    if (opts.changedModules instanceof Set) return opts.changedModules.has(mod);
    return (opts.changedModules as readonly SyncModuleName[]).includes(mod);
  };

  let wroteAny = false;

  if (allow("tasks")) {
    tasks.set((state.records.tasks ?? []) as unknown as ITask[]);
    projects.set((state.records.projects ?? []) as unknown as IProject[]);
    timeLogs.set((state.records.timeLogs ?? []) as unknown as TimeLog[]);
    checklists.set((state.records.checklists ?? []) as unknown as IChecklistItem[]);
    kanbanBoards.set((state.records.kanbanBoards ?? []) as unknown as IKanbanBoard[]);
    immediateTaskSave();
    wroteAny = true;
  }

  if (allow("habits")) {
    habits.set((state.records.habits ?? []) as unknown as IHabit[]);
    habitLogs.set((state.records.habitLogs ?? []) as unknown as IHabitLog[]);
    immediateHabitSave();
    wroteAny = true;
  }

  if (allow("events")) {
    customEventsStore.set((state.unions.customEvents ?? []) as unknown as ICustomEvent[]);
    await saveCustomEvents(plugin, get(customEventsStore));
    wroteAny = true;
  }

  if (allow("finance")) {
    const fd = get(financeData) ?? {};
    const nextFinance: Record<string, unknown> = {};
    // keep non-month extras (e.g. _archive) from the live module
    for (const [k, v] of Object.entries(fd)) if (k.startsWith("_")) nextFinance[k] = v;
    for (const [k, v] of Object.entries(state.financeMonths ?? {})) nextFinance[k] = v;
    financeData.set(nextFinance as never);
    await immediateFinanceSave();
    saveCustomExpenseCategories(
      (state.unions.expenseCategories ?? []) as unknown as ExpenseCategoryDef[],
    );

    const fa = get(financialAnalyticsData);
    financialAnalyticsData.set({
      ...fa,
      manualIncomeSources: (state.unions.manualIncomes ?? []) as unknown as ManualIncomeSource[],
      incomeCategories: state.incomeCategories ?? [],
    });
    await immediateAnalyticsSave();
    wroteAny = true;
  }

  return { reload: wroteAny };
}

/**
 * Force every module to persist its current state to calendar-data/ right
 * now (dtw-bar «Синхронизировать сейчас»). Mirrors the save side of
 * applyStateToStores without touching the stores themselves.
 */
export async function flushAllToFiles(plugin: CalendarPlugin): Promise<void> {
  immediateTaskSave();
  immediateHabitSave();
  await saveCustomEvents(plugin, get(customEventsStore));
  await immediateFinanceSave();
  saveCustomExpenseCategories(getCustomExpenseCategories());
  await immediateAnalyticsSave();
}

/** Split wire tombstones into the two tracker-file groups the app expects. */
export function splitTombstonesForFiles(tombstones: Tombstone[]): {
  taskTombstones: Tombstone[];
  habitTombstones: Tombstone[];
} {
  const taskTombstones: Tombstone[] = [];
  const habitTombstones: Tombstone[] = [];
  for (const t of tombstones ?? []) {
    if (HABIT_TOMBSTONE_MODULES.has(t.module)) habitTombstones.push(t);
    else if (TASK_TOMBSTONE_MODULES.has(t.module)) taskTombstones.push(t);
  }
  return { taskTombstones, habitTombstones };
}

/** Collect tombstones from the two tracker module groups into one wire list. */
export function joinTombstones(taskTombstones: Tombstone[], habitTombstones: Tombstone[]): Tombstone[] {
  return [...(taskTombstones ?? []), ...(habitTombstones ?? [])];
}

export { TASK_TOMBSTONE_MODULES, HABIT_TOMBSTONE_MODULES };
