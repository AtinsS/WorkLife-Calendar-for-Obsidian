import type { App } from "obsidian";
import { getChatBriefingItems, openChatInfoModal } from "../ChatInfoModal";

const mockApp = {} as App;

describe("ChatInfoModal", () => {
  it("returns 7 plain-language capability items with context and voice separated", () => {
    const items = getChatBriefingItems();
    expect(items).toHaveLength(7);
    expect(items.map((i) => i.id)).toEqual([
      "web",
      "analysis",
      "notes",
      "tasks",
      "plan",
      "context",
      "voice",
    ]);
    for (const item of items) {
      expect(item.title.trim().length).toBeGreaterThan(3);
      expect(item.desc.trim().length).toBeGreaterThan(10);
    }
  });

  it("opens modal with clean mode chips, 7 items, and no footer or example buttons", () => {
    const modal = openChatInfoModal(mockApp, {
      modes: {
        webSearchOn: true,
        vaultRetrieveOn: true,
        thinkingOn: false,
        planNoteEditsOn: true,
        analystModeOn: true,
        voiceOn: true,
      },
    });

    const contentEl = (modal as unknown as { contentEl: HTMLElement }).contentEl;
    expect(contentEl.hasClass("ai-info-modal")).toBe(true);
    expect(contentEl.querySelectorAll(".ai-info-item")).toHaveLength(7);
    expect(contentEl.querySelectorAll("button")).toHaveLength(0);
    expect(contentEl.querySelectorAll(".ai-info-mode-chip")).toHaveLength(6);
    expect(contentEl.querySelectorAll('.ai-info-mode-chip[data-mode-on="true"]')).toHaveLength(5);

    // Every mode chip must show a real localized label (never a raw i18n key like ai.askQa.*).
    for (const labelEl of Array.from(contentEl.querySelectorAll(".ai-info-mode-label"))) {
      expect(labelEl.textContent || "").not.toMatch(/^ai\./);
    }
  });
});
