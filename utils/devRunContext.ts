/**
 * Origin tag for every run the MCP starts. The backend stores it in the execution's context_data
 * (wire key dev_run, snake-cased by the transport) so the project's Dev tab can list local-dev runs
 * and keep them out of production verdict numbers. Best-effort and secret-free: only repo, branch,
 * commit, machine, agent and the target kind.
 */
import os from 'node:os';
import { detectLocalGitRef, detectRepoName, type LocalGitRef } from './gitContext.js';

export interface DevRunContext {
  origin: 'mcp-dev';
  repo?: string;
  branch?: string;
  commit?: string;
  machine: string;
  agent?: string;
  targetKind: 'localhost' | 'deployed';
}

export function targetKindOf(url: string | undefined): 'localhost' | 'deployed' {
  if (!url) return 'deployed';
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0' || h === '[::1]' || h.endsWith('.localhost') ? 'localhost' : 'deployed';
  } catch { return 'deployed'; }
}

export async function buildDevRunContext(o: { targetUrl?: string; repo?: string | null; gitRef?: LocalGitRef; agent?: string }): Promise<DevRunContext> {
  const gitRef = o.gitRef ?? await detectLocalGitRef();
  const repo = o.repo === undefined ? detectRepoName() : o.repo;
  const agent = process.env.DEBUGGAI_AGENT_LABEL || o.agent;
  return {
    origin: 'mcp-dev',
    ...(repo ? { repo } : {}),
    ...(gitRef.branch ? { branch: gitRef.branch } : {}),
    ...(gitRef.commitSha ? { commit: gitRef.commitSha } : {}),
    machine: os.hostname(),
    ...(agent ? { agent } : {}),
    targetKind: targetKindOf(o.targetUrl),
  };
}
