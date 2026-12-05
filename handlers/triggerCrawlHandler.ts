/**
 * Trigger Crawl Handler
 *
 * Executes the Raw Crawl Workflow Template via the 4-step pattern shared with
 * testPageChangesHandler:
 *   find template → provision tunnel if localhost → execute → poll → result
 *
 * Unlike check_app_in_browser, a crawl does NOT return pass/fail — it returns
 * the execution status + metadata. The backend's job is to explore the app
 * and populate the project knowledge graph; this handler just triggers it
 * and reports back what happened.
 */

import { buildDevRunContext } from '../utils/devRunContext.js';
import { browserSizeContext, pickBrowserSize } from '../utils/browserSize.js';
import {
  TriggerCrawlInput,
  ToolResponse,
  ToolContext,
  ProgressCallback,
} from '../types/index.js';
import { config } from '../config/index.js';
import { adaptVerdict } from '../services/verdictAdapter.js';
import { Logger } from '../utils/logger.js';
import { handleExternalServiceError } from '../utils/errors.js';
import { DebuggAIServerClient } from '../services/index.js';
import { TunnelProvisionError, type TunnelProvision } from '../services/tunnels.js';
import { disposeUnhealthyTunnel } from '../utils/tunnelDisposition.js';
import { probeLocalPort, probeTunnelHealth } from '../utils/localReachability.js';
import { extractLocalhostPort } from '../utils/urlParser.js';
import {
  resolveTargetUrl,
  buildContext,
  findExistingTunnel,
  ensureTunnel,
  acquirePortRoute,
  releasePortRoute,
  sanitizeResponseUrls,
  touchTunnelById,
} from '../utils/tunnelContext.js';
import { randomUUID } from 'node:crypto';
import { getCachedTemplateUuid, getCachedProjectUuid, invalidateTemplateCache } from '../utils/handlerCaches.js';
import { detectLocalGitRef, detectRepoName } from '../utils/gitContext.js';
import { getCrawlTemplateSlug } from '../services/workflows.js';
import { isTransientWorkflowError, transientReasonTag } from '../utils/transientErrors.js';
import { Telemetry, TelemetryEvents } from '../utils/telemetry.js';
import { projectRequiredMessage, projectLookupFailedPayload } from '../utils/projectRequired.js';

const logger = new Logger({ module: 'triggerCrawlHandler' });

// Bead kbo9: same env-driven retry budget as testPageChangesHandler (kbxy).
function getMaxTransientRetries(): number {
  const raw = process.env.DEBUGGAI_TRANSIENT_RETRIES;
  if (raw === undefined || raw === '') return 1;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return 1;
  return Math.min(n, 3);
}

export async function triggerCrawlHandler(
  input: TriggerCrawlInput,
  context: ToolContext,
  rawProgressCallback?: ProgressCallback,
): Promise<ToolResponse> {
  const startTime = Date.now();
  logger.toolStart('trigger_crawl', input);

  // Bead 0bq: progress circuit-breaker — see testPageChangesHandler for rationale.
  let progressDisabled = false;
  const progressCallback: ProgressCallback | undefined = rawProgressCallback
    ? async (update) => {
        if (progressDisabled) return;
        try {
          await rawProgressCallback(update);
        } catch (err) {
          progressDisabled = true;
          logger.warn('Progress emission failed; disabling further emissions for this request', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    : undefined;

  const client = new DebuggAIServerClient(config.api.key);
  await client.init();

  const originalUrl = resolveTargetUrl(input);
  let ctx = buildContext(originalUrl);
  let provision: TunnelProvision | undefined;

  // Bead 56kd.7: cancellation is driven by the MCP request/transport lifecycle
  // (context.signal), NOT process.stdin. The SDK aborts context.signal when the
  // client cancels the call OR the transport closes — e.g. an HTTP client drops
  // the connection. Under the stateless HTTP transport that is the ONLY signal
  // we get: stdin is not the transport, so the old stdin 'close' listener never
  // fired and a dropped client kept polling for up to ~10 min. Wiring to
  // context.signal cancels the poll immediately (parity with 56kd.5).
  // Unique per-call id for the shared port-route lock's holder bookkeeping (§2.4).
  const callId = randomUUID();

  const abortController = new AbortController();
  const onAbort = () => {
    abortController.abort();
    progressDisabled = true; // client is gone — stop emitting
  };
  const requestSignal = context.signal;
  if (requestSignal) {
    if (requestSignal.aborted) onAbort();
    else requestSignal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    // --- Project: resolve BEFORE any tunnel (platform-xmkv) ---
    // The backend requires a project; failing here costs nothing, failing after
    // provisioning leaves a billed tunnel behind and surfaces as a raw backend
    // "Missing required field(s) in context_data: project_id" that names no
    // tool parameter. Precedence: projectUuid > a named environment (it belongs
    // to one project, the backend resolves it) > repoName > the git checkout.
    let projectUuid: string | undefined = input.projectUuid;
    let lookupError: unknown;
    const repoName = input.repoName || detectRepoName();
    if (!projectUuid && !input.environmentId && repoName) {
      projectUuid = await getCachedProjectUuid(repoName, async (repo) => {
        try {
          return await client.findProjectByRepoName(repo);
        } catch (err) {
          logger.warn(`Failed to look up project for repo "${repo}": ${err}`);
          lookupError = err;
          return null;
        }
      });
    }
    if (!projectUuid && !input.environmentId && lookupError !== undefined && repoName) {
      // The lookup FAILED — not "no project linked" (platform-y2ob.4).
      const payload = projectLookupFailedPayload(repoName, lookupError);
      logger.warn(`trigger_crawl: ${payload.message}`);
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: true };
    }
    if (!projectUuid && !input.environmentId) {
      const payload = {
        error: 'ProjectRequired',
        message: projectRequiredMessage(repoName),
      };
      logger.warn(`trigger_crawl: ${payload.message}`);
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: true };
    }

    // --- Tunnel: reuse existing or provision a fresh one ---
    if (ctx.isLocalhost) {
      // Bead 1om: pre-flight local port probe BEFORE provision/tunnel/backend.
      const localPort = extractLocalhostPort(ctx.originalUrl);
      if (typeof localPort === 'number') {
        const probe = await probeLocalPort(localPort);
        if (!probe.reachable) {
          const payload = {
            error: 'LocalServerUnreachable',
            message: `No server listening on 127.0.0.1:${localPort}.`,
            detail: { port: localPort, probeCode: probe.code, probeDetail: probe.detail, elapsedMs: probe.elapsedMs },
          };
          logger.warn(`Pre-flight port probe failed for ${ctx.originalUrl}: ${probe.code} in ${probe.elapsedMs}ms`);
          return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: true };
        }
      }

      if (config.devMode) {
        // Dev mode: local backend can reach localhost directly — no tunnel needed.
        logger.info(`trigger_crawl: dev mode — using localhost URL directly: ${ctx.originalUrl}`);
      } else {
        if (progressCallback) {
          await progressCallback({ progress: 1, total: 4, message: 'Provisioning secure tunnel for localhost...' });
        }

        const reused = findExistingTunnel(ctx);
        if (reused) {
          ctx = reused;
        } else {
          let tunnel;
          try {
            tunnel = await client.tunnels!.provisionWithRetry();
          } catch (provisionError) {
            const msg = provisionError instanceof Error ? provisionError.message : String(provisionError);
            const diag = provisionError instanceof TunnelProvisionError ? ` ${provisionError.diagnosticSuffix()}` : '';
            throw new Error(`Failed to provision tunnel for ${ctx.originalUrl}: ${msg}${diag}`);
          }
          provision = tunnel;
          ctx = await ensureTunnel(
            ctx,
            tunnel.tunnelKey,
            tunnel.tunnelId,
            tunnel.keyId,
            () => client.tunnels!.revoke(tunnel),
            tunnel,
          );
        }

        // §2.4: acquire this session's shared Caddy route for our port BEFORE
        // probing/dispatching — trigger_crawl polls (pollExecution below) for
        // the full duration real backend traffic can occur, exactly like
        // check_app_in_browser/probe_page, so it holds this lock for the
        // whole call, not just the repoint (verified: it is NOT a
        // fire-and-forget exception — only run_test_suite is, §2.3).
        ctx = await acquirePortRoute(ctx, {
          callId,
          signal: abortController.signal,
          onWaitProgress: progressCallback
            ? async (info) => {
                await progressCallback({
                  progress: 1,
                  total: 4,
                  message: `Waiting for shared tunnel — port ${info.blockingPort} is in use (waited ${Math.round(info.waitedMs / 1000)}s)...`,
                });
              }
            : undefined,
        });

        // Bead 1om: post-tunnel health check — verify traffic actually flows.
        if (ctx.targetUrl) {
          const health = await probeTunnelHealth(ctx.targetUrl);
          if (!health.healthy) {
            const payload = {
              error: 'TunnelTrafficBlocked',
              message: `Tunnel established; a request through it to 127.0.0.1:${extractLocalhostPort(ctx.originalUrl)} failed: ${health.detail ?? health.code}.`,
              detail: {
                code: health.code,
                status: health.status,
                tunnelErrorCode: health.tunnelErrorCode,
                elapsedMs: health.elapsedMs,
              },
            };
            logger.warn(`Tunnel health probe failed for ${ctx.targetUrl}: ${health.code} ${health.tunnelErrorCode ?? ''} in ${health.elapsedMs}ms`);
            // Evict ONLY on a code proving the endpoint is gone; every other failure
            // keeps the tunnel we are already paying for, because a teardown+
            // re-provision costs two billed hours and this probe cannot tell a dead
            // endpoint from a transient edge flake. See utils/tunnelDisposition.ts.
            disposeUnhealthyTunnel({ health, tunnelId: ctx.tunnelId, originalUrl: ctx.originalUrl });
            // Don't revoke the key on either branch: if we evicted, markTunnelDead's
            // owned path already revokes it; if we kept the tunnel, the key is that
            // live tunnel's own credential and revoking it would kill what we just
            // decided to preserve.
            provision = undefined;
            return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: true };
          }
        }
      }
    }

    // --- Find the crawl workflow template (cached across calls) ---
    if (progressCallback) {
      await progressCallback({ progress: 2, total: 4, message: 'Locating crawl workflow template...' });
    }

    // Pin dispatch to the stable slug (bead 56kd.8) — no fuzzy name resolution.
    // Cache key = the slug so the key and the lookup can never drift apart.
    const templateSlug = getCrawlTemplateSlug();
    const templateUuid = await getCachedTemplateUuid(templateSlug, async () => {
      return client.workflows!.findTemplateBySlug(templateSlug);
    });
    if (!templateUuid) {
      throw new Error(`Crawl workflow template not found (slug "${templateSlug}").`);
    }

    // --- Build contextData + env ---
    const contextData: Record<string, any> = {
      targetUrl: ctx.targetUrl ?? ctx.originalUrl,
      ...browserSizeContext(input.browserSize),
    };
    if (projectUuid) contextData.projectId = projectUuid;
    contextData.headless = true; // D7: the MCP always runs headless — no opt-out.
    contextData.devRun = await buildDevRunContext({ targetUrl: input.url });
    if (typeof input.timeoutSeconds === 'number') contextData.timeoutSeconds = input.timeoutSeconds;

    // sentinal-lwtaw.13 (MCP side): the TRIGGER POINT owns the git fact. Attach
    // the LOCAL checkout's branch + commit so the backend mints a git-backed
    // Atlas version for this crawl — SAME snake_case contextData keys the
    // PR-webhook path reads (commit_sha, branch). Best-effort + non-fatal:
    // detectLocalGitRef never throws and a non-git target attaches nothing
    // (honest no-git) and still crawls. Keys are set ONLY when present so we
    // never fabricate a ref.
    const gitRef = await detectLocalGitRef();
    if (gitRef.commitSha) contextData.commit_sha = gitRef.commitSha;
    if (gitRef.branch) contextData.branch = gitRef.branch;

    const env: Record<string, any> = {};
    if (input.environmentId) env.environmentId = input.environmentId;
    if (input.credentialId) env.credentialId = input.credentialId;
    if (input.credentialRole) env.credentialRole = input.credentialRole;
    if (input.username) env.username = input.username;
    if (input.password) env.password = input.password;

    // --- Execute ---
    if (progressCallback) {
      await progressCallback({ progress: 3, total: 4, message: 'Queuing crawl execution...' });
    }

    // --- Execute + Poll (with bounded retry on transient errors, bead kbo9) ---
    const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);
    const MAX_RETRIES = getMaxTransientRetries();

    let executeResponse: import('../services/workflows.js').WorkflowExecuteResponse | undefined;
    let executionUuid = '';
    let finalExecution: import('../services/workflows.js').WorkflowExecution | undefined;
    let attempt = 0;

    while (true) {
      attempt++;

      if (attempt > 1) {
        Telemetry.capture(TelemetryEvents.WORKFLOW_TRANSIENT_RETRY, {
          tool: 'trigger_crawl',
          attempt,
          reason: transientReasonTag(finalExecution),
          previousExecutionId: executionUuid,
          previousErrorMessage: finalExecution?.errorMessage?.slice(0, 200),
          previousStateError: finalExecution?.state?.error?.slice(0, 200),
        });
        if (progressCallback) {
          await progressCallback({
            progress: 3, total: 4,
            message: `Transient backend error — retrying crawl (attempt ${attempt}/${MAX_RETRIES + 1})...`,
          });
        }
        await new Promise(r => setTimeout(r, 1000 * (attempt - 1)));
      }

      executeResponse = await client.workflows!.executeWorkflow(
        templateUuid,
        contextData,
        Object.keys(env).length > 0 ? env : undefined,
      );
      executionUuid = executeResponse.executionUuid;
      logger.info(`Crawl execution queued: ${executionUuid}${attempt > 1 ? ` (retry ${attempt - 1}/${MAX_RETRIES})` : ''}`);

      // --- Poll ---
      // Bead 0bq: emit the final progress (4/4 "Complete:...") INSIDE onUpdate
      // when terminal status detected, so there's no post-resolve emission that
      // could race the response and cause stale-progressToken transport tear-down.
      finalExecution = await client.workflows!.pollExecution(executionUuid, async (exec) => {
        if (ctx.tunnelId) touchTunnelById(ctx.tunnelId);
        if (!progressCallback) return;
        const nodeCount = (exec.nodeExecutions ?? []).length;
        if (TERMINAL_STATUSES.has(exec.status)) {
          await progressCallback({
            progress: 4, total: 4,
            message: `Crawl ${exec.status} (${nodeCount} nodes)`,
          });
          return;
        }
        await progressCallback({
          progress: 4, total: 4,
          message: `Crawl ${exec.status} (${nodeCount} nodes)`,
        });
      }, abortController.signal);

      if (attempt > MAX_RETRIES) break;
      if (!isTransientWorkflowError(finalExecution)) break;
      logger.warn(
        `Transient backend error detected on crawl (${transientReasonTag(finalExecution) ?? 'unknown'}) — ` +
        `retrying (attempt ${attempt + 1}/${MAX_RETRIES + 1})`,
      );
    }

    const duration = Date.now() - startTime;
    const nodes = finalExecution.nodeExecutions ?? [];

    // --- Format response ---
    const responsePayload: Record<string, any> = {
      executionId: executionUuid,
      status: finalExecution.status,
      targetUrl: ctx.originalUrl,
      durationMs: finalExecution.durationMs ?? duration,
    };
    // THE run verdict (platform-4cvj.72): the backend's recorded `verdict`, through
    // the same adaptVerdict path check_app_in_browser uses — never the raw
    // `state.outcome` (the run's internal record), which can say pass for a run
    // the verdict calls error. No verdict yet (still running) -> outcome null.
    const relay = adaptVerdict(finalExecution);
    responsePayload.outcome = relay.outcome;
    if (relay.skipped) {
      // platform-98fv.16: the run never attempted a test — no verdict, the
      // backend's recorded reason verbatim.
      responsePayload.skipped = true;
      if (relay.skipReason) responsePayload.skipReason = relay.skipReason;
    } else if (relay.outcome === 'error' && relay.reason) {
      const backendReason = typeof finalExecution.verdict?.reason === 'string'
        && finalExecution.verdict.reason.trim() !== '';
      if (backendReason || !finalExecution.errorMessage) responsePayload.reason = relay.reason;
    }
    if (finalExecution.errorMessage) responsePayload.errorMessage = finalExecution.errorMessage;
    if (finalExecution.errorInfo) responsePayload.errorInfo = finalExecution.errorInfo;
    if (executeResponse.resolvedEnvironmentId) responsePayload.resolvedEnvironmentId = executeResponse.resolvedEnvironmentId;
    if (executeResponse.resolvedCredentialId) responsePayload.resolvedCredentialId = executeResponse.resolvedCredentialId;
    // Backend release 2026-04-25: browser_session block on execution detail.
    // Crawl runs through the same browser pipeline, so the field is populated
    // here too. Pass through verbatim (presigned S3 URLs).
    if (finalExecution.browserSession) {
      responsePayload.browserSession = finalExecution.browserSession;
    }

    Object.assign(responsePayload, pickBrowserSize(finalExecution));

    // Node output, relayed under the backend's own keys. Only the listed keys,
    // and only when the node reported them: a missing count is absent, never a
    // fabricated 0 / '' that reads as "the backend said zero".
    const pick = (src: Record<string, any> | undefined, keys: string[]) => {
      if (!src) return undefined;
      const out: Record<string, any> = {};
      for (const k of keys) if (src[k] !== undefined && src[k] !== null) out[k] = src[k];
      return out;
    };
    const crawlSummary = pick(nodes.find(n => n.nodeType === 'surfer.crawl')?.outputData, [
      'pagesDiscovered', 'actionsExecuted', 'stepsTaken', 'transitionsRecorded',
      'knowledgeGraphStates', 'success', 'error',
    ]);
    if (crawlSummary) responsePayload.crawlSummary = crawlSummary;
    const knowledgeGraph = pick(nodes.find(n => n.nodeType === 'knowledge_graph.import')?.outputData, [
      'skipped', 'reason', 'edgesImported', 'statesImported', 'knowledgeGraphId', 'importErrors',
    ]);
    if (knowledgeGraph) responsePayload.knowledgeGraph = knowledgeGraph;

    logger.toolComplete('trigger_crawl', duration);
    // Bead 0bq: final progress is emitted INSIDE pollExecution's onUpdate when
    // terminal status is detected. Emitting it here would race the response
    // and could cause stale-progressToken transport tear-down.

    const sanitizedPayload = sanitizeResponseUrls(responsePayload, ctx);
    return {
      content: [{ type: 'text', text: JSON.stringify(sanitizedPayload, null, 2) }],
    };
  } catch (error) {
    const duration = Date.now() - startTime;
    logger.toolError('trigger_crawl', error as Error, duration);
    if (error instanceof Error && (error.message.includes('not found') || error.message.includes('401'))) {
      invalidateTemplateCache();
    }
    throw handleExternalServiceError(error, 'DebuggAI', 'crawl execution');
  } finally {
    if (requestSignal) requestSignal.removeEventListener('abort', onAbort);
    // §2.4: release this call's claim on the shared port route (no-op if we
    // never acquired one).
    releasePortRoute(ctx);
    // Tunnel intentionally NOT torn down (reuse path per bead vwd).
    // If tunnel creation failed after key provision, revoke the orphaned key.
    if (!ctx.tunnelId && provision) {
      const orphan = provision;
      client.tunnels!.revoke(orphan).catch(err =>
        logger.warn(`Failed to revoke unused tunnel ${orphan.tunnelId}: ${err}`),
      );
    }
  }
}
