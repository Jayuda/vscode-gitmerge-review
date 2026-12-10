import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { augmentedPath, commonBinDirs, resolveExecutable } from './cliResolver';
import { extractAntigravityError, extractAntigravityText, extractClaudeText, splitLines } from './streamParsers';

/**
 * Local agent CLIs that reuse the user's existing sign-in (no API key needed):
 *  - Claude Code  (`claude -p`)  — same login as the Claude Code IDE extension / terminal
 *  - Antigravity  (`agy --print`) — same Google login as the Antigravity IDE
 */

export type ChunkCallback = (chunk: string) => void;
export type LocalAgentKind = 'claude-code' | 'antigravity';

const CLAUDE_EXTENSION_ID = 'anthropic.claude-code';
const AGENT_TIMEOUT = '600s';

/** Model choice "claude-code:opus" -> "opus"; "antigravity" -> undefined. */
export function modelSuffix(modelFamily: string): string | undefined {
  const idx = modelFamily.indexOf(':');
  const suffix = idx >= 0 ? modelFamily.slice(idx + 1).trim() : '';
  return suffix || undefined;
}

export function resolveClaudeCodePath(): string | undefined {
  const configured = vscode.workspace.getConfiguration('gitmerge').get<string>('claudeCodePath') || 'claude';
  const ext = vscode.extensions.getExtension(CLAUDE_EXTENSION_ID);
  const bundled = ext
    ? [path.join(ext.extensionPath, 'resources', 'native-binary', process.platform === 'win32' ? 'claude.exe' : 'claude')]
    : [];
  return resolveExecutable({
    configured,
    envPath: process.env.PATH,
    extraDirs: commonBinDirs(os.homedir()),
    fallbackFiles: bundled,
  });
}

export function resolveAntigravityPath(): string | undefined {
  const configured = vscode.workspace.getConfiguration('gitmerge').get<string>('antigravityCliPath') || 'agy';
  return resolveExecutable({
    configured,
    envPath: process.env.PATH,
    extraDirs: commonBinDirs(os.homedir()),
  });
}

/** True when the extension runs inside the Antigravity IDE. */
export function isAntigravityIde(): boolean {
  return /antigravity/i.test(vscode.env.appName ?? '');
}

/** Detected local agents, ordered by preference for the current IDE. */
export function detectLocalAgents(): LocalAgentKind[] {
  const found: LocalAgentKind[] = [];
  if (resolveAntigravityPath()) { found.push('antigravity'); }
  if (resolveClaudeCodePath()) { found.push('claude-code'); }
  return isAntigravityIde() ? found : found.reverse();
}

export async function runLocalAgent(
  kind: LocalAgentKind,
  modelFamily: string,
  prompt: string,
  onChunk: ChunkCallback,
  token: vscode.CancellationToken,
  log: (msg: string) => void
): Promise<void> {
  return kind === 'claude-code'
    ? runClaudeCode(modelFamily, prompt, onChunk, token, log)
    : runAntigravity(modelFamily, prompt, onChunk, token, log);
}

function runClaudeCode(
  modelFamily: string,
  prompt: string,
  onChunk: ChunkCallback,
  token: vscode.CancellationToken,
  log: (msg: string) => void
): Promise<void> {
  const cli = resolveClaudeCodePath();
  if (!cli) {
    return Promise.reject(new Error(
      'Claude Code CLI not found. Install Claude Code (or its IDE extension) and sign in, ' +
      'or set "gitmerge.claudeCodePath" to the full path of the `claude` executable.'
    ));
  }
  // --tools "" disables all built-in tools: the diff is untrusted input and the
  // review must never read/write files or run commands (prompt-injection guard).
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--tools', '', '--no-session-persistence'];
  const model = modelSuffix(modelFamily);
  if (model) { args.push('--model', model); }
  const effort = (vscode.workspace.getConfiguration('gitmerge').get<string>('claudeCodeEffort') || '').trim();
  if (effort) { args.push('--effort', effort); }

  log(`[AI] Claude Code CLI: ${cli}${model ? ` (model ${model})` : ''}${effort ? ` (effort ${effort})` : ''}`);
  return runStreamingCli({
    label: 'Claude Code CLI',
    cli,
    args,
    stdin: prompt,
    extract: extractClaudeText,
    onChunk,
    token,
    signInHint: 'Check that you are signed in (run "claude" in a terminal).',
  });
}

function runAntigravity(
  modelFamily: string,
  prompt: string,
  onChunk: ChunkCallback,
  token: vscode.CancellationToken,
  log: (msg: string) => void
): Promise<void> {
  const cli = resolveAntigravityPath();
  if (!cli) {
    return Promise.reject(new Error(
      'Antigravity CLI (agy) not found. Install it from the Antigravity IDE, ' +
      'or set "gitmerge.antigravityCliPath" to the full path of the `agy` executable.'
    ));
  }
  // agy has no stdin text mode; pass the prompt as a single argv entry
  // (no shell is involved, so no quoting/injection issues).
  // --sandbox restricts terminal access and the cwd is an empty temp dir, so an
  // injected instruction in the diff cannot touch the user's workspace.
  const args = [
    '--output-format', 'stream-json',
    '--sandbox',
    '--disable-slash-commands',
    '--print-timeout', AGENT_TIMEOUT,
  ];
  const model = modelSuffix(modelFamily);
  if (model) { args.push('--model', model); }
  args.push(`--print=${prompt}`);

  log(`[AI] Antigravity CLI: ${cli}${model ? ` (model ${model})` : ''}`);
  return runStreamingCli({
    label: 'Antigravity CLI',
    cli,
    args,
    extract: extractAntigravityText,
    detectError: extractAntigravityError,
    onChunk,
    token,
    signInHint: 'Check that you are signed in (run "agy" in a terminal once).',
  });
}

interface StreamingCliOptions {
  label: string;
  cli: string;
  args: string[];
  stdin?: string;
  extract: (line: string) => string;
  detectError?: (line: string) => string | undefined;
  onChunk: ChunkCallback;
  token: vscode.CancellationToken;
  signInHint: string;
}

function runStreamingCli(opts: StreamingCliOptions): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(opts.cli, opts.args, {
      cwd: os.tmpdir(),
      env: { ...process.env, PATH: augmentedPath(process.env.PATH, os.homedir()) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const cancelSub = opts.token.onCancellationRequested(() => child.kill());

    let stderr = '';
    let buffered = '';
    let sawText = false;
    let runError: string | undefined;

    const handleLine = (line: string) => {
      const text = opts.extract(line);
      if (text) {
        sawText = true;
        opts.onChunk(text);
      }
      runError = runError ?? opts.detectError?.(line);
    };

    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
    child.stdout.on('data', (data: Buffer) => {
      const { lines, rest } = splitLines(buffered, data.toString());
      buffered = rest;
      lines.forEach(handleLine);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      cancelSub.dispose();
      reject(new Error(err.code === 'ENOENT'
        ? `${opts.label} not found at "${opts.cli}".`
        : `Failed to start ${opts.label}: ${err.message}`));
    });

    child.on('close', (code) => {
      cancelSub.dispose();
      if (opts.token.isCancellationRequested) { resolve(); return; }
      handleLine(buffered);
      if (sawText) { resolve(); return; }
      if (code !== 0 || runError) {
        reject(new Error(`${opts.label} failed (exit ${code}). ${runError || stderr.trim()} ${opts.signInHint}`.trim()));
        return;
      }
      reject(new Error(`${opts.label} returned no output. ${opts.signInHint}`));
    });

    child.stdin.on('error', () => { /* child exited early; handled in 'close' */ });
    if (opts.stdin !== undefined) { child.stdin.write(opts.stdin); }
    child.stdin.end();
  });
}
