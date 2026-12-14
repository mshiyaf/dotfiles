"""Herdr Core session reader and focus contract with disposable CLIs."""

import importlib.util
import io
import json
import os
import re
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
HELPER = ROOT / "noctalia/.config/noctalia/local-plugins/agents/usage.py"
SPEC = importlib.util.spec_from_file_location("noctalia_agents_usage", HELPER)
USAGE = importlib.util.module_from_spec(SPEC)
with patch.dict(os.environ):
    SPEC.loader.exec_module(USAGE)

TRANSPORT = """import json, os, sys
from pathlib import Path

root = Path(__file__).parent
args = sys.argv[1:]
command = Path(__file__).name
with (root / 'calls').open('a') as log:
    log.write(json.dumps([command, *args]) + '\\n')
responses = json.loads((root / 'responses').read_text())
key = ' '.join([command, *args])
if key not in responses:
    sys.exit(1)
response = responses[key]
if isinstance(response, str):
    print(response)
else:
    print(json.dumps(response))
"""


class NoctaliaAgentSessionsTests(unittest.TestCase):
    def setUp(self):
        temporary = self.enterContext(tempfile.TemporaryDirectory())
        self.bin = Path(temporary)
        self.enterContext(patch.dict(os.environ, {
            "PATH": temporary, "XDG_RUNTIME_DIR": temporary, "XDG_CACHE_HOME": temporary, "HOME": temporary,
        }))

    def stub(self, responses, commands=("hc",)):
        (self.bin / "responses").write_text(json.dumps(responses))
        for command in commands:
            executable = self.bin / command
            executable.write_text(f"#!{sys.executable}\n{TRANSPORT}")
            executable.chmod(0o755)

    def calls(self):
        return [json.loads(line) for line in (self.bin / "calls").read_text().splitlines()]

    def test_reads_only_live_agents_and_prioritizes_blocked_sessions(self):
        def terminal(address, agent, status=None, state="live"):
            row = {"address": address, "agent": agent, "state": state, "cwd": "/work/demo"}
            if status is not None:
                row["status"] = status
            return row

        terminals = [
            terminal("t1", "claude-code", "working"),
            terminal("t2", "codex", "blocked"),
            terminal("t3", "amp", "done"),
            terminal("t4", "cmd"),
            terminal("remote/t5", "antigravity", "error"),
            terminal("t6", "pi", "idle"),
            terminal("t7", "zsh"),
            terminal("t11", "bash", "done"),
            terminal("t12", "mksh", "working"),
            terminal("t8", "codex", "done", state="finished"),
            terminal("t9", "make"),
            terminal("t10", "new-agent", "working"),
        ]
        terminals[1]["where"] = "dotfiles / 1"
        cwd = USAGE.HOME / "work/named-project"
        self.stub({
            "hc ls --json": {"hidden_finished": 1, "terminals": terminals},
            "hc get t2": {
                "state": "live", "foreground": {"cwd": str(cwd)}, "title": "Fix sessions",
                "labels": {"brief": "noctalia-hc-sessions", "pool": "Personal"},
            },
            "herdr-app status": {"agent": "t2", "focused_pane": "p2"},
            "herdr-app ls": {"spaces": [{"tabs": [{"terminals": [{"terminal": "t2", "pane": "p2"}]}]}]},
        }, commands=("hc", "herdr-app"))

        sessions = USAGE.hc_sessions()

        self.assertEqual([(s["address"], s["agent"], s["status"]) for s in sessions], [
            ("t2", "codex", "blocked"),
            ("remote/t5", "antigravity", "error"),
            ("t1", "claude", "working"),
            ("t4", "commandcode", "idle"),
            ("t6", "pi", "idle"),
            ("t3", "amp", "done"),
        ])
        self.assertEqual(sessions[0], {
            "address": "t2", "agent": "codex", "status": "blocked", "paneId": "p2", "focused": True,
            "project": "named-project", "cwd": "~/work/named-project", "title": "Fix sessions",
            "brief": "noctalia-hc-sessions", "pool": "Personal", "space": "dotfiles", "msg": "",
        })
        self.assertNotIn("brief", sessions[1])
        self.assertNotIn("pool", sessions[1])
        for address in ("t7", "t8", "t9", "t10", "t11", "t12"):
            self.assertNotIn(["hc", "get", address], self.calls())

    def test_sessions_command_prints_local_session_data_without_reading_files_or_calling_network(self):
        self.stub({
            "hc ls --json": {"terminals": [
                {"address": "t1", "agent": "agy", "state": "live", "status": "blocked", "where": "demo / 2"},
                {"address": "t2", "agent": "amp", "state": "live", "status": "working"},
            ]},
            "hc get t1": {"status": {"state": "blocked", "msg": "  Trust this folder?\n\t" + "é" * 150}},
            "hc get t2": {"status": {"state": "working"}},
            "herdr-app status": {},
            "herdr-app ls": {"spaces": []},
        }, commands=("hc", "herdr-app"))
        output = io.StringIO()
        for target in ("builtins.open", "pathlib.Path.open", "urllib.request.urlopen"):
            self.enterContext(patch(target, side_effect=AssertionError(target)))
        with patch.object(USAGE, "Context", side_effect=AssertionError("unexpected quota collection")), \
                patch.object(sys, "argv", [str(HELPER), "sessions"]), patch.object(sys, "stdout", output):
            self.assertEqual(USAGE.main(), 0)

        data = json.loads(output.getvalue())
        self.assertEqual(set(data), {"sessions"})
        blocked, working = data["sessions"]
        self.assertEqual((blocked["address"], blocked["space"], blocked["msg"]),
                         ("t1", "demo", "Trust this folder? " + "é" * 101))
        self.assertEqual((working["address"], working["space"], working["msg"]), ("t2", "", ""))

    def test_collect_maps_shared_quota_and_keeps_tokens_and_sessions(self):
        row = {"limit": "5h", "used": 0.75, "resetAt": 1796640000000, "windowMs": 18000000,
               "elapsed": 0.6, "ahead": True, "resetSoon": False, "resetsInMs": 7200000,
               "stale": True, "fetchedAt": 1796634000000, "lastError": "HTTP 429", "retryAt": 1796637600000}
        self.stub({
            "ai-usage --json": [
                {"agent": "Claude", "account": "work", "active": True, "pool": "default",
                 "pace": "ahead", "binding": 0, "rows": [row]},
                {"agent": "Codex", "account": "personal", "active": False, "email": "user@example.com",
                 "pool": "default", "pace": "unknown", "binding": None, "rows": [{"limit": "-", "note": "HTTP 401"}]},
                {"agent": "Amp", "pool": "credits", "rows": [{"limit": "credits", "note": "$2.50 left"}]},
                {"agent": "CommandCode", "pool": "default", "pace": "on-pace", "binding": 0,
                 "rows": [{**row, "stale": False, "lastError": None, "note": "$96.00 credits"}]},
            ],
            "amp config model-providers list --json": [{
                "id": "abc", "type": "model_provider_openai_chatgpt", "active": True,
                "config": {"accountEmail": "user@example.com", "secret": "private-value"},
            }],
        }, commands=("ai-usage", "amp"))
        session = {"address": "t7", "agent": "codex"}
        with patch.object(USAGE, "HOME", self.bin), patch.object(USAGE, "hc_sessions", return_value=[session]), \
                patch.object(USAGE, "claude_tokens_today", return_value=12), \
                patch.object(USAGE, "codex_scan_sessions", return_value=15), \
                patch("urllib.request.urlopen", side_effect=AssertionError("unexpected HTTP call")):
            data = USAGE.collect({"cache_dir": str(self.bin / "data")})

        self.assertCountEqual(self.calls(), [["ai-usage", "--json"], ["amp", "config", "model-providers", "list", "--json"]])
        claude = data["claude"]["accounts"][0]
        self.assertEqual((claude["profile"], claude["active"], claude["pace"], claude["status"], claude["fetchedAt"]),
                         ("work", True, "ahead", "limited", 1796634000))
        view = claude["windows"][0]
        self.assertEqual((view["id"], view["used"], view["duration"], view["resetsAt"], view["elapsed"], view["stale"]),
                         ("session", 75, 18000, 1796640000, 0.6, True))
        codex = data["codex"]["accounts"][0]
        self.assertEqual((codex["status"], codex["email"], codex["windows"]), ("signin", "user@example.com", []))
        self.assertEqual(data["amp"]["balance"], 2.5)
        self.assertNotIn("secret", data["amp"]["providers"][0])
        self.assertEqual(data["commandcode"]["balance"], 96)
        self.assertEqual(data["tokensToday"], {"total": 27, "claude": 12, "codex": 15})
        self.assertEqual(data["sessions"], [session])

    def test_collect_marks_bad_ai_usage_unavailable_and_preserves_local_data(self):
        for body in (None, "invalid JSON", {"wrong": "shape"}):
            with self.subTest(body=body):
                self.stub({"ai-usage --json --refresh": body} if body is not None else {}, commands=("ai-usage",))
                with patch.object(USAGE, "HOME", self.bin), patch.object(USAGE, "hc_sessions", return_value=[]), \
                        patch.object(USAGE, "claude_tokens_today", return_value=6), \
                        patch.object(USAGE, "codex_scan_sessions", return_value=0):
                    data = USAGE.collect({"cache_dir": str(self.bin / "data"), "force": True})
                self.assertEqual(data["quotaError"], "Quota unavailable")
                self.assertEqual(data["tokensToday"]["total"], 6)
                self.assertEqual(data["sessions"], [])

    def test_claude_quota_restores_plan_labels(self):
        for plan, note, error, expected in (
            ("max_20x", "max", "HTTP 429", "Max 20x"),
            ("max_5x", "max", None, "Max 5x"),
            (None, "pro", None, "Pro"),
            (None, "max", None, "Max"),
        ):
            with self.subTest(plan=plan, note=note, error=error):
                pools = [{"agent": "Claude", "plan": plan, "rows": [
                    {"limit": "5h", "used": 0.25, "note": note, "lastError": error},
                ]}]
                data = USAGE.quota_sections(pools, [], False)
                self.assertEqual(data["claude"]["accounts"][0]["plan"], expected)

    def test_free_resets_reach_claude_and_codex_accounts(self):
        row = {"limit": "5h", "used": 0.25, "freeResets": {"available": 2, "nextExpiresAt": 1796640000000}}
        data = USAGE.quota_sections([{"agent": "Claude", "rows": [row]}, {"agent": "Codex", "rows": [row]}], [], False)
        for agent in ("claude", "codex"):
            self.assertEqual(data[agent]["accounts"][0]["resets"], {"available": 2, "nextExpiresAt": 1796640000})

    def test_opencode_go_quota_gets_its_own_section(self):
        def row(limit, used):
            return {"limit": limit, "used": used, "resetAt": 1796640000000, "windowMs": 18000000}

        pools = [{"agent": "OpenCode Go", "account": "default", "pool": "default", "pace": "ahead", "binding": 1,
                  "rows": [row("5h", 0.22), row("7d", 0.8), row("monthly", 0.6)]}]
        section = USAGE.quota_sections(pools, [], False)["opencode"]
        self.assertEqual((section["status"], section["pace"], section["binding"]), ("ok", "ahead", "weekly"))
        self.assertEqual([(w["id"], w["label"], round(w["used"])) for w in section["windows"]], [
            ("session", "Session", 22), ("weekly", "Weekly", 80), ("period", "Monthly", 60),
        ])

    def test_opencode_go_is_hidden_without_a_key_but_reports_other_failures(self):
        def section(error):
            pools = [{"agent": "OpenCode Go", "rows": [{"limit": "-", "note": error, "lastError": error}]}]
            return USAGE.quota_sections(pools, [], False)["opencode"]

        self.assertIsNone(section("not logged in"))
        self.assertIsNone(USAGE.quota_sections([], [], False)["opencode"])
        self.assertEqual(section("HTTP 401")["status"], "signin")

    def test_session_agents_resolve_to_one_branded_name_each(self):
        # What hc reports: the app an agent announces for itself, or the program that was started.
        reported = {
            "claude": "claude", "claude-code": "claude", "codex": "codex", "amp": "amp",
            "cmd": "commandcode", "command-code": "commandcode", "commandcode": "commandcode",
            "pi": "pi", "agy": "antigravity", "antigravity": "antigravity", "opencode": "opencode",
        }
        self.stub({"hc ls --json": {"terminals": [
            {"address": name, "agent": name, "state": "live"} for name in reported
        ]}})
        self.assertEqual({s["address"]: s["agent"] for s in USAGE.hc_sessions()}, reported)

        plugin = HELPER.parent
        table = re.search(r"^M\.AGENTS = \{\n(.*?)^\}", (plugin / "shared.luau").read_text(), re.M | re.S).group(1)
        branded = {line.split("=", 1)[0].strip(): re.findall(r'"(assets/[^"]+)"', line) for line in table.splitlines()}
        for agent in sorted(set(reported.values())):
            with self.subTest(agent=agent):
                self.assertTrue(branded.get(agent), "no brand mark")
                for asset in branded[agent]:
                    self.assertTrue((plugin / asset).is_file(), asset)

    def test_sessions_command_distinguishes_failed_listing_from_no_sessions(self):
        for responses, exit_code in [({}, 1), ({"hc ls --json": {"terminals": []}}, 0)]:
            with self.subTest(exit_code=exit_code):
                self.stub(responses)
                output = io.StringIO()
                error = io.StringIO()
                with patch.object(sys, "argv", [str(HELPER), "sessions"]), \
                        patch.object(sys, "stdout", output), patch.object(sys, "stderr", error):
                    self.assertEqual(USAGE.main(), exit_code)
                self.assertEqual(json.loads(output.getvalue()), {"sessions": []})
                self.assertEqual(bool(error.getvalue()), bool(exit_code))

    def test_sessions_command_shares_its_budget_with_queued_detail_calls(self):
        clock = [0]
        calls = []
        output, error = io.StringIO(), io.StringIO()

        def run(args, *, timeout, **kwargs):
            calls.append((args, timeout))
            if args == ("hc", "ls", "--json"):
                clock[0] += 4
                return USAGE.subprocess.CompletedProcess(args, 0, json.dumps({"terminals": [
                    {"address": "t1", "agent": "codex", "state": "live", "status": "blocked"},
                ]}))
            if timeout > 2:
                raise AssertionError(f"{args} exceeded the remaining poll budget: {timeout}")
            clock[0] += timeout
            raise USAGE.subprocess.TimeoutExpired(args, timeout)

        # One worker makes it deterministic which calls are queued past the deadline.
        with patch.object(USAGE, "ThreadPoolExecutor", lambda max_workers: ThreadPoolExecutor(max_workers=1)), \
                patch.object(USAGE.time, "monotonic", side_effect=lambda: clock[0]), \
                patch.object(USAGE.subprocess, "run", side_effect=run), \
                patch.object(sys, "argv", [str(HELPER), "sessions"]), \
                patch.object(sys, "stdout", output), patch.object(sys, "stderr", error):
            self.assertEqual(USAGE.main(), 1)

        self.assertEqual(calls, [(("hc", "ls", "--json"), 5), (("herdr-app", "ls"), 2)])
        self.assertEqual(json.loads(output.getvalue()), {"sessions": []})
        self.assertIn("timed out", error.getvalue())

    def test_shell_with_stale_status_is_not_an_agent(self):
        self.stub({
            "hc ls --json": {"terminals": [
                {"address": "t1", "agent": "zsh", "state": "live", "status": "done", "cwd": "/w"},
                {"address": "t2", "agent": "claude-code", "state": "live", "status": "working", "cwd": "/w"},
            ]},
            "hc get t1": {"state": "live", "foreground": {"name": "zsh", "cwd": "/w"}},
            "hc get t2": {"state": "live", "foreground": {"name": "zsh", "cwd": "/w"}},
        }, commands=("hc", "herdr-app"))
        self.assertEqual([s["address"] for s in USAGE.hc_sessions()], [])

    def test_skips_terminal_that_finished_after_listing(self):
        self.stub({
            "hc ls --json": {"terminals": [
                {"address": "t1", "agent": "codex", "state": "live", "status": "working", "cwd": "/w/a"},
                {"address": "t2", "agent": "codex", "state": "live", "status": "working", "cwd": "/w/b"},
            ]},
            "hc get t1": {"state": "finished"},
            "hc get t2": {"state": "live"},
        }, commands=("hc", "herdr-app"))
        self.assertEqual([s["address"] for s in USAGE.hc_sessions()], ["t2"])

    def test_falls_back_to_listing_cwd_and_name_when_details_are_missing(self):
        self.stub({
            "hc ls --json": {"terminals": [
                {"address": "t1", "agent": "codex", "state": "live", "status": "idle",
                 "cwd": "/work/listed", "name": "helper"},
            ]},
        }, commands=("hc", "herdr-app"))
        [session] = USAGE.hc_sessions()
        self.assertEqual((session["project"], session["cwd"], session["title"]), ("listed", "/work/listed", "helper"))
        self.assertEqual((session["paneId"], session["focused"]), ("", False))

    def test_missing_hc_is_empty(self):
        self.assertEqual(USAGE.hc_sessions(), [])

    def test_failed_hc_is_empty(self):
        self.stub({})
        self.assertEqual(USAGE.hc_sessions(), [])

    def test_invalid_json_or_structure_is_empty(self):
        for response in ("not json", {"terminals": [None, "bad row", {"state": "live"}]}):
            with self.subTest(response=response):
                self.stub({"hc ls --json": response})
                self.assertEqual(USAGE.hc_sessions(), [])

    def test_focus_uses_the_address_then_raises_the_app(self):
        self.stub({
            "herdr-app do agent.focus --terminal remote/t5": {},
            "niri msg -j windows": [{"app_id": "other-app", "id": 9}, {"app_id": "herdr-app", "id": 17}],
            "niri msg action focus-window --id 17": {},
            "herdr-app status": {},
        }, commands=("herdr-app", "niri"))

        with patch.object(sys, "argv", [str(HELPER), "focus", "remote/t5"]):
            self.assertEqual(USAGE.main(), 0)

        self.assertEqual(self.calls(), [
            ["herdr-app", "status"],
            ["herdr-app", "do", "agent.focus", "--terminal", "remote/t5"],
            ["niri", "msg", "-j", "windows"],
            ["niri", "msg", "action", "focus-window", "--id", "17"],
        ])

    def test_focus_peeks_at_a_terminal_outside_the_layout(self):
        self.stub({
            "herdr-app status": {},
            "herdr-app do terminal.peek --terminal t6": {},
        }, commands=("herdr-app",))

        self.assertEqual(USAGE.focus("t6"), 0)

        self.assertEqual(self.calls(), [
            ["herdr-app", "status"],
            ["herdr-app", "do", "agent.focus", "--terminal", "t6"],
            ["herdr-app", "do", "pane.focus", "--terminal", "t6"],
            ["herdr-app", "do", "terminal.peek", "--terminal", "t6"],
        ])

    def test_focus_starts_the_app_when_it_has_no_window(self):
        self.stub({
            "herdr-app do agent.focus --terminal t6": {},
        }, commands=("herdr-app",))
        started = []

        def start():
            started.append("herdr-app")
            responses = json.loads((self.bin / "responses").read_text())
            responses["herdr-app status"] = {}
            (self.bin / "responses").write_text(json.dumps(responses))

        with patch.object(USAGE, "launch_herdr_app", side_effect=start), patch.object(USAGE.time, "sleep"), \
                patch.object(USAGE, "herdr_app_running", return_value=False):
            self.assertEqual(USAGE.focus("t6"), 0)

        self.assertEqual(started, ["herdr-app"])
        self.assertEqual(self.calls(), [
            ["herdr-app", "status"],
            ["herdr-app", "status"],
            ["herdr-app", "do", "agent.focus", "--terminal", "t6"],
        ])

    def test_concurrent_focus_calls_launch_the_app_once(self):
        self.stub({}, commands=("herdr-app",))
        started = []

        def start():
            started.append(1)
            threading.Event().wait(0.3)
            responses = json.loads((self.bin / "responses").read_text())
            responses["herdr-app status"] = {}
            (self.bin / "responses").write_text(json.dumps(responses))

        with patch.object(USAGE, "launch_herdr_app", side_effect=start), \
                patch.object(USAGE, "herdr_app_running", return_value=False):
            threads = [threading.Thread(target=USAGE.ensure_herdr_app) for _ in range(2)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()

        self.assertEqual(len(started), 1)

    def test_focus_does_not_launch_a_second_app_while_one_is_starting(self):
        self.stub({}, commands=("herdr-app",))
        with patch.object(USAGE, "launch_herdr_app") as launch, patch.object(USAGE, "herdr_app_running", return_value=True), \
                patch.object(USAGE.time, "sleep"), \
                patch.object(USAGE.time, "monotonic", side_effect=iter([0.0, 0.0, 0.0, 1.0, 99.0, 99.0])):
            self.assertFalse(USAGE.ensure_herdr_app())
        launch.assert_not_called()

    def test_app_process_detection_ignores_cli_calls(self):
        fake = self.bin / "proc"
        for pid, argv in (("101", b"herdr-app\0status\0"), ("102", b"/x/bin/herdr-app\0"), ("103", b"zsh\0")):
            (fake / pid).mkdir(parents=True)
            (fake / pid / "cmdline").write_bytes(argv)
        with patch.object(USAGE.os, "listdir", return_value=["101", "103"]), \
                patch.object(USAGE, "Path", side_effect=lambda p: fake / str(p)[6:]):
            self.assertFalse(USAGE.herdr_app_running())
        with patch.object(USAGE.os, "listdir", return_value=["101", "102"]), \
                patch.object(USAGE, "Path", side_effect=lambda p: fake / str(p)[6:]):
            self.assertTrue(USAGE.herdr_app_running())

    def test_app_is_launched_fully_detached(self):
        with patch.object(USAGE.shutil, "which", return_value="/usr/bin/setsid"), \
                patch.object(USAGE.subprocess, "run") as run, patch.object(USAGE.subprocess, "Popen") as popen:
            USAGE.launch_herdr_app()
        self.assertEqual(run.call_args.args[0], ["/usr/bin/setsid", "-f", "herdr-app"])
        popen.assert_not_called()

    def test_app_launch_without_setsid_double_forks(self):
        forks = iter([0, 0])
        calls = []
        with patch.object(USAGE.shutil, "which", return_value=None), \
                patch.object(USAGE.os, "fork", side_effect=lambda: next(forks)), \
                patch.object(USAGE.os, "setsid", side_effect=lambda: calls.append("setsid")), \
                patch.object(USAGE.os, "open", return_value=9), patch.object(USAGE.os, "dup2"), patch.object(USAGE.os, "wait"), \
                patch.object(USAGE.os, "execvp", side_effect=lambda *a: calls.append(a)), \
                patch.object(USAGE.os, "_exit", side_effect=lambda code: calls.append("exit")):
            USAGE.launch_herdr_app()
        self.assertEqual(calls[:2], ["setsid", ("herdr-app", ["herdr-app"])])

    def fake_clock(self):
        now = [0.0]

        def sleep(seconds):
            now[0] += seconds

        return now, patch.object(USAGE.time, "monotonic", side_effect=lambda: now[0]), patch.object(USAGE.time, "sleep", side_effect=sleep)

    def test_focus_gives_up_without_focus_commands_when_the_app_never_comes_up(self):
        self.stub({}, commands=("herdr-app",))
        _, clock, sleep = self.fake_clock()
        with patch.object(USAGE, "launch_herdr_app"), clock, sleep, \
                patch.object(USAGE, "herdr_app_running", return_value=False):
            self.assertEqual(USAGE.focus("t6"), 1)
        self.assertEqual([c for c in self.calls() if c[:2] == ["herdr-app", "do"]], [])

    def test_status_probe_never_runs_past_the_deadline(self):
        now, clock, sleep = self.fake_clock()
        timeouts = []

        def run(args, **kwargs):
            timeouts.append(kwargs["timeout"])
            now[0] += kwargs["timeout"]
            raise USAGE.subprocess.TimeoutExpired(args, kwargs["timeout"])

        with patch.object(USAGE.subprocess, "run", side_effect=run), clock, sleep, \
                patch.object(USAGE, "launch_herdr_app"), patch.object(USAGE, "herdr_app_running", return_value=False):
            self.assertFalse(USAGE.ensure_herdr_app(wait=7.0))
        self.assertLessEqual(now[0], 7.0 + 1e-9)
        self.assertTrue(all(timeout <= 5 for timeout in timeouts))


if __name__ == "__main__":
    unittest.main()
