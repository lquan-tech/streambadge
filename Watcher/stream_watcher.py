"""Single-channel Watcher, based on BadgeMaxxer's MIT-licensed StreamWatcher."""
import asyncio
import json
import os
import platform
import random
import sys
import threading
import time

from watcher_common import (
    CAPABILITIES, DEFAULT_MAX_ATTEMPTS, FATAL_GATEWAY_CODES, GATEWAY_CLOSE_CODES,
    GATEWAY_OFFLINE_LIMIT, GATEWAY_URL, MAX_SESSION_SECONDS, ORIGIN, STABLE_SECONDS,
    STEP_TIMEOUT, STREAM_JOIN_DELAY, TEARDOWN_PAUSE, VOICE_CLOSE_CODES,
    close_code, davey, log, wait_all, wait_any, websockets,
)
from watcher_voice import VoiceLink


class Subscription:
    """State belonging to exactly one Go Live key, not to the voice channel."""

    def __init__(self, user, number, location):
        self.key = f"guild:{location[0]}:{location[1]}:{user}"
        self.number = number
        self.live = asyncio.Event()
        self.since = 0.0
        self.task = None
        self.strategy = 0
        self.reset_request()

    def reset_request(self):
        self.requested = False
        self.rtc_server_id = self.rtc_channel_id = None
        self.token = self.endpoint = None
        self.details = asyncio.Event()
        self.deleted = asyncio.Event()
        self.link = None

    def report(self, message, event="log"):
        # Only the primary connection drives the paired-session watchdog.
        log(f"[Streamer {self.number}] {message}", event=event if self.number == 1 else "log",
            number=self.number, stream_state=event)

    def connected(self):
        return (self.link is not None and self.link.dave_ready.is_set()
                and not self.link.closed.is_set() and not self.deleted.is_set())

    def note_live(self, live):
        if live and not self.live.is_set():
            self.since = time.monotonic()
            self.live.set()
        elif not live and self.live.is_set():
            self.live.clear()
            self.deleted.set()
            self.report("Người phát đã dừng hoặc rời kênh.", "waiting")

    def dispatch(self, name, data):
        if not self.requested or self.key != data.get("stream_key"):
            return
        if name == "STREAM_CREATE":
            self.rtc_server_id = data.get("rtc_server_id")
            self.rtc_channel_id = data.get("rtc_channel_id")
        elif name == "STREAM_SERVER_UPDATE":
            self.token = data.get("token")
            self.endpoint = data.get("endpoint")
        elif name == "STREAM_DELETE":
            self.deleted.set()
        if self.rtc_server_id and self.token and self.endpoint:
            self.details.set()


class StreamWatcher:
    def __init__(self, token, target_id, guild, channel):
        self.token = token
        self.max_attempts = DEFAULT_MAX_ATTEMPTS
        self.keypair = davey.generate_p256_keypair()

        self.ws = None
        self.seq = None
        self.me = None
        self.session_id = None
        self.resume_url = None
        self.acked = True
        self.connected = asyncio.Event()
        self.fatal = False
        self.ready_count = 0
        self.session_ok = False

        self.location = (guild, channel)
        self.primary = Subscription(target_id, 1, self.location)
        self.targets = {target_id: self.primary}
        self.live_in_room = set()
        self.live_event = asyncio.Event()
        self.idle = asyncio.Event()
        self.voice_session_id = None

        self.main_idx = 0
        self.history = []
        self.supervisor = None
        self.tasks = []

        self.reset_attempt_state()

    def reset_attempt_state(self):
        self.joined_channel = None
        self.joined_event = asyncio.Event()
        self.voice_server = None
        self.voice_server_event = asyncio.Event()
        self.main_link = None
        self.voice_ready = False

    def add_target(self, user, number):
        if not isinstance(user, str) or not user.isascii() or not user.isdecimal() or not 17 <= len(user) <= 21:
            return
        if not isinstance(number, int) or number < 2 or user in self.targets or user == self.me:
            return
        if any(slot.number == number for slot in self.targets.values()):
            return
        # Keep the launcher's row number even if an earlier account failed.
        slot = Subscription(user, number, self.location)
        self.targets[user] = slot
        slot.report("Đã nhận ID người phát. Chờ Go Live trong cùng kênh.")
        # Voice state and the launcher's notification can arrive in either order.
        self.note_target(user, user in self.live_in_room)
        if self.voice_ready:
            slot.task = self.spawn(self.watch_stream(slot))

    def spawn(self, coro):
        task = asyncio.create_task(coro)

        def done(t):
            if not t.cancelled() and t.exception():
                log(f"Lỗi tác vụ nền: {type(t.exception()).__name__}")
                if t is self.supervisor and self.ws:
                    self.fatal = True
                    asyncio.create_task(self.ws.close())

        task.add_done_callback(done)
        self.tasks = [t for t in self.tasks if not t.done()]
        self.tasks.append(task)
        return task

    async def send_raw(self, op, data):
        await self.ws.send(json.dumps({"op": op, "d": data}))

    async def send(self, op, data):
        await asyncio.wait_for(self.connected.wait(), 30)
        await self.send_raw(op, data)

    async def try_send(self, op, data, timeout=4):
        try:
            await asyncio.wait_for(self.send(op, data), timeout)
        except Exception:
            pass

    async def heartbeat_loop(self, ws, interval):
        try:
            await asyncio.sleep(interval * random.random())
            while True:
                if not self.acked:
                    log("Gateway stopped answering, reconnecting.")
                    await ws.close(code=4000)
                    return
                self.acked = False
                await ws.send(json.dumps({"op": 1, "d": self.seq}))
                await asyncio.sleep(interval)
        except (websockets.ConnectionClosed, OSError):
            return

    async def identify(self):
        await self.send_raw(2, {
            "token": self.token,
            "capabilities": CAPABILITIES,
            "properties": {"os": platform.system(), "browser": "StreamBadge", "device": "desktop"},
            "compress": False,
            "client_state": {"guild_versions": {}},
        })

    async def run(self):
        failures = 0
        offline_since = None
        try:
            while not self.fatal:
                try:
                    self.session_ok = False
                    outcome = await self.connect_once()
                    offline_since = None
                    # closes before READY/RESUMED (4008 ...) keep the backoff growing
                    failures = 0 if self.session_ok else failures + 1
                except (OSError, websockets.WebSocketException, asyncio.TimeoutError) as exc:
                    failures += 1
                    if offline_since is None:
                        offline_since = time.monotonic()
                    outcome = "network error"
                    log(f"Gateway connection error: {exc!r}")
                    if failures >= 2 and self.resume_url:
                        log("Resume address not reachable, using the main gateway address.")
                        self.resume_url = None
                if self.fatal:
                    break
                if offline_since is not None and time.monotonic() - offline_since >= GATEWAY_OFFLINE_LIMIT:
                    log(f"Could not reach Discord for {GATEWAY_OFFLINE_LIMIT // 60} minutes. "
                        "Check your internet connection.")
                    break
                if failures >= self.max_attempts:
                    log("Không kết nối được Discord. Kiểm tra mạng và tài khoản.")
                    break
                delay = min(2 ** failures, 30) if failures else 1
                log(f"Kết nối lại sau {delay}s ({outcome}).", event="waiting")
                await asyncio.sleep(delay)
        finally:
            await self.cleanup()

    async def connect_once(self):
        resuming = bool(self.session_id and self.seq is not None)
        url = self.resume_url or GATEWAY_URL
        hb = None
        async with websockets.connect(url, max_size=None, origin=ORIGIN, close_timeout=2) as ws:
            self.ws = ws
            self.acked = True
            try:
                async for raw in ws:
                    msg = json.loads(raw)
                    op = msg.get("op")
                    if msg.get("s") is not None:
                        self.seq = msg["s"]
                    if op == 10:
                        interval = msg["d"]["heartbeat_interval"] / 1000.0
                        hb = asyncio.create_task(self.heartbeat_loop(ws, interval))
                        if resuming:
                            log("Resuming the gateway session.")
                            await self.send_raw(6, {"token": self.token,
                                                    "session_id": self.session_id,
                                                    "seq": self.seq})
                        else:
                            await self.identify()
                    elif op == 11:
                        self.acked = True
                    elif op == 1:
                        await ws.send(json.dumps({"op": 1, "d": self.seq}))
                    elif op == 7:
                        log("Gateway asked for a reconnect.")
                        await ws.close(code=4000)
                        return "reconnect requested"
                    elif op == 9:
                        if not msg.get("d"):
                            self.session_id = self.seq = self.resume_url = None
                        await ws.close(code=4000)
                        await asyncio.sleep(1 + random.random() * 4)
                        return "invalid session"
                    elif op == 0:
                        await self.dispatch(msg.get("t"), msg.get("d") or {})
                return "closed"
            except asyncio.CancelledError:
                await self.leave_voice()
                raise
            except websockets.ConnectionClosed as exc:
                code = close_code(exc)
                log(f"Gateway closed the connection: {code} "
                    f"{GATEWAY_CLOSE_CODES.get(code, '')}".rstrip())
                if code in FATAL_GATEWAY_CODES:
                    self.fatal = True
                    if code == 4004:
                        log("Discord từ chối token Watcher.")
                elif code in (4007, 4009):
                    self.session_id = self.seq = self.resume_url = None
                return f"closed {code}"
            finally:
                if hb:
                    hb.cancel()
                self.connected.clear()
                self.ws = None

    async def leave_voice(self):
        if self.ws is None:
            return
        try:
            for slot in list(self.targets.values()):
                if slot.requested:
                    await asyncio.wait_for(self.send_raw(19, {"stream_key": slot.key}), 2)
                    slot.requested = False
            if self.joined_channel:
                await asyncio.wait_for(self.send_raw(4, {"guild_id": self.joined_channel[0],
                                                         "channel_id": None, "self_mute": True,
                                                         "self_deaf": False, "self_video": False}), 2)
        except Exception:
            pass
        self.joined_channel = None

    async def cleanup(self):
        for t in self.tasks:
            t.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        await self.teardown(pause=0)


    async def dispatch(self, name, d):
        if name == "READY":
            self.session_ok = True
            first = self.ready_count == 0
            self.me = d["user"]["id"]
            self.session_id = d.get("session_id")
            base = d.get("resume_gateway_url")
            self.resume_url = f"{base}/?v=9&encoding=json" if base else None
            log(f"Đã đăng nhập Watcher ({self.me}).", event="watcher_account", user=self.me)
            if self.me in self.targets:
                log("Watcher cần tài khoản khác với Streamer.")
                self.fatal = True
                await self.ws.close()
                return
            if not any(g.get("id") == self.location[0] for g in d.get("guilds", [])):
                log("Tài khoản Watcher chưa ở trong server đã chọn.")
                self.fatal = True
                await self.ws.close()
                return
            self.ready_count += 1
            if not first:
                await self.restart_after_new_session()
            self.connected.set()
            log("Chờ người phát Go Live tại kênh đã chọn.", event="waiting")
            for guild in d.get("guilds", []):
                self.scan_guild(guild)
            self.start_supervisor()
        elif name == "RESUMED":
            self.session_ok = True
            self.connected.set()
            # A gateway reconnect can leave both media links intact. Restore
            # the desktop's per-stream state without rejoining either stream.
            log("Đã khôi phục kết nối Discord.", event="live" if self.primary.connected() else "waiting")
            for slot in self.targets.values():
                if slot is not self.primary and slot.connected():
                    slot.report("Vẫn đang xem Go Live.", "live")
        elif name == "READY_SUPPLEMENTAL":
            for guild in d.get("guilds", []):
                self.scan_guild(guild)
        elif name == "GUILD_CREATE":
            self.scan_guild(d)
        elif name == "VOICE_STATE_UPDATE":
            self.on_voice_state(d)
        elif name == "VOICE_SERVER_UPDATE":
            if (self.joined_channel and d.get("guild_id") == self.joined_channel[0]
                    and d.get("endpoint")):
                self.voice_server = d
                self.voice_server_event.set()
        elif name in ("STREAM_CREATE", "STREAM_SERVER_UPDATE", "STREAM_DELETE"):
            for slot in self.targets.values():
                slot.dispatch(name, d)

    async def restart_after_new_session(self):
        log("Discord started a fresh session, restarting the watch.")
        if self.supervisor:
            self.supervisor.cancel()
            await asyncio.gather(self.supervisor, return_exceptions=True)
            self.supervisor = None
        await self.teardown(pause=0)
        self.voice_session_id = None
        self.live_in_room.clear()
        for slot in self.targets.values():
            slot.live.clear()
        self.live_event.clear()
        self.idle.set()

    def scan_guild(self, guild):
        if guild.get("unavailable") or guild.get("id") != self.location[0]:
            return
        for vs in guild.get("voice_states", []):
            self.on_voice_state({**vs, "guild_id": self.location[0]})

    def note_target(self, uid, live):
        if uid not in self.targets:
            return
        self.targets[uid].note_live(live)
        if any(slot.live.is_set() for slot in self.targets.values()):
            self.idle.clear()
            self.live_event.set()
        else:
            self.live_event.clear()
            self.idle.set()

    def on_voice_state(self, d):
        uid = d.get("user_id")
        if not uid or d.get("guild_id") != self.location[0]:
            return
        if uid == self.me:
            if d.get("session_id"):
                self.voice_session_id = d["session_id"]
            if (d.get("channel_id") and self.joined_channel
                    and d["channel_id"] == self.joined_channel[1]):
                self.joined_event.set()
        else:
            live = d.get("channel_id") == self.location[1] and bool(d.get("self_stream"))
            if live:
                self.live_in_room.add(uid)
            else:
                self.live_in_room.discard(uid)
            self.note_target(uid, live)

    def start_supervisor(self):
        if self.supervisor is None or self.supervisor.done():
            self.supervisor = self.spawn(self.supervise())

    def session_candidates(self):
        values = []
        for value in (self.voice_session_id, self.session_id):
            if value and value not in values:
                values.append(value)
        return values

    def stream_strategy(self, slot):
        sids = self.session_candidates()
        sid_names = {}
        for name, value in (("voice", self.voice_session_id), ("gateway", self.session_id)):
            if value:
                sid_names.setdefault(value, name)
        rtc = slot.rtc_channel_id or slot.rtc_server_id
        minus_one = None
        if slot.rtc_server_id and str(slot.rtc_server_id).isdigit():
            minus_one = str(int(slot.rtc_server_id) - 1)
        groups = []
        for name, value in (("rtc", rtc), ("rtc_server-1", minus_one),
                            ("channel", self.joined_channel[1]),
                            ("rtc_server", slot.rtc_server_id)):
            if value and value not in [g[1] for g in groups]:
                groups.append((name, value))
        port = str(slot.endpoint or "").partition(":")[2]
        port_options = [True, False] if port and port not in ("80", "443") else [True]
        combos = []
        for video in (True, False):
            for gname, gval in groups:
                for sid in sids:
                    for keep in port_options:
                        combos.append({
                            "session_id": sid, "group_id": gval, "video": video, "keep_port": keep,
                            "desc": (f"session={sid_names[sid]}, group={gname}, video={video}, "
                                     f"port={'kept' if keep else 'stripped'}")})
        return combos[slot.strategy % len(combos)]

    async def supervise(self):
        attempts = 0
        while True:
            await self.live_event.wait()
            if not self.connected.is_set():
                # the gateway loop reconnects and gives up after GATEWAY_OFFLINE_LIMIT on its own
                await self.connected.wait()
                continue
            attempts += 1
            guild_id, channel_id = self.location
            started = time.time()
            try:
                outcome = await self.attempt(attempts, guild_id, channel_id)
            except Exception as exc:
                outcome = ("failed", f"unexpected error {exc!r}", None, None)
            held = time.time() - started
            if not self.live_event.is_set():
                outcome = ("ended",)
            log("Đã ngắt kết nối thoại.", event="waiting")
            await self.teardown()

            if outcome[0] in ("ended", "cycle"):
                attempts = 0
                if outcome[0] == "ended":
                    log("Đang chờ lần phát tiếp theo.")
                continue

            if not self.connected.is_set():
                attempts -= 1
                log("Lost the connection to Discord, trying again once it is back.")
                continue

            _, reason, which, code = outcome
            self.history.append(f"attempt {attempts}: {reason}")
            if held >= STABLE_SECONDS:
                attempts = 1
            elif which == "voice":
                self.main_idx += 1
            if attempts >= self.max_attempts:
                await self.give_up()
                return
            delay = min(2 * attempts, 15)
            log(f"Lỗi: {reason}. Thử lại sau {delay}s.")
            await asyncio.sleep(delay)

    async def give_up(self):
        log(f"Dừng sau {self.max_attempts} lần kết nối thất bại.")
        for line in self.history[-self.max_attempts:]:
            log(f"  {line}")
        self.fatal = True
        if self.ws:
            await self.ws.close()

    async def attempt(self, n, guild_id, channel_id):
        self.reset_attempt_state()
        self.joined_channel = (guild_id, channel_id)
        log(f"Vào kênh thoại, đã tắt mic ({n}/{self.max_attempts}).")
        await self.send(4, {"guild_id": guild_id, "channel_id": channel_id,
                            "self_mute": True, "self_deaf": False, "self_video": False})
        if not await wait_all([self.joined_event, self.voice_server_event], STEP_TIMEOUT):
            return ("failed", "Discord never returned voice server details "
                              "(no permission to connect, or channel full?)", "join", None)

        candidates = self.session_candidates()
        main_sid = candidates[self.main_idx % len(candidates)]
        sid_label = "voice" if main_sid == self.voice_session_id else "gateway"
        vs = self.voice_server
        link = VoiceLink("voice", vs["endpoint"], guild_id, self.me, main_sid,
                         vs["token"], channel_id, self.keypair)
        self.main_link = link
        link.task = self.spawn(link.run())
        log(f"Main voice connection using {sid_label} session id.")
        await wait_any([link.ready, link.closed], STEP_TIMEOUT)
        if link.closed.is_set():
            return ("failed", f"main voice closed {link.closed_code} "
                              f"{VOICE_CLOSE_CODES.get(link.closed_code, '')}".strip(),
                    "voice", link.closed_code)
        if not link.ready.is_set():
            return ("failed", "main voice connection never completed", "voice", None)
        await wait_any([link.dave_ready, link.closed], STEP_TIMEOUT)
        if link.closed.is_set():
            return ("failed", f"main voice closed {link.closed_code} "
                              f"{VOICE_CLOSE_CODES.get(link.closed_code, '')}".strip(),
                    "voice", link.closed_code)
        if not link.dave_ready.is_set():
            log("Voice encryption not confirmed yet, continuing anyway.")

        self.voice_ready = True
        for slot in self.targets.values():
            slot.task = self.spawn(self.watch_stream(slot))
        await wait_any([link.closed, self.idle], MAX_SESSION_SECONDS)
        if self.idle.is_set():
            return ("ended",)
        if link.closed.is_set():
            return ("failed", f"voice connection dropped ({link.closed_code})",
                    "voice", link.closed_code)
        log(f"Session hit the {MAX_SESSION_SECONDS / 3600:g}h cap, cycling the connection.")
        return ("cycle",)

    async def watch_stream(self, slot):
        """A lost stream only reconnects its own link, never the shared voice."""
        failures = 0
        while True:
            await slot.live.wait()
            await self.connected.wait()
            if not slot.live.is_set():
                continue
            started = time.monotonic()
            try:
                await self.open_stream(slot)
            except Exception as exc:
                slot.report(f"Lỗi kết nối luồng: {type(exc).__name__}.")
            finally:
                await self.close_stream(slot)
            slot.report("Đã ngắt kết nối luồng.", "waiting")
            if not slot.live.is_set():
                failures = slot.strategy = 0
                continue
            if time.monotonic() - started >= STABLE_SECONDS:
                failures = 0
            failures += 1
            if failures >= self.max_attempts and slot is self.primary and len(self.targets) == 1:
                await self.give_up()
                return
            delay = min(2 ** min(failures, 6), 60)
            slot.report(f"Thử kết nối lại sau {delay}s.")
            await asyncio.sleep(delay)

    async def open_stream(self, slot):
        # A new stream can be advertised before its media server is ready.
        wait = STREAM_JOIN_DELAY - (time.monotonic() - slot.since)
        if wait > 0:
            await wait_any([slot.deleted], wait)
        if not slot.live.is_set() or slot.deleted.is_set():
            return
        slot.report("Đang mở luồng Go Live.")
        slot.requested = True
        await self.send(20, {"stream_key": slot.key})
        await wait_any([slot.details, slot.deleted], STEP_TIMEOUT)
        if slot.deleted.is_set() or not slot.details.is_set():
            slot.report("Không nhận được thông tin luồng.")
            return
        strat = self.stream_strategy(slot)
        link = VoiceLink(f"stream {slot.number}", slot.endpoint, slot.rtc_server_id, self.me,
                         strat["session_id"], slot.token, strat["group_id"], self.keypair,
                         video=strat["video"], keep_port=strat["keep_port"],
                         channel_id=slot.rtc_channel_id)
        slot.link = link
        link.task = self.spawn(link.run())
        for ready in (link.ready, link.dave_ready):
            await wait_any([ready, link.closed, slot.deleted], STEP_TIMEOUT)
            if slot.deleted.is_set():
                return
            if link.closed.is_set() or not ready.is_set():
                slot.strategy += 1
                slot.report(f"Không kết nối được luồng (mã {link.closed_code}).")
                return
        slot.report("Đã kết nối luồng Go Live.", "live")
        await wait_any([link.closed, slot.deleted], None)

    async def close_stream(self, slot):
        try:
            if slot.requested and self.connected.is_set():
                slot.requested = False
                await self.try_send(19, {"stream_key": slot.key})
        finally:
            if slot.link:
                slot.link.task.cancel()
                await asyncio.gather(slot.link.task, return_exceptions=True)
            slot.reset_request()

    async def teardown(self, pause=TEARDOWN_PAUSE):
        self.voice_ready = False
        tasks = [slot.task for slot in self.targets.values() if slot.task]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for slot in self.targets.values():
            slot.task = None
            slot.reset_request()
        if self.joined_channel and self.connected.is_set():
            await self.try_send(4, {"guild_id": self.joined_channel[0], "channel_id": None,
                                    "self_mute": True, "self_deaf": False, "self_video": False})
        if self.main_link:
            self.main_link.task.cancel()
            await asyncio.gather(self.main_link.task, return_exceptions=True)
        if pause and self.joined_channel:
            await asyncio.sleep(pause)
        self.reset_attempt_state()


async def main(config, commands):
    watcher = StreamWatcher(config["token"], config["target"], config["guild"], config["channel"])
    loop = asyncio.get_running_loop()
    task = asyncio.create_task(watcher.run())

    def read_commands():
        # The desktop sends numbered targets. The VPS still sends second_target.
        try:
            for line in commands:
                message = json.loads(line)
                if "second_target" in message:
                    loop.call_soon_threadsafe(watcher.add_target, message["second_target"], 2)
                else:
                    loop.call_soon_threadsafe(watcher.add_target, message.get("add_target"), message.get("number"))
        finally:
            if not loop.is_closed():
                loop.call_soon_threadsafe(task.cancel)

    threading.Thread(target=read_commands, daemon=True).start()
    try:
        await task
    except asyncio.CancelledError:
        return 0
    return 1


if __name__ == "__main__":
    try:
        # A dedicated reader keeps buffered commands together with the initial config.
        commands = os.fdopen(os.dup(sys.stdin.fileno()), "rb")
        sys.exit(asyncio.run(main(json.loads(commands.readline()), commands)))
    except Exception as exc:
        log(f"Không thể chạy Watcher: {type(exc).__name__}.")
        sys.exit(1)
