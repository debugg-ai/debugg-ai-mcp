import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLONE_PREFIX, removeLiveClones, sweepStaleClones, trackClone } from '../../services/chromeCloneJanitor.js';

let tmp = '';
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'janitor-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid as number;
function clone(owner?: number, chrome?: number): string {
  const dir = fs.mkdtempSync(path.join(tmp, CLONE_PREFIX));
  fs.writeFileSync(path.join(dir, 'Cookies'), 'login state');
  if (owner) fs.writeFileSync(path.join(dir, 'debuggai-owner.pid'), String(owner));
  if (chrome) fs.symlinkSync(`my-mac.local-${chrome}`, path.join(dir, 'SingletonLock'));
  return dir;
}

describe('stale Chrome profile copies', () => {
  test('removes a copy whose owner and Chrome are gone', () => {
    const dir = clone(deadPid(), deadPid());
    expect(sweepStaleClones(tmp)).toBe(1);
    expect(fs.existsSync(dir)).toBe(false);
  });
  test('keeps a copy another running server or Chrome is using', () => {
    const served = clone(process.pid);
    const browsed = clone(deadPid(), process.pid);
    expect(sweepStaleClones(tmp)).toBe(0);
    expect(fs.existsSync(served) && fs.existsSync(browsed)).toBe(true);
  });
  test('a copy with no owner file is removed only once it is old', () => {
    const dir = clone();
    expect(sweepStaleClones(tmp)).toBe(0);
    expect(sweepStaleClones(tmp, Date.now() + 11 * 60 * 1000)).toBe(1);
    expect(fs.existsSync(dir)).toBe(false);
  });
  test('leaves other directories alone', () => {
    const other = fs.mkdtempSync(path.join(tmp, 'unrelated-'));
    expect(sweepStaleClones(tmp, Date.now() + 60 * 60 * 1000)).toBe(0);
    expect(fs.existsSync(other)).toBe(true);
  });
  test('process exit removes the copies still live', () => {
    const dir = fs.mkdtempSync(path.join(tmp, CLONE_PREFIX));
    trackClone(dir);
    expect(process.listeners('exit')).toContain(removeLiveClones);
    removeLiveClones();
    expect(fs.existsSync(dir)).toBe(false);
  });
});
