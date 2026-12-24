import { renderMarkdown, renderStreamingMarkdown, stabilizeStreamingMarkdown } from "../markdown";

describe("stabilizeStreamingMarkdown & renderStreamingMarkdown", () => {
  it("auto-closes unfinished inline formatting so raw markers never flash mid-token", () => {
    expect(stabilizeStreamingMarkdown("Это **очень важн")).toBe("Это **очень важн**");
    // Half-typed closing `**` (`**слово*`) stabilizes cleanly without creating `***`.
    expect(stabilizeStreamingMarkdown("Это **слово*")).toBe("Это **слово**");
    expect(stabilizeStreamingMarkdown("Вызови `read_no")).toBe("Вызови `read_no`");
    expect(stabilizeStreamingMarkdown("Смотри [документацию](https://example.com/do")).toBe(
      "Смотри документацию",
    );
    expect(stabilizeStreamingMarkdown("Курсив *важно")).toBe("Курсив *важно*");
    // snake_case identifiers must NOT be turned into italics.
    expect(stabilizeStreamingMarkdown("Вызови create_task и")).toBe("Вызови create_task и");
  });

  it("strips bare trailing heading, list, quote, or bold markers until content arrives", () => {
    expect(stabilizeStreamingMarkdown("Вступление\n##")).toBe("Вступление");
    expect(stabilizeStreamingMarkdown("Пункт 1\n- ")).toBe("Пункт 1");
    expect(stabilizeStreamingMarkdown("Цитата\n>")).toBe("Цитата");
    expect(stabilizeStreamingMarkdown("Итог **")).toBe("Итог");
    expect(stabilizeStreamingMarkdown("Одиночный `")).toBe("Одиночный");
  });

  it("preserves verbatim content inside an unclosed fenced code block", () => {
    const code = "Пример:\n```ts\nconst x = '**raw\nconst y = `tick";
    expect(stabilizeStreamingMarkdown(code)).toBe(code);
  });

  it("renders headings, bold, lists, tables, and inline caret cleanly in DOM without raw Markdown", () => {
    const host = document.createElement("div");
    renderStreamingMarkdown(host, "## Краткий вывод\nЭто **очень важн");
    expect(host.querySelector("h2")?.textContent).toBe("Краткий вывод");
    expect(host.querySelector("strong")?.textContent).toBe("очень важн");
    expect(host.querySelector(".ai-stream-caret")).not.toBeNull();
    expect(host.textContent).not.toContain("##");
    expect(host.textContent).not.toContain("**");
  });

  it("renders streaming lists and GFM tables live as HTML", () => {
    const host = document.createElement("div");
    renderStreamingMarkdown(
      host,
      "- Первый пункт\n- Второй **жирный**\n\n| Навык | Доля |\n|---|---|\n| Figma | 11% |",
    );
    expect(host.querySelectorAll("li")).toHaveLength(2);
    expect(host.querySelector("li strong")?.textContent).toBe("жирный");
    expect(host.querySelector("table th")?.textContent).toBe("Навык");
    expect(host.querySelector("table td")?.textContent).toBe("Figma");
    expect(host.querySelector(".ai-stream-caret")).not.toBeNull();
  });

  it("does not stack duplicate click listeners when renderMarkdown runs repeatedly on the same element", () => {
    const host = document.createElement("div");
    const addSpy = jest.spyOn(host, "addEventListener");
    for (let i = 0; i < 5; i++) {
      renderMarkdown(host, `Кадр ${i} со ссылкой [Skillbox](https://jobs.friend.work/skillbox)`);
    }
    expect(addSpy.mock.calls.filter(([ev]) => ev === "click")).toHaveLength(1);
    addSpy.mockRestore();
  });
});
