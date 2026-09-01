import * as vscode from 'vscode';
import { spawn } from 'child_process';
import { ChangedFile, MergeRequest } from '../models/types';

export type AnalysisChunkCallback = (chunk: string) => void;
export type AnalysisDoneCallback = () => void;

import { outputChannel } from '../providers/mergeRequestProvider';

import { httpStreamSSE } from '../utils/httpClient';

/**
 * Streams an AI analysis of the changed files in the given merge request.
 * Supports:
 * 1. Google Gemini API (Direct streaming via Gemini API Key - Free from Google AI Studio)
 * 2. OpenAI / OpenRouter / DeepSeek / Compatible API (Direct SSE streaming)
 * 3. IDE Language Model API (vscode.lm / Antigravity LM / Copilot)
 * 4. Claude Code CLI (claude -p)
 * Calls onChunk for each streamed token, then onDone when finished.
 */
export async function analyzeChanges(
  context: vscode.ExtensionContext,
  mr: MergeRequest,
  files: ChangedFile[],
  onChunk: AnalysisChunkCallback,
  onDone: AnalysisDoneCallback,
  token: vscode.CancellationToken
): Promise<void> {
  const config = vscode.workspace.getConfiguration('gitmerge');
  const modelFamily: string = config.get('aiModel') ?? 'auto';
  const aiLanguage: string = config.get('aiLanguage') ?? 'English';

  const { systemPrompt, userPrompt } = buildPrompts(mr, files, aiLanguage);

  // ── 1. Claude Code CLI Mode ───────────────────────────────────────────────
  if (modelFamily.startsWith('claude-code')) {
    outputChannel.appendLine(`[AI] Running Claude Code CLI (${modelFamily})...`);
    await analyzeWithClaudeCode(modelFamily, systemPrompt + '\n\n' + userPrompt, onChunk, token);
    onDone();
    return;
  }

  // ── 2. Check API Keys in Secrets or Environment ───────────────────────────
  const geminiApiKey = (await context.secrets.get('gitmerge.geminiApiKey')) ||
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY;

  const openaiApiKey = (await context.secrets.get('gitmerge.openaiApiKey')) ||
    process.env.OPENAI_API_KEY;

  const isGeminiModel = modelFamily.startsWith('gemini');
  const isOpenAiModel = modelFamily.startsWith('gpt') || modelFamily.startsWith('claude-3');

  let directApiError: Error | undefined;

  // If user selected Gemini model or auto with Gemini key available
  if (geminiApiKey && (isGeminiModel || modelFamily === 'auto' || !openaiApiKey)) {
    const selectedModel = isGeminiModel ? modelFamily : 'gemini-3.5-flash-lite';
    outputChannel.appendLine(`[AI] Streaming from Gemini API using model: ${selectedModel}`);
    try {
      await analyzeWithGeminiApi(geminiApiKey, selectedModel, systemPrompt, userPrompt, onChunk, token);
      onDone();
      return;
    } catch (err: unknown) {
      directApiError = err instanceof Error ? err : new Error(String(err));
      outputChannel.appendLine(`[AI] Gemini API failed (${directApiError.message}). Attempting IDE Language Model fallback...`);
    }
  }

  // If user selected OpenAI model or auto with OpenAI key available
  if (openaiApiKey && (isOpenAiModel || modelFamily === 'auto' || !geminiApiKey)) {
    const baseUrl: string = config.get('openaiBaseUrl') ?? 'https://api.openai.com/v1';
    const selectedModel = isOpenAiModel ? modelFamily : 'gpt-4o';
    outputChannel.appendLine(`[AI] Streaming from OpenAI-compatible API (${baseUrl}) model: ${selectedModel}`);
    try {
      await analyzeWithOpenAiApi(openaiApiKey, baseUrl, selectedModel, systemPrompt, userPrompt, onChunk, token);
      onDone();
      return;
    } catch (err: unknown) {
      directApiError = err instanceof Error ? err : new Error(String(err));
      outputChannel.appendLine(`[AI] OpenAI API failed (${directApiError.message}). Attempting IDE Language Model fallback...`);
    }
  }

  // ── 3. VS Code / Antigravity Language Model API (vscode.lm) ───────────────
  if (vscode.lm && typeof vscode.lm.selectChatModels === 'function') {
    try {
      const allModels = await vscode.lm.selectChatModels({});
      outputChannel.appendLine(`[AI] Found ${allModels.length} Language Model(s) in IDE`);

      if (allModels.length > 0) {
        let model: vscode.LanguageModelChat | undefined;

        if (modelFamily && modelFamily !== 'auto') {
          const target = modelFamily.toLowerCase();
          model = allModels.find(
            (m) =>
              m.family.toLowerCase() === target ||
              m.id.toLowerCase() === target ||
              m.name.toLowerCase() === target
          );
          if (!model) {
            model = allModels.find(
              (m) =>
                m.family.toLowerCase().includes(target) ||
                m.id.toLowerCase().includes(target) ||
                m.name.toLowerCase().includes(target)
            );
          }
        }

        if (!model) {
          model = allModels[0];
        }

        if (model) {
          outputChannel.appendLine(`[AI] Using IDE model: ${model.name} (${model.vendor}/${model.family})`);
          const messages = [
            vscode.LanguageModelChatMessage.User(systemPrompt + '\n\n' + userPrompt),
          ];
          const response = await model.sendRequest(messages, {}, token);

          for await (const chunk of response.text) {
            if (token.isCancellationRequested) {
              break;
            }
            onChunk(chunk);
          }

          onDone();
          return;
        }
      }
    } catch (lmErr) {
      outputChannel.appendLine(`[AI] IDE Language Model failed: ${String(lmErr)}`);
    }
  }

  if (directApiError) {
    throw directApiError;
  }

  // ── 4. No AI Provider Configured ──────────────────────────────────────────
  promptForApiKey(context);
  throw new Error(
    'No AI Model or API Key configured for Antigravity / IDE.\n\n' +
    'To use AI Code Analysis:\n' +
    '1. Get a FREE Gemini API Key from Google AI Studio: https://aistudio.google.com/app/apikey\n' +
    '2. Run command "GitMerge: Set Gemini API Key" in Command Palette (Cmd+Shift+P)\n' +
    '3. Or choose "claude-code" in GitMerge Settings if you have Claude Code CLI installed.'
  );
}

/**
 * Direct streaming via Google Gemini API (generativelanguage.googleapis.com)
 * Automatically falls back across Gemini models if overloaded (503), rate-limited (429), not found (404), or server error (500/502/504).
 */
async function analyzeWithGeminiApi(
  apiKey: string,
  modelName: string,
  systemPrompt: string,
  userPrompt: string,
  onChunk: AnalysisChunkCallback,
  token: vscode.CancellationToken
): Promise<void> {
  const primary = modelName && modelName !== 'auto' ? modelName : 'gemini-3.5-flash-lite';
  const candidates = [
    primary,
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
    'gemini-3.0-flash',
    'gemini-2.5-flash',
    'gemini-3.5-pro',
    'gemini-2.5-pro'
  ];
  const uniqueCandidates = Array.from(new Set(candidates.filter(Boolean)));

  let lastError: Error | undefined;

  for (let i = 0; i < uniqueCandidates.length; i++) {
    const model = uniqueCandidates[i];
    if (token.isCancellationRequested) { return; }
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?key=${encodeURIComponent(apiKey)}&alt=sse`;

    const payload = JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }],
        },
      ],
      generationConfig: {
        temperature: 0.2,
      },
    });

    try {
      outputChannel.appendLine(`[Gemini API] Requesting model ${model}...`);
      let receivedChunk = false;
      await httpStreamSSE(url, {
        method: 'POST',
        body: payload,
        token,
        onEvent: (dataStr) => {
          try {
            const json = JSON.parse(dataStr);
            const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
            if (text) {
              receivedChunk = true;
              onChunk(text);
            }
          } catch {
            // ignore parse error on partial chunks
          }
        },
      });

      if (receivedChunk || token.isCancellationRequested) {
        outputChannel.appendLine(`[Gemini API] Successfully streamed response using model ${model}`);
        return; // Success!
      }
    } catch (err: unknown) {
      lastError = err instanceof Error ? err : new Error(String(err));
      outputChannel.appendLine(`[Gemini API] Model ${model} returned error: ${lastError.message}`);

      // If there are more fallback models available, log and try the next candidate
      if (i < uniqueCandidates.length - 1) {
        outputChannel.appendLine(`[Gemini API] Falling back to next model: ${uniqueCandidates[i + 1]}`);
        continue;
      }
    }
  }

  if (lastError) {
    throw lastError;
  }
}

/**
 * Direct streaming via OpenAI-compatible API (OpenAI, OpenRouter, DeepSeek, Ollama)
 */
async function analyzeWithOpenAiApi(
  apiKey: string,
  baseUrl: string,
  modelName: string,
  systemPrompt: string,
  userPrompt: string,
  onChunk: AnalysisChunkCallback,
  token: vscode.CancellationToken
): Promise<void> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const url = `${cleanBase}/chat/completions`;

  const payload = JSON.stringify({
    model: modelName || 'gpt-4o',
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    stream: true,
    temperature: 0.2,
  });

  await httpStreamSSE(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: payload,
    token,
    onEvent: (dataStr) => {
      try {
        const json = JSON.parse(dataStr);
        const text = json.choices?.[0]?.delta?.content;
        if (text) {
          onChunk(text);
        }
      } catch {
        // ignore parse error on partial chunks
      }
    },
  });
}

async function promptForApiKey(context: vscode.ExtensionContext): Promise<void> {
  const choice = await vscode.window.showErrorMessage(
    'GitMerge AI: Set a free Gemini API Key or OpenAI Key to enable code analysis in Antigravity.',
    'Set Gemini API Key (Free)',
    'Get API Key from Google',
    'Set OpenAI Key'
  );

  if (choice === 'Set Gemini API Key (Free)') {
    vscode.commands.executeCommand('gitmerge.setGeminiApiKey');
  } else if (choice === 'Get API Key from Google') {
    vscode.env.openExternal(vscode.Uri.parse('https://aistudio.google.com/app/apikey'));
  } else if (choice === 'Set OpenAI Key') {
    vscode.commands.executeCommand('gitmerge.setOpenaiApiKey');
  }
}

/**
 * Runs the Claude Code CLI in non-interactive mode (-p) with streaming JSON
 * output, forwarding assistant text to onChunk. The prompt is written to
 * stdin to avoid command-line length/quoting limits with large diffs.
 */
function analyzeWithClaudeCode(
  modelFamily: string,
  prompt: string,
  onChunk: AnalysisChunkCallback,
  token: vscode.CancellationToken
): Promise<void> {
  const config = vscode.workspace.getConfiguration('gitmerge');
  const cliPath: string = config.get('claudeCodePath') ?? 'claude';

  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  const modelSuffix = modelFamily.split(':')[1]; // "claude-code:sonnet" -> "sonnet"
  if (modelSuffix) {
    args.push('--model', modelSuffix);
  }

  return new Promise<void>((resolve, reject) => {
    const child = spawn(cliPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });

    const cancelSub = token.onCancellationRequested(() => child.kill());

    let stderr = '';
    let buffered = '';
    let sawText = false;

    child.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    child.stdout.on('data', (data: Buffer) => {
      buffered += data.toString();
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? ''; // keep the trailing partial line
      for (const line of lines) {
        const text = extractClaudeText(line);
        if (text) {
          sawText = true;
          onChunk(text);
        }
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      cancelSub.dispose();
      if (err.code === 'ENOENT') {
        reject(new Error(
          `Claude Code CLI not found at "${cliPath}". Please install Claude Code and sign in, ` +
          'or set "gitmerge.claudeCodePath" to its full path.'
        ));
      } else {
        reject(new Error(`Failed to start Claude Code CLI: ${err.message}`));
      }
    });

    child.on('close', (code) => {
      cancelSub.dispose();
      if (token.isCancellationRequested) {
        resolve();
        return;
      }
      const text = extractClaudeText(buffered);
      if (text) {
        sawText = true;
        onChunk(text);
      }
      if (code !== 0 && !sawText) {
        reject(new Error(
          `Claude Code CLI exited with code ${code}. ${stderr.trim() || 'Check that you are signed in (run "claude" in a terminal).'}`
        ));
      } else {
        resolve();
      }
    });

    child.stdin.write(prompt);
    child.stdin.end();
  });
}

/**
 * Pulls assistant text out of one stream-json line. Returns '' for
 * non-assistant events (system, result, tool use) and unparseable lines.
 */
function extractClaudeText(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) {
    return '';
  }
  try {
    const event = JSON.parse(trimmed);
    if (event.type !== 'assistant' || !Array.isArray(event.message?.content)) {
      return '';
    }
    return event.message.content
      .map((part: { type?: string; text?: string }) => (part.type === 'text' ? part.text ?? '' : ''))
      .join('');
  } catch {
    return '';
  }
}

function buildPrompts(
  mr: MergeRequest,
  files: ChangedFile[],
  aiLanguage: string
): { systemPrompt: string; userPrompt: string } {
  const diffContent = buildDiffContent(files);

  const systemPrompt = `You are a senior software engineer performing a code review.
You MUST write your entire response in ${aiLanguage}. All section headings, descriptions, and feedback must be in ${aiLanguage}.
Analyze the provided code diff and give a structured review with these sections:

## Summary
A brief description of what this merge request does.

## Issues Found
List any bugs, logic errors, or problems. Use bullet points. Say "None found" if clean.

## Code Quality
Comment on readability, naming, complexity, and adherence to best practices.

## Security Concerns
Identify any security vulnerabilities (injection, auth issues, data exposure, etc.). Say "None found" if clean.

## Recommendation
End with one of:
✅ **APPROVE** — changes look good
⚠️ **APPROVE WITH SUGGESTIONS** — minor issues but can be merged
❌ **REQUEST CHANGES** — significant issues that should be fixed first

Be concise, specific, and constructive.`;

  const userPrompt = `Please review the following merge request:

**Title:** ${mr.title}
**Branch:** \`${mr.sourceBranch}\` → \`${mr.targetBranch}\`
**Author:** ${mr.author}
**Description:** ${mr.description || 'No description provided'}
**Stats:** +${mr.additions} additions, -${mr.deletions} deletions across ${files.length} files

---

${diffContent}`;

  return { systemPrompt, userPrompt };
}

function buildDiffContent(files: ChangedFile[]): string {
  const MAX_TOTAL_CHARS = 40_000; // stay within context window
  let total = 0;
  const parts: string[] = [];

  for (const file of files) {
    const header = `### ${file.filename} (${file.status}, +${file.additions} -${file.deletions})`;
    let body: string;

    if (!file.patch) {
      body = '_Binary file or no diff available_';
    } else {
      body = '```diff\n' + file.patch + '\n```';
    }

    const piece = header + '\n' + body + '\n\n';

    if (total + piece.length > MAX_TOTAL_CHARS) {
      parts.push(`### ${file.filename} _(diff truncated — file too large)_\n`);
      break;
    }

    parts.push(piece);
    total += piece.length;
  }

  return parts.join('');
}
