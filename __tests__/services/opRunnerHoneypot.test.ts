/** A selector that also matches a hidden honeypot field must hit the field a person can see. Real Chrome. */
import { describe, test, expect, afterAll } from '@jest/globals';
import http from 'node:http';
import { hasLocalBrowser } from '../../services/localBrowser.js';
import { OpRunner } from '../../services/localExecutor/opRunner.js';

const live = hasLocalBrowser() ? describe : describe.skip;
const PAGE = `<title>f</title>
<input id=trap1 name=email style="position:absolute;left:-5000px">
<input id=trap2 name=email style="opacity:0;position:absolute">
<input id=trap3 name=email style="width:0;height:0;border:0;padding:0">
<input id=real name=email>`;

live('OpRunner: selector prefers the on-screen, visible field (real Chrome)', () => {
  let app: http.Server;
  afterAll(() => { app?.close(); });
  test('fill and type by selector land in the real field, not a honeypot', async () => {
    app = http.createServer((_q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end(PAGE); });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(app.address() as { port: number }).port}`;
    const runner = await OpRunner.open({ allowedDomains: ['127.0.0.1'] });
    try {
      let n = 0;
      const ex = (o: object) => runner.execute({ id: `c${++n}`, seq: n, ...o } as never);
      await ex({ op: 'goto', args: { url } });
      expect(await ex({ op: 'fill', target: { selector: 'input[name=email]' }, args: { value: 'a@b.co' } })).toMatchObject({ ok: true });
      const vals = await ex({ op: 'evaluate', args: { expression: '["trap1","trap2","trap3","real"].map(i=>document.getElementById(i).value)' } });
      expect(vals).toMatchObject({ observation: { value: ['', '', '', 'a@b.co'] } });
      await ex({ op: 'fill', target: { selector: 'input[name=email]' }, args: { value: '' } }).catch(() => undefined);
      await ex({ op: 'type', target: { selector: 'input[name=email]' }, args: { text: 'zz' } });
      const v2 = await ex({ op: 'evaluate', args: { expression: '["trap1","trap2","trap3","real"].map(i=>document.getElementById(i).value)' } });
      expect(v2).toMatchObject({ observation: { value: ['', '', '', expect.stringContaining('zz')] } });
    } finally { await runner.close(); }
  }, 60000);
});
