import { momentFn, type Moment } from "../utils/moment";
import type {
  ICalendarSource,
  IDayMetadata,
} from "obsidian-calendar-ui";
import { getDateUID } from "obsidian-daily-notes-interface";
import { get } from "svelte/store";

import { tasks } from "./stores";
import { dateStrFromUID, sameCalendarDayUID } from "./freeSlot";
import type { ITask } from "./types";

// --- Cached lookup to avoid N store reads per render ---
let cachedTasks: ITask[] = [];
let cachedMap: Map<string, ITask[]> = new Map<string, ITask[]>();
let cachedTodayUID = "";
let lastTodayCheck = 0;

function getTodayUID(): string {
  const now = Date.now();
  // Re-compute only once per second (enough for calendar render)
  if (!cachedTodayUID || now - lastTodayCheck > 1000) {
    cachedTodayUID = getDateUID(momentFn(), "day");
    lastTodayCheck = now;
  }
  return cachedTodayUID;
}

function getTaskMap(): Map<string, ITask[]> {
  const current = get(tasks);
  if (current !== cachedTasks) {
    cachedTasks = current;
    cachedMap = new Map<string, ITask[]>();
    for (const t of current) {
      // Index by normalized calendar day so "day-YYYY-MM-DD" and "day-YYYY-MM-DDT..." both match
      const dayKey = dateStrFromUID(t.dateUID) || t.dateUID;
      const arr = cachedMap.get(dayKey);
      if (arr) {
        arr.push(t);
      } else {
        cachedMap.set(dayKey, [t]);
      }
      // Also index by deadline date if different
      if (t.deadline && !sameCalendarDayUID(t.deadline, t.dateUID) && t.status !== "done") {
        const dlKey = dateStrFromUID(t.deadline) || t.deadline;
        const dArr = cachedMap.get(dlKey);
        if (dArr) {
          dArr.push(t);
        } else {
          cachedMap.set(dlKey, [t]);
        }
      }
    }
  }
  return cachedMap;
}

function getMetadataForDate(dateUID: string): IDayMetadata {
  const map = getTaskMap();
  const dayKey = dateStrFromUID(dateUID) || dateUID;
  const dateTasks = map.get(dayKey);

  if (!dateTasks || dateTasks.length === 0) {
    return {};
  }

  let uncompletedCount = 0;
  let completedCount = 0;
  let hasDeadlineOnDate = false;
  for (const t of dateTasks) {
    if (t.completed) {
      completedCount++;
    } else {
      uncompletedCount++;
    }
    if (t.deadline && sameCalendarDayUID(t.deadline, dateUID) && t.status !== "done") {
      hasDeadlineOnDate = true;
    }
  }

  const allCompleted = uncompletedCount === 0 && completedCount > 0;
  const todayUID = getTodayUID();
  const isPast = dateUID < todayUID;
  const hasOverdue = isPast && uncompletedCount > 0;

  const classes: string[] = [];
  let badgeValue: string;

  if (allCompleted) {
    badgeValue = "\u2713";
    classes.push("all-completed");
  } else {
    badgeValue = uncompletedCount > 9 ? "9+" : String(uncompletedCount);
  }

  if (hasOverdue) {
    classes.push("has-overdue");
  }

  if (hasDeadlineOnDate) {
    classes.push("has-deadline");
  }

  classes.push("has-task-tracker-tasks");

  return {
    dataAttributes: {
      "data-task-count": badgeValue,
    },
    classes,
  };
}

export const taskDotSource: ICalendarSource = {
  getDailyMetadata: (date: Moment): Promise<IDayMetadata> => {
    const dateUID = getDateUID(date, "day");
    return Promise.resolve(getMetadataForDate(dateUID));
  },
  getWeeklyMetadata: (date: Moment): Promise<IDayMetadata> => {
    const dateUID = getDateUID(date, "week");
    return Promise.resolve(getMetadataForDate(dateUID));
  },
};
