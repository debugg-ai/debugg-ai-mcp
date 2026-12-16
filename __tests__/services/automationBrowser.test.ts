import { describe, test, expect, jest } from '@jest/globals';
import fs from 'node:fs';
import { findChrome, hasLocalBrowser, launchTarget } from '../../services/automationBrowser.js';

const pw = (p: string) => ({ chromium: { executablePath: () => p } });

describe('automation browser on macOS', () => {
  test('never picks the installed Chrome', async () => {
    const spy = jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    expect(findChrome({}, 'darwin')).toBeUndefined();
    expect(await launchTarget(pw('/cache/cft'), {}, 'darwin')).toEqual({ channel: 'chromium' });
    spy.mockRestore();
  });

  test('downloads the browser only when it is missing', async () => {
    const install = jest.fn(async () => {});
    await launchTarget(pw(process.execPath), {}, 'darwin', install);
    expect(install).not.toHaveBeenCalled();
    await launchTarget(pw('/nope/chrome'), {}, 'darwin', install);
    expect(install).toHaveBeenCalledTimes(1);
  });

  test('DEBUGGAI_CHROME_PATH wins and a local run is always possible', async () => {
    expect(await launchTarget(pw('/cache/cft'), { DEBUGGAI_CHROME_PATH: '/x/chrome' }, 'darwin')).toEqual({ executablePath: '/x/chrome' });
    expect(hasLocalBrowser({}, 'darwin')).toBe(true);
  });
});
