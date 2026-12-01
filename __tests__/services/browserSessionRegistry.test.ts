import { describe, test, expect, jest, afterEach } from '@jest/globals';
import { addSession, getSession, closeSession, closeAllSessions, listSessions, MAX_SESSIONS, SessionError } from '../../services/browserSession/registry.js';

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
