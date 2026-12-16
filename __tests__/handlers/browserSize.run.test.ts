/**
 * browserSize on the cloud run tools: sent only when the caller passed it (the
 * backend resolves run > saved test > project > small, so an invented "small"
 * would override a saved "large"), and the run's `browserSize` relayed as sent.
 */
import { jest } from '@jest/globals';
import type { ToolContext } from '../../types/index.js';

const execute = jest.fn<(...a: any[]) => Promise<any>>();
const poll = jest.fn<(...a: any[]) => Promise<any>>();
const findTemplate = jest.fn<(...a: any[]) => Promise<any>>();

jest.unstable_mockModule('../../services/index.js', () => ({
  DebuggAIServerClient: jest.fn().mockImplementation(() => ({
    init: jest.fn(async () => {}),
    tunnels: { provisionWithRetry: jest.fn(), revoke: jest.fn() },
    workflows: {
      findEvaluationTemplate: findTemplate,
      findTemplateBySlug: findTemplate,
      executeWorkflow: execute,
      pollExecution: poll,
      cancelExecution: jest.fn(),
    },
    findProjectByRepoName: jest.fn(async () => ({ uuid: 'proj-1', name: 'p' })),
  })),
}));

jest.unstable_mockModule('../../utils/tunnelContext.js', () => ({
  resolveTargetUrl: jest.fn((input: any) => input.url),
  buildContext: jest.fn((url: string) => ({ originalUrl: url, isLocalhost: false })),
  findExistingTunnel: jest.fn(() => null),
  ensureTunnel: jest.fn(),
  acquirePortRoute: jest.fn(async (c: any) => c),
  releasePortRoute: jest.fn(),
  sanitizeResponseUrls: jest.fn((v: any) => v),
  touchTunnelById: jest.fn(),
  retargetAuxiliaryUrl: jest.fn((_c: any, url: string) => ({ ok: true, url, rewritten: false })),
}));

jest.unstable_mockModule('../../utils/gitContext.js', () => ({
  detectRepoName: jest.fn(() => 'acme/app'),
  detectLocalGitRef: jest.fn(async () => ({})),
}));

const localCapture = jest.fn<(...a: any[]) => Promise<any>>();
const actualLocalBrowser = await import('../../services/localBrowser.js');
jest.unstable_mockModule('../../services/localBrowser.js', () => ({
  ...actualLocalBrowser,
  localCapture,
  localBrowserEnabled: jest.fn(() => true),
  findChrome: jest.fn(() => '/chrome'),
  hasLocalBrowser: jest.fn(() => true),
}));

let checkApp: typeof import('../../handlers/testPageChangesHandler.js').testPageChangesHandler;
let crawl: typeof import('../../handlers/triggerCrawlHandler.js').triggerCrawlHandler;
let probe: typeof import('../../handlers/probePageHandler.js').probePageHandler;
let chooseBrowser: typeof import('../../handlers/localExecutorBridge.js').chooseBrowser;
let types: typeof import('../../types/index.js');
let initTools: typeof import('../../tools/index.js');

beforeAll(async () => {
  checkApp = (await import('../../handlers/testPageChangesHandler.js')).testPageChangesHandler;
  crawl = (await import('../../handlers/triggerCrawlHandler.js')).triggerCrawlHandler;
  probe = (await import('../../handlers/probePageHandler.js')).probePageHandler;
  chooseBrowser = (await import('../../handlers/localExecutorBridge.js')).chooseBrowser;
  types = await import('../../types/index.js');
  initTools = await import('../../tools/index.js');
});

const ctx: ToolContext = { requestId: 'size', timestamp: new Date() };
const URL_ = 'https://app.example.com';
const DONE = {
  uuid: 'exec-1',
  status: 'completed',
  durationMs: 10,
  state: { outcome: 'pass', stepsTaken: 1, error: '' },
  verdict: { outcome: 'pass' },
  errorMessage: '',
  errorInfo: null,
  nodeExecutions: [],
};

beforeEach(() => {
  jest.clearAllMocks();
  findTemplate.mockResolvedValue({ uuid: 'tmpl' });
  execute.mockResolvedValue({ executionUuid: 'exec-1' });
  poll.mockResolvedValue(DONE);
});

const sentContext = () => execute.mock.calls[0][1] as Record<string, unknown>;
const body = (r: any) => JSON.parse(r.content[0].text);

const RUNS: Array<[string, (extra: Record<string, unknown>) => Promise<any>]> = [
  ['check_app_in_browser', (extra) => checkApp({ description: 'goal', url: URL_, browser: 'remote', ...extra } as any, ctx)],
  ['trigger_crawl', (extra) => crawl({ url: URL_, ...extra } as any, ctx)],
  ['probe_page', (extra) => probe(types.ProbePageInputSchema.parse({ targets: [{ url: URL_ }], ...extra }), ctx)],
];

describe.each(RUNS)('%s browserSize', (_tool, run) => {
  test('omitted: contextData carries no browserSize and the result has none', async () => {
    poll.mockResolvedValue({ ...DONE, browserSize: null });
    const r = await run({});
    expect(sentContext()).not.toHaveProperty('browserSize');
    expect(body(r)).not.toHaveProperty('browserSize');
  });

  test.each(['small', 'large'])('%s is sent as given', async (size) => {
    await run({ browserSize: size });
    expect(sentContext().browserSize).toBe(size);
  });

  test.each([['large'], ['small'], [null]])('result relays what ran (%s) exactly', async (ran) => {
    poll.mockResolvedValue({ ...DONE, browserSize: { requested: 'large', ran } });
    const r = await run({ browserSize: 'large' });
    expect(body(r).browserSize).toEqual({ requested: 'large', ran });
  });
});

describe('check_app_in_browser browser choice', () => {
  const env = { chrome: true, hosted: false };

  test('large with browser unset uses the cloud browser', () => {
    expect(chooseBrowser({ browserSize: 'large' }, env)).toEqual({ mode: 'remote', auto: false });
  });
  test('small, the default, does not move a run off this machine', () => {
    expect(chooseBrowser({ browserSize: 'small' }, env)).toEqual({ mode: 'local', auto: true });
  });
  test("browser:'local' and a local profile stay local", () => {
    expect(chooseBrowser({ browser: 'local', browserSize: 'large' }, env).mode).toBe('local');
    expect(chooseBrowser({ useProfile: true, browserSize: 'large' }, env).mode).toBe('local');
    expect(chooseBrowser({ userChrome: 'Default', browserSize: 'large' }, env).mode).toBe('local');
  });
  test('large with browser unset dispatches a remote run even with Chrome installed', async () => {
    await checkApp({ description: 'goal', url: URL_, browserSize: 'large' } as any, ctx);
    expect(sentContext()).toMatchObject({ browserChoice: 'remote', browserSize: 'large' });
  });
});

describe("probe_page browser:'local'", () => {
  test('captures locally as before; nothing is queued in the cloud', async () => {
    localCapture.mockResolvedValue({ url: URL_, statusCode: 200 });
    const r = await probe(types.ProbePageInputSchema.parse({ targets: [{ url: URL_ }], browser: 'local', browserSize: 'large' }), ctx);
    expect(execute).not.toHaveBeenCalled();
    expect(localCapture.mock.calls[0][0]).not.toHaveProperty('browserSize');
    expect(body(r)).not.toHaveProperty('browserSize');
  });
});

describe('run tool schemas', () => {
  const schemas: Array<[string, () => any, Record<string, unknown>]> = [
    ['check_app_in_browser', () => types.TestPageChangesInputSchema, { description: 'g', url: URL_ }],
    ['trigger_crawl', () => types.TriggerCrawlInputSchema, { url: URL_ }],
    ['probe_page', () => types.ProbePageInputSchema, { targets: [{ url: URL_ }] }],
  ];

  test.each(schemas)('%s accepts small|large only, with no default', (_n, schema, base) => {
    expect(schema().parse(base)).not.toHaveProperty('browserSize');
    expect(schema().parse({ ...base, browserSize: 'large' }).browserSize).toBe('large');
    expect(schema().safeParse({ ...base, browserSize: 'huge' }).success).toBe(false);
    expect(schema().safeParse({ ...base, browserSize: '' }).success).toBe(false);
  });

  test.each(schemas)('%s advertises the option', (name) => {
    const tool = initTools.getTools().find((t) => t.name === name)!;
    expect((tool.inputSchema.properties as any).browserSize.enum).toEqual(['small', 'large']);
  });
});
