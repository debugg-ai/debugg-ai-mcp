/**
 * Cookie hand-over for userChrome (the throwaway copy of the user's real Chrome profile).
 *
 * Why this exists: Chrome starting on a COPY of a profile discards the copied cookie store, and sites
 * that keep login in SESSION cookies (no expiry; e.g. Namecheap's .ncauth / x-ncpl-auth) have nothing
 * else on disk to restore from. So we read the cookies out of the copy ourselves, decrypt them with the
 * user's own Chrome Safe Storage key, and add them to the browser context for the allowed domains only.
 *
 * The real profile is never opened or written: we only read the copy. Cookie values are never logged.
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../utils/logger.js';

export interface RawCookieRow {
  host_key: string; name: string; path: string; expires_utc: number;
  is_secure: number; is_httponly: number; samesite: number; encrypted: Buffer;
}
export interface PwCookie {
  name: string; value: string; domain: string; path: string; expires: number;
  httpOnly: boolean; secure: boolean; sameSite: 'Strict' | 'Lax' | 'None';
}

/** Chrome's macOS/Linux cookie key: PBKDF2-SHA1(password, "saltysalt", 1003 rounds, 16 bytes). */
export function deriveCookieKey(password: string): Buffer {
  return crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
}

/** Decrypt a v10 cookie value. Newer DBs prefix the plaintext with SHA256(host_key); strip it when present. */
export function decryptCookieValue(encrypted: Buffer, key: Buffer, hostKey: string): string | null {
  if (encrypted.length < 4 || encrypted.subarray(0, 3).toString() !== 'v10') return null;
  try {
    const d = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 32));
    const plain = Buffer.concat([d.update(encrypted.subarray(3)), d.final()]);
    const hash = crypto.createHash('sha256').update(hostKey).digest();
    const body = plain.length >= 32 && plain.subarray(0, 32).equals(hash) ? plain.subarray(32) : plain;
    return body.toString('utf8');
  } catch { return null; }
}

function domainWanted(hostKey: string, allowed: string[]): boolean {
  const h = hostKey.replace(/^\./, '').toLowerCase();
  return allowed.some((raw) => {
    const d = raw.trim().toLowerCase().replace(/^\*?\./, '');
    // the cookie's host is the allowed host, a subdomain of it, or a parent domain it would send to
    return d !== '' && (h === d || h.endsWith(`.${d}`) || d.endsWith(`.${h}`));
  });
}

const CHROME_EPOCH_OFFSET_S = 11644473600;

export function toPlaywrightCookies(rows: RawCookieRow[], key: Buffer, allowedDomains: string[]): PwCookie[] {
  const out: PwCookie[] = [];
  for (const r of rows) {
    if (!domainWanted(r.host_key, allowedDomains)) continue;
    const value = decryptCookieValue(r.encrypted, key, r.host_key);
    if (value === null) continue;
    const secure = !!r.is_secure;
    const sameSite = r.samesite === 2 ? 'Strict' : r.samesite === 0 ? (secure ? 'None' : 'Lax') : 'Lax';
    out.push({
      name: r.name, value, domain: r.host_key, path: r.path || '/',
      expires: r.expires_utc > 0 ? Math.floor(r.expires_utc / 1_000_000) - CHROME_EPOCH_OFFSET_S : -1,
      httpOnly: !!r.is_httponly, secure, sameSite,
    });
  }
  return out;
}

/** Chrome Safe Storage password: macOS Keychain, or Linux's default basic-store password. null = unsupported here. */
export function readSafeStoragePassword(platform: string = process.platform): string | null {
  try {
    if (platform === 'darwin') return execFileSync('security', ['find-generic-password', '-s', 'Chrome Safe Storage', '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (platform === 'linux') return 'peanuts';
  } catch { /* keychain locked or access denied */ }
  return null;
}

/** Reads the cookie rows of a profile COPY with the sqlite3 CLI (read-only). */
export function readCookieRows(profileDir: string): RawCookieRow[] {
  const db = [path.join(profileDir, 'Network', 'Cookies'), path.join(profileDir, 'Cookies')].find((p) => fs.existsSync(p));
  if (!db) return [];
  const sql = 'select host_key, name, path, expires_utc, is_secure, is_httponly, samesite, hex(encrypted_value) as encrypted from cookies';
  const raw = execFileSync('sqlite3', ['-readonly', '-json', db, sql], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
  if (!raw) return [];
  return (JSON.parse(raw) as Array<Omit<RawCookieRow, 'encrypted'> & { encrypted: string }>).map((r) => ({ ...r, encrypted: Buffer.from(r.encrypted, 'hex') }));
}

/** Best effort: never throws. Returns the cookies to add to the context ([] with a warning when unsupported). */
export function loadUserChromeCookies(profileDir: string, allowedDomains: string[]): PwCookie[] {
  try {
    const pw = readSafeStoragePassword();
    if (pw === null) { logger.warn('userChrome: could not read the Chrome Safe Storage key; signed-in cookies were not carried over.'); return []; }
    const cookies = toPlaywrightCookies(readCookieRows(profileDir), deriveCookieKey(pw), allowedDomains);
    logger.info(`userChrome: carried over ${cookies.length} cookies for the allowed domains`);
    return cookies;
  } catch (err) {
    logger.warn(`userChrome: cookie carry-over failed (${err instanceof Error ? err.message : String(err)})`);
    return [];
  }
}
