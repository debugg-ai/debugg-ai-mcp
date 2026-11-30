/**
 * Opt-in access to the user's REAL everyday Chrome profile, by copy.
 *
 * Chrome locks a profile directory while it runs, and writing to it from another process can corrupt
 * it. So a run never opens the real profile: it gets a throwaway copy (cookies, local storage,
 * preferences: login state, no caches), made under a private temp dir and deleted afterwards. The real
 * profile is only ever READ. Never the default; the caller must name the profile.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalBrowserError } from './localBrowser.js';

/** Caches and other bulky or irrelevant state that need not be copied for login state to work. */
const SKIP = new Set([
  'Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'GrShaderCache', 'ShaderCache', 'Service Worker', 'CacheStorage', 'ScriptCache',
  'Crashpad', 'Media Cache', 'optimization_guide_model_store', 'Extensions', 'Extension State', 'Extension Rules', 'Extension Scripts',
  'Sessions', 'Session Storage', 'blob_storage', 'BudgetDatabase', 'File System', 'Safe Browsing', 'SingletonLock', 'SingletonCookie', 'SingletonSocket', 'LOCK',
]);

export function chromeUserDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DEBUGGAI_USER_CHROME_DIR) return env.DEBUGGAI_USER_CHROME_DIR;
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Google', 'Chrome');
  if (process.platform === 'win32') return path.join(env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'Google', 'Chrome', 'User Data');
  return path.join(home, '.config', 'google-chrome');
}

/** Profile directory name for a directory name ("Default", "Profile 2") or a display name ("Work"). */
export function resolveProfileDir(root: string, nameOrDisplay: string): string {
  const name = nameOrDisplay.trim();
  if (!name || /[\\/]|^\.+$/.test(name)) throw new LocalBrowserError(`Invalid Chrome profile name "${nameOrDisplay}".`, 'INVALID_CHROME_PROFILE');
  if (fs.existsSync(path.join(root, name)) && fs.statSync(path.join(root, name)).isDirectory()) return name;
  try {
    const state = JSON.parse(fs.readFileSync(path.join(root, 'Local State'), 'utf-8')) as { profile?: { info_cache?: Record<string, { name?: string }> } };
    const hit = Object.entries(state.profile?.info_cache ?? {}).find(([, v]) => v?.name?.toLowerCase() === name.toLowerCase());
    if (hit) return hit[0];
  } catch { /* no Local State */ }
  throw new LocalBrowserError(`No Chrome profile named "${nameOrDisplay}" under ${root}. Use the directory name (Default, Profile 1) or the profile's display name.`, 'CHROME_PROFILE_NOT_FOUND');
}

function copyDir(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    try {
      if (e.isDirectory()) copyDir(s, d);
      else if (e.isFile()) fs.copyFileSync(s, d);
    } catch { /* a file Chrome has locked or removed mid-copy: skip, login state does not depend on every file */ }
  }
}

export interface ProfileClone { userDataDir: string; profileDirectory: string; cleanup: () => void }

export function cloneChromeProfile(nameOrDisplay: string, env: NodeJS.ProcessEnv = process.env): ProfileClone {
  const root = chromeUserDataDir(env);
  if (!fs.existsSync(root)) throw new LocalBrowserError(`Chrome's user data directory was not found at ${root}.`, 'CHROME_PROFILE_NOT_FOUND');
  const profileDirectory = resolveProfileDir(root, nameOrDisplay);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debuggai-chrome-clone-'));
  fs.chmodSync(userDataDir, 0o700);
  const cleanup = () => { try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* best effort */ } };
  try {
    const ls = path.join(root, 'Local State');
    if (fs.existsSync(ls)) fs.copyFileSync(ls, path.join(userDataDir, 'Local State'));
    copyDir(path.join(root, profileDirectory), path.join(userDataDir, profileDirectory));
  } catch (err) { cleanup(); throw err; }
  return { userDataDir, profileDirectory, cleanup };
}
