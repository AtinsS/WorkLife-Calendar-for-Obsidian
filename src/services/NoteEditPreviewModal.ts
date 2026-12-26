import type { App } from "obsidian";
import { tRaw } from "../i18n";
import { CustomModal, guardTyping } from "../ui/CustomModal";
import { renderMarkdown } from "../ui/markdown";
import type { PendingNoteEdit } from "./aiChatTools";
import {
  computeLineDiff,
  computeLineDiffStats,
  formatDiffBadge,
  verifyMarkdownNoteIntegrity,
} from "./noteEditVerify";

export type NotePreviewTab = "diff" | "preview" | "edit";

export interface NoteEditPreviewModalOptions {
  edits: ReadonlyArray<PendingNoteEdit>;
  initialIndex?: number;
  /** Called when the user clicks Apply with the selected (possibly edited) notes. */
  onApply: (editsToApply: PendingNoteEdit[]) => void | Promise<void>;
  /** Called when the user explicitly clicks Cancel in the dialog footer. */
  onCancel: () => void;
}

interface DraftEditState {
  original: PendingNoteEdit;
  content: string;
  included: boolean;
  dirty: boolean;
  added: number;
  removed: number;
  warnings: string[];
}

const MAX_RENDERED_DIFF_ROWS = 1500;

function actionLabel(action: PendingNoteEdit["action"]): string {
  if (action === "created") return tRaw("ai.askQa.planActionCreated");
  if (action === "appended") return tRaw("ai.askQa.planActionAppended");
  return tRaw("ai.askQa.planActionEdited");
}

function basenameOf(path: string): string {
  return path.replace(/\.md$/i, "").split("/").pop() || path;
}

function countContentLines(text: string): number {
  if (!text) return 0;
  return text.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

/**
 * Modal preview window shown before applying AI-proposed note creations/edits:
 * supports line-by-line diff, rendered Markdown preview, inline text editing,
 * integrity warnings, multi-note selection, and Apply / Cancel actions.
 */
export class NoteEditPreviewModal extends CustomModal {
  private opts: NoteEditPreviewModalOptions;
  private drafts: DraftEditState[];
  private activeIndex: number;
  private activeTab: NotePreviewTab;
  private applying = false;

  private headerTitleEl: HTMLElement | null = null;
  private selectorEl: HTMLElement | null = null;
  private metaEl: HTMLElement | null = null;
  private warningEl: HTMLElement | null = null;
  private tabsEl: HTMLElement | null = null;
  private bodyEl: HTMLElement | null = null;
  private footerSummaryEl: HTMLElement | null = null;
  private applyBtn: HTMLButtonElement | null = null;
  private cancelBtn: HTMLButtonElement | null = null;

  constructor(app: App, opts: NoteEditPreviewModalOptions) {
    super(app);
    this.opts = opts;
    this.drafts = opts.edits.map((edit) => ({
      original: { ...edit },
      content: edit.nextContent,
      included: true,
      dirty: false,
      added: edit.added,
      removed: edit.removed,
      warnings: [...edit.warnings],
    }));
    const maxIdx = Math.max(0, this.drafts.length - 1);
    this.activeIndex = Math.max(0, Math.min(opts.initialIndex ?? 0, maxIdx));
    this.activeTab = this.defaultTabForDraft(this.drafts[this.activeIndex]);
  }

  private defaultTabForDraft(draft: DraftEditState | undefined): NotePreviewTab {
    if (!draft) return "preview";
    return draft.original.action === "created" ? "preview" : "diff";
  }

  onOpen(): void {
    this.containerEl.addClass("ai-note-preview-modal");
    this.contentEl.addClass("ai-note-preview");

    const head = this.contentEl.createDiv({ cls: "ai-note-preview-head" });
    this.headerTitleEl = head.createEl("h3", {
      cls: "ai-note-preview-title",
      text:
        this.drafts.length > 1
          ? `📋 ${tRaw("ai.askQa.planPreviewTitleMulti", { count: String(this.drafts.length) })}`
          : `📋 ${tRaw("ai.askQa.planPreviewTitle")}`,
    });

    this.selectorEl = this.contentEl.createDiv({ cls: "ai-note-preview-selector" });
    this.metaEl = this.contentEl.createDiv({ cls: "ai-note-preview-meta" });
    this.warningEl = this.contentEl.createDiv({ cls: "ai-note-preview-warnings mcp-hidden" });
    this.tabsEl = this.contentEl.createDiv({ cls: "ai-note-preview-tabs" });
    this.bodyEl = this.contentEl.createDiv({ cls: "ai-note-preview-body" });

    const foot = this.contentEl.createDiv({ cls: "ai-note-preview-foot" });
    this.footerSummaryEl = foot.createDiv({ cls: "ai-note-preview-summary" });
    const actions = foot.createDiv({ cls: "ai-note-preview-actions" });

    this.cancelBtn = actions.createEl("button", {
      cls: "ai-sch-btn ai-sch-btn-ghost ai-note-preview-cancel",
      text: `✕ ${tRaw("ai.askQa.planCancel")}`,
      attr: { type: "button" },
    });
    this.cancelBtn.addEventListener("click", () => {
      if (this.applying) return;
      this.close();
      this.opts.onCancel();
    });

    this.applyBtn = actions.createEl("button", {
      cls: "ai-sch-btn ai-sch-btn-primary ai-note-preview-apply",
      text: `✓ ${tRaw("ai.askQa.planApply")}`,
      attr: { type: "button" },
    });
    this.applyBtn.addEventListener("click", () => {
      void this.handleApply();
    });

    this.renderSelector();
    this.renderHeaderAndTabs();
    this.renderActiveBody();
    this.renderFooter();
  }

  onClose(): void {
    this.headerTitleEl = null;
    this.selectorEl = null;
    this.metaEl = null;
    this.warningEl = null;
    this.tabsEl = null;
    this.bodyEl = null;
    this.footerSummaryEl = null;
    this.applyBtn = null;
    this.cancelBtn = null;
  }

  private currentDraft(): DraftEditState | undefined {
    return this.drafts[this.activeIndex];
  }

  private recomputeDraft(draft: DraftEditState): void {
    const prev = draft.original.prevContent ?? "";
    draft.dirty = draft.content !== draft.original.nextContent;
    const stats = computeLineDiffStats(prev, draft.content);
    draft.added = stats.added;
    draft.removed = stats.removed;
    const integrity = verifyMarkdownNoteIntegrity(draft.content, draft.original.prevContent);
    draft.warnings = integrity.warnings;
  }

  private renderSelector(): void {
    const host = this.selectorEl;
    if (!host) return;
    host.empty();
    if (this.drafts.length <= 1) {
      host.addClass("mcp-hidden");
      return;
    }
    host.removeClass("mcp-hidden");

    this.drafts.forEach((draft, idx) => {
      const isActive = idx === this.activeIndex;
      const pill = host.createDiv({
        cls: `ai-note-preview-pill${isActive ? " is-active" : ""}${draft.included ? "" : " is-excluded"}`,
      });
      const check = pill.createEl("input", {
        cls: "ai-note-preview-check",
        attr: { type: "checkbox" },
      });
      check.checked = draft.included;
      check.disabled = this.applying;
      check.addEventListener("click", (e) => {
        e.stopPropagation();
      });
      check.addEventListener("change", () => {
        draft.included = check.checked;
        this.renderSelector();
        this.renderFooter();
      });

      const label = pill.createSpan({
        cls: "ai-note-preview-pill-label",
        text: basenameOf(draft.original.path),
      });
      const badge = formatDiffBadge(draft);
      if (badge) {
        pill.createSpan({ cls: "ai-ask-note-edit-diff", text: badge });
      }
      if (draft.dirty) {
        pill.createSpan({ cls: "ai-note-preview-dirty-dot", text: "•" });
      }
      label.addEventListener("click", () => this.selectNote(idx));
      pill.addEventListener("click", (e) => {
        if (e.target !== check) this.selectNote(idx);
      });
    });
  }

  private selectNote(idx: number): void {
    if (idx === this.activeIndex || idx < 0 || idx >= this.drafts.length) return;
    this.activeIndex = idx;
    this.activeTab = this.defaultTabForDraft(this.drafts[idx]);
    this.renderSelector();
    this.renderHeaderAndTabs();
    this.renderActiveBody();
    this.renderFooter();
  }

  private renderHeaderAndTabs(): void {
    const draft = this.currentDraft();
    if (!draft) return;

    if (this.headerTitleEl) {
      this.headerTitleEl.textContent =
        this.drafts.length > 1
          ? `📋 ${tRaw("ai.askQa.planPreviewTitleMulti", { count: String(this.drafts.length) })}`
          : `📋 ${tRaw("ai.askQa.planPreviewTitle")}`;
    }

    this.renderMeta();
    this.renderWarnings();

    if (this.tabsEl) {
      this.tabsEl.empty();
      const tabs: Array<{ id: NotePreviewTab; label: string }> = [
        { id: "diff", label: tRaw("ai.askQa.planTabDiff") },
        { id: "preview", label: tRaw("ai.askQa.planTabPreview") },
        { id: "edit", label: tRaw("ai.askQa.planTabEdit") },
      ];
      for (const tab of tabs) {
        const btn = this.tabsEl.createEl("button", {
          cls: `ai-note-preview-tab${this.activeTab === tab.id ? " is-active" : ""}`,
          text: tab.label,
          attr: { type: "button", "data-tab": tab.id },
        });
        btn.addEventListener("click", () => {
          if (this.activeTab === tab.id) return;
          this.activeTab = tab.id;
          this.renderHeaderAndTabs();
          this.renderActiveBody();
        });
      }
    }
  }

  private renderMeta(): void {
    const draft = this.currentDraft();
    if (!draft || !this.metaEl) return;
    this.metaEl.empty();
    const left = this.metaEl.createDiv({ cls: "ai-note-preview-meta-left" });
    left.createSpan({ cls: "ai-note-preview-path", text: draft.original.path });
    left.createSpan({
      cls: `ai-note-preview-action is-${draft.original.action}`,
      text: actionLabel(draft.original.action),
    });
    const diffBadge = formatDiffBadge(draft);
    if (diffBadge) {
      left.createSpan({ cls: "ai-ask-note-edit-diff", text: diffBadge });
    }
    if (draft.dirty) {
      left.createSpan({
        cls: "ai-note-preview-dirty-badge",
        text: tRaw("ai.askQa.planEditedManually"),
      });
    }

    const right = this.metaEl.createDiv({ cls: "ai-note-preview-meta-right" });
    right.createSpan({
      cls: "ai-note-preview-lines",
      text: `${countContentLines(draft.content)}`,
    });
    if (draft.dirty) {
      const resetBtn = right.createEl("button", {
        cls: "ai-sch-btn ai-sch-btn-ghost ai-note-preview-reset",
        text: `↺ ${tRaw("ai.askQa.planResetEdits")}`,
        attr: { type: "button" },
      });
      resetBtn.addEventListener("click", () => {
        draft.content = draft.original.nextContent;
        this.recomputeDraft(draft);
        this.renderSelector();
        this.renderHeaderAndTabs();
        this.renderActiveBody();
        this.renderFooter();
      });
    }
  }

  private renderWarnings(): void {
    const draft = this.currentDraft();
    if (!draft || !this.warningEl) return;
    this.warningEl.empty();
    if (draft.warnings.length > 0) {
      this.warningEl.removeClass("mcp-hidden");
      this.warningEl.createDiv({
        cls: "ai-note-preview-warn-box",
        text: `⚠ ${tRaw("ai.askQa.integrityWarn")}: ${draft.warnings.join("; ")}`,
      });
    } else {
      this.warningEl.addClass("mcp-hidden");
    }
  }

  private renderActiveBody(): void {
    const host = this.bodyEl;
    const draft = this.currentDraft();
    if (!host || !draft) return;
    host.empty();
    host.removeClass("is-edit");

    if (this.activeTab === "diff") {
      this.renderDiffPane(host, draft);
      return;
    }
    if (this.activeTab === "preview") {
      this.renderMarkdownPane(host, draft);
      return;
    }
    this.renderEditPane(host, draft);
  }

  private renderDiffPane(host: HTMLElement, draft: DraftEditState): void {
    const prev = draft.original.prevContent ?? "";
    const diffLines = computeLineDiff(prev, draft.content, { contextLines: 3 });
    if (diffLines.length === 0) {
      host.createDiv({
        cls: "ai-note-preview-empty",
        text: tRaw("ai.askQa.planNoChanges"),
      });
      return;
    }

    const list = host.createDiv({ cls: "ai-note-diff" });
    const limited = diffLines.slice(0, MAX_RENDERED_DIFF_ROWS);
    for (const line of limited) {
      if (line.kind === "hunk") {
        list.createDiv({
          cls: "ai-note-diff-hunk",
          text: `⋯ ${tRaw("ai.askQa.planHunkHidden", { count: String(line.skipped ?? 0) })}`,
        });
        continue;
      }
      const row = list.createDiv({ cls: `ai-note-diff-row is-${line.kind}` });
      row.createSpan({
        cls: "ai-note-diff-ln",
        text: line.oldLine !== undefined ? String(line.oldLine) : "",
      });
      row.createSpan({
        cls: "ai-note-diff-ln",
        text: line.newLine !== undefined ? String(line.newLine) : "",
      });
      const sign = line.kind === "add" ? "+" : line.kind === "remove" ? "−" : " ";
      row.createSpan({ cls: "ai-note-diff-sign", text: sign });
      row.createSpan({ cls: "ai-note-diff-text", text: line.text.length > 0 ? line.text : "\u00A0" });
    }

    if (diffLines.length > MAX_RENDERED_DIFF_ROWS) {
      host.createDiv({
        cls: "ai-note-preview-truncated",
        text: tRaw("ai.askQa.planDiffTruncated", { count: String(MAX_RENDERED_DIFF_ROWS) }),
      });
    }
  }

  private renderMarkdownPane(host: HTMLElement, draft: DraftEditState): void {
    if (!draft.content.trim()) {
      host.createDiv({
        cls: "ai-note-preview-empty",
        text: tRaw("ai.askQa.planEmptyContent"),
      });
      return;
    }
    const mdEl = host.createDiv({ cls: "ai-note-preview-markdown" });
    renderMarkdown(mdEl, draft.content);
  }

  private renderEditPane(host: HTMLElement, draft: DraftEditState): void {
    host.addClass("is-edit");
    const ta = host.createEl("textarea", {
      cls: "ai-note-preview-editor",
      attr: {
        spellcheck: "false",
        "aria-label": draft.original.path,
      },
    });
    ta.value = draft.content;
    guardTyping(ta);
    ta.addEventListener("input", () => {
      draft.content = ta.value;
      this.recomputeDraft(draft);
      this.renderSelector();
      this.renderMeta();
      this.renderWarnings();
      this.renderFooter();
    });
  }

  private renderFooter(): void {
    const included = this.drafts.filter((d) => d.included);
    let totalAdded = 0;
    let totalRemoved = 0;
    for (const d of included) {
      totalAdded += d.added;
      totalRemoved += d.removed;
    }

    if (this.footerSummaryEl) {
      this.footerSummaryEl.empty();
      if (included.length === 0) {
        this.footerSummaryEl.textContent = tRaw("ai.askQa.planSummaryNone");
      } else {
        const diffPart = formatDiffBadge({ added: totalAdded, removed: totalRemoved });
        const base = tRaw("ai.askQa.planSummarySave", { count: String(included.length) });
        this.footerSummaryEl.textContent = diffPart ? `${base} · ${diffPart}` : base;
      }
    }

    if (this.applyBtn) {
      this.applyBtn.disabled = this.applying || included.length === 0;
      this.applyBtn.textContent = this.applying ? tRaw("ai.askQa.planApplying") : `✓ ${tRaw("ai.askQa.planApply")}`;
    }
    if (this.cancelBtn) {
      this.cancelBtn.disabled = this.applying;
    }
  }

  private async handleApply(): Promise<void> {
    if (this.applying) return;
    const included = this.drafts.filter((d) => d.included);
    if (included.length === 0) return;

    this.applying = true;
    this.renderFooter();
    this.renderSelector();

    const toApply: PendingNoteEdit[] = included.map((d) => ({
      ...d.original,
      nextContent: d.content,
      added: d.added,
      removed: d.removed,
      warnings: [...d.warnings],
    }));

    try {
      await this.opts.onApply(toApply);
      this.applying = false;
      this.close();
    } catch {
      this.applying = false;
      this.renderFooter();
      this.renderSelector();
    }
  }
}

export function openNoteEditPreviewModal(app: App, opts: NoteEditPreviewModalOptions): NoteEditPreviewModal {
  const modal = new NoteEditPreviewModal(app, opts);
  modal.open();
  return modal;
}
