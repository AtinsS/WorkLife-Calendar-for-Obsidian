/**
 * Record-level merge for the LAN-sync channel (server side).
 *
 * Mirrors the app's record-level merge rules (worklife-app `src/data/merge.ts`)
 * minus the file-flavoured heuristics — over a direct channel both sides speak
 * tombstones explicitly:
 *
 *  - same id on both sides → the newer `updatedAt` wins (ties → server/ours);
 *  - record only on one side → kept (concurrent creates survive);
 *  - tombstone drops the record — unless it was edited AFTER the deletion
 *    (edit resurrects and cancels the tombstone);
 *  - explicit `removedIds` → new tombstones;
 *  - ids that vanished from the server state since the last round
 *    (`baseIndex`) are inferred as deletions — the plugin deletes records
 *    without writing tombstones. A record the client edited within the grace
 *    window is never inferred as deleted (stale-store save race).
 *
 * Pure functions — no IO.
 */

import {
  RECORD_COLLECTIONS,
  RECORD_TS,
  SYNC_SCHEMA,
  type RecordCollectionName,
  type RemovedIds,
  type SyncState,
  type Tombstone,
  type UnionCollectionName,
  type WireRecord,
} from "./protocol";

/** Tombstones older than this are pruned on merge. */
export const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * A record pushed within this window is never treated as inferred-deleted.
 * Mirrors the app's `DELETE_INFER_GRACE_MS` (mark-done / quick-add vs a stale
 * plugin store save that briefly drops foreign records).
 */
export const RECENT_EDIT_GRACE_MS = 6 * 60 * 60 * 1000;

function ts(n: number | undefined | null): number {
  return typeof n === "number" && Number.isFinite(n) ? n : 0;
}

/** Union of tombstone lists by id — the newest deletion wins. */
export function unionTombstones(a: Tombstone[], b: Tombstone[]): Tombstone[] {
  const byId = new Map<string, Tombstone>();
  for (const t of [...a, ...b]) {
    if (!t || !t.id) continue;
    const prev = byId.get(t.id);
    if (!prev || ts(t.deletedAt) >= ts(prev.deletedAt)) byId.set(t.id, t);
  }
  return [...byId.values()];
}

/** Drop tombstones older than the TTL. */
export function pruneTombstones(list: Tombstone[], now: number): Tombstone[] {
  const cutoff = now - TOMBSTONE_TTL_MS;
  return list.filter((t) => ts(t.deletedAt) > cutoff);
}

export interface MergeRecordsInput {
  ours: WireRecord[];
  theirs: WireRecord[];
  /** Effective tombstones for this module (server + client + inferred). */
  tombstones: Tombstone[];
  removedIds?: string[];
  module: string;
  timestampOf: (r: WireRecord) => number;
  now: number;
}

export interface MergeRecordsResult {
  merged: WireRecord[];
  /** Input tombstones + those created for `removedIds`, resurrects removed. */
  tombstones: Tombstone[];
  /** True when foreign records made it into `merged` — the caller should reload. */
  pulledForeign: boolean;
}

/** Tombstone-aware record merge for one collection. */
export function mergeRecords(input: MergeRecordsInput): MergeRecordsResult {
  const { ours, theirs, module, timestampOf, now } = input;

  const ourById = new Map(ours.map((r) => [r.id, r]));
  const theirById = new Map(theirs.map((r) => [r.id, r]));
  const tombById = new Map(input.tombstones.map((t) => [t.id, t]));

  const addTombstone = (id: string) => {
    if (!id || tombById.has(id)) return;
    tombById.set(id, { id, deletedAt: now, module });
  };

  // explicit deletions from the client
  for (const id of input.removedIds ?? []) {
    addTombstone(id);
    ourById.delete(id);
  }

  const ids = new Set<string>([...ourById.keys(), ...theirById.keys()]);
  const merged: WireRecord[] = [];
  let pulledForeign = false;

  const keep = (o: WireRecord | undefined, t: WireRecord | undefined) => {
    // newer wins; ties → ours (server) to stay stable across rounds
    const winner: WireRecord = o && t ? (timestampOf(t) > timestampOf(o) ? t : o) : (o ?? t ?? { id: "" });
    merged.push(winner);
    if (winner === t && (!o || t !== o)) pulledForeign = true;
    return winner;
  };

  for (const id of ids) {
    const o = ourById.get(id);
    const t = theirById.get(id);
    const tomb = tombById.get(id);

    // 1) tombstone wins unless the record was edited after the deletion —
    //    judged on the newest of the two copies (a fresh client edit beats an
    //    older server copy and resurrects).
    if (tomb) {
      const winner = o && t ? (timestampOf(t) > timestampOf(o) ? t : o) : (o ?? t);
      if (winner && timestampOf(winner) > ts(tomb.deletedAt)) {
        keep(o, t);
        tombById.delete(id); // resurrected — the deletion is undone
      }
      continue;
    }

    // 2) both sides → newest wins; one side → keep it
    keep(o, t);
  }

  return { merged, tombstones: [...tombById.values()], pulledForeign };
}

/** Union by id; on conflict the server copy wins (stable across rounds). */
export function unionById(ours: WireRecord[], theirs: WireRecord[]): WireRecord[] {
  const byId = new Map<string, WireRecord>();
  for (const t of theirs) if (t && t.id) byId.set(t.id, t);
  for (const o of ours) if (o && o.id) byId.set(o.id, o);
  return [...byId.values()];
}

/** String-set union (income categories). */
export function unionStrings(ours: string[], theirs: string[]): string[] {
  return [...new Set([...(theirs ?? []), ...(ours ?? [])])];
}

function isoTs(s: unknown): number {
  if (typeof s !== "string" || !s) return 0;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

/** Month map merge: per month key the newer `updatedAt` (ISO) wins. */
export function mergeMonths(
  ours: Record<string, Record<string, unknown>>,
  theirs: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = { ...theirs };
  for (const [k, v] of Object.entries(ours ?? {})) {
    const t = out[k];
    const vt = isoTs((v as { updatedAt?: string })?.updatedAt);
    const tt = isoTs((t as { updatedAt?: string })?.updatedAt);
    if (!t || vt >= tt) out[k] = v;
  }
  return out;
}

/** id → updatedAt index of a state (persisted between rounds as `base`). */
export type BaseIndex = Record<string, Record<string, number>>;

export function buildBaseIndex(state: SyncState): BaseIndex {
  const out: BaseIndex = {};
  for (const name of RECORD_COLLECTIONS) {
    const map: Record<string, number> = {};
    for (const r of state.records[name] ?? []) {
      if (r && r.id) map[r.id] = RECORD_TS[name](r);
    }
    out[name] = map;
  }
  return out;
}

export interface InferredDeletionInput {
  /** id → updatedAt of the state as of the previous round. */
  base: Record<string, number>;
  current: WireRecord[];
  /** The client's push for this collection (may be partial). */
  pushed: WireRecord[];
  timestampOf: (r: WireRecord) => number;
  module: string;
  now: number;
  graceMs?: number;
}

/**
 * Plugin-side deletions: ids in `base` that vanished from `current`.
 * A record the client still pushes and edited within the grace window is
 * NOT inferred as deleted (its copy wins instead).
 */
export function inferDeletionTombstones(input: InferredDeletionInput): Tombstone[] {
  const grace = input.graceMs ?? RECENT_EDIT_GRACE_MS;
  const currentIds = new Set(input.current.map((r) => r.id));
  const pushedById = new Map(input.pushed.map((r) => [r.id, r]));
  const out: Tombstone[] = [];
  for (const [id, lastTs] of Object.entries(input.base ?? {})) {
    if (!id || currentIds.has(id)) continue;
    const pushed = pushedById.get(id);
    if (pushed && input.now - input.timestampOf(pushed) < grace) continue; // recent client edit → keep
    out.push({ id, deletedAt: Math.max(input.now, lastTs || 0), module: input.module });
  }
  return out;
}

export interface MergeStatesInput {
  /** Current server state (authoritative live view). */
  ours: SyncState;
  /** Client push — collections may be absent (partial push). */
  push: Partial<SyncState>;
  /** Effective tombstones (server ∪ client ∪ inferred) — already unioned. */
  tombstones: Tombstone[];
  removedIds?: RemovedIds;
  now: number;
}

export interface MergeStatesResult {
  state: SyncState;
  /** Final tombstone list (input + removedIds-created − resurrected), pruned. */
  tombstones: Tombstone[];
  pulledForeign: boolean;
}

/** Normalize a partial push into a full (empty-defaulted) state. */
function withDefaults(push: Partial<SyncState>): SyncState {
  const records = {} as SyncState["records"];
  for (const name of RECORD_COLLECTIONS) {
    records[name] = push.records?.[name] ?? [];
  }
  const unions = {} as SyncState["unions"];
  for (const name of ["customEvents", "expenseCategories", "manualIncomes"] as UnionCollectionName[]) {
    unions[name] = push.unions?.[name] ?? [];
  }
  return {
    schema: SYNC_SCHEMA,
    generatedAt: push.generatedAt ?? 0,
    records,
    unions,
    incomeCategories: push.incomeCategories ?? [],
    financeMonths: push.financeMonths ?? {},
    tombstones: [],
  };
}

/** Full two-sided merge (server view): `ours` = live state, `push` = client. */
export function mergeStates(input: MergeStatesInput): MergeStatesResult {
  const { ours, now } = input;
  const push = withDefaults(input.push);
  const records = {} as SyncState["records"];
  const collected: Tombstone[] = [];
  let pulledForeign = false;

  for (const name of RECORD_COLLECTIONS) {
    const r = mergeRecords({
      ours: ours.records[name] ?? [],
      theirs: push.records[name],
      tombstones: input.tombstones.filter((t) => t.module === name),
      removedIds: input.removedIds?.[name as RecordCollectionName],
      module: name,
      timestampOf: RECORD_TS[name],
      now,
    });
    records[name] = r.merged;
    if (r.pulledForeign) pulledForeign = true;
    collected.push(...r.tombstones);
  }

  // tombstones from union-only modules pass through untouched
  const recordModules = new Set<string>(RECORD_COLLECTIONS);
  for (const t of input.tombstones) {
    if (!recordModules.has(t.module)) collected.push(t);
  }

  const unions = {} as SyncState["unions"];
  for (const name of ["customEvents", "expenseCategories", "manualIncomes"] as UnionCollectionName[]) {
    unions[name] = unionById(ours.unions[name] ?? [], push.unions[name]);
  }

  return {
    state: {
      schema: SYNC_SCHEMA,
      generatedAt: now,
      records,
      unions,
      incomeCategories: unionStrings(ours.incomeCategories ?? [], push.incomeCategories),
      financeMonths: mergeMonths(ours.financeMonths ?? {}, push.financeMonths ?? {}),
      tombstones: [],
    },
    tombstones: pruneTombstones(unionTombstones(collected, []), now),
    pulledForeign,
  };
}
