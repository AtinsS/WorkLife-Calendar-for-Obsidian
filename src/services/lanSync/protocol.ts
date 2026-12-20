/**
 * LAN-sync wire protocol v1 (phone ⇄ Obsidian plugin).
 *
 * The wire format mirrors the calendar-data collections the app's sync layer
 * (syncService/merge) already operates on — the channel replaces the files,
 * the record-level merge rules stay the same.
 *
 * Endpoints (all require `Authorization: Bearer <token>`):
 *   GET  /wl-sync/v1/hello  — auth probe + capability info
 *   GET  /wl-sync/v1/state  — full state snapshot (push-less pull)
 *   POST /wl-sync/v1/sync   — push client state + removedIds, get merged state
 *
 * Merge semantics (per collection kind):
 *   records — tombstone-aware record merge: newer `updatedAt` wins (ties →
 *             server), tombstone drops the record unless edited after the
 *             deletion (resurrect), explicit removedIds create tombstones;
 *   unions  — union by id, ties → server copy;
 *   strings — set union (income categories);
 *   months  — per month key, newer `updatedAt` (ISO) wins.
 *
 * Reserved for a future revision (not in schema 1): shared settings keys and
 * ICS subscription lists.
 */

/** Wire record: id + optional timestamps; other fields travel as-is. */
export type WireRecord = { id: string; updatedAt?: number; createdAt?: number } & Record<
  string,
  unknown
>;

export interface Tombstone {
  id: string;
  deletedAt: number;
  /** Collection name the deleted record lived in. */
  module: string;
}

/** Tombstone-aware collections (merge by updatedAt, deletions matter). */
export const RECORD_COLLECTIONS = [
  "tasks",
  "projects",
  "timeLogs",
  "checklists",
  "kanbanBoards",
  "habits",
  "habitLogs",
] as const;
export type RecordCollectionName = (typeof RECORD_COLLECTIONS)[number];

/** Union-by-id collections (also support tombstones via removedIds). */
export const UNION_COLLECTIONS = ["customEvents", "expenseCategories", "manualIncomes"] as const;
export type UnionCollectionName = (typeof UNION_COLLECTIONS)[number];

export type AnyCollectionName = RecordCollectionName | UnionCollectionName;

/** Logical sync modules (git-like revision units — only changed modules travel). */
export const SYNC_MODULES = ["tasks", "habits", "finance", "events"] as const;
export type SyncModuleName = (typeof SYNC_MODULES)[number];

export const SYNC_SCHEMA = 1;

export interface SyncState {
  schema: typeof SYNC_SCHEMA;
  /** Server/client generation time (epoch ms) — informational. */
  generatedAt: number;
  records: Record<RecordCollectionName, WireRecord[]>;
  unions: Record<UnionCollectionName, WireRecord[]>;
  incomeCategories: string[];
  /** Month key "YYYY-MM" → month payload (any shape, merged by updatedAt). */
  financeMonths: Record<string, Record<string, unknown>>;
  tombstones: Tombstone[];
}

/** Explicit deletions pushed along with the state (record + union collections). */
export type RemovedIds = Partial<Record<AnyCollectionName, string[]>>;

export interface SyncRequestBody {
  schema: number;
  /** Partial push — only the collections the client changed travel. */
  state: Partial<SyncState>;
  removedIds?: RemovedIds;
  client?: { name?: string; version?: string };
}

export interface SyncResponseBody {
  schema: number;
  /** Fully merged state — the client MUST adopt it as its new local baseline. */
  state: SyncState;
  generatedAt: number;
}

/** Lightweight revision map (git-like HEAD per module + notes). */
export interface SyncManifestRevs {
  tasks: string;
  habits: string;
  finance: string;
  events: string;
  notes: string;
}

export interface SyncManifestResponse {
  ok: true;
  schema: typeof SYNC_SCHEMA;
  revs: SyncManifestRevs;
  generatedAt: number;
}

/** Partial push of ONLY locally changed records/months/tombstones. */
export interface DeltaSyncPush {
  records?: Partial<Record<RecordCollectionName, WireRecord[]>>;
  unions?: Partial<Record<UnionCollectionName, WireRecord[]>>;
  incomeCategories?: string[];
  financeMonths?: Record<string, Record<string, unknown>>;
  tombstones?: Tombstone[];
}

export interface DeltaSyncRequest {
  schema: number;
  /** Client's last known server rev per module (empty/missing = full bootstrap). */
  sinceRevs?: Partial<Record<SyncModuleName, string>>;
  /** Idempotency key: retries with the same batchId return the cached response. */
  batchId?: string;
  push?: DeltaSyncPush;
  removedIds?: RemovedIds;
}

export interface DeltaSyncModulePayload {
  records?: Partial<Record<RecordCollectionName, WireRecord[]>>;
  unions?: Partial<Record<UnionCollectionName, WireRecord[]>>;
  incomeCategories?: string[];
  financeMonths?: Record<string, Record<string, unknown>>;
  tombstones?: Tombstone[];
}

export interface DeltaSyncResponse {
  ok: true;
  schema: typeof SYNC_SCHEMA;
  revs: Record<SyncModuleName, string>;
  /** Modules omitted when unchanged or already converged by the client's push. */
  modules: Partial<Record<SyncModuleName, DeltaSyncModulePayload>>;
  /** True when neither side changed any module (no-op fast path). */
  unchanged?: boolean;
  generatedAt: number;
}

export interface HelloResponse {
  ok: true;
  schema: number;
  server: "worklife-obsidian";
  /** Plugin version (informational). */
  version?: string;
}

export interface LanErrorResponse {
  ok: false;
  error: string;
}

export const LAN_PREFIX = "/wl-sync/v1";
export const LAN_PATH_HELLO = `${LAN_PREFIX}/hello`;
export const LAN_PATH_MANIFEST = `${LAN_PREFIX}/manifest`;
export const LAN_PATH_STATE = `${LAN_PREFIX}/state`;
export const LAN_PATH_SYNC = `${LAN_PREFIX}/sync`;
export const LAN_PATH_SYNC_DELTA = `${LAN_PREFIX}/sync-delta`;
/** Notes (vault .md files) — list / read / write / delete. */
export const LAN_PATH_NOTES = `${LAN_PREFIX}/notes`;
export const LAN_PATH_NOTE_CONTENT = `${LAN_PREFIX}/notes/content`;
/** Batch content read (manifest sync — download changed notes in chunks). */
export const LAN_PATH_NOTES_BATCH = `${LAN_PREFIX}/notes/batch`;

export interface NoteMeta {
  path: string;
  mtime: number;
  size: number;
  /** "md" (default) or "canvas" — Obsidian canvas JSON. */
  kind?: "md" | "canvas";
  /** Content hash (noteContentHash) — change detection for manifest sync. */
  hash?: string;
}

export interface NoteListResponse {
  ok: true;
  notes: NoteMeta[];
  /** Manifest revision hash — lets clients skip re-listing when unchanged. */
  notesRev?: string;
  /** True when client's `?since=` matched the current manifest revision. */
  unchanged?: boolean;
}

export interface NoteContentResponse {
  ok: true;
  path: string;
  content: string;
  mtime: number;
  hash?: string;
}

export interface NoteWriteRequest {
  path: string;
  content: string;
  /**
   * Conditional write: hash of the version this edit is based on. When the
   * current file hash differs, the server answers 409 with its copy instead
   * of overwriting (both-sides-edited conflict).
   */
  baseHash?: string;
}

export interface NoteBatchRequest {
  paths: string[];
}

export interface NoteBatchEntry {
  path: string;
  content: string;
  mtime: number;
  hash: string;
}

export interface NoteBatchResponse {
  ok: true;
  notes: NoteBatchEntry[];
  /** Requested paths that no longer exist on the server. */
  missing: string[];
}

/** 409 body — conditional write found a different server version. */
export interface NoteConflictResponse {
  ok: false;
  error: "conflict";
  current: NoteBatchEntry;
}

/** Max paths per batch request (contents can be large). */
export const NOTE_BATCH_LIMIT = 32;

/**
 * Content hash shared by both ends of the notes channel — change detection
 * for the manifest diff. Two cyrb53 passes (different seeds) as base36.
 */
export function noteContentHash(content: string): string {
  const cyrb = (str: string, seed: number): number => {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
  };
  return cyrb(content, 0).toString(36) + "-" + cyrb(content, 1).toString(36);
}

/**
 * Normalize and validate a vault-relative note path.
 * Returns null for empty / absolute / `..`-escaping paths.
 */
export function normalizeNotePath(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  const p = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!p) return null;
  const parts = p.split("/").filter((s) => s.length > 0 && s !== ".");
  if (parts.length === 0 || parts.some((s) => s === "..")) return null;
  return parts.join("/");
}

/** Timestamp accessors — keep in sync with the app's syncService.ts. */
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

export const RECORD_TS: Record<RecordCollectionName, (r: WireRecord) => number> = {
  tasks: (r) => num(r.updatedAt) ?? num(r.createdAt) ?? 0,
  projects: (r) => num(r.updatedAt) ?? num(r.createdAt) ?? 0,
  timeLogs: (r) => num(r.endTime) ?? num(r.startTime) ?? num(r.updatedAt) ?? 0,
  checklists: (r) => num(r.updatedAt) ?? 0,
  kanbanBoards: (r) => num(r.updatedAt) ?? num(r.createdAt) ?? 0,
  habits: (r) => num(r.updatedAt) ?? num(r.createdAt) ?? 0,
  habitLogs: (r) => num(r.completedAt) ?? num(r.updatedAt) ?? 0,
};

export function emptyState(now = Date.now()): SyncState {
  return {
    schema: SYNC_SCHEMA,
    generatedAt: now,
    records: {
      tasks: [],
      projects: [],
      timeLogs: [],
      checklists: [],
      kanbanBoards: [],
      habits: [],
      habitLogs: [],
    },
    unions: { customEvents: [], expenseCategories: [], manualIncomes: [] },
    incomeCategories: [],
    financeMonths: {},
    tombstones: [],
  };
}

/** True when `v` looks like a SyncState (shape check, not a validator). */
export function isSyncState(v: unknown): v is SyncState {
  if (!v || typeof v !== "object") return false;
  const s = v as Partial<SyncState>;
  return (
    s.schema === SYNC_SCHEMA &&
    !!s.records &&
    typeof s.records === "object" &&
    !!s.unions &&
    typeof s.unions === "object" &&
    Array.isArray(s.tombstones)
  );
}

/**
 * True when `v` is a valid push patch: a partial state where present
 * collections are objects/arrays. The client pushes ONLY the collections it
 * changed — the server merges with defaults for the rest.
 */
export function isStatePatch(v: unknown): v is Partial<SyncState> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const s = v as Record<string, unknown>;
  const objOfArrays = (x: unknown): boolean =>
    !!x && typeof x === "object" && !Array.isArray(x) &&
    Object.values(x as Record<string, unknown>).every((v2) => Array.isArray(v2));
  if (s.records !== undefined && !objOfArrays(s.records)) return false;
  if (s.unions !== undefined && !objOfArrays(s.unions)) return false;
  if (s.tombstones !== undefined && !Array.isArray(s.tombstones)) return false;
  if (s.incomeCategories !== undefined && !Array.isArray(s.incomeCategories)) return false;
  if (s.financeMonths !== undefined) {
    if (!s.financeMonths || typeof s.financeMonths !== "object" || Array.isArray(s.financeMonths)) return false;
  }
  return true;
}

/** Constant-time-ish token compare (LAN, single user — plain equality is fine). */
export function tokenMatches(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  return provided === expected;
}

/** Extract the bearer token from an Authorization header value. */
export function bearerToken(authHeader: string | undefined): string | undefined {
  if (!authHeader) return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return m ? m[1].trim() : undefined;
}
