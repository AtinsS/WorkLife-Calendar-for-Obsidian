import type { App, TFile } from "obsidian";
import { TFile as TFileClass } from "obsidian";
import { loadModuleData, saveModuleData } from "../io/vaultStorage";
import type { AiTokenUsage } from "./aiProvider";

export interface ChatToolTraceMsg {
  id?: string;
  name: string;
  args: Record<string, unknown>;
  output: string;
}

export interface ChatNoteEditMeta {
  path: string;
  action: "created" | "edited" | "appended";
  added: number;
  removed: number;
  warnings?: string[];
  undone?: boolean;
}

export interface ChatPlanStepToolMeta {
  name: string;
  target?: string;
  summary?: string;
}

export interface ChatPlanStepMeta {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "done" | "skipped";
  /** What this step is doing / will do. */
  action?: string;
  /** Concrete factual outcome once completed. */
  result?: string;
  /** Legacy detail field kept for older stored chats. */
  detail?: string;
  /** Tool calls executed while this step was active (persisted so completed chats keep full step trace). */
  tools?: ChatPlanStepToolMeta[];
}

export interface ChatMsg {
  role: "user" | "assistant";
  text: string;
  /** Reasoning trace kept with the answer (when thinking was on). */
  thinking?: string;
  /** Raw reasoning_content preserved for OpenAI-compatible reasoning models. */
  reasoning_content?: string;
  /** Chat tools executed while composing this answer (function-calling). */
  tools?: string[];
  /** One short result line per executed tool (same order as `tools`). */
  toolResults?: string[];
  /** Tool calls + outputs from this turn so follow-up messages retain context. */
  toolTrace?: ChatToolTraceMsg[];
  /** Model-authored step plan shown as expandable step chips. */
  planSteps?: ChatPlanStepMeta[];
  /** Structured summary of note writes performed in this answer (for clickable chips & diff stats). */
  noteEdits?: ChatNoteEditMeta[];
  /** Tokens spent on this answer (as reported by the backend). */
  usage?: AiTokenUsage;
}

/**
 * Restorable chat state. Paths only — a note that was renamed or deleted
 * since the snapshot simply drops out on restore.
 */
export interface AiChatSnapshot {
  files: string[];
  pinnedPaths: string[];
  contextLabel: string;
  messages: ChatMsg[];
}

/** One named conversation in the multi-session store. */
export interface AiChatSession extends AiChatSnapshot {
  id: string;
  title: string;
  updatedAt: number;
}

export interface AiChatStore {
  version: 2;
  activeId: string | null;
  sessions: AiChatSession[];
}

const SNAPSHOT_VERSION = 1;
const STORE_VERSION = 2;
/** Keeps calendar-data/aiChat.json from growing without bound in long chats. */
const MAX_PERSISTED_MESSAGES = 200;
/** Cap on stored conversations — oldest empty chats get dropped first. */
const MAX_SESSIONS = 30;

function newSessionId(): string {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** First user line (or context label) becomes the picker label. */
export function sessionTitleFrom(
  messages: ChatMsg[],
  contextLabel: string,
  fallback = "Chat",
): string {
  const firstUser = messages.find((m) => m.role === "user" && m.text.trim());
  const raw = (firstUser?.text || contextLabel || fallback).trim().replace(/\s+/g, " ");
  return raw.length > 48 ? `${raw.slice(0, 47)}…` : raw || fallback;
}

export function createAiChatSession(
  init: Partial<AiChatSession> & Pick<AiChatSession, "files" | "pinnedPaths" | "contextLabel">,
): AiChatSession {
  const messages = init.messages ?? [];
  return {
    id: init.id ?? newSessionId(),
    title: init.title || sessionTitleFrom(messages, init.contextLabel),
    updatedAt: init.updatedAt ?? Date.now(),
    files: init.files,
    pinnedPaths: init.pinnedPaths,
    contextLabel: init.contextLabel,
    messages,
  };
}

function emptyStore(): AiChatStore {
  return { version: STORE_VERSION, activeId: null, sessions: [] };
}

// ─── v1 single-snapshot shape (migration source + tests) ─────────────────────

export function parseSnapshot(data: Record<string, unknown>): AiChatSnapshot | null {
  const files = asStringArray(data.files);
  const pinnedPaths = asStringArray(data.pinnedPaths);
  const messages = asMessages(data.messages);
  if (files.length === 0 && pinnedPaths.length === 0 && messages.length === 0) return null;
  return {
    files,
    pinnedPaths,
    contextLabel: typeof data.contextLabel === "string" ? data.contextLabel : "",
    messages,
  };
}

/** Re-open snapshot note paths against the vault; missing ones are dropped. */
export function resolveSnapshotFiles(
  app: App,
  snap: AiChatSnapshot,
): { files: TFile[]; pinnedPaths: Set<string> } {
  const files: TFile[] = [];
  const pinnedPaths = new Set<string>();
  for (const path of snap.files) {
    const found = app.vault.getAbstractFileByPath(path);
    if (!(found instanceof TFileClass)) continue;
    files.push(found);
    if (snap.pinnedPaths.includes(path)) pinnedPaths.add(path);
  }
  return { files, pinnedPaths };
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function asToolTrace(v: unknown): ChatToolTraceMsg[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: ChatToolTraceMsg[] = [];
  for (const item of v) {
    if (!item || typeof item !== "object") continue;
    const t = item as { id?: unknown; name?: unknown; args?: unknown; output?: unknown };
    if (typeof t.name !== "string" || !t.name.trim()) continue;
    const args =
      t.args && typeof t.args === "object" && !Array.isArray(t.args)
        ? (t.args as Record<string, unknown>)
        : {};
    out.push({
      ...(typeof t.id === "string" && t.id.trim() ? { id: t.id.trim() } : {}),
      name: t.name.trim(),
      args,
      output: typeof t.output === "string" ? t.output.slice(0, 2500) : "",
    });
    if (out.length >= 20) break;
  }
  return out.length > 0 ? out : undefined;
}

function asNoteEdits(v: unknown): ChatNoteEditMeta[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: ChatNoteEditMeta[] = [];
  for (const item of v) {
    if (!item || typeof item !== "object") continue;
    const e = item as {
      path?: unknown;
      action?: unknown;
      added?: unknown;
      removed?: unknown;
      warnings?: unknown;
      undone?: unknown;
    };
    if (typeof e.path !== "string" || !e.path.trim()) continue;
    const action =
      e.action === "created" || e.action === "appended" ? e.action : "edited";
    const warnings = Array.isArray(e.warnings)
      ? e.warnings.filter((w): w is string => typeof w === "string" && !!w.trim()).slice(0, 6)
      : [];
    out.push({
      path: e.path.trim(),
      action,
      added: typeof e.added === "number" && Number.isFinite(e.added) ? Math.max(0, e.added) : 0,
      removed:
        typeof e.removed === "number" && Number.isFinite(e.removed) ? Math.max(0, e.removed) : 0,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(e.undone === true ? { undone: true } : {}),
    });
    if (out.length >= 20) break;
  }
  return out.length > 0 ? out : undefined;
}

function asPlanSteps(v: unknown): ChatPlanStepMeta[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: ChatPlanStepMeta[] = [];
  for (let i = 0; i < v.length && out.length < 8; i++) {
    const item = v[i];
    if (!item || typeof item !== "object") continue;
    const s = item as {
      id?: unknown;
      title?: unknown;
      status?: unknown;
      action?: unknown;
      result?: unknown;
      detail?: unknown;
      tools?: unknown;
    };
    const title = typeof s.title === "string" ? s.title.replace(/\s+/g, " ").trim().slice(0, 80) : "";
    if (!title) continue;
    const rawStatus = typeof s.status === "string" ? s.status.trim().toLowerCase() : "";
    const status: ChatPlanStepMeta["status"] =
      rawStatus === "in_progress" || rawStatus === "done" || rawStatus === "skipped"
        ? rawStatus
        : "pending";
    const id = typeof s.id === "string" && s.id.trim() ? s.id.trim().slice(0, 24) : `s${out.length + 1}`;
    const detail =
      typeof s.detail === "string" && s.detail.trim()
        ? s.detail.replace(/\s+/g, " ").trim().slice(0, 240)
        : undefined;
    const action =
      typeof s.action === "string" && s.action.trim()
        ? s.action.replace(/\s+/g, " ").trim().slice(0, 240)
        : undefined;
    const result =
      typeof s.result === "string" && s.result.trim()
        ? s.result.replace(/\s+/g, " ").trim().slice(0, 260)
        : undefined;
    const tools: ChatPlanStepToolMeta[] = [];
    if (Array.isArray(s.tools)) {
      for (const t of s.tools) {
        if (!t || typeof t !== "object") continue;
        const tr = t as { name?: unknown; target?: unknown; summary?: unknown };
        if (typeof tr.name !== "string" || !tr.name.trim()) continue;
        tools.push({
          name: tr.name.trim().slice(0, 48),
          ...(typeof tr.target === "string" && tr.target.trim()
            ? { target: tr.target.trim().slice(0, 80) }
            : {}),
          ...(typeof tr.summary === "string" && tr.summary.trim()
            ? { summary: tr.summary.trim().slice(0, 120) }
            : {}),
        });
        if (tools.length >= 8) break;
      }
    }
    out.push({
      id,
      title,
      status,
      ...(action ? { action } : {}),
      ...(result ? { result } : {}),
      ...(detail && detail !== action ? { detail } : {}),
      ...(tools.length > 0 ? { tools } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function asMessages(v: unknown): ChatMsg[] {
  if (!Array.isArray(v)) return [];
  const out: ChatMsg[] = [];
  for (const item of v) {
    if (!item || typeof item !== "object") continue;
    const m = item as {
      role?: unknown;
      text?: unknown;
      thinking?: unknown;
      reasoning_content?: unknown;
      tools?: unknown;
      toolResults?: unknown;
      toolTrace?: unknown;
      planSteps?: unknown;
      noteEdits?: unknown;
      usage?: unknown;
    };
    if (m.role !== "user" && m.role !== "assistant") continue;
    if (typeof m.text !== "string" || !m.text.trim()) continue;
    const tools = Array.isArray(m.tools)
      ? m.tools.filter((x): x is string => typeof x === "string" && !!x.trim())
      : [];
    const toolResults = Array.isArray(m.toolResults)
      ? m.toolResults.filter((x): x is string => typeof x === "string" && !!x.trim())
      : [];
    const toolTrace = asToolTrace(m.toolTrace);
    const planSteps = asPlanSteps(m.planSteps);
    const noteEdits = asNoteEdits(m.noteEdits);
    const reasoningContent =
      typeof m.reasoning_content === "string" && m.reasoning_content.trim()
        ? m.reasoning_content
        : undefined;
    out.push({
      role: m.role,
      text: m.text,
      thinking: typeof m.thinking === "string" && m.thinking.trim() ? m.thinking : undefined,
      ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
      tools: tools.length > 0 ? tools : undefined,
      toolResults: toolResults.length > 0 ? toolResults : undefined,
      ...(toolTrace ? { toolTrace } : {}),
      ...(planSteps ? { planSteps } : {}),
      ...(noteEdits ? { noteEdits } : {}),
      usage: asUsage(m.usage),
    });
  }
  return out;
}

function asUsage(v: unknown): AiTokenUsage | undefined {
  if (!v || typeof v !== "object") return undefined;
  const u = v as { promptTokens?: unknown; completionTokens?: unknown; totalTokens?: unknown };
  const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : 0);
  const usage: AiTokenUsage = {
    promptTokens: num(u.promptTokens),
    completionTokens: num(u.completionTokens),
    totalTokens: num(u.totalTokens),
  };
  return usage.totalTokens > 0 || usage.promptTokens > 0 || usage.completionTokens > 0
    ? usage
    : undefined;
}

function serializeMessages(messages: ChatMsg[]): ChatMsg[] {
  return messages.slice(-MAX_PERSISTED_MESSAGES).map((m) => ({
    role: m.role,
    text: m.text,
    ...(m.thinking ? { thinking: m.thinking } : {}),
    ...(m.reasoning_content ? { reasoning_content: m.reasoning_content } : {}),
    ...(m.tools?.length ? { tools: m.tools } : {}),
    ...(m.toolResults?.length ? { toolResults: m.toolResults } : {}),
    ...(m.toolTrace?.length ? { toolTrace: m.toolTrace } : {}),
    ...(m.planSteps?.length ? { planSteps: m.planSteps } : {}),
    ...(m.noteEdits?.length ? { noteEdits: m.noteEdits } : {}),
    ...(m.usage ? { usage: m.usage } : {}),
  }));
}

function pruneSessions(sessions: AiChatSession[]): AiChatSession[] {
  const sorted = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
  const kept = sorted.slice(0, MAX_SESSIONS);
  // Never drop the only session with content just to satisfy the cap.
  if (kept.length < sorted.length) {
    const hasContent = kept.some((s) => s.messages.length > 0);
    if (!hasContent && sorted[kept.length]) kept.push(sorted[kept.length]);
  }
  return kept;
}

function parseSession(raw: unknown): AiChatSession | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  const snap = parseSnapshot(s);
  if (!snap) return null;
  return {
    id: typeof s.id === "string" && s.id ? s.id : newSessionId(),
    title: typeof s.title === "string" && s.title.trim() ? s.title : sessionTitleFrom(snap.messages, snap.contextLabel),
    updatedAt: typeof s.updatedAt === "number" && Number.isFinite(s.updatedAt) ? s.updatedAt : Date.now(),
    ...snap,
  };
}

/** v1 single snapshot → one-session store; v2 store passes through. */
export function parseStore(data: Record<string, unknown>): AiChatStore {
  if (Array.isArray(data.sessions)) {
    const sessions = data.sessions
      .map(parseSession)
      .filter((s): s is AiChatSession => s !== null);
    const activeId =
      typeof data.activeId === "string" && sessions.some((s) => s.id === data.activeId)
        ? data.activeId
        : sessions[0]?.id ?? null;
    return { version: STORE_VERSION, activeId, sessions: pruneSessions(sessions) };
  }
  // v1 fallback — a single anonymous snapshot at the file root
  const legacy = parseSnapshot(data);
  if (!legacy) return emptyStore();
  const session = createAiChatSession({ ...legacy, updatedAt: Date.now() });
  return { version: STORE_VERSION, activeId: session.id, sessions: [session] };
}

export async function loadAiChatStore(app: App): Promise<AiChatStore> {
  const data = await loadModuleData(app, "aiChat");
  return parseStore(data);
}

export async function saveAiChatStore(app: App, store: AiChatStore): Promise<void> {
  const sessions = pruneSessions(store.sessions).map((s) => ({
    id: s.id,
    title: s.title,
    updatedAt: s.updatedAt,
    files: s.files,
    pinnedPaths: [...s.pinnedPaths],
    contextLabel: s.contextLabel,
    messages: serializeMessages(s.messages),
  }));
  const activeId =
    store.activeId && sessions.some((s) => s.id === store.activeId)
      ? store.activeId
      : sessions[0]?.id ?? null;
  await saveModuleData(app, "aiChat", {
    version: STORE_VERSION,
    activeId,
    sessions,
  });
}

/** Upsert one session (refreshes `updatedAt` and derived title) and persist. */
export async function saveAiChatSession(
  app: App,
  store: AiChatStore,
  session: AiChatSession,
): Promise<AiChatStore> {
  const next: AiChatSession = {
    ...session,
    title: sessionTitleFrom(session.messages, session.contextLabel, session.title),
    updatedAt: Date.now(),
    messages: session.messages.slice(-MAX_PERSISTED_MESSAGES),
  };
  const sessions = pruneSessions([
    next,
    ...store.sessions.filter((s) => s.id !== next.id),
  ]);
  const nextStore: AiChatStore = {
    version: STORE_VERSION,
    activeId: next.id,
    sessions,
  };
  await saveAiChatStore(app, nextStore);
  return nextStore;
}

export async function deleteAiChatSession(
  app: App,
  store: AiChatStore,
  id: string,
): Promise<AiChatStore> {
  const sessions = store.sessions.filter((s) => s.id !== id);
  const activeId = store.activeId === id ? sessions[0]?.id ?? null : store.activeId;
  const nextStore: AiChatStore = { version: STORE_VERSION, activeId, sessions };
  await saveAiChatStore(app, nextStore);
  return nextStore;
}

// ─── Legacy single-snapshot API (used by older tests and call sites) ─────────

export async function loadAiChatSnapshot(app: App): Promise<AiChatSnapshot | null> {
  const store = await loadAiChatStore(app);
  const active =
    store.sessions.find((s) => s.id === store.activeId) ?? store.sessions[0] ?? null;
  if (!active) return null;
  return {
    files: active.files,
    pinnedPaths: active.pinnedPaths,
    contextLabel: active.contextLabel,
    messages: active.messages,
  };
}

export async function saveAiChatSnapshot(app: App, snap: AiChatSnapshot): Promise<void> {
  const store = await loadAiChatStore(app);
  const existing =
    store.sessions.find((s) => s.id === store.activeId) ?? store.sessions[0] ?? null;
  const session = createAiChatSession({
    id: existing?.id,
    title: existing?.title,
    ...snap,
  });
  await saveAiChatSession(app, store, session);
}

export { SNAPSHOT_VERSION };
