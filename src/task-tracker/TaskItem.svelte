<script lang="ts">
  import { createEventDispatcher, onMount, onDestroy } from "svelte";
  import type { App } from "obsidian";
  import type { ITask, TaskStatus } from "./types";
  import { updateTaskStatus, resetTaskTimer, projects, activeTab, checklists, toggleChecklistItem, addChecklistItem, removeChecklistItem, updateChecklistItem } from "./stores";
  import { requestTaskDeletion } from "./taskDeletion";
  import { requestTaskEdit } from "./taskEdit";
  import { get } from "svelte/store";
  import { getActiveTimer, formatDuration, formatEstimate } from "./TimerManager";
  import { t } from "../i18n";
  import { locale } from "../i18n";
  import moment from "moment";

  export let task: ITask;
  export let appInstance: App;

  $: isWorkoutTask = task.kind === "workout" || !!task.workoutDayKey;

  const dispatch = createEventDispatcher();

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
    timerInterval = setInterval(updateTimerDisplay, 1000);
    updateTimerDisplay();
  });

  onDestroy(() => {
    if (timerInterval) clearInterval(timerInterval);
    if (mqlMobile && mqlHandler) mqlMobile.removeEventListener("change", mqlHandler);
  });

  // Checklist
  $: taskChecklistItems = $checklists.filter((c) => c.taskId === task.id).sort((a, b) => a.sortOrder - b.sortOrder);
  $: checklistDone = taskChecklistItems.filter((c) => c.checked).length;
  $: checklistTotal = taskChecklistItems.length;
  $: taskProject = task.projectId ? $projects.find((p) => p.id === task.projectId) : null;
  $: dateChipLabel = (() => {
    if (!task.dateUID) return "";
    const m = task.dateUID.match(/^day-(\d{4}-\d{2}-\d{2})/);
    if (!m) return "";
    const today = moment().format("YYYY-MM-DD");
    if (m[1] === today) return $t("tasks.panel.today");
    const dt = moment(m[1], "YYYY-MM-DD", true);
    if (!dt.isValid()) return "";
    return $locale === "ru" ? dt.format("D MMM") : dt.format("MMM D");
  })();
  let showChecklist = false;
  let newChecklistTitle = "";
  let showDescription = false;
  // Mobile: description always expanded
  $: if (isMobile) showDescription = true;
  // Inline title editing — draft avoids store round-trips that collapse the card
  let editingChecklistId: string | null = null;
  let editingChecklistTitle = "";

  function handleToggleChecklist(id: string) { toggleChecklistItem(id); }
  function handleAddChecklistItem() {
    const title = newChecklistTitle.trim();
    if (!title) return;
    addChecklistItem(task.id, title);
    newChecklistTitle = "";
  }
  function handleRemoveChecklistItem(id: string) { removeChecklistItem(id); }
  function startChecklistEdit(id: string, title: string) {
    editingChecklistId = id;
    editingChecklistTitle = title;
  }
  function commitChecklistEdit() {
    if (!editingChecklistId) return;
    const title = editingChecklistTitle.trim();
    if (title) updateChecklistItem(editingChecklistId, { title });
    editingChecklistId = null;
    editingChecklistTitle = "";
  }
  function cancelChecklistEdit() {
    editingChecklistId = null;
    editingChecklistTitle = "";
  }
  function focusChecklistInput(el: HTMLInputElement) {
    el.focus();
    el.select();
  }
  function onChecklistKeydown(e: Event) {
    const ke = e as KeyboardEvent;
    if (ke.key === "Escape") {
      ke.preventDefault();
      ke.stopPropagation();
      cancelChecklistEdit();
      return;
    }
    if (ke.key !== "Enter") {
      ke.stopPropagation();
      return;
    }
    ke.preventDefault();
    ke.stopPropagation();
    (ke.currentTarget as HTMLInputElement | null)?.blur();
  }

  function openNote(e: MouseEvent) {
    e.preventDefault();
    if (task.boundNotePath && appInstance) {
      appInstance.workspace.openLinkText(task.boundNotePath, "", true);
    }
  }

  // Timer
  let timerInterval: ReturnType<typeof setInterval> | null = null;
  let timerDisplay = "";

  function updateTimerDisplay() {
    const elapsed = getActiveTimer(task.id);
    if (elapsed !== null && elapsed > 0) {
      timerDisplay = formatDuration(elapsed + (task.totalWorkTime || 0));
    } else {
      timerDisplay = "";
    }
  }

  // Computed
  $: hasDeadline = !!task.deadline;
  $: scheduledTimePassed = (() => {
    if (!task.scheduledTime || task.status === "done" || task.status === "paused" || task.status === "progress") return false;
    const today = window.moment?.().format("YYYY-MM-DD");
    if (!today) return false;
    const taskDate = task.dateUID?.match(/^day-(\d{4}-\d{2}-\d{2})/)?.[1];
    if (taskDate !== today) return false;
    const [h, m] = task.scheduledTime.split(":").map(Number);
    const now = new Date();
    return now.getHours() > h || (now.getHours() === h && now.getMinutes() >= m);
  })();

  $: deadlineOverdue = (() => {
    if (!task.deadline || task.status === "done") return false;
    const match = task.deadline.match(/(\d{4}-\d{2}-\d{2})/);
    if (!match) return false;
    const deadline = new Date(match[1]);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return deadline < today;
  })();

  $: deadlineLabel = (() => {
    if (!task.deadline) return "";
    const match = task.deadline.match(/(\d{4}-\d{2}-\d{2})/);
    if (!match) return task.deadline;
    return new Date(match[1]).toLocaleDateString("ru-RU", { day: "numeric", month: "short" });
  })();

  $: hasEstimate = !!task.estimatedTime;
  $: hasActual = !!(task.totalWorkTime && task.totalWorkTime > 0);
  $: estimateOver = hasEstimate && hasActual && task.totalWorkTime > task.estimatedTime;
  $: isCarriedOver = !!task.carriedOverFrom && task.status !== "done";
  $: carriedOverLabel = (() => {
    if (!task.carriedOverFrom) return "";
    const m = task.carriedOverFrom.match(/^day-(\d{4}-\d{2}-\d{2})/);
    if (!m) return "";
    return new Date(m[1] + "T12:00:00").toLocaleDateString("ru-RU", { day: "numeric", month: "short" });
  })();

  function quickStatus(status: TaskStatus) {
    updateTaskStatus(task.id, status);
    if (status === "todo") resetTaskTimer(task.id);
  }

  function handleEdit() {
    // Recurring tasks ask "this task / whole series" — see taskEdit.ts
    requestTaskEdit(appInstance, task);
  }

  async function handleDelete() {
    // Recurring tasks ask "this occurrence / whole series" — see taskDeletion.ts
    requestTaskDeletion(appInstance, task.id);
  }

  // Actions menu
  let showActionsMenu = false;

  function openContextMenu(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    toggleActionsMenuAt(e.clientX, e.clientY);
  }

  function toggleActionsMenuAt(x: number, y: number) {
    closeActionsMenu();
    showActionsMenu = true;

    const el = document.createElement("div");
    el.className = "sch-ctx-overlay";
    const close = (e?: Event) => {
      e?.preventDefault();
      e?.stopPropagation();
      closeActionsMenu();
    };
    el.addEventListener("mousedown", close);
    el.addEventListener("click", close);
    el.addEventListener("contextmenu", close);

    const menu = document.createElement("div");
    menu.className = "task-actions-menu sch-float-menu";
    menu.style.position = "fixed";
    menu.style.zIndex = "9999";
    menu.style.top = `${Math.min(y, Math.max(8, window.innerHeight - 240))}px`;
    menu.style.left = `${Math.min(x, Math.max(8, window.innerWidth - 248))}px`;
    menu.style.bottom = "auto";
    menu.style.right = "auto";
    menu.style.maxHeight = "min(70vh, 480px)";
    menu.style.overflowY = "auto";

    const translate = get(t);
    type MenuItem = { label: string; action?: () => void; danger?: boolean } | { divider: true };
    const items: MenuItem[] = [];

    if (task.status === "done" || task.status === "failed") {
      items.push({ label: translate("tasks.item.returnToTodo"), action: () => { quickStatus("todo"); } });
      items.push({ label: translate("tasks.item.returnToWork"), action: () => { quickStatus("progress"); } });
      items.push({ divider: true });
      items.push({ label: showChecklist ? translate("tasks.item.hideSubtasks") : translate("tasks.item.subtasks"), action: () => { showChecklist = !showChecklist; } });
      items.push({ label: translate("tasks.item.delete"), action: () => { handleDelete(); }, danger: true });
    } else {
      if (task.status !== "progress" && task.status !== "paused")
        items.push({ label: translate("tasks.item.toWork"), action: () => { quickStatus("progress"); } });
      if (task.status === "progress")
        items.push({ label: translate("tasks.item.toPause"), action: () => { quickStatus("paused"); } });
      if (task.status === "paused")
        items.push({ label: translate("tasks.item.continue"), action: () => { quickStatus("progress"); } });
      items.push({ label: translate("tasks.item.markDone"), action: () => { dispatch("complete", { task }); } });
      items.push({ label: translate("tasks.item.markFailed"), action: () => { quickStatus("failed"); } });
      items.push({ divider: true });
      items.push({ label: showChecklist ? translate("tasks.item.hideSubtasks") : translate("tasks.item.subtasks"), action: () => { showChecklist = !showChecklist; } });
      items.push({ label: translate("tasks.item.edit"), action: () => { handleEdit(); } });
      items.push({ label: translate("tasks.item.delete"), action: () => { handleDelete(); }, danger: true });
    }

    for (const item of items) {
      if ("divider" in item && item.divider) {
        const d = document.createElement("div");
        d.style.height = "1px";
        d.style.background = "rgba(255,255,255,0.06)";
        d.style.margin = "4px 8px";
        menu.appendChild(d);
      } else if ("label" in item) {
        const btn = document.createElement("button");
        btn.textContent = item.label;
        btn.style.width = "100%";
        btn.style.textAlign = "left";
        btn.style.padding = "8px 12px";
        btn.style.border = "none";
        btn.style.background = "none";
        btn.style.color = item.danger ? "var(--mcp-danger)" : "var(--text-normal, var(--mcp-text))";
        btn.style.cursor = "pointer";
        btn.style.borderRadius = "6px";
        btn.style.transition = "background 0.15s";
        btn.addEventListener("mouseenter", () => { btn.style.background = "rgba(255,255,255,0.06)"; });
        btn.addEventListener("mouseleave", () => { btn.style.background = "none"; });
        btn.addEventListener("click", () => { item.action?.(); closeActionsMenu(); });
        menu.appendChild(btn);
      }
    }

    document.body.appendChild(el);
    document.body.appendChild(menu);
  }

  function toggleActionsMenu(e: MouseEvent) {
    e.stopPropagation();
    if (showActionsMenu) { closeActionsMenu(); return; }
    const btn = e.currentTarget as HTMLElement;
    const rect = btn.getBoundingClientRect();
    toggleActionsMenuAt(rect.right - 8, rect.bottom + 4);
  }

  function closeActionsMenu() {
    showActionsMenu = false;
    document
      .querySelectorAll(".task-actions-menu, .sch-ctx-overlay")
      .forEach((n) => n.remove());
  }

  onDestroy(() => {
    document
      .querySelectorAll(".task-actions-menu, .sch-ctx-overlay")
      .forEach((n) => n.remove());
  });
</script>

<div
  class="task-item"
  class:completed={task.status === "done"}
  class:failed={task.status === "failed"}
  class:carried-over={isCarriedOver}
  class:workout-session={isWorkoutTask}
  data-status={task.status}
  draggable={!isMobile}
  role="listitem"
  aria-label={task.title}
  style="--task-color: {taskProject?.color || 'var(--mcp-accent)'}; --pc: {taskProject?.color || 'var(--mcp-accent)'}"
  on:dragstart
  on:contextmenu={openContextMenu}
>
  <div class="task-item-row-main">
    <button
      type="button"
      class="task-status-btn status-{task.status}"
      on:click|stopPropagation={() => {
        if (task.status === "done" || task.status === "failed") {
          quickStatus("todo");
        } else {
          quickStatus("done");
        }
      }}
      title={task.status === "done" || task.status === "failed" ? $t("tasks.item.returnToTodo") : $t("tasks.item.markDone")}
    >
      {#if task.status === "todo"}
        <svg class="check-hover" width="13" height="13" viewBox="0 0 14 14" fill="none"><path d="M3 7.4l2.5 2.5 5.5-6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
      {:else if task.status === "progress"}
        <svg width="13" height="13" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.2" stroke="currentColor" stroke-width="1.4" opacity="0.5"/><path d="M7 3.8v3.4l2.3 1.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
      {:else if task.status === "done"}
        <svg width="13" height="13" viewBox="0 0 14 14" fill="none"><path d="M3 7.4l2.5 2.5 5.5-6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
      {:else if task.status === "failed"}
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M3.2 3.2l5.6 5.6M8.8 3.2L3.2 8.8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>
      {:else if task.status === "paused"}
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><rect x="3" y="2.4" width="2" height="7.2" rx="0.9" fill="currentColor"/><rect x="7" y="2.4" width="2" height="7.2" rx="0.9" fill="currentColor"/></svg>
      {/if}
    </button>

    <div class="task-main-text">
      {#if task.boundNotePath}
        <a class="task-title note-link" class:strikethrough={task.status === "done" || task.status === "failed"} href={task.boundNotePath} on:click|preventDefault={openNote}>{task.title}</a>
      {:else}
        <span class="task-title" class:strikethrough={task.status === "done" || task.status === "failed"}>{task.title}</span>
      {/if}

      <!-- Meta row under the title -->
      <div class="task-sub-row">
        {#if taskProject}
          <span class="task-project-chip" style="--pc:{taskProject.color}">
            <span class="task-project-folder" aria-hidden="true">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor">
                <path d="M2 4.2C2 3.54 2.54 3 3.2 3h2.9c.36 0 .7.16.93.44l.66.8h5.11c.66 0 1.2.54 1.2 1.2v5.36c0 .66-.54 1.2-1.2 1.2H3.2c-.66 0-1.2-.54-1.2-1.2V4.2z"/>
              </svg>
            </span>
            <span class="task-project-name">{taskProject.name}</span>
          </span>
        {/if}

        {#if task.priority}
          <span class="task-priority-pill priority-{task.priority}">
            {#if task.priority === "high"}{$t("tasks.priority.high")}{:else if task.priority === "medium"}{$t("tasks.priority.medium")}{:else}{$t("tasks.priority.low")}{/if}
          </span>
        {/if}

        {#if (taskProject || task.priority) && (dateChipLabel || task.scheduledTime || hasDeadline || hasEstimate || hasActual || task.boundNotePath || checklistTotal > 0 || task.recurrence || isWorkoutTask || task.isWorkTask || isCarriedOver || ($activeTab === "all" && task.status !== "done" && task.status !== "failed"))}
          <span class="task-meta-divider" aria-hidden="true"></span>
        {/if}

        {#if dateChipLabel}
          <span class="task-date-chip">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect x="2" y="2.8" width="12" height="11" rx="2.2" stroke="currentColor" stroke-width="1.35"/>
              <path d="M5 1.6v2M11 1.6v2M2 6.4h12" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/>
            </svg>
            <span>{dateChipLabel}</span>
          </span>
        {/if}

        {#if ($activeTab === "all" || $activeTab === "inbox") && task.status !== "done" && task.status !== "failed"}
          <span class="task-status-badge status-badge-{task.status}">
            {#if task.status === "todo"}{$t("tasks.tabs.todo")}{:else if task.status === "progress"}{$t("tasks.item.progress")}{:else if task.status === "paused"}{$t("tasks.item.paused")}{/if}
          </span>
        {/if}

        {#if isWorkoutTask}
          <span class="task-workout-badge">💪</span>
        {/if}

        {#if task.isWorkTask}
          <span class="task-work-badge">{$t("tasks.item.workBadge")}</span>
        {/if}

        {#if isCarriedOver}
          <span class="task-carried-over-badge">⚠ {carriedOverLabel}</span>
        {/if}

        {#if task.recurrence}
          <span class="task-recurring-icon" title={$t("tasks.item.recurring")}>🔄</span>
        {/if}

        {#if task.scheduledTime && task.status !== "done" && task.status !== "failed"}
          <span class="task-scheduled {scheduledTimePassed ? 'passed' : ''}">
            {scheduledTimePassed ? "⚠" : "🕐"} {task.scheduledTime}{#if task.endTime}–{task.endTime}{/if}
          </span>
        {:else if task.scheduledTime}
          <span class="task-scheduled {task.status}">{$t(task.status === "done" ? "tasks.item.done" : "tasks.item.failed")}</span>
        {/if}

        {#if hasDeadline && task.status !== "done" && task.status !== "failed"}
          <span class="task-deadline {deadlineOverdue ? 'overdue' : ''}">⏰ {deadlineLabel}</span>
        {/if}

        {#if timerDisplay}
          <span class="task-timer">⏱ {timerDisplay}</span>
        {:else if hasEstimate && !hasActual}
          <span class="task-estimate">⏱ {formatEstimate(task.estimatedTime)}</span>
        {:else if task.status === "done" && hasEstimate && hasActual}
          <span class="task-estimate-compare {estimateOver ? 'over' : 'under'}">
            ⏱ {formatEstimate(task.estimatedTime)} → ✓ {formatDuration(task.totalWorkTime)}
          </span>
        {:else if hasActual}
          <span class="task-timer total">⏱ {formatDuration(task.totalWorkTime)}</span>
        {/if}

        {#if task.boundNotePath}
          <button type="button" class="task-icon-btn task-link-btn" on:click|stopPropagation={openNote} title={task.boundNotePath}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
              <path d="M6.8 9.2a2.6 2.6 0 003.7 0l2.2-2.2a2.6 2.6 0 00-3.7-3.7l-.9.9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
              <path d="M9.2 6.8a2.6 2.6 0 00-3.7 0L3.3 9a2.6 2.6 0 003.7 3.7l.9-.9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </button>
        {/if}

        <button type="button" class="task-icon-btn" class:active={showChecklist} on:click|stopPropagation={() => showChecklist = !showChecklist} title={$t("tasks.item.checklist")}>
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            <rect x="2" y="2" width="12" height="12" rx="3" stroke="currentColor" stroke-width="1.4"/>
            <path d="M5.2 8.1l1.9 1.9 3.8-4.1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          {#if checklistTotal > 0}<span class="task-icon-count">{checklistDone}/{checklistTotal}</span>{/if}
        </button>

        {#if !isMobile && task.description}
          <button type="button" class="task-icon-btn" class:active={showDescription} on:click|stopPropagation={() => showDescription = !showDescription} title={$t("tasks.item.description")}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
              <rect x="2" y="2" width="12" height="12" rx="2.5" stroke="currentColor" stroke-width="1.35"/>
              <path d="M4.8 6h6.4M4.8 9.5h4.6" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/>
            </svg>
          </button>
        {/if}
      </div>
    </div>

    <div class="task-actions-dropdown">
      <button type="button" class="task-actions-toggle" on:click={toggleActionsMenu} title={$t("tasks.panel.more")} aria-label={$t("tasks.panel.more")}>
        <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <circle cx="3.2" cy="8" r="1.35"/>
          <circle cx="8" cy="8" r="1.35"/>
          <circle cx="12.8" cy="8" r="1.35"/>
        </svg>
      </button>
    </div>
  </div>

  {#if showDescription && task.description}
    <div class="wf-task-description">{task.description}</div>
  {/if}

  {#if showChecklist}
    <div class="checklist-section" on:click|stopPropagation on:keydown|stopPropagation>
      {#each taskChecklistItems as item (item.id)}
        <div class="checklist-item" class:checked={item.checked} class:editing={editingChecklistId === item.id}>
          <button
            type="button"
            class="check-box"
            class:checked={item.checked}
            role="checkbox"
            aria-checked={item.checked}
            on:click|stopPropagation={() => handleToggleChecklist(item.id)}
          >
            {#if item.checked}
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M2 5.2L4.2 7.4 8 2.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
            {/if}
          </button>
          {#if editingChecklistId === item.id}
            <input
              type="text"
              class="checklist-title checklist-title-input"
              bind:value={editingChecklistTitle}
              use:focusChecklistInput
              on:click|stopPropagation
              on:keydown|stopPropagation={onChecklistKeydown}
              on:blur={commitChecklistEdit}
            />
          {:else}
            <span
              class="checklist-title"
              class:strike={item.checked}
              role="button"
              tabindex="0"
              on:click|stopPropagation={() => startChecklistEdit(item.id, item.title)}
              on:keydown|stopPropagation={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); startChecklistEdit(item.id, item.title); } }}
            >{item.title}</span>
          {/if}
          <button class="checklist-remove" on:click|stopPropagation={() => handleRemoveChecklistItem(item.id)} title={$t("common.delete")}>✕</button>
        </div>
      {/each}
      <div class="checklist-add">
        <input type="text" placeholder={$t("tasks.item.checklistNew")} bind:value={newChecklistTitle} on:keydown|stopPropagation={(e) => { if (e.key === "Enter") { e.preventDefault(); handleAddChecklistItem(); } }} on:click|stopPropagation />
        <button on:click|stopPropagation={handleAddChecklistItem}>+</button>
      </div>
    </div>
  {/if}
</div>
