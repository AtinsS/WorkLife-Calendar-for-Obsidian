import { requestUrl } from "obsidian";
import {
  buildSttServerArgs,
  checkSttServer,
  isSttServerRunning,
  sttServerBaseUrl,
  stopSttServer,
} from "../sttServer";

describe("buildSttServerArgs", () => {
  it("builds whisper-server CLI args", () => {
    expect(
      buildSttServerArgs({
        bin: "C:\\whisper.cpp\\build\\bin\\whisper-server.exe",
        model: "C:\\whisper.cpp\\models\\ggml-base.bin",
        host: "127.0.0.1",
        port: 8080,
      }),
    ).toEqual([
      "-m",
      "C:\\whisper.cpp\\models\\ggml-base.bin",
      "--host",
      "127.0.0.1",
      "--port",
      "8080",
      "-l",
      "auto",
    ]);
  });

  it("falls back to default host/port", () => {
    expect(buildSttServerArgs({ bin: "x", model: "m", host: "", port: 0 })).toEqual([
      "-m",
      "m",
      "--host",
      "127.0.0.1",
      "--port",
      "8080",
      "-l",
      "auto",
    ]);
  });
});

describe("sttServerBaseUrl", () => {
  it("formats local base URL", () => {
    expect(sttServerBaseUrl({ host: "127.0.0.1", port: 8080 })).toBe("http://127.0.0.1:8080");
    expect(sttServerBaseUrl({ host: "", port: 9000 })).toBe("http://127.0.0.1:9000");
  });
});

describe("stt server process handle", () => {
  it("is not running until started; stop is safe when idle", () => {
    expect(isSttServerRunning()).toBe(false);
    expect(stopSttServer()).toBe(false);
    expect(isSttServerRunning()).toBe(false);
  });
});

describe("checkSttServer", () => {
  it("reports unreachable when request throws", async () => {
    (requestUrl as jest.Mock).mockRejectedValue(new Error("ECONNREFUSED"));
    const res = await checkSttServer("http://127.0.0.1:1");
    expect(res.ok).toBe(false);
    expect(res.detail).toMatch(/ECONNREFUSED/);
    (requestUrl as jest.Mock).mockResolvedValue({ status: 200, text: "{}", json: {} });
  });

  it("treats HTTP 4xx as the server being up", async () => {
    (requestUrl as jest.Mock).mockResolvedValueOnce({ status: 405, text: "", json: {} });
    const res = await checkSttServer("http://127.0.0.1:8080");
    expect(res.ok).toBe(true);
    expect(res.detail).toBe("HTTP 405");
  });
});
