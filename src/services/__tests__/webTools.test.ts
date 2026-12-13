import { requestUrl } from "obsidian";
import { executeChatTool, CHAT_TOOLS, CHAT_TOOL_GROUPS } from "../aiChatTools";
import type { App } from "obsidian";

const requestUrlMock = requestUrl as unknown as jest.Mock;

const samplePage = `
  <html><head><title>Doc Page</title></head><body>
    <nav>Menu</nav>
    <article><h1>How to install</h1><p>Run npm install and then npm run build.</p></article>
  </body></html>`;

function appStub(): App {
  return {} as App;
}

beforeEach(() => {
  requestUrlMock.mockReset();
});

describe("chat tools catalog / web group", () => {
  it("exposes web_search and fetch_page", () => {
    const names = CHAT_TOOLS.map((t) => t.name);
    expect(names).toContain("web_search");
    expect(names).toContain("fetch_page");
  });

  it("lists them under the web group", () => {
    const web = CHAT_TOOL_GROUPS.find((g) => g.id === "web");
    expect(web?.tools).toEqual(["web_search", "fetch_page"]);
  });
});

describe("executeChatTool / web_search", () => {
  it("requires a query", async () => {
    const res = await executeChatTool(appStub(), {
      id: "1",
      name: "web_search",
      args: {},
    });
    expect(res.output).toMatch(/query/i);
  });

  it("formats search hits", async () => {
    const pad = " ".repeat(220);
    requestUrlMock.mockResolvedValue({
      status: 200,
      text: `<html><body>${pad}
        <a class="result__a" href="https://html.duckduckgo.com/html/?uddg=${encodeURIComponent("https://target.test/x")}">Result title</a>
        <a class="result__snippet">Snippet text</a>
      </body></html>`,
      json: {},
    });

    const res = await executeChatTool(appStub(), {
      id: "1",
      name: "web_search",
      args: { query: "example query" },
    });
    expect(res.output).toContain("LIVE web search");
    expect(res.output).toContain("Result title");
    expect(res.output).toContain("target.test");
  });
});

describe("executeChatTool / fetch_page", () => {
  it("rejects non-http urls", async () => {
    const res = await executeChatTool(appStub(), {
      id: "1",
      name: "fetch_page",
      args: { url: "file:///tmp/x.html" },
    });
    expect(res.output).toMatch(/unsupported|Error/i);
  });

  it("extracts readable text from a page", async () => {
    requestUrlMock.mockResolvedValueOnce({
      status: 200,
      text: samplePage,
      json: {},
    });

    const res = await executeChatTool(appStub(), {
      id: "1",
      name: "fetch_page",
      args: { url: "https://docs.test/install" },
    });
    expect(res.output).toContain("How to install");
    expect(res.output).toContain("npm install");
    expect(res.output).not.toContain("Menu");
    expect(res.notice).toBeTruthy();
  });

  it("reports fetch errors", async () => {
    requestUrlMock.mockRejectedValueOnce(new Error("HTTP 500"));

    const res = await executeChatTool(appStub(), {
      id: "1",
      name: "fetch_page",
      args: { url: "https://docs.test/missing" },
    });
    expect(res.output).toMatch(/Error/i);
  });
});
