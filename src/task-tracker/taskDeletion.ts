import { App, Modal } from "obsidian";
import { get } from "svelte/store";
import {
  tasks,
  removeTask,
  clearRecurringSeries,
  seriesRootId,
} from "./stores";
import { tRaw } from "../i18n";

interface ConfirmButton {
  label: string;
  primary?: boolean;
  danger?: boolean;
  action?: () => void;
}

export class ConfirmModal extends Modal {
  constructor(
    app: App,
    private heading: string,
    private body: string,
    private buttons: ConfirmButton[],
  ) {
    super(app);
  }

  onOpen(): void {
    this.contentEl.createEl("h3", { text: this.heading });
    this.contentEl.createEl("p", { text: this.body });
    const row = this.contentEl.createDiv({ cls: "modal-button-container mcp-confirm-buttons" });
    for (const b of this.buttons) {
      const btn = row.createEl("button", {
        text: b.label,
        cls: b.primary ? "mod-cta" : "",
      });
      if (b.danger) btn.addClass("mcp-confirm-btn-danger");
      btn.addEventListener("click", () => {
        this.close();
        b.action?.();
      });
    }
  }
}

/**
 * Unified delete flow for tasks.
 * - plain task → delete right away
 * - recurring parent → ask before wiping the whole series (template + occurrences)
 * - recurring occurrence → ask: this one only (tombstoned so it never regenerates)
 *   / the whole series / cancel
 * `onDeleted` fires after a real deletion (never on cancel) so views can sync.
 */
export function requestTaskDeletion(app: App, taskId: string, onDeleted?: () => void): void {
  const all = get(tasks);
  const task = all.find((t) => t.id === taskId);
  if (!task) return;

  const isParent = !!task.recurrence && !task.isRecurringInstance;
  // parentTaskId may chain through intermediate instances — resolve the series root.
  const rootId = seriesRootId(all, task);
  const rootTask = rootId === task.id ? task : all.find((t) => t.id === rootId);
  const isInstance = !!task.isRecurringInstance || (!isParent && !!rootTask?.recurrence);

  if (!isParent && !isInstance) {
    removeTask(task.id);
    onDeleted?.();
    return;
  }

  const seriesSize = all.filter(
    (t) => seriesRootId(all, t) === rootId,
  ).length;

  const deleteSeries = () => {
    clearRecurringSeries(rootId);
    onDeleted?.();
  };
  const deleteOccurrence = () => {
    // removeTask tombstones the series slot so the generator never recreates it.
    removeTask(task.id);
    onDeleted?.();
  };

  if (isParent) {
    new ConfirmModal(
      app,
      tRaw("tasks.item.deleteSeriesTitle"),
      tRaw("tasks.item.deleteSeriesBody", { title: task.title, count: seriesSize }),
      [
        { label: tRaw("common.cancel") },
        { label: tRaw("tasks.item.deleteSeriesConfirm"), primary: true, danger: true, action: deleteSeries },
      ],
    ).open();
    return;
  }

  new ConfirmModal(
    app,
    tRaw("tasks.item.deleteSeriesTitle"),
    tRaw("tasks.item.deleteOccurrenceBody", { title: task.title, count: seriesSize }),
    [
      { label: tRaw("common.cancel") },
      { label: tRaw("tasks.item.deleteSeriesConfirm"), danger: true, action: deleteSeries },
      { label: tRaw("tasks.item.deleteOnlyThis"), primary: true, action: deleteOccurrence },
    ],
  ).open();
}
