# Drive Peek

Xem thư mục Google Drive được chia sẻ giống Drive, nhưng **mỗi thư mục con hiện luôn ảnh bên trong** — tiện cho kho file figure/STL mà chỉ nhìn tên thì không biết là gì.

## Dùng
1. Mở trang (GitHub Pages của repo này).
2. Bấm ⚙ → dán **Google API key** (cách lấy ở dưới) → Lưu.
3. Dán link thư mục Drive được chia sẻ (chế độ *Bất kỳ ai có đường liên kết*) → Mở.

- Ô thư mục hiện tối đa 4 ảnh + số ảnh còn lại. Trang tự dò sâu tới 3 tầng thư mục con, ưu tiên folder tên Preview/Render/Images.
- **Bấm vào ảnh** trên ô thư mục → xem nhanh toàn bộ ảnh (phím ← → / vuốt), **bấm tên** → vào thư mục.
- Thư mục không có ảnh sẽ hiện loại tệp bên trong (STL ×12, ZIP ×1…).
- Kết quả dò ảnh được nhớ 24 giờ trong trình duyệt.

## Lấy API key (miễn phí)
1. https://console.cloud.google.com → tạo project.
2. APIs & Services → Library → **Google Drive API** → Enable.
3. Credentials → Create credentials → **API key**.
4. Sửa key: *Application restrictions* = Websites → `https://<tên-github>.github.io/*`; *API restrictions* = Google Drive API.

Muốn khỏi nhập key trên mỗi máy: dán key vào `config.js` (key đã giới hạn theo website nên để công khai được).

Trang tĩnh, không có server: mọi request đi thẳng từ trình duyệt tới Google Drive API.
