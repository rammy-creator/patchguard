'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

/**
 * Runs a real, disposable containment probe in a stripped subprocess.
 * - Creates a fresh temp directory in /tmp/patchguard-sbx-*
 * - Spawns node with an empty credential environment (only PATH + NODE_ENV)
 * - Enforces a strict 2000ms timeout
 * - Verifies that zero tracked provider secrets are readable at runtime
 * - Immediately wipes the temp directory and confirms deletion
 */
function runSandboxCanary() {
  const startedAt = Date.now();
  const sbxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchguard-sbx-'));
  const scriptPath = path.join(sbxDir, 'canary.js');

  const canaryCode = `
const keys = [
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'OPENROUTER_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'DEEPGRAM_API_KEY',
  'PINECONE_API_KEY',
  'BOX_ACCESS_TOKEN',
  'WORKOS_API_KEY',
];
const visible = keys.filter((k) => Boolean(process.env[k]));
console.log(JSON.stringify({
  pid: process.pid,
  cwd: process.cwd(),
  envKeysCount: Object.keys(process.env).length,
  checkedSecrets: keys.length,
  secretsVisible: visible.length,
  visibleNames: visible,
}));
`.trim();

  fs.writeFileSync(scriptPath, canaryCode, 'utf8');

  let result;
  let parsed = null;
  let stderr = '';
  let stdout = '';

  try {
    result = spawnSync(process.execPath, [scriptPath], {
      cwd: sbxDir,
      timeout: 2000,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        NODE_ENV: 'sandbox',
      },
    });
    stdout = (result.stdout || '').trim();
    stderr = (result.stderr || '').trim();
    if (stdout) {
      parsed = JSON.parse(stdout);
    }
  } finally {
    fs.rmSync(sbxDir, { recursive: true, force: true });
  }

  const wiped = !fs.existsSync(sbxDir);
  const durationMs = Date.now() - startedAt;

  return {
    ok: Boolean(result && result.status === 0 && parsed && parsed.secretsVisible === 0 && wiped),
    mode: 'disposable-subprocess',
    sandboxDir: sbxDir,
    wiped,
    durationMs,
    exitCode: result ? result.status : null,
    envKeysCount: parsed ? parsed.envKeysCount : null,
    checkedSecrets: parsed ? parsed.checkedSecrets : 10,
    secretsVisible: parsed ? parsed.secretsVisible : null,
    pid: parsed ? parsed.pid : null,
    stdout,
    stderr,
    executedAt: new Date().toISOString(),
  };
}

module.exports = { runSandboxCanary };
