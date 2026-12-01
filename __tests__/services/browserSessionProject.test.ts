import { describe, test, expect, jest } from '@jest/globals';
import { resolveSessionProject } from '../../services/browserSession/project.js';
import { BrowserSessionInputSchema } from '../../types/index.js';

const U = '51076b28-a4c6-4103-a697-ab39966ff8c5';
describe('which project a browser session records into', () => {
  test('an explicit projectId wins and skips the repo lookup', async () => {
    const find = jest.fn(async () => ({ uuid: 'other' }));
    expect(await resolveSessionProject({ projectId: U, repoName: 'a/b' }, find, () => 'x/y')).toBe(U);
    expect(find).not.toHaveBeenCalled();
  });
  test('otherwise repoName, then the detected repo, resolves through findProjectByRepoName', async () => {
    const find = jest.fn(async (r: string) => ({ uuid: `p-${r}` }));
    expect(await resolveSessionProject({ repoName: 'a/b' }, find, () => 'x/y')).toBe('p-a/b');
    expect(await resolveSessionProject({}, find, () => 'x/y')).toBe('p-x/y');
  });
  test('no repo, or a failing lookup, means no project rather than an error', async () => {
    expect(await resolveSessionProject({}, async () => null, () => undefined)).toBeUndefined();
    expect(await resolveSessionProject({ repoName: 'a/b' }, async () => { throw new Error('boom'); }, () => undefined)).toBeUndefined();
  });
  test('open accepts projectId as a uuid and rejects anything else', () => {
    expect(BrowserSessionInputSchema.safeParse({ action: 'open', projectId: U }).success).toBe(true);
    expect(BrowserSessionInputSchema.safeParse({ action: 'open', projectId: 'nope' }).success).toBe(false);
  });
});
