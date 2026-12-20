import { extractPageText, extractPageTitle, isFetchablePageUrl } from "../pageFetch";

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
});
