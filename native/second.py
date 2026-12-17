"""Interactive switch for the optional second broadcast on the Ubuntu VPS."""
import getpass
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from vps import Service, load_settings


def configure():
    if os.geteuid() or sys.argv[1:] not in ([], ["off"]):
        raise SystemExit("Chạy bằng root: python3 /opt/streambadge/second.py [off]")
    path = Path(__file__).resolve().with_name("vps.env")
    if not path.is_file():
        raise SystemExit("Hãy chạy setup.sh trước.")
    values = load_settings()
    if sys.argv[1:] == ["off"]:
        token = ""
    else:
        if not sys.stdin.isatty():
            raise SystemExit("Hãy mở cửa sổ SSH tương tác.")
        token = getpass.getpass("Token Streamer 2 (ẩn, Enter để hủy): ").strip()
        if not token:
            return
    values["SB_SECOND_TOKEN"] = token
    Service(values)  # Validate before replacing the working configuration.
    lines = [line for line in path.read_text(encoding="utf-8-sig").splitlines()
             if line.partition("=")[0].strip() != "SB_SECOND_TOKEN"]
    if token:
        lines.append("SB_SECOND_TOKEN=" + token)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, delete=False) as tmp:
        try:
            tmp.write("\n".join(lines) + "\n")
            tmp.flush()
            os.fchown(tmp.fileno(), 0, path.stat().st_gid)
            os.fchmod(tmp.fileno(), 0o640)
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)
    subprocess.run(["systemctl", "restart", "streambadge.service"], check=True)
    print("Đang kết nối lại. Xem nhật ký: journalctl -fu streambadge -o cat")


if __name__ == "__main__":
    try:
        configure()
    except ValueError as exc:
        raise SystemExit(str(exc)) from None
    except (KeyboardInterrupt, EOFError):
        raise SystemExit("Đã hủy.") from None
