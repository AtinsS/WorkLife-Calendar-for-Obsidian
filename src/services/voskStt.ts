/**
 * Vosk STT — offline speech recognition (WASM) for the AI chat mic.
 * Primary engine; whisper-server is a separate fallback (not touched here).
 *
 * Library: vosk-browser. Model: small ru/en zip (~45 MB), cached after first download.
 */

export type VoskLang = "ru" | "en";

import { Platform, requestUrl } from "obsidian";
import { createModel as createVoskModel } from "vosk-browser";

/** Public model zips + mirrors. First run needs network; then Cache Storage. */
export const VOSK_MODEL_URLS: Record<VoskLang, string[]> = {
  ru: [
    "https://huggingface.co/alphacep/vosk-model-small-ru-0.22/resolve/main/vosk-model-small-ru-0.22.zip",
    "https://alphacephei.com/vosk/models/vosk-model-small-ru-0.22.zip",
    "https://ccache.alphacephei.com/vosk/models/vosk-model-small-ru-0.22.zip",
  ],
  en: [
    "https://huggingface.co/alphacep/vosk-model-small-en-us-0.15/resolve/main/vosk-model-small-en-us-0.15.zip",
    "https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip",
    "https://ccache.alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip",
  ],
};

/** Primary URL used for Cache Storage key. */
export function voskModelPrimaryUrl(lang: VoskLang): string {
  return VOSK_MODEL_URLS[lang][0];
}

const VOSK_CACHE = "wl-vosk-stt-v1";

type ProgressFn = (status: string) => void;

export interface VoskRecognizer {
  acceptWaveform(audio: Float32Array | Int16Array): Promise<boolean> | boolean;
  getResult(): Promise<{ text?: string; partial?: string }> | { text?: string; partial?: string };
  getFinalResult?(): Promise<{ text?: string }> | { text?: string };
  free?(): void;
  on?(event: string, cb: (payload: { result?: { text?: string }; text?: string }) => void): void;
}

export interface VoskModel {
  KaldiRecognizer: new (sampleRate: number) => VoskRecognizer;
  terminate?: () => void;
}

let modelPromise: Promise<VoskModel> | null = null;
let activeLang = "";

/** Download model zip via Obsidian requestUrl (CORS-safe) with mirrors. */
async function downloadModel(
  urls: string[],
  onProgress?: ProgressFn,
): Promise<ArrayBuffer> {
  let lastErr = "";
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    onProgress?.(`Downloading Vosk model (${i + 1}/${urls.length})…`);
    try {
      const resp = await requestUrl({ url, method: "GET", throw: true });
      const buf = resp.arrayBuffer;
      if (buf && buf.byteLength > 1_000_000) {
        return buf;
      }
      lastErr = `too small (${buf?.byteLength ?? 0}) from ${url}`;
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
  }
  throw new Error(`Vosk model download failed: ${lastErr}`);
}

/** Load zip bytes from a local desktop path (vosk-model-*.zip). */
async function loadLocalModelFile(path: string): Promise<ArrayBuffer> {
  if (!Platform.isDesktop) {
    throw new Error("Local Vosk model path is desktop-only.");
  }
  const fs = (await import("fs")) as unknown as {
    readFileSync(p: string): Uint8Array;
    existsSync(p: string): boolean;
  };
  if (!fs.existsSync(path)) {
    throw new Error(`Vosk model not found: ${path}`);
  }
  const u8 = fs.readFileSync(path);
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return copy.buffer;
}

export interface VoskSource {
  lang?: VoskLang;
  /** Local zip path (desktop). Wins over URL. */
  modelPath?: string;
  /** Custom zip URL. Wins over built-in mirrors. */
  modelUrl?: string;
  onProgress?: ProgressFn;
}

/** Resolve model zip → blob URL (cache, local file, custom URL, mirrors). */
async function resolveModelUrl(src: VoskSource): Promise<string> {
  const lang: VoskLang = src.lang === "en" ? "en" : "ru";
  const local = (src.modelPath || "").trim();
  const custom = (src.modelUrl || "").trim();

  // 1) Local file — always works offline, no CDN.
  if (local) {
    src.onProgress?.("Loading Vosk model from file…");
    const buf = await loadLocalModelFile(local);
    return URL.createObjectURL(new Blob([buf], { type: "application/zip" }));
  }

  const urls = custom
    ? [custom, ...(VOSK_MODEL_URLS[lang] || VOSK_MODEL_URLS.ru)]
    : VOSK_MODEL_URLS[lang] || VOSK_MODEL_URLS.ru;
  const cacheKey = custom || voskModelPrimaryUrl(lang);
  try {
    if (typeof caches !== "undefined") {
      const cache = await caches.open(VOSK_CACHE);
      const hit = await cache.match(cacheKey);
      if (hit) {
        src.onProgress?.("Vosk model (cache)");
        return URL.createObjectURL(await hit.blob());
      }
    }
    const buf = await downloadModel(urls, src.onProgress);
    try {
      if (typeof caches !== "undefined") {
        const cache = await caches.open(VOSK_CACHE);
        await cache.put(
          cacheKey,
          new Response(buf.slice(0), { headers: { "Content-Type": "application/zip" } }),
        );
      }
    } catch {
      /* cache write best-effort */
    }
    src.onProgress?.("Vosk model ready");
    return URL.createObjectURL(new Blob([buf], { type: "application/zip" }));
  } catch (e) {
    throw e instanceof Error ? e : new Error(String(e));
  }
}

export async function getVoskModel(src: VoskSource): Promise<VoskModel> {
  const lang: VoskLang = src.lang === "en" ? "en" : "ru";
  const cacheId = `${lang}|${(src.modelPath || "").trim()}|${(src.modelUrl || "").trim()}`;
  if (modelPromise !== null && activeLang === cacheId) return modelPromise;

  activeLang = cacheId;
  modelPromise = (async () => {
    const modelUrl = await resolveModelUrl(src);
    src.onProgress?.("Loading Vosk model…");
    const model = (await createVoskModel(modelUrl)) as unknown as VoskModel;
    if (!model?.KaldiRecognizer) {
      throw new Error("Vosk model has no KaldiRecognizer");
    }
    return model;
  })();

  try {
    return await modelPromise;
  } catch (e) {
    modelPromise = null;
    activeLang = "";
    throw e instanceof Error ? e : new Error(String(e));
  }
}

/** Decode recorded audio to mono Float32 @ 16 kHz. */
export async function blobToMono16k(blob: Blob): Promise<Float32Array> {
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) throw new Error("AudioContext unavailable");
  const ctx = new Ctx({ sampleRate: 16000 });
  try {
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    return new Float32Array(buf.getChannelData(0));
  } finally {
    void ctx.close().catch(() => undefined);
  }
}

/** Kaldi often wants 16-bit PCM; Vosk also accepts Float32 — we try both. */
export function floatTo16BitPcm(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

async function finishRecognizer(rec: VoskRecognizer): Promise<string> {
  let raw: unknown = null;
  if (typeof rec.getFinalResult === "function") {
    raw = await rec.getFinalResult();
  } else if (typeof rec.getResult === "function") {
    raw = await rec.getResult();
  }
  if (raw && typeof raw === "object" && "text" in raw && typeof (raw as { text?: unknown }).text === "string") {
    return (raw as { text: string }).text.trim();
  }
  return "";
}

export async function transcribeWithVosk(opts: {
  blob: Blob;
  lang?: VoskLang;
  modelPath?: string;
  modelUrl?: string;
  onProgress?: ProgressFn;
}): Promise<string> {
  const audio = await blobToMono16k(opts.blob);
  if (!audio.length) return "";

  const model = await getVoskModel({
    lang: opts.lang,
    modelPath: opts.modelPath,
    modelUrl: opts.modelUrl,
    onProgress: opts.onProgress,
  });
  const rec = new model.KaldiRecognizer(16000);

  // Collect streaming results in case getResult is empty.
  let streamed = "";
  try {
    rec.on?.("result", (p) => {
      const t = p?.result?.text || p?.text || "";
      if (t) {
        streamed = t;
        opts.onProgress?.(t);
      }
    });
  } catch {
    /* optional API */
  }

  try {
    const step = 16000; // 1s slices
    const pcm = floatTo16BitPcm(audio);
    for (let i = 0; i < pcm.length; i += step) {
      const slice = pcm.subarray(i, Math.min(i + step, pcm.length));
      try {
        await rec.acceptWaveform(slice);
      } catch {
        // Some builds want Float32
        await rec.acceptWaveform(audio.subarray(i, Math.min(i + step, audio.length)));
      }
    }
    const text = await finishRecognizer(rec);
    return text || streamed.trim();
  } finally {
    try {
      rec.free?.();
    } catch {
      /* ignore */
    }
  }
}

/** Test helper — drop cached model. */
export function resetVoskForTests(): void {
  modelPromise = null;
  activeLang = "";
}
