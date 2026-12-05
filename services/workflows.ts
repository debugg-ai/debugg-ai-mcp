/**
 * Workflows Service
 * 4-step integration: find template → execute → poll → result
 */

import { AxiosTransport } from '../utils/axiosTransport.js';
import { Telemetry, TelemetryEvents } from '../utils/telemetry.js';
import { logger } from '../utils/logger.js';
import { redactRunSecrets } from '../utils/redactRunSecrets.js';

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);
// Exponential backoff polling: short executions (10-15s crawls) detect terminal
// status quickly via the early polls; long executions (60-150s browser runs)
// avoid hammering the backend with 20+ roundtrips. Cap at 5s so we never wait
// more than 5s past terminal-state achievement.
const MAX_CONSECUTIVE_POLL_FAILURES = 5;

/** Network-class (no response), 5xx, 408 and 429 are worth another poll; any other 4xx is a real answer. */
function isTransientPollError(err: unknown): boolean {
  const e = err as { statusCode?: number; networkCode?: string } | null;
  const status = e?.statusCode;
  if (typeof status === 'number') return status >= 500 || status === 408 || status === 429;
  return true; // no status: network-class error (message-only), as axiosTransport shapes it
}

const POLL_INTERVAL_INITIAL_MS = 1000;
const POLL_INTERVAL_MAX_MS = 5000;
const POLL_BACKOFF_MULTIPLIER = 1.5;
const EXECUTION_TIMEOUT_MS = 10 * 60 * 1000; // 10 min
// A run that is still non-terminal with ZERO agent steps this long after we
// started polling is not "slow", it is wedged (e.g. the backend brain never
// initialised, so the agent loop never starts). Stop waiting and say so rather
// than burning the full run budget. Override with DEBUGGAI_NO_PROGRESS_TIMEOUT_MS.
const DEFAULT_NO_PROGRESS_TIMEOUT_MS = 4 * 60 * 1000;
const noProgressTimeoutMs = (): number => {
  const n = Number(process.env.DEBUGGAI_NO_PROGRESS_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_NO_PROGRESS_TIMEOUT_MS;
};

/**
 * Stable dispatch slugs for the three MCP browser workflows (bug clka /
 * bead 56kd.8). All three handlers pin to a STABLE slug so a backend
 * display-name change (or template rework) never breaks dispatch — the
 * fuzzy name-substring fallback is fully retired now that the backend does
 * server-side `?slug=` exact matching (contract sentinal-k8x1f.11).
 *
 * Each is env-overridable to pin a different slug without a code change.
 */
export const EVAL_TEMPLATE_SLUG = 'flow/e2es/app-eval';                       // check_app_in_browser
export const PAGE_PROBE_TEMPLATE_SLUG = 'flow/tools/probe';                   // probe_page
export const LOCAL_BROWSE_TEMPLATE_SLUG = 'flow/tools/browse';              // check_app_in_browser browser:'local' (sense/think/act brain)
export const RAW_CRAWL_TEMPLATE_SLUG = 'crawl-execution-workflow-template';   // trigger_crawl

/** The slug the eval-template dispatch pins to (env-overridable). */
export function getEvalTemplateSlug(): string {
  return process.env.DEBUGGAI_EVAL_TEMPLATE || EVAL_TEMPLATE_SLUG;
}

/** The slug a local-executor check pins to: the browser_use brain cannot drive a local executor (env-overridable). */
export function getLocalBrowseTemplateSlug(): string {
  return process.env.DEBUGGAI_LOCAL_TEMPLATE || LOCAL_BROWSE_TEMPLATE_SLUG;
}

/** The slug the page-probe dispatch pins to (env-overridable). */
export function getPageProbeTemplateSlug(): string {
  return process.env.DEBUGGAI_PROBE_TEMPLATE || PAGE_PROBE_TEMPLATE_SLUG;
}

/** The slug the raw-crawl dispatch pins to (env-overridable). */
export function getCrawlTemplateSlug(): string {
  return process.env.DEBUGGAI_CRAWL_TEMPLATE || RAW_CRAWL_TEMPLATE_SLUG;
}

export interface WorkflowTemplate {
  uuid: string;
  name: string;
  description: string;
  isTemplate: boolean;
  isActive: boolean;
  // Stable dispatch identifier (bug clka). Backend contract sentinal-k8x1f.8
  // exposes this on template results so the MCP can pin to the slug instead of
  // a mutable display name. Optional until that backend deploy lands.
  slug?: string;
}

export interface NodeExecution {
  nodeId: string;
  nodeName?: string;
  nodeType: string;
  status: string;
  outputData?: Record<string, any>;
  inputData?: Record<string, any>;
  executionOrder: number;
  executionTimeMs?: number;
  error?: string;
}

/**
 * Per-execution browser session metadata.
 *
 * Backend release 2026-04-25 added harUrl + consoleLogUrl as presigned S3
 * URLs alongside the existing recordingUrl. URLs are short-lived — refetch
 * the parent execution to renew.
 *
 * Backend follow-up 2026-04-26 (bead 3yw6) added per-artifact status fields
 * that disambiguate "not produced" from "produced and failed":
 *   harStatus / consoleLogStatus            — known values include 'downloaded',
 *                                             'not_available', 'failed', 'queued'
 *   harRedactionStatus / consoleLogRedactionStatus
 *                                           — known values include 'redacted',
 *                                             'redaction_failed'; null when not
 *                                             applicable (no auth headers, etc.)
 *
 * All fields are nullable. Until backend deploy lands, the new status fields
 * may be absent from older sessions.
 */
export interface BrowserSession {
  uuid?: string;
  status?: string;
  vncWsPath?: string | null;
  recordingUrl?: string | null;
  recordingStatus?: string | null;
  harUrl?: string | null;
  consoleLogUrl?: string | null;
  harStatus?: string | null;
  consoleLogStatus?: string | null;
  harRedactionStatus?: string | null;
  consoleLogRedactionStatus?: string | null;
}

export interface WorkflowExecution {
  uuid: string;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  state: {
    outcome: string;
    success: boolean;
    stepsTaken: number;
    error: string;
  } | null;
  // Backend explicit-verdict + budget + evidence contract (sentinal-k8x1f.2/
  // .3/.4). These are TOP-LEVEL siblings of `state` on the execution-detail
  // response, camelCased by axiosTransport. `verdict` is SINGULAR — distinct
  // from the pre-existing plural `verdicts` (RunVerdict array) and the raw
  // `outcome` string, neither of which the adapter reads. All optional until
  // the backend deploy lands; consumed via services/verdictAdapter.ts.
  // outcome null + skipped true: the run never attempted a test — no verdict
  // (platform-98fv.16); reason is then the recorded reason it did not.
  verdict?: { outcome?: string | null; reason?: string; skipped?: boolean } | null;
  // Derived from the SAME verdict as the headline outcome (sentinal-sk5sl.1), so
  // the two can never disagree within one payload. `passed` is null — not false —
  // for an inconclusive run: "could not determine" is not "failed".
  evaluation?: { passed?: boolean | null; outcome?: string | null; reason?: string } | null;
  budget?: { maxSteps?: number; usedSteps?: number } | null;
  evidence?: {
    screenshot?: string;
    actionTrace?: any[];
    // Every login the run performed — {username, source, submitted,
    // authenticated}, never a password. Lets a caller tell "the run used the
    // wrong account" apart from "the app rejected the right one".
    logins?: any[];
    // Set when the run named an account it could not resolve and declined to
    // substitute a different one: {reason, detail}.
    loginError?: { reason?: string; detail?: string };
    // The agent's own answer, when the run's deliverable IS the answer. Null on
    // runs that produced none. NOT the same as actionTrace[0].intent, which the
    // verify-gate rewrites when it contradicts the page.
    report?: string | null;
  } | null;
  // Client-side marker set by pollExecution when the 10-min poll deadline is
  // hit — signals the handler to shape a partial 'timeout' result (bead 56kd.3)
  // instead of the service throwing and discarding evidence.
  timedOut?: boolean;
  /** Facts the poll loop observed when ITS deadline expired (see pollExecution). */
  pollTimeout?: { elapsedMs?: number; pollCount?: number };
  /** Set by pollExecution when the run sat non-terminal with 0 agent steps past the no-progress limit. */
  stalled?: boolean;
  stall?: { elapsedMs?: number; pollCount?: number };
  errorMessage: string;
  errorInfo: { message?: string; failedNodeId?: string } | null;
  nodeExecutions: NodeExecution[];
  browserSession?: BrowserSession | null;
  /** Null unless a large cloud browser was asked for. ran null = not reported. */
  browserSize?: { requested: string; ran: string | null } | null;
}

export interface WorkflowEnv {
  environmentId?: string;
  credentialId?: string;
  credentialRole?: string;
  username?: string;
  password?: string;
}

export interface WorkflowExecuteResponse {
  executionUuid: string;
  resolvedEnvironmentId: string | null;
  resolvedCredentialId: string | null;
}

export interface WorkflowsService {
  findTemplateBySlug(slug: string): Promise<WorkflowTemplate | null>;
  findEvaluationTemplate(): Promise<WorkflowTemplate | null>;
  executeWorkflow(workflowUuid: string, contextData: Record<string, any>, env?: WorkflowEnv): Promise<WorkflowExecuteResponse>;
  getExecution(executionUuid: string): Promise<WorkflowExecution>;
  pollExecution(
    executionUuid: string,
    onUpdate?: (execution: WorkflowExecution) => Promise<void>,
    signal?: AbortSignal
  ): Promise<WorkflowExecution>;
  listExecutions(filters: { status?: string; projectId?: string; page: number; pageSize: number }): Promise<{ pageInfo: import('../utils/pagination.js').PageInfo; executions: any[] }>;
  cancelExecution(executionUuid: string): Promise<void>;
}

export const createWorkflowsService = (tx: AxiosTransport): WorkflowsService => {
  const service: WorkflowsService = {
    async findTemplateBySlug(slug: string): Promise<WorkflowTemplate | null> {
      // Pure server-side slug resolve (bead 56kd.8). The backend does an EXACT
      // `?slug=` match server-side (contract sentinal-k8x1f.11) and returns
      // exactly that template, so this is a single GET — NO page-walk, NO
      // client-side name/slug filtering, NO name-substring fallback. A slug is
      // the stable template identity, so a backend rename can never break us.
      const response = await tx.get<{ results?: WorkflowTemplate[] }>(
        'api/v1/workflows/',
        { isTemplate: true, slug },
      );
      return response?.results?.[0] ?? null;
    },

    async findEvaluationTemplate(): Promise<WorkflowTemplate | null> {
      // Resolve the App Evaluation template purely by its stable slug.
      return service.findTemplateBySlug(getEvalTemplateSlug());
    },

    async executeWorkflow(workflowUuid: string, contextData: Record<string, any>, env?: WorkflowEnv): Promise<WorkflowExecuteResponse> {
      const body: Record<string, any> = { contextData };
      // Send projectId at top level too — backend may read it from either location
      if (contextData.projectId) {
        body.projectId = contextData.projectId;
      }
      if (env && Object.keys(env).length > 0) {
        body.env = env;
      }
      const response = await tx.post<{
        resourceUuid: string;
        resolvedEnvironmentId?: string;
        resolvedCredentialId?: string;
      }>(
        `api/v1/workflows/${workflowUuid}/execute/`,
        body
      );
      if (!response?.resourceUuid) {
        throw new Error('Workflow execution failed: no execution UUID returned');
      }
      return {
        executionUuid: response.resourceUuid,
        resolvedEnvironmentId: response.resolvedEnvironmentId ?? null,
        resolvedCredentialId: response.resolvedCredentialId ?? null,
      };
    },

    async getExecution(executionUuid: string): Promise<WorkflowExecution> {
      const response = await tx.get<WorkflowExecution>(
        `api/v1/workflows/executions/${executionUuid}/`
      );
      if (!response) {
        throw new Error(`Execution not found: ${executionUuid}`);
      }
      // platform-98fv.25: every caller (executions tool, check_app polling) reads
      // the execution through here, so this is where the relay drops run secrets.
      return redactRunSecrets(response);
    },

    async listExecutions(filters) {
      const { makePageInfo } = await import('../utils/pagination.js');
      const params: Record<string, any> = { page: filters.page, pageSize: filters.pageSize };
      if (filters.status) params.status = filters.status;
      if (filters.projectId) params.projectId = filters.projectId;
      const response = await tx.get<{ count: number; next: string | null; results: any[] }>(
        'api/v1/workflows/executions/',
        params,
      );
      return {
        pageInfo: makePageInfo(filters.page, filters.pageSize, response?.count ?? 0, response?.next),
        executions: (response?.results ?? []).map((e: any) => ({
          uuid: e.uuid,
          workflow: e.workflow,
          status: e.status,
          mode: e.mode,
          source: e.source,
          // The run verdict (pass|fail|error); null in flight AND for a run that
          // never attempted a test — then skipReason (backend `skip_reason`) is set.
          outcome: e.outcome ?? null,
          ...(typeof e.skipReason === 'string' && e.skipReason ? { skipReason: e.skipReason } : {}),
          startedAt: e.startedAt,
          completedAt: e.completedAt,
          durationMs: e.durationMs,
          timestamp: e.timestamp,
        })),
      };
    },

    async cancelExecution(executionUuid: string): Promise<void> {
      await tx.post(`api/v1/workflows/executions/${executionUuid}/cancel/`, {});
    },

    async pollExecution(
      executionUuid: string,
      onUpdate?: (execution: WorkflowExecution) => Promise<void>,
      signal?: AbortSignal
    ): Promise<WorkflowExecution> {
      const deadline = Date.now() + EXECUTION_TIMEOUT_MS;
      const pollStart = Date.now();
      let pollCount = 0;
      let intervalMs = POLL_INTERVAL_INITIAL_MS;
      // Track the most recent observation so a poll-deadline timeout can return
      // partial results (screenshot + trace) instead of discarding them (bead
      // 56kd.3).
      let lastExecution: WorkflowExecution | undefined;
      let consecutivePollFailures = 0;
      // Bead (dogfood 2026-11-13): the no-progress clock restarts whenever the
      // run records a new workflow node. A run the backend queued for 3+ minutes
      // before starting (env.resolve at +202s) was declared never-started at +245s
      // and then completed with pass at +398s.
      let lastProgressAt = pollStart;
      let lastNodeCount = 0;
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          throw new Error(`Polling cancelled for execution ${executionUuid}`);
        }
        let execution: WorkflowExecution;
        try {
          execution = await service.getExecution(executionUuid);
          consecutivePollFailures = 0;
        } catch (err) {
          // Bead kruv: one blip (ECONNRESET, 5xx during a deploy, 30s client
          // timeout) must not lose a run the server is still executing. Only
          // transient failures are tolerated, and only a few in a row.
          if (!isTransientPollError(err) || ++consecutivePollFailures > MAX_CONSECUTIVE_POLL_FAILURES) throw err;
          logger.warn(`pollExecution: transient status-poll failure ${consecutivePollFailures}/${MAX_CONSECUTIVE_POLL_FAILURES} for ${executionUuid}: ${err instanceof Error ? err.message : err}`);
          await new Promise<void>((r) => setTimeout(r, intervalMs));
          continue;
        }
        lastExecution = execution;
        pollCount++;
        if (onUpdate) {
          await onUpdate(execution).catch(() => {});
        }
        if (TERMINAL_STATUSES.has(execution.status)) {
          Telemetry.capture(TelemetryEvents.WORKFLOW_EXECUTED, {
            status: execution.status,
            success: execution.state?.success ?? false,
            outcome: execution.state?.outcome ?? null,
            stepsTaken: execution.state?.stepsTaken ?? 0,
            durationMs: Date.now() - pollStart,
            pollCount,
            finalIntervalMs: intervalMs,
          });
          return execution;
        }
        // Check abort before sleeping to avoid missing a signal fired between polls
        if (signal?.aborted) {
          throw new Error(`Polling cancelled for execution ${executionUuid}`);
        }
        const hasSteps =
          (execution.state?.stepsTaken ?? 0) > 0 ||
          (execution.nodeExecutions ?? []).some(n => n.nodeType === 'brain.step');
        const nodeCount = (execution.nodeExecutions ?? []).length;
        if (nodeCount > lastNodeCount) { lastNodeCount = nodeCount; lastProgressAt = Date.now(); }
        if (!hasSteps && Date.now() - lastProgressAt >= noProgressTimeoutMs()) {
          Telemetry.capture(TelemetryEvents.WORKFLOW_EXECUTED, {
            status: execution.status,
            success: false,
            outcome: 'stalled',
            stepsTaken: 0,
            durationMs: Date.now() - pollStart,
            pollCount,
            finalIntervalMs: intervalMs,
          });
          return {
            ...execution,
            stalled: true,
            stall: { elapsedMs: Date.now() - pollStart, pollCount },
          };
        }
        const sleepMs = intervalMs;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, sleepMs);
          if (signal) {
            const onAbort = () => { clearTimeout(timer); reject(new Error(`Polling cancelled for execution ${executionUuid}`)); };
            if (signal.aborted) { clearTimeout(timer); reject(new Error(`Polling cancelled for execution ${executionUuid}`)); return; }
            signal.addEventListener('abort', onAbort, { once: true });
          }
        });
        // Backoff for next iteration — capped at MAX so we don't wait too long
        // past terminal-state achievement on the longest runs.
        intervalMs = Math.min(Math.round(intervalMs * POLL_BACKOFF_MULTIPLIER), POLL_INTERVAL_MAX_MS);
      }
      // Deadline hit. Return the last observed execution flagged `timedOut` so
      // the handler shapes a partial 'timeout' result (bead 56kd.3) rather than
      // discarding the screenshot + trace we already captured. Only throw if we
      // never observed anything to shape.
      if (lastExecution) {
        Telemetry.capture(TelemetryEvents.WORKFLOW_EXECUTED, {
          status: lastExecution.status,
          success: false,
          outcome: 'timeout',
          stepsTaken: lastExecution.state?.stepsTaken ?? 0,
          durationMs: Date.now() - pollStart,
          pollCount,
          finalIntervalMs: intervalMs,
          timedOut: true,
        });
        // Carry the facts the deadline path observed, so the reason the user
        // sees contains real numbers rather than a canned sentence.
        return {
          ...lastExecution,
          timedOut: true,
          pollTimeout: { elapsedMs: Date.now() - pollStart, pollCount },
        };
      }
      throw new Error(
        `Execution ${executionUuid} timed out after ${EXECUTION_TIMEOUT_MS / 1000}s`
      );
    }
  };

  return service;
};
