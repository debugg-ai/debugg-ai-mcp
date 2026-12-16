/**
 * Which browser binary local runs drive.
 *
 * On macOS it is never the installed Google Chrome or Chromium. A second instance of an app the user
 * runs shares its bundle id, so macOS can hand it the user's link clicks and `open` calls, even when
 * it is headless: the click then appears to do nothing. Playwright's own build ("Google Chrome for
 * Testing", bundle id com.google.chrome.for.testing) cannot be confused with it. It is downloaded on
 * first use. DEBUGGAI_CHROME_PATH still wins everywhere.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

/** The override, else a well-known installed Chrome on Windows/Linux. Always undefined on macOS without the override. */
export function findChrome(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  if (env.DEBUGGAI_CHROME_PATH) return env.DEBUGGAI_CHROME_PATH;
  if (platform === 'darwin') return undefined;
  const candidates = platform === 'win32'
    ? [
        `${env.PROGRAMFILES ?? 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`,
        `${env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'}\\Google\\Chrome\\Application\\chrome.exe`,
      ]
    : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return candidates.find((p) => fs.existsSync(p));
}

/** Whether this machine can run a local browser. macOS always can: its browser is downloaded on demand. */
export function hasLocalBrowser(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin' || !!findChrome(env, platform);
}

let installing: Promise<void> | undefined;

/** `playwright-core install chromium`. Output is captured: stdout belongs to the MCP protocol. */
function installChromium(): Promise<void> {
  installing ??= new Promise<void>((resolve, reject) => {
    const cli = path.join(path.dirname(createRequire(import.meta.url).resolve('playwright-core/package.json')), 'cli.js');
    const child = spawn(process.execPath, [cli, 'install', '--no-shell', 'chromium'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const keep = (d: Buffer) => { tail = (tail + d.toString()).slice(-500); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Failed to launch: browser download exited ${code}. ${tail.replace(/\s+/g, ' ').trim()}`))));
  }).finally(() => { installing = undefined; });
  return installing;
}

export type LaunchTarget = { executablePath: string } | { channel: 'chrome' | 'chromium' };

/** The launch options that pick the binary. */
export async function launchTarget(
  pw: { chromium: { executablePath(): string } },
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  install: () => Promise<void> = installChromium,
): Promise<LaunchTarget> {
  const executablePath = findChrome(env, platform);
  if (executablePath) return { executablePath };
  if (platform !== 'darwin') return { channel: 'chrome' };
  if (!fs.existsSync(pw.chromium.executablePath())) await install();
  // 'chromium' = the full build for headless runs too, so one download covers both.
  return { channel: 'chromium' };
}
