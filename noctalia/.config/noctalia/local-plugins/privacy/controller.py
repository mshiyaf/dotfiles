# /// script
# requires-python = ">=3.11"
# dependencies = ["tomlkit==0.13.3"]
# ///
"""Reversible clipboard/media privacy, USB camera blocking and desktop mic mute."""

import argparse
import fcntl
import json
import os
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path

import tomlkit

PLUGIN = "mshiyaf/privacy"
ALL_PLAYERS = "org.mpris.MediaPlayer2."
STATE = (
    Path(
        os.environ.get("NOCTALIA_STATE_HOME")
        or os.environ.get("XDG_STATE_HOME")
        or Path.home() / ".local/state"
    )
    / "noctalia"
)
SETTINGS = STATE / "settings.toml"
RECOVERY = STATE / "privacy.json"
FIELDS = (("shell", "clipboard_enabled"), ("shell", "mpris", "blacklist"))
CAMERA = Path(__file__).resolve().with_name("camera.py")


def run(*args):
    result = subprocess.run(
        args, capture_output=True, text=True, check=True, timeout=20
    )
    if result.stdout.startswith("error:"):
        raise RuntimeError(result.stdout.strip())
    return result.stdout


def camera(action):
    command = ["/usr/bin/python3", "-I", str(CAMERA), action]
    if action != "status":
        command.insert(0, "pkexec")
    result = subprocess.run(
        command, capture_output=True, text=True, check=False, timeout=45
    )
    if result.returncode:
        raise RuntimeError(
            result.stdout.strip()
            or result.stderr.strip()
            or "Camera authorization cancelled"
        )
    response = json.loads(result.stdout)
    if not response.get("ok"):
        raise RuntimeError(response.get("error", "Camera operation failed"))
    return response


def microphones():
    sources = []
    for node in json.loads(run("pw-dump")):
        info = node.get("info") or {}
        props = info.get("props") or {}
        if props.get("media.class") not in ("Audio/Source", "Audio/Source/Virtual"):
            continue
        mute = next(
            (p["mute"] for p in info.get("params", {}).get("Props", []) if "mute" in p),
            None,
        )
        if type(mute) is not bool:
            raise RuntimeError(
                f"Cannot determine microphone mute state: {props.get('node.name')}"
            )
        sources.append({"id": node["id"], "name": props["node.name"], "muted": mute})
    return sources


def mute_microphones(recovery):
    sources = microphones()
    saved = recovery.setdefault("microphones", {})
    new_sources = any(source["name"] not in saved for source in sources)
    for source in sources:
        saved.setdefault(source["name"], source["muted"])
    # Save original mutes before changing any input, including newly plugged-in mics.
    if new_sources:
        atomic_write(RECOVERY, json.dumps(recovery))
    for source in sources:
        if not source["muted"]:
            run("wpctl", "set-mute", str(source["id"]), "1")


def restore_microphones(saved):
    remaining = dict(saved)
    if remaining:
        for source in microphones():
            if source["name"] in remaining:
                muted = remaining.pop(source["name"])
                if source["muted"] != muted:
                    run("wpctl", "set-mute", str(source["id"]), "1" if muted else "0")
    return remaining


def atomic_write(path, text):
    # Preserve a settings symlink, matching Noctalia's own writer.
    path = path.resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            file.write(text)
            file.flush()
            os.fsync(file.fileno())
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def get(document, path):
    for key in path:
        if key not in document:
            return None
        document = document[key]
    return document


def put(document, path, value):
    for key in path[:-1]:
        if key not in document:
            document[key] = tomlkit.table()
        document = document[key]
    if value is None:
        document.pop(path[-1], None)
    else:
        document[path[-1]] = value


def other_recorder_running():
    for process in Path("/proc").glob("[0-9]*"):
        try:
            if process.stat().st_uid != os.getuid():
                continue
            args = (process / "cmdline").read_bytes().split(b"\0")
            if (
                args
                and Path(os.fsdecode(args[0])).name == "wl-paste"
                and b"--watch" in args
                and any(b"cliphist" in arg for arg in args)
            ):
                return True
        except (FileNotFoundError, PermissionError, ProcessLookupError):
            continue
    return False


def status(recovery):
    config = tomllib.loads(run("noctalia", "config", "export", "full"))
    enabled = recovery.get("enabled", False)
    camera_blocked = camera("status")["blocked"]
    mic_muted = all(source["muted"] for source in microphones())
    protected = (
        enabled
        and camera_blocked
        and mic_muted
        and get(config, FIELDS[0]) is False
        and ALL_PLAYERS in (get(config, FIELDS[1]) or [])
        and not other_recorder_running()
    )
    return {
        "ok": True,
        "enabled": enabled,
        "protected": protected,
        "camera_blocked": camera_blocked,
        "microphones_muted": mic_muted,
        "error": "Privacy incomplete: check camera block, microphone mute, clipboard settings and other recorders"
        if enabled and not protected
        else "",
    }


def read_settings():
    return tomlkit.parse(SETTINGS.read_text() if SETTINGS.exists() else "")


def apply(action, recovery):
    if action == "status":
        if recovery.get("enabled"):
            mute_microphones(recovery)
        elif recovery.get("microphones"):
            remaining = restore_microphones(recovery["microphones"])
            if remaining != recovery["microphones"]:
                recovery["microphones"] = remaining
                atomic_write(RECOVERY, json.dumps(recovery))
        return status(recovery)
    enabled = recovery.get("enabled", False)
    desired = not enabled if action == "toggle" else action == "on"
    if not desired and not enabled:
        return status(recovery)
    if desired and other_recorder_running():
        raise RuntimeError(
            "Stop the redundant wl-paste/cliphist recorder before enabling privacy"
        )
    if desired:
        if not enabled:
            document = read_settings()
            recovery = {
                "enabled": True,
                "saved": [get(document, path) for path in FIELDS],
                "settings_applied": False,
                "microphones": recovery.get("microphones", {}),
            }
            # Write recovery first so a failed reload/restart never loses original settings.
            atomic_write(RECOVERY, json.dumps(recovery))
        if not camera("status")["blocked"]:
            try:
                camera("on")
            except (OSError, RuntimeError, subprocess.SubprocessError):
                # Cancelling the prompt before any change is not a private session.
                if not camera("status").get("managed") and not recovery.get(
                    "settings_applied", True
                ):
                    recovery["enabled"] = False
                    atomic_write(RECOVERY, json.dumps(recovery))
                raise
        mute_microphones(recovery)
        document = read_settings()
        put(document, FIELDS[0], False)
        put(document, FIELDS[1], [ALL_PLAYERS])
    else:
        config = tomllib.loads(run("noctalia", "config", "export", "full"))
        applied = recovery.get("settings_applied", True)
        if applied and get(config, FIELDS[0]) is not False:
            raise RuntimeError(
                "History was enabled externally. Turn privacy on again before leaving it safely"
            )
        # Authenticate BEFORE clearing the live copy. A copy made while the prompt
        # is open must not slip into saved history when retention resumes.
        if camera("status").get("managed"):
            camera("off")
        missing = restore_microphones(recovery.get("microphones", {}))
        # Disabled history retains one live item in memory. Clear that item BEFORE
        # restoring retention, otherwise it gets merged into the saved history.
        # Own an empty selection: --clear alone lets Noctalia reclaim the old copy.
        # wl-copy's background selection owner must not retain capture pipes.
        document = read_settings()
        if applied:
            subprocess.run(
                ["wl-copy", "--type", "text/plain", ""],
                check=True,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=20,
            )
            run("noctalia", "msg", "clipboard-clear")
            for path, value in zip(FIELDS, recovery["saved"], strict=True):
                put(document, path, value)
    put(document, ("plugin_settings", PLUGIN, "private_mode"), desired)
    # Closing drops the Media tab's cached title/art before filtering players.
    run("noctalia", "msg", "panel-close")
    if desired:
        recovery["settings_applied"] = True
        atomic_write(RECOVERY, json.dumps(recovery))
    atomic_write(SETTINGS, tomlkit.dumps(document))
    run("noctalia", "msg", "config-reload")
    if not desired:
        recovery = {"enabled": False, "microphones": missing}
        atomic_write(RECOVERY, json.dumps(recovery))
    result = status(recovery)
    if desired and not result["protected"]:
        raise RuntimeError(result["error"])
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("status", "on", "off", "toggle"))
    parser.add_argument(
        "--tile", action="store_true", help="Emit a compact shortcut state"
    )
    args = parser.parse_args()
    STATE.mkdir(parents=True, exist_ok=True)
    with (STATE / "privacy.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        recovery = (
            json.loads(RECOVERY.read_text())
            if RECOVERY.exists()
            else {"enabled": False}
        )
        try:
            result = apply(args.action, recovery)
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
            recovery = (
                json.loads(RECOVERY.read_text()) if RECOVERY.exists() else recovery
            )
            result = {
                "ok": False,
                "enabled": recovery.get("enabled", False),
                "protected": False,
                "error": str(error),
            }
        if args.tile:
            message = " ".join(result["error"].splitlines())[:250]
            print(f"{int(result['enabled'])} {int(result['protected'])} {message}")
        else:
            print(json.dumps(result))
        return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
