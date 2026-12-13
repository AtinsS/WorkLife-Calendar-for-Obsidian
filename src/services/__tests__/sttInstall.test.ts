import {
  defaultInstallDir,
  defaultSttUrl,
  WHISPER_MODELS,
  WHISPER_WIN_X64_ZIP,
} from "../sttInstall";

describe("whisper install catalog", () => {
  it("points at ggml-org/whisper.cpp Windows x64 release", () => {
    expect(WHISPER_WIN_X64_ZIP).toContain("github.com/ggml-org/whisper.cpp/releases/download/");
    expect(WHISPER_WIN_X64_ZIP).toMatch(/whisper-bin-x64\.zip$/);
  });

  it("lists tiny/base/small models on Hugging Face", () => {
    expect(WHISPER_MODELS.map((m) => m.id)).toEqual(["tiny", "base", "small"]);
    for (const m of WHISPER_MODELS) {
      expect(m.url).toContain("huggingface.co/ggerganov/whisper.cpp/resolve/main/");
      expect(m.file.startsWith("ggml-")).toBe(true);
    }
  });
});

describe("install defaults", () => {
  it("uses a home-relative install dir", () => {
    const dir = defaultInstallDir();
    expect(dir.length).toBeGreaterThan(1);
    expect(dir.toLowerCase()).toContain("worklife-whisper");
  });

  it("exposes default local STT URL", () => {
    expect(defaultSttUrl()).toBe("http://127.0.0.1:8080");
  });
});
