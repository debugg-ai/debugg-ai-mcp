/**
 * Bug debugg_ai_mcp-z15n — a tunnel that dies MID-RUN must not surface as a UI
 * 'fail' that blames the user's page.
 *
 * The pre-flight probe (bead 1om) proves the tunnel was alive when we handed it
 * to the remote browser, but it can still die during the run. Execution
 * a8f07747-232f-4c37-87b5-9cf69f6e67ec passed pre-flight, ran 217s, and the
 * remote browser landed on our DEBUGG_TUNNEL_OFFLINE interstitial — which came back
 * as outcome 'fail' with a reason blaming the user's View button.
 *
 * Epic 56kd is "relay honestly, invent nothing", so reclassification is allowed
 * ONLY on POSITIVE local evidence that the tunnel is dead:
 *   - our own post-run re-probe actually failing, or
 *   - an explicit DEBUGG_TUNNEL_* marker recorded by the run itself.
 * A healthy re-probe must relay the backend verdict VERBATIM — a genuine UI
 * failure must never be laundered into an infrastructure excuse.
 */

import { jest } from '@jest/globals';
import { ToolContext } from '../../types/index.js';
import { forceRemote } from '../helpers/remoteBrowser.js';

// ── Mocks ──────────────────────────────────────────────────────────────────

const mockInit = jest.fn<() => Promise<void>>();
const mockFindTemplate = jest.fn<() => Promise<any>>();
const mockExecute = jest.fn<(...args: any[]) => Promise<any>>();
const mockPoll = jest.fn<(...args: any[]) => Promise<any>>();
const mockCancelExecution = jest.fn<(uuid: string) => Promise<void>>();
const mockRevokeKey = jest.fn<() => Promise<void>>();
const mockFindProject = jest.fn<(repo: string) => Promise<any>>();
const mockProvision = jest.fn<() => Promise<any>>();

const mockEnsureTunnel = jest.fn<(...args: any[]) => Promise<any>>();
const mockFindExistingTunnel = jest.fn<(ctx: any) => any>();
const mockBuildContext = jest.fn<(url: string) => any>();
const mockResolveTargetUrl = jest.fn<(input: any) => string>();
const mockSanitizeResponseUrls = jest.fn<(value: any, ctx: any) => any>();
const mockTouchTunnelById = jest.fn<(id: string) => void>();

const mockProbeLocalPort = jest.fn<(...args: any[]) => Promise<any>>();
const mockProbeTunnelHealth = jest.fn<(...args: any[]) => Promise<any>>();

jest.unstable_mockModule('../../services/index.js', () => ({
  DebuggAIServerClient: jest.fn().mockImplementation(() => ({
    init: mockInit,
    tunnels: { provision: mockProvision, provisionWithRetry: mockProvision },
    workflows: {
      findEvaluationTemplate: mockFindTemplate,
      executeWorkflow: mockExecute,
      pollExecution: mockPoll,
      cancelExecution: mockCancelExecution,
    },
    findProjectByRepoName: mockFindProject,
  })),
}));

const mockRetargetAuxiliaryUrl = jest.fn<(ctx: any, url: string) => any>(
  (_ctx: any, url: string) => ({ ok: true, url, rewritten: false }),
);
jest.unstable_mockModule('../../utils/tunnelContext.js', () => ({
  resolveTargetUrl: mockResolveTargetUrl,
  buildContext: mockBuildContext,
  findExistingTunnel: mockFindExistingTunnel,
  ensureTunnel: mockEnsureTunnel,
  // §2.4: mirrors the real acquirePortRoute's no-op contract (public URL /
  // no tunnelId → unchanged ctx) so tests exercising a real localhost ctx
  // still get a routeLock to release.
  acquirePortRoute: jest.fn(async (ctx: any) =>
    ctx.isLocalhost && ctx.tunnelId ? { ...ctx, routeLock: { release: jest.fn() } } : ctx),
  releasePortRoute: jest.fn(),
  sanitizeResponseUrls: mockSanitizeResponseUrls,
  touchTunnelById: mockTouchTunnelById,
  // Bead go1m: default mirrors the real no-tunnel/public branch (forward
  // untouched); the rewrite suites override this per-test.
  retargetAuxiliaryUrl: mockRetargetAuxiliaryUrl,
}));

jest.unstable_mockModule('../../utils/imageUtils.js', () => ({
  fetchImageAsBase64: jest.fn().mockResolvedValue(null as any),
  imageContentBlock: jest.fn((data: string) => ({ type: 'image', data, mimeType: 'image/png' })),
  resourceLinkBlock: jest.fn((uri: string, name: string) => ({ type: 'resource_link', uri, name })),
  artifactResourceLinks: jest.fn(() => []),
}));

// The probes are mocked (they hit the real network); extractTunnelErrorCode is a
// pure regex helper, so the double mirrors the real implementation exactly
// rather than stubbing away the behaviour under test.
jest.unstable_mockModule('../../utils/localReachability.js', () => ({
  probeLocalPort: mockProbeLocalPort,
  probeTunnelHealth: mockProbeTunnelHealth,
  extractTunnelErrorCode: (body: string) => body.match(/DEBUGG_TUNNEL_(?:OFFLINE|UNKNOWN|UPSTREAM_REFUSED)/)?.[0],
}));

const mockMarkTunnelDead = jest.fn<(...a: any[]) => Promise<void>>().mockResolvedValue(undefined as any);
jest.unstable_mockModule('../../services/tunnel/tunnelManager.js', () => ({
  tunnelManager: { stopTunnel: jest.fn<() => Promise<void>>().mockResolvedValue(undefined as any), markTunnelDead: mockMarkTunnelDead },
}));

let testPageChangesHandler: typeof import('../../handlers/testPageChangesHandler.js').testPageChangesHandler;

beforeAll(async () => {
  const mod = await import('../../handlers/testPageChangesHandler.js');
  testPageChangesHandler = forceRemote(mod.testPageChangesHandler);
});

// ── Fixtures ───────────────────────────────────────────────────────────────

const ctx: ToolContext = { requestId: 'z15n-test', timestamp: new Date() };

const LOCALHOST_URL = 'http://localhost:3011/projects/83fa71e2/graphs';
const PUBLIC_URL = 'https://example.com';
const TUNNEL_URL = 'https://687ba5fa-8dd5-45df-bfa2-32cdc09804f5.tunnel.debugg.ai/';

const localhostInput = { description: 'check the View button layout', url: LOCALHOST_URL };
const publicInput = { description: 'check the View button layout', url: PUBLIC_URL };

const TEMPLATE = { uuid: 'tmpl-uuid-1', name: 'App Evaluation', description: '', isTemplate: true, isActive: true };
const EXECUTE_RESPONSE = { executionUuid: 'exec-uuid-1', resolvedEnvironmentId: null, resolvedCredentialId: null };
const PROVISION_RESPONSE = { tunnelId: 'tid-abc', tunnelKey: 'tkey-abc', keyId: 'kid-abc', expiresAt: '2026-07-15T11:00:00Z' };

/** Verbatim from the bead: the backend blames the page for OUR dead tunnel. */
const BACKEND_FAIL_REASON =
  'The target tunnel endpoint is offline, so the View button layout cannot be evaluated.';

const HEALTHY = { healthy: true, status: 200, elapsedMs: 1 };
const DEAD_TUNNEL = {
  healthy: false,
  status: 404,
  code: 'TUNNEL_ERROR',
  tunnelErrorCode: 'DEBUGG_TUNNEL_OFFLINE',
  detail: 'the tunnel returned DEBUGG_TUNNEL_OFFLINE — endpoint is offline',
  elapsedMs: 42,
};

// ── Bug 4bui fixtures ──────────────────────────────────────────────────────
//
// The probe DOES NOT answer the question we ask of it. It answers "is the
// tunnel healthy NOW?"; we were using it to claim "the tunnel was dead DURING
// THE RUN". This flake is the proof, observed live on a demonstrably healthy
// server (~1 in 5 runs) while `curl 127.0.0.1:39117/` returned 200:
//     [warn] Tunnel health probe failed for https://...tunnel.debugg.ai/: NETWORK_ERROR in 286ms
// It is a DNS race in the probe itself (debugg_ai_mcp-k6yq) — the tunnel is
// fine. A probe result is therefore NOT evidence about the run window, and a
// WRONG probe must not be able to move the verdict.
const PROBE_FLAKE_NETWORK_ERROR = {
  healthy: false,
  code: 'NETWORK_ERROR',
  detail: 'getaddrinfo ENOTFOUND 9aad79fd-c520-41b9-ad7a-fae900bd9859.tunnel.debugg.ai',
  elapsedMs: 286,
};

/**
 * Verbatim from live execution 2aa14b0b-3a30-48e2-a646-65357cf775e2 (prod).
 * An honest evidence-strictness verdict — the backend is complaining that the
 * agent CLAIMED a match rather than verifying the heading. Nothing to do with
 * tunnels.
 */
const EVIDENCE_STRICTNESS_REASON =
  "Evidence only shows a claimed text match for 'View Report'; it does not verify the " +
  "heading 'QA Throwaway App' is present.";

/**
 * The exact shape of execution 2aa14b0b (fetched from prod, 2026-07-16):
 *   completedAt 2026-07-16T00:46:42.971669Z, durationMs 22298
 *   state.outcome 'unknown'  → the raw backend outcome is not even 'fail'
 *   verdict.outcome 'fail'   → adaptVerdict relays this, satisfying the gate
 *   DEBUGG_TUNNEL_* anywhere in the record: NONE
 *   actionTrace proves the remote browser reached the REAL app.
 * The upstream was killed 2.78s AFTER completedAt, so the tunnel was alive for
 * 100% of the run — yet we stamped it TunnelOfflineDuringRun.
 */
function makeHealthyRunGenuineFailExecution(overrides: Record<string, any> = {}) {
  return {
    uuid: 'exec-uuid-1',
    status: 'completed',
    startedAt: '2026-07-16T00:46:20.673000Z',
    completedAt: '2026-07-16T00:46:42.971669Z',
    durationMs: 22298,
    // The raw backend outcome really was 'unknown' — weaker grounds still.
    state: { outcome: 'unknown', success: false, stepsTaken: 1, error: '' },
    verdict: { outcome: 'fail', reason: EVIDENCE_STRICTNESS_REASON },
    budget: { maxSteps: 20, usedSteps: 1 },
    evidence: {
      actionTrace: [
        {
          step: 1,
          actionType: 'done',
          intent:
            "The page visibly shows the heading 'QA Throwaway App' and the button 'View Report'. " +
            "[assertion: text_visible('View Report') — matched in context: '…ble page used for MCP " +
            "QA verification.  View Report Ready…']",
          success: true,
        },
      ],
    },
    errorMessage: '',
    errorInfo: null,
    nodeExecutions: [],
    ...overrides,
  };
}

function makeExecution(overrides: Record<string, any> = {}) {
  return {
    uuid: 'exec-uuid-1',
    status: 'completed',
    startedAt: '2026-07-14T01:15:00Z',
    completedAt: '2026-07-14T01:18:37Z',
    durationMs: 217675,
    state: { outcome: 'fail', success: false, stepsTaken: 7, error: '' },
    verdict: { outcome: 'fail', reason: BACKEND_FAIL_REASON },
    budget: { maxSteps: 25, usedSteps: 7 },
    evidence: {
      actionTrace: [{ step: 1, action: 'navigate', intent: 'Open the graphs page', success: true }],
    },
    errorMessage: '',
    errorInfo: null,
    nodeExecutions: [],
    ...overrides,
  };
}

function setup(opts: { isLocalhost: boolean }) {
  const url = opts.isLocalhost ? LOCALHOST_URL : PUBLIC_URL;
  mockResolveTargetUrl.mockReturnValue(url);
  mockBuildContext.mockReturnValue({ originalUrl: url, isLocalhost: opts.isLocalhost });
  mockSanitizeResponseUrls.mockImplementation((val) => val);
  mockInit.mockResolvedValue(undefined);
  mockFindTemplate.mockResolvedValue(TEMPLATE);
  mockFindProject.mockResolvedValue({ uuid: 'proj-xyz', name: 'Test Project' });
  mockExecute.mockResolvedValue(EXECUTE_RESPONSE);
  mockRevokeKey.mockResolvedValue(undefined);
  mockProbeLocalPort.mockResolvedValue({ reachable: true, elapsedMs: 1 });
  mockFindExistingTunnel.mockReturnValue(null);

  if (opts.isLocalhost) {
    mockProvision.mockResolvedValue(PROVISION_RESPONSE);
    mockEnsureTunnel.mockResolvedValue({
      originalUrl: url,
      isLocalhost: true,
      tunnelId: 'tid-abc',
      targetUrl: TUNNEL_URL,
    });
  }
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('testPageChangesHandler — mid-run tunnel death is not a UI fail (bug z15n)', () => {
  test('real mid-run death: BOTH arms fire (run recorded the marker + re-probe still UNHEALTHY) → reclassified as infrastructure, backend reason preserved', async () => {
    setup({ isLocalhost: true });
    // FIXTURE CORRECTED (bug 4bui): this case's original fixture recorded no
    // DEBUGG_TUNNEL_* marker on the run, which does not describe a real mid-run
    // death — it stipulated a tunnel dead enough to serve DEBUGG_TUNNEL_OFFLINE to our
    // probe whose own run somehow never saw an interstitial. Live QA (z15n)
    // settled what a genuine mid-run death actually looks like: BOTH arms fire
    // together — re-probe unhealthy AND marker DEBUGG_TUNNEL_OFFLINE in the trace. The
    // marker is now what authorizes reclassification, so the fixture carries it.
    // Every assertion below is unchanged.
    mockPoll.mockResolvedValue(
      makeExecution({
        evidence: {
          actionTrace: [
            { step: 6, action: 'navigate', intent: 'Re-navigate to the graphs page', success: true },
            {
              step: 7,
              action: 'observe',
              intent: 'Page shows DEBUGG_TUNNEL_OFFLINE: the endpoint is offline',
              success: false,
            },
          ],
        },
      }),
    );
    // 1st call = pre-flight (passes, as it did for a8f07747); 2nd = post-run re-probe.
    mockProbeTunnelHealth.mockResolvedValueOnce(HEALTHY).mockResolvedValueOnce(DEAD_TUNNEL);

    const result = await testPageChangesHandler(localhostInput, ctx);

    // We actually re-probed rather than guessing.
    expect(mockProbeTunnelHealth).toHaveBeenCalledTimes(2);
    expect(mockProbeTunnelHealth).toHaveBeenNthCalledWith(2, TUNNEL_URL);

    const payload = JSON.parse(result.content[0].text!);
    expect(payload.error).toBe('TunnelOfflineDuringRun');
    expect(payload).not.toHaveProperty('failureCategory');
    expect(payload.outcome).toBe('error');
    expect(result.isError).toBe(true);

    // The backend's original verdict is preserved, not swallowed.
    expect(payload.backendVerdict).toEqual({ outcome: 'fail', reason: BACKEND_FAIL_REASON });

    // Our own observation is what we assert as the cause — nothing invented.
    expect(payload.detail.tunnelErrorCode).toBe('DEBUGG_TUNNEL_OFFLINE');
    expect(payload.detail.probeCode).toBe('TUNNEL_ERROR');

    // The reason is the observation — marker + probe result — and nothing else:
    // no commentary paragraph, no blame, no instruction to retry.
    expect(payload).not.toHaveProperty('message');
    expect(payload.reason).toBe(
      'The run recorded the tunnel error page DEBUGG_TUNNEL_OFFLINE; post-run tunnel probe: TUNNEL_ERROR (HTTP 404).',
    );

    // Run identity is still relayed so the caller can dig into the execution.
    expect(payload.executionId).toBe('exec-uuid-1');
    expect(payload.durationMs).toBe(217675);
  });

  test('backend fail + tunnel re-probe HEALTHY → verdict relayed VERBATIM (no over-reach)', async () => {
    setup({ isLocalhost: true });
    mockPoll.mockResolvedValue(makeExecution());
    // Tunnel is fine both before and after — this is a genuine UI failure, even
    // though the backend's reason happens to mention the word "tunnel".
    mockProbeTunnelHealth.mockResolvedValue(HEALTHY);

    const result = await testPageChangesHandler(localhostInput, ctx);

    expect(mockProbeTunnelHealth).toHaveBeenCalledTimes(2);

    const payload = JSON.parse(result.content[0].text!);
    expect(payload.outcome).toBe('fail');
    expect(payload.reason).toBe(BACKEND_FAIL_REASON);
    expect(payload.error).toBeUndefined();
    expect(payload.backendVerdict).toBeUndefined();
    expect(result.isError).toBeUndefined();
  });

  test('backend fail + NO tunnel (direct public URL) → no re-probe attempted, verdict verbatim', async () => {
    setup({ isLocalhost: false });
    mockPoll.mockResolvedValue(makeExecution());

    const result = await testPageChangesHandler(publicInput, ctx);

    // Nothing of ours to blame — never probe a URL we don't own.
    expect(mockProbeTunnelHealth).not.toHaveBeenCalled();

    const payload = JSON.parse(result.content[0].text!);
    expect(payload.outcome).toBe('fail');
    expect(payload.reason).toBe(BACKEND_FAIL_REASON);
    expect(payload.error).toBeUndefined();
    expect(result.isError).toBeUndefined();
  });

  test('backend pass → no re-probe, no reclassification', async () => {
    setup({ isLocalhost: true });
    mockPoll.mockResolvedValue(
      makeExecution({
        state: { outcome: 'pass', success: true, stepsTaken: 4, error: '' },
        verdict: { outcome: 'pass', reason: 'The View button is aligned correctly.' },
      }),
    );
    mockProbeTunnelHealth.mockResolvedValue(HEALTHY);

    const result = await testPageChangesHandler(localhostInput, ctx);

    // Only the pre-flight probe — a pass is never re-litigated.
    expect(mockProbeTunnelHealth).toHaveBeenCalledTimes(1);

    const payload = JSON.parse(result.content[0].text!);
    expect(payload.outcome).toBe('pass');
    expect(payload.error).toBeUndefined();
    expect(result.isError).toBeUndefined();
  });

  test('backend fail + DEBUGG_TUNNEL_* marker in the run evidence → reclassified even if the tunnel recovered (marker is the authority)', async () => {
    setup({ isLocalhost: true });
    mockPoll.mockResolvedValue(
      makeExecution({
        evidence: {
          actionTrace: [
            { step: 6, action: 'navigate', intent: 'Re-navigate to the graphs page', success: true },
            {
              step: 7,
              action: 'observe',
              intent: 'Page shows DEBUGG_TUNNEL_OFFLINE: the endpoint is offline',
              success: false,
            },
          ],
        },
      }),
    );
    // Tunnel answers again by the time we re-probe — but the run itself recorded
    // the interstitial, which is positive evidence it was down during the run.
    mockProbeTunnelHealth.mockResolvedValue(HEALTHY);

    const result = await testPageChangesHandler(localhostInput, ctx);

    const payload = JSON.parse(result.content[0].text!);
    expect(payload.error).toBe('TunnelOfflineDuringRun');
    expect(payload).not.toHaveProperty('failureCategory');
    expect(payload.detail.tunnelErrorCode).toBe('DEBUGG_TUNNEL_OFFLINE');
    expect(payload.backendVerdict).toEqual({ outcome: 'fail', reason: BACKEND_FAIL_REASON });
    expect(result.isError).toBe(true);
  });
});

/**
 * REGRESSION debugg_ai_mcp-4bui — the re-probe arm launders a genuine UI 'fail'
 * into an infrastructure excuse.
 *
 * The re-probe answers "is the tunnel healthy NOW?". We were using that answer
 * to assert "the tunnel was dead DURING THE RUN". Those are different
 * questions, and the gap between them is where a real UI failure gets buried.
 *
 * WHY THE ORIGINAL SUITE MISSED THIS: it mocks probeTunnelHealth, and a mocked
 * probe is stipulated to be CORRECT. Every existing case reads "the probe says
 * unhealthy, therefore the tunnel is unhealthy" — which is exactly the
 * assumption under test. These tests deliberately encode a probe that is WRONG:
 * it reports unhealthy for a tunnel that demonstrably served the entire run.
 *
 * The fix: REQUIRE the DEBUGG_TUNNEL_* marker. The marker is positive evidence that
 * the remote browser actually hit OUR error page DURING the run — which is the
 * claim we are making. The probe is evidence about now, and is demoted to
 * corroboration. Per epic 56kd, only positive evidence justifies overriding the
 * backend's verdict.
 */
describe('testPageChangesHandler — the re-probe alone must never launder a genuine fail (bug 4bui)', () => {
  test('2aa14b0b: healthy run, genuine evidence-strictness fail, NO marker, probe flakes NETWORK_ERROR → relayed VERBATIM', async () => {
    setup({ isLocalhost: true });
    mockPoll.mockResolvedValue(makeHealthyRunGenuineFailExecution());
    // Pre-flight passed (the tunnel was up, and stayed up for the whole run).
    // The post-run probe is simply WRONG here — it is the k6yq DNS flake. The
    // real 2aa14b0b probed after its upstream was killed 2.78s post-completion;
    // either way the probe describes a moment the run had already ended.
    mockProbeTunnelHealth
      .mockResolvedValueOnce(HEALTHY)
      .mockResolvedValueOnce(PROBE_FLAKE_NETWORK_ERROR);

    const result = await testPageChangesHandler(localhostInput, ctx);
    const payload = JSON.parse(result.content[0].text!);

    // The backend's honest verdict must survive completely untouched.
    expect(payload.outcome).toBe('fail');
    expect(payload.reason).toBe(EVIDENCE_STRICTNESS_REASON);

    // No laundering: none of the infrastructure apparatus may appear.
    expect(payload.error).toBeUndefined();
    expect(payload.backendVerdict).toBeUndefined();
    expect(result.isError).toBeUndefined();

    // The run's own evidence is relayed, so the caller can see the browser
    // reached the real app.
    expect(payload.actionTrace[0].intent).toContain("text_visible('View Report') — matched");
  });

  test('probe sees a marker NOW but the run recorded none → the probe\'s marker is not run evidence, relayed VERBATIM', async () => {
    setup({ isLocalhost: true });
    mockPoll.mockResolvedValue(makeHealthyRunGenuineFailExecution());
    // This is 2aa14b0b's literal kill sequence: the tunnel died AFTER the run
    // completed, so a probe now genuinely sees our interstitial. That is a
    // true statement about NOW and says nothing about the run window. The
    // browser never saw this page — the run's trace proves it reached the app.
    mockProbeTunnelHealth.mockResolvedValueOnce(HEALTHY).mockResolvedValueOnce(DEAD_TUNNEL);

    const result = await testPageChangesHandler(localhostInput, ctx);
    const payload = JSON.parse(result.content[0].text!);

    expect(payload.outcome).toBe('fail');
    expect(payload.reason).toBe(EVIDENCE_STRICTNESS_REASON);
    expect(payload.error).toBeUndefined();
    expect(payload.backendVerdict).toBeUndefined();
    expect(result.isError).toBeUndefined();
  });

  test('a WRONG probe cannot move the verdict: flaky and healthy probes yield an identical payload', async () => {
    // The property, stated directly: with no marker, the probe's answer is not
    // an input to the verdict. A suite that only ever mocks a CORRECT probe
    // cannot express this.
    const run = async (postRunProbe: unknown) => {
      jest.clearAllMocks();
      setup({ isLocalhost: true });
      mockPoll.mockResolvedValue(makeHealthyRunGenuineFailExecution());
      mockProbeTunnelHealth
        .mockResolvedValueOnce(HEALTHY)
        .mockResolvedValueOnce(postRunProbe as any);
      const result = await testPageChangesHandler(localhostInput, ctx);
      return JSON.parse(result.content[0].text!);
    };

    const withFlake = await run(PROBE_FLAKE_NETWORK_ERROR);
    const withHealthy = await run(HEALTHY);

    // `timings` are wall-clock measurements and legitimately differ between runs.
    delete (withFlake as any).timings; delete (withHealthy as any).timings;
    expect(withFlake).toEqual(withHealthy);
    expect(withFlake.outcome).toBe('fail');
    expect(withFlake.reason).toBe(EVIDENCE_STRICTNESS_REASON);
  });

  test('probe TIMEOUT + no marker → relayed VERBATIM (an unanswered probe is not evidence of a mid-run death)', async () => {
    setup({ isLocalhost: true });
    mockPoll.mockResolvedValue(makeHealthyRunGenuineFailExecution());
    mockProbeTunnelHealth
      .mockResolvedValueOnce(HEALTHY)
      .mockResolvedValueOnce({ healthy: false, code: 'TIMEOUT', detail: 'timed out after 5000ms', elapsedMs: 5000 });

    const result = await testPageChangesHandler(localhostInput, ctx);
    const payload = JSON.parse(result.content[0].text!);

    expect(payload.outcome).toBe('fail');
    expect(payload.reason).toBe(EVIDENCE_STRICTNESS_REASON);
    expect(payload.error).toBeUndefined();
    expect(payload.backendVerdict).toBeUndefined();
    expect(result.isError).toBeUndefined();
  });
});

describe('testPageChangesHandler — a tunnel the run proves dead is evicted (bead 0u77)', () => {
  async function run(marker: string | undefined, after: Record<string, any>) {
    setup({ isLocalhost: true });
    mockPoll.mockResolvedValue(
      makeExecution(marker ? { errorMessage: `Page shows ${marker}` } : {}),
    );
    mockProbeTunnelHealth.mockResolvedValueOnce(HEALTHY).mockResolvedValueOnce(after);
    const result = await testPageChangesHandler(localhostInput, ctx);
    return JSON.parse(result.content[0].text!);
  }

  test.each(['DEBUGG_TUNNEL_OFFLINE', 'DEBUGG_TUNNEL_UNKNOWN'])('%s and still unreachable → evicted once', async (marker) => {
    const payload = await run(marker, DEAD_TUNNEL);
    expect(payload.error).toBe('TunnelOfflineDuringRun');
    expect(mockMarkTunnelDead).toHaveBeenCalledTimes(1);
    expect(mockMarkTunnelDead).toHaveBeenCalledWith('tid-abc');
  });

  test('upstream refused: reclassified, but the live tunnel is kept', async () => {
    const payload = await run('DEBUGG_TUNNEL_UPSTREAM_REFUSED', DEAD_TUNNEL);
    expect(payload.error).toBe('TunnelOfflineDuringRun');
    expect(mockMarkTunnelDead).not.toHaveBeenCalled();
  });

  test('marker but the tunnel has recovered → kept', async () => {
    await run('DEBUGG_TUNNEL_OFFLINE', HEALTHY);
    expect(mockMarkTunnelDead).not.toHaveBeenCalled();
  });

  test('unreachable afterwards but the run recorded no marker → kept', async () => {
    const payload = await run(undefined, DEAD_TUNNEL);
    expect(payload.outcome).toBe('fail');
    expect(mockMarkTunnelDead).not.toHaveBeenCalled();
  });
});
