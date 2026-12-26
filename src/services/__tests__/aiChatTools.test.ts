import { get } from "svelte/store";
import {
  executeChatTool,
  CHAT_TOOLS,
  CHAT_TOOL_GROUPS,
  ENABLE_TOOLS_DEFINITION,
  UPDATE_PLAN_DEFINITION,
  filterEnabledTools,
  isCasualChatMessage,
  normalizePlanSteps,
  selectToolsForTurn,
  expandToolsForGroups,
  detectWikiBaseFromText,
  distillResearchEvidence,
  applyPendingNoteEdits,
} from "../aiChatTools";
import {
  tasks,
  projects,
  checklists,
  timeLogs,
  kanbanBoards,
  selectedDate,
  activeTab,
  taskFilter,
  aiTasksReveal,
  resetTaskViewStateForTests,
} from "../../task-tracker/stores";
import { customEventsStore } from "../customEvents";
import type { ITask } from "../../task-tracker/types";

// create/list/update tools never touch the vault — a stub app is enough.
const app = {} as never;

function makeTask(overrides: Partial<ITask> = {}): ITask {
  return {
    id: "t1",
    title: "Buy milk",
    completed: false,
    status: "todo",
    dateUID: "day-2026-07-10",
    projectId: null,
    priority: "medium",
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("CHAT_TOOLS", () => {
  it("declares the chat toolset with unique names", () => {
    const names = CHAT_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(
      expect.arrayContaining([
        "create_task",
        "list_tasks",
        "update_task",
        "delete_task",
        "list_projects",
        "get_day_load",
        "search_kanban",
        "create_workout_plan",
        "extract_tasks",
        "generate_subtasks",
        "summarize_notes",
        "search_notes",
        "read_note",
        "create_note",
        "append_note",
        "edit_note",
        "replace_in_note",
        "set_frontmatter",
        "delete_note",
        "rename_move_note",
        "list_folder",
        "list_tags",
        "get_active_note",
        "open_note",
        "daily_note",
        "get_outline",
        "get_links",
        "search_content",
        "vault_stats",
        "complete_task",
        "manage_checklist",
        "manage_events",
        "log_time",
        "web_search",
        "fetch_page",
        "fetch_pages",
        "web_research",
      ]),
    );
    for (const t of CHAT_TOOLS) {
      expect(t.parameters.type).toBe("object");
      expect(t.description.length).toBeGreaterThan(10);
    }
  });
});

describe("CHAT_TOOL_GROUPS / filterEnabledTools", () => {
  it("puts every tool in exactly one group", () => {
    const grouped = CHAT_TOOL_GROUPS.flatMap((g) => g.tools);
    expect(new Set(grouped).size).toBe(grouped.length);
    expect(new Set(grouped)).toEqual(new Set(CHAT_TOOLS.map((t) => t.name)));
  });

  it("drops disabled tools and keeps the rest", () => {
    const all = filterEnabledTools();
    expect(all).toHaveLength(CHAT_TOOLS.length);

    const withoutOne = filterEnabledTools(["create_task"]);
    expect(withoutOne.map((t) => t.name)).not.toContain("create_task");
    expect(withoutOne).toHaveLength(CHAT_TOOLS.length - 1);

    expect(filterEnabledTools(CHAT_TOOLS.map((t) => t.name))).toHaveLength(0);
  });

  it("narrows tool schemas by request intent and adds enable_tools escape hatch", () => {
    const webNoteTurn = selectToolsForTurn({
      userText: "В заметках по террарии найди вики ру и прицепи гиперссылки",
      hasAttachedNotes: true,
      webSearchOn: true,
    });
    const names = webNoteTurn.tools.map((t) => t.name);
    expect(webNoteTurn.narrowed).toBe(true);
    expect(names.length).toBeLessThanOrEqual(Math.floor(CHAT_TOOLS.length / 1.5));
    expect(names).toContain("read_note");
    expect(names).toContain("replace_in_note");
    expect(names).toContain("fetch_pages");
    expect(names).toContain("follow_links");
    expect(names).toContain("enable_tools");
    expect(names).not.toContain("create_workout_plan");

    // Short follow-up inherits prior user intent!
    const followup = selectToolsForTurn({
      userText: "работай бро",
      priorUserTexts: ["В заметках по террарии найди вики ру и прицепи гиперссылки"],
      hasAttachedNotes: true,
      webSearchOn: true,
    });
    expect(followup.tools.map((t) => t.name)).toContain("fetch_pages");
    expect(followup.tools.map((t) => t.name)).toContain("replace_in_note");

    // Task/calendar request selects tasks + planning without note/vault/web noise.
    const taskTurn = selectToolsForTurn({ userText: "добавь задачу на завтра в календарь" });
    expect(taskTurn.narrowed).toBe(true);
    expect(taskTurn.tools.map((t) => t.name)).toContain("create_task");
    expect(taskTurn.tools.map((t) => t.name)).toContain("manage_events");
    expect(taskTurn.tools.map((t) => t.name)).not.toContain("fetch_page");

    // Pure greetings / thanks / identity questions send ZERO tool schemas (saves ~10k tokens).
    const greetingTurn = selectToolsForTurn({ userText: "привет" });
    expect(greetingTurn.narrowed).toBe(true);
    expect(greetingTurn.tools).toHaveLength(0);
    expect(isCasualChatMessage("Привет, Влад!")).toBe(true);
    expect(isCasualChatMessage("Кто тебя создал?")).toBe(true);
    expect(isCasualChatMessage("Привет, создай задачу на завтра")).toBe(false);

    // Open-ended non-casual prompt narrows to just `enable_tools` instead of dumping all 41 schemas.
    const openTurn = selectToolsForTurn({ userText: "расскажи подробнее про эту концепцию" });
    expect(openTurn.narrowed).toBe(true);
    expect(openTurn.tools.map((t) => t.name)).toEqual(["enable_tools"]);
    const forcedAll = selectToolsForTurn({ userText: "расскажи подробнее про эту концепцию", forceAll: true });
    expect(forcedAll.narrowed).toBe(false);
    expect(forcedAll.tools).toHaveLength(CHAT_TOOLS.length);
    expect(JSON.stringify(CHAT_TOOLS).length).toBeLessThan(20000);

    // expandToolsForGroups unlocks the requested group and drops enable_tools once complete.
    const all = filterEnabledTools();
    const expanded = expandToolsForGroups(["tasks"], all, webNoteTurn.tools);
    expect(expanded.addedNames).toContain("create_task");
    expect(expanded.nextTools.map((t) => t.name)).toContain("create_task");
    expect(ENABLE_TOOLS_DEFINITION.name).toBe("enable_tools");
  });

  it("avoids mixing unrelated groups (tasks vs planning, auto-open notes, math & general questions)", () => {
    // Simple task command without calendar/meeting words selects ONLY tasks (+ enable_tools), not planning or update_plan.
    const simpleTask = selectToolsForTurn({ userText: "добавь задачу на завтра" });
    const simpleTaskNames = simpleTask.tools.map((t) => t.name);
    expect(simpleTask.narrowed).toBe(true);
    expect(simpleTaskNames).toContain("create_task");
    expect(simpleTaskNames).toContain("enable_tools");
    expect(simpleTaskNames).not.toContain("manage_events");
    expect(simpleTaskNames).not.toContain("create_workout_plan");
    expect(simpleTaskNames).not.toContain("update_plan");
    expect(simpleTaskNames).not.toContain("read_note");

    // Auto-open background note in Obsidian does NOT inject 19 note+vault tools into task or math prompts.
    const tasksWithOpenNote = selectToolsForTurn({
      userText: "что у меня в задачах",
      hasAttachedNotes: true,
      autoFollowedNote: true,
      vaultRetrieved: true,
    });
    const tasksWithOpenNoteNames = tasksWithOpenNote.tools.map((t) => t.name);
    expect(tasksWithOpenNoteNames).toContain("list_tasks");
    expect(tasksWithOpenNoteNames).not.toContain("manage_events");
    expect(tasksWithOpenNoteNames).not.toContain("read_note");
    expect(tasksWithOpenNoteNames).not.toContain("list_folder");
    expect(tasksWithOpenNoteNames).not.toContain("vault_stats");

    const mathWithOpenNote = selectToolsForTurn({
      userText: "сколько будет 2+2",
      hasAttachedNotes: true,
      autoFollowedNote: true,
    });
    expect(mathWithOpenNote.narrowed).toBe(true);
    expect(mathWithOpenNote.tools).toHaveLength(0);

    const regexQuestion = selectToolsForTurn({
      userText: "как написать регулярку",
      hasAttachedNotes: true,
      autoFollowedNote: true,
      priorUserTexts: ["добавь задачу на завтра"],
    });
    expect(regexQuestion.narrowed).toBe(true);
    expect(regexQuestion.tools.map((t) => t.name)).toEqual(["enable_tools"]);

    // Explicit reference to the open note grants compact note tools without dragging in vault (9) or analysis (2).
    const editOpenNote = selectToolsForTurn({
      userText: "допиши выводы в конец",
      hasAttachedNotes: true,
      autoFollowedNote: true,
    });
    const editOpenNoteNames = editOpenNote.tools.map((t) => t.name);
    expect(editOpenNoteNames).toEqual(
      expect.arrayContaining(["read_note", "append_note", "replace_in_note", "edit_note", "enable_tools"]),
    );
    expect(editOpenNoteNames).not.toContain("vault_stats");
    expect(editOpenNoteNames).not.toContain("list_folder");
    expect(editOpenNoteNames).not.toContain("analyze_sources");

    // Date overview without explicit task word selects both tasks and planning.
    const dayOverview = selectToolsForTurn({ userText: "что у меня сегодня?" });
    const dayOverviewNames = dayOverview.tools.map((t) => t.name);
    expect(dayOverviewNames).toContain("list_tasks");
    expect(dayOverviewNames).toContain("manage_events");
  });

  it("detects MediaWiki base URLs and distills research evidence via subagent helper", async () => {
    expect(detectWikiBaseFromText("найди на https://terraria.wiki.gg/ru крафт")).toBe(
      "https://terraria.wiki.gg/ru",
    );
    expect(detectWikiBaseFromText("проверь в террария вики ру")).toBe("https://terraria.wiki.gg/ru");
    expect(detectWikiBaseFromText("обычная задача без вики")).toBeNull();

    let capturedPrompt = "";
    const out = await distillResearchEvidence({
      task: "Дай ссылки на Зенит и Калейдоскоп",
      items: ["Зенит", "Калейдоскоп"],
      evidence: "## Wiki\n- Зенит: https://terraria.wiki.gg/ru/wiki/Зенит",
      maxChars: 2000,
      synthesize: async (_sys, user) => {
        capturedPrompt = user;
        return "- Зенит — https://terraria.wiki.gg/ru/wiki/Зенит";
      },
    });
    expect(capturedPrompt).toContain("Зенит");
    expect(out).toContain("https://terraria.wiki.gg/ru/wiki/Зенит");
  });

  it("exposes update_plan, keeps it in narrowed turns unless disabled, and normalizes steps", () => {
    expect(CHAT_TOOLS.map((t) => t.name)).toContain("update_plan");
    expect(CHAT_TOOL_GROUPS.find((g) => g.id === "planning")?.tools).toContain("update_plan");
    expect(UPDATE_PLAN_DEFINITION.name).toBe("update_plan");

    const webTurn = selectToolsForTurn({
      userText: "найди вики ру и прицепи ссылки в заметки",
      hasAttachedNotes: true,
      webSearchOn: true,
    });
    expect(webTurn.tools.map((t) => t.name)).toContain("update_plan");

    const disabledPlan = selectToolsForTurn({
      userText: "найди вики ру и прицепи ссылки в заметки",
      hasAttachedNotes: true,
      disabledTools: ["update_plan"],
    });
    expect(disabledPlan.tools.map((t) => t.name)).not.toContain("update_plan");

    expect(
      normalizePlanSteps([
        { id: "1", title: "Прочитать заметки", status: "in_progress", detail: "Маг и Воин" },
        { title: "   ", status: "pending" },
        { title: "Добавить ссылки", status: "unknown" },
      ]),
    ).toEqual([
      { id: "1", title: "Прочитать заметки", status: "in_progress", detail: "Маг и Воин" },
      { id: "s2", title: "Добавить ссылки", status: "pending" },
    ]);

    expect(
      normalizePlanSteps([
        {
          id: "s1",
          title: "Собрать вакансии",
          status: "done",
          action: "Читаю jobs.friend.work/skillbox",
          result: "Загружено 117 вакансий, 75 удалённых",
        },
        {
          id: "s2",
          title: "Сравнить зарплаты",
          status: "in_progress",
          action: "Считаю медиану и фильтрую вакансии от 40k",
        },
      ]),
    ).toEqual([
      {
        id: "s1",
        title: "Собрать вакансии",
        status: "done",
        action: "Читаю jobs.friend.work/skillbox",
        result: "Загружено 117 вакансий, 75 удалённых",
      },
      {
        id: "s2",
        title: "Сравнить зарплаты",
        status: "in_progress",
        action: "Считаю медиану и фильтрую вакансии от 40k",
      },
    ]);
  });
});

describe("executeChatTool / create_task", () => {
  beforeEach(() => tasks.set([]));

  it("creates a task with defaults for missing fields", async () => {
    const res = await executeChatTool(app, {
      id: "call_1",
      name: "create_task",
      args: { title: "Buy milk" },
    });
    const all = get(tasks);
    expect(all).toHaveLength(1);
    expect(all[0].title).toBe("Buy milk");
    expect(all[0].status).toBe("todo");
    expect(all[0].priority).toBe("medium");
    expect(all[0].dateUID).toMatch(/^day-\d{4}-\d{2}-\d{2}$/);
    expect(res.output).toContain("Buy milk");
    expect(res.notice).toContain("Buy milk");
  });

  it("maps time, priority and description", async () => {
    await executeChatTool(app, {
      id: "call_1",
      name: "create_task",
      args: {
        title: "Deep work",
        date: "2026-07-15",
        scheduledTime: "9.30",
        estimatedMinutes: 90,
        priority: "high",
        description: "Focus block",
      },
    });
    const t = get(tasks)[0];
    expect(t.dateUID).toBe("day-2026-07-15");
    expect(t.scheduledTime).toBe("09:30");
    expect(t.endTime).toBe("11:00");
    expect(t.priority).toBe("high");
    expect(t.description).toBe("Focus block");
    expect(t.estimatedTime).toBe(90);
  });

  it("rejects a missing title", async () => {
    const res = await executeChatTool(app, {
      id: "call_1",
      name: "create_task",
      args: {},
    });
    expect(res.output).toMatch(/error/i);
    expect(get(tasks)).toHaveLength(0);
  });

  it("parses relative/flexible dates, undated inbox tasks, and emoji-prefixed projects", async () => {
    projects.set([
      {
        id: "p-work",
        name: "💼 Работа",
        color: "#1f618d",
        icon: "💼",
        folder: null,
        archived: false,
        sortOrder: 0,
        createdAt: 1,
      },
    ]);
    await executeChatTool(app, {
      id: "c1",
      name: "create_task",
      args: { title: "Планёрка", date: "25.12.2026", project: "Работа", time: "11:00" },
    });
    await executeChatTool(app, {
      id: "c2",
      name: "create_task",
      args: { title: "Идея без даты", undated: true },
    });
    const all = get(tasks);
    expect(all[0]).toMatchObject({
      title: "Планёрка",
      dateUID: "day-2026-12-25",
      projectId: "p-work",
      scheduledTime: "11:00",
    });
    expect(all[1]).toMatchObject({
      title: "Идея без даты",
      dateUID: "",
    });
  });

  it("reveals AI-created tasks in the task list despite stale dateUID, status tab, or project filter", async () => {
    resetTaskViewStateForTests();
    // Simulate Obsidian runtime: selectedDate has TZ suffix, activeTab is "done", project filter is unrelated
    selectedDate.set("day-2026-12-20T00:00:00+03:00");
    activeTab.set("done");
    taskFilter.set({ projectId: "other-proj" });

    await executeChatTool(app, {
      id: "r1",
      name: "create_task",
      args: { title: "Подготовить отчёт", date: "2026-12-25" },
    });

    expect(get(activeTab)).toBe("all");
    expect(get(taskFilter).projectId).toBeNull();
    expect(get(selectedDate)).toBe("day-2026-12-25");
    expect(get(aiTasksReveal)?.dates).toEqual(["2026-12-25"]);

    // Multi-day batch switches to «Все задачи» (selectedDate = null) so all days are visible
    await executeChatTool(app, {
      id: "r2",
      name: "create_task",
      args: { title: "Задача на субботу", date: "2026-12-26" },
    });
    selectedDate.set("day-2026-12-25");
    const t1 = get(tasks)[0];
    const t2 = get(tasks)[1];
    resetTaskViewStateForTests();
    selectedDate.set("day-2026-12-20T00:00:00+03:00");
    const { revealAiCreatedTasks } = await import("../../task-tracker/stores");
    revealAiCreatedTasks([t1, t2]);
    expect(get(selectedDate)).toBeNull();
    expect(get(aiTasksReveal)?.dates).toEqual(["2026-12-25", "2026-12-26"]);
  });
});

describe("executeChatTool / list_tasks", () => {
  beforeEach(() => {
    tasks.set([
      makeTask({ id: "a", title: "Mon", dateUID: "day-2026-07-10" }),
      makeTask({ id: "b", title: "Tue", dateUID: "day-2026-07-11", status: "done" }),
      makeTask({ id: "c", title: "Wed", dateUID: "day-2026-07-12" }),
    ]);
    projects.set([]);
  });

  it("lists everything when no filter is given", async () => {
    const res = await executeChatTool(app, { id: "1", name: "list_tasks", args: {} });
    expect(res.output).toContain("Mon");
    expect(res.output).toContain("Wed");
  });

  it("filters by date range", async () => {
    const res = await executeChatTool(app, {
      id: "1",
      name: "list_tasks",
      args: { dateFrom: "2026-07-11", dateTo: "2026-07-11" },
    });
    expect(res.output).toContain("Tue");
    expect(res.output).not.toContain("Mon");
  });

  it("filters by status", async () => {
    const res = await executeChatTool(app, {
      id: "1",
      name: "list_tasks",
      args: { status: "done" },
    });
    expect(res.output).toContain("Tue");
    expect(res.output).not.toContain("Mon");
  });
});

describe("executeChatTool / update_task", () => {
  beforeEach(() => {
    tasks.set([
      makeTask({ id: "t1", title: "Buy milk", dateUID: "day-2026-07-10" }),
      makeTask({ id: "t2", title: "Other", dateUID: "day-2026-07-10" }),
    ]);
    projects.set([]);
  });

  it("updates by exact id", async () => {
    const res = await executeChatTool(app, {
      id: "1",
      name: "update_task",
      args: { taskId: "t1", status: "done", priority: "high" },
    });
    const t = get(tasks).find((x) => x.id === "t1");
    expect(t?.status).toBe("done");
    expect(t?.completed).toBe(true);
    expect(t?.priority).toBe("high");
    expect(res.notice).toContain("Buy milk");
  });

  it("resolves a unique title and moves the date", async () => {
    await executeChatTool(app, {
      id: "1",
      name: "update_task",
      args: { taskId: "Buy milk", date: "2026-07-20" },
    });
    const t = get(tasks).find((x) => x.id === "t1");
    expect(t?.dateUID).toBe("day-2026-07-20");
  });

  it("clears the date when the model sends none / empty / null", async () => {
    const none = await executeChatTool(app, {
      id: "1",
      name: "update_task",
      args: { taskId: "t1", date: "none" },
    });
    expect(none.output).not.toMatch(/error/i);
    expect(get(tasks).find((x) => x.id === "t1")?.dateUID).toBe("");

    await executeChatTool(app, {
      id: "2",
      name: "update_task",
      args: { taskId: "t1", date: "2026-07-15" },
    });
    await executeChatTool(app, {
      id: "3",
      name: "update_task",
      args: { taskId: "t1", date: "" },
    });
    expect(get(tasks).find((x) => x.id === "t1")?.dateUID).toBe("");

    await executeChatTool(app, {
      id: "4",
      name: "update_task",
      args: { taskId: "t1", date: "2026-07-15" },
    });
    await executeChatTool(app, {
      id: "5",
      name: "update_task",
      args: { taskId: "t1", date: null },
    });
    expect(get(tasks).find((x) => x.id === "t1")?.dateUID).toBe("");
  });

  it("clears time and estimate alongside date", async () => {
    await executeChatTool(app, {
      id: "1",
      name: "update_task",
      args: {
        taskId: "t1",
        date: "2026-07-15",
        scheduledTime: "10:00",
        endTime: "11:00",
        estimatedMinutes: 60,
      },
    });
    const filled = get(tasks).find((x) => x.id === "t1");
    expect(filled?.dateUID).toBe("day-2026-07-15");
    expect(filled?.scheduledTime).toBe("10:00");

    await executeChatTool(app, {
      id: "2",
      name: "update_task",
      args: { taskId: "t1", date: "none", scheduledTime: "none", endTime: "none", estimatedMinutes: "none" },
    });
    const cleared = get(tasks).find((x) => x.id === "t1");
    expect(cleared?.dateUID).toBe("");
    expect(cleared?.scheduledTime).toBeUndefined();
    expect(cleared?.endTime).toBeUndefined();
    expect(cleared?.estimatedTime).toBeUndefined();
  });

  it("rejects invalid dates instead of silently ignoring them", async () => {
    const res = await executeChatTool(app, {
      id: "1",
      name: "update_task",
      args: { taskId: "t1", date: "not-a-date" },
    });
    expect(res.output).toMatch(/invalid date/i);
    expect(get(tasks).find((x) => x.id === "t1")?.dateUID).toBe("day-2026-07-10");
  });

  it("reports unknown tasks without touching the store", async () => {
    const res = await executeChatTool(app, {
      id: "1",
      name: "update_task",
      args: { taskId: "nope", title: "x" },
    });
    expect(res.output).toMatch(/no task/i);
    expect(get(tasks)).toHaveLength(2);
  });

  it("needs at least one change", async () => {
    const res = await executeChatTool(app, {
      id: "1",
      name: "update_task",
      args: { taskId: "t1" },
    });
    expect(res.output).toMatch(/nothing to update/i);
  });
});

describe("executeChatTool / misc", () => {
  it("answers with an error for unknown tool names", async () => {
    const res = await executeChatTool(app, {
      id: "1",
      name: "drop_database",
      args: {},
    });
    expect(res.output).toMatch(/unknown tool/i);
  });

  it("reports a missing note instead of throwing", async () => {
    const res = await executeChatTool(
      {
        vault: {
          getMarkdownFiles: () => [],
        },
      } as never,
      { id: "1", name: "read_note", args: { path: "ghost" } },
    );
    expect(res.output).toMatch(/no note/i);
  });
});

describe("executeChatTool / notes", () => {
  function noteApp(notes: Array<{ path: string; basename: string; content: string }>) {
    const files = notes.map((n) => ({
      path: n.path,
      basename: n.basename,
      extension: "md",
      stat: { mtime: 1 },
    }));
    return {
      vault: {
        getMarkdownFiles: () => files,
        cachedRead: (f: { path: string }) =>
          Promise.resolve(notes.find((n) => n.path === f.path)?.content ?? ""),
      },
    } as never;
  }

  const sample = noteApp([
    { path: "Recipes/Borscht.md", basename: "Borscht", content: "# Borscht\nBeet soup recipe." },
    { path: "Work/Meeting.md", basename: "Meeting", content: "Talk about roadmap." },
    { path: "Ideas.md", basename: "Ideas", content: "Some ideas about borscht variations." },
  ]);

  it("finds notes by name", async () => {
    const res = await executeChatTool(sample, {
      id: "1",
      name: "search_notes",
      args: { query: "meeting" },
    });
    expect(res.output).toContain("Work/Meeting.md");
    expect(res.output).not.toContain("Recipes/Borscht.md");
  });

  it("finds notes by content", async () => {
    const res = await executeChatTool(sample, {
      id: "1",
      name: "search_notes",
      args: { query: "roadmap" },
    });
    expect(res.output).toContain("Work/Meeting.md");
  });

  it("reports when nothing matches", async () => {
    const res = await executeChatTool(sample, {
      id: "1",
      name: "search_notes",
      args: { query: "zzz-nothing" },
    });
    expect(res.output).toMatch(/no notes/i);
  });

  it("reads a note by unique title", async () => {
    const res = await executeChatTool(sample, {
      id: "1",
      name: "read_note",
      args: { path: "Borscht" },
    });
    expect(res.output).toContain("Beet soup recipe.");
    expect(res.output).toContain("Recipes/Borscht.md");
  });

  it("reads a note by exact path", async () => {
    const res = await executeChatTool(sample, {
      id: "1",
      name: "read_note",
      args: { path: "Work/Meeting.md" },
    });
    expect(res.output).toContain("Talk about roadmap.");
  });

  it("reads notes longer than 4000 chars and supports offset, line range, and heading", async () => {
    const longNote = [
      "# Guide",
      "## Weapons",
      ...Array.from({ length: 80 }, (_, i) => `- Weapon ${i + 1}: ${"x".repeat(60)}`),
      "## Armor",
      "- Spooky armor\n- Stardust armor",
      "## Accessories",
      "- Celestial shell",
    ].join("\n");
    const files = [{ path: "Guide.md", basename: "Guide", extension: "md", stat: { mtime: 1 } }];
    const app = {
      vault: {
        getMarkdownFiles: () => files,
        cachedRead: () => Promise.resolve(longNote),
      },
    } as never;

    // Reads past the old 4000-char ceiling by default.
    const full = await executeChatTool(app, {
      id: "1",
      name: "read_note",
      args: { path: "Guide.md" },
    });
    expect(full.output).toContain("Spooky armor");
    expect(full.output).toContain("Celestial shell");

    // Small maxChars returns an actionable offset hint and offset reads the remainder.
    const part1 = await executeChatTool(app, {
      id: "2",
      name: "read_note",
      args: { path: "Guide.md", maxChars: 600 },
    });
    expect(part1.output).toContain("truncated:");
    expect(part1.output).toContain("offset=600");

    const part2 = await executeChatTool(app, {
      id: "3",
      name: "read_note",
      args: { path: "Guide.md", offset: longNote.indexOf("## Armor") },
    });
    expect(part2.output).toContain("Spooky armor");
    expect(part2.output).toContain("Celestial shell");

    // Line range read.
    const ranged = await executeChatTool(app, {
      id: "4",
      name: "read_note",
      args: { path: "Guide.md", startLine: 1, endLine: 3 },
    });
    expect(ranged.output).toContain("Weapon 1");
    expect(ranged.output).not.toContain("Spooky armor");

    // Heading section read (including subsections).
    const byHeading = await executeChatTool(app, {
      id: "5",
      name: "read_note",
      args: { path: "Guide.md", heading: "Armor" },
    });
    expect(byHeading.output).toContain("Spooky armor");
    expect(byHeading.output).toContain("Stardust armor");
    expect(byHeading.output).not.toContain("Weapon 1");

    // Missing heading lists available headings.
    const missing = await executeChatTool(app, {
      id: "6",
      name: "read_note",
      args: { path: "Guide.md", heading: "Nonexistent" },
    });
    expect(missing.output).toMatch(/not found/i);
    expect(missing.output).toContain("Armor");
  });
});

describe("executeChatTool / smoke", () => {
  beforeEach(() => {
    tasks.set([]);
    projects.set([]);
  });

  it("every declared tool executes and returns non-empty output", async () => {
    const appStub = {
      workspace: { getActiveViewOfType: () => null },
      vault: {
        getMarkdownFiles: () => [],
        cachedRead: () => Promise.resolve(""),
        getAbstractFileByPath: () => null,
        create: () => Promise.resolve({ path: "x.md" }),
        createFolder: () => Promise.resolve(),
        read: () => Promise.resolve(""),
        modify: () => Promise.resolve(),
      },
    } as never;
    const argsFor: Record<string, Record<string, unknown>> = {
      create_task: { title: "Smoke task", date: "2026-07-10" },
      list_tasks: {},
      update_task: { taskId: "Smoke task", priority: "high" },
      delete_task: { taskId: "Smoke task" },
      list_projects: {},
      get_day_load: { dateFrom: "2026-07-10" },
      search_kanban: { query: "smoke" },
      create_workout_plan: { goal: "health" },
      extract_tasks: { path: "x" },
      generate_subtasks: { taskId: "Smoke task" },
      summarize_notes: { path: "x" },
      search_notes: { query: "x" },
      read_note: { path: "x" },
      create_note: { title: "Smoke note", folder: "Smoke" },
      append_note: { path: "x", content: "more text" },
      edit_note: { path: "x", content: "new body", mode: "replace" },
      replace_in_note: { path: "x", edits: [{ find: "a", replace: "b" }] },
      set_frontmatter: { path: "x", set: { status: "open" } },
      delete_note: { path: "x", confirm: true },
      rename_move_note: { path: "x", newPath: "y.md" },
      list_folder: {},
      list_tags: {},
      get_active_note: {},
      open_note: { path: "x" },
      daily_note: { date: "2026-07-10", action: "resolve" },
      get_outline: { path: "x" },
      get_links: { path: "x" },
      search_content: { query: "x" },
      vault_stats: {},
      complete_task: { taskId: "Smoke task" },
      manage_checklist: { taskId: "Smoke task", action: "list" },
      manage_events: { action: "list" },
      log_time: { action: "list" },
    };
    for (const tool of CHAT_TOOLS) {
      const res = await executeChatTool(appStub, {
        id: `smoke_${tool.name}`,
        name: tool.name,
        args: argsFor[tool.name],
      });
      expect(typeof res.output).toBe("string");
      expect(res.output.length).toBeGreaterThan(0);
    }
    expect(get(tasks)).toHaveLength(1);
    expect(get(tasks)[0].priority).toBe("high");
  });
});

describe("executeChatTool / create_note & append_note", () => {
  /** In-memory vault with the handful of APIs the note tools use. */
  function makeVaultApp() {
    const files = new Map<string, string>();
    const folders = new Set<string>();
    const app = {
      vault: {
        getMarkdownFiles: () =>
          [...files.keys()].map((path) => ({
            path,
            basename: path.replace(/\.md$/, "").split("/").pop() ?? path,
            extension: "md",
            stat: { mtime: 1 },
          })),
        getAbstractFileByPath: (p: string) =>
          files.has(p) ? { path: p } : folders.has(p) ? { path: p } : null,
        createFolder: (p: string) => {
          folders.add(p);
          return Promise.resolve({ path: p });
        },
        create: (p: string, content: string) => {
          if (files.has(p)) return Promise.reject(new Error("File already exists"));
          files.set(p, content);
          return Promise.resolve({ path: p });
        },
        cachedRead: (f: { path: string }) => Promise.resolve(files.get(f.path) ?? ""),
        read: (f: { path: string }) => Promise.resolve(files.get(f.path) ?? ""),
        modify: (f: { path: string }, content: string) => {
          files.set(f.path, content);
          return Promise.resolve();
        },
      },
    };
    return { app: app as never, files };
  }

  it("creates a note in the vault root", async () => {
    const { app, files } = makeVaultApp();
    const res = await executeChatTool(app, {
      id: "1",
      name: "create_note",
      args: { title: "Shopping", content: "- milk" },
    });
    expect(res.output).toContain("Shopping.md");
    expect(files.get("Shopping.md")).toBe("- milk\n");
    expect(res.notice).toContain("Shopping.md");
  });

  it("creates the folder when missing and nests the note inside", async () => {
    const { app, files } = makeVaultApp();
    const res = await executeChatTool(app, {
      id: "1",
      name: "create_note",
      args: { title: "Report", folder: "Work/2026", content: "# Report" },
    });
    expect(res.output).toContain("Work/2026/Report.md");
    expect(files.get("Work/2026/Report.md")).toBe("# Report\n");
  });

  it("sanitizes illegal characters in the title", async () => {
    const { app, files } = makeVaultApp();
    await executeChatTool(app, {
      id: "1",
      name: "create_note",
      args: { title: 'We:ird/*?"<>| name' },
    });
    expect([...files.keys()]).toEqual(["Weird name.md"]);
  });

  it("refuses to overwrite an existing note", async () => {
    const { app, files } = makeVaultApp();
    files.set("Dup.md", "old");
    const res = await executeChatTool(app, {
      id: "1",
      name: "create_note",
      args: { title: "Dup", content: "new" },
    });
    expect(res.output).toMatch(/already exists/i);
    expect(files.get("Dup.md")).toBe("old");
  });

  it("appends to an existing note", async () => {
    const { app, files } = makeVaultApp();
    files.set("Log.md", "first line");
    const res = await executeChatTool(app, {
      id: "1",
      name: "append_note",
      args: { path: "Log", content: "second line" },
    });
    expect(files.get("Log.md")).toBe("first line\nsecond line\n");
    expect(res.notice).toContain("Log.md");
  });

  it("points to create_note when the target is missing", async () => {
    const { app } = makeVaultApp();
    const res = await executeChatTool(app, {
      id: "1",
      name: "append_note",
      args: { path: "Ghost", content: "x" },
    });
    expect(res.output).toMatch(/create_note/i);
  });
});

describe("executeChatTool / delete_task", () => {
  beforeEach(() => {
    tasks.set([makeTask({ id: "t1", title: "Buy milk", dateUID: "day-2026-07-10" })]);
    projects.set([]);
  });

  it("refuses to delete without confirm:true", async () => {
    const res = await executeChatTool(app, {
      id: "1",
      name: "delete_task",
      args: { taskId: "t1" },
    });
    expect(res.output).toMatch(/confirm/i);
    expect(get(tasks)).toHaveLength(1);
  });

  it("deletes when the user confirmed", async () => {
    const res = await executeChatTool(app, {
      id: "1",
      name: "delete_task",
      args: { taskId: "t1", confirm: true },
    });
    expect(get(tasks)).toHaveLength(0);
    expect(res.notice).toContain("Buy milk");
    expect(typeof res.undo).toBe("function");
  });
});

describe("executeChatTool / list_projects & get_day_load", () => {
  it("lists project names", async () => {
    projects.set([
      {
        id: "p1",
        name: "Work",
        color: "#fff",
        icon: "",
        folder: "Work",
        archived: false,
        sortOrder: 0,
        createdAt: 1,
      },
    ]);
    const res = await executeChatTool(app, { id: "1", name: "list_projects", args: {} });
    expect(res.output).toContain("Work");
    expect(res.output).toContain("p1");
  });

  it("summarizes busy blocks for the day", async () => {
    tasks.set([
      makeTask({
        id: "a",
        title: "Standup",
        dateUID: "day-2026-07-10",
        scheduledTime: "10:00",
        endTime: "10:30",
      }),
    ]);
    const res = await executeChatTool(app, {
      id: "1",
      name: "get_day_load",
      args: { dateFrom: "2026-07-10" },
    });
    expect(res.output).toContain("2026-07-10");
    expect(res.output).toContain("10:00-10:30");
  });

  it("reports a free day", async () => {
    tasks.set([]);
    const res = await executeChatTool(app, {
      id: "1",
      name: "get_day_load",
      args: { dateFrom: "2026-07-10", dateTo: "2026-07-10" },
    });
    expect(res.output).toContain("free");
  });
});

describe("executeChatTool / update_task extras", () => {
  beforeEach(() => {
    tasks.set([makeTask({ id: "t1", title: "Buy milk", dateUID: "day-2026-07-10" })]);
    projects.set([
      {
        id: "p1",
        name: "Errands",
        color: "#fff",
        icon: "",
        folder: null,
        archived: false,
        sortOrder: 0,
        createdAt: 1,
      },
    ]);
  });

  it("sets project and estimatedMinutes", async () => {
    await executeChatTool(app, {
      id: "1",
      name: "update_task",
      args: { taskId: "t1", project: "Errands", estimatedMinutes: 45 },
    });
    const t = get(tasks)[0];
    expect(t.projectId).toBe("p1");
    expect(t.estimatedTime).toBe(45);
  });

  it("filters list_tasks by project and query", async () => {
    tasks.set([
      makeTask({ id: "a", title: "Buy milk", dateUID: "day-2026-07-10", projectId: "p1" }),
      makeTask({ id: "b", title: "Write code", dateUID: "day-2026-07-10" }),
    ]);
    const byProj = await executeChatTool(app, {
      id: "1",
      name: "list_tasks",
      args: { project: "Errands" },
    });
    expect(byProj.output).toContain("Buy milk");
    expect(byProj.output).not.toContain("Write code");

    const byQuery = await executeChatTool(app, {
      id: "2",
      name: "list_tasks",
      args: { query: "code" },
    });
    expect(byQuery.output).toContain("Write code");
    expect(byQuery.output).not.toContain("Buy milk");
  });
});

describe("executeChatTool / create_workout_plan questionnaire", () => {
  beforeEach(() => {
    tasks.set([]);
    projects.set([]);
  });

  it("returns interview questions when the profile is incomplete", async () => {
    const res = await executeChatTool(app, {
      id: "1",
      name: "create_workout_plan",
      args: { goal: "health" },
    });
    expect(res.output).toMatch(/questionnaire/i);
    expect(res.output).toContain("level");
    expect(res.output).toContain("daysOfWeek");
    expect(get(tasks)).toHaveLength(0);
  });

  it("lists every missing required field", async () => {
    const res = await executeChatTool(app, {
      id: "1",
      name: "create_workout_plan",
      args: {},
    });
    for (const field of ["goal", "level", "location", "daysOfWeek", "sessionMinutes"]) {
      expect(res.output).toContain(field);
    }
  });
});

describe("executeChatTool / vault tools", () => {
  function makeVaultApp(initial: Record<string, string> = {}) {
    const files = new Map<string, string>(Object.entries(initial));
    const folders = new Set<string>();
    for (const path of files.keys()) {
      const parts = path.split("/").slice(0, -1);
      for (let i = 1; i <= parts.length; i++) folders.add(parts.slice(0, i).join("/"));
    }
    const app = {
      vault: {
        getMarkdownFiles: () =>
          [...files.keys()].map((path) => ({
            path,
            basename: path.replace(/\.md$/, "").split("/").pop() ?? path,
            extension: "md",
            stat: { mtime: 1 },
          })),
        getAbstractFileByPath: (p: string) =>
          files.has(p) ? { path: p } : folders.has(p) ? { path: p } : null,
        createFolder: (p: string) => {
          folders.add(p);
          return Promise.resolve({ path: p });
        },
        create: (p: string, content: string) => {
          if (files.has(p)) return Promise.reject(new Error("File already exists"));
          files.set(p, content);
          return Promise.resolve({ path: p });
        },
        cachedRead: (f: { path: string }) => Promise.resolve(files.get(f.path) ?? ""),
        read: (f: { path: string }) => Promise.resolve(files.get(f.path) ?? ""),
        modify: (f: { path: string }, content: string) => {
          files.set(f.path, content);
          return Promise.resolve();
        },
      },
      fileManager: {
        trashFile: (f: { path: string }) => {
          files.delete(f.path);
          return Promise.resolve();
        },
        renameFile: (f: { path: string }, newPath: string) => {
          const content = files.get(f.path) ?? "";
          files.delete(f.path);
          files.set(newPath, content);
          return Promise.resolve();
        },
      },
    };
    return { app: app as never, files };
  }

  it("edit_note replaces the body and keeps frontmatter", async () => {
    const { app, files } = makeVaultApp({
      "Note.md": "---\ntitle: Keep\n---\n# Old\nbody\n",
    });
    const res = await executeChatTool(app, {
      id: "1",
      name: "edit_note",
      args: { path: "Note", content: "# New\nfresh", mode: "replace" },
    });
    expect(res.output).toContain("Edited note");
    const out = files.get("Note.md") ?? "";
    expect(out).toContain("title: Keep");
    expect(out).toContain("# New");
    expect(out).not.toContain("# Old");
  });

  it("edit_note mode=section swaps only the matching heading block", async () => {
    const { app, files } = makeVaultApp({
      "Plan.md": "# Title\nintro\n## Phase 1\nold plan\n## Phase 2\nkeep me\n",
    });
    await executeChatTool(app, {
      id: "1",
      name: "edit_note",
      args: {
        path: "Plan",
        mode: "section",
        heading: "Phase 1",
        content: "new plan line",
      },
    });
    const out = files.get("Plan.md") ?? "";
    expect(out).toContain("## Phase 1");
    expect(out).toContain("new plan line");
    expect(out).not.toContain("old plan");
    expect(out).toContain("keep me");
    expect(out).toContain("intro");
  });

  it("edit_note creates a missing section instead of failing", async () => {
    const { app, files } = makeVaultApp({ "Plan.md": "# A\n" });
    const res = await executeChatTool(app, {
      id: "1",
      name: "edit_note",
      args: { path: "Plan", mode: "section", heading: "Nope", content: "x" },
    });
    expect(res.output).toContain("Edited note");
    const out = files.get("Plan.md") ?? "";
    expect(out).toContain("## Nope");
    expect(out).toContain("x");
    expect(out).toContain("# A");
  });

  it("replace_in_note applies multiple targeted replacements in one call with undo", async () => {
    const original = "| Оружие | Урон |\n| Зенит | 190 |\n| Калейдоскоп | 175 |\n";
    const { app, files } = makeVaultApp({ "Guide.md": original });
    const res = await executeChatTool(app, {
      id: "1",
      name: "replace_in_note",
      args: {
        path: "Guide.md",
        edits: [
          { find: "| Зенит |", replace: "| [Зенит](https://terraria.wiki.gg/ru/wiki/Зенит) |" },
          { find: "| Калейдоскоп |", replace: "| [Калейдоскоп](https://terraria.wiki.gg/ru/wiki/Калейдоскоп) |" },
          { find: "| Отсутствует |", replace: "| x |" },
        ],
      },
    });
    expect(res.output).toContain("applied 2/3");
    expect(res.output).toContain("Not found (1)");
    expect(files.get("Guide.md")).toContain("[Зенит](https://terraria.wiki.gg/ru/wiki/Зенит)");
    expect(files.get("Guide.md")).toContain("[Калейдоскоп](https://terraria.wiki.gg/ru/wiki/Калейдоскоп)");
    await res.undo?.();
    expect(files.get("Guide.md")).toBe(original);
  });

  it("reports markdown integrity warnings after bad edits and supports dry-run Plan -> Apply", async () => {
    const original = "| Item | Link |\n| --- | --- |\n| Zenith | - |\n";
    const { app, files } = makeVaultApp({ "Table.md": original });

    // Bad edit introduces broken table column count and broken URL space — surfaced in output & noteEdit.warnings.
    const bad = await executeChatTool(app, {
      id: "bad1",
      name: "replace_in_note",
      args: {
        path: "Table.md",
        edits: [{ find: "| Zenith | - |", replace: "| Zenith | [Zenith](https://a.test/bad url) | extra |" }],
      },
    });
    expect(bad.noteEdit?.path).toBe("Table.md");
    expect(bad.noteEdit?.warnings.length).toBeGreaterThan(0);
    expect(bad.output).toContain("Integrity warnings");

    // Restore and test Plan -> Apply (dryRunNoteEdits: true) does not write until applied.
    files.set("Table.md", original);
    const buffer = new Map();
    const planned = await executeChatTool(
      app,
      {
        id: "plan1",
        name: "replace_in_note",
        args: {
          path: "Table.md",
          edits: [{ find: "| Zenith | - |", replace: "| Zenith | [Zenith](https://terraria.wiki.gg/ru/wiki/Zenith) |" }],
        },
      },
      undefined,
      { dryRunNoteEdits: true, pendingEditsBuffer: buffer },
    );
    expect(files.get("Table.md")).toBe(original);
    expect(planned.pendingEdit?.path).toBe("Table.md");
    expect(planned.pendingEdit?.added).toBe(1);
    expect(planned.output).toContain("[PLAN");

    const res = await applyPendingNoteEdits(app, [...buffer.values()]);
    expect(res.applied).toHaveLength(1);
    expect(res.errors).toEqual([]);
    expect(files.get("Table.md")).toContain("[Zenith](https://terraria.wiki.gg/ru/wiki/Zenith)");
    await res.undo?.();
    expect(files.get("Table.md")).toBe(original);
  });

  it("set_frontmatter updates and removes keys", async () => {
    const { app, files } = makeVaultApp({
      "Meta.md": "---\nstatus: draft\ntags:\n  - a\n---\nbody\n",
    });
    const res = await executeChatTool(app, {
      id: "1",
      name: "set_frontmatter",
      args: { path: "Meta", set: { status: "done", rating: 5 }, remove: ["tags"] },
    });
    expect(res.output).toContain("Updated frontmatter");
    const out = files.get("Meta.md") ?? "";
    expect(out).toContain("status: done");
    expect(out).toContain("rating: 5");
    expect(out).not.toContain("tags:");
    expect(out).toContain("body");
  });

  it("set_frontmatter without set/remove lists current keys", async () => {
    const { app } = makeVaultApp({
      "Meta.md": "---\nstatus: draft\n---\nbody\n",
    });
    const res = await executeChatTool(app, {
      id: "1",
      name: "set_frontmatter",
      args: { path: "Meta" },
    });
    expect(res.output).toContain("status");
  });

  it("delete_note requires confirm and can undo", async () => {
    const { app, files } = makeVaultApp({ "Gone.md": "secret" });
    const refused = await executeChatTool(app, {
      id: "1",
      name: "delete_note",
      args: { path: "Gone" },
    });
    expect(refused.output).toMatch(/confirm/i);
    expect(files.has("Gone.md")).toBe(true);

    const ok = await executeChatTool(app, {
      id: "2",
      name: "delete_note",
      args: { path: "Gone", confirm: true },
    });
    expect(files.has("Gone.md")).toBe(false);
    await ok.undo?.();
    expect(files.get("Gone.md")).toBe("secret");
  });

  it("rename_move_note moves the file and undoes", async () => {
    const { app, files } = makeVaultApp({ "Old.md": "hello" });
    const res = await executeChatTool(app, {
      id: "1",
      name: "rename_move_note",
      args: { path: "Old", newPath: "Archive/Neu" },
    });
    expect(files.get("Archive/Neu.md")).toBe("hello");
    expect(files.has("Old.md")).toBe(false);
    await res.undo?.();
    expect(files.get("Old.md")).toBe("hello");
    expect(files.has("Archive/Neu.md")).toBe(false);
  });

  it("list_folder renders a nested tree", async () => {
    const { app } = makeVaultApp({
      "Work/Meetings/2026.md": "x",
      "Work/Roadmap.md": "x",
      "Home.md": "x",
    });
    const res = await executeChatTool(app, {
      id: "1",
      name: "list_folder",
      args: { folder: "Work", depth: 3 },
    });
    expect(res.output).toContain("Work");
    expect(res.output).toContain("Meetings/");
    expect(res.output).toContain("2026.md");
    expect(res.output).toContain("Roadmap.md");
    expect(res.output).not.toContain("Home.md");
  });

  it("list_tags counts frontmatter and inline tags", async () => {
    const { app } = makeVaultApp({
      "A.md": "---\ntags:\n  - project\n  - work\n---\nSee #work and #inbox\n",
      "B.md": "just #project\n",
    });
    const res = await executeChatTool(app, {
      id: "1",
      name: "list_tags",
      args: {},
    });
    expect(res.output).toContain("#project (2)");
    expect(res.output).toContain("#work (2)");
    expect(res.output).toContain("#inbox (1)");
  });
});

describe("executeChatTool / workspace & daily note", () => {
  function makeWorkspaceApp(initial: Record<string, string> = {}, activePath?: string) {
    const files = new Map<string, string>(Object.entries(initial));
    const opened: string[] = [];
    let activeFile: { path: string; basename: string; extension: string } | null = activePath
      ? {
          path: activePath,
          basename: activePath.replace(/\.md$/, "").split("/").pop() ?? activePath,
          extension: "md",
        }
      : null;
    const folders = new Set<string>();
    for (const path of files.keys()) {
      const parts = path.split("/").slice(0, -1);
      for (let i = 1; i <= parts.length; i++) folders.add(parts.slice(0, i).join("/"));
    }
    const app = {
      vault: {
        getMarkdownFiles: () =>
          [...files.keys()].map((path) => ({
            path,
            basename: path.replace(/\.md$/, "").split("/").pop() ?? path,
            extension: "md",
            stat: { mtime: 1 },
          })),
        getAbstractFileByPath: (p: string) =>
          files.has(p) ? { path: p, basename: p.replace(/\.md$/, ""), extension: "md" } : folders.has(p) ? { path: p } : null,
        createFolder: (p: string) => {
          folders.add(p);
          return Promise.resolve({ path: p });
        },
        create: (p: string, content: string) => {
          if (files.has(p)) return Promise.reject(new Error("exists"));
          files.set(p, content);
          return Promise.resolve({ path: p, basename: p.replace(/\.md$/, ""), extension: "md" });
        },
        cachedRead: (f: { path: string }) => Promise.resolve(files.get(f.path) ?? ""),
        read: (f: { path: string }) => Promise.resolve(files.get(f.path) ?? ""),
        modify: (f: { path: string }, content: string) => {
          files.set(f.path, content);
          return Promise.resolve();
        },
      },
      fileManager: {
        trashFile: (f: { path: string }) => {
          files.delete(f.path);
          return Promise.resolve();
        },
        renameFile: (f: { path: string }, newPath: string) => {
          const content = files.get(f.path) ?? "";
          files.delete(f.path);
          files.set(newPath, content);
          return Promise.resolve();
        },
      },
      workspace: {
        getActiveViewOfType: () => (activeFile ? { file: activeFile } : null),
        getActiveFile: () => activeFile,
        getLeaf: () => ({
          openFile: (f: { path: string }) => {
            opened.push(f.path);
            activeFile = {
              path: f.path,
              basename: f.path.replace(/\.md$/, "").split("/").pop() ?? f.path,
              extension: "md",
            };
            return Promise.resolve();
          },
        }),
      },
    };
    return { app: app as never, files, opened };
  }

  it("get_active_note reports the focused markdown file", async () => {
    const { app } = makeWorkspaceApp({ "Focus.md": "hello world" }, "Focus.md");
    const res = await executeChatTool(app, {
      id: "1",
      name: "get_active_note",
      args: { previewChars: 20 },
    });
    expect(res.output).toContain("Focus.md");
    expect(res.output).toContain("hello");
  });

  it("get_active_note says when nothing is focused", async () => {
    const { app } = makeWorkspaceApp({}, undefined);
    const res = await executeChatTool(app, { id: "1", name: "get_active_note", args: {} });
    expect(res.output).toMatch(/no active/i);
  });

  it("open_note opens the file in the workspace", async () => {
    const { app, opened } = makeWorkspaceApp({ "Show.md": "x" });
    const res = await executeChatTool(app, {
      id: "1",
      name: "open_note",
      args: { path: "Show" },
    });
    expect(opened).toContain("Show.md");
    expect(res.notice).toContain("Show.md");
  });

  it("daily_note resolve reports missing daily note", async () => {
    const { app } = makeWorkspaceApp({});
    const res = await executeChatTool(app, {
      id: "1",
      name: "daily_note",
      args: { date: "2026-07-10", action: "resolve" },
    });
    expect(res.output).toContain("2026-07-10");
    expect(res.output).toMatch(/no daily note/i);
  });

  it("daily_note create then append with undo", async () => {
    const { app, files } = makeWorkspaceApp({});
    const created = await executeChatTool(app, {
      id: "1",
      name: "daily_note",
      args: { date: "2026-07-10", action: "create" },
    });
    expect(created.output).toMatch(/created daily note/i);
    const path = [...files.keys()][0];
    expect(path).toContain("2026-07-10");

    const appended = await executeChatTool(app, {
      id: "2",
      name: "daily_note",
      args: { date: "2026-07-10", action: "append", content: "- standup notes" },
    });
    expect(files.get(path)).toContain("- standup notes");
    await appended.undo?.();
    expect(files.get(path)).not.toContain("- standup notes");
  });

  it("daily_note open uses the workspace leaf", async () => {
    const { app, opened } = makeWorkspaceApp({ "2026-07-10.md": "# day\n" });
    const res = await executeChatTool(app, {
      id: "1",
      name: "daily_note",
      args: { date: "2026-07-10", action: "open" },
    });
    expect(opened.length).toBeGreaterThan(0);
    expect(res.output).toMatch(/opened daily note/i);
  });
});

describe("executeChatTool / search & structure", () => {
  function makeVaultApp(initial: Record<string, string> = {}) {
    const files = new Map<string, string>(Object.entries(initial));
    return {
      app: {
        vault: {
          getMarkdownFiles: () =>
            [...files.keys()].map((path) => ({
              path,
              basename: path.replace(/\.md$/, "").split("/").pop() ?? path,
              extension: "md",
              stat: { mtime: files.size },
            })),
          getAbstractFileByPath: (p: string) => (files.has(p) ? { path: p } : null),
          cachedRead: (f: { path: string }) => Promise.resolve(files.get(f.path) ?? ""),
          read: (f: { path: string }) => Promise.resolve(files.get(f.path) ?? ""),
          modify: (f: { path: string }, content: string) => {
            files.set(f.path, content);
            return Promise.resolve();
          },
        },
      } as never,
      files,
    };
  }

  it("get_outline lists headings with lines", async () => {
    const { app } = makeVaultApp({
      "Doc.md": "# Title\nintro\n## Alpha\nbody\n### Nested\nmore\n## Beta\nend\n",
    });
    const res = await executeChatTool(app, {
      id: "1",
      name: "get_outline",
      args: { path: "Doc" },
    });
    expect(res.output).toContain("# Title");
    expect(res.output).toContain("## Alpha");
    expect(res.output).toContain("### Nested");
    expect(res.output).toContain("## Beta");
    expect(res.output).toContain("line");
  });

  it("get_links reports outgoing and incoming", async () => {
    const { app } = makeVaultApp({
      "Home.md": "See [[Target]] and [md](Other.md)\n",
      "Target.md": "# target\n",
      "Other.md": "no links\n",
      "Referrer.md": "points to [[Target]]\n",
    });
    const res = await executeChatTool(app, {
      id: "1",
      name: "get_links",
      args: { path: "Target", direction: "both" },
    });
    expect(res.output).toContain("Incoming");
    expect(res.output).toContain("Home.md");
    expect(res.output).toContain("Referrer.md");

    const out = await executeChatTool(app, {
      id: "2",
      name: "get_links",
      args: { path: "Home", direction: "outgoing" },
    });
    expect(out.output).toContain("[[Target]]");
    expect(out.output).toContain("Other");
  });

  it("search_content finds body text with snippets", async () => {
    const { app } = makeVaultApp({
      "A.md": "hello brave world\n",
      "B.md": "nothing here\n",
    });
    const res = await executeChatTool(app, {
      id: "1",
      name: "search_content",
      args: { query: "brave" },
    });
    expect(res.output).toContain("A.md");
    expect(res.output).toContain("brave");
    expect(res.output).not.toContain("B.md");
  });

  it("search_content supports regex and heading filter", async () => {
    const { app } = makeVaultApp({
      "Mix.md": "# Other\nsecret-42\n## Focus\nsecret-99\n",
    });
    const byRegex = await executeChatTool(app, {
      id: "1",
      name: "search_content",
      args: { query: "secret-\\d+", regex: true },
    });
    expect(byRegex.output).toContain("secret-42");
    expect(byRegex.output).toContain("secret-99");

    const byHeading = await executeChatTool(app, {
      id: "2",
      name: "search_content",
      args: { query: "secret", heading: "Focus" },
    });
    expect(byHeading.output).toContain("secret-99");
    expect(byHeading.output).not.toContain("secret-42");
  });

  it("vault_stats counts notes, words and tags", async () => {
    const { app } = makeVaultApp({
      "One.md": "---\ntags:\n  - alpha\n---\nword word #beta\n",
      "Two.md": "more words here #alpha\n",
    });
    const res = await executeChatTool(app, {
      id: "1",
      name: "vault_stats",
      args: {},
    });
    expect(res.output).toContain("notes: 2");
    expect(res.output).toContain("words:");
    expect(res.output).toContain("#alpha");
    expect(res.output).toContain("#beta");
  });
});

describe("executeChatTool / task depth & events", () => {
  beforeEach(() => {
    tasks.set([]);
    projects.set([]);
    checklists.set([]);
    timeLogs.set([]);
    customEventsStore.set([]);
  });

  it("complete_task marks done and undo restores status", async () => {
    tasks.set([makeTask({ id: "t1", title: "Report", status: "progress", dateUID: "day-2026-07-10" })]);
    const res = await executeChatTool(app, {
      id: "1",
      name: "complete_task",
      args: { taskId: "Report" },
    });
    expect(get(tasks)[0].status).toBe("done");
    expect(get(tasks)[0].completed).toBe(true);
    await res.undo?.();
    expect(get(tasks)[0].status).toBe("progress");
  });

  it("manage_checklist add/toggle/list/remove", async () => {
    tasks.set([makeTask({ id: "t1", title: "Trip" })]);
    const added = await executeChatTool(app, {
      id: "1",
      name: "manage_checklist",
      args: { taskId: "t1", action: "add", title: "Pack bags" },
    });
    expect(added.output).toContain("Pack bags");
    const list = await executeChatTool(app, {
      id: "2",
      name: "manage_checklist",
      args: { taskId: "t1", action: "list" },
    });
    expect(list.output).toContain("[ ] Pack bags");

    const toggled = await executeChatTool(app, {
      id: "3",
      name: "manage_checklist",
      args: { taskId: "t1", action: "toggle", title: "Pack bags" },
    });
    expect(toggled.output).toContain("done");
    expect(get(checklists)[0].checked).toBe(true);

    await executeChatTool(app, {
      id: "4",
      name: "manage_checklist",
      args: { taskId: "t1", action: "remove", title: "Pack bags" },
    });
    expect(get(checklists)).toHaveLength(0);
  });

  it("manage_events create/list/update/delete with confirm", async () => {
    const created = await executeChatTool(app, {
      id: "1",
      name: "manage_events",
      args: {
        action: "create",
        title: "Dentist",
        startDate: "2026-07-15",
        startTime: "10:00",
        endTime: "11:00",
        allDay: false,
      },
    });
    expect(created.output).toContain("Dentist");
    expect(get(customEventsStore)).toHaveLength(1);
    const id = get(customEventsStore)[0].id;

    const list = await executeChatTool(app, {
      id: "2",
      name: "manage_events",
      args: { action: "list", dateFrom: "2026-07-01", dateTo: "2026-07-31" },
    });
    expect(list.output).toContain("Dentist");

    await executeChatTool(app, {
      id: "3",
      name: "manage_events",
      args: { action: "update", id, title: "Dentist follow-up" },
    });
    expect(get(customEventsStore)[0].title).toBe("Dentist follow-up");

    const refused = await executeChatTool(app, {
      id: "4",
      name: "manage_events",
      args: { action: "delete", id },
    });
    expect(refused.output).toMatch(/confirm/i);
    expect(get(customEventsStore)).toHaveLength(1);

    await executeChatTool(app, {
      id: "5",
      name: "manage_events",
      args: { action: "delete", id, confirm: true },
    });
    expect(get(customEventsStore)).toHaveLength(0);
  });

  it("log_time add and list", async () => {
    tasks.set([makeTask({ id: "t1", title: "Write docs" })]);
    const added = await executeChatTool(app, {
      id: "1",
      name: "log_time",
      args: { action: "add", taskId: "Write docs", minutes: 30, date: "2026-07-10" },
    });
    expect(added.output).toContain("30");
    expect(get(timeLogs)).toHaveLength(1);
    expect(get(timeLogs)[0].duration).toBe(30 * 60_000);

    const list = await executeChatTool(app, {
      id: "2",
      name: "log_time",
      args: { action: "list" },
    });
    expect(list.output).toContain("Write docs");
  });
});

describe("executeChatTool / search_kanban", () => {
  beforeEach(() => {
    projects.set([
      {
        id: "p1",
        name: "Launch",
        color: "#fff",
        icon: "",
        folder: null,
        archived: false,
        sortOrder: 0,
        createdAt: 1,
      },
      {
        id: "p2",
        name: "Personal",
        color: "#fff",
        icon: "",
        folder: null,
        archived: false,
        sortOrder: 1,
        createdAt: 1,
      },
    ]);
    kanbanBoards.set([
      {
        id: "b1",
        name: "Launch board",
        icon: "rocket",
        projectId: "p1",
        createdAt: 1,
        sortOrder: 0,
        columns: [
          { id: "c-todo", title: "To do", icon: "", color: "#888", statuses: ["todo"] },
          { id: "c-doing", title: "In progress", icon: "", color: "#18f", statuses: ["progress"] },
          { id: "c-done", title: "Done", icon: "", color: "#2a2", statuses: ["done"] },
          { id: "c-ideas", title: "Ideas", icon: "", color: "#c8f", statuses: [] },
        ],
      },
      {
        id: "b2",
        name: "Life board",
        icon: "heart",
        projectId: "p2",
        createdAt: 1,
        sortOrder: 1,
        columns: [
          { id: "c2-todo", title: "Backlog", icon: "", color: "#888", statuses: ["todo"] },
          { id: "c2-done", title: "Finished", icon: "", color: "#2a2", statuses: ["done"] },
        ],
      },
    ]);
    tasks.set([
      makeTask({
        id: "t1",
        title: "Ship landing page",
        status: "progress",
        projectId: "p1",
        dateUID: "day-2026-07-10",
      }),
      makeTask({
        id: "t2",
        title: "Write release notes",
        status: "todo",
        projectId: "p1",
        dateUID: "day-2026-07-11",
      }),
      makeTask({
        id: "t3",
        title: "Buy cake",
        status: "done",
        projectId: "p2",
        dateUID: "day-2026-07-10",
      }),
      makeTask({
        id: "t4",
        title: "Someday idea",
        status: "todo",
        projectId: "p1",
        kanbanColumnId: "c-ideas",
        dateUID: "day-2026-07-20",
      }),
    ]);
  });

  it("lists all project boards when nothing is filtered", async () => {
    const res = await executeChatTool(app, {
      id: "1",
      name: "search_kanban",
      args: {},
    });
    expect(res.output).toContain("Launch board");
    expect(res.output).toContain("Life board");
    expect(res.output).toContain("Ship landing page");
    expect(res.output).toContain("Buy cake");
  });

  it("filters by board name / project name / board id", async () => {
    const byName = await executeChatTool(app, {
      id: "1",
      name: "search_kanban",
      args: { board: "Launch" },
    });
    expect(byName.output).toContain("Ship landing page");
    expect(byName.output).not.toContain("Buy cake");

    const byProject = await executeChatTool(app, {
      id: "2",
      name: "search_kanban",
      args: { board: "Personal" },
    });
    expect(byProject.output).toContain("Buy cake");
    expect(byProject.output).not.toContain("Ship landing page");

    const byId = await executeChatTool(app, {
      id: "3",
      name: "search_kanban",
      args: { board: "b1" },
    });
    expect(byId.output).toContain("Write release notes");
    expect(byId.output).not.toContain("Buy cake");
  });

  it("filters by column title and shows the column badge", async () => {
    const res = await executeChatTool(app, {
      id: "1",
      name: "search_kanban",
      args: { column: "In progress" },
    });
    expect(res.output).toContain("Ship landing page");
    expect(res.output).toContain("[In progress]");
    expect(res.output).not.toContain("Write release notes");
  });

  it("finds free-form column cards and filters by query text", async () => {
    const freeForm = await executeChatTool(app, {
      id: "1",
      name: "search_kanban",
      args: { column: "Ideas" },
    });
    expect(freeForm.output).toContain("Someday idea");
    expect(freeForm.output).toContain("[Ideas]");

    const byText = await executeChatTool(app, {
      id: "2",
      name: "search_kanban",
      args: { query: "release" },
    });
    expect(byText.output).toContain("Write release notes");
    expect(byText.output).not.toContain("Ship landing page");
  });

  it("filters by status and date range", async () => {
    const done = await executeChatTool(app, {
      id: "1",
      name: "search_kanban",
      args: { status: "done" },
    });
    expect(done.output).toContain("Buy cake");
    expect(done.output).not.toContain("Ship landing page");

    const range = await executeChatTool(app, {
      id: "2",
      name: "search_kanban",
      args: { dateFrom: "2026-07-11", dateTo: "2026-07-11" },
    });
    expect(range.output).toContain("Write release notes");
    expect(range.output).not.toContain("Ship landing page");
  });

  it("reports empty matches and unknown boards", async () => {
    const empty = await executeChatTool(app, {
      id: "1",
      name: "search_kanban",
      args: { query: "zzz-nothing" },
    });
    expect(empty.output).toMatch(/no kanban cards/i);

    const unknown = await executeChatTool(app, {
      id: "2",
      name: "search_kanban",
      args: { board: "ghost" },
    });
    expect(unknown.output).toMatch(/no kanban board/i);
    expect(unknown.output).toContain("Launch board");
  });
});
