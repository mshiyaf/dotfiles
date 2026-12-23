"""Check that `push-guard.sh deny --dialect zsh` (no --client) decides as main's.

The differential check compares the Go reading in process. This runs main's and
the branch's whole wrapper, each with its own push-guard.py and freshly built
binary, over the same Go and Bun fixtures and the private corpus. Any decision
or output difference, either way, fails. Only counts are printed.

Usage: python3 tests/push_guard_wrapper_parity.py SNAPSHOT
"""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
import push_guard_differential as differential  # noqa: E402

HOOKS = Path("agents/.claude/hooks")


def install(revision, destination, env):
    destination.mkdir()
    archive = differential.git("archive", revision, "--", HOOKS)
    subprocess.run(["tar", "-xf", "-", "-C", destination], input=archive, check=True)
    hooks = destination / HOOKS
    subprocess.run(
        ["go", "build", "-trimpath", "-tags", "pushguard_testgit", "-o", "bin/push-guard", "."],
        cwd=hooks / "push-guard-go", env=env, check=True,
    )
    return hooks / "push-guard.sh"


def run(wrapper, case, scratch, cwd):
    env = dict(case.get("env") or {})
    # The shadow log must never reach the real home.
    if not env.get("HOME", "").startswith(str(scratch)):
        env["HOME"] = str(scratch / "home")
    env.setdefault("PATH", "/usr/bin:/bin")
    result = subprocess.run(
        ["/usr/bin/bash", wrapper, "deny", "--dialect", "zsh"],
        input=base64.b64decode(case["payload"]), env=env, cwd=cwd, capture_output=True, timeout=60,
    )
    if result.returncode or (result.stdout and b'"deny"' not in result.stdout):
        raise ValueError("a wrapper failed or printed something that is not a denial")
    return result.stdout


def compare(source, cases, wrappers, scratch, cwd):
    if not cases:
        raise ValueError(f"no {source} fixtures recorded")
    cases = [json.loads(line) for line in cases]

    def both(case):
        return [run(wrapper, case, scratch, cwd) for wrapper in wrappers]

    with ThreadPoolExecutor(max_workers=os.cpu_count()) as pool:
        results = list(pool.map(both, cases))
    # A time budget can run out under load: run those and any difference again alone.
    retried = 0
    for i, (old, new) in enumerate(results):
        if old != new or b"timed out" in old:
            results[i] = both(cases[i])
            retried += 1
    summary = {
        "source": source,
        "cases": len(cases),
        "main_denies": sum(bool(old) for old, _ in results),
        "main_denies_branch_allows": sum(bool(old) and not new for old, new in results),
        "main_allows_branch_denies": sum(bool(new) and not old for old, new in results),
        "output_differs": sum(old != new for old, new in results),
        "retried": retried,
    }
    print(json.dumps(summary), flush=True)
    return summary["output_differs"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path, help="private NUL-separated UTF-8 Phase 0 snapshot")
    args = parser.parse_args()
    try:
        differential.require_clean_tree()
        main_commit, branch_commit = differential.commit("main"), differential.commit("HEAD")
        print(json.dumps({"main": main_commit, "branch": branch_commit}), flush=True)
        with tempfile.TemporaryDirectory(prefix="push-guard-parity-") as directory:
            scratch = Path(directory)
            env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_CONFIG_")}
            env.update(CGO_ENABLED="0", GOFLAGS="-mod=vendor", GOPROXY="off", GOTOOLCHAIN="local", TMPDIR=directory)
            wrappers = [
                install(main_commit, scratch / "main", env),
                install(branch_commit, scratch / "branch", env),
            ]
            (scratch / "home").mkdir()
            fixture_cwd, fixture_env = differential.make_alias_fixture(scratch)
            differences = sum(
                compare(source, cases, wrappers, scratch, fixture_cwd)
                for source, cases in differential.collect_fixtures(scratch, env, fixture_cwd, fixture_env)
            )
            corpus = list(differential.corpus_cases(args.snapshot, fixture_cwd, fixture_env))
            differences += compare("corpus", corpus, wrappers, scratch, fixture_cwd)
            differential.require_clean_tree()
    except (OSError, UnicodeError, subprocess.SubprocessError):
        parser.exit(1, "could not build, collect fixtures, read the snapshot, or run a wrapper\n")
    except ValueError as error:
        parser.exit(1, f"{error}\n")
    return int(bool(differences))


if __name__ == "__main__":
    sys.exit(main())
