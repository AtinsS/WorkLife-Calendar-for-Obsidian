import type { App } from "obsidian";
import { bindExternalLinks, isExternalHttpUrl, openExternalUrl } from "../openExternalUrl";

describe("openExternalUrl routing", () => {
  const makeApp = (webviewer?: Record<string, unknown>) =>
    ({
      internalPlugins: {
        getPluginById: (id: string) =>
          id === "webviewer" ? { instance: webviewer } : null,
      },
      workspace: {
        getLeaf: () => ({ setViewState: jest.fn() }),
      },
    }) as unknown as App;

  it("classifies external URLs", () => {
    expect(isExternalHttpUrl("https://x.test")).toBe(true);
    expect(isExternalHttpUrl("http://x.test")).toBe(true);
    expect(isExternalHttpUrl("mailto:a@b.c")).toBe(true);
    expect(isExternalHttpUrl("obsidian://open")).toBe(false);
    expect(isExternalHttpUrl("#heading")).toBe(false);
  });

  it("prefers webviewer.openWebViewer", () => {
    const openWebViewer = jest.fn();
    const open = jest.fn();
    const winOpen = jest.spyOn(window, "open").mockImplementation(() => null);

    openExternalUrl(makeApp({ openWebViewer, open }), "https://example.com");

    expect(openWebViewer).toHaveBeenCalledWith({ url: "https://example.com" });
    expect(open).not.toHaveBeenCalled();
    expect(winOpen).not.toHaveBeenCalled();
    winOpen.mockRestore();
  });

  it("falls back to window.open when no web viewer API", () => {
    const winOpen = jest.spyOn(window, "open").mockImplementation(() => null);
    const app = {
      internalPlugins: { getPluginById: () => null },
      workspace: {
        getLeaf: () => {
          throw new Error("no leaf");
        },
      },
    } as unknown as App;

    openExternalUrl(app, "https://example.com/a");
    expect(winOpen).toHaveBeenCalled();
    winOpen.mockRestore();
  });
});

describe("bindExternalLinks", () => {
  it("intercepts clicks on http anchors", () => {
    const openWebViewer = jest.fn();
    const app = {
      internalPlugins: {
        getPluginById: () => ({ instance: { openWebViewer } }),
      },
      workspace: { getLeaf: () => ({ setViewState: jest.fn() }) },
    } as unknown as App;

    const root = document.createElement("div");
    document.body.appendChild(root);
    const a = document.createElement("a");
    a.href = "https://example.com";
    root.appendChild(a);

    const unbind = bindExternalLinks(app, root);
    a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    expect(openWebViewer).toHaveBeenCalledWith({ url: "https://example.com" });
    unbind();
    root.remove();
  });
});
