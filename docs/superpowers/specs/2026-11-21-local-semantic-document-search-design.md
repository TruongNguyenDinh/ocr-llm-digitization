# Thiết kế: Tìm tài liệu theo ngữ nghĩa bằng Qdrant local

## Mục đích

Cho phép tìm tài liệu và thông tin trong toàn bộ tài liệu đã duyệt, kể cả khi câu hỏi dùng cách diễn đạt khác nội dung gốc. Hỗ trợ tìm theo từ khóa hiện tại và lệnh `/AI:` ở cả ô tìm kiếm Dashboard lẫn khung chat.

## Phạm vi

- Tạo embedding cho Markdown đã lưu và chia thành các đoạn có metadata tài liệu/trang.
- Lưu và tìm vector bằng Qdrant local mode trên cùng máy với backend.
- Giữ SQLite làm nguồn dữ liệu chuẩn cho metadata, nội dung tài liệu và quyền truy cập.
- Dùng Ollama làm model embedding cục bộ; tên model cấu hình được. Mặc định đề xuất `embeddinggemma` (đa ngôn ngữ, gọn), nhưng cần tải model trước khi lập chỉ mục.
- Dùng Qwen qua Ollama để tổng hợp câu trả lời từ các đoạn được truy xuất.
- Tìm kết hợp từ khóa và vector; ưu tiên từ khóa cho tên riêng, số hiệu, ngày tháng.
- Kết quả AI gồm câu trả lời, trích đoạn, tên tài liệu và số trang; bấm kết quả mở tài liệu trên Dashboard và giữ lịch sử chat.
- Tài liệu cũ có thể được lập chỉ mục bằng thao tác rebuild/backfill; tài liệu mới bắt đầu lập chỉ mục sau khi Save được xác nhận. Lỗi embedding không làm mất bản lưu và có thể retry.

## Luồng người dùng

1. Nhập từ khóa thường vào ô tìm kiếm để tra tên, metadata và nội dung.
2. Nhập `/AI: câu hỏi` vào ô tìm kiếm; frontend gửi câu hỏi tới API tìm toàn kho và hiển thị câu hỏi/kết quả trong hội thoại trợ lý.
3. Nhập `/AI: câu hỏi` trong khung chat; API thực hiện cùng tìm kiếm toàn kho, kể cả khi chưa mở tài liệu.
4. Câu hỏi chat không có `/AI:` tiếp tục hỏi tài liệu đang mở.
5. Mỗi nguồn trích dẫn bấm được để mở đúng tài liệu trên Dashboard; lịch sử chat tìm toàn kho không bị xóa khi chuyển tài liệu.
6. Khi không có đoạn phù hợp, trả lời rõ chưa tìm thấy căn cứ và không suy đoán.

## Kiến trúc và dữ liệu

- Qdrant local lưu mỗi điểm gồm vector embedding và payload tối thiểu: `document_id`, `page_number`, `chunk_index`, đoạn văn, `content_hash`, `embedding_model`.
- Database vector nằm trong thư mục dữ liệu ứng dụng bị loại khỏi Git; không lưu lại bản sao vector trong SQLite.
- Chia Markdown theo ranh giới đoạn/câu với giới hạn độ dài và overlap cấu hình được; giữ số trang nguồn.
- Khi finalize tài liệu, tạo/cập nhật các điểm theo document ID. Nếu việc tạo embedding lỗi sau khi lưu, ghi trạng thái pending/failed trong metadata và cho phép worker retry.
- Backfill quét các bản ghi finalized chưa được index; thao tác có thể chạy lại an toàn, phát hiện tài liệu đã đổi nội dung bằng hash.
- Xóa tài liệu sẽ xóa các điểm liên quan. Tìm kiếm chỉ trả về IDs còn finalized trong SQLite để tránh kết quả mồ côi.
- Khởi tạo Qdrant theo kiểu lazy và bảo đảm chỉ một process backend truy cập local database tại một thời điểm; nếu sau này chạy nhiều worker/backend, chuyển sang Qdrant server mà giữ API và schema điểm.

## Tìm kiếm và trả lời

- Truy vấn thường giữ hành vi hiện tại; cải thiện tìm nội dung qua FTS/từ khóa nếu cần mà không thay kết quả theo tên/metadata.
- Với `/AI:`, gọi LLM local trước để trích xuất từ khóa tìm kiếm, tên riêng/thực thể, mốc thời gian và số hiệu có trong câu hỏi. LLM chỉ cấu trúc lại nội dung, không tự thêm từ khóa hoặc dữ kiện.
- Tạo một embedding truy vấn từ câu hỏi gốc kèm các từ khóa/thực thể đã trích xuất, sau đó mới gọi Qdrant.
- Truy vấn Qdrant theo embedding và kết hợp xếp hạng từ khóa để giữ độ chính xác cho tên riêng và số liệu. Không đặt giới hạn cố định cho số từ khóa trích xuất hoặc số kết quả tìm kiếm.
- Lọc ứng viên tới tài liệu finalized và giữ metadata trang để người dùng mở đúng vị trí. Các kết quả có thể được phân trang ở giao diện để trình bày dễ theo dõi.
- Prompt trả lời yêu cầu chỉ dùng nguồn truy xuất, gắn trích dẫn document ID và trang, nói rõ khi thiếu căn cứ.
- API trả kết quả có cấu trúc: answer, citations/snippets, document IDs/names/pages, context usage và trạng thái lập chỉ mục nếu có.

## Phương án đã chọn

- **Qdrant local mode + Ollama embeddings:** ít phụ thuộc vận hành, phù hợp kho vài nghìn bản ghi trên một máy; có đường chuyển lên Qdrant server khi cần nhiều process, tải cao hoặc dữ liệu lớn.
- Qdrant server ngay từ đầu sẽ cần dịch vụ/Docker và vận hành thêm mà chưa cần cho quy mô khởi đầu.
- SQLite/NumPy tự quét vector tránh thêm database nhưng chi phí tìm tăng tuyến tính và thiếu chỉ mục vector phù hợp khi số đoạn tăng.

## Ràng buộc và mặc định

- Local mode cần một tiến trình backend sở hữu thư mục Qdrant tại một thời điểm.
- Tìm kiếm semantic phụ thuộc model embedding đã tải; Qwen vẫn là model trả lời.
- Embedding model có thể đổi qua cấu hình; thay model cần rebuild toàn bộ collection do vector spaces không tương thích.
- Dữ liệu nội dung và vector ở local storage, không gửi lên cloud.
- Mỗi câu hỏi `/AI:` gọi LLM một lần để trích xuất thông tin tìm kiếm; không áp đặt giới hạn số từ khóa hay số tài liệu phù hợp trả về.
- LLM tổng hợp câu trả lời từ nội dung truy xuất theo cửa sổ context tự nhiên của model; danh sách kết quả tài liệu vẫn có thể duyệt theo trang.

## Ngoài phạm vi

- Đồng bộ nhiều máy, phân quyền theo nhiều tenant, Qdrant cluster/cloud.
- Tự động OCR lại tài liệu khi tạo chỉ mục.
- Đảm bảo câu trả lời chính xác nếu nội dung OCR hoặc nguồn không đầy đủ.

## Tiêu chí nghiệm thu

- Tìm từ khóa thường vẫn tìm được tên, metadata và nội dung tài liệu đã lưu.
- `/AI:` hoạt động ở cả ô search và chat, trả lời có nguồn bấm mở được đúng trang/tài liệu.
- Tài liệu mới được index sau Save; tài liệu cũ được backfill và retry mà không tạo bản ghi trùng.
- Tài liệu chưa finalized không xuất hiện trong kết quả.
- Lỗi model embedding thể hiện trạng thái dễ hiểu, không làm hỏng thao tác lưu hoặc chat tài liệu đang mở.
- Đổi model embedding phát hiện mismatch và hướng dẫn rebuild thay vì trả vector search sai.
