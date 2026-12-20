/**
 * In-plugin WASM Whisper (transformers.js) — no server process.
 *
 * First use downloads the model + runtime (needs network once).
 * Both are cached (Cache Storage / IndexedDB) and work offline afterwards.
 * Nothing is loaded at Obsidian startup: everything is lazy, on first 🎤.
 */

import { requestUrl } from "obsidian";
import { errorMessage } from "../utils/sanitize";

export type WasmWhisperModelId = "Xenova/whisper-tiny" | "Xenova/whisper-base" | "Xenova/whisper-small";

export const WASM_WHISPER_MODELS: Array<{ id: WasmWhisperModelId; sizeHint: string }> = [
  { id: "Xenova/whisper-tiny", sizeHint: "~40 MB" },
  { id: "Xenova/whisper-base", sizeHint: "~80 MB" },
  { id: "Xenova/whisper-small", sizeHint: "~250 MB" },
];

// Prefer jsDelivr `+esm` / esm.sh — those resolve the bare `onnxruntime-web` import.
// Raw `dist/transformers.min.js` leaves `ort.InferenceSession` undefined in the browser.
const TRANSFORMERS_JS_URLS = [
  "https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/+esm",
  "https://esm.sh/@xenova/transformers@2.17.2",
  "https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/dist/transformers.min.js",
];
const ONNX_WASM_PATHS = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.18.0/dist/";
const HF_REMOTE_HOST = "https://huggingface.co";
const RUNTIME_CACHE = "wl-wasm-stt-runtime-v1";

type ProgressFn = (status: string) => void;

interface TransformersModule {
  pipeline: (
    task: string,
    model: string,
    opts?: Record<string, unknown>,
  ) => Promise<(audio: Float32Array, opts?: Record<string, unknown>) => Promise<{ text: string }>>;
  env: {
    allowLocalModels?: boolean;
    allowRemoteModels?: boolean;
    useBrowserCache?: boolean;
    remoteHost?: string;
    remotePathTemplate?: string;
    localModelPath?: string;
    backends?: {
      onnx?: {
        wasm?: {
          wasmPaths?: string | string[];
          numThreads?: number;
          proxy?: boolean;
        };
      };
    };
  };
}

function applyEnvDefaults(mod: TransformersModule): void {
  // ES module namespace is read-only: never assign `mod.env = …`, only mutate fields.
  // Local `/models/...` must stay off — Obsidian has no such path (that was ERR_FILE_NOT_FOUND).
  try {
    const env = mod.env;
    if (!env) return;
    env.allowLocalModels = false;
    env.allowRemoteModels = true;
    env.useBrowserCache = true;
    env.remoteHost = HF_REMOTE_HOST;
    env.remotePathTemplate = "{model}/resolve/{revision}/";
    // onnxruntime-web may expose wasm settings under env.backends.onnx.wasm
    // or (in some builds) only after the ORT backend is touched — try both shapes.
    const anyEnv = env as unknown as {
      backends?: { onnx?: { wasm?: Record<string, unknown> } };
      onnx?: { wasm?: Record<string, unknown> };
    };
    const wasm = anyEnv.backends?.onnx?.wasm || anyEnv.onnx?.wasm;
    if (wasm) {
      wasm.wasmPaths = ONNX_WASM_PATHS;
      wasm.numThreads = 1;
      wasm.proxy = false;
    }
  } catch {
    /* frozen env — library defaults */
  }
}

/** Make sure ONNX WebAssembly backend can resolve .wasm files from a stable CDN. */
async function ensureOrtWasm(mod: TransformersModule): Promise<void> {
  applyEnvDefaults(mod);
  try {
    // Touch the ORT module via the transformers env if it is already linked.
    const anyMod = mod as unknown as { ort?: { env?: { wasm?: Record<string, unknown> } } };
    const ortWasm = anyMod.ort?.env?.wasm;
    if (ortWasm) {
      ortWasm.wasmPaths = ONNX_WASM_PATHS;
      ortWasm.numThreads = 1;
    }
  } catch {
    /* ignore */
  }
}

let transformersMod: TransformersModule | null = null;
let transcriberPromise: Promise<Transcriber> | null = null;
let activeModelId = "";
let testTranscriber: Transcriber | null = null;

export interface Transcriber {
  (audio: Float32Array, opts?: Record<string, unknown>): Promise<{ text: string }>;
}

/** Dynamic import that rollup/inlineDynamicImports cannot statically bundle. */
/** Dynamic import for pinned transformers.js URLs (allowlisted). */
async function importModule(url: string): Promise<unknown> {
  if (!TRANSFORMERS_JS_URLS.includes(url)) {
    throw new Error(`Blocked untrusted module URL: ${url}`);
  }
  return await import(/* @vite-ignore */ url);
}

async function loadFromCacheOrNetwork(url: string): Promise<string> {
  try {
    if (typeof caches !== "undefined") {
      const cache = await caches.open(RUNTIME_CACHE);
      const hit = await cache.match(url);
      if (hit) {
        const text = await hit.text();
        if (text) return text;
      }
      const resp = await requestUrl({ url, method: "GET", throw: true });
      const text = resp.text;
      if (!text) throw new Error(`Empty response from ${url}`);
      await cache.put(url, new Response(text, { headers: { "Content-Type": "text/javascript" } }));
      return text;
    }
  } catch {
    /* fall through */
  }
  const resp = await requestUrl({ url, method: "GET", throw: true });
  return resp.text;
}

async function loadTransformers(): Promise<TransformersModule> {
  if (transformersMod) return transformersMod;

  let mod: TransformersModule | null = null;

  // 1) Try CDN module URLs that fully resolve onnxruntime-web.
  for (const url of TRANSFORMERS_JS_URLS) {
    try {
      const candidate = (await importModule(url)) as TransformersModule;
      if (candidate?.pipeline) {
        mod = candidate;
        break;
      }
    } catch {
      /* try next */
    }
  }

  // 2) Offline fallback: Cache Storage → blob URL (runtime JS only).
  if (!mod) {
    const source = await loadFromCacheOrNetwork(TRANSFORMERS_JS_URLS[0]);
    const blobUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    try {
      const candidate = (await importModule(blobUrl)) as TransformersModule;
      if (candidate?.pipeline) mod = candidate;
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  }

  if (!mod?.pipeline) {
    throw new Error("transformers.js failed to load");
  }

  await ensureOrtWasm(mod);
  transformersMod = mod;
  return mod;
}

/** Map plugin locale to Whisper `language` names. Exported for tests. */
export function normalizeLangIso(iso: string | undefined): string | undefined {
  const l = (iso || "").toLowerCase();
  if (l.startsWith("ru")) return "russian";
  if (l.startsWith("en")) return "english";
  if (l.startsWith("uk")) return "ukrainian";
  if (l.startsWith("de")) return "german";
  if (l.startsWith("es")) return "spanish";
  if (l.startsWith("fr")) return "french";
  return undefined;
}

/**
 * Decode a recorded blob to mono Float32 @ 16 kHz (Whisper input).
 * Uses AudioContext with a fixed sample rate so the browser resamples.
 */
export async function blobToMono16k(blob: Blob): Promise<Float32Array> {
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) throw new Error("AudioContext unavailable");
  const ctx = new Ctx({ sampleRate: 16000 });
  try {
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    const ch = buf.getChannelData(0);
    // decodeAudioData may already be 16k; copy so we own the buffer.
    return new Float32Array(ch);
  } finally {
    void ctx.close().catch(() => undefined);
  }
}

/** Drop cached model/runtime bytes (corrupt partial downloads break ONNX load). */
export async function clearWasmSttCache(): Promise<void> {
  try {
    if (typeof caches !== "undefined") {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith("wl-wasm-stt") || k.includes("transformers") || k.includes("huggingface"))
          .map((k) => caches.delete(k)),
      );
      // transformers.js browser cache bucket
      for (const name of ["transformers-cache", "huggingface-cache"]) {
        await caches.delete(name).catch(() => false);
      }
    }
  } catch {
    /* ignore */
  }
  try {
    if (typeof indexedDB !== "undefined") {
      // best-effort: delete common transformers cache DBs
      for (const name of ["transformers-cache", "huggingface-frontend"]) {
        await new Promise<void>((resolve) => {
          const req = indexedDB.deleteDatabase(name);
          req.onsuccess = req.onerror = req.onblocked = () => resolve();
        });
      }
    }
  } catch {
    /* ignore */
  }
}

function mapWasmLoadError(e: unknown, model: string): Error {
  const msg = e instanceof Error ? e.message : errorMessage(e);
  if (/unsupported model/i.test(msg)) {
    return new Error(
      `WASM Whisper failed to load “${model}” (${msg}). In Obsidian this CDN stack is unstable — use Settings → AI → Speech-to-text URL with a local whisper.cpp server instead.`,
    );
  }
  if (/create|onnx|InferenceSession/i.test(msg)) {
    return new Error(
      "WASM speech engine failed to init (ONNX). Use Settings → AI → Speech-to-text URL with a local whisper.cpp server instead.",
    );
  }
  if (/fetch|network|load/i.test(msg)) {
    return new Error(`Failed to download speech model (${model}). Connect once, or use a local Speech-to-text URL (offline whisper.cpp).`);
  }
  return e instanceof Error ? e : new Error(msg);
}

async function buildPipeline(
  mod: TransformersModule,
  model: string,
  onProgress?: ProgressFn,
): Promise<Transcriber> {
  // Single attempt — multi-fallbacks only spammed the console and the user.
  onProgress?.(`Loading model ${model}…`);
  try {
    const pipe = await mod.pipeline("automatic-speech-recognition", model, {
      quantized: true,
      device: "wasm",
      progress_callback: (p: { status?: string; file?: string; progress?: number }) => {
        if (!onProgress) return;
        if (p?.status === "progress" && typeof p.progress === "number") {
          onProgress(`Downloading ${p.file || "model"} ${Math.round(p.progress)}%`);
        } else if (p?.status === "ready" || p?.status === "done") {
          onProgress("Ready");
        }
      },
    });
    return pipe;
  } catch (e) {
    throw mapWasmLoadError(e, model);
  }
}

export async function getWasmTranscriber(opts: {
  model?: string;
  onProgress?: ProgressFn;
}): Promise<Transcriber> {
  if (testTranscriber) return testTranscriber;
  const model = opts.model || "Xenova/whisper-tiny";
  if (transcriberPromise !== null && activeModelId === model) return transcriberPromise;

  activeModelId = model;
  transcriberPromise = (async () => {
    opts.onProgress?.("Loading speech engine…");
    const mod = await loadTransformers();
    applyEnvDefaults(mod);
    return buildPipeline(mod, model, opts.onProgress);
  })();

  try {
    return await transcriberPromise;
  } catch (e) {
    transcriberPromise = null;
    activeModelId = "";
    throw e;
  }
}

export async function transcribeWithWasm(opts: {
  blob: Blob;
  model?: string;
  langIso?: string;
  onProgress?: ProgressFn;
}): Promise<string> {
  const audio = await blobToMono16k(opts.blob);
  if (!audio.length) return "";
  const transcriber = await getWasmTranscriber({
    model: opts.model,
    onProgress: opts.onProgress,
  });
  const lang = normalizeLangIso(opts.langIso);
  const out = await transcriber(audio, {
    chunk_length_s: 30,
    stride_length_s: 5,
    language: lang,
    task: "transcribe",
  });
  return String(out?.text || "").trim();
}

/** Test helper — drop cached pipeline so the next call rebuilds. */
export function resetWasmTranscriberForTests(): void {
  transcriberPromise = null;
  activeModelId = "";
  transformersMod = null;
  testTranscriber = null;
}

/** Test helper — inject a stub transcriber without loading ONNX. */
export function setWasmTranscriberForTests(t: Transcriber | null): void {
  testTranscriber = t;
  transcriberPromise = t ? Promise.resolve(t) : null;
  activeModelId = t ? "test-model" : "";
}
