/**
 * Persistence of the AI chat (pinned notes, context, conversation) —
 * calendar-data/aiChat.json via vaultStorage.
 */
import { TFile, App } from "obsidian";
import {
  loadAiChatSnapshot,
  saveAiChatSnapshot,
  parseSnapshot,
  parseStore,
  resolveSnapshotFiles,
  createAiChatSession,
  saveAiChatSession,
  deleteAiChatSession,
  loadAiChatStore,
  sessionTitleFrom,
  type AiChatSnapshot,
} from "../aiChatStorage";

// ─── Vault mock ──────────────────────────────────────────────────────────
let vaultStore: Record<string, string> = {};

function createMockApp(): App {
  return {
    vault: {
      getAbstractFileByPath(path: string) {
        if (vaultStore[path] !== undefined) {
          const file = new TFile();
          Object.defineProperty(file, "path", { value: path, writable: false });
          return file;
        }
        return null;
      },
      read(file: { path: string }) {
        return Promise.resolve(vaultStore[file.path] ?? "");
      },
      modify(_file: { path: string }, content: string) {
        vaultStore[_file.path] = content;
        return Promise.resolve();
      },
      create(path: string, content: string) {
        vaultStore[path] = content;
        return Promise.resolve();
      },
      async createFolder(_path: string) {
        // no-op — directories are implicit in vault mock
      },
    },
  } as unknown as App;
}

function snap(over: Partial<AiChatSnapshot> = {}): AiChatSnapshot {
  return {
    files: ["a.md"],
    pinnedPaths: ["a.md"],
    contextLabel: "a",
    messages: [{ role: "user", text: "hi" }],
    ...over,
  };
}

function must(s: AiChatSnapshot | null): AiChatSnapshot {
  if (!s) throw new Error("expected a snapshot");
  return s;
}

beforeEach(() => {
  vaultStore = {};
});

describe("parseSnapshot", () => {
  it("returns null for empty or garbage data", () => {
    expect(parseSnapshot({})).toBeNull();
    expect(parseSnapshot({ files: [], messages: [], pinnedPaths: [] })).toBeNull();
    expect(parseSnapshot({ files: "nope", messages: 42 })).toBeNull();
  });

  it("keeps valid messages and drops malformed ones", () => {
    const parsed = must(
      parseSnapshot({
        files: ["a.md", 7, "b.md"],
        pinnedPaths: ["a.md"],
        contextLabel: "notes",
        messages: [
          { role: "user", text: "hello" },
          { role: "bot", text: "wrong role" },
          { role: "assistant", text: "" },
          { role: "assistant", text: "hi!", thinking: "hmm" },
          "junk",
        ],
      }),
    );
    expect(parsed.files).toEqual(["a.md", "b.md"]);
    expect(parsed.contextLabel).toBe("notes");
    expect(parsed.messages).toEqual([
      { role: "user", text: "hello", thinking: undefined },
      { role: "assistant", text: "hi!", thinking: "hmm" },
    ]);
  });

  it("preserves toolTrace, reasoning_content and noteEdits across parse and serialize", () => {
    const parsed = must(
      parseSnapshot({
        files: [],
        pinnedPaths: [],
        contextLabel: "",
        messages: [
          { role: "user", text: "работай" },
          {
            role: "assistant",
            text: "Готово",
            reasoning_content: "step 1",
            tools: ["read_note", "replace_in_note"],
            toolTrace: [
              { id: "c1", name: "read_note", args: { path: "A.md" }, output: "note body" },
            ],
            noteEdits: [
              { path: "Folder/A.md", action: "edited", added: 4, removed: 1, warnings: [] },
            ],
          },
        ],
      }),
    );
    expect(parsed.messages[1].reasoning_content).toBe("step 1");
    expect(parsed.messages[1].toolTrace).toEqual([
      { id: "c1", name: "read_note", args: { path: "A.md" }, output: "note body" },
    ]);
    expect(parsed.messages[1].noteEdits).toEqual([
      { path: "Folder/A.md", action: "edited", added: 4, removed: 1 },
    ]);
    expect("toolTrace" in parsed.messages[0]).toBe(false);
    expect("reasoning_content" in parsed.messages[0]).toBe(false);
    expect("noteEdits" in parsed.messages[0]).toBe(false);
  });
});

describe("save / load round trip", () => {
  it("restores pins, context and conversation", async () => {
    const app = createMockApp();
    const original = snap({
      files: ["pinned.md", "other.md"],
      pinnedPaths: ["pinned.md"],
      contextLabel: "pinned, other",
      messages: [
        { role: "user", text: "q" },
        { role: "assistant", text: "a", thinking: "why" },
      ],
    });
    await saveAiChatSnapshot(app, original);
    const loaded = await loadAiChatSnapshot(app);
    expect(loaded).toEqual(original);
  });

  it("returns null when nothing was saved yet", async () => {
    const app = createMockApp();
    expect(await loadAiChatSnapshot(app)).toBeNull();
  });

  it("caps the stored transcript at 200 messages", async () => {
    const app = createMockApp();
    const messages = Array.from({ length: 250 }, (_, i) => ({
      role: "user" as const,
      text: `m${i}`,
    }));
    await saveAiChatSnapshot(app, snap({ messages }));
    const loaded = must(await loadAiChatSnapshot(app));
    expect(loaded.messages).toHaveLength(200);
    expect(loaded.messages[0].text).toBe("m50");
  });
});

describe("resolveSnapshotFiles", () => {
  it("drops notes deleted or renamed since the snapshot", () => {
    vaultStore["a.md"] = "# a";
    vaultStore["b.md"] = "# b";
    const app = createMockApp();
    const { files, pinnedPaths } = resolveSnapshotFiles(
      app,
      snap({ files: ["a.md", "gone.md", "b.md"], pinnedPaths: ["a.md", "gone.md"] }),
    );
    expect(files.map((f) => f.path)).toEqual(["a.md", "b.md"]);
    expect([...pinnedPaths]).toEqual(["a.md"]);
  });

  it("keeps only the paths that are both present and pinned", () => {
    vaultStore["a.md"] = "# a";
    const app = createMockApp();
    const { files, pinnedPaths } = resolveSnapshotFiles(
      app,
      snap({ files: ["a.md", "b.md"], pinnedPaths: ["b.md"] }),
    );
    expect(files.map((f) => f.path)).toEqual(["a.md"]);
    expect(pinnedPaths.size).toBe(0);
  });
});

describe("multi-session store", () => {
  it("derives a picker title from the first user message", () => {
    expect(
      sessionTitleFrom(
        [
          { role: "user", text: "  plan   the   week \nplease" },
          { role: "assistant", text: "ok" },
        ],
        "ctx",
      ),
    ).toBe("plan the week please");
    expect(sessionTitleFrom([], "My notes")).toBe("My notes");
  });

  it("migrates a v1 single snapshot into one session", () => {
    const store = parseStore({
      files: ["a.md"],
      pinnedPaths: ["a.md"],
      contextLabel: "a",
      messages: [{ role: "user", text: "hello there" }],
    });
    expect(store.sessions).toHaveLength(1);
    expect(store.activeId).toBe(store.sessions[0].id);
    expect(store.sessions[0].title).toBe("hello there");
    expect(store.sessions[0].messages).toEqual([
      { role: "user", text: "hello there", thinking: undefined },
    ]);
  });

  it("keeps several sessions and switches the active one", async () => {
    const app = createMockApp();
    const empty = { version: 2 as const, activeId: null, sessions: [] };
    const first = createAiChatSession({
      files: [],
      pinnedPaths: [],
      contextLabel: "",
      messages: [{ role: "user", text: "first chat" }],
    });
    const store1 = await saveAiChatSession(app, empty, first);
    const second = createAiChatSession({
      files: [],
      pinnedPaths: [],
      contextLabel: "",
      messages: [{ role: "user", text: "second chat" }],
    });
    const store2 = await saveAiChatSession(app, store1, second);
    expect(store2.sessions).toHaveLength(2);
    expect(store2.activeId).toBe(second.id);

    const loaded = await loadAiChatStore(app);
    expect(loaded.sessions.map((s) => s.title).sort()).toEqual([
      "first chat",
      "second chat",
    ]);
    expect(loaded.activeId).toBe(second.id);

    const afterDelete = await deleteAiChatSession(app, loaded, second.id);
    expect(afterDelete.sessions).toHaveLength(1);
    expect(afterDelete.activeId).toBe(first.id);
    expect((await loadAiChatStore(app)).sessions).toHaveLength(1);
  });

  it("parses a v2 store payload and validates activeId", () => {
    const store = parseStore({
      version: 2,
      activeId: "missing",
      sessions: [
        {
          id: "s1",
          title: "one",
          updatedAt: 10,
          files: [],
          pinnedPaths: [],
          contextLabel: "",
          messages: [{ role: "user", text: "a" }],
        },
      ],
    });
    expect(store.activeId).toBe("s1");
    expect(store.sessions).toHaveLength(1);
    expect(parseStore({ sessions: "nope" }).sessions).toHaveLength(0);
  });

  it("persists and restores planSteps with action, result, and executed tools", async () => {
    const app = createMockApp();
    const original = snap({
      messages: [
        { role: "user", text: "analyze" },
        {
          role: "assistant",
          text: "done",
          planSteps: [
            {
              id: "s1",
              title: "Собрать данные",
              status: "done",
              action: "Читаю Skillbox",
              result: "Загружено 117 вакансий",
              tools: [{ name: "analyze_data", target: "skillbox", summary: "Analyzed 117 vacancies" }],
            },
          ],
        },
      ],
    });
    await saveAiChatSnapshot(app, original);
    const loaded = await loadAiChatSnapshot(app);
    expect(loaded?.messages[1].planSteps).toEqual(original.messages[1].planSteps);
  });
});
