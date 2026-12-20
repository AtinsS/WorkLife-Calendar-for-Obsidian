import {
  DEFAULT_VIEW_SWITCHER_ORDER,
  moveTabInOrder,
  normalizeViewSwitcherOrder,
} from "../viewSwitch";

describe("viewSwitcherOrder helpers", () => {
  it("returns default order when stored is empty or invalid", () => {
    expect(normalizeViewSwitcherOrder(undefined)).toEqual([
      "tasks",
      "kanban",
      "schedule",
      "habits",
    ]);
    expect(normalizeViewSwitcherOrder(["unknown", 123, "kanban", "kanban"])).toEqual([
      "kanban",
      "tasks",
      "schedule",
      "habits",
    ]);
  });

  it("filters to allowed tabs while preserving relative order", () => {
    expect(normalizeViewSwitcherOrder(["schedule", "habits", "tasks", "kanban"], ["tasks", "kanban", "schedule"])).toEqual([
      "schedule",
      "tasks",
      "kanban",
    ]);
  });

  it("moves a tab before another tab", () => {
    const res = moveTabInOrder(DEFAULT_VIEW_SWITCHER_ORDER, "schedule", "tasks", "before");
    expect(res).toEqual(["schedule", "tasks", "kanban", "habits"]);
  });

  it("moves a tab after another tab without duplicate indices", () => {
    const res = moveTabInOrder(DEFAULT_VIEW_SWITCHER_ORDER, "tasks", "kanban", "after");
    expect(res).toEqual(["kanban", "tasks", "schedule", "habits"]);

    const res2 = moveTabInOrder(DEFAULT_VIEW_SWITCHER_ORDER, "tasks", "habits", "after");
    expect(res2).toEqual(["kanban", "schedule", "habits", "tasks"]);
  });

  it("is a no-op when from equals to", () => {
    expect(moveTabInOrder(DEFAULT_VIEW_SWITCHER_ORDER, "kanban", "kanban", "before")).toEqual([
      "tasks",
      "kanban",
      "schedule",
      "habits",
    ]);
  });
});
