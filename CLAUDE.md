# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm install          # install dependencies
npm run compile      # tsc compile to dist/
npm run typecheck    # type-check without emitting
npm run test         # compile tsconfig.test.json then run node --test dist/tests/*.test.js
npm run verify       # typecheck + compile + smoke-test CLI (memory + scan, no-daemon)
npm run daemon       # start headless daemon at http://127.0.0.1:43117
npm run cli -- <intent>  # run CLI directly, e.g. npm run cli -- scan .
```

**Compile is required before running CLI or daemon** — they run from `dist/`.

Mutating CLI operations require `AUERNYX_WRITE_ENABLED=1` and `--apply`:
```bash
AUERNYX_WRITE_ENABLED=1 npm run cli -- baseline pre --reason "..." --identity "<APPROVER>" --apply
```
High-risk (tier 2) commands and `propose apply` also need `--confirm APPLY`, except `propose apply enter-failed-closed`.

## Architecture

Mk2 provides two **independent** agents that share a governance core but do not require each other:

1. **VS Code Extension** (`clients/vscode/extension.ts`) — thin VS Code wrapper; can optionally delegate to a running daemon, falls back to local execution
2. **Headless Agent** (`clients/cli/auernyx-daemon.ts` + `clients/cli/auernyx.ts`) — HTTP JSON API daemon + CLI + browser UI at `/ui`

### The single execution path

**All capability execution flows through `core/runLifecycle.ts`.** This is the governance invariant — nothing executes outside this path. The lifecycle enforces:

1. **Provenance check** (`core/provenance.ts`) — verifies `genesis.json` and the seal chain (`.auernyx/provenance/seals/`) on every run; provenance failure activates Obsidian's Judgment, which blocks all non-read-only operations except `provenanceReseal` (the approved, recorded way to accept a config change or repair a damaged seal) and `approvalKeyAccept` (accepts the key for signed approvals)
2. **Legitimacy gate** (`core/legitimacyGate.ts`) — rejects illegitimate or ambiguous requests before planning
3. **Planner** (`core/planner.ts`) — produces a versioned, hash-identified `Plan` with typed `PlanStep[]` (READ_ONLY / CONTROLLED_WRITE / HIGH_RISK)
4. **Router** (`core/router.ts`) — maps intents to `CapabilityName` by their first words (later words never change the command); executes only plan-scoped steps; enforces write gate, governance lock, and Obsidian's Judgment
5. **Capability** (`capabilities/*.ts`) — the actual work unit
6. **Receipt** (`core/receipts.ts`) — every run writes an audit trail under `.auernyx/receipts/<runId>/` with intake, plan, approvals, tool calls, governance decision, and final status

### Governance model

- **Policy** (`core/policy.ts`) defines all `CapabilityName` values with `readOnly` and `tier` (0=safe, 1=controlled, 2=high-risk). All capabilities require an approval by policy — no tier bypasses the approval gate.
- **Allowlist** (`config/allowlist.json`) controls which capabilities are enabled at runtime; `createPolicy(repoRoot)` reads it at every check.
- **Governance lock** (`core/governanceLock.ts`) — `logs/governance.lock.json`; anything but a clear `locked: false` counts as locked, and so does a missing file on a sealed install (sealing creates it), or a missing audit ledger (`logs/ledger.ndjson`). Lines missing from the ledger's end (its newest hash is kept in `.auernyx/ledger-tip.json`) turn it on at the next entry, and until then the router and `/health` treat it as on (`lockedByMissingEntries`; not when the tip file can't be read); while locked, only `memoryCheck`, `governanceSelfTest`, `governanceUnlock`, `provenanceReseal` and `approvalKeyAccept` run.
- **Kintsugi FAILED_CLOSED** (`riskTolerance` in `.auernyx/kintsugi/policy/active.policy.json`; an unknown value counts as FAILED_CLOSED, and so does a policy that is damaged, missing, or not the last one in the policy history) — behaves like the governance lock: only those same five capabilities run. `governanceUnlock` with typed APPLY is the only way out, and it drops to `WITHIN_TOLERANCE` only. It is also how lost Kintsugi records are accepted: `{ acceptLoss: <hash of the list it showed> }` with typed APPLY. `proposeFixes` never loosens a fail-closed policy.
- **Obsidian's Judgment / re-seal** — a config or allowlist edit on a sealed install trips Judgment. `provenanceReseal` previews the diff against the sealed copy, then (typed APPLY, the approver named in the **seal**, audit ledger + self-test checks, the previewed governance hash) appends a chained seal record. It never clears the lock or FAILED_CLOSED. `genesis.json` is never rewritten.
- **Signed approvals** (`core/signedApproval.ts`, `core/signingKey.ts`, `core/signingRecords.ts`) — off until `/etc/auernyx/approvers` exists; then tier 2 writes and policy changes need a signature with the key accepted by `approvalKeyAccept`. Accepted keys are chained records in `.auernyx/provenance/signing/`, never rewritten, with twins in the Kintsugi and audit ledgers. From day 25 of a key there are reminders; from day 30, or when anything about the key, its dates, its records or the clock is off, the router refuses every writing command except `approvalKeyAccept`, `enter-failed-closed` and the propose/re-seal previews (`runsWithOldKey`).
- **Guarded filesystem** (`core/guardedFs.ts`) — all capability writes must go through `guardedWriteFile` / `guardedMkdir`, which block writes to protected paths (`core/kintsugi/protectedPaths.ts`).
- **Protected paths** include anything under `.auernyx/kintsugi/` (ledger records, policy history, active policy). These are write-once audit paths.
- **Step-scoped approvals** — each `PlanStep` requires a `StepApproval` with matching `stepId`. A single approval does not cover multiple steps.

### Key config surface

`config/auernyx.config.json` controls daemon bind address/port/secret, rate limits, `writeEnabled`, `receiptsEnabled`, `governance.approverIdentity`, `governance.protectedPaths`, rollback policy, and the Skjoldr firewall addon. `AUERNYX_WRITE_ENABLED=1` env overrides `writeEnabled`.

### Branch model

- `main` — trunk; governance law is tagged on trunk
- `staging/platform-canary` — canary; promotion into trunk is explicit

## Key invariants (do not break)

- `runLifecycle` is the only path to capability execution — `router.run()` throws if `ctx.execution` is absent
- `.auernyx/kintsugi/` paths are immutable audit storage — never write there except through Kintsugi's own append methods
- Every run (success or refusal) must finalize a receipt
- `AUERNYX_WRITE_ENABLED` must be set externally; the agent does not self-enable writes
