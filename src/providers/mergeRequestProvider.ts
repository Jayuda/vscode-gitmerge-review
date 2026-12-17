import * as vscode from 'vscode';
import { MergeRequest, Provider } from '../models/types';
import { getAssignedGithubPRs } from '../services/githubService';
import { getAssignedGitlabMRs } from '../services/gitlabService';
import { formatRelativeTime } from '../utils/timeUtils';
import { isMrInRepoSet } from '../utils/repoMatching';
import { getWorkspaceRepoPaths } from '../utils/workspaceRepos';
import { mrKey } from '../utils/selection';

export const outputChannel = vscode.window.createOutputChannel('GitMerge');

// ─── TreeItem types ───────────────────────────────────────────────────────────

export class ProviderNode extends vscode.TreeItem {
  constructor(
    public readonly provider: Provider,
    public readonly hasToken: boolean,
    public readonly loading: boolean,
    public readonly mrCount: number
  ) {
    const label = provider === 'github' ? 'GitHub' : 'GitLab';
    const expandable = hasToken && !loading && mrCount > 0;
    super(
      label,
      expandable
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed
    );
    this.id = `provider:${provider}`;
    this.contextValue = `provider-${provider}`;
    this.iconPath = new vscode.ThemeIcon(
      provider === 'github' ? 'github' : 'git-branch'
    );
    if (loading) {
      this.description = 'Loading...';
    } else if (!hasToken) {
      this.description = 'Token not configured — click to set';
      this.command = {
        command: provider === 'github' ? 'gitmerge.setGithubToken' : 'gitmerge.setGitlabToken',
        title: `Set ${label} Token`,
      };
    } else {
      this.description = mrCount === 0 ? 'No open MRs' : `${mrCount} open`;
    }
  }
}

export class RepoGroupNode extends vscode.TreeItem {
  constructor(
    public readonly repoFullName: string,
    public readonly provider: Provider,
    public readonly mrs: MergeRequest[]
  ) {
    super(repoFullName, vscode.TreeItemCollapsibleState.Expanded);
    this.id = `repo:${provider}:${repoFullName}`;
    this.contextValue = 'repoGroup';
    this.iconPath = new vscode.ThemeIcon('repo');
    this.description = mrs.length === 1 ? '1 open' : `${mrs.length} open`;
    this.tooltip = repoFullName;
  }
}

// Kept for backwards compat with panel commands
export class RepoNode extends vscode.TreeItem {
  constructor(public readonly repoName: string) {
    super(repoName, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'repo';
  }
}

export class MergeRequestNode extends vscode.TreeItem {
  constructor(public readonly mr: MergeRequest) {
    const num = mr.provider === 'gitlab' ? `!${mr.number}` : `#${mr.number}`;
    // Number goes first in the label so it stays visible even when a long title gets truncated.
    super(`${num} ${mr.title}`, vscode.TreeItemCollapsibleState.None);
    // Stable id: lets VS Code keep the (multi-)selection when the tree refreshes.
    this.id = `mr:${mrKey(mr)}`;
    this.contextValue = 'mergeRequest';
    const age = mr.createdAt ? formatRelativeTime(mr.createdAt) : '';
    this.description = age;
    this.tooltip = new vscode.MarkdownString(
      `**${num} ${mr.title}**\n\n` +
      `By **${mr.author}** · ${formatDate(mr.updatedAt)}\n\n` +
      (mr.createdAt ? `Opened ${formatRelativeTime(mr.createdAt)} (${formatDate(mr.createdAt)})\n\n` : '') +
      (mr.sourceBranch ? `\`${mr.sourceBranch}\` → \`${mr.targetBranch}\`\n\n` : '') +
      `${mr.repoFullName}`
    );
    this.iconPath = new vscode.ThemeIcon(
      mr.isDraft ? 'git-pull-request-draft' : 'git-pull-request',
      new vscode.ThemeColor(mr.isDraft ? 'charts.gray' : 'charts.green')
    );
    this.command = {
      command: 'gitmerge.openMR',
      title: 'Open Merge Request',
      arguments: [mr],
    };
  }
}

export class StatusNode extends vscode.TreeItem {
  constructor(label: string, icon = 'info', command?: vscode.Command) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.iconPath = new vscode.ThemeIcon(icon);
    this.contextValue = 'status';
    if (command) { this.command = command; }
  }
}

// MessageNode alias kept for compatibility
export class MessageNode extends StatusNode {}

type TreeNode = ProviderNode | RepoGroupNode | RepoNode | MergeRequestNode | StatusNode;

// ─── Data Provider ────────────────────────────────────────────────────────────

export class MergeRequestProvider implements vscode.TreeDataProvider<TreeNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<TreeNode | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private githubMRs: MergeRequest[] = [];
  private gitlabMRs: MergeRequest[] = [];
  private githubLoading = false;
  private gitlabLoading = false;
  private githubHasToken = false;
  private gitlabHasToken = false;

  /** Repo paths opened in this window; undefined = filter disabled. */
  private workspaceRepos: ReadonlySet<string> | undefined;

  constructor(private readonly context: vscode.ExtensionContext) {}

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  /** Re-detect repos opened in this IDE window and re-filter without refetching from the API. */
  async reloadWorkspaceRepos(): Promise<void> {
    const onlyWorkspace = vscode.workspace
      .getConfiguration('gitmerge')
      .get<boolean>('onlyWorkspaceRepos', true);
    let next: ReadonlySet<string> | undefined;
    try {
      next = onlyWorkspace ? await getWorkspaceRepoPaths(outputChannel) : undefined;
    } catch (err) {
      outputChannel.appendLine(`[Workspace] ERROR detecting repos: ${String(err)}`);
      next = new Set();
    }
    // Skip re-rendering when nothing changed — every refresh rebuilds the tree
    // and can drop the user's selection / close an open context menu.
    if (sameRepoSet(this.workspaceRepos, next)) { return; }
    this.workspaceRepos = next;
    this._onDidChangeTreeData.fire();
  }

  private visible(mrs: MergeRequest[]): MergeRequest[] {
    const repos = this.workspaceRepos;
    return repos ? mrs.filter((mr) => isMrInRepoSet(mr, repos)) : mrs;
  }

  async load(): Promise<void> {
    this.githubHasToken = !!(await this.context.secrets.get('gitmerge.githubToken'));
    this.gitlabHasToken = !!(await this.context.secrets.get('gitmerge.gitlabToken'));

    // Only show the "Loading..." placeholder on the first load. On refresh keep the
    // current items visible so selection and right-click menus aren't wiped out.
    this.githubLoading = this.githubHasToken && this.githubMRs.length === 0;
    this.gitlabLoading = this.gitlabHasToken && this.gitlabMRs.length === 0;
    if (this.githubLoading || this.gitlabLoading) { this._onDidChangeTreeData.fire(); }

    await Promise.allSettled([
      this.reloadWorkspaceRepos(),
      this._loadGithub(),
      this._loadGitlab(),
    ]);
    // Loaders fire their own refresh; without any token nothing else would.
    if (!this.githubHasToken && !this.gitlabHasToken) { this._onDidChangeTreeData.fire(); }
  }

  private async _loadGithub(): Promise<void> {
    if (!this.githubHasToken) { return; }
    try {
      const token = await this.context.secrets.get('gitmerge.githubToken') as string;
      outputChannel.appendLine(`[GitHub] Loading PRs...`);
      this.githubMRs = await getAssignedGithubPRs(token, outputChannel);
      outputChannel.appendLine(`[GitHub] Loaded ${this.githubMRs.length} PR(s) total`);
    } catch (err) {
      outputChannel.appendLine(`[GitHub] ERROR: ${String(err)}`);
      vscode.window.showErrorMessage(`GitMerge GitHub: ${String(err)}`);
      this.githubMRs = [];
    } finally {
      this.githubLoading = false;
      this._onDidChangeTreeData.fire();
    }
  }

  private async _loadGitlab(): Promise<void> {
    if (!this.gitlabHasToken) { return; }
    try {
      const token = await this.context.secrets.get('gitmerge.gitlabToken') as string;
      const config = vscode.workspace.getConfiguration('gitmerge');
      const gitlabUrl: string = config.get('gitlabUrl') ?? 'https://gitlab.com';
      outputChannel.appendLine(`[GitLab] Loading MRs from ${gitlabUrl}`);
      this.gitlabMRs = await getAssignedGitlabMRs(token, gitlabUrl, outputChannel);
      outputChannel.appendLine(`[GitLab] Loaded ${this.gitlabMRs.length} MR(s)`);
    } catch (err) {
      outputChannel.appendLine(`[GitLab] ERROR: ${String(err)}`);
      vscode.window.showErrorMessage(`GitMerge GitLab: ${String(err)}`);
      this.gitlabMRs = [];
    } finally {
      this.gitlabLoading = false;
      this._onDidChangeTreeData.fire();
    }
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    return element;
  }

  getChildren(element?: TreeNode): TreeNode[] {
    // ── Root ─────────────────────────────────────────────────────────────
    if (!element) {
      if (!this.githubHasToken && !this.gitlabHasToken) {
        return [
          new StatusNode('Set GitHub Token', 'github',
            { command: 'gitmerge.setGithubToken', title: 'Set GitHub Token' }),
          new StatusNode('Set GitLab Token', 'git-branch',
            { command: 'gitmerge.setGitlabToken', title: 'Set GitLab Token' }),
        ];
      }
      const nodes: TreeNode[] = [];
      if (this.workspaceRepos && this.workspaceRepos.size === 0) {
        nodes.push(new StatusNode('No Git repository with a remote is open in this window', 'warning'));
      }
      nodes.push(new ProviderNode('github', this.githubHasToken, this.githubLoading, this.visible(this.githubMRs).length));
      nodes.push(new ProviderNode('gitlab', this.gitlabHasToken, this.gitlabLoading, this.visible(this.gitlabMRs).length));
      return nodes;
    }

    // ── Under provider ────────────────────────────────────────────────────
    if (element instanceof ProviderNode) {
      if (!element.hasToken) { return []; }
      if (element.loading) {
        return [new StatusNode('Loading...', 'loading~spin')];
      }
      const mrs = this.visible(element.provider === 'github' ? this.githubMRs : this.gitlabMRs);
      if (mrs.length === 0) {
        const msg = this.workspaceRepos
          ? 'No open merge requests for repos in this window'
          : 'No open merge requests';
        return [new StatusNode(msg, 'check')];
      }
      // Group by repo
      const repoMap = new Map<string, MergeRequest[]>();
      for (const mr of mrs) {
        if (!repoMap.has(mr.repoFullName)) { repoMap.set(mr.repoFullName, []); }
        repoMap.get(mr.repoFullName)!.push(mr);
      }
      return Array.from(repoMap.entries()).map(
        ([name, list]) => new RepoGroupNode(name, element.provider, list)
      );
    }

    // ── Under repo group ─────────────────────────────────────────────────
    if (element instanceof RepoGroupNode) {
      return element.mrs.map((mr) => new MergeRequestNode(mr));
    }

    return [];
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function sameRepoSet(a: ReadonlySet<string> | undefined, b: ReadonlySet<string> | undefined): boolean {
  if (a === undefined || b === undefined) { return a === b; }
  if (a.size !== b.size) { return false; }
  for (const v of a) { if (!b.has(v)) { return false; } }
  return true;
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

