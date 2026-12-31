'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseRepoSlug,
  addRepo,
  removeRepo,
  loadState,
  saveState,
  assessForDigest,
  buildDigestTitle,
  buildDigestBody,
  countVerdicts,
  MAX_WATCHLIST,
} = require('../src/watchlist');
const { createGitHubIssue } = require('../src/connectors');
const { runNightly } = require('../src/nightly');
const { DEMOS } = require('../src/demos');

test('parseRepoSlug accepts slugs, URLs, and .git suffixes', () => {
  assert.deepEqual(parseRepoSlug('superfly/sprites-docs'), {
    owner: 'superfly',
    repo: 'sprites-docs',
    slug: 'superfly/sprites-docs',
  });
  assert.equal(parseRepoSlug('https://github.com/rammy-creator/patchguard').slug, 'rammy-creator/patchguard');
  assert.equal(parseRepoSlug('https://github.com/rammy-creator/patchguard.git').slug, 'rammy-creator/patchguard');
  assert.equal(parseRepoSlug('  a/b-c_d.e  ').slug, 'a/b-c_d.e');
});

test('parseRepoSlug rejects junk', () => {
  for (const bad of ['', 'foo', 'a/b/c', '/repo', 'owner/', 'own er/repo', 'a//b', null, 42, undefined]) {
    assert.equal(parseRepoSlug(bad), null, `expected null for ${String(bad)}`);
  }
});

test('watchlist add/remove with dupes and cap', () => {
  const state = { watchlist: ['a/b'], seen: {}, runs: [] };
  assert.equal(addRepo(state, 'https://github.com/c/d').ok, true);
  assert.equal(addRepo(state, 'c/d').ok, false);
  assert.equal(addRepo(state, 'not a slug').ok, false);
  assert.equal(removeRepo(state, 'a/b').ok, true);
  assert.equal(removeRepo(state, 'a/b').ok, false);

  const full = { watchlist: Array.from({ length: MAX_WATCHLIST }, (_, i) => `o${i}/r${i}`), seen: {}, runs: [] };
  assert.equal(addRepo(full, 'x/y').ok, false);
});

function entry(overrides = {}) {
  return {
    repo: 'acme/widgets',
    prNumber: 7,
    title: 'Add thing',
    url: 'https://github.com/acme/widgets/pull/7',
    author: 'dev',
    headSha: 'sha1',
    verdict: 'SAFE',
    score: 0,
    findingsCount: 0,
    criticalCount: 0,
    findings: [],
    scannedAt: '2026-12-31T09:00:00.000Z',
    ...overrides,
  };
}

test('assessForDigest files only on new or changed PRs', () => {
  const first = assessForDigest([entry()], {});
  assert.equal(first.shouldFile, true);
  assert.equal(first.changed.length, 1);

  const again = assessForDigest([entry()], first.updatedSeen);
  assert.equal(again.shouldFile, false);

  const newHead = assessForDigest([entry({ headSha: 'sha2' })], first.updatedSeen);
  assert.equal(newHead.shouldFile, true);

  const flipped = assessForDigest([entry({ verdict: 'BLOCK', score: 92 })], first.updatedSeen);
  assert.equal(flipped.shouldFile, true);
  assert.equal(flipped.changed[0].verdict, 'BLOCK');
});

test('digest title and body carry verdicts and PR links', () => {
  const results = [
    entry({ verdict: 'BLOCK', score: 92, findings: ['Install lifecycle script'] }),
    entry({ prNumber: 8, verdict: 'SAFE', score: 0 }),
  ];
  const counts = countVerdicts(results);
  assert.deepEqual(counts, { BLOCK: 1, REVIEW: 0, SAFE: 1 });
  const body = buildDigestBody({ generatedAt: '2026-12-31T09:00:00.000Z', results, changed: results, counts });
  assert.match(buildDigestTitle('2026-12-31T09:00:00.000Z'), /PatchGuard nightly watch — 2026-12-31/);
  assert.match(body, /1 BLOCK · 0 REVIEW · 1 SAFE/);
  assert.match(body, /acme\/widgets#7/);
  assert.match(body, /Install lifecycle script/);
});

test('loadState/saveState round-trip and defaults', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchguard-state-'));
  const file = path.join(dir, 'state.json');
  const fresh = loadState(file);
  assert.ok(fresh.watchlist.length >= 1);
  saveState({ watchlist: ['x/y', 'junk', 'x/y'], seen: { 'x/y#1': { verdict: 'SAFE' } }, runs: [] }, file);
  const loaded = loadState(file);
  assert.deepEqual(loaded.watchlist, ['x/y']);
  assert.equal(loaded.seen['x/y#1'].verdict, 'SAFE');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('createGitHubIssue refuses unauthenticated writes', async () => {
  await assert.rejects(
    createGitHubIssue('o', 'r', 'title', 'body', { connectors: [] }),
    /not live/,
  );
});

test('runNightly files once, stays quiet when unchanged, refiles on verdict flip', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchguard-nightly-'));
  const file = path.join(dir, 'state.json');
  saveState({ watchlist: ['acme/widgets'], seen: {}, runs: [] }, file);

  const evil = DEMOS.find((d) => d.id === 'evil-postinstall') || DEMOS[0];
  const clean = DEMOS.find((d) => d.id === 'clean-docs-fix') || DEMOS[DEMOS.length - 1];

  let createCalls = 0;
  let createdTitle = '';
  const makeDeps = (diff) => ({
    listOpenPRs: async () => [{
      number: 7,
      title: 'Add thing',
      author: 'dev',
      url: 'https://github.com/acme/widgets/pull/7',
      headSha: 'sha1',
      transport: 'test',
    }],
    fetchGitHubPr: async () => ({ diff, transport: 'test', title: 'Add thing', url: 'https://github.com/acme/widgets/pull/7' }),
    createGitHubIssue: async (owner, repo, title) => {
      createCalls += 1;
      createdTitle = title;
      return { number: 40 + createCalls, url: `https://github.com/${owner}/${repo}/issues/${40 + createCalls}`, title };
    },
    getGitHubIssue: async () => ({ number: 0, title: createdTitle, url: '', state: 'open' }),
  });

  const run1 = await runNightly({ statePath: file, deps: makeDeps(evil.diff) });
  assert.equal(run1.run.decision, 'filed');
  assert.equal(run1.run.counts.BLOCK, 1);
  assert.equal(run1.run.filedIssue.verified, true);
  assert.equal(createCalls, 1);

  const run2 = await runNightly({ statePath: file, deps: makeDeps(evil.diff) });
  assert.equal(run2.run.decision, 'no-changes');
  assert.equal(run2.run.filedIssue, null);
  assert.equal(createCalls, 1);

  const run3 = await runNightly({ statePath: file, deps: makeDeps(clean.diff) });
  assert.equal(run3.run.verdicts, undefined);
  assert.equal(run3.run.counts.SAFE, 1);
  assert.equal(run3.run.decision, 'filed');
  assert.equal(createCalls, 2);

  const persisted = loadState(file);
  assert.equal(persisted.runs.length, 3);
  assert.equal(persisted.seen['acme/widgets#7'].verdict, 'SAFE');

  fs.rmSync(dir, { recursive: true, force: true });
});
