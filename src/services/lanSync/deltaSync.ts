/**
 * Git-like delta sync core (pure functions — no Obsidian / HTTP imports).
 *
 * Splits the sync state into four independent revision modules (`tasks`,
 * `habits`, `finance`, `events`), hashes each deterministically, and merges a
 * client's minimal push delta so:
 *  - no-op rounds do zero merge and zero `calendar-data/` writes;
 *  - push rounds only touch & persist the changed module(s);
 *  - responses only include modules the client doesn't already have.
 */

import {
  RECORD_COLLECTIONS,
  RECORD_TS,
  SYNC_MODULES,
  SYNC_SCHEMA,
  UNION_COLLECTIONS,
  noteContentHash,
  type AnyCollectionName,
  type DeltaSyncModulePayload,
  type DeltaSyncPush,
  type RecordCollectionName,
  type RemovedIds,
  type SyncModuleName,
  type SyncState,
  type Tombstone,
  type UnionCollectionName,
  type WireRecord,
} from "./protocol";
import {
  inferDeletionTombstones,
  mergeMonths,
  mergeRecords,
  pruneTombstones,
  unionStrings,
  unionTombstones,
  type BaseIndex,
} from "./recordMerge";

export const TASK_RECORD_COLS = [
  "tasks",
  "projects",
  "timeLogs",
  "checklists",
  "kanbanBoards",
] as const satisfies readonly RecordCollectionName[];

export const HABIT_RECORD_COLS = [
  "habits",
  "habitLogs",
] as const satisfies readonly RecordCollectionName[];

export const FINANCE_UNION_COLS = [
  "expenseCategories",
  "manualIncomes",
] as const satisfies readonly UnionCollectionName[];

export const EVENT_UNION_COLS = [
  "customEvents",
] as const satisfies readonly UnionCollectionName[];

const TASK_COL_SET = new Set<string>(TASK_RECORD_COLS);
const HABIT_COL_SET = new Set<string>(HABIT_RECORD_COLS);
const FINANCE_COL_SET = new Set<string>(FINANCE_UNION_COLS);
const EVENT_COL_SET = new Set<string>(EVENT_UNION_COLS);

/** Deterministic key-sorted JSON stringify (key order never changes hashes). */
export function canonicalStringify(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => canonicalStringify(v)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return (
    "{" +
    keys.map((k) => JSON.stringify(k) + ":" + canonicalStringify(obj[k])).join(",") +
    "}"
  );
}

/** Stable short content hash (cyrb53x2 base36). */
export function hashValue(value: unknown): string {
  return noteContentHash(canonicalStringify(value));
}

/** Extract "YYYY-MM-DD" from any dateUID form ("day-YYYY-MM-DDT00:00:00+03:00", etc.). */
export function ymdFromUID(dateUID: unknown): string | null {
  if (typeof dateUID !== "string") return null;
  const m = /(\d{4}-\d{2}-\d{2})/.exec(dateUID);
  return m ? m[1] : null;
}

/** Deterministic ID for a recurring occurrence: identical on phone and PC. */
export function recurringInstanceId(rootId: string, ymd: string): string {
  return `rec-${rootId}-${ymd}`;
}

function resolveSeriesRootId(byId: Map<string, WireRecord>, task: WireRecord): string {
  let cur = task;
  const seen = new Set<string>([cur.id]);
  for (let depth = 0; depth < 10; depth++) {
    if (!cur.isRecurringInstance || typeof cur.parentTaskId !== "string" || !cur.parentTaskId) {
      return cur.id;
    }
    if (seen.has(cur.parentTaskId)) return cur.parentTaskId;
    seen.add(cur.parentTaskId);
    const parent = byId.get(cur.parentTaskId);
    if (!parent) return cur.parentTaskId;
    cur = parent;
  }
  return cur.id;
}

function statusRank(status: unknown): number {
  switch (status) {
    case "done":
      return 4;
    case "progress":
    case "paused":
      return 3;
    case "todo":
      return 1;
    default:
      return 0;
  }
}

/**
 * Collapse duplicate recurring instances sharing the exact same (seriesRoot, YYYY-MM-DD)
 * that were generated with different random IDs before syncing. Non-recurring tasks
 * are never touched.
 */
export function dedupRecurringInstances(tasks: WireRecord[]): {
  tasks: WireRecord[];
  changed: boolean;
} {
  const byId = new Map<string, WireRecord>();
  for (const t of tasks) {
    if (t && t.id) byId.set(t.id, t);
  }

  const groups = new Map<string, WireRecord[]>();
  for (const t of tasks) {
    if (!t || !t.id) continue;
    if (t.isRecurringInstance !== true) continue;
    if (typeof t.parentTaskId !== "string" || !t.parentTaskId) continue;
    const ymd = ymdFromUID(t.dateUID);
    if (!ymd) continue;
    const rootId = resolveSeriesRootId(byId, t);
    const key = `${rootId}::${ymd}`;
    const list = groups.get(key);
    if (list) list.push(t);
    else groups.set(key, [t]);
  }

  const dropIds = new Set<string>();
  for (const [key, list] of groups) {
    if (list.length <= 1) continue;
    const [rootId, ymd] = key.split("::");
    const detId = recurringInstanceId(rootId, ymd);
    const winner = [...list].sort((a, b) => {
      const sr = statusRank(b.status) - statusRank(a.status);
      if (sr !== 0) return sr;
      const wt = (Number(b.totalWorkTime) || 0) - (Number(a.totalWorkTime) || 0);
      if (wt !== 0) return wt;
      const da = a.id === detId ? 1 : 0;
      const db = b.id === detId ? 1 : 0;
      if (db !== da) return db - da;
      return (Number(b.updatedAt) || Number(b.createdAt) || 0) - (Number(a.updatedAt) || Number(a.createdAt) || 0);
    })[0];
    for (const item of list) {
      if (item.id !== winner.id) dropIds.add(item.id);
    }
  }

  if (dropIds.size === 0) return { tasks, changed: false };
  return { tasks: tasks.filter((t) => !dropIds.has(t.id)), changed: true };
}

function tombstonesForModule(tombstones: Tombstone[], mod: SyncModuleName): Tombstone[] {
  return tombstones.filter((t) => {
    if (!t || !t.id) return false;
    if (mod === "tasks") return TASK_COL_SET.has(t.module);
    if (mod === "habits") return HABIT_COL_SET.has(t.module);
    if (mod === "finance") return FINANCE_COL_SET.has(t.module);
    return EVENT_COL_SET.has(t.module);
  });
}

/** Compute per-module deterministic revision hashes (ignores `generatedAt`). */
export function moduleRevs(
  state: SyncState,
  tombstones: Tombstone[],
): Record<SyncModuleName, string> {
  return {
    tasks: hashValue({
      records: {
        tasks: state.records.tasks ?? [],
        projects: state.records.projects ?? [],
        timeLogs: state.records.timeLogs ?? [],
        checklists: state.records.checklists ?? [],
        kanbanBoards: state.records.kanbanBoards ?? [],
      },
      tombstones: tombstonesForModule(tombstones, "tasks"),
    }),
    habits: hashValue({
      records: {
        habits: state.records.habits ?? [],
        habitLogs: state.records.habitLogs ?? [],
      },
      tombstones: tombstonesForModule(tombstones, "habits"),
    }),
    finance: hashValue({
      financeMonths: state.financeMonths ?? {},
      expenseCategories: state.unions.expenseCategories ?? [],
      manualIncomes: state.unions.manualIncomes ?? [],
      incomeCategories: state.incomeCategories ?? [],
      tombstones: tombstonesForModule(tombstones, "finance"),
    }),
    events: hashValue({
      customEvents: state.unions.customEvents ?? [],
      tombstones: tombstonesForModule(tombstones, "events"),
    }),
  };
}

/** Slice one logical module out of the full state. */
export function extractModulePayload(
  state: SyncState,
  tombstones: Tombstone[],
  mod: SyncModuleName,
): DeltaSyncModulePayload {
  const tombs = tombstonesForModule(tombstones, mod);
  if (mod === "tasks") {
    return {
      records: {
        tasks: state.records.tasks ?? [],
        projects: state.records.projects ?? [],
        timeLogs: state.records.timeLogs ?? [],
        checklists: state.records.checklists ?? [],
        kanbanBoards: state.records.kanbanBoards ?? [],
      },
      tombstones: tombs,
    };
  }
  if (mod === "habits") {
    return {
      records: {
        habits: state.records.habits ?? [],
        habitLogs: state.records.habitLogs ?? [],
      },
      tombstones: tombs,
    };
  }
  if (mod === "finance") {
    return {
      financeMonths: state.financeMonths ?? {},
      unions: {
        expenseCategories: state.unions.expenseCategories ?? [],
        manualIncomes: state.unions.manualIncomes ?? [],
      },
      incomeCategories: state.incomeCategories ?? [],
      tombstones: tombs,
    };
  }
  return {
    unions: {
      customEvents: state.unions.customEvents ?? [],
    },
    tombstones: tombs,
  };
}

/** True when the client push carries any record, month, category, tombstone, or deletion. */
export function hasPushChanges(push?: DeltaSyncPush, removedIds?: RemovedIds): boolean {
  if (push) {
    if (push.records) {
      for (const list of Object.values(push.records)) {
        if (Array.isArray(list) && list.length > 0) return true;
      }
    }
    if (push.unions) {
      for (const list of Object.values(push.unions)) {
        if (Array.isArray(list) && list.length > 0) return true;
      }
    }
    if (push.financeMonths && Object.keys(push.financeMonths).length > 0) return true;
    if (push.tombstones && push.tombstones.length > 0) return true;
    if (push.incomeCategories !== undefined) return true;
  }
  if (removedIds) {
    for (const list of Object.values(removedIds)) {
      if (Array.isArray(list) && list.length > 0) return true;
    }
  }
  return false;
}

function modulesTouchedBy(push?: DeltaSyncPush, removedIds?: RemovedIds): Set<SyncModuleName> {
  const out = new Set<SyncModuleName>();
  const mark = (col: AnyCollectionName) => {
    if (TASK_COL_SET.has(col)) out.add("tasks");
    else if (HABIT_COL_SET.has(col)) out.add("habits");
    else if (FINANCE_COL_SET.has(col)) out.add("finance");
    else if (EVENT_COL_SET.has(col)) out.add("events");
  };
  if (push?.records) {
    for (const [col, list] of Object.entries(push.records)) {
      if (Array.isArray(list) && list.length > 0) mark(col as AnyCollectionName);
    }
  }
  if (push?.unions) {
    for (const [col, list] of Object.entries(push.unions)) {
      if (Array.isArray(list) && list.length > 0) mark(col as AnyCollectionName);
    }
  }
  if (push?.financeMonths && Object.keys(push.financeMonths).length > 0) out.add("finance");
  if (push?.incomeCategories !== undefined) out.add("finance");
  if (push?.tombstones) {
    for (const t of push.tombstones) {
      if (t && t.module) mark(t.module as AnyCollectionName);
    }
  }
  if (removedIds) {
    for (const [col, list] of Object.entries(removedIds)) {
      if (Array.isArray(list) && list.length > 0) mark(col as AnyCollectionName);
    }
  }
  return out;
}

function recordMatches(a: WireRecord | undefined, b: WireRecord | undefined): boolean {
  if (!a || !b) return false;
  return canonicalStringify(a) === canonicalStringify(b);
}

/**
 * Tombstone-aware union merge for union collections (`customEvents`,
 * `expenseCategories`, `manualIncomes`). Handles explicit `removedIds` and
 * tracks whether the server copy/tombstone overrode any pushed record.
 */
export function mergeUnionRecords(input: {
  ours: WireRecord[];
  theirs: WireRecord[];
  tombstones: Tombstone[];
  removedIds?: string[];
  module: string;
  now: number;
}): { merged: WireRecord[]; tombstones: Tombstone[]; overridden: boolean } {
  const ourById = new Map(input.ours.filter((r) => r && r.id).map((r) => [r.id, r]));
  const theirById = new Map(input.theirs.filter((r) => r && r.id).map((r) => [r.id, r]));
  const tombById = new Map(input.tombstones.map((t) => [t.id, t]));
  let overridden = false;

  for (const id of input.removedIds ?? []) {
    if (!id) continue;
    if (!tombById.has(id)) tombById.set(id, { id, deletedAt: input.now, module: input.module });
    ourById.delete(id);
  }

  const ids = new Set<string>([...ourById.keys(), ...theirById.keys()]);
  const merged: WireRecord[] = [];

  for (const id of ids) {
    const o = ourById.get(id);
    const t = theirById.get(id);
    const tomb = tombById.get(id);

    if (tomb) {
      const survivor = o ?? t;
      const ts = survivor
        ? (typeof survivor.updatedAt === "number" ? survivor.updatedAt : typeof survivor.createdAt === "number" ? survivor.createdAt : 0)
        : 0;
      if (survivor && ts > tomb.deletedAt) {
        merged.push(survivor);
        tombById.delete(id);
      } else if (t) {
        overridden = true;
      }
      continue;
    }

    if (o && t) {
      const oTs = typeof o.updatedAt === "number" ? o.updatedAt : 0;
      const tTs = typeof t.updatedAt === "number" ? t.updatedAt : 0;
      const winner = tTs > oTs ? t : o;
      merged.push(winner);
      if (!recordMatches(winner, t)) overridden = true;
    } else if (o) {
      merged.push(o);
    } else if (t) {
      merged.push(t);
    }
  }

  return { merged, tombstones: [...tombById.values()], overridden };
}

export interface MergeDeltaPushInput {
  ours: SyncState;
  push?: DeltaSyncPush;
  removedIds?: RemovedIds;
  tombstones: Tombstone[];
  baseIndex?: BaseIndex;
  sinceRevs?: Partial<Record<SyncModuleName, string>>;
  now: number;
}

export interface MergeDeltaPushResult {
  state: SyncState;
  tombstones: Tombstone[];
  revs: Record<SyncModuleName, string>;
  /** Modules whose server state actually changed — only these persist to calendar-data/. */
  changedModules: Set<SyncModuleName>;
  /** Modules to send back to the client (omitted when client already converged). */
  modulesToSend: Partial<Record<SyncModuleName, DeltaSyncModulePayload>>;
  /** True when neither side changed any module and nothing needs writing or pulling. */
  unchanged: boolean;
}

/**
 * Core git-like delta merge:
 *  - no-op fast path (zero merge when push is empty and all `sinceRevs` match);
 *  - merges only modules touched by `push`/`removedIds`;
 *  - returns ONLY modules where server changed independently or overrode the push.
 */
export function mergeDeltaPush(input: MergeDeltaPushInput): MergeDeltaPushResult {
  const { ours, push, removedIds, sinceRevs, now } = input;
  const revsBefore = moduleRevs(ours, input.tombstones);

  // Fast path: nothing pushed from client
  if (!hasPushChanges(push, removedIds)) {
    const modulesToSend: Partial<Record<SyncModuleName, DeltaSyncModulePayload>> = {};
    for (const mod of SYNC_MODULES) {
      if (!sinceRevs?.[mod] || sinceRevs[mod] !== revsBefore[mod]) {
        modulesToSend[mod] = extractModulePayload(ours, input.tombstones, mod);
      }
    }
    return {
      state: ours,
      tombstones: input.tombstones,
      revs: revsBefore,
      changedModules: new Set(),
      modulesToSend,
      unchanged: Object.keys(modulesToSend).length === 0,
    };
  }

  const pushedModules = modulesTouchedBy(push, removedIds);
  const nextRecords: SyncState["records"] = { ...ours.records };
  const nextUnions: SyncState["unions"] = { ...ours.unions };
  let nextIncomeCategories = [...(ours.incomeCategories ?? [])];
  let nextFinanceMonths = { ...(ours.financeMonths ?? {}) };

  const collectedTombs: Tombstone[] = [];
  const recordModules = new Set<string>(RECORD_COLLECTIONS);
  const unionModules = new Set<string>(UNION_COLLECTIONS);
  for (const t of input.tombstones) {
    if (!recordModules.has(t.module) && !unionModules.has(t.module)) collectedTombs.push(t);
  }

  const overridden: Record<SyncModuleName, boolean> = {
    tasks: false,
    habits: false,
    finance: false,
    events: false,
  };

  // 1. Record collections in touched modules (tasks / habits)
  for (const col of RECORD_COLLECTIONS) {
    const mod: SyncModuleName = TASK_COL_SET.has(col) ? "tasks" : "habits";
    if (!pushedModules.has(mod)) continue;

    const oursCol = ours.records[col] ?? [];
    const pushedCol = push?.records?.[col] ?? [];
    const rem = removedIds?.[col];
    if (pushedCol.length === 0 && (!rem || rem.length === 0)) continue;

    const inferred = inferDeletionTombstones({
      base: input.baseIndex?.[col] ?? {},
      current: oursCol,
      pushed: pushedCol,
      timestampOf: RECORD_TS[col],
      module: col,
      now,
    });

    const r = mergeRecords({
      ours: oursCol,
      theirs: pushedCol,
      tombstones: [...input.tombstones.filter((t) => t.module === col), ...inferred],
      removedIds: rem,
      module: col,
      timestampOf: RECORD_TS[col],
      now,
    });
    nextRecords[col] = r.merged;
    collectedTombs.push(...r.tombstones);

    const mergedById = new Map(r.merged.map((m) => [m.id, m]));
    for (const p of pushedCol) {
      const m = mergedById.get(p.id);
      if (!recordMatches(m, p)) {
        overridden[mod] = true;
        break;
      }
    }
  }

  // 2. Deduplicate recurring task instances in tasks module
  if (pushedModules.has("tasks")) {
    const deduped = dedupRecurringInstances(nextRecords.tasks ?? []);
    if (deduped.changed) {
      nextRecords.tasks = deduped.tasks;
      overridden.tasks = true;
    }
  }

  // 3. Union collections in touched modules (events / finance)
  for (const col of UNION_COLLECTIONS) {
    const mod: SyncModuleName = FINANCE_COL_SET.has(col) ? "finance" : "events";
    if (!pushedModules.has(mod)) continue;

    const pushedCol = push?.unions?.[col];
    const rem = removedIds?.[col];
    if ((!pushedCol || pushedCol.length === 0) && (!rem || rem.length === 0)) continue;

    const r = mergeUnionRecords({
      ours: ours.unions[col] ?? [],
      theirs: pushedCol ?? [],
      tombstones: input.tombstones.filter((t) => t.module === col),
      removedIds: rem,
      module: col,
      now,
    });
    nextUnions[col] = r.merged;
    collectedTombs.push(...r.tombstones);
    if (r.overridden) overridden[mod] = true;
  }

  // 4. Finance months & income categories
  if (pushedModules.has("finance")) {
    if (push?.financeMonths && Object.keys(push.financeMonths).length > 0) {
      const beforeMonths = ours.financeMonths ?? {};
      nextFinanceMonths = mergeMonths(beforeMonths, push.financeMonths);
      for (const [k, pushedMonth] of Object.entries(push.financeMonths)) {
        if (!recordMatches(nextFinanceMonths[k] as unknown as WireRecord, pushedMonth as unknown as WireRecord)) {
          overridden.finance = true;
          break;
        }
      }
    }
    if (push?.incomeCategories !== undefined) {
      nextIncomeCategories = unionStrings(ours.incomeCategories ?? [], push.incomeCategories);
      const serverSet = new Set(ours.incomeCategories ?? []);
      if (push.incomeCategories.some((c) => !serverSet.has(c) && !nextIncomeCategories.includes(c))) {
        overridden.finance = true;
      }
    }
  }

  const nextTombs = pruneTombstones(unionTombstones(collectedTombs, []), now);
  const mergedState: SyncState = {
    schema: SYNC_SCHEMA,
    generatedAt: now,
    records: nextRecords,
    unions: nextUnions,
    incomeCategories: nextIncomeCategories,
    financeMonths: nextFinanceMonths,
    tombstones: [],
  };

  const revsAfter = moduleRevs(mergedState, nextTombs);
  const changedModules = new Set<SyncModuleName>();
  const modulesToSend: Partial<Record<SyncModuleName, DeltaSyncModulePayload>> = {};

  for (const mod of SYNC_MODULES) {
    if (revsAfter[mod] !== revsBefore[mod]) {
      changedModules.add(mod);
    }
    const clientBehind = !sinceRevs?.[mod] || sinceRevs[mod] !== revsBefore[mod];
    if (clientBehind || overridden[mod]) {
      modulesToSend[mod] = extractModulePayload(mergedState, nextTombs, mod);
    }
  }

  return {
    state: mergedState,
    tombstones: nextTombs,
    revs: revsAfter,
    changedModules,
    modulesToSend,
    unchanged: changedModules.size === 0 && Object.keys(modulesToSend).length === 0,
  };
}
