/**
 * userChrome runs on a COPY of the user's real login. If the copy's app silently refreshed its (rotating)
 * refresh token, the server would blacklist the token still in the user's real browser and sign them out
 * (2026-12-01, Quinn). The copy must never rotate it: token-refresh calls are refused locally.
 */
import { describe, test, expect, afterAll } from '@jest/globals';
import http from 'node:http';
import { findChrome, isTokenRefreshUrl, installRefreshGuard } from '../../services/localBrowser.js';

describe('isTokenRefreshUrl', () => {
  test.each([
    'https://app.example.com/api/proxy?path=%2Fapi%2Fv1%2Ftoken%2Frefresh%2F',
    'https://api.example.com/api/v1/token/refresh/',
    'https://x.test/auth/refresh_token',
    'https://x.test/auth/refresh-token',
  ])('refuses %s', (u) => expect(isTokenRefreshUrl(u)).toBe(true));
  test.each([
    'https://app.example.com/api/proxy?path=%2Fapi%2Fv1%2Ftoken%2Fverify%2F',
    'https://app.example.com/api/proxy?path=%2Fapi%2Fv1%2Fprojects%2F',
    'https://x.test/refreshing-page',
    'https://x.test/token',
  ])('lets %s through', (u) => expect(isTokenRefreshUrl(u)).toBe(false));
});

const live = findChrome() ? describe : describe.skip;
live('installRefreshGuard (real Chrome)', () => {
  let app: http.Server; const hits: string[] = [];
  afterAll(() => { app?.close(); });
  test('a token refresh request never reaches the server; other requests do', async () => {
    app = http.createServer((q, s) => { hits.push(q.url ?? ''); s.writeHead(200, { 'content-type': 'text/html' }); s.end('<title>ok</title>'); });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(app.address() as { port: number }).port}`;
    const pw = await import('playwright-core');
    const browser = await pw.chromium.launch({ executablePath: findChrome()!, headless: true });
    const context = await browser.newContext();
    await installRefreshGuard(context);
    const page = await context.newPage();
    await page.goto(`${base}/`);
    const res = await page.evaluate(async (b) => {
      const tryFetch = async (u: string) => { try { return (await fetch(b + u, { method: 'POST' })).status } catch { return 'blocked' } };
      return [await tryFetch('/api/proxy?path=%2Fapi%2Fv1%2Ftoken%2Frefresh%2F'), await tryFetch('/api/proxy?path=%2Fapi%2Fv1%2Ftoken%2Fverify%2F')];
    }, base);
    await browser.close();
    expect(res[0]).toBe('blocked');
    expect(res[1]).toBe(200);
    expect(hits.some((h) => /refresh/.test(decodeURIComponent(h)))).toBe(false);
  }, 60000);
});
