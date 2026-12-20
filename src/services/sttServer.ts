import { Notice, Platform, requestUrl } from "obsidian";
import { withTimeout } from "./pageFetch";
import { errorMessage } from "../utils/sanitize";

export interface SttServerConfig {
  /** Path to whisper-server (or `server`) binary. */
  bin: string;
  /** Path to ggml model file (e.g. models/ggml-base.bin). */
  model: string;
  host: string;
  port: number;
}

interface ChildProcessLike {
  pid?: number;
  kill(signal?: string): void;
  unref?(): void;
  on(event: string, cb: (...args: unknown[]) => void): void;
  stdout?: { on(event: string, cb: (chunk: unknown) => void): void };
  stderr?: { on(event: string, cb: (chunk: unknown) => void): void };
}

let child: ChildProcessLike | null = null;

export function isSttServerRunning(): boolean {
  return !!child?.pid;
}

export function stopSttServer(): boolean {
  if (!child) return false;
  const pid = child.pid;
  try {
    if (Platform.isDesktop && pid) {
      void import("child_process").then((cp) => {
        try {
          (cp as { exec?: (c: string) => void }).exec?.(`taskkill /PID ${pid} /T /F`);
        } catch {
          /* ignore */
        }
      });
    }
    child.kill();
  } catch {
    /* already dead */
  }
  child = null;
  return true;
}

/** Build CLI args for whisper.cpp's server. */
export function buildSttServerArgs(cfg: SttServerConfig): string[] {
  const host = (cfg.host || "127.0.0.1").trim();
  const port = Number(cfg.port) > 0 ? Number(cfg.port) : 8080;
  return ["-m", cfg.model, "--host", host, "--port", String(port), "-l", "auto"];
}

export function sttServerBaseUrl(cfg: Pick<SttServerConfig, "host" | "port">): string {
  const host = (cfg.host || "127.0.0.1").trim() || "127.0.0.1";
  const port = Number(cfg.port) > 0 ? Number(cfg.port) : 8080;
  return `http://${host}:${port}`;
}

function chunkToText(chunk: unknown): string {
  if (typeof chunk === "string") return chunk;
  if (chunk instanceof Uint8Array) return new TextDecoder().decode(chunk);
  return "";
}

/** Probe whisper.cpp server (`/health`) — short timeout so the UI never hangs. */
export async function checkSttServer(baseUrl: string): Promise<{ ok: boolean; detail: string }> {
  const base = baseUrl.replace(/\/+$/, "");
  // Only /health first — whisper.cpp exposes it; /inference would 400 on GET.
  const url = `${base}/health`;
  try {
    const resp = await withTimeout(
      Promise.resolve(requestUrl({ url, method: "GET", throw: false })),
      1200,
    );
    if (resp.status > 0 && resp.status < 500) {
      return { ok: true, detail: `HTTP ${resp.status}` };
    }
    return { ok: false, detail: `HTTP ${resp.status}` };
  } catch (e) {
    const detail = errorMessage(e);
    return { ok: false, detail };
  }
}

/**
 * Ensure whisper-server is answering. If not and paths are set, spawn it once.
 * Used before transcription so 🎤 works without a manual Start click.
 */
export async function ensureSttServerRunning(cfg: SttServerConfig): Promise<boolean> {
  const base = sttServerBaseUrl(cfg);
  const health = await checkSttServer(base);
  if (health.ok) return true;
  return startSttServer(cfg);
}

export async function startSttServer(cfg: SttServerConfig): Promise<boolean> {
  if (Platform.isDesktop) {
    const bin = (cfg.bin || "").trim();
    const model = (cfg.model || "").trim();
    if (!bin || !model) {
      new Notice("Set whisper-server binary and model paths first.");
      return false;
    }

    // Fast file existence check before spawn (avoids silent failure).
    try {
      const fs = (await import("fs")) as unknown as { existsSync(p: string): boolean };
      if (!fs.existsSync(bin)) {
        new Notice(`whisper-server not found:\n${bin}`);
        return false;
      }
      if (!fs.existsSync(model)) {
        new Notice(`Model not found:\n${model}`);
        return false;
      }
      // Non-ASCII install paths crash whisper-server.exe on model load (0xC0000409).
      if (/[^ -~]/.test(bin) || /[^ -~]/.test(model)) {
        new Notice(
          "whisper-server needs an ASCII-only path (no Cyrillic). Move it to e.g. C:\\worklife-whisper or V:\\whisper.",
        );
        return false;
      }
    } catch {
      /* ignore */
    }

    const base = sttServerBaseUrl(cfg);

    // Already up? Don't spawn a second copy. Timeouts keep this fast (~1s).
    const existing = await checkSttServer(base);
    if (existing.ok) {
      new Notice(`Local STT server already running on ${base}`);
      return true;
    }

    if (isSttServerRunning()) {
      new Notice("Local STT server process is already spawned.");
      return true;
    }

    let spawnFn: (
      cmd: string,
      args: string[],
      opts?: Record<string, unknown>,
    ) => ChildProcessLike;
    try {
      const cp = (await import("child_process")) as unknown as {
        spawn: (
          cmd: string,
          args: string[],
          opts?: Record<string, unknown>,
        ) => ChildProcessLike;
      };
      spawnFn = cp.spawn;
    } catch {
      new Notice("child_process is unavailable in this environment.");
      return false;
    }

    try {
      const args = buildSttServerArgs(cfg);
      const path = (await import("path")) as unknown as {
        dirname(p: string): string;
        join(...parts: string[]): string;
      };
      const fs = (await import("fs")) as unknown as {
        mkdirSync(dir: string, o?: { recursive?: boolean }): void;
        createWriteStream(p: string): { write(s: string): void; end(): void };
      };
      const cwd = path.dirname(bin);
      const logPath = path.join(cwd, "whisper-server.log");
      try {
        fs.mkdirSync(cwd, { recursive: true });
      } catch {
        /* ignore */
      }

      // Detached + cwd next to the exe so ggml-*.dll load correctly.
      // stdio to a log file (not "ignore") — we need crash reasons.
      const out = fs.createWriteStream(logPath);
      const proc = spawnFn(bin, args, {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        cwd,
      });
      child = proc;
      try {
        (proc as unknown as { stdout?: { on(e: string, cb: (c: unknown) => void): void } }).stdout?.on(
          "data",
          (c: unknown) => out.write(chunkToText(c)),
        );
        (proc as unknown as { stderr?: { on(e: string, cb: (c: unknown) => void): void } }).stderr?.on(
          "data",
          (c: unknown) => out.write(chunkToText(c)),
        );
      } catch {
        /* ignore */
      }
      try {
        proc.unref?.();
      } catch {
        /* older Node */
      }

      proc.on("error", (err: unknown) => {
        try {
          out.write(`ERROR ${errorMessage(err)}\n`);
          out.end();
        } catch {
          /* ignore */
        }
        if (child === proc) child = null;
      });
      proc.on("exit", (code?: unknown) => {
        try {
          const codeStr = typeof code === "number" || typeof code === "string" ? String(code) : "unknown";
          out.write(`EXIT ${codeStr}\n`);
          out.end();
        } catch {
          /* ignore */
        }
        if (child === proc) child = null;
      });

      // ~4s max wait (6 × 700ms) — then return; model may still be loading.
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => window.setTimeout(r, 700));
        const health = await checkSttServer(base);
        if (health.ok) {
          new Notice(`Local STT server running on ${base}`);
          return true;
        }
      }
      new Notice(
        `STT server spawned (pid ${proc.pid ?? "?"}) — still starting. Log: ${logPath}`,
      );
      return true;
    } catch (e) {
      child = null;
      new Notice(errorMessage(e));
      return false;
    }
  }
  new Notice("Voice server start is desktop-only. Launch whisper-server manually.");
  return false;
}
