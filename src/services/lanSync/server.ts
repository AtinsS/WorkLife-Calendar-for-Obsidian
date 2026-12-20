/**
 * LAN-sync HTTP server (desktop Obsidian only).
 *
 * Runs inside the plugin: the phone connects directly (LAN / Tailscale),
 * exchanges a state snapshot and gets back the record-level merged result.
 * Auth: `Authorization: Bearer <token>` on every request.
 *
 * Endpoints (see ./protocol.ts):
 *   GET  /wl-sync/v1/hello
 *   GET  /wl-sync/v1/state
 *   POST /wl-sync/v1/sync
 *
 * Node builtins (`http`, `crypto`) are lazily required — the plugin also
 * loads on Obsidian mobile where they don't exist.
 */

import type CalendarPlugin from "../../main";
import { Platform, TFile } from "obsidian";
import {
  LAN_PATH_HELLO,
  LAN_PATH_MANIFEST,
  LAN_PATH_NOTES_BATCH,
  LAN_PATH_NOTE_CONTENT,
  LAN_PATH_NOTES,
  LAN_PATH_STATE,
  LAN_PATH_SYNC,
  LAN_PATH_SYNC_DELTA,
  NOTE_BATCH_LIMIT,
  RECORD_COLLECTIONS,
  RECORD_TS,
  SYNC_SCHEMA,
  bearerToken,
  isStatePatch,
  normalizeNotePath,
  noteContentHash,
  tokenMatches,
  type DeltaSyncRequest,
  type DeltaSyncResponse,
  type HelloResponse,
  type LanErrorResponse,
  type NoteBatchEntry,
  type NoteBatchResponse,
  type NoteConflictResponse,
  type NoteContentResponse,
  type NoteListResponse,
  type NoteMeta,
  type RemovedIds,
  type SyncManifestResponse,
  type SyncRequestBody,
  type SyncResponseBody,
  type SyncState,
  type Tombstone,
} from "./protocol";
import {
  buildBaseIndex,
  inferDeletionTombstones,
  mergeStates,
  pruneTombstones,
  unionTombstones,
} from "./recordMerge";
import { hashValue, mergeDeltaPush, moduleRevs } from "./deltaSync";
import { readStateFromStores, applyStateToStores } from "./stateCodec";
import {
  tasks,
  projects,
  timeLogs,
  checklists,
  kanbanBoards,
} from "../../task-tracker/stores";
import { habits, habitLogs } from "../../habit-tracker/stores";
import { financeData } from "../../finance/storage";
import { financialAnalyticsData } from "../../finance/financialAnalyticsStorage";
import { customEventsStore } from "../customEvents";

const MAX_BODY_BYTES = 32 * 1024 * 1024; // 32 MB — full state of a big vault

export interface LanSyncServerStatus {
  running: boolean;
  port: number;
  error?: string;
  lastSyncAt?: number;
  /** Phone-connectable URLs: http://<lan-ip>:<port> (plus localhost). */
  urls?: string[];
}

interface HttpLike {
  createServer(handler: (req: ReqLike, res: ResLike) => void): { listen(port: number, cb: () => void): void; close(cb?: () => void): void };
}
interface ReqLike {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  on(ev: "data", cb: (chunk: Uint8Array) => void): void;
  on(ev: "end", cb: () => void): void;
}
interface ResLike {
  statusCode: number;
  setHeader(k: string, v: string): void;
  end(body?: string): void;
}

export class LanSyncServer {
  private server: { listen(port: number, cb: () => void): void; close(cb?: () => void): void } | null = null;
  private status: LanSyncServerStatus = { running: false, port: 0 };
  private lanUrlsCache: string[] = [];

  constructor(private plugin: CalendarPlugin) {
    this.loadBookkeeping();
  }

  getStatus(): LanSyncServerStatus {
    return {
      ...this.status,
      urls: this.status.running ? this.lanUrlsCache : undefined,
    };
  }

  /**
   * Phone-connectable URLs: every non-internal IPv4 of this machine.
   * Dynamic import of Node `os` (desktop only).
   */
  private static async lanUrls(port: number): Promise<string[]> {
    if (!Platform.isDesktop) return [`http://127.0.0.1:${port}`];
    try {
      const os = await import("os");
      const out: string[] = [];
      const nets = os.networkInterfaces();
      for (const list of Object.values(nets)) {
        for (const net of list ?? []) {
          if (net.family === "IPv4" && !net.internal) {
            out.push(`http://${net.address}:${port}`);
          }
        }
      }
      return out.length ? out : [`http://127.0.0.1:${port}`];
    } catch {
      return [`http://127.0.0.1:${port}`];
    }
  }

  /** Start listening. Resolves when the socket is bound. */
  async start(port: number, token: string): Promise<void> {
    if (!Platform.isDesktop) {
      throw new Error("LAN sync: desktop only");
    }
    this.stop();
    if (!token) {
      this.status = { running: false, port, error: "no-token" };
      throw new Error("LAN sync: токен не задан");
    }
    const http = (await import("http")) as unknown as HttpLike;
    this.status = { running: false, port };
    this.lanUrlsCache = await LanSyncServer.lanUrls(port);

    const server = http.createServer((req, res) => {
      void this.handle(req, res, token);
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (e: Error) => {
        this.server = null;
        this.status = { running: false, port, error: e.message };
        reject(e);
      };
      try {
        server.listen(port, () => {
          this.status = { running: true, port };
          resolve();
        });
        // listen errors surface on the server object in node http
        (server as unknown as { on?: (ev: string, cb: (e: Error) => void) => void }).on?.(
          "error",
          onError,
        );
      } catch (e) {
        onError(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  stop(): void {
    this.detachWatchers();
    if (this.server) {
      try {
        this.server.close();
      } catch {
        /* already closed */
      }
      this.server = null;
    }
    this.status = { running: false, port: this.status.port };
  }

  // ── request handling (kept side-effect-free except merge/apply) ──

  private async handle(req: ReqLike, res: ResLike, token: string): Promise<void> {
    const url = (req.url ?? "").split("?")[0];
    const method = (req.method ?? "GET").toUpperCase();

    try {
      // auth on everything
      const auth = req.headers.authorization ?? req.headers.Authorization;
      const provided = bearerToken(Array.isArray(auth) ? auth[0] : auth);
      if (!tokenMatches(provided, token)) {
        this.send(res, 401, { ok: false, error: "unauthorized" } satisfies LanErrorResponse);
        return;
      }

      if (method === "GET" && url === LAN_PATH_HELLO) {
        const body: HelloResponse = {
          ok: true,
          schema: SYNC_SCHEMA,
          server: "worklife-obsidian",
          version: this.plugin.manifest?.version,
        };
        this.send(res, 200, body);
        return;
      }

      if (method === "GET" && url === LAN_PATH_MANIFEST) {
        this.ensureWatchers();
        const body: SyncManifestResponse = {
          ok: true,
          schema: SYNC_SCHEMA,
          revs: {
            ...this.getDomainRevs(),
            notes: await this.getNotesRev(),
          },
          generatedAt: Date.now(),
        };
        this.send(res, 200, body);
        return;
      }

      if (method === "GET" && url === LAN_PATH_STATE) {
        const state = this.snapshot();
        const body: SyncResponseBody = {
          schema: SYNC_SCHEMA,
          state,
          generatedAt: Date.now(),
        };
        this.send(res, 200, body);
        return;
      }

      if (method === "POST" && url === LAN_PATH_SYNC_DELTA) {
        const raw = await this.readBody(req);
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          this.send(res, 400, { ok: false, error: "invalid json" } satisfies LanErrorResponse);
          return;
        }
        const body = parsed as DeltaSyncRequest;
        if (!body || body.schema !== SYNC_SCHEMA) {
          this.send(res, 400, { ok: false, error: "invalid schema" } satisfies LanErrorResponse);
          return;
        }
        if (body.batchId) {
          const cached = this.deltaCache.get(body.batchId);
          if (cached) {
            this.send(res, 200, cached);
            return;
          }
        }
        const result = await this.syncDelta(body);
        this.status.lastSyncAt = Date.now();
        if (body.batchId) {
          this.deltaCache.set(body.batchId, result);
          if (this.deltaCache.size > 64) {
            const oldest = Array.from(this.deltaCache.keys())[0];
            if (oldest !== undefined) this.deltaCache.delete(oldest);
          }
        }
        this.send(res, 200, result);
        return;
      }

      if (method === "POST" && url === LAN_PATH_SYNC) {
        const raw = await this.readBody(req);
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          this.send(res, 400, { ok: false, error: "invalid json" } satisfies LanErrorResponse);
          return;
        }
        const body = parsed as SyncRequestBody;
        if (!body || body.schema !== SYNC_SCHEMA || !isStatePatch(body.state)) {
          this.send(res, 400, { ok: false, error: "invalid state" } satisfies LanErrorResponse);
          return;
        }
        const result = await this.syncRound(body);
        this.status.lastSyncAt = Date.now();
        this.send(res, 200, result);
        return;
      }

      // ── notes (vault .md files) ──
      if (method === "GET" && url === LAN_PATH_NOTES) {
        this.ensureWatchers();
        const since =
          new URL(req.url ?? "", "http://x").searchParams.get("since") ??
          (Array.isArray(req.headers["if-none-match"])
            ? req.headers["if-none-match"][0]
            : req.headers["if-none-match"]);
        const { notes, notesRev } = await this.getNotesManifest();
        const body: NoteListResponse =
          since && since === notesRev
            ? { ok: true, notes: [], notesRev, unchanged: true }
            : { ok: true, notes, notesRev };
        this.send(res, 200, body);
        return;
      }

      if (method === "POST" && url === LAN_PATH_NOTES_BATCH) {
        const raw = await this.readBody(req);
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          this.send(res, 400, { ok: false, error: "invalid json" } satisfies LanErrorResponse);
          return;
        }
        const paths = (parsed as { paths?: unknown })?.paths;
        if (!Array.isArray(paths) || paths.some((p) => typeof p !== "string")) {
          this.send(res, 400, { ok: false, error: "bad paths" } satisfies LanErrorResponse);
          return;
        }
        const wanted = paths.slice(0, NOTE_BATCH_LIMIT).map((p) => normalizeNotePath(p as string));
        const notes: NoteBatchEntry[] = [];
        const missing: string[] = [];
        for (const p of wanted) {
          if (!p) continue;
          const note = await this.readNote(p);
          if (!note) missing.push(p);
          else notes.push({ path: note.path, content: note.content, mtime: note.mtime, hash: note.hash });
        }
        const body: NoteBatchResponse = { ok: true, notes, missing };
        this.send(res, 200, body);
        return;
      }

      if (url === LAN_PATH_NOTE_CONTENT) {
        const notePath = normalizeNotePath(new URL(req.url ?? "", "http://x").searchParams.get("path") ?? undefined);
        if (!notePath) {
          this.send(res, 400, { ok: false, error: "bad path" } satisfies LanErrorResponse);
          return;
        }
        if (method === "GET") {
          const note = await this.readNote(notePath);
          if (!note) {
            this.send(res, 404, { ok: false, error: "not found" } satisfies LanErrorResponse);
            return;
          }
          const body: NoteContentResponse = { ok: true, ...note };
          this.send(res, 200, body);
          return;
        }
        if (method === "PUT") {
          const raw = await this.readBody(req);
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            this.send(res, 400, { ok: false, error: "invalid json" } satisfies LanErrorResponse);
            return;
          }
          const content = (parsed as { content?: unknown })?.content;
          const baseHash = (parsed as { baseHash?: unknown })?.baseHash;
          if (typeof content !== "string") {
            this.send(res, 400, { ok: false, error: "bad content" } satisfies LanErrorResponse);
            return;
          }
          // conditional write: refuse to clobber a version edited elsewhere
          if (typeof baseHash === "string") {
            const current = await this.readNote(notePath);
            if (current && current.hash !== baseHash) {
              const body: NoteConflictResponse = {
                ok: false,
                error: "conflict",
                current: { path: current.path, content: current.content, mtime: current.mtime, hash: current.hash },
              };
              this.send(res, 409, body);
              return;
            }
          }
          const note = await this.writeNote(notePath, content);
          this.notesDirty = true;
          const body: NoteContentResponse = { ok: true, ...note };
          this.send(res, 200, body);
          return;
        }
        if (method === "DELETE") {
          const removed = await this.deleteNote(notePath);
          this.notesDirty = true;
          this.noteHashes.delete(notePath);
          this.send(res, removed ? 200 : 404, removed ? { ok: true } : { ok: false, error: "not found" });
          return;
        }
      }

      this.send(res, 404, { ok: false, error: "not found" } satisfies LanErrorResponse);
    } catch (e) {
      // never let a request error take the server (or the plugin) down
      console.error("[LanSync] request failed:", e);
      try {
        this.send(res, 500, {
          ok: false,
          error: e instanceof Error ? e.message : String(e),
        } satisfies LanErrorResponse);
      } catch {
        /* socket already gone */
      }
    }
  }

  /**
   * One sync round: snapshot + inferred plugin deletions + client push →
   * record-level merge → apply to plugin stores + persist tombstones/base.
   */
  private async syncRound(body: SyncRequestBody): Promise<SyncResponseBody> {
    const now = Date.now();
    const ours = this.snapshot();
    const push = body.state;
    const removedIds: RemovedIds = body.removedIds ?? {};

    // ids that vanished from the plugin state since the last round → deletions
    const base = this.baseIndex;
    const inferred: Tombstone[] = [];
    for (const name of RECORD_COLLECTIONS) {
      inferred.push(
        ...inferDeletionTombstones({
          base: base[name] ?? {},
          current: ours.records[name] ?? [],
          pushed: push.records?.[name] ?? [],
          timestampOf: RECORD_TS[name],
          module: name,
          now,
        }),
      );
    }

    const tombstones = pruneTombstones(
      unionTombstones(unionTombstones(this.tombstones, push.tombstones ?? []), inferred),
      now,
    );

    const merged = mergeStates({
      ours,
      push,
      tombstones,
      removedIds,
      now,
    });

    // live stores → debounced saves → calendar-data/ files (Syncthing fallback)
    await applyStateToStores(merged.state, this.plugin);

    // keep tombstones + base index in memory (no data.json churn on every
    // round — that would feed Syncthing conflict cycles)
    this.tombstones = merged.tombstones;
    this.baseIndex = buildBaseIndex(merged.state);
    this.cachedRevs = moduleRevs(merged.state, merged.tombstones);
    this.storeDirty = false;
    this.saveBookkeeping();

    const body2: SyncResponseBody = {
      schema: SYNC_SCHEMA,
      state: { ...merged.state, tombstones: merged.tombstones },
      generatedAt: now,
    };
    return body2;
  }

  /** Git-like delta sync round: selective merge, selective write, minimal response. */
  private async syncDelta(body: DeltaSyncRequest): Promise<DeltaSyncResponse> {
    this.ensureWatchers();
    const now = Date.now();
    const ours = this.snapshot();
    const merged = mergeDeltaPush({
      ours,
      push: body.push,
      removedIds: body.removedIds,
      tombstones: this.tombstones,
      baseIndex: this.baseIndex,
      sinceRevs: body.sinceRevs,
      now,
    });

    if (merged.changedModules.size > 0) {
      await applyStateToStores(merged.state, this.plugin, {
        changedModules: merged.changedModules,
      });
      this.baseIndex = buildBaseIndex(merged.state);
    }

    this.tombstones = merged.tombstones;
    this.cachedRevs = merged.revs;
    this.storeDirty = false;
    if (merged.changedModules.size > 0 || merged.unchanged === false) {
      this.saveBookkeeping();
    }

    return {
      ok: true,
      schema: SYNC_SCHEMA,
      revs: merged.revs,
      modules: merged.modulesToSend,
      unchanged: merged.unchanged,
      generatedAt: now,
    };
  }

  // ── lazy store / vault dirty watchers (O(1) GET /manifest when idle) ──

  private storeDirty = true;
  private cachedRevs: ReturnType<typeof moduleRevs> | null = null;
  private notesDirty = true;
  private cachedNotesRev = "";
  private cachedNotesManifest: NoteMeta[] = [];
  private watchersAttached = false;
  private storeUnsubs: Array<() => void> = [];
  private vaultEventRefs: Array<unknown> = [];
  private deltaCache = new Map<string, DeltaSyncResponse>();

  private ensureWatchers(): void {
    if (this.watchersAttached) return;
    this.watchersAttached = true;
    const markDirty = () => {
      this.storeDirty = true;
    };
    const stores = [
      tasks,
      projects,
      timeLogs,
      checklists,
      kanbanBoards,
      habits,
      habitLogs,
      financeData,
      financialAnalyticsData,
      customEventsStore,
    ];
    for (const s of stores) {
      let first = true;
      try {
        const unsub = s.subscribe(() => {
          if (first) {
            first = false;
            return;
          }
          markDirty();
        });
        this.storeUnsubs.push(unsub);
      } catch {
        /* ignore in test doubles */
      }
    }
    const onVaultChange = () => {
      this.notesDirty = true;
    };
    try {
      const vault = this.plugin.app.vault as unknown as {
        on?: (name: string, cb: () => void) => unknown;
        offref?: (ref: unknown) => void;
      };
      for (const ev of ["create", "modify", "delete", "rename"]) {
        const ref = vault.on?.(ev, onVaultChange);
        if (ref) this.vaultEventRefs.push(ref);
      }
    } catch {
      /* ignore */
    }
  }

  private detachWatchers(): void {
    this.watchersAttached = false;
    for (const unsub of this.storeUnsubs) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
    this.storeUnsubs = [];
    try {
      const vault = this.plugin.app.vault as unknown as {
        offref?: (ref: unknown) => void;
      };
      for (const ref of this.vaultEventRefs) {
        vault.offref?.(ref);
      }
    } catch {
      /* ignore */
    }
    this.vaultEventRefs = [];
  }

  private getDomainRevs(): ReturnType<typeof moduleRevs> {
    if (!this.storeDirty && this.cachedRevs) return this.cachedRevs;
    const snap = this.snapshot();
    this.cachedRevs = moduleRevs(snap, this.tombstones);
    this.storeDirty = false;
    return this.cachedRevs;
  }

  private async getNotesManifest(): Promise<{ notes: NoteMeta[]; notesRev: string }> {
    if (!this.notesDirty && this.cachedNotesRev) {
      return { notes: this.cachedNotesManifest, notesRev: this.cachedNotesRev };
    }
    const notes = await this.listNotes();
    const notesRev = hashValue(notes.map((n) => `${n.path}\0${n.hash ?? `${n.mtime}:${n.size}`}`).join("\n"));
    this.cachedNotesManifest = notes;
    this.cachedNotesRev = notesRev;
    this.notesDirty = false;
    return { notes, notesRev };
  }

  private async getNotesRev(): Promise<string> {
    const { notesRev } = await this.getNotesManifest();
    return notesRev;
  }

  /** Full state snapshot (+ tombstones kept by the server). */
  private snapshot(): SyncState {
    const state = readStateFromStores();
    state.tombstones = this.tombstones;
    return state;
  }

  // ── notes (vault .md and .canvas files) ──

  /** Content-hash cache — re-hash only when mtime/size change (manifest sync). */
  private noteHashes = new Map<string, { mtime: number; size: number; hash: string }>();

  private async hashOf(file: TFile): Promise<string> {
    const cached = this.noteHashes.get(file.path);
    if (cached && cached.mtime === file.stat.mtime && cached.size === file.stat.size) return cached.hash;
    const content = await this.plugin.app.vault.cachedRead(file);
    const hash = noteContentHash(content);
    this.noteHashes.set(file.path, { mtime: file.stat.mtime, size: file.stat.size, hash });
    return hash;
  }

  private async listNotes(): Promise<NoteMeta[]> {
    const files = this.plugin.app.vault
      .getFiles()
      .filter((f) => f.extension === "md" || f.extension === "canvas");
    const out: NoteMeta[] = [];
    for (const f of files) {
      out.push({
        path: f.path,
        mtime: f.stat.mtime,
        size: f.stat.size,
        kind: f.extension === "canvas" ? "canvas" : "md",
        hash: await this.hashOf(f),
      });
    }
    return out;
  }

  private async readNote(path: string): Promise<{ path: string; content: string; mtime: number; hash: string } | null> {
    const file = this.plugin.app.vault.getAbstractFileByPath(path) as TFile | null;
    if (!file || !("stat" in file)) return null;
    const content = await this.plugin.app.vault.read(file);
    const hash = noteContentHash(content);
    this.noteHashes.set(path, { mtime: file.stat.mtime, size: file.stat.size, hash });
    return { path, content, mtime: file.stat.mtime, hash };
  }

  private async writeNote(path: string, content: string): Promise<{ path: string; content: string; mtime: number; hash: string }> {
    const vault = this.plugin.app.vault;
    const existing = vault.getAbstractFileByPath(path) as TFile | null;
    if (existing && "stat" in existing) {
      await vault.modify(existing, content);
    } else {
      // create parent folders if missing
      const parts = path.split("/");
      parts.pop();
      let dir = "";
      for (const seg of parts) {
        dir = dir ? `${dir}/${seg}` : seg;
        if (!vault.getAbstractFileByPath(dir)) await vault.createFolder(dir);
      }
      await vault.create(path, content);
    }
    const note = await this.readNote(path);
    return note ?? { path, content, mtime: Date.now(), hash: noteContentHash(content) };
  }

  private async deleteNote(path: string): Promise<boolean> {
    const file = this.plugin.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return false;
    await this.plugin.app.fileManager.trashFile(file);
    return true;
  }

  private tombstones: Tombstone[] = [];
  private baseIndex: Record<string, Record<string, number>> = {};

  /**
   * Persist merge bookkeeping (tombstones + base index) per vault in
   * localStorage — survives plugin restarts so plugin-side deletions are
   * still inferred next round. Not written to the vault: no Syncthing churn.
   */
  private storageKey(): string {
    const base = (this.plugin.app.vault.adapter as { getBasePath?: () => string }).getBasePath?.();
    return `wl-lan-sync:${base ?? "default"}`;
  }

  private loadBookkeeping(): void {
    try {
      const raw = window.localStorage?.getItem(this.storageKey());
      if (!raw) return;
      const parsed = JSON.parse(raw) as {
        tombstones?: Tombstone[];
        baseIndex?: Record<string, Record<string, number>>;
      };
      this.tombstones = parsed.tombstones ?? [];
      this.baseIndex = parsed.baseIndex ?? {};
    } catch {
      /* corrupt or unavailable — start fresh */
    }
  }

  private saveBookkeeping(): void {
    try {
      window.localStorage?.setItem(
        this.storageKey(),
        JSON.stringify({ tombstones: this.tombstones, baseIndex: this.baseIndex }),
      );
    } catch {
      /* best-effort */
    }
  }

  private send(res: ResLike, code: number, body: unknown): void {
    try {
      res.statusCode = code;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(body));
    } catch {
      /* socket gone */
    }
  }

  private readBody(req: ReqLike): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Uint8Array[] = [];
      let size = 0;
      req.on("data", (chunk: Uint8Array) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error("payload too large"));
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        const total = chunks.reduce((n, c) => n + c.length, 0);
        const joined = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          joined.set(c, offset);
          offset += c.length;
        }
        resolve(new TextDecoder("utf-8").decode(joined));
      });
    });
  }
}
