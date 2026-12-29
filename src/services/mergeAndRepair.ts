import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { MergeRequest, ChangedFile } from '../models/types';
import { mergeMergeRequest } from './mrActions';
import { resolveClaudeCodePath, modelSuffix } from './ai/localAgents';
import { augmentedPath } from './ai/cliResolver';
import { findLocalRepoForMr } from '../utils/workspaceRepos';
import { buildRepairPrompt, buildRepairKickoff, shQuote, psQuote } from '../utils/repairPrompt';

/** Command of the Claude Code VS Code extension: (sessionId?, initialPrompt?) opens a chat tab. */
const CLAUDE_CHAT_COMMAND = 'claude-vscode.editor.open';

export type RepairStep = 'merge' | 'pull' | 'claude';

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd,
      env: { ...process.env, PATH: augmentedPath(process.env.PATH, os.homedir()), GIT_TERMINAL_PROMPT: '0' },
      maxBuffer: 10 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`git ${args.join(' ')} failed: ${(stderr || err.message).trim()}`));
      } else {
        resolve(stdout.trim());
      }
    });
  });
}

/** Bring the target branch of a merged MR up to date in the local repository. */
async function pullTargetBranch(repoRoot: string, targetBranch: string, log: (m: string) => void): Promise<void> {
  const current = await git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  await git(repoRoot, ['fetch', '--prune']);
  if (current !== targetBranch) {
    log(`[Repair] Switching ${repoRoot} from ${current} to ${targetBranch}`);
    await git(repoRoot, ['checkout', targetBranch]);
  }
  log(`[Repair] git pull --ff-only on ${targetBranch}`);
  await git(repoRoot, ['pull', '--ff-only']);
}

function claudeCommandLine(cli: string, promptDir: string, kickoff: string): string {
  const config = vscode.workspace.getConfiguration('gitmerge');
  const modelFamily = config.get<string>('aiModel') ?? 'auto';
  // The prompt file lives outside the repo: allow Claude Code to read it.
  const args: string[] = ['--add-dir', promptDir];
  if (modelFamily.startsWith('claude-code')) {
    const model = modelSuffix(modelFamily);
    if (model) { args.push('--model', model); }
    const effort = (config.get<string>('claudeCodeEffort') || '').trim();
    if (effort) { args.push('--effort', effort); }
  }
  args.push(kickoff);
  if (process.platform === 'win32') {
    return `& ${[cli, ...args].map(psQuote).join(' ')}`;
  }
  return [cli, ...args].map(shQuote).join(' ');
}

/**
 * MERGE & FIX/REPAIR:
 *  1. merge the MR through the provider API
 *  2. `git pull` the target branch in the matching local repository
 *  3. open a Claude Code chat tab (or, without the extension, a terminal session) that fixes the issues from the AI analysis
 *
 * All pre-conditions are checked before merging so a failed check never leaves a
 * half-done flow. Returns false when the user cancelled.
 */
export async function mergeAndRepair(
  context: vscode.ExtensionContext,
  mr: MergeRequest,
  files: ChangedFile[],
  analysis: string,
  onStep: (step: RepairStep) => void,
  log: (msg: string) => void
): Promise<boolean> {
  // ── Pre-checks ───────────────────────────────────────────────────────────
  if (!analysis.trim()) {
    throw new Error('Run "Analyze with AI" first: Claude Code needs the analysis and recommendations to fix.');
  }
  // Prefer the Claude Code chat tab (VS Code extension); fall back to the CLI in a terminal.
  const useChat = (await vscode.commands.getCommands(true)).includes(CLAUDE_CHAT_COMMAND);
  const cli = useChat ? undefined : resolveClaudeCodePath();
  if (!useChat && !cli) {
    throw new Error(
      'Claude Code not found. Install the Claude Code extension (or CLI) and sign in, or set "gitmerge.claudeCodePath".'
    );
  }
  const repoRoot = await findLocalRepoForMr(mr);
  if (!repoRoot) {
    throw new Error(
      `No repository for ${mr.repoFullName} is open in this window. Open its folder first so it can be pulled and repaired.`
    );
  }
  const dirty = await git(repoRoot, ['status', '--porcelain']);
  if (dirty) {
    throw new Error(`${repoRoot} has uncommitted changes. Commit or stash them before Merge & Fix/Repair.`);
  }

  const confirm = await vscode.window.showWarningMessage(
    `Merge "${mr.title}", pull ${mr.targetBranch} into ${path.basename(repoRoot)}, then let Claude Code fix the issues from the AI analysis?`,
    { modal: true },
    'Merge & Fix'
  );
  if (confirm !== 'Merge & Fix') { return false; }

  // ── 1. Merge ─────────────────────────────────────────────────────────────
  onStep('merge');
  log(`[Repair] Merging ${mr.repoFullName} #${mr.number}`);
  await mergeMergeRequest(context, mr);

  // ── 2. Pull ──────────────────────────────────────────────────────────────
  onStep('pull');
  try {
    await pullTargetBranch(repoRoot, mr.targetBranch, log);
  } catch (err) {
    throw new Error(`Merged, but pulling ${mr.targetBranch} failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ── 3. Claude Code ───────────────────────────────────────────────────────
  onStep('claude');
  const prompt = buildRepairPrompt({
    provider: mr.provider,
    number: mr.provider === 'github' ? mr.number : mr.iid,
    title: mr.title,
    url: mr.url,
    sourceBranch: mr.sourceBranch,
    targetBranch: mr.targetBranch,
    changedFiles: files.map((f) => f.filename),
    analysis,
  });
  const dir = path.join(context.globalStorageUri.fsPath, 'repair');
  await fs.mkdir(dir, { recursive: true });
  const safeRepo = mr.repoFullName.replace(/[^\w.-]+/g, '_');
  const promptFile = path.join(dir, `${safeRepo}-${mr.number}.md`);
  await fs.writeFile(promptFile, prompt, 'utf8');
  log(`[Repair] Prompt written to ${promptFile}`);

  if (useChat) {
    // Open a new Claude Code chat tab with the full repair prompt pre-filled.
    const initialPrompt = `Working copy: ${repoRoot}\n\n${prompt}`;
    await vscode.commands.executeCommand(CLAUDE_CHAT_COMMAND, undefined, initialPrompt);
    log('[Repair] Opened Claude Code chat tab with the repair prompt');
    return true;
  }

  const terminal = vscode.window.createTerminal({
    name: `Claude Repair #${mr.number}`,
    cwd: repoRoot,
    env: { PATH: augmentedPath(process.env.PATH, os.homedir()) },
  });
  terminal.show();
  terminal.sendText(claudeCommandLine(cli!, dir, buildRepairKickoff(promptFile)));
  return true;
}
