/** The entity tools hand browserSize to the client unchanged. */
import { jest } from '@jest/globals';
import type { ToolContext } from '../../types/index.js';

const m = {
  createProject: jest.fn<(...a: any[]) => Promise<any>>(),
  updateProject: jest.fn<(...a: any[]) => Promise<any>>(),
  createTestCase: jest.fn<(...a: any[]) => Promise<any>>(),
  updateTestCase: jest.fn<(...a: any[]) => Promise<any>>(),
};

jest.unstable_mockModule('../../services/index.js', () => ({
  DebuggAIServerClient: jest.fn().mockImplementation(() => ({ init: jest.fn(async () => {}), ...m })),
}));

let projectHandler: typeof import('../../handlers/projectHandler.js').projectHandler;
let testCaseHandler: typeof import('../../handlers/testCaseHandler.js').testCaseHandler;

beforeAll(async () => {
  projectHandler = (await import('../../handlers/projectHandler.js')).projectHandler;
  testCaseHandler = (await import('../../handlers/testCaseHandler.js')).testCaseHandler;
});

const ctx: ToolContext = { requestId: 'size', timestamp: new Date() };
const body = (r: any) => JSON.parse(r.content[0].text);

beforeEach(() => {
  jest.clearAllMocks();
  for (const f of Object.values(m)) f.mockResolvedValue({ uuid: 'u', browserSize: 'large' });
});

test('project create', async () => {
  await projectHandler({ action: 'create', name: 'p', platform: 'web', teamUuid: 't', repoUuid: 'r', browserSize: 'large' }, ctx);
  expect(m.createProject.mock.calls[0][0]).toMatchObject({ browserSize: 'large' });
});

test('project update', async () => {
  const r = await projectHandler({ action: 'update', uuid: 'u', browserSize: 'large' }, ctx);
  expect(m.updateProject).toHaveBeenCalledWith('u', { browserSize: 'large' });
  expect(body(r)).toEqual({ updated: true, project: { uuid: 'u', browserSize: 'large' } });
});

test('project update of an unknown uuid is NotFound', async () => {
  m.updateProject.mockRejectedValue(Object.assign(new Error('Not found.'), { statusCode: 404 }));
  const r = await projectHandler({ action: 'update', uuid: 'gone', browserSize: 'large' }, ctx);
  expect(r.isError).toBe(true);
  expect(body(r).error).toBe('NotFound');
});

test('test_case create', async () => {
  await testCaseHandler({ action: 'create', name: 't', description: 'd', agentTaskDescription: 'a', suiteUuid: 's', projectUuid: 'p', browserSize: 'large' }, ctx);
  expect(m.createTestCase.mock.calls[0][0]).toMatchObject({ browserSize: 'large' });
});

test('test_case update', async () => {
  await testCaseHandler({ action: 'update', testUuid: 'u', browserSize: '' }, ctx);
  expect(m.updateTestCase.mock.calls[0][1]).toMatchObject({ browserSize: '' });
});
