import { requestUrl } from "obsidian";
import { errorMessage } from "../utils/sanitize";

/**
 * Fetch a web page and reduce it to readable main text.
 * Keyless, no DOMParser dependency — string cleanup is enough for the
 * chat tools and pre-fetch context.
 */

export interface PageLink {
  text: string;
  url: string;
}

export interface PageFetchResult {
  ok: boolean;
  url: string;
  title?: string;
  text: string;
  error?: string;
  /** Characters kept after extraction + truncation. */
  chars: number;
  /** Extracted useful hyperlinks from the page or structured API listing. */
  links?: PageLink[];
  /** True when content was recovered via SPA hydration data or a discovered JSON API. */
  viaApi?: boolean;
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** requestUrl has no built-in timeout — hang forever on slow hosts. */
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const PRE_FETCH_BUDGET_MS = 20_000;

/** True inside Obsidian's Electron renderer (origin `app://obsidian.md`). */
export function isObsidianOrigin(): boolean {
  try {
    if (typeof window === "undefined") return false;
    const origin = window.location?.origin ?? "";
    const protocol = window.location?.protocol ?? "";
    return protocol === "app:" || origin.startsWith("app://") || origin.includes("obsidian.md");
  } catch {
    return false;
  }
}

function formatHttpStatusError(status: number, body?: string): string {
  if (
    (status === 403 || status === 503 || status === 429) &&
    body &&
    /just a moment\.\.\.|cf-challenge|attention required!\s*\|\s*cloudflare|cf-browser-verification/i.test(
      body,
    )
  ) {
    return `HTTP ${status} (Cloudflare bot check)`;
  }
  return `HTTP ${status}`;
}

function timeoutError(ms: number): Error {
  const e = new Error(`Timeout after ${ms}ms`);
  e.name = "TimeoutError";
  return e;
}

/** Reject with TimeoutError if `promise` is slower than `ms`. */
export function withTimeout<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(timeoutError(ms));
    }, ms);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (e instanceof Error) reject(e);
        else reject(new Error(errorMessage(e)));
      },
    );
  });
}

const DROP_TAGS = [
  "script",
  "style",
  "noscript",
  "svg",
  "iframe",
  "form",
  "nav",
  "footer",
  "header",
  "aside",
  "button",
  "canvas",
  "template",
];

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => {
      try {
        return String.fromCodePoint(parseInt(h, 16));
      } catch {
        return "";
      }
    })
    .replace(/&#(\d+);/g, (_, d: string) => {
      try {
        return String.fromCodePoint(parseInt(d, 10));
      } catch {
        return "";
      }
    })
    .replace(/\u00a0/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "–")
    .replace(/&laquo;/gi, "«")
    .replace(/&raquo;/gi, "»")
    .replace(/&hellip;/gi, "…")
    .replace(/&bull;/gi, "•")
    .replace(/&middot;/gi, "·")
    .replace(/&copy;/gi, "©")
    .replace(/&reg;/gi, "®")
    .replace(/&trade;/gi, "™")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, " ");
}

/** Collapse whitespace without destroying paragraph boundaries. */
function tidyText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Pull <title>…</title> for the page label. */
export function extractPageTitle(html: string): string {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return decodeEntities(stripTags(m?.[1] || "")).trim().slice(0, 200);
}

/** Common Russian/English section aliases (e.g. `крафт` matches `Рецепты` / `Crafting`). */
const SECTION_ALIASES: Record<string, string[]> = {
  крафт: ["рецепт", "создание", "изготовление", "получение", "recipe", "craft", "ingredient"],
  рецепт: ["рецепты", "крафт", "создание", "recipe", "craft", "ingredient"],
  рецепты: ["рецепт", "крафт", "создание", "recipe", "craft", "ingredient"],
  recipe: ["recipes", "craft", "crafting", "ingredient", "рецепт", "крафт"],
  recipes: ["recipe", "craft", "crafting", "ingredient", "рецепт", "рецепты", "крафт"],
  craft: ["crafting", "recipe", "recipes", "ingredient", "крафт", "рецепт"],
  crafting: ["craft", "recipe", "recipes", "ingredient", "крафт", "рецепт"],
  получение: ["крафт", "рецепт", "создание", "obtain", "acquisition", "craft"],
  характеристики: ["инфобокс", "характеристики", "параметры", "stats", "infobox"],
};

function sectionNeedles(sectionQuery: string): string[] {
  const q = sectionQuery.trim().toLowerCase();
  if (!q) return [];
  const needles = new Set<string>([q]);
  const firstWord = q.split(/\s+/)[0];
  for (const key of [q, firstWord]) {
    const aliases = SECTION_ALIASES[key];
    if (aliases) {
      for (const a of aliases) needles.add(a);
    }
  }
  return [...needles];
}

/**
 * Extract heading section(s) matching `sectionQuery` (including subsections)
 * from already-cleaned markdown-style text (`## Heading`).
 */
export function extractSectionFromText(text: string, sectionQuery: string): string | null {
  if (!text.trim() || !sectionQuery.trim()) return null;
  const needles = sectionNeedles(sectionQuery);
  const lines = text.split(/\r?\n/);

  interface HeadingHit {
    start: number;
    end: number;
    level: number;
    title: string;
  }
  const hits: HeadingHit[] = [];
  for (let i = 0; i < lines.length; i++) {
    const hm = /^(#{1,6})\s+(.+)$/.exec(lines[i].trim());
    if (!hm) continue;
    const level = hm[1].length;
    const title = hm[2].trim();
    const low = title.toLowerCase();
    if (!needles.some((n) => low.includes(n))) continue;

    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      const nextHm = /^(#{1,6})\s+/.exec(lines[j].trim());
      if (nextHm && nextHm[1].length <= level) {
        end = j;
        break;
      }
    }
    hits.push({ start: i, end, level, title });
  }

  if (hits.length === 0) return null;
  const blocks = hits.map((h) => lines.slice(h.start, h.end).join("\n").trim()).filter(Boolean);
  return blocks.length > 0 ? blocks.join("\n\n") : null;
}

export function isMediaWikiHtml(html: string): boolean {
  return /class=["'][^"']*(?:mw-parser-output|mw-content-text|mediawiki|infobox)[^"']*["']|id=["']mw-content-text["']/i.test(
    html || "",
  );
}

/** Extract readable text from a MediaWiki page with clean infobox stats and recipe tables. */
function extractMediaWikiStructured(
  html: string,
  maxChars: number,
  sectionFilter?: string,
): string {
  let work = html;
  for (const tag of DROP_TAGS) {
    work = work.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi"), " ");
    work = work.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, "gi"), " ");
  }
  work = work.replace(/<head\b[^>]*>[\s\S]*?<\/head>/i, " ");

  // Strip MediaWiki chrome blocks by class/id so infoboxes and recipes stay crisp.
  const mwChromePatterns = [
    /<table[^>]+class=["'][^"']*navbox[^"']*["'][^>]*>[\s\S]*?<\/table>/gi,
    /<div[^>]+class=["'][^"']*(?:printfooter|catlinks|reflist|mw-references-wrap|mw-editsection|toc\b|vector-column|mw-jump-link|hatnote|ambox|side-box|thumbinner|gallerybox)[^"']*["'][^>]*>[\s\S]*?<\/div>/gi,
    /<span[^>]+class=["'][^"']*mw-editsection[^"']*["'][^>]*>[\s\S]*?<\/span>/gi,
    /\[править\s*\|\s*править\s*код\]/gi,
  ];
  for (const re of mwChromePatterns) {
    work = work.replace(re, " ");
  }

  // Extract infobox key-value rows cleanly before stripping HTML.
  const infoboxLines: string[] = [];
  const infoboxRe = /<table[^>]+class=["'][^"']*infobox[^"']*["'][^>]*>([\s\S]*?)<\/table>/gi;
  let firstInfoboxDone = false;
  work = work.replace(infoboxRe, (_full, inner: string) => {
    if (firstInfoboxDone) return " ";
    firstInfoboxDone = true;
    const rows = inner.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) ?? [];
    for (const row of rows) {
      const th = row.match(/<th\b[^>]*>([\s\S]*?)<\/th>/i);
      const td = row.match(/<td\b[^>]*>([\s\S]*?)<\/td>/i);
      const label = decodeEntities(stripTags(th?.[1] || "")).replace(/\s+/g, " ").trim();
      const val = decodeEntities(stripTags(td?.[1] || "")).replace(/\s+/g, " ").trim();
      if (label && val && label.length <= 60) {
        infoboxLines.push(`- ${label}: ${val.slice(0, 220)}`);
      }
    }
    return " ";
  });

  // Prefer `.mw-parser-output` / `#mw-content-text` when present.
  const contentMatch =
    /<div[^>]+class=["'][^"']*mw-parser-output[^"']*["'][^>]*>([\s\S]*?)<\/div>\s*(?:<\/div>|<div[^>]+class=["'][^"']*(?:printfooter|catlinks))/i.exec(
      work,
    ) ||
    /<div[^>]+id=["']mw-content-text["'][^>]*>([\s\S]*?)<\/div>\s*(?:<\/div>|<div[^>]+class=["'][^"']*(?:printfooter|catlinks))/i.exec(
      work,
    );
  let body = contentMatch?.[1] || work;

  // Turn tables (especially crafting/recipe tables) into clean structured rows.
  body = body.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_tbl, inner: string) => {
    const rows = inner.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) ?? [];
    const rendered: string[] = [];
    for (const row of rows) {
      const cells = [...row.matchAll(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)]
        .map((c) => decodeEntities(stripTags(c[1] || "")).replace(/\s+/g, " ").trim())
        .filter(Boolean);
      if (cells.length > 0) rendered.push(`| ${cells.join(" | ")} |`);
    }
    return rendered.length > 0 ? `\n${rendered.join("\n")}\n` : "\n";
  });

  body = body
    .replace(/<\/(p|div|section|article|h[1-6]|li|tr|blockquote|pre)>/gi, "\n\n")
    .replace(/<(br|hr)\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<h([1-6])\b[^>]*>/gi, (_, n: string) => `\n\n${"#".repeat(Math.min(3, +n))} `);

  let text = decodeEntities(stripTags(body));
  text = tidyText(text);

  if (infoboxLines.length > 0) {
    const infoboxBlock = `## Основные характеристики (Infobox)\n${infoboxLines.slice(0, 35).join("\n")}`;
    text = `${infoboxBlock}\n\n${text}`.trim();
  }

  if (sectionFilter?.trim()) {
    const matched = extractSectionFromText(text, sectionFilter);
    if (matched) {
      text = matched;
    }
  }

  if (maxChars > 0 && text.length > maxChars) {
    return `${text.slice(0, maxChars).trimEnd()}\n…[truncated]`;
  }
  return text;
}

/**
 * Prefer article/main content when present; fall back to the whole body.
 * Uses structured MediaWiki extraction on wiki pages and supports optional `section` filtering.
 */
export function extractPageText(html: string, maxChars = 6000, sectionFilter?: string): string {
  if (!html || !html.trim()) return "";

  if (isMediaWikiHtml(html)) {
    const mwText = extractMediaWikiStructured(html, maxChars, sectionFilter);
    if (mwText && mwText.replace(/\s/g, "").length >= 40) return mwText;
  }

  let work = html;

  // Drop whole high-noise elements first (nested-safe enough for typical pages).
  for (const tag of DROP_TAGS) {
    work = work.replace(
      new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi"),
      " ",
    );
    // Self-closing / unclosed leftovers
    work = work.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, "gi"), " ");
  }

  // Keep only <head> title; drop the rest of head.
  work = work.replace(/<head\b[^>]*>[\s\S]*?<\/head>/i, (head) => {
    const t = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    return t ? t[0] : " ";
  });

  // Prefer semantic content containers.
  const candidates = [
    /<article\b[^>]*>([\s\S]*?)<\/article>/i,
    /<main\b[^>]*>([\s\S]*?)<\/main>/i,
    /<div[^>]+role=["']?main["']?[^>]*>([\s\S]*?)<\/div>/i,
    /<body\b[^>]*>([\s\S]*?)<\/body>/i,
  ];
  let body = work;
  for (const re of candidates) {
    const m = work.match(re);
    if (m?.[1] && m[1].replace(/<[^>]+>/g, "").trim().length >= 80) {
      body = m[1];
      break;
    }
  }

  // Turn block tags into paragraph breaks before stripping.
  body = body
    .replace(/<\/(p|div|section|article|h[1-6]|li|tr|blockquote|pre)>/gi, "\n\n")
    .replace(/<(br|hr)\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<h([1-6])\b[^>]*>/gi, (_, n: string) => `\n\n${"#".repeat(Math.min(3, +n))} `);

  let text = decodeEntities(stripTags(body));
  text = tidyText(text);

  // Drop near-empty noise lines (cookie banners often leave short remnants).
  text = text
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (!t) return true;
      if (t.length < 2) return false;
      if (/^(accept|reject|agree|cookie|privacy|ok|got it|закрыть|принять|согласен)$/i.test(t)) {
        return false;
      }
      return true;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (sectionFilter?.trim()) {
    const matched = extractSectionFromText(text, sectionFilter);
    if (matched) text = matched;
  }

  if (maxChars > 0 && text.length > maxChars) {
    return `${text.slice(0, maxChars).trimEnd()}\n…[truncated]`;
  }
  return text;
}

function isBlockedIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 0 || a === 10 || a === 127) return true; // this-host, RFC1918, loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a >= 224) return true; // multicast / reserved / broadcast
  return false;
}

function isBlockedIpv6(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower === "::" || lower === "::1" || lower === "0:0:0:0:0:0:0:0" || lower === "0:0:0:0:0:0:0:1") {
    return true;
  }
  // IPv4-mapped IPv6 (::ffff:x.x.x.x or ::ffff:7f00:1)
  if (lower.includes("ffff:")) return true;
  // Link-local (fe80::/10), unique-local (fc00::/7), site-local (fec0::/10), multicast (ff00::/8)
  const firstHextet = lower.split(":")[0];
  if (/^fe[89ab]/.test(firstHextet)) return true;
  if (/^f[cd]/.test(firstHextet)) return true;
  if (firstHextet.startsWith("ff")) return true;
  return false;
}

function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".lan")
  ) {
    return true;
  }
  if (isBlockedIpv4(host)) return true;
  if (host.includes(":")) return isBlockedIpv6(host);
  // Single-label intranet hostnames (e.g. http://router/, http://nas/)
  if (!host.includes(".")) return true;
  return false;
}

/** Is this URL worth fetching as a readable public web page? */
export function isFetchablePageUrl(url: string): boolean {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.port && parsed.port !== "80" && parsed.port !== "443") return false;
  if (isBlockedHost(parsed.hostname)) return false;
  // Skip binaries and obvious non-HTML.
  if (/\.(pdf|zip|png|jpe?g|gif|webp|svg|mp[34]|docx?|xlsx?|pptx?)(\?|$)/i.test(url)) {
    return false;
  }
  return true;
}

/** Extracted page text plus response kind (html vs json). */
interface RawFetchOutcome {
  body: string;
  isJson: boolean;
  errorStatus?: number;
}

function looksLikeJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      JSON.parse(trimmed);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** Extract MediaWiki article metadata from URLs like `https://terraria.wiki.gg/ru/wiki/Foo`. */
export function parseMediaWikiArticleUrl(url: string): {
  origin: string;
  langPrefix: string;
  title: string;
} | null {
  try {
    const u = new URL(url);
    const m = /^(\/[a-z]{2}(?:-[a-z]+)?)?\/wiki\/([^#?]+)/i.exec(u.pathname);
    if (!m) return null;
    const rawTitle = decodeURIComponent(m[2] || "").replace(/_/g, " ").trim();
    if (!rawTitle) return null;
    return {
      origin: u.origin,
      langPrefix: m[1] ? `${m[1]}/` : "/",
      title: rawTitle,
    };
  } catch {
    return null;
  }
}

/** Look up close article titles on a MediaWiki when a /wiki/... URL returns HTTP 404. */
async function suggestMediaWikiPages(
  wiki: { origin: string; langPrefix: string; title: string },
  signal?: AbortSignal,
): Promise<string> {
  const apiUrl = `${wiki.origin}${wiki.langPrefix}api.php?action=query&list=search&srsearch=${encodeURIComponent(
    wiki.title,
  )}&srlimit=5&format=json&formatversion=2&utf8=1`;
  try {
    const resp = await withTimeout(
      requestUrl({
        url: apiUrl,
        method: "GET",
        headers: {
          "User-Agent": UA,
          Accept: "application/json",
        },
        throw: false,
      }),
      4_000,
      signal,
    );
    if (resp.status === 200 && resp.text) {
      const parsed = JSON.parse(resp.text) as {
        query?: { search?: Array<{ title?: string }> };
      };
      const hits = parsed.query?.search ?? [];
      if (hits.length > 0) {
        const base = `${wiki.origin}${wiki.langPrefix}wiki/`;
        const suggestions = hits
          .slice(0, 5)
          .map((h, i) => {
            const t = (h.title || "").trim();
            if (!t) return "";
            const slug = encodeURIComponent(t.replace(/ /g, "_"));
            return `${i + 1}. ${t} (${base}${slug})`;
          })
          .filter(Boolean);
        if (suggestions.length > 0) {
          return `HTTP 404 for "${wiki.title}". Closest wiki pages:\n${suggestions.join("\n")}`;
        }
      }
    }
  } catch {
    /* fallback to actionable hint below */
  }
  return `HTTP 404 for "${wiki.title}". Do not guess more slugs — query ${wiki.origin}${wiki.langPrefix}api.php?action=query&list=search&srsearch=${encodeURIComponent(
    wiki.title,
  )}&srlimit=5&format=json&formatversion=2&utf8=1 instead.`;
}

/** In-memory per-session cache for successful page fetches (avoids re-downloading identical URLs). */
const PAGE_CACHE_TTL_MS = 10 * 60_000;
const PAGE_CACHE_MAX_ENTRIES = 64;
const pageFetchCache = new Map<string, { expiresAt: number; result: PageFetchResult }>();

export function clearPageFetchCache(): void {
  pageFetchCache.clear();
}

function readCachedPage(target: string, maxChars: number): PageFetchResult | null {
  const hit = pageFetchCache.get(target);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    pageFetchCache.delete(target);
    return null;
  }
  // Refresh LRU order.
  pageFetchCache.delete(target);
  pageFetchCache.set(target, hit);
  const res = hit.result;
  if (res.text.length > maxChars) {
    const clipped = `${res.text.slice(0, maxChars).trimEnd()}\n…[truncated]`;
    return { ...res, text: clipped, chars: clipped.length };
  }
  return { ...res };
}

function writeCachedPage(target: string, result: PageFetchResult): void {
  if (!result.ok || !result.text) return;
  if (pageFetchCache.size >= PAGE_CACHE_MAX_ENTRIES) {
    const oldestKey = pageFetchCache.keys().next().value;
    if (oldestKey !== undefined) pageFetchCache.delete(oldestKey);
  }
  pageFetchCache.set(target, {
    expiresAt: Date.now() + PAGE_CACHE_TTL_MS,
    result: { ...result },
  });
}

/** Extract MediaWiki base `{ origin, langPrefix }` from URLs like `https://terraria.wiki.gg/ru` or `https://ru.wikipedia.org`. */
export function parseMediaWikiBaseUrl(raw: string): { origin: string; langPrefix: string } | null {
  const trimmed = (raw || "").trim();
  if (!trimmed) return null;
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const u = new URL(withProto);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    let path = u.pathname.replace(/\/+$/, "");
    path = path.replace(/\/wiki(?:\/.*)?$/i, "");
    path = path.replace(/\/api\.php$/i, "");
    const langPrefix = path ? `${path}/` : "/";
    return { origin: u.origin, langPrefix };
  } catch {
    return null;
  }
}

export interface MediaWikiResolvedTitle {
  queryTitle: string;
  found: boolean;
  canonicalTitle?: string;
  url?: string;
  suggestions?: Array<{ title: string; url: string }>;
}

/**
 * Resolve up to 30 page titles on a MediaWiki in a single batched API call
 * (handling redirects + normalization) and suggest close matches for missing titles.
 * Returns null if the wiki API cannot be reached or blocks api.php.
 */
export async function resolveMediaWikiTitles(
  wikiBase: string,
  titles: string[],
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<MediaWikiResolvedTitle[] | null> {
  const parsed = parseMediaWikiBaseUrl(wikiBase);
  const cleanTitles = [...new Set(titles.map((t) => t.trim()).filter(Boolean))].slice(0, 30);
  if (!parsed || cleanTitles.length === 0) return null;

  const timeoutMs = Math.max(2_000, Math.min(15_000, opts.timeoutMs ?? 8_000));
  const batchUrl = `${parsed.origin}${parsed.langPrefix}api.php?action=query&prop=info&inprop=url&redirects=1&format=json&formatversion=2&utf8=1&titles=${encodeURIComponent(
    cleanTitles.join("|"),
  )}`;

  try {
    const resp = await withTimeout(
      requestUrl({
        url: batchUrl,
        method: "GET",
        headers: { "User-Agent": UA, Accept: "application/json" },
        throw: false,
      }),
      timeoutMs,
      opts.signal,
    );
    if (resp.status !== 200 || !resp.text || !looksLikeJson(resp.text)) return null;
    const data = JSON.parse(resp.text) as {
      query?: {
        normalized?: Array<{ from: string; to: string }>;
        redirects?: Array<{ from: string; to: string }>;
        pages?: Array<{ title: string; fullurl?: string; missing?: boolean }>;
      };
    };
    const q = data.query;
    if (!q || !Array.isArray(q.pages)) return null;

    // Map lowercase intermediate names → final page title (handles normalization + multi-step redirects).
    const aliasToTarget = new Map<string, string>();
    for (const n of q.normalized ?? []) {
      if (n.from && n.to) aliasToTarget.set(n.from.toLowerCase(), n.to);
    }
    for (const r of q.redirects ?? []) {
      if (r.from && r.to) aliasToTarget.set(r.from.toLowerCase(), r.to);
    }
    const pageByTitle = new Map<string, { title: string; fullurl?: string; missing?: boolean }>();
    for (const p of q.pages) {
      if (p.title) pageByTitle.set(p.title.toLowerCase(), p);
    }
    const wikiBaseUrl = `${parsed.origin}${parsed.langPrefix}wiki/`;
    const resolveChain = (title: string): string => {
      let cur = title;
      for (let step = 0; step < 5; step++) {
        const next = aliasToTarget.get(cur.toLowerCase());
        if (!next || next.toLowerCase() === cur.toLowerCase()) break;
        cur = next;
      }
      return cur;
    };

    const results: MediaWikiResolvedTitle[] = [];
    const missingQueries: string[] = [];
    for (const qt of cleanTitles) {
      const finalTitle = resolveChain(qt);
      const page = pageByTitle.get(finalTitle.toLowerCase());
      if (page && !page.missing) {
        const url =
          page.fullurl ||
          `${wikiBaseUrl}${encodeURIComponent(page.title.replace(/ /g, "_"))}`;
        results.push({
          queryTitle: qt,
          found: true,
          canonicalTitle: page.title,
          url,
        });
      } else {
        results.push({ queryTitle: qt, found: false });
        missingQueries.push(qt);
      }
    }

    // Look up suggestions for up to 8 missing titles in parallel.
    if (missingQueries.length > 0 && !opts.signal?.aborted) {
      const suggestBase = { origin: parsed.origin, langPrefix: parsed.langPrefix };
      await Promise.all(
        missingQueries.slice(0, 8).map(async (mq) => {
          const apiUrl = `${suggestBase.origin}${suggestBase.langPrefix}api.php?action=query&list=search&srsearch=${encodeURIComponent(
            mq,
          )}&srlimit=3&format=json&formatversion=2&utf8=1`;
          try {
            const sResp = await withTimeout(
              requestUrl({
                url: apiUrl,
                method: "GET",
                headers: { "User-Agent": UA, Accept: "application/json" },
                throw: false,
              }),
              4_000,
              opts.signal,
            );
            if (sResp.status !== 200 || !sResp.text || !looksLikeJson(sResp.text)) return;
            const sData = JSON.parse(sResp.text) as {
              query?: { search?: Array<{ title?: string }> };
            };
            const hits = (sData.query?.search ?? [])
              .map((h) => (h.title || "").trim())
              .filter(Boolean)
              .slice(0, 3)
              .map((t) => ({
                title: t,
                url: `${wikiBaseUrl}${encodeURIComponent(t.replace(/ /g, "_"))}`,
              }));
            if (hits.length > 0) {
              const item = results.find((r) => r.queryTitle === mq);
              if (item) item.suggestions = hits;
            }
          } catch {
            /* ignore suggestion lookup failure */
          }
        }),
      );
    }

    return results;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Link extraction, SPA shell detection, JS-bundle API discovery & JSON reader
// ---------------------------------------------------------------------------

const NOISE_LINK_RE =
  /(?:^|\/)(?:privacy|terms|cookie|legal|login|log-in|signin|sign-in|signup|register|auth|share|sharer|intent)(?:[/?#.]|$)|mc\.yandex\.ru|facebook\.com\/(?:sharer|plugins)|twitter\.com\/intent|vk\.com\/share|t\.me\/share/i;

/** Extract registrable root domain (e.g. `jobs.friend.work` -> `friend.work`) for same-site checks. */
export function extractRootDomain(hostname: string): string {
  const clean = (hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!clean || !clean.includes(".")) return clean;
  const parts = clean.split(".");
  if (parts.length <= 2) return clean;
  const twoPartTlds = new Set(["co.uk", "com.au", "org.uk", "co.jp", "com.br", "co.nz", "com.tr"]);
  const lastTwo = parts.slice(-2).join(".");
  if (twoPartTlds.has(lastTwo) && parts.length >= 3) return parts.slice(-3).join(".");
  return lastTwo;
}

export function sameRootDomain(urlA: string, urlB: string): boolean {
  try {
    const hostA = new URL(urlA).hostname.toLowerCase();
    const hostB = new URL(urlB).hostname.toLowerCase();
    if (hostA === hostB) return true;
    const rootA = extractRootDomain(hostA);
    const rootB = extractRootDomain(hostB);
    return Boolean(rootA && rootA === rootB);
  } catch {
    return false;
  }
}

function tokenizeFilter(filter?: string): string[] {
  if (!filter) return [];
  return filter
    .toLowerCase()
    .split(/[\s,;|]+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter((w) => w.length >= 2);
}

function filterMatchScore(haystack: string, tokens: string[]): number {
  if (tokens.length === 0) return 1;
  const low = haystack.toLowerCase();
  let score = 0;
  for (const tok of tokens) {
    if (low.includes(tok)) score += 1;
  }
  return score;
}

/**
 * Extract meaningful hyperlinks from an HTML page, resolving relative URLs against `baseUrl`.
 * Filters out social/share/login noise and supports optional keyword filtering or same-domain scope.
 */
export function extractPageLinks(
  html: string,
  baseUrl: string,
  opts: { maxLinks?: number; sameOriginOnly?: boolean; filter?: string } = {},
): PageLink[] {
  if (!html || !html.trim() || !baseUrl) return [];
  const maxLinks = Math.max(1, Math.min(50, opts.maxLinks ?? 25));
  const filterTokens = tokenizeFilter(opts.filter);
  const seen = new Set<string>();
  const scored: Array<{ link: PageLink; score: number; sameSite: boolean; idx: number }> = [];
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  let idx = 0;

  while ((m = anchorRe.exec(html)) !== null) {
    const attrs = m[1] || "";
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const rawHref = decodeEntities((hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "").trim());
    if (!rawHref || rawHref.startsWith("#") || /^(?:javascript|mailto|tel|data):/i.test(rawHref)) {
      continue;
    }
    const text = decodeEntities(stripTags(m[2] || "")).replace(/\s+/g, " ").trim().slice(0, 120);
    if (!text || text.length < 2) continue;

    let resolved = "";
    try {
      const u = new URL(rawHref, baseUrl);
      u.hash = "";
      resolved = u.href;
    } catch {
      continue;
    }
    if (!isFetchablePageUrl(resolved)) continue;
    if (resolved.replace(/\/+$/, "") === baseUrl.replace(/\/+$/, "")) continue;
    if (NOISE_LINK_RE.test(resolved) && filterTokens.length === 0) continue;

    const sameSite = sameRootDomain(resolved, baseUrl);
    if (opts.sameOriginOnly && !sameSite) continue;

    const key = resolved.replace(/\/+$/, "").toLowerCase();
    if (seen.has(key)) continue;

    const score = filterTokens.length > 0 ? filterMatchScore(`${text} ${resolved}`, filterTokens) : 1;
    if (filterTokens.length > 0 && score === 0) continue;

    seen.add(key);
    scored.push({ link: { text, url: resolved }, score, sameSite, idx });
    idx += 1;
  }

  scored.sort((a, b) => b.score - a.score || Number(b.sameSite) - Number(a.sameSite) || a.idx - b.idx);
  return scored.slice(0, maxLinks).map((s) => s.link);
}

/** Strip HTML tags and decode entities inside JSON string values (e.g. rich-text job descriptions). */
function cleanJsonTextValue(raw: string): string {
  if (!/<[a-z][\s\S]*>/i.test(raw) && !/&(?:#\d+|#x[0-9a-f]+|[a-z]+);/i.test(raw)) {
    return raw.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").trim();
  }
  const withBreaks = raw
    .replace(/<\/(p|div|li|h[1-6]|tr|blockquote)>/gi, "\n")
    .replace(/<(br|hr)\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ");
  return tidyText(decodeEntities(stripTags(withBreaks)));
}

function hasHtmlMarkupInJson(rawJson: string): boolean {
  return /<(?:p|div|ul|ol|li|br|strong|b|span|a|h[1-6])\b/i.test(rawJson);
}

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

function extractPrimaryArray(obj: unknown): { key: string; items: Record<string, unknown>[] } | null {
  if (Array.isArray(obj)) {
    const objs = obj.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x)));
    return objs.length > 0 ? { key: "", items: objs } : null;
  }
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;
  for (const k of COLLECTION_KEYS) {
    const val = rec[k];
    if (Array.isArray(val)) {
      const objs = val.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x)));
      if (objs.length > 0) return { key: k, items: objs };
    }
  }
  return null;
}

function isJobLikeItem(item: Record<string, unknown>): boolean {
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

function scalarStr(v: unknown): string {
  if (typeof v === "string") return cleanJsonTextValue(v);
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
}

function resolveItemLink(rawLink: string, pageUrl: string, itemId?: string): string {
  const trimmed = (rawLink || "").trim();
  if (trimmed) {
    try {
      return new URL(trimmed, pageUrl).href;
    } catch {
      /* fall through */
    }
  }
  if (itemId) {
    try {
      const u = new URL(pageUrl);
      return `${u.origin}${u.pathname.replace(/\/+$/, "")}/${encodeURIComponent(itemId)}`;
    } catch {
      /* ignore */
    }
  }
  return "";
}

function formatJobItem(
  item: Record<string, unknown>,
  idx: number,
  pageUrl: string,
  detailMode: boolean,
): { text: string; link?: PageLink } {
  const title = scalarStr(item.title) || `Vacancy #${idx + 1}`;
  const salaryFrom = typeof item.salaryFrom === "number" ? item.salaryFrom : 0;
  const salaryTo = typeof item.salaryTo === "number" ? item.salaryTo : 0;
  const currency = scalarStr(item.currency) === "1" ? "BYN" : scalarStr(item.currency) === "2" ? "KZT" : "₽";
  let salaryPart = "";
  if (salaryFrom > 0 && salaryTo > 0 && salaryTo !== salaryFrom) {
    salaryPart = `${salaryFrom.toLocaleString("ru-RU")}–${salaryTo.toLocaleString("ru-RU")} ${currency}`;
  } else if (salaryFrom > 0) {
    salaryPart = `от ${salaryFrom.toLocaleString("ru-RU")} ${currency}`;
  } else if (salaryTo > 0) {
    salaryPart = `до ${salaryTo.toLocaleString("ru-RU")} ${currency}`;
  }

  const city = scalarStr(item.city);
  const wp = scalarStr(item.workplaceType);
  const wpRu =
    wp === "Remote" ? "удалённо" : wp === "Hybrid" ? "гибрид" : wp === "Office" ? "офис" : wp;
  const emp = scalarStr(item.employmentType);
  const empRu =
    emp === "Fulltime"
      ? "полная"
      : emp === "Halftime"
        ? "частичная"
        : emp === "Internship"
          ? "стажировка"
          : emp === "Project"
            ? "проектная"
            : emp;
  const pubDate = scalarStr(item.publishDateTime || item.dateCreated).slice(0, 10);
  const jobId = scalarStr(item.publishedJobId ?? item.id);
  const extUrl = scalarStr(item.externalPublicationUrl || item.url);
  const fullUrl = resolveItemLink(extUrl, pageUrl, jobId);

  const meta = [salaryPart, city || wpRu, city && wpRu ? wpRu : "", empRu, pubDate].filter(Boolean);
  const rawDesc = scalarStr(item.description);
  const lines: string[] = [];
  lines.push(`${idx + 1}. ${title}${meta.length ? ` (${meta.join(" · ")})` : ""}`);
  if (fullUrl) lines.push(`   URL: ${fullUrl}`);
  if (rawDesc) {
    if (detailMode) {
      lines.push(rawDesc.slice(0, 6000));
    } else {
      const compactDesc = rawDesc.replace(/\n+/g, " ").trim().slice(0, 260);
      if (compactDesc) lines.push(`   ${compactDesc}${rawDesc.length > 260 ? "…" : ""}`);
    }
  }
  return {
    text: lines.join("\n"),
    link: fullUrl ? { text: title.slice(0, 100), url: fullUrl } : undefined,
  };
}

/**
 * Convert JSON API responses into compact, readable text + extracted links.
 * Preserves exact `JSON.stringify(parsed)` for simple JSON payloads without HTML/arrays
 * (such as MediaWiki `action=query` responses).
 */
export function formatJsonForReading(
  rawJson: string,
  opts: { pageUrl: string; maxChars: number; section?: string; query?: string; targetItemId?: string } = {
    pageUrl: "",
    maxChars: 3000,
  },
): { text: string; title: string; links: PageLink[]; isErrorPayload?: boolean } {
  const trimmed = (rawJson || "").trim();
  if (!trimmed) return { text: "", title: "JSON response", links: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    const clipped =
      opts.maxChars > 0 && trimmed.length > opts.maxChars
        ? `${trimmed.slice(0, opts.maxChars).trimEnd()}\n…[truncated]`
        : trimmed;
    return { text: clipped, title: "JSON response", links: [] };
  }

  // Detect API error envelopes like {"message": "... not found"} without data arrays.
  const arrInfo = extractPrimaryArray(parsed);
  if (!arrInfo && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (
      keys.length <= 2 &&
      (typeof rec.message === "string" || typeof rec.error === "string") &&
      /not found|error|forbidden|unauthorized|invalid/i.test(String(rec.message ?? rec.error))
    ) {
      return {
        text: "",
        title: "JSON error",
        links: [],
        isErrorPayload: true,
      };
    }
  }

  const hasHtml = hasHtmlMarkupInJson(trimmed);
  if (!arrInfo && !hasHtml) {
    const compact = JSON.stringify(parsed);
    const clipped =
      opts.maxChars > 0 && compact.length > opts.maxChars
        ? `${compact.slice(0, opts.maxChars).trimEnd()}\n…[truncated]`
        : compact;
    return { text: clipped, title: "JSON response", links: [] };
  }

  const maxChars = Math.max(300, opts.maxChars || 3000);
  const filterStr = (opts.section || opts.query || "").trim();
  const filterTokens = tokenizeFilter(filterStr);

  // Extract optional company / page header metadata.
  const headerLines: string[] = [];
  let docTitle = "JSON response";
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    const comp = rec.company && typeof rec.company === "object" ? (rec.company as Record<string, unknown>) : null;
    if (comp) {
      const compName = scalarStr(comp.name);
      const compDesc = scalarStr(comp.description);
      if (compName) {
        docTitle = compName;
        headerLines.push(`# ${compName}`);
      }
      if (compDesc) headerLines.push(compDesc.slice(0, 600));
    } else {
      const topName = scalarStr(rec.name || rec.title);
      const topDesc = scalarStr(rec.description);
      if (topName) {
        docTitle = topName;
        headerLines.push(`# ${topName}`);
      }
      if (topDesc && topDesc !== topName) headerLines.push(topDesc.slice(0, 400));
    }
  }

  if (arrInfo) {
    const allItems = arrInfo.items;
    const jobMode = allItems.some(isJobLikeItem);

    // If a specific item ID was requested (e.g. /skillbox/135036), render that single item in full.
    if (opts.targetItemId) {
      const targetLower = opts.targetItemId.toLowerCase();
      const foundIdx = allItems.findIndex((it) => {
        const idStr = scalarStr(it.publishedJobId ?? it.id).toLowerCase();
        const urlStr = scalarStr(it.externalPublicationUrl ?? it.url).toLowerCase();
        return idStr === targetLower || urlStr.endsWith(`/${targetLower}`);
      });
      if (foundIdx >= 0) {
        const item = allItems[foundIdx];
        if (jobMode && isJobLikeItem(item)) {
          const rendered = formatJobItem(item, 0, opts.pageUrl || "", true);
          const itemTitle = scalarStr(item.title) || docTitle;
          return {
            text: [...headerLines, "", rendered.text].filter(Boolean).join("\n").trim().slice(0, maxChars),
            title: itemTitle,
            links: rendered.link ? [rendered.link] : [],
          };
        }
      }
    }

    // Apply optional filter across ALL items (crucial for large portals like 150+ vacancies).
    let selected = allItems;
    let matchedCount = allItems.length;
    let filterMissed = false;
    if (filterTokens.length > 0) {
      const scored = allItems
        .map((item, origIdx) => {
          const hay = [
            scalarStr(item.title || item.name),
            scalarStr(item.description || item.summary || item.snippet || item.content),
            scalarStr(item.city || item.location),
            scalarStr(item.workplaceType || item.employmentType),
          ].join(" ");
          return { item, origIdx, score: filterMatchScore(hay, filterTokens) };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || a.origIdx - b.origIdx);
      matchedCount = scored.length;
      if (scored.length > 0) {
        selected = scored.map((x) => x.item);
      } else {
        filterMissed = true;
      }
    }

    const outLines = [...headerLines];
    if (jobMode) {
      const remoteCount = allItems.filter((it) => scalarStr(it.workplaceType) === "Remote").length;
      const paidCount = allItems.filter(
        (it) => (typeof it.salaryFrom === "number" && it.salaryFrom > 0) || (typeof it.salaryTo === "number" && it.salaryTo > 0),
      ).length;
      const stats: string[] = [`Всего вакансий: ${allItems.length}`];
      if (filterTokens.length > 0 && !filterMissed) {
        stats.push(`совпало с «${filterStr}»: ${matchedCount}`);
      } else if (filterMissed) {
        stats.push(`по фильтру «${filterStr}» совпадений нет — показаны свежие`);
      }
      if (remoteCount > 0) stats.push(`удалённых: ${remoteCount}`);
      if (paidCount > 0) stats.push(`с указанной зарплатой: ${paidCount}`);
      outLines.push(stats.join(" · "), "");

      const links: PageLink[] = [];
      for (let i = 0; i < selected.length && links.length < 25; i++) {
        const item = selected[i];
        const title = scalarStr(item.title) || `Vacancy #${i + 1}`;
        const jobId = scalarStr(item.publishedJobId ?? item.id);
        const extUrl = scalarStr(item.externalPublicationUrl || item.url);
        const fullUrl = resolveItemLink(extUrl, opts.pageUrl || "", jobId);
        if (fullUrl) links.push({ text: title.slice(0, 100), url: fullUrl });
      }
      const detailMode = filterTokens.length > 0 && !filterMissed && selected.length <= 6;
      let shown = 0;
      for (let i = 0; i < selected.length; i++) {
        const { text } = formatJobItem(selected[i], i, opts.pageUrl || "", detailMode);
        const candidate = [...outLines, text].join("\n\n");
        if (candidate.length > maxChars && shown >= 3) break;
        outLines.push(text);
        shown += 1;
        if (shown >= 25) break;
      }
      if (shown < selected.length) {
        outLines.push(`\n…показано ${shown} из ${selected.length} (уточните запрос/фильтр, чтобы найти нужные).`);
      }
      const joined = outLines.join("\n").trim();
      return {
        text: joined.length > maxChars ? `${joined.slice(0, maxChars).trimEnd()}\n…[truncated]` : joined,
        title: docTitle,
        links,
      };
    }

    // Generic structured collection of objects (articles, items, posts, etc.).
    outLines.push(`Items: ${allItems.length}${filterTokens.length > 0 && !filterMissed ? ` (matched "${filterStr}": ${matchedCount})` : ""}`, "");
    const links: PageLink[] = [];
    for (let i = 0; i < selected.length && links.length < 25; i++) {
      const item = selected[i];
      const title = scalarStr(item.title || item.name || item.label || item.id) || `Item ${i + 1}`;
      const rawUrl = scalarStr(item.url || item.link || item.href || item.html_url);
      const resolvedUrl = rawUrl ? resolveItemLink(rawUrl, opts.pageUrl || "") : "";
      if (resolvedUrl) links.push({ text: title.slice(0, 100), url: resolvedUrl });
    }
    let shown = 0;
    for (let i = 0; i < selected.length; i++) {
      const item = selected[i];
      const title = scalarStr(item.title || item.name || item.label || item.id) || `Item ${i + 1}`;
      const rawUrl = scalarStr(item.url || item.link || item.href || item.html_url);
      const resolvedUrl = rawUrl ? resolveItemLink(rawUrl, opts.pageUrl || "") : "";
      const summary = scalarStr(item.description || item.summary || item.snippet || item.content || item.body);
      const date = scalarStr(item.date || item.published_at || item.created_at || item.publishDateTime).slice(0, 10);
      const blockLines = [`${i + 1}. ${title}${date ? ` (${date})` : ""}`];
      if (resolvedUrl) blockLines.push(`   URL: ${resolvedUrl}`);
      if (summary) blockLines.push(`   ${summary.replace(/\n+/g, " ").slice(0, 280)}`);
      const candidate = [...outLines, blockLines.join("\n")].join("\n\n");
      if (candidate.length > maxChars && shown >= 3) break;
      outLines.push(blockLines.join("\n"));
      shown += 1;
      if (shown >= 20) break;
    }
    const joined = outLines.join("\n").trim();
    return {
      text: joined.length > maxChars ? `${joined.slice(0, maxChars).trimEnd()}\n…[truncated]` : joined,
      title: docTitle,
      links,
    };
  }

  // Fallback: JSON object with embedded HTML strings — strip HTML tags cleanly and pretty-print.
  const cleaned = cleanJsonTextValue(JSON.stringify(parsed, null, 2));
  const clipped = cleaned.length > maxChars ? `${cleaned.slice(0, maxChars).trimEnd()}\n…[truncated]` : cleaned;
  return { text: clipped, title: docTitle, links: [] };
}

/** Extract embedded hydration JSON (`__NEXT_DATA__`, `application/ld+json`), meta descriptions & `<noscript>` from HTML. */
export function extractSpaEmbeddedData(html: string, maxChars = 4000): string {
  if (!html || !html.trim()) return "";
  const parts: string[] = [];

  // Meta description / OpenGraph info (often the only server-rendered copy on SPA shells).
  const metaRe = /<meta\b[^>]*>/gi;
  const metaSnippets: string[] = [];
  let mm: RegExpExecArray | null;
  while ((mm = metaRe.exec(html)) !== null) {
    const tag = mm[0];
    const keyMatch = /(?:name|property)\s*=\s*["']([^"']+)["']/i.exec(tag);
    const contentMatch = /content\s*=\s*["']([^"']*)["']/i.exec(tag);
    const key = (keyMatch?.[1] || "").toLowerCase();
    const val = decodeEntities((contentMatch?.[1] || "").trim());
    if (!val || val.length < 3) continue;
    if (key === "description" || key === "og:title" || key === "og:description") {
      metaSnippets.push(val);
    }
  }
  if (metaSnippets.length > 0) {
    parts.push([...new Set(metaSnippets)].join("\n"));
  }

  // <noscript> readable text
  const noscriptRe = /<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi;
  let nm: RegExpExecArray | null;
  while ((nm = noscriptRe.exec(html)) !== null) {
    const t = tidyText(decodeEntities(stripTags(nm[1] || "")));
    if (t.length >= 20) parts.push(t);
  }

  // Hydration JSON blocks: __NEXT_DATA__, application/ld+json, application/json
  const scriptJsonRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let sm: RegExpExecArray | null;
  let jsonBudget = Math.max(600, maxChars);
  while ((sm = scriptJsonRe.exec(html)) !== null) {
    const attrs = sm[1] || "";
    const body = (sm[2] || "").trim();
    if (!body || body.length < 10) continue;
    const isNextData = /id\s*=\s*["']__NEXT_DATA__["']/i.test(attrs);
    const isLdJson = /type\s*=\s*["']application\/ld\+json["']/i.test(attrs);
    const isAppJson = /type\s*=\s*["']application\/json["']/i.test(attrs);
    if (!isNextData && !isLdJson && !isAppJson) continue;
    const formatted = formatJsonForReading(body, { pageUrl: "", maxChars: Math.min(jsonBudget, 3500) });
    if (formatted.text && !formatted.isErrorPayload) {
      parts.push(formatted.text);
      jsonBudget -= formatted.text.length;
      if (jsonBudget <= 200) break;
    }
  }

  return tidyText(parts.join("\n\n")).slice(0, maxChars);
}

/** Detect HTML documents that are empty client-side JavaScript SPA shells. */
export function isSpaShellHtml(html: string, extractedText: string): boolean {
  if (!html || !html.trim()) return false;
  const title = extractPageTitle(html);
  const bodyWithoutTitle =
    title && extractedText.startsWith(title) ? extractedText.slice(title.length).trim() : extractedText.trim();
  const visibleLen = bodyWithoutTitle.replace(/\s/g, "").length;
  if (visibleLen >= 160) return false;

  const hasEmptyMount =
    /<div[^>]+id\s*=\s*["'](?:root|app|__next|__nuxt|main)["'][^>]*>\s*<\/div>/i.test(html) ||
    /<div[^>]+id\s*=\s*["'](?:root|app|__next|__nuxt)["'][^>]*>/i.test(html);
  const hasModuleBundle = /<script\b[^>]*type\s*=\s*["']module["'][^>]*src\s*=\s*["'][^"']+\.js/i.test(html);
  const hasNoscriptJs = /<noscript\b[^>]*>[\s\S]{0,400}(?:javascript|enable|включите|требуется)/i.test(html);
  const hasAppBundle = /<script\b[^>]*src\s*=\s*["'][^"']*(?:\/assets\/|\/static\/|\/js\/)[^"']*\.js/i.test(html);

  return hasEmptyMount || hasModuleBundle || hasNoscriptJs || (visibleLen < 80 && hasAppBundle);
}

const TRACKER_SCRIPT_RE =
  /mc\.yandex\.ru|googletagmanager|google-analytics|facebook\.net|connect\.facebook|twitter\.com|platform\.twitter|vk\.com\/js\/api|doubleclick\.net/i;

/** Extract up to 2 primary same-origin SPA entry JS bundle URLs from HTML. */
export function extractSpaScriptUrls(html: string, baseUrl: string): string[] {
  if (!html || !baseUrl) return [];
  const scriptRe = /<script\b([^>]*)>/gi;
  const modules: string[] = [];
  const regulars: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = scriptRe.exec(html)) !== null) {
    const attrs = m[1] || "";
    const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const rawSrc = (srcMatch?.[1] || "").trim();
    if (!rawSrc || !/\.js(?:\?|$)/i.test(rawSrc) || TRACKER_SCRIPT_RE.test(rawSrc)) continue;
    let resolved = "";
    try {
      resolved = new URL(rawSrc, baseUrl).href;
    } catch {
      continue;
    }
    if (!isFetchablePageUrl(resolved)) continue;
    if (!sameRootDomain(resolved, baseUrl)) continue;
    if (/\btype\s*=\s*["']module["']/i.test(attrs) || /\/assets\/(?:index|main|app)-/i.test(resolved)) {
      if (!modules.includes(resolved)) modules.push(resolved);
    } else if (!regulars.includes(resolved)) {
      regulars.push(resolved);
    }
  }
  return [...modules, ...regulars].slice(0, 2);
}

/** Extract non-locale path segments from a page URL (e.g. `/ru/skillbox/135036` -> `skillbox`, `135036`). */
export function extractPagePathSlugs(pageUrl: string): { primarySlug: string; subId?: string } {
  try {
    const u = new URL(pageUrl);
    const segs = u.pathname
      .split("/")
      .map((s) => {
        try {
          return decodeURIComponent(s).replace(/\.(?:html?|php|aspx?)$/i, "").trim();
        } catch {
          return s.trim();
        }
      })
      .filter(Boolean);
    let idx = 0;
    if (segs.length > 0 && /^(?:ru|en|de|fr|es|it|pl|tr|zh)$/i.test(segs[0])) {
      idx = 1;
    }
    const first = segs[idx] || "";
    const second = segs[idx + 1] || undefined;
    return { primarySlug: first, subId: second };
  } catch {
    return { primarySlug: "" };
  }
}

/**
 * Inspect a client-side SPA JS bundle (static regex scan — never executes JS)
 * to discover public JSON API endpoints used by the page, and substitute URL path slugs.
 */
export function discoverApiCandidatesFromJs(jsCode: string, pageUrl: string): string[] {
  if (!jsCode || !jsCode.trim()) return [];
  const { primarySlug } = extractPagePathSlugs(pageUrl);
  const cleanBase = new Map<string, Set<string>>(); // baseUrl -> discovered query param names

  const addCandidate = (rawUrl: string, paramName?: string) => {
    const trimmed = rawUrl.trim().replace(/["'`,;)}\]]+$/, "");
    if (!/^https?:\/\//i.test(trimmed)) return;
    if (/\.(?:js|mjs|cjs|css|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|map)(?:\?|$)/i.test(trimmed)) return;
    if (!isFetchablePageUrl(trimmed)) return;
    if (!cleanBase.has(trimmed)) cleanBase.set(trimmed, new Set<string>());
    if (paramName) cleanBase.get(trimmed)?.add(paramName);
  };

  // 1. Template URLs with `${...}` query params inside fetch(...) or strings:
  //    e.g. `https://api.friend.work/Publication/CareerPortal?token=${n}`
  const tplRe = /https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?\/[a-zA-Z0-9._/-]+\?([a-zA-Z0-9_-]+)=\$\{[^}]+\}/g;
  for (const m of jsCode.matchAll(tplRe)) {
    const full = m[0];
    const qIdx = full.indexOf("?");
    if (qIdx <= 0) continue;
    const base = full.slice(0, qIdx);
    const param = m[1];
    addCandidate(base, param);
  }

  // 2. Full absolute API URLs appearing in JS bundles.
  const absRe = /https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?\/[a-zA-Z0-9._/-]{2,120}/g;
  for (const m of jsCode.matchAll(absRe)) {
    const u = m[0];
    if (/(?:^https?:\/\/api\.|\/api\/|\/publication\/careerportal|\/public\/|\/v[12]\/)/i.test(u)) {
      addCandidate(u);
    }
  }

  // 3. Same-origin relative `/api/...` or `/Api/...` paths.
  try {
    const origin = new URL(pageUrl).origin;
    const relRe = /["'`](\/(?:api|Api)\/[a-zA-Z0-9._/-]{2,100})["'`]/g;
    for (const m of jsCode.matchAll(relRe)) {
      addCandidate(`${origin}${m[1]}`);
    }
  } catch {
    /* ignore invalid pageUrl */
  }

  // Prefer URLs matching root domain of pageUrl (e.g. api.friend.work for jobs.friend.work).
  const rankedBases = [...cleanBase.entries()].sort(([a], [b]) => {
    return Number(sameRootDomain(b, pageUrl)) - Number(sameRootDomain(a, pageUrl));
  });

  const probes: string[] = [];
  const pushProbe = (u: string) => {
    if (u && !probes.includes(u) && isFetchablePageUrl(u) && probes.length < 3) {
      probes.push(u);
    }
  };

  for (const [baseUrl, params] of rankedBases.slice(0, 3)) {
    if (primarySlug) {
      for (const p of params) {
        pushProbe(`${baseUrl}?${p}=${encodeURIComponent(primarySlug)}`);
      }
      if (params.size === 0) {
        pushProbe(`${baseUrl}?token=${encodeURIComponent(primarySlug)}`);
        if (probes.length < 3) pushProbe(`${baseUrl}?slug=${encodeURIComponent(primarySlug)}`);
      }
    } else if (params.size === 0) {
      pushProbe(baseUrl);
    }
  }

  return probes;
}

/** Try recovering readable content from a detected JS SPA shell via hydration data or JS-bundle API discovery. */
async function tryRecoverSpaContent(
  html: string,
  pageUrl: string,
  maxChars: number,
  section: string | undefined,
  query: string | undefined,
  signal: AbortSignal | undefined,
  onRawJson?: (rawJson: string, pageUrl: string) => void,
): Promise<{ text: string; title: string; links: PageLink[]; viaApi: boolean } | null> {
  const pageTitle = extractPageTitle(html);
  const embedded = extractSpaEmbeddedData(html, maxChars);
  const embeddedBody = embedded.startsWith(pageTitle) ? embedded.slice(pageTitle.length).trim() : embedded;

  // 1. If hydration JSON in the HTML already yielded rich content, use it.
  if (embeddedBody.replace(/\s/g, "").length >= 160) {
    const finalText =
      section?.trim() ? (extractSectionFromText(embeddedBody, section) ?? embeddedBody) : embeddedBody;
    return {
      text: finalText.slice(0, maxChars),
      title: pageTitle || "Web page",
      links: extractPageLinks(html, pageUrl, { maxLinks: 20, filter: query }),
      viaApi: false,
    };
  }

  // 2. Discover & probe JSON API endpoints referenced in the SPA's JS bundle(s).
  const scriptUrls = extractSpaScriptUrls(html, pageUrl);
  if (scriptUrls.length === 0) return null;
  const probeTimeout = 6_000;
  const { primarySlug, subId } = extractPagePathSlugs(pageUrl);

  for (const scriptUrl of scriptUrls) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    let jsBody = "";
    try {
      const jsResp = await withTimeout(
        requestUrl({
          url: scriptUrl,
          method: "GET",
          // Static assets (IIS / ASP.NET) can reject Accept: application/json with HTTP 406.
          headers: { "User-Agent": UA, Accept: "*/*" },
          throw: false,
        }),
        probeTimeout,
        signal,
      );
      if (jsResp.status !== 200 || !jsResp.text) continue;
      jsBody = jsResp.text.slice(0, 3_000_000);
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      continue;
    }

    const candidates = discoverApiCandidatesFromJs(jsBody, pageUrl);
    for (const apiUrl of candidates) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      try {
        const apiResp = await withTimeout(
          requestUrl({
            url: apiUrl,
            method: "GET",
            headers: {
              "User-Agent": UA,
              Accept: "application/json, */*;q=0.8",
              "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8",
            },
            throw: false,
          }),
          probeTimeout,
          signal,
        );
        if (apiResp.status !== 200 || !apiResp.text) continue;
        if (!looksLikeJson(apiResp.text)) continue;
        const formatted = formatJsonForReading(apiResp.text, {
          pageUrl,
          maxChars,
          section,
          query,
          targetItemId: subId,
        });
        if (formatted.isErrorPayload || !formatted.text || formatted.text.replace(/\s/g, "").length < 20) {
          continue;
        }
        const resolvedTitle =
          formatted.title && formatted.title !== "JSON response" ? formatted.title : pageTitle || "Web page";
        onRawJson?.(apiResp.text, pageUrl);
        return {
          text: formatted.text,
          title: resolvedTitle,
          links: formatted.links,
          viaApi: true,
        };
      } catch (e) {
        if ((e as Error)?.name === "AbortError") throw e;
        continue;
      }
    }

    // Special case: if primarySlug is empty (e.g. bare portal root) and a param-based API exists, probe it once without slug.
    if (!primarySlug && candidates.length === 0) {
      const genericBase = discoverApiCandidatesFromJs(jsBody, new URL(pageUrl).origin + "/probe");
      const rootCandidate = genericBase
        .map((u) => u.split("?")[0])
        .find((u) => u && isFetchablePageUrl(u));
      if (rootCandidate && rootCandidate !== pageUrl) {
        try {
          const apiResp = await withTimeout(
            requestUrl({
              url: rootCandidate,
              method: "GET",
              headers: { "User-Agent": UA, Accept: "application/json, */*;q=0.8" },
              throw: false,
            }),
            probeTimeout,
            signal,
          );
          if (apiResp.status === 200 && apiResp.text && looksLikeJson(apiResp.text)) {
            const formatted = formatJsonForReading(apiResp.text, { pageUrl, maxChars, section, query });
            if (!formatted.isErrorPayload && formatted.text && formatted.text.replace(/\s/g, "").length >= 20) {
              onRawJson?.(apiResp.text, pageUrl);
              return {
                text: formatted.text,
                title:
                  formatted.title && formatted.title !== "JSON response"
                    ? formatted.title
                    : pageTitle || "Web page",
                links: formatted.links,
                viaApi: true,
              };
            }
          }
        } catch (e) {
          if ((e as Error)?.name === "AbortError") throw e;
        }
      }
    }
  }

  // 3. If we at least extracted useful meta description + noscript, return it rather than empty.
  if (embeddedBody.replace(/\s/g, "").length >= 40) {
    return {
      text: embeddedBody.slice(0, maxChars),
      title: pageTitle || "Web page",
      links: extractPageLinks(html, pageUrl, { maxLinks: 20, filter: query }),
      viaApi: false,
    };
  }

  return null;
}

/**
 * GET a URL and return cleaned main text (or compact JSON for JSON/API responses).
 * Uses Obsidian's `requestUrl` (CORS-safe); falls back to `window.fetch` only
 * outside Obsidian's `app://obsidian.md` origin where CORS makes it guaranteed to fail.
 * Successful fetches are cached in memory for 10 minutes within the session.
 * Every network call is capped by `timeoutMs` so a dead host cannot stall chat.
 */
export async function fetchPageText(
  url: string,
  opts: {
    maxChars?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
    bypassCache?: boolean;
    section?: string;
    query?: string;
    maxLinks?: number;
    sameOriginOnly?: boolean;
    /** Optional callback receiving the complete untruncated JSON body (direct or SPA-discovered API). */
    onRawJson?: (rawJson: string, pageUrl: string) => void;
  } = {},
): Promise<PageFetchResult> {
  const maxChars = Math.max(200, Math.min(20000, opts.maxChars ?? 3000));
  const timeoutMs = Math.max(1_000, Math.min(30_000, opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS));
  const target = (url || "").trim();
  const section = (opts.section || "").trim();
  const query = (opts.query || "").trim();
  const maxLinks = Math.max(0, Math.min(50, opts.maxLinks ?? 20));
  const cacheParts = [target];
  if (section) cacheParts.push(`sec=${section.toLowerCase()}`);
  if (query) cacheParts.push(`q=${query.toLowerCase()}`);
  if (opts.sameOriginOnly) cacheParts.push("same=1");
  const cacheKey = cacheParts.join("::");
  if (!isFetchablePageUrl(target)) {
    return { ok: false, url: target, text: "", chars: 0, error: "Unsupported or empty URL" };
  }
  if (!opts.bypassCache) {
    const cached = readCachedPage(cacheKey, maxChars);
    if (cached) return cached;
  }
  const fetchMaxChars = Math.max(maxChars, 8000);

  let outcome: RawFetchOutcome = { body: "", isJson: false };
  let primaryError = "";
  try {
    if (opts.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const isAssetJs = /\.(?:js|mjs)(?:\?|$)/i.test(target);
    const resp = await withTimeout(
      requestUrl({
        url: target,
        method: "GET",
        headers: {
          "User-Agent": UA,
          Accept: isAssetJs
            ? "*/*"
            : "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
          "Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8",
        },
        throw: false,
      }),
      timeoutMs,
      opts.signal,
    );
    if (resp.status !== 200) {
      const err = new Error(formatHttpStatusError(resp.status, resp.text)) as Error & {
        httpStatus?: number;
      };
      err.httpStatus = resp.status;
      throw err;
    }
    const ct = (
      typeof resp.headers?.["content-type"] === "string"
        ? resp.headers["content-type"]
        : typeof resp.headers?.["Content-Type"] === "string"
          ? resp.headers["Content-Type"]
          : ""
    ).toLowerCase();
    const body = resp.text || "";
    const isJson =
      ct.includes("application/json") ||
      /[?&]format=json\b/i.test(target) ||
      looksLikeJson(body);
    outcome = { body, isJson };
  } catch (e) {
    if ((e as Error)?.name === "AbortError") throw e;
    primaryError = errorMessage(e) || "Fetch failed";
    const errStatus = (e as { httpStatus?: number })?.httpStatus;

    if (errStatus === 404) {
      const wiki = parseMediaWikiArticleUrl(target);
      if (wiki) {
        const hint = await suggestMediaWikiPages(wiki, opts.signal);
        return { ok: false, url: target, text: "", chars: 0, error: hint };
      }
    }

    // Inside Obsidian (`app://obsidian.md`), window.fetch to external sites is always
    // blocked by CORS and spams the DevTools console — surface the real requestUrl error.
    if (isObsidianOrigin()) {
      return { ok: false, url: target, text: "", chars: 0, error: primaryError };
    }

    try {
      if (opts.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (typeof window === "undefined" || typeof window.fetch !== "function") throw e;
      const resp = await withTimeout(
        window.fetch(target, {
          method: "GET",
          headers: {
            Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
          },
          signal: opts.signal,
        }),
        timeoutMs,
        opts.signal,
      );
      if (!resp.ok) {
        let errBody = "";
        try {
          errBody = (await resp.text()).slice(0, 2000);
        } catch {
          /* ignore */
        }
        throw new Error(formatHttpStatusError(resp.status, errBody));
      }
      const ct = (resp.headers?.get("content-type") ?? "").toLowerCase();
      const body = await withTimeout(resp.text(), timeoutMs, opts.signal);
      const isJson =
        ct.includes("application/json") ||
        /[?&]format=json\b/i.test(target) ||
        looksLikeJson(body);
      outcome = { body, isJson };
    } catch (e2) {
      if ((e2 as Error)?.name === "AbortError") throw e2;
      const fallbackMsg = e2 instanceof Error ? e2.message : String(e2);
      const isGenericCors =
        !fallbackMsg ||
        /^failed to fetch$/i.test(fallbackMsg.trim()) ||
        /^load failed$/i.test(fallbackMsg.trim());
      return {
        ok: false,
        url: target,
        text: "",
        chars: 0,
        error: isGenericCors ? primaryError : fallbackMsg,
      };
    }
  }

  if (outcome.isJson) {
    const formatted = formatJsonForReading(outcome.body, {
      pageUrl: target,
      maxChars: fetchMaxChars,
      section: section || undefined,
      query: query || undefined,
    });
    if (formatted.isErrorPayload || !formatted.text) {
      return { ok: false, url: target, text: "", chars: 0, error: "Empty or error JSON response" };
    }
    opts.onRawJson?.(outcome.body, target);
    const fullClipped =
      fetchMaxChars > 0 && formatted.text.length > fetchMaxChars
        ? `${formatted.text.slice(0, fetchMaxChars).trimEnd()}\n…[truncated]`
        : formatted.text;
    const outTitle = formatted.title || "JSON response";
    const outLinks = formatted.links.length > 0 ? formatted.links.slice(0, Math.max(maxLinks, 20)) : undefined;
    writeCachedPage(cacheKey, {
      ok: true,
      url: target,
      title: outTitle,
      text: fullClipped,
      chars: fullClipped.length,
      links: outLinks,
    });
    const clipped =
      maxChars > 0 && formatted.text.length > maxChars
        ? `${formatted.text.slice(0, maxChars).trimEnd()}\n…[truncated]`
        : formatted.text;
    return {
      ok: true,
      url: target,
      title: outTitle,
      text: clipped,
      chars: clipped.length,
      links: outLinks,
    };
  }

  const title = extractPageTitle(outcome.body);
  const rawLinks =
    maxLinks > 0
      ? extractPageLinks(outcome.body, target, {
          maxLinks,
          sameOriginOnly: opts.sameOriginOnly,
          filter: query || undefined,
        })
      : [];
  const fullText = extractPageText(outcome.body, fetchMaxChars, section || undefined);
  const isSpa = isSpaShellHtml(outcome.body, fullText);
  const visibleWithoutTitle =
    title && fullText.startsWith(title) ? fullText.slice(title.length).trim() : fullText.trim();
  const needsSpaRecovery = isSpa || !fullText || visibleWithoutTitle.replace(/\s/g, "").length < 120;

  if (needsSpaRecovery) {
    const recovered = await tryRecoverSpaContent(
      outcome.body,
      target,
      fetchMaxChars,
      section || undefined,
      query || undefined,
      opts.signal,
      opts.onRawJson,
    );
    if (recovered && recovered.text && recovered.text.replace(/\s/g, "").length >= 20) {
      const links =
        recovered.links.length > 0
          ? recovered.links.slice(0, Math.max(maxLinks, 20))
          : rawLinks.length > 0
            ? rawLinks
            : undefined;
      const clipped =
        recovered.text.length > maxChars
          ? `${recovered.text.slice(0, maxChars).trimEnd()}\n…[truncated]`
          : recovered.text;
      writeCachedPage(cacheKey, {
        ok: true,
        url: target,
        title: recovered.title,
        text: recovered.text,
        chars: recovered.text.length,
        links,
        viaApi: recovered.viaApi,
      });
      return {
        ok: true,
        url: target,
        title: recovered.title,
        text: clipped,
        chars: clipped.length,
        links,
        viaApi: recovered.viaApi,
      };
    }

    if (isSpa || !fullText || fullText.replace(/\s/g, "").length < 20) {
      const scripts = extractSpaScriptUrls(outcome.body, target);
      const hintParts = [
        isSpa
          ? `JavaScript SPA page "${title || target}" returned empty HTML without server-rendered text`
          : "Page has little or no readable text",
      ];
      if (scripts.length > 0) {
        hintParts.push(`JS bundle: ${scripts.join(", ")}`);
      }
      return {
        ok: false,
        url: target,
        title,
        text: "",
        chars: 0,
        links: rawLinks.length > 0 ? rawLinks : undefined,
        error: hintParts.join(". "),
      };
    }
  }

  const links = rawLinks.length > 0 ? rawLinks : undefined;
  writeCachedPage(cacheKey, { ok: true, url: target, title, text: fullText, chars: fullText.length, links });
  const text =
    fullText.length > maxChars
      ? `${fullText.slice(0, maxChars).trimEnd()}\n…[truncated]`
      : fullText;
  return { ok: true, url: target, title, text, chars: text.length, links };
}

export interface FollowedLinkPage {
  url: string;
  title?: string;
  anchorText?: string;
  ok: boolean;
  text: string;
  chars: number;
  error?: string;
  links?: PageLink[];
}

export interface FollowLinksResult {
  ok: boolean;
  startUrl: string;
  startTitle?: string;
  startText: string;
  discoveredLinks: PageLink[];
  followedPages: FollowedLinkPage[];
  error?: string;
}

/**
 * Read a starting page, extract its links, optionally filter/rank them by keyword `match`,
 * and follow up to `maxLinks` in parallel to read their contents.
 */
export async function followPageLinks(
  startUrl: string,
  opts: {
    match?: string;
    maxLinks?: number;
    maxCharsPerPage?: number;
    sameDomainOnly?: boolean;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): Promise<FollowLinksResult> {
  const target = (startUrl || "").trim();
  if (!isFetchablePageUrl(target)) {
    return {
      ok: false,
      startUrl: target,
      startText: "",
      discoveredLinks: [],
      followedPages: [],
      error: "Unsupported or empty URL",
    };
  }

  const maxLinks = Math.max(1, Math.min(8, opts.maxLinks ?? 4));
  const maxCharsPerPage = Math.max(300, Math.min(3500, opts.maxCharsPerPage ?? 1500));
  const timeoutMs = Math.max(2_000, Math.min(20_000, opts.timeoutMs ?? 10_000));
  const matchQuery = (opts.match || "").trim();
  const matchTokens = tokenizeFilter(matchQuery);

  const startPage = await fetchPageText(target, {
    maxChars: 2600,
    maxLinks: 30,
    query: matchQuery || undefined,
    sameOriginOnly: opts.sameDomainOnly,
    signal: opts.signal,
    timeoutMs,
  });

  if (!startPage.ok) {
    return {
      ok: false,
      startUrl: target,
      startTitle: startPage.title,
      startText: "",
      discoveredLinks: startPage.links ?? [],
      followedPages: [],
      error: startPage.error || "Could not fetch starting page",
    };
  }

  const rawLinks = startPage.links ?? [];
  const scoredLinks = rawLinks
    .map((link, idx) => {
      if (opts.sameDomainOnly && !sameRootDomain(link.url, target)) {
        return { link, score: -1, idx };
      }
      const anchorScore = filterMatchScore(`${link.text} ${link.url}`, matchTokens);
      // Also look up surrounding text in startPage.text around this URL or anchor text
      // so generic anchor labels (e.g. "Подробнее" or numeric IDs) still match nearby context.
      let contextScore = 0;
      if (matchTokens.length > 0 && startPage.text) {
        const needle = link.url.split("/").pop() || link.text;
        const pos = needle ? startPage.text.toLowerCase().indexOf(needle.toLowerCase()) : -1;
        if (pos >= 0) {
          const windowText = startPage.text.slice(Math.max(0, pos - 260), pos + 260);
          contextScore = filterMatchScore(windowText, matchTokens);
        }
      }
      const totalScore = matchTokens.length === 0 ? 1 : anchorScore * 2 + contextScore;
      return { link, score: totalScore, idx };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx);

  const toFollow = scoredLinks.slice(0, maxLinks).map((x) => x.link);
  const settled = await Promise.all(
    toFollow.map(async (link): Promise<FollowedLinkPage> => {
      try {
        const page = await withTimeout(
          fetchPageText(link.url, {
            maxChars: maxCharsPerPage,
            maxLinks: 10,
            signal: opts.signal,
            timeoutMs,
          }),
          timeoutMs + 1_500,
          opts.signal,
        );
        return {
          url: link.url,
          title: page.title || link.text,
          anchorText: link.text,
          ok: page.ok,
          text: page.text,
          chars: page.chars,
          error: page.error,
          links: page.links,
        };
      } catch (e) {
        if ((e as Error)?.name === "AbortError") throw e;
        return {
          url: link.url,
          title: link.text,
          anchorText: link.text,
          ok: false,
          text: "",
          chars: 0,
          error: errorMessage(e),
        };
      }
    }),
  );

  return {
    ok: true,
    startUrl: target,
    startTitle: startPage.title,
    startText: startPage.text,
    discoveredLinks: rawLinks,
    followedPages: settled,
  };
}

/** Page excerpts ready to paste into the chat prompt. */
export interface FetchedPageExcerpt {
  url: string;
  title?: string;
  text: string;
}

/**
 * Fetch the top N result pages (parallel, abort-aware).
 * Failures are skipped — the caller still has search snippets.
 */
export async function fetchTopPages(
  urls: string[],
  opts: {
    maxPages?: number;
    maxChars?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
    budgetMs?: number;
  } = {},
): Promise<FetchedPageExcerpt[]> {
  const maxPages = Math.max(1, Math.min(5, opts.maxPages ?? 2));
  const maxChars = opts.maxChars ?? 2500;
  const timeoutMs = Math.max(1_000, Math.min(30_000, opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS));
  const budgetMs = Math.max(1_000, Math.min(30_000, opts.budgetMs ?? PRE_FETCH_BUDGET_MS));
  const targets = urls.filter(isFetchablePageUrl).slice(0, maxPages);
  if (targets.length === 0) return [];

  const settled = await withTimeout(
    Promise.all(
      targets.map(async (u) => {
        try {
          return await fetchPageText(u, {
            maxChars,
            signal: opts.signal,
            timeoutMs,
          });
        } catch {
          return null;
        }
      }),
    ),
    Math.min(budgetMs, timeoutMs * targets.length + 2_000),
    opts.signal,
  ).catch(() => [] as Array<PageFetchResult | null>);

  const out: FetchedPageExcerpt[] = [];
  for (const r of settled) {
    if (r?.ok && r.text) {
      out.push({ url: r.url, title: r.title, text: r.text });
    }
  }
  return out;
}
