/**
 * Pure helpers (no `vscode` import) for matching merge requests against the
 * Git repositories opened in the current IDE window.
 *
 * All paths are normalised to lowercase `group/sub/repo` form (no host, no `.git`).
 */

export interface MrLocation {
  url: string;
  repoFullName: string;
}

function normalisePath(path: string): string | undefined {
  const cleaned = path
    .trim()
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
  return cleaned.includes('/') ? cleaned : undefined;
}

/**
 * Convert a git remote URL into a normalised project path.
 * Supports `git@host:owner/repo.git`, `https://host/owner/repo.git`, `ssh://git@host:port/owner/repo.git`.
 * Returns undefined for local filesystem remotes or unparseable input.
 */
export function parseRemotePath(remoteUrl: string): string | undefined {
  const url = (remoteUrl ?? '').trim();
  if (!url) { return undefined; }

  if (url.includes('://')) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'file:') { return undefined; }
      return normalisePath(decodeURIComponent(parsed.pathname));
    } catch {
      return undefined;
    }
  }

  // scp-like syntax: [user@]host:path
  const scp = /^(?:[^@/\s]+@)?[^:/\s]+:(.+)$/.exec(url);
  if (scp) { return normalisePath(scp[1]); }

  return undefined;
}

/** Extract the normalised project path of an MR/PR from its web URL. */
export function getMrProjectPath(mr: MrLocation): string {
  try {
    const pathname = decodeURIComponent(new URL(mr.url).pathname);
    const project = pathname.split(/\/-\/|\/pull\/|\/merge_requests\//)[0];
    const normalised = normalisePath(project);
    if (normalised) { return normalised; }
  } catch {
    // fall through to repoFullName
  }
  return (mr.repoFullName ?? '').toLowerCase();
}

/**
 * True if the MR's project path equals a workspace repo path, or a workspace
 * remote path ends with `/<projectPath>` (handles GitLab instances served under a sub-path).
 */
export function isMrInRepoSet(mr: MrLocation, repoPaths: ReadonlySet<string>): boolean {
  const project = getMrProjectPath(mr);
  if (!project) { return false; }
  if (repoPaths.has(project)) { return true; }
  for (const repo of repoPaths) {
    if (repo.endsWith(`/${project}`)) { return true; }
  }
  return false;
}

/** Extract `url = ...` values that belong to `[remote "..."]` sections of a git config file. */
export function parseGitConfigRemoteUrls(configText: string): string[] {
  const urls: string[] = [];
  let inRemote = false;
  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('[')) {
      inRemote = /^\[remote\s+"[^"]*"\]$/.test(line);
      continue;
    }
    if (!inRemote) { continue; }
    const match = /^url\s*=\s*(.+)$/.exec(line);
    if (match) { urls.push(match[1].trim()); }
  }
  return urls;
}
