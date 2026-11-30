/**
 * Origin tag for every run the MCP starts. The backend stores it in the execution's context_data
 * (wire key dev_run, snake-cased by the transport) so the project's Dev tab can list local-dev runs
 * and keep them out of production verdict numbers. Best-effort and secret-free: only repo, branch,
 * commit, machine, agent and the target kind.
 */
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { detectLocalGitRef, detectRepoName, type LocalGitRef } from './gitContext.js';

export interface DevRunContext {
  origin: 'mcp-dev';
  repo?: string;
  branch?: string;
  commit?: string;
  machine: string;
  agent?: string;
  targetKind: 'localhost' | 'deployed';
  /** Set only for opt-in runs on a copy of the user's real Chrome profile: the profile NAME, never cookies or paths. */
  userProfile?: string;
}

export function targetKindOf(url: string | undefined): 'localhost' | 'deployed' {
  if (!url) return 'deployed';
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0' || h === '[::1]' || h.endsWith('.localhost') ? 'localhost' : 'deployed';
  } catch { return 'deployed'; }
}

/** git worktrees have a .git FILE, so the .git/HEAD reader finds nothing there; ask git itself. */
function gitRefViaGit(): LocalGitRef {
  const run = (args: string[]) => { try { return execFileSync('git', args, { encoding: 'utf-8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD']);
  const commitSha = run(['rev-parse', 'HEAD']);
  return { ...(branch && branch !== 'HEAD' ? { branch } : {}), ...(commitSha ? { commitSha } : {}) };
}

export async function buildDevRunContext(o: { targetUrl?: string; repo?: string | null; gitRef?: LocalGitRef; agent?: string; userProfile?: string }): Promise<DevRunContext> {
  let gitRef = o.gitRef ?? await detectLocalGitRef();
  if (!o.gitRef && !gitRef.branch && !gitRef.commitSha) gitRef = gitRefViaGit();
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
    ...(o.userProfile ? { userProfile: o.userProfile } : {}),
  };
}
