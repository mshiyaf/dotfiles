"""Measure additional Go denials on a private Phase 0 command snapshot."""

import argparse
from collections import Counter
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


HOOKS = Path(__file__).resolve().parents[1] / "agents/.claude/hooks"
GO_DIR = HOOKS / "push-guard-go"
GO_RULE = re.compile(r"^push guard \(go reading, ([a-z][a-z0-9-]*)\): ")


def report_dir(path):
    """Open the report's directory (tests/push_guard_report.py) for a later write."""
    spec = importlib.util.spec_from_file_location("push_guard_report", Path(__file__).resolve().parent / "push_guard_report.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.ReportDir(path)


def load_python_guard():
    spec = importlib.util.spec_from_file_location("push_guard", HOOKS / "push-guard.py")
    guard = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(guard)
    return guard


def build_go_guard(binary):
    subprocess.run(
        ["go", "build", "-trimpath", "-tags", "pushguard_goonly", "-o", str(binary), "."],
        cwd=GO_DIR,
        env={**os.environ, "CGO_ENABLED": "0", "GOFLAGS": "-mod=vendor", "GOPROXY": "off", "GOTOOLCHAIN": "local"},
        check=True,
    )


def go_rule(binary, dialect, command):
    # Omit cwd to keep local Git aliases out of a snapshot without workdirs.
    payload = {"tool_name": "Bash", "tool_input": {"command": command}}
    run = subprocess.run(
        [str(binary), "deny", "--go-only", "--dialect", dialect],
        input=json.dumps(payload).encode(),
        capture_output=True,
        env={"LC_ALL": "C"},
        timeout=5,
        check=True,
    )
    if run.stderr:
        raise ValueError("Go reading wrote to stderr")
    if not run.stdout:
        return None
    decision = json.loads(run.stdout)["hookSpecificOutput"]
    if decision["hookEventName"] != "PreToolUse" or decision["permissionDecision"] != "deny":
        raise ValueError("invalid Go verdict")
    reason = decision["permissionDecisionReason"]
    if match := GO_RULE.match(reason):
        return match[1]
    if reason.startswith("push guard: ") and not reason.startswith("push guard: could not check"):
        # The binary prints the push rule using the same message as Python.
        return "push"
    raise ValueError("Go reading could not return a rule")


def replay(snapshot, binary, dialect):
    commands = snapshot.read_bytes().decode("utf-8").removesuffix("\0").split("\0")
    if commands == [""]:
        raise ValueError("empty command snapshot")
    guard = load_python_guard()
    counts = Counter()
    denials = []
    seen = set()
    for row, command in enumerate(commands, 1):
        if command in seen:
            continue
        seen.add(command)
        try:
            denied = guard.is_push(command)
        except Exception:
            counts["python_error"] += 1
            continue
        if denied:
            counts["python_push"] += 1
            continue
        counts["python_allows"] += 1
        try:
            rule = go_rule(binary, dialect, command)
        except (KeyError, TypeError, ValueError, subprocess.SubprocessError):
            raise ValueError(f"Go reading failed on snapshot row {row}") from None
        if rule is not None:
            denials.append({"row": row, "rule": rule})
    summary = {
        "commands": len(seen),
        "python_allows": counts["python_allows"],
        "python_push": counts["python_push"],
        "python_errors": counts["python_error"],
        "go_additional_denials": len(denials),
        "additional_denial_rate": len(denials) / counts["python_allows"] if counts["python_allows"] else None,
        "by_rule": dict(Counter(denial["rule"] for denial in denials)),
    }
    return summary, denials


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path, help="NUL-separated UTF-8 commands, as saved by Phase 0")
    parser.add_argument("report", type=Path, help="new JSON report in a private scratch directory")
    parser.add_argument("--dialect", choices=("zsh", "bash", "both"), default="zsh")
    args = parser.parse_args()
    sys.dont_write_bytecode = True
    try:
        destination = report_dir(args.report)
    except ValueError as error:
        parser.error(str(error))
    try:
        with destination:
            with tempfile.TemporaryDirectory(prefix="push-guard-replay-") as scratch:
                binary = Path(scratch) / "push-guard"
                build_go_guard(binary)
                summary, denials = replay(args.snapshot, binary, args.dialect)
            # Publishes the completed report without overwriting a concurrent run.
            destination.publish(json.dumps({"summary": summary, "denials": denials}, indent=2) + "\n")
    except (OSError, UnicodeError, subprocess.SubprocessError):
        parser.exit(1, "could not build the guard, read the snapshot, or write the report\n")
    except ValueError as error:
        parser.exit(1, f"{error}\n")
    print(json.dumps(summary, sort_keys=True))


if __name__ == "__main__":
    main()
