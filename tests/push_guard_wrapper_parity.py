"""Check what `push-guard.sh deny --dialect zsh` (no --client) stops denying.

The differential check compares the Go reading in process. This runs main's and
the branch's whole wrapper, each with its own push-guard.py and freshly built
binary, over the same Go and Bun fixtures and the private corpus.

Since Phase 6 the branch decides with its Go binary alone, where main may still
run push-guard.py too. The check fails when

- the branch's wrapper and its binary decide differently, or
- a denial of main that the branch drops did not come from push-guard.py: main's
  reason names a rule of the Go reading, other than a rule in RELAXED.

What it cannot tell is whether a dropped denial was a push: --losses FILE writes
those commands (private, mode 0600), for tests/push_guard_oracle.py. Only counts
are printed: dropped denials by the kind of main's reason, and new ones.

Usage: python3 tests/push_guard_wrapper_parity.py [--losses FILE] SNAPSHOT
"""

import argparse
import base64
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
import push_guard_differential as differential  # noqa: E402

HOOKS = Path("agents/.claude/hooks")
GO_RULE = re.compile(r"push guard \(go reading, ([a-z-]+)\)")
# Go rules that Phase 6 relaxed on purpose: git -C $VAR in the agent's zsh, and
# brace expansions of up to 4096 words.
RELAXED = {"git-option-fields", "word-limit"}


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


def kind(output):
    """What denied, from the reason: a Go rule, or a push or error finding."""
    reason = json.loads(output)["hookSpecificOutput"]["permissionDecisionReason"]
    if match := GO_RULE.match(reason):
        return match[1]
    if match := re.search(r"could not check this command \((\w+)", reason):
        return "error " + match[1]
    return "push"


def run(wrapper, case, scratch, cwd):
    env = dict(case.get("env") or {})
    # The shadow log of main's hook must never reach the real home.
    if not env.get("HOME", "").startswith(str(scratch)):
        env["HOME"] = str(scratch / "home")
    env.setdefault("PATH", "/usr/bin:/bin")
    shell = ["/usr/bin/bash"] if wrapper.suffix == ".sh" else []
    result = subprocess.run(
        [*shell, wrapper, "deny", "--dialect", "zsh"],
        input=base64.b64decode(case["payload"]), env=env, cwd=cwd, capture_output=True, timeout=60,
    )
    if result.returncode or (result.stdout and b'"deny"' not in result.stdout):
        raise ValueError("a wrapper failed or printed something that is not a denial")
    return result.stdout


def compare(source, cases, wrappers, scratch, cwd):
    """Return (failures, commands whose denial the branch drops)."""
    if not cases:
        raise ValueError(f"no {source} fixtures recorded")
    cases = [json.loads(line) for line in cases]
    # The branch's binary on its own, beside both wrappers.
    programs = [*wrappers, wrappers[1].parent / "push-guard-go/bin/push-guard"]

    def decide(case):
        return [run(program, case, scratch, cwd) for program in programs]

    with ThreadPoolExecutor(max_workers=os.cpu_count()) as pool:
        results = list(pool.map(decide, cases))
    # A time budget can run out under load: run those and any difference again alone.
    retried = 0
    for i, (old, new, binary) in enumerate(results):
        if old != new or new != binary or b"timed out" in old:
            results[i] = decide(cases[i])
            retried += 1
    dropped = [i for i, (old, new, _) in enumerate(results) if old and not new]
    kinds = Counter(kind(results[i][0]) for i in dropped)
    # main prints a push finding with one text for both guards, so push alone does
    # not name one; the differential check compares the Go readings themselves.
    unexplained = sum(n for name, n in kinds.items() if name != "push" and not name.startswith("error ") and name not in RELAXED)
    unlike = sum(new != binary for _, new, binary in results)
    print(json.dumps({
        "source": source,
        "cases": len(cases),
        "main_denies": sum(bool(old) for old, _, _ in results),
        "main_denies_branch_allows": len(dropped),
        "dropped_by_kind": dict(kinds.most_common()),
        "main_allows_branch_denies": sum(bool(new) and not old for old, new, _ in results),
        "wrapper_differs_from_binary": unlike,
        "retried": retried,
    }), flush=True)
    losses = []
    for i in dropped:
        tool_input = json.loads(base64.b64decode(cases[i]["payload"])).get("tool_input")
        command = tool_input.get("command") if isinstance(tool_input, dict) else tool_input
        losses.append({"source": source, "kind": kind(results[i][0]), "command": command})
    return unexplained + unlike, losses


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path, help="private NUL-separated UTF-8 Phase 0 snapshot")
    parser.add_argument("--losses", type=Path, help="new private file for the commands whose denial the branch drops")
    args = parser.parse_args()
    losses = []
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
            sources = list(differential.collect_fixtures(scratch, env, fixture_cwd, fixture_env))
            sources.append(("corpus", list(differential.corpus_cases(args.snapshot, fixture_cwd, fixture_env))))
            failures = 0
            for source, cases in sources:
                failed, dropped = compare(source, cases, wrappers, scratch, fixture_cwd)
                failures += failed
                losses += dropped
            differential.require_clean_tree()
    except (OSError, UnicodeError, subprocess.SubprocessError):
        parser.exit(1, "could not build, collect fixtures, read the snapshot, or run a wrapper\n")
    except ValueError as error:
        parser.exit(1, f"{error}\n")
    if args.losses:
        with open(os.open(args.losses, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as out:
            json.dump(losses, out)
    return int(bool(failures))


if __name__ == "__main__":
    sys.exit(main())
