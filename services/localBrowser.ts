/**
 * Local Chrome capture for probe_page (bead jpw3.1 / jpw3.2).
 *
 * Launches the user's installed Chrome through playwright-core on THIS machine
 * and captures a page directly — no tunnel, no cloud browser, nothing uploaded.
 * Everything stays local: screenshots are returned inline and also written under
 * ~/.debugg-ai/captures (0600).
 *
 * No server opt-in: asking for `browser: "local"` in the call is the consent (the allowlist stays
 * required). It is unavailable on the hosted HTTP server, which has no machine of yours. With `useProfile`, the browser
 * uses an MCP-owned persistent profile (~/.debugg-ai/chrome-profile, override with
 * DEBUGGAI_CHROME_PROFILE_DIR) the user logs into once via `loginToLocalProfile`;
 * the user's everyday Chrome profile is never touched.
 */
import { markAnalyticsIgnore } from '../utils/analyticsMarker.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installNavigationGuard, isLoopbackHost } from './navigationGuard.js';

export class LocalBrowserError extends Error {
  constructor(message: string, public readonly code: string, public readonly details?: Record<string, unknown>) {
    super(message);
    this.name = 'LocalBrowserError';
  }
}

export interface LocalCaptureOptions {
  url: string;
  headless?: boolean;
  useProfile?: boolean;
  /** Opt-in: a throwaway copy of the user's real Chrome profile (name). Needs allowedDomains. */
  userChrome?: string;
  waitForSelector?: string;
  /** Wait until this text is visible. */
  waitForText?: string;
  /** Wait until the page URL contains this string. */
  waitForUrl?: string;
  /** Capture the whole scrollable page. */
  fullPage?: boolean;
  /** Browser window size, e.g. { width: 390, height: 844 } for a phone. Default 1280x800. */
  viewport?: { width: number; height: number };
  waitForLoadState?: 'load' | 'domcontentloaded' | 'networkidle';
  timeoutMs?: number;
  includeHtml?: boolean;
  captureScreenshot?: boolean;
  /** Headful + profile only: keep the window open this long (max 10 min) or until the user closes it, so they can sign in once. */
  loginWindowMs?: number;
  /** Hostnames (and their subdomains) the profile session may navigate to. */
  allowedDomains?: string[];
  signal?: AbortSignal;
}

export interface LocalCaptureResult {
  url: string;
  finalUrl: string | null;
  statusCode: number | null;
  title: string | null;
  loadTimeMs: number;
  consoleErrors: Array<{ level: string; text: string; source?: string }>;
  /** Each hop of the navigation's redirect chain, in order, ending with the final response. */
  redirectChain?: Array<{ url: string; status: number }>;
  networkSummary: Array<{ url: string; count: number; statuses: Record<string, number>; totalBytes: number }>;
  /** Requests that answered 4xx/5xx or never completed: the URL behind a bare 'Failed to load resource' console error. Capped at 30. */
  failedRequests?: Array<{ url: string; status?: number; failure?: string }>;
  /** Window size the page was captured at. */
  viewport?: { width: number; height: number };
  /** Hosts a navigation to which was refused by the allowlist (profile sessions). */
  blockedNavigations?: string[];
  html?: string;
  screenshotBase64?: string;
  screenshotPath?: string;
  /** File name of the saved screenshot, a stable handle for this capture. */
  captureId?: string;
}

/** Host matches an allowed domain exactly or as a subdomain. */
export function hostAllowed(host: string, allowed: string[]): boolean {
  const h = host.toLowerCase();
  return allowed.some((d) => {
    const a = d.trim().toLowerCase().replace(/^\*?\./, '');
    return a !== '' && (h === a || h.endsWith(`.${a}`));
  });
}

/**
 * Allowlist for a profile session (bead jpw3.3). The server owner's
 * DEBUGGAI_PROFILE_ALLOWED_DOMAINS (comma list) is authoritative when set;
 * otherwise the call must name allowedDomains. Never empty for a profile run.
 */
export function resolveAllowedDomains(perCall: string[] | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  const owner = (env.DEBUGGAI_PROFILE_ALLOWED_DOMAINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return owner.length > 0 ? owner : (perCall ?? []).filter(Boolean);
}

/** Local Chrome needs a machine of the caller's: it is available on stdio, never on the hosted HTTP server. */
export function localBrowserEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.DEBUGGAI_MCP_TRANSPORT || 'stdio').toLowerCase() !== 'http';
}

export const LOCAL_UNAVAILABLE_MESSAGE = 'Local browser runs are not available on the hosted (HTTP) MCP server: there is no machine of yours to open Chrome on. Use browser "remote", or run the MCP on your own machine (stdio).';

export function debuggHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.DEBUGGAI_HOME || path.join(os.homedir(), '.debugg-ai');
}

export function profileDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.DEBUGGAI_CHROME_PROFILE_DIR || path.join(debuggHome(env), 'chrome-profile');
}

/** Well-known Chrome locations; DEBUGGAI_CHROME_PATH wins. undefined => let playwright try channel 'chrome'. */
export function findChrome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.DEBUGGAI_CHROME_PATH) return env.DEBUGGAI_CHROME_PATH;
  const candidates = process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
    : process.platform === 'win32'
      ? [
          `${env.PROGRAMFILES ?? 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`,
          `${env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'}\\Google\\Chrome\\Application\\chrome.exe`,
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return candidates.find((p) => fs.existsSync(p));
}

async function loadPlaywright(): Promise<typeof import('playwright-core')> {
  try {
    return await import('playwright-core');
  } catch {
    throw new LocalBrowserError(
      'Local browser mode needs the optional dependency playwright-core, which is not installed. Run `npm i playwright-core` next to the MCP.',
      'PLAYWRIGHT_MISSING',
    );
  }
}

export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/**
 * userChrome runs on a COPY of the user's real login. Sites with ROTATING refresh tokens (the DebuggAI app since
 * 2026-12-01) blacklist the old token when the copy refreshes, which signs the user out of their real browser.
 * So the copy may never refresh: such requests are refused locally. Its access token keeps working until it
 * expires; after that the copy is simply signed out, which is harmless.
 */
export function isTokenRefreshUrl(rawUrl: string): boolean {
  let u = rawUrl;
  try { u = decodeURIComponent(rawUrl); } catch { /* keep raw */ }
  return /(\/token\/refresh\b|refresh[_-]token)/i.test(u);
}

export async function installRefreshGuard(context: { route: (m: (u: URL) => boolean, h: (r: { abort: (c?: string) => Promise<void> }) => Promise<void> | void) => Promise<void> }): Promise<void> {
  await context.route((u) => isTokenRefreshUrl(u.toString()), (route) => route.abort('blockedbyclient'));
}

/** Headed runs are opt-in; even then keep the window out of the way: off-screen, minimized, no focus grab. */
export const HEADED_QUIET_ARGS = ['--start-minimized', '--window-position=-32000,-32000', '--no-first-run', '--no-default-browser-check'];

/** Chrome flags that make a cloned everyday profile's cookies readable: Playwright's defaults swap in a mock keychain. */
export const USER_CHROME_IGNORE_DEFAULT_ARGS = ['--use-mock-keychain', '--password-store=basic'];

export async function launch(opts: { headless: boolean; useProfile: boolean; viewport?: { width: number; height: number }; userChrome?: string; allowedDomains?: string[] }) {
  const pw = await loadPlaywright();
  const executablePath = findChrome();
  const base = { headless: opts.headless, ...(opts.headless ? {} : { args: HEADED_QUIET_ARGS }), ...(executablePath ? { executablePath } : { channel: 'chrome' as const }) };
  try {
    if (opts.userChrome) {
      const { cloneChromeProfile } = await import('./chromeProfileClone.js');
      const clone = cloneChromeProfile(opts.userChrome);
      try {
        // Chrome discards the copied cookie store when it starts, so read it FIRST and re-add the allowed
        // domains' cookies (session cookies included) once the browser is up.
        const { loadUserChromeCookies } = await import('./chromeCookies.js');
        const cookies = loadUserChromeCookies(path.join(clone.userDataDir, clone.profileDirectory), opts.allowedDomains ?? []);
        const context = await pw.chromium.launchPersistentContext(clone.userDataDir, {
          ...base, args: [...((base as { args?: string[] }).args ?? []), `--profile-directory=${clone.profileDirectory}`],
          ignoreDefaultArgs: USER_CHROME_IGNORE_DEFAULT_ARGS, viewport: opts.viewport ?? { width: 1280, height: 800 },
        });
        if (cookies.length) await context.addCookies(cookies);
        await installRefreshGuard(context as never);   // never rotate the real login's refresh token
        return { context, close: async () => { try { await context.close(); } finally { clone.cleanup(); } } };
      } catch (err) { clone.cleanup(); throw err; }
    }
    if (opts.useProfile) {
      const dir = profileDir();
      ensurePrivateDir(dir);
      const context = await pw.chromium.launchPersistentContext(dir, { ...base, viewport: opts.viewport ?? { width: 1280, height: 800 } });
      return { context, close: () => context.close() };
    }
    const browser = await pw.chromium.launch(base);
    const context = await browser.newContext({ viewport: opts.viewport ?? { width: 1280, height: 800 } });
    return { context, close: () => browser.close() };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/ProcessSingleton|SingletonLock|profile.*in use|already running/i.test(msg)) {
      throw new LocalBrowserError(`The MCP's Chrome profile (${profileDir()}) is already open in another Chrome window. Close it and retry.`, 'PROFILE_LOCKED');
    }
    if (/Executable doesn't exist|Failed to launch|chrome.*not found|distribution/i.test(msg)) {
      throw new LocalBrowserError(`Could not start Chrome (${executablePath ?? "channel 'chrome'"}). Install Google Chrome or set DEBUGGAI_CHROME_PATH. Detail: ${msg.split('\n')[0]}`, 'CHROME_NOT_FOUND');
    }
    throw err;
  }
}

/** Aggregate responses by origin+path (query stripped), capped. */
function summarize(entries: Array<{ url: string; status: number; bytes: number }>) {
  const map = new Map<string, { url: string; count: number; statuses: Record<string, number>; totalBytes: number }>();
  for (const e of entries) {
    let key = e.url;
    try { const u = new URL(e.url); key = u.origin + u.pathname; } catch { /* keep raw */ }
    const row = map.get(key) ?? { url: key, count: 0, statuses: {}, totalBytes: 0 };
    row.count++;
    row.statuses[String(e.status)] = (row.statuses[String(e.status)] ?? 0) + 1;
    row.totalBytes += e.bytes;
    map.set(key, row);
  }
  return [...map.values()].sort((a, b) => b.count - a.count).slice(0, 50);
}

export async function localCapture(o: LocalCaptureOptions): Promise<LocalCaptureResult> {
  if (!localBrowserEnabled()) {
    throw new LocalBrowserError(LOCAL_UNAVAILABLE_MESSAGE, 'LOCAL_BROWSER_DISABLED');
  }
  const profileLike = !!o.useProfile || !!o.userChrome;
  const allowed = profileLike ? resolveAllowedDomains(o.allowedDomains) : [];
  if (profileLike && allowed.length === 0) {
    throw new LocalBrowserError('A profile session needs an allowlist of domains it may visit: pass allowedDomains (e.g. ["example.com"]) or have the server owner set DEBUGGAI_PROFILE_ALLOWED_DOMAINS.', 'PROFILE_ALLOWLIST_REQUIRED');
  }
  const timeout = Math.min(Math.max(o.timeoutMs ?? 10000, 1000), 30000);
  const { context, close } = await launch({ headless: o.headless !== false, useProfile: !!o.useProfile, userChrome: o.userChrome, allowedDomains: allowed, viewport: o.viewport });
  const onAbort = () => { void close().catch(() => {}); };
  o.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    const blocked: string[] = [];
    if (profileLike) {
      const startHost = (() => { try { return new URL(o.url).hostname; } catch { return ''; } })();
      if (!hostAllowed(startHost, allowed) && !isLoopbackHost(startHost)) {
        throw new LocalBrowserError(`${startHost || o.url} is not in the allowlist for this profile session.`, 'DOMAIN_NOT_ALLOWED');
      }
      await installNavigationGuard(context, allowed, (h) => blocked.push(h));
    }
    const consoleErrors: Array<{ level: string; text: string; source?: string }> = [];
    const net: Array<{ url: string; status: number; bytes: number }> = [];
    page.on('console', (m) => {
      if (m.type() !== 'error' && m.type() !== 'warning') return;
      const source = m.location()?.url;
      consoleErrors.push({ level: m.type(), text: m.text(), ...(source ? { source } : {}) });
    });
    page.on('pageerror', (e) => consoleErrors.push({ level: 'error', text: e.message }));
    const failed: Array<{ url: string; status?: number; failure?: string }> = [];
    page.on('requestfailed', (r) => { if (failed.length < 30) failed.push({ url: r.url(), failure: r.failure()?.errorText ?? 'failed' }); });
    page.on('response', (r) => {
      if (r.status() >= 400 && failed.length < 30) failed.push({ url: r.url(), status: r.status() });
      const len = Number(r.headers()['content-length'] ?? 0);
      net.push({ url: r.url(), status: r.status(), bytes: Number.isFinite(len) ? len : 0 });
    });
    await markAnalyticsIgnore(context, o.url);
    const t0 = Date.now();
    let resp: Awaited<ReturnType<typeof page.goto>>;
    try {
      resp = await page.goto(o.url, { waitUntil: o.waitForLoadState === 'load' ? 'load' : 'domcontentloaded', timeout });
    } catch (err) {
      if (blocked.length > 0) {
        throw new LocalBrowserError(`Navigation to ${[...new Set(blocked)].join(', ')} was blocked: not in this profile session's allowlist.`, 'NAVIGATION_BLOCKED');
      }
      throw err;
    }
    if (o.waitForSelector) await page.waitForSelector(o.waitForSelector, { timeout: Math.max(1000, timeout - (Date.now() - t0)) });
    else await page.waitForLoadState('networkidle', { timeout: Math.min(2000, Math.max(500, timeout - (Date.now() - t0))) }).catch(() => {});
    const left = () => Math.max(1000, timeout - (Date.now() - t0));
    if (o.waitForText) await page.getByText(o.waitForText).first().waitFor({ state: 'visible', timeout: left() });
    if (o.waitForUrl) await page.waitForURL((u) => u.toString().includes(o.waitForUrl as string), { timeout: left() });
    const chain: Array<{ url: string; status: number }> = [];
    if (resp) {
      const hops: Array<Awaited<ReturnType<typeof resp.request>>> = [];
      for (let r: typeof hops[number] | null = resp.request(); r; r = r.redirectedFrom()) hops.unshift(r);
      for (const r of hops) { const rs = await r.response().catch(() => null); chain.push({ url: r.url(), status: rs ? rs.status() : 0 }); }
    }
    const result: LocalCaptureResult = {
      url: o.url,
      finalUrl: page.url() || null,
      statusCode: resp ? resp.status() : null,
      title: (await page.title().catch(() => '')) || null,
      loadTimeMs: Date.now() - t0,
      consoleErrors,
      networkSummary: summarize(net),
    };
    if (chain.length > 1) result.redirectChain = chain;
    if (failed.length > 0) result.failedRequests = failed;
    if (o.viewport) result.viewport = o.viewport;
    if (blocked.length > 0) result.blockedNavigations = [...new Set(blocked)];
    if (o.loginWindowMs && o.useProfile && o.headless === false) {
      const ms = Math.min(o.loginWindowMs, 600000);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        context.once('close', () => { clearTimeout(t); resolve(); });
      });
    }
    if (o.includeHtml) result.html = await page.content();
    if (o.captureScreenshot !== false) {
      const buf = await page.screenshot({ type: 'png', fullPage: !!o.fullPage });
      result.screenshotBase64 = buf.toString('base64');
      const dir = path.join(debuggHome(), 'captures');
      ensurePrivateDir(dir);
      const file = path.join(dir, `probe-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.png`);
      fs.writeFileSync(file, buf, { mode: 0o600 });
      result.screenshotPath = file;
      result.captureId = path.basename(file);
    }
    return result;
  } finally {
    o.signal?.removeEventListener('abort', onAbort);
    await close().catch(() => {});
  }
}
