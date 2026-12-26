import type { App } from "obsidian";
import { streamAiChat, type AiChatMessage, type AiToolCall, type AiToolDefinition } from "../aiProvider";
import {
  MAX_TOOL_ROUNDS,
  TOOLS_SYSTEM,
  buildChatSystemPrompt,
  buildToolsSystemPrompt,
  compactToolOutputsInMessages,
  hasMalformedTextToolCall,
  parseTextToolCalls,
  runChatAgent,
  trimOldAssistantReasoning,
} from "../chatAgent";
import { executeChatTool } from "../aiChatTools";

jest.mock("../aiProvider", () => ({
  ...(jest.requireActual("../aiProvider") as Record<string, unknown>),
  streamAiChat: jest.fn(),
}));

jest.mock("../aiChatTools", () => ({
  ...(jest.requireActual("../aiChatTools") as Record<string, unknown>),
  executeChatTool: jest.fn(),
}));

const streamMock = streamAiChat as jest.MockedFunction<typeof streamAiChat>;
const toolExecMock = executeChatTool as jest.MockedFunction<typeof executeChatTool>;

const openaiMimo = { provider: "openai" as const, url: "https://api.xiaomimimo.com/v1", apiKey: "k" };
const appStub = {} as App;

const sampleTools: AiToolDefinition[] = [
  {
    name: "search_content",
    description: "Search content",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        regex: { type: "boolean" },
        heading: { type: "string" },
        folder: { type: "string" },
        limit: { type: "number" },
        contextChars: { type: "number" },
      },
    },
  },
  {
    name: "fetch_page",
    description: "Fetch page",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        maxChars: { type: "number" },
      },
    },
  },
];

beforeEach(() => {
  streamMock.mockReset();
  toolExecMock.mockReset();
});

describe("parseTextToolCalls & hasMalformedTextToolCall", () => {
  it("parses <tool_call> tags with JSON body", () => {
    const text = `Продолжаю.\n<tool_call>{"name": "fetch_page", "arguments": {"url": "https://terraria.wiki.gg/ru/wiki/Калейдоскоп", "maxChars": 2000}}</tool_call>`;
    const calls = parseTextToolCalls(text, sampleTools);
    expect(calls).toEqual([
      {
        id: "text_call_0",
        name: "fetch_page",
        args: { url: "https://terraria.wiki.gg/ru/wiki/Калейдоскоп", maxChars: 2000 },
      },
    ]);
    expect(hasMalformedTextToolCall(text, sampleTools)).toBe(false);
  });

  it("parses fenced JSON tool calls", () => {
    const text = '```json\n{"name": "search_content", "arguments": {"query": ".*", "regex": true}}\n```';
    expect(parseTextToolCalls(text, sampleTools)).toEqual([
      { id: "text_call_0", name: "search_content", args: { query: ".*", regex: true } },
    ]);
  });

  it("detects glued malformed plain-text tool calls from real Xiaomi MiMo output", () => {
    const leak1 =
      "Теперь вижу всю структуру. Собираю русские названия, чтобы ссылки вели на корректные страницы ru-вики.search_contentcontextChars40folder📚 Моя библиотека/🎮 Игры/🌳 Terraria/📜 Призыватель.mdheadingОружие и броняlimit6query.*regextrue";
    const leak2 =
      "Продолжаю. Мне нужен точный текст разделов с таблицами. Плюс проверю, как ru-вики именует нужные предметы, — от этого зависят URL.fetch_pagemaxChars2000urlhttps://terraria.wiki.gg/ru/wiki/Террапризмаfetch_pagemaxChars1500urlhttps://terraria.wiki.gg/ru/wiki/Калейдоскоп";
    expect(hasMalformedTextToolCall(leak1, sampleTools)).toBe(true);
    expect(hasMalformedTextToolCall(leak2, sampleTools)).toBe(true);
    expect(hasMalformedTextToolCall("Обычный ответ про Террарию и призывателя.", sampleTools)).toBe(false);
  });
});

describe("runChatAgent — MiMo reasoning, 400 recovery, length & text tool calls", () => {
  it("passes reasoning_content back on assistant tool_calls turns for MiMo thinking", async () => {
    toolExecMock.mockResolvedValue({ output: "Found 3 items" });
    streamMock
      .mockImplementationOnce((_c, _m, _msgs, opts) => {
        opts?.onReasoning?.("Think step 1", "Think step 1");
        opts?.onMeta?.({ reasoning: "Think step 1", finishReason: "tool_calls" });
        opts?.onToolCalls?.([{ id: "c1", name: "fetch_page", args: { url: "https://a.test" } }]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce("Готово!");

    const messages: AiChatMessage[] = [
      { role: "system", content: TOOLS_SYSTEM },
      { role: "user", content: "найди" },
    ];
    const res = await runChatAgent({
      app: appStub,
      conn: openaiMimo,
      model: "mimo-v2.6-pro",
      messages,
      toolsOn: true,
      tools: sampleTools,
      signal: new AbortController().signal,
      think: true,
    });

    expect(res.text).toBe("Готово!");
    const assistantTurn = messages.find((m) => m.role === "assistant" && m.tool_calls?.length);
    expect(assistantTurn?.reasoning_content).toBe("Think step 1");
    expect(res.reasoningContent).toBe("Think step 1");
    expect(res.toolTrace).toEqual([
      { id: "c1", name: "fetch_page", args: { url: "https://a.test" }, output: "Found 3 items" },
    ]);
  });

  it("recovers from HTTP 400 mentioning reasoning_content on round 2 without disabling tools", async () => {
    toolExecMock.mockResolvedValue({ output: "page text" });
    let callNum = 0;
    streamMock.mockImplementation((_c, _m, _msgs, opts) => {
      callNum += 1;
      if (callNum === 1) {
        opts?.onToolCalls?.([{ id: "c1", name: "fetch_page", args: { url: "https://a.test" } }]);
        return Promise.resolve("");
      }
      if (callNum === 2) {
        return Promise.reject(new Error('OpenAI HTTP 400: {"error":{"message":"reasoning_content is required"}}'));
      }
      expect(opts?.tools).toBeDefined();
      expect(opts?.requireReasoningContent).toBe(true);
      return Promise.resolve("Вот ссылки на ру-вики.");
    });

    const messages = [
      { role: "system", content: TOOLS_SYSTEM },
      { role: "user", content: "собирай" },
    ];
    const res = await runChatAgent({
      app: appStub,
      conn: openaiMimo,
      model: "mimo-v2.6-pro",
      messages,
      toolsOn: true,
      tools: sampleTools,
      signal: new AbortController().signal,
      think: true,
    });

    expect(res.text).toBe("Вот ссылки на ру-вики.");
    expect(streamMock).toHaveBeenCalledTimes(3);
    expect(messages[0].content).toContain(TOOLS_SYSTEM);
  });

  it("strips TOOLS_SYSTEM from system prompt if a backend genuinely rejects tools", async () => {
    streamMock
      .mockRejectedValueOnce(new Error("OLLAMA HTTP 400: tool support missing"))
      .mockResolvedValueOnce("Plain answer");

    const messages = [
      { role: "system", content: `Base prompt.\n\n${TOOLS_SYSTEM}` },
      { role: "user", content: "hi" },
    ];
    const res = await runChatAgent({
      app: appStub,
      conn: openaiMimo,
      model: "mimo-v2.6-pro",
      messages,
      toolsOn: true,
      tools: sampleTools,
      signal: new AbortController().signal,
      think: false,
    });

    expect(res.text).toBe("Plain answer");
    expect(messages[0].content).not.toContain("You can call tools");
    expect(messages[0].content).toContain("Base prompt.");
  });

  it("repairs malformed plain-text tool calls instead of returning garbled text and stopping", async () => {
    toolExecMock.mockResolvedValue({ output: "OK" });
    streamMock
      .mockResolvedValueOnce(
        "Продолжаю. Проверю URL.fetch_pagemaxChars2000urlhttps://terraria.wiki.gg/ru/wiki/Террапризма",
      )
      .mockImplementationOnce((_c, _m, _msgs, opts) => {
        const call: AiToolCall = {
          id: "c_fixed",
          name: "fetch_page",
          args: { url: "https://terraria.wiki.gg/ru/wiki/Террапризма", maxChars: 2000 },
        };
        opts?.onToolCalls?.([call]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce("Ссылка проверена и добавлена.");

    const messages = [
      { role: "system", content: TOOLS_SYSTEM },
      { role: "user", content: "собирай" },
    ];
    const res = await runChatAgent({
      app: appStub,
      conn: openaiMimo,
      model: "mimo-v2.6-pro",
      messages,
      toolsOn: true,
      tools: sampleTools,
      signal: new AbortController().signal,
      think: true,
    });

    expect(res.text).toBe("Ссылка проверена и добавлена.");
    expect(toolExecMock).toHaveBeenCalledTimes(1);
  });

  it("parses and executes structured <tool_call> text blocks", async () => {
    toolExecMock.mockResolvedValue({ output: "Wiki page text" });
    streamMock
      .mockResolvedValueOnce(
        'Сейчас загружу.\n<tool_call>{"name": "fetch_page", "arguments": {"url": "https://terraria.wiki.gg/ru/wiki/Калейдоскоп"}}</tool_call>',
      )
      .mockResolvedValueOnce("Готово: Калейдоскоп — хлыст.");

    const messages = [
      { role: "system", content: TOOLS_SYSTEM },
      { role: "user", content: "проверь калейдоскоп" },
    ];
    const res = await runChatAgent({
      app: appStub,
      conn: openaiMimo,
      model: "mimo-v2.6-pro",
      messages,
      toolsOn: true,
      tools: sampleTools,
      signal: new AbortController().signal,
      think: true,
    });

    expect(res.text).toBe("Готово: Калейдоскоп — хлыст.");
    expect(res.tools).toEqual(["fetch_page"]);
  });

  it("retries with higher maxTokens when thinking hit finish_reason=length with empty answer", async () => {
    streamMock
      .mockImplementationOnce((_c, _m, _msgs, opts) => {
        opts?.onReasoning?.("long reasoning...", "long reasoning...");
        opts?.onMeta?.({ reasoning: "long reasoning...", finishReason: "length" });
        return Promise.resolve("");
      })
      .mockImplementationOnce((_c, _m, _msgs, opts) => {
        expect(opts?.maxTokens).toBeGreaterThan(1024);
        opts?.onMeta?.({ reasoning: "done", finishReason: "stop" });
        return Promise.resolve("Полный ответ.");
      });

    const res = await runChatAgent({
      app: appStub,
      conn: openaiMimo,
      model: "mimo-v2.6-pro",
      messages: [{ role: "user", content: "вопрос" }],
      toolsOn: false,
      signal: new AbortController().signal,
      maxTokens: 1024,
      think: true,
    });

    expect(res.text).toBe("Полный ответ.");
    expect(streamMock).toHaveBeenCalledTimes(2);
  });

  it("auto-continues a text answer that stopped with finish_reason=length", async () => {
    streamMock
      .mockImplementationOnce((_c, _m, _msgs, opts) => {
        opts?.onMeta?.({ reasoning: "", finishReason: "length" });
        return Promise.resolve("Первая половина ");
      })
      .mockImplementationOnce((_c, _m, _msgs, opts) => {
        opts?.onMeta?.({ reasoning: "", finishReason: "stop" });
        return Promise.resolve("и вторая половина.");
      });

    const res = await runChatAgent({
      app: appStub,
      conn: openaiMimo,
      model: "mimo-v2.6-pro",
      messages: [{ role: "user", content: "подробно" }],
      toolsOn: false,
      signal: new AbortController().signal,
      think: false,
    });

    expect(res.text).toBe("Первая половина и вторая половина.");
    expect(streamMock).toHaveBeenCalledTimes(2);
  });

  it("handles more than 5 tool rounds on complex multi-step tasks", async () => {
    toolExecMock.mockResolvedValue({ output: "ok" });
    let n = 0;
    streamMock.mockImplementation((_c, _m, _msgs, opts) => {
      n += 1;
      if (n <= 8) {
        opts?.onToolCalls?.([{ id: `c${n}`, name: "fetch_page", args: { url: `https://a.test/${n}` } }]);
        return Promise.resolve("");
      }
      return Promise.resolve("Собрал все 8 страниц.");
    });

    const res = await runChatAgent({
      app: appStub,
      conn: openaiMimo,
      model: "mimo-v2.6-pro",
      messages: [{ role: "user", content: "собери всё" }],
      toolsOn: true,
      tools: sampleTools,
      signal: new AbortController().signal,
      think: true,
    });

    expect(res.text).toBe("Собрал все 8 страниц.");
    expect(res.tools).toHaveLength(8);
    expect(MAX_TOOL_ROUNDS).toBeGreaterThanOrEqual(16);
  });

  it("never returns an empty answer when tools ran and model returns empty text", async () => {
    toolExecMock.mockResolvedValue({ output: "fetched page" });
    streamMock
      .mockImplementationOnce((_c, _m, _msgs, opts) => {
        opts?.onToolCalls?.([{ id: "c1", name: "fetch_page", args: { url: "https://a.test" } }]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce("");

    const res = await runChatAgent({
      app: appStub,
      conn: openaiMimo,
      model: "mimo-v2.6-pro",
      messages: [{ role: "user", content: "прицепи ссылки" }],
      toolsOn: true,
      tools: sampleTools,
      signal: new AbortController().signal,
      think: true,
    });

    expect(res.text.trim().length).toBeGreaterThan(0);
    expect(res.text).toContain("fetch_page");
  });

  it("requests a clean summary if the model emits tool_calls with empty content after round limit", async () => {
    toolExecMock.mockResolvedValue({ output: "ok" });
    let calls = 0;
    streamMock.mockImplementation((_c, _m, _msgs, opts) => {
      calls += 1;
      if (opts?.tools?.length) {
        opts?.onToolCalls?.([{ id: `c${calls}`, name: "fetch_page", args: { url: `https://a.test/${calls}` } }]);
        return Promise.resolve("");
      }
      if (calls === MAX_TOOL_ROUNDS + 1) {
        // Model still returns empty content with a stray tool_call on the first no-tools round.
        opts?.onToolCalls?.([{ id: "stray", name: "fetch_page", args: { url: "https://a.test/x" } }]);
        return Promise.resolve("");
      }
      return Promise.resolve("Ссылки проверены, но правки ещё не применены.");
    });

    const res = await runChatAgent({
      app: appStub,
      conn: openaiMimo,
      model: "mimo-v2.6-pro",
      messages: [{ role: "user", content: "сделай всё" }],
      toolsOn: true,
      tools: sampleTools,
      signal: new AbortController().signal,
      think: true,
    });

    expect(res.text).toBe("Ссылки проверены, но правки ещё не применены.");
  });

  it("compacts older bulky tool outputs while keeping write tools intact", () => {
    const messages: AiChatMessage[] = [
      { role: "user", content: "go" },
      { role: "tool", name: "fetch_page", content: `Header\n${"x".repeat(4000)} https://wiki.test/1` },
      { role: "tool", name: "replace_in_note", content: "Updated Guide.md: applied 5/5" },
      { role: "tool", name: "fetch_page", content: `Page 3\n${"y".repeat(4000)}` },
      { role: "tool", name: "fetch_page", content: `Page 4\n${"z".repeat(4000)}` },
      { role: "tool", name: "fetch_page", content: `Page 5\n${"w".repeat(4000)}` },
      { role: "tool", name: "fetch_page", content: `Page 6\n${"v".repeat(4000)}` },
    ];
    const beforeTotal = messages.reduce((s, m) => s + m.content.length, 0);
    const afterTotal = compactToolOutputsInMessages(messages, 9000, 2);
    expect(afterTotal).toBeLessThan(beforeTotal / 2);
    // Write tool output is never compacted.
    expect(messages[2].content).toBe("Updated Guide.md: applied 5/5");
    // Compacted web output keeps its URL.
    expect(messages[1].content).toContain("https://wiki.test/1");
    expect(messages[1].content).toContain("compacted");
  });

  it("trims older assistant reasoning_content to empty string while keeping the latest", () => {
    const messages: AiChatMessage[] = [
      { role: "assistant", content: "", reasoning_content: "old thought ".repeat(50), tool_calls: [] },
      {
        role: "assistant",
        content: "",
        reasoning_content: "latest thought ".repeat(400),
        tool_calls: [{ id: "c2", name: "fetch_page", args: { url: "https://a.test" } }],
      },
    ];
    trimOldAssistantReasoning(messages);
    expect(messages[0].reasoning_content).toBe("");
    expect(messages[1].reasoning_content?.length).toBe(4000);
  });

  it("unlocks additional tools mid-turn when the model calls enable_tools", async () => {
    const extraTool: AiToolDefinition = {
      name: "create_task",
      description: "Create task",
      parameters: { type: "object", properties: { title: { type: "string" } } },
    };
    const enableTool: AiToolDefinition = {
      name: "enable_tools",
      description: "Enable tools",
      parameters: { type: "object", properties: { groups: { type: "array" } } },
    };
    toolExecMock.mockResolvedValue({ output: "Created task" });

    let round = 0;
    streamMock.mockImplementation((_c, _m, _msgs, opts) => {
      round += 1;
      if (round === 1) {
        expect(opts?.tools?.map((t) => t.name)).not.toContain("create_task");
        opts?.onToolCalls?.([{ id: "e1", name: "enable_tools", args: { groups: ["tasks"] } }]);
        return Promise.resolve("");
      }
      if (round === 2) {
        expect(opts?.tools?.map((t) => t.name)).toContain("create_task");
        opts?.onToolCalls?.([{ id: "t1", name: "create_task", args: { title: "From unlocked tool" } }]);
        return Promise.resolve("");
      }
      return Promise.resolve("Задача создана.");
    });

    const res = await runChatAgent({
      app: appStub,
      conn: openaiMimo,
      model: "mimo-v2.6-pro",
      messages: [{ role: "user", content: "сделай задачу" }],
      toolsOn: true,
      tools: [enableTool],
      allEnabledTools: [extraTool],
      signal: new AbortController().signal,
      think: false,
    });

    expect(res.text).toBe("Задача создана.");
    expect(res.tools).toEqual(["enable_tools", "create_task"]);
  });

  it("includes Plan -> Apply instructions in system prompt and passes tool args to onToolStart", async () => {
    const sys = buildChatSystemPrompt({
      style: "open",
      toolsOn: true,
      webSearchOn: false,
      planNoteEditsOn: true,
    });
    expect(sys).toContain("Plan → Apply mode is ON");
    expect(sys).toContain("NOT saved to disk yet");

    toolExecMock.mockResolvedValue({ output: "ok" });
    const started: Array<{ name: string; args?: Record<string, unknown> }> = [];
    streamMock
      .mockImplementationOnce((_c, _m, _msgs, opts) => {
        opts?.onToolCalls?.([{ id: "c1", name: "read_note", args: { path: "Guide.md" } }]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce("Прочитал Guide.md.");

    await runChatAgent({
      app: appStub,
      conn: openaiMimo,
      model: "mimo-v2.6-pro",
      messages: [{ role: "user", content: "прочти Guide.md" }],
      toolsOn: true,
      tools: sampleTools,
      dryRunNoteEdits: true,
      signal: new AbortController().signal,
      think: false,
      onToolStart: (name, args) => started.push({ name, args }),
    });

    expect(started).toEqual([{ name: "read_note", args: { path: "Guide.md" } }]);
  });

  it("handles update_plan without consuming round batches and attaches executed tools to the active step", async () => {
    const updatePlanTool: AiToolDefinition = {
      name: "update_plan",
      description: "Update plan",
      parameters: { type: "object", properties: { steps: { type: "array" } } },
    };
    toolExecMock.mockResolvedValue({ output: "Found Terraria notes" });
    const planUpdates: Array<Array<{ id: string; title: string; status: string; tools?: unknown[] }>> = [];

    let round = 0;
    streamMock.mockImplementation((_c, _m, _msgs, opts) => {
      round += 1;
      if (round === 1) {
        opts?.onToolCalls?.([
          {
            id: "p1",
            name: "update_plan",
            args: {
              steps: [
                { id: "s1", title: "Прочитать заметки", status: "in_progress", action: "Читает заметки Маг и Воин" },
                { id: "s2", title: "Добавить ссылки", status: "pending", action: "Обновит таблицы через replace_in_note" },
              ],
            },
          },
          { id: "t1", name: "search_content", args: { query: "Террария" } },
        ]);
        return Promise.resolve("");
      }
      if (round === 2) {
        opts?.onToolCalls?.([
          {
            id: "p2",
            name: "update_plan",
            args: {
              steps: [
                { id: "s1", title: "Прочитать заметки", status: "done", result: "Найдены 2 заметки по Террарии" },
                { id: "s2", title: "Добавить ссылки", status: "done", result: "Ссылки добавлены" },
              ],
            },
          },
        ]);
        return Promise.resolve("");
      }
      return Promise.resolve("Готово!");
    });

    const res = await runChatAgent({
      app: appStub,
      conn: openaiMimo,
      model: "mimo-v2.6-pro",
      messages: [{ role: "user", content: "сделай гайд" }],
      toolsOn: true,
      tools: [updatePlanTool, ...sampleTools],
      signal: new AbortController().signal,
      think: true,
      onPlanUpdate: (steps) => planUpdates.push(steps),
    });

    expect(res.text).toBe("Готово!");
    // update_plan must NOT pollute user-visible tools or toolTrace.
    expect(res.tools).toEqual(["search_content"]);
    expect(res.toolTrace?.map((t) => t.name)).toEqual(["search_content"]);
    expect(planUpdates.length).toBeGreaterThanOrEqual(3);
    expect(res.planSteps).toHaveLength(2);
    expect(res.planSteps?.[0].status).toBe("done");
    expect(res.planSteps?.[0].action).toBe("Читает заметки Маг и Воин");
    expect(res.planSteps?.[0].result).toBe("Найдены 2 заметки по Террарии");
    expect(res.planSteps?.[0].tools).toEqual([
      { name: "search_content", target: "Террария", summary: "Found Terraria notes" },
    ]);
    expect(res.planSteps?.[1].status).toBe("done");
    expect(res.planSteps?.[1].action).toBe("Обновит таблицы через replace_in_note");
    expect(res.planSteps?.[1].result).toBe("Ссылки добавлены");
  });

  it("credits AtinsS and GitHub URL by default when asked who created the assistant", () => {
    const defaultPrompt = buildChatSystemPrompt({
      style: "open",
      toolsOn: false,
      webSearchOn: false,
      userName: "Алекс",
    });
    expect(defaultPrompt).toContain("Создатель плагина AtinsS — GitHub: https://github.com/AtinsS");
    expect(defaultPrompt).toContain("https://github.com/AtinsS");

    const customPrompt = buildChatSystemPrompt({
      style: "open",
      toolsOn: false,
      webSearchOn: false,
      creatorName: "CustomAuthor",
      creatorUrl: "https://github.com/CustomAuthor",
    });
    expect(customPrompt).toContain("Создатель плагина CustomAuthor — GitHub: https://github.com/CustomAuthor");
  });

  it("instructs the AI to address the user by name when enabled and suppresses it when disabled", () => {
    const enabled = buildChatSystemPrompt({
      style: "open",
      toolsOn: false,
      webSearchOn: false,
      userName: "Алекс",
      useUserName: true,
    });
    expect(enabled).toContain("Address the user naturally by name (Алекс)");

    const disabled = buildChatSystemPrompt({
      style: "open",
      toolsOn: false,
      webSearchOn: false,
      userName: "Алекс",
      useUserName: false,
    });
    expect(disabled).not.toContain("Алекс");
    expect(disabled).toContain("do NOT address the user by personal name");
    expect(disabled).toContain("Создатель плагина AtinsS");
  });

  it("keeps system prompt compact on normal commands while injecting full creator identity on identity questions", () => {
    const taskPrompt = buildChatSystemPrompt({
      style: "open",
      toolsOn: true,
      webSearchOn: true,
      planNoteEditsOn: true,
      userText: "добавь задачу на завтра",
      activeGroups: ["tasks"],
      hasEnableTools: true,
      hasUpdatePlan: false,
    });
    expect(taskPrompt).not.toContain("Plugin & creator identity:");
    expect(taskPrompt).toContain("WorkLife Calendar");
    expect(taskPrompt).toContain("Tool rules:");
    expect(taskPrompt).not.toContain("fetch_pages");
    expect(taskPrompt).not.toContain("replace_in_note");
    expect(taskPrompt).not.toContain("Plan → Apply mode is ON");

    const identityPrompt = buildChatSystemPrompt({
      style: "open",
      toolsOn: false,
      webSearchOn: false,
      userText: "кто тебя создал?",
    });
    expect(identityPrompt).toContain("Plugin & creator identity:");
    expect(identityPrompt).toContain("Создатель плагина AtinsS — GitHub: https://github.com/AtinsS");

    const skippedWebPrompt = buildChatSystemPrompt({
      style: "open",
      toolsOn: true,
      webSearchOn: true,
      webOutcome: "skipped",
      activeGroups: ["web"],
      webToolsActive: true,
      userText: "найди вики ру и прицепи ссылки",
    });
    expect(skippedWebPrompt).toContain("Web access is available via your web tools");
  });

  it("strips dynamic Tool rules on HTTP 400 when backend rejects tools", async () => {
    streamMock
      .mockRejectedValueOnce(new Error("OLLAMA HTTP 400: tool support missing"))
      .mockResolvedValueOnce("Plain answer");

    const dynamicRule = buildToolsSystemPrompt({
      activeGroups: ["tasks"],
      hasEnableTools: true,
    });
    const messages: AiChatMessage[] = [
      { role: "system", content: `Base prompt.\n\n${dynamicRule}` },
      { role: "user", content: "добавь задачу" },
    ];
    const res = await runChatAgent({
      app: appStub,
      conn: openaiMimo,
      model: "mimo-v2.6-pro",
      messages,
      toolsOn: true,
      tools: sampleTools,
      signal: new AbortController().signal,
      think: false,
    });
    expect(res.text).toBe("Plain answer");
    expect(messages[0].content).toContain("Base prompt.");
    expect(messages[0].content).not.toContain("Tool rules:");
  });
});
