/**
 * OpRunner: executes ONE Command in real local Chrome (playwright-core) and returns a
 * CommandResult. Thin by design: Playwright's own semantics (auto-wait, actionability)
 * do the work; this layer serialises, enforces the allowlist on every navigation hop,
 * substitutes credential placeholders locally, redacts, and reports page events.
 */
import { markAnalyticsIgnore } from '../../utils/analyticsMarker.js';
import fs from 'node:fs';
import path from 'node:path';
import { launch, localBrowserEnabled, LocalBrowserError, LOCAL_UNAVAILABLE_MESSAGE, hostAllowed, resolveAllowedDomains, debuggHome, ensurePrivateDir } from '../localBrowser.js';
import { installNavigationGuard, isLoopbackHost } from '../navigationGuard.js';
import { OPS, type Command, type CommandResult, type ErrorCode, type ExecError, type ExecEvent, type Observation } from './ops.js';
import type { BrowserContext, Dialog, Locator, Page } from 'playwright-core';

export interface OpRunnerOptions {
  /** Hostnames (with subdomains) the session may navigate to. Loopback is always allowed. Never empty for useProfile. */
  allowedDomains: string[];
  headless?: boolean;
  useProfile?: boolean;
  /** Opt-in: a throwaway copy of the user's real Chrome profile (name). Needs a non-empty allowlist. */
  userChrome?: string;
  /** `{{cred:label}}` placeholder values. Substituted locally in fill/type/press args; never echoed or sent. */
  secrets?: Record<string, string>;
  /** local_only: screenshots are written to disk and only a 1x1 PNG goes to the cloud. */
  screenshots?: 'cloud' | 'local_only';
  viewport?: { width: number; height: number };
  /** Record every page to a .webm in this directory; the files are final once the browser is closed (see finishRecording). */
  recordVideoDir?: string;
  maxInlineBytes?: number;
  signal?: AbortSignal;
  defaultTimeoutMs?: number;
}

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
const SECRET_RE = /\{\{cred:([^}]+)\}\}/g;
const PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iqLiWAAAAABJRU5ErkJggg==';

class OpError extends Error {
  constructor(public readonly code: ErrorCode, message: string, public readonly retryable = false) { super(message); }
}

export class OpRunner {
  private events: ExecEvent[] = [];
  private emit(e: DistributiveOmit<ExecEvent, 'ts'>): void { this.events.push({ ...e, ts: Date.now() } as ExecEvent); }
  private pages = new Map<string, Page>();
  private ids = new Map<Page, string>();
  private nextPage = 1;
  private currentId = '';
  private closed = false;
  private videos: Array<NonNullable<ReturnType<Page['video']>>> = [];
  private blocked: string[] = [];
  private uploader?: (url: string, contentType: string, bytes: Uint8Array) => Promise<string>;
  /** Set once the session exists (auth headers are known only then). Without it, uploads fall back to an unauthenticated PUT. */
  /** The server's effective capture mode wins over the local default (it is deployment config, not a per-request choice). */
  setCaptureMode(mode: 'cloud' | 'local_only'): void { this.opts.screenshots = mode; }
  setUploader(fn: (url: string, contentType: string, bytes: Uint8Array) => Promise<string>): void { this.uploader = fn; }

  private constructor(private readonly context: BrowserContext, private readonly closeBrowser: () => Promise<void>, private readonly opts: OpRunnerOptions) {}

  static supportedOps(): readonly string[] { return OPS; }

  static async open(opts: OpRunnerOptions): Promise<OpRunner> {
    if (!localBrowserEnabled()) {
      throw new LocalBrowserError(LOCAL_UNAVAILABLE_MESSAGE, 'LOCAL_BROWSER_DISABLED');
    }
    const allowed = opts.useProfile || opts.userChrome ? resolveAllowedDomains(opts.allowedDomains) : opts.allowedDomains;
    if (allowed.length === 0) {
      throw new LocalBrowserError('A local session needs a non-empty domain allowlist (allowedDomains, or DEBUGGAI_PROFILE_ALLOWED_DOMAINS for profile sessions).', 'ALLOWLIST_REQUIRED');
    }
    const launchWith = (recordVideoDir?: string) => launch({ headless: opts.headless !== false, useProfile: !!opts.useProfile, userChrome: opts.userChrome, allowedDomains: allowed, viewport: opts.viewport, recordVideoDir });
    let { context, close } = await launchWith(opts.recordVideoDir);
    try {
      const vp = opts.viewport ?? { width: 1280, height: 800 };
      let first: Page;
      try { first = context.pages()[0] ?? await context.newPage(); }
      catch (err) {
        // Playwright's recorder needs its own ffmpeg binary, which a Chrome-only machine lacks.
        // Losing the recording must not lose the run: reopen without it.
        if (!opts.recordVideoDir || !/ffmpeg/i.test(err instanceof Error ? err.message : String(err))) throw err;
        await close().catch(() => {});
        ({ context, close } = await launchWith(undefined));
        opts = { ...opts, recordVideoDir: undefined };
        first = context.pages()[0] ?? await context.newPage();
      }
      const r = new OpRunner(context, close, { ...opts, allowedDomains: allowed });
      await first.setViewportSize(vp).catch(() => {});
      await installNavigationGuard(context, allowed, (h) => r.blocked.push(h));
      r.register(first);
      context.on('page', (pg) => { const id = r.register(pg); r.emit({ type: 'popup', page_id: id, url: pg.url() }); });
      opts.signal?.addEventListener('abort', () => { void r.close(); }, { once: true });
      return r;
    } catch (err) { await close().catch(() => {}); throw err; }
  }

  private register(pg: Page): string {
    const id = `p${this.nextPage++}`;
    this.pages.set(id, pg); this.ids.set(pg, id); this.currentId = id;
    const video = pg.video(); if (video) this.videos.push(video);
    pg.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') this.emit({ type: 'console', level: m.type(), text: m.text().slice(0, 500) }); });
    pg.on('pageerror', (e) => this.emit({ type: 'console', level: 'error', text: e.message.slice(0, 500) }));
    pg.on('response', (r) => { if (r.status() >= 400) this.emit({ type: 'request_failed', url: stripQuery(r.url()), status: r.status() }); });
    pg.on('requestfailed', (r) => this.emit({ type: 'request_failed', url: stripQuery(r.url()), status: 'aborted' }));
    pg.on('dialog', (d: Dialog) => {
      this.emit({ type: 'dialog', dialog: d.type(), message: d.message().slice(0, 300) });
      void (d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => {});
    });
    pg.on('download', (d) => this.emit({ type: 'download', url: stripQuery(d.url()), filename: d.suggestedFilename() }));
    pg.on('close', () => { this.pages.delete(id); this.ids.delete(pg); if (this.currentId === id) this.currentId = [...this.pages.keys()].pop() ?? ''; });
    return id;
  }

  private page(cmd: Command): Page {
    const id = cmd.target?.page_id || this.currentId;
    const pg = this.pages.get(id);
    if (!pg || pg.isClosed()) throw new OpError('invalid_args', `No open page${id ? ` with id ${id}` : ''}.`);
    return pg;
  }

  /**
   * The element an action should hit: the first VISIBLE match, else the first match (so a missing
   * element still fails with the usual message). Pages often carry a hidden duplicate of a link
   * (a desktop sidebar under a mobile drawer); clicking the first match would wait on the hidden
   * one until timeout (Tandem prod verify: a[href="/plan"] timed out at 390px).
   */
  /** False only when the field was WIPED (empty though we filled text): masked/reformatted inputs legitimately differ from `want`. True (skip) for non-input targets. */
  private async fillRetained(loc: Locator, want: string): Promise<boolean> {
    await new Promise((r) => setTimeout(r, 120));
    try { return want === '' || (await loc.inputValue({ timeout: 1000 })) !== ''; } catch { return true; }
  }

  private async actionTarget(cmd: Command): Promise<Locator> {
    const all = this.locator(this.page(cmd), cmd);
    const visible = all.filter({ visible: true });
    const n = await visible.count().catch(() => 0);
    if (n === 0) return all.first();
    if (n === 1) return visible.first();
    // Several visible matches: forms often carry honeypot fields (same name, moved off-screen, opacity 0 or
    // zero-sized) that Playwright still calls visible. Prefer the first one a person could actually see.
    for (let i = 0; i < Math.min(n, 12); i++) {
      const cand = visible.nth(i);
      const seen = await cand.evaluate((el) => {
        const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
        const inView = r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
        return r.width > 1 && r.height > 1 && inView && parseFloat(cs.opacity) > 0.01 && cs.visibility !== 'hidden';
      }).catch(() => false);
      if (seen) return cand;
    }
    return visible.first();
  }

  private locator(pg: Page, cmd: Command): Locator {
    const sel = cmd.target?.selector;
    if (!sel) throw new OpError('invalid_args', `${cmd.op} needs target.selector.`);
    let scope: Page | ReturnType<Page['frameLocator']> = pg;
    for (const f of cmd.target?.frame ?? []) scope = (scope as Page).frameLocator(f);
    return scope.locator(sel);
  }

  async execute(cmd: Command): Promise<CommandResult> {
    const t0 = Date.now();
    this.blocked = [];
    const base = { command_id: cmd.id };
    if (this.closed) return { ...base, ok: false, duration_ms: 0, error: { code: 'cancelled', message: 'executor is closed', retryable: false } };
    if (!(OPS as readonly string[]).includes(cmd.op)) {
      return { ...base, ok: false, duration_ms: 0, error: { code: 'unsupported_op', message: `Unsupported op: ${cmd.op}`, retryable: false, detail: { op: cmd.op } } };
    }
    let observation: Observation | undefined;
    let error: ExecError | undefined;
    let abortTimer: NodeJS.Timeout | undefined;
    try {
      const work = this.run(cmd);
      const guarded = cmd.deadline_ms
        ? Promise.race([work, new Promise<never>((_r, rej) => { abortTimer = setTimeout(() => rej(new OpError('timeout', `Command exceeded deadline_ms=${cmd.deadline_ms}.`)), cmd.deadline_ms); })])
        : work;
      observation = await guarded;
    } catch (err) {
      error = await this.toError(err, cmd);
    } finally { if (abortTimer) clearTimeout(abortTimer); }
    const pg = this.pages.get(cmd.target?.page_id || this.currentId);
    const out: CommandResult = {
      ...base, ok: !error, duration_ms: Date.now() - t0,
      url: pg && !pg.isClosed() ? pg.url() : undefined,
      title: pg && !pg.isClosed() ? await pg.title().catch(() => undefined) : undefined,
      events: this.events.splice(0).slice(0, 100),
      ...(observation ? { observation } : {}),
      ...(error ? { error } : {}),
    };
    return this.redactSecrets(out);
  }

  /**
   * Nothing the cloud receives may contain a live secret. The page itself can echo one back (the brain's
   * snapshot script reads every input's value, so a filled password field returns the real password), so
   * scrub every string in the result, replacing the value with its placeholder. Screenshot pixels are
   * left alone (password inputs are masked by the browser).
   */
  private redactSecrets<T>(result: T): T {
    const pairs = Object.entries(this.opts.secrets ?? {}).filter(([, v]) => typeof v === 'string' && v.length > 0).sort((a, b) => b[1].length - a[1].length);
    if (pairs.length === 0) return result;
    const walk = (v: unknown, key?: string): unknown => {
      if (typeof v === 'string') {
        if (key === 'base64') return v;
        let o = v;
        for (const [label, val] of pairs) if (o.includes(val)) o = o.split(val).join(`{{cred:${label}}}`);
        return o;
      }
      if (Array.isArray(v)) return v.map((x) => walk(x));
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x, k)]));
      return v;
    };
    return walk(result) as T;
  }

  private sub(v: unknown): string {
    const s = typeof v === 'string' ? v : String(v ?? '');
    return s.replace(SECRET_RE, (_m, label: string) => {
      const val = this.opts.secrets?.[label];
      if (val === undefined) throw new OpError('invalid_args', `Unknown credential placeholder {{cred:${label}}}.`);
      return val;
    });
  }

  private to(cmd: Command): number | undefined {
    const t = cmd.args?.timeout_ms;
    return typeof t === 'number' ? t : this.opts.defaultTimeoutMs;
  }

  private async run(cmd: Command): Promise<Observation> {
    const a = cmd.args ?? {};
    const timeout = this.to(cmd);
    const act: Observation = { kind: 'action' };
    switch (cmd.op) {
      case 'goto': {
        const pg = this.page(cmd);
        const url = String(a.url ?? '');
        let host: string;
        try { host = new URL(url).hostname; } catch { throw new OpError('invalid_args', `Invalid URL: ${url}`); }
        if (!hostAllowed(host, this.opts.allowedDomains) && !isLoopbackHost(host)) throw new OpError('domain_blocked', `${host} is not in this session's allowlist (${this.opts.allowedDomains.join(', ')}).`, false);
        await markAnalyticsIgnore(this.context, url);
        const resp = await pg.goto(url, { waitUntil: (a.wait_until as 'load' | 'domcontentloaded' | 'networkidle' | 'commit') ?? 'domcontentloaded', timeout });
        return { kind: 'action', value: { status: resp?.status() ?? null } };
      }
      case 'back': await this.page(cmd).goBack({ waitUntil: 'domcontentloaded', timeout }); return act;
      case 'forward': await this.page(cmd).goForward({ waitUntil: 'domcontentloaded', timeout }); return act;
      case 'reload': await this.page(cmd).reload({ waitUntil: 'domcontentloaded', timeout }); return act;
      case 'evaluate': {
        const pg = this.page(cmd);
        const expr = String(a.expression ?? '');
        // Playwright does not invoke a function passed as a string, so run the source ourselves: a
        // function source is called with (element?, arg); any other expression is returned as its value.
        const value = cmd.target?.selector
          ? await this.locator(pg, cmd).first().evaluate(
              (el, [src, arg]) => { const f = (0, eval)('(' + src + ')'); return typeof f === 'function' ? f(el, arg) : f; },
              [expr, a.arg] as [string, unknown], { timeout })
          : await pg.evaluate(
              ([src, arg]) => { const f = (0, eval)('(' + src + ')'); return typeof f === 'function' ? f(arg) : f; },
              [expr, a.arg] as [string, unknown]);
        return { kind: 'eval', value: value === undefined ? null : value };
      }
      case 'click': {
        const loc = (await this.actionTarget(cmd));
        const o = { timeout, button: a.button as 'left' | undefined, force: a.force as boolean | undefined };
        if (a.double) await loc.dblclick(o); else await loc.click(o);
        return act;
      }
      case 'dblclick': await (await this.actionTarget(cmd)).dblclick({ timeout, force: a.force as boolean | undefined }); return act;
      case 'fill': {
        const loc = await this.actionTarget(cmd);
        const want = this.sub(a.value ?? a.text);
        await loc.fill(want, { timeout });
        // A page that re-renders or redirects right after load can wipe what was typed while fill still
        // "succeeded". Read the value back (never returned or logged), retry once, then fail loudly.
        if (!(await this.fillRetained(loc, want))) {
          await loc.fill(want, { timeout });
          if (!(await this.fillRetained(loc, want))) {
            throw new OpError('internal', 'fill_not_retained: the field did not keep the value (the page cleared it, likely a re-render or redirect after load). Wait for the page to settle and fill again.', true);
          }
        }
        return act;
      }
      case 'type': await (await this.actionTarget(cmd)).pressSequentially(this.sub(a.text ?? a.value), { timeout, delay: (a.delay_ms ?? a.delay) as number | undefined }); return act;
      case 'press': {
        const key = this.sub(a.key);
        if (cmd.target?.selector) await (await this.actionTarget(cmd)).press(key, { timeout });
        else await this.page(cmd).keyboard.press(key);
        return act;
      }
      case 'hover': await (await this.actionTarget(cmd)).hover({ timeout }); return act;
      case 'select_option': {
        const v = a.index !== undefined ? { index: Number(a.index) } : a.label !== undefined ? { label: String(a.label) } : (a.values ?? a.value) as string | string[];
        await (await this.actionTarget(cmd)).selectOption(v, { timeout });
        return act;
      }
      case 'check': await (await this.actionTarget(cmd)).check({ timeout }); return act;
      case 'uncheck': await (await this.actionTarget(cmd)).uncheck({ timeout }); return act;
      case 'focus': await (await this.actionTarget(cmd)).focus({ timeout }); return act;
      case 'scroll': {
        const pg = this.page(cmd);
        const to = (a.to_selector as string | undefined) ?? cmd.target?.selector;
        if (to) await (a.to_selector ? pg.locator(to) : this.locator(pg, cmd)).first().scrollIntoViewIfNeeded({ timeout });
        else await pg.mouse.wheel(Number(a.dx ?? a.x ?? 0), Number(a.dy ?? a.y ?? 600));
        return act;
      }
      case 'wait_for_selector': await this.locator(this.page(cmd), cmd).first().waitFor({ state: (a.state as 'visible') ?? 'visible', timeout }); return act;
      case 'wait_for_load_state': await this.page(cmd).waitForLoadState((a.state as 'load') ?? 'load', { timeout }); return act;
      case 'wait_for_function': await this.page(cmd).waitForFunction(String(a.expression ?? '') as never, a.arg as never, { timeout }); return act;
      case 'query': return { kind: 'query', value: await this.query(this.locator(this.page(cmd), cmd).first(), String(a.what ?? a.kind ?? 'text'), a, timeout) };
      case 'query_all': {
        const loc = this.locator(this.page(cmd), cmd);
        const n = Math.min(await loc.count(), Number(a.limit ?? 500));
        const out: unknown[] = [];
        for (let i = 0; i < n; i++) out.push(await this.query(loc.nth(i), String(a.what ?? a.kind ?? 'text'), a, timeout));
        return { kind: 'query', value: out };
      }
      case 'screenshot': return this.screenshot(cmd);
      case 'content': return { kind: 'content', value: await this.page(cmd).content() };
      case 'set_content': await this.page(cmd).setContent(String(a.html ?? ''), { timeout }); return act;
      case 'add_init_script': await this.context.addInitScript(String(a.script ?? '')); return act;
      case 'title': return { kind: 'query', value: await this.page(cmd).title() };
      case 'url': return { kind: 'query', value: this.page(cmd).url() };
      case 'set_viewport': await this.page(cmd).setViewportSize({ width: Number(a.w ?? a.width ?? 1280), height: Number(a.h ?? a.height ?? 800) }); return act;
      case 'new_page': {
        const pg = await this.context.newPage();
        if (a.url) {
          let h: string;
          try { h = new URL(String(a.url)).hostname; } catch { throw new OpError('invalid_args', `Invalid URL: ${a.url}`); }
          if (!hostAllowed(h, this.opts.allowedDomains) && !isLoopbackHost(h)) { await pg.close(); throw new OpError('domain_blocked', `${h} is not in this session's allowlist.`); }
          await markAnalyticsIgnore(this.context, String(a.url));
          await pg.goto(String(a.url), { waitUntil: 'domcontentloaded', timeout });
        }
        const id = this.ids.get(pg) ?? this.register(pg);
        return { kind: 'action', value: { page_id: id } };
      }
      case 'list_pages': return { kind: 'query', value: [...this.pages.entries()].map(([id, p]) => ({ page_id: id, url: p.url(), current: id === this.currentId })) };
      case 'switch_page': {
        const id = String(a.page_id ?? cmd.target?.page_id ?? '');
        if (!this.pages.has(id)) throw new OpError('invalid_args', `No page ${id}.`);
        this.currentId = id; await this.pages.get(id)!.bringToFront().catch(() => {});
        return act;
      }
      case 'close_page': await this.page(cmd).close(); return act;
      default: throw new OpError('unsupported_op', `Unsupported op: ${cmd.op}`);
    }
  }

  private async query(loc: Locator, kind: string, a: Record<string, unknown>, timeout?: number): Promise<unknown> {
    switch (kind) {
      case 'count': return loc.count();
      case 'text': return loc.innerText({ timeout });
      case 'html': return loc.innerHTML({ timeout });
      case 'attr': return loc.getAttribute(String(a.name ?? ''), { timeout });
      case 'value': {
        const type = (await loc.getAttribute('type', { timeout }).catch(() => null))?.toLowerCase();
        return type === 'password' ? '' : loc.inputValue({ timeout });
      }
      case 'visible': return loc.isVisible();
      case 'enabled': return loc.isEnabled({ timeout });
      case 'checked': return loc.isChecked({ timeout });
      case 'box': return loc.boundingBox({ timeout });
      default: throw new OpError('invalid_args', `Unknown query kind: ${kind}`);
    }
  }

  private async screenshot(cmd: Command): Promise<Observation> {
    const a = cmd.args ?? {};
    const pg = this.page(cmd);
    const shotType = a.type === 'jpeg' || cmd.upload_content_type === 'image/jpeg' ? 'jpeg' as const : 'png' as const;
    const quality = Number(a.quality ?? 70);
    const buf = cmd.target?.selector
      ? await this.locator(pg, cmd).first().screenshot({ type: shotType, ...(shotType === 'jpeg' ? { quality } : {}), timeout: this.to(cmd) })
      : await pg.screenshot({ type: shotType, ...(shotType === 'jpeg' ? { quality } : {}), fullPage: !!a.full_page, timeout: this.to(cmd) });
    const dir = path.join(debuggHome(), 'captures');
    ensurePrivateDir(dir);
    const file = path.join(dir, `shot-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.${shotType === 'jpeg' ? 'jpg' : 'png'}`);
    fs.writeFileSync(file, buf, { mode: 0o600 });
    if (this.opts.screenshots === 'local_only') {
      return { kind: 'screenshot', value: { base64: PX, local_path: file, redacted: true }, screenshot_ref: null };
    }
    if (cmd.upload_url) {
      const ct = cmd.upload_content_type ?? (shotType === 'jpeg' ? 'image/jpeg' : 'image/png');
      let ref: string;
      if (this.uploader) {
        try { ref = await this.uploader(cmd.upload_url, ct, new Uint8Array(buf)); }
        catch (e) { throw new OpError('internal', `Screenshot upload failed: ${e instanceof Error ? e.message : String(e)}`, true); }
      } else {
        const res = await fetch(cmd.upload_url, { method: 'PUT', headers: { 'content-type': ct }, body: new Uint8Array(buf) });
        if (!res.ok) throw new OpError('internal', `Screenshot upload failed: HTTP ${res.status}`, true);
        ref = cmd.upload_url.split('?')[0];
      }
      return { kind: 'screenshot', value: { local_path: file }, screenshot_ref: ref };
    }
    if (buf.length > (this.opts.maxInlineBytes ?? 1_000_000)) {
      throw new OpError('invalid_args', `Screenshot is ${buf.length} bytes, over max_inline_bytes, and no upload_url was given.`);
    }
    return { kind: 'screenshot', value: { base64: buf.toString('base64'), local_path: file }, screenshot_ref: null };
  }

  private async toError(err: unknown, cmd: Command): Promise<ExecError> {
    if (err instanceof OpError) return { code: err.code, message: err.message, retryable: err.retryable };
    const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
    if (this.blocked.length > 0) return { code: 'domain_blocked', message: `Navigation to ${[...new Set(this.blocked)].join(', ')} was blocked by the allowlist.`, retryable: false };
    if (/Target (page, context or browser )?has been closed|browser has been closed|Page crashed/i.test(msg)) return { code: 'browser_crashed', message: msg, retryable: false };
    if (/net::ERR|NS_ERROR|Navigation failed|ERR_/i.test(msg)) return { code: 'navigation_failed', message: msg, retryable: true };
    if (/not visible|not attached|hidden|not stable|intercepts pointer/i.test(msg)) return { code: 'not_visible', message: msg, retryable: true };
    if (/strict mode violation|waiting for locator|No node found/i.test(msg) || err instanceof Error && err.name === 'TimeoutError') {
      if (cmd.target?.selector) {
        try {
          const n = await this.locator(this.page(cmd), cmd).count();
          if (n === 0) return { code: 'target_not_found', message: msg, retryable: true };
        } catch { /* fall through */ }
      }
      return { code: 'timeout', message: msg, retryable: true };
    }
    return { code: 'internal', message: msg, retryable: false };
  }

  /** PNG of the page the run ended on, taken locally. Null if there is no open page. */
  async finalScreenshot(fullPage = false): Promise<Buffer | null> {
    const pg = this.pages.get(this.currentId);
    if (!pg || pg.isClosed()) return null;
    return pg.screenshot({ type: 'png', fullPage }).catch(() => null);
  }

  /**
   * What the page really is, measured by us and not by the agent: size, horizontal overflow, and
   * its visible text (plus accessible names, placeholders, alt text and typed field values; never passwords). Null when there is no open page.
   */
  async finalFacts(): Promise<{ url: string; title: string; viewport: { width: number; height: number }; scrollWidth: number; clientWidth: number; horizontalOverflowPx: number; scrollY: number; scrollHeight: number; passwordFieldVisible: boolean; text: string } | null> {
    const pg = this.pages.get(this.currentId);
    if (!pg || pg.isClosed()) return null;
    try {
      const f = await pg.evaluate(() => ({
        w: window.innerWidth, h: window.innerHeight,
        sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
        sy: Math.round(window.scrollY), sh: document.documentElement.scrollHeight,
        pw: Array.from(document.querySelectorAll('input[type=password]')).some((e) => { const r = (e as HTMLElement).getBoundingClientRect(); const st = getComputedStyle(e as HTMLElement); return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; }),
        // Visible text plus what a person would read off the page without it being text nodes:
        // accessible names, placeholders, alt text, and what is typed into fields.
        text: ((document.body?.innerText ?? '') + '\n' + Array.from(document.querySelectorAll('[aria-label],[title],[placeholder],[alt],input,textarea,select'))
          .map((e) => [e.getAttribute('aria-label'), e.getAttribute('title'), e.getAttribute('placeholder'), e.getAttribute('alt'), (e as HTMLInputElement).type === 'password' ? '' : (e as HTMLInputElement).value].filter(Boolean).join(' '))
          .join('\n')).slice(0, 200000),
      }));
      return {
        url: pg.url(), title: await pg.title().catch(() => ''),
        viewport: { width: f.w, height: f.h }, scrollWidth: f.sw, clientWidth: f.cw,
        horizontalOverflowPx: Math.max(0, f.sw - f.cw), scrollY: f.sy, scrollHeight: f.sh, passwordFieldVisible: f.pw, text: f.text,
      };
    } catch { return null; }
  }

  /** Close the browser context so the videos are written out, then return their paths (first page first). Empty when recording was off. The browser itself is closed by close(). */
  async finishRecording(): Promise<string[]> {
    // Closing the CONTEXT is what finalizes the videos; closing the browser first loses them.
    await this.context.close().catch(() => {});
    const paths: string[] = [];
    for (const v of this.videos) { try { paths.push(await v.path()); } catch { /* page never produced a video */ } }
    return paths;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.closeBrowser().catch(() => {});
  }
}

function stripQuery(u: string): string {
  try { const x = new URL(u); return x.origin + x.pathname; } catch { return u.slice(0, 200); }
}
