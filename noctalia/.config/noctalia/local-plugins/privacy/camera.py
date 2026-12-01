"""USB webcam driver block. Only on/off require a PolicyKit administrator prompt.

No passwordless policy is installed. No caller-supplied paths or commands are used.
The block lasts until off or reboot, and also prevents normal hotplug autoloading.
"""

import argparse
import fcntl
import json
import os
import subprocess
from pathlib import Path

RULE = Path("/run/modprobe.d/noctalia-privacy-camera.conf")
RULE_TEXT = "# Noctalia Desktop Privacy\ninstall uvcvideo /usr/bin/false\n"
STATE = Path("/run/noctalia-privacy-camera")
MODULE = Path("/sys/module/uvcvideo")
DRIVER = Path("/sys/bus/usb/drivers/uvcvideo")


def blocked():
    return (
        RULE.exists()
        and RULE.read_text() == RULE_TEXT
        and not MODULE.exists()
        and not any(Path("/sys/class/video4linux").glob("video*"))
    )


def change(action):
    if os.geteuid() != 0:
        raise RuntimeError("Camera blocking requires administrator authorization")
    STATE.mkdir(mode=0o700, exist_ok=True)
    with (STATE / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        saved = STATE / "saved.json"
        if RULE.exists() and RULE.read_text() != RULE_TEXT:
            raise RuntimeError(f"Refusing to overwrite {RULE}")
        if action == "on":
            # Refuse to claim protection for a camera using another driver.
            for video in Path("/sys/class/video4linux").glob("video*"):
                if (video / "device/driver/module").resolve().name != "uvcvideo":
                    raise RuntimeError(f"Unsupported camera driver: {video.name}")
            if not saved.exists():
                saved.write_text(
                    json.dumps(
                        {
                            "loaded": MODULE.exists(),
                            "interfaces": [
                                p.name for p in DRIVER.glob("*:*") if p.is_symlink()
                            ],
                        }
                    )
                )
            RULE.parent.mkdir(exist_ok=True)
            RULE.write_text(RULE_TEXT)
            # Unbinding also stops an application that already has the camera open.
            for interface in DRIVER.glob("*:*"):
                if interface.is_symlink():
                    (DRIVER / "unbind").write_text(interface.name)
            if MODULE.exists():
                subprocess.run(["/usr/bin/rmmod", "uvcvideo"], check=True, timeout=15)
            if not blocked():
                raise RuntimeError(
                    "Camera driver is still available; privacy is incomplete"
                )
        elif saved.exists():
            previous = json.loads(saved.read_text())
            if previous["loaded"]:
                subprocess.run(
                    ["/usr/bin/modprobe", "--ignore-install", "uvcvideo"],
                    check=True,
                    timeout=15,
                )
                # Recover even after a partial unload failure left the module loaded.
                for name in previous["interfaces"]:
                    if (Path("/sys/bus/usb/devices") / name).exists() and not (
                        DRIVER / name
                    ).exists():
                        (DRIVER / "bind").write_text(name)
            RULE.unlink(missing_ok=True)
            saved.unlink()
        elif RULE.exists():
            raise RuntimeError(
                "Camera recovery state is missing; refusing an unsafe restore"
            )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("on", "off", "status"))
    action = parser.parse_args().action
    try:
        if action != "status":
            change(action)
        print(json.dumps({"ok": True, "blocked": blocked(), "managed": RULE.exists()}))
        return 0
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(json.dumps({"ok": False, "blocked": False, "error": str(error)}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
