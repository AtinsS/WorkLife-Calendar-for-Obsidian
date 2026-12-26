import { Notice, requestUrl } from "obsidian";
import { get } from "svelte/store";
import type CalendarPlugin from "src/main";
import {
  checkForPluginUpdate,
  compareVersions,
  findPluginDirByApp,
  getCachedRelease,
  openPluginRelease,
  pluginUpdateInfo,
  updatePluginNow,
  type LatestRelease,
} from "../updateCheck";

const mockedRequestUrl = requestUrl as jest.Mock;

const VALID_MAIN_JS = "/* obsidian plugin bundle */\n" + "x".repeat(200);

function makeMockPlugin(overrides?: {
  version?: string;
  pluginDir?: string | null;
  disablePlugin?: jest.Mock;
  enablePlugin?: jest.Mock;
}) {
  const written: Record<string, string> = {};
  const files: Record<string, string> = {
    ".obsidian/plugins/worklife-calendar/manifest.json": JSON.stringify({ id: "worklife-calendar" }),
  };
  const pluginDir = overrides?.pluginDir === undefined ? ".obsidian/plugins/worklife-calendar" : overrides.pluginDir;
  const version = overrides?.version ?? "3.1.0";
  const disablePlugin = overrides?.disablePlugin;
  const enablePlugin = overrides?.enablePlugin;

  const adapter = {
    list: jest.fn().mockResolvedValue({
      folders: [".obsidian/plugins/worklife-calendar"],
      files: [],
    }),
    exists: jest.fn().mockImplementation((path: string) => Promise.resolve(path in files)),
    read: jest.fn().mockImplementation((path: string) => Promise.resolve(files[path] ?? "")),
    write: jest.fn().mockImplementation((path: string, content: string) => {
      written[path] = content;
      return Promise.resolve();
    }),
  };

  const plugin = {
    manifest: { id: "worklife-calendar", version },
    options: { ntfyEnabled: false, ntfyTopic: "" },
    findPluginDir: jest.fn().mockResolvedValue(pluginDir),
    app: {
      vault: {
        configDir: ".obsidian",
        adapter,
      },
      plugins:
        disablePlugin || enablePlugin
          ? { disablePlugin, enablePlugin }
          : undefined,
    },
  } as unknown as CalendarPlugin;

  return { plugin, adapter, written };
}

describe("updateCheck", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.localStorage.clear();
    pluginUpdateInfo.set({ version: null });
  });

  it("compares dotted versions with optional v prefix", () => {
    expect(compareVersions("3.2.0", "3.1.1")).toBe(1);
    expect(compareVersions("3.1.1", "3.2.0")).toBe(-1);
    expect(compareVersions("v3.1.1", "3.1.1")).toBe(0);
    expect(compareVersions("3.1.1", "3.1.1")).toBe(0);
  });

  it("finds plugin directory by manifest id", async () => {
    const { plugin } = makeMockPlugin({ pluginDir: null });
    const dir = await findPluginDirByApp(plugin.app, "worklife-calendar");
    expect(dir).toBe(".obsidian/plugins/worklife-calendar");
  });

  it("opens release URL in a new window", () => {
    const winOpen = jest.spyOn(window, "open").mockImplementation(() => null);
    openPluginRelease({
      version: "3.2.0",
      url: "https://github.com/AtinsS/WorkLife-Calendar-for-Obsidian/releases/tag/3.2.0",
      notes: "",
      assets: {},
    });
    expect(winOpen).toHaveBeenCalledWith(
      "https://github.com/AtinsS/WorkLife-Calendar-for-Obsidian/releases/tag/3.2.0",
      "_blank",
      "noopener,noreferrer"
    );
    winOpen.mockRestore();
  });

  it("updates plugin files, clears update banner state, and hot-reloads", async () => {
    const disablePlugin = jest.fn().mockResolvedValue(undefined);
    const enablePlugin = jest.fn().mockResolvedValue(undefined);
    const { plugin, written } = makeMockPlugin({ version: "3.1.0", disablePlugin, enablePlugin });
    pluginUpdateInfo.set({ version: "3.2.0" });

    mockedRequestUrl.mockImplementation(({ url }: { url: string }) => {
      if (url.endsWith("main.js")) return Promise.resolve({ status: 200, text: VALID_MAIN_JS });
      if (url.endsWith("manifest.json")) {
        return Promise.resolve({
          status: 200,
          text: JSON.stringify({ id: "worklife-calendar", version: "3.2.0" }),
        });
      }
      if (url.endsWith("styles.css")) return Promise.resolve({ status: 200, text: ".task { color: red; }" });
      return Promise.resolve({ status: 404, text: "" });
    });

    const release: LatestRelease = {
      version: "3.2.0",
      url: "https://github.com/AtinsS/WorkLife-Calendar-for-Obsidian/releases/tag/3.2.0",
      notes: "fixes",
      assets: {
        mainJs: "https://example.test/main.js",
        manifestJson: "https://example.test/manifest.json",
        stylesCss: "https://example.test/styles.css",
      },
    };

    const res = await updatePluginNow(plugin, release);

    expect(res).toEqual({ ok: true });
    expect(written[".obsidian/plugins/worklife-calendar/main.js"]).toBe(VALID_MAIN_JS);
    expect(written[".obsidian/plugins/worklife-calendar/manifest.json"]).toContain('"3.2.0"');
    expect(written[".obsidian/plugins/worklife-calendar/styles.css"]).toBe(".task { color: red; }");
    expect(plugin.manifest.version).toBe("3.2.0");
    expect(get(pluginUpdateInfo).version).toBeNull();
    expect(disablePlugin).toHaveBeenCalledWith("worklife-calendar");
    expect(enablePlugin).toHaveBeenCalledWith("worklife-calendar");
  });

  it("reports reload-required when hot-reload API is absent", async () => {
    const { plugin } = makeMockPlugin({ version: "3.1.0" });
    mockedRequestUrl.mockImplementation(({ url }: { url: string }) => {
      if (url.includes("/3.2.0/main.js")) return Promise.resolve({ status: 200, text: VALID_MAIN_JS });
      return Promise.reject(new Error("404"));
    });

    const res = await updatePluginNow(plugin, {
      version: "3.2.0",
      url: "https://example.test/release",
      notes: "",
      assets: {},
    });

    expect(res).toEqual({ ok: true, error: "reload-required" });
    expect(plugin.manifest.version).toBe("3.2.0");
  });

  it("re-enables plugin if hot-reload fails after disablePlugin", async () => {
    const disablePlugin = jest.fn().mockResolvedValue(undefined);
    const enablePlugin = jest
      .fn()
      .mockRejectedValueOnce(new Error("enable failed"))
      .mockResolvedValueOnce(undefined);
    const { plugin } = makeMockPlugin({ version: "3.1.0", disablePlugin, enablePlugin });

    mockedRequestUrl.mockImplementation(({ url }: { url: string }) => {
      if (url.endsWith("main.js")) return Promise.resolve({ status: 200, text: VALID_MAIN_JS });
      return Promise.reject(new Error("404"));
    });

    const res = await updatePluginNow(plugin, {
      version: "3.2.0",
      url: "https://example.test/release",
      notes: "",
      assets: { mainJs: "https://example.test/main.js" },
    });

    expect(res).toEqual({ ok: true, error: "reload-required" });
    expect(disablePlugin).toHaveBeenCalledTimes(1);
    expect(enablePlugin).toHaveBeenCalledTimes(2);
  });

  it("fails without writing files when downloaded main.js is invalid", async () => {
    const { plugin, written } = makeMockPlugin({ version: "3.1.0" });
    mockedRequestUrl.mockResolvedValue({ status: 200, text: "short" });

    const res = await updatePluginNow(plugin, {
      version: "3.2.0",
      url: "https://example.test/release",
      notes: "",
      assets: { mainJs: "https://example.test/main.js" },
    });

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/invalid/);
    expect(Object.keys(written)).toHaveLength(0);
  });

  it("stores available update in pluginUpdateInfo and cache, and clears when up to date", async () => {
    const { plugin } = makeMockPlugin({ version: "3.1.0" });
    const noticeMsg = document.createElement("div");
    const origDesc = Object.getOwnPropertyDescriptor(Notice.prototype, "messageEl");
    const origHide = (Notice.prototype as unknown as { hide?: () => void }).hide;
    Object.defineProperty(Notice.prototype, "messageEl", {
      configurable: true,
      get() {
        return noticeMsg;
      },
    });
    (Notice.prototype as unknown as { hide: () => void }).hide = jest.fn();

    try {
      mockedRequestUrl.mockResolvedValueOnce({
        status: 200,
        json: {
          tag_name: "3.2.0",
          html_url: "https://github.com/AtinsS/WorkLife-Calendar-for-Obsidian/releases/tag/3.2.0",
          body: "New features",
          prerelease: false,
          assets: [],
        },
      });

      const latest = await checkForPluginUpdate(plugin, { force: true });
      expect(latest?.version).toBe("3.2.0");
      expect(get(pluginUpdateInfo).version).toBe("3.2.0");
      expect(getCachedRelease()?.version).toBe("3.2.0");
      expect(noticeMsg.textContent).toContain("Обновить сейчас");
      expect(noticeMsg.textContent).toContain("Что изменилось");

      mockedRequestUrl.mockResolvedValueOnce({
        status: 200,
        json: {
          tag_name: "3.1.0",
          html_url: "https://github.com/AtinsS/WorkLife-Calendar-for-Obsidian/releases/tag/3.1.0",
          body: "",
          prerelease: false,
          assets: [],
        },
      });

      const none = await checkForPluginUpdate(plugin);
      expect(none).toBeNull();
      expect(get(pluginUpdateInfo).version).toBeNull();
      expect(getCachedRelease()).toBeNull();
    } finally {
      if (origDesc) Object.defineProperty(Notice.prototype, "messageEl", origDesc);
      else delete (Notice.prototype as unknown as Record<string, unknown>).messageEl;
      (Notice.prototype as unknown as { hide?: () => void }).hide = origHide;
    }
  });
});
