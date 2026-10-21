/**
 * Pure (vscode-free) helpers for parsing NDJSON output of local AI agent CLIs.
 * Kept free of `vscode` imports so they can be unit-tested with `node --test`.
 */

/**
 * Splits an incoming stdout chunk into complete lines.
 * Returns the complete lines and the trailing partial line to carry over.
 */
export function splitLines(buffered: string, incoming: string): { lines: string[]; rest: string } {
  const parts = (buffered + incoming).split('\n');
  const rest = parts.pop() ?? '';
  return { lines: parts, rest };
}

function parseJson(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Claude Code (`claude -p --output-format stream-json --verbose`).
 * Returns assistant text from one line, '' for any other event.
 */
export function extractClaudeText(line: string): string {
  const event = parseJson(line);
  if (!event || event.type !== 'assistant') {
    return '';
  }
  const message = event.message as { content?: unknown } | undefined;
  if (!Array.isArray(message?.content)) {
    return '';
  }
  return message.content
    .map((part: { type?: string; text?: string }) => (part?.type === 'text' ? part.text ?? '' : ''))
    .join('');
}

/**
 * Antigravity CLI (`agy --output-format stream-json --print=...`).
 * Returns the streamed `text_delta` of agent responses, '' for any other event.
 */
export function extractAntigravityText(line: string): string {
  const event = parseJson(line);
  if (!event || event.event !== 'step_update') {
    return '';
  }
  const update = event.step_update as { step_type?: string; text_delta?: unknown } | undefined;
  if (update?.step_type !== 'agent_response' || typeof update.text_delta !== 'string') {
    return '';
  }
  return update.text_delta;
}

/**
 * Antigravity CLI final `result` event. Returns an error message when the
 * run did not succeed, otherwise undefined.
 */
export function extractAntigravityError(line: string): string | undefined {
  const event = parseJson(line);
  if (!event || event.event !== 'result') {
    return undefined;
  }
  const result = event.result as { status?: string; error?: unknown } | undefined;
  if (!result || result.status === 'SUCCESS') {
    return undefined;
  }
  const detail = typeof result.error === 'string' ? result.error : JSON.stringify(result.error ?? '');
  return `Antigravity run ended with status ${result.status ?? 'UNKNOWN'} ${detail}`.trim();
}
