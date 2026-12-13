import {
  blobToMono16k,
  clearWasmSttCache,
  normalizeLangIso,
  resetWasmTranscriberForTests,
  setWasmTranscriberForTests,
  WASM_WHISPER_MODELS,
  transcribeWithWasm,
  type Transcriber,
} from "../wasmWhisper";

function mockDecodeAudioData(channel: Float32Array, sampleRate = 16000) {
  const close = jest.fn().mockResolvedValue(undefined);
  class FakeAudioContext {
    sampleRate = sampleRate;
    close = close;
    decodeAudioData = jest.fn().mockResolvedValue({
      sampleRate,
      getChannelData: () => channel,
    });
  }
  (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
  return close;
}

describe("WASM Whisper model catalog", () => {
  it("lists tiny/base/small with size hints", () => {
    expect(WASM_WHISPER_MODELS.map((m) => m.id)).toEqual([
      "Xenova/whisper-tiny",
      "Xenova/whisper-base",
      "Xenova/whisper-small",
    ]);
    for (const m of WASM_WHISPER_MODELS) {
      expect(m.sizeHint).toMatch(/MB/);
    }
  });
});

describe("normalizeLangIso", () => {
  it("maps plugin locale codes to Whisper language names", () => {
    expect(normalizeLangIso("ru")).toBe("russian");
    expect(normalizeLangIso("ru-RU")).toBe("russian");
    expect(normalizeLangIso("en-US")).toBe("english");
    expect(normalizeLangIso("uk")).toBe("ukrainian");
    expect(normalizeLangIso("de")).toBe("german");
    expect(normalizeLangIso("es")).toBe("spanish");
    expect(normalizeLangIso("fr")).toBe("french");
  });

  it("returns undefined for unknown languages (auto-detect)", () => {
    expect(normalizeLangIso("zh")).toBeUndefined();
    expect(normalizeLangIso(undefined)).toBeUndefined();
    expect(normalizeLangIso("")).toBeUndefined();
  });
});

describe("blobToMono16k", () => {
  afterEach(() => {
    resetWasmTranscriberForTests();
  });

  it("decodes audio to a mono Float32Array", async () => {
    const samples = new Float32Array([0.1, -0.2, 0.3, 0]);
    const close = mockDecodeAudioData(samples);
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" });

    const out = await blobToMono16k(blob);

    expect(out).toBeInstanceOf(Float32Array);
    expect(out.length).toBe(4);
    expect(out[0]).toBeCloseTo(0.1, 5);
    expect(out[1]).toBeCloseTo(-0.2, 5);
    expect(out[2]).toBeCloseTo(0.3, 5);
    expect(out[3]).toBe(0);
    expect(close).toHaveBeenCalled();
  });

  it("closes AudioContext even when decode fails", async () => {
    const close = jest.fn().mockResolvedValue(undefined);
    class FailCtx {
      close = close;
      decodeAudioData = jest.fn().mockRejectedValue(new Error("bad audio"));
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = FailCtx;

    const blob = new Blob([new Uint8Array([1])], { type: "audio/webm" });
    await expect(blobToMono16k(blob)).rejects.toThrow("bad audio");
    expect(close).toHaveBeenCalled();
  });
});

describe("transcribeWithWasm", () => {
  afterEach(() => {
    resetWasmTranscriberForTests();
  });

  it("returns empty string when the decoded buffer is empty", async () => {
    mockDecodeAudioData(new Float32Array(0));
    const blob = new Blob([new Uint8Array([1])], { type: "audio/webm" });

    await expect(transcribeWithWasm({ blob, model: "Xenova/whisper-tiny" })).resolves.toBe("");
  });

  it("trims transcript text from the model", async () => {
    mockDecodeAudioData(new Float32Array(1600));
    const fake: Transcriber = jest.fn(async () => ({ text: "  привет мир  " }));
    setWasmTranscriberForTests(fake);

    const blob = new Blob([new Uint8Array([9, 9])], { type: "audio/webm" });
    const text = await transcribeWithWasm({
      blob,
      model: "Xenova/whisper-tiny",
      langIso: "ru",
    });

    expect(text).toBe("привет мир");
    expect(fake).toHaveBeenCalledTimes(1);
  });

  it("sends language, chunking and task to the transcriber", async () => {
    const samples = new Float32Array(1600);
    mockDecodeAudioData(samples);
    const seen: Array<Record<string, unknown> | undefined> = [];
    const fake = (async (_audio: Float32Array, opts?: Record<string, unknown>) => {
      seen.push(opts);
      return { text: "ok" };
    }) as Transcriber;
    setWasmTranscriberForTests(fake);

    const blob = new Blob([new Uint8Array([1])], { type: "audio/webm" });
    await transcribeWithWasm({ blob, langIso: "ru-RU" });

    expect(seen[0]).toMatchObject({
      chunk_length_s: 30,
      stride_length_s: 5,
      language: "russian",
      task: "transcribe",
    });
  });

  it("returns empty text when the model yields nothing", async () => {
    mockDecodeAudioData(new Float32Array(32));
    setWasmTranscriberForTests(jest.fn(async () => ({ text: "   " })));

    const blob = new Blob([new Uint8Array([1])], { type: "audio/webm" });
    await expect(transcribeWithWasm({ blob })).resolves.toBe("");
  });
});

describe("getWasmTranscriber cache identity", () => {
  afterEach(() => {
    resetWasmTranscriberForTests();
  });

  it("reset is safe to call repeatedly", () => {
    expect(() => {
      resetWasmTranscriberForTests();
      resetWasmTranscriberForTests();
      setWasmTranscriberForTests(null);
      resetWasmTranscriberForTests();
    }).not.toThrow();
  });

  it("clearWasmSttCache does not throw without Cache Storage", async () => {
    await expect(clearWasmSttCache()).resolves.toBeUndefined();
  });
});
