'use strict';

/**
 * Nightly watchlist state + pure digest logic for PatchGuard.
 *
 * State lives in data/state.json next to the app (created at runtime on the
 * Sprite; never committed with run data). The Fly Sprites Automation runs
 * `node src/nightly.js` daily; the web server reads the same file per
 * request, so judge visits always see the latest unattended runs.
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_DIGEST_REPO = 'rammy-creator/patchguard';
const DEFAULT_WATCHLIST = ['superfly/sprites-docs', 'rammy-creator/patchguard'];
const MAX_WATCHLIST = 20;
const MAX_RUNS_KEPT = 30;

function statePath(override) {
  if (override) return override;
  if (process.env.PATCHGUARD_STATE) return process.env.PATCHGUARD_STATE;
  return path.join(__dirname, '..', 'data', 'state.json');
}

function parseRepoSlug(input) {
  if (typeof input !== 'string') return null;
  let s = input.trim();
  if (!s) return null;
  s = s.replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  const m = s.match(/^([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]{1,100})$/);
  if (!m) return null;
  const owner = m[1];
  const repo = m[2].replace(/\.git$/i, '');
  if (repo === '.' || repo === '..') return null;
  return { owner, repo, slug: `${owner}/${repo}` };
}

function normalizeWatchlist(list) {
  const out = [];
  const seen = new Set();
  for (const entry of Array.isArray(list) ? list : []) {
    const p = parseRepoSlug(entry);
    if (!p) continue;
    const key = p.slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p.slug);
    if (out.length >= MAX_WATCHLIST) break;
  }
  return out;
}

function defaultState() {
  return { watchlist: [...DEFAULT_WATCHLIST], seen: {}, runs: [] };
}

function loadState(file) {
  const p = statePath(file);
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      watchlist: normalizeWatchlist(parsed.watchlist),
      seen: parsed.seen && typeof parsed.seen === 'object' ? parsed.seen : {},
      runs: Array.isArray(parsed.runs) ? parsed.runs.slice(-MAX_RUNS_KEPT) : [],
    };
  } catch {
    return defaultState();
  }
}

function saveState(state, file) {
  const p = statePath(file);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
}

function addRepo(state, input) {
  const parsed = parseRepoSlug(input);
  if (!parsed) return { ok: false, error: 'Enter a repo as owner/repo (or a full github.com URL).' };
  if (state.watchlist.some((w) => w.toLowerCase() === parsed.slug.toLowerCase())) {
    return { ok: false, error: `${parsed.slug} is already watched.` };
  }
  if (state.watchlist.length >= MAX_WATCHLIST) {
    return { ok: false, error: `Watchlist is capped at ${MAX_WATCHLIST} repos.` };
  }
  state.watchlist.push(parsed.slug);
  return { ok: true, slug: parsed.slug };
}

function removeRepo(state, input) {
  const parsed = parseRepoSlug(input);
  if (!parsed) return { ok: false, error: 'Enter a repo as owner/repo.' };
  const before = state.watchlist.length;
  state.watchlist = state.watchlist.filter((w) => w.toLowerCase() !== parsed.slug.toLowerCase());
  return { ok: state.watchlist.length !== before, slug: parsed.slug };
}

function prKey(repoSlug, prNumber) {
  return `${repoSlug}#${prNumber}`;
}

const VERDICT_RANK = { BLOCK: 0, REVIEW: 1, SAFE: 2 };

function countVerdicts(results) {
  const counts = { BLOCK: 0, REVIEW: 0, SAFE: 0 };
  for (const r of results) {
    if (r.verdict === 'BLOCK') counts.BLOCK += 1;
    else if (r.verdict === 'REVIEW') counts.REVIEW += 1;
    else counts.SAFE += 1;
  }
  return counts;
}

function sortResults(results) {
  return [...results].sort((a, b) => {
    const ra = VERDICT_RANK[a.verdict] ?? 3;
    const rb = VERDICT_RANK[b.verdict] ?? 3;
    if (ra !== rb) return ra - rb;
    if (b.score !== a.score) return b.score - a.score;
    return prKey(a.repo, a.prNumber).localeCompare(prKey(b.repo, b.prNumber));
  });
}

/**
 * Decide whether a digest issue is warranted: any PR that is new, changed
 * verdict/score, or has a new head commit since the last *filed* digest.
 * The caller only persists `updatedSeen` after a successful filing, so a
 * failed write is retried on the next run instead of silently dropped.
 */
function assessForDigest(results, seen) {
  const sorted = sortResults(results);
  const changed = sorted.filter((r) => {
    const prev = seen[prKey(r.repo, r.prNumber)];
    if (!prev) return true;
    return prev.verdict !== r.verdict || prev.score !== r.score || prev.headSha !== r.headSha;
  });
  const updatedSeen = { ...seen };
  for (const r of sorted) {
    updatedSeen[prKey(r.repo, r.prNumber)] = {
      verdict: r.verdict,
      score: r.score,
      headSha: r.headSha || null,
      lastScannedAt: r.scannedAt || new Date().toISOString(),
    };
  }
  return { shouldFile: changed.length > 0, changed, updatedSeen, sorted };
}

function buildDigestTitle(finishedAtIso) {
  return `PatchGuard nightly watch — ${String(finishedAtIso).slice(0, 10)}`;
}

function buildDigestBody({ generatedAt, results, changed, counts }) {
  const lines = [
    `## 🛡️ PatchGuard nightly watch — ${String(generatedAt).slice(0, 10)}`,
    '',
    `Scanned **${results.length} open PR(s)** on watched repos: **${counts.BLOCK} BLOCK · ${counts.REVIEW} REVIEW · ${counts.SAFE} SAFE**.`,
    `${changed.length} new or changed since the last digest (unchanged PRs are not re-notified).`,
    '',
  ];

  const attention = changed.filter((r) => r.verdict !== 'SAFE');
  const clear = changed.filter((r) => r.verdict === 'SAFE');

  if (attention.length) {
    lines.push('### Needs attention');
    for (const r of attention) {
      lines.push(`- [${r.repo}#${r.prNumber}](${r.url}) — **${r.verdict} ${r.score}** — ${r.title}`);
      for (const f of (r.findings || []).slice(0, 3)) lines.push(`  - ${f}`);
    }
    lines.push('');
  }
  if (clear.length) {
    lines.push('### New or changed, but clear');
    for (const r of clear) {
      lines.push(`- [${r.repo}#${r.prNumber}](${r.url}) — **SAFE ${r.score}** — ${r.title}`);
    }
    lines.push('');
  }

  lines.push(
    '---',
    '_Generated unattended by [PatchGuard](https://github.com/rammy-creator/patchguard) on a Fly.io Sprite: a daily Sprites Automation wakes the machine, scans watched repos through the GitHub connector (zero secrets on the box), and files this digest only when something is new or changed._',
    'Verify everything live: https://patchguard-airlock-caix5.sprites.app/api/evidence',
  );
  return lines.join('\n');
}

function formatRunSummary(run) {
  if (!run) return 'No nightly runs recorded yet.';
  const digest = run.filedIssue
    ? `digest filed: #${run.filedIssue.number} (${run.filedIssue.verified ? 'read-back verified' : 'unverified'})`
    : run.issueError
      ? `digest filing FAILED: ${run.issueError}`
      : 'no changes — no digest filed';
  return `${run.finishedAt} · watched ${run.reposWatched} repo(s), scanned ${run.prsScanned} PR(s) · BLOCK ${run.counts.BLOCK} REVIEW ${run.counts.REVIEW} SAFE ${run.counts.SAFE} · ${digest} · ${run.durationMs}ms`;
}

module.exports = {
  DEFAULT_DIGEST_REPO,
  DEFAULT_WATCHLIST,
  MAX_WATCHLIST,
  statePath,
  parseRepoSlug,
  normalizeWatchlist,
  loadState,
  saveState,
  addRepo,
  removeRepo,
  prKey,
  countVerdicts,
  sortResults,
  assessForDigest,
  buildDigestTitle,
  buildDigestBody,
  formatRunSummary,
};
