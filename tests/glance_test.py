"""Contracts of the Glance backend: parsing, write bodies and the write path,
with Google and Todoist replaced by an in-memory fake (no network, no keyring)."""

import sys
sys.dont_write_bytecode = True  # the backend has no .py suffix; keep its cache out of the stow package

import base64
import datetime as dt
import importlib.machinery
import importlib.util
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "glance/.local/bin/glance"
loader = importlib.machinery.SourceFileLoader("glance_backend", str(SCRIPT))
spec = importlib.util.spec_from_loader("glance_backend", loader)
glance = importlib.util.module_from_spec(spec)
loader.exec_module(glance)

CAL = {"id": "work", "name": "Work", "color": "#33b679", "writable": True}


def local_ms(y, mo, d, h=0, mi=0):
    return int(dt.datetime(y, mo, d, h, mi).astimezone().timestamp() * 1000)


class ParsingTests(unittest.TestCase):
    def test_timed_event_normalizes_with_meeting_link_and_series(self):
        e = glance.normalize_event({
            "id": "abc_20261221T043000Z", "recurringEventId": "abc", "summary": "Standup",
            "start": {"dateTime": "2026-12-21T10:00:00+05:30", "timeZone": "Asia/Kolkata"},
            "end": {"dateTime": "2026-12-21T10:15:00+05:30"},
            "originalStartTime": {"dateTime": "2026-12-21T10:00:00+05:30"},
            "description": "<p>Join: https://meet.google.com/abc-defg-hij</p>", "colorId": "11",
        }, CAL)
        self.assertEqual(e["end"] - e["start"], 15 * 60 * 1000)
        self.assertEqual(e["seriesId"], "abc")
        self.assertEqual(e["meetUrl"], "https://meet.google.com/abc-defg-hij")
        self.assertEqual(e["color"], "#d50000")
        self.assertEqual(e["timeZone"], "Asia/Kolkata")
        self.assertFalse(e["readonly"])

    def test_all_day_event_spans_local_midnights(self):
        e = glance.normalize_event({"id": "h", "start": {"date": "2026-12-25"}, "end": {"date": "2026-12-26"}}, CAL)
        self.assertTrue(e["allDay"])
        self.assertEqual(e["start"], local_ms(2026, 12, 25))
        self.assertEqual(e["end"], local_ms(2026, 12, 26))

    def test_cancelled_events_are_dropped(self):
        self.assertIsNone(glance.normalize_event({"id": "x", "status": "cancelled"}, CAL))

    def test_someone_elses_meeting_is_locked_to_its_organizer(self):
        e = glance.normalize_event({
            "id": "x", "start": {"dateTime": "2026-12-21T10:00:00Z"}, "end": {"dateTime": "2026-12-21T11:00:00Z"},
            "organizer": {"email": "arun@example.com", "displayName": "Arun"},
            "attendees": [{"email": "me@example.com", "self": True, "responseStatus": "accepted"}],
        }, CAL)
        self.assertTrue(e["readonly"])
        self.assertEqual(e["lockOwner"], "Arun")
        self.assertEqual(e["responseStatus"], "accepted")

    def test_guests_can_modify_unlocks_it(self):
        e = glance.normalize_event({
            "id": "x", "start": {"dateTime": "2026-12-21T10:00:00Z"}, "end": {"dateTime": "2026-12-21T11:00:00Z"},
            "organizer": {"email": "arun@example.com"}, "guestsCanModify": True,
            "attendees": [{"email": "me@example.com", "self": True}],
        }, CAL)
        self.assertFalse(e["readonly"])

    def test_read_only_calendar_names_the_calendar(self):
        e = glance.normalize_event({"id": "x", "start": {"date": "2026-12-25"}, "end": {"date": "2026-12-26"}},
                                   dict(CAL, writable=False, name="Holidays"))
        self.assertTrue(e["readonly"])
        self.assertEqual(e["lockOwner"], "Holidays")

    def test_priority_scale_round_trips_and_p1_is_todoist_4(self):
        self.assertEqual(glance.api_priority(1), 4)
        for ui in (1, 2, 3, 4):
            self.assertEqual(glance.ui_priority(glance.api_priority(ui)), ui)

    def test_priority_token_is_pulled_from_a_new_task(self):
        self.assertEqual(glance.split_priority("Call the bank P2 today"), ("Call the bank today", 2))
        self.assertEqual(glance.split_priority("p5 stays"), ("p5 stays", 4))

    def test_completed_task_files_under_its_local_completion_day(self):
        t = glance.normalize_task({"id": 7, "content": "Done", "priority": 4,
                                   "completed_at": "2026-12-21T05:00:00.000000Z",
                                   "due": {"date": "2026-12-01"}}, True)
        expected = dt.datetime(2026, 12, 21, 5, tzinfo=dt.timezone.utc).astimezone().date().isoformat()
        self.assertEqual((t["day"], t["priority"], t["done"]), (expected, 1, True))

    def test_undated_active_tasks_are_skipped(self):
        self.assertIsNone(glance.normalize_task({"id": "1", "content": "x"}, False))

    def test_mail_detail_prefers_plain_text_and_collects_links(self):
        def b64(s):
            return base64.urlsafe_b64encode(s.encode()).decode().rstrip("=")
        m = {"id": "m1", "threadId": "t1", "snippet": "Hi &amp; bye", "internalDate": "1000",
             "labelIds": ["INBOX", "UNREAD"],
             "payload": {"headers": [{"name": "From", "value": '"Priya N" <priya@example.com>'},
                                     {"name": "Subject", "value": "Draft"}],
                         "parts": [{"mimeType": "text/plain", "body": {"data": b64("See https://example.com/a.")}},
                                   {"mimeType": "text/html", "body": {"data": b64('<a href="https://example.com/b">b</a>')}}]}}
        d = glance.mail_detail(m, "me@example.com")
        self.assertEqual((d["from"], d["fromEmail"], d["unread"]), ("Priya N", "priya@example.com", True))
        self.assertEqual(d["snippet"], "Hi & bye")
        self.assertEqual(d["body"], "See https://example.com/a.")
        self.assertEqual(d["links"], ["https://example.com/b", "https://example.com/a"])
        self.assertIn("me%40example.com/#all/t1", d["link"])

    def test_html_mail_becomes_readable_text(self):
        text, links = glance.html_to_text("<style>x{}</style><p>Hello&nbsp;there</p><ul><li>one</li></ul>")
        self.assertEqual(text, "Hello there\n\n• one")
        self.assertEqual(links, [])


class TaskUpdateTests(unittest.TestCase):
    def test_fields_map_to_todoist_names(self):
        body = glance.task_update_body({"title": " Ship it ", "description": "notes", "priority": 1})
        self.assertEqual(body, {"content": "Ship it", "description": "notes", "priority": 4})

    def test_due_forms(self):
        self.assertEqual(glance.task_update_body({"due": None}), {"due_string": "no date"})
        self.assertEqual(glance.task_update_body({"due": {"date": "2026-12-24"}}), {"due_date": "2026-12-24"})
        self.assertEqual(glance.task_update_body({"due": {"datetime": "2026-12-24T09:00:00Z"}}),
                         {"due_datetime": "2026-12-24T09:00:00Z"})
        self.assertEqual(glance.task_update_body({"due": {"string": "every mon"}}),
                         {"due_string": "every mon", "due_lang": "en"})

    def test_rejects_empty_title_and_empty_patch(self):
        with self.assertRaises(glance.GlanceError):
            glance.task_update_body({"title": "  "})
        with self.assertRaises(glance.GlanceError):
            glance.task_update_body({})

    def test_normalize_keeps_details(self):
        t = glance.normalize_task({"id": 7, "content": "x", "priority": 3, "description": "d", "project_id": "p",
                                   "labels": ["a"], "due": {"date": "2026-12-24", "string": "every thu", "is_recurring": True}}, False)
        self.assertEqual((t["priority"], t["description"], t["dueString"], t["labels"], t["recurring"]),
                         (2, "d", "every thu", ["a"], True))


class BodyTests(unittest.TestCase):
    def test_switching_timed_to_all_day_nulls_the_old_keys(self):
        body = glance.event_body({"title": " Off ", "allDay": True, "startDate": "2026-12-24", "endDate": "2026-12-24"},
                                 {"allDay": False})
        self.assertEqual(body["summary"], "Off")
        self.assertEqual(body["start"], {"date": "2026-12-24", "dateTime": None, "timeZone": None})
        self.assertEqual(body["end"]["date"], "2026-12-25", "an empty range grows to one day")

    def test_timed_insert_keeps_its_zone_and_a_minimum_length(self):
        s = local_ms(2026, 12, 21, 10)
        body = glance.event_body({"title": "x", "start": s, "end": s, "timeZone": "Asia/Kolkata"}, None)
        self.assertEqual(body["start"]["timeZone"], "Asia/Kolkata")
        end = glance.parse_rfc3339(body["end"]["dateTime"]).timestamp() * 1000
        self.assertEqual(end - s, 15 * 60 * 1000)
        self.assertNotIn("description", body)

    def test_clearing_notes_sends_an_empty_description(self):
        body = glance.event_body({"title": "x", "start": 0, "end": 3600000, "notes": ""}, {"allDay": False, "notes": "old"})
        self.assertEqual(body["description"], "")

    def test_series_edit_shifts_the_master_by_the_occurrence_move(self):
        master = {"start": {"dateTime": "2026-12-01T09:30:00+05:30", "timeZone": "Asia/Kolkata"},
                  "end": {"dateTime": "2026-12-01T09:45:00+05:30", "timeZone": "Asia/Kolkata"}}
        prev = {"start": local_ms(2026, 12, 21, 9, 30), "end": local_ms(2026, 12, 21, 9, 45), "allDay": False}
        ev = dict(prev, title="Standup", start=prev["start"] + 30 * 60000, end=prev["start"] + 60 * 60000)
        body = glance.series_body(master, ev, prev)
        self.assertEqual(body["start"], {"dateTime": "2026-12-01T10:00:00+05:30", "timeZone": "Asia/Kolkata"})
        self.assertEqual(body["end"]["dateTime"], "2026-12-01T10:30:00+05:30")

    def test_series_title_change_leaves_times_alone(self):
        prev = {"start": 0, "end": 900000, "allDay": False}
        body = glance.series_body({"start": {}, "end": {}}, dict(prev, title="New"), prev)
        self.assertEqual(body, {"summary": "New"})

    def test_series_cannot_switch_all_day(self):
        prev = {"start": 0, "end": 900000, "allDay": False}
        with self.assertRaises(glance.GlanceError):
            glance.series_body({}, dict(prev, allDay=True), prev)


class FakeServices:
    """Records requests; answers like Google Calendar, Gmail and Todoist."""

    def __init__(self):
        self.calls = []
        self.fail = None

    def __call__(self, method, url, **kw):
        self.calls.append((method, url, kw))
        if self.fail and self.fail in url and method != "GET":
            raise glance.GlanceError("Google refused (403): Forbidden", "forbidden")
        if url == glance.GOOGLE_TOKEN:
            return {"access_token": "at", "expires_in": 3600}
        if url.endswith("/users/me/calendarList"):
            return {"items": [{"id": "me@example.com", "summary": "Me", "accessRole": "owner", "primary": True,
                               "selected": True, "backgroundColor": "#039be5"},
                              {"id": "hol", "summary": "Holidays", "accessRole": "reader", "selected": True}]}
        if "/events" in url and method == "GET" and url.endswith("/events"):
            return {"items": [{"id": "e1", "summary": "A", "start": {"dateTime": "2026-12-21T10:00:00Z"},
                               "end": {"dateTime": "2026-12-21T11:00:00Z"}}]}
        if "/events/" in url and method == "GET":
            return {"id": url.rsplit("/", 1)[1], "summary": "Old", "start": {"dateTime": "2026-12-01T09:30:00Z"},
                    "end": {"dateTime": "2026-12-01T09:45:00Z"}, "recurrence": ["RRULE:FREQ=DAILY"], "etag": "x"}
        if method in ("POST", "PATCH") and "/events" in url and "/move" not in url:
            body = kw.get("body") or {}
            return dict(body, id="new" if method == "POST" else url.rsplit("/", 1)[1])
        return {}


class WritePathTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        env = {"XDG_STATE_HOME": f"{self.tmp.name}/state", "XDG_RUNTIME_DIR": f"{self.tmp.name}/run",
               "XDG_CONFIG_HOME": f"{self.tmp.name}/config"}
        self.env = mock.patch.dict(os.environ, env)
        self.env.start()
        os.environ.pop("GLANCE_MOCK", None)
        cfg = Path(env["XDG_CONFIG_HOME"]) / "glance/config.json"
        cfg.parent.mkdir(parents=True)
        cfg.write_text(json.dumps({"google_client_id": "cid"}))
        self.fake = FakeServices()
        secrets = {"google-refresh": "rt", "todoist": "tt"}
        self.patches = [mock.patch.object(glance, "request", self.fake),
                        mock.patch.object(glance, "secret_lookup", secrets.get)]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.env.stop()
        self.tmp.cleanup()

    def run_cli(self, *argv):
        buf = io.StringIO()
        with redirect_stdout(buf):
            self.assertEqual(glance.main(list(argv)), 0)
        return json.loads(buf.getvalue())

    def log(self):
        path = Path(self.tmp.name) / "state/glance/writes.log"
        return [json.loads(line) for line in path.read_text().splitlines()]

    def test_first_write_in_a_session_backs_up_the_week_once(self):
        ev = json.dumps({"id": "e1", "calendarId": "me@example.com", "title": "B", "start": 0, "end": 3600000,
                         "prev": {"calendarId": "me@example.com", "allDay": False}})
        self.assertTrue(self.run_cli("event-save", ev, "--session", "s1", "--week", "2026-12-21")["ok"])
        self.assertTrue(self.run_cli("event-save", ev, "--session", "s1", "--week", "2026-12-21")["ok"])
        backups = list((Path(self.tmp.name) / "state/glance/backups").iterdir())
        self.assertEqual(len(backups), 1)
        saved = json.loads(backups[0].read_text())
        self.assertEqual(saved["weekStart"], "2026-12-21")
        self.assertEqual({e["calendarId"] for e in saved["events"]}, {"me@example.com", "hol"})
        self.assertEqual([r["ok"] for r in self.log()], [True, True])

    def test_moving_to_another_calendar_moves_then_patches(self):
        ev = json.dumps({"id": "e1", "calendarId": "work", "title": "B", "start": 0, "end": 3600000,
                         "prev": {"calendarId": "me@example.com", "allDay": False}})
        out = self.run_cli("event-save", ev)
        self.assertTrue(out["ok"], out)
        writes = [(m, u.split("/calendar/v3")[1]) for m, u, _ in self.fake.calls if m != "GET" and "calendar/v3" in u]
        self.assertEqual(writes, [("POST", "/calendars/me%40example.com/events/e1/move"),
                                  ("PATCH", "/calendars/work/events/e1")])

    def test_series_scope_patches_the_master(self):
        prev = {"calendarId": "me@example.com", "allDay": False, "start": 0, "end": 900000}
        ev = json.dumps({"id": "e1_x", "seriesId": "e1", "scope": "series", "calendarId": "me@example.com",
                         "title": "Renamed", "start": 0, "end": 900000, "allDay": False, "prev": prev})
        out = self.run_cli("event-save", ev)
        self.assertTrue(out["ok"], out)
        patch = [(u, kw["body"]) for m, u, kw in self.fake.calls if m == "PATCH"]
        self.assertEqual(len(patch), 1)
        self.assertTrue(patch[0][0].endswith("/events/e1"))
        self.assertEqual(patch[0][1], {"summary": "Renamed"})

    def test_delete_returns_the_resource_and_restore_reinserts_it(self):
        out = self.run_cli("event-delete", "--calendar", "me@example.com", "--id", "e1_x",
                           "--scope", "series", "--series", "e1")
        self.assertTrue(out["ok"], out)
        raw = out["deleted"]["raw"]
        self.assertEqual(raw["id"], "e1")
        restored = self.run_cli("event-restore", "--calendar", "me@example.com", json.dumps(raw))
        self.assertTrue(restored["ok"], restored)
        body = [kw["body"] for m, u, kw in self.fake.calls if m == "POST" and u.endswith("/events")][-1]
        self.assertNotIn("id", body)
        self.assertNotIn("etag", body)
        self.assertEqual(body["recurrence"], ["RRULE:FREQ=DAILY"])

    def test_a_refused_write_is_reported_and_logged(self):
        self.fake.fail = "/modify"
        out = self.run_cli("mail-archive", "m1")
        self.assertEqual((out["ok"], out["code"]), (False, "forbidden"))
        self.assertEqual(self.log()[-1]["ok"], False)
        self.assertIn("403", self.log()[-1]["error"])

    def test_task_add_sends_todoist_priority_and_due_date(self):
        out = self.run_cli("task-add", "Pay rent p1", "--date", "2026-12-22")
        self.assertTrue(out["ok"], out)
        body = [kw["body"] for m, u, kw in self.fake.calls if u.endswith("/tasks") and m == "POST"][0]
        self.assertEqual(body, {"content": "Pay rent", "due_date": "2026-12-22", "priority": 4})

    def test_sync_reports_each_source_separately(self):
        self.fake.calls.clear()
        with mock.patch.object(glance, "fetch_tasks", side_effect=glance.GlanceError("Todoist refused (401)", "auth")):
            out = self.run_cli("sync", "--start", "2026-12-21", "--days", "7", "--cache")
        self.assertTrue(out["ok"])
        self.assertEqual(out["errors"]["todoist"], "Todoist refused (401)")
        self.assertEqual(len(out["events"]), 2)
        self.assertEqual(sorted(c["writable"] for c in out["calendars"]), [False, True])
        cache = Path(self.tmp.name) / "run/glance/cache.json"
        self.assertEqual(oct(cache.stat().st_mode & 0o777), "0o600")


class MockModeTests(unittest.TestCase):
    def test_sample_data_without_any_service(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, {
                "GLANCE_MOCK": "1", "XDG_STATE_HOME": tmp, "XDG_RUNTIME_DIR": tmp}):
            buf = io.StringIO()
            with redirect_stdout(buf):
                glance.main(["sync"])
            out = json.loads(buf.getvalue())
        self.assertTrue(out["mock"])
        self.assertTrue(any(e["seriesId"] for e in out["events"]))
        self.assertTrue(any(e["readonly"] for e in out["events"]))


if __name__ == "__main__":
    unittest.main()
