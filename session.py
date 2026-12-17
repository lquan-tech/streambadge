"""Shared worker lifecycle for desktop and server mode."""
import json
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CHANNEL = re.compile(r"https://(?:(?:canary|ptb)\.)?discord\.com/channels/([0-9]{17,21})/([0-9]{17,21})/?")
VIDEO_TYPES = (".mp4", ".mkv", ".mov", ".webm")
STREAM, WATCH = "Streamer", "Watcher"


def room_config(link):
    match = CHANNEL.fullmatch(link.strip().split("?")[0])
    if not match:
        raise ValueError("Dán liên kết kênh thoại: https://discord.com/channels/ID_SERVER/ID_KÊNH")
    return dict(zip(("guild", "channel"), match.groups()))


def launch(role, config, events):
    if role == STREAM:
        if not shutil.which("node") or not shutil.which("ffmpeg"):
            raise ValueError("Cần Node.js ≥ 22.18 và FFmpeg trong PATH.")
        command = ["node", "Streamer/streamer.js"]
    else:
        command = [sys.executable, "-X", "utf8", "-u", "Watcher/stream_watcher.py"]
    child = subprocess.Popen(
        command, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        text=True, encoding="utf-8", errors="replace",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    try:
        child.stdin.write(json.dumps(config) + "\n")
        child.stdin.flush()
    except OSError:
        child.kill()
        child.wait()
        raise

    def read_events():
        with child.stdout:
            for line in child.stdout:
                try:
                    data = json.loads(line)
                except ValueError:
                    continue  # external libraries also print unstructured diagnostics
                if isinstance(data, dict) and isinstance(data.get("message"), str):
                    events.put((role, data))
        events.put((role, {"event": "exit", "code": child.wait()}))

    threading.Thread(target=read_events, daemon=True).start()
    return child


class Session:
    def __init__(self):
        self.events = queue.SimpleQueue()
        self.children = {}
        self.stopping = set()
        self.paired = False
        self.closing = False
        self.bot = None
        self.started = {}
        self.elapsed = {STREAM: 0, WATCH: 0}
        self.status = {STREAM: "Sẵn sàng", WATCH: "Sẵn sàng"}
        self.deadlines = {}

    def controls(self):
        """Desktop hook to refresh buttons and fields."""

    def clock(self, role):
        seconds = self.elapsed[role]
        if role in self.started:
            seconds = int(time.monotonic() - self.started[role])
        return f"{seconds//3600:02}:{seconds//60%60:02}:{seconds%60:02}"

    def state(self, role, status):
        if role in self.started and status not in ("Đang phát", "Đang xem"):
            self.elapsed[role] = int(time.monotonic() - self.started.pop(role))
        self.status[role] = status

    def check_stops(self):
        for role, deadline in list(self.deadlines.items()):
            if time.monotonic() >= deadline:
                del self.deadlines[role]
                child = self.children.get(role)
                if child and child.poll() is None:
                    child.kill()

    def remote_command(self, action):
        if action == "status":
            lines = []
            for role in (STREAM, WATCH):
                status = self.status[role]
                if role == WATCH and self.paired and WATCH not in self.children:
                    status = "Chờ Streamer"
                lines.append(f"**{role}** · {status} · `{self.clock(role)}`")
            return "\n".join(lines)
        if action == "stop_all":
            if not self.children:
                return "Không có phiên đang chạy."
            self.stop_all()
            return "Đang dừng tất cả."
        if action == "pair":
            if self.children:
                return "Đã có phiên hoạt động. Dùng /stream status để kiểm tra."
            self.paired = True
            return self.start(STREAM, remote=True) or "Đang mở Streamer. Watcher sẽ chạy sau khi kết nối."
        roles = {"start_stream": STREAM, "stop_stream": STREAM, "start_watcher": WATCH, "stop_watcher": WATCH}
        if action not in roles:
            return "Lệnh không hợp lệ."
        role = roles[action]
        if action.startswith("stop_"):
            if role == WATCH and self.paired and WATCH not in self.children:
                self.paired = False
                self.controls()
                return "Đã hủy tự mở Watcher."
            if role not in self.children:
                return f"{role} chưa chạy."
            self.toggle(role)
            return f"Đang dừng {role}."
        if role in self.children or self.stopping:
            return "Đã có phiên đang chạy hoặc đang dừng. Xem /stream status."
        if role == WATCH and self.paired:
            return "Watcher đang chờ Streamer kết nối."
        return self.start(role, remote=True) or f"Đang mở {role}."

    def handle_bot(self, data):
        event, message = data["event"], data["message"]
        if event == "command":
            reply = data["reply"]
            if not reply.set_running_or_notify_cancel():
                return
            if self.closing or self.bot is None or data["source"] is not self.bot or self.bot.stopping.is_set():
                reply.set_result("Phiên điều khiển đã đóng.")
                return
            self.write("Bot", f"Lệnh: {message}")
            try:
                reply.set_result(self.remote_command(message))
            except Exception as exc:
                self.write("Bot", f"Lỗi điều khiển: {type(exc).__name__}.")
                reply.set_result("Lỗi điều khiển. Kiểm tra StreamBadge trên máy.")
            return
        if data["source"] is self.bot:
            self.bot_status(event, message)

    def config(self, role):
        options = self.settings()
        data = room_config(options["link"])
        token = options[role]
        if not token or len(token) > 512 or re.search(r"\s", token):
            raise ValueError(f"Kiểm tra token {role}.")
        if (self.paired or self.children) and options[STREAM] == options[WATCH]:
            raise ValueError("Cần hai tài khoản khác nhau.")
        data["token"] = token
        if role == STREAM:
            value = options["minutes"]
            if not re.fullmatch("[0-9]{1,6}", value):
                raise ValueError("Thời lượng phải là số phút từ 0 đến 999999.")
            file = options["file"]
            if file and (not Path(file).is_file() or Path(file).suffix.lower() not in VIDEO_TYPES):
                raise ValueError("Chọn lại tệp video.")
            data.update(file=file, minutes=int(value), audio=options["audio"])
        else:
            data["target"] = options["target"]
            if (not self.paired or STREAM in self.children) and not re.fullmatch("[0-9]{17,21}", data["target"]):
                raise ValueError("Nhập ID Discord của người phát.")
        return data

    def toggle_pair(self):
        if self.children:
            self.stop_all()
            return
        self.paired = True
        self.start(STREAM)

    def toggle(self, role):
        if role in self.children:
            if role == STREAM and self.paired:
                self.stop_all()
            else:
                self.stop(role)
        else:
            self.start(role)

    def start(self, role, remote=False):
        try:
            if self.paired and role == STREAM:
                self.config(WATCH)
            data = self.config(role)
            self.children[role] = launch(role, data, self.events)
        except (ValueError, OSError) as exc:
            self.paired = False
            self.controls()
            error = str(exc) if isinstance(exc, ValueError) else "Không mở được tiến trình. Kiểm tra cài đặt trên máy."
            self.write(role, error)
            if not remote:
                self.local_error(error)
            return error
        self.elapsed[role] = 0
        self.state(role, "Đang kết nối")
        self.write(role, "Khởi động…")
        self.controls()

    def stop(self, role):
        if role in self.stopping or role not in self.children:
            return
        child = self.children[role]
        self.stopping.add(role)
        self.paired = False
        self.state(role, "Đang dừng")
        child.stdin.close()
        self.deadlines[role] = time.monotonic() + 8
        self.controls()

    def stop_all(self):
        for role in (WATCH, STREAM):
            self.stop(role)

    def close(self):
        self.closing = True
        if self.bot:
            self.bot.disconnect_local()
        self.stop_all()

    def handle(self, role, data):
        if role == "Bot":
            self.handle_bot(data)
            return
        event = data.get("event")
        if event == "exit":
            child = self.children.pop(role)
            child.stdin.close()
            failed = data["code"] != 0 and role not in self.stopping
            self.stopping.discard(role)
            self.deadlines.pop(role, None)
            self.state(role, "Lỗi" if failed else "Đã dừng")
            self.write(role, "Đã dừng do lỗi. Kiểm tra nhật ký và thư viện trong README." if failed else "Đã dừng.")
            if self.paired and role == STREAM:
                self.stop(WATCH)
            self.paired = False
            self.controls()
            return
        if role in self.stopping:
            return
        self.write(role, data["message"])
        if event == "account" and role == STREAM and WATCH not in self.children:
            self.set_target(data["user"])
            self.controls()
        elif event == "live":
            self.started.setdefault(role, time.monotonic())
            self.state(role, "Đang phát" if role == STREAM else "Đang xem")
            if role == STREAM and self.paired and WATCH not in self.children:
                return self.start(WATCH, remote=True)
        elif event == "waiting":
            self.state(role, "Đang chờ")
