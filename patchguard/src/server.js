'use strict';

const http = require('node:http');
const { analyzeDiff, checkSpriteSecretHygiene, formatMarkdownReport } = require('./analyzer');
const { discoverConnectors, parseGitHubPrUrl, fetchGitHubPr } = require('./connectors');
const { runSandboxCanary } = require('./sandbox');
const { buildEvidence } = require('./evidence');
const { DEMOS } = require('./demos');
const { loadState, saveState, addRepo, removeRepo, parseRepoSlug, DEFAULT_DIGEST_REPO } = require('./watchlist');
const { runNightly } = require('./nightly');

const VERSION = '1.2.1';

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error('Request body too large (max 512 KB).'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON body.'));
      }
    });
    req.on('error', reject);
  });
}

const HTML_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>PatchGuard — PR Blast-Radius Airlock</title>
  <style>
    :root {
      --bg: #070b12;
      --surface: #0f1623;
      --surface-2: #151e30;
      --border: #243047;
      --text: #e6edf7;
      --muted: #8ea0bd;
      --accent: #38bdf8;
      --safe: #22c55e;
      --safe-bg: rgba(34, 197, 94, 0.12);
      --review: #f59e0b;
      --review-bg: rgba(245, 158, 11, 0.12);
      --block: #ef4444;
      --block-bg: rgba(239, 68, 68, 0.14);
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: var(--sans);
      background: radial-gradient(circle at top right, #0e1a2f 0%, var(--bg) 50%);
      color: var(--text);
      line-height: 1.5;
      min-height: 100vh;
    }
    .wrap { max-width: 1080px; margin: 0 auto; padding: 28px 20px 64px; }
    header {
      display: flex; flex-wrap: wrap; gap: 16px;
      align-items: center; justify-content: space-between;
      border-bottom: 1px solid var(--border);
      padding-bottom: 20px; margin-bottom: 28px;
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .logo {
      width: 40px; height: 40px; border-radius: 10px;
      background: linear-gradient(135deg, #0ea5e9, #6366f1);
      display: grid; place-items: center; flex-shrink: 0;
      box-shadow: 0 0 24px rgba(56, 189, 248, 0.25);
    }
    h1 { font-size: 1.45rem; margin: 0; letter-spacing: -0.02em; }
    .tagline { margin: 2px 0 0; color: var(--muted); font-size: 0.9rem; }
    .pill-row { display: flex; flex-wrap: wrap; gap: 8px; }
    .pill {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 6px 11px; border-radius: 999px;
      font-size: 0.78rem; font-weight: 600;
      background: var(--surface); border: 1px solid var(--border);
      color: var(--text);
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--safe); }
    .dot.warn { background: var(--review); }
    .hero {
      display: grid; grid-template-columns: 1.25fr 0.75fr; gap: 20px;
      margin-bottom: 24px;
    }
    @media (max-width: 820px) { .hero { grid-template-columns: 1fr; } }
    .card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: 14px; padding: 20px;
    }
    .card h2 { font-size: 0.95rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin: 0 0 12px; }
    .input-row { display: flex; gap: 10px; margin-bottom: 12px; }
    @media (max-width: 560px) { .input-row { flex-direction: column; } }
    input[type="text"], textarea {
      width: 100%; background: var(--bg); color: var(--text);
      border: 1px solid var(--border); border-radius: 9px;
      padding: 11px 13px; font-size: 0.92rem; font-family: inherit;
    }
    textarea { font-family: var(--mono); font-size: 0.8rem; min-height: 110px; resize: vertical; }
    input:focus, textarea:focus { outline: 2px solid rgba(56, 189, 248, 0.45); border-color: var(--accent); }
    button {
      cursor: pointer; border: 0; border-radius: 9px;
      font-family: inherit; font-weight: 600; font-size: 0.9rem;
      padding: 11px 18px; transition: transform 0.08s ease, opacity 0.15s ease;
    }
    button:active { transform: translateY(1px); }
    .btn-primary { background: var(--accent); color: #04121f; white-space: nowrap; }
    .btn-primary:hover { opacity: 0.92; }
    .demo-grid { display: grid; grid-template-columns: 1fr; gap: 8px; }
    .demo-btn {
      text-align: left; background: var(--surface-2); color: var(--text);
      border: 1px solid var(--border); padding: 11px 13px;
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
    }
    .demo-btn:hover { border-color: var(--accent); }
    .demo-sub { display: block; font-size: 0.78rem; color: var(--muted); font-weight: 400; margin-top: 2px; }
    .badge {
      font-size: 0.7rem; font-weight: 700; padding: 3px 8px; border-radius: 6px;
      letter-spacing: 0.04em; white-space: nowrap;
    }
    .badge.BLOCK { background: var(--block-bg); color: #fca5a5; border: 1px solid rgba(239,68,68,0.4); }
    .badge.REVIEW { background: var(--review-bg); color: #fcd34d; border: 1px solid rgba(245,158,11,0.4); }
    .badge.SAFE { background: var(--safe-bg); color: #86efac; border: 1px solid rgba(34,197,94,0.4); }
    .toggle-diff {
      background: transparent; color: var(--accent); padding: 4px 0; font-size: 0.82rem;
    }
    .result { margin-top: 8px; }
    .verdict-banner {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 16px; padding: 20px; border-radius: 14px; border: 1px solid var(--border);
      margin-bottom: 18px;
    }
    .verdict-banner.BLOCK { background: var(--block-bg); border-color: rgba(239,68,68,0.5); }
    .verdict-banner.REVIEW { background: var(--review-bg); border-color: rgba(245,158,11,0.5); }
    .verdict-banner.SAFE { background: var(--safe-bg); border-color: rgba(34,197,94,0.5); }
    .score-ring {
      width: 72px; height: 72px; border-radius: 50%;
      display: grid; place-items: center; font-weight: 800; font-size: 1.35rem;
      background: var(--bg); border: 4px solid currentColor; flex-shrink: 0;
    }
    .verdict-banner.BLOCK .score-ring { color: var(--block); }
    .verdict-banner.REVIEW .score-ring { color: var(--review); }
    .verdict-banner.SAFE .score-ring { color: var(--safe); }
    .stats {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
      gap: 10px; margin-bottom: 18px;
    }
    .stat { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; }
    .stat-label { font-size: 0.75rem; color: var(--muted); }
    .stat-val { font-size: 1.25rem; font-weight: 700; margin-top: 2px; }
    .finding {
      background: var(--surface); border: 1px solid var(--border);
      border-left: 4px solid var(--review);
      border-radius: 10px; padding: 15px 16px; margin-bottom: 10px;
    }
    .finding.critical { border-left-color: var(--block); }
    .finding.medium { border-left-color: var(--accent); }
    .finding-head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; align-items: center; }
    .finding-title { font-weight: 700; font-size: 0.96rem; }
    .finding-file { font-family: var(--mono); font-size: 0.78rem; color: var(--accent); margin: 4px 0 6px; }
    .finding-exp { font-size: 0.86rem; color: var(--muted); margin: 0 0 8px; }
    pre {
      margin: 0; background: var(--bg); border: 1px solid var(--border);
      border-radius: 8px; padding: 10px 12px; overflow-x: auto;
      font-family: var(--mono); font-size: 0.78rem; color: #fecaca;
    }
    .error-box {
      background: var(--block-bg); border: 1px solid rgba(239,68,68,0.5);
      color: #fecaca; padding: 12px 14px; border-radius: 10px; font-size: 0.9rem; margin-bottom: 14px;
    }
    footer {
      margin-top: 32px; padding-top: 16px; border-top: 1px solid var(--border);
      font-size: 0.8rem; color: var(--muted); display: flex; flex-wrap: wrap; justify-content: space-between; gap: 10px;
    }
    .hidden { display: none; }
    @media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div class="brand">
        <div class="logo" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
            <path d="m9 12 2 2 4-4"/>
          </svg>
        </div>
        <div>
          <h1>PatchGuard</h1>
          <p class="tagline">PR Blast-Radius Airlock &middot; Untrusted diffs stay inside a Fly.io Sprite with 0 secrets on the box. A harmless-looking PR can hide a <code>postinstall</code> hook that steals your token &mdash; PatchGuard returns BLOCK, REVIEW, or SAFE before you merge.</p>
        </div>
      </div>
      <div class="pill-row">
        <span class="pill" id="secretPill"><span class="dot"></span>Checking secrets…</span>
        <span class="pill" id="connectorPill"><span class="dot warn"></span>Checking gateway…</span>
      </div>
    </header>

    <section class="hero">
      <div class="card">
        <h2>Scan a GitHub PR or Raw Diff</h2>
        <div class="input-row">
          <input id="prUrl" type="text" placeholder="https://github.com/owner/repo/pull/123" aria-label="GitHub Pull Request URL" />
          <button class="btn-primary" id="scanUrlBtn">Analyze PR</button>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center;">
          <button class="toggle-diff" id="toggleDiffBtn" type="button">+ Or paste a raw unified diff</button>
          <button class="toggle-diff" id="tryLivePrBtn" type="button">Try live Fly.io PR (superfly/sprites-docs#258) &rarr;</button>
        </div>
        <div id="diffBox" class="hidden" style="margin-top:8px;">
          <textarea id="rawDiff" placeholder="diff --git a/package.json b/package.json&#10;+  &quot;postinstall&quot;: &quot;node evil.js&quot;"></textarea>
          <div style="margin-top:8px;">
            <button class="btn-primary" id="scanDiffBtn" type="button">Scan Diff</button>
          </div>
        </div>
        <p style="font-size:0.8rem;color:var(--muted);margin:12px 0 0;">
          <strong>How it works:</strong> The Sprite never holds your GitHub token. API calls route through the Fly.io Sprites gateway, and <strong>deterministic code</strong> scores every added line for lifecycle hooks, secret harvesting, network egress, and CI escalation.
        </p>
      </div>

      <div class="card">
        <h2>Instant 1-Click Demos</h2>
        <div class="demo-grid" id="demoList"></div>
      </div>
    </section>

    <div id="errorBox" class="error-box hidden"></div>
    <section id="resultArea" class="result"></section>

    <section class="card" style="margin-top:18px;">
      <div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;margin-bottom:10px;">
        <div>
          <h2 style="margin:0;">Live Runtime Containment Probe</h2>
          <p style="margin:4px 0 0;font-size:0.84rem;color:var(--muted);">
            Spawns a fresh disposable Node subprocess in <code>/tmp/patchguard-sbx-*</code> with a stripped environment, verifies 0 tracked provider secrets are readable at runtime, and immediately wipes the directory. Judges can verify every claim at once via <code>GET /api/evidence</code>.
          </p>
        </div>
        <button type="button" class="btn-primary" id="runProbeBtn">Run Live Sandbox Probe</button>
      </div>
      <div id="probeOutput" style="font-size:0.84rem;color:var(--muted);">Click &ldquo;Run Live Sandbox Probe&rdquo; to execute a real disposable containment check on this Sprite.</div>
    </section>

    <section class="card" style="margin-top:18px;">
      <h2>Nightly Watchlist — unattended on a schedule</h2>
      <p style="margin:4px 0 10px;font-size:0.84rem;color:var(--muted);">
        A Fly Sprites Automation wakes this Sprite every day at 09:00 Africa/Lagos, scans open PRs on the watched repos through the GitHub connector, and files one digest issue on <code>rammy-creator/patchguard</code> — only when something is new or changed. No changes, no issue spam; every run is logged below and at <code>GET /api/evidence</code>.
      </p>
      <div class="input-row">
        <input id="watchInput" type="text" placeholder="owner/repo to watch (e.g. superfly/sprites-docs)" aria-label="Repository slug to watch" />
        <button type="button" class="btn-primary" id="addWatchBtn">Add repo</button>
        <button type="button" id="runNightlyBtn" style="background:var(--surface);color:var(--text);border:1px solid var(--border);font-size:0.82rem;padding:9px 14px;">Run watch scan now</button>
      </div>
      <div id="watchList" style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;"></div>
      <div id="nightlyOutput" style="font-size:0.84rem;color:var(--muted);">Loading watchlist…</div>
    </section>

    <footer>
      <span>Built for <strong>Fly.io Hack-mas 2026</strong> &middot; Zero external dependencies &middot; Deterministic security checks</span>
      <span>Rule: AI investigates &middot; Code decides &middot; You approve what&rsquo;s risky</span>
    </footer>
  </div>

  <script>
    const el = (id) => document.getElementById(id);

    async function loadStatus() {
      try {
        const [h, c] = await Promise.all([
          fetch('/health').then((r) => r.json()),
          fetch('/api/connectors').then((r) => r.json()),
        ]);
        const sp = el('secretPill');
        sp.innerHTML = '<span class="dot' + (h.containment.secretsExposed ? ' warn' : '') + '"></span>' +
          h.containment.secretsExposed + ' secrets on Sprite';
        const cp = el('connectorPill');
        const isGw = c.mode === 'sprites-gateway';
        const gh = (c.connectors || []).find((x) => String(x.provider).toLowerCase() === 'github');
        if (isGw && gh) {
          cp.innerHTML = '<span class="dot"></span>GitHub OAuth via Gateway' + (gh.displayName ? ' (@' + esc(gh.displayName) + ')' : '');
        } else if (isGw) {
          cp.innerHTML = '<span class="dot"></span>Sprites Gateway (' + c.connectors.length + ' active)';
        } else {
          cp.innerHTML = '<span class="dot warn"></span>Gateway: offline fallback';
        }
      } catch {}
    }

    async function loadDemos() {
      const demos = await fetch('/api/demos').then((r) => r.json());
      const box = el('demoList');
      box.innerHTML = '';
      for (const d of demos) {
        const btn = document.createElement('button');
        btn.className = 'demo-btn';
        btn.type = 'button';
        const cls = d.badge.startsWith('BLOCK') ? 'BLOCK' : d.badge.startsWith('REVIEW') ? 'REVIEW' : 'SAFE';
        btn.innerHTML = '<span><strong>' + esc(d.label) + '</strong><span class="demo-sub">' + esc(d.title) + '</span></span>' +
          '<span class="badge ' + cls + '">' + esc(d.badge) + '</span>';
        btn.onclick = () => runScan({ demoId: d.id });
        box.appendChild(btn);
      }
      // Auto-run the malicious postinstall demo on first load for instant visual impact
      if (demos.length) runScan({ demoId: demos[0].id });
    }

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
      }[c]));
    }

    async function runScan(payload) {
      el('errorBox').classList.add('hidden');
      el('resultArea').innerHTML = '<div class="card">Scanning inside isolated airlock…</div>';
      try {
        const res = await fetch('/api/scan', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Scan failed');
        renderResult(data);
      } catch (err) {
        el('resultArea').innerHTML = '';
        el('errorBox').textContent = err.message;
        el('errorBox').classList.remove('hidden');
      }
    }

    function renderResult(r) {
      const html = [];
      html.push('<div class="verdict-banner ' + esc(r.verdict) + '">');
      html.push('<div style="display:flex;align-items:center;gap:16px;">');
      html.push('<div class="score-ring">' + esc(r.score) + '</div>');
      html.push('<div>');
      html.push('<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">');
      html.push('<span class="badge ' + esc(r.verdict) + '">' + esc(r.verdict) + '</span>');
      html.push('<strong style="font-size:1.1rem;">' + esc(r.title) + '</strong>');
      html.push('</div>');
      html.push('<p style="margin:6px 0 2px;font-size:0.9rem;">' + esc(r.recommendation) + '</p>');
      html.push('<div style="font-size:0.78rem;color:var(--muted);">Source: ' + esc(r.source) +
        (r.repo ? ' &middot; ' + esc(r.repo) + (r.prNumber ? '#' + esc(r.prNumber) : '') : '') +
        (r.author ? ' &middot; by @' + esc(r.author) : '') + '</div>');
      html.push('</div></div>');
      html.push('<button type="button" id="copyMdBtn" style="background:var(--surface);color:var(--text);border:1px solid var(--border);font-size:0.82rem;padding:9px 14px;">Copy PR Review Comment</button>');
      html.push('</div>');

      html.push('<div class="stats">');
      html.push('<div class="stat"><div class="stat-label">Files Changed</div><div class="stat-val">' + r.stats.filesChanged + '</div></div>');
      html.push('<div class="stat"><div class="stat-label">Lines Added / Deleted</div><div class="stat-val">+' + r.stats.additions + ' / -' + r.stats.deletions + '</div></div>');
      html.push('<div class="stat"><div class="stat-label">Risk Findings</div><div class="stat-val">' + r.stats.findingsCount + ' (' + r.stats.criticalCount + ' critical)</div></div>');
      html.push('<div class="stat"><div class="stat-label">Sprite Secrets Exposed</div><div class="stat-val" style="color:var(--safe);">' + r.containment.secretsExposed + '</div></div>');
      html.push('</div>');

      if (r.findings.length === 0) {
        html.push('<div class="card" style="border-color:rgba(34,197,94,0.4);"><strong>All clear.</strong> No lifecycle hooks, credential harvesting, remote execution, outbound webhooks, or CI escalation rules fired on this diff.</div>');
      } else {
        for (const f of r.findings) {
          html.push('<div class="finding ' + esc(f.severity) + '">');
          html.push('<div class="finding-head"><span class="finding-title">' + esc(f.title) + '</span>');
          html.push('<span class="badge ' + (f.severity === 'critical' ? 'BLOCK' : f.severity === 'high' ? 'REVIEW' : 'SAFE') + '">' +
            esc(f.severity.toUpperCase()) + ' &middot; +' + esc(f.weight) + '</span></div>');
          html.push('<div class="finding-file">' + esc(f.file) + ' &middot; ' + esc(f.category) + '</div>');
          html.push('<p class="finding-exp">' + esc(f.explanation) + '</p>');
          html.push('<pre>' + f.evidence.map((l) => esc(l)).join('\\n') + '</pre>');
          html.push('</div>');
        }
      }

      html.push('<div class="card" style="margin-top:14px;font-size:0.84rem;color:var(--muted);">');
      html.push('<strong style="color:var(--text);">Containment proof:</strong> ' + esc(r.containment.statement));
      html.push('</div>');

      el('resultArea').innerHTML = html.join('');
      const copyBtn = el('copyMdBtn');
      if (copyBtn && r.markdown) {
        copyBtn.onclick = async () => {
          try {
            await navigator.clipboard.writeText(r.markdown);
            copyBtn.textContent = 'Copied!';
            setTimeout(() => { copyBtn.textContent = 'Copy PR Review Comment'; }, 1800);
          } catch {
            copyBtn.textContent = 'Copy failed';
          }
        };
      }
    }

    el('scanUrlBtn').onclick = () => {
      const url = el('prUrl').value.trim();
      if (!url) return;
      runScan({ url });
    };
    el('tryLivePrBtn').onclick = () => {
      const liveUrl = 'https://github.com/superfly/sprites-docs/pull/258';
      el('prUrl').value = liveUrl;
      runScan({ url: liveUrl });
    };
    el('toggleDiffBtn').onclick = () => {
      el('diffBox').classList.toggle('hidden');
    };
    el('scanDiffBtn').onclick = () => {
      const diff = el('rawDiff').value;
      if (!diff.trim()) return;
      runScan({ diff, title: 'Custom Pasted Diff' });
    };

    function renderNightly(run, filedRun) {
      const out = el('nightlyOutput');
      if (!run && !filedRun) {
        out.textContent = 'No nightly runs recorded yet. The daily automation will create the first one.';
        return;
      }
      let html = '';
      if (filedRun && filedRun.filedIssue) {
        html += '<div style="margin-bottom:8px;">\u{1F4EC} <strong>Latest digest filed:</strong> <a href="' + esc(filedRun.filedIssue.url) + '" target="_blank" rel="noopener">#' + esc(filedRun.filedIssue.number) + '</a> on ' + esc(filedRun.filedIssue.repo) + (filedRun.filedIssue.verified ? ' (read-back verified)' : '') + ' <span style="color:var(--muted);">\u2014 ' + esc(filedRun.filedIssue.title) + '</span></div>';
      }
      if (!run) { out.innerHTML = html; return; }
      html += '<div><strong>Last run:</strong> ' + esc(run.finishedAt) + ' · watched ' + esc(run.reposWatched) + ' repo(s), scanned ' + esc(run.prsScanned) + ' PR(s) in ' + esc(run.durationMs) + 'ms</div>';
      html += '<div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:8px;">' +
        '<span class="badge BLOCK">BLOCK: ' + esc(run.counts.BLOCK) + '</span>' +
        '<span class="badge REVIEW">REVIEW: ' + esc(run.counts.REVIEW) + '</span>' +
        '<span class="badge SAFE">SAFE: ' + esc(run.counts.SAFE) + '</span></div>';
      if (run.filedIssue) {
        html += '<div style="margin-top:6px;">Digest filed: <a href="' + esc(run.filedIssue.url) + '" target="_blank" rel="noopener">#' + esc(run.filedIssue.number) + ' on ' + esc(run.filedIssue.repo) + '</a>' + (run.filedIssue.verified ? ' (read-back verified)' : '') + '</div>';
      } else if (run.issueError) {
        html += '<div style="margin-top:6px;color:#f87171;">Digest filing failed: ' + esc(run.issueError) + ' (will retry next run)</div>';
      } else {
        html += '<div style="margin-top:6px;">No new or changed PRs — no digest filed (run still logged).</div>';
      }
      if (run.errors && run.errors.length) {
        html += '<ul style="margin:8px 0 0;padding-left:18px;">' + run.errors.map((e) => '<li>' + esc(e) + '</li>').join('') + '</ul>';
      }
      out.innerHTML = html;
    }

    async function loadWatchlist() {
      try {
        const w = await fetch('/api/watchlist').then((r) => r.json());
        const box = el('watchList');
        box.innerHTML = '';
        for (const slug of w.watchlist || []) {
          const chip = document.createElement('span');
          chip.className = 'pill';
          chip.innerHTML = esc(slug) + ' <button type="button" aria-label="Remove ' + esc(slug) + '" style="background:none;border:none;color:#f87171;cursor:pointer;font-size:0.8rem;padding:0 2px;">&times;</button>';
          chip.querySelector('button').onclick = async () => {
            await fetch('/api/watchlist/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repo: slug }) });
            loadWatchlist();
          };
          box.appendChild(chip);
        }
        const filedRun = [...(w.recentRuns || [])].reverse().find((r) => r.filedIssue);
        renderNightly(w.lastRun, filedRun);
      } catch (err) {
        el('nightlyOutput').textContent = 'Could not load watchlist: ' + err.message;
      }
    }

    el('runProbeBtn').onclick = async () => {
      const btn = el('runProbeBtn');
      const out = el('probeOutput');
      btn.disabled = true;
      btn.textContent = 'Running probe…';
      out.textContent = 'Spawning disposable subprocess…';
      try {
        const res = await fetch('/api/sandbox-probe', { method: 'POST' });
        const p = await res.json();
        if (!res.ok) throw new Error(p.error || 'Probe failed');
        out.innerHTML =
          '<div style="display:flex;flex-wrap:wrap;gap:10px;margin-bottom:8px;">' +
          '<span class="badge SAFE">OK: ' + (p.ok ? 'PASS' : 'FAIL') + '</span>' +
          '<span class="badge SAFE">SECRETS VISIBLE: ' + esc(p.secretsVisible) + '/' + esc(p.checkedSecrets) + '</span>' +
          '<span class="badge REVIEW">ENV KEYS: ' + esc(p.envKeysCount) + '</span>' +
          '<span class="badge SAFE">WIPED: ' + (p.wiped ? 'YES' : 'NO') + '</span>' +
          '<span class="badge SAFE">' + esc(p.durationMs) + 'ms &middot; PID ' + esc(p.pid) + '</span>' +
          '</div>' +
          '<pre style="color:#86efac;">' + esc(p.stdout) + '</pre>';
      } catch (err) {
        out.textContent = 'Error: ' + err.message;
      } finally {
        btn.disabled = false;
        btn.textContent = 'Run Live Sandbox Probe';
      }
    };

    el('addWatchBtn').onclick = async () => {
      const input = el('watchInput');
      const repo = input.value.trim();
      if (!repo) return;
      try {
        const res = await fetch('/api/watchlist', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repo }) });
        const w = await res.json();
        if (!res.ok) throw new Error(w.error || 'Could not add repo');
        input.value = '';
        loadWatchlist();
      } catch (err) {
        el('nightlyOutput').textContent = 'Watchlist error: ' + err.message;
      }
    };

    el('runNightlyBtn').onclick = async () => {
      const btn = el('runNightlyBtn');
      const out = el('nightlyOutput');
      btn.disabled = true;
      btn.textContent = 'Scanning watched repos…';
      out.textContent = 'Scanning open PRs through the GitHub connector…';
      try {
        const res = await fetch('/api/nightly/run', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Watch scan failed');
        await loadWatchlist();
      } catch (err) {
        out.textContent = 'Error: ' + err.message;
      } finally {
        btn.disabled = false;
        btn.textContent = 'Run watch scan now';
      }
    };

    loadStatus();
    loadDemos();
    loadWatchlist();
  </script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  if (req.method === 'GET' && pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML_PAGE);
    return;
  }

  if (req.method === 'GET' && pathname === '/health') {
    sendJson(res, 200, {
      ok: true,
      service: 'patchguard',
      version: VERSION,
      containment: checkSpriteSecretHygiene(),
      uptimeSec: Math.round(process.uptime()),
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/connectors') {
    const info = await discoverConnectors();
    sendJson(res, 200, info);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/evidence') {
    try {
      const info = await discoverConnectors();
      sendJson(res, 200, buildEvidence(info));
    } catch (err) {
      sendJson(res, 500, { error: err.message || 'Evidence build failed.' });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/watchlist') {
    const state = loadState();
    sendJson(res, 200, {
      watchlist: state.watchlist,
      digestRepo: (parseRepoSlug(process.env.PATCHGUARD_DIGEST_REPO || '') || {}).slug || DEFAULT_DIGEST_REPO,
      lastRun: state.runs.length ? state.runs[state.runs.length - 1] : null,
      recentRuns: state.runs.slice(-5),
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/watchlist') {
    try {
      const body = await readJsonBody(req);
      const state = loadState();
      const result = addRepo(state, body.repo);
      if (!result.ok) {
        sendJson(res, 400, { error: result.error });
        return;
      }
      saveState(state);
      sendJson(res, 200, { watchlist: state.watchlist });
    } catch (err) {
      sendJson(res, 500, { error: err.message || 'Could not update watchlist.' });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/watchlist/remove') {
    try {
      const body = await readJsonBody(req);
      const state = loadState();
      const result = removeRepo(state, body.repo);
      if (!result.ok) {
        sendJson(res, 404, { error: result.error || 'Repo not found in watchlist.' });
        return;
      }
      saveState(state);
      sendJson(res, 200, { watchlist: state.watchlist });
    } catch (err) {
      sendJson(res, 500, { error: err.message || 'Could not update watchlist.' });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/nightly/run') {
    try {
      const { run, results } = await runNightly();
      sendJson(res, 200, {
        run,
        scanned: results.map((r) => ({
          repo: r.repo,
          prNumber: r.prNumber,
          verdict: r.verdict,
          score: r.score,
          title: r.title,
          url: r.url,
        })),
      });
    } catch (err) {
      sendJson(res, 502, { error: err.message || 'Nightly watch run failed.' });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/demos') {
    sendJson(
      res,
      200,
      DEMOS.map(({ id, label, badge, repo, prNumber, author, title, summary }) => ({
        id,
        label,
        badge,
        repo,
        prNumber,
        author,
        title,
        summary,
      }))
    );
    return;
  }

  if (req.method === 'POST' && pathname === '/api/sandbox-probe') {
    try {
      const probe = runSandboxCanary();
      sendJson(res, 200, probe);
    } catch (err) {
      sendJson(res, 500, { error: err.message || 'Sandbox probe failed.' });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/scan') {
    try {
      const body = await readJsonBody(req);

      if (body.demoId) {
        const demo = DEMOS.find((d) => d.id === body.demoId);
        if (!demo) {
          sendJson(res, 404, { error: `Unknown demo scenario: ${body.demoId}` });
          return;
        }
        const report = analyzeDiff(demo.diff, {
          id: `demo-${demo.id}`,
          title: demo.title,
          source: 'demo-fixture',
          repo: demo.repo,
          prNumber: demo.prNumber,
          author: demo.author,
        });
        report.markdown = formatMarkdownReport(report);
        sendJson(res, 200, report);
        return;
      }

      if (body.url) {
        const parsed = parseGitHubPrUrl(body.url);
        if (!parsed) {
          sendJson(res, 400, {
            error: 'Please enter a valid GitHub PR URL like https://github.com/owner/repo/pull/123',
          });
          return;
        }
        const pr = await fetchGitHubPr(parsed.owner, parsed.repo, parsed.prNumber);
        const report = analyzeDiff(pr.diff, {
          title: pr.title,
          source: pr.transport,
          repo: pr.repo,
          prNumber: pr.prNumber,
          author: pr.author,
          url: pr.url,
        });
        report.markdown = formatMarkdownReport(report);
        sendJson(res, 200, report);
        return;
      }

      if (body.diff) {
        const report = analyzeDiff(String(body.diff), {
          title: body.title || 'Custom Pasted Diff',
          source: 'raw-diff',
        });
        report.markdown = formatMarkdownReport(report);
        sendJson(res, 200, report);
        return;
      }

      sendJson(res, 400, { error: 'Provide demoId, url, or diff.' });
    } catch (err) {
      sendJson(res, 502, { error: err.message || 'Scan failed.' });
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`PatchGuard Airlock listening on http://${HOST}:${PORT}`);
  });
}

module.exports = { server };
