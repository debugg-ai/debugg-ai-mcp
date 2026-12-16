/**
 * Local Chrome capture (beads jpw3.1/.2). The live block drives a real Chrome
 * and self-skips when none is installed.
 */
import { describe, test, expect, afterAll } from '@jest/globals';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localCapture, localBrowserEnabled, findChrome, hostAllowed, resolveAllowedDomains, LocalBrowserError, hasLocalBrowser } from '../../services/localBrowser.js';

describe('profile allowlist (bead jpw3.3)', () => {
  test('hostAllowed: exact + subdomain, not suffix tricks', () => {
    expect(hostAllowed('app.example.com', ['example.com'])).toBe(true);
    expect(hostAllowed('example.com', ['*.example.com'])).toBe(true);
    expect(hostAllowed('evilexample.com', ['example.com'])).toBe(false);
    expect(hostAllowed('example.com.evil.io', ['example.com'])).toBe(false);
  });
  test('owner env is authoritative over the per-call list', () => {
    expect(resolveAllowedDomains(['a.com'], { DEBUGGAI_PROFILE_ALLOWED_DOMAINS: 'b.com, c.com' } as any)).toEqual(['b.com', 'c.com']);
    expect(resolveAllowedDomains(['a.com'], {})).toEqual(['a.com']);
    expect(resolveAllowedDomains(undefined, {})).toEqual([]);
  });
  test('a profile session without an allowlist is refused', async () => {
    delete process.env.DEBUGGAI_PROFILE_ALLOWED_DOMAINS;
    await expect(localCapture({ url: 'http://127.0.0.1:1/', useProfile: true })).rejects.toMatchObject({ code: 'PROFILE_ALLOWLIST_REQUIRED' });
  });
});

describe('local browser gating', () => {
  test('available on stdio with no opt-in env var; unavailable on the hosted HTTP server', async () => {
    expect(localBrowserEnabled({})).toBe(true);
    expect(localBrowserEnabled({ DEBUGGAI_MCP_TRANSPORT: 'stdio' } as any)).toBe(true);
    expect(localBrowserEnabled({ DEBUGGAI_MCP_TRANSPORT: 'http' } as any)).toBe(false);
    const prev = process.env.DEBUGGAI_MCP_TRANSPORT;
    process.env.DEBUGGAI_MCP_TRANSPORT = 'http';
    await expect(localCapture({ url: 'http://127.0.0.1:1/' })).rejects.toMatchObject({ code: 'LOCAL_BROWSER_DISABLED' });
    if (prev === undefined) delete process.env.DEBUGGAI_MCP_TRANSPORT; else process.env.DEBUGGAI_MCP_TRANSPORT = prev;
  });

  test('DEBUGGAI_CHROME_PATH wins', () => {
    expect(findChrome({ DEBUGGAI_CHROME_PATH: '/x/chrome' } as any)).toBe('/x/chrome');
  });
});

const live = hasLocalBrowser() ? describe : describe.skip;
live('local capture (real Chrome)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dbg-local-'));
  let server: http.Server;
  afterAll(() => { server?.close(); fs.rmSync(home, { recursive: true, force: true }); });

  test('captures title, console error, status, screenshot; profile keeps a cookie across runs', async () => {
    process.env.DEBUGGAI_HOME = home;
    server = http.createServer((q, s) => {
      if (q.url === '/set') { s.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=abc; Max-Age=3600; Path=/' }); s.end('<title>Set</title>'); return; }
      if (q.url === '/who') { s.writeHead(200, { 'content-type': 'text/html' }); s.end(`<title>cookie:${q.headers.cookie ?? 'none'}</title>`); return; }
      s.writeHead(200, { 'content-type': 'text/html' });
      s.end('<title>Local Probe</title><h1>hi</h1><script>console.error("boom")</script>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;

    const r = await localCapture({ url: `${base}/` });
    expect(r.title).toBe('Local Probe');
    expect(r.statusCode).toBe(200);
    expect(r.consoleErrors.some((e) => e.text.includes('boom'))).toBe(true);
    expect(r.screenshotBase64!.length).toBeGreaterThan(100);
    expect(fs.statSync(r.screenshotPath!).mode & 0o777).toBe(0o600);
    expect(r.screenshotPath!.startsWith(home)).toBe(true);

    await localCapture({ url: `${base}/set`, useProfile: true, allowedDomains: ['example.com'], captureScreenshot: false });
    const withProfile = await localCapture({ url: `${base}/who`, useProfile: true, allowedDomains: ['example.com'], captureScreenshot: false });
    expect(withProfile.title).toContain('sid=abc');
    const fresh = await localCapture({ url: `${base}/who`, captureScreenshot: false });
    expect(fresh.title).not.toContain('sid=abc');
    // Our own automation marks itself so the apps' analytics do not count it.
    expect(fresh.title).toContain('analytics_ignore=1');
    expect(withProfile.title).toContain('analytics_ignore=1');
    // A redirect off the allowlist is blocked and reported.
    server.removeAllListeners('request');
    server.on('request', (_q, s2) => { s2.writeHead(302, { Location: 'http://offlist.invalid/steal' }); s2.end(); });
    const redirected = await localCapture({ url: `${base}/r`, useProfile: true, allowedDomains: ['example.com'], captureScreenshot: false }).catch((e) => e);
    expect(redirected).toMatchObject({ code: 'NAVIGATION_BLOCKED' });
    expect(redirected.message).toContain('offlist.invalid');
  }, 60000);
});

live('local capture extras (real Chrome)', () => {
  let server: http.Server;
  afterAll(() => { server?.close(); });
  test('waitForText, waitForUrl, redirect chain, console source, fullPage, captureId', async () => {
    process.env.DEBUGGAI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dbg-extras-'));
    server = http.createServer((q, s) => {
      if (q.url === '/a') { s.writeHead(302, { Location: '/b' }); s.end(); return; }
      if (q.url === '/b') { s.writeHead(301, { Location: '/slow' }); s.end(); return; }
      if (q.url === '/slow') {
        s.writeHead(200, { 'content-type': 'text/html' });
        s.end('<title>Slow</title><div id=x>Loading...</div><div style="height:3000px"></div><script>console.error("src-boom");setTimeout(()=>{document.getElementById("x").textContent="Ready now";history.replaceState(null,"","/slow?done=1")},600)</script>');
        return;
      }
      if (q.url === '/withimg') { s.writeHead(200, { 'content-type': 'text/html' }); s.end('<title>Img</title><img src="/gone.png">'); return; }
      s.writeHead(404); s.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const r = await localCapture({ url: `${base}/a`, waitForText: 'Ready now', waitForUrl: 'done=1', fullPage: true });
    expect(r.redirectChain!.map((h) => h.status)).toEqual([302, 301, 200]);
    expect(r.redirectChain![0].url).toContain('/a');
    expect(r.finalUrl).toContain('/slow?done=1');
    expect(r.consoleErrors.find((e) => e.text.includes('src-boom'))!.source).toContain('/slow');
    expect(r.captureId).toMatch(/^probe-.*\.png$/);
    // viewport + failed requests
    const small = await localCapture({ url: `${base}/withimg`, viewport: { width: 390, height: 844 }, captureScreenshot: false });
    expect(small.viewport).toEqual({ width: 390, height: 844 });
    expect(small.failedRequests!.some((f) => f.status === 404 && f.url.endsWith('/gone.png'))).toBe(true);
    const view = await localCapture({ url: `${base}/slow` });
    const full = r;
    expect(Buffer.from(full.screenshotBase64!, 'base64').length).toBeGreaterThan(Buffer.from(view.screenshotBase64!, 'base64').length);
  }, 60000);
});

describe('headed launch stays out of the way', () => {
  test('quiet args minimize and move the window off-screen', async () => {
    const { HEADED_QUIET_ARGS } = await import('../../services/localBrowser.js');
    expect(HEADED_QUIET_ARGS).toEqual(expect.arrayContaining(['--start-minimized', '--window-position=-32000,-32000']));
  });
});
