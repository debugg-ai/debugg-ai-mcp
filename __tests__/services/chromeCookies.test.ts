import { describe, test, expect } from '@jest/globals';
import crypto from 'node:crypto';
import { deriveCookieKey, decryptCookieValue, toPlaywrightCookies, type RawCookieRow } from '../../services/chromeCookies.js';

const key = deriveCookieKey('pw');
function encrypt(value: string, host: string, withHash = true): Buffer {
  const plain = Buffer.concat([withHash ? crypto.createHash('sha256').update(host).digest() : Buffer.alloc(0), Buffer.from(value)]);
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 32));
  return Buffer.concat([Buffer.from('v10'), c.update(plain), c.final()]);
}
const row = (o: Partial<RawCookieRow> & { value?: string }): RawCookieRow => ({
  host_key: '.www.namecheap.com', name: 'n', path: '/', expires_utc: 0, is_secure: 1, is_httponly: 1, samesite: -1,
  encrypted: encrypt(o.value ?? 'v', o.host_key ?? '.www.namecheap.com'), ...o,
}) as RawCookieRow;

describe('chrome cookie decrypt', () => {
  test('round-trips v10 values and strips the host-hash prefix', () => {
    expect(decryptCookieValue(encrypt('secret', '.a.com'), key, '.a.com')).toBe('secret');
    expect(decryptCookieValue(encrypt('old-format', '.a.com', false), key, '.a.com')).toBe('old-format');
  });
  test('returns null for unknown prefix or wrong key instead of throwing', () => {
    expect(decryptCookieValue(Buffer.from('v20xxxx'), key, '.a.com')).toBeNull();
    expect(decryptCookieValue(encrypt('x', '.a.com'), deriveCookieKey('other'), '.a.com')).toBeNull();
  });
});

describe('toPlaywrightCookies', () => {
  const t = (rows: RawCookieRow[], allowed: string[]) => toPlaywrightCookies(rows, key, allowed);
  test('keeps SESSION cookies (no expiry) as session cookies: the Namecheap case', () => {
    const [c] = t([row({ name: '.ncauth', value: 'tok', expires_utc: 0 })], ['namecheap.com']);
    expect(c).toMatchObject({ name: '.ncauth', value: 'tok', domain: '.www.namecheap.com', path: '/', secure: true, httpOnly: true });
    expect(c.expires).toBe(-1);
  });
  test('converts Chrome epoch (1601, microseconds) expiry to unix seconds', () => {
    const unix = 1_900_000_000;
    const [c] = t([row({ expires_utc: (unix + 11644473600) * 1_000_000 })], ['namecheap.com']);
    expect(c.expires).toBe(unix);
  });
  test('only cookies for allowed domains and their subdomains/parents; others never leave the profile', () => {
    const rows = [row({ host_key: '.namecheap.com' }), row({ host_key: 'ap.www.namecheap.com' }), row({ host_key: '.storygize.net' }), row({ host_key: '.evilnamecheap.com' })];
    expect(t(rows, ['www.namecheap.com']).map((c) => c.domain).sort()).toEqual(['.namecheap.com', 'ap.www.namecheap.com']);
  });
  test('maps samesite and skips undecryptable cookies', () => {
    const rows = [row({ name: 'a', samesite: 2 }), row({ name: 'b', samesite: 0, is_secure: 1 }), row({ name: 'c', samesite: 1 }), row({ name: 'bad', encrypted: Buffer.from('v10garbage') })];
    const out = t(rows, ['namecheap.com']);
    expect(out.map((c) => [c.name, c.sameSite])).toEqual([['a', 'Strict'], ['b', 'None'], ['c', 'Lax']]);
  });
});
