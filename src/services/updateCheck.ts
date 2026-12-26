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
  tagName?: string;
}

let cachedRelease: LatestRelease | null = null;

/** Return the last newer release detected by checkForPluginUpdate, if any. */
export function getCachedRelease(): LatestRelease | null {
  return cachedRelease;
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
    tagName: data.tag_name,
  };
}

function saveJson(key: string, value: string | number): void {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    /* ignore */
  }
}

async function downloadText(url: string): Promise<string> {
  const resp = await requestUrl({ url, method: "GET" });
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`HTTP ${resp.status}`);
  }
  return resp.text;
}

async function downloadReleaseAsset(
  release: LatestRelease,
  fileName: string,
  explicitUrl?: string
): Promise<string> {
  if (explicitUrl) {
    return await downloadText(explicitUrl);
  }
  const tagCandidates = release.tagName
    ? [release.tagName, `v${release.version}`]
    : [release.version, `v${release.version}`];
  const uniqueTags = Array.from(new Set(tagCandidates));
  let lastErr: unknown = new Error(`${fileName} download failed`);
  for (const tag of uniqueTags) {
    try {
      return await downloadText(`https://github.com/${REPO}/releases/download/${tag}/${fileName}`);
    } catch (e: unknown) {
      lastErr = e;
    }
  }
  throw lastErr;
}

/** Find plugin folder inside .obsidian/plugins (folder name may differ from id). */
export async function findPluginDirByApp(
  app: CalendarPlugin["app"],
  manifestId: string
): Promise<string | null> {
  const configDir = app.vault.configDir;
  const pluginsDir = `${configDir}/plugins`;
  try {
    const entries = await app.vault.adapter.list(pluginsDir);
    for (const dir of entries.folders) {
      try {
        const manifestPath = `${dir}/manifest.json`;
        if (await app.vault.adapter.exists(manifestPath)) {
          const raw: string = await app.vault.adapter.read(manifestPath);
          const manifest: { id?: string } = JSON.parse(raw) as { id?: string };
          if (manifest.id === manifestId) return dir;
        }
      } catch {
        /* skip broken manifest */
      }
    }
  } catch {
    /* list failed */
  }
  return null;
}

/** Open the GitHub Releases page so the user or Obsidian's plugin manager can update safely. */
export function openPluginRelease(release: LatestRelease): void {
  window.open(release.url || RELEASES_URL, "_blank", "noopener,noreferrer");
}

/**
 * Download release files into the plugin folder and reload the plugin.
 * Writes main.js, styles.css (if present), manifest.json.
 * File writes and hot-reload are independent: a reload failure still means a successful update.
 */
export async function updatePluginNow(
  plugin: CalendarPlugin,
  release: LatestRelease
): Promise<{ ok: boolean; error?: string }> {
  try {
    const pluginDir =
      (typeof plugin.findPluginDir === "function"
        ? await plugin.findPluginDir()
        : null) ??
      (await findPluginDirByApp(plugin.app, plugin.manifest.id));
    if (!pluginDir) return { ok: false, error: "plugin folder not found" };

    const adapter = plugin.app.vault.adapter;
    const version = release.version;

    const mainJs = await downloadReleaseAsset(release, "main.js", release.assets.mainJs);
    if (!mainJs || mainJs.length < 100) {
      return { ok: false, error: "downloaded main.js looks invalid" };
    }

    let validManifestText: string | null = null;
    try {
      const manifestText = await downloadReleaseAsset(
        release,
        "manifest.json",
        release.assets.manifestJson
      );
      if (manifestText.trim().startsWith("{")) {
        const parsed = JSON.parse(manifestText) as { id?: string };
        if (!parsed.id || parsed.id === plugin.manifest.id) {
          validManifestText = manifestText;
        }
      }
    } catch {
      // manifest is optional — keep the current one
    }

    let stylesText: string | null = null;
    try {
      const styles = await downloadReleaseAsset(release, "styles.css", release.assets.stylesCss);
      if (typeof styles === "string" && styles.length > 0) {
        stylesText = styles;
      }
    } catch {
      // styles are optional
    }

    if (validManifestText) {
      await adapter.write(`${pluginDir}/manifest.json`, validManifestText);
    }
    if (stylesText) {
      await adapter.write(`${pluginDir}/styles.css`, stylesText);
    }
    await adapter.write(`${pluginDir}/main.js`, mainJs);

    try {
      if (plugin.manifest && typeof plugin.manifest === "object") {
        plugin.manifest.version = version;
      }
    } catch {
      /* ignore readonly manifest */
    }

    saveJson(LAST_NOTIFIED_KEY, version);
    cachedRelease = null;
    pluginUpdateInfo.set({ version: null });

    // Hot-reload is best-effort: files are already on disk
    try {
      const plugins = (plugin.app as unknown as {
        plugins?: {
          disablePlugin?: (id: string) => Promise<void>;
          enablePlugin?: (id: string) => Promise<void>;
        };
      }).plugins;
      if (plugins?.disablePlugin && plugins?.enablePlugin) {
        let disabled = false;
        try {
          await plugins.disablePlugin(plugin.manifest.id);
          disabled = true;
          await plugins.enablePlugin(plugin.manifest.id);
          return { ok: true };
        } catch {
          if (disabled) {
            try {
              await plugins.enablePlugin(plugin.manifest.id);
            } catch {
              /* user will need to re-enable or reload */
            }
          }
          return { ok: true, error: "reload-required" };
        }
      }
    } catch {
      return { ok: true, error: "reload-required" };
    }

    return { ok: true, error: "reload-required" };
  } catch (e: unknown) {
    return { ok: false, error: errorMessage(e) };
  }
}

function showUpdateNotice(
  latest: LatestRelease,
  current: string,
  plugin: CalendarPlugin
): void {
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
    text: tRaw("settings.update.updateNow"),
    cls: "mod-cta",
  });
  updateBtn.addEventListener("click", () => {
    void (async () => {
      updateBtn.disabled = true;
      updateBtn.textContent = tRaw("settings.update.updating");
      const result = await updatePluginNow(plugin, latest);
      updateBtn.disabled = false;
      if (result.ok) {
        updateBtn.textContent = tRaw("settings.update.updateSuccess", { version: latest.version });
        if (result.error === "reload-required") {
          new Notice(tRaw("settings.update.reloadRequired"));
        } else {
          new Notice(tRaw("settings.update.updateSuccess", { version: latest.version }));
        }
        notice.hide();
        return;
      }
      updateBtn.textContent = tRaw("settings.update.updateNow");
      new Notice(`${tRaw("settings.update.updateFailed")}: ${result.error || ""}`);
    })();
  });

  actions.createEl("button", {
    text: tRaw("settings.update.openRelease"),
  }).addEventListener("click", () => {
    openPluginRelease(latest);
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
    cachedRelease = null;
    pluginUpdateInfo.set({ version: null });
    try {
      window.localStorage.removeItem(LAST_NOTIFIED_KEY);
    } catch {
      /* ignore */
    }
    return null;
  }

  cachedRelease = latest;
  pluginUpdateInfo.set({ version: latest.version });

  const notified = window.localStorage.getItem(LAST_NOTIFIED_KEY);
  if (!opts.force && notified === latest.version) return latest;

  saveJson(LAST_NOTIFIED_KEY, latest.version);
  saveJson(LAST_CHECK_KEY, Date.now());
  showUpdateNotice(latest, current, plugin);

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
