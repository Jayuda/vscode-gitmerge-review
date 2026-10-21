import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  parseRemotePath,
  getMrProjectPath,
  isMrInRepoSet,
  parseGitConfigRemoteUrls,
} from '../utils/repoMatching';

test('parseRemotePath handles scp-like SSH remotes', () => {
  assert.equal(parseRemotePath('git@github.com:Owner/Repo.git'), 'owner/repo');
  assert.equal(parseRemotePath('git@gitlab.com:group/sub/repo.git'), 'group/sub/repo');
});

test('parseRemotePath handles https and ssh:// remotes', () => {
  assert.equal(parseRemotePath('https://github.com/owner/repo.git'), 'owner/repo');
  assert.equal(parseRemotePath('https://github.com/owner/repo/'), 'owner/repo');
  assert.equal(parseRemotePath('https://user:tok@gitlab.example.com/g/s/r.git'), 'g/s/r');
  assert.equal(parseRemotePath('ssh://git@gitlab.example.com:2222/g/r.git'), 'g/r');
});

test('parseRemotePath returns undefined for empty / local paths', () => {
  assert.equal(parseRemotePath(''), undefined);
  assert.equal(parseRemotePath('   '), undefined);
  assert.equal(parseRemotePath('/Users/me/local/repo'), undefined);
});

test('getMrProjectPath extracts project path from GitHub and GitLab URLs', () => {
  assert.equal(
    getMrProjectPath({ url: 'https://github.com/Owner/Repo/pull/12', repoFullName: 'x/y' }),
    'owner/repo'
  );
  assert.equal(
    getMrProjectPath({ url: 'https://gitlab.com/group/sub/repo/-/merge_requests/3', repoFullName: 'group/sub' }),
    'group/sub/repo'
  );
  assert.equal(
    getMrProjectPath({ url: 'https://gitlab.old/group/repo/merge_requests/3', repoFullName: 'x/y' }),
    'group/repo'
  );
});

test('getMrProjectPath falls back to repoFullName on bad URL', () => {
  assert.equal(getMrProjectPath({ url: 'not a url', repoFullName: 'A/B' }), 'a/b');
});

test('isMrInRepoSet matches exact and suffix paths only', () => {
  const repos = new Set(['owner/repo', 'gitlab/group/sub/repo']);
  const mr = (url: string) => ({ url, repoFullName: '' });
  assert.equal(isMrInRepoSet(mr('https://github.com/owner/repo/pull/1'), repos), true);
  assert.equal(isMrInRepoSet(mr('https://gitlab.x/group/sub/repo/-/merge_requests/1'), repos), true);
  assert.equal(isMrInRepoSet(mr('https://github.com/owner/other/pull/1'), repos), false);
  assert.equal(isMrInRepoSet(mr('https://github.com/wner/repo/pull/1'), repos), false);
  assert.equal(isMrInRepoSet(mr('https://github.com/owner/repo/pull/1'), new Set()), false);
});

test('parseGitConfigRemoteUrls reads url entries under remote sections only', () => {
  const config = [
    '[core]',
    '\trepositoryformatversion = 0',
    '[remote "origin"]',
    '\turl = git@github.com:owner/repo.git',
    '\tfetch = +refs/heads/*:refs/remotes/origin/*',
    '[remote "upstream"]',
    '  url=https://github.com/up/repo.git',
    '[submodule "lib"]',
    '\turl = https://github.com/other/lib.git',
  ].join('\n');
  assert.deepEqual(parseGitConfigRemoteUrls(config), [
    'git@github.com:owner/repo.git',
    'https://github.com/up/repo.git',
  ]);
});
