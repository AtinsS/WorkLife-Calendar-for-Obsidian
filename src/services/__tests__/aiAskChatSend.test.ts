/**
 * Integration tests for AiAskChat.send() — the tool-call loop must always
 * terminate, feed tool results back, honor abort, and survive HTTP-400
 * backends. The model is mocked; the tool executor runs for real against the
 * task store in the end-to-end case.
 */
import { get } from "svelte/store";
import { streamAiChat, type AiToolCall } from "../aiProvider";
import { executeChatTool } from "../aiChatTools";
import { MAX_TOOL_ROUNDS } from "../chatAgent";
import { AiAskChat } from "../AiAskChat";
import { settings } from "../../ui/stores";
import { tasks, projects } from "../../task-tracker/stores";

jest.mock("../aiProvider", () => ({
  ...(jest.requireActual("../aiProvider") as Record<string, unknown>),
  streamAiChat: jest.fn(),
}));

jest.mock("../aiChatTools", () => ({
  ...(jest.requireActual("../aiChatTools") as Record<string, unknown>),
  executeChatTool: jest.fn(),
}));

jest.mock("../aiChatStorage", () => ({
  ...(jest.requireActual("../aiChatStorage") as Record<string, unknown>),
  saveAiChatSnapshot: jest.fn().mockResolvedValue(undefined),
  saveAiChatSession: jest.fn().mockResolvedValue({
    version: 2,
    activeId: "s1",
    sessions: [],
  }),
  loadAiChatStore: jest.fn().mockResolvedValue({
    version: 2,
    activeId: null,
    sessions: [],
  }),
}));

const streamMock = streamAiChat as jest.MockedFunction<typeof streamAiChat>;
const toolExecMock = executeChatTool as jest.MockedFunction<typeof executeChatTool>;

interface SendableChat {
  mount(): void;
  prefill(text: string): void;
  send(): Promise<void>;
  isRunning: boolean;
}

function makeApp() {
  return {
    workspace: { getActiveViewOfType: () => null },
    vault: {
      getMarkdownFiles: () => [],
      cachedRead: () => Promise.resolve(""),
      getAbstractFileByPath: () => null,
    },
  } as never;
}

function makeChat(): { chat: SendableChat; root: HTMLElement } {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const chat = new AiAskChat(makeApp(), root, [], "ctx") as unknown as SendableChat;
  chat.mount();
  return { chat, root };
}

function toolCall(name: string, args: Record<string, unknown> = {}): AiToolCall {
  return { id: `call_${name}`, name, args };
}

beforeEach(() => {
  streamMock.mockReset();
  toolExecMock.mockReset();
  toolExecMock.mockResolvedValue({ output: "tool says ok" });
  tasks.set([]);
  projects.set([]);
  settings.update((s) => ({
    ...s,
    ollamaEnabled: true,
    aiWebSearchEnabled: false,
    aiChatToolsEnabled: true,
    aiChatThinking: false,
    aiChatTemperature: 0.4,
    aiChatTopP: undefined,
    aiChatMaxTokens: 0,
    aiChatSystemPrompt: "",
    ollamaContextSize: 0,
    userName: "",
    aiName: "",
    userAbout: "",
    aiTone: "",
  }));
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("AiAskChat.send — plain answers", () => {
  it("returns a normal answer without touching tools and stays usable", async () => {
    streamMock.mockResolvedValueOnce("Hello!");
    const { chat } = makeChat();
    chat.prefill("hi");
    await chat.send();

    const saved = (chat as unknown as { messages: Array<{ role: string; text: string; tools?: string[] }> }).messages;
    expect(saved).toHaveLength(2);
    expect(saved[1]).toMatchObject({ role: "assistant", text: "Hello!" });
    expect(saved[1].tools).toBeUndefined();
    expect(streamMock).toHaveBeenCalledTimes(1);
    // Pure greeting sends ZERO tool schemas (saves ~10k tokens per casual turn).
    expect(streamMock.mock.calls[0][3]?.tools).toBeUndefined();
    expect(chat.isRunning).toBe(false);

    // Chat must accept the next message (not stuck in running state).
    streamMock.mockResolvedValueOnce("Second");
    chat.prefill("again");
    await chat.send();
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(chat.isRunning).toBe(false);
  });

  it("passes generation settings through to the provider call", async () => {
    settings.update((s) => ({
      ...s,
      aiChatTemperature: 0.9,
      aiChatTopP: 0.5,
      aiChatMaxTokens: 128,
      ollamaContextSize: 16384,
    }));
    streamMock.mockResolvedValueOnce("ok");
    const { chat } = makeChat();
    chat.prefill("hi");
    await chat.send();
    const opts = streamMock.mock.calls[0][3];
    expect(opts).toMatchObject({
      temperature: 0.9,
      topP: 0.5,
      maxTokens: 128,
      contextSize: 16384,
    });
  });

  it("appends the custom system prompt and today date", async () => {
    settings.update((s) => ({ ...s, aiChatSystemPrompt: "Always answer with a haiku." }));
    streamMock.mockResolvedValueOnce("ok");
    const { chat } = makeChat();
    chat.prefill("hi");
    await chat.send();
    const messages = streamMock.mock.calls[0][2];
    const system = String(messages[0].content);
    expect(system).toContain("Always answer with a haiku.");
    expect(system).toMatch(/Today is \d{4}-\d{2}-\d{2}/);
  });
});

describe("AiAskChat.send — tool loop", () => {
  it("runs a tool for real, feeds the result back and finishes", async () => {
    const realExecute = jest.requireActual("../aiChatTools").executeChatTool as typeof executeChatTool;
    toolExecMock.mockImplementation((app, call) => realExecute(app, call));

    // Round 1: model asks for create_task. Round 2: final text.
    streamMock
      .mockImplementationOnce((_c, _m, _msgs, opts) => {
        opts?.onToolCalls?.([toolCall("create_task", { title: "Milk from chat" })]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce("Created the task for you.");

    const { chat, root } = makeChat();
    chat.prefill("add a task to buy milk");
    await chat.send();

    // The task really exists in the store.
    const all = get(tasks);
    expect(all).toHaveLength(1);
    expect(all[0].title).toBe("Milk from chat");
    expect(root.querySelector(".ai-ask-open-tasks-btn")).not.toBeNull();

    const saved = (chat as unknown as {
      messages: Array<{ role: string; text: string; tools?: string[] }>;
    }).messages;
    const answer = saved[saved.length - 1];
    expect(answer).toMatchObject({
      role: "assistant",
      text: "Created the task for you.",
      tools: ["create_task"],
    });

    // Round 2 must carry the tool result back to the model.
    expect(streamMock).toHaveBeenCalledTimes(2);
    const secondCallMessages = streamMock.mock.calls[1][2];
    expect(secondCallMessages[secondCallMessages.length - 1]).toMatchObject({
      role: "tool",
      name: "create_task",
    });
    expect(String(secondCallMessages[secondCallMessages.length - 1].content)).toContain(
      "Milk from chat",
    );
    expect(secondCallMessages[secondCallMessages.length - 2]).toMatchObject({
      role: "assistant",
      tool_calls: [toolCall("create_task", { title: "Milk from chat" })],
    });
    expect(chat.isRunning).toBe(false);
  });

  it("caps runaway tool loops at MAX_TOOL_ROUNDS batches and still answers", async () => {
    // Model calls a tool on every round that offers tools.
    streamMock
      .mockImplementation((_c, _m, _msgs, opts) => {
        if (opts?.tools?.length) {
          opts.onToolCalls?.([toolCall("list_tasks", {})]);
          return Promise.resolve("");
        }
        return Promise.resolve("final answer");
      });

    const { chat } = makeChat();
    chat.prefill("loop forever");
    await chat.send();

    // 5 tool batches + 1 final round without tools.
    expect(streamMock).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS + 1);
    const lastOpts = streamMock.mock.calls[MAX_TOOL_ROUNDS][3];
    expect(lastOpts?.tools).toBeUndefined();
    expect(toolExecMock).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS);

    const saved = (chat as unknown as { messages: Array<{ text: string; tools?: string[] }> }).messages;
    expect(saved[saved.length - 1].text).toBe("final answer");
    expect(chat.isRunning).toBe(false);
  });

  it("drops tool calls that arrive on the final no-tools round instead of looping", async () => {
    streamMock.mockImplementation((_c, _m, _msgs, opts) => {
      // Model insists on tool calls on every round — even when none are offered.
      opts?.onToolCalls?.([toolCall("create_task", { title: "sneaky" })]);
      return Promise.resolve("done without tools");
    });
    const { chat } = makeChat();
    chat.prefill("создай задачу");
    await chat.send();
    // 5 tool batches on tool-offering rounds; the 6th (no-tools) round must not
    // spawn another batch — its hallucinated call is dropped and the loop ends.
    expect(streamMock).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS + 1);
    expect(toolExecMock).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS);
    const saved = (chat as unknown as { messages: Array<{ text: string }> }).messages;
    expect(saved[saved.length - 1].text).toBe("done without tools");
    expect(chat.isRunning).toBe(false);
  });

  it("shows the names of used tools on the answer bubble", async () => {
    streamMock
      .mockImplementationOnce((_c, _m, _o, opts) => {
        opts?.onToolCalls?.([toolCall("list_tasks", {})]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce("You have nothing planned.");
    const { chat, root } = makeChat();
    chat.prefill("what is planned?");
    await chat.send();
    const caption = root.querySelector(".ai-ask-msg-tools");
    expect(caption?.textContent).toContain("list_tasks");
  });

  it("still renders a bubble when the model answers with text only after tools", async () => {
    streamMock
      .mockImplementationOnce((_c, _m, _o, opts) => {
        opts?.onToolCalls?.([toolCall("list_tasks", {})]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce("");
    const { chat, root } = makeChat();
    chat.prefill("hi");
    await chat.send();
    // No eternal typing dots — a real placeholder instead.
    expect(root.querySelectorAll(".ai-typing-loader")).toHaveLength(0);
    expect(root.querySelector(".ai-ask-msg-body")?.textContent).toBeTruthy();
    expect(chat.isRunning).toBe(false);
  });
});

describe("AiAskChat.send — live streaming", () => {
  it("streams answer text, live grouped tool steps, and agent progress bar inside the bubble", async () => {
    const { chat, root } = makeChat();
    let sawLiveToolText = "";
    let sawAgentPhraseDuringTool = "";
    let sawAgentPhraseBetweenRounds = "";
    let sawStreamedAnswer = "";
    let sawProgressAfterDelta = true;
    toolExecMock.mockImplementation(async () => {
      if (!sawAgentPhraseDuringTool) {
        sawAgentPhraseDuringTool = (
          root.querySelector(".ai-answer-progress-text")?.textContent || ""
        ).trim();
      }
      return { output: "ok" };
    });
    streamMock
      .mockImplementationOnce((_c, _m, _o, opts) => {
        opts?.onToolCalls?.([
          toolCall("list_tasks", {}),
          toolCall("list_tasks", {}),
        ]);
        return Promise.resolve("");
      })
      .mockImplementationOnce(async (_c, _m, _o, opts) => {
        sawLiveToolText = (root.querySelector(".ai-ask-live-tools")?.textContent || "").trim();
        sawAgentPhraseBetweenRounds = (
          root.querySelector(".ai-answer-progress-text")?.textContent || ""
        ).trim();
        opts?.onDelta?.("Привет, ", "Привет, ");
        await new Promise((r) => window.setTimeout(r, 30));
        sawStreamedAnswer = (root.querySelector(".is-streaming-text")?.textContent || "").trim();
        sawProgressAfterDelta = Boolean(root.querySelector(".ai-answer-progress"));
        return "Привет, мир!";
      });
    chat.prefill("проверь задачи");
    await chat.send();
    expect(sawLiveToolText).toContain("list_tasks ×2");
    expect(sawAgentPhraseDuringTool).toContain("задачами");
    expect(sawAgentPhraseBetweenRounds).toMatch(/анализирует/i);
    expect(sawStreamedAnswer).toBe("Привет,");
    expect(sawProgressAfterDelta).toBe(false);
    expect(root.textContent).toContain("Привет, мир!");
  });

  it("renders formatted Markdown live while streaming instead of showing raw md tokens", async () => {
    let sawHeading = "";
    let sawBold = "";
    let sawRawTokens = false;
    streamMock.mockImplementationOnce(async (_c, _m, _o, opts) => {
      opts?.onDelta?.(
        "## Итог\nВот **главн",
        "## Итог\nВот **главн",
      );
      await new Promise((r) => window.setTimeout(r, 30));
      const streamEl = root.querySelector(".is-streaming-text");
      sawHeading = (streamEl?.querySelector("h2")?.textContent || "").trim();
      sawBold = (streamEl?.querySelector("strong")?.textContent || "").trim();
      const plain = streamEl?.textContent || "";
      sawRawTokens = plain.includes("##") || plain.includes("**");
      return "## Итог\nВот **главный** вывод.";
    });
    const { chat, root } = makeChat();
    chat.prefill("сделай вывод");
    await chat.send();
    expect(sawHeading).toBe("Итог");
    expect(sawBold).toBe("главн");
    expect(sawRawTokens).toBe(false);
  });

  it("replaces legacy 48x48 loader with animated progress bar and human-readable tool status", async () => {
    const { describeAgentToolStatus } = await import("../AiAskChat");
    expect(describeAgentToolStatus("fetch_pages")).toMatch(/страниц/i);
    expect(describeAgentToolStatus("replace_in_note")).toMatch(/заметк/i);
    expect(describeAgentToolStatus("web_research")).toMatch(/источник/i);
    expect(describeAgentToolStatus("unknown_custom_tool")).toContain("unknown_custom_tool");

    // Specific targets from tool arguments + Plan -> Apply phrasing.
    expect(describeAgentToolStatus("read_note", { path: "🎮 Игры/🌳 Terraria/📜 Призыватель.md" })).toContain(
      "Призыватель",
    );
    expect(describeAgentToolStatus("search_content", { query: "Зенит" })).toContain("Зенит");
    expect(
      describeAgentToolStatus("fetch_pages", {
        urls: ["https://terraria.wiki.gg/ru/wiki/Зенит", "https://terraria.wiki.gg/ru/wiki/Калейдоскоп"],
      }),
    ).toContain("terraria.wiki.gg");
    expect(
      describeAgentToolStatus("replace_in_note", { path: "📜 Призыватель.md" }, { planMode: true }),
    ).toMatch(/Планирует правку.*Призыватель/);
  });

  it("shows the specific note being read and planned in the live progress phrase", async () => {
    settings.update((s) => ({ ...s, aiPlanNoteEdits: true }));
    const { chat, root } = makeChat();
    const seenPhrases: string[] = [];
    toolExecMock.mockImplementation(async (appArg, call, sig, opts) => {
      const phrase = (root.querySelector(".ai-answer-progress-text")?.textContent || "").trim();
      if (phrase) seenPhrases.push(phrase);
      return (jest.requireActual("../aiChatTools").executeChatTool as typeof executeChatTool)(
        appArg,
        call,
        sig,
        opts,
      );
    });
    streamMock
      .mockImplementationOnce((_c, _m, _o, opts) => {
        opts?.onToolCalls?.([
          toolCall("read_note", { path: "Folder/Призыватель.md" }),
          toolCall("replace_in_note", {
            path: "Folder/Призыватель.md",
            edits: [{ find: "A", replace: "B" }],
          }),
        ]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce("Готово.");

    chat.prefill("обнови заметку");
    await chat.send();

    expect(seenPhrases.some((p) => p.includes("Читает заметку «Призыватель»"))).toBe(true);
    expect(seenPhrases).toContain("Планирует правку «Призыватель»…");
  });

  it("renders model step plan as expandable step chips in ai-ask-thinking-answer and in the saved reply", async () => {
    const { chat, root } = makeChat();
    toolExecMock.mockResolvedValue({ output: "Прочитано 2 заметки" });

    let sawLiveChips = 0;
    let sawExpandedDetail = "";
    let sawAttachedToolInDetail = "";

    streamMock
      .mockImplementationOnce((_c, _m, _o, opts) => {
        opts?.onToolCalls?.([
          {
            id: "p1",
            name: "update_plan",
            args: {
              steps: [
                { id: "s1", title: "Прочитать заметки", status: "in_progress", detail: "Призыватель и Маг" },
                { id: "s2", title: "Прицепить ссылки", status: "pending", detail: "Обновить таблицы через replace_in_note" },
              ],
            },
          },
          { id: "t1", name: "read_note", args: { path: "Призыватель.md" } },
        ]);
        return Promise.resolve("");
      })
      .mockImplementationOnce(async (_c, _m, _o, opts) => {
        const chips = root.querySelectorAll(".ai-ask-live-plan .ai-ask-step-chip");
        sawLiveChips = chips.length;
        // Click the second step chip to expand and inspect it while streaming.
        const secondChip = chips[1] as HTMLButtonElement | undefined;
        secondChip?.click();
        sawExpandedDetail = (
          root.querySelector(".ai-ask-step-detail .ai-ask-step-detail-text")?.textContent || ""
        ).trim();

        // Click the first step chip to verify executed tools attached to step 1.
        const freshFirstChip = root.querySelectorAll(".ai-ask-live-plan .ai-ask-step-chip")[0] as HTMLButtonElement | undefined;
        freshFirstChip?.click();
        sawAttachedToolInDetail = (
          root.querySelector(".ai-ask-step-tools-list")?.textContent || ""
        ).trim();

        // Mark plan done before returning final answer.
        opts?.onToolCalls?.([
          {
            id: "p2",
            name: "update_plan",
            args: {
              steps: [
                { id: "s1", title: "Прочитать заметки", status: "done", detail: "Призыватель и Маг" },
                { id: "s2", title: "Прицепить ссылки", status: "done", detail: "Обновить таблицы через replace_in_note" },
              ],
            },
          },
        ]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce("Готово, ссылки прицеплены.");

    chat.prefill("сделай гайд со ссылками");
    await chat.send();

    expect(sawLiveChips).toBe(2);
    expect(sawExpandedDetail).toContain("replace_in_note");
    expect(sawAttachedToolInDetail).toContain("read_note");

    // Completed message also displays the expandable step plan chips.
    const savedPlan = root.querySelector(".ai-ask-msg-plan");
    expect(savedPlan).toBeTruthy();
    const savedChips = savedPlan?.querySelectorAll(".ai-ask-step-chip");
    expect(savedChips?.length).toBe(2);
    (savedChips?.[1] as HTMLButtonElement | undefined)?.click();
    expect(
      (root.querySelector(".ai-ask-msg-plan .ai-ask-step-detail-text")?.textContent || "").trim(),
    ).toContain("replace_in_note");
  });

  it("clears bottom status bar when streaming answer and after turn finishes", async () => {
    const { chat, root } = makeChat();
    let statusDuringStreaming = "";
    streamMock.mockImplementationOnce(async (_c, _m, _o, opts) => {
      opts?.onDelta?.("Готово", "Готово");
      await new Promise((r) => window.setTimeout(r, 25));
      statusDuringStreaming =
        (root.querySelector(".ai-sch-status-text")?.textContent || "").trim();
      return "Готово!";
    });
    chat.prefill("привет");
    await chat.send();
    expect(statusDuringStreaming).toBe("");
    expect(root.querySelector(".ai-ask-status.busy")).toBeNull();
    expect((root.querySelector(".ai-sch-status-text")?.textContent || "").trim()).toBe("");
  });

  it("collapses tool activity list by default and expands clean grouped summary on click", async () => {
    const { chat, root } = makeChat();
    toolExecMock
      .mockResolvedValueOnce({ output: "### Terraria/Воин.md\nbody" })
      .mockResolvedValueOnce({ output: "Fetched 4/4 pages in parallel:\n\n..." });
    streamMock
      .mockImplementationOnce((_c, _m, _o, opts) => {
        opts?.onToolCalls?.([
          toolCall("read_note", { path: "Terraria/Воин.md" }),
          toolCall("fetch_pages", { urls: ["https://a.test", "https://b.test"] }),
        ]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce("Готово.");
    chat.prefill("проверь заметки");
    await chat.send();

    const toggle = root.querySelector(".ai-ask-msg-tools-toggle") as HTMLButtonElement | null;
    const body = root.querySelector(".ai-ask-msg-tools-body") as HTMLElement | null;
    expect(toggle).toBeTruthy();
    expect(body).toBeTruthy();
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(body?.hidden).toBe(true);
    expect(body?.hasClass("is-collapsed")).toBe(true);

    toggle?.click();
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(body?.hidden).toBe(false);
    expect(body?.hasClass("is-collapsed")).toBe(false);
    expect(body?.textContent).toContain("Воин");

    // Clicking again collapses it back.
    toggle?.click();
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(body?.hidden).toBe(true);
  });

  it("groups and deduplicates noisy toolResults in buildToolActivitySummary", async () => {
    const { buildToolActivitySummary } = await import("../AiAskChat");
    const tools = [
      "read_note",
      "read_note",
      "fetch_pages",
      "fetch_pages",
      "web_research",
      "edit_note",
    ];
    const results = [
      "### 📚 Моя библиотека/🎮 Игры/🌳 Terraria/⚔️ Воин.md (lines 1–150 of 150, 5897 chars total)",
      "### 📚 Моя библиотека/🎮 Игры/🌳 Terraria/⚔️ Воин.md (lines 30–150 of 150, 5897 chars total)",
      "Fetched 4/4 pages in parallel:",
      "Fetched 8/8 pages in parallel:",
      "Не могу достоверно выполнить проверку: предоставленные источники не содержат ответов...",
      "Edited note: 📚 Моя библиотека/🎮 Игры/🌳 Terraria/⚔️ Воин.md (mode=replace) (+93 / -77 lines).",
    ];
    const summary = buildToolActivitySummary(tools, results);
    expect(summary.length).toBeLessThanOrEqual(4);
    expect(summary.find((s) => s.icon === "📄")?.text).toContain("Воин");
    expect(summary.find((s) => s.icon === "🌐")?.text).toMatch(/12/);
    expect(summary.find((s) => s.icon === "✎")?.text).toContain("+93 / -77");
  });
});

describe("AiAskChat.send — token usage", () => {
  it("sums usage across tool rounds and renders message + session captions", async () => {
    toolExecMock.mockResolvedValue({ output: "tool says ok" });
    let round = 0;
    streamMock.mockImplementation((_c, _m, _msgs, opts) => {
      round += 1;
      opts?.onUsage?.({
        promptTokens: round * 10,
        completionTokens: round,
        totalTokens: round * 10 + round,
      });
      if (round === 1) {
        opts?.onToolCalls?.([toolCall("list_tasks", {})]);
        return Promise.resolve("");
      }
      return Promise.resolve("All set.");
    });

    const { chat, root } = makeChat();
    chat.prefill("hi");
    await chat.send();

    const saved = (chat as unknown as {
      messages: Array<{ usage?: { promptTokens: number; completionTokens: number; totalTokens: number } }>;
    }).messages;
    // Round 1: 10+1=11, round 2: 20+2=22 → totals summed.
    expect(saved[saved.length - 1].usage).toEqual({
      promptTokens: 30,
      completionTokens: 3,
      totalTokens: 33,
    });

    const msgCaption = root.querySelector(".ai-ask-msg-usage");
    expect(msgCaption?.textContent).toContain("33");
    expect(msgCaption?.getAttribute("title")).toContain("30");
    expect(msgCaption?.getAttribute("title")).toContain("3");

    const counter = root.querySelector(".ai-ask-tokens-text");
    expect(counter?.textContent).toContain("33");
  });

  it("keeps a running session total over several messages and resets on new chat", async () => {
    streamMock.mockImplementation((_c, _m, _o, opts) => {
      opts?.onUsage?.({ promptTokens: 40, completionTokens: 10, totalTokens: 50 });
      return Promise.resolve("answer");
    });
    const { chat, root } = makeChat();
    chat.prefill("one");
    await chat.send();
    chat.prefill("two");
    await chat.send();
    expect(root.querySelector(".ai-ask-tokens-text")?.textContent).toContain("100");

    // Header now has the ℹ briefing button instead of ＋; new chat lives in the ⋯ menu.
    const infoBtn = root.querySelector(".ai-ask-info-btn") as HTMLButtonElement | null;
    expect(infoBtn).not.toBeNull();
    expect(infoBtn?.textContent).toBe("ℹ");
    expect(root.querySelector('.ai-ask-icon-btn[title="New chat"], .ai-ask-icon-btn[title="Новый чат"]')).toBeNull();

    // Open ℹ modal and confirm there is no footer New Chat / OK button.
    infoBtn?.click();
    expect(document.querySelector(".ai-info-modal")).not.toBeNull();
    expect(document.querySelector(".ai-info-new-chat")).toBeNull();
  });

  it("opens the ChatInfoModal briefing from the header ℹ button", () => {
    const { root } = makeChat();
    const infoBtn = root.querySelector(".ai-ask-info-btn") as HTMLButtonElement | null;
    expect(infoBtn).not.toBeNull();
    infoBtn?.click();
    const modalEl = document.querySelector(".ai-info-modal");
    expect(modalEl).not.toBeNull();
    expect(modalEl?.querySelectorAll(".ai-info-item")).toHaveLength(7);
    expect(modalEl?.querySelectorAll("button")).toHaveLength(0);
  });

  it("shows the idle placeholder before any usage is known", async () => {
    streamMock.mockResolvedValueOnce("no usage reported");
    const { chat, root } = makeChat();
    chat.prefill("hi");
    await chat.send();
    expect(root.querySelector(".ai-ask-msg-usage")).toBeNull();
    expect(root.querySelector(".ai-ask-tokens-text")?.textContent).toContain("—");
  });
});

describe("AiAskChat composer chrome", () => {
  it("shows @-mention and tools controls and opens the mention popup", () => {
    const { chat, root } = makeChat();
    const toolsBtn = root.querySelector(".ai-ask-tools-btn");
    expect(toolsBtn?.textContent).toBeTruthy();

    const mentionBtn = Array.from(root.querySelectorAll(".ai-ask-tools-btn")).find((b) =>
      (b.textContent || "").trim() === "@",
    ) as HTMLButtonElement | undefined;
    expect(mentionBtn).toBeTruthy();
    mentionBtn?.click();

    const popup = root.querySelector(".ai-ask-mention");
    expect(popup).toBeTruthy();

    // Typing @ in the composer also opens the picker.
    const input = root.querySelector(".ai-ask-input") as HTMLTextAreaElement;
    input.value = "look at @";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(root.querySelector(".ai-ask-mention")).toBeTruthy();
    expect(chat.isRunning).toBe(false);
  });
});

describe("AiAskChat.send — failure paths", () => {
  it("retries once without tools when the backend rejects them (HTTP 400)", async () => {
    streamMock
      .mockRejectedValueOnce(new Error("OLLAMA HTTP 400: tool support missing"))
      .mockResolvedValueOnce("plain answer");
    const { chat } = makeChat();
    chat.prefill("покажи задачи");
    await chat.send();

    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(streamMock.mock.calls[0][3]?.tools).toBeDefined();
    expect(streamMock.mock.calls[1][3]?.tools).toBeUndefined();
    const saved = (chat as unknown as { messages: Array<{ text: string }> }).messages;
    expect(saved[saved.length - 1].text).toBe("plain answer");
    expect(chat.isRunning).toBe(false);
  });

  it("does not swallow non-tool errors and recovers for the next message", async () => {
    streamMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const { chat, root } = makeChat();
    chat.prefill("hi");
    await chat.send();
    expect(root.querySelector(".ai-ask-status.error")).toBeTruthy();
    expect(chat.isRunning).toBe(false);

    streamMock.mockResolvedValueOnce("recovered");
    chat.prefill("again");
    await chat.send();
    const saved = (chat as unknown as { messages: Array<{ text: string }> }).messages;
    expect(saved[saved.length - 1].text).toBe("recovered");
  });

  it("aborts a hanging request via the Stop button without freezing the chat", async () => {
    streamMock.mockImplementation((_c, _m, _o, opts) => {
      return new Promise((_resolve, reject) => {
        const err = new DOMException("Aborted", "AbortError");
        if (opts?.signal?.aborted) {
          reject(err);
          return;
        }
        opts?.signal?.addEventListener("abort", () => reject(err), { once: true });
      });
    });
    const { chat, root } = makeChat();
    chat.prefill("hang please");
    const pending = chat.send();
    // Let the request start, then hit Stop (same handler as the button).
    await new Promise((r) => window.setTimeout(r, 0));
    (root.querySelector(".ai-ask-send") as HTMLButtonElement | null)?.click();
    await pending;

    expect(chat.isRunning).toBe(false);
    expect(root.querySelector(".ai-ask-status.error")).toBeFalsy();
    // Chat is usable afterwards.
    streamMock.mockResolvedValueOnce("alive");
    chat.prefill("still there?");
    await chat.send();
    const saved = (chat as unknown as { messages: Array<{ text: string }> }).messages;
    expect(saved[saved.length - 1].text).toBe("alive");
  });

  it("stops the tool loop mid-way when aborted between rounds", async () => {
    let call = 0;
    streamMock.mockImplementation((_c, _m, _o, opts) => {
      call += 1;
      if (call === 1) {
        opts?.onToolCalls?.([toolCall("list_tasks", {})]);
        return Promise.resolve("");
      }
      return new Promise((_resolve, reject) => {
        const err = new DOMException("Aborted", "AbortError");
        if (opts?.signal?.aborted) {
          reject(err);
          return;
        }
        opts?.signal?.addEventListener("abort", () => reject(err), { once: true });
      });
    });
    const { chat, root } = makeChat();
    chat.prefill("hi");
    const pending = chat.send();
    await new Promise((r) => window.setTimeout(r, 0));
    (root.querySelector(".ai-ask-send") as HTMLButtonElement | null)?.click();
    await pending;
    expect(chat.isRunning).toBe(false);
    expect(root.querySelector(".ai-ask-status.error")).toBeFalsy();
  });
});

describe("AiAskChat transparent note edits & Plan -> Apply", () => {
  beforeEach(() => {
    settings.update((s) => ({ ...s, aiPlanNoteEdits: false }));
  });

  it("renders clickable note-edit chip with diff badge and per-message undo button", async () => {
    const { chat, root } = makeChat();
    const undoFn = jest.fn().mockResolvedValue(undefined);
    toolExecMock.mockResolvedValueOnce({
      output: "Updated Guide.md: applied 2/2 replacements. (+3 / -1 lines).",
      undo: undoFn,
      noteEdit: {
        path: "Folder/Guide.md",
        action: "edited",
        added: 3,
        removed: 1,
        warnings: [],
        undo: undoFn,
      },
    });
    streamMock
      .mockImplementationOnce((_c, _m, _o, opts) => {
        opts?.onToolCalls?.([toolCall("replace_in_note", { path: "Guide.md", edits: [] })]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce("Ссылки добавлены.");

    chat.prefill("прицепи ссылки");
    await chat.send();

    const chip = root.querySelector(".ai-ask-note-edit-chip");
    expect(chip?.textContent).toContain("Guide");
    expect(chip?.textContent).toContain("+3 −1");

    const undoBtn = root.querySelector(".ai-ask-msg-edit-undo") as HTMLButtonElement | null;
    expect(undoBtn).toBeTruthy();
    undoBtn?.click();
    await new Promise((r) => window.setTimeout(r, 10));
    expect(undoFn).toHaveBeenCalledTimes(1);
    expect(root.querySelector(".ai-ask-msg-edits.is-undone")).toBeTruthy();
  });

  it("shows Plan -> Apply card without touching vault when plan mode is enabled, then applies on click", async () => {
    const store: Record<string, string> = { "Guide.md": "# Guide\nOld line\n" };
    const fileStub = { path: "Guide.md", basename: "Guide", extension: "md", stat: { mtime: 1 } };
    const app = {
      workspace: { getActiveViewOfType: () => null, getLeaf: () => ({ openFile: jest.fn() }) },
      vault: {
        getMarkdownFiles: () => [fileStub],
        cachedRead: () => Promise.resolve(store["Guide.md"]),
        read: () => Promise.resolve(store["Guide.md"]),
        getAbstractFileByPath: (p: string) => (store[p] !== undefined ? fileStub : null),
        modify: (_f: unknown, next: string) => {
          store["Guide.md"] = next;
          return Promise.resolve();
        },
      },
    } as never;
    settings.update((s) => ({ ...s, aiPlanNoteEdits: true }));
    const root = document.createElement("div");
    document.body.appendChild(root);
    const chat = new AiAskChat(app, root, [], "ctx") as unknown as SendableChat;
    chat.mount();

    toolExecMock.mockImplementation((appArg, call, sig, opts) =>
      (jest.requireActual("../aiChatTools").executeChatTool as typeof executeChatTool)(appArg, call, sig, opts),
    );
    streamMock
      .mockImplementationOnce((_c, _m, _o, opts) => {
        opts?.onToolCalls?.([
          toolCall("replace_in_note", {
            path: "Guide.md",
            edits: [{ find: "Old line", replace: "[Новая строка](https://terraria.wiki.gg/ru/wiki/Зенит)" }],
          }),
        ]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce("Подготовил план правок для Guide.md.");

    chat.prefill("добавь ссылку в Guide");
    await chat.send();

    expect(store["Guide.md"]).toBe("# Guide\nOld line\n");
    const planCard = root.querySelector(".ai-ask-plan-card");
    expect(planCard?.textContent).toContain("Guide");
    const applyBtn = root.querySelector(".ai-ask-plan-apply") as HTMLButtonElement | null;
    expect(applyBtn).toBeTruthy();

    applyBtn?.click();
    await new Promise((r) => window.setTimeout(r, 20));

    expect(store["Guide.md"]).toContain("[Новая строка](https://terraria.wiki.gg/ru/wiki/Зенит)");
    expect(root.querySelector(".ai-ask-plan-card")).toBeNull();
    expect(root.querySelector(".ai-ask-note-edit-chip")?.textContent).toContain("Guide");
  });
});

describe("AiAskChat edit / regenerate", () => {
  interface EditableChat extends SendableChat {
    editUserMessage(index: number): void;
    regenerateAssistant(index: number): Promise<void>;
    prefill(text: string): void;
  }

  type Msgs = Array<{ role: string; text: string }>;
  const msgs = (c: unknown) => (c as unknown as { messages: Msgs }).messages;

  it("edit replaces the user turn and drops later replies", async () => {
    streamMock.mockResolvedValueOnce("first answer");
    const { chat } = makeChat();
    chat.prefill("hi");
    await chat.send();
    expect(msgs(chat)).toHaveLength(2);

    const editable = chat as EditableChat;
    editable.editUserMessage(0);
    streamMock.mockResolvedValueOnce("second answer");
    editable.prefill("hi edited");
    await editable.send();

    const saved = msgs(editable);
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ role: "user", text: "hi edited" });
    expect(saved[1]).toMatchObject({ role: "assistant", text: "second answer" });
    expect(streamMock).toHaveBeenCalledTimes(2);
  });

  it("regenerate re-runs the turn and replaces only the assistant reply", async () => {
    streamMock.mockResolvedValueOnce("draft one");
    const { chat } = makeChat();
    chat.prefill("question");
    await chat.send();

    const editable = chat as EditableChat;
    streamMock.mockResolvedValueOnce("draft two");
    await editable.regenerateAssistant(1);

    const saved = msgs(editable);
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ role: "user", text: "question" });
    expect(saved[1]).toMatchObject({ role: "assistant", text: "draft two" });
    expect(chat.isRunning).toBe(false);
  });
it("enables Analyst Mode toggle and shows save-report / make-tasks actions after analytical replies", async () => {
    const realExecute = jest.requireActual("../aiChatTools").executeChatTool as typeof executeChatTool;
    toolExecMock.mockImplementation((app, call) => realExecute(app, call));

    settings.update((s) => ({ ...s, aiChatAnalystMode: true, aiWebSearchEnabled: true }));
    const { chat, root } = makeChat();

    const analystBtn = root.querySelector(".ai-ask-analyst-btn") as HTMLButtonElement | null;
    expect(analystBtn).not.toBeNull();
    expect(analystBtn?.getAttribute("aria-pressed")).toBe("true");

    streamMock
      .mockImplementationOnce((_c, _m, _msgs, opts) => {
        opts?.onToolCalls?.([
          toolCall("analyze_data", {
            data: [
              { name: "A", price: 100 },
              { name: "B", price: 200 },
            ],
            action: "summarize",
          }),
        ]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce(
        "## Краткий вывод\nПроанализировано 2 позиции: медиана цены 150, разброс от 100 до 200. Рекомендую вариант A.",
      );

    chat.prefill("проанализируй цены");
    await chat.send();

    expect(root.querySelector(".ai-ask-report-actions")).not.toBeNull();
    const actionButtons = root.querySelectorAll(".ai-ask-report-action-btn");
    expect(actionButtons.length).toBe(2);
  });
it("shows what each plan step is doing live and what was done + executed tools on saved messages", async () => {
    const realExecute = jest.requireActual("../aiChatTools").executeChatTool as typeof executeChatTool;
    toolExecMock.mockImplementation((app, call) => realExecute(app, call));

    settings.update((s) => ({ ...s, aiChatToolsEnabled: true }));
    const { chat, root } = makeChat();

    let sawDoingLive = "";
    let sawDoneLive = "";
    streamMock
      .mockImplementationOnce((_c, _m, _msgs, opts) => {
        opts?.onToolCalls?.([
          {
            id: "p1",
            name: "update_plan",
            args: {
              steps: [
                { id: "s1", title: "Загрузить данные", status: "done", action: "Читает JSON", result: "Прочитано 2 позиции" },
                { id: "s2", title: "Сравнить варианты", status: "in_progress", action: "Строит таблицу цен" },
              ],
            },
          },
          {
            id: "t1",
            name: "analyze_data",
            args: {
              data: [
                { name: "A", price: 100 },
                { name: "B", price: 200 },
              ],
              action: "compare",
            },
          },
        ]);
        return Promise.resolve("");
      })
      .mockImplementationOnce((_c, _m, _o, opts) => {
        const doingRow = root.querySelector('.ai-ask-live-plan [data-step-row="doing"]');
        sawDoingLive = (doingRow?.textContent || "").trim();

        const firstChip = root.querySelectorAll(".ai-ask-live-plan .ai-ask-step-chip")[0] as HTMLButtonElement | undefined;
        firstChip?.click();
        const doneRow = root.querySelector('.ai-ask-live-plan [data-step-row="done"]');
        sawDoneLive = (doneRow?.textContent || "").trim();

        opts?.onToolCalls?.([
          {
            id: "p2",
            name: "update_plan",
            args: {
              steps: [
                { id: "s1", title: "Загрузить данные", status: "done" },
                { id: "s2", title: "Сравнить варианты", status: "done", result: "Таблица готова (2 позиции)" },
              ],
            },
          },
        ]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce("Готово!");

    chat.prefill("сравни варианты");
    await chat.send();

    expect(sawDoingLive).toContain("Что делает");
    expect(sawDoingLive).toContain("Строит таблицу цен");
    expect(sawDoneLive).toContain("Что сделано");
    expect(sawDoneLive).toContain("Прочитано 2 позиции");

    // Completed message preserves both result ("Что сделано") and executed tools list!
    const savedPlan = root.querySelector(".ai-ask-msg-plan");
    expect(savedPlan).not.toBeNull();
    const savedChips = savedPlan?.querySelectorAll(".ai-ask-step-chip");
    expect(savedChips?.length).toBe(2);

    (savedChips?.[1] as HTMLButtonElement | undefined)?.click();
    expect(root.querySelector('.ai-ask-msg-plan [data-step-row="done"]')?.textContent).toContain("Таблица готова (2 позиции)");
    expect(root.querySelector(".ai-ask-msg-plan .ai-ask-step-tools-list")?.textContent).toContain("analyze_data");
  });
});

describe("AiAskChat.send — token-saving guards (tools, auto-open note, auto-search)", () => {
  it("skips web planner, vault search, and auto-open note body on standalone task commands", async () => {
    const bigNoteContent = `# Giant Note\n${"SECRET_OPEN_NOTE_BODY ".repeat(200)}`;
    const openFile = { path: "OpenTab.md", basename: "OpenTab", extension: "md", stat: { mtime: 123 } };
    const readSpy = jest.fn().mockResolvedValue(bigNoteContent);
    const app = {
      workspace: { getActiveViewOfType: () => ({ file: openFile }) },
      vault: {
        getMarkdownFiles: () => [openFile],
        cachedRead: readSpy,
        getAbstractFileByPath: () => null,
      },
    } as never;

    settings.update((s) => ({
      ...s,
      aiWebSearchEnabled: true,
      aiVaultRetrieveEnabled: true,
      aiChatToolsEnabled: true,
      aiChatThinking: false,
      aiPlanNoteEdits: false,
      aiChatAnalystMode: false,
    }));

    const root = document.createElement("div");
    document.body.appendChild(root);
    // Constructor with no explicit files calls resolveActiveFiles(app) → OpenTab.md is auto-followed.
    const chat = new AiAskChat(app, root) as unknown as SendableChat & {
      setContext: (files: unknown[], label?: string, opts?: { autoFollowed?: boolean }) => void;
    };
    chat.mount();

    streamMock.mockResolvedValueOnce("Задача добавлена.");
    chat.prefill("добавь задачу на завтра");
    await chat.send();

    // Exactly ONE streamAiChat call (web planner skipped!).
    expect(streamMock).toHaveBeenCalledTimes(1);
    // Auto-open note body was NOT injected on a standalone task command.
    expect(readSpy).not.toHaveBeenCalled();

    const messages = streamMock.mock.calls[0][2];
    const toolNames = (streamMock.mock.calls[0][3]?.tools ?? []).map((t) => t.name);
    expect(toolNames).toContain("create_task");
    expect(toolNames).toContain("enable_tools");
    expect(toolNames).not.toContain("manage_events");
    expect(toolNames).not.toContain("read_note");
    expect(toolNames).not.toContain("vault_stats");
    expect(toolNames).not.toContain("update_plan");
    expect(String(messages[0].content)).not.toContain("Plugin & creator identity:");
    expect(String(messages[messages.length - 1].content)).not.toContain("SECRET_OPEN_NOTE_BODY");
  });

  it("sends zero tools and skips auto-open note on simple math even when a note is open", async () => {
    const openFile = { path: "OpenTab.md", basename: "OpenTab", extension: "md", stat: { mtime: 123 } };
    const readSpy = jest.fn().mockResolvedValue("OPEN_NOTE_TEXT");
    const app = {
      workspace: { getActiveViewOfType: () => ({ file: openFile }) },
      vault: {
        getMarkdownFiles: () => [openFile],
        cachedRead: readSpy,
        getAbstractFileByPath: () => null,
      },
    } as never;

    settings.update((s) => ({
      ...s,
      aiWebSearchEnabled: true,
      aiVaultRetrieveEnabled: true,
      aiChatToolsEnabled: true,
      aiChatAnalystMode: false,
    }));

    const root = document.createElement("div");
    document.body.appendChild(root);
    const chat = new AiAskChat(app, root) as unknown as SendableChat;
    chat.mount();

    streamMock.mockResolvedValueOnce("4");
    chat.prefill("сколько будет 2+2");
    await chat.send();

    expect(streamMock).toHaveBeenCalledTimes(1);
    expect(streamMock.mock.calls[0][3]?.tools).toBeUndefined();
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("invalidates injectedNoteStamps after earlier note-carrying turns fall out of the sliding history window", async () => {
    const noteBody = "# Guide\nORIGINAL_GUIDE_CONTENT";
    const guideFile = { path: "Guide.md", basename: "Guide", extension: "md", stat: { mtime: 100 } };
    const app = {
      workspace: { getActiveViewOfType: () => null },
      vault: {
        getMarkdownFiles: () => [guideFile],
        cachedRead: () => Promise.resolve(noteBody),
        getAbstractFileByPath: () => null,
      },
    } as never;

    settings.update((s) => ({
      ...s,
      aiWebSearchEnabled: false,
      aiVaultRetrieveEnabled: false,
      aiChatToolsEnabled: true,
      aiChatAnalystMode: false,
    }));

    const root = document.createElement("div");
    document.body.appendChild(root);
    // Explicitly attached note.
    const chat = new AiAskChat(app, root, [guideFile as never], "Guide") as unknown as SendableChat & {
      messages: Array<{ role: "user" | "assistant"; text: string }>;
    };
    chat.mount();

    // Seed a long conversation where turn 0 had the full guide, followed by 12 huge turns that push turn 0 out of the 14k window.
    const huge = "длинный текст ".repeat(500);
    chat.messages = [{ role: "user", text: `переделай второй абзац\nNote context:\n### Guide.md\n${noteBody}` }];
    for (let i = 0; i < 12; i++) {
      chat.messages.push({ role: "assistant", text: `${huge} ${i}` });
      chat.messages.push({ role: "user", text: `переделай второй абзац шаг ${i}` });
    }

    // Set an existing stamp as if turn 0 had injected Guide.md in full.
    const internal = chat as unknown as {
      injectedNoteStamps: Map<string, { mtime: number; length: number }>;
      injectedNoteMsgByPath: Map<string, unknown>;
    };
    internal.injectedNoteStamps.set("Guide.md", { mtime: 100, length: noteBody.length });
    internal.injectedNoteMsgByPath.set("Guide.md", chat.messages[0]);

    streamMock.mockResolvedValueOnce("Готово.");
    chat.prefill("переделай второй абзац");
    await chat.send();

    // Because turn 0 fell out of the 14k sliding history window, Guide.md must have been re-injected in full (not as "unchanged").
    const sentMessages = streamMock.mock.calls[0][2];
    const lastUserMsg = String(sentMessages[sentMessages.length - 1].content);
    expect(lastUserMsg).toContain("ORIGINAL_GUIDE_CONTENT");
    expect(lastUserMsg).not.toContain("unchanged — full content was already provided earlier");
  });
});

describe("AiAskChat.send — note creation preview modal & default Plan -> Apply", () => {
  function makeVaultApp(initialStore: Record<string, string> = {}) {
    const store: Record<string, string> = { ...initialStore };
    const makeFileStub = (p: string) => ({
      path: p,
      basename: p.replace(/\.md$/i, "").split("/").pop() || p,
      extension: "md",
      stat: { mtime: 1 },
    });
    const app = {
      workspace: { getActiveViewOfType: () => null, getLeaf: () => ({ openFile: jest.fn() }) },
      vault: {
        getMarkdownFiles: () => Object.keys(store).map(makeFileStub),
        cachedRead: (f: { path: string }) => Promise.resolve(store[f.path] ?? ""),
        read: (f: { path: string }) => Promise.resolve(store[f.path] ?? ""),
        getAbstractFileByPath: (p: string) => (store[p] !== undefined ? makeFileStub(p) : null),
        create: (p: string, content: string) => {
          store[p] = content;
          return Promise.resolve(makeFileStub(p));
        },
        modify: (f: { path: string }, next: string) => {
          store[f.path] = next;
          return Promise.resolve();
        },
        createFolder: () => Promise.resolve(),
      },
    } as never;
    return { app, store };
  }

  it("enables Plan -> Apply by default, opens preview modal on note creation, and saves edited text on Apply", async () => {
    settings.update((s) => ({
      ...s,
      aiWebSearchEnabled: false,
      aiVaultRetrieveEnabled: false,
      aiChatToolsEnabled: true,
      aiPlanNoteEdits: undefined,
      aiChatAnalystMode: false,
    }));
    const { app, store } = makeVaultApp();
    const root = document.createElement("div");
    document.body.appendChild(root);
    const chat = new AiAskChat(app, root, [], "ctx") as unknown as SendableChat;
    chat.mount();

    const realExecute = jest.requireActual("../aiChatTools").executeChatTool as typeof executeChatTool;
    toolExecMock.mockImplementation((appArg, call, sig, opts) => realExecute(appArg, call, sig, opts));

    streamMock
      .mockImplementationOnce((_c, _m, _o, opts) => {
        opts?.onToolCalls?.([
          toolCall("create_note", { title: "Итоги встречи", content: "# Итоги встречи\nПункт 1" }),
          toolCall("append_note", { path: "Итоги встречи.md", content: "Пункт 2" }),
        ]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce("Подготовил заметку «Итоги встречи».");

    chat.prefill("создай заметку Итоги встречи");
    await chat.send();

    // Vault must NOT be touched before Apply.
    expect(store["Итоги встречи.md"]).toBeUndefined();
    // Plan card rendered with Preview button.
    expect(root.querySelector(".ai-ask-plan-card")).not.toBeNull();
    expect(root.querySelector(".ai-ask-plan-preview-btn")).not.toBeNull();

    // Preview modal opened automatically on Preview tab for newly created note.
    const modal = document.querySelector(".ai-note-preview-modal");
    expect(modal).not.toBeNull();
    expect(modal?.querySelector(".ai-note-preview-action.is-created")).not.toBeNull();
    expect(modal?.querySelector(".ai-note-preview-markdown")?.textContent).toContain("Пункт 2");

    // Switch to Edit tab, tweak the note text, and click Apply.
    (modal?.querySelector('.ai-note-preview-tab[data-tab="edit"]') as HTMLButtonElement).click();
    const editor = modal?.querySelector(".ai-note-preview-editor") as HTMLTextAreaElement;
    expect(editor.value).toContain("Пункт 2");
    editor.value = "# Итоги встречи\nПункт 1\nПункт 2 (проверено)\n";
    editor.dispatchEvent(new Event("input", { bubbles: true }));

    (modal?.querySelector(".ai-note-preview-apply") as HTMLButtonElement).click();
    await new Promise((r) => window.setTimeout(r, 25));

    expect(store["Итоги встречи.md"]).toBe("# Итоги встречи\nПункт 1\nПункт 2 (проверено)\n");
    expect(document.querySelector(".ai-note-preview-modal")).toBeNull();
    expect(root.querySelector(".ai-ask-plan-card")).toBeNull();
    expect(root.querySelector(".ai-ask-note-edit-chip")?.textContent).toContain("Итоги встречи");
  });

  it("keeps vault untouched when user clicks Cancel in the auto-opened preview modal", async () => {
    settings.update((s) => ({
      ...s,
      aiWebSearchEnabled: false,
      aiVaultRetrieveEnabled: false,
      aiChatToolsEnabled: true,
      aiPlanNoteEdits: undefined,
      aiChatAnalystMode: false,
    }));
    const { app, store } = makeVaultApp({ "Notes.md": "# Notes\nInitial\n" });
    const root = document.createElement("div");
    document.body.appendChild(root);
    const chat = new AiAskChat(app, root, [], "ctx") as unknown as SendableChat;
    chat.mount();

    const realExecute = jest.requireActual("../aiChatTools").executeChatTool as typeof executeChatTool;
    toolExecMock.mockImplementation((appArg, call, sig, opts) => realExecute(appArg, call, sig, opts));

    streamMock
      .mockImplementationOnce((_c, _m, _o, opts) => {
        opts?.onToolCalls?.([
          toolCall("replace_in_note", {
            path: "Notes.md",
            edits: [{ find: "Initial", replace: "Changed" }],
          }),
        ]);
        return Promise.resolve("");
      })
      .mockResolvedValueOnce("Предложил правку в Notes.md.");

    chat.prefill("измени заметку Notes");
    await chat.send();

    expect(store["Notes.md"]).toBe("# Notes\nInitial\n");
    const modal = document.querySelector(".ai-note-preview-modal");
    expect(modal).not.toBeNull();
    // Existing note opens on diff tab showing removed & added lines.
    expect(modal?.querySelector(".ai-note-diff-row.is-remove")?.textContent).toContain("Initial");
    expect(modal?.querySelector(".ai-note-diff-row.is-add")?.textContent).toContain("Changed");

    (modal?.querySelector(".ai-note-preview-cancel") as HTMLButtonElement).click();
    await new Promise((r) => window.setTimeout(r, 15));

    expect(store["Notes.md"]).toBe("# Notes\nInitial\n");
    expect(document.querySelector(".ai-note-preview-modal")).toBeNull();
    expect(root.querySelector(".ai-ask-plan-card")).toBeNull();
  });
});
