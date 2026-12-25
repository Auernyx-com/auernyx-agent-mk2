# Smoke Topdown

This is the **“is it actually broken or am I tired”** regression guard.

## What it does (in order)

The script [tools/smoke-topdown.ps1](../tools/smoke-topdown.ps1) runs these steps:

0. Stop with a failure if the repo is governance-locked. The lock is never removed: run `governanceUnlock` first
1. Kill stale daemon + its locks
2. Start daemon **read-only**
3. Verify HTTP negotiation (HTML by default, JSON when requested)
4. Run CLI **read-only** checks
5. Run **controlled** operations locally (forces `--no-daemon` + requires `--apply`). It asks you to type the approver identity for `baseline pre --apply`; press Enter to skip that step
6. Assert `.auernyx/provenance/genesis.json` exists
7. Stop the daemon it started, and exit non-zero on any failure

## When to run it

- After any routing/governance change
- When a controlled operation “looks broken” but might just be routed to a read-only daemon
- Before/after a baseline cycle if you want quick confidence

## How to run

From repo root:

- Run the launcher menu and pick **Smoke Topdown**, or
- Run directly:
  - `powershell -NoProfile -ExecutionPolicy Bypass -File tools/smoke-topdown.ps1`

A log is written to `logs/smoke-topdown.log` (and `logs/` is gitignored).

## Expected output

- On success, the last line is:
  - `[SMOKE] PASS`

- If you skipped the apply step and the rest passed, the last line is:
  - `[SMOKE] PASS, 1 step SKIPPED (see <path-to-log>)`
  - `baseline pre --apply` was NOT tested. Its log line starts with `[SKIP]`.

- On failure, the last line is:
  - `[SMOKE] FAIL (see <path-to-log>)`

Exit codes:
- `0` = PASS, including PASS with a skipped step
- `2` = FAIL

## Common failures and what they mean

- **Read-only daemon routing**: controlled ops are expected to be refused by a read-only daemon. Smoke topdown forces controlled ops to run locally via `--no-daemon`.
- **Missing genesis**: if `.auernyx/provenance/genesis.json` is missing, controlled operations may be refused by provenance enforcement. Fix by enabling a write-capable local run that creates genesis.
- **`[WARN] Daemon is running but reports a problem in this repo (503)`**: not a failure by itself. `/health` answers 503 for a governance lock, Obsidian's Judgment, an open infraction or a damaged infraction log. `/health/detail` says which.
- **`[FAIL] Run baseline pre with apply :: exit 3`**: the CLI refused the step. The usual cause is a typed identity that doesn't match `governance.approverIdentity` in `config/auernyx.config.json`. The script never reads the name from there, because typing it is the approval.
- **`[FAIL] Run baseline pre with apply :: refused, this repo was governance-locked`**: a governance lock was active when the run started. Step 1 removed the lock file, so the next run won't show it. Find out why it was locked first.
- **`[FAIL] Run baseline pre with apply :: exit 0, but baselinePre did not run`**: the typed text sent the CLI to a different capability. Type the approver identity exactly.
- **`[FAIL] Ask for approver identity`**: PowerShell had no way to ask (for example `-NonInteractive`). Run it where you can type.
- **Daemon doesn’t come ready**: port collision, stale process, or firewall. The first step attempts to kill stale listeners; if this repeats, inspect the log.

