import { requestUrl } from "obsidian";
import { executeChatTool, CHAT_TOOLS, CHAT_TOOL_GROUPS, selectToolsForTurn } from "../aiChatTools";
import { clearPageFetchCache } from "../pageFetch";
import { clearAnalyzedDatasetCache } from "../aiDataAnalysis";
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
  clearPageFetchCache();
  clearAnalyzedDatasetCache();
});

describe("chat tools catalog / web group", () => {
  it("exposes web_search, fetch_page, fetch_pages, follow_links and web_research", () => {
    const names = CHAT_TOOLS.map((t) => t.name);
    expect(names).toContain("web_search");
    expect(names).toContain("fetch_page");
    expect(names).toContain("fetch_pages");
    expect(names).toContain("follow_links");
    expect(names).toContain("web_research");
  });

  it("lists them under the web group and exposes analysis tools", () => {
    const web = CHAT_TOOL_GROUPS.find((g) => g.id === "web");
    expect(web?.tools).toEqual(["web_search", "fetch_page", "fetch_pages", "follow_links", "web_research"]);
    const analysis = CHAT_TOOL_GROUPS.find((g) => g.id === "analysis");
    expect(analysis?.tools).toEqual(["analyze_sources", "analyze_data"]);
    expect(CHAT_TOOLS.map((t) => t.name)).toContain("analyze_data");
    expect(CHAT_TOOLS.map((t) => t.name)).toContain("analyze_sources");
  });

  it("includes analysis tools when analystMode is enabled", () => {
    const picked = selectToolsForTurn({
      userText: "привет",
      analystMode: true,
      webSearchOn: true,
    });
    const names = picked.tools.map((t) => t.name);
    expect(names).toContain("analyze_sources");
    expect(names).toContain("analyze_data");
    expect(names).toContain("update_plan");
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

  it("fetches multiple pages in parallel with fetch_pages", async () => {
    requestUrlMock.mockImplementation(({ url }: { url: string }) =>
      Promise.resolve({
        status: 200,
        text: `<html><head><title>Page ${url}</title></head><body><article><p>Content from ${url} with enough readable words to pass extraction threshold easily.</p></article></body></html>`,
        json: {},
      }),
    );

    const res = await executeChatTool(appStub(), {
      id: "2",
      name: "fetch_pages",
      args: {
        urls: ["https://terraria.wiki.gg/ru/wiki/Зенит", "https://terraria.wiki.gg/ru/wiki/Калейдоскоп"],
        maxCharsPerPage: 800,
      },
    });
    expect(res.output).toContain("Fetched 2/2");
    expect(res.output).toContain("Зенит");
    expect(res.output).toContain("Калейдоскоп");
  });

  it("caches successful fetch_page results within the session", async () => {
    requestUrlMock.mockResolvedValue({
      status: 200,
      text: "<html><head><title>Cached</title></head><body><article><p>Cached page body long enough to extract cleanly.</p></article></body></html>",
      json: {},
    });

    const first = await executeChatTool(appStub(), {
      id: "c1",
      name: "fetch_page",
      args: { url: "https://docs.test/cached-page" },
    });
    const second = await executeChatTool(appStub(), {
      id: "c2",
      name: "fetch_page",
      args: { url: "https://docs.test/cached-page" },
    });
    expect(first.output).toContain("Cached page body");
    expect(second.output).toContain("Cached page body");
    expect(requestUrlMock).toHaveBeenCalledTimes(1);
  });

  it("resolves multiple wiki items in one call inside web_research", async () => {
    requestUrlMock.mockResolvedValueOnce({
      status: 200,
      headers: { "content-type": "application/json" },
      text: JSON.stringify({
        query: {
          redirects: [{ from: "Терра-лезвие", to: "Терра-клинок" }],
          pages: [
            { title: "Терра-клинок", fullurl: "https://terraria.wiki.gg/ru/wiki/Терра-клинок" },
            { title: "Зенит", fullurl: "https://terraria.wiki.gg/ru/wiki/Зенит" },
          ],
        },
      }),
      json: {},
    });

    const res = await executeChatTool(appStub(), {
      id: "r1",
      name: "web_research",
      args: {
        task: "Найди ссылки на ру-вики для предметов Terraria",
        items: ["Терра-лезвие", "Зенит"],
        wikiBase: "https://terraria.wiki.gg/ru",
      },
    });
    expect(requestUrlMock).toHaveBeenCalledTimes(1);
    expect(res.output).toContain("https://terraria.wiki.gg/ru/wiki/Терра-клинок");
    expect(res.output).toContain("https://terraria.wiki.gg/ru/wiki/Зенит");
  });

  it("follows matching links from a listing page via follow_links", async () => {
    requestUrlMock.mockImplementation(({ url }: { url: string }) => {
      if (url === "https://jobs.test/skillbox") {
        return Promise.resolve({
          status: 200,
          headers: { "content-type": "application/json" },
          text: JSON.stringify({
            company: { name: "Skillbox" },
            publications: [
              {
                publishedJobId: 101,
                title: "Дизайнер интерфейсов (удалённо)",
                salaryFrom: 80000,
                salaryTo: 120000,
                workplaceType: "Remote",
                description: "<p>Проектирование интерфейсов в Figma</p>",
                externalPublicationUrl: "/skillbox/101",
              },
              {
                publishedJobId: 102,
                title: "Backend Go разработчик",
                salaryFrom: 200000,
                workplaceType: "Remote",
                description: "<p>Разработка микросервисов на Go</p>",
                externalPublicationUrl: "/skillbox/102",
              },
            ],
          }),
        });
      }
      if (url === "https://jobs.test/skillbox/101") {
        return Promise.resolve({
          status: 200,
          headers: { "content-type": "application/json" },
          text: JSON.stringify({
            company: { name: "Skillbox" },
            publications: [
              {
                publishedJobId: 101,
                title: "Дизайнер интерфейсов (удалённо)",
                salaryFrom: 80000,
                salaryTo: 120000,
                workplaceType: "Remote",
                description: "<p>Полное описание вакансии дизайнера и требования к портфолио</p>",
                externalPublicationUrl: "/skillbox/101",
              },
            ],
          }),
        });
      }
      return Promise.resolve({ status: 404, text: "not found" });
    });

    const res = await executeChatTool(appStub(), {
      id: "fl1",
      name: "follow_links",
      args: {
        url: "https://jobs.test/skillbox",
        match: "дизайнер",
        maxLinks: 2,
      },
    });
    expect(res.output).toContain("Followed pages (1/1");
    expect(res.output).toContain("Дизайнер интерфейсов");
    expect(res.output).toContain("Полное описание вакансии дизайнера");
    expect(res.summary).toContain("Followed 1 link");
  });

  it("runs analyze_data on SPA career portals (using session cache) and inline JSON", async () => {
    const portalJson = JSON.stringify({
      company: { name: "Центр развития карьеры Skillbox" },
      publications: [
        {
          publishedJobId: 201,
          title: "Дизайнер Figma (удаленно)",
          salaryFrom: 80000,
          salaryTo: 100000,
          workplaceType: "Remote",
          employmentType: "Fulltime",
          publishDateTime: "2026-12-22T00:00:00Z",
          description: "<p>Figma, UI/UX, Photoshop</p>",
          externalPublicationUrl: "/skillbox/201",
        },
        {
          publishedJobId: 202,
          title: "Python ML-стажёр (удаленно)",
          salaryFrom: 0,
          salaryTo: 0,
          workplaceType: "Remote",
          employmentType: "Internship",
          publishDateTime: "2026-12-20T00:00:00Z",
          description: "<p>Python, PyTorch, SQL</p>",
          externalPublicationUrl: "/skillbox/202",
        },
      ],
    });

    requestUrlMock.mockResolvedValueOnce({
      status: 200,
      headers: { "content-type": "application/json" },
      text: portalJson,
    });

    // First analyze_data fetches and caches the dataset
    const first = await executeChatTool(appStub(), {
      id: "ad1",
      name: "analyze_data",
      args: { url: "https://jobs.test/skillbox", action: "summarize" },
    });
    expect(first.output).toContain("Всего вакансий в наборе: 2");
    expect(first.output).toContain("Удалённо: 2 (100%)");
    expect(first.output).toContain("медиана 90");
    expect(requestUrlMock).toHaveBeenCalledTimes(1);

    // Second call hits the dataset cache with ZERO extra network requests
    const second = await executeChatTool(appStub(), {
      id: "ad2",
      name: "analyze_data",
      args: { url: "https://jobs.test/skillbox", action: "compare", query: "дизайнер" },
    });
    expect(second.output).toContain("| # | Вакансия | Зарплата");
    expect(second.output).toContain("Дизайнер Figma");
    expect(requestUrlMock).toHaveBeenCalledTimes(1);
  });

  it("runs analyze_sources on multiple URLs, computes exact stats, checks discrepancies, and saves report note", async () => {
    requestUrlMock.mockImplementation(({ url }: { url: string }) => {
      if (url === "https://jobs.test/skillbox") {
        return Promise.resolve({
          status: 200,
          headers: { "content-type": "application/json" },
          text: JSON.stringify({
            company: { name: "Skillbox" },
            publications: [
              {
                publishedJobId: 1,
                title: "Аналитик данных (удаленно)",
                salaryFrom: 120000,
                salaryTo: 150000,
                workplaceType: "Remote",
                employmentType: "Fulltime",
                publishDateTime: "2026-12-22T00:00:00Z",
                description: "<p>SQL, Python, аналитика</p>",
                externalPublicationUrl: "/skillbox/1",
              },
            ],
          }),
        });
      }
      return Promise.resolve({
        status: 200,
        headers: { "content-type": "text/html" },
        text: "<html><head><title>Обзор рынка</title></head><body><article><p>По данным обзора 2026 года спрос на аналитиков вырос на 25%, медиана зарплаты 135000 рублей.</p></article></body></html>",
      });
    });

    const createdNotes: Record<string, string> = {};
    const appWithVault = {
      vault: {
        getAbstractFileByPath: () => null,
        create: (p: string, content: string) => {
          createdNotes[p] = content;
          return Promise.resolve({ path: p, basename: p.replace(/\.md$/i, ""), extension: "md" });
        },
      },
    } as unknown as App;

    const res = await executeChatTool(appWithVault, {
      id: "as1",
      name: "analyze_sources",
      args: {
        task: "Сравни вакансии Skillbox и обзор рынка",
        urls: ["https://jobs.test/skillbox", "https://market.test/report"],
        criteria: ["зарплата", "навыки"],
        saveToNote: "Анализ рынка вакансий",
      },
    });

    expect(res.output).toContain("Всего вакансий в наборе: 1");
    expect(res.output).toContain("Аналитик данных");
    expect(res.output).toContain("Проверка согласованности и охвата источников");
    expect(res.output).toContain("Анализ рынка вакансий.md");
    expect(createdNotes["Анализ рынка вакансий.md"]).toContain("Аналитик данных");
    expect(res.noteEdit?.action).toBe("created");
  });
});
