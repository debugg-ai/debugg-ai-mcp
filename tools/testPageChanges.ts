/**
 * Test Page Changes Tool Definition
 * Defines the check_app_in_browser tool with proper validation.
 * Tool description is enriched at startup with available environments/credentials.
 */

import { Tool } from '@modelcontextprotocol/sdk/types.js';
import { TestPageChangesInputSchema, ValidatedTool } from '../types/index.js';
import { testPageChangesHandler } from '../handlers/testPageChangesHandler.js';
import { ProjectContext } from '../services/projectContext.js';
import { WRITES } from './annotations.js';
import { RUN_BROWSER_SIZE_PROPERTY } from '../utils/browserSize.js';

const BASE_DESCRIPTION = `Give an AI agent eyes on a live website or app. The agent browses it, interacts with it, and tells you whether a given task or check passed. Works on localhost or any URL. Use for visual QA, flow validation, regression checks, or anything that needs a real browser to verify.

LOCALHOST SUPPORT: Pass any localhost URL (e.g. http://localhost:3000) and it Just Works. A secure tunnel is automatically created so the remote browser can reach your local dev server — no manual tunnel setup, no port forwarding, no config.

SCOPE PER CALL: Keep each call to ONE focused check — a single page or a short interaction on a single screen (login, submit a form, verify a heading). For anything spanning multiple pages or long multi-step flows, split into SEPARATE calls — the remote browser agent has a ~25-step internal budget per call, and long single calls risk client-side timeouts. Example: instead of "log in, then go to settings, then update profile, then verify," make three calls: (1) log in & verify dashboard, (2) update settings, (3) verify profile change.

READING THE RESULT: \`report\` is the agent's own account of what it saw, and an agent can be wrong about visual claims (layout, overflow, what is NOT shown). Check it against the returned screenshot (also saved at \`screenshotPath\` on local runs) before trusting it, especially for responsive-width and negative ('X is not visible') checks.

CREDENTIALS: pass them as PARAMETERS, not only in the description. Naming an account in \`description\` alone does not make the agent use it — it falls back to the environment's stored credential. Use \`username\` plus \`credentialRef\` (e.g. 'simpli:qa-logins/QA_APP_PASSWORD' or 'env:NAME', resolved locally so the password never enters the transcript; do NOT paste passwords) or \`password\` (or \`credentialId\`) for the run's identity, \`auth.username\`/\`auth.password\` to pin the precondition login, and \`loginCredentials\` for accounts the agent must use at a login form it hits PART-WAY through the task (e.g. set a password → bounced to sign-in → log in as the account you just created). Anything you specify beats the environment's default for every login in the run; the result reports the identity actually used under \`logins\`.`;

/**
 * Build the dynamic tool description including available environments/credentials.
 */
export function buildToolDescription(ctx: ProjectContext | null): string {
  if (!ctx) return BASE_DESCRIPTION;

  const envsWithCreds = ctx.environments.filter(e => e.credentials.length > 0);
  if (envsWithCreds.length === 0) {
    return `${BASE_DESCRIPTION}\n\nDETECTED PROJECT: "${ctx.project.name}" (repo: ${ctx.repoName}). No credentials configured — provide username/password if the app requires login.`;
  }

  const lines: string[] = [
    `\n\nDETECTED PROJECT: "${ctx.project.name}" (repo: ${ctx.repoName})`,
    `\nAVAILABLE ENVIRONMENTS & CREDENTIALS (pass environmentId + credentialId for authenticated testing):`,
  ];

  for (const env of envsWithCreds) {
    const defaultTag = env.isDefault ? ' [default]' : '';
    lines.push(`\n  Environment: "${env.name}" (${env.uuid})${defaultTag}${env.url ? ` — ${env.url}` : ''}`);
    for (const cred of env.credentials) {
      // The backend contract surfaces credential LABELS (never passwords). The
      // uuid/role are optional — shown only when the backend includes them.
      const idPart = cred.uuid ? ` (${cred.uuid})` : '';
      let line = `    - "${cred.label}"${idPart} — user: ${cred.username}`;
      if (cred.role) line += `, role: ${cred.role}`;
      lines.push(line);
    }
  }

  lines.push(`\nTo use: pass environmentId and credentialId from above. Or provide username/password directly.`);

  return BASE_DESCRIPTION + lines.join('\n');
}

/**
 * Build the full tool definition, optionally enriched with project context.
 */
export function buildTestPageChangesTool(ctx: ProjectContext | null): Tool {
  return {
    name: "check_app_in_browser",
    title: "Run E2E Browser Test",
    annotations: WRITES,
    description: buildToolDescription(ctx),
    inputSchema: {
      type: "object",
      properties: {
        description: {
          type: "string",
          description: "Natural language description of what to test or evaluate (e.g., 'Does the login form validate empty fields?' or 'Navigate to the homepage and verify the hero section loads')",
          minLength: 1
        },
        url: {
          type: "string",
          description: "URL to navigate to. Can be any public URL (https://example.com) OR a localhost/local dev server URL. For localhost URLs, a secure tunnel is automatically created — just make sure your dev server is running on that port."
        },
        environmentId: {
          type: "string",
          description: "UUID of a specific environment to use for this test. See available environments in the tool description above."
        },
        credentialId: {
          type: "string",
          description: "UUID of a specific credential to use for login. See available credentials in the tool description above."
        },
        credentialRole: {
          type: "string",
          description: "Pick a credential by role (e.g. 'admin', 'guest') from the resolved environment"
        },
        username: {
          type: "string",
          description: "A real, existing account email for the target app. Do NOT invent or guess credentials — use one from the available credentials listed above, or ask the user. The browser agent will type this into the login form. Takes precedence over the environment's default credential for EVERY login in the run."
        },
        password: {
          type: "string",
          description: "The real password for the username above. Do NOT guess or use placeholder passwords — use credentials from the list above or ask the user."
        },
        credentialRef: {
          type: "string",
          description: "PREFERRED over password: 'env:NAME' or 'simpli:<vault-env>/<KEY>' (e.g. 'simpli:qa-logins/QA_APP_PASSWORD'). Resolved on this machine at call time and used as the password; the secret never appears in the transcript, logs or output. Use instead of password."
        },
        loginCredentials: {
          type: "array",
          description: "Accounts the agent may sign in as when it hits a login form DURING the task — not just the first login. Use this for flows that authenticate part-way through, e.g. set a password, get bounced to sign-in, then log in as the account you just provisioned. Stating credentials only in `description` is not enough: pass them here and the agent uses exactly these values. Overrides the environment's default credential.",
          items: {
            type: "object",
            properties: {
              username: { type: "string", description: "Account email/username to type into the login form." },
              password: { type: "string", description: "That account's password." },
              credentialRef: { type: "string", description: "PREFERRED over password: 'env:NAME' or 'simpli:<vault-env>/<KEY>' (e.g. 'simpli:qa-logins/QA_APP_PASSWORD'). Resolved on this machine at call time and used as the password; the secret never appears in the transcript, logs or output. Use instead of password." },
              label: { type: "string", description: "Optional human label (e.g. 'newly invited user') to disambiguate in the task text." }
            },
            required: ["username"],
            additionalProperties: false
          }
        },
        useEnvironmentCredentials: {
          type: "boolean",
          description: "Default true. Set false to forbid the agent from ever auto-filling the environment's stored credentials — it signs in only as an account this call named (username/password, credentialId, credentialRole, loginCredentials, or auth.username), or not at all. Use when a run must prove a SPECIFIC account's experience and a silent fallback to the default test user would invalidate it."
        },
        freshSession: {
          type: "boolean",
          description: "Default false. Set true to force a REAL login instead of reusing the warm session the backend keeps per account. Use when the login flow itself is what you're checking, when you suspect the stored session is stale, or when the app's only route between personas is a logout. Costs one login; the run re-captures afterwards, so later runs stay fast."
        },
        browser: {
          type: "string",
          enum: ["remote", "local"],
          description: "Unset: Chrome on THIS machine when it is installed, otherwise the cloud browser (a plan with cloud browsers). Local runs and localhost tunnels need Pro or above. 'local' runs the clicking in your own Chrome (Pro and above) — no tunnel, no *.localhost limits, much faster — while the cloud agent still decides each step. 'remote' forces the cloud browser (Pro and above). Passwords passed in this call stay on this machine. Page screenshots and text are still sent to the cloud agent. Not available over the remote HTTP MCP."
        },
        headless: { type: "boolean", description: "browser:'local' only. Default true; false shows the Chrome window." },
        fullPageScreenshot: { type: "boolean", description: "browser:'local' only. Default false: the final screenshot is the viewport as the run left it (possibly scrolled; see pageFacts.scrollY). true captures the whole scrollable page, so content above or below the fold is in the picture." },
        viewport: { type: "object", properties: { width: { type: "number" }, height: { type: "number" } }, required: ["width", "height"], additionalProperties: false, description: "browser:'local' only. Window size in CSS pixels (200-4000), e.g. {width:390,height:844} to check a phone layout. Default 1280x800." },
        userChrome: { type: "string", description: "OPT-IN, only when the user explicitly asks: browser:'local' on a throwaway COPY of the user's real Chrome profile (directory name like 'Default' or its display name), so pages they are signed into work. Needs allowedDomains. Never the default; never implied by useProfile." },
        useProfile: { type: "boolean", description: "browser:'local' only. Use the MCP-owned logged-in Chrome profile (never your everyday Chrome). Requires allowedDomains." },
        allowedDomains: { type: "array", items: { type: "string" }, description: "browser:'local' only. Extra hostnames (and subdomains) the run may navigate to, beyond the url's own host and localhost. Navigation off this list is refused, redirects included." },
        extraOrigins: {
          type: "array",
          items: { type: "string" },
          description: "Extra LOCAL origins this run may be redirected to, e.g. [\"http://host.docker.internal:4717\", \"http://localhost:4304\"] (a bare port like \"4304\" also works). Use for flows that hop between local servers — an OAuth consent page on another port, a callback on a third — which the remote browser otherwise cannot reach (DNS_PROBE_FINISHED_NXDOMAIN / connection refused). Redirects to these origins, and to the main url's origin, are followed through the tunnel; only origins listed here are exposed. Hosts allowed: localhost, 127.0.0.1, [::1], host.docker.internal. Limitation: absolute URLs written inside page HTML (not redirects) are not rewritten.",
          maxItems: 8
        },
        browserSize: { ...RUN_BROWSER_SIZE_PROPERTY, description: `${RUN_BROWSER_SIZE_PROPERTY.description} Cloud browser only: "large" with browser unset uses the cloud browser; ignored on runs in your own local browser.` },
        repoName: {
          type: "string",
          description: "GitHub repository name (e.g. 'my-org/my-repo'). Auto-detected from the current git repo — only provide this if you want to run against a different project than the one you're in."
        },
        auth: {
          type: "object",
          description: "Optional auth-precondition for a 'log in THEN deep-navigate' check. Set precondition:'login' to authenticate first, then land on deepUrl. Use this instead of hoping the agent signs itself in at a login wall. Pass username/password here to pin WHICH account it authenticates as; omit them to use the environment's default credential. Cross-domain SSO (sign-in page on a different domain than the app): add that IdP host to the environment's authorizedCredentialHosts (environment tool), or the login there is refused as offscope_host.",
          properties: {
            environmentId: {
              type: "string",
              description: "UUID of the environment whose credentials to log in with. See available environments in the tool description above."
            },
            username: {
              type: "string",
              description: "Account to authenticate as for the precondition login. Overrides the environment's default credential."
            },
            password: {
              type: "string",
              description: "Password for auth.username."
            },
            credentialRef: {
              type: "string",
              description: "PREFERRED over password: 'env:NAME' or 'simpli:<vault-env>/<KEY>' (e.g. 'simpli:qa-logins/QA_APP_PASSWORD'). Resolved on this machine at call time and used as the password; the secret never appears in the transcript, logs or output. Use instead of password."
            },
            precondition: {
              type: "string",
              enum: ["login", "none"],
              description: "'login' = authenticate before evaluating; 'none' (default) = no login precondition."
            },
            entryUrl: {
              type: "string",
              description: "Optional URL of the login page to authenticate on."
            },
            deepUrl: {
              type: "string",
              description: "Optional URL to navigate to and evaluate AFTER login (e.g. a deep settings page). Falls back to `url` if omitted."
            },
          },
          additionalProperties: false
        },
      },
      required: ["description", "url"],
      additionalProperties: false
    },
  };
}

/**
 * Build the validated tool with schema and handler.
 */
export function buildValidatedTestPageChangesTool(ctx: ProjectContext | null): ValidatedTool {
  const tool = buildTestPageChangesTool(ctx);
  return {
    ...tool,
    inputSchema: TestPageChangesInputSchema,
    handler: testPageChangesHandler,
  };
}
