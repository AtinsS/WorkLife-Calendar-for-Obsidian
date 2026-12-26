import { TFile, TFolder } from "obsidian";
import { get } from "svelte/store";
import {
  appHasWeeklyNotesPluginLoaded,
  getDailyNoteSettings,
  getWeeklyNoteSettings,
} from "obsidian-daily-notes-interface";
import { dailyNotes, loadDailyNotesSafe, loadWeeklyNotesSafe, weeklyNotes } from "../stores";

jest.mock("obsidian-daily-notes-interface", () => {
  const actual = jest.requireActual("obsidian-daily-notes-interface");
  return {
    ...actual,
    appHasWeeklyNotesPluginLoaded: jest.fn(() => false),
    getDailyNoteSettings: jest.fn(() => ({ format: "YYYY-MM-DD", folder: "", template: "" })),
    getWeeklyNoteSettings: jest.fn(() => ({ format: "gggg-[W]ww", folder: "", template: "" })),
  };
});

const mockedDailySettings = getDailyNoteSettings as jest.Mock;
const mockedWeeklySettings = getWeeklyNoteSettings as jest.Mock;
const mockedHasWeekly = appHasWeeklyNotesPluginLoaded as jest.Mock;

function makeFolder(path: string): TFolder {
  const folder = new TFolder();
  folder.path = path;
  const parts = path.split("/");
  folder.name = parts[parts.length - 1] || "";
  return folder;
}

function makeFile(path: string): TFile {
  const f = new TFile();
  f.path = path;
  const parts = path.split("/");
  f.name = parts[parts.length - 1];
  f.basename = f.name.replace(/\.md$/, "");
  f.extension = "md";
  return f;
}

function setMockVault(root: TFolder, byPath: Record<string, TFolder | TFile | null>) {
  (window as unknown as { app: unknown }).app = {
    vault: {
      getRoot: () => root,
      getAbstractFileByPath: (p: string) => (p === "" ? root : byPath[p] ?? null),
    },
  };
}

describe("ui/stores daily & weekly note indexing", () => {
  let errSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    mockedDailySettings.mockReturnValue({ format: "YYYY-MM-DD", folder: "", template: "" });
    mockedWeeklySettings.mockReturnValue({ format: "gggg-[W]ww", folder: "", template: "" });
    mockedHasWeekly.mockReturnValue(false);
  });

  afterEach(() => {
    errSpy.mockRestore();
    delete (window as unknown as { app?: unknown }).app;
  });

  it("does not throw or log error when configured daily notes folder does not exist", () => {
    const root = makeFolder("");
    setMockVault(root, {});
    mockedDailySettings.mockReturnValue({ format: "YYYY-MM-DD", folder: "Daily", template: "" });

    expect(loadDailyNotesSafe()).toEqual({});
    dailyNotes.reindex();
    expect(get(dailyNotes)).toEqual({});
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("indexes daily notes in configured folder when it exists", () => {
    const root = makeFolder("");
    const dailyFolder = makeFolder("Daily");
    const note = makeFile("Daily/2026-05-01.md");
    dailyFolder.children.push(note);
    root.children.push(dailyFolder);
    setMockVault(root, { Daily: dailyFolder });

    mockedDailySettings.mockReturnValue({ format: "YYYY-MM-DD", folder: "Daily", template: "" });

    const notes = loadDailyNotesSafe();
    expect(Object.values(notes)).toEqual([note]);

    dailyNotes.reindex();
    expect(Object.values(get(dailyNotes))).toEqual([note]);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("handles empty or slash root folder safely", () => {
    const root = makeFolder("");
    const note = makeFile("2026-05-01.md");
    root.children.push(note);
    setMockVault(root, { "/": null, ".": null });

    mockedDailySettings.mockReturnValue({ format: "YYYY-MM-DD", folder: "/", template: "" });
    expect(Object.values(loadDailyNotesSafe())).toEqual([note]);

    mockedDailySettings.mockReturnValue({ format: "YYYY-MM-DD", folder: ".", template: "" });
    expect(Object.values(loadDailyNotesSafe())).toEqual([note]);
  });

  it("does not throw or log error when configured weekly notes folder does not exist", () => {
    const root = makeFolder("");
    setMockVault(root, {});
    mockedHasWeekly.mockReturnValue(true);
    mockedWeeklySettings.mockReturnValue({ format: "gggg-[W]ww", folder: "Weekly", template: "" });

    expect(loadWeeklyNotesSafe()).toEqual({});
    weeklyNotes.reindex();
    expect(get(weeklyNotes)).toEqual({});
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("indexes weekly notes in configured folder when it exists", () => {
    const root = makeFolder("");
    const weeklyFolder = makeFolder("Weekly");
    const note = makeFile("Weekly/2026-W18.md");
    weeklyFolder.children.push(note);
    root.children.push(weeklyFolder);
    setMockVault(root, { Weekly: weeklyFolder });

    mockedHasWeekly.mockReturnValue(true);
    mockedWeeklySettings.mockReturnValue({ format: "gggg-[W]ww", folder: "Weekly", template: "" });

    expect(Object.values(loadWeeklyNotesSafe())).toEqual([note]);
    weeklyNotes.reindex();
    expect(Object.values(get(weeklyNotes))).toEqual([note]);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("returns empty map for weekly notes when weekly notes plugin is not loaded", () => {
    const root = makeFolder("");
    setMockVault(root, {});
    mockedHasWeekly.mockReturnValue(false);

    expect(loadWeeklyNotesSafe()).toEqual({});
    weeklyNotes.reindex();
    expect(get(weeklyNotes)).toEqual({});
    expect(errSpy).not.toHaveBeenCalled();
  });
});
