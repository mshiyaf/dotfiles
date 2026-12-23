"""pi-dns watcher and switch, with fake tailscale/notify-send and a local DNS responder."""

import json
import os
import socket
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/.local/bin/pi-dns"

TAILSCALE = """#!/usr/bin/python3
import json, os, sys
from pathlib import Path
state = Path(os.environ["FAKE_STATE"])
data = json.loads(state.read_text())
if sys.argv[1] == "status":
    print(json.dumps({"BackendState": "Running", "Self": {"Online": data["online"]}}))
elif sys.argv[1] == "debug":
    print(json.dumps({"CorpDNS": data["dns"]}))
elif sys.argv[1] == "set":
    data["dns"] = sys.argv[2] == "--accept-dns=true"
    state.write_text(json.dumps(data))
"""
NOTIFY = """#!/usr/bin/python3
import os, sys
with open(os.environ["FAKE_NOTIFY"], "a") as log:
    log.write(sys.argv[2].split("=")[1] + "|" + sys.argv[3] + "\\n")
"""


class PiDnsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        for name, body in (("tailscale", TAILSCALE), ("notify-send", NOTIFY)):
            (self.dir / name).write_text(body)
            (self.dir / name).chmod(0o755)
        self.log = self.dir / "notify.log"
        self.log.touch()
        self.set_tailscale(online=True, dns=True)
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(("127.0.0.1", 0))
        self.addCleanup(self.sock.close)
        self.reply_flags = b"\x81\x80"
        self.pi_up = True
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            try:
                query, peer = self.sock.recvfrom(512)
                if self.pi_up:
                    self.sock.sendto(query[:2] + self.reply_flags + query[4:], peer)
            except OSError:
                return

    def set_tailscale(self, **data):
        (self.dir / "ts.json").write_text(json.dumps(data))

    def run_cmd(self, command):
        env = os.environ | {
            "PATH": f"{self.dir}:/usr/bin",
            "XDG_RUNTIME_DIR": str(self.dir),
            "FAKE_STATE": str(self.dir / "ts.json"),
            "FAKE_NOTIFY": str(self.log),
            "PI_DNS_HOST": "127.0.0.1",
            "PI_DNS_PORT": str(self.sock.getsockname()[1]),
        }
        return subprocess.run([SCRIPT, command], env=env, capture_output=True, text=True, check=True).stdout

    def notes(self):
        return self.log.read_text().splitlines()

    def test_healthy_start_is_silent(self):
        self.run_cmd("check")
        self.assertEqual(self.notes(), [])

    def test_outage_alerts_once_after_two_failures_then_recovers(self):
        self.pi_up = False
        self.run_cmd("check")
        self.assertEqual(self.notes(), [])
        self.run_cmd("check")
        self.run_cmd("check")
        self.assertEqual(self.notes(), ["critical|Pi DNS is down"])
        self.pi_up = True
        self.run_cmd("check")
        self.run_cmd("check")
        self.assertEqual(self.notes()[1:], ["normal|Pi DNS is back"])

    def test_recovery_reminds_when_still_on_normal_dns(self):
        self.set_tailscale(online=True, dns=False)
        self.run_cmd("check")
        self.run_cmd("check")
        self.assertEqual(self.notes(), ["normal|Pi DNS is up"])

    def test_own_connection_down_is_not_a_pi_outage(self):
        self.pi_up = False
        self.set_tailscale(online=False, dns=True)
        for _ in range(3):
            self.run_cmd("check")
        self.assertEqual(self.notes(), [])

    def test_dns_error_reply_counts_as_down(self):
        self.reply_flags = b"\x81\x82"  # SERVFAIL
        self.assertIn("DOWN", self.run_cmd("status"))

    def test_switch(self):
        self.run_cmd("off")
        self.assertIn("normal DNS", self.run_cmd("status"))
        self.assertNotIn("Warning", self.run_cmd("on"))
        self.assertIn("Pi-hole", self.run_cmd("status"))
        self.pi_up = False
        self.assertIn("Warning", self.run_cmd("on"))


if __name__ == "__main__":
    unittest.main()
