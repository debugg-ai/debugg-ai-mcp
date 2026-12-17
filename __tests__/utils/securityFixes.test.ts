/** Security fixes: artifact fetch allow-list, bounded body, per-user limiter, per-user caches, log redaction. */
import { jest } from '@jest/globals';
import { EventEmitter } from 'node:events';

const mockAxiosGet = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('axios', () => ({ default: { get: mockAxiosGet } }));

const { fetchImageAsBase64, isAllowedArtifactUrl } = await import('../../utils/imageUtils.js');
const { createBodyReader, BodyTooLargeError, TooManyBodiesError } = await import('../../utils/boundedBody.js');
const { KeyedLimiter } = await import('../../utils/keyedLimiter.js');
const { redactSecrets } = await import('../../utils/redact.js');
const { runWithApiKey } = await import('../../utils/requestContext.js');
const { getCachedProjectUuid, getCachedTemplateUuid, invalidateProjectCache, invalidateTemplateCache } = await import('../../utils/handlerCaches.js');

beforeEach(() => { mockAxiosGet.mockReset(); });

describe('finding 1: artifact fetch allow-list', () => {
  test.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.1.5:8080/x.png',
    'https://internal.corp.local/x.png',
    'https://example.com/x.png',
    'https://evil.com/?https://bucket.s3.amazonaws.com/x.png',
    'https://bucket.s3.amazonaws.com.evil.com/x.png',
    'https://user:pw@bucket.s3.amazonaws.com/x.png',
    'https://bucket.s3.amazonaws.com:8443/x.png',
    'https://abc.ngrok.debugg.ai/x.png',
    'https://abc.tunnel.debugg.ai/x.png',
    'http://bucket.s3.amazonaws.com/x.png',
    'file:///etc/passwd',
    'not a url',
  ])('refuses %s without making a request', async (u) => {
    expect(isAllowedArtifactUrl(u)).toBe(false);
    expect(await fetchImageAsBase64(u)).toBeNull();
    expect(mockAxiosGet).not.toHaveBeenCalled();
  });

  test.each([
    'https://bucket.s3.amazonaws.com/media/x.png?X-Amz-Signature=abc',
    'https://bucket.s3.us-east-2.amazonaws.com/x.gif',
    'https://media.debugg.ai/x.png',
    'https://api.debugg.ai/media/x.png',
  ])('allows %s', (u) => { expect(isAllowedArtifactUrl(u)).toBe(true); });

  test('DEBUGGAI_ARTIFACT_HOSTS adds exact hosts', () => {
    process.env.DEBUGGAI_ARTIFACT_HOSTS = 'cdn.example.org';
    expect(isAllowedArtifactUrl('https://cdn.example.org/a.png')).toBe(true);
    expect(isAllowedArtifactUrl('https://x.cdn.example.org/a.png')).toBe(false);
    delete process.env.DEBUGGAI_ARTIFACT_HOSTS;
  });

  test('fetch passes no-redirect and size caps', async () => {
    mockAxiosGet.mockResolvedValueOnce({ data: new Uint8Array([1]).buffer, headers: { 'content-type': 'image/png' } });
    await fetchImageAsBase64('https://bucket.s3.amazonaws.com/a.png');
    const opts = mockAxiosGet.mock.calls[0][1];
    expect(opts.maxRedirects).toBe(0);
    expect(opts.maxContentLength).toBeGreaterThan(0);
  });

  test('redirect response (3xx rejected by axios) yields null', async () => {
    mockAxiosGet.mockRejectedValueOnce(new Error('Request failed with status code 302'));
    expect(await fetchImageAsBase64('https://bucket.s3.amazonaws.com/a.png')).toBeNull();
  });

  test('non-image content-type is refused', async () => {
    mockAxiosGet.mockResolvedValueOnce({ data: Buffer.from('<html>'), headers: { 'content-type': 'text/html' } });
    expect(await fetchImageAsBase64('https://bucket.s3.amazonaws.com/a.png')).toBeNull();
  });

  test('octet-stream falls back to extension inference (S3 default)', async () => {
    mockAxiosGet.mockResolvedValueOnce({ data: new Uint8Array([1]).buffer, headers: { 'content-type': 'application/octet-stream' } });
    expect((await fetchImageAsBase64('https://bucket.s3.amazonaws.com/a.gif'))?.mimeType).toBe('image/gif');
  });
});

function fakeReq(headers: Record<string, string> = {}) {
  const r: any = new EventEmitter();
  r.headers = headers;
  return r;
}

describe('finding 2: bounded request body', () => {
  test('small JSON body parses', async () => {
    const read = createBodyReader(1024, 4);
    const req = fakeReq();
    const p = read(req);
    req.emit('data', Buffer.from('{"a":'));
    req.emit('data', Buffer.from('1}'));
    req.emit('end');
    expect(await p).toEqual({ a: 1 });
  });

  test('rejects on the chunk that crosses the cap and buffers nothing further', async () => {
    const read = createBodyReader(10, 4);
    const req = fakeReq();
    const p = read(req);
    req.emit('data', Buffer.alloc(8));
    req.emit('data', Buffer.alloc(8));
    await expect(p).rejects.toBeInstanceOf(BodyTooLargeError);
    req.emit('data', Buffer.alloc(1_000_000)); // ignored
  });

  test('rejects up front on oversized Content-Length', async () => {
    const read = createBodyReader(10, 4);
    await expect(read(fakeReq({ 'content-length': '999' }))).rejects.toBeInstanceOf(BodyTooLargeError);
  });

  test('bounds concurrent bodies and frees the slot when one finishes', async () => {
    const read = createBodyReader(100, 2);
    const a = fakeReq(); const b = fakeReq();
    const pa = read(a); const pb = read(b);
    await expect(read(fakeReq())).rejects.toBeInstanceOf(TooManyBodiesError);
    a.emit('end'); await pa;
    const c = fakeReq(); const pc = read(c); c.emit('end'); await pc;
    b.emit('end'); await pb;
  });

  test('client abort frees the slot', async () => {
    const read = createBodyReader(100, 1);
    const a = fakeReq(); const pa = read(a);
    a.emit('close');
    await expect(pa).rejects.toThrow();
    const b = fakeReq(); const pb = read(b); b.emit('end'); await pb;
  });
});

describe('finding 3: per-user concurrency limiter', () => {
  test('one key holding all its slots does not block another key', async () => {
    const l = new KeyedLimiter(2);
    await l.acquire('A'); await l.acquire('A');
    let aThird = false;
    const pa = l.acquire('A').then(() => { aThird = true; });
    await l.acquire('B'); // resolves immediately
    await new Promise((r) => setTimeout(r, 10));
    expect(aThird).toBe(false);
    l.release('A');
    await pa;
    expect(aThird).toBe(true);
  });

  test('releases drain the queue in order and clean up', async () => {
    const l = new KeyedLimiter(1);
    const order: number[] = [];
    await l.acquire('A');
    const p1 = l.acquire('A').then(() => order.push(1));
    const p2 = l.acquire('A').then(() => order.push(2));
    l.release('A'); await p1;
    l.release('A'); await p2;
    l.release('A');
    await l.acquire('A'); // slot available again
    expect(order).toEqual([1, 2]);
  });
});

describe('finding 4: caches are per user', () => {
  test('same repo name under different tokens does not share a cached project', async () => {
    invalidateProjectCache();
    const a = await runWithApiKey('token-A', () => getCachedProjectUuid('acme/web', async () => ({ uuid: 'proj-A', name: 'x' })));
    const b = await runWithApiKey('token-B', () => getCachedProjectUuid('acme/web', async () => ({ uuid: 'proj-B', name: 'x' })));
    const a2 = await runWithApiKey('token-A', () => getCachedProjectUuid('acme/web', async () => ({ uuid: 'WRONG', name: 'x' })));
    expect([a, b, a2]).toEqual(['proj-A', 'proj-B', 'proj-A']);
  });

  test('template cache is per user too', async () => {
    invalidateTemplateCache();
    const a = await runWithApiKey('token-A', () => getCachedTemplateUuid('t', async () => ({ uuid: 'ta', name: 't' })));
    const b = await runWithApiKey('token-B', () => getCachedTemplateUuid('t', async () => ({ uuid: 'tb', name: 't' })));
    expect([a, b]).toEqual(['ta', 'tb']);
  });
});

describe('finding 9: secrets never reach logs', () => {
  test('redacts nested password/token/apiKey, keeps the rest', () => {
    const out: any = redactSecrets({
      env: { username: 'u', password: 'hunter2', credentialId: 'c1' },
      deep: [{ auth: { token: 't0k', ok: 1 } }],
      headers: { Authorization: 'Bearer abc' },
      n: 1,
    });
    expect(out.env.password).toBe('[REDACTED]');
    expect(out.env.username).toBe('u');
    expect(out.env.credentialId).toBe('c1');
    expect(out.deep[0].auth.token).toBe('[REDACTED]');
    expect(out.deep[0].auth.ok).toBe(1);
    expect(out.headers.Authorization).toBe('[REDACTED]');
    expect(JSON.stringify(out)).not.toMatch(/hunter2|t0k|abc/);
  });

  test('handles cycles and does not mutate input', () => {
    const o: any = { password: 'p', a: {} }; o.a.self = o;
    expect(() => redactSecrets(o)).not.toThrow();
    expect(o.password).toBe('p');
  });
});

describe('finding 9: validation-failure log does not carry secrets', () => {
  test('validateInput error log redacts password in the logged input', async () => {
    const logged: any[] = [];
    const { logger } = await import('../../utils/logger.js');
    const spy = jest.spyOn(logger, 'error').mockImplementation((...a: any[]) => { logged.push(a); });
    const { validateInput } = await import('../../utils/validation.js');
    const { z } = await import('zod');
    try { validateInput(z.object({ a: z.number() }), { a: 'x', password: 'hunter2-pw' } as any, 'tool'); } catch { /* expected */ }
    spy.mockRestore();
    expect(JSON.stringify(logged)).not.toContain('hunter2-pw');
  });
});
