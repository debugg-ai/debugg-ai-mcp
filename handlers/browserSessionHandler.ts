/**
 * browser_session: step through a local Chrome like Playwright, with the DebuggAI servers doing the
 * page understanding. open starts a server ExecutorSession and the local executor that serves it;
 * act enqueues steps and returns a minimal delta; observe returns the server-computed view of the page.
 */
import { BrowserSessionInput, ToolContext, ToolResponse } from '../types/index.js';
import { config } from '../config/index.js';
import { DebuggAIServerClient } from '../services/index.js';
import { prepareLocalRun } from './localExecutorBridge.js';
import { buildDevRunContext } from '../utils/devRunContext.js';
import { resolveSessionProject } from '../services/browserSession/project.js';
import { addSession, closeSession, setCloseHook, getSession, listSessions, runExclusive, SessionError } from '../services/browserSession/registry.js';
import { StepError, toServerSteps, type Step } from '../services/browserSession/steps.js';
import { resolveCredentialRef } from '../utils/credentialRef.js';
import { detectRepoName } from '../utils/gitContext.js';
import { localBrowserEnabled, LocalBrowserError, LOCAL_UNAVAILABLE_MESSAGE } from '../services/localBrowser.js';

const json = (v: unknown, isError = false): ToolResponse => ({ content: [{ type: 'text', text: JSON.stringify(v, null, 2) }], ...(isError ? { isError: true } : {}) });
const fail = (code: string, message: string, extra: Record<string, unknown> = {}): ToolResponse => json({ error: code, message, ...extra }, true);

let clientP: Promise<DebuggAIServerClient> | undefined;
async function getClient(): Promise<DebuggAIServerClient> {
  clientP ??= (async () => { const c = new DebuggAIServerClient(config.api.key); await c.init(); return c; })();
  return clientP;
}

setCloseHook(async (s) => {
  const client = await getClient();
  const dev = await buildDevRunContext({ targetUrl: s.allowedDomains[0] ? `http://${s.allowedDomains[0]}` : undefined, userProfile: s.userProfile });
  const { origin: _origin, targetKind, ...rest } = dev;
  return client.tx!.post(`api/v1/executors/sessions/${s.serverSessionId}/close`, { devRun: { ...rest, targetKind } });
});

export async function browserSessionHandler(input: BrowserSessionInput, _ctx: ToolContext): Promise<ToolResponse> {
  try {
    switch (input.action) {
      case 'open': return await open(input);
      case 'act': return await act(input);
      case 'observe': return await observe(input);
      case 'close': return await close(input.sessionId);
      case 'list':
        return json({ sessions: listSessions().map((s) => ({ sessionId: s.id, openForMs: Date.now() - s.startedAt, idleMs: Date.now() - s.lastUsed, stepsRun: s.stepsRun, allowedDomains: s.allowedDomains })) });
    }
  } catch (err) {
    if (err instanceof SessionError) return fail(err.code, err.message);
    if (err instanceof StepError) return fail('INVALID_STEP', err.message);
    if (err instanceof LocalBrowserError) return fail(err.code, err.message);
    const status = (err as { response?: { status?: number } })?.response?.status;
    if (status === 404) return fail('SERVER_UNSUPPORTED', 'The DebuggAI backend does not offer interactive browser sessions yet (executor act/perceive routes not enabled).');
    return fail('SESSION_ERROR', err instanceof Error ? err.message : String(err));
  }
}

async function open(input: Extract<BrowserSessionInput, { action: 'open' }>): Promise<ToolResponse> {
  if (!localBrowserEnabled()) throw new LocalBrowserError(LOCAL_UNAVAILABLE_MESSAGE, 'LOCAL_BROWSER_DISABLED');
  const client = await getClient();
  const secrets: Record<string, string> = {};
  if (input.credentialRef) secrets.password = await resolveCredentialRef(input.credentialRef);
  const startUrl = input.url ?? 'about:blank';
  let host: string | undefined;
  try { host = input.url ? new URL(input.url).hostname : undefined; } catch { /* ignore */ }
  if (input.userChrome && !(input.allowedDomains && input.allowedDomains.length > 0)) {
    throw new LocalBrowserError('userChrome runs use your real cookies, so allowedDomains is required: name the sites this session may visit.', 'PROFILE_ALLOWLIST_REQUIRED');
  }
  const allowed = [...new Set([...(input.allowedDomains ?? []), ...(host ? [host] : [])])];
  const projectId = await resolveSessionProject(input, (r) => client.findProjectByRepoName(r), detectRepoName);
  const abort = new AbortController();
  const run = await prepareLocalRun({
    client, startUrl, secrets, signal: abort.signal, projectId,
    input: { description: 'interactive session', url: startUrl, headless: input.headless, viewport: input.viewport, useProfile: input.useProfile, userChrome: input.userChrome, allowedDomains: allowed, environmentId: input.environmentId } as never,
  });
  run.begin();
  const rec = addSession({ serverSessionId: run.sessionId, run, idleTtlMs: input.idleTimeoutMs, allowedDomains: allowed, userProfile: input.userChrome });
  await waitUntilAttached(rec.serverSessionId);
  let first: unknown;
  if (input.url) first = await postAct(rec.serverSessionId, [{ action: 'navigate', url: input.url }], 15_000);
  return json({ sessionId: rec.id, projectId: projectId ?? null, allowedDomains: allowed, idleTimeoutMs: rec.idleTtlMs, ...(first ? { first } : {}), next: 'Use act {sessionId, steps} to drive, observe {sessionId} to see the page, close {sessionId} when done.' });
}

/** The executor attaches asynchronously after begin(); steps queued before that are refused ("session is pending"). */
async function waitUntilAttached(serverSessionId: string, timeoutMs = 15_000): Promise<void> {
  const client = await getClient();
  const end = Date.now() + timeoutMs;
  for (;;) {
    const d = await client.tx!.get<{ state?: string }>(`api/v1/executors/sessions/${serverSessionId}`);
    if (d?.state === 'attached' || d?.state === 'active') return;
    if (d?.state && !['pending'].includes(d.state)) throw new SessionError(`The browser session ended before it attached (${d.state}).`, 'SESSION_NOT_ATTACHED');
    if (Date.now() > end) throw new SessionError('The local browser did not attach to the session in time.', 'SESSION_NOT_ATTACHED');
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function postAct(serverSessionId: string, steps: Step[], waitMs?: number): Promise<unknown> {
  const client = await getClient();
  return client.tx!.post(`api/v1/executors/sessions/${serverSessionId}/act`, { steps: toServerSteps(steps), ...(waitMs ? { waitMs } : {}) });
}

async function act(input: Extract<BrowserSessionInput, { action: 'act' }>): Promise<ToolResponse> {
  const s = getSession(input.sessionId);
  return runExclusive(s, async () => {
    const res = await postAct(s.serverSessionId, input.steps as Step[], input.waitMs);
    s.stepsRun += input.steps.length;
    return json(res);
  });
}

async function observe(input: Extract<BrowserSessionInput, { action: 'observe' }>): Promise<ToolResponse> {
  const s = getSession(input.sessionId);
  return runExclusive(s, () => observeNow(s, input));
}

async function observeNow(s: ReturnType<typeof getSession>, input: Extract<BrowserSessionInput, { action: 'observe' }>): Promise<ToolResponse> {
  const content: ToolResponse['content'] = [];
  if (input.fast) {
    content.push({ type: 'text', text: JSON.stringify({ view: 'local', facts: await s.run.finalFacts() }, null, 2) });
  } else {
    const client = await getClient();
    const view = await client.tx!.post(`api/v1/executors/sessions/${s.serverSessionId}/perceive`, {});
    content.push({ type: 'text', text: JSON.stringify({ view: 'server', ...(view as object) }, null, 2) });
  }
  if (input.screenshot) {
    const shot = await s.run.finalScreenshot(!!input.fullPage);
    if (shot) content.push({ type: 'image', data: shot.base64, mimeType: 'image/png' });
  }
  return { content };
}

async function close(sessionId: string): Promise<ToolResponse> {
  const r = await closeSession(sessionId);
  if (!r) throw new SessionError(`No open browser session "${sessionId}".`, 'SESSION_NOT_FOUND');
  return json({ closed: sessionId, ended: r.ended, commandsRun: r.commandsRun, ...(r.recorded ? { recorded: r.recorded } : {}) });
}
