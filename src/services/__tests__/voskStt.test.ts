jest.mock("vosk-browser", () => ({
  createModel: jest.fn(),
}));

import { requestUrl } from "obsidian";
import { createModel } from "vosk-browser";
import {
  resetVoskForTests,
  getVoskModel,
  VOSK_MODEL_URLS,
  voskModelPrimaryUrl,
  floatTo16BitPcm,
  blobToMono16k,
} from "../voskStt";

describe("Vosk model catalog", () => {
  it("provides ru and en small models with mirrors", () => {
    expect(VOSK_MODEL_URLS.ru.length).toBeGreaterThan(1);
    expect(VOSK_MODEL_URLS.en.length).toBeGreaterThan(1);
    expect(voskModelPrimaryUrl("ru")).toContain("vosk-model-small-ru");
    expect(voskModelPrimaryUrl("en")).toContain("vosk-model-small-en");
    expect(voskModelPrimaryUrl("ru")).toBe(VOSK_MODEL_URLS.ru[0]);
  });
});

describe("floatTo16BitPcm", () => {
  it("clamps and converts samples", () => {
    const pcm = floatTo16BitPcm(new Float32Array([0, 1, -1, 2]));
    expect(pcm[0]).toBe(0);
    expect(pcm[1]).toBe(0x7fff);
    expect(pcm[2]).toBe(-0x8000);
    expect(pcm[3]).toBe(0x7fff);
  });
});

describe("blobToMono16k", () => {
  afterEach(() => {
    resetVoskForTests();
  });

  it("decodes audio to Float32 mono", async () => {
    const samples = new Float32Array([0.5, -0.5, 0]);
    const close = jest.fn().mockResolvedValue(undefined);
    class FakeAudioContext {
      close = close;
      decodeAudioData = jest.fn().mockResolvedValue({
        getChannelData: () => samples,
      });
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;

    const out = await blobToMono16k(new Blob([new Uint8Array([1])], { type: "audio/webm" }));
    expect(out.length).toBe(3);
    expect(out[0]).toBeCloseTo(0.5, 5);
    expect(close).toHaveBeenCalled();
  });
});

describe("getVoskModel bundled loader", () => {
  afterEach(() => {
    resetVoskForTests();
    jest.restoreAllMocks();
  });

  it("initializes via bundled vosk-browser without creating any script element", async () => {
    const createElSpy = jest.spyOn(document, "createElement");
    const bigBuf = new ArrayBuffer(1_100_000);
    (requestUrl as jest.Mock).mockResolvedValueOnce({
      status: 200,
      text: "",
      json: {},
      arrayBuffer: bigBuf,
    });
    const fakeModel = { KaldiRecognizer: class {} };
    (createModel as jest.Mock).mockResolvedValueOnce(fakeModel);

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = jest.fn(() => "blob:mock-vosk");
    URL.revokeObjectURL = jest.fn();

    try {
      const model = await getVoskModel({
        lang: "ru",
        modelUrl: "https://example.invalid/vosk.zip",
      });
      expect(model).toBe(fakeModel);
      expect(createModel).toHaveBeenCalledWith("blob:mock-vosk");
      expect(createElSpy).not.toHaveBeenCalledWith("script");
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });
});
