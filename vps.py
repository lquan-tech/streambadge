"""Run a Streamer and its Watcher, optionally with a second broadcast."""
import argparse
import json
import os
import queue
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

from session import ROOT, STREAM, WATCH, Session


def memory_pressure(children, proc=Path("/proc")):
    """Check anonymous memory only: Linux can reclaim file-backed pages."""
    try:
        info = {line.split(":")[0]: int(line.split()[1]) // 1024
                for line in (proc / "meminfo").read_text().splitlines()
                if line.startswith(("MemTotal:", "MemAvailable:"))}
        if info["MemTotal"] > 640 or info["MemAvailable"] >= 128:
            return None
        anon = 0
        for child in children:
            for line in (proc / str(child.pid) / "status").read_text().splitlines():
                if line.startswith("RssAnon:"):
                    anon += int(line.split()[1])
                    break
        if anon >= 280 * 1024:
            return anon // 1024, info["MemAvailable"]
    except (OSError, KeyError, ValueError, IndexError):
        # A worker may have exited while its status was being read.
        return None


def load_settings():
    values = {}
    path = ROOT / "vps.env"
    if path.is_file():
        for number, line in enumerate(path.read_text(encoding="utf-8-sig").splitlines(), 1):
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            key, sep, value = line.partition("=")
            if not sep or not re.fullmatch(r"SB_[A-Z_]+", key):
                raise ValueError(f"Kiểm tra dòng {number} trong vps.env.")
            values[key] = value.strip()
    # Compose injects the settings as environment variables. Keep them out of workers.
    for key in list(os.environ):
        if key.startswith("SB_"):
            values[key] = os.environ.pop(key).strip()
    return values


class Service(Session):
    def __init__(self, values):
        super().__init__()
        self.paired = True
        audio = values.get("SB_AUDIO", "0")
        if audio not in ("0", "1"):
            raise ValueError("SB_AUDIO chỉ nhận 0 hoặc 1.")
        video = values.get("SB_VIDEO", "")
        self.options = {
            "link": values.get("SB_CHANNEL", ""),
            STREAM: values.get("SB_STREAM_TOKEN", ""),
            WATCH: values.get("SB_WATCH_TOKEN", ""),
            "target": "",
            "file": str((ROOT / video).resolve()) if video else "",
            "audio": audio == "1", "minutes": values.get("SB_MINUTES", "0"),
        }
        self.second = values.get("SB_SECOND_TOKEN", "")
        if self.second and (len(self.second) > 512 or re.search(r"\s", self.second)
                            or self.second in (self.options[STREAM], self.options[WATCH])):
            raise ValueError("Streamer 2 cần token riêng, khác Streamer 1 và Watcher.")
        self.viewer_id = None
        self.confirmed = set()
        # The first Streamer starts the Watcher. The second signs in later.
        self.config(STREAM)
        self.config(WATCH)

    def config(self, role):
        data = super().config(role)
        if role == STREAM:
            data["lite"] = True
            if self.second:
                data["secondToken"] = self.second
        return data

    def settings(self):
        return self.options

    def set_target(self, user):
        self.options["target"] = user

    def handle(self, role, data):
        event = data["event"]
        if role == WATCH and event == "watcher_account":
            self.viewer_id = data["user"]
        if role == STREAM and event == "viewer_list":
            if self.viewer_id:
                number = data["number"]
                watching = self.viewer_id in data["viewers"]
                if watching != (number in self.confirmed):
                    if watching:
                        self.confirmed.add(number)
                        self.write(WATCH, f"Discord xác nhận Watcher đang xem Streamer {number}.")
                    else:
                        self.confirmed.discard(number)
                        self.write(WATCH, f"Watcher đã rời luồng Streamer {number}.")
            return
        if role == STREAM and event == "second_account" and self.second and not self.closing:
            watcher = self.children.get(WATCH)
            user = data.get("user", "")
            if watcher and WATCH not in self.stopping and re.fullmatch(r"[0-9]{17,21}", user):
                try:
                    watcher.stdin.write(json.dumps({"second_target": user}) + "\n")
                    watcher.stdin.flush()
                except (OSError, ValueError):
                    self.write(WATCH, "Không thể gửi ID Streamer 2 đến Watcher.")
        return super().handle(role, data)

    def write(self, role, message):
        for token in sorted((self.options[STREAM], self.options[WATCH], self.second), key=len, reverse=True):
            if token:
                message = message.replace(token, "[ẩn]")
        print(f"[{role}] {message}", flush=True)

    def run(self):
        if self.start(STREAM, remote=True):
            return 1
        failed = False
        supervised = sys.platform == "linux" and "INVOCATION_ID" in os.environ and not int(self.options["minutes"])
        next_sample = time.monotonic() + 30
        low_samples = 0
        reconnect_by = None
        while self.children:
            self.check_stops()
            if reconnect_by is not None and not self.closing and not self.stopping and time.monotonic() >= reconnect_by:
                self.write("VPS", "Watcher mất luồng quá 120 giây. Khởi động lại phiên.")
                failed = True
                self.close()
            if supervised and not self.closing and not self.stopping and time.monotonic() >= next_sample:
                next_sample = time.monotonic() + 15
                pressure = memory_pressure(self.children.values())
                low_samples = low_samples + 1 if pressure else 0
                if low_samples >= 3:
                    anon, available = pressure
                    self.write("VPS", f"RAM tiến trình {anon} MiB, máy còn {available} MiB. "
                               "Đóng phiên để dịch vụ khởi động lại.")
                    failed = True
                    self.close()
            try:
                role, data = self.events.get(timeout=0.25)
            except queue.Empty:
                continue
            if role == "shutdown":
                if not self.closing:
                    self.write("VPS", "Đang đóng phiên…")
                    self.close()
                continue
            # Discord can end the stream while both workers remain alive.
            # Give the Watcher time to reconnect, without renewing on each retry.
            if supervised and role == WATCH:
                if data["event"] == "live":
                    reconnect_by = None
                elif data["event"] == "waiting" and reconnect_by is None:
                    reconnect_by = time.monotonic() + 120
            # A normal Streamer exit (e.g. timer) also ends its Watcher. A Watcher
            # exiting first is a failed pair, so don't leave an unattended stream.
            if data["event"] == "exit" and role not in self.stopping:
                failed = role == WATCH or data["code"] != 0
                if failed:
                    self.write(role, f"Tiến trình thoát với mã {data['code']}.")
            error = self.handle(role, data)
            if not self.closing and (error or failed):
                failed = True
                self.close()
        return int(failed)


def check_runtime(service):
    import davey
    import websockets
    davey.generate_p256_keypair()
    print("Watcher: DAVE / websockets", websockets.__version__)
    # Loading Node's native video libraries on a cold, single-core VPS can
    # take longer than the frame probe itself.
    print("Streamer: đang nạp thư viện và kiểm tra video (tối đa 150 giây)…", flush=True)
    command = ["node", "check.js", service.options["file"], str(int(service.options["audio"])), "--lite"]
    if service.second:
        command.append("--dual")
    subprocess.run(command, check=True, cwd=ROOT / "Streamer", timeout=150)
    print("Cấu hình và thư viện hợp lệ. Chưa kết nối Discord.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Kiểm tra ngoại tuyến rồi thoát")
    args = parser.parse_args()
    try:
        service = Service(load_settings())
        if args.check:
            check_runtime(service)
            return 0
    except subprocess.TimeoutExpired as exc:
        print(f"Streamer: kiểm tra video quá {exc.timeout} giây.", file=sys.stderr)
        return 2
    except (ValueError, OSError, ImportError, subprocess.SubprocessError) as exc:
        print(f"Lỗi khởi động: {exc}", file=sys.stderr)
        return 2
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: service.events.put(("shutdown", {})))
    return service.run()


if __name__ == "__main__":
    sys.exit(main())
