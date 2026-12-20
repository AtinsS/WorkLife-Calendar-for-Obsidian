<script lang="ts">
  import { createEventDispatcher, onDestroy } from "svelte";
  import { get } from "svelte/store";
  import type { IHabit } from "./types";
  import {
    habitLogs,
    isHabitCompletedOnDate,
    calculateStreak,
    getHabitCountOnDate,
    getHabitProgressOnDate,
    isHabitManualLocked,
  } from "./stores";
  import { t } from "../i18n";

  export let habit: IHabit;
  export let date: string;

  $: isWorkoutStreak = habit.projectId === "workout-streak";
  $: isLocked = isHabitManualLocked(habit);

  const dispatch = createEventDispatcher();

  let isCompleted = false;
  let streak = 0;
  let currentCount = 0;
  let targetCount = 1;
  let progressState = 0; // 0=not done, 2=100%
  let showActionsMenu = false;

  $: _logs = $habitLogs;
  $: {
    _logs;
    isCompleted = isHabitCompletedOnDate(habit.id, date);
    currentCount = getHabitCountOnDate(habit.id, date);
    targetCount = habit.targetCount || 1;
    progressState = getHabitProgressOnDate(habit.id, date);
  }
  $: {
    _logs;
    streak = calculateStreak(habit.id);
  }

  $: progress = targetCount > 1 ? Math.min(currentCount / targetCount, 1) : 0;
  $: isMultiTarget = targetCount > 1;
  $: freqLabel =
    habit.frequency === "weekly"
      ? $t("habits.modal.frequencyWeekly")
      : habit.frequency === "monthly"
        ? $t("habits.modal.frequencyMonthly")
        : $t("habits.modal.frequencyDaily");

  function toggle() {
    if (isLocked) return;
    dispatch("toggle", { habit });
  }

  function handleEdit() {
    dispatch("edit", { habit });
  }

  function handleDelete() {
    dispatch("delete", { habit });
  }

  function openContextMenu(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    toggleActionsMenuAt(e.clientX, e.clientY);
  }

  function toggleActionsMenu(e: MouseEvent) {
    e.stopPropagation();
    if (showActionsMenu) {
      closeActionsMenu();
      return;
    }
    const btn = e.currentTarget as HTMLElement;
    const rect = btn.getBoundingClientRect();
    toggleActionsMenuAt(rect.right - 8, rect.bottom + 4);
  }

  function closeActionsMenu() {
    showActionsMenu = false;
    document
      .querySelectorAll(".habit-actions-menu, .sch-ctx-overlay")
      .forEach((n) => n.remove());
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
    menu.className = "habit-actions-menu sch-float-menu";
    menu.style.position = "fixed";
    menu.style.zIndex = "9999";
    menu.style.top = `${Math.min(y, Math.max(8, window.innerHeight - 140))}px`;
    menu.style.left = `${Math.min(x, Math.max(8, window.innerWidth - 220))}px`;
    menu.style.bottom = "auto";
    menu.style.right = "auto";

    const translate = get(t);
    const items: Array<{ label: string; action: () => void; danger?: boolean }> = [];

    if (!(isCompleted && !isMultiTarget)) {
      items.push({ label: translate("habits.item.edit"), action: handleEdit });
    }
    items.push({ label: translate("habits.item.delete"), action: handleDelete, danger: true });

    for (const item of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = item.label;
      btn.style.width = "100%";
      btn.style.textAlign = "left";
      btn.style.padding = "8px 12px";
      btn.style.border = "none";
      btn.style.background = "none";
      btn.style.color = item.danger ? "var(--mcp-danger)" : "var(--text-normal, var(--mcp-text))";
      btn.style.cursor = "pointer";
      btn.style.borderRadius = "6px";
      btn.addEventListener("mouseenter", () => { btn.style.background = "rgba(255,255,255,0.06)"; });
      btn.addEventListener("mouseleave", () => { btn.style.background = "none"; });
      btn.addEventListener("click", () => { item.action(); closeActionsMenu(); });
      menu.appendChild(btn);
    }

    document.body.appendChild(el);
    document.body.appendChild(menu);
  }

  onDestroy(() => {
    document
      .querySelectorAll(".habit-actions-menu, .sch-ctx-overlay")
      .forEach((n) => n.remove());
  });

  function handleKeydown(e: KeyboardEvent) {
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable)
    ) {
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggle();
    } else if (e.key === "Delete") {
      e.preventDefault();
      handleDelete();
    } else if (e.key === "e" || e.key === "E") {
      e.preventDefault();
      handleEdit();
    }
  }
</script>

<!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
<!-- svelte-ignore a11y-aria-activedescendant-has-tabindex -->
<!-- svelte-ignore a11y-no-noninteractive-tabindex -->
<div
  class="habit-item"
  class:completed={isCompleted && !isMultiTarget}
  class:multi-target={isMultiTarget}
  class:fully-done={isMultiTarget && currentCount >= targetCount}
  class:workout-streak={isWorkoutStreak}
  class:locked={isLocked}
  on:keydown={handleKeydown}
  on:contextmenu={openContextMenu}
  tabindex="0"
  role="group"
  style="--habit-color: {habit.color}; --progress: {progress}"
  aria-label={habit.title}
>
  <div class="habit-item-row-main">
    <button
      type="button"
      class="habit-check-btn"
      class:checked={isCompleted}
      class:partial={isMultiTarget && currentCount > 0 && currentCount < targetCount}
      class:full={isMultiTarget && currentCount >= targetCount}
      disabled={isLocked}
      on:click|stopPropagation={toggle}
      aria-label={isLocked ? $t("habits.item.autoOnly") : isCompleted ? $t("habits.item.undo") : $t("habits.item.markDone")}
      title={isLocked ? $t("habits.item.autoOnly") : isCompleted ? $t("habits.item.undo") : $t("habits.item.markDone")}
    >
      {#if isMultiTarget}
        <span class="habit-check-count">{currentCount}</span>
      {:else if progressState === 2}
        <svg width="11" height="11" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path d="M3 7.4l2.5 2.5 5.5-6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      {:else}
        <svg class="habit-check-hover" width="11" height="11" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path d="M3 7.4l2.5 2.5 5.5-6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      {/if}
    </button>

    <div class="habit-main-text">
      <div class="habit-title-line">
        {#if habit.icon}
          <span class="habit-icon" aria-hidden="true">{habit.icon}</span>
        {/if}
        <span class="habit-title" class:completed-text={isCompleted && !isMultiTarget}>
          {habit.title}
        </span>
      </div>

      <div class="habit-sub-row">
        <span class="habit-freq-chip">{freqLabel}</span>

        {#if isMultiTarget}
          <span class="habit-progress-chip" class:done={currentCount >= targetCount}>
            {currentCount}/{targetCount}
          </span>
        {/if}

        {#if streak > 0}
          <span class="habit-streak">
            <span class="streak-fire" aria-hidden="true">🔥</span>
            <span>{streak}</span>
          </span>
        {/if}

        {#if isLocked}
          <span class="habit-auto-badge" title={$t("habits.item.autoOnly")}>
            {$t("habits.panel.autoBadge")}
          </span>
        {/if}
      </div>
    </div>

    <div class="habit-actions-dropdown">
      <button
        type="button"
        class="habit-actions-toggle"
        on:click={toggleActionsMenu}
        title={$t("tasks.panel.more")}
        aria-label={$t("tasks.panel.more")}
      >
        <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <circle cx="3.2" cy="8" r="1.35"/>
          <circle cx="8" cy="8" r="1.35"/>
          <circle cx="12.8" cy="8" r="1.35"/>
        </svg>
      </button>
    </div>
  </div>
</div>
