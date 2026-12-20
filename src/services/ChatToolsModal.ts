import type { App } from "obsidian";
import { CustomModal } from "../ui/CustomModal";
import { tRaw } from "../i18n";
import { CHAT_TOOLS, CHAT_TOOL_GROUPS } from "./aiChatTools";

/**
 * Agent tools manager: toggles per tool, grouped by category.
 * Disabled tools are not offered to the chat model on the next turn.
 */
export class ChatToolsModal extends CustomModal {
  private disabled: Set<string>;
  private onChange: (disabled: string[]) => void;

  constructor(
    app: App,
    disabled: Iterable<string>,
    onChange: (disabled: string[]) => void,
  ) {
    super(app);
    this.disabled = new Set(disabled);
    this.onChange = onChange;
  }

  onOpen(): void {
    this.contentEl.addClass("ai-tools-modal");
    this.contentEl.createEl("h2", {
      cls: "ai-tools-modal-title",
      text: tRaw("ai.askQa.toolsMenuTitle"),
    });
    this.contentEl.createDiv({
      cls: "ai-tools-modal-hint",
      text: tRaw("ai.askQa.toolsModalHint"),
    });

    const byName = new Map(CHAT_TOOLS.map((t) => [t.name, t]));
    const allRows: Array<{ name: string; check: HTMLInputElement }> = [];
    const groupRefreshers: Array<() => void> = [];
    for (const group of CHAT_TOOL_GROUPS) {
      const tools = group.tools
        .map((name) => byName.get(name))
        .filter((t): t is NonNullable<typeof t> => Boolean(t));
      if (tools.length === 0) continue;

      const head = this.contentEl.createDiv({ cls: "ai-tools-group-head" });
      const label = head.createEl("label", { cls: "ai-tools-group-label" });
      const groupToggle = label.createEl("input", {
        cls: "ai-tools-group-check",
        attr: { type: "checkbox" },
      });
      label.createSpan({ text: tRaw(`ai.askQa.${group.labelKey}`) });
      const countEl = head.createSpan({ cls: "ai-tools-group-count" });

      const list = this.contentEl.createDiv({ cls: "ai-tools-group" });
      const rows: Array<{ name: string; check: HTMLInputElement }> = [];
      for (const tool of tools) {
        const row = list.createDiv({ cls: "ai-tools-row" });
        const rowLabel = row.createEl("label", { cls: "ai-tools-row-label" });
        const check = rowLabel.createEl("input", {
          cls: "ai-tools-row-check",
          attr: { type: "checkbox" },
        });
        check.checked = !this.disabled.has(tool.name);
        const textWrap = rowLabel.createDiv({ cls: "ai-tools-row-text" });
        textWrap.createDiv({ cls: "ai-tools-row-name", text: tool.name });
        const descKey = `ai.askQa.toolDesc.${tool.name}`;
        const localized = tRaw(descKey);
        const short =
          localized === descKey
            ? ((tool.description || "").match(/^[^.]*\./)?.[0] || tool.description || "").trim()
            : localized;
        if (short) textWrap.createDiv({ cls: "ai-tools-row-desc", text: short });

        check.addEventListener("change", () => {
          if (check.checked) this.disabled.delete(tool.name);
          else this.disabled.add(tool.name);
          this.emit();
          refreshGroup();
        });
        rows.push({ name: tool.name, check });
        allRows.push({ name: tool.name, check });
      }

      const refreshGroup = () => {
        const on = rows.filter((r) => r.check.checked).length;
        countEl.textContent = `${on}/${rows.length}`;
        groupToggle.checked = on === rows.length;
        groupToggle.indeterminate = on > 0 && on < rows.length;
      };
      groupToggle.addEventListener("change", () => {
        for (const r of rows) {
          r.check.checked = groupToggle.checked;
          if (groupToggle.checked) this.disabled.delete(r.name);
          else this.disabled.add(r.name);
        }
        this.emit();
        refreshGroup();
      });
      groupRefreshers.push(refreshGroup);
      refreshGroup();
    }

    const foot = this.contentEl.createDiv({ cls: "ai-tools-modal-foot" });
    const enableAll = foot.createEl("button", {
      cls: "ai-sch-btn ai-tools-enable-all",
      text: tRaw("ai.askQa.toolsEnableAll"),
      attr: { type: "button" },
    });
    enableAll.addEventListener("click", () => {
      this.disabled.clear();
      for (const r of allRows) r.check.checked = true;
      for (const refresh of groupRefreshers) refresh();
      this.emit();
    });
  }

  private emit(): void {
    this.onChange([...this.disabled]);
  }
}

/** Open the tools manager and persist toggles through `onChange`. */
export function openChatToolsModal(
  app: App,
  disabled: Iterable<string>,
  onChange: (disabled: string[]) => void,
): void {
  new ChatToolsModal(app, disabled, onChange).open();
}
