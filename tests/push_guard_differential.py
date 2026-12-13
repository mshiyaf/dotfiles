"""Check that the branch's Go reading keeps main's denials in every dialect."""

import argparse
import base64
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


REPO = Path(__file__).resolve().parents[1]
GO_DIR = Path("agents/.claude/hooks/push-guard-go")
DRIVER = "differential_test.go"
DIALECTS = ("zsh", "bash", "both")
BUN_TESTS = (
    "tests/push-guard.test.ts",
    "tests/pi-push-guard.test.ts",
    "tests/agent-workflow.test.ts",
)


def build(source, binary, env):
    subprocess.run(
        ["go", "test", "-c", "-trimpath", "-tags", "pushguard_testgit", "-o", binary, "."],
        cwd=source, env=env, check=True,
    )


def git(*args):
    return subprocess.check_output(["git", *args], cwd=REPO)


def commit(ref):
    return git("rev-parse", "--verify", f"{ref}^{{commit}}").decode("ascii").strip()


def require_clean_tree():
    if git("status", "--porcelain", "--untracked-files=normal"):
        raise ValueError("the differential check requires a clean worktree")


def extract_source(revision, destination):
    destination.mkdir()
    archive = git("archive", revision, "--", GO_DIR)
    subprocess.run(["tar", "-xf", "-", "-C", destination], input=archive, check=True)
    return destination / GO_DIR


def binary_hash(path):
    with path.open("rb") as binary:
        return hashlib.file_digest(binary, "sha256").hexdigest()


def collect_fixtures(scratch, env):
    empty_cwd = scratch / "empty"
    empty_cwd.mkdir()
    for source, command, cwd in (
        ("go", ["go", "test", "-count=1", "./..."], REPO / GO_DIR),
        ("bun", ["bun", "test", *BUN_TESTS], REPO),
    ):
        cases = scratch / (source + ".jsonl")
        cases.touch(mode=0o600)
        test_env = {
            **env,
            "PUSH_GUARD_DIFF_FIXTURES": str(cases),
            "PUSH_GUARD_DIFF_EMPTY_CWD": str(empty_cwd),
        }
        result = subprocess.run(command, cwd=cwd, env=test_env, capture_output=True)
        if result.returncode:
            # Test output contains only repository fixtures. The corpus is
            # loaded below and never handed to the test suites.
            sys.stderr.write(result.stdout.decode(errors="replace"))
            sys.stderr.write(result.stderr.decode(errors="replace"))
            raise ValueError(f"{source} fixture suite failed")
        unique = dict.fromkeys(json.dumps(json.loads(line), sort_keys=True) for line in cases.read_bytes().splitlines())
        yield source, [line.encode() for line in unique]


def corpus_cases(path):
    commands = dict.fromkeys(path.read_bytes().decode("utf-8").removesuffix("\0").split("\0"))
    if list(commands) == [""]:
        raise ValueError("empty command snapshot")
    for command in commands:
        # The snapshot has no workdirs. Do not look up disk Git aliases.
        payload = json.dumps({"tool_name": "Bash", "tool_input": {"command": command}}).encode()
        yield json.dumps({"payload": base64.b64encode(payload).decode("ascii")}).encode()


def run_batch(binary, data, total):
    result = subprocess.run(
        [binary, "-test.run=^TestPushGuardDifferential$"],
        input=data, env={"PUSH_GUARD_DIFF_BATCH": "1"}, capture_output=True, timeout=120,
    )
    # Keep child output out of reports even on failure, including panics.
    lines = result.stdout.splitlines()
    if (
        result.returncode or result.stderr or len(lines) != 2 or lines[1] != b"PASS"
        or len(lines[0]) != total or any(not ord("0") <= code <= ord("7") for code in lines[0])
    ):
        raise ValueError(f"invalid decisions from {binary.name}")
    return bytes(code - ord("0") for code in lines[0])


def compare(source, cases, base, branch):
    if not cases:
        raise ValueError(f"no {source} fixtures recorded")
    data = b"\n".join(cases) + b"\n"
    transitions = Counter(zip(run_batch(base, data, len(cases)), run_batch(branch, data, len(cases)), strict=True))
    summary = {}
    for i, dialect in enumerate(DIALECTS):
        bit = 1 << i
        summary[dialect] = {
            "main_denies_branch_allows": sum(n for (old, new), n in transitions.items() if old & bit and not new & bit),
            "main_allows_branch_denies": sum(n for (old, new), n in transitions.items() if new & bit and not old & bit),
        }
    print(json.dumps({"source": source, "cases": len(cases), "dialects": summary}), flush=True)
    return sum(counts["main_denies_branch_allows"] for counts in summary.values())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path, help="private NUL-separated UTF-8 Phase 0 snapshot")
    args = parser.parse_args()
    try:
        require_clean_tree()
        main_commit, branch_commit = commit("main"), commit("HEAD")
        if main_commit == branch_commit:
            raise ValueError("main and HEAD resolve to the same commit")
        with tempfile.TemporaryDirectory(prefix="push-guard-differential-") as directory:
            scratch = Path(directory)
            env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_CONFIG_")}
            env.update(CGO_ENABLED="0", GOFLAGS="-mod=vendor", GOPROXY="off", GOTOOLCHAIN="local", TMPDIR=directory)
            main_source = extract_source(main_commit, scratch / "main-source")
            branch_source = extract_source(branch_commit, scratch / "branch-source")
            # The same batch driver must exercise both committed guards.
            shutil.copyfile(branch_source / DRIVER, main_source / DRIVER)
            base, branch = scratch / "main-go", scratch / "branch-go"
            build(main_source, base, env)
            build(branch_source, branch, env)
            main_hash, branch_hash = binary_hash(base), binary_hash(branch)
            print(json.dumps({
                "main": {"commit": main_commit, "sha256": main_hash},
                "branch": {"commit": branch_commit, "sha256": branch_hash},
            }), flush=True)
            if main_hash == branch_hash:
                raise ValueError("main and branch Go binaries have identical SHA-256 hashes")
            regressions = sum(compare(source, cases, base, branch) for source, cases in collect_fixtures(scratch, env))
            regressions += compare("corpus", list(corpus_cases(args.snapshot)), base, branch)
            require_clean_tree()
            if commit("HEAD") != branch_commit:
                raise ValueError("HEAD changed during fixture collection")
    except (OSError, UnicodeError, subprocess.SubprocessError):
        parser.exit(1, "could not build, collect fixtures, read the snapshot, or compare decisions\n")
    except ValueError as error:
        parser.exit(1, f"{error}\n")
    return int(bool(regressions))


if __name__ == "__main__":
    sys.exit(main())
