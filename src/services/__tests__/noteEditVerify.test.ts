import {
  collapseUnchangedDiffLines,
  computeLineDiff,
  computeLineDiffStats,
  formatDiffBadge,
  verifyMarkdownNoteIntegrity,
} from "../noteEditVerify";

describe("computeLineDiffStats & formatDiffBadge", () => {
  it("reports zero diff when content is unchanged", () => {
    expect(computeLineDiffStats("a\nb\nc", "a\nb\nc")).toEqual({
      added: 0,
      removed: 0,
      changed: false,
    });
    expect(formatDiffBadge({ added: 0, removed: 0 })).toBe("");
  });

  it("counts exact added and removed lines for small edits", () => {
    const before = "# Title\nline 1\nline 2\nline 3";
    const after = "# Title\nline 1\nline 2 edited\nline 3\nline 4";
    expect(computeLineDiffStats(before, after)).toEqual({
      added: 2,
      removed: 1,
      changed: true,
    });
    expect(formatDiffBadge({ added: 2, removed: 1 })).toBe("+2 −1");
  });

  it("handles brand-new note creation", () => {
    expect(computeLineDiffStats("", "one\ntwo\nthree")).toEqual({
      added: 3,
      removed: 0,
      changed: true,
    });
  });
});

describe("verifyMarkdownNoteIntegrity", () => {
  it("passes clean markdown with valid tables, links, wikilinks, and code blocks", () => {
    const md = [
      "---",
      "tags: [terraria]",
      "---",
      "# Гайд",
      "| Оружие | Ссылка |",
      "| --- | --- |",
      "| Зенит | [Вики](https://terraria.wiki.gg/ru/wiki/Зенит) |",
      "См. [[🧙 Маг|Маг]] и `[[not-a-wikilink`.",
      "```ts",
      "const x = '[broken](unclosed';",
      "```",
    ].join("\n");
    expect(verifyMarkdownNoteIntegrity(md)).toEqual({ ok: true, warnings: [] });
  });

  it("detects broken links, unclosed wikilinks, duplicates, double-wrapped links, broken tables, and odd fences", () => {
    const bad = [
      "# Guide",
      "See [[Призыватель и [Зенит](https://a.test/Зенит)",
      "Empty [link]() and [bad](https://a.test/a b)",
      "Double [[Зенит](https://a.test/Зенит)]",
      "Dup: [Зенит](https://a.test/Зенит) and [Зенит](https://a.test/Зенит)",
      "| A | B |",
      "| --- | --- |",
      "| 1 | 2 | 3 |",
      "```ts",
      "const x = 1;",
    ].join("\n");
    const res = verifyMarkdownNoteIntegrity(bad);
    expect(res.ok).toBe(false);
    expect(res.warnings.join("\n")).toMatch(/Unclosed wikilink/i);
    expect(res.warnings.join("\n")).toMatch(/Broken markdown link/i);
    expect(res.warnings.join("\n")).toMatch(/Double-wrapped link/i);
    expect(res.warnings.join("\n")).toMatch(/Duplicate link/i);
    expect(res.warnings.join("\n")).toMatch(/Table column mismatch/i);
    expect(res.warnings.join("\n")).toMatch(/Unclosed fenced code block/i);
  });

  it("only reports newly introduced issues when previousContent is provided", () => {
    const prev = "| A | B |\n| --- | --- |\n| 1 | 2 | 3 |\n";
    const next = "| A | B |\n| --- | --- |\n| 1 | 2 | 3 |\nClean added line.\n";
    expect(verifyMarkdownNoteIntegrity(next, prev)).toEqual({ ok: true, warnings: [] });

    const worsened = `${prev}[Broken](https://a.test/foo bar)\n`;
    const check = verifyMarkdownNoteIntegrity(worsened, prev);
    expect(check.ok).toBe(false);
    expect(check.warnings).toHaveLength(1);
    expect(check.warnings[0]).toMatch(/Broken markdown link/i);
  });
});

describe("computeLineDiff & collapseUnchangedDiffLines", () => {
  it("renders all lines as additions for a brand-new note and strips trailing blank line", () => {
    const lines = computeLineDiff("", "# Title\nFirst\nSecond\n");
    expect(lines).toEqual([
      { kind: "add", newLine: 1, text: "# Title" },
      { kind: "add", newLine: 2, text: "First" },
      { kind: "add", newLine: 3, text: "Second" },
    ]);
  });

  it("produces exact context, remove, and add rows with line numbers", () => {
    const before = "# Title\nkeep\nold line\ntail\n";
    const after = "# Title\nkeep\nnew line\nadded\ntail\n";
    const lines = computeLineDiff(before, after, { contextLines: 2 });
    expect(lines).toEqual([
      { kind: "context", oldLine: 1, newLine: 1, text: "# Title" },
      { kind: "context", oldLine: 2, newLine: 2, text: "keep" },
      { kind: "remove", oldLine: 3, text: "old line" },
      { kind: "add", newLine: 3, text: "new line" },
      { kind: "add", newLine: 4, text: "added" },
      { kind: "context", oldLine: 4, newLine: 5, text: "tail" },
    ]);
  });

  it("collapses distant unchanged regions into hunk separators", () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
    const after = Array.from({ length: 20 }, (_, i) => (i === 10 ? "CHANGED 11" : `line ${i + 1}`)).join("\n");
    const lines = computeLineDiff(before, after, { contextLines: 2 });
    expect(lines[0]).toEqual({ kind: "hunk", skipped: 8, text: "" });
    expect(lines[lines.length - 1]).toEqual({ kind: "hunk", skipped: 7, text: "" });
    expect(lines.some((l) => l.kind === "remove" && l.text === "line 11" && l.oldLine === 11)).toBe(true);
    expect(lines.some((l) => l.kind === "add" && l.text === "CHANGED 11" && l.newLine === 11)).toBe(true);
    expect(collapseUnchangedDiffLines([{ kind: "context", oldLine: 1, newLine: 1, text: "same" }])).toEqual([]);
  });
});
