import { TFile } from "obsidian";
import {
  mergeContextFiles,
  MAX_FILES,
  buildChatHistoryMessages,
  formatToolNamesSummary,
  formatAttachedNoteContext,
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
