/**
 * Lightweight markdown renderer for AI output inside CustomModal dialogs.
 * Extracted from AIScheduleModal so finance / expense modals share the same look.
 */
import { type App, normalizePath, TFile } from "obsidian";
import { bindExternalLinks, openExternalUrl } from "./openExternalUrl";

const boundLinkRoots = new WeakSet<HTMLElement>();

/** Parse inline markdown (bold/italic/code/link/strike) into a container. */
export function renderInline(host: HTMLElement, text: string): void {
  const re =
    /(`[^`]+`)|(\*\*[^*]+\*\*|__[^_]+__)|(\*[^*]+\*|_[^_]+_)|(~~[^~]+~~)|(\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  const pushText = (s: string) => {
    if (!s) return;
    // Autolink bare http(s) URLs so they also open in Web Viewer.
    const urlRe = /(https?:\/\/[^\s<>"')\]]+)/g;
    let ul = 0;
    let um: RegExpExecArray | null;
    while ((um = urlRe.exec(s)) !== null) {
      if (um.index > ul) host.append(document.createTextNode(s.slice(ul, um.index)));
      const href = um[1];
      const a = host.createEl("a", {
        text: href,
        cls: "ai-sch-out-link",
        href,
      });
      a.setAttribute("rel", "noopener noreferrer");
      a.addEventListener("click", (e) => {
        e.preventDefault();
        openExternalUrl(window.app, href);
      });
      ul = um.index + href.length;
    }
    if (ul < s.length) host.append(document.createTextNode(s.slice(ul)));
  };
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) pushText(text.slice(last, m.index));
    const tok = m[0];
    if (m[1]) {
      host.createEl("code", { text: tok.slice(1, -1), cls: "ai-sch-out-code" });
    } else if (m[2]) {
      host.createEl("strong", {
        text: tok.replace(/^\*\*|^__|\*\*$|__$/g, ""),
        cls: "ai-sch-out-strong",
      });
    } else if (m[3]) {
      host.createEl("em", {
        text: tok.slice(1, -1),
        cls: "ai-sch-out-em",
      });
    } else if (m[4]) {
      host.createEl("s", {
        text: tok.slice(2, -2),
        cls: "ai-sch-out-strike",
      });
    } else if (m[5]) {
      const linkM = /\[([^\]]+)\]\(([^)]+)\)/.exec(tok);
      if (linkM) {
        const href = linkM[2];
        const a = host.createEl("a", {
          text: linkM[1],
          cls: "ai-sch-out-link",
          href,
        });
        a.setAttribute("rel", "noopener noreferrer");
        if (/^https?:\/\//i.test(href)) {
          a.addEventListener("click", (e) => {
            e.preventDefault();
            openExternalUrl(window.app, href);
          });
        }
      }
    }
    last = m.index + tok.length;
  }
  pushText(text.slice(last));
}

/** Render markdown-ish text as a readable document (not an input). */
export function renderMarkdown(el: HTMLElement, md: string): void {
  el.empty();
  if (!md.trim()) return;
  // Any leftover raw <a> or delegated clicks also go to Web Viewer (bind once per container).
  if (!boundLinkRoots.has(el)) {
    boundLinkRoots.add(el);
    bindExternalLinks(window.app, el);
  }

  const lines = md.split(/\r?\n/);
  let listEl: HTMLElement | null = null;

  const closeList = () => {
    listEl = null;
  };

  const isTableRow = (s: string) =>
    /^\s*\|.*\|\s*$/.test(s) || (s.includes("|") && s.trim().startsWith("|"));
  const isTableSep = (s: string) =>
    /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(s) && s.includes("-");

  const splitRow = (s: string): string[] =>
    s
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim());

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    const line = raw.trimEnd();

    // Fenced code block ``` ... ```
    if (/^\s*```/.test(line)) {
      closeList();
      i++;
      const buf: string[] = [];
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      i++; // skip closing fence
      const pre = el.createEl("pre", { cls: "ai-sch-out-pre" });
      pre.createEl("code", { text: buf.join("\n"), cls: "ai-sch-out-codeblock" });
      continue;
    }

    // Table
    if (
      isTableRow(line) &&
      i + 1 < lines.length &&
      isTableSep(lines[i + 1]) &&
      isTableRow(lines[i + 1])
    ) {
      closeList();
      const wrap = el.createDiv({ cls: "ai-sch-out-table-wrap" });
      const table = wrap.createEl("table", { cls: "ai-sch-out-table" });
      const thead = table.createEl("thead");
      const headTr = thead.createEl("tr");
      for (const cell of splitRow(line)) {
        const th = headTr.createEl("th", { cls: "ai-sch-out-th" });
        renderInline(th, cell);
      }
      const tbody = table.createEl("tbody");
      i += 2;
      while (i < lines.length && isTableRow(lines[i]) && lines[i].trim()) {
        const tr = tbody.createEl("tr", { cls: "ai-sch-out-tr" });
        for (const cell of splitRow(lines[i])) {
          const td = tr.createEl("td", { cls: "ai-sch-out-td" });
          renderInline(td, cell);
        }
        i++;
      }
      continue;
    }

    if (!line.trim()) {
      closeList();
      el.createDiv({ cls: "ai-sch-out-spacer" });
      i++;
      continue;
    }

    if (/^#{1,6}\s+/.test(line)) {
      closeList();
      const level = Math.min(6, line.match(/^#+/)?.[0].length || 1);
      const text = line.replace(/^#{1,6}\s+/, "");
      const tag = (["h1", "h2", "h3", "h4", "h5", "h6"] as const)[level - 1];
      const h = el.createEl(tag, { cls: `ai-sch-out-h ai-sch-out-h${level}` });
      renderInline(h, text);
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      closeList();
      const quote = el.createEl("blockquote", { cls: "ai-sch-out-quote" });
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        const qLine = lines[i].replace(/^\s*>\s?/, "");
        const p = quote.createEl("p", { cls: "ai-sch-out-p" });
        renderInline(p, qLine);
        i++;
      }
      continue;
    }

    // Task list item  - [ ] / - [x]
    const taskM = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (taskM) {
      closeList();
      const wrap = el.createDiv({ cls: "ai-sch-out-task" });
      const box = wrap.createDiv({
        cls: `ai-sch-out-check${taskM[1].toLowerCase() === "x" ? " is-done" : ""}`,
      });
      if (taskM[1].toLowerCase() === "x")
        box.createSpan({ text: "✓", cls: "ai-sch-out-check-mark" });
      const label = wrap.createDiv({ cls: "ai-sch-out-task-label" });
      renderInline(label, taskM[2]);
      if (label.querySelector(".ai-sch-out-strike")) label.addClass("is-done");
      i++;
      continue;
    }

    // Bullet / numbered list
    if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line);
      const text = line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "");
      if (!listEl) {
        listEl = ordered
          ? el.createEl("ol", { cls: "ai-sch-out-list ai-sch-out-list--ol" })
          : el.createEl("ul", { cls: "ai-sch-out-list" });
      }
      const li = listEl.createEl("li", { cls: "ai-sch-out-li" });
      renderInline(li, text);
      i++;
      continue;
    }

    if (/^\s*---+\s*$/.test(line) || /^\s*\*\*\*\s*$/.test(line)) {
      closeList();
      el.createDiv({ cls: "ai-sch-out-rule" });
      i++;
      continue;
    }

    closeList();
    const p = el.createEl("p", { cls: "ai-sch-out-p" });
    renderInline(p, line.trim());
    i++;
  }
}

/** Count non-overlapping occurrences of `needle` on a line outside closed inline code spans. */
function countOutsideInlineCode(line: string, needle: string): { count: number; lastIdx: number } {
  let count = 0;
  let lastIdx = -1;
  let i = 0;
  let inCode = false;
  while (i < line.length) {
    if (line[i] === "`") {
      inCode = !inCode;
      i++;
      continue;
    }
    if (!inCode && line.startsWith(needle, i)) {
      count++;
      lastIdx = i;
      i += needle.length;
      continue;
    }
    i++;
  }
  return { count, lastIdx };
}

/** Remove a trailing unclosed inline delimiter that has no visible content yet (e.g. `text **`). */
function stripDanglingTrailingDelimiter(line: string): string {
  let out = line;
  // Dangling bare fence/ticks on an otherwise empty trailing line (` `, ``, ```).
  if (/^\s*`{1,3}\s*$/.test(out)) return "";
  // Bare unfinished heading, list, or quote marker on the trailing line.
  if (/^\s*#{1,6}\s*$/.test(out)) return "";
  if (/^\s*(?:[-*+]|\d+\.)\s*$/.test(out)) return "";
  if (/^\s*>\s*$/.test(out)) return "";
  // Trailing `**`, `__`, or `~~` with nothing after them yet.
  out = out.replace(/(^|[^\\])(\*\*|__|~~)\s*$/, "$1").trimEnd();
  // Bare unfinished markdown link `[label](http...` without closing `)` yet → keep only `label`.
  out = out.replace(/\[([^\]]+)\]\([^)]*$/, "$1");
  return out;
}

/**
 * Normalize an in-progress streamed Markdown buffer so raw syntax tokens
 * (`**`, `` ` ``, `[text](https://...`, bare `##` / `-`) never flash as literal text
 * while the model is still emitting the rest of the token.
 */
export function stabilizeStreamingMarkdown(md: string): string {
  if (!md) return "";
  const lines = md.split(/\r?\n/);

  // Detect an unclosed fenced code block (``` ... without a closing ``` yet).
  let inFence = false;
  let openFenceIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*```/.test(lines[i])) {
      inFence = !inFence;
      openFenceIdx = inFence ? i : -1;
    }
  }
  if (inFence && openFenceIdx >= 0) {
    const prefix = lines.slice(0, openFenceIdx);
    const tail = lines.slice(openFenceIdx);
    // Stabilize the text before the code fence, leave code body verbatim.
    if (prefix.length === 0) return tail.join("\n");
    const stabilizedPrefix = stabilizeStreamingMarkdown(prefix.join("\n"));
    return stabilizedPrefix ? `${stabilizedPrefix}\n${tail.join("\n")}` : tail.join("\n");
  }

  const lastIdx = lines.length - 1;
  let lastLine = lines[lastIdx];

  // 1. Strip incomplete trailing markers that would flash raw syntax.
  lastLine = stripDanglingTrailingDelimiter(lastLine);

  // 2. If lastLine is now empty and there was a previous line (and original last line wasn't blank),
  // keep the preceding text clean without an orphan blank placeholder.
  if (!lastLine.trim() && lastIdx > 0 && lines[lastIdx].trim().length > 0) {
    lines[lastIdx] = "";
    return lines.slice(0, lastIdx).join("\n");
  }

  if (lastLine.trim()) {
    // 3. Auto-close an unclosed inline code span `` `code `` on the last line.
    const tickCount = (lastLine.match(/(?<!\\)`/g) ?? []).length;
    if (tickCount % 2 === 1) {
      const lastTick = lastLine.lastIndexOf("`");
      if (lastTick >= 0 && lastLine.slice(lastTick + 1).trim().length > 0) {
        lastLine = `${lastLine}\``;
      } else if (lastTick >= 0 && lastTick === lastLine.length - 1) {
        // Bare trailing single backtick — hide until content follows.
        lastLine = lastLine.slice(0, lastTick).trimEnd();
      }
    }

    // 4. Auto-close unclosed `**bold**` and `~~strike~~` outside inline code spans.
    const boldInfo = countOutsideInlineCode(lastLine, "**");
    if (boldInfo.count % 2 === 1 && boldInfo.lastIdx >= 0) {
      let boldTail = lastLine.slice(boldInfo.lastIdx + 2);
      // Strip a half-typed closing `**` (e.g. `**слово*` arrives one `*` before the second).
      if (/(?<!\*)\*$/.test(boldTail)) {
        lastLine = lastLine.slice(0, -1);
        boldTail = boldTail.slice(0, -1);
      }
      if (boldTail.trim().length > 0) {
        lastLine = `${lastLine}**`;
      }
    }
    const strikeInfo = countOutsideInlineCode(lastLine, "~~");
    if (strikeInfo.count % 2 === 1 && strikeInfo.lastIdx >= 0) {
      if (lastLine.slice(strikeInfo.lastIdx + 2).trim().length > 0) {
        lastLine = `${lastLine}~~`;
      }
    }

    // 5. Auto-close unclosed single `*italic*` (not a bullet item `* `, not `**`) on the last line.
    if (!/^\s*[-*+]\s+/.test(lastLine)) {
      const singleStarInfo = countOutsideInlineCode(lastLine.replace(/\*\*/g, ""), "*");
      if (singleStarInfo.count % 2 === 1) {
        const m = /(?:^|[\s([{"«])\*(?!\s)([^*]+)$/.exec(lastLine);
        if (m && m[1].trim().length > 0) {
          lastLine = `${lastLine}*`;
        }
      }
    }

    // 6. Auto-close bounded unclosed `_italic_` (never matches snake_case like `create_task`).
    const mUnder = /(?:^|[\s([{"«])_(?!\s)([^_]+)$/.exec(lastLine);
    if (mUnder && mUnder[1].trim().length > 0) {
      lastLine = `${lastLine}_`;
    }
  }

  lines[lastIdx] = lastLine;
  return lines.join("\n");
}

/**
 * Render live-streaming Markdown into `el` with a blinking inline caret at the
 * current typing tip, so the user never sees raw Markdown tokens while streaming.
 */
export function renderStreamingMarkdown(el: HTMLElement, md: string): void {
  renderMarkdown(el, stabilizeStreamingMarkdown(md));
  const caret = el.createSpan({ cls: "ai-stream-caret", attr: { "aria-hidden": "true" } });
  const candidates = el.querySelectorAll("p, li, h1, h2, h3, h4, h5, h6, .ai-sch-out-task-label");
  const lastLeaf = candidates.length > 0 ? candidates[candidates.length - 1] : null;
  const lastBlock = el.lastElementChild;
  if (lastLeaf && lastBlock && (lastLeaf === lastBlock || lastBlock.contains(lastLeaf))) {
    lastLeaf.appendChild(caret);
  }
}

/**
 * Append markdown to a note (creates the file if missing).
 * Returns the vault path of the note.
 */
export async function appendMarkdownToNote(
  app: App,
  path: string,
  body: string,
): Promise<string> {
  const full = normalizePath(path);
  const existing = app.vault.getAbstractFileByPath(full);
  if (existing instanceof TFile) {
    const prev = await app.vault.read(existing);
    const sep = prev ? "\n\n" : "";
    await app.vault.modify(existing, `${prev}${sep}${body}\n`);
  } else if (existing) {
    // non-md collision — pick a unique name
    const dot = full.lastIndexOf(".");
    const base = dot > 0 ? full.slice(0, dot) : full;
    const ext = dot > 0 ? full.slice(dot) : ".md";
    let n = 2;
    let candidate = `${base} ${n}${ext}`;
    while (app.vault.getAbstractFileByPath(candidate)) {
      n += 1;
      candidate = `${base} ${n}${ext}`;
    }
    await app.vault.create(candidate, `${body}\n`);
    return candidate;
  } else {
    await app.vault.create(full, `${body}\n`);
  }
  return full;
}

/** Build a dated note path like `Прогноз бюджета 2026-02-14.md`. */
export function datedNotePath(title: string, date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const safe = title.replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, " ").trim();
  return `${safe} ${y}-${m}-${d}.md`;
}
