# OCR LLM Digitization (VănThư)

Công cụ số hóa tài liệu (chủ yếu tiếng Việt) chạy hoàn toàn trên máy cá nhân:

1. **OCR** – PaddleOCR-VL nhận dạng từng trang PDF/ảnh thành Markdown, JSON và văn bản thuần.
2. **Hiệu đính bằng LLM** – model `qwen3:8b` chạy qua Ollama đề xuất sửa lỗi chính tả/dấu do OCR và trích xuất thông tin (phân loại, nơi gửi, nơi nhận, ngày).
3. **Duyệt cuối** – người dùng so sánh bản gốc với bản đã sửa, chỉnh tay nếu cần rồi bấm **Save**.
4. **Thư viện** – tài liệu đã duyệt được lưu lại, tìm kiếm theo từ khóa, hoặc hỏi bằng AI với `@AI: câu hỏi`.

Chỉ nội dung người dùng đã duyệt mới được lưu vào `storage/`. Kết quả OCR thô và đề xuất của LLM được giữ riêng.

---

## 1. Yêu cầu hệ thống

| Thành phần | Phiên bản / ghi chú |
|---|---|
| Hệ điều hành | Ubuntu 22.04 (hoặc WSL2 Ubuntu trên Windows) |
| GPU | NVIDIA có CUDA – PaddleOCR-VL chạy trên `gpu:0`. Khuyến nghị ≥ 8 GB VRAM |
| Python | 3.10 trở lên |
| Node.js | 20.19+ hoặc 22.12+ (yêu cầu của Vite) |
| Ollama | Bản mới nhất, chạy tại `http://localhost:11434` |
| Dung lượng | ~15 GB cho model OCR, `qwen3:8b` và `embeddinggemma` |

Trên WSL, cài driver NVIDIA cho Windows là đủ; kiểm tra bằng lệnh `nvidia-smi` bên trong Ubuntu.

---

## 2. Cài đặt

### 2.1. Lấy mã nguồn

```bash
git clone git@github.com:TruongNguyenDinh/ocr-llm-digitization.git
cd ocr-llm-digitization
```

### 2.2. Backend (Python)

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
```

**Cài PaddlePaddle trước**, chọn đúng bản theo CUDA của máy tại
<https://www.paddlepaddle.org.cn/en/install/quick>. Bản đang dùng cho dự án (CUDA 12.9, bắt buộc với GPU RTX 50xx):

```bash
python -m pip install paddlepaddle-gpu==3.2.1 -i https://www.paddlepaddle.org.cn/packages/stable/cu129/
```

Với GPU đời cũ hơn có thể dùng bản CUDA 12.6 (thay `cu129` bằng `cu126`). Kiểm tra Paddle nhận GPU:

```bash
python -c "import paddle; paddle.utils.run_check()"
```

Sau đó cài các thư viện còn lại:

```bash
python -m pip install -r requirements.txt
```

Để cài đúng các phiên bản đã kiểm thử của dự án (khuyến nghị), dùng tệp khóa phiên bản thay cho hai lệnh trên:

```bash
python -m pip install -r requirements-lock.txt --extra-index-url https://www.paddlepaddle.org.cn/packages/stable/cu129/
```

Model PaddleOCR-VL được tải tự động trong lần OCR đầu tiên.

### 2.3. Ollama và các model AI

Cài Ollama theo hướng dẫn tại <https://ollama.com/download>, rồi tải hai model:

```bash
ollama pull qwen3:8b          # hiệu đính OCR, phân loại, trả lời câu hỏi
ollama pull embeddinggemma    # tạo vector cho tìm kiếm AI
```

Giữ Ollama luôn chạy (`ollama serve`) trong suốt quá trình sử dụng.

### 2.4. Frontend (React + Vite)

```bash
cd frontend
cp .env.example .env
npm install
cd ..
```

Để `VITE_API_BASE_URL` **trống** trong `frontend/.env` để dùng proxy của Vite (chuyển `/api` tới `http://127.0.0.1:8000`). Chỉ đặt giá trị như `http://localhost:8000` khi muốn gọi thẳng backend.

---

## 3. Chạy ứng dụng

Mở **hai terminal** tại thư mục gốc của repo.

**Terminal 1 – backend API:**

```bash
source .venv/bin/activate
uvicorn backend.api.app:app --host 0.0.0.0 --port 8000
```

**Terminal 2 – giao diện web:**

```bash
cd frontend
npm run dev -- --host 0.0.0.0
```

Mở địa chỉ Vite in ra (thường là <http://localhost:5173>).

> Chỉ chạy **một** tiến trình backend tại một thời điểm, vì chỉ mục vector Qdrant cục bộ (`storage/vector_index/`) không cho phép hai tiến trình cùng mở.

### Cách sử dụng

1. **Upload** – chọn tệp PDF hoặc ảnh (JPG, JPEG, PNG, BMP, TIFF, WEBP; tối đa 100 MB). Mỗi lần OCR một tài liệu. Có thể bấm **Dừng OCR** để hủy.
2. **Hiệu đính OCR** – khi OCR xong, bấm **So sánh và sửa**. Qwen3:8B đề xuất chỉnh sửa.
3. **Duyệt cuối** – cửa sổ đối chiếu hiển thị trang gốc bên trái và bản đã sửa bên phải, cuộn đồng bộ, highlight phần LLM sửa. Bấm **Edit** để sửa tay (kể cả công thức LaTeX), **Xem trước** để xem lại, chọn phân loại rồi bấm **Save** và đặt tên lưu. **Cancel** đóng cửa sổ nhưng vẫn giữ bản nháp.
4. **Library / Dashboard** – tìm tài liệu theo tên hoặc nội dung, mở để xem bản số hóa, bản gốc, tải về gói ZIP, hoặc chat về tài liệu.
5. **Tìm kiếm AI** – gõ `@AI: câu hỏi` trong ô tìm kiếm hoặc khung chat để tìm trong toàn thư viện.

### Chạy bằng dòng lệnh (không cần web)

```bash
python -m backend.run_ocr path/to/document.pdf           # chỉ OCR
python -m backend.run_digitization path/to/document.pdf  # OCR + LLM, tạo review.json (không lưu cuối)
```

---

## 4. Biến môi trường (tùy chọn)

Đặt trước khi khởi động backend, ví dụ `export OLLAMA_MODEL="qwen3:8b"`.

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `OLLAMA_BASE_URL` | `http://localhost:11434` | Địa chỉ Ollama |
| `OLLAMA_MODEL` | `qwen3:8b` | Model hiệu đính và trả lời |
| `OLLAMA_TIMEOUT_SECONDS` | không giới hạn | Số giây tối đa chờ Ollama (`0` = không giới hạn) |
| `OLLAMA_EMBEDDING_MODEL` | `embeddinggemma` | Model tạo embedding |
| `OLLAMA_EMBEDDING_DIMENSIONS` | `768` | Kích thước vector của model embedding |
| `OLLAMA_VECTOR_SCORE_THRESHOLD` | `0.35` | Ngưỡng tương đồng tối thiểu khi tìm kiếm AI |
| `DIGITIZATION_USER_ID` | `local_user` | Tên người dùng ghi vào tài liệu (chưa có đăng nhập) |
| `FRONTEND_ORIGINS` | – | Thêm origin cho CORS, cách nhau bằng dấu phẩy |

Nếu đổi model embedding hoặc kích thước vector, dựng lại chỉ mục:

```bash
curl -X POST "http://localhost:8000/api/library/reindex?rebuild=true"
curl http://localhost:8000/api/library/index-status   # theo dõi tiến độ
```

---

## 5. Dữ liệu được lưu ở đâu

| Thư mục | Nội dung |
|---|---|
| `data/raw/{tên_tài_liệu}/` | Kết quả OCR thô: `page_001.md/.json/.txt`, … và `review.json` (bản nháp chờ duyệt) |
| `storage/digitization/{nhãn}/{user}_{số}/` | Các trang đã duyệt và `edit_log.json` |
| `storage/origin/{nhãn}/` | Bản gốc dưới dạng PDF |
| `storage/metadata.sqlite3` | Thông tin tài liệu (SQLite) |
| `storage/vector_index/` | Chỉ mục vector Qdrant (có thể dựng lại bất cứ lúc nào) |

Các thư mục này nằm trong `.gitignore` và không được đưa lên Git.

---

## 6. Kiểm thử

```bash
# Backend
source .venv/bin/activate
python -m unittest discover -s tests

# Frontend
cd frontend
npm run build
npm run lint
for t in tests/*.mjs; do node "$t"; done
```

---

## 7. Cấu trúc mã nguồn

```
backend/
  api/          # FastAPI: OCR job, review, finalize, library, tìm kiếm AI
  ocr_vl/       # PaddleOCR-VL: pipeline, worker chạy trong tiến trình riêng
  llm/          # Ollama client, hiệu đính, bộ lọc an toàn, chat, tìm kiếm, chỉ mục vector
  storage/      # Lưu tài liệu đã duyệt (file + SQLite)
frontend/src/
  pages/        # Dashboard, Upload, Library
  components/   # Cửa sổ duyệt, trình xem tài liệu, chat, …
  services/     # Gọi API và các hàm xử lý văn bản
tests/          # Kiểm thử Python (unittest)
docs/           # Báo cáo dự án (Nhom12_Robot&AI_K63_UTC_v3 .docx/.pdf)
requirements.txt       # Thư viện Python cần cài
requirements-lock.txt  # Phiên bản cụ thể đã kiểm thử
```

---

## 8. Xử lý sự cố

- **`PaddleOCR-VL is unavailable`** – chưa cài `paddlepaddle-gpu` đúng phiên bản CUDA (bước 2.2).
- **`Ollama model 'qwen3:8b' is not installed`** – chạy `ollama pull qwen3:8b` và kiểm tra Ollama đang chạy.
- **OCR chạy rất lâu ở một trang** – xem mục *Chi tiết kỹ thuật* trong thẻ Upload; trang có con dấu/chữ ký mờ có thể chậm. Bấm **Dừng OCR** nếu cần.
- **Frontend báo lỗi kết nối** – kiểm tra backend đang chạy ở cổng 8000 và `VITE_API_BASE_URL` để trống.
- **Lỗi khóa thư mục Qdrant** – đang có hai tiến trình backend; tắt bớt một tiến trình.
