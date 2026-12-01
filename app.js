'use strict';
/* Drive Peek — xem thư mục Google Drive được chia sẻ, kèm ảnh xem trước bên trong từng thư mục. */
(() => {
  const API = 'https://www.googleapis.com/drive/v3/files';
  const FOLDER = 'application/vnd.google-apps.folder';
  const SHORTCUT = 'application/vnd.google-apps.shortcut';
  const LIST_FIELDS = 'nextPageToken,files(id,name,mimeType,size,modifiedTime,thumbnailLink,hasThumbnail,iconLink,resourceKey,parents,shortcutDetails(targetId,targetMimeType,targetResourceKey))';
  // Ảnh xem trước trên ô thư mục: dò tối đa 3 tầng con, tối đa 30 thư mục con mỗi ô.
  const PREVIEW = { max: 12, depth: 3, calls: 30 };
  // "Xem nhanh": dò kỹ hơn để lấy hết ảnh trong thư mục.
  const FULL = { max: 500, depth: 6, calls: 400 };
  // Số thư mục gộp chung vào một lần gọi API.
  const BATCH_PARENTS = 40;
  const CACHE_TTL = 24 * 3600e3;
  const CACHE_PREFIX = 'dp_pv:';
  const collator = new Intl.Collator('vi', { numeric: true, sensitivity: 'base' });

  const ICON_FOLDER = '<svg viewBox="0 0 24 24"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>';
  const ICON_IMAGE = '<svg viewBox="0 0 24 24"><path d="M21 19V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2zM8.5 13.5l2.5 3 3.5-4.5 4.5 6H5l3.5-4.5z" fill="#d93025"/></svg>';
  const ICON_FILE = '<svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13z"/></svg>';
  const ICON_EXT = '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M14 3v2h3.6l-9.8 9.8 1.4 1.4L19 6.4V10h2V3h-7zm5 16H5V5h7V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7h-2v7z"/></svg>';

  // ---------- helpers ----------
  const $ = (s, r = document) => r.querySelector(s);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  function el(tag, attrs = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'html') e.innerHTML = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids.flat()) {
      if (k == null || k === false) continue;
      e.append(k.nodeType ? k : document.createTextNode(String(k)));
    }
    return e;
  }
  const store = {
    get(k, d = null) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
    keys() { try { return Object.keys(localStorage); } catch { return []; } },
  };
  // API key vault: the key is encrypted (AES-GCM) with a non-extractable CryptoKey kept in
  // IndexedDB; localStorage only holds ciphertext. The plain key lives in memory only.
  let memKey = '';
  const getKey = () => memKey || (window.DRIVE_API_KEY || '');
  const hasSavedKey = () => !!store.get('dp_key_enc', null);
  const vault = {
    db() {
      return new Promise((res, rej) => {
        const r = indexedDB.open('drive-peek', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    },
    async idb(mode, fn) {
      const db = await this.db();
      return new Promise((res, rej) => {
        const tx = db.transaction('kv', mode);
        const req = fn(tx.objectStore('kv'));
        tx.oncomplete = () => { db.close(); res(req && req.result); };
        tx.onerror = tx.onabort = () => { db.close(); rej(tx.error); };
      });
    },
    async cryptoKey(create) {
      let k = await this.idb('readonly', s => s.get('ck'));
      if (!k && create) {
        k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        await this.idb('readwrite', s => s.put(k, 'ck'));
      }
      return k;
    },
    b64: buf => btoa(String.fromCharCode(...new Uint8Array(buf))),
    unb64: s => Uint8Array.from(atob(s), c => c.charCodeAt(0)),
    async save(plain) {
      memKey = plain;
      try {
        const k = await this.cryptoKey(true);
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, new TextEncoder().encode(plain));
        store.set('dp_key_enc', { iv: this.b64(iv), ct: this.b64(ct) });
      } catch { store.del('dp_key_enc'); } // no IndexedDB/WebCrypto: keep in memory for this tab only
    },
    async load() {
      const legacy = store.get('dp_key', ''); // old versions stored the key in plain text
      if (legacy) { store.del('dp_key'); await this.save(legacy); return; }
      const enc = store.get('dp_key_enc', null);
      if (!enc) return;
      try {
        const k = await this.cryptoKey(false);
        const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: this.unb64(enc.iv) }, k, this.unb64(enc.ct));
        memKey = new TextDecoder().decode(pt);
      } catch { store.del('dp_key_enc'); }
    },
    async clear() {
      memKey = '';
      store.del('dp_key_enc'); store.del('dp_key');
      try { await this.idb('readwrite', s => s.delete('ck')); } catch { /* ignore */ }
    },
  };
  const getClientId = () => store.get('dp_client', '') || (window.GOOGLE_CLIENT_ID || '');
  const SPECIAL = { root: 'Drive của tôi', shared: 'Được chia sẻ với tôi' };
  const isId = x => /^[\w-]{10,}$/.test(x) || x in SPECIAL;
  const driveFolderUrl = id => id === 'root' ? 'https://drive.google.com/drive/my-drive'
    : id === 'shared' ? 'https://drive.google.com/drive/shared-with-me' : `https://drive.google.com/drive/folders/${id}`;
  const driveFileUrl = id => `https://drive.google.com/file/d/${id}/view`;
  const isVisual = f => (f.mimeType || '').startsWith('image/') || (f.hasThumbnail && (f.mimeType || '').startsWith('video/'));
  const extOf = name => { const m = /\.([a-z0-9]{1,6})$/i.exec(name || ''); return m ? m[1].toUpperCase() : 'KHÁC'; };
  const fmtSize = b => { b = +b; if (!b) return ''; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; } return `${b.toFixed(b < 10 && i ? 1 : 0)} ${u[i]}`; };

  class AppError extends Error {
    constructor(code, message, reason) { super(message || String(code)); this.code = code; this.reason = reason || ''; }
  }
  const isAbort = e => e && e.name === 'AbortError';

  function errText(e) {
    if (!e) return 'Lỗi không rõ';
    if (e.code === 'nokey') return 'Chưa có Google API key hoặc chưa đăng nhập Google. Bấm ⚙ để cài đặt.';
    if (e.code === 401 || e.code === 'expired') return 'Phiên đăng nhập Google đã hết hạn — bấm "Đăng nhập Google" lại.';
    const m = (e.message || '') + ' ' + e.reason;
    if (e.code === 404 && !signedIn()) return 'Không mở được thư mục này: thư mục đang riêng tư (chưa chia sẻ "Bất kỳ ai có đường liên kết") hoặc link sai. Nếu đây là Drive của bạn, hãy bấm "Đăng nhập Google".';
    if (/API key not valid|keyInvalid/i.test(m)) return 'API key không hợp lệ. Kiểm tra lại trong ⚙.';
    if (/referer|referrer/i.test(m)) return `API key đang chặn trang này. Thêm ${location.origin}/* vào "Website restrictions" của key.`;
    if (/accessNotConfigured|SERVICE_DISABLED|has not been used|is disabled/i.test(m)) return 'Project của API key chưa bật Google Drive API.';
    if (e.code === 404 || /notFound/i.test(m)) return 'Không tìm thấy thư mục — có thể chưa chia sẻ "Bất kỳ ai có đường liên kết", hoặc link sai.';
    if (e.code === 403) return 'Không có quyền xem thư mục này (cần chia sẻ công khai bằng link).';
    if (e instanceof TypeError) return 'Không kết nối được tới Google (mạng hoặc trình chặn quảng cáo).';
    return e.message || 'Lỗi không rõ';
  }

  // Giới hạn số request chạy cùng lúc (cho phần dò ảnh xem trước).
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
  const limit = limiter(6);

  // ---------- state ----------
  const state = {
    path: [], items: [], filter: '',
    sort: store.get('dp_sort', 'name'),
    size: store.get('dp_size', 240),
    rkeys: new Map(Object.entries(store.get('dp_rk', {}))),
    view: null,
  };
  const pvMem = new Map();      // folderId -> kết quả dò ảnh
  const listCache = new Map();  // folderId -> Promise<children>
  const metaCache = new Map();  // id -> Promise<meta>

  function addRk(id, rk, persist = false) {
    if (!id || !rk) return;
    state.rkeys.set(id, rk);
    if (persist) { const o = store.get('dp_rk', {}); o[id] = rk; store.set('dp_rk', o); }
  }

  // ---------- Đăng nhập Google (để xem Drive riêng) ----------
  const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
  const auth = { token: null, exp: 0, email: '' };
  { const t = store.get('dp_tok'); if (t && t.exp > Date.now() + 60e3) Object.assign(auth, t); }
  const signedIn = () => !!auth.token && auth.exp > Date.now() + 30e3;
  let gsiPromise = null;
  function loadGsi() {
    if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
    return gsiPromise || (gsiPromise = new Promise((res, rej) => {
      const s = el('script', { src: 'https://accounts.google.com/gsi/client', async: true });
      s.onload = res;
      s.onerror = () => { gsiPromise = null; rej(new Error('Không tải được Google Sign-In')); };
      document.head.append(s);
    }));
  }
  async function signIn() {
    const cid = getClientId();
    if (!cid) { openSettings(); flash('Cần nhập OAuth Client ID trong ⚙ trước khi đăng nhập.'); return; }
    try {
      await loadGsi();
      await new Promise((res, rej) => {
        google.accounts.oauth2.initTokenClient({
          client_id: cid, scope: SCOPE,
          callback: r => {
            if (r.error) return rej(new Error(r.error_description || r.error));
            auth.token = r.access_token;
            auth.exp = Date.now() + (Number(r.expires_in || 3600) - 60) * 1000;
            res();
          },
          error_callback: e => rej(new Error(e.type === 'popup_closed' ? 'Đã đóng cửa sổ đăng nhập' : (e.message || e.type))),
        }).requestAccessToken();
      });
      try {
        const about = await api('', { fields: 'user(emailAddress)' }, { base: 'https://www.googleapis.com/drive/v3/about' });
        auth.email = (about.user && about.user.emailAddress) || '';
      } catch { /* không quan trọng */ }
      store.set('dp_tok', { token: auth.token, exp: auth.exp, email: auth.email });
      resetData(); updateAuthUi();
      if (!location.hash.replace(/^#\/?/, '')) go(['root']); else route();
    } catch (e) { flash('Đăng nhập không thành công: ' + e.message); }
  }
  function signOut() {
    if (auth.token && window.google && google.accounts && google.accounts.oauth2) google.accounts.oauth2.revoke(auth.token, () => {});
    Object.assign(auth, { token: null, exp: 0, email: '' });
    store.del('dp_tok'); resetData(); updateAuthUi(); go([]);
  }

  // ---------- Drive API ----------
  async function api(path, params = {}, { signal, queued = false, base = API } = {}) {
    const run = async () => {
      if (signal && signal.aborted) throw new DOMException('aborted', 'AbortError');
      const key = getKey();
      const headers = {};
      const all = { ...params };
      if (signedIn()) headers.Authorization = 'Bearer ' + auth.token;
      else if (auth.token) throw new AppError('expired');
      else if (key) all.key = key;
      else throw new AppError('nokey');
      if (base === API) all.supportsAllDrives = true;
      const u = new URL(base + path);
      for (const [k, v] of Object.entries(all)) u.searchParams.set(k, v);
      if (state.rkeys.size) headers['X-Goog-Drive-Resource-Keys'] = [...state.rkeys].slice(-40).map(([i, k]) => `${i}/${k}`).join(',');
      for (let attempt = 0; ; attempt++) {
        const r = await fetch(u, { headers, signal });
        if (r.ok) return r.json();
        let body = {};
        try { body = await r.json(); } catch { /* ignore */ }
        const err = body.error || {};
        const reason = (err.errors && err.errors[0] && err.errors[0].reason) || err.status || '';
        if ((r.status === 429 || r.status >= 500 || /rateLimit/i.test(reason)) && attempt < 4) {
          await sleep(700 * 2 ** attempt + Math.random() * 500);
          continue;
        }
        if (r.status === 401 && headers.Authorization) { auth.exp = 0; updateAuthUi(); }
        throw new AppError(r.status, err.message, reason);
      }
    };
    return queued ? limit(run) : run();
  }

  function norm(f) {
    if (f.mimeType === SHORTCUT && f.shortcutDetails) {
      const s = f.shortcutDetails;
      addRk(s.targetId, s.targetResourceKey);
      return { ...f, id: s.targetId, mimeType: s.targetMimeType || '', shortcut: true, thumbnailLink: f.thumbnailLink };
    }
    addRk(f.id, f.resourceKey);
    return f;
  }

  // Gộp các yêu cầu "liệt kê thư mục" phát sinh cùng lúc thành một truy vấn
  // ('a' in parents or 'b' in parents or …) — nhanh hơn nhiều so với gọi từng thư mục.
  const batchQueue = [];
  let batchTimer = null;
  const abortErr = () => new DOMException('aborted', 'AbortError');
  function batchedList(id, signal) {
    return new Promise((res, rej) => {
      batchQueue.push({ id, res, rej, signal });
      if (!batchTimer) batchTimer = setTimeout(flushBatch, 12);
    });
  }
  function flushBatch() {
    batchTimer = null;
    const live = batchQueue.splice(0).filter(r => {
      if (r.signal && r.signal.aborted) { r.rej(abortErr()); return false; }
      return true;
    });
    for (let i = 0; i < live.length; i += BATCH_PARENTS) runBatch(live.slice(i, i + BATCH_PARENTS));
  }
  async function fetchMany(ids) {
    const by = new Map(ids.map(i => [i, []]));
    let pageToken = '';
    do {
      const params = {
        q: `(${ids.map(i => `'${i}' in parents`).join(' or ')}) and trashed = false`,
        fields: LIST_FIELDS, pageSize: 1000, includeItemsFromAllDrives: true, orderBy: 'folder,name_natural',
      };
      if (pageToken) params.pageToken = pageToken;
      const r = await api('', params, { queued: true });
      for (const raw of r.files || []) {
        const f = norm(raw);
        for (const p of raw.parents || []) if (by.has(p)) by.get(p).push(f);
      }
      pageToken = r.nextPageToken || '';
    } while (pageToken);
    return by;
  }
  async function runBatch(reqs, ids = [...new Set(reqs.map(r => r.id))]) {
    try {
      const by = await fetchMany(ids);
      reqs.forEach(r => r.res(by.get(r.id)));
    } catch (e) {
      // Truy vấn quá dài/phức tạp: chia đôi rồi thử lại.
      if (e.code === 400 && ids.length > 1) {
        const half = Math.ceil(ids.length / 2);
        const a = new Set(ids.slice(0, half));
        runBatch(reqs.filter(r => a.has(r.id)), ids.slice(0, half));
        runBatch(reqs.filter(r => !a.has(r.id)), ids.slice(half));
      } else reqs.forEach(r => r.rej(e));
    }
  }

  function listChildren(id, opts = {}) {
    if (listCache.has(id)) return listCache.get(id);
    if (opts.batch && !(id in SPECIAL)) {
      const p = batchedList(id, opts.signal);
      listCache.set(id, p);
      p.catch(() => { if (listCache.get(id) === p) listCache.delete(id); });
      return p;
    }
    const p = (async () => {
      const out = [];
      let pageToken = '';
      do {
        const params = id === 'shared'
          ? { q: 'sharedWithMe = true and trashed = false', fields: LIST_FIELDS, pageSize: 1000, includeItemsFromAllDrives: true }
          : { q: `'${id}' in parents and trashed = false`, fields: LIST_FIELDS, pageSize: 1000, includeItemsFromAllDrives: true, orderBy: 'folder,name_natural' };
        if (pageToken) params.pageToken = pageToken;
        const r = await api('', params, opts);
        out.push(...(r.files || []).map(norm));
        pageToken = r.nextPageToken || '';
      } while (pageToken);
      return out;
    })();
    listCache.set(id, p);
    p.catch(() => { if (listCache.get(id) === p) listCache.delete(id); });
    return p;
  }

  function getMeta(id) {
    if (metaCache.has(id)) return metaCache.get(id);
    const p = id in SPECIAL ? Promise.resolve({ id, name: SPECIAL[id], special: true })
      : api('/' + id, { fields: 'id,name,mimeType,resourceKey' });
    metaCache.set(id, p);
    p.catch(() => metaCache.delete(id));
    return p;
  }

  // Ưu tiên thư mục con có tên kiểu "preview/render/ảnh", để sau thư mục file in (STL, supported...).
  function prio(name) {
    if (/preview|render|image|img|pic|photo|ảnh|hình|anh\b|showcase|promo|cover|jpe?g|png|webp|gallery|art/i.test(name)) return 0;
    if (/\bstl\b|\bobj\b|lys|chitubox|support|presupport|unsupport|\bfiles?\b|parts?|\bbase\b|lychee|\bzip\b/i.test(name)) return 2;
    return 1;
  }
  const slim = (f, p) => ({ id: f.id, name: f.name, t: f.thumbnailLink || '', p, v: (f.mimeType || '').startsWith('video/') ? 1 : 0 });

  // Duyệt theo từng tầng: tìm ảnh ở thư mục hiện tại trước, rồi cả tầng thư mục con
  // cùng lúc (các yêu cầu được gộp thành vài lần gọi API).
  async function findImages(rootId, lim, opts) {
    const o = { ...opts, batch: true };
    const images = []; const exts = {};
    let folders = 0, files = 0, calls = 0, depth = 0;
    let level = [{ id: rootId, path: '' }];
    let leftover = false;
    while (level.length && images.length < lim.max && calls < lim.calls) {
      const take = level.slice(0, lim.calls - calls);
      if (take.length < level.length) leftover = true;
      calls += take.length;
      const results = await Promise.all(take.map(n => listChildren(n.id, o).catch(e => e)));
      const next = [];
      take.forEach((n, i) => {
        const kids = results[i];
        if (kids instanceof Error) {
          if (depth === 0 || isAbort(kids) || kids.code === 'nokey') throw kids;
          return;
        }
        const subs = [];
        for (const f of kids) {
          if (f.mimeType === FOLDER) { subs.push(f); if (depth === 0) folders++; continue; }
          if (depth === 0) files++;
          if (isVisual(f)) { if (images.length < lim.max) images.push(slim(f, n.path)); }
          else if (depth === 0) { const x = extOf(f.name); exts[x] = (exts[x] || 0) + 1; }
        }
        subs.sort((a, b) => prio(a.name) - prio(b.name) || collator.compare(a.name, b.name));
        for (const s of subs) next.push({ id: s.id, path: n.path ? `${n.path} / ${s.name}` : s.name, pr: prio(s.name) });
      });
      depth++;
      if (depth > lim.depth) { if (next.length) leftover = true; break; }
      // Thư mục kiểu Preview/Render được dò trước.
      next.sort((a, b) => a.pr - b.pr);
      level = next;
    }
    if (level.length && calls >= lim.calls) leftover = true;
    return { images, exts, folders, files, truncated: images.length >= lim.max || leftover };
  }

  // Kết quả khi đăng nhập và khi dùng API key được lưu riêng (quyền xem khác nhau).
  const cacheKey = id => CACHE_PREFIX + (signedIn() ? 'a:' : 'k:') + id;
  function cacheGet(id) {
    const c = store.get(cacheKey(id));
    return c && Date.now() - c.at < CACHE_TTL ? c.v : null;
  }
  function cacheSet(id, v) {
    const k = cacheKey(id);
    if (store.set(k, { at: Date.now(), v })) return;
    // Bộ nhớ đầy: xoá bớt cache cũ rồi thử lại.
    const all = store.keys().filter(k => k.startsWith(CACHE_PREFIX))
      .map(k => [k, (store.get(k) || {}).at || 0]).sort((a, b) => a[1] - b[1]);
    all.slice(0, Math.ceil(all.length / 2) + 1).forEach(([k]) => store.del(k));
    store.set(k, { at: Date.now(), v });
  }
  function resetData() { pvMem.clear(); listCache.clear(); metaCache.clear(); }
  function clearCache() {
    store.keys().filter(k => k.startsWith(CACHE_PREFIX)).forEach(k => store.del(k));
    resetData();
  }

  async function preview(id, opts) {
    if (pvMem.has(id)) return pvMem.get(id);
    const c = cacheGet(id);
    if (c) { pvMem.set(id, c); return c; }
    const r = await findImages(id, PREVIEW, opts);
    const v = { images: r.images.slice(0, 4), count: r.images.length, more: r.truncated, exts: r.exts, folders: r.folders, files: r.files };
    pvMem.set(id, v); cacheSet(id, v);
    return v;
  }

  // ---------- thumbnails ----------
  function thumbSrcs(f, size) {
    const out = [];
    if (f.t) out.push(f.t.replace(/=s\d+[^/]*$/, `=s${size}`));
    out.push(`https://lh3.googleusercontent.com/d/${f.id}=w${size}`);
    out.push(`https://drive.google.com/thumbnail?id=${f.id}&sz=w${size}`);
    return out;
  }
  function makeImg(f, size, cls) {
    const img = el('img', { alt: f.name || '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer', class: cls });
    const srcs = thumbSrcs(f, size); let i = 0;
    img.addEventListener('error', () => { if (++i < srcs.length) img.src = srcs[i]; else img.classList.add('broken'); });
    img.src = srcs[0];
    return img;
  }

  // ---------- routing ----------
  function parseLink(s) {
    s = (s || '').trim();
    if (!s) return null;
    try {
      const u = new URL(s);
      if (/\/my-drive/.test(u.pathname)) return { id: 'root', rk: null };
      if (/\/shared-with-me/.test(u.pathname)) return { id: 'shared', rk: null };
      const m =u.pathname.match(/\/folders\/([\w-]{10,})/) || u.pathname.match(/\/d\/([\w-]{10,})/);
      const id = m ? m[1] : u.searchParams.get('id');
      if (id) return { id, rk: u.searchParams.get('resourcekey') };
    } catch { /* not a URL */ }
    const m = s.match(/^[\w-]{10,}$/);
    return m ? { id: s, rk: null } : null;
  }
  const go = path => { location.hash = '#/' + path.join('/'); };

  function openLink(text) {
    const p = parseLink(text);
    if (!p) { flash('Link không đúng dạng thư mục Google Drive.'); return; }
    if (p.rk) addRk(p.id, p.rk, true);
    $('#linkInput').value = '';
    go([p.id]);
  }

  function route() {
    const ids = location.hash.replace(/^#\/?/, '').split('/').filter(isId);
    closeLightbox();
    if (!ids.length) return renderHome();
    renderFolder(ids);
  }

  // ---------- views ----------
  const main = $('#main');

  function flash(msg) {
    let t = $('#flash');
    if (!t) { t = el('div', { id: 'flash', class: 'notice error', style: 'position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:200;max-width:90vw' }); document.body.append(t); }
    t.textContent = msg; t.hidden = false;
    clearTimeout(t._h); t._h = setTimeout(() => { t.hidden = true; }, 3500);
  }

  function keyNotice() {
    return el('div', { class: 'notice' },
      el('div', { class: 'grow' }, el('b', {}, 'Cần Google API key (miễn phí) '), 'để đọc thư mục được chia sẻ. Làm một lần, key lưu trong trình duyệt.'),
      el('button', { class: 'primary-btn', onclick: openSettings }, 'Nhập key'));
  }
  function loginNotice(text) {
    return el('div', { class: 'notice' },
      el('div', { class: 'grow' }, text || [el('b', {}, 'Xem Drive của riêng bạn: '), 'đăng nhập Google (chỉ quyền đọc) để duyệt cả thư mục riêng tư, không cần dán link.']),
      el('button', { class: 'primary-btn', onclick: signIn }, 'Đăng nhập Google'));
  }
  function myDriveTiles() {
    return el('div', { class: 'tiles' },
      el('a', { href: '#/root', class: 'tile', html: ICON_FOLDER }, el('b', {}, 'Drive của tôi'), el('small', {}, auth.email || 'Thư mục của bạn')),
      el('a', { href: '#/shared', class: 'tile', html: '<svg viewBox="0 0 24 24"><path d="M16 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm-8 0a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm0 2c-2.3 0-7 1.2-7 3.5V19h14v-2.5C15 14.2 10.3 13 8 13zm8 0c-.3 0-.6 0-1 .1 1.2.8 2 2 2 3.4V19h6v-2.5c0-2.3-4.7-3.5-7-3.5z"/></svg>' }, el('b', {}, 'Được chia sẻ với tôi'), el('small', {}, 'Thư mục người khác chia sẻ')));
  }

  function renderHome() {
    abortView();
    $('#toolbar').hidden = true;
    document.title = 'Drive Peek';
    const form = el('form', { class: 'linkbox', onsubmit: e => { e.preventDefault(); openLink(form.querySelector('input').value); } },
      el('input', { placeholder: 'https://drive.google.com/drive/folders/…', spellcheck: 'false', 'aria-label': 'Link thư mục' }),
      el('button', { type: 'submit' }, 'Mở'));
    const recent = store.get('dp_recent', []);
    main.replaceChildren(el('div', { class: 'hero' },
      el('h1', {}, 'Nhìn trước bên trong thư mục Drive'),
      el('p', {}, 'Dán link thư mục được chia sẻ. Mỗi thư mục con hiện luôn ảnh bên trong — biết ngay folder figure nào là gì mà không cần mở từng cái.'),
      signedIn() ? myDriveTiles() : null,
      form,
      signedIn() ? null : loginNotice(auth.token ? [el('b', {}, 'Phiên đăng nhập đã hết hạn. '), 'Đăng nhập lại để tiếp tục xem Drive của bạn.'] : null),
      getKey() || signedIn() ? null : keyNotice(),
      recent.length ? el('div', { class: 'recent' }, el('h3', {}, 'Mở gần đây'),
        recent.map(r => el('a', { href: '#/' + r.id, html: ICON_FOLDER },
          el('span', {}, r.name || r.id), el('small', {}, new Date(r.at).toLocaleDateString('vi-VN'))))) : null,
      el('div', { class: 'features' },
        el('div', {}, el('b', {}, 'Ảnh trong từng thư mục'), 'Tự dò ảnh sâu tới 3 tầng con (ưu tiên folder Preview/Render).'),
        el('div', {}, el('b', {}, 'Bấm ảnh để xem nhanh'), 'Xem to toàn bộ ảnh trong folder, dùng phím ← → để lướt.'),
        el('div', {}, el('b', {}, 'Nhớ kết quả'), 'Ảnh xem trước được lưu 24 giờ, mở lại gần như tức thì.'))));
    setTimeout(() => form.querySelector('input').focus(), 0);
  }

  function abortView() {
    if (state.view) state.view.ctrl.abort();
    state.view = null;
    if (io) io.disconnect();
  }

  async function renderFolder(ids) {
    abortView();
    const view = { ctrl: new AbortController(), ids };
    state.view = view; state.path = ids; state.filter = '';
    const id = ids[ids.length - 1];
    $('#filterInput').value = '';
    $('#toolbar').hidden = false;
    $('#openInDrive').href = driveFolderUrl(id);
    renderCrumbs(ids, view);
    window.scrollTo(0, 0);

    if (id in SPECIAL && !signedIn()) { main.replaceChildren(loginNotice()); return; }
    if (!getKey() && !signedIn()) { main.replaceChildren(loginNotice(), keyNotice()); return; }
    const metaP = getMeta(id).catch(e => e);
    main.replaceChildren(el('div', { class: 'grid', style: 'margin-top:8px' },
      Array.from({ length: 12 }, () => el('div', { class: 'skeleton' }, el('div', { class: 'shimmer' })))));

    let items;
    for (let attempt = 0; ; attempt++) {
      try { items = await listChildren(id, { signal: view.ctrl.signal }); break; }
      catch (e) {
        if (state.view !== view) return;
        // Request cũ (từ phần dò ảnh) bị huỷ khi chuyển trang — gọi lại.
        if (isAbort(e) && attempt < 2) { listCache.delete(id); continue; }
        showFolderError(e);
        return;
      }
    }
    if (state.view !== view) return;
    // Thư mục riêng tư: danh sách con trả về rỗng chứ không báo lỗi — kiểm tra thông tin thư mục.
    if (!items.length) {
      const m = await metaP;
      if (state.view !== view) return;
      if (m instanceof Error) { showFolderError(m); return; }
    }
    state.items = items;
    renderGrid();
  }

  function showFolderError(e) {
    const authProblem = e.code === 401 || e.code === 'expired' || (e.code === 404 && !signedIn());
    main.replaceChildren(...[el('div', { class: 'state error' }, errText(e)),
      authProblem ? loginNotice() : null,
      e.code === 'nokey' || /key|referer|configured|disabled/i.test(e.message + e.reason) ? keyNotice() : null].filter(Boolean));
  }

  async function renderCrumbs(ids, view) {
    const nav = $('#crumbs');
    const parts = ids.map((cid, i) => {
      const last = i === ids.length - 1;
      const node = last ? el('span', { class: 'cur' }, '…') : el('a', { href: '#/' + ids.slice(0, i + 1).join('/') }, '…');
      getMeta(cid).then(m => {
        node.textContent = m.name; node.title = m.name;
        if (last && state.view === view) document.title = `${m.name} · Drive Peek`;
        if (i === 0 && !m.special) {
          const recent = store.get('dp_recent', []).filter(r => r.id !== cid);
          recent.unshift({ id: cid, name: m.name, at: Date.now() });
          store.set('dp_recent', recent.slice(0, 12));
        }
      }).catch(() => { node.textContent = cid.slice(0, 8) + '…'; });
      return i ? [el('span', { class: 'sep' }, '›'), node] : [node];
    });
    nav.replaceChildren(...parts.flat());
  }

  function sorted(list) {
    const s = state.sort;
    const arr = [...list];
    if (s === 'modified') arr.sort((a, b) => (b.modifiedTime || '').localeCompare(a.modifiedTime || ''));
    else arr.sort((a, b) => collator.compare(a.name, b.name) * (s === 'name-desc' ? -1 : 1));
    return arr;
  }

  let io = null;
  function renderGrid() {
    const q = state.filter.trim().toLowerCase();
    const items = q ? state.items.filter(f => f.name.toLowerCase().includes(q)) : state.items;
    const folders = sorted(items.filter(f => f.mimeType === FOLDER));
    const visuals = sorted(items.filter(f => f.mimeType !== FOLDER && isVisual(f)));
    const others = sorted(items.filter(f => f.mimeType !== FOLDER && !isVisual(f)));
    const out = [];
    if (folders.length) out.push(el('div', { class: 'section-title' }, `Thư mục (${folders.length})`), el('div', { class: 'grid' }, folders.map(folderCard)));
    if (visuals.length) out.push(el('div', { class: 'section-title' }, `Ảnh (${visuals.length})`), el('div', { class: 'grid' }, visuals.map((f, i) => imageCard(f, i, visuals))));
    if (others.length) out.push(el('div', { class: 'section-title' }, `Tệp (${others.length})`), el('div', { class: 'grid' }, others.map(fileCard)));
    if (!out.length) out.push(el('div', { class: 'state' }, q ? 'Không có mục nào khớp bộ lọc.' : 'Thư mục trống.'));
    main.replaceChildren(...out);

    if (io) io.disconnect();
    io = new IntersectionObserver(entries => {
      for (const en of entries) if (en.isIntersecting) { io.unobserve(en.target); loadPreview(en.target); }
    }, { rootMargin: '1500px 0px' });
    main.querySelectorAll('.card.folder').forEach(c => {
      if (pvMem.has(c.dataset.id)) fillCard(c, pvMem.get(c.dataset.id)); else io.observe(c);
    });
  }

  function folderCard(f) {
    const card = el('div', { class: 'card folder', 'data-id': f.id, 'data-name': f.name, tabindex: '0', role: 'link' },
      el('div', { class: 'meta', html: ICON_FOLDER },
        el('span', { class: 'name', title: f.name }, f.name),
        el('a', { class: 'ext-link', href: driveFolderUrl(f.id), target: '_blank', rel: 'noopener', title: 'Mở trên Google Drive', html: ICON_EXT, onclick: e => e.stopPropagation() })),
      el('div', { class: 'thumb' }, el('div', { class: 'shimmer' })),
      el('div', { class: 'sub' }, 'Đang dò ảnh…'));
    const open = () => go([...state.path, f.id]);
    card.addEventListener('click', e => {
      if (e.target.closest('.thumb') && card.classList.contains('has-img')) openQuickLook(f.id, f.name);
      else open();
    });
    card.addEventListener('keydown', e => { if (e.key === 'Enter') open(); if (e.key === ' ') { e.preventDefault(); openQuickLook(f.id, f.name); } });
    return card;
  }

  async function loadPreview(card) {
    const view = state.view; if (!view) return;
    try {
      const r = await preview(card.dataset.id, { signal: view.ctrl.signal, queued: true });
      if (card.isConnected) fillCard(card, r);
    } catch (e) {
      if (isAbort(e) || !card.isConnected) return;
      const thumb = card.querySelector('.thumb');
      thumb.replaceChildren(el('div', { class: 'noimg err', html: ICON_FOLDER }, errText(e)));
      card.querySelector('.sub').textContent = 'Không đọc được';
    }
  }

  function fillCard(card, r) {
    const thumb = card.querySelector('.thumb');
    const sub = card.querySelector('.sub');
    const parts = [];
    if (r.folders) parts.push(`${r.folders} thư mục`);
    if (r.files) parts.push(`${r.files} tệp`);
    if (r.images.length) {
      card.classList.add('has-img');
      const n = Math.min(r.images.length, 4);
      const extra = r.count - n;
      const mosaic = el('div', { class: `mosaic n${n}` }, r.images.slice(0, n).map((img, i) => el('div', {},
        makeImg(img, n === 1 || (n === 3 && i === 0) ? 600 : 360),
        img.v ? el('span', { class: 'badge-vid' }, '▶') : null,
        i === n - 1 && extra > 0 ? el('div', { class: 'more' }, `+${extra}${r.more ? '+' : ''}`) : null)));
      thumb.replaceChildren(mosaic, el('span', { class: 'quick' }, '🔍 Xem nhanh'));
      sub.textContent = `${r.count}${r.more ? '+' : ''} ảnh · ${parts.join(', ') || 'trống'}`;
      sub.title = 'Bấm vào ảnh để xem nhanh, bấm tên để mở thư mục';
    } else {
      const chips = Object.entries(r.exts).sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([x, c]) => el('span', { class: 'chip' }, `${x} ×${c}`));
      thumb.replaceChildren(el('div', { class: 'noimg', html: ICON_FOLDER },
        el('span', {}, r.files || r.folders ? 'Không thấy ảnh' : 'Thư mục trống'),
        chips.length ? el('div', { class: 'chips' }, chips) : null));
      sub.textContent = parts.join(', ') || 'Trống';
    }
  }

  function imageCard(f, i, list) {
    const s = slim(f, '');
    return el('div', { class: 'card image', tabindex: '0', onclick: () => openLightbox(list.map(x => slim(x, '')), i, { title: 'Ảnh trong thư mục' }) },
      el('div', { class: 'thumb' }, makeImg(s, 480), s.v ? el('span', { class: 'badge-vid' }, '▶ video') : null),
      el('div', { class: 'meta', html: ICON_IMAGE },
        el('span', { class: 'name', title: f.name }, f.name),
        el('a', { class: 'ext-link', href: driveFileUrl(f.id), target: '_blank', rel: 'noopener', title: 'Mở trên Google Drive', html: ICON_EXT, onclick: e => e.stopPropagation() })),
      el('div', { class: 'sub' }, fmtSize(f.size)));
  }

  function fileCard(f) {
    const icon = f.iconLink ? f.iconLink.replace(/\/\d+\//, '/128/') : '';
    const thumb = el('div', { class: 'thumb' });
    if (f.hasThumbnail && f.thumbnailLink) thumb.append(makeImg({ id: f.id, t: f.thumbnailLink, name: f.name }, 480));
    else thumb.append(el('div', { class: 'fileicon' }, icon ? el('img', { src: icon, alt: '', referrerpolicy: 'no-referrer' }) : el('span', { html: ICON_FILE }), el('span', { class: 'extbig' }, extOf(f.name))));
    return el('a', { class: 'card file', href: driveFileUrl(f.id), target: '_blank', rel: 'noopener', style: 'text-decoration:none;color:inherit' },
      thumb,
      el('div', { class: 'meta', html: icon ? '' : ICON_FILE }, icon ? el('img', { class: 'ico', src: f.iconLink, alt: '', referrerpolicy: 'no-referrer' }) : null,
        el('span', { class: 'name', title: f.name }, f.name)),
      el('div', { class: 'sub' }, [extOf(f.name), fmtSize(f.size)].filter(Boolean).join(' · ')));
  }

  // ---------- lightbox ----------
  const lb = { list: [], index: 0, token: 0, folder: null };
  const lbEl = $('#lightbox'), lbImg = $('#lbImg'), lbStrip = $('#lbStrip');

  function openLightbox(list, index, { title, folder = null, status = '' } = {}) {
    lb.list = list; lb.index = index; lb.token++; lb.folder = folder; lb.title = title;
    lbEl.hidden = false; document.body.style.overflow = 'hidden';
    $('#lbGo').hidden = !folder;
    setStatus(status);
    buildStrip(); show(index);
    return lb.token;
  }
  function closeLightbox() {
    if (lbEl.hidden) return;
    lbEl.hidden = true; document.body.style.overflow = ''; lb.token++;
    lbImg.removeAttribute('src');
  }
  const setStatus = t => { $('#lbStatus').textContent = t; };
  function buildStrip() {
    lbStrip.replaceChildren(...lb.list.map((f, i) => {
      const img = makeImg(f, 160);
      img.addEventListener('click', () => show(i));
      return img;
    }));
  }
  function show(i) {
    const n = lb.list.length;
    $('#lbEmpty').hidden = n > 0; lbImg.hidden = n === 0;
    $('#lbPrev').hidden = $('#lbNext').hidden = n < 2;
    if (!n) {
      $('#lbName').textContent = lb.title || ''; $('#lbPath').textContent = ''; $('#lbCount').textContent = '';
      $('#lbOpen').href = lb.folder ? driveFolderUrl(lb.folder.id) : '#';
      return;
    }
    lb.index = (i + n) % n;
    const f = lb.list[lb.index];
    $('#lbName').textContent = f.name;
    $('#lbPath').textContent = [lb.title, f.p].filter(Boolean).join(' / ');
    $('#lbCount').textContent = `${lb.index + 1} / ${n}`;
    $('#lbOpen').href = driveFileUrl(f.id);
    // Hiện ảnh nhỏ (đã có trong cache) trước, rồi thay bằng ảnh nét.
    const small = thumbSrcs(f, 360), big = thumbSrcs(f, 1800);
    const tok = lb.token + ':' + lb.index; lbImg.dataset.tok = tok;
    lbImg.classList.add('loading'); lbImg.alt = f.name;
    lbImg.onerror = null; lbImg.src = small[0];
    let bi = 0;
    const hi = new Image(); hi.referrerPolicy = 'no-referrer';
    hi.onload = () => { if (lbImg.dataset.tok === tok) { lbImg.src = hi.src; lbImg.classList.remove('loading'); } };
    hi.onerror = () => { if (++bi < big.length) hi.src = big[bi]; else if (lbImg.dataset.tok === tok) lbImg.classList.remove('loading'); };
    hi.src = big[0];
    [...lbStrip.children].forEach((c, k) => c.classList.toggle('active', k === lb.index));
    const act = lbStrip.children[lb.index];
    if (act) act.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
    // Tải trước ảnh kế tiếp.
    const nx = lb.list[(lb.index + 1) % n]; if (nx && n > 1) { const p = new Image(); p.referrerPolicy = 'no-referrer'; p.src = thumbSrcs(nx, 1800)[0]; }
  }

  async function openQuickLook(id, name) {
    const base = (pvMem.get(id) || {}).images || [];
    const token = openLightbox(base, 0, { title: name, folder: { id, name }, status: 'Đang tìm tất cả ảnh trong thư mục…' });
    try {
      const r = await findImages(id, FULL, {});
      if (lb.token !== token) return;
      const cur = lb.list[lb.index];
      lb.list = r.images;
      buildStrip();
      const keep = cur ? r.images.findIndex(x => x.id === cur.id) : 0;
      show(keep < 0 ? 0 : keep);
      if (!r.images.length) $('#lbEmpty').textContent = 'Thư mục này không có ảnh nào.';
      setStatus(r.truncated ? `Hiện ${r.images.length} ảnh đầu tiên (thư mục rất lớn — vào thư mục để xem thêm).` : '');
    } catch (e) {
      if (lb.token === token) setStatus('Lỗi: ' + errText(e));
    }
  }

  $('#lbClose').onclick = closeLightbox;
  $('#lbPrev').onclick = () => show(lb.index - 1);
  $('#lbNext').onclick = () => show(lb.index + 1);
  $('#lbGo').onclick = () => { const f = lb.folder; closeLightbox(); if (f) go([...state.path, f.id]); };
  lbEl.addEventListener('click', e => { if (e.target.classList.contains('lb-stage')) closeLightbox(); });
  document.addEventListener('keydown', e => {
    if (lbEl.hidden) return;
    if (e.key === 'Escape') closeLightbox();
    else if (e.key === 'ArrowLeft') show(lb.index - 1);
    else if (e.key === 'ArrowRight') show(lb.index + 1);
  });
  let tx = null;
  lbEl.addEventListener('touchstart', e => { tx = e.touches[0].clientX; }, { passive: true });
  lbEl.addEventListener('touchend', e => {
    if (tx == null) return; const dx = e.changedTouches[0].clientX - tx; tx = null;
    if (Math.abs(dx) > 50 && e.target.closest('.lb-stage')) show(lb.index + (dx < 0 ? 1 : -1));
  });

  // ---------- settings ----------
  const dlg = $('#settingsDlg');
  function openSettings() {
    $('#keyInput').value = ''; // never put the saved key back on screen
    $('#keyInput').type = 'password';
    $('#clientInput').value = store.get('dp_client', '') || '';
    $('#clientInput').placeholder = window.GOOGLE_CLIENT_ID ? 'Đang dùng Client ID trong config.js' : '…apps.googleusercontent.com';
    const saved = !!memKey;
    $('#keyInput').placeholder = saved ? `Đã lưu key ••••${memKey.slice(-4)} (mã hoá) — để trống để giữ nguyên` : 'AIza…';
    $('#keyStatus').hidden = !saved;
    $('#delKeyBtn').hidden = !saved;
    $('#delKeyBtn').textContent = 'Xoá key';
    const origin = location.protocol.startsWith('http') ? location.origin : 'https://<tên>.github.io';
    $('#refHint').textContent = origin + '/*';
    $('#originHint').textContent = origin;
    $('#signOutBtn').hidden = !auth.token;
    $('#signOutBtn').textContent = auth.email ? `Đăng xuất ${auth.email}` : 'Đăng xuất Google';
    dlg.showModal();
  }
  dlg.addEventListener('close', async () => {
    const v = $('#keyInput').value.trim();
    $('#keyInput').value = '';
    if (dlg.returnValue !== 'save') return;
    if (v && v !== memKey) await vault.save(v);
    const c = $('#clientInput').value.trim();
    if (c) store.set('dp_client', c); else store.del('dp_client');
    if (getClientId()) loadGsi().catch(() => {});
    resetData(); updateAuthUi(); route();
  });
  $('#delKeyBtn').onclick = async () => {
    await vault.clear();
    $('#keyInput').placeholder = 'AIza…';
    $('#keyStatus').hidden = true;
    $('#delKeyBtn').textContent = 'Đã xoá ✓';
    resetData(); updateAuthUi();
  };
  $('#toggleKeyBtn').onclick = () => {
    const i = $('#keyInput');
    i.type = i.type === 'password' ? 'text' : 'password';
  };
  $('#clearCacheBtn').onclick = () => { clearCache(); $('#clearCacheBtn').textContent = 'Đã xoá ✓'; };
  $('#signOutBtn').onclick = () => { dlg.close(); signOut(); };
  $('#settingsBtn').onclick = openSettings;
  $('#authBtn').onclick = () => { if (signedIn()) go(['root']); else signIn(); };
  function updateAuthUi() {
    $('#settingsBtn').classList.toggle('attention', !getKey() && !signedIn());
    const b = $('#authBtn');
    b.textContent = signedIn() ? 'Drive của tôi' : 'Đăng nhập Google';
    b.title = signedIn() ? (auth.email || 'Đã đăng nhập') : 'Đăng nhập để xem Drive riêng của bạn';
  }
  const updateKeyBtn = updateAuthUi;
  if (getClientId()) loadGsi().catch(() => {});

  // ---------- toolbar ----------
  $('#openForm').addEventListener('submit', e => { e.preventDefault(); openLink($('#linkInput').value); });
  $('#linkInput').addEventListener('paste', e => {
    const t = (e.clipboardData || window.clipboardData).getData('text');
    if (parseLink(t)) { e.preventDefault(); openLink(t); }
  });
  let ft;
  $('#filterInput').addEventListener('input', e => { clearTimeout(ft); ft = setTimeout(() => { state.filter = e.target.value; renderGrid(); }, 120); });
  $('#sortSelect').value = state.sort;
  $('#sortSelect').addEventListener('change', e => { state.sort = e.target.value; store.set('dp_sort', state.sort); if (state.items.length) renderGrid(); });
  const applySize = v => document.documentElement.style.setProperty('--card-min', v + 'px');
  $('#sizeRange').value = state.size; applySize(state.size);
  $('#sizeRange').addEventListener('input', e => { applySize(e.target.value); store.set('dp_size', +e.target.value); });

  window.addEventListener('hashchange', route);
  vault.load().catch(() => {}).finally(() => { updateKeyBtn(); route(); });
})();
