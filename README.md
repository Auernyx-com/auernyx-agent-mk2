# Auernyx Agent Mk2

[![Branch Registry Update](https://github.com/Auernyx-com/auernyx-agent-mk2/actions/workflows/branch-registry-update.yml/badge.svg)](https://github.com/Auernyx-com/auernyx-agent-mk2/actions/workflows/branch-registry-update.yml)

Governed AI orchestrator with policy-first execution, modular design, and receipt-backed operations.

## Two Independent Agents

Mk2 provides **two independent agents** that work separately and do not require each other to run:

1. **VS Code Extension** (`clients/vscode/extension.ts`) — Embedded assistant for guidance, analysis, and tooling inside VS Code
2. **Headless Agent** (`clients/cli/auernyx-daemon.ts` + `clients/cli/auernyx.ts`) — Standalone daemon with CLI and browser UI for operation outside VS Code

Both agents share the same governance core and capabilities but operate independently. You can:
- Run only the VS Code extension (no daemon required)
- Run only the headless daemon + CLI (no VS Code required)
- Run both simultaneously (optional: VS Code can delegate to daemon for shared state)

## Structure

```
auernyx-agent/
├── package.json
├── tsconfig.json
├── README.md
├── core/
│   ├── server.ts            # daemon entry
│   ├── router.ts            # intent -> capability mapping
│   ├── policy.ts            # allowlist, approvals, safeguards
│   ├── state.ts             # session + working memory
│   └── ledger.ts            # append-only logs + hashes
├── capabilities/          # 31 governed capabilities as of 2026-12-26 — see docs/mk2-capabilities.md
│   ├── scanRepo.ts, searchDocPreview.ts, searchDocApply.ts
│   ├── fenerisPrep.ts, fenerisSecurityStatus.ts
│   ├── baselinePre.ts, baselinePost.ts, docker.ts
│   ├── memoryCheck.ts, proposeFixes.ts, governanceSelfTest.ts,
│   │   governanceUnlock.ts, provenanceReseal.ts, approvalKeyAccept.ts, rollbackKnownGood.ts, analyzeDependency.ts
│   ├── skjoldrFirewall*.ts (6 files)
│   ├── monday*.ts (4 files — HIL review layer)
│   └── wyerdTraderTradingCycle.ts, kennrDesign*.ts (3 files), skadiLeadScan.ts
├── clients/
│   ├── cli/
│   │   └── auernyx.ts        # command-line entry
│   └── vscode/
│       └── extension.ts      # thin wrapper only
├── config/
│   ├── auernyx.config.json
│   └── allowlist.json
├── logs/                     # runtime logs (ignored by git)
└── artifacts/                # bundles, reports (ignored by git)
```

## Installation

1. Clone this repo
2. `npm install`
3. `npm run compile`

## Usage Options

### Option 1: VS Code Extension Only

Open in VS Code and press F5 to debug, or install the extension.

**Commands:**
- **Ask Auernyx** — Direct interaction with the agent
- **Scan Repo (Auernyx)** — Index and analyze workspace structure
- **Prepare Feneris Port** — Generate Windows Feneris scaffolding

The VS Code extension operates independently and does not require the daemon to be running. It can optionally delegate to a running daemon for shared state.

### Option 2: Headless Agent (Daemon + CLI or Browser UI)

Run the headless agent without VS Code using either:
- **CLI**: `npm run cli -- <intent>` (e.g., `npm run cli -- scan`)
- **Daemon + Browser UI**: `npm run daemon` then open `http://127.0.0.1:43117/ui`

The headless agent operates independently and does not require VS Code.

## Trunk vs canary

- `main` is the trunk line.
- `staging/platform-canary` is the canary line.
- They may temporarily point at the same commit; tags define trunk law.
- Canary promotion into trunk is explicit.

Windows convenience launchers:

- `Launch-Auernyx.cmd` (recommended): single double-click entry point that lets you choose:
	- Headless daemon (browser UI)
	- VS Code interface


### Web UI (no VS Code)

If VS Code is unavailable, start the daemon and open the built-in UI in a browser:

- Start: `auernyx-daemon --root .`
- Open: `http://127.0.0.1:43117/ui`

Notes:

- The daemon always needs a secret. Paste it into the UI “Secret” field once; the browser remembers it. It is the one you set (`AUERNYX_SECRET` or `config/auernyx.config.json`), or else the one the daemon saved in `.auernyx/daemon.secret`, which stays the same at every start.
- The page only previews changes. Read-only commands, such as scan, do run. To make a change, use the CLI with `--apply`.
- The agent is **read-only by default**. Enable disk writes only when you’re intentionally working on the repo:
	- `AUERNYX_WRITE_ENABLED=1`

The browser UI is a control surface, not a privileged channel. All requests are subject to the same governance guard, write lock, approval friction, and refusal semantics as any other client.

### CLI approvals (non-interactive)

The CLI supports non-interactive approvals so automation doesn’t hang on prompts:

- `--reason <TEXT>` (required to skip prompts)
- `--identity <TEXT>` (only required when `governance.approverIdentity` is configured)
- `--apply` (required for any mutating operation)
- `--confirm APPLY` (needed with `--apply` for high-risk commands and `propose apply`, except `enter-failed-closed`; at a terminal you are asked to type it instead)

Examples:

- Baseline pre-check (mutating; requires explicit APPLY):
	- `AUERNYX_WRITE_ENABLED=1 npm run cli -- baseline pre --reason "baseline pre-check" --identity "<APPROVER>" --apply`
- Read-only checks (no APPLY needed):
	- `npm run cli -- scan . --reason "work check: scan"`
	- `npm run cli -- memory --reason "work check: memory"`

### Receipts API (read-only)

If receipts are enabled and a run produces a receipt, the daemon can serve receipt metadata and artifacts:

- List receipts: `GET /receipts?limit=25`
- List receipt files: `GET /receipts/<runId>`
- Fetch receipt file: `GET /receipts/<runId>/<fileName>`

Notes:

- These endpoints require the daemon secret.
- Receipts are stored under `.auernyx/receipts/`.
- Receipts can be disabled with `AUERNYX_RECEIPTS_ENABLED=0`.

### Orchestrator API (plan → approve → execute)

Mk2 runs capabilities through a governed orchestrator loop:

- Plan: `POST /plan` with `{ intent, input }`
- Execute step: `POST /step` with `{ intent, input, stepId, approval }`

`POST /run` remains primarily for meta intents (e.g. `capabilities`, `status`) and for compatibility, but governed execution is enforced via the plan/step flow.

### Controlled write path: Search index update

Mk2 includes one canonical controlled-write example that is fully governed:

- **Intent:** `search doc`
- **CLI:** `auernyx search doc preview <FILE>` or `auernyx search doc apply <FILE>` (adds an entry without a title, or keeps the entry and its title)
- **Input JSON** (examples):
	- Add/update an entry:
		- `{ "action": "add", "docPath": "docs/thing.md", "title": "Thing" }`
		- Without `title`, an existing title is kept. `"title": ""` removes it.
	- Remove an entry:
		- `{ "action": "remove", "docPath": "docs/thing.md" }`

Behavior:

- The planner emits a **two-step plan**:
	- `step-1` (READ_ONLY): `searchDocPreview` (dry-run preview + before/after hashes)
	- `step-2` (CONTROLLED_WRITE): `searchDocApply` (writes `docs/SEARCH.md`)
- `step-2` requires explicit approval with `confirm=APPLY`.
- The receipt captures the preview/apply outputs, including before/after hashes.


### Dependency governance scaffold (Dependabot + Auernyx)

This repository now includes a dependency-review scaffold for governed Dependabot handling:

- `capabilities/analyzeDependency.ts` — read-only dependency analysis capability scaffold
- `.github/workflows/auernyx-dependency-review.yml` — checks every changed direct package of a Dependabot PR (`tools/dependency-review.mjs`), comments the results, and is red if one could not be checked
- `.github/workflows/dependabot-auto-merge.yml` — constrained Dependabot auto-merge flow
- `.github/PULL_REQUEST_TEMPLATE/dependabot.md` — dependency review checklist
- `docs/auernyx-dependency-analysis.md` and `docs/dependency-review-integration.md` — architecture + integration references

From the CLI: `analyze dependency --package <NAME> --from <VERSION> --to <VERSION>`.

### Governance law (invariants)

The invariants that define Mk2’s governance model are documented here:
- [docs/mk2-governance-law.md](docs/mk2-governance-law.md)

## Kintsugi governance storage (repo-local)

Mk2 stores Kintsugi governance/audit artifacts under:
- `.auernyx/kintsugi/`

This includes the Kintsugi policy history and a write-once, hash-chained ledger of governance records.

Note: `.auernyx/kintsugi/` is a protected path; governed mutations must refuse writes into Kintsugi audit/policy/ledger locations.

## Architecture

Mk2 has a modular, decoupled architecture with two independent execution paths:

### Shared Core
- `core/` — routing, policy, state, ledger (shared by both agents)
- `capabilities/` — action modules (scan, prep, baseline, etc.)

### Independent Agents

1. **VS Code Extension** (`clients/vscode/extension.ts`)
   - Thin wrapper for VS Code integration
   - Optional: can delegate to daemon if running
   - Fallback: executes capabilities locally if daemon unavailable
   - Independent: Does not require daemon to function

2. **Headless Agent**
   - **Daemon** (`clients/cli/auernyx-daemon.ts`) — HTTP JSON API server
   - **CLI** (`clients/cli/auernyx.ts`) — Command-line client
   - **Browser UI** — Web interface at `/ui` endpoint
   - Independent: Does not require VS Code to function

Both agents route intents into allowlisted capabilities and enforce the same governance policies.

---

**Status:** Governance core shipped as v1.0.0 "A.Varsity" (2026-05-04) — three-gate defense (Legitimacy Gate + Obsidian's Judgment + Feneris Sentinel), hash-chained receipts on every operation, both clients independent and operational, fail-closed CI gate, zero external dependencies. Live in production: the AVRS worker/bridge/GCP stack serving avrs.wyerd.org, and three connected revenue-side branches (Wyerd Trader, Kennr, Skadi) — see [docs/mk2-capabilities.md](docs/mk2-capabilities.md) for the full current capability list and [AUERNYX_AGENT_MK2_SUMMARY.md](AUERNYX_AGENT_MK2_SUMMARY.md) for architecture.
