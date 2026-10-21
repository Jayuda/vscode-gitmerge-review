import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  extractAntigravityError,
  extractAntigravityText,
  extractClaudeText,
  splitLines,
} from '../services/ai/streamParsers';

test('splitLines keeps trailing partial line', () => {
  const r1 = splitLines('', 'a\nb\npar');
  assert.deepEqual(r1, { lines: ['a', 'b'], rest: 'par' });
  const r2 = splitLines(r1.rest, 'tial\n');
  assert.deepEqual(r2, { lines: ['partial'], rest: '' });
});

test('extractClaudeText returns assistant text only', () => {
  const line = JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'Hello' }, { type: 'tool_use' }, { type: 'text', text: '!' }] },
  });
  assert.equal(extractClaudeText(line), 'Hello!');
  assert.equal(extractClaudeText(JSON.stringify({ type: 'system', subtype: 'init' })), '');
  assert.equal(extractClaudeText(JSON.stringify({ type: 'assistant', message: {} })), '');
  assert.equal(extractClaudeText('not json'), '');
  assert.equal(extractClaudeText('   '), '');
  assert.equal(extractClaudeText('null'), '');
});

test('extractAntigravityText returns agent_response deltas only', () => {
  const delta = (step_type: string, text_delta?: unknown) =>
    JSON.stringify({ event: 'step_update', step_update: { step_type, text_delta } });
  assert.equal(extractAntigravityText(delta('agent_response', 'HELLO')), 'HELLO');
  assert.equal(extractAntigravityText(delta('user_input', 'prompt echo')), '');
  assert.equal(extractAntigravityText(delta('agent_response')), '');
  assert.equal(extractAntigravityText(delta('agent_response', 42)), '');
  assert.equal(extractAntigravityText(JSON.stringify({ event: 'init', init: {} })), '');
  assert.equal(extractAntigravityText('{broken'), '');
});

test('extractAntigravityError reports non-success results', () => {
  const ok = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'x' } });
  assert.equal(extractAntigravityError(ok), undefined);
  const bad = JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'not signed in' } });
  assert.match(extractAntigravityError(bad) ?? '', /ERROR not signed in/);
  assert.equal(extractAntigravityError(JSON.stringify({ event: 'step_update' })), undefined);
  assert.equal(extractAntigravityError('garbage'), undefined);
});
