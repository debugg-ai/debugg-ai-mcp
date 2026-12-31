import net from 'node:net';
import https from 'node:https';

describe('tests cannot reach debugg.ai', () => {
  test.each(['api.debugg.ai', 'mcp.debugg.ai', 'debugg.ai'])('socket to %s is refused', (host) => {
    expect(() => net.connect(443, host)).toThrow('tests must not connect');
  });

  test('https and fetch are refused', async () => {
    expect(() => https.get('https://api.debugg.ai/')).toThrow('tests must not connect');
    await expect(fetch('https://api.debugg.ai/')).rejects.toBeDefined();
  });
});
