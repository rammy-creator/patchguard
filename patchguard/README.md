# PatchGuard — PR Blast-Radius Airlock

> **Built for Fly.io Hack-mas 2026** (Dec 26, 2026 – Jan 1, 2027)  
> *Untrusted PRs enter a hardware-isolated Fly.io Sprite with zero secrets on the box. Deterministic code proves the blast radius before you merge or run `npm install`.*

## Why PatchGuard?
Reviewing unfamiliar or AI-generated pull requests is risky: a harmless-looking typo fix can sneak a `postinstall` script, steal `GITHUB_TOKEN`, or escalate GitHub Actions permissions.

PatchGuard runs inside a **Fly.io Sprite** with **no provider credentials on the machine**:
1. **Zero secrets on the Sprite** — GitHub API calls route through the **Fly.io Sprites GitHub OAuth connector** (`http://sprite.internal/v1/gateway/github/...`).
2. **Deterministic code decides** — 9 zero-dependency security rules score every added line for lifecycle hooks, credential harvesting, remote execution (`curl | sh`), network egress, obfuscation, dynamic exec, CI/CD privilege escalation, unpinned dependencies, and broad permission changes.
3. **Instant 60-second demo** — Open the web UI, inspect the pre-loaded `BLOCK` / `REVIEW` / `SAFE` demo PRs, or paste any public GitHub PR URL or raw unified diff.
4. **Autonomous nightly watch** — A Fly Sprites Automation wakes the sleeping Sprite daily, scans open PRs on your watchlisted repos through the connector, and files a single digest issue on `rammy-creator/patchguard` — but only when something is new or changed (no issue spam). Every run, changed or not, is recorded and exposed at `GET /api/evidence`.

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
- `GET /api/watchlist` — Watched repos, digest target repo, and the most recent nightly run(s)
- `POST /api/watchlist` / `POST /api/watchlist/remove` — Add (`owner/repo`) or remove a watched repo (max 20)
- `POST /api/nightly/run` — Run the watch scan immediately (same code path the daily automation executes)

## Nightly watchlist (autonomous mode)
`src/nightly.js` lists open PRs on every watched repo via the GitHub connector, scans each diff with the same deterministic analyzer, then files **one** digest issue on `rammy-creator/patchguard` (override with `PATCHGUARD_DIGEST_REPO`) — only if a PR is new, changed verdict/score, or has a new head commit since the last *filed* digest. A failed filing is retried next run (seen-state is only persisted after success) and the created issue is read back through the connector to verify it. State lives in `data/state.json` (created at runtime, not committed).

Enable the schedule on a Sprites 2 Sprite (adjust paths/`node` to your Sprite; check with `which node`):
```bash
sprite-env service register http --port 8080 --protocol http \
  --cwd /home/sprite/patchguard/patchguard -- node src/server.js

fly sprites automations create -o <your-org> patchguard-airlock nightly-watch \
  --cron "0 9 * * *" --timezone "Africa/Lagos" \
  --exec --after sleep_if_woken --timeout 10m \
  -- /absolute/path/to/node /home/sprite/patchguard/patchguard/src/nightly.js
```
The automation wakes the sleeping Sprite at 09:00 Africa/Lagos, runs the scan, and lets the machine sleep again — unattended compute is billed only for the run's duration. Verify with `fly sprites automations list` and `GET /api/evidence` (`nightly.lastRun`).

## Verified live (2026-12-28, on the Fly.io Sprite)
- `GET /health` → `secretsExposed: 0`, `status: CLEAN`
- `GET /api/connectors` → GitHub OAuth connector `@rammy-creator`, scopes `read:org,repo`, `status: live`
- `POST /api/scan` with `https://github.com/superfly/sprites-docs/pull/258` → fetched and analyzed with `source: "sprites-github-connector"` (real PR through the gateway, no key on the box)
- **Nightly watch (2026-12-31):** Sprites Automation `nightly-watch` (daily 09:00 Africa/Lagos) scanned 1 open PR (REVIEW) and filed [issue #1](https://github.com/rammy-creator/patchguard/issues/1) through the connector with read-back verification (`verified: true`); a second trigger correctly filed nothing (no changes — dedupe works). Live proof at `GET /api/evidence` → `nightly.lastRun`

## Honest limitations
- **Narrow write-back:** PatchGuard reads PRs on any watched repo (via connector when attached, public API fallback otherwise) and exports a Markdown review for a human to paste. Its only write is the nightly digest issue on its own repo (`rammy-creator/patchguard`), filed through the connector and read-back verified. It never comments on other people's PRs, merges, or executes untrusted PR code — and it refuses to attempt any write without the live connector (no token is ever stored on the Sprite).
- **Static analysis + containment probe:** verdicts come from deterministic diff rules; the sandbox probe proves runtime secret absence in a disposable subprocess — it does not run the PR's code.
- **Single connector:** GitHub OAuth only, scoped by the Sprite name-prefix policy (`patchguard-`). No paid keys, no LLM — the analyzer is plain deterministic code with zero dependencies.
- Private repos require the connector policy to grant this Sprite; otherwise the GitHub fetch fails with an explicit error (never silently faked).

## License
MIT
