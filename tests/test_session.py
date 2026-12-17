"""Offline checks for paired startup/stop and the channel boundary of the Watcher."""
import asyncio
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import AsyncMock, Mock, patch

import streambadge as app

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Watcher"))
import stream_watcher as watcher

GUILD, ROOM, HOST, VIEWER = (str(10**17 + i) for i in range(4))


class SessionTest(unittest.TestCase):
    def setUp(self):
        root = app.tk.Tk()
        root.withdraw()
        self.addCleanup(root.destroy)
        self.ui = app.App(root)
        self.ui.link.insert(0, f"https://discord.com/channels/{GUILD}/{ROOM}")
        self.ui.tokens[app.STREAM].insert(0, "example-a")
        self.ui.tokens[app.WATCH].insert(0, "example-b")

    @patch("session.launch")
    def test_timed_stream_stops_its_watcher(self, launch):
        streamer, viewer = Mock(), Mock()
        launch.side_effect = [streamer, viewer]
        self.ui.toggle_pair()
        self.ui.handle(app.STREAM, {"event": "account", "user": HOST, "message": "ready"})
        self.assertEqual(launch.call_count, 1)
        self.ui.handle(app.STREAM, {"event": "live", "message": "connected"})
        self.assertEqual(launch.call_args.args[1], {
            "guild": GUILD, "channel": ROOM, "target": HOST, "token": "example-b",
        })
        self.ui.handle(app.STREAM, {"event": "exit", "code": 0})
        viewer.stdin.close.assert_called_once()
        self.ui.handle(app.WATCH, {"event": "exit", "code": 0})
        self.assertFalse(self.ui.children)
        self.assertEqual(self.ui.link["state"], "normal")

    @patch("session.launch")
    def test_stop_during_startup_cancels_pending_viewer(self, launch):
        self.ui.toggle_pair()
        self.ui.stop_all()
        self.ui.handle(app.STREAM, {"event": "live", "message": "late event"})
        self.assertEqual(launch.call_count, 1)


class WatcherTest(unittest.IsolatedAsyncioTestCase):
    async def test_voice_and_stream_in_selected_room_only(self):
        w = watcher.StreamWatcher("example", HOST, GUILD, ROOM)
        w.ws = AsyncMock()
        commands = []
        connected = asyncio.Event()

        async def send(raw):
            frame = json.loads(raw)
            op, data = frame["op"], frame["d"]
            commands.append((op, data))
            if op == 4 and data["channel_id"]:
                await w.dispatch("VOICE_STATE_UPDATE", {
                    "user_id": VIEWER, "channel_id": ROOM, "guild_id": GUILD, "session_id": "sid",
                })
                await w.dispatch("VOICE_SERVER_UPDATE", {"guild_id": GUILD, "endpoint": "example", "token": "fake"})
            if op == 20:
                await w.dispatch("STREAM_CREATE", dict(data, rtc_server_id="42", rtc_channel_id="41"))
                await w.dispatch("STREAM_SERVER_UPDATE", dict(data, endpoint="example", token="fake"))

        async def fake_voice(link):
            link.ready.set()
            link.dave_ready.set()
            await link.closed.wait()

        def log(message, **kwargs):
            if kwargs.get("event") == "live":
                connected.set()

        w.ws.send.side_effect = send
        with patch.object(watcher.VoiceLink, "run", fake_voice), patch.object(watcher, "log", log), \
                patch.object(watcher, "STREAM_JOIN_DELAY", 0):
            await w.dispatch("READY", {"user": {"id": VIEWER}, "guilds": [{"id": GUILD}]})
            target = {"user_id": HOST, "guild_id": GUILD, "self_stream": True}
            await w.dispatch("VOICE_STATE_UPDATE", dict(target, channel_id="other"))
            self.assertFalse(w.live_event.is_set())
            await w.dispatch("VOICE_STATE_UPDATE", dict(target, channel_id=ROOM))
            await asyncio.wait_for(connected.wait(), 2)
            self.assertEqual(commands[0][1]["channel_id"], ROOM)
            self.assertEqual(commands[1], (20, {"stream_key": f"guild:{GUILD}:{ROOM}:{HOST}"}))
            await w.dispatch("VOICE_STATE_UPDATE", dict(target, channel_id="other"))
            self.assertTrue(w.primary.deleted.is_set())
            self.assertFalse(w.live_event.is_set())
            w.supervisor.cancel()
            await asyncio.gather(w.supervisor, return_exceptions=True)
            await w.cleanup()
            self.assertEqual(commands[-1][0], 4)
            self.assertIsNone(commands[-1][1]["channel_id"])

    async def test_multiple_streams_are_independent_and_share_one_voice_join(self):
        second = str(10**17 + 4)
        fourth = str(10**17 + 5)
        w = watcher.StreamWatcher("example", HOST, GUILD, ROOM)
        w.ws = AsyncMock()
        commands = []
        started = asyncio.Queue()
        left = asyncio.Event()

        async def send(raw):
            frame = json.loads(raw)
            op, data = frame["op"], frame["d"]
            commands.append((op, data))
            if op == 4 and data["channel_id"]:
                await w.dispatch("VOICE_STATE_UPDATE", {
                    "user_id": VIEWER, "channel_id": ROOM, "guild_id": GUILD, "session_id": "sid",
                })
                await w.dispatch("VOICE_SERVER_UPDATE", {"guild_id": GUILD, "endpoint": "voice", "token": "fake"})
            if op == 20:
                host = data["stream_key"].split(":")[-1]
                await w.dispatch("STREAM_SERVER_UPDATE", dict(data, endpoint=host, token="token-" + host))
                await w.dispatch("STREAM_CREATE", dict(data, rtc_server_id=host, rtc_channel_id=host))
            if op == 19 and data["stream_key"].endswith(second):
                left.set()

        async def fake_voice(link):
            link.ready.set()
            link.dave_ready.set()
            if link.video:
                started.put_nowait(link)
            await link.closed.wait()

        w.ws.send.side_effect = send
        with patch.object(watcher.VoiceLink, "run", fake_voice), patch.object(watcher, "log"), \
                patch.object(watcher, "STREAM_JOIN_DELAY", 0):
            try:
                await w.dispatch("READY", {"user": {"id": VIEWER}, "guilds": [{"id": GUILD}]})
                state = {"guild_id": GUILD, "channel_id": ROOM, "self_stream": True}
                await w.dispatch("VOICE_STATE_UPDATE", dict(state, user_id=HOST))
                first = await asyncio.wait_for(started.get(), 2)
                # Voice state can precede the launcher's second account notification.
                await w.dispatch("VOICE_STATE_UPDATE", dict(state, user_id=second))
                self.assertTrue(started.empty())
                w.add_target(second, 2)
                w.add_target(second, 2)
                other = await asyncio.wait_for(started.get(), 2)
                # A failed third login must not shift the next stream's number.
                w.add_target(fourth, 2)
                w.add_target(second, 4)
                w.add_target(fourth, 4)
                await w.dispatch("VOICE_STATE_UPDATE", dict(state, user_id=fourth))
                last = await asyncio.wait_for(started.get(), 2)
                self.assertEqual(w.targets[fourth].number, 4)
                for link, host in ((first, HOST), (other, second), (last, fourth)):
                    self.assertEqual(link.server_id, host)
                    self.assertEqual(link.token, "token-" + host)
                self.assertEqual(first.session_id, other.session_id)
                self.assertEqual(first.session_id, last.session_id)
                with patch.object(watcher, "log") as resumed:
                    await w.dispatch("RESUMED", {})
                    updates = [call.kwargs for call in resumed.call_args_list]
                    self.assertEqual(updates[0]["event"], "live")
                    self.assertEqual(updates[1], {"event": "log", "number": 2, "stream_state": "live"})
                    self.assertEqual(updates[2], {"event": "log", "number": 4, "stream_state": "live"})
                self.assertEqual([op for op, _ in commands], [4, 20, 20, 20])
                await w.dispatch("STREAM_DELETE", {"stream_key": "guild:wrong:room:" + HOST})
                await w.dispatch("VOICE_STATE_UPDATE", dict(state, user_id=second, self_stream=False))
                await asyncio.wait_for(left.wait(), 2)
                self.assertFalse(first.task.done())
                self.assertFalse(last.task.done())
                self.assertFalse(w.primary.deleted.is_set())
                self.assertFalse(w.main_link.task.done())
                self.assertEqual(commands[-1], (19, {"stream_key": f"guild:{GUILD}:{ROOM}:{second}"}))
            finally:
                await w.cleanup()
            self.assertTrue(first.task.done())
            self.assertTrue(other.task.done())
            self.assertTrue(last.task.done())
            self.assertEqual([op for op, _ in commands], [4, 20, 20, 20, 19, 19, 19, 4])
