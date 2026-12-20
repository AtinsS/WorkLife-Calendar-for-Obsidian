import type { WorkspaceLeaf } from "obsidian";
import {
  VIEW_TYPE_TASKS,
  VIEW_TYPE_MOBILE_TASKS,
  VIEW_TYPE_KANBAN,
  VIEW_TYPE_SCHEDULE,
  VIEW_TYPE_MOBILE_SCHEDULE,
  VIEW_TYPE_HABIT_PANEL,
} from "../constants";
import { tRaw } from "../i18n";
import { get } from "svelte/store";
import type { ISettings } from "../settings";
import { settings } from "../ui/stores";
import { prefersReducedMotion } from "../utils/visualMotion";

export type WorkspaceTab = "tasks" | "kanban" | "schedule" | "habits";

export const DEFAULT_VIEW_SWITCHER_ORDER: readonly WorkspaceTab[] = [
  "tasks",
  "kanban",
  "schedule",
  "habits",
];

export function normalizeViewSwitcherOrder(
  stored: unknown,
  allowed: readonly WorkspaceTab[] = DEFAULT_VIEW_SWITCHER_ORDER,
): WorkspaceTab[] {
  const allowedSet = new Set<WorkspaceTab>(allowed);
  const out: WorkspaceTab[] = [];
  if (Array.isArray(stored)) {
    for (const item of stored) {
      if (typeof item === "string" && allowedSet.has(item as WorkspaceTab) && !out.includes(item as WorkspaceTab)) {
        out.push(item as WorkspaceTab);
      }
    }
  }
  for (const tab of allowed) {
    if (!out.includes(tab)) out.push(tab);
  }
  return out;
}

export function moveTabInOrder(
  order: readonly WorkspaceTab[],
  from: WorkspaceTab,
  to: WorkspaceTab,
  position: "before" | "after" = "before",
): WorkspaceTab[] {
  const full = normalizeViewSwitcherOrder(order);
  if (from === to || !full.includes(from) || !full.includes(to)) return full;
  const next = full.filter((t) => t !== from);
  const targetIdx = next.indexOf(to);
  const insertIdx = position === "after" ? targetIdx + 1 : targetIdx;
  next.splice(insertIdx, 0, from);
  return next;
}

export function resolveViewType(tab: WorkspaceTab): string {
  const isMobile = typeof window !== "undefined" && window.innerWidth <= 768;
  switch (tab) {
    case "tasks":
      return isMobile ? VIEW_TYPE_MOBILE_TASKS : VIEW_TYPE_TASKS;
    case "kanban":
      return VIEW_TYPE_KANBAN;
    case "schedule":
      return isMobile ? VIEW_TYPE_MOBILE_SCHEDULE : VIEW_TYPE_SCHEDULE;
    case "habits":
      return VIEW_TYPE_HABIT_PANEL;
    default:
      return VIEW_TYPE_TASKS;
  }
}

const LEAVE_MS = 130;

/** Событие после смены view — main.ts перевешивает dtw-bar. */
export const VIEW_SWITCHED_EVENT = "mcp:workspace-tab-switched";

/** Fade-out → setViewState → новый view проигрывает enter-анимацию. */
export function switchWorkspaceTab(leaf: WorkspaceLeaf, tab: WorkspaceTab): void {
  const target = resolveViewType(tab);
  const view = leaf.view as { containerEl?: HTMLElement } | null;
  const content = view?.containerEl?.children[1] as HTMLElement | undefined;

  const finish = () => {
    void leaf.setViewState({ type: target, active: true }).then(() => {
      // dtw-bar висит внутри leaf и уничтожается при смене view — даём сигнал
      window.setTimeout(() => {
        document.dispatchEvent(new CustomEvent(VIEW_SWITCHED_EVENT));
      }, 30);
    });
  };

  if (!content || prefersReducedMotion()) {
    finish();
    return;
  }

  content.classList.add("view-switch-leave");
  window.setTimeout(() => {
    content.classList.remove("view-switch-leave");
    finish();
  }, LEAVE_MS);
}

/** Пометить контент вида для enter-анимации после переключения. */
export function markViewEnter(container: HTMLElement): void {
  if (prefersReducedMotion()) return;
  container.classList.add("view-switch-enter");
  window.setTimeout(() => container.classList.remove("view-switch-enter"), 360);
}

interface SwitchButton {
  tab: WorkspaceTab;
  icon: string;
  label: string;
}

function visibleTabs(): WorkspaceTab[] {
  const tabs: WorkspaceTab[] = ["tasks", "kanban", "schedule"];
  const mode = get(settings).habitTrackerMode;
  if (mode !== "hidden") tabs.push("habits");
  return tabs;
}

function switchButtons(): SwitchButton[] {
  const allowed = visibleTabs();
  const order = normalizeViewSwitcherOrder(get(settings).viewSwitcherOrder, allowed);
  const byTab: Record<WorkspaceTab, SwitchButton> = {
    tasks: {
      tab: "tasks",
      icon: "✅",
      label: tRaw("tasks.panel.title"),
    },
    kanban: {
      tab: "kanban",
      icon: "▦",
      label: tRaw("kanban.title"),
    },
    schedule: {
      tab: "schedule",
      icon: "📅",
      label: tRaw("hello.navSchedule"),
    },
    habits: {
      tab: "habits",
      icon: "🔥",
      label: tRaw("habits.panel.title"),
    },
  };
  return order.map((tab) => byTab[tab]);
}

function getWorkLifePlugin(): {
  writeOptions?: (changes: Partial<ISettings>) => Promise<void>;
} | null {
  if (typeof window === "undefined") return null;
  const app = (window as unknown as {
    app?: { plugins?: { getPlugin?: (id: string) => unknown } };
  }).app;
  const raw: unknown = app?.plugins?.getPlugin?.("worklife-calendar");
  if (raw && typeof raw === "object" && "writeOptions" in raw) {
    const writeOptions = (raw as { writeOptions?: unknown }).writeOptions;
    if (typeof writeOptions === "function") {
      return raw as { writeOptions: (changes: Partial<ISettings>) => Promise<void> };
    }
  }
  return null;
}

const activeTracks = new Set<HTMLElement>();
let draggedTab: WorkspaceTab | null = null;
let didDrag = false;

function clearDropIndicators(): void {
  for (const track of activeTracks) {
    for (const child of Array.from(track.children)) {
      if (child.instanceOf(HTMLElement)) {
        child.classList.remove("is-dragging", "drop-before", "drop-after");
      }
    }
  }
}

function syncAllTracksOrder(): void {
  const allowed = visibleTabs();
  const order = normalizeViewSwitcherOrder(get(settings).viewSwitcherOrder, allowed);
  for (const track of Array.from(activeTracks)) {
    if (!track.isConnected) {
      activeTracks.delete(track);
      continue;
    }
    const byTab = new Map<string, HTMLElement>();
    for (const child of Array.from(track.children)) {
      if (child.instanceOf(HTMLElement) && child.dataset.tab) {
        byTab.set(child.dataset.tab, child);
      }
    }
    for (const tab of order) {
      const el = byTab.get(tab);
      if (el) track.appendChild(el);
    }
  }
}

function persistViewSwitcherOrder(next: WorkspaceTab[]): void {
  settings.update((s) => ({ ...s, viewSwitcherOrder: next }));
  syncAllTracksOrder();
  const plugin = getWorkLifePlugin();
  if (plugin?.writeOptions) {
    void plugin.writeOptions({ viewSwitcherOrder: next });
  }
}

/**
 * Единый segmented-control переключатель:
 * Задачи / Канбан / Расписание / Привычки.
 * Видимость управляется настройкой viewSwitcherMode.
 * На десктопе кнопки можно менять местами через drag & drop.
 * Возвращает header-элемент или null, если переключатель скрыт.
 */
export function createViewSwitcher(
  parent: HTMLElement,
  active: WorkspaceTab,
  leaf: WorkspaceLeaf,
): HTMLElement | null {
  const mode = get(settings).viewSwitcherMode ?? "everywhere";
  const isMobile = typeof window !== "undefined" && window.innerWidth <= 768;
  if (mode === "hidden") return null;
  if (mode === "desktop" && isMobile) return null;
  if (mode === "mobile" && !isMobile) return null;

  const header = parent.createDiv({ cls: "view-switch-header" });
  const track = header.createDiv({ cls: "view-switch-track" });
  activeTracks.add(track);

  for (const btn of switchButtons()) {
    const el = track.createEl("button", {
      cls: "view-switch-btn" + (btn.tab === active ? " active" : ""),
      attr: {
        type: "button",
        title: btn.label,
        "aria-pressed": btn.tab === active ? "true" : "false",
        "data-tab": btn.tab,
      },
    });
    el.draggable = !isMobile;
    el.createSpan({ cls: "view-switch-icon", text: btn.icon });
    el.createSpan({ cls: "view-switch-label", text: btn.label });

    if (!isMobile) {
      el.addEventListener("dragstart", (e: DragEvent) => {
        draggedTab = btn.tab;
        didDrag = true;
        el.classList.add("is-dragging");
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", btn.tab);
        }
      });

      el.addEventListener("dragend", () => {
        clearDropIndicators();
        draggedTab = null;
        window.setTimeout(() => {
          didDrag = false;
        }, 0);
      });

      el.addEventListener("dragover", (e: DragEvent) => {
        if (!draggedTab || draggedTab === btn.tab) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        const rect = el.getBoundingClientRect();
        const isAfter = e.clientX >= rect.left + rect.width / 2;
        el.classList.toggle("drop-before", !isAfter);
        el.classList.toggle("drop-after", isAfter);
      });

      el.addEventListener("dragleave", () => {
        el.classList.remove("drop-before", "drop-after");
      });

      el.addEventListener("drop", (e: DragEvent) => {
        e.preventDefault();
        el.classList.remove("drop-before", "drop-after");
        const from =
          draggedTab ??
          (e.dataTransfer?.getData("text/plain") as WorkspaceTab | undefined) ??
          null;
        clearDropIndicators();
        draggedTab = null;
        if (!from || !DEFAULT_VIEW_SWITCHER_ORDER.includes(from) || from === btn.tab) return;

        const rect = el.getBoundingClientRect();
        const isAfter = e.clientX >= rect.left + rect.width / 2;
        const currentFull = normalizeViewSwitcherOrder(get(settings).viewSwitcherOrder);
        const next = moveTabInOrder(currentFull, from, btn.tab, isAfter ? "after" : "before");
        persistViewSwitcherOrder(next);
      });
    }

    el.addEventListener("click", () => {
      if (didDrag) return;
      if (btn.tab === active) return;
      switchWorkspaceTab(leaf, btn.tab);
    });
  }

  return header;
}
