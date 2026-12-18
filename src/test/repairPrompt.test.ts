import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildRepairPrompt, buildRepairKickoff, shQuote, psQuote } from '../utils/repairPrompt';

const base = {
  provider: 'gitlab' as const,
  number: 42,
  title: 'Add login',
  url: 'https://gitlab.com/g/r/-/merge_requests/42',
  sourceBranch: 'feature/login',
  targetBranch: 'main',
  changedFiles: ['src/a.ts', 'src/b.ts'],
  analysis: '## Issues\n- null check missing in a.ts\n',
};

test('buildRepairPrompt includes MR reference, branches, files and analysis', () => {
  const p = buildRepairPrompt(base);
  assert.match(p, /MR !42/);
  assert.match(p, /feature\/login → main/);
  assert.match(p, /- src\/a\.ts\n- src\/b\.ts/);
  assert.match(p, /null check missing in a\.ts/);
  assert.match(p, /Do NOT commit or push/);
});

test('buildRepairPrompt uses PR # for GitHub and handles empty file list', () => {
  const p = buildRepairPrompt({ ...base, provider: 'github', changedFiles: [] });
  assert.match(p, /PR #42/);
  assert.match(p, /\(file list unavailable\)/);
});

test('buildRepairKickoff points at the prompt file', () => {
  assert.equal(buildRepairKickoff('/tmp/x.md'), 'Read the repair instructions in /tmp/x.md and carry them out.');
});

test('shell quoting escapes single quotes', () => {
  assert.equal(shQuote("it's"), `'it'\\''s'`);
  assert.equal(psQuote("it's"), `'it''s'`);
});
