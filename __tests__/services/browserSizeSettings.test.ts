/**
 * browserSize on the wire and on saved settings (project, saved test, suite
 * detail, run detail). Real transport with a recording adapter, so the asserted
 * names are the ones the backend receives and sends.
 */
import { jest } from '@jest/globals';
import axios from 'axios';
import { AxiosTransport } from '../../utils/axiosTransport.js';
import { DebuggAIServerClient } from '../../services/index.js';
import { createWorkflowsService } from '../../services/workflows.js';
import { ProjectInputSchema, TestCaseInputSchema } from '../../types/index.js';
import { getTools } from '../../tools/index.js';

const UUID = '11111111-1111-4111-8111-111111111111';

function recording(response: unknown) {
  const sent: Array<{ method: string; url: string; body: any }> = [];
  const instance = axios.create({
    adapter: async (config) => {
      sent.push({ method: config.method!, url: config.url!, body: config.data ? JSON.parse(config.data as string) : undefined });
      return { data: structuredClone(response), status: 200, statusText: 'OK', headers: {}, config };
    },
  });
  return { sent, tx: new AxiosTransport({ baseUrl: 'http://backend.test', instance }) };
}

function client(response: unknown) {
  const { sent, tx } = recording(response);
  const c = new DebuggAIServerClient('key');
  (c as any).tx = tx;
  return { sent, c };
}

describe('run wire names', () => {
  test('execute sends context_data.browser_size', async () => {
    const { sent, tx } = recording({ resource_uuid: 'exec-1' });
    await createWorkflowsService(tx).executeWorkflow('wf', { browserSize: 'large' });
    expect(sent[0].url).toBe('api/v1/workflows/wf/execute/');
    expect(sent[0].body.context_data).toEqual({ browser_size: 'large' });
  });

  test('execution detail keeps browser_size, null ran included', async () => {
    const { tx } = recording({ uuid: 'e', browser_size: { requested: 'large', ran: null } });
    const execution = await createWorkflowsService(tx).getExecution('e');
    expect(execution.browserSize).toEqual({ requested: 'large', ran: null });
  });
});

describe('project', () => {
  const PROJECT = { uuid: UUID, name: 'p', slug: 'p', browser_size: 'large' };

  test('create sends browser_size and returns it', async () => {
    const { sent, c } = client(PROJECT);
    const p = await c.createProject({ name: 'p', platform: 'web', teamUuid: UUID, repoUuid: UUID, browserSize: 'large' });
    expect(sent[0].body.browser_size).toBe('large');
    expect(p.browserSize).toBe('large');
  });

  test('create without it sends no browser_size', async () => {
    const { sent, c } = client(PROJECT);
    await c.createProject({ name: 'p', platform: 'web', teamUuid: UUID, repoUuid: UUID });
    expect(sent[0].body).not.toHaveProperty('browser_size');
  });

  test.each(['large', 'small', ''])('update PATCHes browser_size %j only', async (size) => {
    const { sent, c } = client({ ...PROJECT, browser_size: size });
    const p = await c.updateProject(UUID, { browserSize: size as any });
    expect(sent[0]).toMatchObject({ method: 'patch', url: `api/v1/projects/${UUID}/` });
    expect(sent[0].body).toEqual({ browser_size: size });
    expect(p.browserSize).toBe(size);
  });

  test('read shows it; a backend that sends none adds no key', async () => {
    expect((await client(PROJECT).c.getProject(UUID)).browserSize).toBe('large');
    expect(await client({ uuid: UUID, name: 'p', slug: 'p' }).c.getProject(UUID)).not.toHaveProperty('browserSize');
  });

  test('schema: create and update take it; update requires it; no rename or delete', () => {
    const base = { action: 'create', name: 'X', platform: 'web', teamName: 'T', repoName: 'o/r' };
    expect(ProjectInputSchema.safeParse({ ...base, browserSize: 'large' }).success).toBe(true);
    expect(ProjectInputSchema.safeParse({ action: 'update', uuid: UUID, browserSize: 'large' }).success).toBe(true);
    expect(ProjectInputSchema.safeParse({ action: 'update', uuid: UUID, browserSize: '' }).success).toBe(true);
    expect(ProjectInputSchema.safeParse({ action: 'update', uuid: UUID }).success).toBe(false);
    expect(ProjectInputSchema.safeParse({ action: 'update', uuid: UUID, browserSize: 'huge' }).success).toBe(false);
    expect(ProjectInputSchema.safeParse({ action: 'update', uuid: UUID, name: 'n', browserSize: 'large' }).success).toBe(false);
  });
});

describe('saved test', () => {
  const TEST = { uuid: UUID, name: 't', description: 'd', agent_task_description: 'a', browser_size: 'large' };
  const CREATE = { name: 't', description: 'd', agentTaskDescription: 'a', suiteUuid: UUID, projectUuid: UUID };

  test('create sends browser_size and returns it', async () => {
    const { sent, c } = client(TEST);
    const t = await c.createTestCase({ ...CREATE, browserSize: 'large' });
    expect(sent[0].body.browser_size).toBe('large');
    expect(t.browserSize).toBe('large');
  });

  test('create without it sends no browser_size', async () => {
    const { sent, c } = client(TEST);
    await c.createTestCase(CREATE);
    expect(sent[0].body).not.toHaveProperty('browser_size');
  });

  test.each(['large', ''])('update PATCHes browser_size %j', async (size) => {
    const { sent, c } = client({ ...TEST, browser_size: size });
    const t = await c.updateTestCase(UUID, { browserSize: size as any });
    expect(sent[0]).toMatchObject({ method: 'patch', url: `api/v1/e2e-tests/${UUID}/` });
    expect(sent[0].body.browser_size).toBe(size);
    expect(t.browserSize).toBe(size);
  });

  test('suite detail relays each test\'s browser_size', async () => {
    const { c } = client({ uuid: UUID, name: 's', tests: [{ uuid: 'a', name: 'a', browser_size: 'large' }, { uuid: 'b', name: 'b', browser_size: '' }] });
    const suite = await c.getTestSuiteDetail(UUID);
    expect(suite.tests.map((t) => t.browserSize)).toEqual(['large', '']);
  });

  test('schema: create and update take it', () => {
    expect(TestCaseInputSchema.safeParse({ action: 'create', name: 't', description: 'd', agentTaskDescription: 'a', suiteUuid: UUID, browserSize: 'large' }).success).toBe(true);
    expect(TestCaseInputSchema.safeParse({ action: 'update', testUuid: UUID, browserSize: '' }).success).toBe(true);
    expect(TestCaseInputSchema.safeParse({ action: 'update', testUuid: UUID, browserSize: 'huge' }).success).toBe(false);
  });
});

describe('tool definitions', () => {
  test.each(['project', 'test_case'])('%s advertises browserSize as a plain string', (name) => {
    const prop = (getTools().find((t) => t.name === name)!.inputSchema.properties as any).browserSize;
    expect(prop.type).toBe('string');
    expect(prop.enum).toBeUndefined();
  });

  test('project advertises update', () => {
    const props = getTools().find((t) => t.name === 'project')!.inputSchema.properties as any;
    expect(props.action.enum).toContain('update');
  });
});
