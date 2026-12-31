# PatchGuard — PR Blast-Radius Airlock

> **Built for Fly.io Hack-mas 2026** (Dec 26, 2026 – Jan 1, 2027)  
> *Untrusted PRs enter a hardware-isolated Fly.io Sprite with zero secrets on the box. Deterministic code proves the blast radius before you merge or run `npm install`.*

## Why PatchGuard?
Reviewing unfamiliar or AI-generated pull requests is risky: a harmless-looking typo fix can sneak a `postinstall` script, steal `GITHUB_TOKEN`, or escalate GitHub Actions permissions.

PatchGuard runs inside a **Fly.io Sprite** with **no provider credentials on the machine**:
1. **Zero secrets on the Sprite** — GitHub API calls route through the **Fly.io Sprites GitHub OAuth connector** (`http://sprite.internal/v1/gateway/github/...`).
2. **Deterministic code decides** — 9 zero-dependency security rules score every added line for lifecycle hooks, credential harvesting, remote execution (`curl | sh`), network egress, obfuscation, dynamic exec, CI/CD privilege escalation, unpinned dependencies, and broad permission changes.
3. **Instant 60-second demo** — Open the web UI, inspect the pre-loaded `BLOCK` / `REVIEW` / `SAFE` demo PRs, or paste any public GitHub PR URL or raw unified diff.

## Quick Start (Local or on a Sprite)
Zero dependencies — requires only Node.js 20+.

```bash
npm test   # Run deterministic unit tests
npm start  # Starts on http://0.0.0.0:8080
```

## Wiring the Fly.io Sprites GitHub Connector
1. In your Fly.io dashboard, open your org → **Connectors** → **Add connection** → **GitHub (OAuth)**.
2. Set the access policy (deny-by-default) to allow your PatchGuard Sprite by name prefix (e.g. `patchguard-`).
3. PatchGuard auto-discovers the connector via `GET http://sprite.internal/v1/gateway/list` (or `https://api.sprites.dev/v1/gateway/list` on Sprites 1).

When running off-Sprite or before the connector is attached, PatchGuard transparently reports `offline-fallback` and still works for public GitHub PR URLs, raw diffs, and all 3 demo scenarios with **0 secrets exposed**.

## API Endpoints
- `GET /` — Airlock web UI
- `GET /health` — Service status + Sprite secret-hygiene check
- `GET /api/connectors` — Sprites gateway connector discovery state
- `GET /api/evidence` — **One-call judge evidence bundle**: containment, live connectors, a freshly-run sandbox probe, and demo verdicts (every pitch claim maps to a field here)
- `GET /api/demos` — 3 instant demo scenarios (`evil-postinstall`, `ci-workflow-drift`, `clean-docs-fix`)
- `POST /api/scan` — Analyze `{ demoId }`, `{ url }`, or `{ diff, title }` (response includes a copy-ready Markdown PR review)
- `POST /api/sandbox-probe` — Run a real disposable subprocess with a stripped environment; proves 0/10 tracked secrets are readable at runtime, then wipes its temp dir

## Verified live (2026-12-28, on the Fly.io Sprite)
- `GET /health` → `secretsExposed: 0`, `status: CLEAN`
- `GET /api/connectors` → GitHub OAuth connector `@rammy-creator`, scopes `read:org,repo`, `status: live`
- `POST /api/scan` with `https://github.com/superfly/sprites-docs/pull/258` → fetched and analyzed with `source: "sprites-github-connector"` (real PR through the gateway, no key on the box)

## Honest limitations
- **Read-only by design:** PatchGuard fetches public PRs (via connector when attached, public API fallback otherwise) and exports a Markdown review for a human to paste. It never posts comments, merges, or executes untrusted PR code.
- **Static analysis + containment probe:** verdicts come from deterministic diff rules; the sandbox probe proves runtime secret absence in a disposable subprocess — it does not run the PR's code.
- **Single connector:** GitHub OAuth only, scoped by the Sprite name-prefix policy (`patchguard-`). No paid keys, no LLM — the analyzer is plain deterministic code with zero dependencies.
- Private repos require the connector policy to grant this Sprite; otherwise the GitHub fetch fails with an explicit error (never silently faked).

## License
MIT
