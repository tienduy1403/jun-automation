# Shopee Video Automation MVP (Giai đoạn 1)

Bộ khung tự động hóa đăng và lên lịch Shopee Video trên macOS bằng Node.js và Playwright (sử dụng Chrome Profile tách biệt tại `chrome_profile_shopee/`).

## Cấu trúc thư mục

- `input_videos/` — Đặt các file video (`.mp4`, `.mov`) và tùy chọn file `.txt` cùng tên chứa caption.
- `archive/` — Tự động lưu video (và file `.txt` đi kèm) sau khi lên lịch thành công.
- `chrome_profile_shopee/` — Thư mục `userDataDir` tách biệt để lưu phiên đăng nhập Shopee (không đụng tới Chrome cá nhân của hệ thống).
- `config/campaign.json` — Cấu hình thời gian bắt đầu, thư mục nguồn video (`videoInputDir`, mặc định `./input_videos`, hỗ trợ đường dẫn tuyệt đối hoặc `~/...`), khoảng giãn cách (60–120 phút), jitter, sản phẩm cố định và URL trang tải video Shopee.
- `data/queue.json` — Hàng đợi lưu trạng thái (`PENDING`, `DONE`, `FAILED`) và giờ hẹn cho từng video.
- `logs/` — Lưu log và ảnh chụp màn hình lỗi (`error-{jobId}-{timestamp}.png`).

## Cách sử dụng trên macOS

1. **Cấu hình chiến dịch**: Mở `config/campaign.json`, cập nhật `startTime`, `fixedProducts`, `defaultCaption` và `shopeeUploadUrl` (nếu có).
2. **Đưa video vào hàng đợi**: Chép các file `.mp4` / `.mov` (và `.txt` cùng tên nếu muốn caption riêng) vào `input_videos/`.
3. **Quét video & chia lịch**:
   ```bash
   npm run scan
   ```
4. **Xem tiến độ hàng đợi**:
   ```bash
   npm run status
   ```
5. **Ghi mẫu thao tác Shopee (Playwright Codegen)**:
   ```bash
   npm run record
   ```
   Trình duyệt sẽ mở bằng profile `chrome_profile_shopee/` cùng Playwright Inspector để bạn đăng nhập Shopee và ghi lại selector thao tác đăng video.
6. **Trích xuất cấu trúc DOM không dùng Inspector (khuyên dùng nếu Shopee bị lag)**:
   ```bash
   npm run inspect-dom
   ```
   Mở Chrome thường với profile `chrome_profile_shopee/` (không tiêm script recorder). Bạn thao tác mượt mà tới từng màn hình cần lấy mẫu, quay lại Terminal nhấn `Enter` (hoặc nhập tên bước) để chụp DOM, và gõ `done` để lưu vào `logs/shopee-dom-snapshot.json`.
7. **Mở Web Dashboard quản lý trực quan (http://localhost:3456)**:
   ```bash
   npm run ui
   ```
   Cho phép soạn tiêu đề từng video hoặc hàng loạt, cấu hình danh sách sản phẩm cố định + quy tắc chọn sản phẩm (`first` / `exact`), chỉnh lịch hẹn và kích hoạt chạy thử / chạy thật.
8. **Chạy thử an toàn (Dry Run 1 video)**:
   ```bash
   npm run run:dry
   ```
   Điền toàn bộ form và chụp ảnh xác nhận vào `logs/dryrun-*.png` mà không bấm nút Đăng/Lên lịch cuối cùng.
9. **Chạy hàng đợi thật**:
   ```bash
   npm run run
   ```
