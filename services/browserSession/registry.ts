/**
 * Live interactive browser sessions held by this MCP process (stdio only: the Chrome is on this machine).
 * A session = one server ExecutorSession (project-linked) + the local OpRunner polling it
 * (handlers/localExecutorBridge prepareLocalRun). The server drives page understanding: act/observe are
 * owner-authed routes on the executors API that enqueue commands to the polling executor.
 */
import { randomUUID } from 'node:crypto';
import type { LocalRun } from '../../handlers/localExecutorBridge.js';

export interface SessionRecord {
  id: string;
  serverSessionId: string;
  run: LocalRun;
  startedAt: number;
  lastUsed: number;
  idleTtlMs: number;
  allowedDomains: string[];
  stepsRun: number;
  /** Name of the real Chrome profile this session runs a copy of (opt-in), for the run record. */
  userProfile?: string;
  timer?: NodeJS.Timeout;
  /** Tail of the per-session call queue (see runExclusive). */
  queue?: Promise<unknown>;
}

export const DEFAULT_IDLE_TTL_MS = 10 * 60_000;
export const MAX_SESSIONS = 3;

/**
 * Run `fn` after every earlier call on this session has finished (success or failure). Two act/observe
 * calls issued together on one session used to race: the second navigation aborted the first and results
 * came back attributed to the wrong step. Calls on different sessions stay independent.
 */
export function runExclusive<T>(s: SessionRecord, fn: () => Promise<T>): Promise<T> {
  const run = (s.queue ?? Promise.resolve()).then(fn, fn);
  s.queue = run.catch(() => undefined);
  return run;
}

export class SessionError extends Error {
  constructor(message: string, public readonly code: string) { super(message); }
}

const sessions = new Map<string, SessionRecord>();

/** Called before a session's browser is shut down (explicit close or idle timeout): records the run server-side. Best effort. */
export type CloseHook = (s: SessionRecord) => Promise<unknown>;
let closeHook: CloseHook | undefined;
export function setCloseHook(h: CloseHook | undefined): void { closeHook = h; }

export function listSessions(): SessionRecord[] { return [...sessions.values()]; }

export function getSession(id: string): SessionRecord {
  const s = sessions.get(id);
  if (!s) throw new SessionError(`No open browser session "${id}". It may have idled out (default ${DEFAULT_IDLE_TTL_MS / 60000} min) or been closed; open a new one.`, 'SESSION_NOT_FOUND');
  s.lastUsed = Date.now();
  arm(s);
  return s;
}

function arm(s: SessionRecord): void {
  if (s.timer) clearTimeout(s.timer);
  s.timer = setTimeout(() => { void closeSession(s.id).catch(() => {}); }, s.idleTtlMs);
  s.timer.unref?.();
}

export function addSession(init: { serverSessionId: string; run: LocalRun; idleTtlMs?: number; allowedDomains: string[]; userProfile?: string }): SessionRecord {
  if (sessions.size >= MAX_SESSIONS) {
    throw new SessionError(`At most ${MAX_SESSIONS} browser sessions can be open at once; close one first (browser_session {action:"list"}).`, 'TOO_MANY_SESSIONS');
  }
  const now = Date.now();
  const s: SessionRecord = { id: `bs_${randomUUID().slice(0, 8)}`, serverSessionId: init.serverSessionId, run: init.run, startedAt: now, lastUsed: now, idleTtlMs: init.idleTtlMs ?? DEFAULT_IDLE_TTL_MS, allowedDomains: init.allowedDomains, stepsRun: 0, userProfile: init.userProfile };
  sessions.set(s.id, s);
  arm(s);
  return s;
}

export async function closeSession(id: string): Promise<{ ended: string; commandsRun: number; recorded?: unknown } | null> {
  const s = sessions.get(id);
  if (!s) return null;
  sessions.delete(id);
  if (s.timer) clearTimeout(s.timer);
  let recorded: unknown;
  if (closeHook) {
    // Recording is best effort and never blocks closing, but a failure must be visible, not silent.
    try { recorded = await closeHook(s); } catch (err) { recorded = { error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300) }; }
  }
  const ended = await s.run.end();
  // We initiated this close, so the runner seeing its own abort (or the cloud's follow-up cancel) is a normal
  // end, not a failure; lease_lost / drained keep their reason because those are real problems or server asks.
  const reason = ended.ended === 'aborted' || ended.ended === 'cancelled' ? 'closed' : ended.ended;
  return { ...ended, ended: reason, recorded };
}

export async function closeAllSessions(): Promise<void> {
  await Promise.all([...sessions.keys()].map((id) => closeSession(id).catch(() => null)));
}
