/**
 * check_app_in_browser with browser:'local' (epic m7un). The cloud workflow runs as
 * usual but its page calls are served by the Chrome on THIS machine through the
 * Executor API v1 (sentinal docs/local-executor-api-design.md). This module owns the
 * MCP side: create the session, hold Chrome, attach + serve commands while the
 * workflow executes, tear down. The handler only calls prepare / begin / end.
 */
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import fs from 'node:fs';
import path from 'node:path';
import { localBrowserEnabled, LocalBrowserError, LOCAL_UNAVAILABLE_MESSAGE, hasLocalBrowser, resolveAllowedDomains, debuggHome, ensurePrivateDir } from '../services/localBrowser.js';
import { OpRunner } from '../services/localExecutor/opRunner.js';
import { runExecutorSession, type SessionEnd } from '../services/localExecutor/session.js';
import { HttpExecutorTransport } from '../services/localExecutor/httpTransport.js';
import { generateSessionKeys, type SealedEnvelope } from '../services/localExecutor/credentialBox.js';
import type { SessionLimits } from '../services/localExecutor/ops.js';
import type { TestPageChangesInput } from '../types/index.js';
import type { DebuggAIServerClient } from '../services/index.js';

export interface LocalRun {
  sessionId: string;
  /** Call once the workflow execution has been queued; starts serving commands. */
  begin(): void;
  /** Stop serving, close Chrome. Safe to call without begin(). */
  end(): Promise<{ ended: SessionEnd | 'not_started'; commandsRun: number }>;
  /** The page the run ended on, screenshotted locally and saved (mode 0600) under ~/.debugg-ai/captures. Null when there is none. Call before end(). */
  finalScreenshot(fullPage?: boolean): Promise<{ path: string; base64: string } | null>;
  /** Page facts measured by the MCP (size, overflow, visible text). Call before end(). */
  finalFacts(): ReturnType<OpRunner['finalFacts']>;
  /** Stop the browser and return the run's video (.webm, copied under ~/.debugg-ai/captures, mode 0600). Null when recording was off or produced nothing. Call after the final screenshot and facts. */
  finishRecording(): Promise<{ path: string; format: 'webm'; bytes: number; pages: number } | null>;
}

/**
 * Passwords never go to the cloud for a local run: the workflow gets `{{cred:<label>}}`
 * and the real value stays here. Environment-stored credentials (credentialId/role)
 * live in the cloud and are not handled by this path yet.
 */
export function localizeCredentials(input: TestPageChangesInput): { input: TestPageChangesInput; secrets: Record<string, string> } {
  const secrets: Record<string, string> = {};
  const ph = (label: string, password: string) => { secrets[label] = password; return `{{cred:${label}}}`; };
  const out: TestPageChangesInput = { ...input };
  if (input.username && input.password) out.password = ph(input.username, input.password);
  if (input.loginCredentials) {
    out.loginCredentials = input.loginCredentials.map((c) => ({ ...c, password: ph(c.label ?? c.username, c.password ?? '') }));
  }
  if (input.auth?.password && input.auth.username) {
    out.auth = { ...input.auth, password: ph(input.auth.username, input.auth.password) };
  }
  return { input: out, secrets };
}

/**
 * Local runs are a paid feature. The backend answers a plan that does not include them with
 * HTTP 402 (or a 403 whose code names the plan/entitlement) and a structured body; show its
 * message, upgrade link and docs link as they are and never retry. Returns undefined for any
 * other error.
 */
export function planRequiredFromError(err: unknown, mode: 'local' | 'remote' = 'local'): LocalBrowserError | undefined {
  const e = err as { statusCode?: number; response?: { status?: number; data?: unknown }; responseData?: unknown } | undefined;
  const status = e?.statusCode ?? e?.response?.status;
  const raw = (e?.responseData ?? e?.response?.data) as Record<string, unknown> | undefined;
  const body = (raw && typeof raw.error === 'object' && raw.error ? raw.error : raw) as Record<string, unknown> | undefined;
  const pick = (...keys: string[]) => { for (const k of keys) { const v = body?.[k]; if (typeof v === 'string' && v) return v; } return undefined; };
  const code = pick('code', 'error_code', 'errorCode');
  const planish = !!code && /plan|entitle|upgrade|subscription|not_included/i.test(code);
  if (status !== 402 && !(status === 403 && planish)) return undefined;
  const feature = pick('feature');
  const message = pick('error', 'message', 'detail') ?? (mode === 'remote' ? 'Cloud browsers are not included in your plan.' : 'This run is not included in your plan.');
  const upgradeUrl = pick('upgrade_url', 'upgradeUrl');
  const docsUrl = pick('docs_url', 'docsUrl');
  const required = body?.required_plans ?? body?.requiredPlans;
  // The server's message is the only source of what a plan includes: add no offer of our own, never fall back silently.
  const text = [message, upgradeUrl ? `Upgrade: ${upgradeUrl}` : undefined, docsUrl ? `Docs: ${docsUrl}` : undefined].filter(Boolean).join(' ');
  return new LocalBrowserError(text, 'PLAN_REQUIRED', { upgradeUrl, docsUrl, ...(feature ? { feature } : {}), ...(required ? { requiredPlans: required } : {}) });
}

/**
 * Which browser runs this call. An explicit `browser` always wins. Unset: a browser on this machine when
 * it can run one, the server is not the hosted one, or the call asks for something only local can do
 * (useProfile); otherwise the cloud browser. A large browser only exists in the cloud, so unset +
 * browserSize 'large' is the cloud browser unless a local profile was asked for.
 */
export function chooseBrowser(input: Pick<TestPageChangesInput, 'browser' | 'useProfile' | 'browserSize'> & { userChrome?: string }, env?: { chrome?: boolean; hosted?: boolean }): { mode: 'local' | 'remote'; auto: boolean } {
  if (input.browser === 'local') return { mode: 'local', auto: false };
  if (input.browser === 'remote') return { mode: 'remote', auto: false };
  if (input.useProfile || input.userChrome) return { mode: 'local', auto: false }; // a profile only exists on this machine
  if (input.browserSize === 'large') return { mode: 'remote', auto: false };
  const hosted = env?.hosted ?? !localBrowserEnabled();
  const chrome = env?.chrome ?? hasLocalBrowser();
  return hosted || !chrome ? { mode: 'remote', auto: false } : { mode: 'local', auto: true };
}

export function localAllowedDomains(input: TestPageChangesInput, startUrl: string, credentialHosts: string[] = []): string[] {
  const startHost = (() => { try { return new URL(startUrl).hostname; } catch { return ''; } })();
  const extra = (input.extraOrigins ?? []).map((o) => { try { return new URL(/^\d+$/.test(o) ? `http://localhost:${o}` : o).hostname; } catch { return ''; } });
  if (input.useProfile || input.userChrome) return resolveAllowedDomains(input.allowedDomains); // a real-cookie session may only visit what was named
  return [...new Set([startHost, ...(input.allowedDomains ?? []), ...extra, ...credentialHosts].filter(Boolean))];
}

/**
 * Hosts the environment authorizes for signing in (e.g. auth.startsimpli.com for apps whose login
 * lives on a shared auth host). A local run must be allowed to follow the redirect there or the
 * sign-in dies as domain_blocked. Best effort: any lookup failure returns [] and the run proceeds
 * with the usual allowlist. Reads the named environment, else the project's environments whose URL
 * is on the start host.
 */
export async function environmentCredentialHosts(
  client: DebuggAIServerClient,
  projectUuid: string | undefined,
  input: TestPageChangesInput,
  startUrl: string,
): Promise<string[]> {
  try {
    const named = input.environmentId || input.auth?.environmentId;
    if (named) return await client.getEnvironmentCredentialHosts(named);
    if (!projectUuid) return [];
    const startHost = new URL(startUrl).hostname;
    const { environments } = await client.listEnvironmentsPaginated(projectUuid, { page: 1, pageSize: 50 });
    const hosts = environments
      .filter((e) => { try { return new URL(e.url).hostname === startHost; } catch { return false; } })
      .flatMap((e) => e.authorizedCredentialHosts ?? []);
    return [...new Set(hosts)];
  } catch (err) {
    logger.warn(`could not read environment credential hosts: ${err instanceof Error ? err.message : err}`);
    return [];
  }
}

interface CreateSessionResponse {
  sessionId: string;
  secret: string;
  /** Effective settings the server actually applied (request keys it does not allow overriding are ignored). */
  captureMode?: 'cloud' | 'local_only';
  headless?: boolean;
  limits?: Partial<{ heartbeatS: number; leaseS: number; maxInlineBytes: number; maxBatch: number; maxInflight: number }>;
  /** Stored environment credentials, password sealed to our session public key. */
  credentials?: Array<{ label: string; username?: string; sealed: SealedEnvelope }>;
  /** The allowlist the server applies to this session (it may add the environment's sign-in hosts). */
  allowedDomains?: string[];
}

/**
 * Fold the server's session allowlist into the local guard's array, in place, so the browser
 * guard and the server check can never disagree. Profile sessions keep only their explicit list.
 */
export function mergeServerAllowedDomains(allowed: string[], serverList: unknown, useProfile: boolean): void {
  if (useProfile || !Array.isArray(serverList)) return;
  for (const d of serverList) {
    if (typeof d === 'string' && d.trim() && !allowed.includes(d)) allowed.push(d);
  }
}

function ensureCaptures(): string {
  const dir = path.join(debuggHome(), 'captures');
  ensurePrivateDir(dir);
  return dir;
}

export async function prepareLocalRun(args: {
  client: DebuggAIServerClient;
  input: TestPageChangesInput;
  startUrl: string;
  secrets: Record<string, string>;
  signal: AbortSignal;
  projectId?: string;
}): Promise<LocalRun> {
  const { client, input, startUrl, secrets, signal } = args;
  if (!localBrowserEnabled()) {
    throw new LocalBrowserError(LOCAL_UNAVAILABLE_MESSAGE, 'LOCAL_BROWSER_DISABLED');
  }
  const credentialHosts = await environmentCredentialHosts(client, args.projectId, input, startUrl);
  const allowed = localAllowedDomains(input, startUrl, credentialHosts);
  logger.info(`local run allowlist: ${allowed.join(', ') || '(empty)'}${credentialHosts.length ? ` (environment sign-in hosts: ${credentialHosts.join(', ')})` : ''}`);
  if (allowed.length === 0) {
    throw new LocalBrowserError('A profile session needs an allowlist of domains it may visit: pass allowedDomains or have the server owner set DEBUGGAI_PROFILE_ALLOWED_DOMAINS.', 'PROFILE_ALLOWLIST_REQUIRED');
  }
  const headless = input.headless !== false;
  const screenshotsMode = process.env.DEBUGGAI_LOCAL_SCREENSHOTS === 'local_only' ? 'local_only' : 'cloud';

  // Chrome starts while the session is being created and the workflow queued.
  // Mutable on purpose: stored credentials are decrypted into it once the session exists.
  const liveSecrets: Record<string, string> = { ...secrets };
  const keys = generateSessionKeys();
  const recordDir = input.recordVideo === false ? undefined : fs.mkdtempSync(path.join(ensureCaptures(), 'rec-'));
  const runnerP = OpRunner.open({ recordVideoDir: recordDir, allowedDomains: allowed, headless, useProfile: !!input.useProfile, userChrome: input.userChrome, secrets: liveSecrets, screenshots: screenshotsMode, signal, viewport: input.viewport });
  runnerP.catch(() => {});
  let created: CreateSessionResponse;
  try {
    created = await client.tx!.post<CreateSessionResponse>('api/v1/executors/sessions', {
      executor: 'local',
      allowedDomains: allowed,
      headless,
      viewport: { w: 1280, h: 800 },
      capture: { screenshots: screenshotsMode },
      // Public half only. The private key never leaves this process.
      executorPublicKey: keys.publicKey,
      ...(args.projectId ? { projectId: args.projectId } : {}),
      ...(input.environmentId ? { environmentId: input.environmentId } : {}),
      ...(input.credentialId ? { credentialId: input.credentialId } : {}),
      ...(input.credentialRole ? { credentialRole: input.credentialRole } : {}),
    });
  } catch (err) {
    (await runnerP.catch(() => null))?.close();
    const planErr = planRequiredFromError(err);
    if (planErr) throw planErr;
    const status = (err as { response?: { status?: number }; statusCode?: number })?.response?.status ?? (err as { statusCode?: number })?.statusCode;
    if (status === 404) {
      throw new LocalBrowserError('The DebuggAI backend does not offer local browser execution yet (executor API not enabled for this account).', 'LOCAL_EXECUTOR_UNAVAILABLE');
    }
    throw err;
  }
  const runner = await runnerP;
  mergeServerAllowedDomains(allowed, created.allowedDomains, !!input.useProfile || !!input.userChrome);
  if (created.captureMode === 'cloud' || created.captureMode === 'local_only') runner.setCaptureMode(created.captureMode);
  if (typeof created.headless === 'boolean' && created.headless !== (headless !== false)) {
    logger.warn(`Server runs this session with headless=${created.headless}; the local browser was already launched with headless=${headless !== false}.`);
  }
  for (const c of created.credentials ?? []) {
    try {
      const pw = keys.open(c.sealed, created.sessionId);
      liveSecrets[c.label] = pw;
      // The backend names the placeholder after the label OR the username depending on the resolution path; accept both.
      if (c.username && !(c.username in liveSecrets)) liveSecrets[c.username] = pw;
    }
    catch (err) { logger.warn(`Could not open stored credential "${c.label}" (${err instanceof Error ? err.message : 'decrypt failed'})`); }
  }
  const limits: SessionLimits = {
    heartbeat_s: created.limits?.heartbeatS ?? 10,
    lease_s: created.limits?.leaseS ?? 45,
    max_inline_bytes: created.limits?.maxInlineBytes ?? 1_000_000,
    max_batch: created.limits?.maxBatch ?? 1,
    ...(created.limits?.maxInflight ? { max_inflight: created.limits.maxInflight } : {}),
  };
  const transport = new HttpExecutorTransport({
    baseUrl: config.api.baseUrl,
    authorization: `${config.api.tokenType === 'bearer' ? 'Bearer' : 'Token'} ${config.api.key}`,
    sessionId: created.sessionId,
    secret: created.secret,
  });
  runner.setUploader((url, ct, bytes) => transport.upload(url, ct, bytes));
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  let running: Promise<{ ended: SessionEnd; commandsRun: number }> | undefined;
  return {
    sessionId: created.sessionId,
    begin() {
      running = runExecutorSession({
        transport, runner, limits, signal: stop.signal,
        attach: {
          executor_version: 'debugg-ai-mcp',
          ops_supported: OpRunner.supportedOps(),
          browser: { name: 'chrome', headless },
          profile: input.useProfile || input.userChrome ? 'mcp_owned' : 'ephemeral',
          credential_labels: Object.keys(liveSecrets),
        },
      }).catch((err) => { logger.warn(`local executor session failed: ${err instanceof Error ? err.message : err}`); return { ended: 'lease_lost' as SessionEnd, commandsRun: 0 }; });
    },
    finalFacts() { return runner.finalFacts(); },
    async finishRecording() {
      if (!recordDir) return null;
      const files = await runner.finishRecording();
      try {
        const first = files[0];
        if (!first || !fs.existsSync(first)) return null;
        const dest = path.join(ensureCaptures(), `check-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.webm`);
        fs.copyFileSync(first, dest);
        fs.chmodSync(dest, 0o600);
        return { path: dest, format: 'webm' as const, bytes: fs.statSync(dest).size, pages: files.length };
      } finally { fs.rmSync(recordDir, { recursive: true, force: true }); }
    },
    async finalScreenshot(fullPage?: boolean) {
      const buf = await runner.finalScreenshot(!!fullPage);
      if (!buf) return null;
      const dir = path.join(debuggHome(), 'captures');
      ensurePrivateDir(dir);
      const file = path.join(dir, `check-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.png`);
      fs.writeFileSync(file, buf, { mode: 0o600 });
      return { path: file, base64: buf.toString('base64') };
    },
    async end() {
      signal.removeEventListener('abort', onAbort);
      try {
        if (!running) { await runner.close(); return { ended: 'not_started' as const, commandsRun: 0 }; }
        stop.abort();
        return await running;
      } finally { if (recordDir) fs.rmSync(recordDir, { recursive: true, force: true }); }
    },
  };
}

/**
 * A local run types only credentials it was given. When such a run ends at a sign-in form
 * (no_form / form: refused / no_login_form_detected) with nothing to type, say why in plain
 * words (Crochet V2 34131c0e: nine empty 'Submit the sign-in form' clicks, then a timeout).
 */
export function localNoCredentialsHint(a: {
  localMode: boolean;
  hasSecrets: boolean;
  input: Pick<TestPageChangesInput, 'credentialId' | 'credentialRole' | 'environmentId'>;
  reason?: string | null;
  logins?: unknown;
}): string | undefined {
  if (!a.localMode || a.hasSecrets || a.input.credentialId || a.input.credentialRole || a.input.environmentId) return undefined;
  const seen = `${a.reason ?? ''} ${a.logins ? JSON.stringify(a.logins) : ''}`;
  if (!/no_form|form: refused|no_login_form_detected/i.test(seen)) return undefined;
  return 'This was a local run with no credentials, so the browser had nothing to type into the sign-in form. '
    + 'Pass username and password (they stay on your machine), or name a stored credential with environmentId and credentialId.';
}
