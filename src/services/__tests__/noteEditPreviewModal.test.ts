import type { App } from "obsidian";
import { NoteEditPreviewModal } from "../NoteEditPreviewModal";
import type { PendingNoteEdit } from "../aiChatTools";

const appStub = {} as App;

afterEach(() => {
  document.body.innerHTML = "";
});

function makeEdit(overrides: Partial<PendingNoteEdit> = {}): PendingNoteEdit {
  return {
    path: "Notes/Plan.md",
    action: "edited",
    prevContent: "# Plan\nOld line\nKeep\n",
    nextContent: "# Plan\nNew line\nKeep\n",
    added: 1,
    removed: 1,
    warnings: [],
    preview: "- Old line\n+ New line",
    ...overrides,
  };
}

describe("NoteEditPreviewModal", () => {
  it("opens on diff tab for existing note edits and preview tab for newly created notes", () => {
    const onApply = jest.fn();
    const onCancel = jest.fn();
    const editedModal = new NoteEditPreviewModal(appStub, {
      edits: [makeEdit()],
      onApply,
      onCancel,
    });
    editedModal.open();

    expect(document.querySelector(".ai-note-preview-modal")).not.toBeNull();
    expect(document.querySelector(".ai-note-preview-tab.is-active")?.textContent).toMatch(/diff/i);
    expect(document.querySelector(".ai-note-diff-row.is-remove")?.textContent).toContain("Old line");
    expect(document.querySelector(".ai-note-diff-row.is-add")?.textContent).toContain("New line");
    editedModal.close();

    const createdModal = new NoteEditPreviewModal(appStub, {
      edits: [
        makeEdit({
          path: "Notes/New.md",
          action: "created",
          prevContent: undefined,
          nextContent: "# Fresh Note\n\nHello **world**!\n",
          added: 3,
          removed: 0,
        }),
      ],
      onApply,
      onCancel,
    });
    createdModal.open();

    expect(document.querySelector(".ai-note-preview-tab.is-active")?.getAttribute("data-tab")).toBe("preview");
    expect(document.querySelector(".ai-note-preview-markdown")?.textContent).toContain("Fresh Note");
    expect(document.querySelector(".ai-note-preview-markdown strong")?.textContent).toBe("world");
    createdModal.close();
  });

  it("lets user switch tabs, edit note text inline, recompute diff/warnings, and apply edited content", async () => {
    let applied: PendingNoteEdit[] = [];
    const onApply = jest.fn((edits: PendingNoteEdit[]) => {
      applied = edits;
    });
    const onCancel = jest.fn();

    const modal = new NoteEditPreviewModal(appStub, {
      edits: [makeEdit()],
      onApply,
      onCancel,
    });
    modal.open();

    // Switch to Edit tab and modify the proposed text.
    const editTab = document.querySelector('.ai-note-preview-tab[data-tab="edit"]') as HTMLButtonElement;
    editTab.click();
    const editor = document.querySelector(".ai-note-preview-editor") as HTMLTextAreaElement;
    expect(editor).not.toBeNull();
    expect(editor.value).toContain("New line");

    editor.value = "# Plan\nEdited by user\n";
    editor.dispatchEvent(new Event("input", { bubbles: true }));

    expect(document.querySelector(".ai-note-preview-dirty-badge")).not.toBeNull();
    expect(document.querySelector(".ai-note-preview-warn-box")).toBeNull();

    // Switch back to diff tab and verify user's edit is reflected.
    const diffTab = document.querySelector('.ai-note-preview-tab[data-tab="diff"]') as HTMLButtonElement;
    diffTab.click();
    expect(document.querySelector(".ai-note-diff-row.is-add")?.textContent).toContain("Edited by user");

    // Apply from footer button.
    const applyBtn = document.querySelector(".ai-note-preview-apply") as HTMLButtonElement;
    applyBtn.click();
    await new Promise((r) => window.setTimeout(r, 10));

    expect(onApply).toHaveBeenCalledTimes(1);
    expect(applied).toHaveLength(1);
    expect(applied[0].nextContent).toBe("# Plan\nEdited by user\n");
    expect(document.querySelector(".ai-note-preview-modal")).toBeNull();
  });

  it("supports multi-note selection, Cancel callback, and closing via X without cancelling the plan", async () => {
    const onApply = jest.fn();
    const onCancel = jest.fn();
    const modal = new NoteEditPreviewModal(appStub, {
      edits: [
        makeEdit({ path: "A.md", action: "created", prevContent: undefined, nextContent: "# A\n" }),
        makeEdit({ path: "B.md", action: "edited", prevContent: "# B1\n", nextContent: "# B2\n" }),
      ],
      onApply,
      onCancel,
    });
    modal.open();

    expect(document.querySelectorAll(".ai-note-preview-pill")).toHaveLength(2);
    // Uncheck B.md so only A.md will be applied.
    const checks = document.querySelectorAll(".ai-note-preview-check") as NodeListOf<HTMLInputElement>;
    checks[1].checked = false;
    checks[1].dispatchEvent(new Event("change", { bubbles: true }));

    (document.querySelector(".ai-note-preview-apply") as HTMLButtonElement).click();
    await new Promise((r) => window.setTimeout(r, 10));
    expect(onApply).toHaveBeenCalledWith([expect.objectContaining({ path: "A.md" })]);
    expect(document.querySelector(".ai-note-preview-modal")).toBeNull();

    // Cancel button calls onCancel.
    const modal2 = new NoteEditPreviewModal(appStub, {
      edits: [makeEdit()],
      onApply,
      onCancel,
    });
    modal2.open();
    (document.querySelector(".ai-note-preview-cancel") as HTMLButtonElement).click();
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Close button (×) closes modal without invoking onApply or onCancel.
    const modal3 = new NoteEditPreviewModal(appStub, {
      edits: [makeEdit()],
      onApply,
      onCancel,
    });
    modal3.open();
    (document.querySelector(".wf-dialog-close") as HTMLButtonElement).click();
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
