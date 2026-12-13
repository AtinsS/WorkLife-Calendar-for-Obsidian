import {
  formatPassageHits,
  formatRankedHits,
  rankNotes,
  rankPassages,
  scoreNote,
  tokenizeQuery,
} from "../vaultSearch";

describe("tokenizeQuery", () => {
  it("drops stopwords and keeps content words", () => {
    const t = tokenizeQuery("как сделать meal plan на неделю");
    expect(t).toContain("meal");
    expect(t).toContain("plan");
    expect(t).toContain("неделю");
    expect(t).not.toContain("как");
    expect(t).not.toContain("на");
  });
});

describe("scoreNote", () => {
  const base = {
    path: "Projects/Meal Plan.md",
    basename: "Meal Plan",
  };

  it("ranks exact title above body-only match", () => {
    const titleHit = scoreNote(
      { ...base, text: "Unrelated body text." },
      { query: "Meal Plan" },
    );
    const bodyHit = scoreNote(
      {
        path: "Misc/Other.md",
        basename: "Other",
        text: "We should build a meal plan someday. meal plan meal plan",
      },
      { query: "Meal Plan" },
    );
    expect(titleHit.score).toBeGreaterThan(bodyHit.score);
    expect(titleHit.reasons).toContain("name");
    expect(bodyHit.reasons).toContain("phrase");
  });

  it("prefers heading matches over scattered body terms", () => {
    const headingHit = scoreNote(
      {
        path: "A.md",
        basename: "A",
        text: "## Budget review\nnumbers and tables",
      },
      { query: "budget review" },
    );
    const bodyHit = scoreNote(
      {
        path: "B.md",
        basename: "B",
        text: "budget is fine\nreview later\nother words",
      },
      { query: "budget review" },
    );
    expect(headingHit.score).toBeGreaterThanOrEqual(bodyHit.score);
    expect(headingHit.reasons).toContain("heading");
    expect(headingHit.heading).toMatch(/Budget/i);
  });

  it("includes section heading with the snippet", () => {
    const hit = scoreNote(
      {
        path: "Doc.md",
        basename: "Doc",
        text: "# Title\nintro\n## Install\nRun npm install now.\n## End\n",
      },
      { query: "npm install" },
    );
    expect(hit.snippet).toMatch(/npm install/i);
    expect(hit.heading).toMatch(/Install/i);
  });

  it("scores regex hits in body", () => {
    const hit = scoreNote(
      {
        path: "Log.md",
        basename: "Log",
        text: "noise\nsecret-42 here\nmore",
      },
      { query: "secret", regex: /secret-\d+/i },
    );
    expect(hit.matchCount).toBeGreaterThan(0);
    expect(hit.snippet).toContain("secret-42");
  });
});

describe("rankNotes / formatRankedHits", () => {
  const files = [
    { path: "Recipes/Borscht.md", basename: "Borscht", mtime: Date.now() },
    { path: "Work/Meeting.md", basename: "Meeting", mtime: Date.now() - 86_400_000 },
    { path: "Ideas.md", basename: "Ideas", mtime: Date.now() },
  ];
  const contents: Record<string, string> = {
    "Recipes/Borscht.md": "# Borscht\nBeet soup recipe.",
    "Work/Meeting.md": "Talk about roadmap.",
    "Ideas.md": "Some ideas about borscht variations.",
  };
  const read = (f: { path: string }) => Promise.resolve(contents[f.path] ?? "");

  it("ranks name match first", async () => {
    const hits = await rankNotes(files, read, { query: "meeting", limit: 5 });
    expect(hits[0].path).toBe("Work/Meeting.md");
    expect(hits[0].score).toBeGreaterThan(0);
  });

  it("finds content matches and formats a ranked list", async () => {
    const hits = await rankNotes(files, read, { query: "roadmap", limit: 5 });
    expect(hits.map((h) => h.path)).toContain("Work/Meeting.md");
    const out = formatRankedHits("roadmap", hits, "notes");
    expect(out).toContain("Ranked notes");
    expect(out).toContain("[");
    expect(out).toContain("Work/Meeting.md");
    expect(out).toContain("read_note");
  });

  it("returns empty message when nothing matches", () => {
    expect(formatRankedHits("zzz", [], "notes")).toMatch(/No notes match/i);
  });
});

describe("rankPassages / formatPassageHits", () => {
  const files = [
    {
      path: "Mix.md",
      basename: "Mix",
      text: "# Other\nsecret-42\n## Focus\nsecret-99\n",
      mtime: Date.now(),
    },
    { path: "Empty.md", basename: "Empty", text: "nothing\n", mtime: Date.now() },
  ];
  const read = (f: { path: string }) =>
    Promise.resolve(f.path === "Mix.md" ? files[0].text : files[1].text);

  it("keeps separate line matches", async () => {
    const hits = await rankPassages(files, read, {
      query: "secret",
      regex: /secret-\d+/i,
      limit: 10,
    });
    const snips = hits.map((h) => h.snippet).join("\n");
    expect(snips).toContain("secret-42");
    expect(snips).toContain("secret-99");
  });

  it("filters by heading", async () => {
    const hits = await rankPassages(files, read, {
      query: "secret",
      headingFilter: "focus",
      limit: 10,
    });
    expect(hits.some((h) => h.snippet.includes("secret-99"))).toBe(true);
    expect(hits.some((h) => h.snippet.includes("secret-42"))).toBe(false);
  });

  it("formats passage hits with path:line and section", async () => {
    const hits = await rankPassages(files, read, { query: "secret-99", limit: 5 });
    const out = formatPassageHits("secret-99", hits);
    expect(out).toContain("Content matches");
    expect(out).toContain("Mix.md:");
    expect(out).toMatch(/§|Focus/);
  });
});
