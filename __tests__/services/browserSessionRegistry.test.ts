import { describe, test, expect, jest, afterEach } from '@jest/globals';
import { addSession, getSession, closeSession, closeAllSessions, listSessions, runExclusive, MAX_SESSIONS, SessionError } from '../../services/browserSession/registry.js';

const fakeRun = () => ({ sessionId: 'srv-1', begin: jest.fn(), end: jest.fn(async () => ({ ended: 'cancelled' as const, commandsRun: 2 })), finalScreenshot: jest.fn(), finalFacts: jest.fn() }) as never;

afterEach(async () => { await closeAllSessions(); });

describe('browser session registry', () => {
  test('add, get, close', async () => {
    const s = addSession({ serverSessionId: 'srv-1', run: fakeRun(), allowedDomains: ['localhost'] });
    expect(getSession(s.id).serverSessionId).toBe('srv-1');
    expect(await closeSession(s.id)).toEqual({ ended: 'closed', commandsRun: 2 });
    expect(() => getSession(s.id)).toThrow(SessionError);
  });
  test('our own close reports closed even when the runner saw aborted/cancelled; real failures keep their reason', async () => {
    const run = (ended: string) => ({ sessionId: 'x', begin: jest.fn(), end: jest.fn(async () => ({ ended, commandsRun: 1 })), finalScreenshot: jest.fn(), finalFacts: jest.fn() }) as never;
    for (const [seen, shown] of [['aborted', 'closed'], ['cancelled', 'closed'], ['lease_lost', 'lease_lost'], ['drained', 'drained']]) {
      const s = addSession({ serverSessionId: 's', run: run(seen), allowedDomains: [] });
      expect((await closeSession(s.id))?.ended).toBe(shown);
    }
  });
  test('a failing close hook is reported, never silent, and the browser still closes', async () => {
    const { setCloseHook } = await import('../../services/browserSession/registry.js');
    setCloseHook(async () => { throw new Error('boom 500'); });
    const run = fakeRun();
    const s = addSession({ serverSessionId: 's', run, allowedDomains: [] });
    const r = await closeSession(s.id);
    setCloseHook(undefined);
    expect(r?.recorded).toEqual({ error: 'boom 500' });
    expect((run as unknown as { end: jest.Mock }).end).toHaveBeenCalled();
  });
  test('runExclusive serialises calls on one session (concurrent acts must not race) and survives a failure', async () => {
    const s = addSession({ serverSessionId: 's', run: fakeRun(), allowedDomains: [] });
    const other = addSession({ serverSessionId: 'o', run: fakeRun(), allowedDomains: [] });
    const log: string[] = [];
    const slow = (tag: string, ms: number, fail = false) => async () => { log.push(`${tag}:start`); await new Promise((r) => setTimeout(r, ms)); log.push(`${tag}:end`); if (fail) throw new Error(tag); return tag; };
    const a = runExclusive(s, slow('a', 40, true));
    const b = runExclusive(s, slow('b', 5));
    const c = runExclusive(other, slow('c', 5)); // another session is not blocked by s
    await expect(a).rejects.toThrow('a');
    expect(await b).toBe('b');
    await c;
    expect(log.indexOf('b:start')).toBeGreaterThan(log.indexOf('a:end'));   // b waited for a, even though a failed
    expect(log.indexOf('c:start')).toBeLessThan(log.indexOf('a:end'));      // c did not
  });
  test('caps concurrent sessions', () => {
    for (let i = 0; i < MAX_SESSIONS; i++) addSession({ serverSessionId: `s${i}`, run: fakeRun(), allowedDomains: [] });
    expect(() => addSession({ serverSessionId: 'x', run: fakeRun(), allowedDomains: [] })).toThrow(/At most/);
    expect(listSessions()).toHaveLength(MAX_SESSIONS);
  });
  test('idle timeout closes the session', async () => {
    jest.useFakeTimers();
    const run = fakeRun();
    const s = addSession({ serverSessionId: 's', run, allowedDomains: [], idleTtlMs: 1000 });
    await jest.advanceTimersByTimeAsync(1500);
    jest.useRealTimers();
    expect((run as unknown as { end: jest.Mock }).end).toHaveBeenCalled();
    expect(() => getSession(s.id)).toThrow(SessionError);
  });
});
