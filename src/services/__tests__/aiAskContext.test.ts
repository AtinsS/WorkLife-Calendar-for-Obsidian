import { TFile } from "obsidian";
import {
  mergeContextFiles,
  MAX_FILES,
  buildChatHistoryMessages,
  buildChatHistoryMessagesWithMeta,
  compactToolCallArgs,
  formatToolNamesSummary,
  formatAttachedNoteContext,
  shouldUseAttachedNoteContext,
} from "../AiAskChat";

function f(path: string): TFile {
  const file = new TFile();
  file.path = path;
  file.basename = path.replace(/\.md$/, "");
  return file;
}

function paths(files: TFile[]): string[] {
  return files.map((x) => x.path);
}

describe("mergeContextFiles", () => {
  it("replaces the whole context when nothing is pinned", () => {
    const out = mergeContextFiles([f("a.md"), f("b.md")], new Set(), [f("c.md")]);
    expect(paths(out)).toEqual(["c.md"]);
  });

  it("keeps pinned notes and replaces the rest", () => {
    const out = mergeContextFiles(
      [f("a.md"), f("b.md")],
      new Set(["a.md"]),
      [f("c.md")],
    );
    expect(paths(out)).toEqual(["a.md", "c.md"]);
  });

  it("drops the previous transient note on every switch", () => {
    const pinned = new Set(["a.md"]);
    const first = mergeContextFiles([f("a.md")], pinned, [f("b.md")]);
    const second = mergeContextFiles(first, pinned, [f("c.md")]);
    expect(paths(first)).toEqual(["a.md", "b.md"]);
    expect(paths(second)).toEqual(["a.md", "c.md"]);
  });

  it("does not duplicate an incoming note that is already pinned", () => {
    const a = f("a.md");
    const out = mergeContextFiles([a], new Set(["a.md"]), [a]);
    expect(paths(out)).toEqual(["a.md"]);
  });

  it("caps at MAX_FILES keeping pinned first", () => {
    const many = Array.from({ length: MAX_FILES }, (_, i) => f(`n${i}.md`));
    const out = mergeContextFiles([f("p.md")], new Set(["p.md"]), many);
    expect(out).toHaveLength(MAX_FILES);
    expect(out[0].path).toBe("p.md");
  });
});

describe("buildChatHistoryMessages", () => {
  it("replays recent toolTrace as assistant tool_calls + role:tool + assistant text", () => {
    const history = buildChatHistoryMessages(
      [
        { role: "user", text: "создай заметку" },
        {
          role: "assistant",
          text: "Создал Призыватель.md",
          reasoning_content: "thought",
          tools: ["create_note"],
          toolResults: ["Created note: Призыватель.md"],
          toolTrace: [
            {
              id: "call_1",
              name: "create_note",
              args: { title: "Призыватель" },
              output: "Created note: Призыватель.md",
            },
          ],
        },
      ],
      { replayToolHistory: true },
    );
    expect(history).toEqual([
      { role: "user", content: "создай заметку" },
      {
        role: "assistant",
        content: "",
        reasoning_content: "thought",
        tool_calls: [{ id: "call_1_1_0", name: "create_note", args: { title: "Призыватель" } }],
      },
      {
        role: "tool",
        tool_call_id: "call_1_1_0",
        name: "create_note",
        content: "Created note: Призыватель.md",
      },
      {
        role: "assistant",
        content: "Создал Призыватель.md",
        reasoning_content: "thought",
      },
    ]);
  });

  it("flattens tool summaries when replayToolHistory is false", () => {
    const history = buildChatHistoryMessages(
      [
        { role: "user", text: "проверь" },
        {
          role: "assistant",
          text: "Готово",
          toolResults: ["Fetched page A"],
          toolTrace: [{ id: "c1", name: "fetch_page", args: { url: "https://a" }, output: "body" }],
        },
      ],
      { replayToolHistory: false },
    );
    expect(history).toHaveLength(2);
    expect(history[1].role).toBe("assistant");
    expect(history.some((m) => m.role === "tool")).toBe(false);
  });

  it("prioritizes note reads/writes over bulk fetch_page and avoids empty assistant content", () => {
    const trace = [
      { id: "r1", name: "read_note", args: { path: "Воин.md" }, output: "note content" },
      { id: "w1", name: "replace_in_note", args: { path: "Воин.md" }, output: "applied 2/2" },
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `f${idx}`,
        name: "fetch_page",
        args: { url: `https://wiki.test/${idx}` },
        output: "HTML ".repeat(400),
      })),
    ];
    const history = buildChatHistoryMessages(
      [
        { role: "user", text: "прицепи ссылки" },
        { role: "assistant", text: "", tools: ["read_note", "replace_in_note", "fetch_page"], toolTrace: trace },
      ],
      { replayToolHistory: true, maxCallsPerTurn: 4 },
    );
    const replayedToolNames = history.filter((m) => m.role === "tool").map((m) => m.name);
    expect(replayedToolNames).toContain("read_note");
    expect(replayedToolNames).toContain("replace_in_note");
    expect(replayedToolNames.filter((n) => n === "fetch_page").length).toBeLessThanOrEqual(3);
    const finalAssistant = history[history.length - 1];
    expect(finalAssistant.role).toBe("assistant");
    expect(finalAssistant.content.trim().length).toBeGreaterThan(0);
  });

  it("collapses repeated tool names in formatToolNamesSummary", () => {
    expect(
      formatToolNamesSummary([
        "search_notes",
        "read_note",
        "read_note",
        "read_note",
        "read_note",
        "fetch_page",
        "fetch_page",
        "fetch_page",
      ]),
    ).toBe("search_notes, read_note ×4, fetch_page ×3");
  });
});

describe("formatAttachedNoteContext", () => {
  it("sends full content on first turn and skips unchanged content on follow-ups", () => {
    const first = formatAttachedNoteContext({
      path: "Guide.md",
      content: "# Terraria\nBig note body",
      mtime: 100,
    });
    expect(first.skippedUnchanged).toBe(false);
    expect(first.text).toContain("Big note body");

    const second = formatAttachedNoteContext({
      path: "Guide.md",
      content: "# Terraria\nBig note body",
      mtime: 100,
      alreadyInjected: first.stamp,
    });
    expect(second.skippedUnchanged).toBe(true);
    expect(second.text).toContain("unchanged");
    expect(second.text).not.toContain("Big note body");
  });

  it("re-sends full content when the note was modified", () => {
    const first = formatAttachedNoteContext({
      path: "Guide.md",
      content: "# Terraria\nOld",
      mtime: 100,
    });
    const updated = formatAttachedNoteContext({
      path: "Guide.md",
      content: "# Terraria\nNew",
      mtime: 200,
      alreadyInjected: first.stamp,
    });
    expect(updated.skippedUnchanged).toBe(false);
    expect(updated.text).toContain("New");
  });
});

describe("buildChatHistoryMessages — sliding window, anchor & leak fixes", () => {
  it("caps total history chars in long chats, preserves first user anchor, and maintains role alternation", () => {
    const longAnswer = `Начало отчёта.\n${"строка таблицы и данные ".repeat(180)}\nКонец вывода.`;
    const msgs = [
      { role: "user" as const, text: "ИСХОДНОЕ ТЗ: составить план ремонта кухни до пятницы." },
      { role: "assistant" as const, text: longAnswer, reasoning_content: "thought turn 1" },
      ...Array.from({ length: 12 }, (_, idx) => [
        { role: "user" as const, text: `Вопрос ${idx + 2}: уточни пункт ${idx + 2}` },
        { role: "assistant" as const, text: longAnswer, reasoning_content: `thought turn ${idx + 2}` },
      ]).flat(),
      { role: "user" as const, text: "Последний свежий вопрос" },
      { role: "assistant" as const, text: "Последний свежий ответ" },
    ];

    const { messages, retention } = buildChatHistoryMessagesWithMeta(msgs, {
      replayToolHistory: false,
      maxTotalHistoryChars: 4000,
      keepRecentFullTurns: 2,
      maxOldAssistantChars: 500,
    });

    expect(retention.totalChars).toBeLessThanOrEqual(4500);
    expect(messages[0].role).toBe("user");
    expect(messages[0].content).toContain("ИСХОДНОЕ ТЗ");
    // Strict alternation: no consecutive user messages and never starts with assistant.
    for (let i = 1; i < messages.length; i++) {
      if (messages[i].role === "user") {
        expect(messages[i - 1].role).not.toBe("user");
      }
    }
    expect(messages[messages.length - 1].content).toContain("Последний свежий ответ");
    // No stale reasoning_content replayed on non-tool historical turns.
    expect(messages.every((m) => m.reasoning_content === undefined)).toBe(true);
  });

  it("omits reasoning_content from older tool turns, caps huge tool args, and supports disabling recent reasoning", () => {
    const hugeContent = "A".repeat(4000);
    const msgs = [
      { role: "user" as const, text: "первый запрос" },
      {
        role: "assistant" as const,
        text: "первый ответ",
        reasoning_content: "old reasoning 1",
        toolTrace: [
          { id: "c1", name: "edit_note", args: { path: "A.md", content: hugeContent }, output: "ok 1" },
        ],
      },
      { role: "user" as const, text: "второй запрос" },
      {
        role: "assistant" as const,
        text: "второй ответ",
        reasoning_content: "recent reasoning 2",
        toolTrace: [
          { id: "c2", name: "edit_note", args: { path: "B.md", content: hugeContent }, output: "ok 2" },
        ],
      },
    ];

    const withReasoning = buildChatHistoryMessages(msgs, {
      replayToolHistory: true,
      keepRecentReasoning: true,
      maxToolArgChars: 300,
    });
    const assistantWithToolCalls = withReasoning.filter((m) => m.role === "assistant" && m.tool_calls?.length);
    expect(assistantWithToolCalls).toHaveLength(2);
    // Older tool turn (first) must NOT carry reasoning_content; latest (second) keeps it.
    expect(assistantWithToolCalls[0].reasoning_content).toBeUndefined();
    expect(assistantWithToolCalls[1].reasoning_content).toBe("recent reasoning 2");
    // Giant edit_note content args must be compacted.
    const firstCallArgs = (assistantWithToolCalls[0].tool_calls?.[0]?.args ?? {}) as { content: string };
    expect(firstCallArgs.content.length).toBeLessThan(400);

    const withoutReasoning = buildChatHistoryMessages(msgs, {
      replayToolHistory: true,
      keepRecentReasoning: false,
    });
    expect(withoutReasoning.every((m) => m.reasoning_content === undefined)).toBe(true);
    const compactedArgs = compactToolCallArgs({ path: "X.md", content: hugeContent }, 300) as { content: string };
    expect(compactedArgs.content.length).toBeLessThan(400);
  });

  it("reports dropped or compacted user turns in retention metadata for injectedNoteStamps invalidation", () => {
    const big = "X".repeat(3000);
    const msgs = [
      { role: "user" as const, text: `BIG NOTE CONTEXT\n${big}` },
      { role: "assistant" as const, text: big },
      { role: "user" as const, text: "u2" },
      { role: "assistant" as const, text: big },
      { role: "user" as const, text: "u3" },
      { role: "assistant" as const, text: big },
      { role: "user" as const, text: "u4" },
      { role: "assistant" as const, text: big },
    ];
    const { retention } = buildChatHistoryMessagesWithMeta(msgs, {
      replayToolHistory: false,
      maxTotalHistoryChars: 1200,
    });
    // Either turn 0 was dropped or its user text was compacted — in both cases stamp must be invalidated.
    const turn0Intact = retention.keptIndices.has(0) && !retention.compactedUserIndices.has(0);
    expect(turn0Intact).toBe(false);
  });
});

describe("shouldUseAttachedNoteContext", () => {
  it("skips auto-followed open note on task commands, math, and general questions, but includes on explicit references", () => {
    expect(
      shouldUseAttachedNoteContext("добавь задачу на завтра", {
        explicitNoteContext: false,
        hasAttachedNotes: true,
      }),
    ).toBe(false);
    expect(
      shouldUseAttachedNoteContext("сколько будет 2+2", {
        explicitNoteContext: false,
        hasAttachedNotes: true,
      }),
    ).toBe(false);
    expect(
      shouldUseAttachedNoteContext("как написать регулярку", {
        explicitNoteContext: false,
        hasAttachedNotes: true,
      }),
    ).toBe(false);
    expect(
      shouldUseAttachedNoteContext("переделай второй абзац", {
        explicitNoteContext: false,
        hasAttachedNotes: true,
      }),
    ).toBe(true);
    expect(
      shouldUseAttachedNoteContext("о чём тут?", {
        explicitNoteContext: false,
        hasAttachedNotes: true,
      }),
    ).toBe(true);
    expect(
      shouldUseAttachedNoteContext("кратко перескажи основные мысли", {
        explicitNoteContext: true,
        hasAttachedNotes: true,
      }),
    ).toBe(true);
  });
});
