import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { mrKey, resolveSelection, uniqueMergeRequests } from '../utils/selection';

const mr = (provider: string, repo: string, n: number) => ({ provider, repoFullName: repo, number: n });

test('mrKey is stable and distinguishes provider, repo and number', () => {
  assert.equal(mrKey(mr('github', 'o/r', 1)), 'github:o/r#1');
  assert.notEqual(mrKey(mr('github', 'o/r', 1)), mrKey(mr('gitlab', 'o/r', 1)));
  assert.notEqual(mrKey(mr('github', 'o/r', 1)), mrKey(mr('github', 'o/x', 1)));
});

test('resolveSelection prefers the multi-selection passed by VS Code', () => {
  const key = (s: string) => s;
  assert.deepEqual(resolveSelection('a', ['a', 'b', 'c'], ['a'], key), ['a', 'b', 'c']);
});

test('resolveSelection falls back to the tree view selection when the clicked item is part of it', () => {
  const key = (s: { k: string }) => s.k;
  const clicked = { k: 'b' };
  const viewSel = [{ k: 'a' }, { k: 'b' }, { k: 'c' }];
  assert.deepEqual(resolveSelection(clicked, undefined, viewSel, key), viewSel);
  assert.deepEqual(resolveSelection(clicked, [], viewSel, key), viewSel);
});

test('resolveSelection uses only the clicked item when it is outside the tree selection', () => {
  const key = (s: string) => s;
  assert.deepEqual(resolveSelection('z', undefined, ['a', 'b'], key), ['z']);
});

test('resolveSelection uses the tree selection when nothing was clicked (command palette)', () => {
  const key = (s: string) => s;
  assert.deepEqual(resolveSelection(undefined, undefined, ['a', 'b'], key), ['a', 'b']);
  assert.deepEqual(resolveSelection(undefined, undefined, [], key), []);
});

test('uniqueMergeRequests flattens groups and de-dupes by key, keeping order', () => {
  const a = mr('github', 'o/r', 1);
  const b = mr('github', 'o/r', 2);
  const c = mr('gitlab', 'g/p', 1);
  const result = uniqueMergeRequests([[a, b], [b, c], [{ ...a }]]);
  assert.deepEqual(result, [a, b, c]);
});

test('uniqueMergeRequests does not mutate its input', () => {
  const groups = [[mr('github', 'o/r', 1)], [mr('github', 'o/r', 1)]];
  const snapshot = JSON.stringify(groups);
  uniqueMergeRequests(groups);
  assert.equal(JSON.stringify(groups), snapshot);
});
