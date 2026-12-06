# Datadog cho SensorGuard

Thư mục này chứa dashboard và monitor mẫu. Cả hai chỉ dùng metric mà `packages/api` thật sự gửi lên Datadog.

**Xem dashboard thật (không cần tài khoản Datadog):** [SensorGuard — Giám sát vận hành](https://p.us5.datadoghq.com/sb/e5ad17af-dbf4-11f1-b42f-ee5a36c85258-ea6401425bf74119e12bb0497cfb00b4). Dữ liệu đến từ [bản demo trên Render](https://sensorguard-hnnh.onrender.com). Trong ngày 18–19/11/2026, workflow `keep-demo-alive.yml` kiểm tra mỗi bốn phút trong từng job heartbeat đang chạy; lịch GitHub có thể trễ. Demo quá nhiệt chỉ chạy khi người dùng yêu cầu.

**Đã triển khai 5 monitor lên US5 ngày 18/11/2026.** Xem [biên bản kiểm chứng, ảnh Monitor/Logs/APM và giới hạn nguồn dữ liệu](../docs/evidence/2026-11-18/README.md). Trace đã được kiểm chứng từ buổi chạy local có Windows Agent; Render hiện chưa bật APM.

## Cách app gửi dữ liệu

- **Metrics:** gửi qua Datadog HTTP API mỗi 5 giây khi có `DD_API_KEY` (buffer giới hạn 2.000 mẫu và flush khi tắt graceful); không cần Datadog Agent. Nếu có Agent (chạy Docker Compose), metric cũng đi qua DogStatsD cổng 8125.
- **Logs:** log cảnh báo/sự cố/dead-letter gửi tới Logs intake API, `service:sensorguard` (cấu hình mặc định `DD_SERVICE=sensorguard` dùng thống nhất giữa Winston, HTTP Logs, `dd-trace`, `docker-compose.yml`, `dashboard.json` và `monitors.json`). Khi `dd-trace` có span đang hoạt động, `sendDatadogLog` và Winston cùng tự động chèn `dd.trace_id` / `dd.span_id` để liên kết trace ↔ log.
- **APM (trace):** cần Datadog Agent đang chạy (`DD_TRACE_ENABLED=true`, `DD_TRACE_AGENT_URL`); khi chạy `npm run dev` hoặc Render không có Agent thì mục APM sẽ trống.
- `DD_SITE` phải khớp vùng của tài khoản, ví dụ `us5.datadoghq.com` nếu bạn đăng nhập ở `us5.datadoghq.com`.

## Metric

Tất cả có tiền tố `sensorguard.` và tag `env`, `service` (giá trị tag được chuẩn hóa chữ thường, nối gạch dưới).

| Metric                       | Loại      | Tag chính                           | Ý nghĩa                                     |
| ---------------------------- | --------- | ----------------------------------- | ------------------------------------------- |
| `sensor.reading.value`       | gauge     | `device`, `sensor_type`, `location` | Giá trị từng số đo                          |
| `sensor.ingest.count`        | count     | `device`                            | Số mẫu được tiếp nhận                       |
| `sensor.ingest.duration`     | histogram | `device`                            | Độ trễ xử lý một batch ingest (ms)          |
| `sensor.ingest.rate_limited` | count     | `scope`, `device`                   | Số yêu cầu bị chặn HTTP 429                 |
| `sensor.ingest.deduplicated` | count     | `device`                            | Số batch trùng `x-idempotency-key` được bỏ  |
| `sensor.threshold.exceeded`  | count     | `device`, `sensor_type`, `severity` | Số lần vượt ngưỡng                          |
| `sensor.alert.triggered`     | count     | `device`, `sensor_type`, `severity` | Số cảnh báo được tạo                        |
| `sensor.reading.alert_value` | gauge     | `device`, `sensor_type`             | Giá trị gây cảnh báo                        |
| `remediation.executed`       | count     | `device`, `sensor_type`, `action`   | Số lần khắc phục mô phỏng (`auto_<sensor>`) |
| `incident.duration`          | histogram | `device`, `severity`, `resolution`  | Thời gian từ lúc mở đến lúc resolved (giây) |
| `device.status.change`       | count     | `device`, `new_status`              | Thay đổi trạng thái thiết bị                |
| `device.count`               | gauge     | `status`                            | Số thiết bị theo trạng thái (mỗi 30 giây)   |
| `queue.job.duration`         | histogram | `queue`, `stage`                    | Thời gian xử lý job (ms)                    |
| `queue.job.lag`              | histogram | `queue`                             | Độ trễ chờ trong hàng đợi BullMQ (ms)       |
| `queue.job.failed`           | count     | `queue`                             | Số lần job worker lỗi (gồm cả retry)        |
| `queue.job.dead_letter`      | count     | `queue`                             | Số job hết retry chuyển vào `dead-letter`   |
| `queue.job.stalled`          | count     | `queue`                             | Số job bị đánh dấu stalled                  |
| `queue.worker.error`         | count     | `queue`                             | Lỗi kết nối/vòng đời BullMQ worker          |
| `queue.enqueue.failed`       | count     | `queue`                             | Lỗi đẩy job vào Redis queue (API degrade)   |

Datadog tự chuyển giá trị tag sang chữ thường, nên dùng `device:motor-001` khi lọc. Khi triển khai môi trường khác `development`, thay `env:development` trong `monitors.json` bằng giá trị `DD_ENV` tương ứng.

## Import dashboard

1. **Dashboards → New Dashboard → Blank Dashboard**.
2. Bấm **Configure** (biểu tượng bánh răng) → **Import dashboard JSON**.
3. Dán toàn bộ nội dung `dashboard.json` rồi bấm **Import**.

Dashboard có 4 nhóm: Tổng quan, Dữ liệu cảm biến, Phát hiện → điều tra → xử lý, Nhật ký. Chọn **Past 15 Minutes** khi app đang chạy.

## Import monitor

`monitors.json` chứa 5 monitor trong mảng `monitors`. Import từng cái:

1. **Monitors → New Monitor → Import from JSON**.
2. Dán **một** phần tử trong mảng `monitors` (từ `{` đến `}`), bấm **Import**.
3. Thêm người nhận thông báo (email, Slack) vào ô message trước khi lưu.

| Monitor                     | Điều kiện                                                | Runbook tóm tắt                                                                                    |
| --------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Vượt ngưỡng critical        | Có vi phạm critical trong 5 phút, theo từng thiết bị     | Kiểm tra Logs/Trace theo `device:<id>` và `GET /api/incidents`; theo dõi auto-resolve hoặc recheck |
| Ngừng nhận dữ liệu cảm biến | Không có mẫu nào trong 5 phút                            | Kiểm tra `/health`, `401` key xoay vòng, `429` rate limit, simulator và MongoDB/Redis              |
| Thiết bị mất kết nối        | Có thiết bị ở trạng thái offline                         | Kiểm tra `GET /api/devices`, log `Device marked offline` và kết nối simulator tới `/api/ingest`    |
| Job hàng đợi xử lý chậm     | Job mất hơn 5 giây (cảnh báo từ 2 giây)                  | Xem `queue.job.lag`, `queue.job.failed`, `queue.job.dead_letter`, APM MongoDB/BullMQ và Redis      |
| Xử lý sự cố quá 30 giây     | Sự cố mất hơn 30 giây mới phục hồi (cảnh báo từ 20 giây) | Kiểm tra timeline `GET /api/incidents` xem có kẹt `investigating` (escalated) hoặc thiếu mẫu mới   |

Mỗi monitor trong `monitors.json` đã nhúng sẵn mục `### Runbook` trong trường `message`. Monitor "Ngừng nhận dữ liệu" sẽ báo khi app tắt; có thể Mute ngoài giờ demo.

## Tái hiện bằng chứng Datadog (Metrics, Logs, APM)

1. **Chỉ Metrics & Logs (không cần Agent):** điền `DD_API_KEY`, `DD_SITE` (ví dụ `us5.datadoghq.com`), `DD_SERVICE=sensorguard`, `DD_ENV=development` trong `.env` rồi chạy `npm run dev` (hoặc chế độ hosted trên Render). Gửi 1 vòng quá nhiệt bằng nút **Chạy demo quá nhiệt** hoặc `npm run scenario:overheat`.
2. **Đầy đủ APM + Trace ↔ Log correlation (có Agent):** dùng `npm run docker:up` (container `datadog` trong `docker-compose.yml` cấu hình sẵn `DD_SERVICE=sensorguard`, APM 8126, DogStatsD 8125 và Docker log label) hoặc chạy Datadog Agent trên máy trạm (`DD_TRACE_ENABLED=true`, `DD_TRACE_AGENT_URL=http://localhost:8126`, `NODE_ENV=production` hoặc `LOG_FORMAT=json`).
3. **Kiểm chứng trên Datadog UI:**
   - Mở **Metrics / Dashboard** chọn `env:development` và khung **Past 15 Minutes**.
   - Mở **Logs Explorer** lọc `service:sensorguard`, chọn log sự cố (như `Incident resolved and device restored`) rồi mở tab **Trace** để xem `dd.trace_id` liên kết xuyên suốt API → `threshold-check` → `alert-process` → `remediation` → MongoDB.
   - Xem ảnh chụp và mốc thời gian kiểm chứng thực tế tại [docs/evidence/2026-11-18/README.md](../docs/evidence/2026-11-18/README.md).
