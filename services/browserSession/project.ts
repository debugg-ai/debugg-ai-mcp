/** Which project a browser session records into: explicit projectId, else the repo it runs in. */
export async function resolveSessionProject(
  input: { projectId?: string; repoName?: string },
  findProjectByRepoName: (repo: string) => Promise<{ uuid?: string } | null | undefined>,
  detectRepoName: () => string | null | undefined,
): Promise<string | undefined> {
  if (input.projectId) return input.projectId;
  const repo = input.repoName ?? detectRepoName();
  if (!repo) return undefined;
  try { return (await findProjectByRepoName(repo))?.uuid; } catch { return undefined; }
}
