import { noteContentHash, normalizeNotePath, NOTE_BATCH_LIMIT } from "../protocol";

describe("noteContentHash", () => {
  it("pinned vectors — must match the app's domain/notes/hash.ts", () => {
    expect(noteContentHash("")).toBe("wvjl67o803-26c8wzs8fs1");
    expect(noteContentHash("hello")).toBe("19jqrdkps12-1w5qdiamkoz");
    expect(noteContentHash("a")).not.toBe(noteContentHash("b"));
    expect(noteContentHash("абв")).not.toBe(noteContentHash("abc"));
    expect(noteContentHash("line 1\nline 2")).not.toBe(noteContentHash("line 1\nline 3"));
  });
});

describe("notes batch protocol", () => {
  it("caps batch size", () => {
    expect(NOTE_BATCH_LIMIT).toBe(32);
  });

  it("normalizes paths the same way as the app", () => {
    expect(normalizeNotePath("Notes/todo.md")).toBe("Notes/todo.md");
    expect(normalizeNotePath("/Notes/todo.md")).toBe("Notes/todo.md");
    expect(normalizeNotePath("../secret.md")).toBeNull();
    expect(normalizeNotePath("")).toBeNull();
  });
});
