import { get } from "svelte/store";
import {
  tasks,
  clearRecurringSeries,
  tombstoneOccurrenceDate,
  generateMonthlyRecurringTasks,
  createNextRecurringInstance,
  normalizeRecurringSeries,
  removeTask,
  seriesRootId,
} from "../stores";
import type { ITask } from "../types";

function makeTask(overrides: Partial<ITask> = {}): ITask {
  return {
    id: "t-base",
    title: "Recurring",
    completed: false,
    status: "todo",
    dateUID: "day-2026-10-01",
    projectId: null,
    priority: "medium",
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("clearRecurringSeries", () => {
  it("removes the parent, its instances and chained instances, keeps unrelated", () => {
    tasks.set([
      makeTask({
        id: "parent",
        title: "Standup",
        recurrence: { type: "daily", interval: 1 },
      }),
      makeTask({
        id: "inst-1",
        title: "Standup",
        dateUID: "day-2026-10-02",
        isRecurringInstance: true,
        parentTaskId: "parent",
      }),
      makeTask({
        id: "inst-2",
        title: "Standup",
        dateUID: "day-2026-10-03",
        isRecurringInstance: true,
        // chained off another instance (createNextRecurringInstance behavior)
        parentTaskId: "inst-1",
      }),
      makeTask({ id: "other", title: "Unrelated" }),
    ]);

    const res = clearRecurringSeries("parent");
    const left = get(tasks).map((t) => t.id).sort();
    expect(left).toEqual(["other"]);
    expect(res).toEqual({ parentCount: 1, instanceCount: 2 });
  });
});

describe("tombstoneOccurrenceDate", () => {
  it("records the deleted date on the parent recurrence", () => {
    tasks.set([
      makeTask({
        id: "parent",
        recurrence: { type: "daily", interval: 1 },
      }),
      makeTask({
        id: "inst-1",
        dateUID: "day-2026-10-02",
        isRecurringInstance: true,
        parentTaskId: "parent",
      }),
    ]);

    tombstoneOccurrenceDate("parent", "2026-10-02");
    const parent = get(tasks).find((t) => t.id === "parent");
    expect(parent?.recurrence?.deletedDates).toEqual(["2026-10-02"]);

    // idempotent
    tombstoneOccurrenceDate("parent", "2026-10-02");
    expect(get(tasks).find((t) => t.id === "parent")?.recurrence?.deletedDates).toEqual(["2026-10-02"]);
  });
});

describe("recurring generators respect tombstones", () => {
  beforeEach(() => {
    tasks.set([
      makeTask({
        id: "parent",
        title: "Standup",
        dateUID: "day-2026-10-01",
        recurrence: { type: "daily", interval: 1, deletedDates: ["2026-10-02"] },
      }),
    ]);
  });

  it("generateMonthlyRecurringTasks skips deleted dates", () => {
    generateMonthlyRecurringTasks("parent");
    const dates = get(tasks)
      .filter((t) => t.isRecurringInstance)
      .map((t) => t.dateUID);
    expect(dates.some((d) => d.startsWith("day-2026-10-02"))).toBe(false);
    expect(dates.some((d) => d.startsWith("day-2026-10-03"))).toBe(true);
  });

  it("createNextRecurringInstance does not recreate a deleted occurrence", () => {
    createNextRecurringInstance("parent");
    const dates = get(tasks).map((t) => t.dateUID);
    expect(dates.some((d) => d.startsWith("day-2026-10-02"))).toBe(false);
    expect(get(tasks).length).toBe(1); // only the parent
  });
});

describe("recurring series does not duplicate after reload", () => {
  const parent = () =>
    makeTask({
      id: "parent",
      title: "Standup",
      dateUID: "day-2026-10-01",
      recurrence: { type: "daily", interval: 1 },
    });

  it("generateMonthly skips dates already occupied by a chained instance", () => {
    tasks.set([
      parent(),
      makeTask({
        id: "inst-chain",
        title: "Standup",
        dateUID: "day-2026-10-02",
        isRecurringInstance: true,
        // legacy createNextRecurringInstance pointed at the previous instance
        parentTaskId: "gone-instance",
      }),
    ]);

    generateMonthlyRecurringTasks("parent");

    const onOct2 = get(tasks).filter((t) => t.dateUID.startsWith("day-2026-10-02"));
    expect(onOct2).toHaveLength(1);
    expect(onOct2[0].id).toBe("inst-chain");
  });

  it("createNext does not duplicate the next date when it already exists under the root", () => {
    tasks.set([
      parent(),
      makeTask({
        id: "inst-root",
        title: "Standup",
        dateUID: "day-2026-10-02",
        isRecurringInstance: true,
        parentTaskId: "parent",
      }),
    ]);

    createNextRecurringInstance("parent");

    const onOct2 = get(tasks).filter((t) => t.dateUID.startsWith("day-2026-10-02"));
    expect(onOct2).toHaveLength(1);
  });

  it("createNext parents new instances at the series root, not the completed instance", () => {
    tasks.set([
      parent(),
      makeTask({
        id: "inst-1",
        title: "Standup",
        dateUID: "day-2026-10-01",
        recurrence: { type: "daily", interval: 1 },
        isRecurringInstance: true,
        parentTaskId: "parent",
      }),
    ]);

    // Completing a chained-era instance used to parent the next one at itself.
    createNextRecurringInstance("inst-1");

    const next = get(tasks).find((t) => t.dateUID.startsWith("day-2026-10-02"));
    expect(next?.isRecurringInstance).toBe(true);
    expect(next?.parentTaskId).toBe("parent");
  });

  it("removeTask tombstones the slot so regenerate does not bring it back", () => {
    tasks.set([
      parent(),
      makeTask({
        id: "inst-1",
        title: "Standup",
        dateUID: "day-2026-10-02",
        isRecurringInstance: true,
        parentTaskId: "parent",
      }),
    ]);

    removeTask("inst-1");
    generateMonthlyRecurringTasks("parent");

    expect(get(tasks).some((t) => t.dateUID.startsWith("day-2026-10-02"))).toBe(false);
  });
});

describe("normalizeRecurringSeries", () => {
  it("rewrites chained parentTaskId to the series root", () => {
    const list: ITask[] = [
      makeTask({ id: "root", recurrence: { type: "daily" } }),
      makeTask({
        id: "a",
        dateUID: "day-2026-10-02",
        isRecurringInstance: true,
        parentTaskId: "root",
      }),
      makeTask({
        id: "b",
        dateUID: "day-2026-10-03",
        isRecurringInstance: true,
        parentTaskId: "a",
      }),
    ];

    const { tasks: out, changed } = normalizeRecurringSeries(list);
    expect(changed).toBe(true);
    const b = out.find((t) => t.id === "b");
    expect(b?.parentTaskId).toBe("root");
    if (b) expect(seriesRootId(out, b)).toBe("root");
    else throw new Error("instance b missing");
  });

  it("drops duplicate (series, date) occurrences, preferring completed", () => {
    const list: ITask[] = [
      makeTask({ id: "root", recurrence: { type: "daily" } }),
      makeTask({
        id: "dup-todo",
        title: "Standup",
        dateUID: "day-2026-10-02",
        isRecurringInstance: true,
        parentTaskId: "root",
        createdAt: 1,
      }),
      makeTask({
        id: "dup-done",
        title: "Standup",
        dateUID: "day-2026-10-02",
        isRecurringInstance: true,
        parentTaskId: "root",
        completed: true,
        status: "done",
        createdAt: 2,
      }),
    ];

    const { tasks: out, changed } = normalizeRecurringSeries(list);
    expect(changed).toBe(true);
    const onDate = out.filter((t) => t.dateUID.startsWith("day-2026-10-02"));
    expect(onDate).toHaveLength(1);
    expect(onDate[0].id).toBe("dup-done");
  });

  it("returns the same array when nothing to repair", () => {
    const list: ITask[] = [
      makeTask({ id: "root", recurrence: { type: "daily" } }),
      makeTask({
        id: "a",
        dateUID: "day-2026-10-02",
        isRecurringInstance: true,
        parentTaskId: "root",
      }),
    ];
    const { tasks: out, changed } = normalizeRecurringSeries(list);
    expect(changed).toBe(false);
    expect(out).toBe(list);
  });
});
