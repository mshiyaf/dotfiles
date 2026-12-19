#!/usr/bin/env python3
"""Coding-agent usage, accounts, and live sessions as one JSON document.

  usage.py collect '<json config>'   print the snapshot
  usage.py sessions                  print live Herdr sessions only
  usage.py focus <hc-address>        show an agent terminal and raise the Herdr app

Config keys: cache_dir, force, codex_home.

Quota comes from the shared ai-usage snapshot.
Standard library only, so it runs under the system python3.
"""

from __future__ import annotations

import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

HOME = Path.home()
SEVEN_DAYS = 7 * 86400

# The shell's PATH lacks user tool directories.
os.environ["PATH"] = os.pathsep.join(
    [str(HOME / ".local/bin"), str(HOME / ".local/share/mise/shims"), os.environ.get("PATH", "/usr/bin")]
)


def now() -> float:
    return time.time()


def local_midnight() -> float:
    return datetime.now().astimezone().replace(hour=0, minute=0, second=0, microsecond=0).timestamp()


def parse_time(value) -> float | None:
    """ISO strings, epoch seconds, or epoch milliseconds."""
    if isinstance(value, (int, float)) and value > 0:
        return value / 1000 if value > 1e12 else float(value)
    if isinstance(value, str) and value:
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


def read_json(path: Path):
    try:
        with path.open() as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


def write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp-{os.getpid()}")
    with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644), "w") as fh:
        json.dump(data, fh)
    os.replace(tmp, path)


def claude_tokens_today(config_dir: Path, midnight: float, file_cache: dict) -> int:
    projects = config_dir / "projects"
    if not projects.is_dir():
        return 0
    total, seen = 0, set()
    for path in projects.rglob("*.jsonl"):
        try:
            st = path.stat()
        except OSError:
            continue
        if st.st_mtime < midnight:
            continue
        key = f"claude:{path}"
        hit = file_cache.get(key)
        if hit and hit["size"] == st.st_size and hit["mtime"] == st.st_mtime and hit["midnight"] == midnight:
            total += hit["tokens"]
            seen.update(hit["ids"])
            continue
        tokens, ids = 0, []
        try:
            with path.open(errors="replace") as fh:
                for line in fh:
                    if '"usage"' not in line or '"assistant"' not in line:
                        continue
                    try:
                        rec = json.loads(line)
                    except ValueError:
                        continue
                    ts = parse_time(rec.get("timestamp"))
                    msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
                    usage = msg.get("usage")
                    if ts is None or ts < midnight or not isinstance(usage, dict):
                        continue
                    # Streaming writes one line per content block with the same usage.
                    uid = f"{msg.get('id')}:{rec.get('requestId')}"
                    if uid in seen:
                        continue
                    seen.add(uid)
                    ids.append(uid)
                    tokens += sum(int(usage.get(k) or 0) for k in (
                        "input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
        except OSError:
            continue
        file_cache[key] = {"size": st.st_size, "mtime": st.st_mtime, "midnight": midnight, "tokens": tokens, "ids": ids}
        total += tokens
    return total


# ── Codex ────────────────────────────────────────────────────────────────────


def codex_scan_sessions(codex_home: Path, midnight: float, file_cache: dict) -> int:
    """Count today's Codex tokens from the session logs."""
    sessions = codex_home / "sessions"
    if not sessions.is_dir():
        return 0
    total = 0
    # Sessions live under their start date; a week back covers long-running ones.
    for path in sessions.glob("*/*/*/*.jsonl"):
        try:
            st = path.stat()
        except OSError:
            continue
        if st.st_mtime < midnight - SEVEN_DAYS:
            continue
        key = f"codex:{path}"
        hit = file_cache.get(key)
        if hit and hit["size"] == st.st_size and hit["mtime"] == st.st_mtime and hit["midnight"] == midnight:
            tokens = hit["tokens"]
        else:
            tokens, prev = 0, 0
            try:
                with path.open(errors="replace") as fh:
                    for line in fh:
                        if '"token_count"' not in line:
                            continue
                        try:
                            rec = json.loads(line)
                        except ValueError:
                            continue
                        payload = rec.get("payload") or {}
                        ts = parse_time(rec.get("timestamp"))
                        info = payload.get("info")
                        if not isinstance(info, dict):
                            continue
                        cur = int((info.get("total_token_usage") or {}).get("total_tokens") or 0)
                        # Totals are cumulative per session; count only today's growth.
                        if ts and ts >= midnight and cur > prev:
                            tokens += cur - prev
                        prev = max(prev, cur)
            except OSError:
                continue
            file_cache[key] = {"size": st.st_size, "mtime": st.st_mtime, "midnight": midnight, "tokens": tokens}
        total += tokens
    return total


def amp_providers() -> list:
    """Linked model providers (bring-your-own subscriptions and keys), in routing order."""
    try:
        out = subprocess.run(["amp", "config", "model-providers", "list", "--json"], capture_output=True, text=True, timeout=25).stdout
        rows = json.loads(out)
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return []
    providers = []
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict) or not row.get("id"):
            continue
        config = row.get("config") if isinstance(row.get("config"), dict) else {}
        providers.append({
            "id": str(row["id"]),
            "name": str(row.get("name") or ""),
            "type": str(row.get("type") or "").removeprefix("model_provider_"),
            "active": row.get("active") is True,
            "priority": row.get("priority"),
            # Older links lack accountEmail but are named "<email>'s subscription".
            "email": str(config.get("accountEmail") or next(iter(re.findall(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+", str(row.get("name") or ""))), "")).lower(),
        })
    providers.sort(key=lambda p: (p["priority"] if isinstance(p["priority"], int) else 99))
    return providers


# ── Live sessions (Herdr Core) ────────────────────────────────────────────────


HC_AGENT_ALIASES = {"claude-code": "claude", "cmd": "commandcode", "command-code": "commandcode", "agy": "antigravity"}
# hc reports the app an agent announces for itself (else the started program) and keeps the last status after
# a nested agent exits back to a shell, so only known agent programs are listed, whatever
# their status. An unknown program (any shell included) is never an agent.
HC_AGENTS = {
    "claude", "codex", "amp", "commandcode", "antigravity", "pi", "opencode",
    "gemini", "gemini-cli", "kimi", "kimi-code",
}
# Extra guard on the `hc get` foreground program.
HC_SHELLS = {"sh", "bash", "zsh", "fish", "dash", "ash", "ksh", "csh", "tcsh", "nu", "nushell", "elvish", "xonsh", "pwsh", "powershell"}
HC_STATUS = {"working": "working", "blocked": "blocked", "idle": "idle", "done": "done", "error": "error"}
SESSION_ORDER = {"blocked": 0, "error": 1, "working": 2, "idle": 3, "done": 4}
SESSION_POLL_BUDGET = 6


def local_output(*args: str, timeout: float = 5) -> str | None:
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=True).stdout
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


def local_json(*args: str, deadline: float | None = None):
    timeout = 5
    if deadline is not None:
        timeout = min(timeout, deadline - time.monotonic())
        if timeout <= 0:
            return None
    output = local_output(*args, timeout=timeout)
    if output is not None:
        try:
            return json.loads(output)
        except (ValueError, RecursionError):
            pass
    return None


def herdr_app_panes(layout) -> dict:
    try:
        return {
            terminal["terminal"]: terminal["pane"]
            for space in layout["spaces"]
            for tab in space["tabs"]
            for terminal in tab["terminals"]
            if isinstance(terminal["terminal"], str) and isinstance(terminal["pane"], str)
        }
    except (KeyError, TypeError):
        return {}


def hc_sessions(*, require_listing: bool = False, deadline: float | None = None) -> list:
    listing = local_json("hc", "ls", "--json", deadline=deadline)
    if not isinstance(listing, dict) or not isinstance(listing.get("terminals"), list):
        if require_listing:
            raise RuntimeError("could not list Herdr terminals")
        return []

    agents = []
    for row in listing["terminals"]:
        if not isinstance(row, dict) or row.get("state") != "live":
            continue
        address, agent, status = row.get("address"), row.get("agent"), row.get("status")
        if not isinstance(address, str) or not address or not isinstance(agent, str) or not agent:
            continue
        agent = HC_AGENT_ALIASES.get(agent, agent)
        if agent not in HC_AGENTS:
            continue
        status = HC_STATUS.get(status) if isinstance(status, str) else None
        agents.append((address, agent, status or "idle", row))

    if not agents:
        return []

    # Queued lookups share the same deadline as the listing on the fast poll path.
    with ThreadPoolExecutor(max_workers=8) as pool:
        layout = pool.submit(local_json, "herdr-app", "ls", deadline=deadline)
        app_status = pool.submit(local_json, "herdr-app", "status", deadline=deadline)
        details = [pool.submit(local_json, "hc", "get", address, deadline=deadline) for address, _, _, _ in agents]
    panes = herdr_app_panes(layout.result())
    current = app_status.result()
    current = current if isinstance(current, dict) else {}

    sessions = []
    for (address, agent, status, row), future in zip(agents, details):
        detail = future.result()
        detail = detail if isinstance(detail, dict) else {}
        if detail.get("state") == "finished":
            continue
        foreground = detail.get("foreground")
        if isinstance(foreground, dict) and foreground.get("name") in HC_SHELLS:
            continue
        cwd = foreground.get("cwd") if isinstance(foreground, dict) else None
        if not isinstance(cwd, str) or not cwd:
            cwd = row.get("cwd")
        cwd = cwd if isinstance(cwd, str) else ""
        title = detail.get("title") or row.get("name")
        where = row.get("where")
        detail_status = detail.get("status")
        msg = detail_status.get("msg") if isinstance(detail_status, dict) else None
        pane_id = panes.get(address, "")
        display_cwd = cwd
        home = str(HOME)
        if cwd == home or cwd.startswith(home + "/"):
            display_cwd = "~" + cwd[len(home):]
        session = {
            "address": address,
            "agent": agent,
            "title": title if isinstance(title, str) else "",
            "project": Path(cwd).name,
            "cwd": display_cwd,
            "status": status,
            "space": where.partition(" / ")[0].strip() if isinstance(where, str) else "",
            "msg": " ".join(msg.split())[:120].rstrip() if isinstance(msg, str) else "",
            "paneId": pane_id,
            "focused": current.get("agent") == address or bool(
                not current.get("agent") and pane_id and current.get("focused_pane") == pane_id
            ),
        }
        labels = detail.get("labels")
        if isinstance(labels, dict):
            for key in ("brief", "pool"):
                if isinstance(labels.get(key), str):
                    session[key] = labels[key]
        sessions.append(session)
    sessions.sort(key=lambda s: (SESSION_ORDER[s["status"]], s["project"]))
    return sessions


def launch_herdr_app() -> None:
    """Start a bare `herdr-app` fully detached, keeping no child handle."""
    setsid = shutil.which("setsid")
    if setsid:
        # `setsid -f` forks and returns at once, so the app is never our child.
        subprocess.run(
            [setsid, "-f", "herdr-app"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, check=True, timeout=5,
        )
        return
    if os.fork() == 0:
        try:
            os.setsid()
            if os.fork() == 0:
                null = os.open(os.devnull, os.O_RDWR)
                for fd in (0, 1, 2):
                    os.dup2(null, fd)
                os.execvp("herdr-app", ["herdr-app"])
        finally:
            os._exit(0)
    os.wait()


def herdr_app_running() -> bool:
    """True when an app process (a bare `herdr-app`, not a CLI call with arguments) exists."""
    me = os.getpid()
    try:
        entries = os.listdir("/proc")
    except OSError:
        return False
    for entry in entries:
        if not entry.isdigit() or int(entry) == me:
            continue
        try:
            argv = Path(f"/proc/{entry}/cmdline").read_bytes().split(b"\0")
        except OSError:
            continue
        if argv and argv[-1] == b"":
            argv.pop()
        if len(argv) == 1 and os.path.basename(argv[0]) == b"herdr-app":
            return True
    return False


@contextmanager
def launch_lock(deadline: float):
    """Serialise app launches across helper processes; yields False if the lock is not won in time."""
    base = os.environ.get("XDG_RUNTIME_DIR") or tempfile.gettempdir()
    try:
        handle = open(os.path.join(base, "noctalia-agents-herdr-app.lock"), "a")
    except OSError:
        yield False
        return
    with handle:
        locked = False
        while True:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                locked = True
                break
            except OSError:
                if time.monotonic() >= deadline:
                    break
                time.sleep(0.1)
        try:
            yield locked
        finally:
            if locked:
                fcntl.flock(handle, fcntl.LOCK_UN)


def app_up(deadline: float) -> bool:
    # A probe may not run past the deadline.
    remaining = deadline - time.monotonic()
    return remaining > 0 and local_output("herdr-app", "status", timeout=min(5, remaining)) is not None


def ensure_herdr_app(wait: float = 10.0) -> bool:
    """Start the Herdr app when it has no window, since `do` commands only reach a running one."""
    deadline = time.monotonic() + wait
    with launch_lock(deadline) as locked:
        if not locked:
            return False
        if app_up(deadline):
            return True
        # An app process that is still starting must not get a second launch.
        if not herdr_app_running():
            try:
                launch_herdr_app()
            except (OSError, subprocess.SubprocessError):
                return False
        while time.monotonic() < deadline:
            if app_up(deadline):
                return True
            time.sleep(max(0.0, min(0.25, deadline - time.monotonic())))
    return False


def focus(address: str) -> int:
    if not ensure_herdr_app():
        return 1
    # Agents can live outside the app's layout or lack status reporting.
    for command in ("agent.focus", "pane.focus", "terminal.peek"):
        if local_output("herdr-app", "do", command, "--terminal", address) is not None:
            break

    windows = local_json("niri", "msg", "-j", "windows")
    if isinstance(windows, list):
        for window in windows:
            if isinstance(window, dict) and window.get("app_id") == "herdr-app" and isinstance(window.get("id"), int):
                local_output("niri", "msg", "action", "focus-window", "--id", str(window["id"]))
                break
    return 0


# ── Entry point ──────────────────────────────────────────────────────────────


QUOTA_LABELS = {
    "5h": ("session", "Session"),
    "7d": ("weekly", "Weekly"),
    "7d Opus": ("weekly_opus", "Opus"),
    "7d Sonnet": ("weekly_sonnet", "Sonnet"),
    "monthly": ("period", "Monthly"),
    "daily": ("daily", "Daily"),
}


def milliseconds(value):
    return value / 1000 if isinstance(value, (int, float)) else None


def quota_status(error: str) -> str:
    if error in ("HTTP 401", "HTTP 403"):
        return "signin"
    if error == "HTTP 429":
        return "limited"
    if error == "not logged in":
        return "missing"
    if error == "login expired":
        return "expired"
    if error == "usage request failed":
        return "offline"
    return "error" if error else "ok"


def quota_window(row: dict, pool: dict) -> dict | None:
    used = row.get("used")
    limit = row.get("limit")
    if not isinstance(used, (float, int)) or not 0 <= used <= 1 or not isinstance(limit, str):
        return None
    if limit in ("7d Opus", "7d Sonnet") and used == 0:
        return None
    wid, label = QUOTA_LABELS.get(limit, (limit, limit))
    if pool["agent"] == "Codex":
        wid = row.get("id") or ("primary" if limit == "5h" else "secondary")
        label = "Weekly" if (row.get("windowMs") or 0) >= 86_400_000 else "Session"
    elif pool["agent"] == "CommandCode" and limit == "5h":
        wid = "fiveHour"
    return {
        "id": wid, "label": label, "used": used * 100,
        "resetsAt": milliseconds(row.get("resetAt")), "duration": milliseconds(row.get("windowMs")),
        "elapsed": row.get("elapsed"), "ahead": row.get("ahead"), "resetSoon": row.get("resetSoon"),
        "resetsInMs": row.get("resetsInMs"), "pace": pool.get("pace", "unknown"),
        "stale": row.get("stale") is True,
    }


def quota_entry(profile="", label="", active=False, email="") -> dict:
    return {
        "profile": profile, "label": label, "active": active, "email": email,
        "status": "ok", "plan": "", "pace": "unknown", "stale": False, "windows": [], "resets": None, "fetchedAt": None,
    }


def claude_plan_label(plan: str) -> str:
    return {"max_20x": "Max 20x", "max_5x": "Max 5x"}.get(plan, plan.capitalize())


def apply_quota(entry: dict, pool: dict) -> None:
    claude_plan = pool.get("plan") if pool["agent"] == "Claude" else None
    if isinstance(claude_plan, str) and claude_plan:
        entry["plan"] = claude_plan_label(claude_plan)
    rows = pool["rows"]
    for index, row in enumerate(rows):
        note = row.get("note")
        error = row.get("lastError") or (note if row.get("limit") == "-" else None)
        if isinstance(error, str) and error:
            entry["status"] = quota_status(error)
        if row.get("stale"):
            entry["stale"] = True
        fetched_at = milliseconds(row.get("fetchedAt"))
        if fetched_at is not None:
            entry["fetchedAt"] = max(entry["fetchedAt"] or 0, fetched_at)
        resets = row.get("freeResets")
        if isinstance(resets, dict):
            entry["resets"] = {"available": resets.get("available"),
                               "nextExpiresAt": milliseconds(resets.get("nextExpiresAt"))}
        w = quota_window(row, pool)
        if w is not None:
            entry["windows"].append(w)
            if pool["pool"] in ("default", "agent", "daily") and index == pool.get("binding"):
                entry["binding"] = w["id"]
        if isinstance(note, str) and not error:
            if pool["agent"] == "Claude" and not claude_plan:
                entry["plan"] = claude_plan_label(note)
            elif pool["agent"] == "Codex":
                entry["plan"] = note
            elif pool["agent"] in ("Amp", "CommandCode"):
                balance = re.fullmatch(r"\$(-?\d+(?:\.\d+)?) (?:left|credits)", note)
                if balance:
                    entry["balance"] = float(balance[1])
                elif pool["agent"] == "Amp" and pool["pool"] == "agent":
                    entry["plan"] = note.partition(":")[0]
    if pool["pool"] in ("default", "agent", "daily"):
        entry["pace"] = pool.get("pace", "unknown")


def quota_sections(pools: list, providers: list, codex_installed: bool) -> dict:
    accounts = {"Claude": {}, "Codex": {}}
    amp = None
    commandcode = None
    opencode = None
    for raw in pools:
        pool = {"pool": "default", **raw}
        agent, name = pool["agent"], pool["pool"]
        if agent in accounts:
            account = pool.get("account", "default")
            profile = "" if account == "default" else account
            label = profile.replace("-", " ").replace("_", " ").title()
            entry = accounts[agent].setdefault(account, quota_entry(
                profile, label, pool.get("active") is True, pool.get("email", ""),
            ))
        elif agent == "Amp" and name in ("default", "agent", "daily", "credits"):
            if name == "default" and pool["rows"] and pool["rows"][0].get("lastError") == "amp not found":
                continue
            if amp is None:
                amp = quota_entry()
            entry = amp
        elif agent == "CommandCode":
            if pool["rows"] and pool["rows"][0].get("lastError") == "not logged in":
                continue
            if commandcode is None:
                commandcode = quota_entry()
            entry = commandcode
        elif agent == "OpenCode Go":
            if pool["rows"] and pool["rows"][0].get("lastError") == "not logged in":
                continue
            if opencode is None:
                opencode = quota_entry()
            entry = opencode
        else:
            continue
        apply_quota(entry, pool)
    if amp is not None or providers:
        amp = amp or quota_entry()
        amp["providers"] = providers

    def section(agent):
        entries = [entry for _, entry in sorted(accounts[agent].items())]
        for entry in entries:
            entry["windows"].sort(key=lambda w: w["id"] not in ("session", "primary"))
        return {"accounts": entries, "managed": any(entry["profile"] for entry in entries)}

    return {
        "claude": section("Claude"),
        "codex": {**section("Codex"), "installed": codex_installed or bool(accounts["Codex"])},
        "amp": amp,
        "commandcode": commandcode,
        "opencode": opencode,
    }


def read_quota(ctx) -> list | None:
    args = ["ai-usage", "--json"]
    if ctx.force:
        args.append("--refresh")
    try:
        with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
                              env={**os.environ, "CODEX_HOME": str(ctx.codex_home)}) as proc:
            try:
                output, _ = proc.communicate(timeout=45)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.communicate(timeout=1)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.communicate()
                return None
            if proc.returncode:
                return None
        data = json.loads(output)
    except (OSError, ValueError, RecursionError):
        return None
    if not isinstance(data, list) or any(
        not isinstance(pool, dict) or not isinstance(pool.get("agent"), str)
        or not isinstance(pool.get("account", ""), str) or not isinstance(pool.get("pool", ""), str)
        or not isinstance(pool.get("rows"), list) or not all(isinstance(row, dict) for row in pool["rows"])
        for pool in data
    ):
        return None
    return data


class Context:
    def __init__(self, cfg: dict):
        cache_dir = Path(os.path.expanduser(cfg.get("cache_dir") or "~/.cache/noctalia-agents"))
        cache_dir.mkdir(parents=True, exist_ok=True)
        self.cache_dir = cache_dir
        self.force = bool(cfg.get("force"))
        self.codex_home = Path(os.path.expanduser(cfg.get("codex_home") or "~/.codex"))


def collect(cfg: dict) -> dict:
    ctx = Context(cfg)
    midnight = local_midnight()
    file_cache_path = ctx.cache_dir / "token-files.json"
    file_cache = read_json(file_cache_path)
    file_cache = file_cache if isinstance(file_cache, dict) else {}

    claude_tokens = claude_tokens_today(HOME / ".claude", midnight, file_cache)
    codex_tokens = codex_scan_sessions(ctx.codex_home, midnight, file_cache)

    with ThreadPoolExecutor(max_workers=3) as pool:
        quota = pool.submit(read_quota, ctx)
        providers = pool.submit(amp_providers)
        sessions = pool.submit(hc_sessions)
        data = quota.result()
        snapshot = {
            **quota_sections(data or [], providers.result(), ctx.codex_home.is_dir()),
            "generatedAt": now(),
            "tokensToday": {"total": claude_tokens + codex_tokens, "claude": claude_tokens, "codex": codex_tokens},
            "quotaError": "Quota unavailable" if data is None else "",
            "sessions": sessions.result(),
        }

    try:
        write_json(file_cache_path, {k: v for k, v in file_cache.items() if v.get("midnight") == midnight})
    except OSError:
        pass
    return snapshot


def main() -> int:
    command = sys.argv[1] if len(sys.argv) > 1 else "collect"
    if command == "focus" and len(sys.argv) > 2:
        return focus(sys.argv[2])
    if command == "sessions":
        deadline = time.monotonic() + SESSION_POLL_BUDGET
        try:
            sessions = hc_sessions(require_listing=True, deadline=deadline)
            if time.monotonic() >= deadline:
                raise RuntimeError("Herdr session poll timed out")
        except RuntimeError as exc:
            json.dump({"sessions": []}, sys.stdout)
            print(exc, file=sys.stderr)
            return 1
        json.dump({"sessions": sessions}, sys.stdout)
        return 0
    try:
        cfg = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except ValueError:
        cfg = {}
    json.dump(collect(cfg), sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main())
