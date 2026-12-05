/**
 * Post-run tunnel fault handling for check_app_in_browser.
 */

import { probeTunnelHealth, extractTunnelErrorCode } from '../utils/localReachability.js';
import type { TunnelHealthProbeResult } from '../utils/localReachability.js';
import { disposeTunnelAfterRun } from '../utils/tunnelDisposition.js';
import { Logger } from '../utils/logger.js';

const logger = new Logger({ module: 'pageChangesTunnelFault' });

export interface TunnelFault {
  probe?: TunnelHealthProbeResult;
  tunnelErrorCode?: string;
}

// Bug z15n: scan run evidence for the tunnel server's interstitial marker. It is a
// stable, recognizable string the REMOTE BROWSER saw — positive evidence that it
// hit our tunnel's error page rather than the user's app. Non-string parts are
// serialized (the action trace is the usual carrier); a part we can't serialize
// is simply skipped — it is not evidence either way.
function findTunnelErrorMarker(parts: unknown[]): string | undefined {
  for (const part of parts) {
    if (part === undefined || part === null || part === '') continue;
    let text: string;
    try {
      text = typeof part === 'string' ? part : JSON.stringify(part) ?? '';
    } catch {
      continue;
    }
    const code = extractTunnelErrorCode(text);
    if (code) return code;
  }
  return undefined;
}

// The pre-flight probe proves the tunnel was alive when we handed it to
// the remote browser — it can still die mid-run. When it does, the browser
// lands on the tunnel server's DEBUGG_TUNNEL_* interstitial and the backend, which only sees
// "the page didn't contain what I was asked about", returns a normal 'fail'
// whose reason blames the USER'S page for OUR dead tunnel (execution
// a8f07747: 217s, 7 steps, failureCategory 'fail').
//
// THE MARKER IS REQUIRED (bug 4bui). Reclassifying overrides the backend's
// verdict, so it demands positive evidence of the claim we are actually
// making: that the remote browser hit OUR error page DURING THE RUN. Only
// the DEBUGG_TUNNEL_* marker recorded BY the run is evidence of that.
//
// The re-probe is NOT such evidence and can no longer trigger this on its
// own. It answers a different question — "is the tunnel healthy NOW?" —
// and we were using its answer to assert something about the run window.
// That laundered a genuine UI failure into an infrastructure excuse:
// execution 2aa14b0b completed 2.78s BEFORE its upstream was killed (tunnel
// alive for 100% of the run, no marker, an honest evidence-strictness
// verdict) and we still stamped it TunnelOfflineDuringRun. Worse, the probe
// independently returned a FALSE NETWORK_ERROR on healthy servers ~1 in 5
// runs (bug k6yq), so the false positive was reachable with nothing
// whatsoever wrong. (k6yq is now fixed: the cause was not the suspected DNS
// race but a connection-level flake against a freshly created
// tunnel, which probeTunnelHealth now retries. The marker requirement
// stands on its own regardless — the probe never decides this.)
//
// Requiring the marker loses no coverage: a real mid-run death fires BOTH
// arms (live-confirmed — re-probe NETWORK_ERROR *and* an endpoint-gone marker),
// so the marker alone still catches it. The probe is kept purely as
// CORROBORATION in `detail` — it tells the caller whether the tunnel is
// still down now or has since recovered. Per epic 56kd ("relay honestly,
// invent nothing"), asserting an infrastructure fault we did not observe
// during the run is the relay inventing a cause.
export async function detectTunnelFault(args: {
  outcome: string | null | undefined;
  /** Everything the run recorded that could carry the interstitial. */
  evidence: unknown[];
  ctx: { isLocalhost: boolean; tunnelId?: string; targetUrl?: string };
  originalUrl: string;
  executionUuid: string;
}): Promise<TunnelFault | undefined> {
  const { outcome, evidence, ctx, originalUrl, executionUuid } = args;
  if (outcome !== 'fail' || !ctx.isLocalhost || !ctx.tunnelId || !ctx.targetUrl) return undefined;

  const marker = findTunnelErrorMarker(evidence);
  // probeTunnelHealth never throws by contract; guard anyway — a probe we
  // couldn't run is NOT evidence of a fault. Corroboration only: its result
  // never decides whether we reclassify, only what we report alongside it.
  const probe = await probeTunnelHealth(ctx.targetUrl).catch(() => undefined);
  if (!marker) {
    if (probe && !probe.healthy) {
      // Deliberately NOT reclassifying. The tunnel looks unhealthy now, but
      // the run recorded no tunnel interstitial, so we have no evidence the
      // browser ever saw one — the tunnel most likely died after the run (or
      // the probe flaked). Relay the backend's verdict and log the tension.
      logger.info(
        `Post-run tunnel re-probe for ${executionUuid} was unhealthy (${probe.code}) but the run ` +
        'recorded no DEBUGG_TUNNEL_* marker, so the browser reached the app during the run. Relaying ' +
        "the backend's verdict verbatim rather than blaming the tunnel.",
      );
    }
    return undefined;
  }

  logger.warn(
    `Reclassifying backend 'fail' as an infrastructure fault for ${executionUuid}: ` +
    `the run recorded ${marker} (re-probe now: ` +
    `${probe ? (probe.healthy ? 'healthy — tunnel has since recovered' : probe.code) : 'unavailable'})`,
  );
  disposeTunnelAfterRun({ marker, probe, tunnelId: ctx.tunnelId, originalUrl });
  return { probe, tunnelErrorCode: marker };
}

// Bug z15n: the run itself recorded our tunnel's DEBUGG_TUNNEL_* interstitial,
// so its 'fail' describes our error page, not the user's app. That is an
// MCP-observed fact, so the MCP may state it: outcome 'error', a reason
// built from the marker and the probe result, the backend's own verdict kept
// verbatim under `backendVerdict`. No commentary on top.
export function applyTunnelFault(
  responsePayload: Record<string, any>,
  tunnelFault: TunnelFault,
  verdict: { outcome?: string | null; reason?: string },
): void {
  const { probe, tunnelErrorCode } = tunnelFault;
  responsePayload.backendVerdict = { outcome: verdict.outcome, reason: verdict.reason };
  responsePayload.outcome = 'error';
  responsePayload.error = 'TunnelOfflineDuringRun';
  const probeFact = probe
    ? probe.healthy
      ? 'post-run tunnel probe: reachable'
      : `post-run tunnel probe: ${probe.code}${probe.status ? ` (HTTP ${probe.status})` : ''}`
    : 'post-run tunnel probe: not run';
  responsePayload.reason = `The run recorded the tunnel error page ${tunnelErrorCode}; ${probeFact}.`;
  responsePayload.detail = {
    tunnelErrorCode,
    probeCode: probe?.code,
    probeStatus: probe?.status,
    probeHealthy: probe?.healthy,
    probeElapsedMs: probe?.elapsedMs,
  };
}
