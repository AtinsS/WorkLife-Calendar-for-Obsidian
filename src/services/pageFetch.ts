import { requestUrl } from "obsidian";
import { errorMessage } from "../utils/sanitize";

/**
 * Fetch a web page and reduce it to readable main text.
 * Keyless, no DOMParser dependency — string cleanup is enough for the
 * chat tools and pre-fetch context.
 */

export interface PageFetchResult {
  ok: boolean;
  url: string;
  title?: string;
  text: string;
  error?: string;
  /** Characters kept after extraction + truncation. */
  chars: number;
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** requestUrl has no built-in timeout — hang forever on slow hosts. */
const DEFAULT_FETCH_TIMEOUT_MS = 8_000;
const PRE_FETCH_BUDGET_MS = 12_000;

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
    .replace(/&/g, "&")
    .replace(/</g, "<")
    .replace(/>/g, ">")
    .replace(/"/g, '"')
    .replace(/'/g, "'")
    .replace(/'/g, "'");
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

/**
 * Prefer article/main content when present; fall back to the whole body.
 * Blocks that look like chrome (menus, cookie banners) are dropped heuristically.
 */
export function extractPageText(html: string, maxChars = 6000): string {
  if (!html || !html.trim()) return "";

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

/**
 * GET a URL and return cleaned main text.
 * requestUrl first (CORS-safe inside Obsidian); window.fetch only as fallback.
 * Every network call is capped by `timeoutMs` so a dead host cannot stall chat.
 */
export async function fetchPageText(
  url: string,
  opts: { maxChars?: number; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<PageFetchResult> {
  const maxChars = Math.max(200, Math.min(20000, opts.maxChars ?? 6000));
  const timeoutMs = Math.max(1_000, Math.min(30_000, opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS));
  const target = (url || "").trim();
  if (!isFetchablePageUrl(target)) {
    return { ok: false, url: target, text: "", chars: 0, error: "Unsupported or empty URL" };
  }

  let html = "";
  try {
    if (opts.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const resp = await withTimeout(
      requestUrl({
        url: target,
        method: "GET",
        headers: {
          "User-Agent": UA,
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "en-US,en;q=0.9,ru;q=0.8",
        },
        throw: false,
      }),
      timeoutMs,
      opts.signal,
    );
    if (resp.status !== 200) throw new Error(`HTTP ${resp.status}`);
    html = resp.text || "";
  } catch (e) {
    if ((e as Error)?.name === "AbortError") throw e;
    try {
      if (opts.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (typeof window.fetch !== "function") throw e;
      const resp = await withTimeout(
        window.fetch(target, {
          method: "GET",
          headers: {
            "User-Agent": UA,
            Accept: "text/html,application/xhtml+xml",
          },
          signal: opts.signal,
        }),
        timeoutMs,
        opts.signal,
      );
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      html = await withTimeout(resp.text(), timeoutMs, opts.signal);
    } catch (e2) {
      if ((e2 as Error)?.name === "AbortError") throw e2;
      const msg = e2 instanceof Error ? e2.message : String(e2);
      return { ok: false, url: target, text: "", chars: 0, error: msg || "Fetch failed" };
    }
  }

  const title = extractPageTitle(html);
  const text = extractPageText(html, maxChars);
  if (!text || text.replace(/\s/g, "").length < 40) {
    return {
      ok: false,
      url: target,
      title,
      text: "",
      chars: 0,
      error: "Page has little or no readable text",
    };
  }
  return { ok: true, url: target, title, text, chars: text.length };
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
