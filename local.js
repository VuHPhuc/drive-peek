'use strict';
/* Thư mục trên máy: đọc qua File System Access API (Chrome/Edge trên máy tính), chỉ xin quyền đọc.
   Không tải gì lên mạng. ID có dạng local-<gốc>[-<đường dẫn mã hoá>], dùng chung được với ID của Drive. */
window.LocalFS = (() => {
  const FOLDER = 'application/vnd.google-apps.folder';
  const ID_RE = /^local-([a-z0-9]{8})(?:-([\w-]+))?$/;
  // Chỉ những loại trình duyệt vẽ được mới coi là ảnh.
  const IMG = { jpg: 'jpeg', jpeg: 'jpeg', jfif: 'jpeg', png: 'png', webp: 'webp', gif: 'gif', bmp: 'bmp', avif: 'avif', svg: 'svg+xml' };
  const SKIP = /^(\.|\$RECYCLE\.BIN$|System Volume Information$|thumbs\.db$|desktop\.ini$)/i;
  const THUMB_SIDE = 640, URL_MAX = 1500;

  const supported = typeof window.showDirectoryPicker === 'function';
  let roots = [];              // [{ id, name, h }]
  const handles = new Map();   // id -> FileSystemHandle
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
  const listLimit = limiter(8), statLimit = limiter(32), drawLimit = limiter(3);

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
  const path = id => [rootOf(id).name, ...parse(id).parts].join('\\');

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
  function list(id) {
    return listLimit(async () => {
      try {
        const dir = await handle(id, 'directory');
        const { rootId, parts } = parse(id);
        const jobs = [];
        for await (const h of dir.values()) {
          if (SKIP.test(h.name)) continue;
          const cid = makeId(rootId, [...parts, h.name]);
          handles.set(cid, h);
          if (h.kind === 'directory') { jobs.push({ id: cid, name: h.name, mimeType: FOLDER }); continue; }
          const ext = (/\.([^.]+)$/.exec(h.name) || [])[1];
          const img = ext && IMG[ext.toLowerCase()];
          const f = { id: cid, name: h.name, mimeType: img ? 'image/' + img : '' };
          // File đang bị khoá thì vẫn hiện tên, chỉ thiếu dung lượng.
          jobs.push(statLimit(() => h.getFile()).then(x => ({ ...f, size: x.size, modifiedTime: new Date(x.lastModified).toISOString() }), () => f));
        }
        return await Promise.all(jobs);
      } catch (e) { throw wrap(e); }
    });
  }
  async function file(id) {
    try { return await (await handle(id, 'file')).getFile(); } catch (e) { throw wrap(e); }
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

  return { supported, is, load, roots: () => roots, pick, remove, grant, list, file, read, url, name, path };
})();
