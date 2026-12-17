import contextlib
import io
import itertools
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from session import STREAM, WATCH
from vps import Service, load_settings, memory_pressure

OPTIONS = {
    "SB_CHANNEL": "https://discord.com/channels/100000000000000001/100000000000000002",
    "SB_STREAM_TOKEN": "mock-stream",
    "SB_WATCH_TOKEN": "mock-watch",
}
HOST = "100000000000000003"


class ServerTest(unittest.TestCase):
    def test_low_ram_requires_worker_pressure_not_file_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = Path(tmp)
            (proc / "meminfo").write_text("MemTotal: 524288 kB\nMemAvailable: 75776 kB\n")
            workers = [Mock(pid=12), Mock(pid=13)]
            for worker in workers:
                (proc / str(worker.pid)).mkdir()
                (proc / str(worker.pid) / "status").write_text("VmRSS: 180224 kB\nRssAnon: 32768 kB\n")
            self.assertIsNone(memory_pressure(workers, proc))
            (proc / "12/status").write_text("RssAnon: 286720 kB\n")
            self.assertEqual(memory_pressure(workers, proc), (312, 74))
            (proc / "meminfo").write_text("MemTotal: 524288 kB\nMemAvailable: 204800 kB\n")
            self.assertIsNone(memory_pressure(workers, proc))

    @patch.dict(os.environ, INVOCATION_ID="test")
    @patch("vps.sys.platform", "linux")
    @patch("vps.time")
    @patch("vps.memory_pressure")
    @patch("session.launch")
    def test_sustained_pressure_releases_workers_for_systemd(self, launch, pressure, clock):
        service = Service(OPTIONS)
        streamer, watcher = Mock(), Mock()
        launch.side_effect = [streamer, watcher]
        clock.monotonic.side_effect = itertools.count(0, 30)
        pressure.side_effect = [None, (300, 90), None, (300, 80), (302, 75), (304, 74)]
        service.events.put((STREAM, {"event": "account", "user": HOST, "message": "ready"}))
        service.events.put((STREAM, {"event": "live", "message": "connected"}))
        for _ in range(3):
            service.events.put((WATCH, {"event": "log", "message": "ok"}))
        for role in (STREAM, WATCH):
            service.events.put((role, {"event": "exit", "code": 0}))
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(service.run(), 1)
        self.assertIn("304 MiB", output.getvalue())
        self.assertTrue(service.closing)

    @patch.dict(os.environ, INVOCATION_ID="test")
    @patch("vps.sys.platform", "linux")
    @patch("vps.time")
    @patch("vps.memory_pressure", return_value=None)
    @patch("session.launch")
    def test_watcher_recovery_cancels_deadline_but_retries_do_not(self, launch, pressure, clock):
        for recovered in (True, False):
            with self.subTest(recovered=recovered):
                service = Service(OPTIONS)
                clock.monotonic.return_value = 0
                events = iter([
                    (0, STREAM, "account"), (1, STREAM, "live"), (5, WATCH, "live"),
                    (10, WATCH, "waiting"), (85, WATCH, "waiting"),
                    (115, WATCH, "live" if recovered else "waiting"),
                    (131, WATCH, "log"), (132, STREAM, "exit"), (133, WATCH, "exit"),
                ])

                def receive(timeout):
                    now, role, event = next(events)
                    clock.monotonic.return_value = now
                    return role, {"event": event, "message": event, "user": HOST, "code": 0}

                service.events = Mock()
                service.events.get.side_effect = receive
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(service.run(), 0 if recovered else 1)
                self.assertEqual(service.closing, not recovered)

    def test_credentials_not_in_worker_environment_or_logs(self):
        with patch.dict(os.environ, OPTIONS), patch("vps.ROOT") as root:
            (root / "vps.env").is_file.return_value = False
            service = Service(load_settings())
            self.assertFalse(set(OPTIONS).intersection(os.environ))
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                service.write("test", "mock-stream mock-watch")
            self.assertNotIn("mock-", output.getvalue())

    def test_requires_two_distinct_accounts_before_launch(self):
        for watch in ("", OPTIONS["SB_STREAM_TOKEN"]):
            with self.assertRaises(ValueError):
                Service(dict(OPTIONS, SB_WATCH_TOKEN=watch))

    def test_optional_streamer_uses_separate_credentials(self):
        for token in (OPTIONS["SB_STREAM_TOKEN"], OPTIONS["SB_WATCH_TOKEN"], "invalid token"):
            with self.assertRaises(ValueError):
                Service(dict(OPTIONS, SB_SECOND_TOKEN=token))
        self.assertNotIn("secondToken", Service(OPTIONS).config(STREAM))
        service = Service(dict(OPTIONS, SB_SECOND_TOKEN="mock-stream-extra"))
        self.assertEqual(service.config(STREAM)["secondToken"], "mock-stream-extra")
        self.assertNotIn("secondToken", service.config(WATCH))
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            service.write(STREAM, "mock-stream-extra")
        self.assertNotIn("extra", output.getvalue())

    @patch("session.launch")
    def test_late_second_account_updates_running_watcher_without_replacing_first(self, launch):
        second = "100000000000000004"
        service = Service(dict(OPTIONS, SB_SECOND_TOKEN="mock-stream-extra"))
        streamer, watcher = Mock(), Mock()
        launch.side_effect = [streamer, watcher]
        with contextlib.redirect_stdout(io.StringIO()):
            service.start(STREAM, remote=True)
            service.handle(STREAM, {"event": "account", "message": "ready", "user": HOST})
            service.handle(STREAM, {"event": "live", "message": "started"})
            service.handle(STREAM, {"event": "second_account", "message": "ready", "user": second})
            self.assertEqual(launch.call_count, 2)
            self.assertEqual(json.loads(watcher.stdin.write.call_args.args[0]), {"second_target": second})
            self.assertEqual(service.settings()["target"], HOST)
            service.handle(WATCH, {"event": "watcher_account", "message": "ready", "user": "viewer"})
            for number in (1, 2):
                service.handle(STREAM, {"event": "viewer_list", "number": number, "viewers": ["viewer"]})
            self.assertEqual(service.confirmed, {1, 2})
            service.handle(STREAM, {"event": "viewer_list", "number": 2, "viewers": ["someone-else"]})
            self.assertEqual(service.confirmed, {1})
            service.close()

    @patch("session.launch")
    def test_pair_starts_automatically_and_timer_ends_both(self, launch):
        service = Service(OPTIONS)
        streamer, watcher = Mock(), Mock()
        launch.side_effect = [streamer, watcher]
        service.events.put((STREAM, {"event": "account", "user": HOST, "message": "ready"}))
        service.events.put((STREAM, {"event": "live", "message": "connected"}))
        service.events.put((STREAM, {"event": "exit", "code": 0}))
        service.events.put((WATCH, {"event": "exit", "code": 1}))
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(service.run(), 0)
        self.assertEqual([call.args[0] for call in launch.call_args_list], [STREAM, WATCH])
        stream_config = launch.call_args_list[0].args[1]
        self.assertTrue(stream_config["lite"])
        self.assertFalse(stream_config["audio"])
        self.assertEqual(launch.call_args_list[1].args[1]["target"], HOST)
        watcher.stdin.close.assert_called()

    @patch("session.launch")
    def test_watcher_failure_stops_stream(self, launch):
        service = Service(OPTIONS)
        streamer, watcher = Mock(), Mock()
        launch.side_effect = [streamer, watcher]
        service.events.put((STREAM, {"event": "account", "user": HOST, "message": "ready"}))
        service.events.put((STREAM, {"event": "live", "message": "connected"}))
        service.events.put((WATCH, {"event": "exit", "code": 1}))
        service.events.put((STREAM, {"event": "exit", "code": 0}))
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(service.run(), 1)
        self.assertTrue(service.closing)
        streamer.stdin.close.assert_called()

    @patch("session.launch")
    def test_shutdown_during_login_never_launches_watcher(self, launch):
        service = Service(OPTIONS)
        service.events.put(("shutdown", {}))
        service.events.put((STREAM, {"event": "live", "message": "late event"}))
        service.events.put((STREAM, {"event": "exit", "code": 0}))
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(service.run(), 0)
        launch.assert_called_once()
