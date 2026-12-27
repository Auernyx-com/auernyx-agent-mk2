# Auernyx Agent Mk2 — Capabilities & Usage

This document is a human-readable overview of what Mk2 can do right now.

## What Mk2 Is

Mk2 is a deterministic, policy-gated agent core with:

- A small always-on daemon (HTTP JSON API)
- A router that maps *intent text* → *capability*
- A policy layer (allowlist)
- An append-only ledger (hash-chained NDJSON)
- Optional clients (CLI + VS Code) that call the daemon first and fall back to local execution

No LLM is required.

Governance/audit artifacts are stored repo-locally under:
- `.auernyx/kintsugi/` (Kintsugi ledger + policy history + Known Good Snapshots)

Important: `.auernyx/kintsugi/` is a protected path. Governed mutations must refuse writes into Kintsugi audit/policy/ledger paths.

### Governance: Alteration Program for Mk2 Itself

- Changes to Mk2 itself (including capabilities and their configuration) are governed by the alteration program.
- Every non-Dependabot PR to `main` must include **exactly one** authorization record of its own under `governance/alteration-program/authorization/records/`. `tools/open-pr.sh "<title>"` writes it and opens the PR.
- The files under `governance/alteration-program/intent/` are history. The gate stopped checking them on 2026-02-20, and a PR doesn't need one.

---

## Capability List (Current)

### 1) scanRepo
- Purpose: Count files under a root directory.
- Notes: Skips `node_modules`, `dist`, `logs`, and `artifacts`.
- Safety: `targetDir` is restricted. By default scanning is limited to the repo root; extend via `paths.scanAllowedRoots` in `config/auernyx.config.json`. Relative folders, in both, are read from the repo root.
- Output (example):
  - `{ "root": "C:\\path", "fileCount": 1234, "linksSkipped": 0, "unreadableCount": 0, "unreadable": [] }`
  - Links are not followed. `unreadable` names the first 20 folders that couldn't be read; their files are not in `fileCount`.

### 2) fenerisPrep
- Purpose: Look for governance problems: allowlist, Obsidian's Judgment, governance lock, broken receipts, Kintsugi policy, genesis record.
- Writes (only when writes are on):
  - `.auernyx/feneris/infractions.ndjson`, one open infraction per problem. While it is open, the next scans add no second one. A problem that changed (another lock reason, a newly broken receipt) is a new one.
- After `infraction review`, a problem that is still there or comes back is raised again at the next scan. Broken receipts are not: they can't be repaired.
- Output: `infractions` names every problem seen, `infractions_raised` counts the new ones, `already_open` the rest. With a damaged infraction log nothing is saved, and the answer is `ok: false` with the reason in `log_problem`.

### 3) baselinePre
- Purpose: Record a “Known Good Snapshot” (KGS) of key config files.
- Writes:
  - `artifacts/known_good/entries/*.kgs.json`
  - `artifacts/known_good/snapshots/<KGS_ID>/...`
- Also writes (Kintsugi):
  - `.auernyx/kintsugi/policy/history/*.policy.json`
  - `.auernyx/kintsugi/known_good/entries/*.kgs.json`
- Notes: Intended to be run before mutating operations as an easy rollback anchor.

### 4) baselinePost
- Purpose: Verify ledger integrity (hash-chain validation).
- Reads:
  - `logs/ledger.ndjson`

### 5) docker (placeholder)
- Purpose: Reserved for Docker operations.
- Current behavior: always refuses with `BRANCH_NOT_CONNECTED`. No Docker module is connected, and nothing runs.

### 6) memoryCheck
- Purpose: Quick health/integrity summary.
- Includes:
  - Mk2 ledger integrity check summary (`logs/ledger.ndjson`).
  - Kintsugi integrity + active policy summary (`.auernyx/kintsugi/*`).
  - Provenance audit log check (`.auernyx/provenance/audit.ndjson`).
  - Count of recorded Known Good Snapshots (both).

### 7) proposeFixes
- Purpose: Suggest (and optionally apply) Kintsugi policy changes.
- Writes (only if `apply: true`):
  - `.auernyx/kintsugi/policy/history/*.policy.json` (append-only)
  - `.auernyx/kintsugi/policy/active.policy.json` (atomic replace)
- Notes:
  - `enter-failed-closed` sets `FAILED_CLOSED` (tightening, no typed APPLY). Never edit `active.policy.json` by hand: a policy that isn't in the history counts as `FAILED_CLOSED`.
  - “Loosening” policy changes are treated as CONTROLLED and require typed APPLY (`approval.confirm=APPLY`).
  - Fail closed: when `riskTolerance` is `FAILED_CLOSED` (or any value outside the three canonical states), every loosening change is refused with `RISK_EXCEEDS_THRESHOLD`, even with typed APPLY, and the preview withholds those suggestions (listed under `withheld`). Tightening changes still apply. Leaving `FAILED_CLOSED` is a separate recovery step, never `proposeFixes`.

### 8) governanceSelfTest
- Purpose: Run a governance/integrity self-test and record the result.
- Writes:
  - `logs/governance.lock.json`
- Notes:
  - Circuit breaker: the self-test trips the lock when a check fails, but never clears it. A passing self-test on a locked system records the pass, keeps the lock and its reason, and returns `unlockRequired: true`. Only `governanceUnlock` clears the lock.

### 9) governanceUnlock
- Purpose: Clear governance lock only if integrity checks pass. Also the one way out of Kintsugi `FAILED_CLOSED`.
- Repairs the active Kintsugi policy when it is damaged, missing, or not the last recorded one (typed APPLY): the last recorded policy goes back at `WITHIN_TOLERANCE`.
- Lost or damaged Kintsugi records (`KINTSUGI_RECORDS_LOST`): lists them with `confirm.acceptLoss`. Put the files back from a backup, or send `{ "acceptLoss": "<that hash>" }` with typed APPLY (CLI: `governance unlock --accept-loss <hash>`). That writes a `RECORD_LOSS_ACCEPTED` record naming exactly what was accepted, starts a new chain there, deletes nothing, and puts the policy at `WITHIN_TOLERANCE`. New damage is noticed again.
- A lost audit ledger, or one with lines missing from its end, is recorded (`ledger.restarted`) before the checks run.
- Writes:
  - `logs/governance.lock.json`
  - Kintsugi evidence records from the re-run self-test checks (tripwire MRR, Ghost MFR)
  - When leaving `FAILED_CLOSED`: `.auernyx/kintsugi/policy/history/*.policy.json` + `.auernyx/kintsugi/policy/active.policy.json` (human-approved policy change, POLICY_CHANGE record)
- Notes:
  - A broken audit ledger is a refusal (`REFUSE_AUDIT_WEAKENING`) and opens an infraction. The lock stays on until the ledger is repaired.
  - Clears the lock only when (1) the main audit ledger (`logs/ledger.ndjson`) verifies from genesis and (2) the self-test's own checks pass again: Kintsugi ledger integrity, the protected-path tripwire, and no critical Ghost deviation (shared code: `core/selfTestChecks.ts`). If any still fails it stays locked, keeps the original lock reason, and returns `PRECONDITIONS_NOT_MET` with `failedChecks`. A lock never clears while its cause is still there.
  - Kintsugi `FAILED_CLOSED` (or any unknown `riskTolerance`, which counts as `FAILED_CLOSED`): needs typed APPLY (`approval.confirm=APPLY`) on top of the router's approval + approver identity, checked before anything else (`HIL_REQUIRED` otherwise, nothing written, a lock held at the same time stays held), then the same audit-ledger and self-test checks. Drops only to `WITHIN_TOLERANCE`, never `CONTROLLED`. If the lock is held too, one call clears both.

### 9b) provenanceReseal
- Purpose: The recorded way to accept a governance config change on a sealed install, or to recover from damage to the seal itself, and lift Obsidian's Judgment (added 2026-11-27).
- Why: any change to `config/auernyx.config.json` or `config/allowlist.json` after sealing trips Judgment (`governance_hash_mismatch`). Before this, the only ways out were putting the file back byte for byte, wiping the audit history, or hand-writing `genesis.json`, and the last two left no record of who approved what.
- Preview (no `apply`): `{}` returns why Judgment tripped, what changed in each sealed file (key by key, compared with the sealed copy; allowlist changes as added/removed capabilities; secret-looking values only as `[redacted]`), where the approver comes from, and `confirm.governanceHash`. Nothing is written.
- Apply: `{ "apply": true, "governanceHash": "<confirm.governanceHash from the preview>" }`. Refused, with nothing written, unless:
  - the hash still matches the config (`PREVIEW_STALE` if the config changed after the preview; `CONFIRM_HASH_REQUIRED` if no hash was sent),
  - typed APPLY (`HIL_REQUIRED`),
  - the approval's identity is the approver named in the **seal**, not in the edited config (`SEALED_APPROVER_MISMATCH`). Nobody can write their own name into the config and approve themselves; a handover is the current approver approving a config that names the new one. This is a refusal (`REFUSE_NO_AUTHORITY`); a wrong identity also opens an infraction, a missing one doesn't,
  - the audit ledger verifies from genesis and every self-test check passes (same bar as `governanceUnlock`). A broken audit ledger is a refusal (`REFUSE_AUDIT_WEAKENING`) and opens an infraction. One exception: lost or damaged Kintsugi records don't stop the re-seal of a damaged seal, but it turns the governance lock on, and only `governanceUnlock` can accept the loss.
- Writes (apply only): `.auernyx/provenance/seals/NNNNNN.json` (append-only, chained by `previous_record_hash`; `genesis.json` is never rewritten), a sealed copy in `.auernyx/provenance/sealed/`, a Kintsugi record (`PROVENANCE_RESEAL`), the receipt and a provenance audit line. The seal record's `restoration_proof` and `hitl_approval` use the field layout of the canon judgment schema.
- Seal damage (`genesis_deleted`, `genesis_parse_error`, `genesis_hash_mismatch`, `seal_chain_broken`): re-sealable with approval (Justin, 2026-11-27). The approver is checked against the last surviving sealed copy; if none survived it refuses (`NO_SEALED_COPY`). The new seal is an anchor: verification restarts there, and it pins `genesis.json` as it is (sha256) or as absent.
- Router: the 4th recovery capability. It runs under Judgment, the governance lock and Kintsugi `FAILED_CLOSED`, and skips the Tier 2 `CONTROLLED` gate (like `governanceUnlock`, it would otherwise have no way to run). It never clears the lock or `FAILED_CLOSED`. The router doesn't check the config's `approverIdentity` for it; the capability checks the sealed one before writing anything.
- Seals from before 2026-11-27 have no sealed copy, so they can't name an approver (`SEALED_APPROVER_UNKNOWN`): put the config back as sealed and run once with writes enabled (the copy is written then, proven by the governance hash), then change it again and re-seal.
- Limit: a seal is a plain hash with no key. It gives a legitimate change a record; it does not stop someone with file access from forging one. The approval of a re-seal is signed once signed approvals are on (see "Signed approvals").
- CLI: `provenance reseal --apply` is the preview. `provenance reseal --hash <confirm.governanceHash> --apply` seals, and signs the approval when signed approvals are on. Add `--allow-dirty` when the config edit isn't committed yet. The identity is the approver named in the seal.

### 9c) approvalKeyAccept
- Purpose: Accept the key in `/etc/auernyx/approvers` for signed approvals on this install: the start of signing, and every change of key after it (added 2026-12-26). See "Signed approvals".
- CLI: `signing accept-key` is the preview. `signing accept-key --apply` accepts the first key. A change also needs `--why scheduled|lost-key|breach|other`.
- Input: `{ "apply": true, "why": "<reason>" }`. Without `apply` it only shows the key, what it replaces, what it would be flagged for and who must approve it.
- Needs: a sealed install, writes on, its name in the allowlist, typed APPLY, the approver named in the seal, and a signature made with the **new** key. The signed text has one extra field, `keyChange`: the key and its date, the key record before it, the seal in force, and the newest Kintsugi record and audit ledger entry.
- Router: the 5th recovery capability. It runs under Judgment, the governance lock and Kintsugi `FAILED_CLOSED` and clears none of them. It skips the Tier 2 `CONTROLLED` gate.
- Refused: a key that was replaced earlier (`KEY_REVOKED`), the same key with another date (`KEY_DATE_CHANGED`).
- Writes (apply only): `.auernyx/provenance/signing/NNNNNN.json` (never rewritten, each chained to the one before), a Kintsugi record (`SIGNING_KEY_CHANGE`), an audit ledger entry (`signing.key.accepted`) and the receipt.
- Flagged: `other`, `scheduled` before day 25 of the old key, and lost or damaged key records. Then the Kintsugi record is `ELEVATED` and an infraction `FENERIS.SIGNING.KEY_CHANGE` is open, so `/health` is not ok until `infraction review`. If that infraction can't be saved, the key is not accepted (`INFRACTION_LOG_DAMAGED` when the log is damaged).
- `breach`: the answer and the key record list what the old key approved on this install, from the audit ledger (`approval.signed`). `complete: false` means that ledger is damaged or was started again.

### 10) rollbackKnownGood
- Purpose: List or restore a Kintsugi Known Good Snapshot (policy rollback).
- Reads/Writes:
  - Reads `.auernyx/kintsugi/known_good/entries/*.kgs.json`
  - Reads `.auernyx/kintsugi/policy/history/*.policy.json`
  - Writes `.auernyx/kintsugi/policy/history/*.policy.json` + activates `active.policy.json`
- Notes:
  - Rollback is policy-driven and refuses if the KGS `ledger_head_hash` is not present in the current ledger chain.
  - `rollbackRiskClass=CONTROLLED` requires typed APPLY (`approval.confirm=APPLY`).

### 11) Skjoldr firewall suite
- `skjoldrFirewallStatus` — status/inspection
- `skjoldrFirewallApplyProfile` — apply a named profile (mutating)
- `skjoldrFirewallApplyRulesetFile` — apply a ruleset file (mutating). A relative `rulesetPath` is read from the repo root. Skjoldr gets a temporary copy; `rulesetHash` is its SHA-256.
- `skjoldrFirewallExportBaseline` — export baseline
- `skjoldrFirewallRestoreBaseline` — restore baseline. A relative `baselineSnapshotPath`, typed or in the config, is read from the repo root; the hash must match. Skjoldr gets a temporary copy, and the hash is checked on that copy.
- `skjoldrFirewallAdviseInboundRuleSets` — general advice on inbound rules, the same for everyone; your own rules are not checked (read-only)

The temporary copy is in the system temp folder. Other accounts can't open it; on Windows that depends on the permissions of that folder, so don't point `TEMP` at a shared one.

Where the Skjoldr program is found (`addons.skjoldrFirewall` in the config):
- `path`, a `command` with a slash, and a bare `.py` or `.ps1` name: a relative one is read from the repo root.
- Any other bare `command` name, such as `skjoldr`: looked up on PATH.

How the configured Skjoldr command is launched (`buildSkjoldrSpawnSpec` in `core/skjoldrFirewall.ts`, since 2026-11-27):
- `.py` → `python3` (`python` on Windows). Auto-detect finds `SkjoldrCLI.py`, the Linux CLI, first off Windows.
- `.ps1` → `powershell.exe` on Windows, `pwsh` elsewhere.
- `.cmd` / `.bat` → `cmd.exe /d /s /c`, Windows only. Any argument containing a character cmd.exe would interpret (`" & | < > ^ % !` or a newline) is refused, before Skjoldr runs at all. That includes the name of the repo folder when a file or the program is in it; the message says which name to change.
- Anything else runs directly.
- The status check reports `available: false`, with a note, when the file type can't run on this platform or the interpreter it needs isn't on PATH.
- `analyzeDependency` — dependency risk analysis scaffold (read-only)

### 12) Search doc index
- `searchDocPreview` — dry-run preview of a `docs/SEARCH.md` add/remove entry, with before/after hashes (read-only)
- `searchDocApply` — writes the change previewed above (mutating)
- Notes: this is Mk2's canonical example of the plan → approve → execute controlled-write flow. See the README's "Controlled write path" section for the two-step plan shape.

### 13) Monday — HIL review suite
- `mondaySystemStatus` — read-only system/governance status summary (read-only)
- `mondayTier2Review` — read-only review surface for tier-2 (high-risk) actions awaiting approval (read-only)
- `mondayInfractionReview` — records a human disposition against a Feneris infraction (mutating)
- `mondayOnboarding` — runs the guided module-onboarding questionnaire (mutating)
- Notes: Monday is the human-in-the-loop interface layer — see `config/module-registry.json` / `config/module-registry-vm.json` for the onboarding questions tied to each attached module.

### 14) Wyerd Trader — governed trading cycle
- `wyerdTraderTradingCycle` — evaluates a 3-seat model consensus (AUENRIX/GHOST/BASTION) against fail-closed rules and approves/refuses a paper trade (mutating)
- Notes: refuses closed on any `FAILED` model verdict; BASTION veto is a hard stop; BASTION confidence below 60% is binding, not advisory; requires 2/3 consensus on both action and asset or falls back to `HOLD`. `hil_gate.status` is `BYPASSED_POC` — a live system would pause here for human approval before any trade executes.

### 15) Kennr — Design DNA Extractor
- `kennrDesignExtract` — pulls raw HTML/style extraction from a target URL or supplied HTML via the Kennr CF Worker (mutating)
- `kennrDesignDnaSynthesize` — synthesizes design DNA (colors, fonts, brief) from one or more extractions (mutating)
- `kennrDesignDiff` — compares two synthesized DNA records (read-only)
- Notes: all three call a fixed Kennr worker URL, never a caller-supplied endpoint. `hil_gate.status` is `BYPASSED_POC` on all three.

### 16) Skadi — lead scan
- `skadiLeadScan` — always refuses with `BRANCH_NOT_CONNECTED`, before any outside call (mutating)
- Notes: its worker has required an `x-admin-token` header since 2026-08-29 (docs/SECURITY_INCIDENT_2026-08-29.md), and Auernyx has no token to send. The CLI and the daemon refuse when the command runs, after the approval; VS Code refuses before asking.

### 17) Feneris — security status
- `fenerisSecurityStatus` — reads current state from the host-level Feneris daemon over its local Unix socket (`/run/feneris/feneris.sock`) (read-only)
- Notes: this is the host security stack at `/home/echostation/feneris/`, not the router product repo — see the Feneris family docs. Degrades gracefully with a remediation message on a socket permission error rather than failing opaquely.

---



## Intent Routing (What Text Triggers What)

The command must be the **first words** of the text. Anything after it (a name, a path, a
reason) never changes which capability runs. Capital letters don't matter, `-`, `_` and a
space are the same, and a leading `auernyx` is ignored. An exact capability name works too.

- `scan` → `scanRepo`
- `search doc` → `searchDocPreview`; `search doc apply` → `searchDocApply`
- `feneris` → `fenerisPrep`
- `feneris status`, `security status`, `honeypot` → `fenerisSecurityStatus`
- `baseline pre` → `baselinePre`; `baseline post` → `baselinePost`
- `memory` → `memoryCheck`
- `propose fixes`, `suggest fix`, `fix` → `proposeFixes`
- `governance self-test` → `governanceSelfTest`; `governance unlock` → `governanceUnlock`
- `reseal`, `re-seal`, `provenance reseal` → `provenanceReseal`
- `signing accept-key` → `approvalKeyAccept`
- `rollback`, `known good`, `kgs` → `rollbackKnownGood`
- `skjoldr` or `firewall`, followed by:
  - `status` → `skjoldrFirewallStatus`
  - `export baseline` → `skjoldrFirewallExportBaseline`
  - `restore baseline` → `skjoldrFirewallRestoreBaseline`
  - `apply profile` → `skjoldrFirewallApplyProfile`
  - `apply ruleset` / `apply file` → `skjoldrFirewallApplyRulesetFile`
  - `advise inbound` (also `advice`, `recommend`, `ib`) → `skjoldrFirewallAdviseInboundRuleSets`
- `analyze dependency` → `analyzeDependency`
- `docker` → `docker`
- `system status`, `monday status` → `mondaySystemStatus`
- `onboarding`, `monday onboarding` → `mondayOnboarding`
- `tier 2`, `high risk`, `monday review` → `mondayTier2Review`
- `infraction review`, `hil review`, any other `monday` → `mondayInfractionReview`
- `wyerd trader`, `trading cycle` → `wyerdTraderTradingCycle`
- `kennr diff` → `kennrDesignDiff`; `kennr dna` / `kennr synthesize` → `kennrDesignDnaSynthesize`; any other `kennr` → `kennrDesignExtract`
- `skadi`, `lead scan`, `lead gen` → `skadiLeadScan`

If nothing matches, the intent is “unroutable”.

---

## Running Mk2 Like a Real Agent

### Double-click launchers (Windows)

From the repo root:

- `Start-Mk2.cmd` — compiles then starts the daemon
- `Auernyx.cmd` — runs the CLI (daemon-first, local fallback)

### Option A — Always-on daemon (recommended pattern)

1) Compile:
- `npm run compile`

2) Start daemon:
- `node dist/core/server.js`

By default it binds to `127.0.0.1:43117`.

Environment overrides:
- `AUERNYX_HOST` (default: `127.0.0.1`)
- `AUERNYX_PORT` (default: `43117`)
- `AUERNYX_SECRET` (default: the daemon makes one at its first start, saves it in `.auernyx/daemon.secret` and reuses it. You must set your own the moment `AUERNYX_HOST` is set to anything non-loopback: the daemon refuses to start without it, see `SECURITY.md`)
- `AUERNYX_ALLOWED_HOSTS` (default: none) — extra host names the daemon may be reached by, separated by commas, such as `mybox.lan`
- `AUERNYX_MAX_BODY_BYTES` (default: `65536`)
- `AUERNYX_RATE_WINDOW_MS` (default: `10000`)
- `AUERNYX_RATE_MAX` (default: `30`)

A number that is mistyped (`AUERNYX_RATE_MAX=abc`) or a `daemon.secret` without quotes stops the daemon from starting, and the message names it. An empty value counts as not set.

### Option B — CLI (daemon-first, local fallback)

After compile:

- Run a scan of the current repo root:
  - `node dist/clients/cli/auernyx.js scan`

- Run a scan of a specific directory:
  - `node dist/clients/cli/auernyx.js scan C:\\somepath`

- Trigger feneris prep:
  - `node dist/clients/cli/auernyx.js feneris`

The CLI and the daemon only work in an Auernyx repo: a folder with `config/auernyx.config.json`
or `config/allowlist.json`, or one that was sealed before. Anywhere else they stop and create
nothing. An unknown flag, or a flag without its value, stops the CLI with exit code 1.

The CLI will:
1) Try the daemon (`POST /plan`, then `POST /step`)
2) If the daemon isn’t reachable, run locally in-process

If the daemon works on another repo, or is too old to say which one, nothing runs and the CLI exits with 3.
`--local` runs the command without the daemon. It compares folder paths, so a daemon on another machine or in
a container only works from the CLI if the repo has the same path there.

Give different repos different secrets, on every machine. The ones the daemons make by themselves already are.
The path can't tell two repos apart that sit at the same path on two machines: if they share an `AUERNYX_SECRET`
(or a `daemon.secret` in the config), a command typed in one, writes included, can run in the other. With
different secrets the daemon refuses it. This counts for VS Code too. Only a CLI or VS Code that is meant to use
a daemon on another machine needs that daemon's secret. A full copy of a repo folder takes
`.auernyx/daemon.secret` along: stop the copy's daemon, delete that file in the copy, and start the daemon again
to make a new one.

---

## Smoke Tests (Safe / Read-Only First)

These are copy/paste examples that exercise the daemon end-to-end.

Prereqs:
- `npm run compile`
- Start daemon (from repo root):
  - `node dist/core/server.js`
  - or `node dist/clients/cli/auernyx-daemon.js`

### Kintsugi quickstart (recommended flow)

1) Take a Known Good Snapshot (also snapshots Kintsugi policy):
- `baseline pre`

2) Inspect Kintsugi status:
- `memory`
- Or `GET /config` (includes Kintsugi policy hash + integrity summary)

3) Propose policy changes:
- `propose fixes`

4) Apply a policy change:
- `propose apply <SUGGESTION_ID> --apply` (needs APPLY typed, or `--confirm APPLY` in a script; `enter-failed-closed` doesn't)

5) If needed, rollback policy to a KGS:
- `rollback list`
- `rollback restore <KGS_ID>`

On disk, Kintsugi artifacts live under:
- `.auernyx/kintsugi/policy/active.policy.json`
- `.auernyx/kintsugi/policy/history/*.policy.json`
- `.auernyx/kintsugi/ledger/records/*.json`
- `.auernyx/kintsugi/known_good/entries/*.kgs.json`

### PowerShell: helper to build an approval payload

```powershell
$approval = @{
  approvedBy = "human"
  at         = (Get-Date).ToString("o")
  reason     = "smoke test"
}
```

### 1) Memory / integrity check

```powershell
$body = @{ intent = "memory"; approval = $approval } | ConvertTo-Json -Depth 10
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:43117/run" -ContentType "application/json" -Body $body
```

### 2) Record a Known Good Snapshot (baseline pre)

```powershell
$body = @{ intent = "baseline pre"; approval = $approval } | ConvertTo-Json -Depth 10
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:43117/run" -ContentType "application/json" -Body $body
```

### 3) List Known Good Snapshots (rollback list)

```powershell
$body = @{ intent = "rollback known good"; input = @{ action = "list"; limit = 10 }; approval = $approval } | ConvertTo-Json -Depth 10
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:43117/run" -ContentType "application/json" -Body $body
```

### 4) Propose fixes (read-only)

```powershell
$body = @{ intent = "propose fixes"; approval = $approval } | ConvertTo-Json -Depth 10
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:43117/run" -ContentType "application/json" -Body $body
```

### 4b) Apply a Kintsugi policy suggestion (mutating)

This is CONTROLLED if the change loosens governance and requires `approval.confirm = "APPLY"`.

```powershell
$approval2 = $approval.Clone()
$approval2.confirm = "APPLY"

$body = @{
  intent    = "propose fixes apply enable-riskTolerance-controlled"
  input     = @{ apply = $true; suggestionId = "enable-riskTolerance-controlled" }
  approval  = $approval2
} | ConvertTo-Json -Depth 10

Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:43117/run" -ContentType "application/json" -Body $body
```

### 5) Skjoldr daemon JSON examples (mutating)

These require the Skjoldr add-on to be enabled/configured and JSON mode enabled.

Apply a profile:

```powershell
$body = @{
  intent    = "skjoldr apply profile"
  input     = @{ profile = "<PROFILE_NAME>" }
  approval  = $approval
} | ConvertTo-Json -Depth 10
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:43117/run" -ContentType "application/json" -Body $body
```

Apply a ruleset file:

```powershell
$body = @{
  intent    = "skjoldr apply ruleset file"
  input     = @{ rulesetPath = "C:\\path\\to\\ruleset.json" }
  approval  = $approval
} | ConvertTo-Json -Depth 10
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:43117/run" -ContentType "application/json" -Body $body
```

Restore a baseline:

```powershell
$body = @{
  intent    = "skjoldr restore baseline"
  input     = @{
    baselineSnapshotPath = "C:\\path\\to\\baseline.snapshot"
    baselineSnapshotHash = "<SHA256_HEX>"
  }
  approval  = $approval
} | ConvertTo-Json -Depth 10
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:43117/run" -ContentType "application/json" -Body $body
```

### CLI equivalents

The CLI prompts for approval interactively (reason text), so these are safe quick checks:

- `node dist/clients/cli/auernyx.js memory`
- `node dist/clients/cli/auernyx.js baseline pre`
- `node dist/clients/cli/auernyx.js rollback known good`

More structured CLI inputs:

- List KGS entries (limit 10):
  - `node dist/clients/cli/auernyx.js rollback list --limit 10`
- Restore KGS:
  - `node dist/clients/cli/auernyx.js rollback restore <KGS_ID>`
  - Refused before any change if the snapshot's copy of the allowlist and config is missing or damaged. `--policy-only` rolls back just the policy.
- Propose fixes (read-only):
  - `node dist/clients/cli/auernyx.js propose`
- Apply a suggested fix (mutating):
  - `node dist/clients/cli/auernyx.js propose apply enable-riskTolerance-controlled`
  - Note: CONTROLLED loosening changes require typing `APPLY` when prompted.
- Governance:
  - `node dist/clients/cli/auernyx.js governance self-test`
  - `node dist/clients/cli/auernyx.js governance unlock`
- Skjoldr:
  - `node dist/clients/cli/auernyx.js skjoldr status`
  - `node dist/clients/cli/auernyx.js skjoldr export-baseline`
  - `node dist/clients/cli/auernyx.js skjoldr restore-baseline --snapshot <FILE> --hash <SHA256>`
  - `node dist/clients/cli/auernyx.js skjoldr apply-profile <NAME>`
  - `node dist/clients/cli/auernyx.js skjoldr apply-ruleset <FILE>`
  - `node dist/clients/cli/auernyx.js skjoldr advise inbound rules`

Exit codes:

- `0` ran, and its own answer is OK
- `1` wrong usage, `2` no such command, `3` refused, `4` not approved
- `5` something ran or may have: check the receipt, don't just retry
- `6` ran, but its own answer is a failure (`ok:false` or `approved:false`), such as a `memory` check that finds a broken audit chain. The answer is still printed.
- `99` crashed

### Option C — VS Code extension

The VS Code extension acts as a thin wrapper:

- It attempts to call the daemon first.
- If the daemon isn’t running, it falls back to local execution. A daemon that is reached but slow never triggers a local run.
- If the daemon was started for another repo, nothing runs. A read-only command offers "Run locally".
- If the daemon is too old to say which repo it works on, nothing runs and VS Code says to restart it. A read-only command offers "Run locally".
- Read-only plans are approved automatically, except `feneris`, which can add to the infraction log. Any other plan is shown first (command, repo, steps, risk, how to undo it), then needs a reason and, for Apply commands, the approver identity.
- `infraction review` lists the open infractions in the Auernyx panel; it can't record decisions from VS Code. `docker` and `skadi` are refused before asking: no Docker module is connected, and Skadi's worker requires an admin token that Auernyx doesn't send yet.

Commands:
- `Ask Auernyx`
- `Scan Repo (Auernyx)`
- `Prepare Feneris Port`

---

## Daemon HTTP API

Every request:
- `Host` must be an IP address, `localhost`, the name in `AUERNYX_HOST`, or one in `AUERNYX_ALLOWED_HOSTS`, else `403 forbidden_host`.
- `Origin`, when a browser sends one, must be the daemon's own page, else `403 forbidden_origin`.
- A `POST` must be `content-type: application/json`, else `415 json_required`.

### GET /health
Returns:
- `200` with `"ok": true` when all four levels are `WITHIN_TOLERANCE`, otherwise `503` with `"ok": false`
- `{ "ok": <bool>, "tree": { "root": "...", "trunk": "...", "branch": "...", "leaf": "..." } }`, each `WITHIN_TOLERANCE` or `OUT_OF_TOLERANCE`

Notes:
- A `503` with this body means the daemon is running but needs attention, not that it is missing.
- A damaged infraction log puts `branch` and `leaf` `OUT_OF_TOLERANCE`.
- Any open infraction does too. A refusal opens one for a wrong identity, a command that is not on the allowlist, a protected path or a broken audit record. To clear it: `auernyx infraction review --apply` lists what is open, then add `--id <ID> --decision <confirmed|closed|false_positive|waived>` and a `--reason`. This needs `mondayInfractionReview` in `config/allowlist.json`.
- `infraction review` is refused while the governance lock or Obsidian's Judgment is on. An open infraction never stops `governanceUnlock` or `provenanceReseal`, so do that first, then the review.
- Not covered: failed self-test checks and lost or damaged Kintsugi records in `governanceUnlock` or `provenanceReseal` are answered with `ok: false`, so they open no infraction. An empty or damaged allowlist opens none per command either; a Feneris scan reports it.

### GET /health/detail

Each registered module has a `state`: `on`, `off` (`"enabled": false` in `config/module-registry.json`: left off on purpose, not a problem) or `missing` (not on the allowlist: `branch` is out of tolerance).
Returns:
- The same status codes and levels, with the reasons for each level. With a damaged infraction log, the infraction counts are `null` (unknown) and `branch.infraction_log_problem` says what is wrong.

Headers:
- `x-auernyx-secret: <shared secret>` (always required: yours, or the one saved in `.auernyx/daemon.secret`)

Notes:
- Rate limiting may return `rate_limited`. Plain `/health` has no limit.

### GET /ledger
Purpose:
- Read-only inspection of the append-only hash-chained ledger (for future dev inspection).

Query params:
- `tail` (optional, default `50`, max `1000`) — how many entries to return from the end.

Headers:
- `x-auernyx-secret: <shared secret>` (always required: yours, or the one saved in `.auernyx/daemon.secret`)

Returns:
- `{ "ok": true, "count": <n>, "entries": [ ... ] }`

Notes:
- Values under keys that include `secret` (and common auth header keys) are returned as `[REDACTED]`.

### GET /config
Purpose:
- Read-only inspection of the daemon’s *effective* configuration (for future dev inspection).

Headers:
- `x-auernyx-secret: <shared secret>` (always required: yours, or the one saved in `.auernyx/daemon.secret`)

Returns:
- `{ "ok": true, "result": { "repoRoot": "...", "daemon": { ... }, "paths": { ... }, "allowlist": { ... } } }`

Notes:
- The shared secret value is never returned (only `secretEnabled`, always `true` since 2026-12-25).

### POST /run
Request body:
- `{ "intent": "<string>", "input": <optional>, "approval": <required> }`

Headers:
- `x-auernyx-secret: <shared secret>` (always required: yours, or the one saved in `.auernyx/daemon.secret`)

Response body (success):
- `{ "ok": true, "capability": "scanRepo", "result": { ... } }`

Response body (failure):
- `{ "ok": false, "error": "..." }`

Notes:
- Unroutable intents return an error.
- Blocked capabilities return an error (policy enforcement).
- Missing approval returns `approval_required`.
- Rate limiting may return `rate_limited`.
- Oversized requests may return `payload_too_large`.
- An unexpected failure on `/run`, `/plan` or `/step` returns `internal_error ref=<id>`. The full message is in the daemon's stderr and, when writes are enabled, in a `daemon.error` ledger entry with the same `errorId`.

---

## Governance Posture: Daemon-First with Degraded Local Fallback

Mk2 operates in **daemon-first** mode when the Auernyx core daemon is reachable. In this mode, the daemon is the preferred execution authority for capabilities.

If the daemon is not reachable, Mk2 may enter **degraded local fallback** mode from the VS Code client. In degraded mode:

- Execution still flows through the same router and allowlist policy.
- All actions must write to the ledger with explicit provenance tagging (e.g., `via: local` vs `via: daemon`).
- Degraded mode is not assumed equivalent to daemon authority; it exists for resilience during development and constrained operation.

Future hardening may introduce **capability tiers**:
- **Tier 0**: allowed in degraded fallback (read-only/status/reporting)
- **Tier 1+**: daemon-only (and optionally approval-gated)

If approval-gating is introduced, it must be enforced identically in both daemon and fallback paths. If parity cannot be guaranteed, degraded fallback will be restricted to Tier 0.

Note: Mk2 currently requires an approval for all capabilities. The clients supply it automatically for read-only commands.

---

## Policy / Allowlist

The allowlist lives at:
- `config/allowlist.json`

If a capability is not allowlisted, the router will refuse to run it.

`config/vscode-policy.json` holds a few more rules. Its `not_enforced` list names the settings no code reads: changing those changes nothing. The write gate and the receipts are built into the code, not set there.

---

## Human-in-the-Loop Approval

Mk2 enforces a strict rule:

- No capability executes without an approval, and no mutating capability (`readOnly: false`) executes unless a human explicitly approves it.

How this is enforced:

- The core router refuses to run mutating capabilities without an `approval` object.
- The daemon returns `approval_required` if approval is missing.
- The CLI and VS Code clients prompt the user for approval (and a required reason) and then re-run with the approval attached.
- Exception in both clients: a read-only command is not prompted for (VS Code still asks for `feneris`, which can add to the infraction log; the CLI does not). The client attaches an approval whose reason is `read-only auto-approved`, so the receipt shows nobody was asked.

Notes:

- This includes Tier 0 / read-only actions like `scanRepo`.
- Ledger writes are automatic evidence (they happen to record approvals and actions); approval gating is applied to capability side-effects.

Current tiers (policy metadata, `core/policy.ts` — ground truth as of 2026-11-27):

- Tier 0 (read-only): `scanRepo`, `searchDocPreview`, `memoryCheck`, `skjoldrFirewallStatus`, `skjoldrFirewallAdviseInboundRuleSets`, `analyzeDependency`, `mondaySystemStatus`, `mondayTier2Review`, `kennrDesignDiff`, `fenerisSecurityStatus`
- Tier 1 (mutating, approval required): `searchDocApply`, `baselinePre`, `proposeFixes`, `governanceSelfTest`, `mondayInfractionReview`, `mondayOnboarding`, `wyerdTraderTradingCycle`, `kennrDesignExtract`, `kennrDesignDnaSynthesize`, `skadiLeadScan`
- Tier 1 (read-only, `readOnly: true`): `fenerisPrep`, `baselinePost`
- Tier 2 (high-risk, approval required): `docker`, `rollbackKnownGood`, `governanceUnlock`, `provenanceReseal`, `approvalKeyAccept`, `skjoldrFirewallApplyProfile`, `skjoldrFirewallApplyRulesetFile`, `skjoldrFirewallExportBaseline`, `skjoldrFirewallRestoreBaseline`

Note: tier is a risk class, not read/write status, so `fenerisPrep` and `baselinePost` sit at tier 1 although they are read-only. The clients approve read-only commands automatically, with one exception: VS Code still asks for `fenerisPrep`, because it can add to the infraction log. The CLI does not ask.

### Signed approvals

A typed name proves nothing: the approver's name is in the config. With signed approvals on, these commands also need a signature made with the approver's private key:

- every Tier 2 write, except the previews of `provenanceReseal` and `approvalKeyAccept`
- `proposeFixes` with `apply`, except `enter-failed-closed`, which only tightens

The typed name, APPLY, the lock and Judgment all still count.

It is off until `/etc/auernyx/approvers` exists. Until then everything works as before; the daemon at its start, and the CLI on such a command, warn that it is off. Not tried yet with a real key in that folder.

- `/etc/auernyx/approvers` holds exactly one public key and the day it starts: `approver namespaces="auernyx-approval",valid-after="20261226" ssh-ed25519 AAAA...`. It counts for every Mk2 on the PC. It must be a plain file owned by root that nobody else can change, in a folder that is too. If it is there but isn't like that, can't be read, is empty, has a second key, no date, a date that is wrong or in the future, or a line in another form, every writing command is refused. No setting or environment variable moves it.
- Each install accepts the key once, with `signing accept-key --apply`, and again after every change. Until then, and whenever the key or its date differs from the accepted one, every writing command is refused.
- A key lasts 30 days, counted from its date. From day 25 every CLI command, the daemon's start and `mondaySystemStatus` say it must be changed. From day 30, local midnight, every writing command is refused (`REFUSE_SYSTEM_LOCKED`, `signing_key_expired`), Tier 1, `governanceUnlock` and an applied re-seal included. Still working: read-only commands, the previews of `proposeFixes` and `provenanceReseal`, `enter-failed-closed`, and `approvalKeyAccept`, the way out.
- Fail closed: if anything about the key is off, every writing command is refused the same way (`signing_key_problem`) until it is resolved. That means a key file that is missing, wrong or not accepted here, dates that don't match, damaged key records, or a PC clock more than 5 minutes behind an entry in the audit ledger. Mk2 doesn't guess which one is right. If the clock ran ahead earlier and is right now, accepting a new key is the way out.
- While locked, `/health` answers 503.
- Once a key was accepted, a missing key file doesn't turn signing off: every writing command is refused.
- An earlier key is revoked for good. For that, two of the key records, the Kintsugi ledger and the audit ledger must agree, or whichever of them still name any key.
- A signed approval that can't be written to the audit ledger is refused, and nothing runs.
- Every accepted key has a record in `.auernyx/provenance/signing/`, and both ledgers know its hash. An edited or deleted record means every writing command is refused. Put the files back, or accept the key again: that starts a new chain, names what was lost, and is flagged.
- The private key is `~/.config/auernyx/approver_key`. The CLI shows what is being signed, then `ssh-keygen` asks for the passphrase in the terminal. There is no flag for the passphrase. The CLI refuses a key without a passphrase, because that one signs without asking anybody. A security key's file needs one too. The daemon can't tell: a signature looks the same either way.
- What is signed: the repo, the command with its input (as the plan ID), the step, name, reason, flags, rollback points, time, and a one-time number. The number comes from the side that checks (`result.signing` in the `/plan` answer), works once, for 5 minutes, and not after a restart.
- Refused as `REFUSE_NO_AUTHORITY` with a receipt, nothing changed. A wrong signature also opens an infraction (`FENERIS.REFUSAL.WRONG_SIGNATURE`); a missing, used or old one does not.
- The receipt keeps the signature (`approvals.ndjson`) and the exact text it was made for (`signed-approval.<step>.txt`), so `ssh-keygen -Y verify` can check it again later.
- VS Code and the `/ui` page can't sign: use the CLI. Linux only; anywhere else it stays off.
- Restart a daemon that was started with an older version: it doesn't check signatures. With signing on, the CLI won't send these commands to one.

It does not stop someone who can edit the Mk2 files or run their own copy, or someone with the admin password. A bad program running as you can copy the key file and record the passphrase. It covers a command's input, not the contents of a file that input names.

---

## Ledger (Evidence Trail)

Mk2 writes an append-only ledger at:
- `logs/ledger.ndjson`

Each entry includes:
- `prevHash` and `hash` to create a simple integrity chain.

For inspection without opening files, the daemon exposes `GET /ledger`.

---

## Build Artifacts: What `npm run compile` Produces

The TypeScript build process (`npm run compile`) produces compiled JavaScript artifacts in the `dist/` directory.

### Artifact Types
- **`.js`** — Executable JavaScript (runtime code)
- **`.d.ts`** — TypeScript type declarations
- **`.js.map`** — Source maps for debugging

### Output Location
All compiled artifacts are emitted to:
- `dist/`

### Key Entry Points
- `dist/clients/vscode/extension.js` — VS Code extension
- `dist/clients/cli/auernyx.js` — CLI client  
- `dist/core/server.js` — Daemon server

**Note**: This describes the **build output** (compiled artifacts). For information about **runtime execution modes** (daemon vs local), see the "Governance Posture" section above.
