/**
 * Comprehensive type definitions for DebuggAI MCP Server
 */

import { z } from 'zod';
import { CallToolRequest } from '@modelcontextprotocol/sdk/types.js';
import { normalizeUrl } from '../utils/urlParser.js';
import { RUN_BROWSER_SIZES, SAVED_BROWSER_SIZES } from '../utils/browserSize.js';

/**
 * Auth-precondition deep-link block (bead debugg_ai_mcp-56kd.6).
 *
 * A first-class way to express "log in THEN deep-navigate to /settings/x" —
 * forwarded verbatim into the dispatch contextData.auth per backend contract
 * sentinal-k8x1f.8. The MCP is a THIN relay: it accepts the intent and forwards
 * it; the backend authenticates (using the environment's credentials) and then
 * navigates to deepUrl (falling back to the run's target_url). entryUrl/deepUrl
 * are normalized the same way as the top-level url.
 */
export const AuthPreconditionSchema = z.object({
  environmentId: z.string().uuid().optional(),
  precondition: z.enum(['login', 'none']).optional(),
  entryUrl: z.preprocess(
    normalizeUrl,
    z.string().url('entryUrl must be a valid URL (the login page to authenticate on).').optional(),
  ),
  deepUrl: z.preprocess(
    normalizeUrl,
    z.string().url('deepUrl must be a valid URL (the page to evaluate AFTER login).').optional(),
  ),
  // WHICH account to authenticate as. Without these the environment's default
  // credential is used — which is correct for a caller that named nobody, and
  // wrong for one that did. Naming the account here makes it authoritative for
  // the precondition login.
  username: z.string().optional(),
  password: z.string().optional(),
  // Pointer to the password ('env:NAME' or 'simpli:<vault-env>/<KEY>'), resolved on the MCP's own machine at call time so the secret never travels as a parameter.
  credentialRef: z.string().min(1).optional(),
}).strict();
export type AuthPrecondition = z.infer<typeof AuthPreconditionSchema>;

/**
 * A single account the browser agent may sign in as DURING the task.
 *
 * The auth precondition covers the FIRST login. This covers every login after
 * it: a flow that sets a password, gets bounced to a sign-in page, and must
 * authenticate as the account it just provisioned. Without an explicit channel
 * for those, the agent's only login affordance filled the environment's stored
 * account, so "then sign in as <the new user>" was unachievable however the
 * task was worded — and the app's correct rejection of the wrong account came
 * back as an application failure.
 */
export const LoginCredentialSchema = z.object({
  username: z.string().min(1, 'username is required for a login credential'),
  password: z.string().min(1).optional(),
  // Pointer to the password ('env:NAME' or 'simpli:<vault-env>/<KEY>'), resolved on the MCP's own machine at call time so the secret never travels as a parameter.
  credentialRef: z.string().min(1).optional(),
  label: z.string().optional(),
}).strict().refine(c => (c.password !== undefined) !== (c.credentialRef !== undefined), {
  message: 'give a login credential exactly one of password or credentialRef',
});
export type LoginCredential = z.infer<typeof LoginCredentialSchema>;

/**
 * Tool input validation schemas
 */
export const TestPageChangesInputSchema = z.object({
  description: z.string().min(1, 'Description is required'),
  url: z.preprocess(
    normalizeUrl,
    z.string().url('Invalid URL. Pass a full URL like "http://localhost:3000" or "https://example.com". Localhost URLs are auto-tunneled to the remote browser — no extra setup needed.')
  ),
  // Credential/environment resolution
  environmentId: z.string().uuid().optional(),
  credentialId: z.string().uuid().optional(),
  credentialRole: z.string().optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  // Pointer to the password ('env:NAME' or 'simpli:<vault-env>/<KEY>'), resolved on the MCP's own machine at call time so the secret never travels as a parameter.
  credentialRef: z.string().min(1).optional(),
  repoName: z.string().optional(),
  // Accounts for logins the agent hits DURING the task, not just the first one.
  loginCredentials: z.array(LoginCredentialSchema).max(
    10, 'loginCredentials accepts at most 10 accounts per run.',
  ).optional(),
  // Opt out of the environment's stored credentials entirely: the agent signs
  // in only as an account this call named, or not at all.
  useEnvironmentCredentials: z.boolean().optional(),
  // Force a REAL login instead of reusing a captured session (sentinal-cs1hn.4).
  // The backend keeps a warm authenticated session per account and restores it to
  // skip login; that is right for speed and wrong when the login itself is what
  // you are checking, or when the app's only route between personas is a logout.
  freshSession: z.boolean().optional(),
  // 'local' runs the clicking in Chrome on THIS machine (no tunnel); the cloud agent still decides each step.
  // Unset: your own Chrome when it is installed (stdio server), otherwise the cloud browser.
  browser: z.enum(['remote', 'local']).optional(),
  headless: z.boolean().optional(),
  // browser:'local' only: capture the whole scrollable page for the final screenshot, not just the viewport.
  fullPageScreenshot: z.boolean().optional(),
  // browser:'local' only: record the run as a .webm video saved under ~/.debugg-ai/captures (the response's localRecording.path). On unless set to false.
  recordVideo: z.boolean().optional(),
  // browser:'local' only: window size, e.g. { width: 390, height: 844 } for a phone layout. Default 1280x800.
  viewport: z.object({ width: z.number().int().min(200).max(4000), height: z.number().int().min(200).max(4000) }).strict().optional(),
  // OPT-IN ONLY, never the default and never implied by useProfile: run against a throwaway COPY of this machine's real Chrome profile (name or directory, e.g. "Default"). Requires allowedDomains.
  userChrome: z.string().min(1).max(100).optional(),
  useProfile: z.boolean().optional(),
  allowedDomains: z.array(z.string().min(1)).max(32).optional(),
  // Extra LOCAL origins the run may be redirected to (bead w1os.2) — e.g. an OAuth
  // vendor on :4717 (also host.docker.internal:4717) or a callback on :4304. Each is
  // tunnelled and redirects to it are followed through the tunnel. Only origins named
  // here are exposed.
  extraOrigins: z.array(z.string().min(1)).max(8, 'extraOrigins accepts at most 8 origins.').optional(),
  // Auth-precondition deep-link intent (bead 56kd.6) — "log in THEN go to X".
  auth: AuthPreconditionSchema.optional(),
  // Cloud browser size; no default (see utils/browserSize.ts).
  browserSize: z.enum(RUN_BROWSER_SIZES).optional(),
});

/**
 * True when the caller opted out of the environment's credentials AND named no
 * account of their own — i.e. "do not log in at all".
 *
 * This used to be a hard validation error ("leaves the run with no way to
 * authenticate"), which made the single most common check — "is my PUBLIC page
 * still up?" — the one thing the tool refused to express. It is not an error; it
 * is an instruction, and the backend already has the enum for it
 * (auth_mode: no_auth, sentinal-i7fnc). See sentinal-oj7dp.3.
 */
export function meansDoNotLogIn(v: {
  useEnvironmentCredentials?: boolean;
  username?: string;
  credentialId?: string;
  credentialRole?: string;
  loginCredentials?: unknown[];
  auth?: { username?: string };
}): boolean {
  return v.useEnvironmentCredentials === false
    && !v.username && !v.credentialId && !v.credentialRole
    && !(v.loginCredentials && v.loginCredentials.length > 0)
    && !v.auth?.username;
}

export type TestPageChangesInput = z.infer<typeof TestPageChangesInputSchema>;

export const TriggerCrawlInputSchema = z.object({
  url: z.preprocess(
    normalizeUrl,
    z.string().url('Invalid URL. Pass a full URL like "http://localhost:3000" or "https://example.com". Localhost URLs are auto-tunneled to the remote browser.'),
  ),
  projectUuid: z.string().uuid().optional(),
  environmentId: z.string().uuid().optional(),
  credentialId: z.string().uuid().optional(),
  credentialRole: z.string().optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  // Pointer to the password ('env:NAME' or 'simpli:<vault-env>/<KEY>'), resolved on the MCP's own machine at call time so the secret never travels as a parameter.
  credentialRef: z.string().min(1).optional(),
  // headless is intentionally NOT accepted — the MCP always runs headless (D7).
  timeoutSeconds: z.number().int().positive().max(1800, 'timeoutSeconds cannot exceed 1800 (30 min)').optional(),
  repoName: z.string().optional(),
  browserSize: z.enum(RUN_BROWSER_SIZES).optional(),
}).strict();

export type TriggerCrawlInput = z.infer<typeof TriggerCrawlInputSchema>;

// ── browser_session (interactive local browser; the servers do the page understanding) ──
const BrowserStepSchema = z.object({
  action: z.enum(['navigate', 'click', 'dblclick', 'type', 'fill', 'press', 'select', 'check', 'uncheck', 'hover', 'scroll', 'wait_for', 'screenshot', 'evaluate', 'back', 'reload']),
  ref: z.string().min(1).optional(),
  selector: z.string().min(1).optional(),
  url: z.string().optional(),
  text: z.string().optional(),
  key: z.string().optional(),
  value: z.string().optional(),
  direction: z.enum(['up', 'down', 'left', 'right']).optional(),
  amount: z.number().int().min(1).max(20000).optional(),
  forText: z.string().optional(),
  forUrl: z.string().optional(),
  ms: z.number().int().min(0).max(10000).optional(),
  expression: z.string().optional(),
  fullPage: z.boolean().optional(),
}).strict();

export const BrowserSessionInputSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('open'),
    url: z.preprocess(normalizeUrl, z.string().url()).optional(),
    allowedDomains: z.array(z.string().min(1)).max(32).optional(),
    headless: z.boolean().optional(),
    viewport: z.object({ width: z.number().int().min(200).max(4000), height: z.number().int().min(200).max(4000) }).strict().optional(),
    useProfile: z.boolean().optional(),
    userChrome: z.string().min(1).max(100).optional(),
    credentialRef: z.string().min(1).optional(),
    environmentId: z.string().uuid().optional(),
    repoName: z.string().optional(),
    projectId: z.string().uuid().optional(),
    idleTimeoutMs: z.number().int().min(10_000).max(3_600_000).optional(),
  }).strict(),
  z.object({ action: z.literal('act'), sessionId: z.string().min(1), steps: z.array(BrowserStepSchema).min(1).max(20), waitMs: z.number().int().min(0).max(30_000).optional() }).strict(),
  z.object({ action: z.literal('observe'), sessionId: z.string().min(1), fast: z.boolean().optional(), screenshot: z.boolean().optional(), fullPage: z.boolean().optional() }).strict(),
  z.object({ action: z.literal('close'), sessionId: z.string().min(1) }).strict(),
  z.object({ action: z.literal('list') }).strict(),
]);
export type BrowserSessionInput = z.infer<typeof BrowserSessionInputSchema>;

// ── New consolidated search schemas (bead ddq) ─────────────────────────────
// uuid and filter params are mutually exclusive: either look up one thing by
// uuid, or filter the collection. Mixing them is ambiguous.

export const SearchProjectsInputSchema = z.object({
  uuid: z.string().uuid().optional(),
  q: z.string().min(1).optional(),
  page: z.number().int().min(1).optional(),
  pageSize: z.number().int().min(1).optional(),
}).strict().refine(
  (v) => !(v.uuid && (v.q !== undefined)),
  { message: 'Cannot combine uuid with filter params (q). Pass one or the other.' },
);
export type SearchProjectsInput = z.infer<typeof SearchProjectsInputSchema>;

// projectUuid is a LOCATOR (required by the backend URL path for envs/creds), not a
// filter — so it's compatible with uuid mode. Only q and uuid are mutually exclusive.
export const SearchEnvironmentsInputSchema = z.object({
  uuid: z.string().uuid().optional(),
  projectUuid: z.string().uuid().optional(),
  q: z.string().min(1).optional(),
  page: z.number().int().min(1).optional(),
  pageSize: z.number().int().min(1).optional(),
}).strict().refine(
  (v) => !(v.uuid && v.q !== undefined),
  { message: 'Cannot combine uuid with q (they are mutually exclusive — uuid mode returns one env; q filters a list).' },
);
export type SearchEnvironmentsInput = z.infer<typeof SearchEnvironmentsInputSchema>;

export const SearchExecutionsInputSchema = z.object({
  uuid: z.string().uuid().optional(),
  projectUuid: z.string().uuid().optional(),
  status: z.string().min(1).optional(),
  page: z.number().int().min(1).optional(),
  pageSize: z.number().int().min(1).optional(),
}).strict().refine(
  (v) => !(v.uuid && (v.projectUuid || v.status)),
  { message: 'Cannot combine uuid with filter params (projectUuid, status).' },
);
export type SearchExecutionsInput = z.infer<typeof SearchExecutionsInputSchema>;

const CredentialSeedSchema = z.object({
  label: z.string().min(1, 'label is required'),
  username: z.string().min(1, 'username is required'),
  password: z.string().min(1).optional(),
  // Pointer to the password ('env:NAME' or 'simpli:<vault-env>/<KEY>'), resolved on the MCP's own machine at call time so the secret never travels as a parameter.
  credentialRef: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
}).strict().refine(c => (c.password !== undefined) !== (c.credentialRef !== undefined), {
  message: 'give a credential exactly one of password or credentialRef',
});

/**
 * One entry of an environment's authorizedCredentialHosts (bead q4d4): a bare
 * hostname where a run may type this environment's credentials besides the
 * app's own host — typically the identity provider of a cross-domain SSO app.
 * The backend matches it against a URL's lowercased hostname, exactly, so a
 * scheme, path, port or wildcard could never match anything; reject them here
 * with the reason instead of storing a host that silently does nothing.
 */
const HOSTNAME_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*$/;
const AuthorizedCredentialHostSchema = z.string().trim().toLowerCase().superRefine((h, ctx) => {
  const bad = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  if (h === '') return bad('host must not be empty');
  if (h.includes('://')) return bad(`'${h}' has a scheme — pass the bare hostname (e.g. auth.example.com), not a URL`);
  if (h.includes('/')) return bad(`'${h}' has a path — pass the bare hostname only (e.g. auth.example.com)`);
  if (h.includes('*')) return bad(`'${h}' is a wildcard — list each host explicitly (subdomains of the app's own host are already in scope)`);
  if (h.includes(':')) return bad(`'${h}' has a port — pass the bare hostname; hosts are matched without a port`);
  if (h.length > 253 || !HOSTNAME_RE.test(h)) return bad(`'${h}' is not a valid hostname`);
});
const AuthorizedCredentialHostsSchema = z.array(AuthorizedCredentialHostSchema).max(50, 'at most 50 hosts');

export const CreateEnvironmentInputSchema = z.object({
  name: z.string().min(1, 'name is required'),
  url: z.string().url('url is required for standard environments'),
  description: z.string().optional(),
  projectUuid: z.string().uuid().optional(),
  credentials: z.array(CredentialSeedSchema).optional(),
  authorizedCredentialHosts: AuthorizedCredentialHostsSchema.optional(),
}).strict();
export type CreateEnvironmentInput = z.infer<typeof CreateEnvironmentInputSchema>;

const CredentialUpdateSchema = z.object({
  uuid: z.string().uuid(),
  label: z.string().min(1).optional(),
  username: z.string().min(1).optional(),
  password: z.string().min(1).optional(),
  // Pointer to the password ('env:NAME' or 'simpli:<vault-env>/<KEY>'), resolved on the MCP's own machine at call time so the secret never travels as a parameter.
  credentialRef: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
}).strict().refine(c => !(c.password !== undefined && c.credentialRef !== undefined), {
  message: 'give at most one of password or credentialRef',
});

export const UpdateEnvironmentInputSchema = z.object({
  uuid: z.string().uuid(),
  name: z.string().min(1).optional(),
  url: z.string().url().optional(),
  description: z.string().optional(),
  projectUuid: z.string().uuid().optional(),
  addCredentials: z.array(CredentialSeedSchema).optional(),
  updateCredentials: z.array(CredentialUpdateSchema).optional(),
  removeCredentialIds: z.array(z.string().uuid()).optional(),
  authorizedCredentialHosts: AuthorizedCredentialHostsSchema.optional(),
}).strict();
export type UpdateEnvironmentInput = z.infer<typeof UpdateEnvironmentInputSchema>;

export const DeleteEnvironmentInputSchema = z.object({
  uuid: z.string().uuid(),
  projectUuid: z.string().uuid().optional(),
}).strict();
export type DeleteEnvironmentInput = z.infer<typeof DeleteEnvironmentInputSchema>;


export const UpdateProjectInputSchema = z.object({
  uuid: z.string().uuid(),
  name: z.string().min(1).optional(),
  description: z.string().optional(),
}).strict();
export type UpdateProjectInput = z.infer<typeof UpdateProjectInputSchema>;

export const DeleteProjectInputSchema = z.object({
  uuid: z.string().uuid(),
}).strict();
export type DeleteProjectInput = z.infer<typeof DeleteProjectInputSchema>;



export const CreateProjectInputSchema = z.object({
  name: z.string().min(1),
  platform: z.string().min(1),
  teamUuid: z.string().uuid().optional(),
  teamName: z.string().min(1).optional(),
  repoUuid: z.string().uuid().optional(),
  repoName: z.string().min(1).optional(),
  browserSize: z.enum(SAVED_BROWSER_SIZES).optional(),
}).strict()
  .refine((v) => !(v.teamUuid && v.teamName), {
    message: 'Provide teamUuid OR teamName, not both.',
  })
  .refine((v) => !(v.repoUuid && v.repoName), {
    message: 'Provide repoUuid OR repoName, not both.',
  })
  .refine((v) => v.teamUuid || v.teamName, {
    message: 'Must provide teamUuid or teamName.',
  })
  .refine((v) => v.repoUuid || v.repoName, {
    message: 'Must provide repoUuid or repoName.',
  });
export type CreateProjectInput = z.infer<typeof CreateProjectInputSchema>;

/**
 * Tool execution context
 */
/**
 * Elicitation callback (human-in-the-loop). Populated on ToolContext only when
 * the connected client advertises the `elicitation` capability. Kept loosely
 * typed so handlers/utils don't couple to the SDK's request/result schemas.
 */
export type ElicitFn = (params: {
  message: string;
  requestedSchema: Record<string, any>;
}) => Promise<{ action: string; content?: Record<string, any> }>;

export interface ToolContext {
  progressToken?: string;
  requestId?: string;
  timestamp: Date;
  /** Present only when the client supports elicitation; otherwise undefined. */
  elicit?: ElicitFn;
  /**
   * Aborts when the client cancels the call or the transport closes (e.g. an
   * HTTP client drops the connection). Threaded from the MCP request lifecycle
   * (RequestHandlerExtra.signal) so long-running handlers can stop promptly and
   * free their resources instead of polling to their own deadline.
   */
  signal?: AbortSignal;
}

/**
 * Enhanced tool request with typed arguments
 */
export interface TypedCallToolRequest<T = any> extends Omit<CallToolRequest, 'params'> {
  params: {
    name: string;
    arguments: T;
    _meta?: {
      progressToken?: string;
    };
  };
}

/**
 * Tool handler function type
 */
export type ToolHandler<TInput = any, TOutput = any> = (
  input: TInput,
  context: ToolContext,
  progressCallback?: ProgressCallback
) => Promise<TOutput>;

/**
 * Tool definition with validation
 */
export interface ValidatedTool {
  name: string;
  description?: string;
  inputSchema: z.ZodSchema;
  handler: ToolHandler;
}

/**
 * Progress notification types
 */
export interface ProgressUpdate {
  progress: number;
  total: number;
  message?: string;
}

export type ProgressCallback = (update: ProgressUpdate) => Promise<void>;

/**
 * Error types
 */
export enum MCPErrorCode {
  INVALID_REQUEST = -32600,
  METHOD_NOT_FOUND = -32601,
  INVALID_PARAMS = -32602,
  INTERNAL_ERROR = -32603,
  PARSE_ERROR = -32700,
  // Custom error codes
  VALIDATION_ERROR = -32000,
  CONFIGURATION_ERROR = -32001,
  AUTHENTICATION_ERROR = -32002,
  EXTERNAL_SERVICE_ERROR = -32003,
}

export class MCPError extends Error {
  constructor(
    public code: MCPErrorCode,
    message: string,
    public data?: any
  ) {
    super(message);
    this.name = 'MCPError';
  }
}

/**
 * Tool response types
 */
export interface ToolResponse {
  content: Array<{
    type: 'text' | 'image' | 'resource_link';
    text?: string;
    data?: string;
    mimeType?: string;
    // resource_link fields (MCP 2025-06-18): a pointer to an (often presigned)
    // artifact URL instead of inlining its bytes.
    uri?: string;
    name?: string;
    title?: string;
    description?: string;
  }>;
  /**
   * Machine-readable result mirroring the JSON in the text content block
   * (MCP structured tool output, 2025-06-18+). Populated centrally by
   * withStructuredContent() so clients can consume parsed data instead of
   * re-parsing the text blob. Must be a JSON object (spec requirement).
   */
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/**
 * Server configuration types (re-exported from config)
 */
export type { Config } from '../config/index.js';

/**
 * Logging types
 */
export enum LogLevel {
  ERROR = 'error',
  WARN = 'warn',
  INFO = 'info',
  DEBUG = 'debug',
}

export interface LogContext {
  requestId?: string;
  toolName?: string;
  userId?: string;
  [key: string]: any;
}

// ── probe-page ────────────────────────────────────────────────────────────
// Lightweight no-LLM page-probe tool. Each target gets its own wait config;
// targets[] is the batch — one workflow execution covers up to 20 URLs sharing
// browser session + tunnel. Strict schema: forbidden agent fields like
// `description` and `credentialId` reject (zero-LLM contract).

export const ProbePageTargetSchema = z.object({
  url: z.preprocess(
    normalizeUrl,
    z.string().url('Invalid URL. Pass a full URL like "http://localhost:3000" or "https://example.com". Localhost URLs are auto-tunneled to the remote browser.'),
  ),
  waitForSelector: z.string().optional(),
  // browser:'local' only: wait until this text is visible / the URL contains this string (e.g. a client-side sign-in finishing).
  // browser:'local' only: window size for this target, e.g. 390x844 to check a phone layout.
  viewport: z.object({ width: z.number().int().min(200).max(4000), height: z.number().int().min(200).max(4000) }).strict().optional(),
  waitForText: z.string().min(1).optional(),
  waitForUrl: z.string().min(1).optional(),
  // sentinal-kvoou: 'domcontentloaded', NOT 'load'. 'load' blocks on every
  // sub-resource including third-party iframes we do not control — measured against
  // https://debugg.ai (two YouTube embeds), the 'load' default timed the goto out at
  // 10s and reported statusCode 0 on a page that renders in 3.5s. Readiness comes from
  // the backend's bounded CONTENT settle after the goto, not from a load state.
  // 'networkidle' stays in the enum (this package is published; removing it would turn
  // an existing caller's probe into a hard validation error) and is neutralized
  // server-side — never a wait, always domcontentloaded + settle.
  waitForLoadState: z.enum(['load', 'domcontentloaded', 'networkidle']).default('domcontentloaded'),
  timeoutMs: z.number().int().min(1000, 'timeoutMs minimum is 1000 (1s)').max(30000, 'timeoutMs maximum is 30000 (30s) — longer probes should use check_app_in_browser').default(10000),
}).strict();

export const ProbePageInputSchema = z.object({
  targets: z.array(ProbePageTargetSchema).min(1, 'targets must have at least one URL').max(20, 'targets capped at 20 per call — split larger sweeps across multiple calls'),
  includeHtml: z.boolean().default(false),
  captureScreenshots: z.boolean().default(true),
  // browser:'local' only: capture the whole scrollable page, not just the viewport.
  fullPage: z.boolean().default(false),
  repoName: z.string().optional(),
  // Local Chrome capture (beads jpw3.1/.2). 'remote' (default) is the cloud browser.
  browser: z.enum(['remote', 'local']).default('remote'),
  // local only: false opens a visible window.
  headless: z.boolean().default(true),
  // local only: use the MCP-owned persistent profile (log in once) instead of a throwaway one.
  useProfile: z.boolean().default(false),
  // OPT-IN ONLY, never the default and never implied by useProfile: run against a throwaway COPY of this machine's real Chrome profile (name or directory, e.g. "Default"). Requires allowedDomains.
  userChrome: z.string().min(1).max(100).optional(),
  // local + useProfile + headless:false only: keep the window open this long so the user can sign in once.
  loginWindowMs: z.number().int().min(1000).max(600000).optional(),
  // local + useProfile: domains (and subdomains) the session may navigate to. Required unless the server owner set DEBUGGAI_PROFILE_ALLOWED_DOMAINS.
  allowedDomains: z.array(z.string().min(1)).max(50).optional(),
  // Cloud browser size; unused with browser:'local'.
  browserSize: z.enum(RUN_BROWSER_SIZES).optional(),
}).strict();

export type ProbePageTarget = z.infer<typeof ProbePageTargetSchema>;
export type ProbePageInput = z.infer<typeof ProbePageInputSchema>;

export interface NetworkSummaryEntry {
  url: string;
  count: number;
  statuses: Record<string, number>;
  totalBytes: number;
  mimeType?: string;
}

export interface ConsoleErrorEntry {
  level: string;
  text: string;
  source?: string;
  lineNumber?: number;
  timestamp?: number;
}

export interface ProbePageResult {
  url: string;
  /** null when the capture reported no URL — never the input URL standing in for it. */
  finalUrl: string | null;
  /** null when the capture reported no status — never a fabricated 0. */
  statusCode: number | null;
  title: string | null;
  loadTimeMs: number | null;
  consoleErrors: ConsoleErrorEntry[];
  networkSummary: NetworkSummaryEntry[];
  html?: string;
  error?: string;
  // Backend (post-154e1e69) stores screenshots on the SurferPage row.
  // surferPageUuid lets callers fetch the presigned screenshot_url
  // (and persistent title / visible_text) via the SurferPage endpoint
  // without a second probe call. Absent when capture didn't produce
  // a SurferPage (e.g. navigation error before capture).
  surferPageUuid?: string;
}

export interface ProbePageResponse {
  executionId: string;
  durationMs: number;
  results: ProbePageResult[];
}

// ── E2E Suite Management ──────────────────────────────────────────────────────

const projectIdentifier = {
  projectUuid: z.string().uuid().optional(),
  projectName: z.string().min(1).optional(),
};

const suiteIdentifier = {
  suiteUuid: z.string().uuid().optional(),
  suiteName: z.string().min(1).optional(),
};

export const CreateTestSuiteInputSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  ...projectIdentifier,
}).strict();

export type CreateTestSuiteInput = z.infer<typeof CreateTestSuiteInputSchema>;

export const SearchTestSuitesInputSchema = z.object({
  ...projectIdentifier,
  search: z.string().optional(),
  page: z.number().int().min(1).optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
}).strict();

export type SearchTestSuitesInput = z.infer<typeof SearchTestSuitesInputSchema>;

export const DeleteTestSuiteInputSchema = z.object({
  ...suiteIdentifier,
  ...projectIdentifier,
}).strict();

export type DeleteTestSuiteInput = z.infer<typeof DeleteTestSuiteInputSchema>;

export const CreateTestCaseInputSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  agentTaskDescription: z.string().min(1),
  ...suiteIdentifier,
  ...projectIdentifier,
  relativeUrl: z.string().regex(/^\//, 'Must start with /').optional(),
  maxSteps: z.number().int().min(1).max(100).optional(),
  browserSize: z.enum(SAVED_BROWSER_SIZES).optional(),
}).strict();

export type CreateTestCaseInput = z.infer<typeof CreateTestCaseInputSchema>;

export const UpdateTestCaseInputSchema = z.object({
  testUuid: z.string().uuid(),
  name: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
  agentTaskDescription: z.string().min(1).optional(),
  browserSize: z.enum(SAVED_BROWSER_SIZES).optional(),
}).strict();

export type UpdateTestCaseInput = z.infer<typeof UpdateTestCaseInputSchema>;

export const DeleteTestCaseInputSchema = z.object({
  testUuid: z.string().uuid(),
}).strict();

export type DeleteTestCaseInput = z.infer<typeof DeleteTestCaseInputSchema>;

export const RunTestSuiteInputSchema = z.object({
  ...suiteIdentifier,
  ...projectIdentifier,
  targetUrl: z.string().url().optional(),
}).strict();

export type RunTestSuiteInput = z.infer<typeof RunTestSuiteInputSchema>;

export const GetTestSuiteResultsInputSchema = z.object({
  ...suiteIdentifier,
  ...projectIdentifier,
}).strict();

export type GetTestSuiteResultsInput = z.infer<typeof GetTestSuiteResultsInputSchema>;

// ── Consolidated action-based tool schemas (epic yg7o6: 20 → 8 tools) ─────────
// Each entity tool takes a required `action` discriminator; params validate
// per-action. Delete branches carry an optional `confirm` (guarded by D2).

const _page = z.number().int().min(1).optional();
const _pageSize = z.number().int().min(1).optional();

export const ProjectInputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('get'), uuid: z.string().uuid() }).strict(),
  z.object({ action: z.literal('list'), q: z.string().min(1).optional(), page: _page, pageSize: _pageSize }).strict(),
  z.object({
    action: z.literal('create'),
    name: z.string().min(1),
    platform: z.string().min(1),
    teamUuid: z.string().uuid().optional(),
    teamName: z.string().min(1).optional(),
    repoUuid: z.string().uuid().optional(),
    repoName: z.string().min(1).optional(),
    browserSize: z.enum(SAVED_BROWSER_SIZES).optional(),
  }).strict(),
  z.object({ action: z.literal('update'), uuid: z.string().uuid(), browserSize: z.enum(SAVED_BROWSER_SIZES) }).strict(),
]).superRefine((v, ctx) => {
  if (v.action === 'create') {
    if (v.teamUuid && v.teamName) ctx.addIssue({ code: 'custom', message: 'Provide teamUuid OR teamName, not both.' });
    if (v.repoUuid && v.repoName) ctx.addIssue({ code: 'custom', message: 'Provide repoUuid OR repoName, not both.' });
    if (!v.teamUuid && !v.teamName) ctx.addIssue({ code: 'custom', message: 'Must provide teamUuid or teamName.' });
    if (!v.repoUuid && !v.repoName) ctx.addIssue({ code: 'custom', message: 'Must provide repoUuid or repoName.' });
  }
});
export type ProjectInput = z.infer<typeof ProjectInputSchema>;

export const EnvironmentInputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('get'), uuid: z.string().uuid(), projectUuid: z.string().uuid().optional() }).strict(),
  z.object({ action: z.literal('list'), projectUuid: z.string().uuid().optional(), q: z.string().min(1).optional(), page: _page, pageSize: _pageSize }).strict(),
  z.object({ action: z.literal('create'), name: z.string().min(1), url: z.string().url('url is required for standard environments'), description: z.string().optional(), projectUuid: z.string().uuid().optional(), credentials: z.array(CredentialSeedSchema).optional(), authorizedCredentialHosts: AuthorizedCredentialHostsSchema.optional() }).strict(),
  z.object({ action: z.literal('update'), uuid: z.string().uuid(), name: z.string().min(1).optional(), url: z.string().url().optional(), description: z.string().optional(), projectUuid: z.string().uuid().optional(), addCredentials: z.array(CredentialSeedSchema).optional(), updateCredentials: z.array(CredentialUpdateSchema).optional(), removeCredentialIds: z.array(z.string().uuid()).optional(), authorizedCredentialHosts: AuthorizedCredentialHostsSchema.optional() }).strict(),
  z.object({ action: z.literal('delete'), uuid: z.string().uuid(), projectUuid: z.string().uuid().optional(), confirm: z.boolean().optional() }).strict(),
  // Captured authenticated sessions (sentinal-cs1hn.5). The backend holds a warm
  // session per account and restores it to skip login; these two actions make that
  // cache visible and clearable instead of a thing that silently decides who a run
  // signs in as.
  z.object({ action: z.literal('sessions'), uuid: z.string().uuid(), projectUuid: z.string().uuid().optional(), username: z.string().min(1).optional(), credentialId: z.string().uuid().optional() }).strict(),
  z.object({ action: z.literal('clearSessions'), uuid: z.string().uuid(), projectUuid: z.string().uuid().optional(), username: z.string().min(1).optional(), credentialId: z.string().uuid().optional(), confirm: z.boolean().optional() }).strict(),
]);
export type EnvironmentInput = z.infer<typeof EnvironmentInputSchema>;

export const TestSuiteInputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), ...projectIdentifier, search: z.string().optional(), page: _page, pageSize: z.number().int().min(1).max(100).optional() }).strict(),
  z.object({ action: z.literal('create'), name: z.string().min(1), description: z.string().min(1), ...projectIdentifier }).strict(),
  z.object({ action: z.literal('run'), ...suiteIdentifier, ...projectIdentifier, targetUrl: z.string().url().optional() }).strict(),
  z.object({ action: z.literal('results'), ...suiteIdentifier, ...projectIdentifier }).strict(),
  z.object({ action: z.literal('delete'), ...suiteIdentifier, ...projectIdentifier, confirm: z.boolean().optional() }).strict(),
]);
export type TestSuiteInput = z.infer<typeof TestSuiteInputSchema>;

export const TestCaseInputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), name: z.string().min(1), description: z.string().min(1), agentTaskDescription: z.string().min(1), ...suiteIdentifier, ...projectIdentifier, relativeUrl: z.string().regex(/^\//, 'Must start with /').optional(), maxSteps: z.number().int().min(1).max(100).optional(), browserSize: z.enum(SAVED_BROWSER_SIZES).optional() }).strict(),
  z.object({ action: z.literal('update'), testUuid: z.string().uuid(), name: z.string().min(1).optional(), description: z.string().min(1).optional(), agentTaskDescription: z.string().min(1).optional(), browserSize: z.enum(SAVED_BROWSER_SIZES).optional() }).strict(),
  z.object({ action: z.literal('delete'), testUuid: z.string().uuid(), confirm: z.boolean().optional() }).strict(),
]);
export type TestCaseInput = z.infer<typeof TestCaseInputSchema>;

// NOTE: D6 (recency sort) deferred — the backend listExecutions has no ordering
// param; threading real sort needs a backend change. Tracked, not shipped here.
export const ExecutionsInputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('get'), uuid: z.string().uuid() }).strict(),
  z.object({ action: z.literal('list'), projectUuid: z.string().uuid().optional(), status: z.string().min(1).optional(), page: _page, pageSize: _pageSize }).strict(),
]);
export type ExecutionsInput = z.infer<typeof ExecutionsInputSchema>;
