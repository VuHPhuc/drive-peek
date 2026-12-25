'use strict';
/* Thư mục trên máy: đọc qua File System Access API (Chrome/Edge trên máy tính), chỉ xin quyền đọc.
   File .zip và .rar được coi như thư mục: chỉ đọc mục lục, bấm tới đâu giải nén tới đó (trong bộ nhớ).
   Không tải gì lên mạng. ID có dạng local-<gốc>[-<đường dẫn mã hoá>], dùng chung được với ID của Drive. */
window.LocalFS = (() => {
  const FOLDER = 'application/vnd.google-apps.folder';
  const ID_RE = /^local-([a-z0-9]{8})(?:-([\w-]+))?$/;
  // Chỉ những loại trình duyệt vẽ được mới coi là ảnh.
  const IMG = { jpg: 'jpeg', jpeg: 'jpeg', jfif: 'jpeg', png: 'png', webp: 'webp', gif: 'gif', bmp: 'bmp', avif: 'avif', svg: 'svg+xml' };
  const SKIP = /^(\.|\$RECYCLE\.BIN$|System Volume Information$|__MACOSX$|thumbs\.db$|desktop\.ini$)/i;
  // File nén mở được như thư mục. Bộ RAR nhiều phần thì chỉ phần 1 (các phần sau tự nối vào).
  const PACK = { test: n => /\.zip$/i.test(n) || (/\.rar$/i.test(n) && !/\.part0*([2-9]|[1-9]\d+)\.rar$/i.test(n)) };
  const RAR_WORKER = 'rar.js' + (/\?.*/.exec(document.currentScript.src) || [''])[0];
  const THUMB_WORKER = RAR_WORKER.replace('rar.js', 'thumb.js');
  const THUMB_SIDES = [360, 640], THUMB_KEEP = 6000, URL_MAX = 1500;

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
  const listLimit = limiter(8), unzipLimit = limiter(4), statLimit = limiter(32), drawLimit = limiter(Math.max(2, Math.min(6, (navigator.hardwareConcurrency || 4) >> 1)));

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
  const isZip = id => is(id) && PACK.test(name(id));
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
    forgetThumbs(rootId);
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

  // ---------- file nén ----------
  // Mục này nằm trong (hoặc chính là) một file nén? Trả về { id, h, parts, inner } — inner là đường dẫn bên trong.
  async function inZip(id) {
    const { rootId, parts } = parse(id);
    for (let i = 0; i < parts.length; i++) {
      if (!PACK.test(parts[i])) continue;
      const own = parts.slice(0, i + 1), zid = makeId(rootId, own);
      let h;
      try { h = await handle(zid, 'file'); }
      catch (e) { if (e.name === 'TypeMismatchError') continue; throw e; } // thư mục thường, chỉ là tên có đuôi .zip/.rar
      if (h.kind === 'file') return { id: zid, h, rootId, parts: own, inner: parts.slice(i + 1) };
    }
    return null;
  }
  const LOCKED = 'File nén này có mật khẩu, cần giải nén trước rồi xem.';
  const badZip = why => fail('loczip', why || 'File nén bị hỏng hoặc tải về chưa đủ.');
  const view = async (f, a, b) => new DataView(await f.slice(a, b).arrayBuffer());
  const u64 = (d, o) => d.getUint32(o, true) + d.getUint32(o + 4, true) * 2 ** 32;
  function zipName(bytes, utf8) {
    if (!utf8) try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('windows-1252').decode(bytes); }
    return new TextDecoder().decode(bytes);
  }
  function zipIndex(z) {
    if (zips.has(z.id)) return zips.get(z.id);
    const p = /\.rar$/i.test(z.h.name) ? readRar(z) : readIndex(z.h);
    zips.set(z.id, p);
    p.catch(() => { if (zips.get(z.id) === p) zips.delete(z.id); });
    if (zips.size > 1000) zips.delete(zips.keys().next().value);
    return p;
  }
  // Dựng cây thư mục từ các đường dẫn: Map<đường dẫn, Map<tên, mục>>; mục là thư mục thì bằng null.
  function tree() {
    const dirs = new Map([['', new Map()]]);
    const mkdir = segs => {
      const key = segs.join('/');
      if (!dirs.has(key)) { dirs.set(key, new Map()); mkdir(segs.slice(0, -1)).set(segs[segs.length - 1], null); }
      return dirs.get(key);
    };
    return {
      add(full, it) {
        const segs = full.split('/').filter(s => s && s !== '.' && s !== '..');
        if (!segs.length || segs.some(s => SKIP.test(s))) return;
        if (it) mkdir(segs.slice(0, -1)).set(segs[segs.length - 1], it); else mkdir(segs);
      },
      done() {
        const files = [...dirs.values()].flatMap(m => [...m.values()]).filter(Boolean);
        if (files.length && files.every(it => it.locked)) throw badZip(LOCKED);
        return dirs;
      },
    };
  }
  function dosTime(date, time, f) {
    const t = new Date(1980 + (date >>> 9), ((date >> 5) & 15) - 1, date & 31, time >>> 11, (time >> 5) & 63, (time & 31) * 2);
    return (date ? t : new Date(f.lastModified)).toISOString();
  }

  // ZIP: đọc mục lục (central directory) ở cuối file. Trả về { f, base, dirs: Map<đường dẫn, Map<tên, mục>> }; mục là thư mục thì bằng null.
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
    const t2 = tree();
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
      it.time = dosTime(d.getUint16(o + 14, true), d.getUint16(o + 12, true), f);
      const full = zipName(raw.subarray(o + 46, x0), flags & 0x800).replace(/\\/g, '/');
      t2.add(full, full.endsWith('/') ? null : it);
      o = next;
    }
    return { f, base, dirs: t2.done() };
  }

  // RAR: việc đọc và giải nén nằm trong worker rar.js. Hai worker; mỗi file nén luôn về cùng một worker.
  const crew = [], turn = new Map(); let calls = 0;
  function rarCall(key, msg) {
    if (!turn.has(key)) turn.set(key, turn.size % 2);
    const n = turn.get(key);
    if (!crew[n]) {
      const w = new Worker(RAR_WORKER, { type: 'module' }), wait = new Map();
      w.onmessage = ({ data }) => { const p = wait.get(data.id); wait.delete(data.id); if (data.code) p.rej(rarError(data.code)); else p.res(data); };
      w.onerror = () => {
        crew[n] = null; w.terminate();
        wait.forEach(p => p.rej(fail('loczip', 'Không tải được bộ giải nén RAR (mạng hoặc trình chặn quảng cáo). Thử tải lại trang.')));
      };
      crew[n] = { w, wait };
    }
    return new Promise((res, rej) => { const id = ++calls; crew[n].wait.set(id, { res, rej }); crew[n].w.postMessage({ ...msg, id, key }); });
  }
  function rarError(code) {
    if (code === 22 || code === 24) return badZip(LOCKED);
    if (code === 15) return badZip('Bộ RAR này thiếu phần (.part2, .part3…). Để đủ các phần trong cùng thư mục rồi tải lại trang.');
    if (code === 11) return badZip('File RAR này cần nhiều bộ nhớ hơn mức trình duyệt cho phép, cần giải nén trước rồi xem.');
    if (code === 14) return badZip('File RAR này nén theo kiểu quá mới, cần giải nén trước rồi xem.');
    return code === 18 ? fail('locread', 'Không đọc được từ ổ đĩa. File có thể vừa bị sửa hoặc ổ đĩa đã rút ra; tải lại trang để thử lại.') : badZip();
  }
  // Các phần của bộ RAR: tên.part1.rar, .part2.rar… hoặc kiểu cũ tên.rar, .r00, .r01…
  async function volumes(z) {
    const nm = z.h.name, out = [[nm, await z.h.getFile()]];
    const dir = await handle(makeId(z.rootId, z.parts.slice(0, -1)), 'directory');
    const m = /^(.*\.part)(\d+)(\.rar)$/i.exec(nm);
    const nth = n => m ? m[1] + String(+m[2] + n + 1).padStart(m[2].length, '0') + m[3]
      : nm.slice(0, -3) + (nm.endsWith('RAR') ? 'RSTUVWXYZ' : 'rstuvwxyz')[Math.floor(n / 100)] + String(n % 100).padStart(2, '0');
    for (let n = 0; n < 900; n++) {
      try { out.push([nth(n), await (await dir.getFileHandle(nth(n))).getFile()]); }
      catch (e) { if (e.name === 'NotFoundError' || e.name === 'TypeMismatchError') break; throw e; }
    }
    return out;
  }
  async function readRar(z) {
    const files = await volumes(z), f = files[0][1], key = `${z.id}|${f.size}|${f.lastModified}`, t = tree();
    const { list } = await rarCall(key, { op: 'list', files });
    list.forEach((x, i) => t.add(x.name, x.dir ? null : { i, name: x.name, size: x.size, locked: x.locked, time: dosTime(x.time >>> 16, x.time & 0xffff, f) }));
    return { rar: key, files, dirs: t.done() };
  }
  async function listZip(z) {
    const kids = (await zipIndex(z)).dirs.get(z.inner.join('/'));
    if (!kids) throw fail('locgone', 'Không còn thấy mục này trong file nén.');
    return [...kids].map(([nm, it]) => {
      const id = makeId(z.rootId, [...z.parts, ...z.inner, nm]);
      return it ? { id, name: nm, mimeType: mimeOf(nm), size: it.size, modifiedTime: it.time } : { id, name: nm, mimeType: FOLDER };
    });
  }
  const itemIn = (dirs, inner) => (dirs.get(inner.slice(0, -1).join('/')) || new Map()).get(inner[inner.length - 1]);
  async function unzip(z) {
    const { f, base, dirs, rar, files } = await zipIndex(z);
    const nm = z.inner[z.inner.length - 1], it = itemIn(dirs, z.inner);
    if (!it) throw fail('locgone', 'Không còn thấy mục này trong file nén.');
    if (it.locked) throw badZip(LOCKED);
    const made = b => new File([b], nm, { type: mimeOf(nm), lastModified: Date.parse(it.time) });
    if (rar) return made((await rarCall(rar, { op: 'get', files, name: it.name, i: it.i })).blob);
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
    return made(b);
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
          if (PACK.test(h.name)) { f.mimeType = FOLDER; f.zip = true; }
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
      return z && z.inner.length ? await (/\.rar$/i.test(z.h.name) ? unzip(z) : unzipLimit(() => unzip(z))) : await (await handle(id, 'file')).getFile();
    } catch (e) { throw wrap(e); }
  }
  async function read(id) {
    const f = await file(id);
    try { return await f.arrayBuffer(); } catch (e) { throw wrap(e); }
  }

  // Ảnh: bản thu nhỏ cho lưới (đỡ tốn RAM khi thư mục toàn ảnh render lớn), bản gốc khi phóng to.
  // Thu nhỏ trong vài worker chạy song song; kết quả cất vào IndexedDB để lần sau mở là có ngay.
  const idle = [];
  function shrink(f, side) {
    return new Promise(res => {
      const w = idle.pop() || new Worker(THUMB_WORKER);
      w.onmessage = ({ data }) => { idle.push(w); res(data); };
      w.onerror = () => { w.terminate(); res(null); };
      w.postMessage({ f, side });
    });
  }
  let thumbDb = null, puts = 0;
  function thumbs(mode, fn) {
    if (!thumbDb) thumbDb = new Promise((res, rej) => {
      const r = indexedDB.open('drive-peek-thumbs', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('t').createIndex('at', 'at');
      r.onerror = () => rej(r.error);
      r.onsuccess = () => { r.result.onclose = () => { thumbDb = null; }; res(r.result); };
    });
    return thumbDb.then(d => new Promise((res, rej) => {
      const tx = d.transaction('t', mode), q = fn(tx.objectStore('t'));
      tx.oncomplete = () => res(q && q.result);
      tx.onerror = tx.onabort = () => rej(tx.error);
    }));
  }
  function saveThumb(k, blob) {
    thumbs('readwrite', s => s.put({ at: Date.now(), blob }, k)).catch(() => {}); // không lưu được thì lần sau vẽ lại
    if (puts++ % 500) return;
    thumbs('readwrite', s => { // quá nhiều thì bỏ bớt bản cũ nhất
      s.count().onsuccess = e => {
        let over = e.target.result - THUMB_KEEP;
        if (over > 0) s.index('at').openCursor().onsuccess = c => { const x = c.target.result; if (x && over-- > 0) { x.delete(); x.continue(); } };
      };
    }).catch(() => {});
  }
  const forgetThumbs = rootId => thumbs('readwrite', s => rootId ? s.delete(IDBKeyRange.bound(rootId, rootId + '\uffff')) : s.clear()).catch(() => {});
  // Dấu nhận biết file đã đổi hay chưa: dung lượng + giờ sửa.
  async function stamp(id) {
    try {
      const z = await inZip(id);
      if (z && z.inner.length) {
        const it = itemIn((await zipIndex(z)).dirs, z.inner);
        if (!it) throw fail('locgone', 'Không còn thấy mục này trong file nén.');
        return `${it.size}|${it.time}`;
      }
      const f = await (await handle(id, 'file')).getFile();
      return `${f.size}|${f.lastModified}`;
    } catch (e) { throw wrap(e); }
  }
  async function thumb(id, side, wanted) {
    const k = `${id}|${side}|${await stamp(id)}`;
    const hit = await thumbs('readonly', s => s.get(k)).catch(() => null);
    if (hit) return hit.blob;
    return drawLimit(async () => {
      if (wanted && !wanted()) throw new DOMException('skip', 'AbortError'); // đã cuộn qua: nhường lượt cho ảnh đang nhìn thấy
      const f = await file(id), b = await shrink(f, side);
      if (b) saveThumb(k, b);
      return b || f;
    });
  }
  // size: cỡ cần hiện (px), 0 là ảnh gốc. wanted: hỏi lại trước khi vẽ, trả về false thì bỏ (lỗi AbortError).
  function url(id, size = 0, wanted) {
    const side = size && THUMB_SIDES.find(s => s >= size) || (size ? THUMB_SIDES[THUMB_SIDES.length - 1] : 0), k = side + ':' + id;
    if (urls.has(k)) return urls.get(k);
    const p = (side ? thumb(id, side, wanted) : file(id)).then(b => URL.createObjectURL(b));
    urls.set(k, p);
    p.catch(() => { if (urls.get(k) === p) urls.delete(k); });
    if (urls.size > URL_MAX) {
      const [old, op] = urls.entries().next().value;
      urls.delete(old); op.then(u => URL.revokeObjectURL(u), () => {});
    }
    return p;
  }

  return { supported, is, isZip, load, roots: () => roots, pick, remove, grant, list, file, read, url, forgetThumbs, name, path };
})();
