import {
  formatRetrievedNotes,
  hasExplicitVaultIntent,
  isRetrievableQuery,
  retrieveVaultContext,
  shouldSkipVaultAutoRetrieve,
} from "../vaultSearch";

describe("isRetrievableQuery", () => {
  it("rejects chit-chat and empty queries", () => {
    expect(isRetrievableQuery("")).toBe(false);
    expect(isRetrievableQuery("ок")).toBe(false);
    expect(isRetrievableQuery("thanks!")).toBe(false);
    expect(isRetrievableQuery("ага")).toBe(false);
  });

  it("accepts real questions", () => {
    expect(isRetrievableQuery("что в заметках про meal plan?")).toBe(true);
    expect(isRetrievableQuery("найди бюджет на март")).toBe(true);
  });
});

describe("formatRetrievedNotes", () => {
  it("labels the block and tells the model not to re-fetch", () => {
    const block = formatRetrievedNotes(
      [
        {
          path: "Projects/Diet.md",
          heading: "Meal plan",
          excerpt: "Oatmeal for breakfast.",
          score: 22,
        },
      ],
      "meal plan",
    );
    expect(block).toContain("AUTO-RETRIEVED");
    expect(block).toContain("Projects/Diet.md");
    expect(block).toContain("Meal plan");
    expect(block).toContain("Oatmeal for breakfast.");
    expect(block).toContain("search_notes");
    expect(block).toContain("meal plan");
  });

  it("returns empty for no notes", () => {
    expect(formatRetrievedNotes([])).toBe("");
  });
});

describe("retrieveVaultContext", () => {
  const files = [
    { path: "Projects/Diet.md", basename: "Diet", mtime: Date.now() },
    { path: "Work/Meeting.md", basename: "Meeting", mtime: Date.now() },
    { path: "Random.md", basename: "Random", mtime: Date.now() },
  ];
  const contents: Record<string, string> = {
    "Projects/Diet.md": "# Diet\n## Meal plan\nOatmeal, chicken, salad.\n## Training\nLift twice a week.\n",
    "Work/Meeting.md": "Talk about roadmap.",
    "Random.md": "Nothing related to food.",
  };
  const read = (f: { path: string }) => Promise.resolve(contents[f.path] ?? "");

  it("injects ranked notes and skips trivial queries", async () => {
    const trivial = await retrieveVaultContext({
      files,
      read,
      query: "ок",
    });
    expect(trivial.context).toBe("");

    const hit = await retrieveVaultContext({
      files,
      read,
      query: "meal plan for the week",
      limit: 2,
    });
    expect(hit.context).toContain("AUTO-RETRIEVED");
    expect(hit.context).toContain("Projects/Diet.md");
    expect(hit.paths).toContain("Projects/Diet.md");
  });

  it("does not duplicate notes already attached to the chat", async () => {
    const hit = await retrieveVaultContext({
      files,
      read,
      query: "meal plan chicken salad",
      excludePaths: ["Projects/Diet.md"],
      limit: 3,
    });
    expect(hit.paths).not.toContain("Projects/Diet.md");
  });

  it("keeps up to 4000 chars by default and adds a read_note hint when truncated", async () => {
    const longBody = `# Meal plan\n${"item ".repeat(1000)}END_MARKER`;
    const hit = await retrieveVaultContext({
      files: [{ path: "Diet.md", basename: "Diet", text: "", mtime: Date.now() } as never],
      read: () => Promise.resolve(longBody),
      query: "meal plan",
      maxCharsPerNote: 400,
    });
    expect(hit.context).toContain("read_note");
  });

  it("skips auto-retrieval for task commands, math, and coding questions unless vault is explicitly mentioned, and filters weak noise hits", async () => {
    const noisyVault = [
      { path: "Tasks.md", basename: "Tasks", mtime: Date.now() },
      { path: "RegexNotes.md", basename: "RegexNotes", mtime: Date.now() },
      { path: "Stray.md", basename: "Stray", mtime: Date.now() },
    ];
    const noisyContents: Record<string, string> = {
      "Tasks.md": "Задачи на завтра: добавить задачу в календарь.",
      "RegexNotes.md": "Как написать регулярку для поиска строк.",
      "Stray.md": "Один раз случайно упомянули квантовую физику вскользь.",
    };
    const readNoisy = (f: { path: string }) => Promise.resolve(noisyContents[f.path] ?? "");

    expect(shouldSkipVaultAutoRetrieve("добавь задачу на завтра")).toBe(true);
    expect(shouldSkipVaultAutoRetrieve("сколько будет 2+2")).toBe(true);
    expect(shouldSkipVaultAutoRetrieve("как написать регулярку")).toBe(true);
    expect(shouldSkipVaultAutoRetrieve("найди заметки про задачи на завтра")).toBe(false);
    expect(hasExplicitVaultIntent("найди заметки про задачи на завтра")).toBe(true);

    const taskRes = await retrieveVaultContext({
      files: noisyVault,
      read: readNoisy,
      query: "добавь задачу на завтра",
    });
    expect(taskRes.context).toBe("");
    expect(taskRes.paths).toEqual([]);

    const regexRes = await retrieveVaultContext({
      files: noisyVault,
      read: readNoisy,
      query: "как написать регулярку",
    });
    expect(regexRes.context).toBe("");

    // Weak single-word body noise hit is filtered out by default minScore=10.
    const weakHit = await retrieveVaultContext({
      files: [{ path: "Stray.md", basename: "Stray", mtime: Date.now() }],
      read: readNoisy,
      query: "расскажи подробнее про квантовую физику и её применение в вычислениях",
    });
    expect(weakHit.paths).toEqual([]);

    // Explicit vault mention on the same topic DOES retrieve.
    const explicitHit = await retrieveVaultContext({
      files: noisyVault,
      read: readNoisy,
      query: "что в заметках про задачи на завтра?",
    });
    expect(explicitHit.paths).toContain("Tasks.md");
  });
});
