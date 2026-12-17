# StreamBadge VPS — Streamer + Watcher

Streamer tự mở Go Live trong kênh đã chọn. Khi luồng kết nối, Watcher dùng tài khoản thứ hai để vào xem. Không cần bot, lệnh Discord hoặc màn hình. Cả hai tài khoản phải có quyền vào kênh, tài khoản phát cần quyền Video.

Nếu dùng mã nguồn từ GitHub, xem [Docker Compose](#cấu-hình-docker-compose) hoặc [chạy trực tiếp](#chạy-trực-tiếp-không-dùng-docker). Kho mã nguồn không kèm gói cài sẵn.

## Gói cài sẵn cho Ubuntu 26.04 x86_64

`StreamBadge-ubuntu.tar.gz` dùng Python 3.14 và `/usr/bin/ffmpeg` có sẵn trên VPS, kèm Node.js 24 và các thư viện riêng. Gói này chạy qua systemd. Bỏ qua các bước Docker và cài thủ công bên dưới.

1. Từ PowerShell trên máy Windows, chép gói lên VPS. Thay `TEN_MAY_CHU` và `CONG_SSH` bằng thông tin **SSH** của nhà cung cấp:

```powershell
scp -P CONG_SSH .\StreamBadge-ubuntu.tar.gz root@TEN_MAY_CHU:/root/
```

2. Trên console Ubuntu, chạy bằng root:

```bash
tar -xzf /root/StreamBadge-ubuntu.tar.gz -C /opt
bash /opt/streambadge/setup.sh
```

3. Dán liên kết kênh thoại rồi lần lượt nhập hai token vào lời nhắc ẩn. Chỉ nhập trên VPS. Trình cài lưu `/opt/streambadge/vps.env` cho root và nhóm dịch vụ `streambadge`, kiểm tra nền 360p/10 fps và tự khởi động phiên. Dịch vụ sẽ chạy lại khi khởi động VPS.

4. Kiểm tra cả hai kết nối: `journalctl -u streambadge -n 25 --no-pager`. Dòng kiểm tra FFmpeg thành công chưa xác nhận đã đăng nhập Discord.

- Dừng ngay: `systemctl stop streambadge`. Dừng cả tự khởi động: `systemctl disable --now streambadge`.
- Chạy lại: `systemctl enable --now streambadge`.
- Khi mất kết nối và phiên thoát do lỗi, systemd thử lại sau 20 giây rồi tăng dần khoảng chờ đến 5 phút. Dịch vụ tiếp tục thử khi mạng gián đoạn lâu. Dừng thủ công, hết giờ hoặc lỗi cấu hình (mã 2) sẽ không tự chạy lại.
- Nhập lại thông tin với cấu hình mặc định: `bash /opt/streambadge/setup.sh --configure`.
- Khi sửa trực tiếp `vps.env`, dùng `systemctl restart streambadge` để áp dụng. Kiểm tra RAM bằng `free -h` và `systemctl status streambadge --no-pager`.

### Thêm tài khoản phát thứ hai

Trên Ubuntu, chạy `python3 /opt/streambadge/second.py` bằng root và nhập token thứ ba tại lời nhắc ẩn. Enter khi để trống sẽ hủy. Dùng `python3 /opt/streambadge/second.py off` để gỡ tài khoản này. Khi áp dụng, dịch vụ khởi động lại và các tài khoản sẽ kết nối lại. Với bản mã nguồn, đặt `SB_SECOND_TOKEN` trong `vps.env` rồi khởi động lại ứng dụng.

Streamer 2 mở luồng riêng trong cùng kênh, dùng cùng nguồn video sau khi Streamer 1 đã lên sóng. Watcher dùng một tài khoản để xem đồng thời cả hai. Mỗi luồng có kết nối riêng và được thử lại độc lập. Khi Streamer 2 không vào được, Watcher vẫn xem Streamer 1. Khi phiên chính dừng, cả ba cùng dừng. `setup.sh --configure` đặt lại cấu hình về hai tài khoản.

Hai Streamer dùng chung Node.js và đoạn nền H.264 mã hóa sẵn. Với RAM 512 MiB, giữ nền tĩnh và kiểm tra `free -h`. Chạy `journalctl -u streambadge -n 60 -o cat --no-pager` để kiểm tra. Tìm hai dòng `[Watcher] [Streamer 1] Đã kết nối luồng Go Live.` và `[Watcher] [Streamer 2] Đã kết nối luồng Go Live.`. Khi Discord gửi danh sách người xem, nhật ký cũng báo tài khoản Watcher có mặt hoặc rời từng luồng.

Với phiên không hẹn giờ chạy qua systemd trên máy có tối đa 640 MiB RAM, dịch vụ kiểm tra bộ nhớ mỗi 15 giây sau 30 giây đầu. Nếu còn dưới 128 MiB khả dụng và các tiến trình Streamer/Watcher dùng ít nhất 280 MiB RAM ẩn danh trong ba lần liên tiếp, dịch vụ ghi `RAM tiến trình` vào nhật ký rồi thoát với mã lỗi để systemd khởi động lại. Lúc này các tài khoản sẽ ngắt kết nối ngắn hạn.

Nếu Watcher báo đang chờ luồng chính liên tục 120 giây trong phiên systemd không hẹn giờ, dịch vụ sẽ khởi động lại cả phiên. Nếu Watcher tự kết nối lại trước hạn, phiên tiếp tục bình thường.

## Cấu hình Docker Compose

Trên VPS Linux đã có Git và Docker với Compose v2, tải mã nguồn và tạo cấu hình:

```bash
git clone https://github.com/lquan-tech/streambadge.git
cd streambadge
mkdir -p media
cp -n vps.env.example vps.env
chmod 600 vps.env
nano vps.env
```

Điền ba dòng đầu trong `vps.env`, không thêm dấu ngoặc kép:

| Biến | Giá trị |
| --- | --- |
| `SB_CHANNEL` | Liên kết kênh thoại thường, dạng `https://discord.com/channels/ID_SERVER/ID_KÊNH` |
| `SB_STREAM_TOKEN` | Token tài khoản phát |
| `SB_WATCH_TOKEN` | Token tài khoản xem khác với tài khoản phát |

Chỉ nhập token trên VPS. Tệp `vps.env` chứa thông tin đăng nhập dạng văn bản, không gửi tệp này cho người khác. Nếu nâng cấp từ bản cũ, xóa các dòng `SB_BOT_TOKEN`, `SB_OWNER_ID` và `SB_TARGET_ID`, đặt `SB_AUDIO=0`.

Với 1 vCPU và RAM 512 MiB, nên để `SB_VIDEO=` trống để phát lặp `Streamer/background.h264` ở 640×360, 10 fps mà không chạy FFmpeg liên tục. Đặt `SB_AUDIO=0` để tắt âm thanh. Nếu dùng video riêng, đặt tệp trong `media/` rồi điền `SB_VIDEO=media/video.mp4`. Khi đó mỗi Streamer cần một tiến trình FFmpeg riêng. Ưu tiên video 360p. `SB_MINUTES=0` chạy tới khi dừng; đặt số phút khác để hẹn giờ kể từ khi Go Live kết nối.

## Chạy

```bash
docker compose build
docker compose run --rm streambadge --check
```

`--check` kiểm tra cấu hình, thư viện và khung hình FFmpeg ngoại tuyến, không xác thực tài khoản. Khi kiểm tra thành công:

```bash
docker compose up -d
docker compose logs --tail=40 streambadge
docker stats --no-stream
```

Có thể đóng SSH. VPS cần kết nối HTTPS, WebSocket và UDP ra ngoài. Theo dõi RAM thực tế của máy bằng `free -h`. Nếu thiếu RAM ngay khi build, có thể tạo image trên máy khác cùng kiến trúc rồi chuyển sang VPS.

- Dừng cả hai: `docker compose down`.
- Đổi cấu hình: sửa `vps.env` rồi chạy `docker compose up -d --force-recreate`.
- Khi hết giờ, cả hai dừng. Nếu Watcher thoát do lỗi, Streamer cũng dừng. Docker được cấu hình thử khởi động lại khi lỗi (`on-failure:3`), không phát lại khi hết giờ. Sau khi khởi động lại VPS, chạy `docker compose up -d` để mở phiên mới.

## Chạy trực tiếp, không dùng Docker

Cần Python 3.11–3.13 (hoặc 3.14 trên Linux x86_64), Node.js 24, npm và FFmpeg có libx264. Trên Linux dùng bản glibc mới như Ubuntu 24.04 hoặc Debian 13. Sau khi tạo `vps.env`:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install --no-cache-dir -r requirements-vps.txt
npm ci --prefix Streamer --ignore-scripts --no-fund --no-audit --maxsockets=2
.venv/bin/python vps.py --check
.venv/bin/python vps.py
```

Trên Windows, thay `python3` bằng `python`, `.venv/bin/python` bằng `.\.venv\Scripts\python.exe` và `npm` bằng `npm.cmd`. Chạy trực tiếp ở tiền cảnh, dùng Ctrl+C để dừng.

Dự án dựa trên [BadgeMaxxer](https://github.com/ItzMeShadow999/BadgeMaxxer) theo [giấy phép MIT](LICENSE).
