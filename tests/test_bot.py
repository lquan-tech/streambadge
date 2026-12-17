"""Exercise Discord interactions through the desktop queue without network access."""
import asyncio
from concurrent.futures import Future
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from discord_bot import Controller
import streambadge as app


GUILD, ROOM, OWNER = range(10**17, 10**17 + 3)


def interaction(guild=GUILD, user=OWNER):
    return SimpleNamespace(guild_id=guild, user=SimpleNamespace(id=user),
                           response=AsyncMock(), edit_original_response=AsyncMock())


class BotTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        root = app.tk.Tk()
        root.withdraw()
        self.addCleanup(root.destroy)
        self.ui = app.App(root)
        self.ui.link.insert(0, f"https://discord.com/channels/{GUILD}/{ROOM}")
        self.ui.tokens[app.STREAM].insert(0, "test-stream-secret")
        self.ui.tokens[app.WATCH].insert(0, "test-watcher-secret")
        self.bot = self.ui.bot = Controller(GUILD, OWNER, self.ui.events)
        self.stream = self.bot.tree.get_command("stream", guild=self.bot.guild)

    async def test_only_selected_owner_in_selected_guild(self):
        for call in (interaction(user=ROOM), interaction(guild=ROOM), interaction(guild=None)):
            await self.stream.get_command("start").callback(call, True)
            self.assertTrue(call.response.send_message.await_args.kwargs["ephemeral"])
            self.assertTrue(self.ui.events.empty())

    async def invoke(self, name, *args):
        call = interaction()
        task = asyncio.create_task(self.stream.get_command(name).callback(call, *args))
        await asyncio.sleep(0)
        self.ui.handle(*self.ui.events.get_nowait())
        await task
        self.assertTrue(call.response.defer.await_args.kwargs["ephemeral"])
        result = call.edit_original_response.await_args.kwargs["content"]
        self.assertNotIn("secret", result)
        return result

    @patch("session.launch")
    async def test_pair_is_idempotent_and_reports_pending(self, launch):
        await self.invoke("start", True)
        await self.invoke("start", True)
        launch.assert_called_once()
        self.assertIn("Chờ Streamer", await self.invoke("status"))
        await self.invoke("stop-all")
        launch.return_value.stdin.close.assert_called_once()

    @patch("session.launch")
    async def test_expired_and_disconnected_requests_never_start_workers(self, launch):
        request = Future()
        request.cancel()
        self.bot.notify("command", "pair", reply=request)
        self.ui.handle(*self.ui.events.get_nowait())
        self.bot.disconnect_local()
        self.assertIn("đã đóng", await self.invoke("start", True))
        launch.assert_not_called()

    @patch("streambadge.messagebox.showerror")
    async def test_invalid_config_returns_private_error_without_popup(self, popup):
        self.ui.tokens[app.WATCH].delete(0, "end")
        self.assertIn("Watcher", await self.invoke("start", True))
        self.assertFalse(self.ui.paired)
        popup.assert_not_called()
