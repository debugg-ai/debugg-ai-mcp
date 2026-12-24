/** Local runner: recordVideoDir makes a real .webm once the browser is closed (debuggai-yw63). */
import { describe, test, expect, afterAll } from '@jest/globals';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasLocalBrowser } from '../../services/localBrowser.js';
import { OpRunner } from '../../services/localExecutor/opRunner.js';

const live = hasLocalBrowser() ? describe : describe.skip;
live('OpRunner recording (real Chrome)', () => {
  let app: http.Server;
  afterAll(() => { app?.close(); });

  test('finishRecording returns a non-empty webm', async () => {
    app = http.createServer((_q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end('<title>rec</title><h1>hello</h1>'); });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(app.address() as { port: number }).port}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-'));
    const runner = await OpRunner.open({ allowedDomains: ['127.0.0.1'], recordVideoDir: dir });
    try {
      await runner.execute({ id: 'c1', seq: 1, op: 'goto', args: { url } } as never);
      const files = await runner.finishRecording();
      expect(files).toHaveLength(1);
      expect(files[0].endsWith('.webm')).toBe(true);
      expect(fs.statSync(files[0]).size).toBeGreaterThan(0);
    } finally {
      await runner.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  test('no recordVideoDir means no videos', async () => {
    const runner = await OpRunner.open({ allowedDomains: ['127.0.0.1'] });
    try { expect(await runner.finishRecording()).toEqual([]); } finally { await runner.close(); }
  }, 60000);
});
