"""Optional guild-scoped slash commands for the desktop app."""
import asyncio
from concurrent.futures import Future
import threading

import discord
from discord import app_commands


class Controller(discord.Client):
    def __init__(self, guild, owner, events):
        super().__init__(intents=discord.Intents.none(), allowed_mentions=discord.AllowedMentions.none())
        self.guild = discord.Object(id=int(guild))
        self.owner = int(owner)
        self.events = events
        self.stopping = threading.Event()
        self.runner = None
        self.tree = app_commands.CommandTree(self)
        stream = app_commands.Group(name="stream", description="Điều khiển StreamBadge")
        watcher = app_commands.Group(name="watcher", description="Điều khiển Watcher")

        @stream.command(name="start", description="Phát video đã chọn trên máy")
        @app_commands.describe(watcher="Tự mở Watcher sau khi Go Live kết nối")
        async def start_stream(interaction: discord.Interaction, watcher: bool = False):
            await self.request(interaction, "pair" if watcher else "start_stream")

        @stream.command(name="stop", description="Dừng Streamer và Watcher ghép cặp")
        async def stop_stream(interaction: discord.Interaction):
            await self.request(interaction, "stop_stream")

        @stream.command(name="status", description="Xem trạng thái và đồng hồ của cả hai phiên")
        async def status(interaction: discord.Interaction):
            await self.request(interaction, "status")

        @stream.command(name="stop-all", description="Dừng cả hai, kể cả khi chạy riêng")
        async def stop_all(interaction: discord.Interaction):
            await self.request(interaction, "stop_all")

        @watcher.command(name="start", description="Xem người phát đã chọn trên máy")
        async def start_watcher(interaction: discord.Interaction):
            await self.request(interaction, "start_watcher")

        @watcher.command(name="stop", description="Dừng Watcher")
        async def stop_watcher(interaction: discord.Interaction):
            await self.request(interaction, "stop_watcher")

        for group in (stream, watcher):
            self.tree.add_command(group, guild=self.guild)

    def notify(self, event, message, **extra):
        self.events.put(("Bot", dict(event=event, message=message, source=self, **extra)))

    async def setup_hook(self):
        # Register only our two groups; a bulk sync would remove unrelated commands.
        for group in self.tree.get_commands(guild=self.guild):
            await self.http.upsert_guild_command(self.application_id, self.guild.id, group.to_dict(self.tree))

    async def on_ready(self):
        self.notify("ready", f"Đã kết nối @{self.user.name}. Dùng /stream status để kiểm tra.")

    async def on_disconnect(self):
        if not self.stopping.is_set():
            self.notify("offline", "Mất kết nối Discord. Đang kết nối lại…")

    async def on_resumed(self):
        self.notify("ready", "Đã kết nối lại Discord.")

    async def request(self, interaction, action):
        if interaction.guild_id != self.guild.id or interaction.user.id != self.owner:
            await interaction.response.send_message("Bạn không có quyền điều khiển phiên này.", ephemeral=True)
            return
        await interaction.response.defer(ephemeral=True, thinking=True)
        reply = Future()
        self.notify("command", action, reply=reply)
        try:
            message = await asyncio.wait_for(asyncio.wrap_future(reply), timeout=8)
        except TimeoutError:
            message = "StreamBadge không phản hồi. Kiểm tra ứng dụng trên máy."
        await interaction.edit_original_response(content=message)

    def connect_local(self, token):
        threading.Thread(target=self._run, args=(token,), daemon=True).start()

    def disconnect_local(self):
        self.stopping.set()
        task = self.runner
        if task and not task.done():
            task.get_loop().call_soon_threadsafe(task.cancel)

    async def _session(self, token):
        async with self:
            self.runner = asyncio.current_task()
            if not self.stopping.is_set():
                await self.start(token)

    def _run(self, token):
        message = "Đã ngắt bot."
        try:
            asyncio.run(self._session(token))
        except asyncio.CancelledError:
            pass
        except discord.LoginFailure:
            message = "Token bot không hợp lệ. Kiểm tra mục Bot trong Developer Portal."
        except (discord.Forbidden, discord.NotFound):
            message = "Kiểm tra bot đã vào đúng server với quyền applications.commands."
        except Exception as exc:
            message = f"Không kết nối được bot ({type(exc).__name__})."
        finally:
            self.notify("closed", message)
