import {
  canonicalStringify,
  dedupRecurringInstances,
  hashValue,
  mergeDeltaPush,
  mergeUnionRecords,
  moduleRevs,
  recurringInstanceId,
} from "../deltaSync";
import { emptyState, type SyncState, type WireRecord } from "../protocol";

const rec = (id: string, updatedAt: number, extra: Record<string, unknown> = {}): WireRecord => ({
  id,
  title: id,
  updatedAt,
  createdAt: updatedAt - 10,
  ...extra,
});

function sampleState(): SyncState {
  const s = emptyState(1000);
  s.records.tasks = [rec("t1", 100, { title: "Task 1" }), rec("t2", 200, { title: "Task 2" })];
  s.records.habits = [rec("h1", 150, { title: "Habit 1" })];
  s.unions.customEvents = [{ id: "e1", title: "Event 1", startDate: "2026-05-01" }];
  s.financeMonths = { "2026-05": { updatedAt: "2026-05-01T00:00:00Z", plan: 1000 } };
  s.tombstones = [];
  return s;
}

describe("canonicalStringify & hashValue", () => {
  it("is invariant to object key order", () => {
    expect(canonicalStringify({ b: 2, a: 1 })).toBe(canonicalStringify({ a: 1, b: 2 }));
    expect(hashValue({ b: 2, a: 1 })).toBe(hashValue({ a: 1, b: 2 }));
  });
});

describe("moduleRevs", () => {
  it("ignores generatedAt and changes only for the mutated module", () => {
    const s1 = sampleState();
    const s2: SyncState = { ...sampleState(), generatedAt: 999999 };
    expect(moduleRevs(s1, [])).toEqual(moduleRevs(s2, []));

    const s3 = sampleState();
    s3.records.habits = [rec("h1", 500, { title: "Habit 1 edited" })];
    const r1 = moduleRevs(s1, []);
    const r3 = moduleRevs(s3, []);
    expect(r3.habits).not.toBe(r1.habits);
    expect(r3.tasks).toBe(r1.tasks);
    expect(r3.finance).toBe(r1.finance);
    expect(r3.events).toBe(r1.events);
  });
});

describe("mergeDeltaPush", () => {
  it("no-op fast path: matching sinceRevs + empty push → unchanged, zero writes", () => {
    const ours = sampleState();
    const revs = moduleRevs(ours, []);
    const res = mergeDeltaPush({ ours, tombstones: [], sinceRevs: revs, now: 5000 });
    expect(res.unchanged).toBe(true);
    expect(res.changedModules.size).toBe(0);
    expect(res.modulesToSend).toEqual({});
  });

  it("pull-only: server changed tasks → returns ONLY tasks, zero writes", () => {
    const ours = sampleState();
    const staleRevs = moduleRevs(ours, []);
    ours.records.tasks = [...ours.records.tasks, rec("t3", 300, { title: "New PC task" })];

    const res = mergeDeltaPush({ ours, tombstones: [], sinceRevs: staleRevs, now: 5000 });
    expect(res.unchanged).toBe(false);
    expect(res.changedModules.size).toBe(0);
    expect(Object.keys(res.modulesToSend)).toEqual(["tasks"]);
    expect(res.modulesToSend.tasks?.records?.tasks).toHaveLength(3);
  });

  it("push-only delta: client edits 1 task → only tasks mutated on server, nothing echoed back", () => {
    const ours = sampleState();
    const revs = moduleRevs(ours, []);
    const editedT1 = rec("t1", 900, { title: "Task 1 from phone" });

    const res = mergeDeltaPush({
      ours,
      push: { records: { tasks: [editedT1] } },
      tombstones: [],
      sinceRevs: revs,
      now: 5000,
    });

    expect([...res.changedModules]).toEqual(["tasks"]);
    expect(res.modulesToSend).toEqual({});
    expect(res.unchanged).toBe(false);
    expect(res.state.records.tasks).toHaveLength(2);
    expect(res.state.records.tasks.find((t) => t.id === "t1")?.title).toBe("Task 1 from phone");
    expect(res.state.records.tasks.find((t) => t.id === "t2")?.title).toBe("Task 2");
  });

  it("concurrent push on tasks + server edit on habits → writes ONLY tasks, returns ONLY habits", () => {
    const ours = sampleState();
    const revs = moduleRevs(ours, []);
    // PC adds a habit before phone pushes a task
    ours.records.habits = [...ours.records.habits, rec("h2", 400, { title: "PC Habit" })];

    const res = mergeDeltaPush({
      ours,
      push: { records: { tasks: [rec("t3", 800, { title: "Phone Task" })] } },
      tombstones: [],
      sinceRevs: revs,
      now: 5000,
    });

    expect([...res.changedModules]).toEqual(["tasks"]);
    expect(Object.keys(res.modulesToSend)).toEqual(["habits"]);
    expect(res.modulesToSend.habits?.records?.habits).toHaveLength(2);
  });

  it("concurrent push on same module → returns merged module so client gets PC changes", () => {
    const ours = sampleState();
    const revs = moduleRevs(ours, []);
    ours.records.tasks = [...ours.records.tasks, rec("t_pc", 400, { title: "PC Task" })];

    const res = mergeDeltaPush({
      ours,
      push: { records: { tasks: [rec("t_ph", 800, { title: "Phone Task" })] } },
      tombstones: [],
      sinceRevs: revs,
      now: 5000,
    });

    expect([...res.changedModules]).toEqual(["tasks"]);
    expect(Object.keys(res.modulesToSend)).toEqual(["tasks"]);
    expect(res.modulesToSend.tasks?.records?.tasks?.map((t) => t.id).sort()).toEqual([
      "t1",
      "t2",
      "t_pc",
      "t_ph",
    ]);
  });

  it("push overridden by newer server copy → sends module back so client converges", () => {
    const ours = sampleState();
    const revs = moduleRevs(ours, []);

    // Phone pushes older edit of t1 (50 < 100)
    const res = mergeDeltaPush({
      ours,
      push: { records: { tasks: [rec("t1", 50, { title: "Stale phone edit" })] } },
      tombstones: [],
      sinceRevs: revs,
      now: 5000,
    });

    expect(res.changedModules.size).toBe(0);
    expect(Object.keys(res.modulesToSend)).toEqual(["tasks"]);
    expect(res.modulesToSend.tasks?.records?.tasks?.find((t) => t.id === "t1")?.title).toBe("Task 1");
  });

  it("union collection deletion via removedIds creates tombstone and does not resurrect", () => {
    const ours = sampleState();
    const revs = moduleRevs(ours, []);

    const r1 = mergeDeltaPush({
      ours,
      removedIds: { customEvents: ["e1"] },
      tombstones: [],
      sinceRevs: revs,
      now: 5000,
    });
    expect([...r1.changedModules]).toEqual(["events"]);
    expect(r1.state.unions.customEvents).toHaveLength(0);
    expect(r1.tombstones.some((t) => t.id === "e1" && t.module === "customEvents")).toBe(true);

    // Stale push with deleted event (no newer timestamp) must NOT resurrect it
    const r2 = mergeDeltaPush({
      ours: r1.state,
      push: { unions: { customEvents: [{ id: "e1", title: "Stale", startDate: "2026-05-01" }] } },
      tombstones: r1.tombstones,
      sinceRevs: r1.revs,
      now: 6000,
    });
    expect(r2.state.unions.customEvents).toHaveLength(0);
    expect(Object.keys(r2.modulesToSend)).toEqual(["events"]);

    // Newer explicit edit after tombstone DOES resurrect it
    const r3 = mergeDeltaPush({
      ours: r1.state,
      push: { unions: { customEvents: [{ id: "e1", title: "Recreated", startDate: "2026-05-01", updatedAt: 7000 }] } },
      tombstones: r1.tombstones,
      sinceRevs: r1.revs,
      now: 8000,
    });
    expect(r3.state.unions.customEvents).toHaveLength(1);
    expect(r3.state.unions.customEvents[0].title).toBe("Recreated");
    expect(r3.tombstones.some((t) => t.id === "e1")).toBe(false);
  });
});

describe("dedupRecurringInstances", () => {
  it("collapses duplicate recurring instances for same (rootId, ymd) preferring done over todo", () => {
    const parent = rec("p1", 100, {
      title: "Зарядка",
      dateUID: "day-2026-05-01T00:00:00+03:00",
      recurrence: { type: "daily" },
    });
    const instTodo = rec("rand-1", 200, {
      title: "Зарядка",
      dateUID: "day-2026-05-02T00:00:00+03:00",
      parentTaskId: "p1",
      isRecurringInstance: true,
      status: "todo",
    });
    const instDone = rec("rand-2", 300, {
      title: "Зарядка",
      dateUID: "day-2026-05-02",
      parentTaskId: "p1",
      isRecurringInstance: true,
      status: "done",
    });
    const instOtherDay = rec("rand-3", 250, {
      title: "Зарядка",
      dateUID: "day-2026-05-03T00:00:00+03:00",
      parentTaskId: "p1",
      isRecurringInstance: true,
      status: "todo",
    });
    const nonRecurringSameTitle = rec("plain-1", 250, {
      title: "Зарядка",
      dateUID: "day-2026-05-02T00:00:00+03:00",
      status: "todo",
    });

    const out = dedupRecurringInstances([parent, instTodo, instDone, instOtherDay, nonRecurringSameTitle]);
    expect(out.changed).toBe(true);
    expect(out.tasks.map((t) => t.id)).toEqual(["p1", "rand-2", "rand-3", "plain-1"]);
  });

  it("prefers deterministic rec- id when status and work time are equal", () => {
    const parent = rec("p1", 100, { title: "Чтение", recurrence: { type: "daily" } });
    const legacy = rec("uuid-legacy", 500, {
      title: "Чтение",
      dateUID: "day-2026-05-02T00:00:00+03:00",
      parentTaskId: "p1",
      isRecurringInstance: true,
      status: "todo",
      totalWorkTime: 0,
    });
    const det = rec(recurringInstanceId("p1", "2026-05-02"), 400, {
      title: "Чтение",
      dateUID: "day-2026-05-02T00:00:00+03:00",
      parentTaskId: "p1",
      isRecurringInstance: true,
      status: "todo",
      totalWorkTime: 0,
    });

    const out = dedupRecurringInstances([parent, legacy, det]);
    expect(out.changed).toBe(true);
    expect(out.tasks.map((t) => t.id)).toEqual(["p1", "rec-p1-2026-05-02"]);
  });
});

describe("mergeUnionRecords", () => {
  it("newer updatedAt wins when both sides carry updatedAt", () => {
    const out = mergeUnionRecords({
      ours: [{ id: "c1", title: "Old", updatedAt: 100 }],
      theirs: [{ id: "c1", title: "New", updatedAt: 200 }],
      tombstones: [],
      module: "customEvents",
      now: 500,
    });
    expect(out.merged[0].title).toBe("New");
    expect(out.overridden).toBe(false);
  });
});
