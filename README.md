# StreamBadge

StreamBadge là dự án mã nguồn mở để phát và xem Discord Go Live trên Windows hoặc VPS Linux.
Dự án phát triển độc lập từ phần **Streamer** và **Watcher** của
[ItzMeShadow999/BadgeMaxxer](https://github.com/ItzMeShadow999/BadgeMaxxer)
([bản gốc `40cfef3`](https://github.com/ItzMeShadow999/BadgeMaxxer/tree/40cfef33c6497da3998618e6f39c4bdfb1d91b1e)),
giữ nguyên [giấy phép MIT](LICENSE) và ghi nhận bản quyền của các tác giả gốc.

**Bắt đầu:** [Build ứng dụng Windows](#build-từ-mã-nguồn) · [Chạy trên VPS Linux](VPS.md#cấu-hình-docker-compose)

## StreamBadge Desktop · Windows x64

![Giao diện StreamBadge Desktop](docs/desktop.png)

Mở **`StreamBadge.exe`** trong thư mục dự án. Bản Windows dùng Rust để quản lý phiên, WebView2 để hiển thị giao diện, Node.js để phát và Python để xem. Đây là phiên chạy trên máy Windows. Dùng **Hướng dẫn → Kiểm tra máy** để kiểm tra thư viện mà không đăng nhập Discord.

1. Nhấp phải kênh thoại thường trong Discord → **Sao chép liên kết** → **Dán**.
2. **Phát & xem:** điền token Streamer 1 và Watcher. Nhấn **+ Thêm Streamer** để thêm từng tài khoản phát trong cùng kênh, hoặc **×** để xóa dòng. Mỗi dòng cần token riêng. **Watcher chỉ theo dõi Streamer 1** (luồng chính).
3. **Chỉ phát** dùng danh sách Streamer, không cần Watcher. **Chỉ xem** dùng một Watcher và ID Discord của người phát.
4. Chọn nền có sẵn hoặc một video phát lặp. Ảnh xem trước hiển thị khung hình đầu tiên; nhấn biểu tượng loa để bật tiếng video. Chọn chất lượng **180p/10 FPS** (mặc định, giống BadgeMaxxer), 360p/10 FPS hoặc 720p/24 FPS và thời lượng.
5. Nhấn **Bắt đầu phiên**. Bảng **Tiến độ Streaming** hiển thị số giờ đã tính trong vòng, tiến độ huy hiệu, Science và trạng thái nghỉ của từng tài khoản. Xem kết nối chi tiết trong **Nhật ký**. **Dừng phiên** hoặc đóng ứng dụng để kết thúc. Nút **Xóa token** xóa các ô tài khoản khỏi cửa sổ đang mở.

Chỉnh danh sách trước khi bắt đầu. Streamer 1 là luồng chính. Khi luồng chính lên sóng, các Streamer còn lại kết nối lần lượt. Nếu một tài khoản phụ gặp lỗi, ứng dụng tiếp tục với tài khoản kế tiếp. Tài khoản đủ 10 giờ tính sẽ tự rời kênh nghỉ 60 phút rồi vào lại vòng mới từ 0; các tài khoản khác vẫn chạy tiếp. Khi luồng chính dừng (không phải do hết vòng 10 giờ), cả phiên dừng. Số luồng chạy đồng thời phụ thuộc vào tài nguyên máy, đường truyền và giới hạn của Discord.

Bảng **Tiến độ Streaming** khi phiên đang chạy (ảnh minh họa với dữ liệu mẫu):

![Minh họa bảng Tiến độ Streaming](docs/progress.png)

### Giống BadgeMaxxer (chỉ bản Desktop)

- **Science (telemetry):** gửi các sự kiện Go Live/voice như BadgeMaxxer, kèm media session id đọc từ kết nối voice/stream. Science bắt đầu sau khi có ít nhất một người xem (chờ 3 giây) và giờ chỉ được tính khi Discord chấp nhận tín hiệu; nếu chưa được chấp nhận, ứng dụng thử lại sau 30 giây.
- **Kiểm tra quyền riêng tư (chỉ đọc):** khi đăng nhập, ứng dụng đọc cài đặt **Dữ liệu & bảo mật** của tài khoản phát. Ứng dụng không tự bật hoặc thay đổi cài đặt thay bạn. Nếu đang tắt, ứng dụng cảnh báo; hãy tự bật trong **Cài đặt người dùng → Dữ liệu & bảo mật** để Discord tính giờ.
- **Đọc tiến độ huy hiệu Streaming:** đọc tiến độ huy hiệu lúc bắt đầu (cần có mốc ban đầu) và mỗi giờ. Khi huy hiệu tăng, ứng dụng đối chiếu lại số giờ đã tính trong vòng.
- **Vòng 10 giờ:** mỗi tài khoản có sổ riêng, tính tối đa 10 giờ (chỉ khi có người xem và Science đã được xác nhận), nghỉ 60 phút rồi tự chạy lại vòng mới từ 0. Nếu đầu phiên vòng trước còn dưới 2 phút, ứng dụng nghỉ trước rồi mới phát. Sổ lưu theo ID Discord tại `%LOCALAPPDATA%\StreamBadge\state.json`, không chứa token.
- **Chất lượng mặc định 180p/10 FPS** (320×180, 10 fps, 120 kbps), giống BadgeMaxxer; vẫn có thể chọn 360p/10 FPS hoặc 720p/24 FPS.
- **Người xem:** ngoài danh sách người xem của luồng, ứng dụng còn tính thành viên đang ở trong kênh thoại (trừ chính tài khoản phát), theo hành vi của BadgeMaxxer; Discord chưa công bố chính thức cách tính này.

### Build từ mã nguồn

Cần Git, Rust stable x64 (MSVC với Visual Studio Build Tools hoặc GNU với MinGW-w64), WebView2 Runtime, Python 3.11–3.13 x64, Node.js 22.18+ và FFmpeg có `libx264`, `libopus` trong PATH. Chạy trong PowerShell. Nếu đã mở thư mục dự án, bỏ qua hai lệnh đầu:

```powershell
git clone https://github.com/lquan-tech/streambadge.git
cd streambadge
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-vps.txt
npm.cmd ci --prefix Streamer --ignore-scripts --no-fund
.\Build-Desktop.ps1
.\StreamBadge.exe
```

Giữ `StreamBadge.exe` cùng `WebView2Loader.dll` (bản GNU), thư mục `Streamer/` và `Watcher/`. Thao tác với tài khoản thực hiện qua đường ống tiến trình, không truyền token trên dòng lệnh. Nền mặc định được mã hóa một lần cho tất cả Streamer. Sổ tiến độ 10 giờ chỉ chứa ID Discord và bộ đếm, nằm tại `%LOCALAPPDATA%\StreamBadge\state.json`.

## Chạy nền trên VPS Linux

Xem [hướng dẫn VPS](VPS.md). Bản VPS chỉ chạy Streamer và Watcher, tự ghép cặp sau khi Go Live kết nối. Mặc định 360p/10 fps, tắt âm thanh. Không cần tạo bot hay nhập ID người phát.

## Giao diện Python trên Windows (có điều khiển bằng bot)

1. Mở `StreamBadge.cmd`. Trong Discord, nhấp phải **kênh thoại thường** → **Sao chép liên kết** và dán vào ô trên cùng. Dùng dạng `https://discord.com/channels/ID_SERVER/ID_KÊNH`.
2. **Streamer:** điền token của tài khoản phát. Chọn video MP4, MKV, MOV hoặc WebM để phát lặp (720p, 24 fps). Bấm `×` để dùng nền StreamBadge không âm thanh. Thời lượng tính theo phút kể từ khi kết nối Go Live, `0` là phát đến khi bấm dừng.
3. **Watcher:** dùng một tài khoản khác đã ở cùng server và có quyền vào kênh. Nếu chạy riêng, nhập ID người phát, không phải ID kênh. Watcher chờ Go Live của người này trong kênh đã chọn và kết nối khi có luồng. Giống bản gốc, Watcher chạy nền, không có cửa sổ phát hình hay âm thanh.
4. **Chạy cả hai:** nhập cả hai token, để trống ID người phát. Streamer kết nối trước, ứng dụng tự điền ID rồi chạy Watcher. Khi phiên phát này kết thúc, Watcher ghép cặp cũng dừng. Nếu chạy hai phần riêng lẻ, dùng **Dừng tất cả** để đóng cả hai.

Đồng hồ hiển thị thời gian kết nối trong ứng dụng, không phải số giờ Discord xác nhận. Giao diện Python này và bản VPS không gửi Science, không kiểm tra huy hiệu và không tự nghỉ theo vòng 10 giờ; các tính năng giống BadgeMaxxer chỉ có trong StreamBadge Desktop. Bản này không tạo dữ liệu thống kê giả, không yêu cầu đăng nhập GitHub, không tự tham gia server và không sửa bio hay trạng thái tùy chỉnh.

Token được nhập tại máy, truyền qua luồng nhập của tiến trình con. Ứng dụng không lưu token hoặc nhật ký vào tệp. Đóng cửa sổ để kết thúc phiên. Việc tự động hóa tài khoản người dùng có thể khiến Discord khóa tài khoản theo [quy định về self-bot](https://support.discord.com/hc/en-us/articles/115002192352).

## Điều khiển bằng bot Discord (tùy chọn, chỉ giao diện Windows)

Bot nhận lệnh slash và điều khiển phiên trên máy đang mở StreamBadge. Bot dùng token riêng. Tài khoản phát và xem vẫn kết nối bằng hai phiên cục bộ như trên.

1. Vào [Discord Developer Portal](https://discord.com/developers/applications) → **New Application**. Trong **Bot**, tạo hoặc lấy **Bot Token**. Nên dùng ứng dụng riêng cho StreamBadge vì bot đăng ký hai nhóm lệnh `/stream` và `/watcher` trên server đã chọn.
2. Trong **Installation**, bật **Guild Install**, chọn `bot` và `applications.commands`, dùng liên kết cài đặt để thêm bot vào server có kênh thoại. Không cần Administrator, Message Content hoặc các privileged intents. Để trống **Interactions Endpoint URL** vì ứng dụng dùng Gateway.
3. Trong Discord, bật **User Settings → Advanced → Developer Mode**, nhấp phải vào tài khoản của bạn → **Copy User ID**.
4. Mở `StreamBadge.cmd`, dán liên kết kênh thoại, đặt video, thời lượng và thông tin tài khoản trên máy. Nhấn **Bot Discord**, nhập **User ID của bạn** và **Bot Token**, rồi chọn **Kết nối bot**. Chờ nhật ký báo đã kết nối.
5. Trong một kênh chat của server đó, thử `/stream status`. Chỉ User ID đã chọn được điều khiển và phản hồi chỉ hiện với người gọi. Không nhập token vào Discord.

| Lệnh | Thao tác |
| --- | --- |
| `/stream start` | Mở Streamer với cấu hình trên máy |
| `/stream start watcher:True` | Mở Streamer rồi ghép Watcher khi Go Live kết nối |
| `/watcher start` | Mở riêng Watcher theo ID người phát trên máy |
| `/watcher stop` | Dừng Watcher hoặc hủy chờ ghép cặp |
| `/stream status` | Xem trạng thái và đồng hồ của cả hai |
| `/stream stop` | Dừng Streamer và Watcher ghép cặp |
| `/stream stop-all` | Dừng tất cả, kể cả Watcher chạy riêng |

Khi dùng giao diện Windows, giữ StreamBadge mở khi dùng lệnh. **Ngắt bot** chỉ tắt điều khiển từ xa; các phiên đang chạy tiếp tục hoạt động. Muốn đổi kênh, dừng các phiên và ngắt bot trước. Đóng StreamBadge sẽ dừng cả bot lẫn hai phiên.

## Cài giao diện Python trên máy Windows khác

Cần Python 3.11–3.13 x64 có Tkinter, Node.js 22.18+ (khuyến nghị 24), npm và FFmpeg có `libx264`, `libopus`, `drawtext` trong PATH. Tại thư mục dự án, mở PowerShell:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
npm.cmd ci --prefix Streamer --ignore-scripts --no-fund
.\StreamBadge.cmd
```

Để chạy với cửa sổ dòng lệnh, dùng `python streambadge.py` hoặc `.\.venv\Scripts\python.exe streambadge.py` nếu đã tạo môi trường ảo.

Nếu Watcher chỉ hiện **Đang chờ**, kiểm tra ID người phát và quyền xem kênh của tài khoản thứ hai. Nếu Streamer không kết nối, kiểm tra quyền **Connect** và **Video** của tài khoản phát, thử nền mặc định để loại trừ lỗi tệp video.
