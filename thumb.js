/* Worker thu nhỏ ảnh trên máy cho lưới xem trước, để việc giải mã và nén ảnh không làm khựng trang.
   Nhận { f: File, side: cạnh ngắn tối đa }; trả Blob WebP, hoặc null nếu trình duyệt không giải mã được (vd. SVG). */
onmessage = async ({ data: { f, side } }) => {
  let out = null;
  try {
    const bmp = await createImageBitmap(f);
    const k = Math.min(1, side / Math.min(bmp.width, bmp.height));
    const c = new OffscreenCanvas(Math.max(1, Math.round(bmp.width * k)), Math.max(1, Math.round(bmp.height * k)));
    const g = c.getContext('2d');
    g.imageSmoothingQuality = 'medium'; // thu nhỏ nhiều lần mà không răng cưa
    g.drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close();
    out = await c.convertToBlob({ type: 'image/webp', quality: 0.85 });
  } catch { /* trả null: trang dùng thẳng file gốc */ }
  postMessage(out);
};
