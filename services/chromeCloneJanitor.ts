/**
 * The userChrome copies hold the user's login state, so none may outlive its run. A run removes its own
 * copy; process exit removes the ones still live; and a sweep removes those left by a process that was
 * killed too hard to do either.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CLONE_PREFIX = 'debuggai-chrome-clone-';
const OWNER_FILE = 'debuggai-owner.pid';
/** A copy with no owner file (older versions wrote none) may still be mid-copy by a running server. */
const UNOWNED_GRACE_MS = 10 * 60 * 1000;

const live = new Set<string>();
let hooked = false;

function remove(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* the next sweep retries */ }
}

export function removeLiveClones(): void {
  for (const dir of live) remove(dir);
  live.clear();
}

/** Call as soon as the directory exists, before anything is copied into it. */
export function trackClone(dir: string): () => void {
  if (!hooked) { process.on('exit', removeLiveClones); hooked = true; }
  live.add(dir);
  fs.writeFileSync(path.join(dir, OWNER_FILE), String(process.pid), { mode: 0o600 });
  return () => { live.delete(dir); remove(dir); };
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Pid of the Chrome running on a directory: its SingletonLock is a link to "<host>-<pid>". */
function chromePid(dir: string): number {
  try { return Number(fs.readlinkSync(path.join(dir, 'SingletonLock')).split('-').pop()); } catch { return 0; }
}

function ownerPid(dir: string): number {
  try { return Number(fs.readFileSync(path.join(dir, OWNER_FILE), 'utf-8')); } catch { return 0; }
}

/** Removes copies no running server or Chrome is using. Returns how many were removed. */
export function sweepStaleClones(tmp: string = os.tmpdir(), now: number = Date.now()): number {
  let removed = 0;
  let names: string[];
  try { names = fs.readdirSync(tmp).filter((n) => n.startsWith(CLONE_PREFIX)); } catch { return 0; }
  for (const name of names) {
    const dir = path.join(tmp, name);
    try {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || live.has(dir)) continue;
      const owner = ownerPid(dir);
      if (isAlive(owner) || isAlive(chromePid(dir))) continue;
      if (!owner && now - stat.mtimeMs < UNOWNED_GRACE_MS) continue;
      remove(dir);
      if (!fs.existsSync(dir)) removed++;
    } catch { /* gone already, or not ours to read */ }
  }
  return removed;
}
