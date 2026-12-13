import { requestUrl } from "obsidian";
import { fetchPageText, withTimeout } from "../pageFetch";

const requestUrlMock = requestUrl as unknown as jest.Mock;

beforeEach(() => {
  requestUrlMock.mockReset();
});

describe("withTimeout", () => {
  it("resolves when the promise is fast enough", async () => {
    await expect(withTimeout(Promise.resolve("ok"), 1000)).resolves.toBe("ok");
  });

  it("rejects with TimeoutError when the promise hangs", async () => {
    const hang = new Promise(() => {
      /* never settles */
    });
    await expect(withTimeout(hang, 30)).rejects.toMatchObject({
      name: "TimeoutError",
    });
  });
});

describe("fetchPageText timeout", () => {
  it("fails fast instead of stalling chat", async () => {
    requestUrlMock.mockImplementation(
      () =>
        new Promise(() => {
          /* hang */
        }),
    );
    const started = Date.now();
    const res = await fetchPageText("https://slow.test/page", { timeoutMs: 50 });
    const elapsed = Date.now() - started;
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/timeout/i);
    expect(elapsed).toBeLessThan(2000);
  });
});
