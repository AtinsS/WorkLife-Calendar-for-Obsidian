import { requestUrl } from "obsidian";
import { errorMessage } from "../utils/sanitize";

/**
 * Speech → text for the AI chat composer.
 *
 * Engines (auto order):
 * 1. wasm   — in-plugin Whisper via transformers.js (offline after first model download)
 * 2. local  — MediaRecorder + local `/audio/transcriptions` server
 * 3. browser — Web Speech API (usually dead inside Obsidian/Electron)
 */

export type SttEngine = "browser" | "local" | "wasm";
export type SttPreference = "auto" | SttEngine;

export type SttErrorCode =
  | "network"
  | "not-allowed"
  | "service-not-allowed"
  | "audio-capture"
  | "no-speech"
  | "language-not-supported"
  | "api-key"
  | "http"
  | "empty"
  | "unsupported"
  | "unknown";

/** Typed STT failure so the UI can show a localized hint instead of raw "Network". */
export class SttError extends Error {
  code: SttErrorCode;
  detail?: string;

  constructor(code: SttErrorCode, detail?: string) {
    super(detail || code);
    this.name = "SttError";
    this.code = code;
    this.detail = detail;
  }
}

/** Browser SpeechRecognition error codes that mean "this engine is dead here". */
export function isFatalSpeechErrorCode(code: string): boolean {
  const c = (code || "").toLowerCase();
  return (
    c === "network" ||
    c === "networkerror" ||
    c === "service-not-allowed" ||
    c === "not-allowed" ||
    c === "audio-capture" ||
    c === "language-not-supported" ||
    c === "aborted"
  );
}

/** Map Web Speech / fetch failures to a stable code. */
export function classifySpeechError(raw: string): SttErrorCode {
  const c = (raw || "").toLowerCase();
  if (c === "network" || c === "networkerror" || c.includes("failed to fetch") || c.includes("network request")) {
    return "network";
  }
  if (c === "not-allowed" || c === "denied" || c.includes("permission")) return "not-allowed";
  if (c === "service-not-allowed") return "service-not-allowed";
  if (c === "audio-capture") return "audio-capture";
  if (c === "no-speech") return "no-speech";
  if (c === "language-not-supported") return "language-not-supported";
  if (c.includes("401") || c.includes("403") || c.includes("unauthorized") || c.includes("api key")) return "api-key";
  return "unknown";
}

export function toSttError(e: unknown): SttError {
  if (e instanceof SttError) return e;
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return new SttError(classifySpeechError(msg), msg || undefined);
}

export interface SttSettings {
  /** Local OpenAI-compatible base URL, e.g. http://127.0.0.1:8080/v1. */
  sttUrl?: string;
  /** Model name for the local STT server. */
  sttModel?: string;
  /** Optional Bearer if the local server wants one. */
  sttApiKey?: string;
  /** In-plugin WASM Whisper (offline after first download). */
  sttWasmEnabled?: boolean;
  /** WASM model id, default Xenova/whisper-tiny. */
  sttWasmModel?: string;
  /** Optional engine override. */
  sttEngine?: SttPreference;
  /** Legacy OpenAI fields — ignored for engine selection; local `sttUrl` wins. */
  openaiUrl?: string;
  openaiApiKey?: string;
}

/** True when a usable local transcription endpoint is configured. */
export function hasLocalStt(opts: SttSettings): boolean {
  // Empty sttUrl means the default local whisper-server on 127.0.0.1:8080.
  // Local is the primary engine — only disabled when sttUrl is explicitly "-" or "off".
  const raw = (opts.sttUrl || "").trim();
  if (!raw) return true;
  if (raw === "-" || raw === "off" || raw === "none") return false;
  return true;
}

export function sttBaseUrl(opts: SttSettings): string {
  const raw = (opts.sttUrl || "").trim();
  if (!raw || raw === "-" || raw === "off" || raw === "none") {
    return "http://127.0.0.1:8080";
  }
  return raw.replace(/\/+$/, "");
}

/** @deprecated use sttBaseUrl — kept for older call sites. */
export function whisperBaseUrl(opts: SttSettings): string {
  return sttBaseUrl(opts);
}

/** BCP-47 tag for the Web Speech API. */
export function detectSpeechLang(locale: string | undefined): string {
  const l = (locale || "").toLowerCase();
  if (l.startsWith("ru")) return "ru-RU";
  if (l.startsWith("uk")) return "uk-UA";
  if (l.startsWith("de")) return "de-DE";
  if (l.startsWith("es")) return "es-ES";
  if (l.startsWith("fr")) return "fr-FR";
  return "en-US";
}

/** ISO-639-1 code for the Whisper `language` field. */
export function detectSpeechLangIso(locale: string | undefined): string {
  return detectSpeechLang(locale).slice(0, 2);
}

/** Join composer text with a speech fragment (keeps user wording intact). */
export function mergeSpeechText(base: string, speech: string): string {
  const s = speech.replace(/\s+/g, " ").trim();
  if (!s) return base;
  if (!base.trim()) return s;
  const needsSpace = !/\s$/.test(base);
  return `${base}${needsSpace ? " " : ""}${s}`;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

export function getBrowserRecognitionCtor(): SpeechRecognitionCtor | null {
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

export function hasWhisperKey(opts: SttSettings): boolean {
  return !!(opts.sttApiKey || "").trim();
}

export function pickSttEngine(opts: {
  preference?: SttPreference;
  hasWasm?: boolean;
  hasLocalStt?: boolean;
  hasBrowser?: boolean;
}): SttEngine | null {
  const pref =
    opts.preference === "browser" || opts.preference === "local" || opts.preference === "wasm"
      ? opts.preference
      : "auto";
  const hasBrowser = opts.hasBrowser ?? !!getBrowserRecognitionCtor();
  const hasLocal = opts.hasLocalStt ?? false;
  const hasWasm = opts.hasWasm ?? false;
  if (pref === "browser") return hasBrowser ? "browser" : null;
  if (pref === "local") return hasLocal ? "local" : null;
  if (pref === "wasm") return hasWasm ? "wasm" : null;
  // Auto: local whisper server first (stable, offline), then WASM, then browser.
  if (hasLocal) return "local";
  if (hasWasm) return "wasm";
  if (hasBrowser) return "browser";
  return null;
}

// ── Browser Web Speech ───────────────────────────────────────────────────────

export interface SpeechSession {
  readonly active: boolean;
  /** Stop capture and flush the final transcript. */
  finish(): void;
  /** Drop capture without delivering text. */
  cancel(): void;
}

export interface BrowserSpeechOptions {
  lang: string;
  /** Live transcript (final + interim). */
  onPartial: (text: string) => void;
  onFinal: (text: string) => void;
  onError: (message: string) => void;
  onEnd: () => void;
}

export function startBrowserSpeech(opts: BrowserSpeechOptions): SpeechSession {
  const Ctor = getBrowserRecognitionCtor();
  if (!Ctor) throw new Error("SpeechRecognition unavailable");
  const rec = new Ctor();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = opts.lang;
  rec.maxAlternatives = 1;

  let finalText = "";
  let interimText = "";
  let active = true;
  let cancelled = false;

  rec.onresult = (ev) => {
    interimText = "";
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const res = ev.results[i];
      const text = res?.[0]?.transcript ?? "";
      if (res.isFinal) finalText = mergeSpeechText(finalText, text);
      else interimText += text;
    }
    opts.onPartial(mergeSpeechText(finalText, interimText));
  };
  rec.onerror = (ev) => {
    if (cancelled) return;
    const code = String(ev?.error || "speech");
    if (code === "no-speech") return;
    if (code === "aborted") return;
    opts.onError(code);
  };
  rec.onend = () => {
    active = false;
    if (!cancelled) opts.onFinal(finalText.trim());
    opts.onEnd();
  };

  rec.start();

  return {
    get active() {
      return active;
    },
    finish() {
      if (!active) return;
      try {
        rec.stop();
      } catch {
        /* already ended */
      }
    },
    cancel() {
      cancelled = true;
      active = false;
      try {
        rec.abort();
      } catch {
        /* already ended */
      }
    },
  };
}

// ── MediaRecorder + Whisper ──────────────────────────────────────────────────

export function pickAudioMime(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  for (const m of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m;
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

export interface RecorderHandle {
  stop(): Promise<Blob>;
  cancel(): void;
}

export async function startAudioRecording(opts?: { maxSeconds?: number }): Promise<RecorderHandle> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new SttError("audio-capture", "microphone-unavailable");
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/denied|permission|not-allowed/i.test(msg)) throw new SttError("not-allowed", msg);
    throw new SttError("audio-capture", msg);
  }
  const mime = pickAudioMime();
  let rec: MediaRecorder;
  try {
    rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  } catch {
    stream.getTracks().forEach((t) => t.stop());
    throw new SttError("audio-capture", "MediaRecorder unavailable");
  }

  const chunks: BlobPart[] = [];
  rec.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  const finished = new Promise<Blob>((resolve) => {
    rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      const type = rec.mimeType || mime || "audio/webm";
      resolve(new Blob(chunks, { type }));
    };
  });

  rec.start();
  const maxMs = Math.max(5, opts?.maxSeconds ?? 120) * 1000;
  const timer = window.setTimeout(() => {
    if (rec.state === "recording") {
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
    }
  }, maxMs);

  return {
    async stop() {
      window.clearTimeout(timer);
      if (rec.state !== "inactive") {
        try {
          rec.stop();
        } catch {
          /* ignore */
        }
      }
      return finished;
    },
    cancel() {
      window.clearTimeout(timer);
      try {
        if (rec.state !== "inactive") rec.stop();
      } catch {
        /* ignore */
      }
      stream.getTracks().forEach((t) => t.stop());
    },
  };
}

function extForBlob(blob: Blob): string {
  const t = (blob.type || "").toLowerCase();
  if (t.includes("wav")) return "wav";
  if (t.includes("mp4") || t.includes("m4a")) return "m4a";
  if (t.includes("ogg") || t.includes("opus")) return "ogg";
  return "webm";
}

/** Encode mono Float32 samples as 16-bit PCM WAV (what whisper.cpp eats without ffmpeg). */
export function encodeWavPcm16(mono: Float32Array, sampleRate = 16000): Blob {
  const bytes = mono.length * 2;
  const buffer = new ArrayBuffer(44 + bytes);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + bytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, bytes, true);
  let offset = 44;
  for (let i = 0; i < mono.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, mono[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

/**
 * Decode any recorded blob to mono 16 kHz and wrap as WAV.
 * MediaRecorder emits webm/opus — whisper.cpp rejects that (HTTP 400) unless ffmpeg is installed.
 */
export async function ensureWavAudio(blob: Blob): Promise<Blob> {
  if ((blob.type || "").includes("wav")) return blob;
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return blob;
  const ctx = new Ctx({ sampleRate: 16000 });
  try {
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    const mono = new Float32Array(buf.getChannelData(0));
    if (!mono.length) return blob;
    return encodeWavPcm16(mono, 16000);
  } catch {
    // Server-side conversion (ffmpeg) may still work — send original.
    return blob;
  } finally {
    void ctx.close().catch(() => undefined);
  }
}

async function concatBytes(parts: Uint8Array[]): Promise<ArrayBuffer> {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out.buffer;
}

/** OpenAI-compatible multipart body for `/audio/transcriptions`. */
export async function buildTranscriptionBody(
  blob: Blob,
  fields: Record<string, string>,
): Promise<{ body: ArrayBuffer; contentType: string }> {
  const boundary = `----WorkLifeSpeech${Math.random().toString(16).slice(2)}`;
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  const filename = `speech.${extForBlob(blob)}`;
  parts.push(
    enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        `Content-Type: ${blob.type || "audio/wav"}\r\n\r\n`,
    ),
  );
  parts.push(new Uint8Array(await blob.arrayBuffer()));
  parts.push(enc.encode(`\r\n--${boundary}--\r\n`));
  return { body: await concatBytes(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

export interface WhisperOptions {
  blob: Blob;
  /** Local STT base URL (whisper.cpp or OpenAI-compatible). */
  baseUrl: string;
  /** Optional Bearer — not required for localhost whisper servers. */
  apiKey?: string;
  langIso?: string;
  model?: string;
}

function parseTranscriptionJson(text: string, fallbackJson: unknown): { text: string; error?: string } {
  try {
    const json =
      typeof fallbackJson === "object" && fallbackJson
        ? fallbackJson
        : (JSON.parse(text) as {
            text?: string;
            transcription?: string;
            error?: { message?: string } | string;
          });
    const errField = (json as { error?: { message?: string } | string }).error;
    const errMsg =
      typeof errField === "string" ? errField : errField && typeof errField === "object" ? errField.message : undefined;
    const textOut = (json as { text?: string; transcription?: string }).text
      ?? (json as { transcription?: string }).transcription
      ?? "";
    return {
      text: String(textOut || "").trim(),
      error: errMsg,
    };
  } catch {
    return { text: (text || "").trim() };
  }
}

async function transcribeViaFetch(
  endpoint: string,
  body: ArrayBuffer,
  headers: Record<string, string>,
): Promise<{ status: number; text: string; json: unknown }> {
  if (typeof window.fetch !== "function") {
    throw new SttError("network", "fetch unavailable");
  }
  const resp = await window
    .fetch(endpoint, { method: "POST", headers, body })
    .catch((e: unknown) => {
      throw new SttError("network", errorMessage(e));
    });
  const text = await resp.text().catch(() => "");
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* keep raw text */
  }
  return { status: resp.status, text, json };
}

/** Candidate endpoints: whisper.cpp `/inference`, then OpenAI-compatible. */
export function sttEndpointCandidates(baseUrl: string, opts: WhisperOptions): Array<{
  path: string;
  fields: Record<string, string>;
}> {
  const base = baseUrl.replace(/\/+$/, "");
  // whisper.cpp mounts /inference at server root — strip a trailing /v1 if present.
  const root = base.replace(/\/v1$/i, "");
  const lang = opts.langIso || "";
  return [
    {
      // whisper.cpp examples/server (default --inference-path /inference)
      path: `${root}/inference`,
      fields: {
        response_format: "json",
        temperature: "0.0",
        ...(lang ? { language: lang } : {}),
      },
    },
    {
      // OpenAI-compatible surface
      path: `${base}/v1/audio/transcriptions`,
      fields: {
        model: opts.model || "whisper-1",
        ...(lang ? { language: lang } : {}),
      },
    },
    {
      path: `${base}/audio/transcriptions`,
      fields: {
        model: opts.model || "whisper-1",
        ...(lang ? { language: lang } : {}),
      },
    },
  ];
}

export async function transcribeWithWhisper(opts: WhisperOptions): Promise<string> {
  const headersBase: Record<string, string> = {};
  if (opts.apiKey) headersBase.Authorization = `Bearer ${opts.apiKey}`;
  // webm/opus from MediaRecorder → WAV so whisper.cpp accepts it without ffmpeg.
  const audio = await ensureWavAudio(opts.blob);

  let lastErr = "";
  for (const candidate of sttEndpointCandidates(opts.baseUrl, opts)) {
    const { body, contentType } = await buildTranscriptionBody(audio, candidate.fields);
    const headers: Record<string, string> = { ...headersBase, "Content-Type": contentType };

    let status = 0;
    let text = "";
    let json: unknown = null;

    // requestUrl first (bypasses CORS inside Obsidian); window.fetch as fallback.
    try {
      const resp = await requestUrl({
        url: candidate.path,
        method: "POST",
        headers,
        body,
        throw: false,
      });
      status = resp.status;
      text = resp.text || "";
      json = typeof resp.json === "object" && resp.json ? resp.json : null;
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }

    if (!status) {
      try {
        const viaFetch = await transcribeViaFetch(candidate.path, body, headers);
        status = viaFetch.status;
        text = viaFetch.text;
        json = viaFetch.json;
      } catch (e) {
        const err = toSttError(e);
        lastErr = err.detail || lastErr || err.code;
        continue;
      }
    }

    // 404 → try the next path; other non-2xx → real error.
    if (status === 404) {
      lastErr = `404 ${candidate.path}`;
      continue;
    }
    if (status < 200 || status >= 300) {
      const parsed = parseTranscriptionJson(text, json);
      const detail = parsed.error || `HTTP ${status}`;
      if (status === 401 || status === 403) throw new SttError("api-key", detail);
      if (status >= 500) throw new SttError("network", detail);
      throw new SttError("http", detail);
    }

    const parsed = parseTranscriptionJson(text, json);
    if (parsed.text) return parsed.text;
    lastErr = `empty result from ${candidate.path}`;
  }

  throw lastErr ? new SttError("network", lastErr) : new SttError("empty");
}
