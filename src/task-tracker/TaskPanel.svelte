<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import { get } from "svelte/store";
  import { Notice } from "obsidian";
  import type { App } from "obsidian";
  import moment from "moment";
  import { getDateUID } from "obsidian-daily-notes-interface";
  import type { ITask, IProject } from "./types";
  import {
    tasks, projects, selectedDate, activeTab, taskFilter,
    updateTaskStatus,
    createNextRecurringInstance, clearAllRecurringTasks, clearRecurringByProject, clearRecurringByName,
    resetTaskTimer, updateRecurringSeries,
    carryOverOverdueTasks,
    aiTasksReveal, clearAiTasksReveal,
  } from "./stores";
  import { sameCalendarDayUID, dateStrFromUID } from "./freeSlot";
  import TaskItem from "./TaskItem.svelte";
  import { requestTaskDeletion } from "./taskDeletion";
  import KanbanTabs from "./KanbanTabs.svelte";
  import TimeLogsModal from "./TimeLogsModal.svelte";
  import { TaskModal } from "./TaskModal";
  import { ProjectModal } from "./ProjectModal";
  import { t, tRaw, locale } from "../i18n";
  import { formatDayLabel } from "../utils/moment";
  import { errorMessage } from "../utils/sanitize";
  import { settings } from "../ui/stores";
  import {
    pluginUpdateInfo,
    openPluginRelease,
    fetchLatestRelease,
    updatePluginNow,
    compareVersions,
    getCachedRelease,
    type LatestRelease,
  } from "../services/updateCheck";
  import { collectAllCalendarOccurrences, customEventsStore, type ICustomEvent } from "../services/customEvents";
  import { subscriptionCalendars, type ICalendarSubscription } from "../services/calendarSubscriptions";
  import type { IcsCalendar } from "../services/icsFeed";
  import { TOGGLE_TASK_SIDEBAR_EVENT } from "../constants";

  export let appInstance: App;
  export let hasSidebar = false;
  export let sidebarOpen = true;

  let isMobile = typeof window !== "undefined" && window.innerWidth <= 768;
  let mqlMobile: MediaQueryList | null = null;
  let mqlHandler: ((e: MediaQueryListEvent) => void) | null = null;

  onMount(() => {
    if (typeof window !== "undefined" && window.matchMedia) {
      mqlMobile = window.matchMedia("(max-width: 768px)");
      isMobile = mqlMobile.matches;
      mqlHandler = (e: MediaQueryListEvent) => { isMobile = e.matches; };
      mqlMobile.addEventListener("change", mqlHandler);
    }
    carryOverOverdueTasks();
  });

  onDestroy(() => {
    if (mqlMobile && mqlHandler) {
      mqlMobile.removeEventListener("change", mqlHandler);
    }
  });

  let showMenu = false;
  let showTimeLogs = false;
  let searchQuery = "";
  let sortMode: "time" | "priority" = "time";

  let showRecurringRoot = false;
  let recurringPanel: "clear" | "edit" | null = null;
  let dismissedRevealAt = 0;
  let lastHandledRevealAt = 0;

  $: currentDate = $selectedDate;
  $: inboxMode = $activeTab === "inbox";
  $: activeProject = $taskFilter.projectId
    ? $projects.find((p) => p.id === $taskFilter.projectId) ?? null
    : null;

  $: allTasksForDate = inboxMode
    ? $tasks.filter((t) => !t.dateUID || !/(\d{4}-\d{2}-\d{2})/.test(t.dateUID))
    : currentDate
      ? $tasks.filter((t) => sameCalendarDayUID(t.dateUID, currentDate))
      : $tasks;

  // Day navigation
  function prevDay() {
    if (!currentDate) return;
    if ($activeTab === "inbox") activeTab.set("all");
    const dayStr = dateStrFromUID(currentDate);
    if (!dayStr) return;
    const m = moment(dayStr, "YYYY-MM-DD", true);
    if (!m.isValid()) return;
    clearAiTasksReveal();
    selectedDate.set(getDateUID(m.subtract(1, "day"), "day"));
  }

  function nextDay() {
    if (!currentDate) return;
    if ($activeTab === "inbox") activeTab.set("all");
    const dayStr = dateStrFromUID(currentDate);
    if (!dayStr) return;
    const m = moment(dayStr, "YYYY-MM-DD", true);
    if (!m.isValid()) return;
    clearAiTasksReveal();
    selectedDate.set(getDateUID(m.add(1, "day"), "day"));
  }

  function goToday() {
    if ($activeTab === "inbox") activeTab.set("all");
    clearAiTasksReveal();
    selectedDate.set(getDateUID(moment(), "day"));
  }

  /** Clicking «Все задачи» shows every task in the vault regardless of date. */
  function showAllTasksEverywhere() {
    if ($activeTab === "inbox") activeTab.set("all");
    clearAiTasksReveal();
    selectedDate.set(null);
  }

  /** Reset status/project/search filters so matching tasks become visible again. */
  function clearAllTaskFilters() {
    activeTab.set("all");
    taskFilter.update((f) => ({ ...f, projectId: null }));
    searchQuery = "";
  }

  /** Single sort toggle: defaults to "time", switches between "time" and "priority". */
  function toggleSortMode() {
    sortMode = sortMode === "time" ? "priority" : "time";
  }

  function clearProjectFilter() {
    taskFilter.update((f) => ({ ...f, projectId: null }));
  }

  function toggleProjectSidebar() {
    window.dispatchEvent(new CustomEvent(TOGGLE_TASK_SIDEBAR_EVENT));
    closeMenu();
  }

  /** Enter/Space on date label — ignore when typing in form fields (Space must insert). */
  function onDateKeydown(e: KeyboardEvent) {
    const tgt = e.target as HTMLElement;
    if (tgt?.tagName === "INPUT" || tgt?.tagName === "TEXTAREA" || tgt?.isContentEditable) return;
    if (e.key === "Enter" || e.key === " ") goToday();
  }

  $: if ($aiTasksReveal && $aiTasksReveal.at !== lastHandledRevealAt) {
    lastHandledRevealAt = $aiTasksReveal.at;
    if (searchQuery.trim()) {
      const q = searchQuery.trim().toLowerCase();
      const anyMatch = $tasks.some(
        (t) => $aiTasksReveal?.taskIds.includes(t.id) && t.title.toLowerCase().includes(q),
      );
      if (!anyMatch) searchQuery = "";
    }
  }

  $: activeReveal =
    $aiTasksReveal && $aiTasksReveal.at > dismissedRevealAt ? $aiTasksReveal : null;
  $: activeRevealCount = activeReveal
    ? $tasks.filter((t) => activeReveal.taskIds.includes(t.id)).length
    : 0;

  $: filteredTasks = allTasksForDate.filter((t) => {
    if ($taskFilter.projectId && t.projectId !== $taskFilter.projectId) return false;
    if (searchQuery && !t.title.toLowerCase().includes(searchQuery.toLowerCase())) return false;
    if (inboxMode) {
      return t.status !== "done" && t.status !== "failed";
    }
    if ($activeTab === "all") {
      return true;
    }
    if (t.deadline && t.status !== "done" && t.status !== "failed") return true;
    return t.status === $activeTab;
  });

  $: showAllDates = !currentDate;
  $: hasTasksForView = showAllDates ? $tasks.length > 0 : allTasksForDate.length > 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  $: taskGroups = (showAllDates
    ? groupTasksByDateAndProject(filteredTasks, $projects)
    : groupTasksByProject(filteredTasks, $projects)) as any[];
  $: sortedDisplayTasks = sortMode === "priority"
    ? sortTasksByPriority(filteredTasks)
    : sortTasksChronologically(filteredTasks);
  $: totalCount = allTasksForDate.length;
  $: doneCount = allTasksForDate.filter((t) => t.status === "done").length;
  $: allVaultTasksCount = $tasks.length;
  $: allTasksPillBadge = showAllDates ? totalCount : allVaultTasksCount;
  $: hiddenByFilterCount = Math.max(0, allTasksForDate.length - filteredTasks.length);
  $: hiddenByDateCount = !showAllDates ? Math.max(0, allVaultTasksCount - allTasksForDate.length) : 0;
  $: canCelebrateEmpty = hasTasksForView && !inboxMode && !searchQuery && !activeProject && $activeTab === "all" && doneCount > 0;

  // ── События выбранного дня: ICS-подписки + «Мои события» ──
  interface DayEventRow {
    key: string;
    title: string;
    color: string;
    calendarName: string;
    allDay: boolean;
    timeLabel: string;
    tooltip: string;
  }

  function dayRange(dateUID: string | null): { start: Date; end: Date } | null {
    if (!dateUID) return null;
    const match = dateUID.match(/(\d{4}-\d{2}-\d{2})/);
    if (!match) return null;
    const start = new Date(`${match[1]}T00:00:00`);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    return { start, end };
  }

  function fmtClockMs(ms?: number): string {
    if (!ms) return "";
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function buildDayEvents(
    dateUID: string | null,
    opts: { calendarSubscriptions?: ICalendarSubscription[] },
    customEvents: ICustomEvent[],
    feeds: Map<string, IcsCalendar>,
  ): DayEventRow[] {
    const range = dayRange(dateUID);
    if (!range) return [];
    const subs = opts.calendarSubscriptions ?? [];
    if (feeds.size === 0 && customEvents.length === 0 && subs.length === 0) return [];
    const occurrences = collectAllCalendarOccurrences(
      subs,
      customEvents,
      $t("customEvents.calendarName"),
      range.start,
      range.end,
    );
    const rows: DayEventRow[] = occurrences.map(({ subscription, occurrence }) => {
      const start = fmtClockMs(occurrence.startMs);
      const end = fmtClockMs(occurrence.endMs);
      return {
        key: `${subscription.id}-${occurrence.uid}-${occurrence.startDate}`,
        title: occurrence.summary,
        color: subscription.color,
        calendarName: subscription.name,
        allDay: occurrence.allDay,
        timeLabel: occurrence.allDay
          ? $t("customEvents.allDay")
          : end && end !== start
            ? `${start} — ${end}`
            : start,
        tooltip: [occurrence.description, occurrence.location].filter(Boolean).join("\n"),
      };
    });
    rows.sort((a, b) => {
      if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
      return a.timeLabel.localeCompare(b.timeLabel);
    });
    return rows;
  }

  $: dayEvents = buildDayEvents(currentDate, $settings, $customEventsStore, $subscriptionCalendars);

  function sortTasks(taskList: ITask[]): ITask[] {
    return [...taskList].sort((a, b) => {
      if (a.status === "done" && b.status === "done") return (b.updatedAt || 0) - (a.updatedAt || 0);
      if (a.status === "done") return 1;
      if (b.status === "done") return -1;
      const aOverdue = !!a.carriedOverFrom;
      const bOverdue = !!b.carriedOverFrom;
      if (aOverdue && !bOverdue) return -1;
      if (!aOverdue && bOverdue) return 1;
      const aTime = a.scheduledTime || "";
      const bTime = b.scheduledTime || "";
      if (aTime && bTime) return aTime.localeCompare(bTime);
      if (aTime) return -1;
      if (bTime) return 1;
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });
  }

  function sortTasksChronologically(taskList: ITask[]): ITask[] {
    return sortTasks(taskList);
  }

  const PRIORITY_ORDER: Record<string, number> = { high: 0, medium: 1, low: 2 };

  function sortTasksByPriority(taskList: ITask[]): ITask[] {
    return [...taskList].sort((a, b) => {
      if (a.status === "done" && b.status === "done") return (b.updatedAt || 0) - (a.updatedAt || 0);
      if (a.status === "done") return 1;
      if (b.status === "done") return -1;
      const aOverdue = !!a.carriedOverFrom;
      const bOverdue = !!b.carriedOverFrom;
      if (aOverdue && !bOverdue) return -1;
      if (!aOverdue && bOverdue) return 1;
      const aPri = PRIORITY_ORDER[a.priority] ?? 3;
      const bPri = PRIORITY_ORDER[b.priority] ?? 3;
      if (aPri !== bPri) return aPri - bPri;
      const aTime = a.scheduledTime || "";
      const bTime = b.scheduledTime || "";
      if (aTime && bTime) return aTime.localeCompare(bTime);
      if (aTime) return -1;
      if (bTime) return 1;
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });
  }

  function groupTasksByProject(taskList: ITask[], projectList: IProject[]): { project: IProject | null; tasks: ITask[] }[] {
    const groups = new Map<string, ITask[]>();
    const noProject: ITask[] = [];
    for (const task of taskList) {
      if (task.projectId) {
        const existing = groups.get(task.projectId) || [];
        existing.push(task);
        groups.set(task.projectId, existing);
      } else {
        noProject.push(task);
      }
    }
    const result: { project: IProject | null; tasks: ITask[] }[] = [];
    for (const [projectId, projectTasks] of groups) {
      const project = projectList.find((p) => p.id === projectId);
      if (project && !project.archived) {
        result.push({ project, tasks: sortTasks(projectTasks) });
      } else {
        noProject.push(...projectTasks);
      }
    }
    if (noProject.length > 0) {
      result.unshift({ project: null, tasks: sortTasks(noProject) });
    }
    return result;
  }

  function groupTasksByDateAndProject(taskList: ITask[], projectList: IProject[]): { dateUID: string; dateLabel: string; groups: { project: IProject | null; tasks: ITask[] }[] }[] {
    const byDate = new Map<string, ITask[]>();
    for (const task of taskList) {
      const key = task.dateUID || "unassigned";
      const arr = byDate.get(key) || [];
      arr.push(task);
      byDate.set(key, arr);
    }
    const today = moment().format("YYYY-MM-DD");
    const todayUID = `day-${today}`;
    const sortedDates = Array.from(byDate.keys()).sort((a, b) => {
      if (a === "unassigned") return 1;
      if (b === "unassigned") return -1;
      if (a === todayUID) return -1;
      if (b === todayUID) return 1;
      const aDate = a.replace("day-", "");
      const bDate = b.replace("day-", "");
      const aIsFuture = aDate >= today;
      const bIsFuture = bDate >= today;
      if (aIsFuture && !bIsFuture) return -1;
      if (!aIsFuture && bIsFuture) return 1;
      if (aIsFuture && bIsFuture) return aDate.localeCompare(bDate);
      return bDate.localeCompare(aDate);
    });
    const result: { dateUID: string; dateLabel: string; groups: { project: IProject | null; tasks: ITask[] }[] }[] = [];
    for (const dateKey of sortedDates) {
      const dateTasks = byDate.get(dateKey)!;
      const label = dateKey === "unassigned" ? $t("tasks.panel.noDate") : formatDate(dateKey);
      const groups = groupTasksByProject(dateTasks, projectList);
      result.push({ dateUID: dateKey, dateLabel: label, groups });
    }
    return result;
  }

  function formatDate(dateUID: string): string {
    if (!dateUID) return $t("tasks.panel.dateNotSelected");
    const match = dateUID.match(/^(?:day|week|month)-(\d{4}-\d{2}-\d{2})/);
    if (match) return formatDayLabel(match[1], isMobile);
    return dateUID;
  }

  /** Full weekday date for the hero header ("Воскресенье, 20 декабря 2026" / "Sunday, December 20, 2026"). */
  function formatHeroDate(dateUID: string | null, loc: string): string {
    if (!dateUID) return $t("tasks.panel.allDates");
    const match = dateUID.match(/^(?:day|week|month)-(\d{4}-\d{2}-\d{2})/);
    if (!match) return dateUID;
    const m = moment(match[1], "YYYY-MM-DD", true);
    if (!m.isValid()) return dateUID;
    if (loc === "ru") {
      const s = m.format("dddd, D MMMM YYYY");
      return s.charAt(0).toUpperCase() + s.slice(1);
    }
    return m.format("dddd, MMMM D, YYYY");
  }

  function openCreateTask() {
    void import("./QuickAddModal").then(({ QuickAddModal }) => {
      const uid = $selectedDate;
      const match = uid ? /(\d{4}-\d{2}-\d{2})/.exec(uid) : null;
      const m = match ? moment(match[1], "YYYY-MM-DD", true) : moment();
      new QuickAddModal(appInstance, m.isValid() ? m : moment(), () => {
        /* list is store-driven */
      }, {
        onTaskCreated: () => {
          /* list is store-driven */
        },
      }).open();
    });
  }

  async function handleTaskDelete(task: ITask) {
    requestTaskDeletion(appInstance, task.id);
  }

  function toggleTaskStatus(task: ITask): "done" | "todo" {
    const newStatus = task.status === "done" ? "todo" : "done";
    updateTaskStatus(task.id, newStatus);
    if (newStatus === "todo") resetTaskTimer(task.id);
    return newStatus;
  }

  function handleRecurringNext(task: ITask): void {
    if (task.recurrence) createNextRecurringInstance(task.id);
  }

  async function handleTaskComplete(task: ITask) {
    const newStatus = toggleTaskStatus(task);
    if (newStatus === "done") handleRecurringNext(task);
  }

  function openProjectSettings() {
    new ProjectModal(appInstance).open();
  }

  function toggleMenu() {
    showMenu = !showMenu;
    if (!showMenu) {
      showRecurringRoot = false;
      recurringPanel = null;
    }
  }

  function closeMenu() {
    showMenu = false;
    showRecurringRoot = false;
    recurringPanel = null;
  }

  function toggleRecurringRoot() {
    showRecurringRoot = !showRecurringRoot;
    if (!showRecurringRoot) recurringPanel = null;
  }

  function showRecurringClear() {
    recurringPanel = recurringPanel === "clear" ? null : "clear";
  }

  function showRecurringEdit() {
    recurringPanel = recurringPanel === "edit" ? null : "edit";
  }

  function getRecurringParents(): ITask[] {
    return get(tasks).filter((t) => t.recurrence && !t.isRecurringInstance);
  }

  function clearRecurringAll() {
    const result = clearAllRecurringTasks();
    closeMenu();
    alert($t("tasks.panel.recurringCleared", { count: String(result.parentCount + result.instanceCount) }));
  }

  function clearRecurringByProj(projectId: string) {
    const result = clearRecurringByProject(projectId);
    closeMenu();
    alert($t("tasks.panel.recurringCleared", { count: String(result.parentCount + result.instanceCount) }));
  }

  function clearRecurringByTitle(title: string) {
    const result = clearRecurringByName(title);
    closeMenu();
    alert($t("tasks.panel.recurringCleared", { count: String(result.parentCount + result.instanceCount) }));
  }

  function editRecurringTask(task: ITask) {
    closeMenu();
    const modal = new TaskModal(
      appInstance,
      async (data) => {
        updateRecurringSeries(task.id, data);
      },
      task,
    );
    modal.open();
  }

  function getRecurringProjects(): IProject[] {
    const recurringParents = getRecurringParents();
    const projIds = new Set(recurringParents.map((t) => t.projectId).filter(Boolean));
    return get(projects).filter((p) => projIds.has(p.id));
  }

  function getRecurringNames(): string[] {
    return [...new Set(getRecurringParents().map((t) => t.title))];
  }

  let currentPluginVersion = "";
  let updatingPlugin = false;

  function getPluginInstance(): import("../main").default | undefined {
    return (appInstance as unknown as {
      plugins?: { getPlugin?: (id: string) => import("../main").default | undefined };
    }).plugins?.getPlugin?.("worklife-calendar");
  }

  onMount(() => {
    currentPluginVersion = getPluginInstance()?.manifest?.version || "";
  });

  async function openLatestRelease() {
    try {
      const latest = (await fetchLatestRelease()) ?? getCachedRelease();
      if (latest) {
        openPluginRelease(latest);
        return;
      }
    } catch {
      const cached = getCachedRelease();
      if (cached) {
        openPluginRelease(cached);
        return;
      }
    }
    window.open("https://github.com/AtinsS/WorkLife-Calendar-for-Obsidian/releases", "_blank", "noopener,noreferrer");
  }

  async function runPluginUpdate() {
    if (updatingPlugin) return;
    updatingPlugin = true;
    try {
      const plugin = getPluginInstance();
      if (!plugin) {
        new Notice(tRaw("settings.update.updateFailed"));
        return;
      }
      let latest: LatestRelease | null = null;
      try {
        latest = (await fetchLatestRelease()) ?? getCachedRelease();
      } catch {
        latest = getCachedRelease();
      }
      if (!latest) {
        new Notice(tRaw("settings.update.checkFailed"));
        return;
      }
      const current = plugin.manifest.version;
      if (compareVersions(latest.version, current) <= 0) {
        currentPluginVersion = current;
        pluginUpdateInfo.set({ version: null });
        new Notice(tRaw("settings.update.upToDate", { version: current }));
        return;
      }
      const result = await updatePluginNow(plugin, latest);
      if (result.ok) {
        currentPluginVersion = latest.version;
        new Notice(tRaw("settings.update.updateSuccess", { version: latest.version }));
        if (result.error === "reload-required") {
          new Notice(tRaw("settings.update.reloadRequired"));
        }
        pluginUpdateInfo.set({ version: null });
      } else {
        new Notice(`${tRaw("settings.update.updateFailed")}: ${result.error || ""}`);
      }
    } catch (e) {
      new Notice(`${tRaw("settings.update.updateFailed")}: ${errorMessage(e)}`);
    } finally {
      updatingPlugin = false;
    }
  }
</script>

<svelte:window on:click={closeMenu} />

<div class="task-tracker-panel task-v2" role="region" aria-label={$t("tasks.panel.title")}>
  {#if $pluginUpdateInfo.version}
    <div class="task-update-banner">
      <span class="task-update-text">{$t("settings.update.availableTitle", { version: $pluginUpdateInfo.version, current: currentPluginVersion })}</span>
      <div class="task-update-actions">
        <button
          type="button"
          class="task-update-btn"
          disabled={updatingPlugin}
          on:click={runPluginUpdate}
        >
          {updatingPlugin ? $t("settings.update.updating") : $t("settings.update.updateNow")}
        </button>
        <button
          type="button"
          class="task-update-btn task-update-btn-secondary"
          disabled={updatingPlugin}
          on:click={openLatestRelease}
        >
          {$t("settings.update.openRelease")}
        </button>
      </div>
    </div>
  {/if}

  <!-- ═══════ ROW 1: HERO HEADER (icon + date + day nav | progress + search + CTA + menu) ═══════ -->
  <header class="task-hero-header">
    <div class="task-hero-left">
      <div class="task-hero-badge" aria-hidden="true">
        <svg width="28" height="28" viewBox="0 0 28 28" fill="none">
          <circle cx="14" cy="14" r="10.5" stroke="currentColor" stroke-width="2.2" opacity="0.9"/>
          <path d="M9.2 14.2l3.2 3.2 6.4-7" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </div>
      <div class="task-hero-date-row">
        <span class="task-hero-date-icon" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
            <rect x="2" y="2.5" width="12" height="11.5" rx="2.5" stroke="currentColor" stroke-width="1.4"/>
            <path d="M5 1.5v2M11 1.5v2M2 6.2h12" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
          </svg>
        </span>
        {#if inboxMode}
          <span class="task-hero-date-text">{$t("tasks.kanban.inbox")}</span>
        {:else if currentDate}
          <button
            type="button"
            class="task-hero-date-btn"
            on:click={goToday}
            on:keydown={onDateKeydown}
            title={$t("tasks.panel.today")}
          >
            {formatHeroDate(currentDate, $locale)}
          </button>
          <div class="task-hero-nav">
            <button type="button" class="task-hero-nav-btn" on:click={prevDay} title={$t("tasks.panel.prevDay")} aria-label={$t("tasks.panel.prevDay")}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M10 3.5L5.5 8l4.5 4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </button>
            <button type="button" class="task-hero-nav-btn" on:click={nextDay} title={$t("tasks.panel.nextDay")} aria-label={$t("tasks.panel.nextDay")}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M6 3.5L10.5 8 6 12.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </button>
          </div>
        {:else}
          <span class="task-hero-date-text">{$t("tasks.panel.allDates")}</span>
          <button
            type="button"
            class="task-hero-date-btn task-hero-today-link"
            on:click={goToday}
            title={$t("tasks.panel.today")}
          >
            {$t("tasks.panel.today")}
          </button>
        {/if}
      </div>
    </div>

    <div class="task-hero-right">
      {#if totalCount > 0}
        <div class="task-hero-progress" title={doneCount + "/" + totalCount}>
          <div class="task-hero-progress-ring" aria-hidden="true">
            <svg width="28" height="28" viewBox="0 0 28 28" fill="none">
              <circle cx="14" cy="14" r="11" stroke="currentColor" stroke-width="2" opacity="0.85"/>
              <path d="M9.5 14.3l3 3 6-6.4" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </div>
          <div class="task-hero-progress-body">
            <span class="task-hero-progress-label">
              {$t("tasks.panel.progressSummary", { done: String(doneCount), total: String(totalCount) })}
            </span>
            <div class="task-hero-progress-bar">
              <div
                class="task-hero-progress-fill"
                style="width: {totalCount ? Math.round((doneCount / totalCount) * 100) : 0}%"
              ></div>
            </div>
          </div>
        </div>
      {/if}

      <div class="task-hero-search">
        <span class="task-hero-search-icon" aria-hidden="true">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
            <circle cx="7.2" cy="7.2" r="4.8" stroke="currentColor" stroke-width="1.5"/>
            <path d="M10.8 10.8l3 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
          </svg>
        </span>
        <input
          type="text"
          class="task-hero-search-input"
          placeholder={$t("tasks.panel.search")}
          bind:value={searchQuery}
        />
        {#if searchQuery}
          <button
            type="button"
            class="task-hero-search-clear"
            on:click={() => (searchQuery = "")}
            title={$t("tasks.panel.searchClear")}
            aria-label={$t("tasks.panel.searchClear")}
          >×</button>
        {/if}
      </div>

      <button type="button" class="task-hero-add-btn" on:click={openCreateTask} title={$t("tasks.modal.newTask")}>
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
        </svg>
        <span>{$t("tasks.modal.newTask")}</span>
      </button>

      <div class="task-tracker-menu-wrapper task-hero-menu">
        <button
          type="button"
          class="task-kebab-btn"
          class:active={showMenu}
          on:click|stopPropagation={toggleMenu}
          title={$t("tasks.panel.more")}
          aria-label={$t("tasks.panel.more")}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <circle cx="8" cy="3.2" r="1.4"/>
            <circle cx="8" cy="8" r="1.4"/>
            <circle cx="8" cy="12.8" r="1.4"/>
          </svg>
        </button>

        {#if showMenu}
          <!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
          <div class="task-tracker-dropdown" on:click|stopPropagation on:keydown|stopPropagation role="menu" tabindex="-1">
            <button
              type="button"
              class="task-tracker-dropdown-item"
              role="menuitem"
              on:click|stopPropagation={() => { openProjectSettings(); closeMenu(); }}
            >
              {$t("tasks.panel.menuProjects")}
            </button>
            <button
              type="button"
              class="task-tracker-dropdown-item"
              role="menuitem"
              on:click|stopPropagation={() => { showTimeLogs = true; closeMenu(); }}
            >
              {$t("tasks.panel.menuTimeLogs")}
            </button>
            <button
              type="button"
              class="task-tracker-dropdown-item"
              role="menuitem"
              on:click|stopPropagation={toggleRecurringRoot}
              aria-expanded={showRecurringRoot}
            >
              <span>{$t("tasks.panel.menuRecurringActions")}</span>
              <span class="submenu-arrow" class:rotated={showRecurringRoot}>▸</span>
            </button>
            {#if showRecurringRoot}
              <div class="task-tracker-submenu">
                <button type="button" class="task-tracker-dropdown-item" role="menuitem" on:click|stopPropagation={showRecurringClear}>
                  <span>{$t("tasks.panel.menuCleanRecurring")}</span>
                  <span class="submenu-arrow" class:rotated={recurringPanel === "clear"}>▸</span>
                </button>
                <button type="button" class="task-tracker-dropdown-item" role="menuitem" on:click|stopPropagation={showRecurringEdit}>
                  <span>{$t("tasks.panel.menuEditRecurring")}</span>
                  <span class="submenu-arrow" class:rotated={recurringPanel === "edit"}>▸</span>
                </button>
                {#if recurringPanel === "clear"}
                  <div class="task-tracker-submenu task-tracker-submenu-nested">
                    <button type="button" class="task-tracker-dropdown-item" role="menuitem" on:click|stopPropagation={clearRecurringAll}>{$t("tasks.panel.recurringAll")}</button>
                    {#each getRecurringProjects() as proj (proj.id)}
                      <button type="button" class="task-tracker-dropdown-item" role="menuitem" on:click|stopPropagation={() => clearRecurringByProj(proj.id)}>{proj.icon} {proj.name}</button>
                    {/each}
                    {#each getRecurringNames() as name (name)}
                      <button type="button" class="task-tracker-dropdown-item" role="menuitem" on:click|stopPropagation={() => clearRecurringByTitle(name)}>📝 {name}</button>
                    {/each}
                  </div>
                {:else if recurringPanel === "edit"}
                  <div class="task-tracker-submenu task-tracker-submenu-nested">
                    {#each getRecurringParents() as rtask (rtask.id)}
                      <button type="button" class="task-tracker-dropdown-item" role="menuitem" on:click|stopPropagation={() => editRecurringTask(rtask)}>🔄 {rtask.title}</button>
                    {/each}
                  </div>
                {/if}
              </div>
            {/if}
            {#if hasSidebar && !isMobile}
              <div class="task-tracker-dropdown-divider" role="separator"></div>
              <button
                type="button"
                class="task-tracker-dropdown-item"
                role="menuitem"
                on:click|stopPropagation={toggleProjectSidebar}
              >
                <span class="task-menu-toggle-label">{$t("tasks.panel.openSidebar")}</span>
                <span class="task-menu-switch" class:on={sidebarOpen} aria-hidden="true"></span>
              </button>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  </header>

  <!-- ═══════ ROW 2: PRIMARY ACTIONS (Все задачи | По времени / По приоритету) ═══════ -->
  <div class="task-mode-row">
    <div class="task-mode-group">
      <button
        type="button"
        class="task-mode-pill"
        class:active={showAllDates && !inboxMode}
        on:click={showAllTasksEverywhere}
        title={$t("tasks.panel.allTasks")}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M2.5 4h11M2.5 8h11M2.5 12h7.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
        </svg>
        <span>{$t("tasks.panel.allTasks")}</span>
        {#if allTasksPillBadge > 0}
          <span class="task-mode-badge">{allTasksPillBadge}</span>
        {/if}
      </button>

      <button
        type="button"
        class="task-mode-pill"
        class:active={sortMode === "priority"}
        on:click={toggleSortMode}
        title={sortMode === "time" ? $t("tasks.panel.sortByPriority") : $t("tasks.panel.sortByTime")}
      >
        {#if sortMode === "time"}
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="5.8" stroke="currentColor" stroke-width="1.5"/>
            <path d="M8 4.8v3.4l2.2 1.3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <span>{$t("tasks.panel.sortByTime")}</span>
        {:else}
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M8 3.2l4.2 5.4H3.8L8 3.2z" fill="currentColor" opacity="0.9"/>
            <path d="M8 8.6v4.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
          </svg>
          <span>{$t("tasks.panel.sortByPriority")}</span>
        {/if}
      </button>

      {#if activeProject}
        <button
          type="button"
          class="task-project-active-chip"
          style="--pc: {activeProject.color || 'var(--mcp-accent)'}"
          on:click={clearProjectFilter}
          title={$t("tasks.panel.allProjects")}
        >
          <span class="task-project-chip-dot"></span>
          <span>{activeProject.name}</span>
          <span class="task-chip-x" aria-hidden="true">×</span>
        </button>
      {/if}
    </div>
  </div>

  <!-- ═══════ ROW 3: MINI-KANBAN (STATUS TABS) ═══════ -->
  <KanbanTabs />

  <!-- ═══════ BODY: AI REVEAL + EVENTS + TASK CARDS + COMPLETION STATE ═══════ -->
  <div class="task-tracker-body">
    {#if activeReveal && activeRevealCount > 0}
      <div class="task-ai-reveal-bar" role="status">
        <span class="task-ai-reveal-text">
          {$t("tasks.panel.aiTasksRevealed", { count: String(activeRevealCount) })}
        </span>
        <div class="task-ai-reveal-actions">
          {#if !showAllDates && !inboxMode && allVaultTasksCount > activeRevealCount}
            <button
              type="button"
              class="task-ai-reveal-link"
              on:click={showAllTasksEverywhere}
            >
              {$t("tasks.panel.showAllTasksNow", { count: String(allVaultTasksCount) })}
            </button>
          {/if}
          <button
            type="button"
            class="task-ai-reveal-close"
            on:click={() => { dismissedRevealAt = activeReveal.at; }}
            title={$t("common.close")}
            aria-label={$t("common.close")}
          >×</button>
        </div>
      </div>
    {/if}

    {#if dayEvents.length > 0}
      <div class="task-tracker-events" role="region" aria-label={$t("tasks.panel.events")}>
        <div class="task-events-header">
          <span class="task-events-title">{$t("tasks.panel.events")}</span>
          <span class="task-events-count">{dayEvents.length}</span>
        </div>
        <div class="task-events-list">
          {#each dayEvents as ev (ev.key)}
            <div
              class="task-event-row"
              class:task-event-allday={ev.allDay}
              style="--event-color: {ev.color}"
              title={ev.tooltip}
            >
              <span class="task-event-dot" aria-hidden="true"></span>
              <span class="task-event-time">{ev.timeLabel}</span>
              <span class="task-event-title">{ev.title}</span>
              <span class="task-event-cal">{ev.calendarName}</span>
            </div>
          {/each}
        </div>
      </div>
    {/if}

    <div class="task-tracker-list">
      {#if filteredTasks.length === 0}
        {#if canCelebrateEmpty}
          <div class="task-tracker-empty-celebrate">
            <div class="celebrate-ring" aria-hidden="true">
              <span class="celebrate-spark spark-1">✦</span>
              <span class="celebrate-spark spark-2">✧</span>
              <span class="celebrate-spark spark-3">✦</span>
              <span class="celebrate-spark spark-4">✧</span>
              <div class="celebrate-circle">
                <svg width="32" height="32" viewBox="0 0 28 28" fill="none">
                  <path d="M7.5 14.5l4.5 4.5 8.8-9.2" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </div>
            </div>
            <div class="celebrate-title">{$t("tasks.panel.emptyDoneToday")}</div>
            <div class="celebrate-subtitle">{$t("tasks.panel.emptyDoneSubtitle")}</div>
            {#if hiddenByDateCount > 0}
              <button type="button" class="empty-cta" on:click={showAllTasksEverywhere}>
                {$t("tasks.panel.showAllTasksNow", { count: String(allVaultTasksCount) })}
              </button>
            {/if}
          </div>
        {:else}
          <div class="task-tracker-empty">
            <div class="empty-illustration">{inboxMode ? "📥" : "✅"}</div>
            <div class="empty-title">{inboxMode ? $t("tasks.kanban.inbox") : $t("tasks.panel.empty")}</div>
            <div class="empty-subtitle">
              {#if hiddenByFilterCount > 0}
                {$t("tasks.panel.emptyHiddenByFilter", { count: String(hiddenByFilterCount) })}
              {:else if inboxMode}
                {$t("tasks.panel.emptyInboxHint")}
              {:else if hiddenByDateCount > 0}
                {$t("tasks.panel.emptyHiddenByDate", { count: String(hiddenByDateCount) })}
              {:else}
                {$t("tasks.panel.emptyHint")}
              {/if}
            </div>
            {#if hiddenByFilterCount > 0}
              <button type="button" class="empty-cta" on:click={clearAllTaskFilters}>
                {$t("tasks.panel.resetFiltersShowAll", { count: String(allTasksForDate.length) })}
              </button>
            {:else if hiddenByDateCount > 0}
              <button type="button" class="empty-cta" on:click={showAllTasksEverywhere}>
                {$t("tasks.panel.showAllTasksNow", { count: String(allVaultTasksCount) })}
              </button>
            {:else}
              <button type="button" class="empty-cta" on:click={openCreateTask}>+ {$t("tasks.modal.newTask")}</button>
            {/if}
          </div>
        {/if}
      {:else if showAllDates && sortMode === "time"}
        {#each taskGroups as dateGroup (dateGroup.dateUID)}
          <div class="task-date-group-header">
            <span class="date-group-label">{dateGroup.dateLabel}</span>
          </div>
          {#each dateGroup.groups as group (dateGroup.dateUID + "-" + (group.project?.id || "none"))}
            {#each group.tasks as task (task.id)}
              <TaskItem {task} {appInstance} on:complete={(e) => handleTaskComplete(e.detail.task)} on:delete={(e) => handleTaskDelete(e.detail.task)} />
            {/each}
          {/each}
        {/each}
      {:else}
        {#each sortedDisplayTasks as task (task.id)}
          <TaskItem {task} {appInstance} on:complete={(e) => handleTaskComplete(e.detail.task)} on:delete={(e) => handleTaskDelete(e.detail.task)} />
        {/each}
      {/if}
    </div>
  </div>
</div>

{#if showTimeLogs}
  <TimeLogsModal onClose={() => (showTimeLogs = false)} />
{/if}
