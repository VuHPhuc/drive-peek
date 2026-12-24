'use strict';
/* Thư mục trên máy: đọc qua File System Access API (Chrome/Edge trên máy tính), chỉ xin quyền đọc.
   File .zip được coi như thư mục: chỉ đọc mục lục ở cuối file, bấm tới đâu giải nén tới đó (trong bộ nhớ).
   Không tải gì lên mạng. ID có dạng local-<gốc>[-<đường dẫn mã hoá>], dùng chung được với ID của Drive. */
window.LocalFS = (() => {
  const FOLDER = 'application/vnd.google-apps.folder';
  const ID_RE = /^local-([a-z0-9]{8})(?:-([\w-]+))?$/;
  // Chỉ những loại trình duyệt vẽ được mới coi là ảnh.
  const IMG = { jpg: 'jpeg', jpeg: 'jpeg', jfif: 'jpeg', png: 'png', webp: 'webp', gif: 'gif', bmp: 'bmp', avif: 'avif', svg: 'svg+xml' };
  const SKIP = /^(\.|\$RECYCLE\.BIN$|System Volume Information$|__MACOSX$|thumbs\.db$|desktop\.ini$)/i;
  const ZIP = /\.zip$/i;
  const THUMB_SIDE = 640, URL_MAX = 1500;

  const supported = typeof window.showDirectoryPicker === 'function';
  let roots = [];              // [{ id, name, h }]
  const handles = new Map();   // id -> FileSystemHandle
  const zips = new Map();      // id của file zip -> Promise<mục lục>
  const urls = new Map();      // khoá -> Promise<blob URL>

  const fail = (code, message) => Object.assign(new Error(message), { code });
  function wrap(e) {
    if (e && String(e.code).startsWith('loc')) return e;
    const n = e && e.name;
    if (n === 'NotAllowedError' || n === 'SecurityError') return fail('locperm', 'Trình duyệt cần bạn cho phép đọc lại thư mục này trên máy.');
    if (n === 'NotFoundError' || n === 'TypeMismatchError') return fail('locgone', 'Không còn thấy mục này trên máy — có thể đã bị đổi tên, xoá, hoặc ổ đĩa chưa cắm.');
    return fail('locread', 'Không đọc được từ ổ đĩa: ' + ((e && e.message) || e));
  }

  function limiter(n) {
    let active = 0; const q = [];
    const next = () => {
      if (active >= n || !q.length) return;
      active++;
      const { fn, res, rej } = q.shift();
      fn().then(res, rej).finally(() => { active--; next(); });
    };
    return fn => new Promise((res, rej) => { q.push({ fn, res, rej }); next(); });
  }
  const listLimit = limiter(8), unzipLimit = limiter(4), statLimit = limiter(32), drawLimit = limiter(3);

  // ---------- ID <-> đường dẫn ----------
  const enc = s => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const dec = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));
  const is = id => ID_RE.test(id || '');
  function parse(id) {
    const m = ID_RE.exec(id || '');
    if (!m) throw fail('locgone', 'Địa chỉ thư mục không đúng.');
    let parts = [];
    try { if (m[2]) parts = dec(m[2]).split('/'); } catch { throw fail('locgone', 'Địa chỉ thư mục không đúng.'); }
    return { rootId: 'local-' + m[1], parts };
  }
  const makeId = (rootId, parts) => parts.length ? `${rootId}-${enc(parts.join('/'))}` : rootId;
  function rootOf(id) {
    const r = roots.find(x => x.id === parse(id).rootId);
    if (!r) throw fail('locgone', 'Thư mục này chưa được thêm trên trình duyệt này. Về trang chủ, chọn lại ở khung Trên máy này.');
    return r;
  }
  function name(id) {
    const { rootId, parts } = parse(id);
    return parts.length ? parts[parts.length - 1] : (roots.find(r => r.id === rootId) || { name: 'Thư mục trên máy' }).name;
  }
  const isZip = id => is(id) && ZIP.test(name(id));
  const path = id => [name(parse(id).rootId), ...parse(id).parts].join('\\');

  // ---------- danh sách thư mục đã thêm (giữ trong IndexedDB) ----------
  function db(mode, fn) {
    return new Promise((res, rej) => {
      const r = indexedDB.open('drive-peek-local', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('roots', { keyPath: 'id' });
      r.onerror = () => rej(r.error);
      r.onsuccess = () => {
        const d = r.result, tx = d.transaction('roots', mode), q = fn(tx.objectStore('roots'));
        tx.oncomplete = () => { d.close(); res(q.result); };
        tx.onerror = tx.onabort = () => { d.close(); rej(tx.error); };
      };
    });
  }
  async function load() { if (supported) roots = await db('readonly', s => s.getAll()).catch(() => []); }
  // Mở hộp chọn thư mục. Trả về null nếu người dùng bấm Huỷ.
  async function pick() {
    let h;
    try { h = await window.showDirectoryPicker({ id: 'drive-peek', mode: 'read' }); }
    catch (e) { if (e.name === 'AbortError') return null; throw wrap(e); }
    for (const r of roots) if (await r.h.isSameEntry(h).catch(() => false)) return r;
    const rnd = crypto.getRandomValues(new Uint8Array(8));
    const r = { id: 'local-' + Array.from(rnd, b => (b % 36).toString(36)).join(''), name: h.name || 'Ổ đĩa', h };
    roots.push(r);
    await db('readwrite', s => s.put(r)).catch(() => {}); // không lưu được thì vẫn dùng tới khi đóng trang
    return r;
  }
  async function remove(rootId) {
    roots = roots.filter(r => r.id !== rootId);
    for (const k of handles.keys()) if (k.startsWith(rootId)) handles.delete(k);
    for (const k of zips.keys()) if (k.startsWith(rootId)) zips.delete(k);
    await db('readwrite', s => s.delete(rootId)).catch(() => {});
  }
  // Mở lại trình duyệt thì quyền đọc có thể phải xin lại; phải gọi ngay khi người dùng vừa bấm.
  async function grant(id) {
    return (await rootOf(id).h.requestPermission({ mode: 'read' })) === 'granted';
  }

  // ---------- đọc ----------
  async function handle(id, kind) {
    const root = rootOf(id);
    if ((await root.h.queryPermission({ mode: 'read' })) !== 'granted') throw fail('locperm', 'Trình duyệt cần bạn cho phép đọc lại thư mục này trên máy.');
    if (handles.has(id)) return handles.get(id);
    const { parts } = parse(id);
    let h = root.h;
    for (let i = 0; i < parts.length; i++) {
      h = i === parts.length - 1 && kind === 'file' ? await h.getFileHandle(parts[i]) : await h.getDirectoryHandle(parts[i]);
    }
    handles.set(id, h);
    return h;
  }

  // ---------- ZIP ----------
  // Mục này nằm trong (hoặc chính là) một file zip? Trả về { id, h, parts, inner } — inner là đường dẫn bên trong zip.
  async function inZip(id) {
    const { rootId, parts } = parse(id);
    for (let i = 0; i < parts.length; i++) {
      if (!ZIP.test(parts[i])) continue;
      const own = parts.slice(0, i + 1), zid = makeId(rootId, own);
      let h;
      try { h = await handle(zid, 'file'); }
      catch (e) { if (e.name === 'TypeMismatchError') continue; throw e; } // thư mục thường, chỉ là tên có đuôi .zip
      if (h.kind === 'file') return { id: zid, h, rootId, parts: own, inner: parts.slice(i + 1) };
    }
    return null;
  }
  const LOCKED = 'File ZIP này có mật khẩu, cần giải nén trước rồi xem.';
  const badZip = why => fail('loczip', why || 'File ZIP bị hỏng hoặc tải về chưa đủ.');
  const view = async (f, a, b) => new DataView(await f.slice(a, b).arrayBuffer());
  const u64 = (d, o) => d.getUint32(o, true) + d.getUint32(o + 4, true) * 2 ** 32;
  function zipName(bytes, utf8) {
    if (!utf8) try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('windows-1252').decode(bytes); }
    return new TextDecoder().decode(bytes);
  }
  function zipIndex(z) {
    if (zips.has(z.id)) return zips.get(z.id);
    const p = readIndex(z.h);
    zips.set(z.id, p);
    p.catch(() => { if (zips.get(z.id) === p) zips.delete(z.id); });
    if (zips.size > 1000) zips.delete(zips.keys().next().value);
    return p;
  }
  // Đọc mục lục (central directory). Trả về { f, base, dirs: Map<đường dẫn, Map<tên, mục>> }; mục là thư mục thì bằng null.
  async function readIndex(h) {
    const f = await h.getFile();
    const from = Math.max(0, f.size - 65557), t = await view(f, from, f.size);
    let e = t.byteLength - 22;
    while (e >= 0 && !(t.getUint32(e, true) === 0x06054b50 && e + 22 + t.getUint16(e + 20, true) <= t.byteLength)) e--;
    if (e < 0) throw badZip();
    let size = t.getUint32(e + 12, true), off = t.getUint32(e + 16, true), end = from + e;
    const disk = t.getUint16(e + 4, true);
    if (e >= 20 && t.getUint32(e - 20, true) === 0x07064b50) { // ZIP64: file lớn hơn 4 GB hoặc rất nhiều mục
      const at = u64(t, e - 12), d = await view(f, at, at + 56);
      if (d.byteLength < 56 || d.getUint32(0, true) !== 0x06064b50) throw badZip();
      size = u64(d, 40); off = u64(d, 48); end = at;
    } else if (disk) throw badZip('ZIP này bị chia thành nhiều phần (.z01, .z02…), cần giải nén bằng WinRAR/7-Zip.');
    const base = end - size - off; // > 0 khi có dữ liệu chèn phía trước (file tự giải nén)
    if (base < 0) throw badZip();
    const d = await view(f, off + base, off + base + size), raw = new Uint8Array(d.buffer);
    const dirs = new Map([['', new Map()]]);
    const mkdir = segs => {
      const key = segs.join('/');
      if (!dirs.has(key)) { dirs.set(key, new Map()); mkdir(segs.slice(0, -1)).set(segs[segs.length - 1], null); }
      return dirs.get(key);
    };
    for (let o = 0; o + 46 <= size;) {
      if (d.getUint32(o, true) !== 0x02014b50) throw badZip();
      const flags = d.getUint16(o + 8, true), nl = d.getUint16(o + 28, true), xl = d.getUint16(o + 30, true);
      const x0 = o + 46 + nl, next = x0 + xl + d.getUint16(o + 32, true);
      if (next > size) throw badZip();
      const it = { method: d.getUint16(o + 10, true), locked: !!(flags & 1), packed: d.getUint32(o + 20, true), size: d.getUint32(o + 24, true), at: d.getUint32(o + 42, true) };
      for (let x = x0; x + 4 <= x0 + xl;) {
        const id = d.getUint16(x, true), stop = Math.min(x + 4 + d.getUint16(x + 2, true), x0 + xl);
        let q = x + 4;
        if (id === 1) for (const k of ['size', 'packed', 'at']) if (it[k] === 0xffffffff && q + 8 <= stop) { it[k] = u64(d, q); q += 8; }
        x = stop;
      }
      const tm = d.getUint16(o + 12, true), dt = d.getUint16(o + 14, true);
      const when = new Date(1980 + (dt >> 9), ((dt >> 5) & 15) - 1, dt & 31, tm >> 11, (tm >> 5) & 63, (tm & 31) * 2);
      it.time = (dt ? when : new Date(f.lastModified)).toISOString();
      const full = zipName(raw.subarray(o + 46, x0), flags & 0x800).replace(/\\/g, '/');
      const segs = full.split('/').filter(s => s && s !== '.' && s !== '..');
      o = next;
      if (!segs.length || segs.some(s => SKIP.test(s))) continue;
      if (full.endsWith('/')) mkdir(segs); else mkdir(segs.slice(0, -1)).set(segs[segs.length - 1], it);
    }
    const files = [...dirs.values()].flatMap(m => [...m.values()]).filter(Boolean);
    if (files.length && files.every(it => it.locked)) throw badZip(LOCKED);
    return { f, base, dirs };
  }
  async function listZip(z) {
    const kids = (await zipIndex(z)).dirs.get(z.inner.join('/'));
    if (!kids) throw fail('locgone', 'Không còn thấy mục này trong file ZIP.');
    return [...kids].map(([nm, it]) => {
      const id = makeId(z.rootId, [...z.parts, ...z.inner, nm]);
      return it ? { id, name: nm, mimeType: mimeOf(nm), size: it.size, modifiedTime: it.time } : { id, name: nm, mimeType: FOLDER };
    });
  }
  async function unzip(z) {
    const { f, base, dirs } = await zipIndex(z);
    const nm = z.inner[z.inner.length - 1], it = (dirs.get(z.inner.slice(0, -1).join('/')) || new Map()).get(nm);
    if (!it) throw fail('locgone', 'Không còn thấy mục này trong file ZIP.');
    if (it.locked) throw badZip(LOCKED);
    if (it.method !== 0 && it.method !== 8) throw badZip('ZIP này nén theo kiểu trình duyệt không đọc được, cần giải nén trước rồi xem.');
    const at = it.at + base, d = await view(f, at, at + 30);
    if (d.byteLength < 30 || d.getUint32(0, true) !== 0x04034b50) throw badZip();
    const start = at + 30 + d.getUint16(26, true) + d.getUint16(28, true);
    let b = f.slice(start, start + it.packed);
    if (it.method === 8) {
      try { b = await new Response(b.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob(); }
      catch (e) { throw e instanceof TypeError ? badZip() : e; }
    }
    if (b.size !== it.size) throw badZip();
    return new File([b], nm, { type: mimeOf(nm), lastModified: Date.parse(it.time) });
  }

  // ---------- liệt kê / đọc file ----------
  function mimeOf(nm) {
    const ext = (/\.([^.]+)$/.exec(nm) || [])[1], img = ext && IMG[ext.toLowerCase()];
    return img ? 'image/' + img : '';
  }
  function list(id) {
    return listLimit(async () => {
      try {
        const z = await inZip(id);
        if (z) return await listZip(z);
        const dir = await handle(id, 'directory');
        const { rootId, parts } = parse(id);
        const jobs = [];
        for await (const h of dir.values()) {
          if (SKIP.test(h.name)) continue;
          const cid = makeId(rootId, [...parts, h.name]);
          handles.set(cid, h);
          if (h.kind === 'directory') { jobs.push({ id: cid, name: h.name, mimeType: FOLDER }); continue; }
          const f = { id: cid, name: h.name, mimeType: mimeOf(h.name) };
          if (ZIP.test(h.name)) { f.mimeType = FOLDER; f.zip = true; }
          // File đang bị khoá thì vẫn hiện tên, chỉ thiếu dung lượng.
          jobs.push(statLimit(() => h.getFile()).then(x => ({ ...f, size: x.size, modifiedTime: new Date(x.lastModified).toISOString() }), () => f));
        }
        return await Promise.all(jobs);
      } catch (e) { throw wrap(e); }
    });
  }
  async function file(id) {
    try {
      const z = await inZip(id);
      return z && z.inner.length ? await unzipLimit(() => unzip(z)) : await (await handle(id, 'file')).getFile();
    } catch (e) { throw wrap(e); }
  }
  async function read(id) {
    const f = await file(id);
    try { return await f.arrayBuffer(); } catch (e) { throw wrap(e); }
  }

  // Ảnh: bản thu nhỏ cho lưới (đỡ tốn RAM khi thư mục toàn ảnh render lớn), bản gốc khi phóng to.
  async function shrink(f) {
    let bmp;
    try { bmp = await createImageBitmap(f); } catch { return f; } // vd. SVG
    const k = Math.min(1, THUMB_SIDE / Math.min(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close();
    return new Promise(res => c.toBlob(b => res(b || f), 'image/webp', 0.85));
  }
  function url(id, small) {
    const k = (small ? 's:' : 'f:') + id;
    if (urls.has(k)) return urls.get(k);
    const p = small ? drawLimit(async () => URL.createObjectURL(await shrink(await file(id)))) : file(id).then(f => URL.createObjectURL(f));
    urls.set(k, p);
    p.catch(() => urls.delete(k));
    if (urls.size > URL_MAX) {
      const [old, op] = urls.entries().next().value;
      urls.delete(old); op.then(u => URL.revokeObjectURL(u), () => {});
    }
    return p;
  }

  return { supported, is, isZip, load, roots: () => roots, pick, remove, grant, list, file, read, url, name, path };
})();
