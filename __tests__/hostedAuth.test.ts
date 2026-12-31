/**
 * Hosted (HTTP) transport: an invalid token gets nothing, and no token makes the
 * server treat a local or private address as its own (bead debuggai-38ey9).
 *
 * Real HTTP server + real tool handlers, a fake backend, and a real listener on
 * 127.0.0.1 that counts every TCP connection made to it.
 */

import { createServer, request as httpRequest, Server as HttpServer } from 'node:http';
import { connect, createServer as createTcpServer, Server as TcpServer, AddressInfo, Socket } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { startHttpServer } from '../httpServer.js';
import { getTool, getTools, initTools } from '../tools/index.js';
import { runTestSuiteHandler } from '../handlers/runTestSuiteHandler.js';
import { validateInput } from '../utils/validation.js';
import { createErrorResponse } from '../utils/errors.js';
import { _resetConfigForTest } from '../config/index.js';
import { fetchImageAsBase64 } from '../utils/imageUtils.js';
import { buildContext } from '../utils/tunnelContext.js';
import { probeLocalPort } from '../utils/localReachability.js';
import { publicOnlyLookup } from '../utils/privateHost.js';

const noopLogger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as any;
const UUID = '11111111-1111-4111-8111-111111111111';
const GOOD = 'good-token';

const listen = (s: HttpServer | TcpServer) =>
  new Promise<number>((resolve) => s.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port)));
const close = (s: HttpServer | TcpServer) => new Promise<void>((resolve) => s.close(() => resolve()));

/** The real handlers behind the same validate -> handle steps index.ts runs. */
function buildServer(): Server {
  const srv = new Server({ name: 'under-test', version: '1' }, { capabilities: { tools: {} } });
  srv.setRequestHandler(ListToolsRequestSchema as any, async () => ({ tools: getTools() }));
  srv.setRequestHandler(CallToolRequestSchema as any, async (req: any): Promise<any> => {
    const { name, arguments: args } = req.params;
    const context = { requestId: 'r', timestamp: new Date() };
    try {
      // Not on the tool list today, but the handler probes localhost, so it is held to the same rule.
      if (name === 'run_test_suite') return await runTestSuiteHandler(args, context);
      const tool = getTool(name)!;
      return await tool.handler(validateInput(tool.inputSchema, args, name) as any, context);
    } catch (error) {
      return createErrorResponse(error as Error, name);
    }
  });
  return srv;
}

describe('hosted transport: token first, never its own localhost', () => {
  const env = { ...process.env };
  let backend: HttpServer;
  let victim: TcpServer;
  let mcp: HttpServer;
  let base: string;
  let victimPort: number;
  let connects = 0;
  let backendCalls: string[] = [];

  beforeAll(async () => {
    victim = createTcpServer((sock) => { connects++; sock.destroy(); });
    victimPort = await listen(victim);
    backend = createServer((req, res) => {
      backendCalls.push(`${req.method} ${req.url}`);
      const good = req.headers.authorization === `Bearer ${GOOD}`;
      res.writeHead(good ? 200 : 401, { 'content-type': 'application/json' });
      res.end(JSON.stringify(good ? { uuid: UUID, id: UUID, results: [] } : { detail: 'Invalid token.' }));
    });
    const backendPort = await listen(backend);
    process.env.DEBUGGAI_MCP_TRANSPORT = 'http';
    process.env.DEBUGGAI_TOKEN_TYPE = 'bearer';
    process.env.DEBUGGAI_API_URL = `http://127.0.0.1:${backendPort}`;
    delete process.env.DEBUGGAI_DEV_MODE;
    _resetConfigForTest();
    initTools(null);
    mcp = await startHttpServer({ port: 0, buildServer, logger: noopLogger });
    base = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await close(mcp);
    await close(backend);
    await close(victim);
    process.env = env;
    _resetConfigForTest();
  });
  beforeEach(() => { connects = 0; backendCalls = []; });

  async function rpc(token: string, method: string, params: unknown = {}) {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const text = await res.text();
    // give a stray probe time to land before the caller counts connections
    await new Promise((r) => setTimeout(r, 100));
    return { status: res.status, text };
  }

  const calls = (url: string): Array<[string, Record<string, unknown>]> => [
    ['check_app_in_browser', { description: 'look', url, projectUuid: UUID, environmentId: UUID, browser: 'remote' }],
    ['probe_page', { targets: [{ url }] }],
    ['trigger_crawl', { url, projectUuid: UUID, environmentId: UUID }],
    ['run_test_suite', { suiteUuid: UUID, targetUrl: url }],
  ];
  const TOOLS = calls('http://x').map(([name]) => name);

  test.each(TOOLS)('invalid token: %s → 401 and zero connects to localhost', async (tool) => {
    const [name, args] = calls(`http://localhost:${victimPort}`).find(([n]) => n === tool)!;
    const r = await rpc('bad-token', 'tools/call', { name, arguments: args });
    expect({ status: r.status, connects }).toEqual({ status: 401, connects: 0 });
    expect(backendCalls).toEqual(['GET /api/v1/users/me/']);
  });

  test.each(['initialize', 'tools/list', 'resources/list'])('invalid token: %s → 401 with no tool list or detail', async (method) => {
    const r = await rpc('bad-token', method);
    expect(r.status).toBe(401);
    expect(r.text).not.toMatch(/probe_page|serverInfo|Invalid token\./);
  });

  test.each(TOOLS)('VALID token: %s on localhost is refused, zero connects, no tunnel', async (tool) => {
    const [name, args] = calls(`http://localhost:${victimPort}`).find(([n]) => n === tool)!;
    const r = await rpc(GOOD, 'tools/call', { name, arguments: args });
    expect(r.status).toBe(200);
    expect(r.text).toContain('hosted MCP server cannot reach local or private addresses');
    expect(connects).toBe(0);
    expect(backendCalls.filter((c) => /tunnel|ngrok|execute/i.test(c))).toEqual([]);
  });

  test.each([
    'localhost', 'localhost.', 'app.localhost', '127.0.0.1', '127.0.0.2', '127.1', '2130706433', '0x7f.0.0.1', '0.0.0.0',
    '[::1]', '[::]', '[::ffff:127.0.0.1]', '[::ffff:10.0.0.1]', '[fe80::1]', '[fd00::1]', 'host.docker.internal',
    '169.254.169.254', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1',
  ])('VALID token: probe_page refuses %s', async (host) => {
    const r = await rpc(GOOD, 'tools/call', { name: 'probe_page', arguments: { targets: [{ url: `http://${host}:${victimPort}` }] } });
    expect(r.text).toContain('hosted MCP server cannot reach local or private addresses');
    expect(connects).toBe(0);
    expect(backendCalls.filter((c) => c !== 'GET /api/v1/users/me/')).toEqual([]);
  });

  test('hosted image fetch never dials a local address', async () => {
    expect(await fetchImageAsBase64(`http://127.0.0.1:${victimPort}/x.png`)).toBeNull();
    expect(await fetchImageAsBase64(`http://localhost:${victimPort}/x.png`)).toBeNull();
    expect(connects).toBe(0);
  });

  test('a name resolving to a local address is refused at lookup (redirects, rebinding)', async () => {
    const error = await new Promise<Error | null>((resolve) => publicOnlyLookup('localhost', { all: true }, (err: Error | null) => resolve(err)));
    expect(error?.message).toContain('cannot reach local or private addresses');
  });

  test('stdio still probes localhost', async () => {
    process.env.DEBUGGAI_MCP_TRANSPORT = 'stdio';
    try {
      expect(buildContext(`http://localhost:${victimPort}`).isLocalhost).toBe(true);
      expect((await probeLocalPort(victimPort)).reachable).toBe(true);
      await new Promise((r) => setTimeout(r, 100));
      expect(connects).toBe(1);
    } finally {
      process.env.DEBUGGAI_MCP_TRANSPORT = 'http';
    }
  });

  test.each(['//', '///', '//[', '//%'])('malformed path GET %s → 404 and the server stays up', async (path) => {
    const { port } = mcp.address() as AddressInfo;
    const status = await new Promise<number>((resolve, reject) => {
      httpRequest({ host: '127.0.0.1', port, path, timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode!); })
        .on('timeout', function (this: any) { this.destroy(new Error('no answer')); })
        .on('error', reject)
        .end();
    });
    expect(status).toBe(404);
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  test('many slow fake-token uploads do not 503 a valid caller', async () => {
    const { port } = mcp.address() as AddressInfo;
    const slow = await Promise.all(Array.from({ length: 40 }, () => new Promise<Socket>((resolve) => {
      const s = connect(port, '127.0.0.1', () => {
        s.write('POST /mcp HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer fake\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"a":');
        resolve(s);
      });
      s.on('error', () => {});
    })));
    try {
      await new Promise((r) => setTimeout(r, 300));
      const r = await rpc(GOOD, 'tools/list');
      expect(r.status).toBe(200);
    } finally {
      slow.forEach((s) => s.destroy());
    }
  });

  test('valid token still lists tools', async () => {
    const r = await rpc(GOOD, 'tools/list');
    expect(r.status).toBe(200);
    expect(r.text).toContain('probe_page');
  });

  test('backend unreachable → refused, no tool list', async () => {
    const up = process.env.DEBUGGAI_API_URL;
    process.env.DEBUGGAI_API_URL = 'http://127.0.0.1:9';
    _resetConfigForTest();
    try {
      const r = await rpc(GOOD, 'tools/list');
      expect(r.status).toBe(503);
      expect(r.text).not.toContain('probe_page');
    } finally {
      process.env.DEBUGGAI_API_URL = up;
      _resetConfigForTest();
    }
  });
});
