import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import { augmentedPath, commonBinDirs, resolveExecutable } from '../services/ai/cliResolver';

const HOME = '/Users/dev';
const existsIn = (files: string[]) => (p: string) => files.includes(p);

test('finds bare name in PATH first', () => {
  const result = resolveExecutable({
    configured: 'claude',
    envPath: ['/a', '/b'].join(path.delimiter),
    extraDirs: commonBinDirs(HOME),
    exists: existsIn(['/b/claude', `${HOME}/.local/bin/claude`]),
    platform: 'darwin',
  });
  assert.equal(result, '/b/claude');
});

test('falls back to common bin dirs when PATH is minimal (GUI launch)', () => {
  const result = resolveExecutable({
    configured: 'agy',
    envPath: '/usr/bin',
    extraDirs: commonBinDirs(HOME),
    exists: existsIn([`${HOME}/.local/bin/agy`]),
    platform: 'darwin',
  });
  assert.equal(result, `${HOME}/.local/bin/agy`);
});

test('falls back to bundled extension binary', () => {
  const bundled = '/ext/anthropic.claude-code/resources/native-binary/claude';
  const result = resolveExecutable({
    configured: 'claude',
    envPath: undefined,
    extraDirs: [],
    fallbackFiles: [bundled],
    exists: existsIn([bundled]),
    platform: 'darwin',
  });
  assert.equal(result, bundled);
});

test('explicit path is used only if it exists', () => {
  const base = { envPath: '/x', extraDirs: [], platform: 'darwin' as const };
  assert.equal(
    resolveExecutable({ ...base, configured: '/opt/claude', exists: existsIn(['/opt/claude']) }),
    '/opt/claude'
  );
  assert.equal(
    resolveExecutable({ ...base, configured: '/opt/claude', exists: existsIn(['/x/claude']) }),
    undefined
  );
});

test('returns undefined for empty or missing executables', () => {
  const base = { envPath: '/x', extraDirs: [], exists: existsIn([]), platform: 'darwin' as const };
  assert.equal(resolveExecutable({ ...base, configured: '   ' }), undefined);
  assert.equal(resolveExecutable({ ...base, configured: 'agy' }), undefined);
});

test('windows tries .exe/.cmd variants', () => {
  const result = resolveExecutable({
    configured: 'claude',
    envPath: 'C:\\bin',
    extraDirs: [],
    exists: (p) => p.endsWith('claude.cmd'),
    platform: 'win32',
  });
  assert.ok(result?.endsWith('claude.cmd'));
});

test('augmentedPath appends common dirs without duplicates', () => {
  const result = augmentedPath(['/usr/bin', `${HOME}/.local/bin`].join(path.delimiter), HOME).split(path.delimiter);
  assert.equal(result[0], '/usr/bin');
  assert.equal(result.filter((d) => d === `${HOME}/.local/bin`).length, 1);
  assert.ok(result.includes('/opt/homebrew/bin'));
});
