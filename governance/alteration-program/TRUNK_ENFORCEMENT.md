# Trunk Enforcement (Merge-Blocking Rules)

CI is the authority. Local tooling may assist, but does not replace enforcement.

This file describes what CI actually enforces today. The gate logic lives in
`tools/ci_gate.py`, run by the `gate` job in `.github/workflows/mk2-alteration-gate.yml`.
If this file and the code disagree, the code wins. Fix this file.

## Required status checks on `main`
Branch protection blocks a merge unless all of these pass, and it applies to
admins too:
- `gate` (alteration gate, below)
- `test` (`ci-tests.yml`: `npm ci`, typecheck, test suite)
- `kotlin-proof` (`ci-tests.yml`: Kotlin proof battery + TS/Kotlin parity)
- `Analyze (javascript-typescript)` and `Analyze (python)` (CodeQL)
- `changelog` (`changelog-required.yml`): the PR must change `CHANGELOG.md`.
  Two ways past it, both visible on the PR: the `no-changelog` label (for a
  PR that truly needs no entry), or a Dependabot author (authorized by the
  `dependabot-approval` job). If the PR's file list can't be read, it fails.

The "avars" ruleset also requires `gate`, linear history, and a pull request.
Nobody can bypass it.

The "Owner approval" ruleset requires an approval by the code owner
(`.github/CODEOWNERS`) on every PR to main, and drops that approval when the PR
changes. GitHub enforces it itself, outside any file a PR can change. The owner
can't approve their own PR, so an organization admin may bypass this one rule
when merging a PR (the bypass box on the PR, or `gh pr merge --admin`). The
status checks above still apply then.

## What the gate checks (every PR)
First: the PR is aimed at `main`, and main still has the owner-approval rule
above (the rule itself, not its bypass list, which the gate can't read). The PR
must also leave `.github/CODEOWNERS` with an allowlisted owner for every file. If
any of these is not so, the gate fails. It never skips, and it runs again
when a PR's target changes. GitHub ties the result to the commit, so a review on a
side-branch PR from the same commit can turn the main PR's gate red: re-run that
gate.

1. No illegal nested path `updates/updates`.
2. `updates/incoming/` holds no committed payload files (only `.gitkeep`).
3. Trace files are append-only: the base version must be an exact prefix of the
   new version. Trace files:
   - `governance/alteration-program/logs/update_apply.ndjson`
   - `governance/alteration-program/logs/bastion_secondary.ndjson`
   - `governance/alteration-program/logs/ui_actions.ndjson`

   A trace file with no base version (first introduction) is treated as new and
   must be append-only from then on.
4. The PR changes or adds at least one authorization record:
   `governance/alteration-program/authorization/records/*.json`
5. Every changed record must:
   - have `authorizedBy`, `authorizedAt`, `reason`
   - have `authorizedBy` be a valid GitHub login listed in
     `governance/alteration-program/authorization/allowlist.json`
   - have `authorizedAt` be an ISO date (`YYYY-MM-DD`), not in the future
   - have a non-empty `reason`
   - have been introduced by the exact commit the `auto-authorize` job vouches
     for (`MK2_RECORD_COMMIT_SHA`). A hand-written record fails, even with
     valid-looking fields.

A PR with zero changed files passes as a no-op.

The gate judges the PR's exact commit, never a branch looked up by name. It
uses main's copy of `ci_gate.py`, the allowlist and the review rules, so a
change to any of those takes effect only after it is merged. A PR from a fork
can't pass: `auto-authorize` doesn't run for it. To take that work, put it on
a branch in this repo.

## How a PR gets authorized
Normal path: open the PR with **`tools/open-pr.sh "<title>" [body-file]`**
from your feature branch. It writes the authorization record
(`records/<date>-branch-<branch>.json`), commits it as you, pushes, and opens
the PR. Because the record arrives in your own push, `auto-authorize` finds it
and pushes nothing, your commit stays the PR head, and every required check
runs on the first try. The script refuses if your GitHub login is not on the
allowlist.

The record only counts when `auto-authorize`, on that run, checks live that
either:
- the PR author is on the allowlist, and GitHub's own push log shows that nobody
  outside it ever pushed to that branch name, with no gap in the log (the gate's
  own record commit is fine). If the PR's target was changed, or the PR
  was reopened or taken out of draft, an allowlisted login must have done that last. Or
- an allowlisted login has **approved** the PR's current commit.

Only a login's latest review counts. A new push or a change of the PR's target
cancels the approval: approve again. While an allowlisted login's latest review requests changes, the PR is
not authorized. Being assigned or requested as a reviewer does not count, and
neither does pushing to or reopening someone else's PR. Once
someone else has pushed to a branch, nothing turns it back into the author's
own. To take the work over: check it, start a **new branch** with a name nobody
else has pushed to (`git switch -c <new-name>`), and run `tools/open-pr.sh`. The
same goes for a branch a bot pushes, such as `ci/registry-update`. A record written
by anyone else still fails the gate (forged-record check above).

## Dependabot PRs: authorized by approval, recorded after merge
Nothing but Dependabot may push to a Dependabot branch. Any other push
(record commit, empty commit) leaves the head with no checks **and** makes
Dependabot stop managing the PR, so it never rebases it or closes it when a
newer version supersedes it, and duplicates pile up.

1. **Authorization = Justin's approval.** The `dependabot-approval` job
   (read-only, uses main's rules) passes the gate only when an allowlisted
   login's latest review is APPROVED (a later "request changes" cancels it),
   every commit is Dependabot's own GitHub-verified commit, and only
   `package.json` / `package-lock.json` change. Approving re-runs the gate.
   Until then `gate` fails with "waiting for approval". The gate keeps the
   approval through an `@dependabot rebase`, but the "Owner approval" ruleset
   usually drops it, so expect to approve again after a rebase.
2. **Record at approval:** the job writes the full record (approver, review
   ID, commit, change) to its job summary.
3. **Record in the repo after merge:** every non-Dependabot PR fails the gate
   while a Dependabot merge on main (since 2026-11-27) has no
   `records/<date>-dependabot-pr-<N>.json`. `tools/open-pr.sh` files them
   (via `tools/backfill-dependabot-records.js`) in the same commit as the
   PR's own record. `auto-authorize` re-checks every fact in them against
   GitHub (merged, Dependabot-only, approved by an allowlisted login before
   the merge, same merge commit) before the gate trusts them.

If a Dependabot PR picked up foreign commits, comment `@dependabot recreate`
to rebuild it clean. `dependabot-gate.yml` (intent files, unenforced since
2026-02-20) was removed 2026-11-27.

## Fallback: PR opened without the script
If the PR has no record (opened by hand),
`auto-authorize` writes it and pushes it with `GITHUB_TOKEN`, tagged
`[skip ci]`. GitHub never starts check runs for that push, so the new head
gets no `test` / `kotlin-proof` runs that count toward the PR. Closing and
reopening the PR does **not** fix it (the skip marker suppresses those runs
too).

**Workaround:** push one more commit on top whose message does not contain
the skip-ci marker anywhere (an empty commit is fine). That starts a normal
`pull_request` run and the required checks report. If the PR was authorized by
an approval, that push cancels it: approve once more.

Repo policy is no secrets stored on GitHub, so the optional push-token path
in the workflow is intentionally not configured.

## Fail-closed
Merge is blocked if any requirement fails.

## No longer enforced
Older versions of this file required exactly one intent file
(`governance/alteration-program/intent/*.json`) per PR, plus
`governanceImpact` / `evidence.required` / `receiptRefs` rules. `ci_gate.py`
no longer checks any of these. The authorization record above replaced the
intent file on 2026-02-20 (#60, #61); the forged-record check was added
2026-09-07 (#179). `dependabot-gate.yml`, which kept generating unenforced
intent files for Dependabot PRs, was removed 2026-11-27 (#209).
