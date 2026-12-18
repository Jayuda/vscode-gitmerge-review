import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { parseGitConfigRemoteUrls, parseRemotePath, isMrInRepoSet, MrLocation } from './repoMatching';

// Minimal subset of the built-in `vscode.git` extension API we rely on.
interface GitRemote { fetchUrl?: string; pushUrl?: string }
interface GitRepository { rootUri: vscode.Uri; state: { remotes: GitRemote[] } }
interface GitAPI {
  repositories: GitRepository[];
  onDidOpenRepository: vscode.Event<GitRepository>;
  onDidCloseRepository: vscode.Event<GitRepository>;
}

async function getGitApi(): Promise<GitAPI | undefined> {
  const ext = vscode.extensions.getExtension<{ getAPI(v: 1): GitAPI }>('vscode.git');
  if (!ext) { return undefined; }
  try {
    const exports = ext.isActive ? ext.exports : await ext.activate();
    return exports?.getAPI(1);
  } catch {
    return undefined;
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Repo belongs to this window if it is inside a workspace folder, or contains one. */
function belongsToWorkspace(repoRoot: string, folders: readonly vscode.WorkspaceFolder[]): boolean {
  return folders.some((f) => isInside(repoRoot, f.uri.fsPath) || isInside(f.uri.fsPath, repoRoot));
}

async function resolveGitConfigPath(folder: string): Promise<string | undefined> {
  const dotGit = path.join(folder, '.git');
  try {
    const stat = await fs.stat(dotGit);
    if (stat.isDirectory()) { return path.join(dotGit, 'config'); }
    // Worktree / submodule: `.git` is a file containing `gitdir: <path>`
    const content = await fs.readFile(dotGit, 'utf8');
    const match = /^gitdir:\s*(.+)$/m.exec(content);
    if (!match) { return undefined; }
    const gitDir = path.resolve(folder, match[1].trim());
    try {
      const common = (await fs.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim();
      return path.join(path.resolve(gitDir, common), 'config');
    } catch {
      return path.join(gitDir, 'config');
    }
  } catch {
    return undefined;
  }
}

/** Fallback when the git extension is unavailable or has not scanned yet. */
async function readRemotesFromFolder(folder: string, log?: vscode.OutputChannel): Promise<string[]> {
  const configPath = await resolveGitConfigPath(folder);
  if (!configPath) { return []; }
  try {
    return parseGitConfigRemoteUrls(await fs.readFile(configPath, 'utf8'));
  } catch (err) {
    log?.appendLine(`[Workspace] Could not read ${configPath}: ${String(err)}`);
    return [];
  }
}

/**
 * Collect normalised project paths (`owner/repo`) of every git remote belonging
 * to repositories opened in the current IDE window.
 */
export async function getWorkspaceRepoPaths(log?: vscode.OutputChannel): Promise<Set<string>> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const remoteUrls: string[] = [];

  const api = await getGitApi();
  for (const repo of api?.repositories ?? []) {
    if (!belongsToWorkspace(repo.rootUri.fsPath, folders)) { continue; }
    for (const r of repo.state.remotes) {
      if (r.fetchUrl) { remoteUrls.push(r.fetchUrl); }
      if (r.pushUrl) { remoteUrls.push(r.pushUrl); }
    }
  }

  const fallback = await Promise.all(folders.map((f) => readRemotesFromFolder(f.uri.fsPath, log)));
  remoteUrls.push(...fallback.flat());

  const paths = new Set(
    remoteUrls.map(parseRemotePath).filter((p): p is string => !!p)
  );
  log?.appendLine(`[Workspace] Repos in this window: ${paths.size ? [...paths].join(', ') : '(none)'}`);
  return paths;
}

/**
 * Find the local root folder (in this IDE window) of the repository an MR belongs to.
 * Returns undefined when no opened repository has a matching remote.
 */
export async function findLocalRepoForMr(mr: MrLocation, log?: vscode.OutputChannel): Promise<string | undefined> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const candidates: { root: string; remotes: string[] }[] = [];

  const api = await getGitApi();
  for (const repo of api?.repositories ?? []) {
    if (!belongsToWorkspace(repo.rootUri.fsPath, folders)) { continue; }
    const remotes: string[] = [];
    for (const r of repo.state.remotes) {
      if (r.fetchUrl) { remotes.push(r.fetchUrl); }
      if (r.pushUrl) { remotes.push(r.pushUrl); }
    }
    candidates.push({ root: repo.rootUri.fsPath, remotes });
  }
  for (const f of folders) {
    candidates.push({ root: f.uri.fsPath, remotes: await readRemotesFromFolder(f.uri.fsPath, log) });
  }

  for (const c of candidates) {
    const paths = new Set(c.remotes.map(parseRemotePath).filter((p): p is string => !!p));
    if (isMrInRepoSet(mr, paths)) { return c.root; }
  }
  return undefined;
}

/** Fire `onChange` whenever the set of repositories in this window may have changed. */
export async function watchWorkspaceRepos(onChange: () => void): Promise<vscode.Disposable> {
  const disposables: vscode.Disposable[] = [
    vscode.workspace.onDidChangeWorkspaceFolders(onChange),
  ];
  const api = await getGitApi();
  if (api) {
    disposables.push(api.onDidOpenRepository(onChange), api.onDidCloseRepository(onChange));
  }
  return vscode.Disposable.from(...disposables);
}
