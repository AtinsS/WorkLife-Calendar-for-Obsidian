import { ItemView, WorkspaceLeaf } from "obsidian";
import { momentFn } from "../utils/moment";
import { TOGGLE_TASK_SIDEBAR_EVENT, VIEW_TYPE_TASKS } from "../constants";
import TaskPanel from "../task-tracker/TaskPanel.svelte";
import { get } from "svelte/store";
import { tRaw } from "../i18n";
import { selectedDate, isSelectedDateInitialized, projects, taskFilter, activeTab, removeProject, saveProjects } from "../task-tracker/stores";
import type { IProject } from "../task-tracker/types";
import { flattenProjects, moveProject, visibleRows } from "../task-tracker/projectTree";
import { ProjectFormModal, DeleteConfirmModal } from "../task-tracker/ProjectModal";
import { getDateUID } from "obsidian-daily-notes-interface";
import {
  createViewSwitcher,
  markViewEnter,
} from "./viewSwitch";

/** Persisted pixel width of the projects sidebar (localStorage). */
const SIDEBAR_WIDTH_KEY = "task-view-sidebar-width";
const SIDEBAR_OPEN_KEY = "task-view-sidebar-open";
const SIDEBAR_MIN_WIDTH = 160;
const SIDEBAR_MAX_WIDTH = 560;
const SIDEBAR_DEFAULT_WIDTH = 200;

export default class TaskView extends ItemView {
  private taskPanel: TaskPanel;
  private projectSidebar: HTMLElement | null = null;
  private panelsContainer: HTMLElement | null = null;
  private sidebarEl: HTMLElement | null = null;
  private mainContentEl: HTMLElement | null = null;
  private resizeHandleEl: HTMLElement | null = null;
  private tasksUnsub: (() => void) | null = null;
  private projectsUnsub: (() => void) | null = null;
  private onToggleSidebar: (() => void) | null = null;
  /** Collapsed parent projects (tree expand/collapse). */
  private collapsed = new Set<string>();

  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_TASKS;
  }

  getDisplayText(): string {
    return tRaw("tasks.panel.title");
  }

  getIcon(): string {
    return "checkbox-glyph";
  }

  onClose(): Promise<void> {
    if (this.onToggleSidebar) {
      window.removeEventListener(TOGGLE_TASK_SIDEBAR_EVENT, this.onToggleSidebar);
      this.onToggleSidebar = null;
    }
    if (this.tasksUnsub) { this.tasksUnsub(); this.tasksUnsub = null; }
    if (this.projectsUnsub) { this.projectsUnsub(); this.projectsUnsub = null; }
    if (this.taskPanel) { this.taskPanel.$destroy(); }
    return Promise.resolve();
  }

  onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("task-view");
    markViewEnter(this.contentEl);

    if (!isSelectedDateInitialized()) {
      selectedDate.set(getDateUID(momentFn(), "day"));
    }

    // Единый переключатель Tasks / Kanban / Schedule / Habits
    createViewSwitcher(this.contentEl, "tasks", this.leaf);

    // Main layout: optional collapsible sidebar + panels
    const body = this.contentEl.createDiv({ cls: "task-view-body" });
    const mainContent = body.createDiv({ cls: "task-view-main" });
    this.mainContentEl = mainContent;

    // Sidebar: project list (user-resizable width, collapsed by default for clean layout)
    const sidebar = mainContent.createDiv({ cls: "task-view-sidebar" });
    this.sidebarEl = sidebar;
    this.applySidebarWidth(sidebar, this.loadSidebarWidth());
    const sidebarOpen = this.loadSidebarOpen();
    sidebar.toggleClass("is-collapsed", !sidebarOpen);
    mainContent.toggleClass("is-sidebar-collapsed", !sidebarOpen);

    const sidebarTitle = sidebar.createDiv({ cls: "task-view-sidebar-title" });
    sidebarTitle.createSpan({ text: tRaw("tasks.panel.menuProjects").replace("📂 ", "") });
    const addProjectBtn = sidebarTitle.createEl("button", {
      cls: "task-view-sidebar-add-btn",
      text: "+",
      attr: { type: "button", title: tRaw("tasks.project.newProject"), "aria-label": tRaw("tasks.project.newProject") },
    });
    addProjectBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      new ProjectFormModal(this.app, null).open();
    });
    this.projectSidebar = sidebar.createDiv({ cls: "task-view-sidebar-list" });

    // Drag handle between sidebar and panels — resizes the projects sidebar
    const resizeHandle = mainContent.createDiv({ cls: "task-view-sidebar-resize" });
    this.resizeHandleEl = resizeHandle;
    resizeHandle.toggleClass("is-collapsed", !sidebarOpen);
    resizeHandle.addEventListener("mousedown", (e: MouseEvent) => {
      e.preventDefault();
      resizeHandle.addClass("dragging");
      document.body.classList.add("task-view-sidebar-resizing");
      const startX = e.clientX;
      const startWidth = sidebar.getBoundingClientRect().width;
      const onMove = (ev: MouseEvent) => {
        this.applySidebarWidth(sidebar, startWidth + (ev.clientX - startX));
      };
      const onUp = () => {
        resizeHandle.removeClass("dragging");
        document.body.classList.remove("task-view-sidebar-resizing");
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        this.app.saveLocalStorage(SIDEBAR_WIDTH_KEY, Math.round(sidebar.getBoundingClientRect().width));
      };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });

    this.onToggleSidebar = () => {
      if (!this.sidebarEl || !this.resizeHandleEl) return;
      const nextCollapsed = !this.sidebarEl.hasClass("is-collapsed");
      this.sidebarEl.toggleClass("is-collapsed", nextCollapsed);
      this.resizeHandleEl.toggleClass("is-collapsed", nextCollapsed);
      this.mainContentEl?.toggleClass("is-sidebar-collapsed", nextCollapsed);
      this.app.saveLocalStorage(SIDEBAR_OPEN_KEY, !nextCollapsed);
      this.taskPanel?.$set({ sidebarOpen: !nextCollapsed });
    };
    window.addEventListener(TOGGLE_TASK_SIDEBAR_EVENT, this.onToggleSidebar);

    // Panels
    const panelsCard = mainContent.createDiv({ cls: "task-view-panels" });
    this.panelsContainer = panelsCard.createDiv({ cls: "panels-container" });

    this.taskPanel = new TaskPanel({
      target: this.panelsContainer,
      props: {
        appInstance: this.app,
        hasSidebar: true,
        sidebarOpen,
      },
    });

    // Project sidebar
    this.renderProjectSidebar();
    return Promise.resolve();
  }

  private loadSidebarWidth(): number {
    const raw = Number(this.app.loadLocalStorage(SIDEBAR_WIDTH_KEY));
    return Number.isFinite(raw) && raw > 0 ? raw : SIDEBAR_DEFAULT_WIDTH;
  }

  private loadSidebarOpen(): boolean {
    const saved: unknown = this.app.loadLocalStorage(SIDEBAR_OPEN_KEY);
    return saved === null || saved === undefined ? true : saved === true;
  }

  private applySidebarWidth(sidebar: HTMLElement, width: number): void {
    const clamped = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.round(width)));
    sidebar.style.flex = `0 0 ${clamped}px`;
  }

  private renderProjectSidebar(): void {
    if (!this.projectSidebar) return;

    this.projectsUnsub?.();
    this.projectsUnsub = projects.subscribe((projectList: IProject[]) => {
      this.renderProjectList(projectList);
    });
    this.renderProjectList(get(projects));
    this.wireFilterHighlight();
  }

  private renderProjectList(projectList: IProject[]): void {
    if (!this.projectSidebar) return;
    this.projectSidebar.empty();

    const allBtn = this.projectSidebar.createDiv({ cls: "task-view-sidebar-btn" });
    allBtn.createDiv({ cls: "task-view-sidebar-icon", text: "📂" });
    allBtn.createDiv({ cls: "task-view-sidebar-name", text: tRaw("tasks.tabs.all") });
    const filter: { projectId: string | null } = get(taskFilter);
    const tabNow = get(activeTab);
    if (filter.projectId === null && tabNow !== "inbox") allBtn.addClass("active");
    allBtn.addEventListener("click", () => {
      if (get(activeTab) === "inbox") activeTab.set("all");
      taskFilter.update((f) => ({ ...f, projectId: null }));
    });

    // Inbox — undated task queue (independent of the project filter)
    const inboxBtn = this.projectSidebar.createDiv({ cls: "task-view-sidebar-btn task-view-sidebar-inbox" });
    inboxBtn.createDiv({ cls: "task-view-sidebar-icon", text: "📥" });
    inboxBtn.createDiv({ cls: "task-view-sidebar-name", text: tRaw("tasks.kanban.inbox") });
    if (tabNow === "inbox") inboxBtn.addClass("active");
    inboxBtn.addEventListener("click", () => {
      activeTab.set(get(activeTab) === "inbox" ? "all" : "inbox");
      this.wireFilterHighlight();
    });

    // Tree with nesting + drag&drop (drag over row: top/bottom = reorder, middle = nest)
    const rows = visibleRows(flattenProjects(projectList), this.collapsed);
    for (const row of rows) {
      const project = row.project;
      const btn = this.projectSidebar.createDiv({ cls: "task-view-sidebar-btn" });
      btn.style.setProperty("--project-color", project.color || "var(--mcp-accent)");
      btn.style.paddingLeft = `${8 + row.depth * 16}px`;
      if (row.hasChildren) {
        const caret = btn.createDiv({
          cls: "task-view-sidebar-caret",
          text: this.collapsed.has(project.id) ? "▸" : "▾",
        });
        caret.addEventListener("click", (e) => {
          e.stopPropagation();
          if (this.collapsed.has(project.id)) this.collapsed.delete(project.id);
          else this.collapsed.add(project.id);
          this.renderProjectList(projectList);
        });
      } else {
        btn.createDiv({ cls: "task-view-sidebar-caret", text: "·" });
      }
      btn.createDiv({ cls: "task-view-sidebar-icon", text: project.icon || "📁" });
      btn.createDiv({ cls: "task-view-sidebar-name", text: project.name });
      if (filter.projectId === project.id) btn.addClass("active");
      btn.addEventListener("click", () => {
        taskFilter.update((f) => ({
          ...f,
          projectId: f.projectId === project.id ? null : project.id,
        }));
      });

      // ── drag & drop ──
      btn.draggable = true;
      btn.addEventListener("dragstart", (e) => {
        e.dataTransfer.setData("text/plain", project.id);
        e.dataTransfer.effectAllowed = "move";
        btn.addClass("is-dragging");
      });
      btn.addEventListener("dragend", () => {
        btn.removeClass("is-dragging");
        this.projectSidebar?.querySelectorAll(".drop-above,.drop-below,.drop-nest").forEach((el) => {
          el.removeClass("drop-above");
          el.removeClass("drop-below");
          el.removeClass("drop-nest");
        });
      });
      btn.addEventListener("dragover", (e) => {
        e.preventDefault();
        const rect = btn.getBoundingClientRect();
        const rel = (e.clientY - rect.top) / rect.height;
        btn.removeClass("drop-above");
        btn.removeClass("drop-below");
        btn.removeClass("drop-nest");
        btn.addClass(rel < 0.3 ? "drop-above" : rel < 0.7 ? "drop-nest" : "drop-below");
      });
      btn.addEventListener("dragleave", () => {
        btn.removeClass("drop-above");
        btn.removeClass("drop-below");
        btn.removeClass("drop-nest");
      });
      btn.addEventListener("drop", (e) => {
        e.preventDefault();
        const dragId = e.dataTransfer.getData("text/plain");
        const rect = btn.getBoundingClientRect();
        const rel = (e.clientY - rect.top) / rect.height;
        const drop =
          rel < 0.3
            ? ({ kind: "before", targetId: project.id } as const)
            : rel < 0.7
              ? ({ kind: "nest", targetId: project.id } as const)
              : ({ kind: "after", targetId: project.id } as const);
        const next = moveProject(projectList, dragId, drop);
        if (next) saveProjects(next);
      });

      // CRUD: update / delete (create lives in the sidebar "+" button)
      const actions = btn.createDiv({ cls: "task-view-sidebar-actions" });
      const editBtn = actions.createEl("button", {
        cls: "task-view-sidebar-action-btn",
        text: "✎",
        attr: { type: "button", title: tRaw("common.edit"), "aria-label": tRaw("common.edit") },
      });
      editBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        new ProjectFormModal(this.app, project).open();
      });

      const deleteBtn = actions.createEl("button", {
        cls: "task-view-sidebar-action-btn task-view-sidebar-delete-btn",
        text: "✕",
        attr: { type: "button", title: tRaw("common.delete"), "aria-label": tRaw("common.delete") },
      });
      deleteBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        new DeleteConfirmModal(this.app, project.name, () => {
          const f: { projectId: string | null } = get(taskFilter);
          if (f.projectId === project.id) {
            taskFilter.update((s) => ({ ...s, projectId: null }));
          }
          removeProject(project.id);
        }).open();
      });
    }
  }

  private wireFilterHighlight(): void {
    this.tasksUnsub?.();
    let lastTab = get(activeTab);
    this.tasksUnsub = taskFilter.subscribe(() => {
      this.renderProjectList(get(projects));
    });
    // Sidebar «Входящие» highlight follows the status-tab store too.
    const unsubTab = activeTab.subscribe((tab) => {
      if (tab === lastTab) return;
      lastTab = tab;
      this.renderProjectList(get(projects));
    });
    const prev = this.tasksUnsub;
    this.tasksUnsub = () => {
      prev?.();
      unsubTab();
    };
  }
}
