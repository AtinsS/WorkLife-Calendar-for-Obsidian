import { requestUrl } from "obsidian";
import {
  clearPageFetchCache,
  discoverApiCandidatesFromJs,
  extractPageLinks,
  extractPageText,
  extractPageTitle,
  extractSectionFromText,
  extractSpaScriptUrls,
  fetchPageText,
  followPageLinks,
  formatJsonForReading,
  isFetchablePageUrl,
  isMediaWikiHtml,
  isObsidianOrigin,
  isSpaShellHtml,
  parseMediaWikiArticleUrl,
  parseMediaWikiBaseUrl,
  resolveMediaWikiTitles,
} from "../pageFetch";

const requestUrlMock = requestUrl as unknown as jest.Mock;

describe("extractPageTitle", () => {
  it("reads <title> and decodes entities", () => {
    const html = `<html><head><title>Foo & Bar</title></head><body></body></html>`;
    expect(extractPageTitle(html)).toBe("Foo & Bar");
  });
});

describe("isFetchablePageUrl", () => {
  it("accepts public http(s) pages", () => {
    expect(isFetchablePageUrl("https://example.com/a")).toBe(true);
    expect(isFetchablePageUrl("http://example.com")).toBe(true);
    expect(isFetchablePageUrl("https://example.com:443/docs?q=1")).toBe(true);
    expect(isFetchablePageUrl("http://example.com:80/page")).toBe(true);
  });

  it("rejects binaries and non-http", () => {
    expect(isFetchablePageUrl("https://x.com/a.pdf")).toBe(false);
    expect(isFetchablePageUrl("https://x.com/img.png")).toBe(false);
    expect(isFetchablePageUrl("file:///tmp/a.html")).toBe(false);
    expect(isFetchablePageUrl("")).toBe(false);
  });

  it("blocks localhost, private/reserved IPs, internal hosts, and non-standard ports (SSRF)", () => {
    expect(isFetchablePageUrl("http://localhost:11434/api/tags")).toBe(false);
    expect(isFetchablePageUrl("http://localhost./")).toBe(false);
    expect(isFetchablePageUrl("http://sub.local/")).toBe(false);
    expect(isFetchablePageUrl("http://router/")).toBe(false);
    expect(isFetchablePageUrl("http://127.0.0.1:8080/")).toBe(false);
    expect(isFetchablePageUrl("http://2130706433/")).toBe(false); // decimal 127.0.0.1
    expect(isFetchablePageUrl("http://10.0.0.1/")).toBe(false);
    expect(isFetchablePageUrl("http://172.16.0.1/")).toBe(false);
    expect(isFetchablePageUrl("http://192.168.1.1/")).toBe(false);
    expect(isFetchablePageUrl("http://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isFetchablePageUrl("http://100.64.0.1/")).toBe(false);
    expect(isFetchablePageUrl("http://[::1]/")).toBe(false);
    expect(isFetchablePageUrl("http://[fe80::1]/")).toBe(false);
    expect(isFetchablePageUrl("http://[fc00::1]/")).toBe(false);
    expect(isFetchablePageUrl("http://[::ffff:127.0.0.1]/")).toBe(false);
    expect(isFetchablePageUrl("http://example.com:8080/admin")).toBe(false);
    expect(isFetchablePageUrl("http://example.com:27123/wl-sync/v1/state")).toBe(false);
  });
});

describe("extractPageText", () => {
  it("prefers <article> content over chrome", () => {
    const html = `
      <html><body>
        <nav>Home About Login</nav>
        <article><p>The real answer is 42.</p><p>Second paragraph.</p></article>
        <footer>© 2026</footer>
      </body></html>`;
    const text = extractPageText(html);
    expect(text).toContain("The real answer is 42.");
    expect(text).toContain("Second paragraph.");
    expect(text).not.toContain("Home About Login");
    expect(text).not.toContain("© 2026");
  });

  it("drops scripts and styles", () => {
    const html = `<body><script>var x=1;</script><style>.a{}</style><p>Visible</p></body>`;
    const text = extractPageText(html);
    expect(text).toContain("Visible");
    expect(text).not.toContain("var x=1");
    expect(text).not.toContain(".a{}");
  });

  it("keeps headings and list markers", () => {
    const html = `<body><article><h2>Intro</h2><ul><li>one</li><li>two</li></ul></article></body>`;
    const text = extractPageText(html);
    expect(text).toContain("## Intro");
    expect(text).toContain("- one");
    expect(text).toContain("- two");
  });

  it("truncates with ellipsis when over maxChars", () => {
    const body = "word ".repeat(500);
    const text = extractPageText(`<body><article><p>${body}</p></article></body>`, 100);
    expect(text.length).toBeLessThan(130);
    expect(text.endsWith("…[truncated]")).toBe(true);
  });

  it("falls back to body when no article", () => {
    const html = `<body><p>Plain body content that is long enough to keep.</p></body>`;
    expect(extractPageText(html)).toContain("Plain body content");
  });

  it("extracts MediaWiki infobox stats and recipe tables cleanly, strips navbox, and supports section filter", () => {
    const wikiHtml = `
      <html><head><title>Зенит — Terraria Wiki</title></head><body>
        <div id="mw-content-text">
          <div class="mw-parser-output">
            <table class="infobox">
              <tr><th>Тип</th><td>Оружие ближнего боя</td></tr>
              <tr><th>Урон</th><td>190</td></tr>
            </table>
            <p>Зенит — мощнейший меч ближнего боя в Terraria.</p>
            <h2>Рецепты<span class="mw-editsection">[править]</span></h2>
            <table class="terraria_recipe">
              <tr><td>Терра-клинок</td><td>1</td></tr>
              <tr><td>Мегаакула</td><td>1</td></tr>
              <tr><td>Кузнечная наковальня</td><td>—</td></tr>
            </table>
            <h2>Примечания</h2>
            <p>Длинное описание истории обновления и прочие заметки.</p>
            <table class="navbox"><tr><td>НАВИГАЦИЯ_МУСОР</td></tr></table>
          </div>
        </div>
      </body></html>`;
    expect(isMediaWikiHtml(wikiHtml)).toBe(true);
    const full = extractPageText(wikiHtml, 4000);
    expect(full).toContain("Урон: 190");
    expect(full).toContain("Терра-клинок");
    expect(full).not.toContain("НАВИГАЦИЯ_МУСОР");
    expect(full).not.toContain("[править]");

    // Section filter with Russian/English alias `крафт` -> `Рецепты`.
    const craftOnly = extractPageText(wikiHtml, 4000, "крафт");
    expect(craftOnly).toContain("## Рецепты");
    expect(craftOnly).toContain("Кузнечная наковальня");
    expect(craftOnly).not.toContain("Длинное описание истории");
    expect(extractSectionFromText("## Intro\nhello\n## Crafting\nAnvil + Bar", "рецепт")).toContain(
      "Anvil + Bar",
    );
  });
});

describe("fetchPageText — Obsidian origin & error preservation", () => {
  const origFetch = (window as unknown as { fetch?: unknown }).fetch;
  const origLocation = window.location;

  function setWindowLocation(loc: { origin: string; protocol: string }): void {
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...origLocation, ...loc },
    });
  }

  afterEach(() => {
    requestUrlMock.mockReset();
    clearPageFetchCache();
    (window as unknown as { fetch?: unknown }).fetch = origFetch;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: origLocation,
    });
  });

  it("skips window.fetch inside app://obsidian.md and preserves the real requestUrl error", async () => {
    setWindowLocation({ origin: "app://obsidian.md", protocol: "app:" });
    expect(isObsidianOrigin()).toBe(true);

    const fetchSpy = jest.fn();
    (window as unknown as { fetch?: unknown }).fetch = fetchSpy;
    requestUrlMock.mockRejectedValueOnce(new Error("net::ERR_CONNECTION_TIMED_OUT"));

    const res = await fetchPageText("https://www.switchbladegaming.com/terraria/");
    expect(res.ok).toBe(false);
    expect(res.error).toContain("ERR_CONNECTION_TIMED_OUT");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("reports Cloudflare bot check clearly without calling window.fetch in Obsidian", async () => {
    setWindowLocation({ origin: "app://obsidian.md", protocol: "app:" });
    const fetchSpy = jest.fn();
    (window as unknown as { fetch?: unknown }).fetch = fetchSpy;
    requestUrlMock.mockResolvedValueOnce({
      status: 403,
      text: "<html><head><title>Just a moment...</title></head></html>",
    });

    const res = await fetchPageText("https://forums.terraria.org/index.php");
    expect(res.ok).toBe(false);
    expect(res.error).toContain("HTTP 403");
    expect(res.error).toContain("Cloudflare");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("preserves the requestUrl error when window.fetch fails with generic Failed to fetch outside Obsidian", async () => {
    setWindowLocation({ origin: "https://example.org", protocol: "https:" });
    expect(isObsidianOrigin()).toBe(false);

    requestUrlMock.mockResolvedValueOnce({ status: 503, text: "unavailable" });
    (window as unknown as { fetch?: unknown }).fetch = jest
      .fn()
      .mockRejectedValue(new TypeError("Failed to fetch"));

    const res = await fetchPageText("https://example.org/page");
    expect(res.ok).toBe(false);
    expect(res.error).toBe("HTTP 503");
  });

  it("returns compact JSON cleanly for MediaWiki / JSON API responses", async () => {
    setWindowLocation({ origin: "app://obsidian.md", protocol: "app:" });
    requestUrlMock.mockResolvedValueOnce({
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      text: '{"query":{"pages":[{"title":"Терра-клинок"}]}}',
    });
    const res = await fetchPageText(
      "https://terraria.wiki.gg/ru/api.php?action=query&format=json&titles=Терра-клинок",
    );
    expect(res.ok).toBe(true);
    expect(res.text).toBe('{"query":{"pages":[{"title":"Терра-клинок"}]}}');
  });

  it("suggests matching wiki pages when a MediaWiki /wiki/ URL returns 404", async () => {
    setWindowLocation({ origin: "app://obsidian.md", protocol: "app:" });
    expect(parseMediaWikiArticleUrl("https://terraria.wiki.gg/ru/wiki/Терра-лезвие")).toEqual({
      origin: "https://terraria.wiki.gg",
      langPrefix: "/ru/",
      title: "Терра-лезвие",
    });

    requestUrlMock
      .mockResolvedValueOnce({ status: 404, text: "Not Found" })
      .mockResolvedValueOnce({
        status: 200,
        text: JSON.stringify({ query: { search: [{ title: "Терра-клинок" }] } }),
      });

    const res = await fetchPageText("https://terraria.wiki.gg/ru/wiki/Терра-лезвие");
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Closest wiki pages");
    expect(res.error).toContain("Терра-клинок");
  });

  it("parses MediaWiki base URLs and resolves redirects + missing suggestions in batch", async () => {
    expect(parseMediaWikiBaseUrl("https://terraria.wiki.gg/ru/wiki/")).toEqual({
      origin: "https://terraria.wiki.gg",
      langPrefix: "/ru/",
    });

    setWindowLocation({ origin: "app://obsidian.md", protocol: "app:" });
    requestUrlMock
      .mockResolvedValueOnce({
        status: 200,
        headers: { "content-type": "application/json" },
        text: JSON.stringify({
          query: {
            redirects: [{ from: "Терра-лезвие", to: "Терра-клинок" }],
            pages: [
              { title: "Терра-клинок", fullurl: "https://terraria.wiki.gg/ru/wiki/Терра-клинок" },
              { title: "Несуществующий предмет", missing: true },
            ],
          },
        }),
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: { "content-type": "application/json" },
        text: JSON.stringify({
          query: { search: [{ title: "Несуществующий предмет (страница)" }] },
        }),
      });

    const resolved = await resolveMediaWikiTitles("https://terraria.wiki.gg/ru", [
      "Терра-лезвие",
      "Несуществующий предмет",
    ]);
    expect(resolved).toEqual([
      {
        queryTitle: "Терра-лезвие",
        found: true,
        canonicalTitle: "Терра-клинок",
        url: "https://terraria.wiki.gg/ru/wiki/Терра-клинок",
      },
      {
        queryTitle: "Несуществующий предмет",
        found: false,
        suggestions: [
          {
            title: "Несуществующий предмет (страница)",
            url: "https://terraria.wiki.gg/ru/wiki/%D0%9D%D0%B5%D1%81%D1%83%D1%89%D0%B5%D1%81%D1%82%D0%B2%D1%83%D1%8E%D1%89%D0%B8%D0%B9_%D0%BF%D1%80%D0%B5%D0%B4%D0%BC%D0%B5%D1%82_(%D1%81%D1%82%D1%80%D0%B0%D0%BD%D0%B8%D1%86%D0%B0)",
          },
        ],
      },
    ]);
  });

  it("detects SPA shells, discovers API endpoints in JS bundles, and reads structured career portal JSON", async () => {
    setWindowLocation({ origin: "app://obsidian.md", protocol: "app:" });

    const spaHtml = `<html><head>
      <title>Карьерный портал - FriendWork</title>
      <script type="module" crossorigin src="/assets/index-DWtGOFsN.js"></script>
    </head><body><div id="root"></div><div id="main"></div></body></html>`;
    expect(isSpaShellHtml(spaHtml, "Карьерный портал - FriendWork")).toBe(true);
    expect(extractSpaScriptUrls(spaHtml, "https://jobs.friend.work/skillbox")).toEqual([
      "https://jobs.friend.work/assets/index-DWtGOFsN.js",
    ]);

    const jsBundle = `const n="skillbox";fetch(\`https://api.friend.work/Publication/CareerPortal?token=\${n}\`);`;
    expect(discoverApiCandidatesFromJs(jsBundle, "https://jobs.friend.work/skillbox")).toEqual([
      "https://api.friend.work/Publication/CareerPortal?token=skillbox",
    ]);

    const portalJson = JSON.stringify({
      company: {
        name: "Центр развития карьеры Skillbox",
        description: "<p>Помогаем нашим выпускникам найти работу</p>",
      },
      publications: [
        {
          publishedJobId: 135036,
          title: "Практика для ML-инженера в WID (удаленно, РФ)",
          salaryFrom: 0,
          salaryTo: 0,
          city: "",
          workplaceType: "Remote",
          employmentType: "Halftime",
          publishDateTime: "2026-12-22T07:50:29.653",
          description: "<p>Разработка ML-моделей и Computer Vision</p>",
          externalPublicationUrl: "/skillbox/135036",
        },
        {
          publishedJobId: 134860,
          title: "Графический дизайнер на фриланс в backpack agency (удаленно)",
          salaryFrom: 50000,
          salaryTo: 90000,
          city: "",
          workplaceType: "Remote",
          employmentType: "Project",
          publishDateTime: "2026-12-18T12:33:30.397",
          description: "<p>Дизайн баннеров и полиграфии</p>",
          externalPublicationUrl: "/skillbox/134860",
        },
      ],
    });

    requestUrlMock
      .mockResolvedValueOnce({ status: 200, headers: { "content-type": "text/html" }, text: spaHtml })
      .mockResolvedValueOnce({ status: 200, headers: { "content-type": "application/javascript" }, text: jsBundle })
      .mockResolvedValueOnce({ status: 200, headers: { "content-type": "application/json" }, text: portalJson });

    const res = await fetchPageText("https://jobs.friend.work/skillbox", { maxChars: 3000 });
    expect(res.ok).toBe(true);
    expect(res.viaApi).toBe(true);
    expect(res.title).toBe("Центр развития карьеры Skillbox");
    expect(res.text).toContain("Всего вакансий: 2");
    expect(res.text).toContain("ML-инженера");
    expect(res.text).toContain("50");
    expect(res.text).toContain("https://jobs.friend.work/skillbox/135036");
    expect(res.links?.some((l) => l.url === "https://jobs.friend.work/skillbox/134860")).toBe(true);

    // Filtering by query returns matching vacancies in detail.
    clearPageFetchCache();
    const filtered = formatJsonForReading(portalJson, {
      pageUrl: "https://jobs.friend.work/skillbox",
      maxChars: 3000,
      query: "дизайнер",
    });
    expect(filtered.text).toContain("совпало с «дизайнер»: 1");
    expect(filtered.text).toContain("Дизайн баннеров");
  });

  it("extracts page links and follows matching links in parallel with followPageLinks", async () => {
    setWindowLocation({ origin: "app://obsidian.md", protocol: "app:" });

    const indexHtml = `<html><head><title>Docs Index</title></head><body><article>
      <h1>Guide</h1>
      <p>Welcome to the documentation portal with installation and configuration articles.</p>
      <a href="/docs/install">Установка и запуск</a>
      <a href="/docs/faq">Частые вопросы</a>
      <a href="https://external.org/guide">External Guide</a>
      <a href="/privacy">Privacy</a>
    </article></body></html>`;

    const links = extractPageLinks(indexHtml, "https://docs.test/");
    expect(links.map((l) => l.url)).toEqual([
      "https://docs.test/docs/install",
      "https://docs.test/docs/faq",
      "https://external.org/guide",
    ]);

    requestUrlMock.mockImplementation(({ url }: { url: string }) => {
      if (url === "https://docs.test/") {
        return Promise.resolve({ status: 200, headers: { "content-type": "text/html" }, text: indexHtml });
      }
      if (url === "https://docs.test/docs/install") {
        return Promise.resolve({
          status: 200,
          headers: { "content-type": "text/html" },
          text: "<html><head><title>Установка</title></head><body><article><p>Выполните npm install и npm run build для сборки проекта.</p></article></body></html>",
        });
      }
      return Promise.resolve({ status: 404, text: "not found" });
    });

    const followed = await followPageLinks("https://docs.test/", {
      match: "установка",
      maxLinks: 2,
      sameDomainOnly: true,
    });
    expect(followed.ok).toBe(true);
    expect(followed.followedPages).toHaveLength(1);
    expect(followed.followedPages[0].url).toBe("https://docs.test/docs/install");
    expect(followed.followedPages[0].ok).toBe(true);
    expect(followed.followedPages[0].text).toContain("npm install");
  });
});
