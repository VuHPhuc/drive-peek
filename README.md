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

## Xem thư mục trên máy (không cần Drive)
Trang chủ → khung **Trên máy này** → **Chọn thư mục**. Xem ảnh, STL 3D, ghép phần, tìm và gắn nhãn như thư mục Drive; không cần API key hay đăng nhập.

- Cần Chrome hoặc Edge trên máy tính. Trang chỉ xin quyền **đọc**; file không được tải lên đâu cả.
- File **ZIP** và **RAR** mở được như thư mục, không cần giải nén ra ổ đĩa. RAR nhiều phần (`.part1.rar`, `.part2.rar`…) thì để đủ các phần cùng một chỗ. Chưa đọc được 7Z, file nén có mật khẩu, ZIP chia nhiều phần và file nén nằm trong file nén. RAR giải nén bằng [node-unrar-js](https://github.com/YuJianrong/node-unrar.js) (UnRAR), tải từ jsDelivr khi gặp file RAR đầu tiên.
- **Dò file trùng với Drive**: tìm file trong Drive của bạn đã có bản giống hệt (so MD5) trên máy, để biết xoá được gì khi Drive đầy. Trang chỉ liệt kê, không xoá. Đừng dò với thư mục đồng bộ của Google Drive.
- Ảnh thu nhỏ được lưu lại trong trình duyệt (tối đa khoảng 6000 ảnh) nên mở lần sau hiện ngay. File đổi thì tự vẽ lại; bấm **Xoá bộ nhớ đệm ảnh** trong ⚙ hoặc bỏ thư mục khỏi danh sách để xoá.
- Danh sách thư mục nhớ trong trình duyệt. Mở lại trang có thể phải bấm **Cho phép đọc**.
- Khi đang ở trong thư mục trên máy, ô tìm kiếm chỉ tìm trong thư mục đó. Nhãn của thư mục trên máy không đồng bộ sang máy khác.
- Vừa thêm/xoá file trên ổ đĩa thì tải lại trang (F5) để thấy.

## Lấy API key (miễn phí)
1. https://console.cloud.google.com → tạo project.
2. APIs & Services → Library → **Google Drive API** → Enable.
3. Credentials → Create credentials → **API key**.
4. Sửa key: *Application restrictions* = Websites → `https://<tên-github>.github.io/*`; *API restrictions* = Google Drive API.

Muốn khỏi nhập key trên mỗi máy: dán key vào `config.js` (key đã giới hạn theo website nên để công khai được).

Trang tĩnh, không có server: mọi request đi thẳng từ trình duyệt tới Google Drive API.

## Tính năng mới

- **Xem STL dạng 3D**: bấm vào file `.stl` để xoay (kéo chuột), zoom (cuộn), dời (chuột phải). Dòng dưới cùng ghi kích thước rộng × sâu × cao (mm). Nút **Ghép tất cả** tải mọi phần và đặt chung một cảnh để xem cả figure.
- **Tìm phần**: ô trên cột phải lọc các phần theo tên file hoặc tên thư mục.
- **Đế (base)** đứng riêng một nhóm, nhận theo tên file hoặc thư mục (base, stand, pedestal, đế…). Khi ghép: bấm tên đế để đổi đế, xem kích thước từng đế, hoặc **Đặt các đế cạnh nhau** để so cùng tỉ lệ.
- **Lọc SFW / NSFW** khi ghép: chọn *Tất cả*, *SFW* hoặc *NSFW* ở đầu cột phải. Nhãn nhận theo tên file/thư mục (sfw, nsfw, nude, naked…). Tên không ghi thì đoán theo số thứ tự (Torso01 = SFW, các số sau = NSFW, có dấu **?**), chỉ khi thư mục ghi "SFW-NSFW". Bấm vào nhãn trên từng phần để chọn lại (SFW, NSFW, chung, tự nhận); nhớ trên máy này. Cặp trái/phải (Shoe_L, Shoe_R) luôn dùng chung một nhãn.
- **Version đánh số** (Torso01…04, Head01…05, HairBack01…): các bản nằm chồng cùng một chỗ thì chỉ hiện một. Phần không có version (tay, chân…) dùng chung cho mọi bản; arm1/arm2 (trái/phải) và các mảnh rời vẫn hiện đủ. Thư mục chỉ ghi tên bộ phận (Arms, Heads, Base, Props…) cũng là phần chung. **Đặt các bản cạnh nhau** để so như đế; **So sánh SFW | NSFW** đặt cả hai mô hình cạnh nhau cùng tỉ lệ.
- **Trỏ xem tên**: bật nút 🏷 trên thanh của khung 3D rồi trỏ chuột vào mô hình (điện thoại: chạm vào): phần đó sáng lên, hiện tên file STL, và dòng của nó trong cột phải được tô sáng. Tắt nút thì không hiện gì.
- **Tô sáng một phần** khi ghép: bấm dòng của nó ở cột phải hoặc bấm thẳng vào mô hình, các phần khác tối đi và phần bị che vẫn nhìn xuyên qua được. Bấm lại để thôi. Muốn ẩn/hiện thì bấm chấm tròn đầu dòng. Đổi bản trong lúc so sánh thì vẫn ở lại màn so sánh.
- **Nhận thư mục khi ghép**: `Bases`, `Props` nằm cạnh thư mục nhân vật là phần chung. Bộ `01 … Version` để ngoài mà thư mục nhân vật cũng có thì thành "(bản ngoài)", tự dời về đúng chỗ. `Bra_Torso`/`Bra_Pelvis` và `Panty_Torso`/`Panty_Pelvis` đổi theo cặp.
- **Đế và đồ rời**: nhiều đế chiếm cùng chỗ thì chỉ hiện một. Đế xuất ở giữa gốc toạ độ được đặt lại dưới chân bàn ghế. Que thước (`20cm.stl`) và đạo cụ chưa đặt chỗ ẩn sẵn, bấm chấm tròn để hiện.
- **Nguyên khối / cắt rời**: LegFull và LegPart, Base_Full và Base_L/R là cùng một khối nên chỉ hiện một kiểu (mặc định nguyên khối). Đồ chỉ ôm khớp một bản (vd. áo ngực của Torso01) tự đi theo bản đó; bấm vào phần đó để bật thêm.
- **Ảnh đại diện từ STL**: folder không có ảnh nhưng có STL sẽ tự vẽ mô hình làm ảnh xem trước. Chỉ áp dụng cho file ≤ 40 MB; ảnh được lưu lại trong trình duyệt.
- **Tìm theo tên**: gõ chữ vào ô trên cùng. Khi đã đăng nhập thì tìm trong toàn Drive; khi chỉ có API key thì tìm trong thư mục chia sẻ mở gần nhất.
- **Nhãn**: ★ Yêu thích, Muốn in, Đã in cho từng folder. Lọc theo nhãn trên thanh công cụ; trang chủ có mục "Đã gắn nhãn".
- **Thống kê trên ô folder**: số ảnh, số STL, dung lượng, có file Lychee/Chitubox.
- **Tự gia hạn đăng nhập**: khi phiên Google sắp hết hạn, lần bấm kế tiếp trên trang sẽ tự lấy phiên mới.
