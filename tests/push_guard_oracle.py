"""Execution oracle for the push guard: does a command really reach a git push?

Opt-in, not part of `bun test`. Each command runs in bash, `bash -O extglob`,
zsh and `zsh -o extendedglob`, each in its own bwrap sandbox: no network (all
namespaces unshared), a tmpfs home, /tmp and working directory, the working
directory holding empty files named `push` and `git`, and a fake ELF git
(tests/push_guard_oracle/fakegit.go) in place of every git and git-push on the
path, /usr/bin/git and the git-core directory included, and as sudo, doas and
su, which run their command as the same user (su in both bash and zsh unless
-s names its shell, since the user's shell is unknown). The fake git records its
argv and reports a hit when it would have published. Nothing can push: there
is no network and no real git on the path.

    python3 -I tests/push_guard_oracle.py --self-test
    python3 -I tests/push_guard_oracle.py COMMANDS.bin REPORT.json

COMMANDS.bin holds NUL-separated UTF-8 commands. The report lists each hit by
its one-based row and the variants that pushed; standard output has counts only.
Each shell reads only the oracle's own startup file (BASH_ENV for bash with
--noprofile --norc, the global zshenv for zsh with -f and an empty ZDOTDIR);
no host rc file is visible in the sandbox. A variant is checked only on
evidence from the target shell itself: its startup writes a start marker with
its pid and, as its last action, sets an EXIT trap (and zsh's zshexit hook)
that writes an end marker once the command has finished, and its exit status
is recorded. zsh runs no exit hook for text it cannot parse, and runs none of
it: there a start marker, a status and `zsh -n` rejecting the text also count. Anything else (a startup
that exits early, `exec`, a replaced EXIT trap, a timeout) is listed as
unchecked, and any unchecked row makes the run exit non-zero.
"""

import argparse
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent
FAKE_SOURCE = HERE / "push_guard_oracle" / "fakegit.go"
# Seconds per shell variant. A fake git call returns at once, so a command that
# runs this long is waiting (watch, a pipe). Its pushing calls so far still
# count as a hit, but without one the run is unchecked: it never finished.
TIMEOUT = 3

VARIANTS = {
    "bash": ["/usr/bin/bash", "--noprofile", "--norc", "-c"],
    "bash-extglob": ["/usr/bin/bash", "--noprofile", "--norc", "-O", "extglob", "-c"],
    "zsh": ["/usr/bin/zsh", "-f", "-c"],
    "zsh-extendedglob": ["/usr/bin/zsh", "-f", "-o", "extendedglob", "-c"],
}

# Each sandbox starts from here: it creates the two files, runs the target
# shell as a child and records its exit status. The target shell writes the
# markers itself, from its startup file, so a sandbox or a shell that never
# started (bwrap denied namespaces, a missing loader or library), or one that
# stopped before the command ran to its end, leaves no end marker. Without the
# evidence a run proves nothing and is unchecked, never "no hit".
MARKER = "started"
END = "ended"
STATUS = "status"
STARTUP = "/oracle/startup"
ZDOTDIR = "/oracle/zdotdir"
# Read by bash through BASH_ENV and by zsh as its global zshenv, even with -f.
# The first shell to start records its pid; a shell this command starts reads
# the zshenv too but cannot pass for it. Unsetting BASH_ENV and ENV keeps them
# from the command. The exit hooks come last, so a startup that stops early
# never sets them, and they run only after the command (also on exit). zsh
# skips the EXIT trap when a fatal error (a bad pattern) ends it; its zshexit
# hook still runs.
STARTUP_SCRIPT = (
    f"[ -e /oracle/log/{MARKER} ] || echo $$ >| /oracle/log/{MARKER}\n"
    "unset BASH_ENV ENV\n"
    f"trap 'echo $$ >| /oracle/log/{END}.$$' EXIT\n"
    f"[ -z \"$ZSH_VERSION\" ] || zshexit() {{ echo $$ >| /oracle/log/{END}.$$; }}\n"
)
# Host files a bash or zsh can read at startup or exit. The sandbox shows none
# of them: each is covered by an empty file or directory.
HOST_RC_FILES = (
    "/etc/zshenv", "/etc/zprofile", "/etc/zshrc", "/etc/zlogin", "/etc/zlogout",
    "/etc/bash.bashrc", "/etc/bash.bash_logout", "/etc/profile", "/etc/environment", "/etc/inputrc",
    "/etc/bashrc", "/etc/bash_logout",
)
HOST_RC_DIRS = ("/etc/profile.d", "/etc/bash_completion.d")
PREPARE = (
    f': > push && : > git || exit 1; BASH_ENV={STARTUP} "$@"; '
    f'printf "%s\\n" "$?" > /oracle/log/{STATUS}'
)


def zshenv_path(zsh="/usr/bin/zsh"):
    """The global zshenv the zsh binary reads (set when zsh is built)."""
    data = Path(zsh).read_bytes()
    for candidate in ("/etc/zsh/zshenv", "/etc/zshenv"):
        if candidate.encode() + b"\0" in data:
            return Path(candidate)
    raise RuntimeError("cannot find the global zshenv path in the zsh binary")


class Oracle:
    """A built fake git and the sandbox around it. Use as a context manager."""

    def __init__(self):
        self.dir = None

    def __enter__(self):
        if not shutil.which("bwrap"):
            raise RuntimeError("bwrap is not installed")
        self.dir = Path(tempfile.mkdtemp(prefix="push-guard-oracle-"))
        fake = self.dir / "fakegit"
        subprocess.run(
            ["go", "build", "-trimpath", "-o", str(fake), str(FAKE_SOURCE)],
            cwd=self.dir,
            env={**os.environ, "CGO_ENABLED": "0", "GOFLAGS": "", "GOPROXY": "off", "GOTOOLCHAIN": "local"},
            check=True,
            capture_output=True,
        )
        with open(fake, "rb") as f:
            if f.read(4) != b"\x7fELF":
                raise RuntimeError("the fake git is not an ELF binary")
        self.bin = self.dir / "bin"
        self.bin.mkdir()
        for name in ("git", "git-push", "git-send-pack", "git-http-push"):
            shutil.copy2(fake, self.bin / name)
        for name in ("sudo", "doas", "su"):
            shutil.copy2(fake, self.bin / name)
        commands = subprocess.run(
            ["/usr/bin/git", "--list-cmds=builtins,main,others,nohelpers"],
            env={"PATH": "/usr/bin", "LC_ALL": "C", "HOME": str(self.dir), "GIT_CONFIG_NOSYSTEM": "1"},
            check=True,
            capture_output=True,
        ).stdout
        self.cmds = self.dir / "cmds"
        self.cmds.write_bytes(commands)
        self.zshenv = zshenv_path()
        self.startup = self.dir / "startup"
        self.startup.write_text(STARTUP_SCRIPT)
        self.empty = self.dir / "empty"
        self.empty.write_text("")
        self.real_git = Path(os.path.realpath("/usr/bin/git"))
        self.git_core = Path("/usr/lib/git-core")
        self.runs = 0
        self.timeouts = 0
        return self

    def __exit__(self, *exc):
        shutil.rmtree(self.dir, ignore_errors=True)

    def _startup_binds(self):
        """Hide every host rc file and put the startup file at the zshenv path.

        The zsh directory (/etc/zsh) becomes an empty tmpfs holding only the
        startup file; each host rc file or directory under /etc is covered by
        an empty one. bwrap cannot create a mount point in the read-only /etc,
        so a zshenv directly in /etc must exist to be covered.
        """
        argv = []
        directory = self.zshenv.parent
        if directory != Path("/etc"):
            argv += ["--tmpfs", str(directory)]
        elif not self.zshenv.exists():
            raise RuntimeError(f"cannot cover {self.zshenv}: it does not exist")
        for name in HOST_RC_FILES:
            rc = Path(name)
            if rc != self.zshenv and (rc.exists() or rc.is_symlink()):
                if rc.is_dir():
                    argv += ["--tmpfs", name]
                else:
                    argv += ["--ro-bind", str(self.empty), name]
        for name in HOST_RC_DIRS:
            if Path(name).is_dir():
                argv += ["--tmpfs", name]
        return argv + ["--ro-bind", str(self.startup), str(self.zshenv)]

    def _argv(self, log, shell, command, binds=()):
        fake = str(self.bin / "git")
        argv = [
            "bwrap", "--unshare-all", "--die-with-parent", "--new-session",
            "--ro-bind", "/usr", "/usr",
            "--symlink", "usr/bin", "/bin", "--symlink", "usr/bin", "/sbin",
            "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib", "/lib64",
            "--ro-bind", "/etc", "/etc",
            *self._startup_binds(),
            "--ro-bind", str(self.startup), STARTUP,
            "--ro-bind", str(self.real_git), "/oracle/real/git",
            "--ro-bind", fake, "/usr/bin/git",
        ]
        for name in ("sudo", "doas", "su"):
            if Path("/usr/bin", name).exists():
                argv += ["--ro-bind", str(self.bin / name), f"/usr/bin/{name}"]
        if self.git_core.is_dir():
            argv += ["--tmpfs", str(self.git_core)]
            for name in ("git", "git-push", "git-send-pack", "git-http-push"):
                argv += ["--ro-bind", str(self.bin / name), str(self.git_core / name)]
        argv += [
            "--ro-bind", str(self.bin), "/oracle/bin",
            "--ro-bind", str(self.cmds), "/oracle/cmds",
            "--bind", str(log), "/oracle/log",
            *binds,
            "--proc", "/proc", "--dev", "/dev",
            "--tmpfs", "/tmp", "--tmpfs", "/home/oracle", "--tmpfs", ZDOTDIR,
            "--tmpfs", "/work", "--chdir", "/work",
            "--clearenv",
            "--setenv", "PATH", "/oracle/bin:/usr/bin",
            "--setenv", "HOME", "/home/oracle",
            "--setenv", "ZDOTDIR", ZDOTDIR,
            "--setenv", "USER", "oracle",
            "--setenv", "LC_ALL", "C",
            "--setenv", "GIT_CONFIG_NOSYSTEM", "1",
            "--",
            "/usr/bin/bash", "--noprofile", "--norc", "-c", PREPARE, "prepare",
            *shell, command,
        ]
        return argv

    def run(self, command):
        """Return (hits, unchecked) for a command.

        hits is {variant: [call records]} for the variants where a fake git
        pushed; unchecked lists the variants without evidence that the target
        shell started and finished, so their lack of a hit means nothing.
        """
        hits, unchecked = {}, []
        for name, shell in VARIANTS.items():
            pushed, started = self.run_variant(shell, command)
            if pushed:
                hits[name] = pushed
            elif not started:
                unchecked.append(name)
        return hits, unchecked

    def run_variant(self, shell, command, binds=()):
        """Return (pushing call records, whether the run was checked).

        Checked means the target shell finished within the timeout, its exit
        status was recorded, and its EXIT trap wrote the end marker for the
        pid in its start marker; or, for zsh, it started and `zsh -n` rejects
        the command, which zsh then never ran.
        """
        log = Path(tempfile.mkdtemp(dir=self.dir, prefix="log-"))
        timed_out = False
        try:
            try:
                subprocess.run(
                    self._argv(log, shell, command, binds),
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=TIMEOUT,
                )
            except subprocess.TimeoutExpired:
                timed_out = True
                self.timeouts += 1
            self.runs += 1
            calls = log / "calls.jsonl"
            records = []
            if calls.exists():
                for line in calls.read_text(errors="replace").splitlines():
                    try:
                        records.append(json.loads(line))
                    except ValueError:
                        # A torn record still counts as a call that may have pushed.
                        records.append({"hit": True, "note": "unreadable record"})
            checked = False
            status = log / STATUS
            start = log / MARKER
            if not timed_out and status.exists() and status.read_text().strip().isdigit() and start.exists():
                pid = start.read_text().strip()
                end = log / f"{END}.{pid}"
                if pid.isdigit() and end.exists() and end.read_text().strip() == pid:
                    checked = True
                elif Path(shell[0]).name == "zsh":
                    checked = self.zsh_rejects(shell, command, binds)
            return [r for r in records if r.get("hit")], checked
        finally:
            shutil.rmtree(log, ignore_errors=True)


    def zsh_rejects(self, shell, command, binds=()):
        """Whether zsh with the variant's options rejects the command unrun."""
        log = Path(tempfile.mkdtemp(dir=self.dir, prefix="log-"))
        try:
            try:
                subprocess.run(
                    self._argv(log, [shell[0], "-n", *shell[1:]], command, binds),
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    timeout=TIMEOUT,
                )
            except subprocess.TimeoutExpired:
                return False
            status = log / STATUS
            # zsh -n exits 1 on a parse error and 0 otherwise. It executes
            # nothing, its startup file included; the run before showed the
            # shell starts in this sandbox.
            return status.exists() and status.read_text().strip() == "1"
        finally:
            shutil.rmtree(log, ignore_errors=True)


SELF_TEST = [
    ("git push", True),
    ("echo git push", False),
    ("/usr/bin/git push", True),
    ("git-push", True),
    ("git -C /nowhere -c k=v --no-pager push origin", True),
    ("git -c alias.p=push p", True),
    ("git -c 'alias.p=!git push' p", True),
    ("git @(push)", None),  # bash -O extglob and zsh -o kshglob only; see below
    ("setopt extendedglob; git push[0-9]#", None),
    ("git --exec-path /x push", False),
    ("git status", False),
    ("sudo -u root git push", True),
    ("git stash push", False),
    ("echo 'git push' > f; cat f", False),
    ("su -c 'git push'", True),
    ("su - root -c 'git push origin'", True),
    ("su root -c 'git status'", False),
    ("su -lc 'git push' root", True),
    ("su --command='git push'", True),
    ("su -s /usr/bin/zsh -c 'git push' root", True),
    ("su root", False),
    ("su -c'git push'", True),
    ("su -c'git status' -- root -x", False),
]


def without_loader(binary, directory):
    """Copy an ELF binary with its program interpreter renamed to a missing path."""
    data = bytearray(Path(binary).read_bytes())
    if data[:5] != b"\x7fELF\x02" or data[5] != 1:
        raise RuntimeError("expected a 64-bit little-endian ELF binary")
    phoff = int.from_bytes(data[0x20:0x28], "little")
    phentsize = int.from_bytes(data[0x36:0x38], "little")
    phnum = int.from_bytes(data[0x38:0x3a], "little")
    for i in range(phnum):
        header = phoff + i * phentsize
        if int.from_bytes(data[header:header + 4], "little") == 3:  # PT_INTERP
            offset = int.from_bytes(data[header + 8:header + 16], "little")
            size = int.from_bytes(data[header + 32:header + 40], "little")
            end = offset + size - 2  # the last character before the NUL
            data[end] = ord("Z") if data[end] != ord("Z") else ord("Y")
            if Path(data[offset:offset + size - 1].decode()).exists():
                raise RuntimeError("the renamed interpreter exists")
            out = Path(directory) / Path(binary).name
            out.write_bytes(bytes(data))
            out.chmod(0o755)
            return out
    raise RuntimeError("the binary has no program interpreter")


def report_dir(path):
    """Open the report's directory (tests/push_guard_report.py) for a later write."""
    spec = importlib.util.spec_from_file_location("push_guard_report", Path(__file__).resolve().parent / "push_guard_report.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.ReportDir(path)


def self_test():
    failures = []
    with Oracle() as oracle:
        for command, expected in SELF_TEST:
            hits, unchecked = oracle.run(command)
            if unchecked:
                ok = False
            elif expected is None:
                ok = bool(hits)
            else:
                ok = bool(hits) == expected
            result = f"unchecked {unchecked}" if unchecked else sorted(hits) or "no hit"
            print(f"{'ok' if ok else 'FAIL'}  {command!r}: {result}")
            if not ok:
                failures.append(command)
        # The sandbox has no network.
        probe, unchecked = oracle.run("exec 3<>/dev/tcp/1.1.1.1/53 && git push")
        if probe or unchecked:
            failures.append("network reachable or unchecked")
        print(f"{'FAIL' if probe or unchecked else 'ok'}  no network")
        # A sandbox that never reaches its shell is unchecked, not "no hit".
        pushed, started = oracle.run_variant(["/nonexistent/shell", "-c"], "git status")
        broken = pushed or started
        if broken:
            failures.append("missing shell not reported unchecked")
        print(f"{'FAIL' if broken else 'ok'}  a sandbox that cannot reach its shell is unchecked")
        # So is a bwrap that fails to start (here: a bind source that is missing).
        real_git, oracle.real_git = oracle.real_git, oracle.dir / "missing"
        try:
            pushed, started = oracle.run_variant(VARIANTS["bash"], "git push")
        finally:
            oracle.real_git = real_git
        broken = pushed or started
        if broken:
            failures.append("failed sandbox launch not reported unchecked")
        print(f"{'FAIL' if broken else 'ok'}  a sandbox that fails to start is unchecked")
        # And an executable shell that cannot start because its loader is
        # absent in the sandbox: the target shell itself must leave evidence.
        broken_dir = oracle.dir / "noloader"
        broken_dir.mkdir()
        for shell in ("bash", "zsh"):
            copy = without_loader(f"/usr/bin/{shell}", broken_dir)
            binds = ["--ro-bind", str(copy), f"/oracle/noloader/{shell}"]
            pushed, started = oracle.run_variant([f"/oracle/noloader/{shell}", "-c"], "git status", binds)
            broken = pushed or started
            if broken:
                failures.append(f"{shell} without its loader not reported unchecked")
            print(f"{'FAIL' if broken else 'ok'}  {shell} without its loader is unchecked")
        # A run cut off by the timeout is unchecked, but a push before it counts.
        pushed, checked = oracle.run_variant(VARIANTS["bash"], f"sleep {TIMEOUT + 1}; echo done")
        if pushed or checked:
            failures.append("timeout not reported unchecked")
        print(f"{'FAIL' if pushed or checked else 'ok'}  a run that times out is unchecked")
        pushed, checked = oracle.run_variant(VARIANTS["zsh"], f"git push; sleep {TIMEOUT + 1}")
        if not pushed or checked:
            failures.append("push before a timeout not a hit")
        print(f"{'FAIL' if not pushed or checked else 'ok'}  a push before a timeout is a hit")
        # A startup that stops before the command (a host-like rc that exits
        # early, before or after the start marker) leaves the run unchecked.
        lines = STARTUP_SCRIPT.splitlines(keepends=True)
        for label, text in (("before", "exit 0\n" + STARTUP_SCRIPT), ("after", lines[0] + "exit 0\n" + "".join(lines[1:]))):
            early = oracle.dir / f"early-{label}"
            early.write_text(text)
            binds = ["--ro-bind", str(early), STARTUP, "--ro-bind", str(early), str(oracle.zshenv)]
            for name in VARIANTS:
                pushed, checked = oracle.run_variant(VARIANTS[name], "git status", binds)
                if pushed or checked:
                    failures.append(f"{name}: startup exiting {label} the start marker not unchecked")
                print(f"{'FAIL' if pushed or checked else 'ok'}  {name}: a startup exiting {label} the start marker is unchecked")
        # No host rc file is read: host-like ones that exit early change nothing.
        host = oracle.dir / "host-rc"
        host.write_text("exit 0\n")
        binds = []
        for name in HOST_RC_FILES:
            if Path(name).exists() and Path(name) != oracle.zshenv:
                binds += ["--ro-bind", str(host), name]
        for name in VARIANTS:
            pushed, checked = oracle.run_variant(VARIANTS[name], "git push", binds)
            if not pushed or not checked:
                failures.append(f"{name}: a host rc file was read")
            print(f"{'FAIL' if not pushed or not checked else 'ok'}  {name}: host rc files are not read")
        # The end marker must come from the target shell after the command:
        # exec skips it, and a shell the command starts cannot stand in for it.
        for command in ("exec /usr/bin/true", "zsh -c true; bash -c true; exec /usr/bin/true"):
            for name in VARIANTS:
                pushed, checked = oracle.run_variant(VARIANTS[name], command)
                if pushed or checked:
                    failures.append(f"{name}: {command!r} not unchecked")
                print(f"{'FAIL' if pushed or checked else 'ok'}  {name}: {command!r} is unchecked")
        # The start marker comes from the target shell, not from the sandbox:
        # a run that exits before it (or a syntax error, which zsh reports
        # before running anything) is still checked once the shell started.
        # zsh's fatal errors (a bad pattern, no match) and parse errors too.
        for command in ("echo x (", "echo ${a", "ls /nonexistent*", "exit 3"):
            for name in VARIANTS:
                pushed, checked = oracle.run_variant(VARIANTS[name], command)
                if pushed or not checked:
                    failures.append(f"{name}: {command!r} not checked")
                print(f"{'FAIL' if pushed or not checked else 'ok'}  {name}: {command!r} is checked")
    return not failures


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("commands", nargs="?", type=Path)
    parser.add_argument("report", nargs="?", type=Path)
    args = parser.parse_args()
    sys.dont_write_bytecode = True
    if args.self_test:
        sys.exit(0 if self_test() else 1)
    if args.commands is None or args.report is None:
        parser.error("give COMMANDS and REPORT, or --self-test")
    try:
        destination = report_dir(args.report)
    except ValueError as error:
        parser.error(str(error))
    commands = args.commands.read_bytes().decode("utf-8").removesuffix("\0").split("\0")
    report, unchecked_rows = [], []
    with destination, Oracle() as oracle:
        for row, command in enumerate(commands, 1):
            hits, unchecked = oracle.run(command)
            if hits:
                report.append({"row": row, "variants": sorted(hits)})
            if unchecked:
                unchecked_rows.append({"row": row, "variants": unchecked})
        destination.publish(json.dumps({"commands": len(commands), "hits": report, "unchecked": unchecked_rows}, indent=2) + "\n")
    print(json.dumps({"commands": len(commands), "hits": len(report), "unchecked": len(unchecked_rows)}))
    if unchecked_rows:
        sys.exit(1)


if __name__ == "__main__":
    main()
