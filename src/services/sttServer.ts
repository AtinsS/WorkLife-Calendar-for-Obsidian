import { Notice, Platform, requestUrl } from "obsidian";
import { withTimeout } from "./pageFetch";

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
    if (pid) {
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

const log = (...args: unknown[]) => console.log("[stt-server]", ...args);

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
      log("probe ok", url, resp.status);
      return { ok: true, detail: `HTTP ${resp.status}` };
    }
    log("probe status", url, resp.status);
    return { ok: false, detail: `HTTP ${resp.status}` };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    log("probe fail", url, detail);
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
  log("ensureSttServerRunning: down, spawning", base);
  return startSttServer(cfg);
}

export async function startSttServer(cfg: SttServerConfig): Promise<boolean> {
  log("startSttServer", { bin: cfg.bin, model: cfg.model, host: cfg.host, port: cfg.port });

  if (!Platform.isDesktop) {
    new Notice("Voice server start is desktop-only. Launch whisper-server manually.");
    return false;
  }
  const bin = (cfg.bin || "").trim();
  const model = (cfg.model || "").trim();
  if (!bin || !model) {
    log("missing bin/model");
    new Notice("Set whisper-server binary and model paths first.");
    return false;
  }

  // Fast file existence check before spawn (avoids silent failure).
  try {
    const fs = (await import("fs")) as unknown as { existsSync(p: string): boolean };
    if (!fs.existsSync(bin)) {
      log("bin missing", bin);
      new Notice(`whisper-server not found:\n${bin}`);
      return false;
    }
    if (!fs.existsSync(model)) {
      log("model missing", model);
      new Notice(`Model not found:\n${model}`);
      return false;
    }
    // Non-ASCII install paths crash whisper-server.exe on model load (0xC0000409).
    // eslint-disable-next-line no-control-regex -- printable ASCII only
    if (/[^ -~]/.test(bin) || /[^ -~]/.test(model)) {
      log("non-ascii path", bin, model);
      new Notice(
        "whisper-server needs an ASCII-only path (no Cyrillic). Move it to e.g. C:\\worklife-whisper or V:\\whisper.",
      );
      return false;
    }
  } catch (e) {
    log("fs check failed", e);
  }

  const base = sttServerBaseUrl(cfg);
  log("base", base);

  // Already up? Don't spawn a second copy. Timeouts keep this fast (~1s).
  const existing = await checkSttServer(base);
  if (existing.ok) {
    log("already running");
    new Notice(`Local STT server already running on ${base}`);
    return true;
  }

  if (isSttServerRunning()) {
    log("handle exists but port dead");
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
  } catch (e) {
    log("child_process missing", e);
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

    log("spawn", bin, args.join(" "), "cwd=", cwd);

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
    log("pid", proc.pid, "log=", logPath);
    try {
      (proc as unknown as { stdout?: { on(e: string, cb: (c: unknown) => void): void } }).stdout?.on(
        "data",
        (c: unknown) => out.write(String(c)),
      );
      (proc as unknown as { stderr?: { on(e: string, cb: (c: unknown) => void): void } }).stderr?.on(
        "data",
        (c: unknown) => out.write(String(c)),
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
      log("spawn error", err);
      try {
        out.write(`ERROR ${String(err)}\n`);
        out.end();
      } catch {
        /* ignore */
      }
      if (child === proc) child = null;
    });
    proc.on("exit", (code?: unknown) => {
      log("exited", code);
      try {
        out.write(`EXIT ${String(code)}\n`);
        out.end();
      } catch {
        /* ignore */
      }
      if (child === proc) child = null;
    });

    // ~4s max wait (6 × 700ms) — then return; model may still be loading.
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 700));
      const health = await checkSttServer(base);
      log(`poll ${i + 1}/6`, health);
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
    log("start failed", e);
    child = null;
    new Notice(e instanceof Error ? e.message : String(e));
    return false;
  }
}
