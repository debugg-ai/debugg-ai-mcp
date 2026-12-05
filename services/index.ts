import { toUserFacingOutcome } from './verdictAdapter.js';
import { createWorkflowsService, WorkflowsService } from "./workflows.js";
import { createTunnelsService, TunnelsService } from "./tunnels.js";
import { AxiosTransport, AxiosTransportOptions } from "../utils/axiosTransport.js";
import { config } from "../config/index.js";
import { pickBrowserSize, type SavedBrowserSize } from "../utils/browserSize.js";

/**
 * DebuggTransport extends AxiosTransport to automatically add isMcpRequest=true
 * to all requests so the server knows they're coming from MCP
 */
class DebuggTransport extends AxiosTransport {
  constructor(options: AxiosTransportOptions) {
    super(options);
    
    // Override the request interceptor to add isMcpRequest to all requests
    this.axios.interceptors.request.use((config) => {
      // For GET requests, add to params
      if (config.method?.toLowerCase() === 'get') {
        config.params = config.params || {};
        config.params.isMcpRequest = true;
      } else {
        // For POST, PUT, PATCH, DELETE requests, add to data
        if (config.data && typeof config.data === 'object') {
          config.data.isMcpRequest = true;
        } else if (!config.data) {
          config.data = { isMcpRequest: true };
        }
      }
      return config;
    });
  }
}


export interface ProjectInfo {
  uuid: string;
  name: string;
  slug: string;
  repo?: { uuid: string; name: string } | null;
}

/**
 * authorizedCredentialHosts from an environment response (bead q4d4), or {} when
 * the backend sent none. OMITTED rather than defaulted to [] — a backend that
 * does not support the field yet must not read as "this env trusts no extra
 * hosts", and the create/update handlers rely on its absence to detect that.
 */
function pickAuthorizedCredentialHosts(e: any): { authorizedCredentialHosts?: string[] } {
  return Array.isArray(e?.authorizedCredentialHosts)
    ? { authorizedCredentialHosts: e.authorizedCredentialHosts }
    : {};
}

/**
 * The outcome a suite's run SHOWS (platform-4cvj.72): the run's recorded verdict
 * when the backend sent one, else its raw `outcome`, both through the user-facing
 * allowlist. A run with neither keeps its null.
 */
export function suiteRunOutcome(run: any): string | null {
  const verdict = run?.verdict;
  const fromVerdict = verdict && typeof verdict === 'object' ? verdict.outcome : undefined;
  if (typeof fromVerdict === 'string' && fromVerdict.trim() !== '') {
    return toUserFacingOutcome(fromVerdict);
  }
  const raw = run?.outcome;
  if (typeof raw === 'string' && raw.trim() !== '') return toUserFacingOutcome(raw);
  return raw ?? null;
}

export class DebuggAIServerClient  {
  tx: DebuggTransport | undefined;
  url: URL | undefined;

  workflows: WorkflowsService | undefined;
  tunnels: TunnelsService | undefined;

  constructor(
    public userApiKey: string,
  ) {
    // Note: init() is async and should be called separately
  }

  public async init() {
    const serverUrl = config.api.baseUrl;
    this.url = new URL(serverUrl);
    this.tx = new DebuggTransport({ baseUrl: serverUrl, apiKey: this.userApiKey, tokenType: config.api.tokenType });
    this.workflows = createWorkflowsService(this.tx);
    this.tunnels = createTunnelsService(this.tx);
  }

  /**
   * Look up a project by repo name.
   * Accepts "owner/repo" or bare "repo" — searches with the short name
   * (more likely to match project names) then ranks results by match quality.
   */
  public async findProjectByRepoName(repoName: string): Promise<ProjectInfo | null> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');

    // "debugg-ai/react-web-app" → short = "react-web-app"
    const short = repoName.includes('/') ? repoName.split('/').pop()! : repoName;

    const response = await this.tx.get<{ results: ProjectInfo[] }>(
      'api/v1/projects/',
      { search: short }
    );
    const projects = response?.results ?? [];
    if (projects.length === 0) return null;

    // Exact match on full "owner/repo" or short name against project name/slug
    const exact = projects.find(
      p => p.name === repoName || p.name === short
        || p.slug === repoName || p.slug === short
    );
    if (exact) return exact;

    // Match on repo.name — backend may store "owner/repo" or just "repo"
    const repoMatch = projects.find(
      p => p.repo?.name === repoName || p.repo?.name === short
        || p.repo?.name?.endsWith(`/${short}`)
    );
    if (repoMatch) return repoMatch;

    // No match is no project. The first search hit is a different project whose
    // name merely contains this one (platform-98fv.21).
    return null;
  }

  /**
   * Simplified project shape used by get/update tools — drops heavy internal
   * fields (team, runner_configuration, github_auth_details) that most MCP
   * clients don't need.
   */
  private mapProjectDetail(p: any): { uuid: string; name: string; slug: string; platform: string | null; repoName: string | null; description: string | null; status: string | null; language: string | null; framework: string | null; timestamp: string; lastMod: string; browserSize?: string } {
    return {
      uuid: p.uuid,
      name: p.name,
      slug: p.slug,
      platform: p.platform ?? null,
      repoName: p.repo?.name ?? null,
      description: p.description ?? null,
      status: p.status ?? null,
      language: p.language ?? null,
      framework: p.framework ?? null,
      timestamp: p.timestamp,
      lastMod: p.lastMod,
      ...pickBrowserSize(p),
    };
  }

  public async getProject(uuid: string) {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const p = await this.tx.get<any>(`api/v1/projects/${uuid}/`);
    return this.mapProjectDetail(p);
  }

  public async updateProject(uuid: string, patch: { name?: string; description?: string; browserSize?: SavedBrowserSize }) {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const body: Record<string, any> = {};
    if (patch.name !== undefined) body.name = patch.name;
    if (patch.description !== undefined) body.description = patch.description;
    if (patch.browserSize !== undefined) body.browserSize = patch.browserSize;
    const p = await this.tx.patch<any>(`api/v1/projects/${uuid}/`, body);
    return this.mapProjectDetail(p);
  }

  public async deleteProject(uuid: string): Promise<void> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    await this.tx.delete(`api/v1/projects/${uuid}/`);
  }

  /**
   * List projects accessible to the current API key. Paginated.
   * Optional q filters by project name / repo name server-side (backend `?search=`).
   */
  public async listProjects(
    pagination: { page: number; pageSize: number },
    q?: string,
  ): Promise<{ pageInfo: import('../utils/pagination.js').PageInfo; projects: ProjectInfo[] }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const { makePageInfo } = await import('../utils/pagination.js');
    const params: Record<string, any> = { page: pagination.page, pageSize: pagination.pageSize };
    if (q) params.search = q;
    const response = await this.tx.get<{ count: number; next: string | null; results: ProjectInfo[] }>(
      'api/v1/projects/',
      params,
    );
    return {
      pageInfo: makePageInfo(pagination.page, pagination.pageSize, response?.count ?? 0, response?.next),
      projects: response?.results ?? [],
    };
  }

  public async listTeams(
    pagination: { page: number; pageSize: number },
    q?: string,
  ): Promise<{ pageInfo: import('../utils/pagination.js').PageInfo; teams: Array<{ uuid: string; name: string; description: string | null; memberCount: number; ownerCount: number; currentUserRole: string | null }> }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const { makePageInfo } = await import('../utils/pagination.js');
    const params: Record<string, any> = { page: pagination.page, pageSize: pagination.pageSize };
    if (q) params.search = q;
    const response = await this.tx.get<{ count: number; next: string | null; results: any[] }>(
      'api/v1/teams/',
      params,
    );
    return {
      pageInfo: makePageInfo(pagination.page, pagination.pageSize, response?.count ?? 0, response?.next),
      teams: (response?.results ?? []).map((t: any) => ({
        uuid: t.uuid,
        name: t.name,
        description: t.description ?? null,
        memberCount: t.memberCount ?? 0,
        ownerCount: t.ownerCount ?? 0,
        currentUserRole: t.currentUserRole ?? null,
      })),
    };
  }

  public async listRepos(
    pagination: { page: number; pageSize: number },
    q?: string,
  ): Promise<{ pageInfo: import('../utils/pagination.js').PageInfo; repos: Array<{ uuid: string; name: string; url: string; description: string | null; isPrivate: boolean; isGithubAuthorized: boolean; githubAccountLogin: string | null }> }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const { makePageInfo } = await import('../utils/pagination.js');
    const params: Record<string, any> = { page: pagination.page, pageSize: pagination.pageSize };
    if (q) params.search = q;
    const response = await this.tx.get<{ count: number; next: string | null; results: any[] }>(
      'api/v1/repos/',
      params,
    );
    return {
      pageInfo: makePageInfo(pagination.page, pagination.pageSize, response?.count ?? 0, response?.next),
      repos: (response?.results ?? []).map((r: any) => ({
        uuid: r.uuid,
        name: r.name,
        url: r.url ?? '',
        description: r.description ?? null,
        isPrivate: !!r.isPrivate,
        isGithubAuthorized: !!r.isGithubAuthorized,
        githubAccountLogin: r.githubAccountLogin ?? null,
      })),
    };
  }

  public async createProject(input: {
    name: string;
    platform: string;
    teamUuid: string;
    repoUuid: string;
    browserSize?: SavedBrowserSize;
  }): Promise<{ uuid: string; name: string; slug: string; platform: string | null; repoName: string | null; description: string | null; status: string | null; language: string | null; framework: string | null; timestamp: string; lastMod: string; browserSize?: string }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    // Backend expects `team` and `repo` keys (UUIDs). MCP surfaces them as
    // teamUuid/repoUuid for clarity about what kind of UUID they are.
    const body = {
      name: input.name,
      platform: input.platform,
      team: input.teamUuid,
      repo: input.repoUuid,
      ...(input.browserSize !== undefined ? { browserSize: input.browserSize } : {}),
    };
    const p = await this.tx.post<any>('api/v1/projects/', body);
    return this.mapProjectDetail(p);
  }

  /**
   * List environments for a project. Paginated.
   * Optional q filters by name via backend ?search=.
   * The bare-array variant (no pagination) is still used internally by
   * search_environments when iterating across all envs to inline credentials.
   */
  public async listEnvironmentsForProject(
    projectUuid: string,
    q?: string,
  ): Promise<Array<{ uuid: string; name: string; url: string; isActive: boolean }>> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const params: Record<string, any> = { pageSize: 200 };
    if (q) params.search = q;
    const response = await this.tx.get<{ results: any[] }>(
      `api/v1/projects/${projectUuid}/environments/`,
      params,
    );
    return (response?.results ?? []).map((e: any) => ({
      uuid: e.uuid,
      name: e.name,
      url: e.url || e.activeUrl || '',
      isActive: e.isActive,
    }));
  }

  public async listEnvironmentsPaginated(
    projectUuid: string,
    pagination: { page: number; pageSize: number },
    q?: string,
  ): Promise<{ pageInfo: import('../utils/pagination.js').PageInfo; environments: Array<{ uuid: string; name: string; url: string; isActive: boolean; authorizedCredentialHosts?: string[] }> }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const { makePageInfo } = await import('../utils/pagination.js');
    const params: Record<string, any> = { page: pagination.page, pageSize: pagination.pageSize };
    if (q) params.search = q;
    const response = await this.tx.get<{ count: number; next: string | null; results: any[] }>(
      `api/v1/projects/${projectUuid}/environments/`,
      params,
    );
    return {
      pageInfo: makePageInfo(pagination.page, pagination.pageSize, response?.count ?? 0, response?.next),
      environments: (response?.results ?? []).map((e: any) => ({
        uuid: e.uuid,
        name: e.name,
        url: e.url || e.activeUrl || '',
        isActive: e.isActive,
        ...pickAuthorizedCredentialHosts(e),
      })),
    };
  }

  /**
   * Create a new environment under a project.
   * Backend requires `name`. Other fields optional.
   */
  public async createEnvironment(
    projectUuid: string,
    input: { name: string; url?: string; description?: string; authorizedCredentialHosts?: string[] },
  ): Promise<{ uuid: string; name: string; url: string; isActive: boolean; authorizedCredentialHosts?: string[] }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const body: Record<string, any> = { name: input.name };
    if (input.url) body.url = input.url;
    if (input.description) body.description = input.description;
    // Wire: authorized_credential_hosts (snake_cased by the transport).
    if (input.authorizedCredentialHosts !== undefined) body.authorizedCredentialHosts = input.authorizedCredentialHosts;
    const response = await this.tx.post<any>(
      `api/v1/projects/${projectUuid}/environments/`,
      body,
    );
    return {
      uuid: response.uuid,
      name: response.name,
      url: response.url || response.activeUrl || '',
      isActive: response.isActive,
      ...pickAuthorizedCredentialHosts(response),
    };
  }

  /**
   * Delete an environment. Used by evals to clean up throwaway test envs.
   */
  public async deleteEnvironment(projectUuid: string, envUuid: string): Promise<void> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    await this.tx.delete(`api/v1/projects/${projectUuid}/environments/${envUuid}/`);
  }

  /**
   * Captured authenticated sessions held for an environment (sentinal-cs1hn.5).
   *
   * The backend keeps a warm session per account and restores it to skip login.
   * That cache decides WHO a run signs in as, so it needs to be inspectable —
   * until it was, a run reusing the wrong account's session looked identical to
   * a run that simply found no login form.
   *
   * The flat route, not the nested one: this is company-scoped server-side and
   * needs no projectUuid, so a caller holding only an environment UUID can ask.
   * Never returns the session contents — a session cookie is a bearer credential.
   */
  public async listEnvironmentSessions(
    envUuid: string,
    filters: { username?: string; credentialId?: string } = {},
  ): Promise<Array<{
    uuid: string; username: string; role: string; backendRef: string;
    credential: string | null; credentialLabel: string | null;
    status: string; isUsable: boolean;
    capturedAt: string | null; lastValidatedAt: string | null; expiresAt: string | null;
  }>> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const response = await this.tx.get<any>(
      `api/v1/environments/${envUuid}/sessions/`,
      filters,
    );
    return Array.isArray(response) ? response : (response?.results ?? []);
  }

  /**
   * Invalidate captured sessions so the next run logs in for real.
   *
   * Narrow with ``username`` / ``credentialId``; omit both to reset the whole
   * environment. The backend marks rows invalid rather than deleting them, so
   * reuse stops immediately while the capture history stays readable.
   */
  public async clearEnvironmentSessions(
    envUuid: string,
    filters: { username?: string; credentialId?: string } = {},
  ): Promise<{ invalidated: number | null }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const response = await this.tx.delete<any>(
      `api/v1/environments/${envUuid}/sessions/`,
      { params: filters },
    );
    // absent → null: a count the backend did not report is not a reported 0
    return { invalidated: response?.invalidated ?? null };
  }

  /**
   * An environment's sign-in hosts by UUID alone (no project needed: naming an
   * environment names its project). Used to widen a local run's allowlist.
   */
  public async getEnvironmentCredentialHosts(envUuid: string): Promise<string[]> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const e = await this.tx.get<any>(`api/v1/environments/${envUuid}/`);
    return pickAuthorizedCredentialHosts(e).authorizedCredentialHosts ?? [];
  }

  /**
   * Fetch a single environment by UUID. Throws AxiosError with status 404 if not found.
   */
  public async getEnvironment(
    projectUuid: string,
    envUuid: string,
  ): Promise<{ uuid: string; name: string; url: string; isActive: boolean; description: string | null; endpointType: string; activeUrl: string | null; timestamp: string; lastMod: string; authorizedCredentialHosts?: string[] }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const e = await this.tx.get<any>(`api/v1/projects/${projectUuid}/environments/${envUuid}/`);
    return {
      uuid: e.uuid,
      name: e.name,
      url: e.url ?? '',
      isActive: e.isActive,
      description: e.description ?? null,
      endpointType: e.endpointType,
      activeUrl: e.activeUrl ?? null,
      timestamp: e.timestamp,
      lastMod: e.lastMod,
      ...pickAuthorizedCredentialHosts(e),
    };
  }

  /**
   * Patch an environment. Backend PATCH response omits uuid — caller should echo it.
   */
  public async updateEnvironment(
    projectUuid: string,
    envUuid: string,
    patch: { name?: string; url?: string; description?: string; authorizedCredentialHosts?: string[] },
  ): Promise<{ uuid: string; name: string; url: string; isActive: boolean; description: string | null; endpointType: string; authorizedCredentialHosts?: string[] }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const body: Record<string, any> = {};
    if (patch.name !== undefined) body.name = patch.name;
    if (patch.url !== undefined) body.url = patch.url;
    if (patch.description !== undefined) body.description = patch.description;
    // Wire: authorized_credential_hosts. [] is meaningful (clears the list).
    if (patch.authorizedCredentialHosts !== undefined) body.authorizedCredentialHosts = patch.authorizedCredentialHosts;
    const e = await this.tx.patch<any>(
      `api/v1/projects/${projectUuid}/environments/${envUuid}/`,
      body,
    );
    return {
      uuid: envUuid, // echo from input; backend PATCH response omits it
      name: e.name,
      url: e.url ?? '',
      isActive: e.isActive,
      description: e.description ?? null,
      endpointType: e.endpointType,
      ...pickAuthorizedCredentialHosts(e),
    };
  }

  /**
   * List credentials for a specific environment. Unpaginated (fetches up to
   * backend max pageSize). q filters label/username server-side via ?search=;
   * role filters server-side. Used internally by search_environments when
   * inlining credentials on each env in a page.
   */
  public async listCredentialsForEnvironment(
    projectUuid: string,
    envUuid: string,
    q?: string,
    role?: string,
  ): Promise<Array<{ uuid: string; label: string; username: string; role: string | null; environmentUuid: string }>> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const params: Record<string, any> = { pageSize: 200 };
    if (q) params.search = q;
    if (role) params.role = role;
    const response = await this.tx.get<{ results: any[] }>(
      `api/v1/projects/${projectUuid}/environments/${envUuid}/credentials/`,
      params,
    );
    return (response?.results ?? [])
      .filter((c: any) => c.isActive)
      .map((c: any) => ({
        uuid: c.uuid,
        label: c.label || c.username,
        username: c.username,
        role: c.role,
        environmentUuid: envUuid,
      }));
  }

  public async listCredentialsPaginated(
    projectUuid: string,
    envUuid: string,
    pagination: { page: number; pageSize: number },
    q?: string,
    role?: string,
  ): Promise<{ pageInfo: import('../utils/pagination.js').PageInfo; credentials: Array<{ uuid: string; label: string; username: string; role: string | null; environmentUuid: string }> }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const { makePageInfo } = await import('../utils/pagination.js');
    const params: Record<string, any> = { page: pagination.page, pageSize: pagination.pageSize };
    if (q) params.search = q;
    if (role) params.role = role;
    const response = await this.tx.get<{ count: number; next: string | null; results: any[] }>(
      `api/v1/projects/${projectUuid}/environments/${envUuid}/credentials/`,
      params,
    );
    const creds = (response?.results ?? [])
      .filter((c: any) => c.isActive)
      .map((c: any) => ({
        uuid: c.uuid,
        label: c.label || c.username,
        username: c.username,
        role: c.role,
        environmentUuid: envUuid,
      }));
    return {
      pageInfo: makePageInfo(pagination.page, pagination.pageSize, response?.count ?? 0, response?.next),
      credentials: creds,
    };
  }

  /**
   * Create a credential on an environment. password is write-only — never echoed back.
   */
  public async createCredential(
    projectUuid: string,
    envUuid: string,
    input: { label: string; username: string; password: string; role?: string },
  ): Promise<{ uuid: string; label: string; username: string; role: string | null; environmentUuid: string }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const body: Record<string, any> = {
      label: input.label,
      username: input.username,
      password: input.password,
    };
    if (input.role) body.role = input.role;
    const response = await this.tx.post<any>(
      `api/v1/projects/${projectUuid}/environments/${envUuid}/credentials/`,
      body,
    );
    return {
      uuid: response.uuid,
      label: response.label || response.username,
      username: response.username,
      role: response.role,
      environmentUuid: envUuid,
    };
  }

  /**
   * Delete a credential. Used by evals to clean up throwaway test creds.
   */
  public async deleteCredential(projectUuid: string, envUuid: string, credUuid: string): Promise<void> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    await this.tx.delete(`api/v1/projects/${projectUuid}/environments/${envUuid}/credentials/${credUuid}/`);
  }

  /**
   * Fetch a single credential by UUID. Throws AxiosError wrapper with statusCode=404 if not found.
   * Response shape omits any password field — backend credential schema has no password field.
   */
  public async getCredential(
    projectUuid: string,
    envUuid: string,
    credUuid: string,
  ): Promise<{ uuid: string; label: string; username: string; role: string | null; environmentUuid: string; environmentName: string | null; isActive: boolean; isDefault: boolean; description: string | null; timestamp: string; lastMod: string }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const c = await this.tx.get<any>(`api/v1/projects/${projectUuid}/environments/${envUuid}/credentials/${credUuid}/`);
    return {
      uuid: c.uuid,
      label: c.label ?? c.username,
      username: c.username,
      role: c.role ?? null,
      environmentUuid: envUuid,
      environmentName: c.environmentName ?? null,
      isActive: c.isActive,
      isDefault: c.isDefault,
      description: c.description ?? null,
      timestamp: c.timestamp,
      lastMod: c.lastMod,
    };
  }

  /**
   * Update a credential via partial PATCH. Only the specified fields change.
   */
  public async updateCredential(
    projectUuid: string,
    envUuid: string,
    credUuid: string,
    patch: { label?: string; username?: string; password?: string; role?: string },
  ): Promise<{ uuid: string; label: string; username: string; role: string | null; environmentUuid: string; isActive: boolean }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const body: Record<string, any> = {};
    if (patch.label !== undefined) body.label = patch.label;
    if (patch.username !== undefined) body.username = patch.username;
    if (patch.password !== undefined) body.password = patch.password;
    if (patch.role !== undefined) body.role = patch.role;
    const c = await this.tx.patch<any>(
      `api/v1/projects/${projectUuid}/environments/${envUuid}/credentials/${credUuid}/`,
      body,
    );
    return {
      uuid: credUuid, // echo from input; backend PATCH response omits it
      label: c.label,
      username: c.username,
      role: c.role ?? null,
      environmentUuid: envUuid,
      isActive: c.isActive,
    };
  }

  // ── E2E Suite Management ──────────────────────────────────────────────────

  public async createTestSuite(input: {
    name: string;
    description: string;
    projectUuid: string;
  }): Promise<{ uuid: string; name: string; description: string | null; runStatus: string | null; testsCount: number | null }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const s = await this.tx.post<any>('api/v1/test-suites/', {
      name: input.name,
      description: input.description,
      project: input.projectUuid,
    });
    return this.mapTestSuite(s);
  }

  public async listTestSuites(params: {
    projectUuid: string;
    search?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{ pageInfo: import('../utils/pagination.js').PageInfo; suites: Array<{ uuid: string; name: string; description: string | null; runStatus: string | null; testsCount: number | null; passRate: number | null; lastRunAt: string | null }> }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const { makePageInfo } = await import('../utils/pagination.js');
    const page = params.page ?? 1;
    const pageSize = params.pageSize ?? 20;
    const query: Record<string, any> = { project: params.projectUuid, page, pageSize };
    if (params.search) query.search = params.search;
    const response = await this.tx.get<{ count: number; next: string | null; results: any[] }>(
      'api/v1/test-suites/',
      query,
    );
    return {
      pageInfo: makePageInfo(page, pageSize, response?.count ?? 0, response?.next),
      suites: (response?.results ?? []).map((s: any) => ({
        uuid: s.uuid,
        name: s.name,
        description: s.description ?? null,
        runStatus: s.runStatus ?? s.run_status ?? null,
        testsCount: s.testsCount ?? s.tests_count ?? null,
        passRate: s.passRate ?? s.pass_rate ?? null,
        lastRunAt: s.lastRunAt ?? s.last_run_at ?? null,
      })),
    };
  }

  public async disableTestSuite(suiteUuid: string): Promise<{ uuid: string; isDisabled: boolean }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    await this.tx.post<any>(`api/v1/test-suites/${suiteUuid}/disable/`, {});
    return { uuid: suiteUuid, isDisabled: true };
  }

  public async createTestCase(input: {
    name: string;
    description: string;
    agentTaskDescription: string;
    suiteUuid: string;
    projectUuid: string;
    relativeUrl?: string;
    maxSteps?: number;
    browserSize?: SavedBrowserSize;
  }): Promise<{ uuid: string; name: string; description: string; agentTaskDescription: string; suite: string; project: string; runCount: number | null; browserSize?: string }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const body: Record<string, any> = {
      name: input.name,
      description: input.description,
      agent_task_description: input.agentTaskDescription,
      suite: input.suiteUuid,
      project: input.projectUuid,
      run: false,
    };
    if (input.relativeUrl) body.relative_url = input.relativeUrl;
    if (input.maxSteps) body.max_steps = input.maxSteps;
    if (input.browserSize !== undefined) body.browser_size = input.browserSize;
    const t = await this.tx.post<any>('api/v1/e2e-tests/', body);
    return {
      uuid: t.uuid,
      name: t.name,
      description: t.description,
      agentTaskDescription: t.agentTaskDescription ?? t.agent_task_description ?? '',
      suite: t.suite ?? input.suiteUuid,
      project: t.project ?? input.projectUuid,
      runCount: t.runCount ?? t.run_count ?? null,
      ...pickBrowserSize(t),
    };
  }

  public async updateTestCase(
    testUuid: string,
    patch: { name?: string; description?: string; agentTaskDescription?: string; browserSize?: SavedBrowserSize },
  ): Promise<{ uuid: string; name: string; description: string; agentTaskDescription: string; browserSize?: string }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const body: Record<string, any> = {};
    if (patch.name !== undefined) body.name = patch.name;
    if (patch.description !== undefined) body.description = patch.description;
    if (patch.agentTaskDescription !== undefined) body.agent_task_description = patch.agentTaskDescription;
    if (patch.browserSize !== undefined) body.browser_size = patch.browserSize;
    const t = await this.tx.patch<any>(`api/v1/e2e-tests/${testUuid}/`, body);
    return {
      uuid: t.uuid,
      name: t.name,
      description: t.description,
      agentTaskDescription: t.agentTaskDescription ?? t.agent_task_description ?? '',
      ...pickBrowserSize(t),
    };
  }

  public async disableTestCase(testUuid: string): Promise<{ uuid: string; isDisabled: boolean }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    await this.tx.post<any>(`api/v1/e2e-tests/${testUuid}/disable/`, {});
    return { uuid: testUuid, isDisabled: true };
  }

  public async runTestSuite(
    suiteUuid: string,
    params: { targetUrl?: string },
  ): Promise<{ suiteUuid: string; runStatus: string | null; testsTriggered: number }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const body: Record<string, any> = {};
    if (params.targetUrl) body.target_url = params.targetUrl;
    const s = await this.tx.post<any>(`api/v1/test-suites/${suiteUuid}/run/`, body);
    return {
      suiteUuid,
      runStatus: s?.runStatus ?? s?.run_status ?? null,
      testsTriggered: (s?.tests ?? []).length,
    };
  }

  public async getTestSuiteDetail(suiteUuid: string): Promise<{
    uuid: string;
    name: string;
    runStatus: string | null;
    testsCount: number;
    passRate: number | null;
    lastRunAt: string | null;
    tests: Array<{
      uuid: string;
      name: string;
      runCount: number | null;
      passedRunsCount: number | null;
      failedRunsCount: number | null;
      passRate: number | null;
      lastRun: { uuid: string; status: string; outcome: string | null; executionTime: number | null; timestamp: string } | null;
      browserSize?: string;
    }>;
  }> {
    if (!this.tx) throw new Error('Client not initialized — call init() first');
    const s = await this.tx.get<any>(`api/v1/test-suites/${suiteUuid}/`);
    const tests = s.tests ?? [];
    return {
      uuid: s.uuid,
      name: s.name,
      runStatus: s.runStatus ?? s.run_status ?? null,
      testsCount: tests.length,
      passRate: s.passRate ?? s.pass_rate ?? null,
      lastRunAt: s.lastRunAt ?? s.last_run_at ?? null,
      tests: tests.map((t: any) => {
        // Backend returns cur_run (latest run) per test in the suite detail view
        const lastRun = t.curRun ?? t.cur_run ?? t.lastRun ?? t.last_run ?? null;
        return {
          uuid: t.uuid,
          name: t.name,
          runCount: t.runCount ?? t.run_count ?? null,
          passedRunsCount: t.passedRunsCount ?? t.passed_runs_count ?? null,
          failedRunsCount: t.failedRunsCount ?? t.failed_runs_count ?? null,
          passRate: t.passRate ?? t.pass_rate ?? null,
          lastRun: lastRun ? {
            uuid: lastRun.uuid,
            status: lastRun.status,
            // platform-4cvj.72: THE run verdict (`verdict.outcome`, what the run
            // page shows) wins; the raw recorded `outcome` is only read for a run
            // the backend sent no verdict for. Same user-facing allowlist as every
            // other surface; a run with no outcome yet keeps its null.
            outcome: suiteRunOutcome(lastRun),
            executionTime: lastRun.executionTime ?? lastRun.execution_time ?? null,
            timestamp: lastRun.timestamp,
          } : null,
          ...pickBrowserSize(t),
        };
      }),
    };
  }

  private mapTestSuite(s: any): { uuid: string; name: string; description: string | null; runStatus: string | null; testsCount: number | null } {
    return {
      uuid: s.uuid,
      name: s.name,
      description: s.description ?? null,
      runStatus: s.runStatus ?? s.run_status ?? null,
      testsCount: s.testsCount ?? s.tests_count ?? null,
    };
  }

}

/**
 * Create and initialize a service client
 */
export async function createClientService(): Promise<DebuggAIServerClient> {
  const client = new DebuggAIServerClient(config.api.key);
  await client.init();
  return client;
}
