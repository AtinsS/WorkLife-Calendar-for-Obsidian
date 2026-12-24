/**
 * Shared "AI is working" indicator — dual-ring accent spinner.
 * Model name is a quiet caption (like .ai-status) placed ABOVE the answer
 * field — never inside it and never beside the loader.
 */
export function showTypingDots(host: HTMLElement): HTMLElement {
  host.empty();
  const wrap = host.createDiv({
    cls: "ai-typing-loader",
    attr: { "aria-hidden": "true" },
  });
  return wrap;
}

/** Format elapsed duration compactly (`3s` / `12s` / `1m 05s`). */
export function formatElapsedSeconds(seconds: number, shortUnit = "с"): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}${shortUnit}`;
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}:${String(rem).padStart(2, "0")}`;
}

export interface AgentProgressOptions {
  /** Human-readable current action phrase (e.g. "Читает заметку…"). */
  statusText?: string;
  /** Optional step counter badge (e.g. "шаг 2"). */
  stepText?: string;
  /** Optional elapsed time label (e.g. "4с"). */
  elapsedText?: string;
}

/**
 * Compact thin progress bar + live status phrase shown inside `.ai-ask-thinking-answer`
 * (and at the start of a streaming assistant bubble) before answer text begins.
 */
export function showAgentProgress(
  host: HTMLElement,
  opts: AgentProgressOptions = {},
): HTMLElement {
  let wrap = host.querySelector(".ai-answer-progress") as HTMLElement | null;
  if (!wrap) {
    // Only clear standalone legacy loaders if present; preserve sibling children when attached directly.
    const legacy = host.querySelector(".ai-typing-loader");
    if (legacy) legacy.remove();
    wrap = host.createDiv({
      cls: "ai-answer-progress",
      attr: { role: "status", "aria-live": "polite" },
    });
    const track = wrap.createDiv({ cls: "ai-answer-progress-track" });
    track.createDiv({ cls: "ai-answer-progress-bar" });
    const meta = wrap.createDiv({ cls: "ai-answer-progress-meta" });
    meta.createSpan({ cls: "ai-answer-progress-dot", attr: { "aria-hidden": "true" } });
    meta.createSpan({ cls: "ai-answer-progress-text", text: opts.statusText || "" });
    meta.createSpan({ cls: "ai-answer-progress-step mcp-hidden", text: "" });
    meta.createSpan({ cls: "ai-answer-progress-time mcp-hidden", text: "" });
  }
  updateAgentProgress(host, opts);
  return wrap;
}

/** Update phrase / step / timer inside an existing `.ai-answer-progress` element. */
export function updateAgentProgress(host: HTMLElement | null, opts: AgentProgressOptions): void {
  if (!host) return;
  const wrap = host.querySelector(".ai-answer-progress") as HTMLElement | null;
  if (!wrap) return;
  if (opts.statusText !== undefined) {
    const textEl = wrap.querySelector(".ai-answer-progress-text");
    if (textEl && textEl.textContent !== opts.statusText) {
      textEl.textContent = opts.statusText;
    }
  }
  if (opts.stepText !== undefined) {
    const stepEl = wrap.querySelector(".ai-answer-progress-step") as HTMLElement | null;
    if (stepEl) {
      if (opts.stepText) {
        stepEl.textContent = opts.stepText;
        stepEl.removeClass("mcp-hidden");
      } else {
        stepEl.textContent = "";
        stepEl.addClass("mcp-hidden");
      }
    }
  }
  if (opts.elapsedText !== undefined) {
    const timeEl = wrap.querySelector(".ai-answer-progress-time") as HTMLElement | null;
    if (timeEl) {
      if (opts.elapsedText) {
        timeEl.textContent = opts.elapsedText;
        timeEl.removeClass("mcp-hidden");
      } else {
        timeEl.textContent = "";
        timeEl.addClass("mcp-hidden");
      }
    }
  }
}

/** Remove the progress bar cleanly once real answer text starts streaming or turn ends. */
export function removeAgentProgress(host: HTMLElement | null): void {
  if (!host) return;
  host.querySelector(".ai-answer-progress")?.remove();
}

/** Alias kept for call sites that prefer the semantic name. */
export const showTypingCrow = showTypingDots;

/**
 * Quiet «model» caption in .ai-status style.
 * Render it in a slot ABOVE the answer field, not inside the field.
 */
export function showModelCaption(host: HTMLElement, model?: string): HTMLElement {
  host.empty();
  const label = (model || "").trim();
  const el = host.createDiv({ cls: "ai-model-caption" });
  if (label) {
    el.createSpan({ text: label, cls: "ai-model-caption-name" });
  }
  return el;
}

/**
 * Centered loading spinner inside a large output field.
 * `captionHost` (optional) gets the model label ABOVE the field.
 * NOT used in the chat.
 */
export function mountTypingBlock(
  fieldHost: HTMLElement,
  model?: string,
  captionHost?: HTMLElement | null,
): HTMLElement {
  if (captionHost) {
    showModelCaption(captionHost, model);
  }
  fieldHost.empty();
  const box = fieldHost.createDiv({ cls: "ai-typing-center" });
  showTypingDots(box.createDiv({ cls: "ai-typing-center-spinner" }));
  return box;
}
