import type { App } from "obsidian";

/**
 * Open external http(s) links inside Obsidian's Web Viewer when available
 * (core "Web viewer" plugin / `webviewer` leaf), instead of the system browser.
 */

type WebViewerInstance = {
  openWebViewer?: (opts: { url: string }) => void;
  openUrl?: (url: string) => void;
  open?: (url: string) => void;
};

function isExternalUrl(url: string): boolean {
  return /^https?:\/\//i.test(url) || /^mailto:/i.test(url);
}

export function isExternalHttpUrl(url: string): boolean {
  return isExternalUrl(url);
}

export function openExternalUrl(app: App, url: string): void {
  const href = (url || "").trim();
  if (!href) return;
  if (!isExternalUrl(href)) {
    window.open(href);
    return;
  }

  const anyApp = app as unknown as {
    internalPlugins?: {
      getPluginById?: (id: string) => { instance?: WebViewerInstance } | null;
    };
    workspace: {
      getLeaf?: (newLeaf?: boolean | "tab" | "split") => {
        setViewState?: (state: Record<string, unknown>) => Promise<void> | void;
      };
    };
  };

  // 1) Core Web viewer plugin instance (id: webviewer)
  try {
    const inst = anyApp.internalPlugins?.getPluginById?.("webviewer")?.instance;
    if (inst?.openWebViewer) {
      inst.openWebViewer({ url: href });
      return;
    }
    if (inst?.openUrl) {
      inst.openUrl(href);
      return;
    }
    if (inst?.open) {
      inst.open(href);
      return;
    }
  } catch {
    /* fall through */
  }

  // 2) webviewer leaf type (Obsidian 1.8+)
  try {
    const leaf = anyApp.workspace.getLeaf?.("tab");
    if (leaf?.setViewState) {
      void leaf.setViewState({
        type: "webviewer",
        active: true,
        state: { url: href },
      });
      return;
    }
  } catch {
    /* fall through */
  }

  // 3) Fallback
  window.open(href, "_blank", "noopener,noreferrer");
}

/** Delegate clicks on anchors under `root` to the Web Viewer. */
export function bindExternalLinks(app: App, root: HTMLElement): () => void {
  const onClick = (e: MouseEvent) => {
    const el = e.target as HTMLElement | null;
    const a = el?.closest?.("a");
    if (!a || !a.instanceOf(HTMLAnchorElement)) return;
    const href = a.getAttribute("href") || a.href || "";
    if (!isExternalUrl(href)) return;
    e.preventDefault();
    e.stopPropagation();
    openExternalUrl(app, href);
  };
  root.addEventListener("click", onClick);
  return () => root.removeEventListener("click", onClick);
}
