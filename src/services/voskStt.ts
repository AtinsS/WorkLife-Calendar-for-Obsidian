/**
 * Vosk STT — offline speech recognition (WASM) for the AI chat mic.
 * Primary engine; whisper-server is a separate fallback (not touched here).
 *
 * Library: vosk-browser. Model: small ru/en zip (~45 MB), cached after first download.
 */

export type VoskLang = "ru" | "en";

import { requestUrl } from "obsidian";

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

const VOSK_BROWSER_URLS = [
  "https://cdn.jsdelivr.net/npm/vosk-browser@0.0.8/dist/vosk.js",
  "https://unpkg.com/vosk-browser@0.0.8/dist/vosk.js",
];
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

interface VoskBrowserModule {
  createModel: (url: string) => Promise<VoskModel>;
}

let voskMod: VoskBrowserModule | null = null;
let modelPromise: Promise<VoskModel> | null = null;
let activeLang = "";

function runtimeImport(url: string): Promise<unknown> {
  // eslint-disable-next-line no-new-func -- keep CDN import out of the Rollup graph
  const dynamicImport = new Function("u", "return import(u)") as (u: string) => Promise<unknown>;
  return dynamicImport(url);
}

/** Load a classic UMD script (vosk-browser attaches `global.Vosk`). */
function loadScript(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = url;
    el.async = true;
    el.onload = () => resolve();
    el.onerror = () => reject(new Error(`script ${url} failed`));
    document.head.appendChild(el);
  });
}

function extractVoskApi(mod: unknown): VoskBrowserModule | null {
  const m = mod as {
    createModel?: (url: string) => Promise<VoskModel>;
    default?: { createModel?: (url: string) => Promise<VoskModel> };
    Vosk?: { createModel?: (url: string) => Promise<VoskModel> };
  };
  if (!m) return null;
  if (typeof m.createModel === "function") return { createModel: m.createModel };
  if (m.default && typeof m.default.createModel === "function") {
    return { createModel: m.default.createModel };
  }
  if (m.Vosk && typeof m.Vosk.createModel === "function") {
    return { createModel: m.Vosk.createModel };
  }
  return null;
}

function apiFromGlobal(): VoskBrowserModule | null {
  const w = window as unknown as {
    Vosk?: unknown;
    vosk?: unknown;
  };
  return extractVoskApi(w.Vosk) || extractVoskApi(w.vosk) || extractVoskApi(window);
}

async function loadVoskBrowser(): Promise<VoskBrowserModule> {
  if (voskMod) return voskMod;

  const already = apiFromGlobal();
  if (already) {
    voskMod = already;
    return already;
  }

  let lastErr = "";
  for (const url of VOSK_BROWSER_URLS) {
    try {
      // UMD build → script tag sets window.Vosk (import() does not).
      await loadScript(url);
      const api = apiFromGlobal() || extractVoskApi(await runtimeImport(url).catch(() => null));
      if (api) {
        voskMod = api;
        console.log("[vosk] loaded from", url);
        return api;
      }
      lastErr = "createModel missing after script load";
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
      console.log("[vosk] load fail", url, lastErr);
    }
  }
  throw new Error(`Vosk browser lib failed to load: ${lastErr}`);
}

/** Download model zip via requestUrl (CORS-safe) with fetch fallback + mirrors. */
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
        console.log("[vosk] model downloaded from", url, buf.byteLength);
        return buf;
      }
      lastErr = `too small (${buf?.byteLength ?? 0}) from ${url}`;
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
      console.log("[vosk] requestUrl fail", url, lastErr);
      try {
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const buf = await resp.arrayBuffer();
        if (buf.byteLength > 1_000_000) {
          console.log("[vosk] model fetched from", url, buf.byteLength);
          return buf;
        }
        lastErr = `too small (${buf.byteLength}) from ${url}`;
      } catch (e2) {
        lastErr = e2 instanceof Error ? e2.message : String(e2);
        console.log("[vosk] fetch fail", url, lastErr);
      }
    }
  }
  throw new Error(`Vosk model download failed: ${lastErr}`);
}

/** Load zip bytes from a local desktop path (vosk-model-*.zip). */
async function loadLocalModelFile(path: string): Promise<ArrayBuffer> {
  const fs = (await import("fs")) as unknown as {
    readFileSync(p: string): Uint8Array;
    existsSync(p: string): boolean;
  };
  if (!fs.existsSync(path)) {
    throw new Error(`Vosk model not found: ${path}`);
  }
  const u8 = fs.readFileSync(path);
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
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
    console.log("[vosk] model from file", local, buf.byteLength);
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
    } catch (e) {
      console.log("[vosk] cache put failed", e);
    }
    src.onProgress?.("Vosk model ready");
    return URL.createObjectURL(new Blob([buf], { type: "application/zip" }));
  } catch (e) {
    console.log("[vosk] model unavailable", e);
    throw e instanceof Error ? e : new Error(String(e));
  }
}

export async function getVoskModel(src: VoskSource): Promise<VoskModel> {
  const lang: VoskLang = src.lang === "en" ? "en" : "ru";
  const cacheId = `${lang}|${(src.modelPath || "").trim()}|${(src.modelUrl || "").trim()}`;
  if (modelPromise && activeLang === cacheId) return modelPromise;

  activeLang = cacheId;
  modelPromise = (async () => {
    src.onProgress?.("Loading Vosk engine…");
    const mod = await loadVoskBrowser();
    const modelUrl = await resolveModelUrl(src);
    src.onProgress?.("Loading Vosk model…");
    const model = await mod.createModel(modelUrl);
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
  let result: { text?: string } = { text: "" };
  if (typeof rec.getFinalResult === "function") {
    result = (await rec.getFinalResult()) as { text?: string };
  } else if (typeof rec.getResult === "function") {
    result = (await rec.getResult()) as { text?: string };
  }
  return String(result?.text || "").trim();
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
  voskMod = null;
}
