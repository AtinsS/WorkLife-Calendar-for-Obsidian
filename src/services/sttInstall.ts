import { Notice, Platform, requestUrl } from "obsidian";

/**
 * One-click install of the local whisper stack from ggml-org/whisper.cpp:
 * prebuilt Windows binaries (GitHub releases) + ggml model (Hugging Face).
 *
 * Desktop only. Offline after this download completes.
 */

/** Default release used for prebuilt Windows x64 binaries. */
export const WHISPER_RELEASE_TAG = "b5907";
export const WHISPER_WIN_X64_ZIP = `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_RELEASE_TAG}/whisper-bin-x64.zip`;
export const WHISPER_WIN_X64_SHA256 =
  "ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b";

/** Model catalog (Hugging Face ggerganov/whisper.cpp). */
export const WHISPER_MODELS: Array<{ id: string; file: string; url: string; sizeHint: string }> = [
  {
    id: "tiny",
    file: "ggml-tiny.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin",
    sizeHint: "~75 MB",
  },
  {
    id: "base",
    file: "ggml-base.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin",
    sizeHint: "~142 MB",
  },
  {
    id: "small",
    file: "ggml-small.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
    sizeHint: "~466 MB",
  },
];

export interface WhisperInstallResult {
  bin: string;
  model: string;
  dir: string;
}

export function defaultInstallDir(): string {
  // ASCII-only path — whisper-server.exe dies on non-ASCII (Cyrillic) model paths
  // with exit 0xC0000409 (STATUS_STACK_BUFFER_OVERRUN) during model load.
  // Prefer C:\worklife-whisper (no username) over %LOCALAPPDATA% / home dir.
  return "C:\\worklife-whisper";
}

function quote(p: string): string {
  return `"${p.replace(/"/g, '\\"')}"`;
}

async function runPowershell(script: string): Promise<void> {
  if (!Platform.isDesktop) {
    throw new Error("Auto-install is desktop-only.");
  }
  const cp = (await import("child_process")) as unknown as {
    exec: (cmd: string, cb: (err: Error | null, stdout: string, stderr: string) => void) => void;
  };
  await new Promise<void>((resolve, reject) => {
    cp.exec(`powershell -NoProfile -NonInteractive -Command ${quote(script)}`, (err, _out, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve();
    });
  });
}

/** Verify SHA-256 hex digest (Web Crypto in Electron, Node crypto fallback in tests/Node). */
export async function verifySha256(bytes: Uint8Array, expectedHex: string): Promise<boolean> {
  const normalized = expectedHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) return false;
  const subtle = typeof window !== "undefined" ? window.crypto?.subtle : undefined;
  let actual: string;
  if (subtle) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = new Uint8Array(await subtle.digest("SHA-256", copy.buffer));
    actual = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  } else if (Platform.isDesktop) {
    const nodeCrypto = (await import("crypto")) as unknown as {
      createHash(alg: string): { update(data: Uint8Array): { digest(enc: "hex"): string } };
    };
    actual = nodeCrypto.createHash("sha256").update(bytes).digest("hex");
  } else {
    return false;
  }
  return actual === normalized;
}

async function downloadFile(
  url: string,
  destPath: string,
  onProgress?: (pct: number) => void,
  expectedSha256?: string,
): Promise<void> {
  if (!Platform.isDesktop) {
    throw new Error("Auto-install is desktop-only.");
  }
  const fs = (await import("fs")) as unknown as {
    mkdirSync(dir: string, o?: { recursive?: boolean }): void;
    writeFileSync(p: string, data: Uint8Array): void;
    existsSync(p: string): boolean;
  };
  const path = (await import("path")) as unknown as {
    dirname(p: string): string;
  };
  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  // requestUrl has no streaming progress — one shot into memory.
  onProgress?.(5);
  const resp = await requestUrl({ url, method: "GET", throw: true });
  onProgress?.(85);
  const body = resp.arrayBuffer;
  const bytes = new Uint8Array(body);
  if (expectedSha256) {
    const ok = await verifySha256(bytes, expectedSha256);
    if (!ok) {
      throw new Error(`Checksum mismatch for ${url}`);
    }
  }
  fs.writeFileSync(destPath, bytes);
  onProgress?.(100);
}

async function findWhisperServer(root: string): Promise<string> {
  if (!Platform.isDesktop) {
    throw new Error("Auto-install is desktop-only.");
  }
  const fs = (await import("fs")) as unknown as {
    existsSync(p: string): boolean;
    readdirSync(p: string): string[];
    statSync(p: string): { isDirectory(): boolean };
  };
  const path = (await import("path")) as unknown as {
    join(...parts: string[]): string;
  };
  const candidates = [
    path.join(root, "Release", "whisper-server.exe"),
    path.join(root, "whisper-server.exe"),
    path.join(root, "build", "bin", "Release", "whisper-server.exe"),
    path.join(root, "build", "bin", "whisper-server.exe"),
    path.join(root, "Release", "whisper-server"),
    path.join(root, "whisper-server"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  try {
    for (const name of fs.readdirSync(root)) {
      const p = path.join(root, name);
      if (!fs.statSync(p).isDirectory()) continue;
      for (const nested of ["whisper-server.exe", "whisper-server"]) {
        const n = path.join(p, nested);
        if (fs.existsSync(n)) return n;
      }
    }
  } catch {
    /* ignore */
  }
  return candidates[0];
}

/**
 * Download prebuilt binaries + a ggml model into `installDir`.
 * Returns absolute paths for Settings.
 */
export async function installWhisperStack(opts: {
  installDir?: string;
  modelId?: string;
  onProgress?: (status: string) => void;
}): Promise<WhisperInstallResult> {
  if (!Platform.isDesktop) {
    throw new Error("Auto-install is desktop-only.");
  }

  const dir = (opts.installDir || "").trim() || defaultInstallDir();
  const modelMeta = WHISPER_MODELS.find((m) => m.id === (opts.modelId || "base")) || WHISPER_MODELS[1];
  const progress = opts.onProgress || (() => undefined);

  const fs = (await import("fs")) as unknown as {
    mkdirSync(dir: string, o?: { recursive?: boolean }): void;
    existsSync(p: string): boolean;
  };
  const path = (await import("path")) as unknown as {
    join(...parts: string[]): string;
  };
  fs.mkdirSync(dir, { recursive: true });

  const zipPath = path.join(dir, "whisper-bin-x64.zip");
  const extractDir = path.join(dir, "whisper-bin");
  const modelPath = path.join(dir, modelMeta.file);

  // 1) Binaries
  const existingBin = await findWhisperServer(extractDir);
  if (!fs.existsSync(existingBin)) {
    progress(`Downloading whisper-server (${WHISPER_RELEASE_TAG})…`);
    await downloadFile(
      WHISPER_WIN_X64_ZIP,
      zipPath,
      (p) => progress(`Downloading binaries ${p}%`),
      WHISPER_WIN_X64_SHA256,
    );
    progress("Extracting…");
    fs.mkdirSync(extractDir, { recursive: true });
    await runPowershell(
      `Expand-Archive -Path ${quote(zipPath)} -DestinationPath ${quote(extractDir)} -Force`,
    );
  }

  // 2) Model
  if (!fs.existsSync(modelPath)) {
    progress(`Downloading model ${modelMeta.id} (${modelMeta.sizeHint})…`);
    await downloadFile(modelMeta.url, modelPath, (p) => progress(`Downloading model ${p}%`));
  }

  const bin = await findWhisperServer(extractDir);
  if (!fs.existsSync(bin)) {
    throw new Error(`whisper-server not found after extract in ${extractDir}`);
  }
  if (!fs.existsSync(modelPath)) {
    throw new Error(`model missing: ${modelPath}`);
  }

  progress("Done");
  return { bin, model: modelPath, dir };
}

export function defaultSttUrl(): string {
  return "http://127.0.0.1:8080";
}

/** Notify helper used by settings after install. */
export function notifyInstallResult(res: WhisperInstallResult): void {
  new Notice(`Whisper ready\n${res.bin}`);
}
