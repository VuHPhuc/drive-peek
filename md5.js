'use strict';
/* Worker tính MD5 của file trên máy, đọc từng khúc nên file mấy chục GB cũng không tốn RAM.
   Phải là MD5 vì Google Drive cho biết sẵn MD5 của mọi tệp. */
const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const K = Int32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);
const h = new Int32Array(4);
// Băm n khối 64 byte; w là các số 32 bit little-endian.
function blocks(w, n) {
  let a = h[0], b = h[1], c = h[2], d = h[3];
  for (let o = 0; o < n * 16; o += 16) {
    const a0 = a, b0 = b, c0 = c, d0 = d;
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) & 15; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) & 15; }
      else { f = c ^ (b | ~d); g = (7 * i) & 15; }
      const t = (a + f + K[i] + w[o + g]) | 0, r = S[((i >> 4) << 2) | (i & 3)];
      a = d; d = c; c = b; b = (b + ((t << r) | (t >>> (32 - r)))) | 0;
    }
    a = (a + a0) | 0; b = (b + b0) | 0; c = (c + c0) | 0; d = (d + d0) | 0;
  }
  h[0] = a; h[1] = b; h[2] = c; h[3] = d;
}
async function md5(file) {
  h.set([0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476]);
  const STEP = 8 * 2 ** 20, size = file.size, whole = size - size % 64;
  for (let at = 0; at < whole; at += STEP) {
    const buf = await file.slice(at, Math.min(whole, at + STEP)).arrayBuffer();
    blocks(new Int32Array(buf), buf.byteLength / 64);
    postMessage({ read: buf.byteLength });
  }
  const rest = new Uint8Array(await file.slice(whole).arrayBuffer());
  const end = new Uint8Array(rest.length < 56 ? 64 : 128), v = new DataView(end.buffer);
  end.set(rest); end[rest.length] = 0x80;
  v.setUint32(end.length - 8, (size * 8) >>> 0, true); v.setUint32(end.length - 4, Math.floor(size / 2 ** 29), true);
  blocks(new Int32Array(end.buffer), end.length / 64);
  return Array.from(new Uint8Array(h.buffer), x => x.toString(16).padStart(2, '0')).join('');
}
onmessage = e => md5(e.data).then(x => postMessage({ md5: x }), err => postMessage({ error: String((err && err.message) || err) }));
