"""Publish push guard reports in a private scratch directory.

Reports name commands, so they must stay in a private scratch directory and
never land where `git add` could pick them up. The destination directory is
opened once (no symlink as its last component) and every check and write goes
through that descriptor, so the directory cannot be swapped between the check
and the write. The check runs before creating the temporary file and again
before publishing it, so a directory moved into a checkout is refused.
"""

import os
from pathlib import Path
import secrets
import subprocess


REPO = Path(__file__).resolve().parents[1]


class ReportError(ValueError):
    pass


class ReportDir:
    """The directory of a new report, held open from the check to the write."""

    def __init__(self, report):
        report = Path(report)
        self.name = report.name
        if self.name in ("", ".", "..") or str(report).endswith("/"):
            raise ReportError("the report must name a file")
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
        try:
            self.fd = os.open(report.parent, flags)
        except OSError as error:
            raise ReportError(
                f"cannot open the report directory ({error.strerror}); it must exist and not be a symlink"
            ) from None
        try:
            if self._inside_checkout():
                raise ReportError("the report must be outside any Git checkout (use a scratch directory)")
            if self._exists(self.name):
                raise ReportError("the report already exists")
        except BaseException:
            os.close(self.fd)
            raise

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        os.close(self.fd)

    def _exists(self, name):
        try:
            os.stat(name, dir_fd=self.fd, follow_symlinks=False)
        except FileNotFoundError:
            return False
        return True

    def _inside_checkout(self):
        """True if the open directory is inside a Git work tree, this one included.

        Its current place comes from the descriptor: the kernel's path for it,
        and its ancestors walked through ".." and compared with the checkout by
        device and inode, which holds even if a path has been renamed.
        """
        here = Path(os.readlink(f"/proc/self/fd/{self.fd}"))
        if here == REPO or REPO in here.parents:
            return True
        repo = os.stat(REPO)
        current = os.dup(self.fd)
        found_git_marker = False
        try:
            while True:
                st = os.fstat(current)
                if (st.st_dev, st.st_ino) == (repo.st_dev, repo.st_ino):
                    return True
                if not found_git_marker:
                    try:
                        os.stat(".git", dir_fd=current, follow_symlinks=False)
                    except FileNotFoundError:
                        pass
                    else:
                        found_git_marker = True
                parent = os.open("..", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=current)
                up = os.fstat(parent)
                os.close(current)
                current = parent
                if (up.st_dev, up.st_ino) == (st.st_dev, st.st_ino):
                    break
        finally:
            os.close(current)
        if not found_git_marker:
            return False
        # Git runs in the open directory itself (/dev/fd/N), not a path to it.
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env["GIT_DISCOVERY_ACROSS_FILESYSTEM"] = "1"
        try:
            probe = subprocess.run(
                ["git", "-C", f"/dev/fd/{self.fd}", "rev-parse", "--is-inside-work-tree"],
                env=env, capture_output=True, pass_fds=(self.fd,), timeout=5,
            )
        except (OSError, subprocess.TimeoutExpired):
            raise ReportError("Git could not verify the report directory is outside a checkout") from None
        verdict = probe.stdout.strip()
        if probe.returncode or probe.stderr or verdict not in (b"true", b"false"):
            raise ReportError("Git could not verify the report directory is outside a checkout")
        return verdict == b"true"

    def publish(self, text):
        """Write the complete report (mode 0600), never over an existing file.

        The text goes to a new temporary file in the directory first and is
        linked to the report name only when complete, after the directory's
        place is checked again.
        """
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
        temp = f".{self.name}.{secrets.token_hex(8)}.tmp"
        if self._inside_checkout():
            raise ReportError("the report directory moved into a Git checkout")
        fd = os.open(temp, flags, 0o600, dir_fd=self.fd)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(text)
                f.flush()
                os.fsync(f.fileno())
            if self._inside_checkout():
                raise ReportError("the report directory moved into a Git checkout")
            try:
                os.link(temp, self.name, src_dir_fd=self.fd, dst_dir_fd=self.fd, follow_symlinks=False)
            except FileExistsError:
                raise ReportError("the report already exists") from None
        finally:
            os.unlink(temp, dir_fd=self.fd)


def self_test():
    """Check for moves into a checkout before writing and before publishing."""
    import sys
    import tempfile
    from unittest.mock import patch

    global REPO
    failures = []
    with tempfile.TemporaryDirectory(prefix="push-guard-report-") as scratch:
        scratch = Path(scratch)
        env = {"PATH": "/usr/bin", "HOME": str(scratch), "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull}
        for name in ("checkout", "other"):
            subprocess.run(["git", "init", "-q", str(scratch / name)], env=env, check=True)
        real_repo, REPO = REPO, scratch / "checkout"
        try:
            for label, into, during_write in (
                ("stays outside", None, False),
                ("moved into the checkout before writing", scratch / "checkout" / "moved", False),
                ("moved into another work tree before writing", scratch / "other" / "moved", False),
                ("moved into a work tree while writing", scratch / "other" / "moved", True),
            ):
                directory = scratch / "reports"
                directory.mkdir()
                report = ReportDir(directory / "report.json")
                with report:
                    if into is not None and not during_write:
                        directory.rename(into)
                    fsync = os.fsync

                    def sync_and_move(fd):
                        fsync(fd)
                        if during_write:
                            directory.rename(into)

                    with patch.object(os, "open", wraps=os.open) as opened, patch.object(os, "fsync", sync_and_move):
                        try:
                            report.publish("{}\n")
                            refused = False
                        except ReportError:
                            refused = True
                    created = any(call.args[1] & os.O_CREAT for call in opened.call_args_list)
                contents = sorted(path.name for path in (into or directory).iterdir())
                ok = (
                    refused == (into is not None)
                    and created == (into is None or during_write)
                    and contents == ([] if refused else ["report.json"])
                )
                print(f"{'ok' if ok else 'FAIL'}  a report directory that {label}: {'refused' if refused else 'written'}")
                if not ok:
                    failures.append(label)
                subprocess.run(["rm", "-rf", "--", str(into or directory)], check=True)

            damaged = scratch / "damaged"
            damaged.mkdir()
            (damaged / ".git").write_text("invalid Git metadata\n", encoding="utf-8")
            try:
                with ReportDir(damaged / "report.json") as report:
                    report.publish("{}\n")
            except ReportError as error:
                refused = str(error).startswith("Git could not verify")
            else:
                refused = False
            ok = refused and sorted(p.name for p in damaged.iterdir()) == [".git"]
            print(f"{'ok' if ok else 'FAIL'}  a failing Git probe refuses the report")
            if not ok:
                failures.append("failing Git probe")
        finally:
            REPO = real_repo
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    self_test()
