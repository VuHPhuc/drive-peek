/* Worker đọc file RAR trên máy bằng UnRAR (bản WebAssembly của node-unrar-js, chỉ tải khi gặp file RAR).
   UnRAR hỏi tới đoạn nào thì đọc đúng đoạn đó trên ổ đĩa, nên file mấy GB cũng không phải nạp hết vào RAM.
   Nhận { id, op: 'list' | 'get', key, files: [[tên, File]…], name, i }; trả { id, list } | { id, blob } | { id, code }. */
import UnRar from 'https://cdn.jsdelivr.net/npm/node-unrar-js@2.0.2/esm/js/unrar.js';
const LIB = 'https://cdn.jsdelivr.net/npm/node-unrar-js@2.0.2/esm/js/', reader = new FileReaderSync();
const WINDOW = 64 * 1024;
const KEEP = /\.(stl|jpe?g|jfif|png|webp|gif|bmp|avif|svg)$/i, KEEP_FILE = 40 * 2 ** 20, KEEP_ALL = 800 * 2 ** 20;

let mod = null;              // UnRAR đã nạp
let files = new Map();       // tên (chữ thường) -> File, của file nén đang mở
const fds = new Map(); let nextFd = 1, sink = null, missing = false;
class Source {
  constructor(file) { this.file = file; this.pos = 0; this.at = 0; this.win = new Uint8Array(0); }
  grab(from, n) { return new Uint8Array(reader.readAsArrayBuffer(this.file.slice(from, from + n))); }
  read(n) {
    n = Math.max(0, Math.min(n, this.file.size - this.pos));
    let out;
    if (n > WINDOW) out = this.grab(this.pos, n);
    else {
      if (this.pos < this.at || this.pos + n > this.at + this.win.length) { this.win = this.grab(this.pos, WINDOW); this.at = this.pos; }
      out = this.win.subarray(this.pos - this.at, this.pos - this.at + n);
    }
    this.pos += n;
    return out;
  }
}
// Các hàm đọc/ghi file mà UnRAR gọi ngược ra.
const io = {
  open(name) { const f = files.get(name.toLowerCase()); if (!f) { missing = true; return 0; } fds.set(nextFd, new Source(f)); return nextFd++; },
  create() { return nextFd++; },
  close(fd) { fds.delete(fd); },
  read(fd, buf, n) {
    const s = fds.get(fd); if (!s) return -1;
    try { const d = s.read(n); mod.HEAPU8.set(d, buf); return d.length; } catch { return -1; } // ổ đĩa rút ra, file vừa bị sửa…
  },
  write(fd, buf, n) { if (sink) sink.push(mod.HEAPU8.slice(buf, buf + n)); return true; },
  tell(fd) { const s = fds.get(fd); return s ? s.pos : -1; },
  seek(fd, pos, how) {
    const s = fds.get(fd); if (!s) return false;
    const p = how === 'SET' ? pos : how === 'CUR' ? s.pos + pos : s.file.size - pos;
    if (p < 0) return false;
    s.pos = p; return true;
  },
};
// UnRAR hỏi một phần (.part2…) mà không có thì mã lỗi trả về không cố định: quy hết về 15.
const check = code => { if (code && code !== 10 && missing) code = 15; if (code) throw Object.assign(new Error('rar ' + code), { code }); };
function open(list, listOnly) {
  files = new Map(list.map(([n, f]) => [n.toLowerCase(), f]));
  const arc = new mod.RarArchive(), h = arc.open(list[0][0], '', listOnly);
  if (h.state.errCode) { arc.delete(); check(h.state.errCode); }
  return { arc, solid: !!(h.flags & 8) };
}

function list(job) {
  const { arc } = open(job.files, true), out = [];
  try {
    for (;;) {
      const h = arc.getFileHeader(), code = h.state.errCode;
      if (code === 10 || (code && missing && out.length)) break; // hết, hoặc thiếu phần sau: vẫn hiện những gì đọc được
      check(code);
      out.push({ name: h.name, dir: !!(h.flags & 0x20), locked: !!(h.flags & 4), size: h.unpSize, time: h.time });
      const r = arc.readFile(true).errCode;
      if (r && missing) break;
      check(r);
    }
  } finally { arc.delete(); }
  return out;
}

// File nén kiểu "solid" phải giải nén lần lượt từ đầu. Giữ nguyên chỗ đang đọc dở (cur) để file kế tiếp khỏi làm lại,
// và ảnh/STL đi ngang qua thì cất luôn.
let cur = null;              // { key, arc, solid, i }
const kept = new Map(); let keptBytes = 0;
function keep(k, blob) {
  if (kept.has(k)) return;
  kept.set(k, blob); keptBytes += blob.size;
  for (const [o, b] of kept) { if (keptBytes <= KEEP_ALL || o === k) break; kept.delete(o); keptBytes -= b.size; }
}
function drop() { if (cur) { try { cur.arc.delete(); } catch { /* đã hỏng */ } cur = null; } }
function get(job) {
  const id = n => job.key + '|' + n;
  if (kept.has(id(job.name))) return kept.get(id(job.name));
  if (cur && (cur.key !== job.key || cur.i > job.i)) drop();
  try {
    if (!cur) cur = { key: job.key, i: 0, ...open(job.files, false) };
    files = new Map(job.files.map(([n, f]) => [n.toLowerCase(), f]));
    for (;;) {
      const h = cur.arc.getFileHeader(); check(h.state.errCode);
      const hit = h.name === job.name;
      const save = !hit && cur.solid && !(h.flags & 0x24) && KEEP.test(h.name) && h.unpSize <= KEEP_FILE && !kept.has(id(h.name));
      sink = hit || save ? [] : null;
      check(cur.arc.readFile(!sink).errCode);
      cur.i++;
      const blob = sink && new Blob(sink); sink = null;
      if (save) keep(id(h.name), blob);
      if (hit) return blob;
    }
  } catch (e) { sink = null; drop(); throw e; }
}

const queue = [];
// Đang mở dở file nén nào thì làm nốt các việc của nó, theo đúng thứ tự trong file nén.
function next() {
  let best = 0;
  queue.forEach((q, n) => {
    const b = queue[best], ok = x => cur && x.op === 'get' && x.key === cur.key && x.i >= cur.i;
    if (ok(q) && (!ok(b) || q.i < b.i)) best = n;
  });
  return queue.splice(best, 1)[0];
}
let busy = false;
async function pump() {
  if (busy) return; busy = true;
  while (queue.length) {
    const job = next(); missing = false;
    try {
      if (!mod) { mod = await UnRar({ locateFile: f => LIB + f }); mod.extractor = io; }
      if (job.op === 'list') postMessage({ id: job.id, list: list(job) }); else postMessage({ id: job.id, blob: get(job) });
    } catch (e) {
      const code = e && e.code;
      if (!code) { console.warn('UnRAR', e); mod = null; cur = null; fds.clear(); } // UnRAR sập (vd. hết bộ nhớ): nạp lại từ đầu
      postMessage({ id: job.id, code: code || 11 });
    }
    await new Promise(r => setTimeout(r)); // nhận thêm việc mới rồi mới chọn việc kế tiếp
  }
  busy = false;
}
onmessage = e => { queue.push(e.data); pump(); };
