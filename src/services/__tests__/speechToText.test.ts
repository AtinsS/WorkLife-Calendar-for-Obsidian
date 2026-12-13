import {
  buildTranscriptionBody,
  classifySpeechError,
  encodeWavPcm16,
  detectSpeechLang,
  detectSpeechLangIso,
  hasLocalStt,
  isFatalSpeechErrorCode,
  mergeSpeechText,
  pickSttEngine,
  sttBaseUrl,
  SttError,
  toSttError,
  whisperBaseUrl,
  sttEndpointCandidates,
} from "../speechToText";

describe("detectSpeechLang", () => {
  it("maps plugin locale to BCP-47", () => {
    expect(detectSpeechLang("ru")).toBe("ru-RU");
    expect(detectSpeechLang("en")).toBe("en-US");
    expect(detectSpeechLang("ru-RU")).toBe("ru-RU");
    expect(detectSpeechLang(undefined)).toBe("en-US");
    expect(detectSpeechLang("fr")).toBe("fr-FR");
  });

  it("maps to ISO-639-1 for Whisper", () => {
    expect(detectSpeechLangIso("ru")).toBe("ru");
    expect(detectSpeechLangIso("en-US")).toBe("en");
  });
});

describe("mergeSpeechText", () => {
  it("returns speech alone when the composer is empty", () => {
    expect(mergeSpeechText("", "привет")).toBe("привет");
    expect(mergeSpeechText("   ", "привет")).toBe("привет");
  });

  it("appends with a single space", () => {
    expect(mergeSpeechText("напомни", "купить хлеб")).toBe("напомни купить хлеб");
    expect(mergeSpeechText("напомни ", "купить хлеб")).toBe("напомни купить хлеб");
  });

  it("collapses speech whitespace and ignores empty fragments", () => {
    expect(mergeSpeechText("а", "  б   в  ")).toBe("а б в");
    expect(mergeSpeechText("а", "   ")).toBe("а");
  });
});

describe("pickSttEngine", () => {
  it("prefers local STT in auto (stable offline whisper.cpp)", () => {
    expect(
      pickSttEngine({ preference: "auto", hasBrowser: true, hasLocalStt: true, hasWasm: true }),
    ).toBe("local");
  });

  it("uses WASM when no local server is configured", () => {
    expect(
      pickSttEngine({ preference: "auto", hasBrowser: true, hasLocalStt: false, hasWasm: true }),
    ).toBe("wasm");
  });

  it("falls back to browser when nothing else is available", () => {
    expect(
      pickSttEngine({ preference: "auto", hasBrowser: true, hasLocalStt: false, hasWasm: false }),
    ).toBe("browser");
  });

  it("returns null when nothing can transcribe", () => {
    expect(
      pickSttEngine({ preference: "auto", hasBrowser: false, hasLocalStt: false, hasWasm: false }),
    ).toBeNull();
  });

  it("honors explicit preference", () => {
    expect(
      pickSttEngine({ preference: "local", hasBrowser: true, hasLocalStt: true, hasWasm: true }),
    ).toBe("local");
    expect(
      pickSttEngine({ preference: "wasm", hasBrowser: false, hasLocalStt: true, hasWasm: true }),
    ).toBe("wasm");
    expect(
      pickSttEngine({ preference: "browser", hasBrowser: false, hasLocalStt: true, hasWasm: true }),
    ).toBeNull();
  });
});

describe("speech error classification", () => {
  it("maps Web Speech network errors", () => {
    expect(classifySpeechError("network")).toBe("network");
    expect(classifySpeechError("Network")).toBe("network");
    expect(classifySpeechError("Failed to fetch")).toBe("network");
  });

  it("flags fatal engine failures for Whisper fallback", () => {
    expect(isFatalSpeechErrorCode("network")).toBe(true);
    expect(isFatalSpeechErrorCode("Network")).toBe(true);
    expect(isFatalSpeechErrorCode("service-not-allowed")).toBe(true);
    expect(isFatalSpeechErrorCode("no-speech")).toBe(false);
    expect(isFatalSpeechErrorCode("aborted")).toBe(true);
  });

  it("wraps unknown errors as SttError", () => {
    const err = toSttError(new Error("Network request failed"));
    expect(err).toBeInstanceOf(SttError);
    expect(err.code).toBe("network");
  });
});

describe("sttBaseUrl", () => {
  it("defaults to local whisper and strips trailing slashes", () => {
    expect(sttBaseUrl({})).toBe("http://127.0.0.1:8080");
    expect(sttBaseUrl({ sttUrl: "http://127.0.0.1:8080///" })).toBe("http://127.0.0.1:8080");
    expect(whisperBaseUrl({ sttUrl: "http://127.0.0.1:9000/v1" })).toBe("http://127.0.0.1:9000/v1");
  });

  it("detects a configured local endpoint (default counts as local)", () => {
    expect(hasLocalStt({ sttUrl: "http://127.0.0.1:8080/v1" })).toBe(true);
    expect(hasLocalStt({ sttUrl: "  " })).toBe(true);
    expect(hasLocalStt({})).toBe(true);
    expect(hasLocalStt({ sttUrl: "off" })).toBe(false);
    expect(hasLocalStt({ sttUrl: "-" })).toBe(false);
  });
});

describe("sttEndpointCandidates", () => {
  it("tries whisper.cpp /inference before OpenAI paths", () => {
    const list = sttEndpointCandidates("http://127.0.0.1:8080/v1", {
      blob: new Blob(),
      baseUrl: "http://127.0.0.1:8080/v1",
      langIso: "ru",
    });
    expect(list[0].path).toBe("http://127.0.0.1:8080/inference");
    expect(list[0].fields.response_format).toBe("json");
    expect(list[0].fields.language).toBe("ru");
    expect(list.some((c) => c.path.endsWith("/v1/audio/transcriptions"))).toBe(true);
    expect(list.some((c) => c.path.endsWith("/audio/transcriptions"))).toBe(true);
  });
});

describe("encodeWavPcm16", () => {
  it("writes a valid RIFF/WAVE header and PCM samples", async () => {
    const blob = encodeWavPcm16(new Float32Array([0, 1, -1]), 16000);
    expect(blob.type).toBe("audio/wav");
    const buf = new Uint8Array(await blob.arrayBuffer());
    expect(buf.length).toBe(44 + 3 * 2);
    expect(String.fromCharCode(buf[0], buf[1], buf[2], buf[3])).toBe("RIFF");
    expect(String.fromCharCode(buf[8], buf[9], buf[10], buf[11])).toBe("WAVE");
    const view = new DataView(buf.buffer);
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getInt16(44, true)).toBe(0);
    expect(view.getInt16(46, true)).toBe(0x7fff);
    expect(view.getInt16(48, true)).toBe(-0x8000);
  });
});

describe("buildTranscriptionBody", () => {
  it("builds a multipart body with model, language and file", async () => {
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" });
    const { body, contentType } = await buildTranscriptionBody(blob, {
      model: "whisper-1",
      language: "ru",
    });
    expect(contentType).toContain("multipart/form-data; boundary=");
    const text = new TextDecoder().decode(new Uint8Array(body));
    expect(text).toContain('name="model"');
    expect(text).toContain("whisper-1");
    expect(text).toContain('name="language"');
    expect(text).toContain('name="file"; filename="speech.webm"');
    expect(text).toContain("Content-Type: audio/webm");
  });
});
