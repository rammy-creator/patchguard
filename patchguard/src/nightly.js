'use strict';

/**
 * PatchGuard nightly watch runner.
 *
 * Executed unattended by a Fly Sprites Automation (daily cron wakes the
 * sleeping Sprite, runs this file, then lets it sleep again) — or on demand
 * via POST /api/nightly/run. It:
 *   1. lists open PRs on every watched repo through the GitHub connector,
 *   2. scans each diff with the same deterministic analyzer as the web UI,
 *   3. files ONE digest issue on the PatchGuard repo — but only when a PR
 *      is new or changed since the last filed digest (no issue spam),
 *   4. records the run in data/state.json, which /api/evidence exposes.
 *
 * Paths are resolved relative to this file, never the process cwd, so the
 * automation command stays a single absolute-path invocation.
 *
 * CLI:  node src/nightly.js   (exit 1 only if every repo failed to scan)
 */

const { analyzeDiff } = require('./analyzer');
const connectors = require('./connectors');
const {
  DEFAULT_DIGEST_REPO,
  parseRepoSlug,
  loadState,
  saveState,
  assessForDigest,
  buildDigestTitle,
  buildDigestBody,
  countVerdicts,
} = require('./watchlist');

async function runNightly(opts = {}) {
  const deps = {
    listOpenPRs: connectors.listOpenPRs,
    fetchGitHubPr: connectors.fetchGitHubPr,
    createGitHubIssue: connectors.createGitHubIssue,
    getGitHubIssue: connectors.getGitHubIssue,
    ...(opts.deps || {}),
  };
  const digestTarget =
    parseRepoSlug(opts.digestRepo || process.env.PATCHGUARD_DIGEST_REPO || DEFAULT_DIGEST_REPO) ||
    parseRepoSlug(DEFAULT_DIGEST_REPO);
  const maxPerRepo = opts.maxPerRepo || Number(process.env.PATCHGUARD_MAX_PRS_PER_REPO || 10);

  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const state = loadState(opts.statePath);
  const results = [];
  const errors = [];

  for (const slug of state.watchlist) {
    const p = parseRepoSlug(slug);
    if (!p) continue;
    let prs;
    try {
      prs = await deps.listOpenPRs(p.owner, p.repo, { perPage: maxPerRepo });
    } catch (err) {
      errors.push(`${slug}: ${err.message}`);
      continue;
    }
    for (const pr of prs.slice(0, maxPerRepo)) {
      try {
        const fetched = await deps.fetchGitHubPr(p.owner, p.repo, pr.number);
        const report = analyzeDiff(fetched.diff, {
          title: pr.title || fetched.title,
          source: fetched.transport,
          repo: slug,
          prNumber: pr.number,
          author: pr.author,
          url: pr.url || fetched.url,
        });
        results.push({
          repo: slug,
          prNumber: pr.number,
          title: pr.title || fetched.title,
          url: pr.url || fetched.url,
          author: pr.author,
          headSha: pr.headSha || null,
          verdict: report.verdict,
          score: report.score,
          findingsCount: report.stats.findingsCount,
          criticalCount: report.stats.criticalCount,
          findings: report.findings.slice(0, 3).map((f) => f.title),
          scannedAt: new Date().toISOString(),
        });
      } catch (err) {
        errors.push(`${slug}#${pr.number}: ${err.message}`);
      }
    }
  }

  const digest = assessForDigest(results, state.seen || {});
  const counts = countVerdicts(results);
  const run = {
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - t0,
    timezone: process.env.PATCHGUARD_TZ || 'Africa/Lagos',
    reposWatched: state.watchlist.length,
    prsScanned: results.length,
    counts,
    errors,
    decision: digest.shouldFile ? 'digest-ready' : 'no-changes',
    filedIssue: null,
    issueError: null,
  };

  if (digest.shouldFile) {
    try {
      const title = buildDigestTitle(run.finishedAt);
      const body = buildDigestBody({ generatedAt: run.finishedAt, results, changed: digest.changed, counts });
      const issue = await deps.createGitHubIssue(digestTarget.owner, digestTarget.repo, title, body);
      let verified = false;
      try {
        const readBack = await deps.getGitHubIssue(digestTarget.owner, digestTarget.repo, issue.number);
        verified = readBack.title === issue.title;
      } catch {
        verified = false;
      }
      run.filedIssue = {
        number: issue.number,
        url: issue.url,
        title: issue.title,
        repo: digestTarget.slug,
        verified,
      };
      run.decision = 'filed';
      state.seen = digest.updatedSeen; // persist only after a successful filing
    } catch (err) {
      run.issueError = err.message;
      run.decision = 'digest-failed'; // seen intentionally NOT updated: next run retries
    }
  }

  state.runs = [...(state.runs || []), run].slice(-30);
  saveState(state, opts.statePath);
  return { run, results };
}

if (require.main === module) {
  runNightly()
    .then(({ run }) => {
      console.log(JSON.stringify(run, null, 2));
      const fatal = run.prsScanned === 0 && run.errors.length > 0 && run.reposWatched > 0;
      process.exit(fatal ? 1 : 0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { runNightly };
