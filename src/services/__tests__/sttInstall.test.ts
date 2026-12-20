import {
  defaultInstallDir,
  defaultSttUrl,
  verifySha256,
  WHISPER_MODELS,
  WHISPER_WIN_X64_SHA256,
  WHISPER_WIN_X64_ZIP,
} from "../sttInstall";

describe("whisper install catalog", () => {
  it("points at ggml-org/whisper.cpp Windows x64 release with pinned sha256", () => {
    expect(WHISPER_WIN_X64_ZIP).toContain("github.com/ggml-org/whisper.cpp/releases/download/");
    expect(WHISPER_WIN_X64_ZIP).toMatch(/whisper-bin-x64\.zip$/);
    expect(WHISPER_WIN_X64_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("verifies sha256 digests accurately", async () => {
    // SHA-256("abc")
    const abcHash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(await verifySha256(new TextEncoder().encode("abc"), abcHash)).toBe(true);
    expect(await verifySha256(new TextEncoder().encode("abd"), abcHash)).toBe(false);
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
