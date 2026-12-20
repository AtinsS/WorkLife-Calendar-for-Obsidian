import { Notice, requestUrl } from "obsidian";
import type CalendarPlugin from "src/main";
import { tRaw } from "../i18n";
import { errorMessage } from "../utils/sanitize";
import { writable } from "svelte/store";

const REPO = "AtinsS/WorkLife-Calendar-for-Obsidian";
const RELEASES_URL = `https://github.com/${REPO}/releases`;
const LAST_CHECK_KEY = "worklife-update-last-check";
const LAST_NOTIFIED_KEY = "worklife-update-notified";

/** Shared UI state: version of available update, or null when up to date. */
export const pluginUpdateInfo = writable<{ version: string | null }>({ version: null });

export interface ReleaseAssets {
  mainJs?: string;
  stylesCss?: string;
  manifestJson?: string;
}

export interface LatestRelease {
  version: string;
  url: string;
  notes: string;
  assets: ReleaseAssets;
}

/** Compare dotted versions (2.25.3 vs 2.25.2). Returns -1/0/1. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] =>
    v
      .replace(/^v/i, "")
      .split(/[.\-+_]/)
      .map((p) => {
        const n = parseInt(p, 10);
        return Number.isFinite(n) ? n : 0;
      });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da < db ? -1 : 1;
  }
  return 0;
}

export async function fetchLatestRelease(): Promise<LatestRelease | null> {
  const resp = await requestUrl({
    url: `https://api.github.com/repos/${REPO}/releases/latest`,
    method: "GET",
    headers: { Accept: "application/vnd.github+json" },
  });
  if (resp.status < 200 || resp.status >= 300) return null;

  const data = resp.json as {
    tag_name?: string;
    html_url?: string;
    body?: string;
    prerelease?: boolean;
    assets?: Array<{ name?: string; browser_download_url?: string }>;
  };
  if (!data.tag_name || data.prerelease) return null;

  const assets: ReleaseAssets = {};
  for (const a of data.assets || []) {
    const name = (a.name || "").toLowerCase();
    const url = a.browser_download_url;
    if (!url) continue;
    if (name === "main.js") assets.mainJs = url;
    else if (name === "styles.css") assets.stylesCss = url;
    else if (name === "manifest.json") assets.manifestJson = url;
  }

  return {
    version: data.tag_name.replace(/^v/i, ""),
    url: data.html_url || RELEASES_URL,
    notes: (data.body || "").trim().slice(0, 400),
    assets,
  };
}

function saveJson(key: string, value: string | number): void {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    /* ignore */
  }
}

/** Open the GitHub Releases page so the user or Obsidian's plugin manager can update safely. */
export function openPluginRelease(release: LatestRelease): void {
  window.open(release.url || RELEASES_URL, "_blank", "noopener,noreferrer");
}

function showUpdateNotice(latest: LatestRelease, current: string): void {
  const notice = new Notice("", 0);
  const root = notice.messageEl;

  root.createDiv({
    text: tRaw("settings.update.availableTitle", { version: latest.version, current }),
    cls: "worklife-update-title",
  });

  if (latest.notes) {
    root.createDiv({ text: latest.notes, cls: "worklife-update-notes" });
  }

  const actions = root.createDiv({ cls: "worklife-update-actions" });

  const updateBtn = actions.createEl("button", {
    text: tRaw("settings.update.openRelease"),
    cls: "mod-cta",
  });
  updateBtn.addEventListener("click", () => {
    openPluginRelease(latest);
    notice.hide();
  });

  actions.createEl("button", {
    text: tRaw("settings.update.dismiss"),
  }).addEventListener("click", () => notice.hide());
}

/**
 * Check GitHub releases for a newer plugin version.
 * Runs on every Obsidian open — always fetches; notice once per version.
 * `force` re-shows the notice even for the same version.
 */
export async function checkForPluginUpdate(
  plugin: CalendarPlugin,
  opts: { force?: boolean } = {}
): Promise<LatestRelease | null> {
  const current = plugin.manifest.version;

  let latest: LatestRelease | null = null;
  try {
    latest = await fetchLatestRelease();
  } catch (e: unknown) {
    console.warn("[update-check] failed:", errorMessage(e));
    return null;
  }
  if (!latest) return null;

  if (compareVersions(latest.version, current) <= 0) {
    pluginUpdateInfo.set({ version: null });
    try {
      window.localStorage.removeItem(LAST_NOTIFIED_KEY);
    } catch {
      /* ignore */
    }
    return null;
  }

  pluginUpdateInfo.set({ version: latest.version });

  const notified = window.localStorage.getItem(LAST_NOTIFIED_KEY);
  if (!opts.force && notified === latest.version) return latest;

  saveJson(LAST_NOTIFIED_KEY, latest.version);
  saveJson(LAST_CHECK_KEY, Date.now());
  showUpdateNotice(latest, current);

  const optsSettings = plugin.options;
  if (optsSettings.ntfyEnabled && optsSettings.ntfyTopic && !plugin.notificationService?.isNtfyScheduledDisabledOnThisDevice()) {
    const bodyLines = [
      tRaw("settings.update.availableTitle", { version: latest.version, current }),
      latest.notes || "",
      tRaw("settings.update.openRelease") + ": " + latest.url,
    ].filter(Boolean);

    void requestUrl({
      url: `https://ntfy.sh/${encodeURIComponent(optsSettings.ntfyTopic)}`,
      method: "POST",
      headers: {
        "X-Title": tRaw("settings.update.availableTitle", { version: latest.version, current }),
        "X-Tags": "worklife,rocket",
        "X-Click": latest.url,
        "X-Sequence-ID": `plugin-update-${latest.version}`,
      },
      body: bodyLines.join("\n\n"),
    }).catch(() => {
      /* ntfy push is best-effort */
    });
  }

  return latest;
}
