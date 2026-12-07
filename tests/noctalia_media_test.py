"""Media-key transport contract, with disposable noctalia and D-Bus doubles."""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts/.local/bin/noctalia-media"

NOCTALIA = """#!/usr/bin/env python3
import json, os, sys
with open(os.environ["NOCTALIA_TEST_NOCTALIA_LOG"], "a") as handle:
    handle.write(json.dumps(sys.argv[1:]) + "\\n")
sys.exit(int(os.environ.get("NOCTALIA_TEST_NOCTALIA_EXIT", "0")))
"""

DBUS = '''"""Minimal dbus stand-in that records which player, path, and method were used."""
import json
import os

PLAYER_INTERFACE = "org.mpris.MediaPlayer2.Player"
PROPERTIES_INTERFACE = "org.freedesktop.DBus.Properties"
OBJECT_PATH = "/org/mpris/MediaPlayer2"


class DBusException(Exception):
    pass


def _fixture():
    with open(os.environ["NOCTALIA_TEST_DBUS_FIXTURE"]) as handle:
        return json.load(handle)


def _record(*entry):
    with open(os.environ["NOCTALIA_TEST_DBUS_CALLS"], "a") as handle:
        handle.write(json.dumps(list(entry)) + "\\n")


class _Player:
    def __init__(self, name, config):
        self.name = name
        self.config = config

    def Get(self, interface, prop, dbus_interface=None):
        _record("Get", self.name, interface, prop, dbus_interface)
        if (interface, prop, dbus_interface) != (
            PLAYER_INTERFACE,
            "PlaybackStatus",
            PROPERTIES_INTERFACE,
        ):
            raise DBusException("unexpected property read")
        if self.config.get("error"):
            raise DBusException(self.name)
        return self.config["status"]

    def get_dbus_method(self, method, interface):
        _record("get_dbus_method", self.name, method, interface)
        if interface != PLAYER_INTERFACE:
            raise DBusException("unexpected method interface")

        def call():
            _record("call", self.name, method)

        return call


class _Bus:
    def list_names(self):
        return _fixture()["names"]

    def get_object(self, name, path):
        _record("get_object", name, path)
        if path != OBJECT_PATH:
            raise DBusException("unexpected object path")
        config = _fixture()["players"].get(name)
        if config is None:
            raise DBusException(name)
        return _Player(name, config)


def SessionBus():
    _record("SessionBus")
    return _Bus()
'''


class NoctaliaMediaTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.state = root / "state"
        self.bin = root / "bin"
        self.modules = root / "modules"
        for directory in (self.bin, self.modules):
            directory.mkdir()
        executable = self.bin / "noctalia"
        executable.write_text(NOCTALIA)
        executable.chmod(0o755)
        (self.modules / "dbus.py").write_text(DBUS)
        self.noctalia_log = root / "noctalia.log"
        self.dbus_log = root / "dbus.log"
        self.dbus_fixture = root / "dbus.json"
        pythonpath = [str(self.modules)]
        if os.environ.get("PYTHONPATH"):
            pythonpath.append(os.environ["PYTHONPATH"])
        self.enterContext(
            patch.dict(
                os.environ,
                {
                    "NOCTALIA_STATE_HOME": str(self.state),
                    "PATH": f"{self.bin}:{os.environ['PATH']}",
                    "PYTHONPATH": os.pathsep.join(pythonpath),
                    "NOCTALIA_TEST_NOCTALIA_LOG": str(self.noctalia_log),
                    "NOCTALIA_TEST_DBUS_CALLS": str(self.dbus_log),
                    "NOCTALIA_TEST_DBUS_FIXTURE": str(self.dbus_fixture),
                },
            )
        )

    def settings(self, private):
        directory = self.state / "noctalia"
        directory.mkdir(parents=True)
        (directory / "settings.toml").write_text(
            '[plugin_settings."mshiyaf/privacy"]\nprivate_mode = %s\n'
            % ("true" if private else "false")
        )

    def players(self, names, configs):
        self.dbus_fixture.write_text(json.dumps({"names": names, "players": configs}))

    def trigger(self, action):
        return subprocess.run(
            [str(SCRIPT), action],
            env=dict(os.environ),
            text=True,
            capture_output=True,
        )

    def noctalia_calls(self):
        if not self.noctalia_log.exists():
            return []
        return [json.loads(line) for line in self.noctalia_log.read_text().splitlines()]

    def dbus_calls(self):
        if not self.dbus_log.exists():
            return []
        return [json.loads(line) for line in self.dbus_log.read_text().splitlines()]

    def transport(self):
        return [call for call in self.dbus_calls() if call[0] == "call"]

    def properties_read(self):
        return [call[3] for call in self.dbus_calls() if call[0] == "Get"]

    def object_paths(self):
        return [call[2] for call in self.dbus_calls() if call[0] == "get_object"]

    def test_without_settings_runs_noctalia(self):
        result = self.trigger("next")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.noctalia_calls(), [["msg", "media", "next"]])
        self.assertEqual(self.dbus_calls(), [])

    def test_private_mode_off_runs_noctalia(self):
        self.settings(private=False)
        result = self.trigger("previous")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.noctalia_calls(), [["msg", "media", "previous"]])
        self.assertEqual(self.dbus_calls(), [])

    def test_noctalia_exit_code_is_passed_through(self):
        with patch.dict(os.environ, {"NOCTALIA_TEST_NOCTALIA_EXIT": "3"}):
            result = self.trigger("next")
        self.assertEqual(result.returncode, 3)
        self.assertEqual(self.noctalia_calls(), [["msg", "media", "next"]])

    def test_private_mode_prefers_a_playing_player(self):
        self.settings(private=True)
        self.players(
            ["org.mpris.MediaPlayer2.alpha", "org.mpris.MediaPlayer2.zulu"],
            {
                "org.mpris.MediaPlayer2.alpha": {"status": "Paused"},
                "org.mpris.MediaPlayer2.zulu": {"status": "Playing"},
            },
        )
        result = self.trigger("next")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(
            self.transport(), [["call", "org.mpris.MediaPlayer2.zulu", "Next"]]
        )
        self.assertEqual(self.noctalia_calls(), [])
        self.assertEqual(
            self.object_paths(), ["/org/mpris/MediaPlayer2", "/org/mpris/MediaPlayer2"]
        )
        self.assertEqual(
            [call[3] for call in self.dbus_calls() if call[0] == "get_dbus_method"],
            ["org.mpris.MediaPlayer2.Player"],
        )

    def test_private_mode_falls_back_to_the_first_player_by_name(self):
        self.settings(private=True)
        self.players(
            ["org.mpris.MediaPlayer2.zulu", "org.mpris.MediaPlayer2.alpha"],
            {
                "org.mpris.MediaPlayer2.alpha": {"status": "Paused"},
                "org.mpris.MediaPlayer2.zulu": {"status": "Stopped"},
            },
        )
        result = self.trigger("next")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(
            self.transport(), [["call", "org.mpris.MediaPlayer2.alpha", "Next"]]
        )

    def test_each_action_maps_to_an_mpris_method(self):
        self.settings(private=True)
        self.players(
            ["org.mpris.MediaPlayer2.player"],
            {"org.mpris.MediaPlayer2.player": {"status": "Playing"}},
        )
        for action, method in (
            ("next", "Next"),
            ("previous", "Previous"),
            ("toggle", "PlayPause"),
        ):
            with self.subTest(action=action):
                self.dbus_log.unlink(missing_ok=True)
                result = self.trigger(action)
                self.assertEqual(result.returncode, 0)
                self.assertEqual(
                    self.transport(),
                    [["call", "org.mpris.MediaPlayer2.player", method]],
                )

    def test_private_mode_reads_only_playback_status(self):
        self.settings(private=True)
        self.players(
            ["org.mpris.MediaPlayer2.alpha", "org.mpris.MediaPlayer2.zulu"],
            {
                "org.mpris.MediaPlayer2.alpha": {"status": "Paused"},
                "org.mpris.MediaPlayer2.zulu": {"status": "Playing"},
            },
        )
        result = self.trigger("next")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.properties_read(), ["PlaybackStatus", "PlaybackStatus"])

    def test_a_player_that_raises_dbus_exception_is_skipped(self):
        self.settings(private=True)
        self.players(
            ["org.mpris.MediaPlayer2.broken", "org.mpris.MediaPlayer2.good"],
            {
                "org.mpris.MediaPlayer2.broken": {"error": True},
                "org.mpris.MediaPlayer2.good": {"status": "Playing"},
            },
        )
        result = self.trigger("toggle")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(
            self.transport(), [["call", "org.mpris.MediaPlayer2.good", "PlayPause"]]
        )
        self.assertEqual(self.noctalia_calls(), [])

    def test_no_players_exits_cleanly_without_calls(self):
        self.settings(private=True)
        self.players(["org.freedesktop.DBus"], {})
        result = self.trigger("next")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.transport(), [])
        self.assertEqual(self.noctalia_calls(), [])
        self.assertEqual(self.object_paths(), [])

    def test_private_mode_never_calls_noctalia_or_prints_to_stdout(self):
        self.settings(private=True)
        self.players(
            ["org.mpris.MediaPlayer2.player"],
            {"org.mpris.MediaPlayer2.player": {"status": "Playing"}},
        )
        result = self.trigger("next")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.noctalia_calls(), [])
        self.assertEqual(result.stdout, "")


if __name__ == "__main__":
    unittest.main()
