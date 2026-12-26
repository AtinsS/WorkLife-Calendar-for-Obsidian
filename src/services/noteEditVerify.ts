/**
 * Post-edit markdown integrity checker and compact line-diff calculator.
 * Used by AI note-editing tools to catch broken links, duplicate links,
 * malformed markdown tables, and unbalanced code fences immediately after edits.
 */

export type DiffLineKind = "context" | "add" | "remove" | "hunk";

export interface DiffLine {
  kind: DiffLineKind;
  /** 1-based line number in the previous content (undefined for `add` and `hunk`). */
  oldLine?: number;
  /** 1-based line number in the next content (undefined for `remove` and `hunk`). */
  newLine?: number;
  /** For `hunk`, number of collapsed unchanged lines. */
  skipped?: number;
  text: string;
}

export interface LineDiffStats {
  added: number;
  removed: number;
  changed: boolean;
}

export interface NoteIntegrityResult {
  ok: boolean;
  warnings: string[];
}

function splitLinesForDiff(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r?\n$/, "").split(/\r?\n/);
}

/** Count added and removed lines between two text snapshots. */
export function computeLineDiffStats(before: string, after: string): LineDiffStats {
  if (before === after) return { added: 0, removed: 0, changed: false };
  const a = before ? before.split(/\r?\n/) : [];
  const b = after ? after.split(/\r?\n/) : [];

  // Trim common prefix and suffix so small edits inside large notes stay O(n).
  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start++;

  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const sliceA = a.slice(start, endA + 1);
  const sliceB = b.slice(start, endB + 1);

  if (sliceA.length === 0) {
    return { added: sliceB.length, removed: 0, changed: sliceB.length > 0 };
  }
  if (sliceB.length === 0) {
    return { added: 0, removed: sliceA.length, changed: sliceA.length > 0 };
  }

  // For moderate changed windows use exact LCS; for huge rewrites fall back to multiset diff.
  if (sliceA.length * sliceB.length <= 250_000) {
    const m = sliceA.length;
    const n = sliceB.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (sliceA[i] === sliceB[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + j + 1] + 1;
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + j + 1];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    const common = dp[0];
    return {
      added: n - common,
      removed: m - common,
      changed: true,
    };
  }

  const countsA = new Map<string, number>();
  for (const l of sliceA) countsA.set(l, (countsA.get(l) ?? 0) + 1);
  const countsB = new Map<string, number>();
  for (const l of sliceB) countsB.set(l, (countsB.get(l) ?? 0) + 1);
  let common = 0;
  for (const [k, ca] of countsA) {
    const cb = countsB.get(k) ?? 0;
    common += Math.min(ca, cb);
  }
  return {
    added: sliceB.length - common,
    removed: sliceA.length - common,
    changed: true,
  };
}

/**
 * Compute structured line-by-line diff entries between two note snapshots.
 * When `contextLines` >= 0, distant unchanged lines are collapsed into `hunk` separators.
 */
export function computeLineDiff(
  before: string,
  after: string,
  opts?: { contextLines?: number },
): DiffLine[] {
  const a = splitLinesForDiff(before);
  const b = splitLinesForDiff(after);
  if (a.length === 0 && b.length === 0) return [];

  const raw: DiffLine[] = [];

  // 1. Common prefix
  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start++;
  for (let i = 0; i < start; i++) {
    raw.push({ kind: "context", oldLine: i + 1, newLine: i + 1, text: a[i] });
  }

  // 2. Common suffix
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const sliceA = a.slice(start, endA + 1);
  const sliceB = b.slice(start, endB + 1);

  if (sliceA.length === 0 && sliceB.length > 0) {
    for (let j = 0; j < sliceB.length; j++) {
      raw.push({ kind: "add", newLine: start + j + 1, text: sliceB[j] });
    }
  } else if (sliceB.length === 0 && sliceA.length > 0) {
    for (let i = 0; i < sliceA.length; i++) {
      raw.push({ kind: "remove", oldLine: start + i + 1, text: sliceA[i] });
    }
  } else if (sliceA.length > 0 && sliceB.length > 0) {
    const m = sliceA.length;
    const n = sliceB.length;
    if (m * n <= 400_000) {
      const dp = new Int32Array((m + 1) * (n + 1));
      const stride = n + 1;
      for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
          if (sliceA[i] === sliceB[j]) {
            dp[i * stride + j] = dp[(i + 1) * stride + j + 1] + 1;
          } else {
            const down = dp[(i + 1) * stride + j];
            const right = dp[i * stride + j + 1];
            dp[i * stride + j] = down >= right ? down : right;
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (sliceA[i] === sliceB[j]) {
          raw.push({ kind: "context", oldLine: start + i + 1, newLine: start + j + 1, text: sliceA[i] });
          i++;
          j++;
        } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
          raw.push({ kind: "remove", oldLine: start + i + 1, text: sliceA[i] });
          i++;
        } else {
          raw.push({ kind: "add", newLine: start + j + 1, text: sliceB[j] });
          j++;
        }
      }
      while (i < m) {
        raw.push({ kind: "remove", oldLine: start + i + 1, text: sliceA[i] });
        i++;
      }
      while (j < n) {
        raw.push({ kind: "add", newLine: start + j + 1, text: sliceB[j] });
        j++;
      }
    } else {
      for (let i = 0; i < m; i++) {
        raw.push({ kind: "remove", oldLine: start + i + 1, text: sliceA[i] });
      }
      for (let j = 0; j < n; j++) {
        raw.push({ kind: "add", newLine: start + j + 1, text: sliceB[j] });
      }
    }
  }

  // 3. Common suffix lines
  for (let k = endA + 1, j = endB + 1; k < a.length && j < b.length; k++, j++) {
    raw.push({ kind: "context", oldLine: k + 1, newLine: j + 1, text: a[k] });
  }

  const contextLines = opts?.contextLines ?? 3;
  if (contextLines < 0) return raw;
  return collapseUnchangedDiffLines(raw, contextLines);
}

/** Keep changed lines plus up to `contextLines` surrounding unchanged lines; collapse distant unchanged spans. */
export function collapseUnchangedDiffLines(lines: ReadonlyArray<DiffLine>, contextLines = 3): DiffLine[] {
  const changedIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].kind === "add" || lines[i].kind === "remove") changedIndices.push(i);
  }
  if (changedIndices.length === 0) return [];

  const keep = new Uint8Array(lines.length);
  for (const idx of changedIndices) {
    const lo = Math.max(0, idx - contextLines);
    const hi = Math.min(lines.length - 1, idx + contextLines);
    for (let k = lo; k <= hi; k++) keep[k] = 1;
  }

  const out: DiffLine[] = [];
  let skipped = 0;
  for (let i = 0; i < lines.length; i++) {
    if (keep[i]) {
      if (skipped > 0) {
        out.push({ kind: "hunk", skipped, text: "" });
        skipped = 0;
      }
      out.push(lines[i]);
    } else {
      skipped += 1;
    }
  }
  if (skipped > 0) {
    out.push({ kind: "hunk", skipped, text: "" });
  }
  return out;
}

/** Compact diff badge like `+4 −2` (empty string if unchanged). */
export function formatDiffBadge(stats: Pick<LineDiffStats, "added" | "removed">): string {
  const parts: string[] = [];
  if (stats.added > 0) parts.push(`+${stats.added}`);
  if (stats.removed > 0) parts.push(`−${stats.removed}`);
  return parts.join(" ");
}

function stripInlineCode(line: string): string {
  return line.replace(/`[^`]*`/g, "");
}

function isTableRow(line: string): boolean {
  const t = line.trim();
  return t.startsWith("|") && t.length >= 2 && t.includes("|", 1);
}

function isTableSep(line: string): boolean {
  const t = line.trim();
  return /^\|?[\s:|-]+\|[\s:|-]*$/.test(t) && t.includes("-");
}

function splitTableCells(line: string): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|")) t = t.slice(0, -1);
  // Split on unescaped pipes.
  return t.split(/(?<!\\)\|/).map((c) => c.trim());
}

interface RawIssues {
  brokenLinks: string[];
  brokenWikilinks: string[];
  duplicateLinks: string[];
  doubleWrapped: string[];
  brokenTables: string[];
  unclosedFence: boolean;
}

function scanIssues(markdown: string): RawIssues {
  const lines = (markdown || "").split(/\r?\n/);
  const issues: RawIssues = {
    brokenLinks: [],
    brokenWikilinks: [],
    duplicateLinks: [],
    doubleWrapped: [],
    brokenTables: [],
    unclosedFence: false,
  };

  let inFrontmatter = false;
  let inFence = false;
  let fenceMarker = "";

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (i === 0 && trimmed === "---") {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === "---") inFrontmatter = false;
      continue;
    }

    const fenceMatch = /^(\s*)(`{3,}|~{3,})/.exec(raw);
    if (fenceMatch) {
      const marker = fenceMatch[2][0];
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = "";
      }
      continue;
    }
    if (inFence) continue;

    const cleaned = stripInlineCode(raw);

    // 1. Double-wrapped markdown/wikilink like `[[Text](url)]` or `[[[Text]]]`.
    const doubleWrapMatches = cleaned.match(/\[\[[^\]\n]+\]\([^)\n]+\)\]|\[\[\[[^\]\n]+\]\]\]/g);
    if (doubleWrapMatches) {
      for (const m of doubleWrapMatches) issues.doubleWrapped.push(m.slice(0, 80));
    }

    // 2. Broken inline markdown links:
    //    - `[label]()` empty target
    //    - `[label](http... unclosed missing `)`
    //    - `[label](http://bad url with spaces)`
    const emptyLinkRe = /\[[^\]\n]+\]\(\s*\)/g;
    for (const m of cleaned.matchAll(emptyLinkRe)) {
      issues.brokenLinks.push(m[0].slice(0, 60));
    }
    const unclosedLinkRe = /\[[^\]\n]+\]\([^)\n]*$/;
    const unclosed = unclosedLinkRe.exec(cleaned);
    if (unclosed) {
      issues.brokenLinks.push(unclosed[0].slice(0, 60));
    }
    const spaceInUrlRe = /\[[^\]\n]+\]\((https?:\/\/[^)\s]+\s+[^)\n]*)\)/g;
    for (const m of cleaned.matchAll(spaceInUrlRe)) {
      issues.brokenLinks.push(m[0].slice(0, 70));
    }

    // 3. Unclosed wikilink `[[foo` without matching `]]` on this line (and no `]]` later on line).
    const openWiki = (cleaned.match(/\[\[/g) ?? []).length;
    const closeWiki = (cleaned.match(/\]\]/g) ?? []).length;
    if (openWiki > closeWiki) {
      issues.brokenWikilinks.push(`L${i + 1}: ${trimmed.slice(0, 70)}`);
    }

    // 4. Duplicate identical markdown links or wikilinks on the same line.
    const mdLinkRe = /\[([^\]\n]+)\]\(([^)\s]+)\)/g;
    const seenUrls = new Set<string>();
    for (const m of cleaned.matchAll(mdLinkRe)) {
      const key = `${m[1].trim()}|${m[2].trim()}`;
      if (seenUrls.has(key)) {
        issues.duplicateLinks.push(`L${i + 1}: [${m[1]}](${m[2]})`);
      } else {
        seenUrls.add(key);
      }
    }
    const wikiRe = /\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|([^\]\n]+))?\]\]/g;
    const seenWiki = new Set<string>();
    for (const m of cleaned.matchAll(wikiRe)) {
      const key = `${m[1].trim()}|${(m[2] || "").trim()}`.toLowerCase();
      if (seenWiki.has(key)) {
        issues.duplicateLinks.push(`L${i + 1}: [[${m[1]}]]`);
      } else {
        seenWiki.add(key);
      }
    }

    // 5. Markdown table column count mismatch.
    if (isTableRow(raw) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const headerCols = splitTableCells(raw).length;
      let j = i + 2;
      while (j < lines.length && lines[j].trim() && isTableRow(lines[j])) {
        const cols = splitTableCells(lines[j]).length;
        if (cols !== headerCols) {
          issues.brokenTables.push(
            `L${j + 1}: ${cols} cols (expected ${headerCols}) — ${lines[j].trim().slice(0, 60)}`,
          );
        }
        j++;
      }
      i = j - 1;
    }
  }

  issues.unclosedFence = inFence;
  return issues;
}

function newlyAddedItems(after: string[], before: string[]): string[] {
  const stripLineNo = (s: string) => s.replace(/^L\d+:\s*/, "");
  const remaining = new Map<string, number>();
  for (const b of before) {
    const key = stripLineNo(b);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const out: string[] = [];
  for (const a of after) {
    const key = stripLineNo(a);
    const count = remaining.get(key) ?? 0;
    if (count > 0) {
      remaining.set(key, count - 1);
    } else {
      out.push(a);
    }
  }
  return out;
}

/**
 * Verify markdown integrity of `content`. When `previousContent` is supplied,
 * only newly introduced issues are reported so pre-existing quirks never create noise.
 */
export function verifyMarkdownNoteIntegrity(
  content: string,
  previousContent?: string,
): NoteIntegrityResult {
  const after = scanIssues(content);
  const before = previousContent !== undefined ? scanIssues(previousContent) : null;
  const warnings: string[] = [];

  const newDouble = newlyAddedItems(after.doubleWrapped, before?.doubleWrapped ?? []);
  if (newDouble.length > 0) {
    warnings.push(`Double-wrapped link: ${newDouble.slice(0, 3).join("; ")}`);
  }

  const newBrokenLinks = newlyAddedItems(after.brokenLinks, before?.brokenLinks ?? []);
  if (newBrokenLinks.length > 0) {
    warnings.push(`Broken markdown link: ${newBrokenLinks.slice(0, 3).join("; ")}`);
  }

  const newBrokenWiki = newlyAddedItems(after.brokenWikilinks, before?.brokenWikilinks ?? []);
  if (newBrokenWiki.length > 0) {
    warnings.push(`Unclosed wikilink: ${newBrokenWiki.slice(0, 3).join("; ")}`);
  }

  const newDuplicates = newlyAddedItems(after.duplicateLinks, before?.duplicateLinks ?? []);
  if (newDuplicates.length > 0) {
    warnings.push(`Duplicate link on same line: ${newDuplicates.slice(0, 3).join("; ")}`);
  }

  const newBrokenTables = newlyAddedItems(after.brokenTables, before?.brokenTables ?? []);
  if (newBrokenTables.length > 0) {
    warnings.push(`Table column mismatch: ${newBrokenTables.slice(0, 3).join("; ")}`);
  }

  if (after.unclosedFence && !(before?.unclosedFence ?? false)) {
    warnings.push("Unclosed fenced code block (odd number of ``` markers)");
  }

  return { ok: warnings.length === 0, warnings };
}
