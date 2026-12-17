#!/usr/bin/env bash
# For the prebuilt Ubuntu 26.04 x86-64 archive, unpacked under /opt.
set -euo pipefail
set +x
cd -- "$(dirname -- "$0")"

die() { echo "$*" >&2; exit 1; }
[[ $EUID == 0 && $PWD == /opt/streambadge ]] || die "Chạy bằng root: bash /opt/streambadge/setup.sh"
[[ -d /run/systemd/system ]] || die "Máy này không chạy systemd."
[[ $(uname -m) == x86_64 ]] || die "Gói này dành cho x86_64."
/usr/bin/python3 -I -c 'import sys; sys.exit(sys.version_info[:2] != (3, 14))' || die "Gói này cần Python 3.14."
[[ -x /usr/bin/ffmpeg && -x bin/node && -d vendor ]] || die "Thiếu FFmpeg hoặc gói giải nén chưa đủ."
if ! id streambadge >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home --home-dir /opt/streambadge --shell /usr/sbin/nologin streambadge
fi
[[ $(id -u streambadge) != 0 && $(id -gn streambadge) == streambadge ]] || die "Kiểm tra tài khoản dịch vụ streambadge."
mkdir -p media
if [[ ! -s vps.env || ${1:-} == --configure ]]; then
    umask 077
    read -rp "Dán liên kết kênh thoại Discord: " channel
    [[ $channel =~ ^https://((canary|ptb)\.)?discord\.com/channels/[0-9]{17,21}/[0-9]{17,21}/?$ ]] || die "Liên kết kênh không hợp lệ."
    read -rsp "Token Streamer (ẩn): " stream
    echo
    read -rsp "Token Watcher (ẩn): " watch
    echo
    [[ -n $stream && -n $watch && $stream != "$watch" && ! $stream =~ [[:space:]] && ! $watch =~ [[:space:]] ]] || die "Cần hai token khác nhau, không chứa khoảng trắng."
    config=$(mktemp ./vps.env.XXXXXX)
    trap 'rm -f -- "$config"' EXIT
    printf 'SB_CHANNEL=%s\nSB_STREAM_TOKEN=%s\nSB_WATCH_TOKEN=%s\nSB_AUDIO=0\nSB_MINUTES=0\n' \
        "$channel" "$stream" "$watch" > "$config"
    unset stream watch
    mv -f -- "$config" vps.env
    trap - EXIT
fi
chown root:streambadge vps.env
chmod 640 vps.env
runuser -u streambadge -- /usr/bin/bash /opt/streambadge/run.sh --check
install -m 644 streambadge.service /etc/systemd/system/streambadge.service
systemctl daemon-reload
systemctl enable streambadge.service
systemctl restart streambadge.service
echo "Đã khởi động dịch vụ. Kiểm tra kết nối bằng: journalctl -u streambadge -n 25 --no-pager"
