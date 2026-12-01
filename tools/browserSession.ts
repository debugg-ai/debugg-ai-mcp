import { Tool } from '@modelcontextprotocol/sdk/types.js';
import { BrowserSessionInputSchema, ValidatedTool } from '../types/index.js';
import { browserSessionHandler } from '../handlers/browserSessionHandler.js';
import { WRITES } from './annotations.js';

const DESCRIPTION = `Drive a real Chrome on THIS machine step by step, like Playwright, while the DebuggAI servers do the page understanding. The session stays open between calls. Pass an "action":
  - "open"    {url?, allowedDomains?, headless?, viewport?, useProfile?, credentialRef?, idleTimeoutMs?} → {sessionId}. localhost needs no tunnel. credentialRef ('env:NAME' | 'simpli:<vault-env>/<KEY>') is resolved locally; type it with text "{{cred:password}}" so the secret never enters the transcript.
  - "act"     {sessionId, steps:[{action: navigate|click|dblclick|type|fill|press|select|check|uncheck|hover|scroll|wait_for|screenshot|evaluate|back|reload, ref|selector, url | text (fill/type; value also accepted) | value (select) | key (press) | forText/forUrl/ms (wait_for) | expression (evaluate)}]} → runs up to 20 steps in one call, stops at the first failure, returns a minimal delta (url change, console errors, failed requests).
  - "observe" {sessionId, fast?, screenshot?} → the SERVER-computed view of the page: visible text and interactive elements with stable refs to use in act. fast:true returns only the cheap local facts.
  - "close"   {sessionId}   - "list"
Sessions idle out after 10 minutes. Navigation is limited to allowedDomains (the opened URL's host plus localhost). Stdio MCP only: the browser is on your machine.`;

export function buildBrowserSessionTool(): Tool {
  const step = {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['navigate', 'click', 'dblclick', 'type', 'fill', 'press', 'select', 'check', 'uncheck', 'hover', 'scroll', 'wait_for', 'screenshot', 'evaluate', 'back', 'reload'] },
      ref: { type: 'string', description: 'Element ref from the last observe.' },
      selector: { type: 'string', description: 'CSS selector (alternative to ref).' },
      url: { type: 'string' }, text: { type: 'string', description: 'Text to type; {{cred:password}} for a credentialRef secret.' },
      key: { type: 'string' }, value: { type: 'string' },
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'number' },
      forText: { type: 'string' }, forUrl: { type: 'string' }, ms: { type: 'number' },
      expression: { type: 'string' }, fullPage: { type: 'boolean' },
    },
    required: ['action'],
    additionalProperties: false,
  };
  return {
    name: 'browser_session',
    title: 'Browser Session',
    annotations: WRITES,
    description: DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['open', 'act', 'observe', 'close', 'list'] },
        sessionId: { type: 'string', description: '[act|observe|close] Session id from open.' },
        url: { type: 'string', description: '[open] First page to load.' },
        allowedDomains: { type: 'array', items: { type: 'string' }, description: '[open] Extra hostnames the session may visit.' },
        headless: { type: 'boolean' },
        viewport: { type: 'object', properties: { width: { type: 'number' }, height: { type: 'number' } }, required: ['width', 'height'], additionalProperties: false },
        useProfile: { type: 'boolean', description: '[open] MCP-owned logged-in profile (never your everyday Chrome).' },
        userChrome: { type: 'string', description: "[open] OPT-IN, only when the user explicitly asks: run on a throwaway COPY of the user's real Chrome profile (directory name like 'Default' or its display name). Needs allowedDomains. Never the default; never implied by useProfile." },
        credentialRef: { type: 'string', description: '[open] Password pointer, resolved locally.' },
        environmentId: { type: 'string' }, repoName: { type: 'string' },
        projectId: { type: 'string', description: '[open] Record this session into this project (uuid). Default: the project of the git repo you run in; with neither, the run is saved without a project and does not show in any project\'s Dev tab.' },
        idleTimeoutMs: { type: 'number', description: '[open] Idle close, 10s..1h. Default 10 min.' },
        steps: { type: 'array', items: step, minItems: 1, maxItems: 20, description: '[act] Steps to run in order.' },
        waitMs: { type: 'number', description: '[act] Max ms to wait for the steps to finish.' },
        fast: { type: 'boolean', description: '[observe] Cheap local facts only, no server call.' },
        screenshot: { type: 'boolean', description: '[observe] Include a screenshot.' },
        fullPage: { type: 'boolean', description: '[observe] Full-page screenshot.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  };
}

export function buildValidatedBrowserSessionTool(): ValidatedTool {
  return { ...buildBrowserSessionTool(), inputSchema: BrowserSessionInputSchema, handler: browserSessionHandler };
}
