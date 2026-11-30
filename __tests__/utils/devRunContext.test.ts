import { describe, test, expect } from '@jest/globals';
import { buildDevRunContext, targetKindOf } from '../../utils/devRunContext.js';

describe('devRunContext', () => {
  test('classifies localhost vs deployed', () => {
    expect(targetKindOf('http://localhost:3000/x')).toBe('localhost');
    expect(targetKindOf('http://127.0.0.1:8080')).toBe('localhost');
    expect(targetKindOf('https://app.example.com')).toBe('deployed');
    expect(targetKindOf(undefined)).toBe('deployed');
  });
  test('builds origin-tagged context without secrets', async () => {
    const c = await buildDevRunContext({ targetUrl: 'http://localhost:3000', repo: 'o/r', gitRef: { branch: 'b', commitSha: 'abc' }, agent: 'claude-code' });
    expect(c.origin).toBe('mcp-dev');
    expect(c).toMatchObject({ repo: 'o/r', branch: 'b', commit: 'abc', targetKind: 'localhost', agent: 'claude-code' });
    expect(typeof c.machine).toBe('string');
  });
  test('DEBUGGAI_AGENT_LABEL overrides agent', async () => {
    process.env.DEBUGGAI_AGENT_LABEL = 'qa-bot';
    const c = await buildDevRunContext({ targetUrl: 'https://x.com', repo: null, gitRef: {}, agent: 'claude-code' });
    delete process.env.DEBUGGAI_AGENT_LABEL;
    expect(c.agent).toBe('qa-bot');
  });
});
