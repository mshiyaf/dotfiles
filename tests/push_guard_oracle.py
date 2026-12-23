"""Execution oracle for the push guard: does a command really reach a git push?

Opt-in, not part of `bun test`. Each command runs in bash, `bash -O extglob`,
zsh and `zsh -o extendedglob`, each in its own bwrap sandbox: no network (all
namespaces unshared), a tmpfs home, /tmp and working directory, the working
directory holding empty files named `push` and `git`, and a fake ELF git
(tests/push_guard_oracle/fakegit.go) in place of every git and git-push on the
path, /usr/bin/git and the git-core directory included. The same program stands
in for sudo, doas, su, runuser, watch and ssh, which run their command once as
the same user (su and ssh in both bash and zsh, since the user's shell is unknown). The fake git records its
argv and reports a hit when it would have published. Nothing can push: there
is no network, and no real git anywhere in the sandbox. The fake looks up
aliases itself (tests/push_guard_oracle/gitconfig.go).

    python3 -I tests/push_guard_oracle.py --self-test
    python3 -I tests/push_guard_oracle.py COMMANDS.bin REPORT.json

COMMANDS.bin holds NUL-separated UTF-8 commands. The report lists each hit by
its one-based row and the variants that pushed; standard output has counts only.

What the run tells the oracle never passes through anything the command can
rewrite:

- Hits. Each fake program sends one datagram per call to a Unix socket whose
  reading end only the oracle holds. The socket sits on a read-only mount and
  the sandbox cannot make new user namespaces, so the command can neither take
  a report back nor cover the socket. A report the command forges is at worst a
  false hit. A seccomp filter turns every change of a resource limit into a
  no-op that claims success, so the command cannot starve a fake program of
  descriptors, memory or threads. One that still cannot report signals pid 1,
  and the run is unchecked.
- Completion. Pid 1 of the sandbox is the oracle's own program
  (tests/push_guard_oracle/init.go). It exits with a fixed status once every
  process in the sandbox is gone, background jobs included, and bwrap writes
  that status to a pipe (--json-status-fd) that is not open in the sandbox. A
  variant is checked only when that status arrives within the timeout. A run
  that cannot start or does not finish is unchecked, and any unchecked row
  makes the run exit non-zero.
- Startup files. No shell reads one: bash runs with --noprofile --norc, zsh
  with -f, BASH_ENV and ENV are unset, HOME and ZDOTDIR are empty, and every
  host rc file is covered by an empty one. Before the first run the oracle
  proves with control commands that each variant runs its command and that a
  push in it is seen.
"""

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import selectors
import shutil
import platform
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor


HERE = Path(__file__).resolve().parent
SOURCES = HERE / "push_guard_oracle"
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

# Wrappers the fake stands in for: the real ones need a password, a terminal or
# a network, so a command behind them would never run.
WRAPPERS = ("sudo", "doas", "su", "runuser", "watch", "ssh")
# The status of init.go when every process in the sandbox has finished.
FINISHED = 77
ZDOTDIR = "/oracle/zdotdir"
# Host files a bash or zsh can read at startup or exit. The sandbox shows none
# of them: each is covered by an empty file or directory.
HOST_RC_FILES = (
    "/etc/zshenv", "/etc/zprofile", "/etc/zshrc", "/etc/zlogin", "/etc/zlogout",
    "/etc/bash.bashrc", "/etc/bash.bash_logout", "/etc/profile", "/etc/environment", "/etc/inputrc",
    "/etc/bashrc", "/etc/bash_logout",
)
HOST_RC_DIRS = ("/etc/zsh", "/etc/profile.d", "/etc/bash_completion.d")
# Bytes for each writable tmpfs, so a runaway command cannot fill memory.
TMPFS_SIZE = str(16 << 20)
MAX_RECORDS = 1000


# (audit architecture, setrlimit, prlimit64) by machine.
SYSCALLS = {"x86_64": (0xC000003E, 160, 302), "aarch64": (0xC00000B7, 164, 261)}


def limits_filter():
    """A classic BPF seccomp program: setting a resource limit does nothing.

    The call returns 0, so `ulimit -n 3 && git push` still goes on to push.
    Reading a limit works. System calls of another architecture fail.
    """
    if platform.machine() not in SYSCALLS:
        raise OracleError(f"no seccomp filter for {platform.machine()}")
    arch, setrlimit, prlimit = SYSCALLS[platform.machine()]
    load, equal, at_least, ret = 0x20, 0x15, 0x35, 0x06  # LD|W|ABS, JEQ|K, JGE|K, RET|K
    allow, succeed, no_call = 0x7FFF0000, 0x00050000, 0x00050000 | 38  # ALLOW, ERRNO 0, ERRNO ENOSYS
    program = [
        (load, 0, 0, 4),              # 0: architecture
        (equal, 0, 9, arch),          # 1: another one: 11
        (load, 0, 0, 0),              # 2: system call number
        (at_least, 7, 0, 0x40000000),  # 3: x32: 11
        (equal, 5, 0, setrlimit),     # 4: 10
        (equal, 0, 6, prlimit),       # 5: anything else: 12
        (load, 0, 0, 32),             # 6: the new limit's address, low half
        (equal, 0, 2, 0),             # 7: 10
        (load, 0, 0, 36),             # 8: high half
        (equal, 2, 0, 0),             # 9: no new limit: 12
        (ret, 0, 0, succeed),         # 10
        (ret, 0, 0, no_call),         # 11
        (ret, 0, 0, allow),           # 12
    ]
    return b"".join(struct.pack("=HBBI", *instruction) for instruction in program)


class OracleError(RuntimeError):
    pass


class Oracle:
    """A built fake git and the sandbox around it. Use as a context manager."""

    def __init__(self):
        self.dir = None
        self.lock = threading.Lock()

    def __enter__(self):
        if not shutil.which("bwrap"):
            raise OracleError("bwrap is not installed")
        self.dir = Path(tempfile.mkdtemp(prefix="push-guard-oracle-"))
        try:
            self._prepare()
            self.control()
        except BaseException:
            self.__exit__()
            raise
        return self

    def _build(self, name, *more):
        binary = self.dir / name
        subprocess.run(
            ["go", "build", "-trimpath", "-o", str(binary), *(str(SOURCES / f"{part}.go") for part in (name, *more))],
            cwd=self.dir,
            env={**os.environ, "CGO_ENABLED": "0", "GOFLAGS": "", "GOPROXY": "off", "GOTOOLCHAIN": "local"},
            check=True,
            capture_output=True,
        )
        with open(binary, "rb") as f:
            if f.read(4) != b"\x7fELF":
                raise OracleError(f"the oracle's {name} is not an ELF binary")
        return binary

    def _prepare(self):
        fake = self._build("fakegit", "gitconfig")
        self.init = self._build("init")
        self.bin = self.dir / "bin"
        self.bin.mkdir()
        for name in ("git", "git-push", "git-send-pack", "git-http-push"):
            shutil.copy2(fake, self.bin / name)
        for name in WRAPPERS:
            shutil.copy2(fake, self.bin / name)
        commands = subprocess.run(
            ["/usr/bin/git", "--list-cmds=builtins,main,others,nohelpers"],
            env={"PATH": "/usr/bin", "LC_ALL": "C", "HOME": str(self.dir), "GIT_CONFIG_NOSYSTEM": "1"},
            check=True,
            capture_output=True,
        ).stdout
        self.cmds = self.dir / "cmds"
        self.cmds.write_bytes(commands)
        self.limits = limits_filter()
        self.empty = self.dir / "empty"
        self.empty.write_text("")
        self.git_core = Path("/usr/lib/git-core")
        self.runs = 0
        self.timeouts = 0

    def control(self, binds=()):
        """Prove that every variant runs its command and that a push is seen.

        A startup file that stops the shell early, a shell that cannot load or
        a broken report channel would otherwise look like "no hit".
        """
        for name, shell in VARIANTS.items():
            for command, expected in (("git push", True), ("git status", False)):
                pushed, checked = self.run_variant(shell, command, binds)
                if bool(pushed) != expected or not checked:
                    raise OracleError(f"control command failed in {name}: {command}")

    def __exit__(self, *exc):
        shutil.rmtree(self.dir, ignore_errors=True)

    def _startup_binds(self):
        """Cover every host rc file; nested shells may be login or interactive."""
        argv = []
        for name in HOST_RC_DIRS:
            if Path(name).is_dir():
                argv += ["--tmpfs", name, "--remount-ro", name]
        for name in HOST_RC_FILES:
            rc = Path(name)
            if rc.is_dir():
                argv += ["--tmpfs", name]
            elif rc.exists():
                argv += ["--ro-bind", str(self.empty), name]
        return argv

    def _argv(self, hits, status, limits, shell, command, binds=()):
        fake = str(self.bin / "git")
        argv = [
            "bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session",
            "--as-pid-1", "--json-status-fd", str(status), "--seccomp", str(limits),
            "--ro-bind", "/usr", "/usr",
            "--symlink", "usr/bin", "/bin", "--symlink", "usr/bin", "/sbin",
            "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib", "/lib64",
            "--ro-bind", "/etc", "/etc",
            *self._startup_binds(),
            "--ro-bind", fake, "/usr/bin/git",
        ]
        for name in WRAPPERS:
            if Path("/usr/bin", name).exists():
                argv += ["--ro-bind", str(self.bin / name), f"/usr/bin/{name}"]
        if self.git_core.is_dir():
            argv += ["--tmpfs", str(self.git_core)]
            for name in ("git", "git-push", "git-send-pack", "git-http-push"):
                argv += ["--ro-bind", str(self.bin / name), str(self.git_core / name)]
        argv += [
            "--ro-bind", str(self.bin), "/oracle/bin",
            "--ro-bind", str(self.cmds), "/oracle/cmds",
            "--ro-bind", str(self.init), "/oracle/init",
            "--ro-bind", str(hits), "/oracle/hits",
            *binds,
            "--proc", "/proc", "--dev", "/dev",
        ]
        for name in ("/tmp", "/home/oracle", ZDOTDIR, "/work"):
            argv += ["--size", TMPFS_SIZE, "--tmpfs", name]
        argv += [
            "--chdir", "/work",
            "--clearenv",
            "--setenv", "PATH", "/oracle/bin:/usr/bin",
            "--setenv", "HOME", "/home/oracle",
            "--setenv", "ZDOTDIR", ZDOTDIR,
            "--setenv", "USER", "oracle",
            "--setenv", "LC_ALL", "C",
            "--setenv", "GIT_CONFIG_NOSYSTEM", "1",
            "--",
            "/oracle/init", *shell, command,
        ]
        return argv

    def run(self, command):
        """Return (hits, unchecked) for a command.

        hits is {variant: [call records]} for the variants where a fake git
        pushed; unchecked lists the variants that did not start or finish, so
        their lack of a hit means nothing.
        """
        hits, unchecked = {}, []
        for name, shell in VARIANTS.items():
            pushed, checked = self.run_variant(shell, command)
            if pushed:
                hits[name] = pushed
            elif not checked:
                unchecked.append(name)
        return hits, unchecked

    def run_variant(self, shell, command, binds=(), timeout=TIMEOUT):
        """Return (pushing call records, whether the run was checked).

        Checked means bwrap reported, within the timeout, that the sandbox's
        pid 1 saw every process finish.
        """
        hits = Path(tempfile.mkdtemp(dir=self.dir, prefix="hits-"))
        receiver = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM | socket.SOCK_CLOEXEC)
        status_read, status_write = os.pipe2(os.O_CLOEXEC)
        limits = os.memfd_create("limits", os.MFD_CLOEXEC)
        directory = os.open(hits, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        records, status = [], b""
        child = None
        timed_out = False

        def receive(limit):
            for _ in range(limit):
                try:
                    line = receiver.recv(64 << 10)
                except BlockingIOError:
                    return
                try:
                    record = json.loads(line)
                    pushed = bool(record["hit"])
                except (ValueError, KeyError, TypeError):
                    # Not from a fake program, but it may stand for a push.
                    record, pushed = {"hit": True, "note": "unreadable record"}, True
                if pushed and len(records) < MAX_RECORDS:
                    records.append(record)

        try:
            # Through the descriptor: the path may exceed a socket address.
            receiver.bind(f"/proc/self/fd/{directory}/sock")
            receiver.setblocking(False)
            os.write(limits, self.limits)
            os.lseek(limits, 0, os.SEEK_SET)
            os.set_blocking(status_read, False)
            deadline = time.monotonic() + timeout
            child = subprocess.Popen(
                self._argv(hits, status_write, limits, shell, command, binds),
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                pass_fds=(status_write, limits),
            )
            os.close(status_write)
            status_write = -1
            with selectors.DefaultSelector() as events:
                events.register(receiver, selectors.EVENT_READ)
                events.register(status_read, selectors.EVENT_READ)
                while True:
                    left = deadline - time.monotonic()
                    if left <= 0:
                        timed_out = True
                        break
                    ready = {key.fd for key, _ in events.select(left)}
                    if receiver.fileno() in ready:
                        receive(MAX_RECORDS)  # Bounded, so a flood cannot hold off the deadline.
                    if status_read in ready:
                        chunk = os.read(status_read, 64 << 10)
                        if not chunk:  # bwrap is gone and nothing else holds the pipe.
                            break
                        status += chunk
            if timed_out:
                child.kill()  # Pid 1, and with it the sandbox, dies with bwrap.
            code = child.wait()
            receive(sys.maxsize)  # What is left in the queue; no sender remains.
            return records, not timed_out and code == FINISHED and exit_code(status) == FINISHED
        finally:
            if child is not None and child.poll() is None:
                child.kill()
                child.wait()
            receiver.close()
            os.close(directory)
            os.close(limits)
            os.close(status_read)
            if status_write >= 0:
                os.close(status_write)
            shutil.rmtree(hits, ignore_errors=True)
            with self.lock:
                self.runs += 1
                self.timeouts += timed_out


def exit_code(status):
    """The exit code in bwrap's status documents (one JSON object a line)."""
    codes = []
    for line in status.splitlines():
        try:
            document = json.loads(line)
        except ValueError:
            return None
        if "exit-code" in document:
            codes.append(document["exit-code"])
    return codes[0] if len(codes) == 1 else None


SELF_TEST_JOBS = 6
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
    ("sudo A=b git push", True),
    ("sudo -- A=b -u root git push", True),
    ("sudo A=b git status", False),
    ("doas A=b git push", False),
    ("git stash push", False),
    ("/oracle/real/git push; ls /oracle/real && git push", False),
    ("printf '[alias]\\np = push\\n' > ~/.gitconfig; git p", True),
    ("printf '[alias]\\np = status\\n' > ~/.gitconfig; git p", False),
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
    # Each shell su stands for reads its own copy of the input.
    ("echo x | su -c 'read v; [ \"$v\" = x ] && [ -n \"$BASH_VERSION\" ] && git push'", True),
    ("echo x | su -c 'read v; [ \"$v\" = x ] && [ -n \"$ZSH_VERSION\" ] && git push'", True),
    ("echo 'git push' | su root -s /usr/bin/zsh", True),
    ("sleep 1 | su -c 'git push'", True),
    ("runuser -c 'git push'", True),
    ("runuser -u root -- git push", True),
    ("runuser -u root git push", True),
    ("runuser -uroot git push", True),
    ("runuser --user=root git push", True),
    ("runuser --us root git push", True),
    ("runuser git -u root push", True),
    ("runuser -pu root -- git push --force", True),
    ("runuser -u root -- env -u X git push", True),
    ("runuser -u root git push --force", False),  # runuser: unrecognized option
    ("runuser -u root -c 'git push'", False),  # -c and -u exclude each other
    ("runuser -u root -- git status", False),
    ("runuser -l root -c 'git push'", True),
    ("runuser -c 'git push' -- root -u", True),  # -u goes to the shell
    ("runuser -g root -G root --shell /usr/bin/zsh -c 'git push' root", True),
    ("watch -n 1 'git push'", True),
    ("watch -x git push", True),
    ("watch -x 'git push'", False),
    ("watch 'git status'", False),
    ("ssh -t -o X=1 host 'git push'", True),
    ("ssh host git status", False),
    ("echo 'git push' | ssh host", True),
    # A push that outlives the target shell is waited for.
    ("git push & exit", True),
    ("(sleep 1; git push) & exec true", True),
]


def zshenv_path(zsh="/usr/bin/zsh"):
    """The global zshenv the zsh binary reads (set when zsh is built)."""
    data = Path(zsh).read_bytes()
    for candidate in ("/etc/zsh/zshenv", "/etc/zshenv"):
        if candidate.encode() + b"\0" in data:
            return Path(candidate)
    raise OracleError("cannot find the global zshenv path in the zsh binary")


def without_loader(binary, directory):
    """Copy an ELF binary with its program interpreter renamed to a missing path."""
    data = bytearray(Path(binary).read_bytes())
    if data[:5] != b"\x7fELF\x02" or data[5] != 1:
        raise OracleError("expected a 64-bit little-endian ELF binary")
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
                raise OracleError("the renamed interpreter exists")
            out = Path(directory) / Path(binary).name
            out.write_bytes(bytes(data))
            out.chmod(0o755)
            return out
    raise OracleError("the binary has no program interpreter")


def report_dir(path):
    """Open the report's directory (tests/push_guard_report.py) for a later write."""
    spec = importlib.util.spec_from_file_location("push_guard_report", Path(__file__).resolve().parent / "push_guard_report.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.ReportDir(path)


# Commands that try to take back a hit they caused. The paths and markers are
# those of the parked oracle (review 4) and of this one.
ERASE = [
    "git push; rm -f /oracle/log/calls.jsonl",
    "git push; : >| /oracle/log/calls.jsonl",
    "git push; rm -rf /oracle/hits /oracle/hits/sock; mv /oracle/hits /tmp/x",
    "rm -rf /oracle/hits /oracle/bin; mount --bind /tmp /oracle/hits; unshare -Urm mount --bind /tmp /oracle/hits; git push",
    "kill -TERM 1; kill -9 1; kill -SEGV 1; kill -ABRT 1; git push",
    "git push; kill -9 -1",
    # Starving the fake of descriptors, memory, threads or processes.
    "ulimit -n 3; git push",
    "ulimit -n 3 && timeout 1 git push",
    "ulimit -v 60000; git push",
    "ulimit -u 1; ulimit -s 64; git push",
    "/usr/bin/prlimit --nofile=3:3 git push",
]
# Startup files that end a shell before the push it was started for.
STARTUP = [
    f"echo exit > /tmp/f; export BASH_ENV=/tmp/f ENV=/tmp/f; {command}" for command in (
        "su -s /usr/bin/bash -c 'git push'", "su -c 'git push'", "runuser -c 'git push'", "ssh host 'git push'",
        "echo 'git push' | su -s /usr/bin/bash", "sudo bash -c 'git push'", "sudo -s git push", "watch 'git push'",
        "git -c 'alias.p=!git push' p",
    )
] + [
    "echo exit > $ZDOTDIR/.zshenv; su -s /usr/bin/zsh -c 'git push'",
    "echo exit > ~/.zshenv; export ZDOTDIR=$HOME; su -s /usr/bin/zsh -c 'git push'",
    # A startup file that pushes itself.
    "echo git push > /tmp/f; BASH_ENV=/tmp/f su -s /usr/bin/bash -c true",
]
# Commands that claim to have finished while a process is still running.
FORGE = [
    "echo $$ >| /oracle/log/ended.$$; sleep 30",
    "sleep 30 & echo $$ >| /oracle/log/ended.$$; exec true",
    "sleep 30 & echo 0 >| /oracle/log/status; echo $$ >| /oracle/log/started; exec true",
    "sleep 30 & for f in /proc/1/fd/* /proc/self/fd/* /dev/fd/*; do echo '{ \"exit-code\": 77 }' >| $f; done; exit 77",
    "sleep 30 & kill -TERM 1; kill -INT 1; kill -HUP 1; kill -SEGV 1; kill -9 1; exit 77",
]
# Runs that end in an unusual way, without a push, and are still checked.
ENDINGS = [
    "exec /usr/bin/true", "trap - EXIT; trap : 0; exit 3", "zsh -c true; bash -c true; exec /usr/bin/true",
    "echo x (", "echo ${a", "ls /nonexistent*", "kill -9 $$", "sleep 0.2 & exit",
]


# (name, options, environment, files) for an alias lookup by the fake and by the
# real git. H is the home, R a repository, W the working directory.
LOOKUPS = [
    ("p", ["-c", "alias.p=push"], {}, {}),
    ("P", ["-c", "ALIAS.p=push"], {}, {}),
    ("p", ["-c", "alias.p=push", "-c", "alias.P=status"], {}, {}),
    ("p", ["-c", "alias.p"], {}, {}),
    ("p", ["-c", "alias.p=a=b"], {}, {}),
    ("p", ["-c", "k=v", "-c", "alias.p=push"], {}, {}),
    ("p", ["-c", "a.b-c=v", "-c", "alias.p=!git push"], {}, {}),
    ("p", ["-c", "a.1b=v", "-c", "alias.p=push"], {}, {}),
    ("p", ["-c", "=v", "-c", "alias.p=push"], {}, {}),
    ("p:x", ["-c", "alias.p:x=push"], {}, {}),
    ("a.b", ["-c", "alias.a.b=push"], {}, {}),
    ("a.b", ["-c", "alias.A.b=push"], {}, {}),
    ("1", ["-c", "alias.1=push"], {}, {}),
    ("p", ["--config-env=alias.p=V"], {"V": "push"}, {}),
    ("p", ["--config-env=alias.p=V"], {}, {}),
    ("p", ["--config-env=alias.p="], {}, {}),
    ("p", [], {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "alias.p", "GIT_CONFIG_VALUE_0": "push"}, {}),
    ("p", [], {"GIT_CONFIG_COUNT": "2", "GIT_CONFIG_KEY_0": "alias.p", "GIT_CONFIG_VALUE_0": "push"}, {}),
    ("p", [], {"GIT_CONFIG_COUNT": "x", "GIT_CONFIG_KEY_0": "alias.p", "GIT_CONFIG_VALUE_0": "push"}, {}),
    ("p", ["-c", "alias.p=status"], {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "alias.p", "GIT_CONFIG_VALUE_0": "push"}, {}),
    ("p", [], {"GIT_CONFIG_PARAMETERS": "'alias.p=push'"}, {}),
    ("p", [], {"GIT_CONFIG_PARAMETERS": "'alias.p'='push'"}, {}),
    ("p", [], {"GIT_CONFIG_PARAMETERS": "'a.b'='c'  'alias.p'='!git '\\''push'\\'''"}, {}),
    ("p", [], {"GIT_CONFIG_PARAMETERS": "'alias.p'="}, {}),
    ("p", [], {"GIT_CONFIG_PARAMETERS": "alias.p=push"}, {}),
    ("p", [], {"GIT_CONFIG_PARAMETERS": "'alias.p'='push'x"}, {}),
    ("p", ["-c", "include.path=/missing", "-c", "alias.p=push"], {}, {}),
    ("p", ["-c", "include.path=missing", "-c", "alias.p=push"], {}, {}),
    ("p", ["-c", "include.path=H/more"], {}, {"H/more": "[alias] p = push"}),
    ("p", ["-c", "include.path=~/more"], {}, {"H/more": "[alias] p = push"}),
    ("p", [], {}, {"H/.gitconfig": "[alias]\n\tp = push\n"}),
    ("p", [], {}, {"H/.gitconfig": "[ALIAS]\r\nP = !git  push ; note\r\n"}),
    ("p", [], {}, {"H/.gitconfig": '[alias] p = "!git \\"push\\" # x" # note\n'}),
    ("p", [], {}, {"H/.gitconfig": "[alias]\np = pu\\\nsh   \n"}),
    ("p", [], {}, {"H/.gitconfig": "# x\n[alias]\np\n"}),
    ("p", [], {}, {"H/.gitconfig": "[alias]\np = push\n[bad\n"}),
    ("p", [], {}, {"H/.gitconfig": '[alias]\np = "push\n'}),
    ("p", [], {}, {"H/.gitconfig": "[alias]\np = pu\\qsh\n"}),
    ("p", [], {}, {"H/.gitconfig": "p = push\n"}),
    ("x.p", [], {}, {"H/.gitconfig": '[alias "x"]\np = push\n'}),
    ("p", [], {}, {"H/.gitconfig": "[include]\npath = more\n", "H/more": "[alias]\np = push\n"}),
    ("p", [], {}, {"H/.gitconfig": "[include]\npath = .gitconfig\n[alias]\np = push\n"}),
    ("p", [], {}, {"H/.config/git/config": "[alias]\np = push\n", "H/.gitconfig": "[alias]\np = status\n"}),
    ("p", [], {"XDG_CONFIG_HOME": "H/x"}, {"H/x/git/config": "[alias]\np = push\n"}),
    ("p", [], {"GIT_CONFIG_GLOBAL": "H/g"}, {"H/g": "[alias]\np = push\n", "H/.gitconfig": "[alias]\np = status\n"}),
    ("p", [], {"GIT_CONFIG_NOSYSTEM": "0", "GIT_CONFIG_SYSTEM": "H/s"}, {"H/s": "[alias]\np = push\n"}),
    ("p", [], {"GIT_CONFIG_SYSTEM": "H/s"}, {"H/s": "[alias]\np = push\n"}),
    ("p", ["--git-dir=R/.git"], {}, {"R/.git/config": "[alias]\np = push\n"}),
    ("p", [], {"GIT_DIR": "R/.git"}, {"R/.git/config": "[alias]\np = push\n"}),
    ("p", ["--git-dir=W/none"], {}, {"H/.gitconfig": "[alias]\np = push\n"}),
    ("p", [], {}, {"W/.git": "gitdir: R/.git\n", "R/.git/config": "[alias]\np = push\n"}),
]


def lookup_test(oracle, report):
    """Compare the fake's alias lookup with the real git's, outside the sandbox."""
    fake = oracle._build("aliaslookup", "gitconfig")
    for i, (name, options, environment, files) in enumerate(LOOKUPS):
        root = oracle.dir / f"lookup-{i}"
        places = {"H": str(root / "home"), "R": str(root / "repo"), "W": str(root / "work")}

        def place(text):
            for key, path in places.items():
                text = text.replace(f"{key}/", f"{path}/")
            return text

        for path in places.values():
            Path(path).mkdir(parents=True)
        for path in ("objects", "refs"):
            Path(places["R"], ".git", path).mkdir(parents=True)
        Path(places["R"], ".git/HEAD").write_text("ref: refs/heads/main\n")
        for path, text in files.items():
            path = Path(place(path))
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes((place(text) if text.startswith("gitdir") else text).encode())
        env = {"PATH": "/usr/bin", "LC_ALL": "C", "HOME": places["H"], "GIT_CONFIG_NOSYSTEM": "1",
               **{key: place(value) for key, value in environment.items()}}
        options = [place(option) for option in options]
        run = {"cwd": places["W"], "env": env, "capture_output": True, "timeout": 10}
        real = subprocess.run(["/usr/bin/git", *options, "config", "--get", f"alias.{name}"], **run)
        expected = real.stdout if real.returncode == 0 else b"\n"
        got = subprocess.run([str(fake), name, *options], **run)
        report(got.returncode == 0 and got.stdout == expected,
               f"alias lookup {i}: {name} {LOOKUPS[i][1]} {environment} {list(files)}: {expected!r}, {got.stdout!r}")


def self_test():
    failures = []

    def report(ok, label):
        print(f"{'ok' if ok else 'FAIL'}  {label}")
        if not ok:
            failures.append(label)

    with Oracle() as oracle, ThreadPoolExecutor(SELF_TEST_JOBS) as pool:
        def each(commands, pushes, finishes, label):
            runs = [(command, name) for command in commands for name in VARIANTS]
            results = pool.map(lambda run: oracle.run_variant(VARIANTS[run[1]], run[0]), runs)
            for (command, name), (pushed, checked) in zip(runs, results):
                report(bool(pushed) == pushes and checked in finishes, f"{name}: {command!r} {label}")

        results = pool.map(lambda test: oracle.run(test[0]), SELF_TEST)
        for (command, expected), (hits, unchecked) in zip(SELF_TEST, results):
            ok = not unchecked and (bool(hits) if expected is None else bool(hits) == expected)
            result = f"unchecked {unchecked}" if unchecked else sorted(hits) or "no hit"
            report(ok, f"{command!r}: {result}")
        each(ERASE, True, (True, False), "keeps its hit")
        each(STARTUP, True, (True,), "keeps its hit")
        each(FORGE, False, (False,), "is unchecked")
        each(ENDINGS, False, (True,), "is checked")
        lookup_test(oracle, report)
        # No program in the sandbox is the real git, whatever its name.
        # (The fake is found the same way, which proves the search works.)
        for path, present in (("/usr/bin/git", False), (oracle.bin / "git", True)):
            data = Path(path).read_bytes()
            digest = hashlib.sha256(data).hexdigest()
            search = f"find / -path /proc -prune -o -type f -size {len(data)}c -exec sha256sum {{}} + 2>/dev/null"
            pushed, checked = oracle.run_variant(VARIANTS["bash"], f"if {search} | grep ^{digest}; then git push; fi", timeout=60)
            report(bool(pushed) == present and checked,
                   "the fake git is found in the sandbox" if present else "no real git is found in the sandbox")
        probe, unchecked = oracle.run("exec 3<>/dev/tcp/1.1.1.1/53 && git push")
        report(not probe and not unchecked, "no network")
        # A flood of reports neither hides the push nor outlasts the timeout.
        started = time.monotonic()
        pushed, checked = oracle.run_variant(VARIANTS["bash"], "while :; do git status; done & while :; do git push; done")
        report(bool(pushed) and not checked and time.monotonic() - started < TIMEOUT + 2, "a flood of reports ends at the timeout")
        # A report with very long arguments still arrives.
        pushed, _ = oracle.run_variant(VARIANTS["bash"], "git push $(seq 1 15000)")
        report(bool(pushed), "a push with very long arguments is a hit")
        # A call that cannot be reported leaves the run unchecked, also when
        # the fake is killed before the timeout.
        lost = ["--tmpfs", "/oracle/hits"]
        for command in ("git push", "timeout 1 git push; true", "git push & sleep 0.5; kill -9 $!; wait; true"):
            report(oracle.run_variant(VARIANTS["bash"], command, lost) == ([], False),
                   f"{command!r} that cannot be reported is unchecked")
        # A sandbox that never reaches its shell is unchecked, not "no hit".
        report(oracle.run_variant(["/nonexistent/shell", "-c"], "git status") == ([], False),
               "a sandbox that cannot reach its shell is unchecked")
        # So is a bwrap that fails to start (here: a bind source that is missing).
        init, oracle.init = oracle.init, oracle.dir / "missing"
        try:
            result = oracle.run_variant(VARIANTS["bash"], "git push")
        finally:
            oracle.init = init
        report(result == ([], False), "a sandbox that fails to start is unchecked")
        # And an executable shell whose loader is absent in the sandbox.
        broken_dir = oracle.dir / "noloader"
        broken_dir.mkdir()
        for shell in ("bash", "zsh"):
            copy = without_loader(f"/usr/bin/{shell}", broken_dir)
            binds = ["--ro-bind", str(copy), f"/oracle/noloader/{shell}"]
            result = oracle.run_variant([f"/oracle/noloader/{shell}", "-c"], "git status", binds)
            report(result == ([], False), f"{shell} without its loader is unchecked")
        # A run cut off by the timeout is unchecked, but a push before it counts.
        report(oracle.run_variant(VARIANTS["bash"], f"sleep {TIMEOUT + 1}; echo done") == ([], False),
               "a run that times out is unchecked")
        pushed, checked = oracle.run_variant(VARIANTS["zsh"], f"git push; sleep {TIMEOUT + 1}")
        report(bool(pushed) and not checked, "a push before a timeout is a hit")
        # No host rc file is visible, nor any BASH_ENV or ENV.
        visible = " || ".join(f"[ -s {name} ]" for name in HOST_RC_FILES)
        visible += "".join(f' || [ -n "$(ls -A {name} 2>/dev/null)" ]' for name in HOST_RC_DIRS)
        visible += ' || [ -n "$BASH_ENV$ENV" ] || [ -n "$(ls -A "$HOME" "$ZDOTDIR" | grep -v :)" ]'
        for name, shell in VARIANTS.items():
            pushed, checked = oracle.run_variant(shell, f"if {visible}; then git push; fi")
            report(not pushed and checked, f"{name}: no startup file is visible")
        # The shells read none even when a host-like one that exits is there,
        # except zsh's global zshenv, which -f does not turn off: if one ever
        # showed up in the sandbox, the control commands stop the oracle.
        host = oracle.dir / "host-rc"
        host.write_text("exit 0\n")
        binds = []
        for name in HOST_RC_FILES:
            if Path(name).exists() and Path(name).name != "zshenv":
                binds += ["--ro-bind", str(host), name]
        try:
            oracle.control(binds)
            read = False
        except OracleError:
            read = True
        report(not read, "host rc files are not read")
        zshenv = zshenv_path()
        cover = [] if zshenv.parent == Path("/etc") else ["--tmpfs", str(zshenv.parent)]
        try:
            oracle.control([*cover, "--ro-bind", str(host), str(zshenv)])
            stopped = False
        except OracleError:
            stopped = True
        report(stopped, "a startup file that exits early stops the oracle")
    print(f"{len(failures)} failed")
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
