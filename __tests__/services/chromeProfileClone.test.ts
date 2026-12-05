import { describe, test, expect, afterEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cloneChromeProfile, resolveProfileDir } from '../../services/chromeProfileClone.js';

let dirs: string[] = [];
const SECRET_FILES = ['Web Data', 'Web Data-journal', 'Account Web Data', 'Login Data', 'Login Data For Account', 'Device Bound Sessions', 'trusted_vault.pb', 'passkey_enclave_state'];
function fakeChrome(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-chrome-'));
  dirs.push(root);
  fs.writeFileSync(path.join(root, 'Local State'), JSON.stringify({ profile: { info_cache: { 'Profile 2': { name: 'Work' } } } }));
  for (const p of ['Default', 'Profile 2']) {
    fs.mkdirSync(path.join(root, p, 'Network'), { recursive: true });
    fs.mkdirSync(path.join(root, p, 'Cache'), { recursive: true });
    fs.mkdirSync(path.join(root, p, 'Local Storage', 'leveldb'), { recursive: true });
    fs.writeFileSync(path.join(root, p, 'Network', 'Cookies'), `cookies-${p}`);
    fs.writeFileSync(path.join(root, p, 'Cache', 'big'), 'x'.repeat(100));
    fs.writeFileSync(path.join(root, p, 'Local Storage', 'leveldb', '000003.log'), 'ls');
    fs.writeFileSync(path.join(root, p, 'SingletonLock'), 'lock');
    for (const f of SECRET_FILES) fs.writeFileSync(path.join(root, p, f), 'secret');
  }
  return root;
}
afterEach(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); dirs = []; });

describe('chrome profile clone', () => {
  test('copies login state, skips caches and locks, never touches the original, cleans up', () => {
    const root = fakeChrome();
    const before = fs.readFileSync(path.join(root, 'Default', 'Network', 'Cookies'), 'utf-8');
    const c = cloneChromeProfile('Default', { DEBUGGAI_USER_CHROME_DIR: root } as never);
    expect(c.profileDirectory).toBe('Default');
    expect(c.userDataDir.startsWith(os.tmpdir())).toBe(true);
    expect(fs.readFileSync(path.join(c.userDataDir, 'Default', 'Network', 'Cookies'), 'utf-8')).toBe('cookies-Default');
    expect(fs.existsSync(path.join(c.userDataDir, 'Default', 'Local Storage', 'leveldb', '000003.log'))).toBe(true);
    expect(fs.existsSync(path.join(c.userDataDir, 'Default', 'Cache'))).toBe(false);
    expect(fs.existsSync(path.join(c.userDataDir, 'Default', 'SingletonLock'))).toBe(false);
    expect(fs.existsSync(path.join(c.userDataDir, 'Local State'))).toBe(true);
    expect(fs.statSync(c.userDataDir).mode & 0o077).toBe(0);
    for (const f of SECRET_FILES) expect([f, fs.existsSync(path.join(c.userDataDir, 'Default', f))]).toEqual([f, false]);
    c.cleanup();
    expect(fs.existsSync(c.userDataDir)).toBe(false);
    expect(fs.readFileSync(path.join(root, 'Default', 'Network', 'Cookies'), 'utf-8')).toBe(before);
    expect(fs.existsSync(path.join(root, 'Default', 'SingletonLock'))).toBe(true);
  });
  test('resolves display names and rejects bad names', () => {
    const root = fakeChrome();
    expect(resolveProfileDir(root, 'Work')).toBe('Profile 2');
    expect(resolveProfileDir(root, 'work')).toBe('Profile 2');
    expect(() => resolveProfileDir(root, '../etc')).toThrow(/Invalid/);
    expect(() => resolveProfileDir(root, 'Nope')).toThrow(/No Chrome profile/);
  });
  test('missing Chrome dir is a clear error', () => {
    expect(() => cloneChromeProfile('Default', { DEBUGGAI_USER_CHROME_DIR: '/nonexistent/chrome' } as never)).toThrow(/not found/);
  });
});
