import { executeChatTool } from "../aiChatTools";
import type { App } from "obsidian";

function noteApp(notes: Record<string, string>) {
  const files = new Map(Object.entries(notes));
  return {
    vault: {
      getMarkdownFiles: () =>
        [...files.keys()].map((path) => ({
          path,
          basename: path.replace(/\.md$/, "").split("/").pop() ?? path,
          extension: "md",
          stat: { mtime: 1 },
        })),
      getAbstractFileByPath: (p: string) => (files.has(p) ? { path: p } : null),
      cachedRead: (f: { path: string }) => Promise.resolve(files.get(f.path) ?? ""),
      read: (f: { path: string }) => Promise.resolve(files.get(f.path) ?? ""),
      modify: (f: { path: string }, content: string) => {
        files.set(f.path, content);
        return Promise.resolve();
      },
    },
  } as never as { vault: unknown } & App;
}

describe("edit_note mode=section", () => {
  it("creates the heading when missing (post-create_note flow)", async () => {
    const app = noteApp({
      "Plan/2027.md": "# 2027\n\nIntro.\n",
    });
    const res = await executeChatTool(app, {
      id: "1",
      name: "edit_note",
      args: {
        path: "Plan/2027.md",
        mode: "section",
        heading: "📎 Связанные заметки",
        content: "Личные dev-проекты ведутся отдельно.",
      },
    });
    expect(res.output).toMatch(/Edited note/i);
    expect(res.output).not.toMatch(/not found/i);
    const body = await (app as never as {
      vault: { read: (f: { path: string }) => Promise<string> };
    }).vault.read({ path: "Plan/2027.md" });
    expect(body).toContain("Связанные заметки");
    expect(body).toContain("Личные dev-проекты");
    expect(body).toContain("# 2027");
  });

  it("matches headings ignoring emoji decorations", async () => {
    const app = noteApp({
      "Plan/2027.md": "# 2027\n\n## Связанные заметки\n\nold text\n\n## Next\n\nkeep\n",
    });
    const res = await executeChatTool(app, {
      id: "1",
      name: "edit_note",
      args: {
        path: "Plan/2027.md",
        mode: "section",
        heading: "📎 Связанные заметки",
        content: "new text",
      },
    });
    expect(res.output).toMatch(/Edited note/i);
    const body = await (app as never as {
      vault: { read: (f: { path: string }) => Promise<string> };
    }).vault.read({ path: "Plan/2027.md" });
    expect(body).toContain("new text");
    expect(body).not.toContain("old text");
    expect(body).toContain("## Next");
  });

  it("fuzzy-matches a unique heading substring", async () => {
    const app = noteApp({
      "Plan/2027.md": "# 2027\n\n## 📅 План по кварталам (Q1–Q4)\n\nold q\n\n## Other\nkeep\n",
    });
    const res = await executeChatTool(app, {
      id: "1",
      name: "edit_note",
      args: {
        path: "Plan/2027.md",
        mode: "section",
        heading: "План по кварталам",
        content: "новый план",
      },
    });
    expect(res.output).toMatch(/Edited note/i);
    const body = await (app as never as {
      vault: { read: (f: { path: string }) => Promise<string> };
    }).vault.read({ path: "Plan/2027.md" });
    expect(body).toContain("новый план");
    expect(body).not.toContain("old q");
    expect(body).toContain("## Other");
  });
});
