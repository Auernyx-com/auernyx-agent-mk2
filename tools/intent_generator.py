#!/usr/bin/env python3
"""
Generate a governance intent file for a Dependabot (or automated) commit.

Usage:
    python3 tools/intent_generator.py --commit <sha> --actor-id <str>

Writes:
    governance/alteration-program/intent/<intentId>.json
"""

import argparse
import hashlib
import json
import re
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
INTENT_DIR = REPO_ROOT / "governance" / "alteration-program" / "intent"

# These tools only list the changed files. Nobody looked at what changed, so the
# record says that instead of guessing a risk.
NOT_REVIEWED = "not_reviewed"
NOT_REVIEWED_NOTE = "Not reviewed: this tool only listed the changed files."

# Path classification for the layer
GOVERNANCE_PATHS  = ["governance/", ".github/workflows/"]
CORE_PATHS        = ["core/", "src/core/"]
DEPENDENCY_FILES  = ["package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml",
                     "requirements.txt", "Cargo.toml", "Cargo.lock", "go.mod", "go.sum"]


def run(cmd: list[str]) -> str:
    r = subprocess.run(cmd, cwd=str(REPO_ROOT), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if r.returncode != 0:
        raise SystemExit(f"Command failed: {' '.join(cmd)}\n{r.stderr.strip()}")
    return r.stdout


def get_changed_files(commit_sha: str) -> list[str]:
    # -z: without it, git puts quotes around names with special characters.
    diff = run(["git", "diff-tree", "--no-commit-id", "-r", "-z", "--name-only", commit_sha])
    return [f for f in diff.split("\0") if f]


def classify(files: list[str]) -> tuple[str, bool]:
    """Returns (changeClass, governanceImpact), from the paths alone.

    No files (git lists none for a merge commit) means unknown, which counts as governance.
    """
    governance_touched = not files or any(f.startswith(p) for p in GOVERNANCE_PATHS for f in files)
    core_touched = any(f.startswith(p) for p in CORE_PATHS for f in files)
    change_class = "trunk" if governance_touched else "branch" if core_touched else "leaf"
    return change_class, governance_touched


def build_title(files: list[str], actor_id: str) -> str:
    names = [Path(f).name for f in files]
    if all(n in DEPENDENCY_FILES for n in names):
        suffix = " and others" if len(names) > 2 else ""
        return f"Automated dependency update: {', '.join(names[:2])}{suffix}"
    return f"Automated update by {actor_id} ({len(files)} file(s) changed)"


def build_scope(files: list[str]) -> dict:
    scope_in = list(dict.fromkeys(
        str(Path(f).parent) if Path(f).parent != Path(".") else f
        for f in files
    ))
    if len(scope_in) > 8:
        scope_in = scope_in[:8] + [f"(+{len(scope_in) - 8} more)"]
    # "out" would be a claim about what the commit does not touch.
    return {"in": scope_in, "out": []}


def make_intent_id() -> str:
    ts_ms = int(time.time() * 1000)
    rand_hex = hashlib.md5(f"{ts_ms}".encode()).hexdigest()[:8]
    return f"{ts_ms}-{rand_hex}"


def generate(commit_sha: str, actor_id: str) -> Path:
    INTENT_DIR.mkdir(parents=True, exist_ok=True)

    files = get_changed_files(commit_sha)
    if not files:
        raise SystemExit(f"No changed files found for commit {commit_sha}")

    change_class, governance_impact = classify(files)
    intent_id = make_intent_id()
    now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

    intent = {
        "intentId":        intent_id,
        "title":           build_title(files, actor_id),
        "system":          "dependency-management",
        "changeClass":     change_class,
        "scope":           build_scope(files),
        "riskClass":       NOT_REVIEWED,
        "governanceImpact": governance_impact,
        "actorId":         actor_id,
        "createdAt":       now,
        "status":          "draft",
        "verification": {
            "plan": (
                f"{NOT_REVIEWED_NOTE} Commit {commit_sha[:12]}. "
                f"Changed files: {', '.join(files[:5])}"
                + (f" (+{len(files)-5} more)" if len(files) > 5 else "") +
                "."
            ),
            "requiredChecks": ["mk2-alteration-gate", "typescript-compile"],
        },
        "evidence": {
            "required":   governance_impact,
            "receiptRefs": [],
            "notes": (
                f"{NOT_REVIEWED_NOTE}\n"
                f"Auto-generated intent for {actor_id} commit {commit_sha}.\n"
                f"Changed files ({len(files)}): {', '.join(files)}.\n"
                f"Governance paths touched: {governance_impact}."
            ),
        },
        "amendments": [],
    }

    out_path = INTENT_DIR / f"{intent_id}.json"
    out_path.write_text(json.dumps(intent, indent=2) + "\n", encoding="utf-8")
    print(f"Intent written: {out_path}")
    return out_path


def main():
    parser = argparse.ArgumentParser(description="Generate a governance intent file for an automated commit.")
    parser.add_argument("--commit",   required=True, help="Git commit SHA to inspect")
    parser.add_argument("--actor-id", required=True, help="Actor identifier for the intent record")
    args = parser.parse_args()

    commit_sha = args.commit.strip()
    if not re.match(r"^[0-9a-f]{7,40}$", commit_sha):
        raise SystemExit(f"Invalid commit SHA: {commit_sha!r}")

    generate(commit_sha, args.actor_id)


if __name__ == "__main__":
    main()
