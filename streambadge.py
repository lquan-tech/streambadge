"""StreamBadge desktop launcher. Each role owns a separate child process."""
import re
import time
import tkinter as tk
from pathlib import Path
from tkinter import filedialog, messagebox

from session import STREAM, WATCH, VIDEO_TYPES, Session, room_config

BG, CARD, FIELD, LINE = "#0d111b", "#171e2d", "#101623", "#2c374c"
TEXT, MUTED, MINT, LILAC, RED = "#f3f6ff", "#a1aec5", "#67e4c8", "#bcabff", "#ff94a1"
ACCENT = {STREAM: MINT, WATCH: LILAC}


def label(parent, text, color=TEXT, size=10, bold=False):
    return tk.Label(parent, text=text, bg=parent["bg"], fg=color, bd=0, padx=0, pady=0,
                    font=("Segoe UI", size, "bold" if bold else "normal"))


def button(parent, text, action, color=LINE):
    return tk.Button(parent, text=text, command=action, bg=color, fg=TEXT if color == LINE else BG,
                     font=("Segoe UI", 10, "bold"), relief="flat", cursor="hand2", bd=0,
                     activebackground="#dbf5f5", activeforeground=BG, disabledforeground=MUTED,
                     padx=14, pady=7)


def entry(parent, secret=False, width=12):
    return tk.Entry(parent, bg=FIELD, fg=TEXT, insertbackground=TEXT, disabledbackground=FIELD,
                    disabledforeground=MUTED, relief="flat", font=("Segoe UI", 11), width=width,
                    show="•" if secret else "", highlightthickness=1, highlightbackground=LINE,
                    highlightcolor=MINT, exportselection=not secret)


class App(Session):
    def __init__(self, root):
        super().__init__()
        self.root = root
        root.title("StreamBadge   /   Go Live")
        root.configure(bg=BG)
        root.geometry("900x710")
        root.minsize(800, 655)
        root.protocol("WM_DELETE_WINDOW", self.close)
        self.file = ""
        self.tokens, self.actions, self.states, self.clocks = {}, {}, {}, {}

        header = tk.Frame(root, bg=BG)
        header.pack(fill="x", padx=26, pady=(19, 13))
        icon = tk.Canvas(header, width=44, height=44, bg=BG, highlightthickness=0)
        icon.pack(side="left", padx=(0, 12))
        for i, h in enumerate((12, 26, 38, 22, 10)):
            x = 5 + 8 * i
            icon.create_line(x, 22-h/2, x, 22+h/2, fill=MINT if i < 3 else LILAC, width=5, capstyle="round")
        label(header, "StreamBadge", size=21, bold=True).pack(side="left")
        self.both = button(header, "Chạy cả hai", self.toggle_pair, MINT)
        self.both.pack(side="right")
        self.bot_button = button(header, "Bot Discord", self.toggle_bot)
        self.bot_button.pack(side="right", padx=12)

        room = tk.Frame(root, bg=CARD, padx=18, pady=13)
        room.pack(fill="x", padx=26)
        label(room, "Liên kết kênh thoại", bold=True).pack(anchor="w")
        self.link = entry(room)
        self.link.pack(fill="x", ipady=6, pady=(7, 0))
        self.link.focus_set()

        panels = tk.Frame(root, bg=BG)
        panels.pack(fill="x", padx=26, pady=14)
        panels.columnconfigure((0, 1), weight=1, uniform="roles")
        for col, role in enumerate((STREAM, WATCH)):
            card = tk.Frame(panels, bg=CARD, padx=18, pady=15)
            card.grid(row=0, column=col, sticky="nsew", padx=(0, 7) if not col else (7, 0))
            title = tk.Frame(card, bg=CARD)
            title.pack(fill="x")
            label(title, role, ACCENT[role], 15, True).pack(side="left")
            self.clocks[role] = label(title, "00:00:00", TEXT, 12, True)
            self.clocks[role].pack(side="right")
            self.states[role] = label(card, "●  Sẵn sàng", MUTED)
            self.states[role].pack(anchor="w", pady=(2, 10))
            label(card, "Token tài khoản " + ("phát" if not col else "xem"), bold=True).pack(anchor="w")
            self.tokens[role] = entry(card, secret=True)
            self.tokens[role].pack(fill="x", ipady=6, pady=(5, 11))
            if role == STREAM:
                video = tk.Frame(card, bg=CARD)
                video.pack(fill="x")
                self.browse = button(video, "Video…", self.pick)
                self.browse.pack(side="left")
                self.reset = button(video, "×", lambda: self.set_file(""))
                self.reset.pack(side="right")
                self.filename = label(video, "Nền StreamBadge", MUTED)
                self.filename.pack(side="left", padx=9)
                duration = tk.Frame(card, bg=CARD)
                duration.pack(fill="x", pady=(11, 14))
                self.minutes = entry(duration, width=5)
                self.minutes.insert(0, "0")
                self.minutes.pack(side="left", ipady=4)
                label(duration, " phút · 0 = vô hạn", MUTED).pack(side="left", padx=5)
                self.sound = tk.BooleanVar(value=True)
                self.audio = tk.Checkbutton(duration, text="Âm thanh", variable=self.sound,
                                            fg=TEXT, bg=CARD, selectcolor=FIELD, activebackground=CARD,
                                            activeforeground=TEXT, font=("Segoe UI", 10), cursor="hand2")
                self.audio.pack(side="right")
            else:
                label(card, "ID người phát", bold=True).pack(anchor="w")
                self.target = entry(card)
                self.target.pack(fill="x", ipady=6, pady=(5, 5))
                label(card, "Tự điền khi chạy cả hai.", MUTED).pack(anchor="w")
            self.actions[role] = button(card, "Bắt đầu " + role, lambda r=role: self.toggle(r), ACCENT[role])
            self.actions[role].pack(side="bottom", fill="x", pady=(5, 0))

        label(root, "Token chỉ dùng trong phiên này. Watcher cần tài khoản khác cùng server.", MUTED).pack(
            side="bottom", pady=(8, 14))
        logbar = tk.Frame(root, bg=BG)
        logbar.pack(fill="x", padx=26, pady=(0, 6))
        label(logbar, "Nhật ký phiên", bold=True).pack(side="left")
        clear = label(logbar, "Xóa nhật ký", MUTED)
        clear.configure(cursor="hand2")
        clear.bind("<Button-1>", lambda _: self.clear())
        clear.pack(side="right")
        self.log = tk.Text(root, height=4, bg=FIELD, fg=TEXT, font=("Consolas", 10), state="disabled",
                           padx=12, pady=9, bd=0, wrap="word", spacing3=3)
        self.log.pack(fill="both", expand=True, padx=26)
        for role, color in ACCENT.items():
            self.log.tag_configure(role, foreground=color)
        self.write("Hệ thống", "Discord → Chuột phải vào kênh thoại → Sao chép liên kết.")
        self.root.after(100, self.tick)

    def write(self, role, message):
        self.log.configure(state="normal")
        self.log.insert("end", f"{time.strftime('%H:%M:%S')}  {role:<9} ", role)
        self.log.insert("end", message + "\n")
        if int(self.log.index("end-1c").split(".")[0]) > 400:
            self.log.delete("1.0", "2.0")
        self.log.see("end")
        self.log.configure(state="disabled")

    def clear(self):
        self.log.configure(state="normal")
        self.log.delete("1.0", "end")
        self.log.configure(state="disabled")

    def toggle_bot(self):
        if self.bot:
            self.bot_button.configure(state="disabled", text="Đang ngắt…")
            self.bot.disconnect_local()
            return
        try:
            room = room_config(self.link.get())
            from discord_bot import Controller
        except ValueError as exc:
            messagebox.showerror("Bot Discord", str(exc))
            return
        except ImportError:
            messagebox.showerror("Bot Discord", "Cài thư viện bằng python -m pip install -r requirements.txt")
            return

        dialog = tk.Toplevel(self.root, bg=CARD, padx=22, pady=20)
        dialog.title("Bot Discord")
        dialog.transient(self.root)
        dialog.resizable(False, False)
        label(dialog, "Điều khiển qua Discord", LILAC, 15, True).pack(anchor="w")
        label(dialog, f"Server: {room['guild']}   •   Kênh: {room['channel']}", MUTED).pack(anchor="w", pady=(4, 14))
        label(dialog, "Discord User ID được điều khiển", bold=True).pack(anchor="w")
        owner = entry(dialog, width=42)
        owner.pack(fill="x", ipady=6, pady=(5, 12))
        label(dialog, "Bot Token từ Developer Portal", bold=True).pack(anchor="w")
        token = entry(dialog, secret=True)
        token.pack(fill="x", ipady=6, pady=(5, 12))
        hint = label(dialog, "Chỉ dùng trong phiên này. Xem hướng dẫn trong README.", MUTED)
        hint.pack(anchor="w")

        def connect():
            user = owner.get().strip()
            secret = token.get().strip()
            if not re.fullmatch("[0-9]{17,21}", user):
                hint.configure(text="Nhập ID người dùng Discord của bạn.", fg=RED)
                return
            if not secret or re.search(r"\s", secret) or secret in [w.get().strip() for w in self.tokens.values()]:
                hint.configure(text="Nhập token riêng của bot Discord.", fg=RED)
                return
            dialog.destroy()
            self.bot = Controller(room["guild"], user, self.events)
            self.bot_button.configure(text="Hủy kết nối bot")
            self.controls()
            self.write("Bot", f"Đang kết nối tới server {room['guild']}…")
            self.bot.connect_local(secret)

        button(dialog, "Kết nối bot", connect, LILAC).pack(fill="x", pady=(15, 0))
        dialog.bind("<Return>", lambda _: connect())
        dialog.grab_set()
        owner.focus_set()

    def bot_status(self, event, message):
        if event == "closed":
            self.bot = None
            self.bot_button.configure(state="normal", text="Bot Discord", bg=LINE, fg=TEXT)
            self.controls()
        elif not self.bot.stopping.is_set():
            self.bot_button.configure(text="Ngắt bot" if event == "ready" else "Đang kết nối lại…",
                                      bg=LILAC if event == "ready" else LINE, fg=BG if event == "ready" else TEXT)
        self.write("Bot", message)

    def pick(self):
        path = filedialog.askopenfilename(filetypes=[("Video", " ".join("*" + ext for ext in VIDEO_TYPES))])
        if path:
            self.set_file(path)

    def set_file(self, path):
        self.file = path
        name = Path(path).name if path else "Nền StreamBadge"
        self.filename.configure(text=name if len(name) < 24 else name[:15] + "…" + name[-7:])

    def settings(self):
        return {
            "link": self.link.get(), "file": self.file, "audio": self.sound.get(),
            "minutes": self.minutes.get().strip(), "target": self.target.get().strip(),
            STREAM: self.tokens[STREAM].get().strip(), WATCH: self.tokens[WATCH].get().strip(),
        }

    def set_target(self, user):
        self.target.configure(state="normal")
        self.target.delete(0, "end")
        self.target.insert(0, user)

    def local_error(self, message):
        messagebox.showerror("StreamBadge", message)

    def state(self, role, status):
        super().state(role, status)
        color = ACCENT[role] if status in ("Đang phát", "Đang xem", "Đang kết nối") else MUTED
        self.states[role].configure(text="●  " + status, fg=RED if status == "Lỗi" else color)
        self.clocks[role].configure(text=self.clock(role))

    def close(self):
        self.root.withdraw()
        super().close()

    def controls(self):
        self.link.configure(state="disabled" if self.children or self.bot else "normal")
        self.both.configure(text="Dừng tất cả" if self.children else "Chạy cả hai", bg=RED if self.children else MINT)
        for role in (STREAM, WATCH):
            running = role in self.children
            pending = role == WATCH and self.paired and not running
            locked = "disabled" if running or pending else "normal"
            self.tokens[role].configure(state=locked)
            for widget in ((self.minutes, self.browse, self.reset, self.audio) if role == STREAM else (self.target,)):
                widget.configure(state=locked)
            self.actions[role].configure(
                text="Chờ Streamer…" if pending else ("Dừng " if running else "Bắt đầu ") + role,
                bg=RED if running else LINE if pending else ACCENT[role],
                state="disabled" if role in self.stopping or pending else "normal")

    def tick(self):
        self.check_stops()
        while not self.events.empty():
            self.handle(*self.events.get_nowait())
        if self.closing and not self.children:
            self.root.destroy()
            return
        for role in self.started:
            self.clocks[role].configure(text=self.clock(role))
        self.root.after(150, self.tick)


if __name__ == "__main__":
    window = tk.Tk()
    App(window)
    window.mainloop()
