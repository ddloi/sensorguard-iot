# Triển khai demo lên Render

**Link demo:** https://sensorguard-hnnh.onrender.com (kiểm tra nhanh: https://sensorguard-hnnh.onrender.com/health)

Bản demo trực tuyến chạy trên Render bằng file [`render.yaml`](../render.yaml):

| Thành phần                    | Gói    | Ghi chú                                                                                                   |
| ----------------------------- | ------ | --------------------------------------------------------------------------------------------------------- |
| Web service `sensorguard`     | Free   | API, 4 worker BullMQ, dashboard đã build và simulator trong cùng một dịch vụ (`scripts/start-hosted.mjs`) |
| Key Value `sensorguard-redis` | Free   | Redis cho BullMQ, chỉ nhận kết nối nội bộ từ Render, không giới hạn lệnh như Upstash                      |
| MongoDB Atlas                 | Có sẵn | Dùng chung cơ sở dữ liệu với bản chạy trên máy                                                            |
| Datadog us5                   | Có sẵn | Metrics và log qua HTTP API (không có Agent nên không có APM trên Render)                                 |

## Các bước

1. **MongoDB Atlas → Network Access → Add IP Address → Allow access from anywhere (`0.0.0.0/0`).** Render gói miễn phí không có IP cố định.
2. Đăng nhập [dashboard.render.com](https://dashboard.render.com) bằng GitHub.
3. **New → Blueprint**, chọn repository `ddloi/sensorguard-iot`, nhánh `main`.
4. Render đọc `render.yaml` và hỏi 2 biến bí mật:
   - `MONGODB_URI`: chuỗi kết nối Atlas (giống file `.env` trên máy).
   - `DD_API_KEY`: API key Datadog us5.
5. Bấm **Apply**. Lần build đầu mất khoảng 3–5 phút. Khi trạng thái là **Live**, link demo có dạng `https://sensorguard-xxxx.onrender.com`.

`DEVICE_API_KEY` được Render tự sinh; simulator chạy cùng dịch vụ tự dùng key đó. Khi cần xoay vòng khóa không gián đoạn (zero-downtime rotation), thiết lập thêm `DEVICE_API_KEY_PREVIOUS` trên API trong thời gian chuyển đổi thiết bị (hỗ trợ cả khóa thô `>=16` ký tự và digest `sha256:<hex>`).

## Giới hạn bản Free và kiến trúc vận hành

- **Render Web Service (Free):** 512 MB RAM, 0,1 CPU chia sẻ, tự ngủ sau 15 phút không có truy cập (cold start ~1 phút), giới hạn 750 giờ miễn phí/tháng, ổ đĩa không bền vững và không có IP tĩnh (nên MongoDB Atlas cần `0.0.0.0/0`). Không chạy Datadog Agent sidecar nên **không có APM trace** trên Render; metrics và logs đi qua Datadog HTTP API.
- **Render Key Value (Free):** giới hạn 25 MB RAM, chính sách `noeviction`, dữ liệu hàng đợi không bền vững khi restart, chỉ cho phép kết nối nội bộ giữa các service Render (`ipAllowList: []`).
- **MongoDB Atlas (M0 Free):** 512 MB dung lượng lưu trữ, giới hạn kết nối đồng thời (API đặt `maxPoolSize: 20`), collection time series `sensor_data` tự xóa sau 7 ngày (`expireAfterSeconds: 604800`).
- **Upstash Redis (Free, khi dùng thay cho local/Render KV):** giới hạn số lệnh theo gói miễn phí; API giảm tải bằng pre-filter `needsThresholdCheck`, `WORKER_TUNING` (`drainDelay: 60s`), và hàng đợi `dead-letter` thụ động (0 lệnh poll khi rảnh).
- **Bảo mật & kiểm soát tải:** `POST /api/ingest` áp dụng rate limit mặc định `600 req/phút/IP` và `120 req/phút/device` (tùy chỉnh qua `INGEST_RATE_LIMIT_*`), kiểm tra idempotency (`x-idempotency-key`), và `POST /api/demo/overheat` giới hạn `20 req/phút/IP`.

## Lưu ý vận hành

- **Heartbeat ngày chấm:** trong khung ngày 18–19/11/2026, workflow [`.github/workflows/keep-demo-alive.yml`](../.github/workflows/keep-demo-alive.yml) kiểm tra `/health` mỗi 4 phút (tối đa 350 phút/job, kích hoạt theo lịch GitHub nên có thể trễ). Workflow chỉ chạy demo quá nhiệt khi kích hoạt thủ công (`workflow_dispatch` với `run_demo: true`), không tự bơm dữ liệu quá nhiệt mỗi giờ.
- **Không đăng nhập (chủ đích):** ai có link đều xem được dashboard và bấm được nút demo. Nút demo chỉ ghi một mẫu cố định cho MOTOR-001. Cổng nhận dữ liệu `/api/ingest` cần key thiết bị.
- **Dữ liệu dùng chung:** bản host và bản chạy trên máy cùng ghi vào một cơ sở dữ liệu Atlas. Không chạy `npm run seed` khi bản host đang chạy.
- **Kiểm tra sau khi deploy:** mở `https://<link>/health` (phải thấy `"mongodb":"connected","redis":"connected"`), sau đó mở trang chính và bấm "Chạy demo quá nhiệt".
- **Tái hiện bằng chứng Datadog:** xem hướng dẫn chi tiết cho Metrics, Logs, APM và Trace ↔ Log correlation tại [`datadog/README.md`](../datadog/README.md) và [`docs/evidence/2026-11-18/README.md`](evidence/2026-11-18/README.md).

## Chạy thử chế độ host trên máy

Bash / Linux / macOS:

```bash
npm run build
PORT=10000 DD_TRACE_ENABLED=false DD_PROFILING_ENABLED=false node scripts/start-hosted.mjs
```

Windows PowerShell:

```powershell
npm run build
$env:PORT="10000"; $env:DD_TRACE_ENABLED="false"; $env:DD_PROFILING_ENABLED="false"; node scripts/start-hosted.mjs
```

Sau đó mở `http://localhost:10000`.
