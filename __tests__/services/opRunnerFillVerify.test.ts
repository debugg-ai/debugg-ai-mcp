/** fill must not report ok when the page wiped the value (post-load rehydrate/redirect). Real Chrome. */
import { describe, test, expect, afterAll } from '@jest/globals';
import http from 'node:http';
import { hasLocalBrowser } from '../../services/localBrowser.js';
import { OpRunner } from '../../services/localExecutor/opRunner.js';

const live = hasLocalBrowser() ? describe : describe.skip;
const page = (wipes: number) =>
  `<title>f</title><input id=e><script>let n=0;e.addEventListener('input',()=>{ if(n++<${wipes}) setTimeout(()=>{e.value=''},30) })</script>`;

live('OpRunner fill verifies the value stuck (real Chrome)', () => {
  const servers: http.Server[] = [];
  afterAll(() => servers.forEach((s) => s.close()));
  async function open(html: string) {
    const app = http.createServer((_q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end(html); });
    servers.push(app);
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', () => r()));
    const runner = await OpRunner.open({ allowedDomains: ['127.0.0.1'] });
    await runner.execute({ id: 'c0', seq: 1, op: 'goto', args: { url: `http://127.0.0.1:${(app.address() as { port: number }).port}` } } as never);
    return runner;
  }
  const fill = (r: OpRunner) => r.execute({ id: 'c1', seq: 2, op: 'fill', target: { selector: '#e' }, args: { value: 'hello' } } as never);

  test('a value wiped once is retried and sticks', async () => {
    const runner = await open(page(1));
    try {
      expect(await fill(runner)).toMatchObject({ ok: true });
      const v = await runner.execute({ id: 'c2', seq: 3, op: 'evaluate', args: { expression: 'document.getElementById("e").value' } } as never);
      expect(v).toMatchObject({ ok: true, observation: { value: 'hello' } });
    } finally { await runner.close(); }
  }, 60000);

  test('a value that never sticks fails instead of reporting ok', async () => {
    const runner = await open(page(99));
    try {
      const r = await fill(runner);
      expect(r).toMatchObject({ ok: false });
      expect(JSON.stringify(r)).toContain('fill_not_retained');
    } finally { await runner.close(); }
  }, 60000);
});
