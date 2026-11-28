import {
  inferDeletionTombstones,
  mergeRecords,
  mergeMonths,
  mergeStates,
  pruneTombstones,
  unionById,
  unionStrings,
  unionTombstones,
  buildBaseIndex,
  RECENT_EDIT_GRACE_MS,
} from "../recordMerge";
import { RECORD_TS, emptyState, isStatePatch, type SyncState, type WireRecord } from "../protocol";

const rec = (id: string, updatedAt: number, extra: Record<string, unknown> = {}): WireRecord => ({
  id,
  title: id,
  updatedAt,
  createdAt: updatedAt - 10,
  ...extra,
});

const now = 1_000_000;

describe("mergeRecords", () => {
  it("newer updatedAt wins on both sides", () => {
    const r = mergeRecords({
      ours: [rec("a", 10)],
      theirs: [rec("a", 90)],
      tombstones: [],
      module: "tasks",
      timestampOf: RECORD_TS.tasks,
      now,
    });
    expect(r.merged).toHaveLength(1);
    expect(r.merged[0].updatedAt).toBe(90);
    expect(r.pulledForeign).toBe(true);
  });

  it("tie → server copy (ours) wins", () => {
    const r = mergeRecords({
      ours: [rec("a", 10, { title: "server" })],
      theirs: [rec("a", 10, { title: "phone" })],
      tombstones: [],
      module: "tasks",
      timestampOf: RECORD_TS.tasks,
      now,
    });
    expect(r.merged[0].title).toBe("server");
    expect(r.pulledForeign).toBe(false);
  });

  it("one-sided records are kept", () => {
    const r = mergeRecords({
      ours: [rec("a", 10)],
      theirs: [rec("b", 20)],
      tombstones: [],
      module: "tasks",
      timestampOf: RECORD_TS.tasks,
      now,
    });
    expect(r.merged.map((x) => x.id).sort()).toEqual(["a", "b"]);
    expect(r.pulledForeign).toBe(true);
  });

  it("tombstone drops the record", () => {
    const r = mergeRecords({
      ours: [rec("a", 10)],
      theirs: [rec("a", 10)],
      tombstones: [{ id: "a", deletedAt: now, module: "tasks" }],
      module: "tasks",
      timestampOf: RECORD_TS.tasks,
      now,
    });
    expect(r.merged).toHaveLength(0);
  });

  it("edit after deletion resurrects and cancels the tombstone", () => {
    const r = mergeRecords({
      ours: [],
      theirs: [rec("a", now + 100)],
      tombstones: [{ id: "a", deletedAt: now, module: "tasks" }],
      module: "tasks",
      timestampOf: RECORD_TS.tasks,
      now,
    });
    expect(r.merged).toHaveLength(1);
    expect(r.tombstones.find((t) => t.id === "a")).toBeUndefined();
  });

  it("removedIds become tombstones and kill the record", () => {
    const r = mergeRecords({
      ours: [rec("a", 10)],
      theirs: [rec("a", 10)],
      tombstones: [],
      removedIds: ["a"],
      module: "tasks",
      timestampOf: RECORD_TS.tasks,
      now,
    });
    expect(r.merged).toHaveLength(0);
    expect(r.tombstones.find((t) => t.id === "a")).toBeDefined();
  });
});

describe("union helpers", () => {
  it("unionById keeps both sides, ours wins on conflict", () => {
    const out = unionById([rec("a", 10, { title: "server" })], [rec("a", 5, { title: "phone" }), rec("b", 1)]);
    expect(out.map((x) => x.id).sort()).toEqual(["a", "b"]);
    expect(out.find((x) => x.id === "a")?.title).toBe("server");
  });

  it("unionStrings dedupes", () => {
    expect(unionStrings(["a", "b"], ["b", "c"]).sort()).toEqual(["a", "b", "c"]);
  });

  it("mergeMonths: newer updatedAt wins per key", () => {
    const out = mergeMonths(
      { "2026-01": { updatedAt: "2026-01-10T00:00:00Z", v: "server" } },
      { "2026-01": { updatedAt: "2026-01-20T00:00:00Z", v: "phone" }, "2026-02": { updatedAt: "2026-02-01T00:00:00Z" } },
    );
    expect(out["2026-01"].v).toBe("phone");
    expect(out["2026-02"]).toBeDefined();
  });

  it("pruneTombstones drops stale entries", () => {
    const list = [
      { id: "old", deletedAt: now - 100 * 24 * 3600 * 1000, module: "tasks" },
      { id: "new", deletedAt: now, module: "tasks" },
    ];
    expect(pruneTombstones(list, now).map((t) => t.id)).toEqual(["new"]);
  });

  it("unionTombstones keeps the newest deletion per id", () => {
    const out = unionTombstones(
      [{ id: "a", deletedAt: 5, module: "tasks" }],
      [{ id: "a", deletedAt: 10, module: "tasks" }],
    );
    expect(out).toHaveLength(1);
    expect(out[0].deletedAt).toBe(10);
  });
});

describe("inferDeletionTombstones", () => {
  it("a base id missing from current is a deletion", () => {
    const out = inferDeletionTombstones({
      base: { a: 10 },
      current: [],
      pushed: [],
      timestampOf: RECORD_TS.tasks,
      module: "tasks",
      now,
    });
    expect(out.map((t) => t.id)).toEqual(["a"]);
  });

  it("a record the client edited within the grace window is not deleted", () => {
    const out = inferDeletionTombstones({
      base: { a: 10 },
      current: [],
      pushed: [rec("a", now - 1000)],
      timestampOf: RECORD_TS.tasks,
      module: "tasks",
      now,
    });
    expect(out).toHaveLength(0);
  });

  it("a record the client edited long ago IS deleted", () => {
    const out = inferDeletionTombstones({
      base: { a: 10 },
      current: [],
      pushed: [rec("a", now - RECENT_EDIT_GRACE_MS - 1000)],
      timestampOf: RECORD_TS.tasks,
      module: "tasks",
      now,
    });
    expect(out.map((t) => t.id)).toEqual(["a"]);
  });

  it("a record still present is never deleted", () => {
    const out = inferDeletionTombstones({
      base: { a: 10 },
      current: [rec("a", 10)],
      pushed: [],
      timestampOf: RECORD_TS.tasks,
      module: "tasks",
      now,
    });
    expect(out).toHaveLength(0);
  });
});

describe("mergeStates", () => {
  const base = (): SyncState => {
    const s = emptyState(now);
    s.records.tasks = [rec("a", 10), rec("gone", 10)];
    s.unions.customEvents = [{ id: "ev1", updatedAt: 10 } as WireRecord];
    s.incomeCategories = ["A"];
    s.financeMonths = { "2026-01": { updatedAt: "2026-01-01T00:00:00Z", v: "server" } };
    s.tombstones = [{ id: "old", deletedAt: 10, module: "tasks" }];
    return s;
  };

  it("merges records, unions, categories and months in one round", () => {
    const r = mergeStates({
      ours: base(),
      push: {
        records: { tasks: [rec("a", 90), rec("b", 5)] } as SyncState["records"],
        incomeCategories: ["B"],
        financeMonths: { "2026-01": { updatedAt: "2026-01-09T00:00:00Z", v: "phone" } },
      },
      tombstones: [{ id: "gone", deletedAt: now, module: "tasks" }],
      removedIds: { tasks: ["b"] },
      now,
    });
    const tasks = r.state.records.tasks;
    expect(tasks.find((t) => t.id === "a")?.updatedAt).toBe(90);
    expect(tasks.find((t) => t.id === "gone")).toBeUndefined();
    expect(tasks.find((t) => t.id === "b")).toBeUndefined(); // removedIds killed it
    expect(r.tombstones.find((t) => t.id === "b")).toBeDefined();
    expect(r.state.incomeCategories.sort()).toEqual(["A", "B"]);
    expect(r.state.financeMonths["2026-01"].v).toBe("phone");
  });

  it("tombstone resurrection cancels the deletion", () => {
    const ours = base();
    ours.tombstones = [{ id: "a", deletedAt: 10, module: "tasks" }];
    const r = mergeStates({
      ours,
      push: { records: { tasks: [rec("a", now + 5)] } as SyncState["records"] },
      tombstones: ours.tombstones,
      now,
    });
    expect(r.state.records.tasks.find((t) => t.id === "a")).toBeDefined();
    expect(r.tombstones.find((t) => t.id === "a")).toBeUndefined();
  });

  it("buildBaseIndex captures ids + timestamps per collection", () => {
    const s = base();
    const idx = buildBaseIndex(s);
    expect(idx.tasks.a).toBe(10);
    expect(idx.tasks.gone).toBe(10);
    expect(idx.habits).toEqual({});
  });
});

describe("isStatePatch (push validation)", () => {
  it("accepts a partial push — only the changed collections travel", () => {
    expect(isStatePatch({ records: { tasks: [rec("a", 1)] } })).toBe(true);
    expect(isStatePatch({ unions: { customEvents: [] }, incomeCategories: ["A"] })).toBe(true);
    expect(isStatePatch({})).toBe(true);
    expect(isStatePatch({ tombstones: [{ id: "a", deletedAt: 1, module: "tasks" }] })).toBe(true);
    expect(isStatePatch({ financeMonths: { "2026-01": { updatedAt: "…" } } })).toBe(true);
  });

  it("rejects malformed shapes", () => {
    expect(isStatePatch(null)).toBe(false);
    expect(isStatePatch([])).toBe(false);
    expect(isStatePatch("x")).toBe(false);
    expect(isStatePatch({ records: "nope" })).toBe(false);
    expect(isStatePatch({ records: [] })).toBe(false);
    expect(isStatePatch({ unions: null })).toBe(false);
    expect(isStatePatch({ tombstones: {} })).toBe(false);
    expect(isStatePatch({ incomeCategories: {} })).toBe(false);
    expect(isStatePatch({ financeMonths: [] })).toBe(false);
  });
});
