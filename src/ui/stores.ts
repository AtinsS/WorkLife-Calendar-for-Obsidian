import type { Moment } from "moment";
import { normalizePath, TFolder, TFile, Vault } from "obsidian";
import {
  appHasWeeklyNotesPluginLoaded,
  getDateUID,
  getDailyNoteSettings,
  getWeeklyNoteSettings,
} from "obsidian-daily-notes-interface";
import { writable } from "svelte/store";

import { defaultSettings, ISettings } from "src/settings";

import { getDateUIDFromFile } from "./utils";

type VaultHostWindow = Window & {
  app?: {
    vault?: Vault;
  };
};

function resolveNotesFolder(vault: Vault, rawFolder: string): TFolder | null {
  const trimmed = (rawFolder || "").trim();
  if (!trimmed || trimmed === "/" || trimmed === ".") {
    const root = vault.getAbstractFileByPath("") ?? vault.getRoot?.();
    return root instanceof TFolder ? root : null;
  }
  const normalized = normalizePath(trimmed);
  if (!normalized || normalized === "/" || normalized === ".") {
    const root = vault.getAbstractFileByPath("") ?? vault.getRoot?.();
    return root instanceof TFolder ? root : null;
  }
  const found = vault.getAbstractFileByPath(normalized);
  return found instanceof TFolder ? found : null;
}

function parseDateFromBasename(
  basename: string,
  rawFormat: string,
  granularity: "day" | "week"
): Moment | null {
  if (typeof window === "undefined" || typeof window.moment !== "function") return null;
  const fallback = granularity === "day" ? "YYYY-MM-DD" : "gggg-[W]ww";
  const format = (rawFormat || fallback).split("/").pop() || fallback;
  const parsed = window.moment(basename, format, true);
  if (!parsed.isValid()) return null;
  if (granularity === "week") {
    const stripped = format.replace(/\[[^\]]*\]/g, "");
    if (/w{1,2}/i.test(stripped) && (/M{1,4}/.test(stripped) || /D{1,4}/.test(stripped))) {
      return window.moment(basename, format.replace(/M{1,4}/g, "").replace(/D{1,4}/g, ""), false);
    }
  }
  return parsed;
}

function collectNotesInFolder(
  folder: TFolder,
  granularity: "day" | "week",
  format: string
): Record<string, TFile> {
  const notes: Record<string, TFile> = {};
  Vault.recurseChildren(folder, (note) => {
    if (note instanceof TFile && (!note.extension || note.extension === "md")) {
      try {
        const date = parseDateFromBasename(note.basename, format, granularity);
        if (date) {
          notes[getDateUID(date, granularity)] = note;
        }
      } catch {
        /* skip files whose filename cannot be parsed */
      }
    }
  });
  return notes;
}

export function loadDailyNotesSafe(): Record<string, TFile> {
  if (typeof window === "undefined") return {};
  const vault = (window as VaultHostWindow).app?.vault;
  if (!vault) return {};

  let folderPath = "";
  let format = "YYYY-MM-DD";
  try {
    const noteSettings = getDailyNoteSettings?.() ?? {};
    folderPath = (noteSettings.folder ?? "").trim();
    format = noteSettings.format || "YYYY-MM-DD";
  } catch {
    return {};
  }

  const folder = resolveNotesFolder(vault, folderPath);
  if (!folder) return {};

  return collectNotesInFolder(folder, "day", format);
}

export function loadWeeklyNotesSafe(): Record<string, TFile> {
  if (typeof window === "undefined") return {};
  const vault = (window as VaultHostWindow).app?.vault;
  if (!vault) return {};

  try {
    if (!appHasWeeklyNotesPluginLoaded?.()) return {};
  } catch {
    return {};
  }

  let folderPath = "";
  let format = "gggg-[W]ww";
  try {
    const noteSettings = getWeeklyNoteSettings?.() ?? {};
    folderPath = (noteSettings.folder ?? "").trim();
    format = noteSettings.format || "gggg-[W]ww";
  } catch {
    return {};
  }

  const folder = resolveNotesFolder(vault, folderPath);
  if (!folder) return {};

  return collectNotesInFolder(folder, "week", format);
}

function createDailyNotesStore() {
  let hasError = false;
  const store = writable<Record<string, TFile>>({});
  return {
    reindex: () => {
      try {
        const notes = loadDailyNotesSafe();
        store.set(notes);
        hasError = false;
      } catch (err: unknown) {
        if (!hasError) {
          console.error("[Calendar] Failed to index daily notes", err);
        }
        store.set({});
        hasError = true;
      }
    },
    ...store,
  };
}

function createWeeklyNotesStore() {
  let hasError = false;
  const store = writable<Record<string, TFile>>({});
  return {
    reindex: () => {
      try {
        const notes = loadWeeklyNotesSafe();
        store.set(notes);
        hasError = false;
      } catch (err: unknown) {
        if (!hasError) {
          console.error("[Calendar] Failed to index weekly notes", err);
        }
        store.set({});
        hasError = true;
      }
    },
    ...store,
  };
}

export const settings = writable<ISettings>(defaultSettings);
export const dailyNotes = createDailyNotesStore();
export const weeklyNotes = createWeeklyNotesStore();

function createSelectedFileStore() {
  const store = writable<string | null>(null);

  return {
    setFile: (file: TFile) => {
      const id = getDateUIDFromFile(file);
      if (id) store.set(id);
    },
    setUID: (uid: string) => {
      store.set(uid);
    },
    ...store,
  };
}

export const activeFile = createSelectedFileStore();
