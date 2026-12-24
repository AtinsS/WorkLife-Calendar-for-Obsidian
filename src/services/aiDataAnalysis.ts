/**
 * Deterministic data & source analytical engine for AI chat tools (`analyze_data`, `analyze_sources`).
 * Computes exact statistics, distributions, skill frequencies, filtering/ranking, comparison tables,
 * and cross-source consistency checks in TypeScript — avoiding LLM arithmetic hallucinations.
 */

export type AnalyzeAction =
  | "summarize"
  | "filter_and_rank"
  | "compare"
  | "keyword_stats"
  | "distribution";

export interface DataRecord {
  [key: string]: unknown;
}

export interface CachedDataset {
  url: string;
  title: string;
  items: DataRecord[];
  isJobDataset: boolean;
  fetchedAt: number;
}

export interface NumericStats {
  count: number;
  min: number;
  max: number;
  sum: number;
  avg: number;
  median: number;
}

export interface KeywordStat {
  term: string;
  count: number;
  pct: number;
}

export interface SourceExcerpt {
  url: string;
  title?: string;
  text: string;
  viaApi?: boolean;
  rawJson?: string;
}

const DATASET_CACHE_TTL_MS = 5 * 60_000;
const DATASET_CACHE_MAX = 20;
const datasetCache = new Map<string, CachedDataset>();

export function clearAnalyzedDatasetCache(): void {
  datasetCache.clear();
}

function normalizeCacheUrl(url: string): string {
  return (url || "").trim().replace(/\/+$/, "").toLowerCase();
}

export function cacheAnalyzedDataset(url: string, dataset: CachedDataset): void {
  const key = normalizeCacheUrl(url);
  if (!key || dataset.items.length === 0) return;
  if (datasetCache.size >= DATASET_CACHE_MAX) {
    const oldest = datasetCache.keys().next().value;
    if (oldest !== undefined) datasetCache.delete(oldest);
  }
  datasetCache.set(key, { ...datasetCache.get(key), ...dataset, fetchedAt: Date.now() });
}

export function getCachedAnalyzedDataset(url: string): CachedDataset | null {
  const key = normalizeCacheUrl(url);
  if (!key) return null;
  const hit = datasetCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.fetchedAt > DATASET_CACHE_TTL_MS) {
    datasetCache.delete(key);
    return null;
  }
  return hit;
}

// ---------------------------------------------------------------------------
// Low-level helpers
// ---------------------------------------------------------------------------

function decodeBasicEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, " ")
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "–")
    .replace(/&laquo;/gi, "«")
    .replace(/&raquo;/gi, "»")
    .replace(/&hellip;/gi, "…")
    .replace(/&bull;/gi, "•")
    .replace(/&middot;/gi, "·")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'");
}

export function cleanHtmlText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  if (!/<[a-z][\s\S]*>/i.test(raw) && !/&(?:#\d+|#x[0-9a-f]+|[a-z]+);/i.test(raw)) {
    return raw.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").trim();
  }
  const withBreaks = raw
    .replace(/<\/(p|div|li|h[1-6]|tr|blockquote)>/gi, "\n")
    .replace(/<(br|hr)\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ");
  return decodeBasicEntities(withBreaks.replace(/<[^>]+>/g, " "))
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function strVal(v: unknown): string {
  if (typeof v === "string") return cleanHtmlText(v);
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  return "";
}

function tokenize(query?: string): string[] {
  if (!query) return [];
  const stop = new Set([
    "и", "в", "во", "на", "по", "для", "с", "со", "от", "до", "из", "к", "о", "об",
    "или", "а", "но", "не", "что", "как", "это", "все", "где", "the", "a", "an", "of", "in", "on", "for", "to", "and", "or",
  ]);
  return query
    .toLowerCase()
    .split(/[\s,;|+]+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}+#.-]+|[^\p{L}\p{N}+#.-]+$/gu, ""))
    .filter((w) => w.length >= 2 && !stop.has(w));
}

export function computeNumericStats(values: number[]): NumericStats | null {
  const clean = values.filter((n) => typeof n === "number" && Number.isFinite(n));
  if (clean.length === 0) return null;
  const sorted = [...clean].sort((a, b) => a - b);
  const count = sorted.length;
  const sum = sorted.reduce((acc, n) => acc + n, 0);
  const mid = Math.floor(count / 2);
  const median = count % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    count,
    min: sorted[0],
    max: sorted[count - 1],
    sum: Math.round(sum * 100) / 100,
    avg: Math.round((sum / count) * 100) / 100,
    median: Math.round(median * 100) / 100,
  };
}

function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const rounded = Math.abs(n) >= 100 ? Math.round(n) : Math.round(n * 100) / 100;
  return rounded.toLocaleString("ru-RU").replace(/\u00a0/g, " ");
}

function pct(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((part / total) * 1000) / 10;
}

function escapeMdCell(s: string): string {
  return (s || "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Skill & keyword extraction (RU + EN domain lexicon + title term mining)
// ---------------------------------------------------------------------------

const SKILL_LEXICON: Array<{ label: string; re: RegExp }> = [
  { label: "Python", re: /\bpython\b|питон/i },
  { label: "ML / AI", re: /\bml\b|machine\s+learning|машинн[а-яё]*\s+обуч|нейросет|\bllm\b|\bai\b|искусственн[а-яё]*\s+интеллект/i },
  { label: "SQL / БД", re: /\bsql\b|postgres|clickhouse|mysql|\betl\b|\bbi\b/i },
  { label: "Excel / таблицы", re: /\bexcel\b|гугл-таблиц|google\s*sheets|\bcsv\b/i },
  { label: "1С", re: /\b1с\b|\b1c\b/i },
  { label: "Figma", re: /\bfigma\b/i },
  { label: "Photoshop / графика", re: /photoshop|illustrator|\bcanva\b|графическ[а-яё]*\s+дизайн|веб-дизайн|дизайн/i },
  { label: "UI/UX", re: /\bui\s*\/\s*ux\b|\bux\b|\bui\b|интерфейс/i },
  { label: "Tilda / веб-вёрстка", re: /\btilda\b|вёрстк|верстк|\bhtml\b|\bcss\b|\breact\b|\bfrontend\b|\bjavascript\b|\btypescript\b/i },
  { label: "SMM / соцсети", re: /\bsmm\b|соц\s*сет|социальн[а-яё]*\s+сет|контент-план|reels|instagram|telegram|\bvk\b/i },
  { label: "Копирайтинг / редактура", re: /копирайт|редактур|редактор|контент|грамотн/i },
  { label: "Маркетинг / реклама", re: /маркетолог|маркетинг|реклам|таргет|\bseo\b|воронк|лендинг/i },
  { label: "Видеомонтаж", re: /видеомонтаж|монтаж\s+видео|монтажёр|монтажер|\bpremiere\b|after\s*effects/i },
  { label: "Тестирование / QA", re: /\bqa\b|тестиров|баг|beta-тест/i },
  { label: "Аналитика", re: /аналитик|аналитич|анализ\s+данн|метрик/i },
  { label: "Управление проектами / PM", re: /проектн[а-яё]*\s+менедж|менеджер\s+проект|\bpm\b|проджект|продакт|управлен[а-яё]*\s+команд/i },
  { label: "Бухгалтерия / финансы", re: /бухгалтер|финанс|отчётност|отчетност|1с|налог/i },
  { label: "HR / рекрутинг", re: /рекрут|\bhr\b|подбор\s+персонал|кадр/i },
  { label: "Английский язык", re: /английск[а-яё]*\s+язык|\benglish\b|\bb2\b|\bc1\b/i },
  { label: "Разработка / IT", re: /разработчик|программист|backend|frontend|\bgo\b|\bjava\b|\bc\+\+|\.net|\bphp\b|\bunity\b/i },
  { label: "Геймдев / игры", re: /геймдев|мобильн[а-яё]*\s+игр|геймдизайн|\bunity\b|2d-арт/i },
  { label: "EdTech / обучение", re: /edtech|образован|обучени|урок|методист|куратор/i },
];

const RU_STOPWORDS = new Set([
  "и", "в", "во", "на", "по", "для", "с", "со", "от", "до", "из", "к", "о", "об", "у", "за", "под", "при",
  "или", "а", "но", "не", "что", "как", "это", "все", "также", "также", "мы", "вы", "нас", "вас", "наш", "ваш",
  "их", "его", "её", "ее", "они", "он", "она", "оно", "который", "которые", "которых", "где", "чтобы", "быть",
  "удаленно", "удалённо", "удаленная", "удалённая", "практика", "стажировка", "стажер", "стажёр", "компания",
  "команда", "работа", "работы", "опыт", "готовность", "знание", "умение", "навыки", "задачи", "требования",
  "условия", "месяц", "месяца", "месяцев", "неделя", "часов", "время", "проект", "проекта", "проекте",
  "рф", "снг", "москва", "офис", "офисный", "гибрид", "фриланс", "штат", "вакансия", "резюме", "отклик",
  "кандидатов", "кандидат", "соискатель", "сотрудник", "специалист", "менеджер", "стартап", "агентство",
  "the", "and", "for", "with", "from", "that", "this", "are", "will", "you", "our", "work", "team", "remote", "office",
]);

export function extractSkillKeywords(
  texts: string[],
  topK = 15,
): KeywordStat[] {
  const validTexts = texts.map((t) => cleanHtmlText(t)).filter(Boolean);
  const total = validTexts.length;
  if (total === 0) return [];

  const curatedHits: Array<{ term: string; count: number; pct: number }> = [];
  const coveredDocs = new Array<boolean>(total).fill(false);

  for (const entry of SKILL_LEXICON) {
    let count = 0;
    for (let i = 0; i < total; i++) {
      if (entry.re.test(validTexts[i])) {
        count += 1;
        coveredDocs[i] = true;
      }
    }
    if (count > 0) {
      curatedHits.push({ term: entry.label, count, pct: pct(count, total) });
    }
  }

  curatedHits.sort((a, b) => b.count - a.count || a.term.localeCompare(b.term));
  if (curatedHits.length >= Math.min(5, topK)) {
    return curatedHits.slice(0, topK);
  }

  // Fallback / supplement: mine frequent meaningful words from titles/texts when curated hits are sparse.
  const wordDocCounts = new Map<string, number>();
  for (const text of validTexts) {
    const words = text
      .toLowerCase()
      .split(/[^\p{L}\p{N}+#.-]+/u)
      .map((w) => w.replace(/^[^\p{L}\p{N}+#]+|[^\p{L}\p{N}+#]+$/gu, ""))
      .filter((w) => w.length >= 4 && !RU_STOPWORDS.has(w) && !/^\d+$/.test(w));
    const seen = new Set<string>();
    for (const w of words) {
      if (seen.has(w)) continue;
      seen.add(w);
      wordDocCounts.set(w, (wordDocCounts.get(w) ?? 0) + 1);
    }
  }

  const existingLabels = new Set(curatedHits.map((h) => h.term.toLowerCase()));
  const extra = [...wordDocCounts.entries()]
    .filter(([w, c]) => c >= 2 && !existingLabels.has(w))
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.max(0, topK - curatedHits.length))
    .map(([term, count]) => ({ term, count, pct: pct(count, total) }));

  return [...curatedHits, ...extra].slice(0, topK);
}

// ---------------------------------------------------------------------------
// Dataset extraction from JSON (including SPA CareerPortal & generic APIs)
// ---------------------------------------------------------------------------

const COLLECTION_KEYS = [
  "publications",
  "vacancies",
  "jobs",
  "items",
  "results",
  "records",
  "posts",
  "articles",
  "entries",
  "list",
  "rows",
  "data",
];

export function isJobRecord(item: DataRecord): boolean {
  const hasTitle = typeof item.title === "string" && item.title.trim().length > 0;
  if (!hasTitle) return false;
  return (
    "salaryFrom" in item ||
    "salaryTo" in item ||
    "publishedJobId" in item ||
    "workplaceType" in item ||
    "employmentType" in item ||
    "externalPublicationUrl" in item ||
    "schedule" in item
  );
}

export function extractDatasetFromJson(
  rawJson: string,
  _pageUrl = "",
): { title: string; items: DataRecord[]; isJobDataset: boolean } | null {
  if (!rawJson || !rawJson.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson) as unknown;
  } catch {
    return null;
  }

  let title = "";
  let items: DataRecord[] = [];

  if (Array.isArray(parsed)) {
    items = parsed.filter((x): x is DataRecord => Boolean(x && typeof x === "object" && !Array.isArray(x)));
  } else if (parsed && typeof parsed === "object") {
    const rec = parsed as Record<string, unknown>;
    const comp = rec.company && typeof rec.company === "object" ? (rec.company as Record<string, unknown>) : null;
    if (comp && typeof comp.name === "string") title = cleanHtmlText(comp.name);
    else if (typeof rec.name === "string") title = cleanHtmlText(rec.name);
    else if (typeof rec.title === "string") title = cleanHtmlText(rec.title);

    for (const k of COLLECTION_KEYS) {
      if (Array.isArray(rec[k])) {
        const arr = (rec[k] as unknown[]).filter(
          (x): x is DataRecord => Boolean(x && typeof x === "object" && !Array.isArray(x)),
        );
        if (arr.length > 0) {
          items = arr;
          break;
        }
      }
    }
  }

  if (items.length === 0) return null;
  const isJobDataset = items.some(isJobRecord);
  return { title, items, isJobDataset };
}

// ---------------------------------------------------------------------------
// Job / Vacancy dataset analyzer (e.g. FriendWork CareerPortal, job boards)
// ---------------------------------------------------------------------------

interface NormalizedJob {
  idx: number;
  title: string;
  salaryFrom: number;
  salaryTo: number;
  repSalary: number | null;
  salaryMentionInDesc: number | null;
  currency: string;
  city: string;
  workplace: string;
  employment: string;
  dateStr: string;
  dateMs: number | null;
  description: string;
  url: string;
  raw: DataRecord;
}

function normalizeEmployment(raw: string): string {
  const low = raw.trim().toLowerCase();
  if (!low || low === "-1" || low === "0") return "не указано";
  if (low === "fulltime" || low === "full-time" || low === "полная") return "Полная";
  if (low === "halftime" || low === "part-time" || low === "частичная") return "Частичная";
  if (low === "internship" || low === "стажировка") return "Стажировка";
  if (low === "project" || low === "проектная") return "Проектная";
  if (low === "temporary" || low === "временная") return "Временная";
  return raw.trim();
}

function normalizeWorkplace(raw: string): string {
  const low = raw.trim().toLowerCase();
  if (low === "remote" || low === "удаленно" || low === "удалённо") return "Удалённо";
  if (low === "hybrid" || low === "гибрид") return "Гибрид";
  if (low === "office" || low === "офис") return "Офис";
  return raw.trim() || "Не указано";
}

function extractSalaryMentionFromText(text: string): number | null {
  // Matches e.g. "ЗП: от 50 до 60 тыс. руб.", "оклад 45 000 руб.", "зарплата 80000"
  const m = /(?:зп|зарплат[аы]|оплат[аы]|оклад|доход|вознаграждени[ея])[^.\n]{0,45}?(?:от\s+)?(\d[\d\s]{2,6})\s*(тыс\.?|к\b|k\b)?/i.exec(text);
  if (!m) return null;
  const rawNum = parseInt(m[1].replace(/\s+/g, ""), 10);
  if (!Number.isFinite(rawNum) || rawNum < 10) return null;
  const isThousands = Boolean(m[2]) || rawNum < 1000;
  const val = isThousands ? rawNum * 1000 : rawNum;
  return val >= 5_000 && val <= 5_000_000 ? val : null;
}

function normalizeJobRecord(item: DataRecord, idx: number, pageUrl: string): NormalizedJob {
  const title = strVal(item.title) || `Vacancy #${idx + 1}`;
  const salaryFrom = typeof item.salaryFrom === "number" && item.salaryFrom > 0 ? item.salaryFrom : 0;
  const salaryTo = typeof item.salaryTo === "number" && item.salaryTo > 0 ? item.salaryTo : 0;
  const currencyCode = typeof item.currency === "number" ? item.currency : 0;
  const currency = currencyCode === 1 ? "BYN" : currencyCode === 2 ? "KZT" : "₽";
  let repSalary: number | null = null;
  if (salaryFrom > 0 && salaryTo > 0) repSalary = Math.round((salaryFrom + salaryTo) / 2);
  else if (salaryFrom > 0) repSalary = salaryFrom;
  else if (salaryTo > 0) repSalary = salaryTo;

  const description = strVal(item.description);
  const salaryMentionInDesc = repSalary === null ? extractSalaryMentionFromText(description) : null;
  const city = strVal(item.city) || "";
  const workplace = normalizeWorkplace(strVal(item.workplaceType));
  const employment = normalizeEmployment(strVal(item.employmentType));
  const rawDate = strVal(item.publishDateTime || item.dateCreated || item.date);
  const dateStr = rawDate.slice(0, 10);
  const parsedMs = dateStr ? Date.parse(rawDate) : NaN;
  const dateMs = Number.isFinite(parsedMs) ? parsedMs : null;

  const jobId = strVal(item.publishedJobId ?? item.id);
  const extUrl = strVal(item.externalPublicationUrl || item.url);
  let url = "";
  if (extUrl) {
    try {
      url = new URL(extUrl, pageUrl || "https://example.invalid").href;
      if (url.startsWith("https://example.invalid/")) url = extUrl;
    } catch {
      url = extUrl;
    }
  } else if (jobId && pageUrl) {
    try {
      const u = new URL(pageUrl);
      url = `${u.origin}${u.pathname.replace(/\/+$/, "")}/${encodeURIComponent(jobId)}`;
    } catch {
      /* ignore */
    }
  }

  return {
    idx,
    title,
    salaryFrom,
    salaryTo,
    repSalary,
    salaryMentionInDesc,
    currency,
    city,
    workplace,
    employment,
    dateStr,
    dateMs,
    description,
    url,
    raw: item,
  };
}

function fmtJobSalary(j: NormalizedJob): string {
  if (j.salaryFrom > 0 && j.salaryTo > 0 && j.salaryTo !== j.salaryFrom) {
    return `${fmtNum(j.salaryFrom)}–${fmtNum(j.salaryTo)} ${j.currency}`;
  }
  if (j.salaryFrom > 0) {
    return j.salaryFrom === j.salaryTo
      ? `${fmtNum(j.salaryFrom)} ${j.currency}`
      : `от ${fmtNum(j.salaryFrom)} ${j.currency}`;
  }
  if (j.salaryTo > 0) return `до ${fmtNum(j.salaryTo)} ${j.currency}`;
  if (j.salaryMentionInDesc) return `~${fmtNum(j.salaryMentionInDesc)} ${j.currency} (в описании)`;
  return "не указана";
}

function fmtJobLine(j: NormalizedJob, rank?: number): string {
  const prefix = rank !== undefined ? `${rank}. ` : `${j.idx + 1}. `;
  const meta = [fmtJobSalary(j), j.workplace, j.city, j.employment, j.dateStr].filter(Boolean);
  const excerpt = j.description.replace(/\s+/g, " ").trim().slice(0, 200);
  const lines = [`${prefix}${j.title} (${meta.join(" · ")})`];
  if (j.url) lines.push(`   URL: ${j.url}`);
  if (excerpt) lines.push(`   ${excerpt}${j.description.length > 200 ? "…" : ""}`);
  return lines.join("\n");
}

function rankJobs(jobs: NormalizedJob[], query?: string): NormalizedJob[] {
  const tokens = tokenize(query);
  if (tokens.length === 0) return jobs;
  return jobs
    .map((j) => {
      const titleLow = j.title.toLowerCase();
      const descLow = `${j.description} ${j.city} ${j.workplace} ${j.employment}`.toLowerCase();
      let score = 0;
      for (const tok of tokens) {
        if (titleLow.includes(tok)) score += 3;
        else if (descLow.includes(tok)) score += 1;
      }
      return { j, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || (b.j.dateMs ?? 0) - (a.j.dateMs ?? 0))
    .map((x) => x.j);
}

export function analyzeJobDataset(
  rawItems: DataRecord[],
  opts: {
    title?: string;
    pageUrl?: string;
    action?: AnalyzeAction;
    query?: string;
    workplaceType?: string;
    employmentType?: string;
    minSalary?: number;
    recentDays?: number;
    groupBy?: string;
    limit?: number;
  } = {},
): string {
  const pageUrl = opts.pageUrl || "";
  const action: AnalyzeAction = opts.action || "summarize";
  const limit = Math.max(1, Math.min(30, opts.limit ?? 10));
  const jobs = rawItems.map((item, idx) => normalizeJobRecord(item, idx, pageUrl));
  const totalAll = jobs.length;
  if (totalAll === 0) return "Dataset is empty (0 vacancies).";

  // Apply optional filters for filter_and_rank / compare / distribution
  const applyFilters = (): NormalizedJob[] => {
    let list = jobs;
    if (opts.workplaceType) {
      const wp = normalizeWorkplace(opts.workplaceType).toLowerCase();
      const q = opts.workplaceType.trim().toLowerCase();
      list = list.filter((j) => j.workplace.toLowerCase() === wp || j.workplace.toLowerCase().includes(q));
    }
    if (opts.employmentType) {
      const emp = normalizeEmployment(opts.employmentType).toLowerCase();
      const q = opts.employmentType.trim().toLowerCase();
      list = list.filter((j) => j.employment.toLowerCase() === emp || j.employment.toLowerCase().includes(q));
    }
    const minSal = opts.minSalary;
    if (typeof minSal === "number" && Number.isFinite(minSal) && minSal > 0) {
      list = list.filter((j) => {
        const sal = j.salaryFrom > 0 ? j.salaryFrom : j.salaryTo > 0 ? j.salaryTo : j.salaryMentionInDesc ?? 0;
        return sal >= minSal;
      });
    }
    if (typeof opts.recentDays === "number" && Number.isFinite(opts.recentDays) && opts.recentDays > 0) {
      const cutoff = Date.now() - opts.recentDays * 86_400_000;
      list = list.filter((j) => j.dateMs !== null && j.dateMs >= cutoff);
    }
    if (opts.query?.trim()) {
      list = rankJobs(list, opts.query);
    } else {
      list = [...list].sort((a, b) => (b.dateMs ?? 0) - (a.dateMs ?? 0));
    }
    return list;
  };

  if (action === "keyword_stats") {
    const titleSkills = extractSkillKeywords(jobs.map((j) => j.title), 15);
    const allSkills = extractSkillKeywords(jobs.map((j) => `${j.title} ${j.description}`), 20);
    const lines = [
      `## Частотный анализ навыков и тем${opts.title ? ` — ${opts.title}` : ""} (${totalAll} вакансий)`,
      "",
      "### По заголовкам:",
      ...titleSkills.map((k) => `- ${k.term}: ${k.count} (${k.pct}%)`),
      "",
      "### По заголовкам и описаниям (топ-20):",
      ...allSkills.map((k) => `- ${k.term}: ${k.count} (${k.pct}%)`),
    ];
    return lines.join("\n");
  }

  if (action === "filter_and_rank") {
    const filtered = applyFilters();
    if (filtered.length === 0) {
      return `По заданным фильтрам (${[
        opts.query ? `query="${opts.query}"` : "",
        opts.workplaceType ? `workplace=${opts.workplaceType}` : "",
        opts.employmentType ? `employment=${opts.employmentType}` : "",
        opts.minSalary ? `minSalary=${opts.minSalary}` : "",
        opts.recentDays ? `recentDays=${opts.recentDays}` : "",
      ].filter(Boolean).join(", ")}) ничего не найдено из ${totalAll} вакансий.`;
    }
    const shown = filtered.slice(0, limit);
    const head = `Найдено вакансий: ${filtered.length} из ${totalAll}${opts.query ? ` по запросу «${opts.query}»` : ""} (показано ${shown.length}):`;
    return [head, "", ...shown.map((j, i) => fmtJobLine(j, i + 1))].join("\n");
  }

  if (action === "compare") {
    const filtered = applyFilters();
    const shown = filtered.slice(0, limit);
    if (shown.length === 0) return `Нет вакансий для сравнения по заданным фильтрам (всего в наборе: ${totalAll}).`;
    const rows = shown.map((j, i) =>
      `| ${i + 1} | ${escapeMdCell(j.title)} | ${escapeMdCell(fmtJobSalary(j))} | ${escapeMdCell(j.workplace)}${j.city ? ` (${escapeMdCell(j.city)})` : ""} | ${escapeMdCell(j.employment)} | ${escapeMdCell(j.dateStr || "—")} |`,
    );
    const urlList = shown
      .filter((j) => j.url)
      .map((j, i) => `${i + 1}. ${j.title} — ${j.url}`);
    return [
      `## Сравнение вакансий (${shown.length} из ${filtered.length}${opts.title ? ` · ${opts.title}` : ""})`,
      "",
      "| # | Вакансия | Зарплата | Формат / Город | Занятость | Дата |",
      "|---|---|---|---|---|---|",
      ...rows,
      ...(urlList.length > 0 ? ["", "### Ссылки:", ...urlList] : []),
    ].join("\n");
  }

  if (action === "distribution") {
    const field = (opts.groupBy || "workplaceType").trim().toLowerCase();
    const groups = new Map<string, { total: number; salaries: number[] }>();
    for (const j of jobs) {
      let key = "Не указано";
      if (field.includes("city") || field.includes("город")) key = j.city || "Без города / удалённо";
      else if (field.includes("emp") || field.includes("занят")) key = j.employment;
      else if (field.includes("date") || field.includes("month") || field.includes("дат")) key = j.dateStr.slice(0, 7) || "Без даты";
      else if (field.includes("sal") || field.includes("зарп")) {
        const s = j.repSalary ?? j.salaryMentionInDesc;
        key = !s ? "Без указания ЗП" : s < 30_000 ? "< 30k" : s < 60_000 ? "30k–60k" : s < 100_000 ? "60k–100k" : "100k+";
      } else key = j.workplace;
      const entry = groups.get(key) ?? { total: 0, salaries: [] };
      entry.total += 1;
      if (j.repSalary !== null) entry.salaries.push(j.repSalary);
      groups.set(key, entry);
    }
    const sorted = [...groups.entries()].sort((a, b) => b[1].total - a[1].total);
    return [
      `## Распределение вакансий по полю «${opts.groupBy || "workplaceType"}» (${totalAll})`,
      "",
      "| Категория | Кол-во | Доля | С указанной ЗП | Медиана ЗП |",
      "|---|---|---|---|---|",
      ...sorted.map(([k, g]) => {
        const st = computeNumericStats(g.salaries);
        return `| ${escapeMdCell(k)} | ${g.total} | ${pct(g.total, totalAll)}% | ${g.salaries.length} | ${st ? fmtNum(st.median) : "—"} |`;
      }),
    ].join("\n");
  }

  // Default: "summarize" — comprehensive, exact vacancy analytics!
  const wpCounts = new Map<string, number>();
  const empCounts = new Map<string, number>();
  const cityCounts = new Map<string, number>();
  const structuredSalaries: number[] = [];
  const descSalaries: number[] = [];
  let paidStructured = 0;
  let unpaidIntern = 0;
  const nowMs = Date.now();
  let recent30 = 0;
  let recent90 = 0;
  let oldestDate = "";
  let newestDate = "";

  for (const j of jobs) {
    wpCounts.set(j.workplace, (wpCounts.get(j.workplace) ?? 0) + 1);
    empCounts.set(j.employment, (empCounts.get(j.employment) ?? 0) + 1);
    if (j.city) cityCounts.set(j.city, (cityCounts.get(j.city) ?? 0) + 1);
    if (j.repSalary !== null) {
      paidStructured += 1;
      structuredSalaries.push(j.repSalary);
    } else if (j.salaryMentionInDesc !== null) {
      descSalaries.push(j.salaryMentionInDesc);
    }
    if (j.salaryFrom === 0 && j.salaryTo === 0 && j.employment === "Стажировка") unpaidIntern += 1;
    if (j.dateMs !== null) {
      if (nowMs - j.dateMs <= 30 * 86_400_000) recent30 += 1;
      if (nowMs - j.dateMs <= 90 * 86_400_000) recent90 += 1;
      if (!oldestDate || (j.dateStr && j.dateStr < oldestDate)) oldestDate = j.dateStr;
      if (!newestDate || (j.dateStr && j.dateStr > newestDate)) newestDate = j.dateStr;
    }
  }

  const salStats = computeNumericStats(structuredSalaries);
  const descSalStats = computeNumericStats(descSalaries);
  const topCities = [...cityCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const skills = extractSkillKeywords(jobs.map((j) => `${j.title} ${j.description}`), 15);
  const titleSkills = extractSkillKeywords(jobs.map((j) => j.title), 10);

  const lines: string[] = [
    `## Аналитика вакансий${opts.title ? ` — ${opts.title}` : ""}${pageUrl ? ` (${pageUrl})` : ""}`,
    `- Всего вакансий в наборе: ${totalAll}`,
  ];
  if (oldestDate || newestDate) {
    lines.push(`- Период публикаций: ${oldestDate || "?"} … ${newestDate || "?"} (за 30 дней: ${recent30}, за 90 дней: ${recent90})`);
  }

  lines.push("", "### Формат работы:");
  for (const [k, v] of [...wpCounts.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`- ${k}: ${v} (${pct(v, totalAll)}%)`);
  }

  lines.push("", "### Тип занятости:");
  for (const [k, v] of [...empCounts.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`- ${k}: ${v} (${pct(v, totalAll)}%)`);
  }

  lines.push("", "### Зарплата:");
  lines.push(`- С указанной зарплатой в полях: ${paidStructured} (${pct(paidStructured, totalAll)}%)`);
  if (salStats) {
    lines.push(
      `- По указанным вилкам/окладам: мин ${fmtNum(salStats.min)} · медиана ${fmtNum(salStats.median)} · среднее ${fmtNum(salStats.avg)} · макс ${fmtNum(salStats.max)} ${jobs[0].currency}`,
    );
  }
  if (descSalStats) {
    lines.push(
      `- Дополнительно в тексте описаний найдены суммы ещё в ${descSalStats.count} вакансиях (медиана ~${fmtNum(descSalStats.median)} ${jobs[0].currency})`,
    );
  }
  if (unpaidIntern > 0) {
    lines.push(`- Стажировок без указанной зарплаты: ${unpaidIntern}`);
  }

  if (topCities.length > 0) {
    lines.push("", "### Топ городов / регионов:");
    lines.push(topCities.map(([c, n]) => `${c}: ${n}`).join(" · "));
  }

  if (skills.length > 0) {
    lines.push("", "### Востребованные навыки и направления (заголовок + описание):");
    for (const k of skills) {
      lines.push(`- ${k.term}: ${k.count} (${k.pct}%)`);
    }
  }
  if (titleSkills.length > 0) {
    lines.push("", "### Самые частые темы в заголовках:");
    lines.push(titleSkills.map((k) => `${k.term} (${k.count})`).join(" · "));
  }

  // Top relevant / matching sample if query given, otherwise most recent 5 vacancies with URLs
  if (opts.query?.trim()) {
    const matched = rankJobs(jobs, opts.query).slice(0, limit);
    lines.push("", `### Наиболее релевантные запросу «${opts.query}» (топ-${matched.length}):`);
    for (let i = 0; i < matched.length; i++) lines.push(fmtJobLine(matched[i], i + 1));
  } else {
    const newest = [...jobs].sort((a, b) => (b.dateMs ?? 0) - (a.dateMs ?? 0)).slice(0, 5);
    lines.push("", "### Свежие вакансии (топ-5):");
    for (let i = 0; i < newest.length; i++) lines.push(fmtJobLine(newest[i], i + 1));
    const paidJobs = jobs.filter((j) => j.repSalary !== null).sort((a, b) => (b.repSalary ?? 0) - (a.repSalary ?? 0)).slice(0, 5);
    if (paidJobs.length > 0) {
      lines.push("", "### Вакансии с указанной зарплатой (топ-5):");
      for (let i = 0; i < paidJobs.length; i++) lines.push(fmtJobLine(paidJobs[i], i + 1));
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Generic dataset analyzer (any structured array of objects)
// ---------------------------------------------------------------------------

function findNumericFields(items: DataRecord[]): string[] {
  const counts = new Map<string, number>();
  for (const it of items.slice(0, 100)) {
    for (const [k, v] of Object.entries(it)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
    }
  }
  const threshold = Math.max(1, Math.floor(Math.min(items.length, 100) * 0.3));
  return [...counts.entries()]
    .filter(([, c]) => c >= threshold)
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k);
}

function findStringFields(items: DataRecord[]): string[] {
  const counts = new Map<string, number>();
  for (const it of items.slice(0, 100)) {
    for (const [k, v] of Object.entries(it)) {
      if (typeof v === "string" && v.trim().length > 0) {
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
    }
  }
  const threshold = Math.max(1, Math.floor(Math.min(items.length, 100) * 0.3));
  return [...counts.entries()]
    .filter(([, c]) => c >= threshold)
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k);
}

function pickTitleField(fields: string[]): string {
  for (const pref of ["title", "name", "label", "heading", "question", "id"]) {
    const hit = fields.find((f) => f.toLowerCase() === pref);
    if (hit) return hit;
  }
  return fields[0] || "";
}

function pickUrlField(fields: string[]): string {
  for (const pref of ["url", "link", "href", "html_url", "externalPublicationUrl"]) {
    const hit = fields.find((f) => f.toLowerCase() === pref.toLowerCase());
    if (hit) return hit;
  }
  return "";
}

export function analyzeGenericDataset(
  items: DataRecord[],
  opts: {
    title?: string;
    pageUrl?: string;
    action?: AnalyzeAction;
    query?: string;
    groupBy?: string;
    fields?: string[];
    field?: string;
    minValue?: number;
    maxValue?: number;
    limit?: number;
  } = {},
): string {
  const action: AnalyzeAction = opts.action || "summarize";
  const limit = Math.max(1, Math.min(30, opts.limit ?? 10));
  const total = items.length;
  if (total === 0) return "Dataset is empty (0 records).";

  const numFields = findNumericFields(items);
  const strFields = findStringFields(items);
  const titleField = pickTitleField(strFields);
  const urlField = pickUrlField(strFields);

  const applyGenericFilters = (): DataRecord[] => {
    let list = items;
    const qTokens = tokenize(opts.query);
    if (qTokens.length > 0) {
      list = list
        .map((it) => {
          const titleText = titleField ? strVal(it[titleField]).toLowerCase() : "";
          const fullText = Object.values(it).map(strVal).join(" ").toLowerCase();
          let score = 0;
          for (const tok of qTokens) {
            if (titleText.includes(tok)) score += 3;
            else if (fullText.includes(tok)) score += 1;
          }
          return { it, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.it);
    }
    if (opts.field && (typeof opts.minValue === "number" || typeof opts.maxValue === "number")) {
      const targetField = opts.field;
      list = list.filter((it) => {
        const raw = it[targetField];
        const n = typeof raw === "number" ? raw : parseFloat(strVal(raw).replace(/\s+/g, "").replace(",", "."));
        if (!Number.isFinite(n)) return false;
        if (typeof opts.minValue === "number" && n < opts.minValue) return false;
        if (typeof opts.maxValue === "number" && n > opts.maxValue) return false;
        return true;
      });
    }
    return list;
  };

  if (action === "keyword_stats") {
    const texts = items.map((it) => Object.values(it).map(strVal).join(" ")).filter(Boolean);
    const kws = extractSkillKeywords(texts, 20);
    return [
      `## Частотный анализ терминов${opts.title ? ` — ${opts.title}` : ""} (${total} записей)`,
      ...kws.map((k) => `- ${k.term}: ${k.count} (${k.pct}%)`),
    ].join("\n");
  }

  if (action === "filter_and_rank") {
    const filtered = applyGenericFilters();
    if (filtered.length === 0) return `Нет записей по заданным фильтрам (всего: ${total}).`;
    const shown = filtered.slice(0, limit);
    const keys = opts.fields?.length ? opts.fields : [...strFields.slice(0, 3), ...numFields.slice(0, 2)];
    const lines = [`Найдено записей: ${filtered.length} из ${total} (показано ${shown.length}):`];
    for (let i = 0; i < shown.length; i++) {
      const it = shown[i];
      const head = titleField ? strVal(it[titleField]) : `Запись ${i + 1}`;
      const details = keys
        .filter((k) => k !== titleField && it[k] !== undefined && strVal(it[k]))
        .map((k) => `${k}=${strVal(it[k]).slice(0, 100)}`);
      const u = urlField ? strVal(it[urlField]) : "";
      lines.push(`${i + 1}. ${head}${details.length ? ` — ${details.join(" · ")}` : ""}${u ? `\n   URL: ${u}` : ""}`);
    }
    return lines.join("\n");
  }

  if (action === "compare") {
    const filtered = applyGenericFilters();
    const shown = filtered.slice(0, limit);
    if (shown.length === 0) return `Нет записей для таблицы сравнения (всего: ${total}).`;
    const cols = opts.fields?.length
      ? opts.fields
      : [...new Set([...strFields.slice(0, 3), ...numFields.slice(0, 2)])].slice(0, 6);
    const header = `| # | ${cols.join(" | ")} |`;
    const sep = `|---|${cols.map(() => "---").join("|")}|`;
    const rows = shown.map((it, i) => `| ${i + 1} | ${cols.map((c) => escapeMdCell(strVal(it[c]).slice(0, 80) || "—")).join(" | ")} |`);
    return [
      `## Сравнительная таблица (${shown.length} из ${filtered.length}${opts.title ? ` · ${opts.title}` : ""})`,
      "",
      header,
      sep,
      ...rows,
    ].join("\n");
  }

  if (action === "distribution") {
    const gField = opts.groupBy || strFields[0] || "";
    if (!gField) return "Не найдено строковое поле для группировки (`groupBy`).";
    const groups = new Map<string, DataRecord[]>();
    for (const it of items) {
      const k = strVal(it[gField]) || "(пусто)";
      const arr = groups.get(k) ?? [];
      arr.push(it);
      groups.set(k, arr);
    }
    const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 25);
    const numCol = numFields[0];
    return [
      `## Распределение по «${gField}» (${total} записей)`,
      "",
      `| Значение | Кол-во | Доля | ${numCol ? `Медиана (${numCol})` : "Примечание"} |`,
      "|---|---|---|---|",
      ...sorted.map(([k, rows]) => {
        const st = numCol ? computeNumericStats(rows.map((r) => r[numCol]).filter((v): v is number => typeof v === "number")) : null;
        return `| ${escapeMdCell(k)} | ${rows.length} | ${pct(rows.length, total)}% | ${st ? fmtNum(st.median) : "—"} |`;
      }),
    ].join("\n");
  }

  // Default: "summarize"
  const lines: string[] = [
    `## Аналитика набора данных${opts.title ? ` — ${opts.title}` : ""}${opts.pageUrl ? ` (${opts.pageUrl})` : ""}`,
    `- Всего записей: ${total}`,
  ];
  if (numFields.length > 0) {
    lines.push("", "### Числовые показатели:");
    for (const nf of numFields.slice(0, 8)) {
      const st = computeNumericStats(items.map((it) => it[nf]).filter((v): v is number => typeof v === "number"));
      if (st) {
        lines.push(`- ${nf}: count=${st.count}, мин=${fmtNum(st.min)}, медиана=${fmtNum(st.median)}, среднее=${fmtNum(st.avg)}, макс=${fmtNum(st.max)}, сумма=${fmtNum(st.sum)}`);
      }
    }
  }
  const categoricalLines: string[] = [];
  for (const sf of strFields.slice(0, 6)) {
    const vals = items.map((it) => strVal(it[sf])).filter((v) => v && v.length <= 60);
    const uniq = new Set(vals);
    if (uniq.size >= 2 && uniq.size <= Math.max(20, Math.floor(total * 0.7))) {
      const freq = new Map<string, number>();
      for (const v of vals) freq.set(v, (freq.get(v) ?? 0) + 1);
      const top = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
      categoricalLines.push(`- ${sf}: ${top.map(([k, c]) => `${k} (${c})`).join(", ")}`);
    }
  }
  if (categoricalLines.length > 0) {
    lines.push("", "### Распределения по категориям:", ...categoricalLines);
  }

  const texts = items.map((it) => Object.values(it).map(strVal).join(" ")).filter(Boolean);
  const kws = extractSkillKeywords(texts, 10);
  if (kws.length > 0) {
    lines.push("", "### Частые темы / термины:", kws.map((k) => `${k.term} (${k.count})`).join(" · "));
  }
  lines.push("", "### Поля записи:", [...strFields, ...numFields].slice(0, 12).join(", "));
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Cross-source discrepancy & consistency check + deterministic report fallback
// ---------------------------------------------------------------------------

/** Compare numeric figures and coverage across multiple fetched sources. */
export function detectSourceDiscrepancies(sources: SourceExcerpt[]): string {
  if (sources.length < 2) return "";
  const lines: string[] = ["### Проверка согласованности и охвата источников:"];
  for (let i = 0; i < sources.length; i++) {
    const s = sources[i];
    const nums = [...new Set((s.text.match(/\b\d[\d\s]{1,8}(?:[.,]\d+)?\b/g) ?? []).map((x) => x.trim()))].slice(0, 6);
    lines.push(`- [${i + 1}] ${s.title || s.url}: ${s.text.length} симв.${nums.length ? `, ключевые числа: ${nums.join(", ")}` : ""}`);
  }
  // Detect numbers appearing in only 1 source vs shared across >=2 sources.
  const numSets = sources.map((s) => {
    const set = new Set<string>();
    for (const m of s.text.matchAll(/\b\d{2,6}\b/g)) set.add(m[0]);
    return set;
  });
  const shared = [...numSets[0]].filter((n) => numSets.slice(1).some((s) => s.has(n))).slice(0, 8);
  if (shared.length > 0) {
    lines.push(`- Общие числовые значения, встречающиеся в нескольких источниках: ${shared.join(", ")}.`);
  } else {
    lines.push("- Числовые показатели между источниками не пересекаются — проверьте, что источники описывают один и тот же объект/период.");
  }
  return lines.join("\n");
}

/** Build a complete structured analytical Markdown report without an LLM (fallback or deterministic baseline). */
export function buildDeterministicAnalysisReport(opts: {
  task: string;
  sources: SourceExcerpt[];
  datasetAnalysis?: string;
  criteria?: string[];
}): string {
  const lines: string[] = [
    `# Аналитический отчёт: ${opts.task}`,
    `_Сформировано: ${new Date().toISOString().slice(0, 16).replace("T", " ")}_`,
    "",
  ];
  if (opts.criteria?.length) {
    lines.push(`**Критерии анализа:** ${opts.criteria.join(", ")}`, "");
  }
  if (opts.datasetAnalysis?.trim()) {
    lines.push(opts.datasetAnalysis.trim(), "");
  }
  const discrepancies = detectSourceDiscrepancies(opts.sources);
  if (discrepancies) {
    lines.push(discrepancies, "");
  }
  if (opts.sources.length > 0) {
    lines.push("## Собранные источники");
    for (let i = 0; i < opts.sources.length; i++) {
      const s = opts.sources[i];
      lines.push(`### [${i + 1}] ${s.title || s.url} (${s.url})`);
      if (!opts.datasetAnalysis || opts.sources.length > 1) {
        lines.push(s.text.slice(0, 1200));
      } else {
        lines.push(`- ${s.url}${s.viaApi ? " (получено через API)" : ""}`);
      }
      lines.push("");
    }
  }
  return lines.join("\n").trim();
}
