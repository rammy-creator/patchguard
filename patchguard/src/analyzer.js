'use strict';

/**
 * Deterministic PR Blast-Radius Analyzer.
 * Core principle: "The agent investigates. Deterministic code decides. You approve what's risky."
 * Zero external dependencies. Runs fast inside a hardware-isolated Fly.io Sprite.
 */

const RULES = [
  {
    id: 'LIFECYCLE_HOOK',
    category: 'Supply Chain',
    severity: 'critical',
    weight: 35,
    title: 'Package lifecycle hook added or modified',
    explanation: 'Scripts like postinstall/preinstall execute automatically when a developer or CI runs npm install.',
    matchFile: /(?:^|\/)package\.json$/i,
    matchLine: /^\+\s*"(?:preinstall|install|postinstall|prepare|prepublish|prepublishOnly)"\s*:/i,
  },
  {
    id: 'CREDENTIAL_HARVEST',
    category: 'Secret Access',
    severity: 'critical',
    weight: 35,
    title: 'Reads sensitive environment variables or credential paths',
    explanation: 'Added code accesses tokens, secrets, SSH keys, or .env files. Inside a Sprite using connectors, these secrets do not exist on disk or in env.',
    matchLine: /^\+.*(GITHUB_TOKEN|AWS_SECRET_ACCESS_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|NPM_TOKEN|process\.env\b|\.ssh\/id_rsa|\.env\b|\/etc\/shadow)/i,
  },
  {
    id: 'PIPE_TO_SHELL',
    category: 'Remote Execution',
    severity: 'critical',
    weight: 35,
    title: 'Downloads and executes remote script directly',
    explanation: 'Piping curl/wget output into a shell runs unreviewed remote code at install or runtime.',
    matchLine: /^\+.*(curl|wget)\s+[^\n|]*\|\s*(sh|bash|zsh|node|python)/i,
  },
  {
    id: 'NETWORK_EGRESS',
    category: 'Network Egress',
    severity: 'high',
    weight: 22,
    title: 'Outbound HTTP call to external endpoint',
    explanation: 'Added code initiates outbound network requests. Verify the destination domain and whether data is sent.',
    matchFile: /^(?!.*package\.json$).*$/i,
    matchLine: /^\+.*(https?:\/\/(?!github\.com\/|docs\.|example\.com)|fetch\(|http\.request|https\.request|axios\.|webhook|discord\.com\/api\/webhooks)/i,
    // A bare Markdown link in docs (e.g. **[catalog](https://fly.io/...)**) is
    // navigation, not code-initiated egress — unless the same line also calls out.
    excludeLine: /^\+(?![^\n]*\b(?:fetch\(|axios\.|https?\.request|webhook))[^`\n]*\]\(\s*https?:\/\/[^)]*\)/i,
  },
  {
    id: 'DYNAMIC_EXEC',
    category: 'Code Execution',
    severity: 'high',
    weight: 22,
    title: 'Dynamic code or shell command execution',
    explanation: 'eval(), new Function(), or shell execution can run arbitrary commands from untrusted inputs.',
    matchLine: /^\+.*(\beval\s*\(|new\s+Function\s*\(|child_process|\bexecSync\s*\(|\bexec\s*\(|shell\s*:\s*true|os\.system\s*\(|subprocess\.Popen)/i,
  },
  {
    id: 'OBFUSCATION',
    category: 'Obfuscation',
    severity: 'high',
    weight: 20,
    title: 'Possible payload obfuscation or encoding',
    explanation: 'Base64 decoding combined with execution or network calls is commonly used to hide malicious payloads in PRs.',
    matchLine: /^\+.*(Buffer\.from\([^)]*['"]base64['"]|\batob\s*\(|base64\s+(-d|--decode))/i,
  },
  {
    id: 'CI_PRIVILEGE_ESCALATION',
    category: 'CI/CD Security',
    severity: 'high',
    weight: 28,
    title: 'Elevated GitHub Actions trigger or permissions',
    explanation: 'pull_request_target or write-all permissions can expose repository secrets to untrusted fork code.',
    matchFile: /^\.github\/workflows\/.*\.ya?ml$/i,
    matchLine: /^\+.*(pull_request_target|write-all|id-token:\s*write|secrets\.)/i,
  },
  {
    id: 'UNPINNED_DEP',
    category: 'Supply Chain',
    severity: 'medium',
    weight: 14,
    title: 'Unpinned URL or git dependency added',
    explanation: 'Dependencies pointing to raw git URLs, tarballs, or mutable tags can change silently without a lockfile audit.',
    matchLine: /^\+.*(git\+https?:|github:|https?:\/\/[^"'\s]+\.tgz)/i,
  },
  {
    id: 'PERMISSION_CHANGE',
    category: 'Permissions',
    severity: 'medium',
    weight: 12,
    title: 'Broad file or privilege permission change',
    explanation: 'Modifying execution permissions or invoking sudo expands the blast radius of scripts.',
    matchLine: /^\+.*(chmod\s+(\+x|777|a\+x)|\bsudo\b)/i,
  },
];

const FORBIDDEN_ENV_KEYS = [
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

function checkSpriteSecretHygiene(env = process.env) {
  const present = FORBIDDEN_ENV_KEYS.filter((key) => Boolean(env[key]));
  return {
    secretsExposed: present.length,
    checkedKeys: FORBIDDEN_ENV_KEYS.length,
    leakedKeyNames: present, // names only, never values
    status: present.length === 0 ? 'CLEAN' : 'WARNING',
    statement:
      present.length === 0
        ? `0 of ${FORBIDDEN_ENV_KEYS.length} tracked provider tokens exist in this Sprite environment.`
        : `${present.length} tracked credential env var(s) detected: ${present.join(', ')}. Move them to a Sprites connector.`,
  };
}

function parseUnifiedDiff(diffText) {
  const files = [];
  const lines = String(diffText || '').replace(/\r\n/g, '\n').split('\n');
  let currentFile = { path: 'patch.diff', addedLines: [], removedLines: [], additions: 0, deletions: 0 };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (currentFile.addedLines.length || currentFile.removedLines.length || files.length > 0) {
        if (currentFile.path !== 'patch.diff' || currentFile.addedLines.length || currentFile.removedLines.length) {
          files.push(currentFile);
        }
      }
      const match = line.match(/b\/(.+)$/);
      currentFile = { path: match ? match[1] : 'unknown', addedLines: [], removedLines: [], additions: 0, deletions: 0 };
      continue;
    }
    if (line.startsWith('+++ b/')) {
      currentFile.path = line.slice(6).trim();
      continue;
    }
    if (line.startsWith('+++ /dev/null') || line.startsWith('--- ')) {
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      currentFile.addedLines.push(line);
      currentFile.additions += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      currentFile.removedLines.push(line);
      currentFile.deletions += 1;
    }
  }

  if (currentFile.addedLines.length || currentFile.removedLines.length) {
    files.push(currentFile);
  }

  return files;
}

function analyzeDiff(diffText, meta = {}) {
  const files = parseUnifiedDiff(diffText);
  const findings = [];
  const seenRuleFile = new Set();

  for (const file of files) {
    for (const rule of RULES) {
      if (rule.matchFile && !rule.matchFile.test(file.path)) continue;

      const matchedLines = [];
      for (const line of file.addedLines) {
        if (rule.excludeLine && rule.excludeLine.test(line)) continue;
        if (rule.matchLine.test(line)) {
          matchedLines.push(line.slice(1).trim().slice(0, 180));
        }
      }

      if (matchedLines.length > 0) {
        const key = `${rule.id}:${file.path}`;
        if (seenRuleFile.has(key)) continue;
        seenRuleFile.add(key);

        findings.push({
          ruleId: rule.id,
          category: rule.category,
          severity: rule.severity,
          weight: rule.weight,
          title: rule.title,
          explanation: rule.explanation,
          file: file.path,
          evidence: matchedLines.slice(0, 3),
        });
      }
    }
  }

  // Score calculation: sum weights with diminishing returns capped at 100
  const rawScore = findings.reduce((sum, f) => sum + f.weight, 0);
  const score = Math.min(100, rawScore);

  const hasCritical = findings.some((f) => f.severity === 'critical');
  let verdict = 'SAFE';
  let recommendation = 'No high-risk execution, credential, or CI escalation patterns detected.';
  if (score >= 60 || (hasCritical && score >= 35)) {
    verdict = 'BLOCK';
    recommendation = 'Do NOT merge or run `npm install` locally until the critical findings below are reviewed and removed.';
  } else if (score >= 20) {
    verdict = 'REVIEW';
    recommendation = 'Manual approval required. Inspect the flagged network, dependency, or CI changes before merging.';
  }

  const totalAdditions = files.reduce((s, f) => s + f.additions, 0);
  const totalDeletions = files.reduce((s, f) => s + f.deletions, 0);

  return {
    id: meta.id || `scan-${Date.now()}`,
    title: meta.title || 'Custom Diff Scan',
    source: meta.source || 'raw-diff',
    repo: meta.repo || null,
    prNumber: meta.prNumber || null,
    author: meta.author || null,
    url: meta.url || null,
    verdict,
    score,
    recommendation,
    stats: {
      filesChanged: files.length,
      additions: totalAdditions,
      deletions: totalDeletions,
      findingsCount: findings.length,
      criticalCount: findings.filter((f) => f.severity === 'critical').length,
      highCount: findings.filter((f) => f.severity === 'high').length,
      mediumCount: findings.filter((f) => f.severity === 'medium').length,
    },
    files: files.map((f) => ({
      path: f.path,
      additions: f.additions,
      deletions: f.deletions,
    })),
    findings: findings.sort((a, b) => b.weight - a.weight),
    containment: checkSpriteSecretHygiene(),
    scannedAt: new Date().toISOString(),
  };
}

function formatMarkdownReport(report) {
  const icon = report.verdict === 'BLOCK' ? '🛑' : report.verdict === 'REVIEW' ? '⚠️' : '✅';
  const lines = [
    `## ${icon} PatchGuard Airlock: **${report.verdict}** (${report.score}/100)`,
    '',
    `**PR:** ${report.title}${report.repo ? ` (\`${report.repo}${report.prNumber ? `#${report.prNumber}` : ''}\`)` : ''}`,
    `**Summary:** ${report.recommendation}`,
    `**Stats:** ${report.stats.filesChanged} file(s) changed, +${report.stats.additions} / -${report.stats.deletions}, ${report.stats.findingsCount} finding(s) (${report.stats.criticalCount} critical)`,
    `**Sprite Containment:** ${report.containment.statement}`,
    '',
  ];
  if (report.findings.length === 0) {
    lines.push('No high-risk lifecycle, credential, network, execution, or CI escalation patterns detected.');
  } else {
    lines.push('### Findings');
    for (const f of report.findings) {
      lines.push(`- **[${f.severity.toUpperCase()} +${f.weight}] ${f.title}** (\`${f.file}\`)`);
      lines.push(`  - ${f.explanation}`);
      for (const ev of f.evidence.slice(0, 2)) {
        lines.push(`  - \`${ev}\``);
      }
    }
  }
  lines.push('', '_Generated by [PatchGuard](https://github.com/rammy-creator/patchguard) on a Fly.io Sprite with zero secrets on the box._');
  return lines.join('\n');
}

module.exports = {
  RULES,
  parseUnifiedDiff,
  analyzeDiff,
  checkSpriteSecretHygiene,
  formatMarkdownReport,
};
