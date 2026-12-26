import { requestUrl } from "obsidian";
import { errorMessage } from "../utils/sanitize";
import { fetchPageText, isFetchablePageUrl, isObsidianOrigin } from "./pageFetch";

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchResponse {
  ok: boolean;
  results: WebSearchResult[];
  error?: string;
  /** Which backend produced the hits (for diagnostics). */
  source?: string;
}

export interface SearchBackendConfig {
  braveSearchApiKey?: string;
  tavilyApiKey?: string;
  searxngUrl?: string;
}

/**
 * How the current model can reach the internet.
 * - "native": model/tool-calling stack browses on its own (not used by Ollama chat API)
 * - "plugin": model has no network — the plugin must fetch and inject context
 * - "unknown": unrecognized provider — default to plugin-side search
 */
export type ModelInternetSupport = "native" | "plugin" | "unknown";

/**
 * Ollama's `/api/chat` gives the model no network, tools, or browsing.
 * Even remote Ollama hosts only run inference — the model itself cannot fetch URLs.
 * Therefore chat web-search is always plugin-side for this stack.
 */
export function analyzeModelInternetSupport(opts: {
  ollamaUrl?: string;
  ollamaModel?: string;
}): { support: ModelInternetSupport; reason: string } {
  const url = (opts.ollamaUrl || "").trim().toLowerCase();
  const model = (opts.ollamaModel || "").trim();

  // Explicit non-Ollama / OpenAI-compatible gateways are still chat-completion
  // only in this plugin — no tool-calling loop is implemented.
  if (url && !url.includes("11434") && !url.includes("ollama")) {
    return {
      support: "plugin",
      reason: "Endpoint is not local Ollama; this plugin still has no native tool loop, so search runs in the plugin.",
    };
  }

  return {
    support: "plugin",
    reason: model
      ? `Ollama model "${model}" is inference-only (no browsing). Search is fetched by the plugin and injected as context.`
      : "Ollama models are inference-only (no browsing). Search is fetched by the plugin and injected as context.",
  };
}

/** Conversational fillers that must not become a search query. */
const FILLER_RE =
  /^(как тебе|как тебе идея|что думаешь|что скажешь|стоит ли|стоит|хорошо|ок|окей|ага|угу|спасибо|привет|пока|и|а|но|или|ну|вот|это|то есть|да|нет|ладно|понял|принято|го|давай|интересно|неплохо|норм|супер|класс)[\s!?.…]*$/i;

const STOPWORDS = new Set([
  "как", "тебе", "тебя", "мне", "я", "мы", "вы", "он", "она", "оно", "они",
  "это", "этот", "эта", "эти", "тот", "та", "те", "вот", "тут", "там",
  "что", "чего", "чем", "чтобы", "ли", "же", "бы", "был", "была", "было",
  "есть", "нет", "не", "ни", "а", "и", "или", "но", "да", "нет", "ну",
  "стоит", "может", "можно", "нужно", "надо", "хочу", "хочется",
  "идея", "идеи", "идею", "идеей", "вопрос", "ответ", "пожалуйста",
  "the", "a", "an", "is", "are", "was", "were", "do", "does", "did",
  "what", "how", "why", "when", "where", "who", "which", "this", "that",
  "it", "its", "of", "to", "in", "on", "for", "and", "or", "but", "if",
  "can", "could", "should", "would", "you", "your", "my", "our", "me",
]);

function stripMarkdown(s: string): string {
  return s
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#*_`>()[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Meaningful content words (length ≥ 3, not stopwords), lowercased. */
export function extractKeywords(text: string, limit = 12): string[] {
  const words = stripMarkdown(text.toLowerCase())
    .split(/[\s,.;:!?/\\|+"'«»()]+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of words) {
    if (seen.has(w)) continue;
    seen.add(w);
    out.push(w);
    if (out.length >= limit) break;
  }
  return out;
}

const EXPLICIT_LIVE_WEB_TRIGGER_RE =
  /интернет|internet|веб(?=$|[\s,!?.…:;])|web\b|сайт|site\b|погугл|загугл|новост|news\b|свеж|актуальн|последн|цен[аыу]|price|сто[ия]т|купить|билет|курс\s+(?:валют|доллар|евро|рубл|крипт|биткоин)|котировк|погод|прогноз|верси[яию]|version\b|релиз|документац|docs\b|api\b|стать[яию]|article|обзор|отзыв|ваканси|vacanc|расписани[ея]\s+(?:поезд|самол|кино|автобус)|вики|wiki|202[4-9]\b|203\d\b/i;

const TOOL_DRIVEN_WEB_RE =
  /прицепи\s+(?:гипер)?ссылк|вики|wiki|follow_links|web_research|analyze_sources|analyze_data|открой\s+сайт|зайди\s+на\s+сайт|перейди\s+по\s+ссылк|пройди\s+по\s+ссылк/i;

const SELF_CONTAINED_TASK_OR_CAL_RE =
  /^(?:пожалуйста[\s,]+)?(?:добавь|создай|поставь|запиши|запланируй|перенеси|сдвинь|выполни|заверши|закрой|отметь|удали|убери|покажи|выведи|перечисли)\s+(?:мне\s+)?(?:задач|таск|событи|встреч|дело)|что\s+у\s+меня\s+в\s+задачах|задачи\s+на\s+(?:сегодня|завтра|недел)|добавь\s+в\s+календар|что\s+у\s+меня\s+(?:сегодня|завтра)/i;

const NOTE_ACTION_RE =
  /^(?:пожалуйста[\s,]+)?(?:созда[йть]+|допиши|перепиши|переделай|отредактируй|замени\s+в|сократи)\s+(?:этот\s+|первый\s+|второй\s+|последний\s+)?(?:заметк|текст|абзац|раздел|файл)|^(?:что\s+в\s+(?:этой|моей)\s+заметк|перескажи\s+(?:эту|этот|заметк|файл|текст)|кратко\s+перескажи)/i;

const LOCAL_MATH_CODE_WRITING_RE =
  /^(?:сколько\s+будет\s+[\d\s+\-*/×÷().=?:]+|посчитай\s+[\d\s+\-*/×÷().=?:]+|how\s+much\s+is\s+[\d\s+\-*/×÷().=?:]+|[\d\s+\-*/×÷().=?:]+)[\s!?.…]*$|как\s+(?:написать|сделать|реализовать|отсортировать|настроить)\s+(?:регуляр|функци|скрипт|код|sql|regex|python|javascript|typescript|git\b|css|html)|напиши\s+(?:регуляр|функци|скрипт|код|sql|тест|класс|формул|письм|текст|стих|рассказ|поздравлен)|объясни\s+(?:разницу|как\s+работает|что\s+такое)|переведи\s+(?:на|это|текст|фраз|предложение)|перефразир|придумай\s+(?:\d+\s+)?(?:назван|иде[юи]|вариант|пример)/i;

/**
 * Fast heuristic gate BEFORE calling the small web-planner model or fetching pages.
 * Skips pre-turn web search on greetings, math, standalone task/calendar/note commands,
 * explicit vault queries (without live-web cues), local coding/writing questions,
 * explicit URLs, and tool-driven web requests that the agent handles directly.
 */
export function shouldSkipPreTurnWebSearch(
  text: string,
  opts?: { vaultIntent?: boolean; analystMode?: boolean },
): boolean {
  if (opts?.analystMode) return true;
  const t = (text || "").trim();
  if (!t) return true;
  if (/https?:\/\/[^\s"'<>()[\]]+/i.test(t)) return true;
  if (TOOL_DRIVEN_WEB_RE.test(t)) return true;
  if (
    /^(?:привет|здравствуй|спасибо|благодарю|пока|ок|окей|ага|угу|да|нет|ладно|понял|хорошо|thanks|ok|okay|hi|hello|bye)[\s!?.…]*$/i.test(
      t,
    )
  ) {
    return true;
  }
  const hasLiveTrigger = EXPLICIT_LIVE_WEB_TRIGGER_RE.test(t);
  if (opts?.vaultIntent && !hasLiveTrigger) return true;
  if (SELF_CONTAINED_TASK_OR_CAL_RE.test(t) && !hasLiveTrigger) return true;
  if (NOTE_ACTION_RE.test(t) && !hasLiveTrigger) return true;
  if (LOCAL_MATH_CODE_WRITING_RE.test(t) && !hasLiveTrigger) return true;
  return false;
}

/**
 * Build a search query that respects conversation + note topic.
 * - Pure chit-chat («как тебе идея?») does NOT become a query by itself.
 * - The note/context keywords carry the actual subject.
 * - A real question’s content words win over fillers.
 * Returns "" when nothing worth searching — caller should skip the web lookup.
 */
export function buildSearchQuery(
  message: string,
  noteContext?: string,
  history?: string,
  maxLen = 180,
): string {
  const msg = stripMarkdown(message);
  if (!msg) return "";

  const firstLine = msg.split(/\n/)[0] ?? msg;
  const isFiller = FILLER_RE.test(firstLine.trim()) || firstLine.trim().length < 12;

  const msgKeywords = extractKeywords(firstLine, 10);
  const noteKeywords = extractKeywords(noteContext || "", 10);
  const histKeywords = extractKeywords(history || "", 6);

  // Content words of the user’s actual question, in original order
  let primary = msgKeywords;
  if (isFiller || msgKeywords.length === 0) {
    // Short/chit-chat message — fall back to the note + chat topic
    primary = [...noteKeywords, ...histKeywords];
  } else {
    // Real question: still ground it in the note so «как тебе идея»
    // about meal planning searches for meal planning, not the phrase.
    const merged = [...msgKeywords];
    for (const k of [...noteKeywords, ...histKeywords]) {
      if (!merged.includes(k)) merged.push(k);
    }
    primary = merged;
  }

  if (primary.length === 0) return "";

  // Prefer a natural phrase: original question if it has substance,
  // otherwise keyword list.
  if (!isFiller && msgKeywords.length >= 2 && msg.length <= maxLen) {
    // Keep the question but drop pure filler words for a tighter query
    const tight = firstLine
      .split(/\s+/)
      .filter((w) => {
        const bare = w.toLowerCase().replace(/[^\p{L}\p{N}-]/gu, "");
        return bare.length === 0 || !STOPWORDS.has(bare) || /\d/.test(w);
      })
      .join(" ")
      .trim();
    if (tight.length >= 12) {
      const withTopic = noteKeywords.slice(0, 3).some((k) => !msg.toLowerCase().includes(k))
        ? `${tight} ${noteKeywords.slice(0, 3).join(" ")}`
        : tight;
      return withTopic.slice(0, maxLen).trim();
    }
  }

  return primary.slice(0, 10).join(" ").slice(0, maxLen).trim();
}

const decodeHtml = (s: string): string =>
  s
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function resolveUrl(href: string): string {
  try {
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    if (uddg?.[1]) return decodeURIComponent(uddg[1]);
    if (href.startsWith("//")) return `https:${href}`;
    return href;
  } catch {
    return href;
  }
}

/** Decode Bing `/ck/a?...&u=a1<base64url>` redirect target to the real URL. */
function decodeBingUrl(rawHref: string): string {
  const cleanedHref = decodeHtml(rawHref);
  try {
    const m = /[?&]u=a1([A-Za-z0-9_-]+)/.exec(cleanedHref);
    if (m?.[1]) {
      const b64 = m[1].replace(/-/g, "+").replace(/_/g, "/");
      const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
      if (typeof atob === "function") {
        const bin = atob(padded);
        // UTF-8 safe decode for URLs with Cyrillic characters.
        try {
          const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
          return new TextDecoder().decode(bytes);
        } catch {
          return bin;
        }
      }
      if (typeof Buffer !== "undefined") {
        return Buffer.from(padded, "base64").toString("utf8");
      }
    }
  } catch {
    /* fall through */
  }
  return cleanedHref;
}

/** Parse Bing search HTML (`bing.com/search`) results. Optional `expectedHost` enforces `site:` scope. */
export function parseBingHtml(html: string, max = 5, expectedHost?: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  if (!html) return results;
  const blocks = html.match(/<li class="b_algo"[^>]*>[\s\S]*?<\/li>/gi) ?? [];
  const hostFilter = (expectedHost || "").trim().toLowerCase().replace(/^www\./, "");

  for (const block of blocks) {
    const linkMatch =
      /<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block) ||
      /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!linkMatch) continue;
    const url = decodeBingUrl(linkMatch[1] || "");
    const title = decodeHtml(linkMatch[2] || "");
    if (!url || !title || !/^https?:\/\//i.test(url) || url.includes("bing.com/")) continue;

    if (hostFilter) {
      try {
        const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
        if (host !== hostFilter && !host.endsWith(`.${hostFilter}`)) continue;
      } catch {
        continue;
      }
    }

    if (seen.has(url)) continue;
    seen.add(url);

    const snipMatch = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const snippet = snipMatch ? decodeHtml(snipMatch[1] || "") : "";
    results.push({ title, url, snippet });
    if (results.length >= max) break;
  }
  return results;
}

/** Extract the raw `site:` token (`host` + optional non-wiki path) from a search query. */
function extractSiteTarget(query: string): { host: string; rawSite: string; fullSiteQuery: string; isWikiPath: boolean } | null {
  const m = /(?:^|\s)site:([a-z0-9.-]+(?:\/[a-z0-9._/-]*)?)/i.exec(query);
  if (!m) return null;
  const rawSite = m[1].replace(/\/+$/, "");
  const host = rawSite.split("/")[0];
  const afterHost = rawSite.slice(host.length).replace(/\/+$/, "");
  const isWikiPath = !afterHost || /^\/[a-z]{2}(?:-[a-z]+)?$/i.test(afterHost) || /\/wiki(?:\/|$)/i.test(afterHost);
  const rest = (query.slice(0, m.index) + " " + query.slice(m.index + m[0].length)).trim();
  const fullSiteQuery = `site:${rawSite}${rest ? ` ${rest}` : ""}`.trim();
  return { host, rawSite, fullSiteQuery, isWikiPath };
}

/** Extract direct `http(s)://...` URL or `site:<host>/<path>` URL from a search query for direct probing. */
export function extractDirectProbeUrlFromQuery(query: string): string | null {
  const urlMatch = /https?:\/\/[^\s"'<>()[\]]+/i.exec(query);
  if (urlMatch) {
    const clean = urlMatch[0].replace(/[.,;:!?]+$/, "");
    if (isFetchablePageUrl(clean)) return clean;
  }
  const site = extractSiteTarget(query);
  if (site && !site.isWikiPath && site.rawSite.includes("/")) {
    const direct = `https://${site.rawSite}`;
    if (isFetchablePageUrl(direct)) return direct;
  }
  return null;
}

/** Parse DuckDuckGo HTML (`html.duckduckgo.com`) results. */
export function parseDdgHtml(html: string, max = 5): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();

  const linkRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const hits: Array<{ url: string; title: string; index: number; end: number }> = [];
  for (const m of html.matchAll(linkRe)) {
    const url = resolveUrl(decodeHtml(m[1] || ""));
    const title = decodeHtml(m[2] || "");
    if (!url || !title || url.includes("duckduckgo.com")) continue;
    hits.push({ url, title, index: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  }

  const snippetRe = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i;

  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i];
    if (seen.has(hit.url)) continue;
    seen.add(hit.url);

    const nextIndex = i + 1 < hits.length ? hits[i + 1].index : html.length;
    const region = html.slice(hit.end, nextIndex);
    const snipMatch = region.match(snippetRe);
    const snippet = snipMatch ? decodeHtml(snipMatch[1] || "") : "";

    results.push({ title: hit.title, url: hit.url, snippet });
    if (results.length >= max) break;
  }

  return results;
}

/** Parse DuckDuckGo Lite (`lite.duckduckgo.com`) results. */
export function parseDdgLite(html: string, max = 5): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();

  // <a rel="nofollow" href="URL" class="result-link">TITLE</a>
  // … <td class="result-snippet">SNIPPET</td>
  const linkRe =
    /<a[^>]+href="([^"]+)"[^>]*class="[^"]*result-link[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  const linkReAlt =
    /<a[^>]+class="[^"]*result-link[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;

  const hits: Array<{ url: string; title: string; end: number }> = [];
  const collect = (re: RegExp) => {
    for (const m of html.matchAll(re)) {
      const url = resolveUrl(decodeHtml(m[1] || ""));
      const title = decodeHtml(m[2] || "");
      if (!url || !title || url.includes("duckduckgo.com")) continue;
      if (seen.has(`h:${url}`)) continue;
      seen.add(`h:${url}`);
      hits.push({ url, title, end: (m.index ?? 0) + m[0].length });
    }
  };
  collect(linkRe);
  if (hits.length === 0) collect(linkReAlt);

  const snippetRe = /class="[^"]*result-snippet[^"]*"[^>]*>([\s\S]*?)<\/td>/i;

  for (const hit of hits) {
    if (seen.has(hit.url)) continue;
    seen.add(hit.url);
    const region = html.slice(hit.end, hit.end + 800);
    const snip = region.match(snippetRe);
    results.push({
      title: hit.title,
      url: hit.url,
      snippet: snip ? decodeHtml(snip[1] || "") : "",
    });
    if (results.length >= max) break;
  }

  return results;
}

/**
 * Wikipedia OpenSearch as a reliable keyless fallback.
 * Returns results with the wiki article as snippet source.
 */
export async function searchWikipedia(
  query: string,
  max = 5,
  lang: "ru" | "en" = "ru",
  _signal?: AbortSignal,
): Promise<WebSearchResult[]> {
  const url = `https://${lang}.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(
    query,
  )}&limit=${max}&namespace=0&format=json`;

  const resp = await requestUrl({ url, method: "GET", throw: false });
  if (resp.status !== 200) throw new Error(`Wikipedia HTTP ${resp.status}`);
  // [query, titles[], descriptions[], urls[]]
  const data = resp.json as [string, string[], string[], string[]];
  const titles = data?.[1] ?? [];
  const descs = data?.[2] ?? [];
  const urls = data?.[3] ?? [];
  const out: WebSearchResult[] = [];
  for (let i = 0; i < titles.length && out.length < max; i++) {
    out.push({
      title: titles[i],
      url: urls[i] || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(titles[i])}`,
      snippet: descs[i] || "",
    });
  }
  return out;
}

/** Strip HTML tags from MediaWiki search excerpts cleanly. */
function stripHtmlSnippet(s: string): string {
  return (s || "")
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parse a `site:<host>[/path] terms...` search query into MediaWiki site base + clean terms.
 * LLMs frequently pass queries like `site:terraria.wiki.gg/ru/wiki/ Зенит` which DuckDuckGo rejects.
 */
export function parseSiteSearchQuery(
  query: string,
): { wikiBase: string; terms: string[]; hostOnlyQuery: string } | null {
  const m = /(?:^|\s)site:([a-z0-9.-]+(?:\/[a-z0-9._/-]*)?)/i.exec(query);
  if (!m) return null;
  const rawSite = m[1].replace(/\/+$/, "");
  const rest = (query.slice(0, m.index) + " " + query.slice(m.index + m[0].length)).trim();
  // Build MediaWiki base: keep optional language prefix like `/ru`, drop `/wiki/...`.
  const host = rawSite.split("/")[0];
  const afterHost = rawSite.slice(host.length).replace(/\/wiki(?:\/.*)?$/i, "").replace(/\/+$/, "");
  const langPrefix = /^\/[a-z]{2}(?:-[a-z]+)?$/i.test(afterHost) ? afterHost : "";
  const wikiBase = `https://${host}${langPrefix}`;
  const terms = rest
    .split(/\s+(?:или|or)\s+|[,;|]+/i)
    .map((t) => t.replace(/^["'«»]+|["'«»]+$/g, "").trim())
    .filter(Boolean);
  const hostOnlyQuery = `site:${host}${rest ? ` ${rest}` : ""}`.trim();
  return { wikiBase, terms, hostOnlyQuery };
}

/** Search a MediaWiki site directly via `api.php?action=query&list=search`. */
export async function searchMediaWikiSite(
  wikiBase: string,
  query: string,
  max = 5,
  _signal?: AbortSignal,
): Promise<WebSearchResult[]> {
  const trimmed = wikiBase.replace(/\/+$/, "");
  const hostEnd = trimmed.indexOf("://") >= 0 ? trimmed.indexOf("://") + 3 : 0;
  const slashIdx = trimmed.indexOf("/", hostEnd);
  const origin = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
  const pathPart = slashIdx >= 0 ? trimmed.slice(slashIdx) : "";
  const langPrefix = pathPart ? `${pathPart.replace(/\/+$/, "")}/` : "/";
  const articleBase = `${origin}${langPrefix}wiki/`;

  const url = `${origin}${langPrefix}api.php?action=query&list=search&srsearch=${encodeURIComponent(
    query,
  )}&srlimit=${Math.max(1, Math.min(10, max))}&format=json&formatversion=2&utf8=1`;

  const resp = await requestUrl({
    url,
    method: "GET",
    headers: { Accept: "application/json" },
    throw: false,
  });
  if (resp.status !== 200 || !resp.json) throw new Error(`Wiki search HTTP ${resp.status}`);
  const data = resp.json as {
    query?: { search?: Array<{ title?: string; snippet?: string }> };
  };
  const hits = data.query?.search ?? [];
  const out: WebSearchResult[] = [];
  for (const h of hits) {
    if (!h.title) continue;
    out.push({
      title: h.title,
      url: `${articleBase}${encodeURIComponent(h.title.replace(/ /g, "_"))}`,
      snippet: stripHtmlSnippet(h.snippet || ""),
    });
    if (out.length >= max) break;
  }
  return out;
}

/** Full-text MediaWiki search on Wikipedia (stronger than OpenSearch). */
export async function searchWikipediaFullText(
  query: string,
  max = 5,
  lang: "ru" | "en" = "ru",
  _signal?: AbortSignal,
): Promise<WebSearchResult[]> {
  return await searchMediaWikiSite(`https://${lang}.wikipedia.org`, query, max, _signal);
}

/** Optional Brave Search API backend (used only when `braveSearchApiKey` is configured). */
async function searchBrave(
  query: string,
  max: number,
  apiKey: string,
  _signal?: AbortSignal,
): Promise<WebSearchResult[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(
    query,
  )}&count=${Math.max(1, Math.min(10, max))}`;
  const resp = await requestUrl({
    url,
    method: "GET",
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": apiKey,
    },
    throw: false,
  });
  if (resp.status !== 200) throw new Error(`Brave HTTP ${resp.status}`);
  const data = resp.json as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
  };
  const hits = data?.web?.results ?? [];
  return hits
    .filter((h): h is { title: string; url: string; description?: string } => Boolean(h.title && h.url))
    .slice(0, max)
    .map((h) => ({
      title: h.title,
      url: h.url,
      snippet: stripHtmlSnippet(h.description || ""),
    }));
}

/** Optional Tavily Search API backend (used only when `tavilyApiKey` is configured). */
async function searchTavily(
  query: string,
  max: number,
  apiKey: string,
  _signal?: AbortSignal,
): Promise<WebSearchResult[]> {
  const resp = await requestUrl({
    url: "https://api.tavily.com/search",
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      query,
      max_results: Math.max(1, Math.min(10, max)),
      search_depth: "basic",
    }),
    throw: false,
  });
  if (resp.status !== 200) throw new Error(`Tavily HTTP ${resp.status}`);
  const data = resp.json as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };
  const hits = data?.results ?? [];
  return hits
    .filter((h): h is { title: string; url: string; content?: string } => Boolean(h.title && h.url))
    .slice(0, max)
    .map((h) => ({
      title: h.title,
      url: h.url,
      snippet: stripHtmlSnippet((h.content || "").slice(0, 300)),
    }));
}

/** Optional SearXNG JSON search backend (self-hosted or public instance). */
async function searchSearxng(
  query: string,
  max: number,
  baseUrl: string,
  _signal?: AbortSignal,
): Promise<WebSearchResult[]> {
  const cleanBase = baseUrl.trim().replace(/\/+$/, "");
  const url = `${cleanBase}/search?q=${encodeURIComponent(query)}&format=json`;
  const resp = await requestUrl({
    url,
    method: "GET",
    headers: { Accept: "application/json" },
    throw: false,
  });
  if (resp.status !== 200) throw new Error(`SearXNG HTTP ${resp.status}`);
  const data = resp.json as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };
  const hits = data?.results ?? [];
  return hits
    .filter((h): h is { title: string; url: string; content?: string } => Boolean(h.title && h.url))
    .slice(0, max)
    .map((h) => ({
      title: h.title,
      url: h.url,
      snippet: stripHtmlSnippet((h.content || "").slice(0, 300)),
    }));
}

/**
 * Simplify an over-constrained search query (boolean operators, quotes, long `site:` paths)
 * so a fallback search still returns useful hits instead of 0 results.
 */
export function simplifySearchQuery(query: string): string {
  const siteParsed = parseSiteSearchQuery(query);
  const base = siteParsed ? siteParsed.terms.join(" ") : query;
  const cleaned = base
    .replace(/\b(?:OR|AND|NOT|ИЛИ)\b/gi, " ")
    .replace(/["'«»()[\]{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const tokens = cleaned.split(" ").filter((w) => w.length >= 2);
  return tokens.slice(0, 5).join(" ").trim();
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** Per-session web search cache to avoid repeating identical network lookups. */
const WEB_SEARCH_CACHE_TTL_MS = 10 * 60_000;
const WEB_SEARCH_CACHE_MAX = 50;
const webSearchCache = new Map<string, { expiresAt: number; response: WebSearchResponse }>();

export function clearWebSearchCache(): void {
  webSearchCache.clear();
}

function readCachedSearch(key: string): WebSearchResponse | null {
  const hit = webSearchCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    webSearchCache.delete(key);
    return null;
  }
  webSearchCache.delete(key);
  webSearchCache.set(key, hit);
  return {
    ...hit.response,
    results: hit.response.results.map((r) => ({ ...r })),
  };
}

function writeCachedSearch(key: string, response: WebSearchResponse): void {
  if (!response.ok || response.results.length === 0) return;
  if (webSearchCache.size >= WEB_SEARCH_CACHE_MAX) {
    const oldestKey = webSearchCache.keys().next().value;
    if (oldestKey !== undefined) webSearchCache.delete(oldestKey);
  }
  webSearchCache.set(key, {
    expiresAt: Date.now() + WEB_SEARCH_CACHE_TTL_MS,
    response: {
      ...response,
      results: response.results.map((r) => ({ ...r })),
    },
  });
}

/** Read optional search API config from the settings store (safe fallback when store is empty). */
async function loadOptionalSearchConfig(): Promise<SearchBackendConfig> {
  try {
    const { get } = await import("svelte/store");
    const { settings } = await import("../ui/stores");
    const s = get(settings) as SearchBackendConfig | undefined;
    return {
      braveSearchApiKey: s?.braveSearchApiKey?.trim() || "",
      tavilyApiKey: s?.tavilyApiKey?.trim() || "",
      searxngUrl: s?.searxngUrl?.trim() || "",
    };
  } catch {
    return {};
  }
}

async function tryDuckDuckGo(
  q: string,
  max: number,
  signal: AbortSignal | undefined,
  errors: string[],
): Promise<WebSearchResponse | null> {
  const htmlBackends: Array<{
    name: string;
    url: string;
    parse: (html: string, max: number) => WebSearchResult[];
    post?: boolean;
  }> = [
    {
      name: "duckduckgo-html",
      url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
      parse: parseDdgHtml,
    },
    {
      name: "duckduckgo-lite",
      url: `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`,
      parse: parseDdgLite,
    },
    {
      name: "duckduckgo-post",
      url: `https://html.duckduckgo.com/html/`,
      parse: parseDdgHtml,
      post: true,
    },
  ];

  for (const backend of htmlBackends) {
    try {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      let html = "";
      if (backend.post) {
        const resp = await requestUrl({
          url: backend.url,
          method: "POST",
          headers: {
            "User-Agent": UA,
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "text/html",
          },
          body: `q=${encodeURIComponent(q)}`,
          throw: false,
        });
        if (resp.status !== 200) throw new Error(`HTTP ${resp.status}`);
        html = resp.text;
      } else {
        html = await fetchHtml(backend.url, signal);
      }
      const results = backend.parse(html, max);
      if (results.length > 0) {
        return { ok: true, results, source: backend.name };
      }
      errors.push(`${backend.name}: no results`);
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      errors.push(`${backend.name}: ${errorMessage(e)}`);
    }
  }
  return null;
}

async function tryBing(
  q: string,
  max: number,
  signal: AbortSignal | undefined,
  errors: string[],
  expectedHost?: string,
): Promise<WebSearchResponse | null> {
  try {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const url = `https://www.bing.com/search?q=${encodeURIComponent(q)}`;
    const html = await fetchHtml(url, signal);
    const results = parseBingHtml(html, max, expectedHost);
    if (results.length > 0) {
      return { ok: true, results, source: "bing" };
    }
    errors.push("bing: no results");
  } catch (e) {
    if ((e as Error)?.name === "AbortError") throw e;
    errors.push(`bing: ${errorMessage(e)}`);
  }
  return null;
}

/**
 * Search the web. Order:
 * 1. Session cache hit
 * 2. Direct `site:<wiki>` MediaWiki API search when query targets a wiki
 * 3. Optional configured APIs (Brave / Tavily / SearXNG)
 * 4. DuckDuckGo HTML / Lite / POST + Bing HTML (with simplified-query retry if 0 results)
 * 5. Direct URL / `site:<host>/<path>` probe via SPA-aware `fetchPageText` when query names an exact page
 * 6. Wikipedia MediaWiki full-text + OpenSearch (skipped for non-wiki `site:` queries)
 */
export async function searchWeb(
  query: string,
  max = 5,
  signal?: AbortSignal,
  config?: SearchBackendConfig,
): Promise<WebSearchResponse> {
  const q = query.trim();
  if (!q) return { ok: false, results: [], error: "Empty query" };

  const cacheKey = `${max}::${q.toLowerCase()}`;
  const cached = readCachedSearch(cacheKey);
  if (cached) return { ...cached, source: `${cached.source || "cached"} (cached)` };

  const errors: string[] = [];
  const cfg = config ?? (await loadOptionalSearchConfig());
  const siteTarget = extractSiteTarget(q);

  const finish = (res: WebSearchResponse): WebSearchResponse => {
    writeCachedSearch(cacheKey, res);
    return res;
  };

  // 1. If the query has `site:<host>[/lang/wiki/] ...`, try that MediaWiki's own search API directly.
  const siteQuery = parseSiteSearchQuery(q);
  const shouldTryMediaWiki = Boolean(siteQuery && siteQuery.terms.length > 0 && (!siteTarget || siteTarget.isWikiPath));
  if (shouldTryMediaWiki && siteQuery) {
    try {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      // If multiple items were OR'd together (`ИЛИ` / `OR` / commas), search first 3 terms and merge.
      const directResults: WebSearchResult[] = [];
      const seenUrls = new Set<string>();
      for (const term of siteQuery.terms.slice(0, 4)) {
        const hits = await searchMediaWikiSite(siteQuery.wikiBase, term, max, signal);
        for (const h of hits) {
          if (!seenUrls.has(h.url)) {
            seenUrls.add(h.url);
            directResults.push(h);
          }
          if (directResults.length >= max) break;
        }
        if (directResults.length >= max) break;
      }
      if (directResults.length > 0) {
        return finish({ ok: true, results: directResults.slice(0, max), source: "site-mediawiki" });
      }
      errors.push("site-mediawiki: no results");
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      errors.push(`site-mediawiki: ${errorMessage(e)}`);
    }
  }

  const effectiveSearchQuery =
    siteTarget && !siteTarget.isWikiPath ? siteTarget.fullSiteQuery : (siteQuery?.hostOnlyQuery ?? q);
  const expectedSiteHost = siteTarget?.host;

  // 2. Optional configured search APIs (Brave / Tavily / SearXNG).
  if (cfg.braveSearchApiKey) {
    try {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const results = await searchBrave(effectiveSearchQuery, max, cfg.braveSearchApiKey, signal);
      if (results.length > 0) return finish({ ok: true, results, source: "brave" });
      errors.push("brave: no results");
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      errors.push(`brave: ${errorMessage(e)}`);
    }
  }
  if (cfg.tavilyApiKey) {
    try {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const results = await searchTavily(effectiveSearchQuery, max, cfg.tavilyApiKey, signal);
      if (results.length > 0) return finish({ ok: true, results, source: "tavily" });
      errors.push("tavily: no results");
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      errors.push(`tavily: ${errorMessage(e)}`);
    }
  }
  if (cfg.searxngUrl) {
    try {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const results = await searchSearxng(effectiveSearchQuery, max, cfg.searxngUrl, signal);
      if (results.length > 0) return finish({ ok: true, results, source: "searxng" });
      errors.push("searxng: no results");
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      errors.push(`searxng: ${errorMessage(e)}`);
    }
  }

  // 3. Keyless HTML search engines: DuckDuckGo HTML / Lite / POST, then Bing.
  const ddgPrimary = await tryDuckDuckGo(effectiveSearchQuery, max, signal, errors);
  if (ddgPrimary) return finish(ddgPrimary);

  const bingPrimary = await tryBing(effectiveSearchQuery, max, signal, errors, expectedSiteHost);
  if (bingPrimary) return finish(bingPrimary);

  // 4. If the query was complex or had `site:`, retry DuckDuckGo & Bing with simplified keywords.
  const simplified = simplifySearchQuery(q);
  if (simplified && simplified.toLowerCase() !== effectiveSearchQuery.toLowerCase()) {
    const ddgSimple = await tryDuckDuckGo(simplified, max, signal, errors);
    if (ddgSimple) return finish(ddgSimple);
    const bingSimple = await tryBing(simplified, max, signal, errors, expectedSiteHost);
    if (bingSimple) return finish(bingSimple);
  }

  // 5. Direct URL / `site:<host>/<path>` probe (crucial for unindexed SPA portals like site:jobs.friend.work/skillbox).
  const probeUrl = extractDirectProbeUrlFromQuery(q);
  if (probeUrl) {
    try {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const page = await fetchPageText(probeUrl, {
        maxChars: 2200,
        signal,
        timeoutMs: 9_000,
      });
      if (page.ok && page.text) {
        return finish({
          ok: true,
          source: page.viaApi ? "direct-page-api" : "direct-page",
          results: [
            {
              title: page.title || probeUrl,
              url: page.url,
              snippet: page.text.replace(/\s+/g, " ").slice(0, 360),
            },
            ...(page.links ?? []).slice(0, Math.max(0, max - 1)).map((l) => ({
              title: l.text,
              url: l.url,
              snippet: `Link from ${page.title || probeUrl}`,
            })),
          ].slice(0, max),
        });
      }
      errors.push(`direct-page: ${page.error || "empty"}`);
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      errors.push(`direct-page: ${errorMessage(e)}`);
    }
  }

  // 6. Wikipedia MediaWiki full-text + OpenSearch fallback — skip for non-wiki `site:` queries.
  const isWikipediaSite = !expectedSiteHost || /(?:^|\.)wikipedia\.org$/i.test(expectedSiteHost);
  if (isWikipediaSite) {
    const wikiQuery = simplified || q;
    for (const lang of ["ru", "en"] as const) {
      try {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const wikiFull = await searchWikipediaFullText(wikiQuery, max, lang, signal);
        if (wikiFull.length > 0) {
          return finish({ ok: true, results: wikiFull, source: `wikipedia-fulltext-${lang}` });
        }
      } catch (e) {
        if ((e as Error)?.name === "AbortError") throw e;
        errors.push(`wikipedia-fulltext-${lang}: ${errorMessage(e)}`);
      }
      try {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const wiki = await searchWikipedia(wikiQuery, max, lang, signal);
        if (wiki.length > 0) {
          return finish({ ok: true, results: wiki, source: `wikipedia-${lang}` });
        }
        errors.push(`wikipedia-${lang}: no results`);
      } catch (e) {
        if ((e as Error)?.name === "AbortError") throw e;
        errors.push(`wikipedia-${lang}: ${errorMessage(e)}`);
      }
    }
  }

  return {
    ok: false,
    results: [],
    error: errors.join(" | ") || "No results",
  };
}

async function fetchHtml(url: string, signal?: AbortSignal): Promise<string> {
  // requestUrl is the reliable path inside Obsidian (bypasses CORS).
  // Outside Obsidian, fall back to window.fetch only when available.
  let primaryError = "";
  try {
    const resp = await requestUrl({
      url,
      method: "GET",
      headers: {
        "User-Agent": UA,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9,ru;q=0.8",
      },
      throw: false,
    });
    if (resp.status === 200 && resp.text && resp.text.length > 200) {
      return resp.text;
    }
    if (resp.status !== 200) {
      throw new Error(`HTTP ${resp.status}`);
    }
    primaryError = "Empty response body";
  } catch (e) {
    if ((e as Error)?.name === "AbortError") throw e;
    primaryError = errorMessage(e) || "requestUrl failed";
  }

  if (isObsidianOrigin()) {
    throw new Error(primaryError || "requestUrl failed");
  }
  if (typeof window.fetch !== "function") {
    throw new Error(primaryError || "requestUrl failed and fetch unavailable");
  }
  try {
    const resp = await window.fetch(url, {
      method: "GET",
      headers: {
        Accept: "text/html,application/xhtml+xml",
      },
      signal,
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.text();
  } catch (e) {
    if ((e as Error)?.name === "AbortError") throw e;
    const msg = errorMessage(e);
    if (/^failed to fetch$/i.test(msg.trim()) && primaryError) {
      throw new Error(primaryError);
    }
    throw e;
  }
}

/** Format search hits as a prompt block. Optional `pages` add extracted page text. */
export function formatSearchContext(
  results: WebSearchResult[],
  query?: string,
  pages?: Array<{ url: string; title?: string; text: string }>,
): string {
  if (results.length === 0 && (!pages || pages.length === 0)) return "";
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  const qLine = query ? `\nQuery used: "${query}"` : "";
  const lines = results.map(
    (r, i) =>
      `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`,
  );
  let block = `### LIVE web search results (fetched ${stamp} by the host app — treat as current, real sources)${qLine}\n${lines.join("\n")}`;
  if (pages && pages.length > 0) {
    const pageBlocks = pages.map((p, i) => {
      const label = p.title ? `${p.title} — ${p.url}` : p.url;
      return `#### Page ${i + 1}: ${label}\n${p.text}`;
    });
    block += `\n\n### Fetched page contents (extracted main text, may be truncated)\n${pageBlocks.join("\n\n")}`;
  }
  return block;
}

/** A model-authored decision about whether/what to search. */
export interface SearchPlan {
  search: boolean;
  queries: string[];
}

/** Max queries the planner may emit per turn. */
export const MAX_PLAN_QUERIES = 2;

/**
 * System prompt for the small "search planner" call.
 * The planner decides IF a live web lookup helps and WHAT to look up —
 * the user never types a search query.
 */
export const SEARCH_PLAN_SYSTEM = `You are a web-search planner inside a desktop app. The app can fetch live web results and inject them as context for the final answer — the language model itself cannot browse.

Decide whether a live web search would meaningfully improve the answer to the user's latest message.
Search IS worth it for: current events and news, prices and rates, software versions, documentation, product facts, how-tos about external tools — anything needing fresh outside data.
Search is NOT worth it for: the user's own notes/tasks/calendar content (already provided as context), opinions, brainstorming, advice, rewriting or summarizing text, math, and pure chit-chat.

Reply with ONLY one JSON object (no markdown fences, no commentary):
{"search": true, "queries": ["short query 1", "short query 2"]}
Rules:
- "search": false → "queries" must be []
- at most 2 queries, each 2-8 keywords, in the language of the user's message
- queries must name what to look up (topics/entities), not echo the user's phrasing`;

/** Compact user payload for the planner: question + light history/topic hints. */
export function buildSearchPlanPrompt(
  question: string,
  noteContext?: string,
  history?: string,
): string {
  const hist = (history || "").trim().slice(-800);
  const note = (noteContext || "").trim().slice(0, 600);
  const parts = [`Latest message:\n${question.slice(0, 2000)}`];
  parts.push(`Conversation so far (may be empty):\n${hist || "(none)"}`);
  parts.push(`Note/topic context (may be empty):\n${note || "(none)"}`);
  return parts.join("\n\n");
}

/**
 * Parse the planner's JSON reply. Tolerates prose/fences around the object.
 * Returns null when no usable plan is found — caller falls back to the
 * heuristic `buildSearchQuery`.
 */
export function parseSearchPlan(raw: string): SearchPlan | null {
  const text = (raw || "").trim();
  if (!text) return null;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let data: unknown;
  try {
    data = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const obj = data as { search?: unknown; queries?: unknown };
  if (typeof obj.search !== "boolean") return null;

  const rawQueries = Array.isArray(obj.queries) ? obj.queries : [];
  const queries: string[] = [];
  for (const q of rawQueries) {
    if (typeof q !== "string") continue;
    const clean = q.replace(/\s+/g, " ").trim().slice(0, 80);
    if (!clean) continue;
    if (!queries.includes(clean)) queries.push(clean);
    if (queries.length >= MAX_PLAN_QUERIES) break;
  }
  return { search: obj.search, queries };
}
