<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import moment from "moment";
  import type { App } from "obsidian";
  import { getDateUID } from "obsidian-daily-notes-interface";
  import { get } from "svelte/store";
  import type { IHabit } from "./types";
  import {
    habits,
    habitLogs,
    addHabit,
    updateHabit,
    removeHabit,
    toggleHabitCompletion,
    isHabitCompletedOnDate,
    calculateStreak,
    getHabitStats,
  } from "./stores";
  import { selectedDate } from "../task-tracker/stores";
  import HabitItem from "./HabitItem.svelte";
  import { HabitModal } from "./HabitModal";
  import { t, locale } from "../i18n";
  import { app } from "../stores/appStore";
  import { VIEW_TYPE_HABIT_ANALYTICS } from "../constants";

  export let appInstance: App;
  export let showAnalytics: boolean = false;

  let isMobile = typeof window !== "undefined" && window.innerWidth <= 768;
  let mqlMobile: MediaQueryList | null = null;
  let mqlHandler: ((e: MediaQueryListEvent) => void) | null = null;

  onMount(() => {
    if (typeof window !== "undefined" && window.matchMedia) {
      mqlMobile = window.matchMedia("(max-width: 768px)");
      isMobile = mqlMobile.matches;
      mqlHandler = (e: MediaQueryListEvent) => {
        isMobile = e.matches;
      };
      mqlMobile.addEventListener("change", mqlHandler);
    }
  });

  onDestroy(() => {
    if (mqlMobile && mqlHandler) {
      mqlMobile.removeEventListener("change", mqlHandler);
    }
  });

  $: currentDate = $selectedDate;
  $: dateStr = extractDateStr(currentDate);
  $: activeHabits = $habits.filter((h) => {
    if (h.archived) return false;
    // Workout-streak habit is always visible (display-only, auto-completed).
    if (h.projectId === "workout-streak" || h.locked) return true;
    const m = moment(dateStr, "YYYY-MM-DD");
    if (h.frequency === "weekly" && h.customDays && h.customDays.length > 0) {
      const dayOfWeek = m.day(); // 0=Sun
      return h.customDays.includes(dayOfWeek);
    }
    if (h.frequency === "monthly") {
      const dayOfMonth = m.date();
      return dayOfMonth === (h.monthlyDay || 1);
    }
    return true;
  });

  $: doneCount = (() => {
    $habitLogs;
    let n = 0;
    for (const h of activeHabits) {
      if (isHabitCompletedOnDate(h.id, dateStr)) n++;
    }
    return n;
  })();
  $: totalCount = activeHabits.length;

  $: totalStreak = (() => {
    $habitLogs;
    let total = 0;
    for (const h of activeHabits) {
      total += calculateStreak(h.id);
    }
    return total;
  })();

  function extractDateStr(dateUID: string): string {
    if (!dateUID) return moment().format("YYYY-MM-DD");
    const match = dateUID.match(/^(?:day|week)-(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : moment().format("YYYY-MM-DD");
  }

  function formatHeroDate(str: string, loc: string): string {
    const m = moment(str, "YYYY-MM-DD", true);
    if (!m.isValid()) return str;
    if (loc === "ru") {
      const s = m.format("dddd, D MMMM YYYY");
      return s.charAt(0).toUpperCase() + s.slice(1);
    }
    return m.format("dddd, MMMM D, YYYY");
  }

  function shiftDay(delta: number): void {
    const m = moment(dateStr, "YYYY-MM-DD", true).add(delta, "day");
    selectedDate.set(getDateUID(m, "day"));
  }

  function prevDay(): void {
    shiftDay(-1);
  }

  function nextDay(): void {
    shiftDay(1);
  }

  function goToday(): void {
    selectedDate.set(getDateUID(moment(), "day"));
  }

  function openCreateHabit() {
    const modal = new HabitModal(appInstance, (habitData) => {
      addHabit({
        ...habitData,
        sortOrder: activeHabits.length,
      } as Omit<IHabit, "id" | "createdAt">);
    });
    modal.open();
  }

  function handleToggle(event: CustomEvent<{ habit: IHabit }>) {
    const habit = event.detail.habit;
    toggleHabitCompletion(habit.id, dateStr, habit.targetCount || 1);
  }

  function handleEdit(event: CustomEvent<{ habit: IHabit }>) {
    const modal = new HabitModal(
      appInstance,
      (changes) => {
        updateHabit(event.detail.habit.id, changes);
      },
      event.detail.habit
    );
    modal.open();
  }

  function handleDelete(event: CustomEvent<{ habit: IHabit }>) {
    removeHabit(event.detail.habit.id);
  }

  // Mini-analytics
  $: habitStats = showAnalytics
    ? activeHabits.map((h) => ({ habit: h, stats: getHabitStats(h.id) }))
    : [];

  function openAnalytics(): void {
    const appRef = get(app) as App;
    if (!appRef) return;
    const existing = appRef.workspace.getLeavesOfType(VIEW_TYPE_HABIT_ANALYTICS);
    if (existing.length) {
      appRef.workspace.revealLeaf(existing[0]);
      return;
    }
    const leaf = appRef.workspace.getLeaf("tab");
    if (leaf) {
      leaf.setViewState({ type: VIEW_TYPE_HABIT_ANALYTICS, active: true });
      appRef.workspace.revealLeaf(leaf);
    }
  }

  $: streakLabel = $t("habits.panel.streak");
  $: rateLabel = $t("habits.panel.rate");
</script>

<div class="habit-tracker-panel habit-v2" class:is-mobile={isMobile} role="region" aria-label={$t("habits.panel.title")}>
  <!-- ═══════ ROW 1: HERO HEADER (matching TaskPanel.svelte) ═══════ -->
  <header class="task-hero-header habit-hero-header">
    <div class="task-hero-left">
      <div class="task-hero-badge habit-hero-badge" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none">
          <path d="M10.5 2.2c.3 2.4-1 3.9-2.5 5.3C6.2 9.2 4.5 10.8 4.5 13.3a5.5 5.5 0 0011 0c0-2.2-1.1-4.4-2.8-6.1-.1 1.1-.6 1.9-1.4 2.4.2-2.4-.5-5-0.8-7.4z" fill="currentColor" opacity="0.92"/>
        </svg>
      </div>

      <div class="task-hero-date-row">
        <span class="task-hero-date-icon" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
            <rect x="2" y="2.5" width="12" height="11.5" rx="2.5" stroke="currentColor" stroke-width="1.4"/>
            <path d="M5 1.5v2M11 1.5v2M2 6.2h12" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
          </svg>
        </span>
        <button
          type="button"
          class="task-hero-date-btn"
          on:click={goToday}
          title={$t("tasks.panel.today")}
        >
          {formatHeroDate(dateStr, $locale)}
        </button>
        <div class="task-hero-nav">
          <button type="button" class="task-hero-nav-btn" on:click={prevDay} title={$t("tasks.panel.prevDay")} aria-label={$t("tasks.panel.prevDay")}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M10 3.5L5.5 8l4.5 4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
          <button type="button" class="task-hero-nav-btn" on:click={nextDay} title={$t("tasks.panel.nextDay")} aria-label={$t("tasks.panel.nextDay")}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M6 3.5L10.5 8 6 12.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </div>
      </div>
    </div>

    <div class="task-hero-right">
      {#if totalCount > 0}
        <div class="task-hero-progress" title={doneCount + "/" + totalCount}>
          <div class="task-hero-progress-ring" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 28 28" fill="none">
              <circle cx="14" cy="14" r="11" stroke="currentColor" stroke-width="2" opacity="0.85"/>
              <path d="M9.5 14.3l3 3 6-6.4" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </div>
          <div class="task-hero-progress-body">
            <span class="task-hero-progress-label">
              {$t("habits.panel.progressSummary", { done: String(doneCount), total: String(totalCount) })}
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

      {#if totalStreak > 0}
        <div class="habit-hero-streak-pill" title={streakLabel}>
          <span aria-hidden="true">🔥</span>
          <span>{totalStreak}</span>
        </div>
      {/if}

      <button type="button" class="task-hero-add-btn" on:click={openCreateHabit} title={$t("habits.modal.newHabit")}>
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
        </svg>
        <span>{$t("habits.modal.newHabit")}</span>
      </button>
    </div>
  </header>

  <!-- ═══════ BODY: HABIT CARDS + COMPLETION STATE ═══════ -->
  <div class="habit-tracker-list">
    {#if activeHabits.length === 0}
      <div class="task-tracker-empty">
        <div class="empty-illustration">🔥</div>
        <div class="empty-title">{$t("habits.panel.empty")}</div>
        <button class="empty-cta" on:click={openCreateHabit}>+ {$t("habits.modal.newHabit")}</button>
      </div>
    {:else}
      {#each activeHabits as habit (habit.id)}
        <HabitItem
          {habit}
          date={dateStr}
          on:toggle={handleToggle}
          on:edit={handleEdit}
          on:delete={handleDelete}
        />
      {/each}
      {#if totalCount > 0 && doneCount === totalCount}
        <div class="task-tracker-empty-celebrate">
          <div class="celebrate-ring" aria-hidden="true">
            <span class="celebrate-spark spark-1">✦</span>
            <span class="celebrate-spark spark-2">✧</span>
            <span class="celebrate-spark spark-3">✦</span>
            <span class="celebrate-spark spark-4">✧</span>
            <div class="celebrate-circle">
              <svg width="22" height="22" viewBox="0 0 28 28" fill="none">
                <path d="M7.5 14.5l4.5 4.5 8.8-9.2" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </div>
          </div>
          <div class="celebrate-title">{$t("habits.panel.emptyDoneToday")}</div>
          <div class="celebrate-subtitle">{$t("habits.panel.emptyDoneSubtitle")}</div>
        </div>
      {/if}
    {/if}
  </div>

  {#if showAnalytics && habitStats.length > 0}
    <div class="habit-mini-analytics">
      <div class="habit-mini-analytics-header">
        <span class="habit-mini-analytics-title">{$t("habits.panel.details")}</span>
        <button type="button" class="task-hero-date-btn habit-analytics-link" on:click|stopPropagation={openAnalytics}>
          {$t("habits.panel.detailsBtn")} →
        </button>
      </div>
      <div class="habit-mini-stats">
        {#each habitStats as { habit, stats } (habit.id)}
          <div class="habit-mini-stat" style="--hc:{habit.color}">
            <span class="habit-mini-stat-icon">{habit.icon || "📌"}</span>
            <span class="habit-mini-stat-name">{habit.title}</span>
            <span class="habit-mini-stat-val" title={streakLabel}>
              🔥 {stats.currentStreak}
            </span>
            <span class="habit-mini-stat-val" title={rateLabel}>
              {stats.completionRate}%
            </span>
          </div>
        {/each}
      </div>
    </div>
  {/if}
</div>
