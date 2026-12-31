'use strict';

/**
 * Fly.io Sprites Gateway Connector client.
 * - Discovers connectors via http://sprite.internal/v1/gateway/list (Sprites 2)
 *   or https://api.sprites.dev/v1/gateway/list (Sprites 1).
 * - Never reads or stores OAuth tokens or API keys inside the Sprite.
 * - Gracefully falls back to public read-only GitHub API when off-Sprite.
 */

const GATEWAY_BASES = [
  process.env.SPRITES_GATEWAY_URL,
  'http://sprite.internal/v1/gateway',
  'https://api.sprites.dev/v1/gateway',
].filter(Boolean);

async function fetchWithTimeout(url, options = {}, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function discoverConnectors() {
  for (const base of GATEWAY_BASES) {
    try {
      const res = await fetchWithTimeout(`${base}/list`, {
        headers: { Accept: 'application/json' },
      }, 2500);
      if (res.ok) {
        const data = await res.json();
        const list = Array.isArray(data) ? data : data.connections || data.connectors || [];
        return {
          mode: 'sprites-gateway',
          gatewayBase: base,
          connectors: list.map((c) => ({
            provider: c.provider || c.name || 'unknown',
            connectionId: c.connection_id || c.id || null,
            displayName: c.display_name || c.username || null,
            connectionType: c.connection_type || null,
            scopes: c.scopes || null,
            gatewayBaseUrl: c.gateway_base_url || null,
            status: c.status || 'live',
          })),
          note: 'Connected to Fly.io Sprites gateway. Provider credentials stay off this Sprite.',
        };
      }
    } catch {
      // Expected when running outside a Fly.io Sprite or before connector policy is attached
    }
  }

  return {
    mode: 'offline-fallback',
    gatewayBase: null,
    connectors: [],
    note: 'Running outside a Fly.io Sprite gateway (or no connectors attached yet). Public read-only GitHub URLs and demo scenarios still work with 0 secrets.',
  };
}

function parseGitHubPrUrl(url) {
  const match = String(url || '').trim().match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i);
  if (!match) return null;
  return {
    owner: match[1],
    repo: match[2].replace(/\.git$/, ''),
    prNumber: Number(match[3]),
  };
}

async function fetchGitHubPr(owner, repo, prNumber) {
  const discovery = await discoverConnectors();
  const gh = discovery.connectors.find((c) => String(c.provider).toLowerCase() === 'github');

  let baseUrl = `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`;
  let transport = 'public-github-api';
  if (gh && gh.gatewayBaseUrl) {
    baseUrl = `${gh.gatewayBaseUrl}/repos/${owner}/${repo}/pulls/${prNumber}`;
    transport = 'sprites-github-connector';
  } else if (gh && discovery.gatewayBase) {
    const connSeg = gh.connectionId ? `/${gh.connectionId}` : '';
    baseUrl = `${discovery.gatewayBase}/github${connSeg}/repos/${owner}/${repo}/pulls/${prNumber}`;
    transport = 'sprites-github-connector';
  }

  const headersMeta = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'PatchGuard-Hackmas/1.0',
  };
  const headersDiff = {
    Accept: 'application/vnd.github.v3.diff',
    'User-Agent': 'PatchGuard-Hackmas/1.0',
  };

  const [metaRes, diffRes] = await Promise.all([
    fetchWithTimeout(baseUrl, { headers: headersMeta }, 8000),
    fetchWithTimeout(baseUrl, { headers: headersDiff }, 8000),
  ]);

  if (!metaRes.ok || !diffRes.ok) {
    throw new Error(`GitHub fetch failed (meta HTTP ${metaRes.status}, diff HTTP ${diffRes.status}). Check that the PR is public or attach the GitHub OAuth connector.`);
  }

  const meta = await metaRes.json();
  const diff = await diffRes.text();

  return {
    transport,
    title: meta.title || `PR #${prNumber}`,
    repo: `${owner}/${repo}`,
    prNumber,
    author: meta.user ? meta.user.login : 'unknown',
    url: meta.html_url || `https://github.com/${owner}/${repo}/pull/${prNumber}`,
    diff,
  };
}

module.exports = {
  discoverConnectors,
  parseGitHubPrUrl,
  fetchGitHubPr,
};
