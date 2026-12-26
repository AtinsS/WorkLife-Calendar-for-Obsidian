/**
 * Ranked vault search for the AI chat tools.
 *
 * Scores notes and passages so the model sees the best hits first:
 *   exact title  >  title terms  >  heading  >  body  (phrase hits beat bag-of-words)
 * plus a small recency bump. Returns section-aware snippets, not raw first-N lines.
 */

export interface VaultSearchHit {
  path: string;
  basename: string;
  score: number;
  /** Why this note ranked: name | heading | body | phrase | recent */
  reasons: string[];
  matchCount: number;
  /** Best matching section (markdown heading), if any. */
  heading?: string;
  headingLine?: number;
  snippet: string;
  snippetLine?: number;
}

export interface RankedNoteInput {
  path: string;
  basename: string;
  text: string;
  /** Epoch ms for recency boost. */
  mtime?: number;
}

export interface VaultRankOptions {
  query: string;
  /** Escape-free regex hunt (search_content). When set, terms are ignored. */
  regex?: RegExp;
  headingFilter?: string;
  contextChars?: number;
  /** Lines of surrounding context kept in the snippet. */
  contextLines?: number;
}

const STOP = new Set([
  "the", "a", "an", "is", "are", "was", "were", "to", "of", "in", "on", "for",
  "and", "or", "but", "it", "this", "that", "with", "as", "at", "by", "from",
  "и", "в", "во", "не", "что", "он", "на", "я", "с", "со", "а", "то", "все",
  "она", "так", "его", "но", "да", "ты", "к", "у", "же", "вы", "за", "бы",
  "по", "ее", "мне", "было", "вот", "от", "меня", "еще", "нет", "о", "из",
  "ему", "теперь", "когда", "даже", "ну", "ли", "если", "или", "ни", "быть",
  "как", "чтобы", "это", "этот", "эта", "мой", "твой", "наш", "их", "был",
  "была", "были", "будет", "можно", "нужно", "надо", "есть", "нет",
]);

/** Meaningful query terms (lowercased, unique). Keeps short tokens if the query is short. */
export function tokenizeQuery(query: string): string[] {
  const raw = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/gu)
    .map((t) => t.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of raw) {
    if (seen.has(t)) continue;
    if (t.length < 2 && raw.length > 1) continue;
    if (STOP.has(t) && raw.length > 2) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= 12) break;
  }
  // Always keep the full normalized phrase for exact-match bonuses.
  return out;
}

function phraseOf(query: string): string {
  return query.toLowerCase().replace(/\s+/g, " ").trim();
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  let i = 0;
  while (n < 50) {
    const at = haystack.indexOf(needle, i);
    if (at < 0) break;
    n++;
    i = at + needle.length;
  }
  return n;
}

/** Markdown heading parser: { level, title, line } 0-based line index. */
export interface HeadingSpan {
  level: number;
  title: string;
  line: number;
}

export function parseHeadings(lines: string[]): HeadingSpan[] {
  const out: HeadingSpan[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s+(.*)$/);
    if (m) out.push({ level: m[1].length, title: m[2].trim(), line: i });
  }
  return out;
}

function headingAt(headings: HeadingSpan[], line: number): HeadingSpan | undefined {
  let cur: HeadingSpan | undefined;
  for (const h of headings) {
    if (h.line <= line) cur = h;
    else break;
  }
  return cur;
}

function snippetAround(
  lines: string[],
  center: number,
  contextChars: number,
  contextLines: number,
): { text: string; line: number } {
  const lo = Math.max(0, center - contextLines);
  const hi = Math.min(lines.length - 1, center + contextLines);
  const parts: string[] = [];
  for (let i = lo; i <= hi; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    // Skip fenced code markers — keep the code itself short.
    if (/^\s*(```|~~~)/.test(lines[i])) continue;
    parts.push(line);
  }
  let text = parts.join(" ⏎ ").replace(/\s+/g, " ").trim();
  if (text.length > contextChars) {
    // Prefer a window around the first query-ish occurrence of the center line.
    const centerText = lines[center] || "";
    const focus = text.toLowerCase().indexOf(centerText.trim().slice(0, 24).toLowerCase());
    const start = focus >= 0 ? Math.max(0, focus - Math.floor(contextChars / 3)) : 0;
    text = text.slice(start, start + contextChars).trim();
    if (start > 0) text = `…${text}`;
    if (start + contextChars < (parts.join(" ").length)) text = `${text}…`;
  }
  return { text, line: center + 1 };
}

export interface ScoredNote {
  score: number;
  reasons: string[];
  matchCount: number;
  heading?: string;
  headingLine?: number;
  snippet: string;
  snippetLine?: number;
}

/**
 * Score one note against the query. Pure — easy to unit-test.
 * `regex` (when set) replaces term matching for content hits.
 */
export function scoreNote(note: RankedNoteInput, opts: VaultRankOptions): ScoredNote {
  const phrase = phraseOf(opts.query);
  const terms = tokenizeQuery(opts.query);
  const textLower = note.text.toLowerCase();
  const nameLower = note.basename.toLowerCase();
  const pathLower = note.path.toLowerCase();
  const lines = note.text.split(/\r?\n/);
  const headings = parseHeadings(lines);

  const reasons = new Set<string>();
  let score = 0;
  let matchCount = 0;

  // --- name / path ---
  if (phrase && (nameLower === phrase || nameLower === phrase.replace(/\.md$/, ""))) {
    score += 48;
    reasons.add("name");
  } else if (phrase && nameLower.includes(phrase)) {
    score += 32;
    reasons.add("name");
  }
  for (const t of terms) {
    if (nameLower.includes(t)) {
      score += 14;
      reasons.add("name");
      matchCount++;
    } else if (pathLower.includes(t)) {
      score += 5;
      reasons.add("name");
    }
  }

  // --- content (phrase + terms / regex) ---
  if (!opts.regex && phrase.length >= 3) {
    const phraseHits = countOccurrences(textLower, phrase);
    if (phraseHits > 0) {
      score += 18 + Math.min(12, phraseHits * 3);
      reasons.add("phrase");
      matchCount += phraseHits;
    }
  }

  const headingFilter = opts.headingFilter?.toLowerCase();

  interface LineHit {
    line: number;
    weight: number;
    isHeading: boolean;
    headingTitle: string;
    headingLine: number;
  }
  const lineHits: LineHit[] = [];

  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (/^\s*(```|~~~)/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence && !opts.regex) continue;

    const low = raw.toLowerCase();
    const h = /(^#{1,6})\s+(.*)$/.exec(raw);
    const isHeading = Boolean(h);
    const heading = headingAt(headings, i);
    const headingTitle = heading?.title ?? "";
    const headingLine = heading ? heading.line : -1;

    if (headingFilter && !headingTitle.toLowerCase().includes(headingFilter) && !isHeading) {
      // Allow the filter to still match the heading line itself.
      if (!(isHeading && low.includes(headingFilter))) continue;
    }

    let hit = false;
    let weight = 0;

    if (opts.regex) {
      opts.regex.lastIndex = 0;
      if (opts.regex.test(raw)) {
        hit = true;
        weight = isHeading ? 6 : 3;
        matchCount++;
      }
    } else {
      if (phrase.length >= 3 && low.includes(phrase)) {
        hit = true;
        weight += isHeading ? 10 : 6;
        matchCount++;
      }
      for (const t of terms) {
        if (low.includes(t)) {
          hit = true;
          weight += isHeading ? 4 : 2;
          matchCount++;
        }
        if (headingTitle.toLowerCase().includes(t)) {
          weight += 3;
          reasons.add("heading");
        }
      }
      if (isHeading && phrase.length >= 3 && headingTitle.toLowerCase().includes(phrase)) {
        weight += 8;
        reasons.add("heading");
      }
    }

    if (hit) {
      if (isHeading) reasons.add("heading");
      else reasons.add("body");
      score += weight;
      lineHits.push({
        line: i,
        weight,
        isHeading,
        headingTitle,
        headingLine,
      });
    }
  }

  // Heading-only matches (title of a section matches query even if body differs).
  if (!opts.regex) {
    for (const h of headings) {
      const hl = h.title.toLowerCase();
      if (phrase.length >= 3 && hl.includes(phrase)) {
        score += 6;
        reasons.add("heading");
        matchCount++;
      }
    }
  }

  // Recency: mild tie-breaker, never dominates name/phrase.
  if (note.mtime && note.mtime > 0) {
    const ageDays = (Date.now() - note.mtime) / 86_400_000;
    if (ageDays < 30) {
      score += 2.5;
      reasons.add("recent");
    } else if (ageDays < 180) {
      score += 1;
      reasons.add("recent");
    }
  }

  // Best snippet: strongest line hit, prefer non-heading body with a heading parent.
  let snippet = "";
  let snippetLine: number | undefined;
  let heading: string | undefined;
  let headingLine: number | undefined;

  if (lineHits.length > 0) {
    lineHits.sort((a, b) => b.weight - a.weight || a.line - b.line);
    const best = lineHits[0];
    const snip = snippetAround(lines, best.line, opts.contextChars ?? 160, opts.contextLines ?? 1);
    snippet = snip.text;
    snippetLine = snip.line;
    if (best.headingTitle) {
      heading = best.headingTitle;
      headingLine = best.headingLine >= 0 ? best.headingLine + 1 : undefined;
    }
    if (best.isHeading) {
      heading = best.headingTitle || heading;
    }
  } else if (terms.length > 0) {
    // Name-only hit: show the first non-empty body lines as a preview.
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (t && !/^#{1,6}\s/.test(t) && !t.startsWith("---")) {
        const snip = snippetAround(lines, i, opts.contextChars ?? 160, 0);
        snippet = snip.text;
        snippetLine = snip.line;
        break;
      }
    }
  }

  return {
    score: Math.round(score * 10) / 10,
    reasons: [...reasons],
    matchCount,
    heading,
    headingLine,
    snippet,
    snippetLine,
  };
}

/**
 * Rank notes for a query. Reads content via `read` (cachedRead).
 * Name hits are always considered; content is scanned up to `maxFiles`
 * starting from recency so large vaults stay responsive.
 */
export async function rankNotes(
  files: Array<{ path: string; basename: string; mtime?: number }>,
  read: (f: { path: string }) => Promise<string>,
  opts: VaultRankOptions & { limit?: number; maxFiles?: number },
): Promise<Array<VaultSearchHit & { path: string; basename: string }>> {
  const limit = Math.max(1, Math.min(50, opts.limit ?? 10));
  const maxFiles = Math.max(1, Math.min(2000, opts.maxFiles ?? 400));
  const phrase = phraseOf(opts.query);

  // Cheap name pre-score to prioritize the content scan.
  const pre = files
    .map((f) => {
      const n = f.basename.toLowerCase();
      const p = f.path.toLowerCase();
      let s = 0;
      if (phrase && n.includes(phrase)) s += 10;
      for (const t of tokenizeQuery(opts.query)) {
        if (n.includes(t)) s += 3;
        else if (p.includes(t)) s += 1;
      }
      return { f, s };
    })
    .sort((a, b) => b.s - a.s || (b.f.mtime ?? 0) - (a.f.mtime ?? 0));

  // Scan: always try name-plausible files first, then the rest by recency.
  const ordered = pre.map((x) => x.f);
  const scored: Array<VaultSearchHit> = [];

  let scanned = 0;
  for (const f of ordered) {
    if (scanned >= maxFiles) break;
    scanned++;
    let text = "";
    try {
      text = await read(f);
    } catch {
      continue;
    }
    const result = scoreNote(
      {
        path: f.path,
        basename: f.basename,
        text,
        mtime: f.mtime,
      },
      opts,
    );
    // Drop zero-score noise (e.g. stopword-only accidental hits).
    if (result.score <= 0) continue;
    scored.push({
      path: f.path,
      basename: f.basename,
      score: result.score,
      reasons: result.reasons,
      matchCount: result.matchCount,
      heading: result.heading,
      headingLine: result.headingLine,
      snippet: result.snippet,
      snippetLine: result.snippetLine,
    });
    if (scored.length >= limit * 3) {
      // Enough candidates; stop scanning the long tail.
      break;
    }
  }

  scored.sort((a, b) => b.score - a.score || b.matchCount - a.matchCount);
  return scored.slice(0, limit);
}

/** Human/LLM-readable ranked list. */
export function formatRankedHits(
  query: string,
  hits: Array<VaultSearchHit>,
  kind: "notes" | "content" = "notes",
): string {
  if (hits.length === 0) {
    return kind === "content"
      ? `No content matches for "${query}".`
      : `No notes match "${query}".`;
  }
  const lines = hits.map((h, i) => {
    const why = h.reasons.length ? ` (${h.reasons.join("+")})` : "";
    const head = h.heading ? `\n   § ${h.heading}${h.headingLine ? ` (line ${h.headingLine})` : ""}` : "";
    const snip = h.snippet
      ? `\n   ${h.snippetLine ? `L${h.snippetLine}: ` : ""}${h.snippet}`
      : "";
    return `${i + 1}. [${h.score}] ${h.path}${why}${head}${snip}`;
  });
  const title =
    kind === "content"
      ? `Content matches for "${query}" (best first):`
      : `Ranked notes for "${query}" (best first):`;
  return [title, ...lines, "", "Use read_note with a path for full content."].join("\n");
}

// ---------------------------------------------------------------------------
// Passage-level ranking (search_content): one hit per matching line.
// ---------------------------------------------------------------------------

export interface PassageHit {
  path: string;
  line: number;
  score: number;
  heading?: string;
  headingLine?: number;
  snippet: string;
}

/**
 * Rank individual line matches across notes. Each hit keeps its section
 * heading so the model sees WHERE the fact lives.
 */
export async function rankPassages(
  files: Array<{ path: string; basename: string; mtime?: number }>,
  read: (f: { path: string }) => Promise<string>,
  opts: VaultRankOptions & { limit?: number; maxFiles?: number },
): Promise<PassageHit[]> {
  const limit = Math.max(1, Math.min(50, opts.limit ?? 15));
  const maxFiles = Math.max(1, Math.min(2000, opts.maxFiles ?? 500));
  const phrase = phraseOf(opts.query);
  const terms = tokenizeQuery(opts.query);
  const headingFilter = opts.headingFilter?.toLowerCase();
  const contextChars = opts.contextChars ?? 160;
  const contextLines = opts.contextLines ?? 1;

  const out: PassageHit[] = [];
  let scanned = 0;

  for (const f of files) {
    if (scanned >= maxFiles && out.length >= limit) break;
    scanned++;
    let text = "";
    try {
      text = await read(f);
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    const headings = parseHeadings(lines);
    let inFence = false;

    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      if (/^\s*(```|~~~)/.test(raw)) {
        inFence = !inFence;
        continue;
      }
      if (inFence && !opts.regex) continue;

      const low = raw.toLowerCase();
      const isHeading = /^#{1,6}\s+/.test(raw);
      const heading = headingAt(headings, i);
      const headingTitle = heading?.title ?? "";
      const headingLine = heading ? heading.line + 1 : undefined;

      if (headingFilter) {
        const under = headingTitle.toLowerCase().includes(headingFilter);
        const self = isHeading && low.includes(headingFilter);
        if (!under && !self) continue;
      }

      let weight = 0;
      let hit = false;

      if (opts.regex) {
        opts.regex.lastIndex = 0;
        if (opts.regex.test(raw)) {
          hit = true;
          weight = isHeading ? 5 : 3;
        }
      } else {
        if (phrase.length >= 3 && low.includes(phrase)) {
          hit = true;
          weight += isHeading ? 9 : 7;
        }
        for (const t of terms) {
          if (low.includes(t)) {
            hit = true;
            weight += isHeading ? 3 : 2;
          }
        }
      }

      if (!hit) continue;

      // Title match on the note is a small boost for every passage in it.
      const nameLower = f.basename.toLowerCase();
      if (!opts.regex && phrase && nameLower.includes(phrase)) weight += 4;

      // Recency mild boost.
      if (f.mtime && f.mtime > 0) {
        const ageDays = (Date.now() - f.mtime) / 86_400_000;
        if (ageDays < 30) weight += 1.5;
      }

      const snip = snippetAround(lines, i, contextChars, contextLines);
      out.push({
        path: f.path,
        line: i + 1,
        score: Math.round(weight * 10) / 10,
        heading: headingTitle || undefined,
        headingLine,
        snippet: snip.text,
      });
    }
  }

  out.sort((a, b) => b.score - a.score || a.line - b.line);
  return out.slice(0, limit);
}

/** Format passage hits for the model. */
export function formatPassageHits(query: string, hits: PassageHit[]): string {
  if (hits.length === 0) return `No content matches for "${query}".`;
  const lines = hits.map((h, i) => {
    const head = h.heading ? `  § ${h.heading}` : "";
    return `${i + 1}. [${h.score}] ${h.path}:${h.line}${head}\n   ${h.snippet}`;
  });
  return [
    `Content matches for "${query}" (best first):`,
    ...lines,
    "",
    "Use read_note with a path for full context.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Auto-retrieve: inject top vault notes before the model answers.
// Saves tool-round tokens (no search_notes/read_note hop for the obvious hits).
// ---------------------------------------------------------------------------

/** Chit-chat / pure fillers — not worth a vault scan. */
const RETRIEVABLE_SKIP =
  /^(ок|окей|ага|угу|спасибо|привет|пока|да|нет|ладно|понял|хорошо|норм|класс|супер|thanks|ok|okay|yes|no|hi|hello|bye|got it|cool|nice)[\s!?.…]*$/i;

const EXPLICIT_VAULT_INTENT_RE =
  /заметк|хранилищ|vault|в\s+заметках|по\s+заметкам|из\s+заметк|по\s+(?:мо[её]й|этой)\s+заметке|найди|поищи|отыщи|файл|\.md\b|викиссылк|backlink/i;

const VAULT_SKIP_MATH_RE =
  /^(?:сколько\s+будет\s+[\d\s+\-*/×÷().=?:]+|посчитай\s+[\d\s+\-*/×÷().=?:]+|how\s+much\s+is\s+[\d\s+\-*/×÷().=?:]+|[\d\s+\-*/×÷().=?:]+)[\s!?.…]*$/i;

const VAULT_SKIP_TASK_CMD_RE =
  /^(?:пожалуйста[\s,]+)?(?:добавь|создай|поставь|запиши|запланируй|перенеси|сдвинь|выполни|заверши|закрой|отметь|удали|убери|покажи|выведи|перечисли)\s+(?:мне\s+)?(?:задач|таск|событи|встреч|дело)|что\s+у\s+меня\s+в\s+задачах|задачи\s+на\s+(?:сегодня|завтра|недел)/i;

const VAULT_SKIP_GENERAL_CODE_OR_WEB_RE =
  /https?:\/\/|зайди\s+на\s+сайт|открой\s+сайт|погугли|загугл|найди\s+в\s+интернете|как\s+(?:написать|сделать|реализовать|отсортировать|настроить)\s+(?:регуляр|функци|скрипт|код|sql|regex|python|javascript|typescript|git\b|css|html)|напиши\s+(?:регуляр|функци|скрипт|код|sql|тест|класс|формул|письм|стих)|объясни\s+(?:разницу|как\s+работает|что\s+такое)|переведи\s+|придумай\s+(?:\d+\s+)?(?:назван|иде[юи]|вариант)/i;

export function hasExplicitVaultIntent(query: string): boolean {
  const q = (query || "").trim();
  if (!q) return false;
  return EXPLICIT_VAULT_INTENT_RE.test(q);
}

export function shouldSkipVaultAutoRetrieve(query: string): boolean {
  const q = (query || "").trim();
  if (!q) return true;
  if (!isRetrievableQuery(q)) return true;
  if (hasExplicitVaultIntent(q)) return false;
  if (VAULT_SKIP_MATH_RE.test(q)) return true;
  if (VAULT_SKIP_TASK_CMD_RE.test(q)) return true;
  if (VAULT_SKIP_GENERAL_CODE_OR_WEB_RE.test(q)) return true;
  return false;
}

export function isRetrievableQuery(query: string): boolean {
  const q = (query || "").trim();
  if (!q) return false;
  if (RETRIEVABLE_SKIP.test(q.split(/\n/)[0].trim())) return false;
  if (q.replace(/\s/g, "").length < 4) return false;
  return true;
}

export interface RetrievedNote {
  path: string;
  heading?: string;
  /** Compact excerpt (not the whole note). */
  excerpt: string;
  score: number;
}

export function formatRetrievedNotes(
  notes: RetrievedNote[],
  query?: string,
): string {
  if (notes.length === 0) return "";
  const qLine = query ? `\nQuery: "${query}"` : "";
  const blocks = notes.map((n, i) => {
    const head = n.heading ? `\n§ ${n.heading}` : "";
    return `#### ${i + 1}. ${n.path} [${n.score}]${head}\n${n.excerpt}`;
  });
  return [
    `### AUTO-RETRIEVED vault notes (selected by the host app just now)${qLine}`,
    ...blocks,
    "",
    "These notes are already in context — prefer them over calling search_notes/read_note unless you need more detail.",
  ].join("\n\n");
}

/**
 * Rank vault notes for the current message and build a compact context block.
 * Skips trivial messages, explicit task/calendar/code/web commands (unless vault
 * was mentioned), already-attached paths, and weak noise hits below `minScore`. Never throws.
 */
export async function retrieveVaultContext(opts: {
  files: Array<{ path: string; basename: string; mtime?: number }>;
  read: (f: { path: string }) => Promise<string>;
  query: string;
  /** Paths already attached to the chat — do not duplicate. */
  excludePaths?: Iterable<string>;
  limit?: number;
  maxCharsPerNote?: number;
  /** Minimum relevance score to include a note (default: 4 on explicit vault intent, 10 otherwise). */
  minScore?: number;
}): Promise<{ context: string; paths: string[] }> {
  if (!isRetrievableQuery(opts.query)) return { context: "", paths: [] };
  if (opts.minScore === undefined && shouldSkipVaultAutoRetrieve(opts.query)) {
    return { context: "", paths: [] };
  }

  const exclude = new Set(opts.excludePaths ?? []);
  const limit = Math.max(1, Math.min(5, opts.limit ?? 3));
  const maxChars = Math.max(200, Math.min(8000, opts.maxCharsPerNote ?? 4000));
  const minScore = opts.minScore ?? (hasExplicitVaultIntent(opts.query) ? 4 : 10);

  let hits = await rankNotes(
    opts.files.filter((f) => !exclude.has(f.path)),
    opts.read,
    {
      query: opts.query,
      limit: limit + exclude.size,
      maxFiles: 400,
      contextChars: 200,
      contextLines: 1,
    },
  );
  hits = hits
    .filter((h) => !exclude.has(h.path) && h.score >= minScore)
    .slice(0, limit);
  if (hits.length === 0) return { context: "", paths: [] };

  const notes: RetrievedNote[] = [];
  for (const h of hits) {
    let text = "";
    try {
      text = await opts.read({ path: h.path });
    } catch {
      continue;
    }
    // Prefer a window around the best snippet line; fall back to the head.
    let excerpt = text.trim();
    let truncated = false;
    if (h.snippetLine && h.snippetLine > 1) {
      const lines = text.split(/\r?\n/);
      const center = Math.max(0, Math.min(lines.length - 1, h.snippetLine - 1));
      const lo = Math.max(0, center - 3);
      const hi = Math.min(lines.length, center + 12);
      excerpt = lines.slice(lo, hi).join("\n").trim();
      if (lo > 0 || hi < lines.length) truncated = true;
    } else {
      if (text.length > maxChars) truncated = true;
      excerpt = text.slice(0, maxChars);
    }
    if (excerpt.length > maxChars) {
      excerpt = `${excerpt.slice(0, maxChars).trimEnd()}\n…[truncated — use read_note with offset/heading if you need more]`;
    } else if (truncated) {
      excerpt = `${excerpt}\n…[excerpt — use read_note for the full note or other sections]`;
    }
    notes.push({
      path: h.path,
      heading: h.heading,
      excerpt,
      score: h.score,
    });
  }

  return {
    context: formatRetrievedNotes(notes, opts.query.slice(0, 120)),
    paths: notes.map((n) => n.path),
  };
}
