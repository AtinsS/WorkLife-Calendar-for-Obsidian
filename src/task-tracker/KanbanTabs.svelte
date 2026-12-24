<script lang="ts">
  import type { TaskStatus } from "./types";
  import { tasks, activeTab, selectedDate, taskFilter } from "./stores";
  import { sameCalendarDayUID } from "./freeSlot";
  import { t } from "../i18n";

  $: currentDate = $selectedDate;

  $: counts = (() => {
    const result = { all: 0, todo: 0, progress: 0, paused: 0, done: 0, failed: 0 };
    for (const task of $tasks) {
      // Undated tasks live in the Inbox corner mode — not in day status tabs.
      if (!task.dateUID || !/(\d{4}-\d{2}-\d{2})/.test(task.dateUID)) continue;
      if (currentDate && !sameCalendarDayUID(task.dateUID, currentDate)) continue;
      if ($taskFilter.projectId && task.projectId !== $taskFilter.projectId) continue;
      if (task.status === "done") {
        result.done++;
      } else if (task.status === "failed") {
        result.failed++;
      } else if (task.status === "todo") {
        result.todo++;
      } else if (task.status === "progress") {
        result.progress++;
      } else if (task.status === "paused") {
        result.paused++;
      }
      // «Все» — все статусы: и выполненные, и невыполненные
      result.all++;
    }
    return result;
  })();

  $: tabs = [
    { key: "all" as TaskStatus, kind: "list" as const, label: $t("tasks.kanban.all") },
    { key: "todo" as TaskStatus, kind: "dot" as const, label: $t("tasks.kanban.todo") },
    { key: "progress" as TaskStatus, kind: "dot" as const, label: $t("tasks.kanban.progress") },
    { key: "paused" as TaskStatus, kind: "dot" as const, label: $t("tasks.kanban.paused") },
    { key: "done" as TaskStatus, kind: "check" as const, label: $t("tasks.kanban.done") },
    { key: "failed" as TaskStatus, kind: "cross" as const, label: $t("tasks.kanban.failed") },
  ];

  function setTab(tab: TaskStatus) {
    activeTab.set(tab);
  }
</script>

<div class="task-status-row">
  <div class="task-status-pills" role="tablist" aria-label={$t("tasks.panel.title")}>
    {#each tabs as tab (tab.key)}
      <button
        type="button"
        role="tab"
        aria-selected={$activeTab === tab.key}
        class="task-status-pill status-{tab.key}"
        class:active={$activeTab === tab.key}
        on:click={() => setTab(tab.key)}
      >
        <span class="task-status-pill-icon" aria-hidden="true">
          {#if tab.kind === "list"}
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
              <path d="M2.5 4h11M2.5 8h11M2.5 12h7.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
            </svg>
          {:else if tab.kind === "dot"}
            <span class="task-status-dot dot-{tab.key}"></span>
          {:else if tab.kind === "check"}
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
              <rect x="1.8" y="1.8" width="12.4" height="12.4" rx="3.2" stroke="currentColor" stroke-width="1.5"/>
              <path d="M4.8 8.2l2.1 2.1 4.3-4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          {:else}
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
              <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
            </svg>
          {/if}
        </span>
        <span class="task-status-pill-label">{tab.label}</span>
        {#if counts[tab.key] > 0}
          <span class="task-status-pill-count">{counts[tab.key]}</span>
        {/if}
      </button>
    {/each}
  </div>
</div>
