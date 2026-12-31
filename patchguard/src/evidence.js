'use strict';

const { analyzeDiff, checkSpriteSecretHygiene } = require('./analyzer');
const { runSandboxCanary } = require('./sandbox');
const { DEMOS } = require('./demos');
const { loadState, formatRunSummary, parseRepoSlug, DEFAULT_DIGEST_REPO } = require('./watchlist');

/**
 * One-call, judge-checkable evidence bundle.
 * Every pitch claim maps to a field here that a reviewer can verify live
 * with a single GET /api/evidence (plus POST /api/scan for a real PR).
 */
function buildEvidence(connectorsInfo) {
  const probe = runSandboxCanary();
  const connectors = (connectorsInfo && connectorsInfo.connectors) || [];
  const state = loadState();
  const lastRun = state.runs.length ? state.runs[state.runs.length - 1] : null;

  return {
    generatedAt: new Date().toISOString(),
    service: 'patchguard',
    version: '1.2.0',
    containment: checkSpriteSecretHygiene(),
    connectors: {
      mode: (connectorsInfo && connectorsInfo.mode) || 'unknown',
      gatewayBase: (connectorsInfo && connectorsInfo.gatewayBase) || null,
      active: connectors.map((c) => ({
        provider: c.provider,
        displayName: c.displayName || null,
        connectionType: c.connectionType || null,
        scopes: c.scopes || null,
        status: c.status || 'live',
      })),
    },
    sandboxProbe: {
      ok: probe.ok,
      mode: probe.mode,
      secretsVisible: probe.secretsVisible,
      checkedSecrets: probe.checkedSecrets,
      envKeysCount: probe.envKeysCount,
      wiped: probe.wiped,
      durationMs: probe.durationMs,
      exitCode: probe.exitCode,
      executedAt: probe.executedAt,
    },
    demoVerdicts: DEMOS.map((demo) => {
      const report = analyzeDiff(demo.diff, { title: demo.title });
      return {
        id: demo.id,
        verdict: report.verdict,
        score: report.score,
        findingsCount: report.stats.findingsCount,
        criticalCount: report.stats.criticalCount,
      };
    }),
    nightly: {
      schedule: 'Daily 09:00 Africa/Lagos via a Fly Sprites Automation that wakes this Sprite, runs src/nightly.js, and lets it sleep again (verify with: fly sprites automations list)',
      digestRepo:
        (parseRepoSlug(process.env.PATCHGUARD_DIGEST_REPO || '') || {}).slug || DEFAULT_DIGEST_REPO,
      watchlist: state.watchlist,
      lastRun,
      recentRuns: state.runs.slice(-5).map((r) => formatRunSummary(r)),
    },
    verifyLivePr: {
      url: 'https://github.com/superfly/sprites-docs/pull/258',
      method: 'POST /api/scan',
      body: { url: 'https://github.com/superfly/sprites-docs/pull/258' },
      expectSourceWhenConnectorLive: 'sprites-github-connector',
    },
    claims: [
      { claim: '0 tracked provider secrets exist in this Sprite environment', verify: 'containment.secretsExposed == 0' },
      { claim: 'GitHub calls route through the Sprites connector gateway', verify: 'connectors.active[] provider == github and status == live; scan source == sprites-github-connector' },
      { claim: 'A real disposable subprocess runs with a stripped env and wipes itself', verify: 'sandboxProbe.ok == true and sandboxProbe.wiped == true' },
      { claim: 'Deterministic demos BLOCK / REVIEW / SAFE', verify: 'demoVerdicts[] verdicts' },
      { claim: 'An unattended daily automation scans watched repos and files a digest issue only on changes', verify: 'nightly.lastRun exists with prsScanned > 0; nightly.lastRun.filedIssue (when changes found) read-back verified' },
    ],
  };
}

module.exports = { buildEvidence };
