'use strict';
/* Drive Peek — xem thư mục Google Drive được chia sẻ, kèm ảnh xem trước bên trong từng thư mục. */
(() => {
  const API = 'https://www.googleapis.com/drive/v3/files';
  const FOLDER = 'application/vnd.google-apps.folder';
  const SHORTCUT = 'application/vnd.google-apps.shortcut';
  const LIST_FIELDS = 'nextPageToken,files(id,name,mimeType,size,modifiedTime,thumbnailLink,hasThumbnail,iconLink,resourceKey,parents,shortcutDetails(targetId,targetMimeType,targetResourceKey))';
  // Ảnh xem trước trên ô thư mục: dò tối đa 3 tầng con, tối đa 30 thư mục con mỗi ô.
  const VERSION = '20270101a'; // trùng với ?v= trong index.html
  const PREVIEW = { max: 12, depth: 3, calls: 30 };
  // "Xem nhanh": dò kỹ hơn để lấy hết ảnh trong thư mục.
  const FULL = { max: 500, depth: 6, calls: 400, stl: 400 };
  // Số thư mục gộp chung vào một lần gọi API.
  const BATCH_PARENTS = 40;
  const CACHE_TTL = 24 * 3600e3;
  const CACHE_PREFIX = 'dp_pv2:';
  // STL nhỏ hơn mức này mới tự tạo ảnh thu nhỏ (phải tải cả file về để vẽ).
  const STL_THUMB_MAX = 40 * 2 ** 20;
  const TAGS = { fav: '★ Yêu thích', want: '🖨 Muốn in', done: '✓ Đã in' };
  const TAG_SHORT = { fav: '★', want: 'Muốn in', done: 'Đã in' };
  const collator = new Intl.Collator('vi', { numeric: true, sensitivity: 'base' });

  const ICON_FOLDER = '<svg viewBox="0 0 24 24"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>';
  const ICON_ZIP = '<svg viewBox="0 0 24 24"><path d="M20 6h-8l-2-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2zm-4 6h-2v2h2v2h-2v2h-2v-2h2v-2h-2v-2h2v-2h-2V8h2v2h2v2z"/></svg>';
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
  const Local = window.LocalFS; // thư mục trên máy (local.js)
  // Mục trên máy không có link Drive: trả về null, nút “Mở trên Drive” tự ẩn.
  const driveFolderUrl = id => Local.is(id) ? null : id === 'root' ? 'https://drive.google.com/drive/my-drive'
    : id === 'shared' ? 'https://drive.google.com/drive/shared-with-me' : `https://drive.google.com/drive/folders/${id}`;
  const driveFileUrl = id => Local.is(id) ? null : `https://drive.google.com/file/d/${id}/view`;
  const setHref = (a, url) => { if (url) a.href = url; else a.removeAttribute('href'); };
  const isVisual = f => (f.mimeType || '').startsWith('image/') || (f.hasThumbnail && (f.mimeType || '').startsWith('video/'));
  const extOf = name => { const m = /\.([a-z0-9]{1,6})$/i.exec(name || ''); return m ? m[1].toUpperCase() : 'KHÁC'; };
  const isStl = f => /\.stl$/i.test(f.name || '') && (f.mimeType || '') !== FOLDER;
  const fold = s => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase();
  const fmtSize = b => { b = +b; if (!b) return ''; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; } return `${b.toFixed(b < 10 && i ? 1 : 0)} ${u[i]}`; };

  class AppError extends Error {
    constructor(code, message, reason) { super(message || String(code)); this.code = code; this.reason = reason || ''; }
  }
  const isAbort = e => e && e.name === 'AbortError';

  function errText(e) {
    if (!e) return 'Lỗi không rõ';
    if (String(e.code).startsWith('loc')) return e.message;
    if (e.code === 'nokey') return 'Chưa có Google API key hoặc chưa đăng nhập Google. Bấm ⚙ để cài đặt.';
    if (e.code === 401 || e.code === 'expired') return 'Phiên đăng nhập Google vừa hết hạn — bấm vào bất kỳ đâu trên trang để tự gia hạn.';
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
  // drive.readonly: xem Drive. drive.appdata: chỉ một thư mục ẩn riêng của web này để lưu nhãn (đồng bộ giữa các máy),
  // không đọc/ghi được file nào khác.
  const SCOPE = 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.appdata';
  const auth = { token: null, exp: 0, email: '' };
  // Giữ cả token đã hết hạn để biết người dùng từng đăng nhập (sẽ tự gia hạn).
  { const t = store.get('dp_tok'); if (t && t.token) Object.assign(auth, t); }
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
  // Xin access token qua cửa sổ Google. extra.prompt = '' → nếu đã cấp quyền trước đó thì
  // cửa sổ tự đóng ngay, không phải bấm gì.
  function requestToken(extra = {}) {
    return new Promise((res, rej) => {
      google.accounts.oauth2.initTokenClient({
        client_id: getClientId(), scope: SCOPE,
        callback: r => {
          if (r.error) return rej(new Error(r.error_description || r.error));
          auth.token = r.access_token;
          auth.exp = Date.now() + (Number(r.expires_in || 3600) - 60) * 1000;
          res();
        },
        error_callback: e => rej(new Error(e.type === 'popup_closed' ? 'Đã đóng cửa sổ đăng nhập' : (e.message || e.type))),
      }).requestAccessToken(extra);
    });
  }
  let renewing = null;
  async function signIn() {
    if (renewing) return renewing;
    const cid = getClientId();
    if (!cid) { openSettings(); flash('Cần nhập OAuth Client ID trong ⚙ trước khi đăng nhập.'); return; }
    try {
      await loadGsi();
      await requestToken();
      try {
        const about = await api('', { fields: 'user(emailAddress)' }, { base: 'https://www.googleapis.com/drive/v3/about' });
        auth.email = (about.user && about.user.emailAddress) || '';
      } catch { /* không quan trọng */ }
      saveToken();
      resetData(); updateAuthUi(); syncTags();
      if (!location.hash.replace(/^#\/?/, '')) go(['root']); else route();
    } catch (e) { flash('Đăng nhập không thành công: ' + e.message); }
  }
  function saveToken() {
    store.set('dp_tok', { token: auth.token, exp: auth.exp, email: auth.email });
    scheduleRenew();
  }
  // Tự gia hạn: trình duyệt chỉ cho mở cửa sổ Google khi người dùng vừa bấm/chạm,
  // nên khi token sắp hết (còn < 5 phút) hoặc đã hết, lần bấm kế tiếp ở bất kỳ đâu
  // sẽ lặng lẽ xin token mới (cửa sổ tự đóng ngay).
  let renewTimer = null, armed = false;
  function scheduleRenew() {
    clearTimeout(renewTimer);
    if (!auth.token || !getClientId()) return;
    const wait = auth.exp - Date.now() - 5 * 60e3;
    if (wait <= 0) armRenew(); else renewTimer = setTimeout(armRenew, Math.min(wait, 2 ** 31 - 1));
  }
  function armRenew() {
    if (armed || !auth.token) return;
    armed = true;
    loadGsi().catch(() => {});
    document.addEventListener('pointerdown', onRenewGesture, true);
    document.addEventListener('keydown', onRenewGesture, true);
  }
  function disarmRenew() {
    armed = false;
    document.removeEventListener('pointerdown', onRenewGesture, true);
    document.removeEventListener('keydown', onRenewGesture, true);
  }
  function onRenewGesture(e) {
    if (e.type === 'keydown' && !['Enter', ' '].includes(e.key)) return;
    if (!window.google || !google.accounts || !google.accounts.oauth2) return; // GSI chưa tải xong: đợi lần bấm sau
    if (e.target.closest && e.target.closest('#signOutBtn, .tm-sync')) return;
    disarmRenew();
    const wasBlocked = !signedIn(), forSync = tagSync.state === 'need';
    // `renewing` chỉ gồm việc lấy token: các request Drive đang chờ nó sẽ chạy tiếp ngay khi có token. Việc làm sau
    // (vẽ lại, đồng bộ nhãn) để ngoài — nếu để trong, đồng bộ nhãn lại chờ `renewing` → kẹt, trang đứng mãi.
    const got = requestToken({ prompt: '', login_hint: auth.email || undefined }).then(() => { saveToken(); updateAuthUi(); });
    renewing = got.finally(() => { renewing = null; });
    renewing.catch(() => {});
    got.then(async () => {
      if (wasBlocked) { resetData(); route(); }
      await syncTags();
      flash(forSync && tagSync.state === 'ok' ? 'Đã bật đồng bộ nhãn giữa các máy ✓' : 'Đã tự gia hạn đăng nhập Google ✓', 'ok');
    }, () => { if (!signedIn()) armRenew(); });
  }
  function signOut() {
    if (auth.token && window.google && google.accounts && google.accounts.oauth2) google.accounts.oauth2.revoke(auth.token, () => {});
    Object.assign(auth, { token: null, exp: 0, email: '' });
    clearTimeout(renewTimer); disarmRenew();
    store.del('dp_tok'); resetData(); updateAuthUi(); go([]);
  }

  // ---------- Drive API ----------
  // Gắn quyền truy cập (token đăng nhập hoặc API key) vào một request.
  async function authed(base, path, params) {
    if (renewing) await renewing.catch(() => {});
    const key = getKey();
    const headers = {};
    const all = { ...params };
    if (signedIn()) headers.Authorization = 'Bearer ' + auth.token;
    else if (auth.token) { armRenew(); throw new AppError('expired'); }
    else if (key) all.key = key;
    else throw new AppError('nokey');
    if (base === API) all.supportsAllDrives = true;
    const u = new URL(base + path);
    for (const [k, v] of Object.entries(all)) u.searchParams.set(k, v);
    if (state.rkeys.size) headers['X-Goog-Drive-Resource-Keys'] = [...state.rkeys].slice(-40).map(([i, k]) => `${i}/${k}`).join(',');
    return { u, headers };
  }
  async function errorFrom(r) {
    let body = {};
    try { body = await r.json(); } catch { /* ignore */ }
    const err = body.error || {};
    const reason = (err.errors && err.errors[0] && err.errors[0].reason) || err.status || '';
    return new AppError(r.status, err.message, reason);
  }
  // Tải nội dung file (dùng cho STL), báo tiến độ. File lớn được chia thành nhiều
  // đoạn tải song song (Range), nhanh hơn hẳn một luồng; máy chủ không hỗ trợ thì tải thường.
  const MB = 2 ** 20;
  async function download(f, opts = {}) {
    if (Local.is(f.id)) return Local.read(f.id);
    const size = +f.size || 0;
    if (size > 6 * MB) {
      try { return await downloadParts(f, size, opts); }
      catch (e) { if (isAbort(e) || !(e.code === 'norange' || e instanceof TypeError)) throw e; }
    }
    return downloadOne(f, opts);
  }
  async function downloadParts(f, size, { signal, onProgress } = {}) {
    const { u, headers } = await authed(API, '/' + f.id, { alt: 'media' });
    const n = Math.min(6, Math.ceil(size / (4 * MB)));
    const chunk = Math.ceil(size / n);
    const out = new Uint8Array(size);
    const got = new Array(n).fill(0);
    const ctrl = new AbortController();
    const stop = () => ctrl.abort();
    if (signal) { if (signal.aborted) throw abortErr(); signal.addEventListener('abort', stop, { once: true }); }
    try {
      await Promise.all(Array.from({ length: n }, async (_, i) => {
        const start = i * chunk, end = Math.min(size, start + chunk) - 1;
        const r = await fetch(u, { headers: { ...headers, Range: `bytes=${start}-${end}` }, signal: ctrl.signal });
        if (r.status !== 206) {
          if (r.ok) throw new AppError('norange');
          const e = await errorFrom(r);
          if (r.status === 401 && headers.Authorization) { auth.exp = 0; updateAuthUi(); armRenew(); }
          throw e;
        }
        const reader = r.body.getReader(); let off = start;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (off + value.length > end + 1) throw new AppError('norange');
          out.set(value, off); off += value.length; got[i] += value.length;
          if (onProgress) onProgress(got.reduce((a, b) => a + b, 0), size);
        }
        if (off !== end + 1) throw new AppError('norange');
      }));
    } catch (e) { ctrl.abort(); if (signal && signal.aborted) throw abortErr(); throw e; }
    finally { if (signal) signal.removeEventListener('abort', stop); }
    return out.buffer;
  }
  async function downloadOne(f, { signal, onProgress } = {}) {
    const { u, headers } = await authed(API, '/' + f.id, { alt: 'media' });
    const r = await fetch(u, { headers, signal });
    if (!r.ok) {
      const e = await errorFrom(r);
      if (r.status === 401 && headers.Authorization) { auth.exp = 0; updateAuthUi(); armRenew(); }
      throw e;
    }
    const total = +r.headers.get('content-length') || +f.size || 0;
    if (!r.body || !onProgress) return r.arrayBuffer();
    const reader = r.body.getReader(); const chunks = []; let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length; onProgress(got, total);
    }
    const out = new Uint8Array(got); let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out.buffer;
  }

  async function api(path, params = {}, { signal, queued = false, base = API } = {}) {
    const run = async () => {
      if (signal && signal.aborted) throw new DOMException('aborted', 'AbortError');
      const { u, headers } = await authed(base, path, params);
      for (let attempt = 0; ; attempt++) {
        const r = await fetch(u, { headers, signal });
        if (r.ok) return r.json();
        const e = await errorFrom(r);
        if ((r.status === 429 || r.status >= 500 || /rateLimit/i.test(e.reason)) && attempt < 4) {
          await sleep(700 * 2 ** attempt + Math.random() * 500);
          continue;
        }
        if (r.status === 401 && headers.Authorization) { auth.exp = 0; updateAuthUi(); armRenew(); }
        throw e;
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
    if (Local.is(id)) {
      const p = Local.list(id);
      listCache.set(id, p);
      p.catch(() => { if (listCache.get(id) === p) listCache.delete(id); });
      return p;
    }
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
    if (Local.is(id)) return Promise.resolve({ id, name: Local.name(id), special: true });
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
  const slimStl = (f, p) => ({ id: f.id, name: f.name, size: +f.size || 0, m: f.modifiedTime || '', p });
  // Chọn file STL làm ảnh đại diện cho thư mục: ưu tiên bản ghép sẵn, rồi đầu, rồi thân.
  function pickStl(stls) {
    const ok = stls.filter(s => s.size > 0 && s.size <= STL_THUMB_MAX);
    const score = s => /full|merged?|complete|whole|assembl|combined|preview|all.?in.?one|together/i.test(s.name) ? 0
      : /head|face|bust/i.test(s.name) ? 1
      : /body|torso|chest/i.test(s.name) ? 2
      : /base|stand|support|peg|pin|magnet|test|key|plate/i.test(s.name) ? 9 : 5;
    ok.sort((a, b) => score(a) - score(b) || b.size - a.size);
    return ok[0] || null;
  }

  // Duyệt theo từng tầng: tìm ảnh ở thư mục hiện tại trước, rồi cả tầng thư mục con
  // cùng lúc (các yêu cầu được gộp thành vài lần gọi API).
  async function findImages(rootId, lim, opts) {
    const o = { ...opts, batch: true };
    const images = []; const exts = {}; const stls = [];
    const stats = { stl: 0, bytes: 0, lys: 0, ctb: 0, arc: 0 };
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
          if (f.zip) {
            // File nén trên máy: dò như thư mục con; đã có thư mục giải nén cùng tên bên cạnh thì bỏ qua, khỏi hiện hai lần.
            const base = fold(f.name.replace(/(\.part\d+)?\.\w+$/i, '')).trim();
            if (!kids.some(k => k.mimeType === FOLDER && !k.zip && fold(k.name).trim() === base)) subs.push(f);
            stats.arc++; stats.bytes += +f.size || 0;
            if (depth === 0) { files++; const x = extOf(f.name); exts[x] = (exts[x] || 0) + 1; }
            continue;
          }
          if (f.mimeType === FOLDER) { subs.push(f); if (depth === 0) folders++; continue; }
          if (depth === 0) files++;
          if (!n.packed) stats.bytes += +f.size || 0; // dung lượng trên ổ đĩa: bên trong file nén đã tính theo file nén
          if (isStl(f)) { stats.stl++; if (stls.length < (lim.stl || 60)) stls.push(slimStl(f, n.path)); }
          else if (/\.(lys|lychee)$/i.test(f.name)) stats.lys++;
          else if (/\.(ctb|chitubox|cbddlp)$/i.test(f.name)) stats.ctb++;
          else if (/\.(zip|rar|7z)$/i.test(f.name)) stats.arc++;
          if (isVisual(f)) { if (images.length < lim.max) images.push(slim(f, n.path)); }
          else if (depth === 0) { const x = extOf(f.name); exts[x] = (exts[x] || 0) + 1; }
        }
        subs.sort((a, b) => prio(a.name) - prio(b.name) || collator.compare(a.name, b.name));
        for (const s of subs) next.push({ id: s.id, path: n.path ? `${n.path} / ${s.name}` : s.name, pr: prio(s.name), packed: n.packed || !!s.zip });
      });
      depth++;
      if (depth > lim.depth) { if (next.length) leftover = true; break; }
      // Thư mục kiểu Preview/Render được dò trước.
      next.sort((a, b) => a.pr - b.pr || a.packed - b.packed);
      level = next;
    }
    if (level.length && calls >= lim.calls) leftover = true;
    return { images, exts, folders, files, stls, stats, truncated: images.length >= lim.max || leftover };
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
  function resetData() { pvMem.clear(); listCache.clear(); metaCache.clear(); imgReady.clear(); }
  function clearCache() {
    store.keys().filter(k => k.startsWith('dp_pv')).forEach(k => store.del(k));
    thumbMem.clear(); memBufs.clear(); memBytes = 0; store.del('dp_stlidx'); Local.forgetThumbs();
    vault.idb('readwrite', s => {
      const r = s.getAllKeys();
      r.onsuccess = () => r.result.filter(k => /^(th\d*|stl):/.test(String(k))).forEach(k => s.delete(k));
      return r;
    }).catch(() => {});
    resetData();
  }
  // Bản cũ lưu cache dạng khác: dọn đi.
  store.keys().filter(k => k.startsWith('dp_pv:')).forEach(k => store.del(k));

  async function preview(id, opts) {
    if (pvMem.has(id)) return pvMem.get(id);
    const local = Local.is(id); // đọc từ ổ đĩa đã nhanh, không cần nhớ 24 giờ (tải lại trang là thấy file mới)
    const c = local ? null : cacheGet(id);
    if (c) { pvMem.set(id, c); return c; }
    const r = await findImages(id, PREVIEW, opts);
    const v = {
      images: r.images.slice(0, 4), count: r.images.length, more: r.truncated, exts: r.exts,
      folders: r.folders, files: r.files, stats: r.stats, stl: pickStl(r.stls),
    };
    pvMem.set(id, v); if (!local) cacheSet(id, v);
    return v;
  }

  // ---------- ảnh thu nhỏ STL (vẽ bằng three.js, lưu trong IndexedDB) ----------
  const thumbMem = new Map();
  const thumbLimit = limiter(2);
  // Thư mục trên máy dùng th3: bản cũ có thể đã lưu ảnh đen (STL để trống pháp tuyến), vẽ lại từ ổ đĩa thì nhanh.
  const thumbKey = f => `${Local.is(f.id) ? 'th3' : 'th2'}:${f.id}:${f.m || f.modifiedTime || ''}`;
  const idbGet = k => vault.idb('readonly', s => s.get(k)).catch(() => null);
  const idbPut = (k, v) => vault.idb('readwrite', s => s.put(v, k)).catch(() => {});
  function stlThumb(f, wanted) {
    const k = thumbKey(f);
    if (thumbMem.has(k)) return thumbMem.get(k);
    const p = (async () => {
      const hit = await idbGet(k);
      if (hit) return hit;
      if (!(+f.size > 0) || +f.size > STL_THUMB_MAX) throw new AppError('toobig');
      return thumbLimit(async () => {
        let buf = memBufs.get(stlKey(f));
        for (;;) {
          if (buf) break;
          if (thumbGate) await thumbGate; // khung 3D đang mở: nhường đường mạng
          if (wanted && !wanted()) throw new DOMException('skip', 'AbortError');
          const ctrl = thumbCtrl;
          try { buf = await download(f, { signal: ctrl.signal }); }
          catch (e) { if (isAbort(e) && ctrl.signal.aborted) continue; throw e; }
        }
        const url = await STL.thumb(buf);
        idbPut(k, url);
        return url;
      });
    })();
    thumbMem.set(k, p);
    p.catch(e => { if (isAbort(e) || e.code !== 'toobig') thumbMem.delete(k); });
    return p;
  }

  // Khi đang xem 3D thì tạm dừng việc tải STL để vẽ ảnh thu nhỏ (tải dở thì huỷ, xem xong tải lại).
  let thumbGate = null, thumbOpen = null, thumbCtrl = new AbortController();
  function pauseThumbs() { if (thumbGate) return; thumbGate = new Promise(r => { thumbOpen = r; }); thumbCtrl.abort(); }
  function resumeThumbs() { if (!thumbGate) return; thumbCtrl = new AbortController(); const open = thumbOpen; thumbGate = null; open(); }

  // ---------- bộ nhớ đệm STL ----------
  // RAM: giữ các file vừa xem (tối đa ~400 MB) để chuyển qua lại tức thì.
  // Ổ đĩa (IndexedDB của trình duyệt): giữ tới ~1.5 GB, mở lại hôm sau vẫn nhanh.
  const stlKey = f => `stl:${f.id}:${f.m || f.modifiedTime || ''}`;
  const memBufs = new Map(); let memBytes = 0;
  const MEM_MAX = 400 * MB, DISK_MAX = 1536 * MB, DISK_FILE_MAX = 200 * MB;
  const inflight = new Map();
  function memPut(k, buf) {
    if (memBufs.has(k)) return;
    memBufs.set(k, buf); memBytes += buf.byteLength;
    for (const [ok, b] of memBufs) { if (memBytes <= MEM_MAX || ok === k) break; memBufs.delete(ok); memBytes -= b.byteLength; }
  }
  const diskIdx = () => store.get('dp_stlidx', {});
  async function diskPut(k, buf) {
    if (buf.byteLength > DISK_FILE_MAX) return;
    try { await vault.idb('readwrite', s => s.put(buf, k)); } catch { return; }
    const idx = diskIdx(); idx[k] = [buf.byteLength, Date.now()];
    let total = Object.values(idx).reduce((a, [b]) => a + b, 0);
    const old = Object.entries(idx).sort((a, b) => a[1][1] - b[1][1]);
    while (total > DISK_MAX && old.length) {
      const [ok, [b]] = old.shift(); if (ok === k) continue;
      delete idx[ok]; total -= b;
      vault.idb('readwrite', s => s.delete(ok)).catch(() => {});
    }
    store.set('dp_stlidx', idx);
  }
  function diskTouch(k) { const idx = diskIdx(); if (idx[k]) { idx[k][1] = Date.now(); store.set('dp_stlidx', idx); } }
  // Lấy STL: RAM → ổ đĩa → tải về. Nhiều nơi cùng xin một file thì dùng chung một lượt tải.
  function getStl(f, { signal, onProgress } = {}) {
    const k = stlKey(f);
    const m = memBufs.get(k);
    if (m) { memBufs.delete(k); memBufs.set(k, m); return Promise.resolve(m); }
    let job = inflight.get(k);
    if (!job) {
      job = { ctrl: new AbortController(), waiters: 0, listeners: new Set(), got: 0, total: +f.size || 0 };
      const j = job;
      j.p = (async () => {
        if (diskIdx()[k]) {
          const hit = await idbGet(k);
          if (hit && hit.byteLength) { diskTouch(k); return hit; }
        }
        const buf = await download(f, { signal: j.ctrl.signal, onProgress: (g, t) => { j.got = g; j.total = t; j.listeners.forEach(fn => fn(g, t)); } });
        if (!Local.is(f.id)) diskPut(k, buf); // file trên máy thì không chép thêm một bản vào bộ nhớ trình duyệt
        return buf;
      })();
      j.p.then(buf => memPut(k, buf), () => {}).finally(() => { if (inflight.get(k) === j) inflight.delete(k); });
      inflight.set(k, j);
    }
    const j = job;
    j.waiters++;
    if (onProgress) { j.listeners.add(onProgress); if (j.got) onProgress(j.got, j.total); }
    return new Promise((res, rej) => {
      let settled = false;
      const done = () => { settled = true; j.listeners.delete(onProgress); if (signal) signal.removeEventListener('abort', onAbort); j.waiters--; };
      const onAbort = () => {
        if (settled) return; done();
        if (j.waiters <= 0) { j.ctrl.abort(); if (inflight.get(k) === j) inflight.delete(k); }
        rej(abortErr());
      };
      if (signal) { if (signal.aborted) return onAbort(); signal.addEventListener('abort', onAbort, { once: true }); }
      j.p.then(b => { if (!settled) { done(); res(b); } }, e => { if (!settled) { done(); rej(e); } });
    });
  }

  // ---------- thumbnails ----------
  function thumbSrcs(f, size) {
    const out = [];
    if (f.t) out.push(f.t.replace(/=s\d+[^/]*$/, `=s${size}`));
    out.push(`https://lh3.googleusercontent.com/d/${f.id}=w${size}`);
    out.push(`https://drive.google.com/thumbnail?id=${f.id}&sz=w${size}`);
    return out;
  }
  // Ảnh trong lưới: chỉ tải khi sắp hiện ra màn hình. Trong lúc chờ (đọc ổ đĩa, thử link dự phòng) thẻ <img> giữ một
  // điểm ảnh trong suốt trên nền lấp lánh, vì thẻ chưa có src hoặc src lỗi sẽ bị trình duyệt vẽ thành ảnh vỡ.
  const BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const NO_PIC = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="-20 -20 64 64"><path fill="#888" d="M21 19V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2zM8.5 13.5l2.5 3 3.5-4.5 4.5 6H5l3.5-4.5z"/></svg>');
  const imgJobs = new WeakMap(); // <img> -> { f, size, key, near, busy }
  const imgReady = new Map();    // ảnh đã tải được -> địa chỉ, để vẽ lại lưới thì hiện ngay
  const imgIo = new IntersectionObserver(entries => {
    for (const en of entries) {
      const j = imgJobs.get(en.target);
      j.near = en.isIntersecting;
      if (j.near) loadImg(en.target, j);
    }
  }, { rootMargin: '600px' });
  const tryImg = src => new Promise((res, rej) => {
    const p = new Image(); p.referrerPolicy = 'no-referrer';
    p.onload = () => res(src); p.onerror = () => rej(new AppError('noimg')); p.src = src;
  });
  async function findImg(j) {
    if (Local.is(j.f.id)) return tryImg(await Local.url(j.f.id, j.size, () => j.near));
    let err;
    for (const s of thumbSrcs(j.f, j.size)) try { return await tryImg(s); } catch (e) { err = e; }
    throw err;
  }
  async function loadImg(img, j) {
    if (j.busy) return;
    j.busy = true;
    try {
      const src = await findImg(j);
      imgReady.set(j.key, src);
      img.src = src; img.classList.replace('wait', 'fade');
    } catch (e) {
      // Cuộn qua trước khi tới lượt: đợi lần hiện ra kế tiếp.
      if (isAbort(e)) { j.busy = false; if (j.near) loadImg(img, j); return; }
      img.src = NO_PIC; img.classList.replace('wait', 'broken');
    }
    imgIo.unobserve(img);
  }
  function makeImg(f, size) {
    const j = { f, size, key: size + ':' + f.id, near: false, busy: false };
    const img = el('img', { alt: f.name || '', decoding: 'async', referrerpolicy: 'no-referrer' });
    const wait = () => { imgReady.delete(j.key); img.src = BLANK; img.classList.add('wait'); imgJobs.set(img, j); imgIo.observe(img); };
    const src = imgReady.get(j.key);
    if (!src) { wait(); return img; }
    img.addEventListener('error', wait, { once: true }); // địa chỉ cũ đã hết hạn
    img.src = src;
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

  // Ô trên cùng: dán link thì mở thư mục, gõ chữ thường thì tìm theo tên.
  function openLink(text) {
    text = (text || '').trim();
    if (/^[a-z]:[\\/]/i.test(text)) { flash('Trình duyệt không mở thẳng đường dẫn được — về trang chủ, bấm “Chọn thư mục” ở khung Trên máy này.'); return; }
    const p = parseLink(text);
    // Chỉ coi là link/ID khi là URL hoặc chuỗi ID dài kiểu Drive (≥ 25 ký tự).
    if (!p || !(/^https?:/i.test(text) || /^[\w-]{25,}$/.test(text))) {
      if (text.length < 2) { flash('Dán link thư mục Google Drive, hoặc gõ ít nhất 2 ký tự để tìm.'); return; }
      $('#linkInput').value = '';
      const at = localScope();
      location.hash = (at ? `#/findin/${at}/` : '#/find/') + encodeURIComponent(text);
      return;
    }
    if (p.rk) addRk(p.id, p.rk, true);
    $('#linkInput').value = '';
    go([p.id]);
  }

  // Đang đứng trong thư mục trên máy (hoặc trang tìm trong đó) thì ô tìm kiếm chỉ tìm ở đó.
  function localScope() {
    const p = location.hash.replace(/^#\/?/, '').split('/');
    const id = p[0] === 'findin' ? p[1] : p[p.length - 1];
    return Local.is(id) ? id : null;
  }
  function route() {
    const h = location.hash.replace(/^#\/?/, '');
    closeLightbox(); closeStl(); closeTagMenu();
    if (h.startsWith('find/')) return renderSearch(decodeURIComponent(h.slice(5)));
    if (h.startsWith('findin/')) { const [, at, q] = h.split('/'); if (Local.is(at) && q) return renderSearch(decodeURIComponent(q), at); }
    if (h === 'dups') return renderDups();
    if (h === 'tagged' || h.startsWith('tagged/')) return renderTagged(h.slice(7));
    const ids = h.split('/').filter(isId);
    if (!ids.length) return renderHome();
    renderFolder(ids);
  }

  // ---------- views ----------
  const main = $('#main');

  function flash(msg, kind = 'error') {
    let t = $('#flash');
    if (!t) { t = el('div', { id: 'flash', style: 'position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:300;max-width:90vw' }); document.body.append(t); }
    t.className = 'notice ' + (kind === 'ok' ? 'ok' : 'error');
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
  const ICON_CUBE = '<svg viewBox="0 0 24 24"><path d="M12 2 3 7v10l9 5 9-5V7l-9-5zm0 2.3 6.5 3.6L12 11.5 5.5 7.9 12 4.3zM5 9.6l6 3.3v6.6l-6-3.3V9.6zm8 9.9v-6.6l6-3.3v6.6l-6 3.3z"/></svg>';
  const ICON_PEOPLE = '<svg viewBox="0 0 24 24"><path d="M16 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm-8 0a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm0 2c-2.3 0-7 1.2-7 3.5V19h14v-2.5C15 14.2 10.3 13 8 13zm8 0c-.3 0-.6 0-1 .1 1.2.8 2 2 2 3.4V19h6v-2.5c0-2.3-4.7-3.5-7-3.5z"/></svg>';
  const ICON_PLUS = '<svg viewBox="0 0 24 24"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>';
  const ICON_TAG ='<svg viewBox="0 0 24 24"><path d="M12 17.3l6.2 3.7-1.6-7 5.4-4.7-7.1-.6L12 2 9.1 8.7 2 9.3l5.4 4.7-1.6 7z"/></svg>';
  const ICON_DISK = '<svg viewBox="0 0 24 24"><path d="M6 3h12l3 10v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6L6 3zm1.5 2-2.1 7h13.2l-2.1-7h-9zM17 15.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z"/></svg>';
  // Trang chủ: mỗi khung là một việc, dòng chữ nhỏ nói khung đó dùng để làm gì.
  const panel = (title, hint, ...rows) => el('section', { class: 'panel' }, el('h2', {}, title), el('p', {}, hint), rows.flat());
  const ICON_DUP = '<svg viewBox="0 0 24 24"><path d="M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2zm0 16H8V7h11v14z"/></svg>';
  const row = (icon, text, note, attrs) => el(attrs.href ? 'a' : 'button', { class: 'row', type: attrs.href ? null : 'button', html: icon, ...attrs },
    el('span', { title: text }, text), note === '' ? null : el('small', {}, note));
  function drivePanel() {
    if (signedIn()) return panel('Google Drive', auth.email || 'Đã đăng nhập',
      row(ICON_FOLDER, 'Drive của tôi', '', { href: '#/root' }),
      row(ICON_PEOPLE, 'Được chia sẻ với tôi', '', { href: '#/shared' }));
    return panel('Google Drive', auth.token ? 'Phiên đăng nhập đã hết hạn, đăng nhập lại để xem tiếp.' : 'Đăng nhập để xem Drive của bạn (chỉ quyền đọc), hoặc dán link thư mục chia sẻ vào ô trên cùng.',
      row(ICON_PEOPLE, 'Đăng nhập Google', '', { class: 'row main', onclick: signIn }),
      getKey() ? null : row(ICON_FILE, 'Nhập API key', 'xem link không cần đăng nhập', { onclick: openSettings }));
  }
  function localPanel() {
    const rows = Local.roots().map(r => el('div', { class: 'rowwrap' }, row(ICON_DISK, r.name, '', { href: '#/' + r.id }),
      el('button', { type: 'button', class: 'row-x', title: 'Bỏ khỏi danh sách (không xoá file trên máy)', 'aria-label': `Bỏ ${r.name} khỏi danh sách`,
        onclick: async () => { await Local.remove(r.id); store.set('dp_recent_local', store.get('dp_recent_local', []).filter(x => !x.id.startsWith(r.id))); resetData(); renderHome(); } }, '✕')));
    return panel('Trên máy này', Local.supported ? 'Xem ảnh và STL ngay trong ổ đĩa, kể cả trong file ZIP, RAR, không cần đưa lên Drive.' : 'Cần mở trang bằng Chrome hoặc Edge trên máy tính.',
      rows, row(ICON_PLUS, rows.length ? 'Thêm thư mục khác' : 'Chọn thư mục', '', { class: 'row main', onclick: addLocal }),
      rows.length ? row(ICON_DUP, 'Dò file trùng với Drive', 'để dọn Drive', { href: '#/dups' }) : null);
  }
  function tagPanel() {
    const all = Object.values(tagsAll());
    return panel('Nhãn', all.length ? 'Các thư mục bạn đã đánh dấu.' : 'Bấm ngôi sao trên ô thư mục để đánh dấu, rồi xem lại ở đây.',
      Object.entries(TAGS).map(([k, label]) => row('', label, all.filter(v => v.t.includes(k)).length, { href: '#/tagged/' + k })));
  }
  async function addLocal() {
    if (!Local.supported) { flash('Trình duyệt này không cho trang web đọc thư mục trên máy. Mở trang bằng Chrome hoặc Edge trên máy tính.'); return; }
    try { const r = await Local.pick(); if (r) go([r.id]); } catch (e) { flash(errText(e)); }
  }
  function grantNotice(id) {
    return el('div', { class: 'notice' },
      el('div', { class: 'grow' }, el('b', {}, 'Cho phép đọc thư mục trên máy. '), 'Trình duyệt hỏi lại sau khi đóng trang; chọn “Cho phép mỗi lần truy cập” để khỏi bị hỏi nữa.'),
      el('button', { class: 'primary-btn', onclick: async () => {
        try { if (await Local.grant(id)) { resetData(); route(); } } catch (e) { flash(errText(e)); }
      } }, 'Cho phép đọc'));
  }

  function renderHome() {
    abortView();
    state.view = { ctrl: new AbortController(), ids: [] }; state.path = []; state.items = [];
    $('#tagFilter').value = ''; $('#linkInput').value = '';
    $('#toolbar').hidden = true;
    document.title = 'Drive Peek';
    const recent = store.get('dp_recent', []);
    const canRead = signedIn() || (getKey() && !auth.token);
    const out = [el('div', { class: 'panels' }, drivePanel(), localPanel(), tagPanel())];
    // Có quyền xem thì hiện thành ô có ảnh; thư mục Drive khi chưa đăng nhập thì chỉ hiện tên.
    const cards = [...(canRead ? recent : []), ...store.get('dp_recent_local', [])].sort((a, b) => b.at - a.at);
    if (cards.length || recent.length) out.push(el('div', { class: 'section-title' }, 'Mở gần đây'));
    if (cards.length) out.push(el('div', { class: 'grid' }, cards.map(r => folderCard({ id: r.id, name: r.name || r.id, mimeType: FOLDER, path: r.path }))));
    if (recent.length && !canRead) out.push(el('div', { class: 'recent' }, recent.map(r => el('a', { href: '#/' + r.id, html: ICON_FOLDER },
          el('span', {}, r.name || r.id), el('small', {}, new Date(r.at).toLocaleDateString('vi-VN'))))));
    main.replaceChildren(...out);
    watchCards();
  }

  function abortView() {
    if (state.view) state.view.ctrl.abort();
    state.view = null;
    if (io) io.disconnect();
  }

  async function renderFolder(ids) {
    abortView();
    const view = { ctrl: new AbortController(), ids }, prev = state.path;
    state.view = view; state.path = ids; state.filter = '';
    const id = ids[ids.length - 1];
    $('#filterInput').value = ''; $('#tagFilter').value = '';
    $('#toolbar').hidden = false;
    setHref($('#openInDrive'), driveFolderUrl(id));
    renderCrumbs(ids, view);
    window.scrollTo(0, 0);

    const local = Local.is(id);
    if (id in SPECIAL && !signedIn()) { main.replaceChildren(loginNotice()); return; }
    if (!local && !getKey() && !signedIn()) { main.replaceChildren(loginNotice(), keyNotice()); return; }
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
        showFolderError(e, id);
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
    if (local) noteLocal(ids, prev);
  }
  // Mở gần đây cho thư mục trên máy: nhớ thư mục con sâu nhất đã vào (thư mục gốc thì có sẵn ở khung Trên máy này).
  // Lùi ra thư mục cha không tính là mở mới.
  function noteLocal(ids, prev) {
    const id = ids[ids.length - 1];
    if (Local.roots().some(r => r.id === id) || (prev.length > ids.length && ids.every((x, i) => x === prev[i]))) return;
    const rest = store.get('dp_recent_local', []).filter(r => !ids.includes(r.id));
    store.set('dp_recent_local', [{ id, name: Local.name(id), path: ids, at: Date.now() }, ...rest].slice(0, 8));
  }

  function showFolderError(e, id) {
    if (e.code === 'locperm') { main.replaceChildren(grantNotice(id)); return; }
    const authProblem = e.code === 401 || e.code === 'expired' || (e.code === 404 && !signedIn());
    main.replaceChildren(...[el('div', { class: 'state error' }, errText(e)),
      authProblem ? loginNotice() : null,
      e.code === 'nokey' || /key|referer|configured|disabled/i.test(e.message + e.reason) ? keyNotice() : null].filter(Boolean));
  }

  // Khung chung cho các trang không phải thư mục (tìm kiếm, đã gắn nhãn).
  function startFlatView(title, driveHref) {
    abortView();
    const view = { ctrl: new AbortController(), ids: [] };
    state.view = view; state.path = []; state.filter = '';
    $('#filterInput').value = ''; $('#tagFilter').value = '';
    $('#toolbar').hidden = false;
    setHref($('#openInDrive'), driveHref);
    $('#crumbs').replaceChildren(el('a', { href: '#/' }, 'Trang chủ'), el('span', { class: 'sep' }, '›'), el('span', { class: 'cur', title }, title));
    document.title = `${title} · Drive Peek`;
    window.scrollTo(0, 0);
    return view;
  }
  const skeletons = () => el('div', { class: 'grid', style: 'margin-top:8px' },
    Array.from({ length: 12 }, () => el('div', { class: 'skeleton' }, el('div', { class: 'shimmer' }))));

  async function renderSearch(q, localId = null) {
    const view = startFlatView(`Tìm “${q}”`, localId ? null : 'https://drive.google.com/drive/search?q=' + encodeURIComponent(q));
    $('#linkInput').value = q;
    const scopeRoot = localId ? { id: localId, name: Local.name(localId) } : (store.get('dp_recent', [])[0]) || null;
    const inDrive = !localId && !!auth.token;
    if (!localId && !inDrive && !(getKey() && scopeRoot)) {
      main.replaceChildren(el('div', { class: 'state' }, 'Đăng nhập Google để tìm trong toàn bộ Drive, hoặc mở một thư mục chia sẻ trước rồi tìm trong đó.'), loginNotice());
      return;
    }
    const note = el('div', { class: 'section-title' }, inDrive ? 'Đang tìm trong toàn bộ Drive…' : `Đang tìm trong “${scopeRoot.name}” và các thư mục con…`);
    main.replaceChildren(note, skeletons());
    try {
      const items = inDrive ? await searchDrive(q, view.ctrl.signal) : await crawlSearch(scopeRoot.id, q, view.ctrl.signal);
      if (state.view !== view) return;
      state.items = items.list;
      renderGrid();
      main.prepend(el('div', { class: 'section-title' },
        `${items.list.length}${items.more ? '+' : ''} kết quả ` + (inDrive ? 'trong toàn bộ Drive' : `trong “${scopeRoot.name}”`)));
    } catch (e) {
      if (state.view !== view || isAbort(e)) return;
      showFolderError(e, localId);
    }
  }
  async function searchDrive(q, signal) {
    const esc = q.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const out = []; let pageToken = '', pages = 0;
    do {
      const params = { q: `name contains '${esc}' and trashed = false`, fields: LIST_FIELDS, pageSize: 200, includeItemsFromAllDrives: true };
      if (pageToken) params.pageToken = pageToken;
      const r = await api('', params, { signal });
      out.push(...(r.files || []).map(norm));
      pageToken = r.nextPageToken || '';
    } while (pageToken && ++pages < 3);
    return { list: out, more: !!pageToken };
  }
  // Không đăng nhập (chỉ có API key): tự duyệt cây thư mục chia sẻ gần nhất để tìm.
  async function crawlSearch(rootId, q, signal) {
    const needle = fold(q); const out = []; const seen = new Set();
    const max = Local.is(rootId) ? { depth: 30, calls: 5000 } : { depth: 8, calls: 500 }; // đọc ổ đĩa rẻ hơn gọi API
    let level = [rootId], calls = 0;
    for (let depth = 0; level.length && depth < max.depth && calls < max.calls && out.length < 500; depth++) {
      if (signal.aborted) throw abortErr();
      const take = level.slice(0, max.calls - calls); calls += take.length;
      const res = await Promise.all(take.map(id => listChildren(id, { signal, batch: depth > 0 }).catch(e => (isAbort(e) || depth === 0 ? Promise.reject(e) : []))));
      level = [];
      res.flat().forEach(f => {
        if (seen.has(f.id)) return; seen.add(f.id);
        if (fold(f.name).includes(needle)) out.push(f);
        if (f.mimeType === FOLDER) level.push(f.id);
      });
    }
    return { list: out, more: level.length > 0 };
  }

  function renderTagged(tag = '') {
    startFlatView('Đã gắn nhãn', 'https://drive.google.com/drive/my-drive');
    state.items = Object.entries(tagsAll()).map(([id, v]) => ({ id, name: v.n || id, mimeType: FOLDER, modifiedTime: new Date(v.at || 0).toISOString() }));
    if (tag in TAGS) $('#tagFilter').value = tag;
    renderGrid();
  }

  // ---------- dò file trùng giữa Drive và máy ----------
  let dupLast = null; // kết quả lần dò gần nhất, giữ tới khi đóng trang
  function renderDups() {
    abortView();
    state.view = { ctrl: new AbortController(), ids: [] }; state.path = []; state.items = [];
    $('#toolbar').hidden = true;
    document.title = 'Dò file trùng · Drive Peek';
    window.scrollTo(0, 0);
    const roots = Local.roots(), body = el('div', {});
    main.replaceChildren(el('div', { class: 'dups' },
      el('a', { href: '#/' }, '‹ Trang chủ'), el('h1', {}, 'Dò file trùng giữa Drive và máy'),
      el('p', {}, 'Tìm file trong Drive của bạn đã có bản giống hệt từng byte trong: ', el('b', {}, roots.map(r => r.name).join(', ') || '(chưa chọn thư mục nào)'), '. Trang chỉ đọc và liệt kê, không xoá gì; bạn tự xoá trên Drive.'),
      el('div', { class: 'notice error' }, el('div', { class: 'grow' }, el('b', {}, 'Đừng dò với thư mục đồng bộ của Google Drive '), '(ổ G:, “My Drive”…). File ở đó chính là file trên Drive: xoá trên Drive là mất luôn ở máy.')),
      body));
    if (!roots.length) { body.append(el('button', { class: 'primary-btn', onclick: addLocal }, 'Chọn thư mục trên máy')); return; }
    if (!signedIn()) { body.append(loginNotice('Cần đăng nhập Google để đọc danh sách file trong Drive của bạn.')); return; }
    if (dupLast) showDups(body, dupLast);
    else body.append(el('button', { class: 'primary-btn', onclick: () => runDups(body) }, 'Bắt đầu dò'));
  }
  async function runDups(body) {
    const view = state.view, line = el('div', { class: 'grow' }, 'Đang xin quyền đọc thư mục trên máy…'), bar = el('progress', { max: 1 });
    const stop = new AbortController(), quit = () => stop.abort();
    view.ctrl.signal.addEventListener('abort', quit, { once: true });
    const btn = el('button', { class: 'ghost-btn', onclick: quit }, 'Dừng');
    body.replaceChildren(el('div', { class: 'notice' }, line, btn), bar);
    const num = n => n.toLocaleString('vi-VN');
    try {
      const roots = [], denied = [];
      for (const r of Local.roots()) (await Local.grant(r.id).catch(() => false) ? roots : denied).push(r);
      if (!roots.length) throw new AppError('locperm', 'Chưa được phép đọc thư mục nào trên máy. Bấm dò lại rồi chọn cho phép.');
      const drive = []; let pageToken = '';
      do {
        line.textContent = `Đang đọc danh sách Drive… ${num(drive.length)} mục`;
        const params = { q: "'me' in owners and trashed = false", fields: 'nextPageToken,files(id,name,mimeType,size,md5Checksum,parents)', pageSize: 1000 };
        if (pageToken) params.pageToken = pageToken;
        const r = await api('', params, { signal: stop.signal });
        drive.push(...(r.files || [])); pageToken = r.nextPageToken || '';
      } while (pageToken);
      const known = (await idbGet('dupmd5')) || {};
      const r = await Dups.compare({ drive, roots, known, signal: stop.signal, worker: 'md5.js?v=' + VERSION, progress: p => {
        if (p.step === 'walk') { line.textContent = `Đang đọc danh sách file trên máy… ${num(p.count)} file`; return; }
        bar.value = p.total ? p.read / p.total : 1;
        line.textContent = `Đang đối chiếu nội dung: ${fmtSize(p.read) || '0 B'} / ${fmtSize(p.total) || '0 B'} · đã thấy ${num(p.found)} file trùng`;
      } });
      idbPut('dupmd5', known); // lần dò sau khỏi đọc lại file chưa đổi
      if (state.view !== view) return;
      // Thư mục "đủ hết" thì hỏi lại Drive: bên trong có thể còn file của người khác hoặc lối tắt.
      line.textContent = 'Đang kiểm tra lại các thư mục…'; btn.hidden = true;
      const blocked = new Set(), ids = new Set(drive.filter(f => f.mimeType === FOLDER).map(f => f.id));
      const check = [...new Set(Dups.group(drive, r.match).folders.flatMap(d => d.ids))];
      await Promise.all(check.map(async id => {
        const kids = await batchedList(id, view.ctrl.signal).catch(() => null);
        if (!kids || kids.some(f => f.shortcut || !(f.mimeType === FOLDER ? ids : r.match).has(f.id))) blocked.add(id);
      }));
      if (state.view !== view) return;
      dupLast = { ...Dups.group(drive, r.match, blocked), ...{ stopped: r.stopped, failed: r.failed, skipped: r.skipped, denied: denied.map(x => x.name), nDrive: drive.filter(f => f.mimeType !== FOLDER).length, nDisk: r.count } };
      showDups(body, dupLast);
    } catch (e) {
      if (state.view !== view) return;
      body.replaceChildren(isAbort(e) ? el('div', { class: 'state' }, 'Đã dừng.') : el('div', { class: 'state error' }, errText(e)),
        el('button', { class: 'primary-btn', onclick: () => runDups(body) }, 'Dò lại'));
    }
  }
  function showDups(body, d) {
    const num = n => n.toLocaleString('vi-VN');
    const line = (icon, name, bytes, where, url, extra) => el('a', { class: 'dup', href: url, target: '_blank', rel: 'noopener', html: icon },
      el('span', {}, el('b', {}, name), el('small', {}, where), extra ? el('small', {}, extra) : null), el('small', {}, fmtSize(bytes) || '0 B'));
    // Danh sách dài thì hiện dần.
    const section = (title, hint, list, draw) => {
      if (!list.length) return null;
      const box = el('div', {}), more = el('button', { class: 'ghost-btn', type: 'button' }); let n = 0;
      const next = () => { box.append(...list.slice(n, n + 200).map(draw)); n += 200; more.hidden = n >= list.length; more.textContent = `Hiện thêm (còn ${num(list.length - n)})`; };
      more.onclick = next; next();
      return [el('div', { class: 'section-title' }, `${title} (${num(list.length)})`), el('p', {}, hint), box, more];
    };
    const notes = [d.stopped ? 'Bạn đã dừng giữa chừng: danh sách chỉ gồm phần đã đối chiếu xong.' : '',
      d.denied.length ? `Bỏ qua vì chưa được phép đọc: ${d.denied.join(', ')}. Bấm “Dò lại” rồi chọn cho phép.` : '',
      d.skipped.length ? `Bỏ qua thư mục đồng bộ của Google Drive: ${d.skipped.join(', ')}.` : '',
      d.failed ? `${num(d.failed)} file hoặc thư mục trên máy không đọc được.` : ''].filter(Boolean);
    body.replaceChildren(...[
      el('div', { class: 'notice ok' }, el('div', { class: 'grow' }, el('b', {}, d.n ? `${num(d.n)} file trên Drive đã có trên máy, chiếm ${fmtSize(d.bytes) || '0 B'}.` : 'Không thấy file nào trùng.'),
        ` Đã so ${num(d.nDrive)} file Drive với ${num(d.nDisk)} file trên máy.` + (d.n ? ' Xoá xong nhớ dọn Thùng rác của Drive thì mới có thêm chỗ.' : '')),
      el('button', { class: 'ghost-btn', onclick: () => runDups(body) }, 'Dò lại')),
      ...notes.map(t => el('p', {}, t)),
      ...(section('Cả thư mục đã có trên máy', 'Mọi file bên trong đều đã có trên máy, xoá được cả thư mục. Bấm để mở trên Drive.', d.folders,
        f => line(ICON_FOLDER, f.name, f.bytes, f.where, driveFolderUrl(f.id), `${num(f.n)} file`)) || []),
      ...(section('File lẻ đã có trên máy', 'Bấm để mở file trên Drive.', d.files,
        f => line(ICON_FILE, f.name, f.bytes, f.where, driveFileUrl(f.id), 'Trên máy: ' + Local.path(f.at))) || [])].filter(Boolean));
  }

  // ---------- nhãn ----------
  // Lưu trong trình duyệt và (khi đăng nhập Google) đồng bộ qua thư mục ẩn appDataFolder của tài khoản, nên máy nhà
  // và máy công ty dùng chung. Chỉ lưu id + tên thư mục + nhãn, không lưu ảnh. Bỏ hết nhãn thì giữ lại mục rỗng có
  // thời điểm, để máy khác biết là đã bỏ (không bị gộp lại).
  const tagsRaw = () => store.get('dp_tags', {});
  const tagsAll = () => { const o = {}; for (const [id, v] of Object.entries(tagsRaw())) if (v && v.t && v.t.length) o[id] = v; return o; };
  const tagsOf = id => (tagsAll()[id] || {}).t || [];
  function toggleTag(id, name, tag) {
    const all = tagsRaw();
    const cur = new Set((all[id] || {}).t || []);
    if (cur.has(tag)) cur.delete(tag); else cur.add(tag);
    all[id] = { n: name, t: Object.keys(TAGS).filter(t => cur.has(t)), at: Date.now() };
    store.set('dp_tags', all);
    clearTimeout(tagSync.timer); tagSync.timer = setTimeout(() => syncTags(), 1200);
  }
  const SYNC_NAME = 'drive-peek-tags.json';
  const tagSync = { id: null, timer: null, busy: null, again: false, last: 0, state: '' }; // state: '' | 'ok' | 'need' | 'err'
  async function gfetch(url, opts = {}) {
    if (renewing) await renewing.catch(() => {});
    const r = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + auth.token } });
    if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
    return r;
  }
  const sameTags = (a, b) => {
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every(k => b[k] && (b[k].at || 0) === (a[k].at || 0) && String(b[k].t) === String(a[k].t));
  };
  function mergeTags(a, b) {
    const o = { ...a };
    for (const [id, v] of Object.entries(b || {})) if (v && (!o[id] || (v.at || 0) > (o[id].at || 0))) o[id] = v;
    return o;
  }
  function syncTags() {
    if (!signedIn()) return Promise.resolve();
    if (tagSync.busy) { tagSync.again = true; return tagSync.busy; }
    const D = 'https://www.googleapis.com/drive/v3/files', U = 'https://www.googleapis.com/upload/drive/v3/files';
    tagSync.busy = (async () => {
      try {
        // Tìm file (nếu hai máy lỡ tạo hai file cùng lúc thì gộp cả hai, giữ file đầu).
        const ls = await (await gfetch(`${D}?spaces=appDataFolder&fields=files(id)&orderBy=createdTime&q=${encodeURIComponent(`name='${SYNC_NAME}' and trashed=false`)}`)).json();
        const ids = (ls.files || []).map(f => f.id);
        tagSync.id = ids[0] || null;
        let remote = {};
        for (const id of ids) {
          const j = await (await gfetch(`${D}/${id}?alt=media`)).json().catch(() => ({}));
          remote = mergeTags(remote, j.tags);
        }
        // Nhãn của thư mục trên máy chỉ có nghĩa ở máy này: giữ lại, không gửi lên Google.
        const local = {}, own = {};
        for (const [id, v] of Object.entries(tagsRaw())) (Local.is(id) ? own : local)[id] = v;
        const merged = mergeTags(local, remote);
        if (!sameTags(merged, local)) { store.set('dp_tags', { ...merged, ...own }); tagsChanged(); }
        if (!tagSync.id || !sameTags(merged, remote) || ids.length > 1) {
          const body = JSON.stringify({ v: 1, tags: merged });
          if (tagSync.id) await gfetch(`${U}/${tagSync.id}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body });
          else {
            const fd = new FormData();
            fd.append('metadata', new Blob([JSON.stringify({ name: SYNC_NAME, parents: ['appDataFolder'], mimeType: 'application/json' })], { type: 'application/json' }));
            fd.append('file', new Blob([body], { type: 'application/json' }));
            tagSync.id = (await (await gfetch(`${U}?uploadType=multipart&fields=id`, { method: 'POST', body: fd })).json()).id;
          }
          for (const id of ids.slice(1)) await gfetch(`${D}/${id}`, { method: 'DELETE' }).catch(() => {});
        }
        tagSync.state = 'ok'; tagSync.last = Date.now();
      } catch (e) {
        // 403: token cũ chưa có quyền drive.appdata. Trình duyệt chỉ cho mở cửa sổ Google ngay sau khi người dùng
        // bấm, nên lần bấm kế tiếp ở bất kỳ đâu sẽ tự xin thêm quyền (Google hỏi một lần, bấm Cho phép là xong).
        tagSync.state = e.status === 403 || e.status === 401 ? 'need' : 'err';
        if (tagSync.state === 'need' && !renewing && !tagSync.asked) { tagSync.asked = true; armRenew(); } // chỉ hỏi tự động một lần mỗi lần mở trang
      }
    })().finally(() => { tagSync.busy = null; if (tagSync.again) { tagSync.again = false; syncTags(); } });
    return tagSync.busy;
  }
  // Nhãn vừa đổi từ máy khác: vẽ lại.
  function tagsChanged() {
    document.querySelectorAll('.card.folder[data-id]').forEach(c => { if (c.querySelector('.tagrow')) paintTags(c); });
    const h = location.hash.replace(/^#\/?/, '');
    if (h === '' || h.startsWith('tagged')) route();
    else if ($('#tagFilter').value && state.items.length) renderGrid();
  }
  async function enableTagSync() {
    try {
      await loadGsi();
      await requestToken({ prompt: '', login_hint: auth.email || undefined });
      saveToken(); updateAuthUi();
      await syncTags();
      flash(tagSync.state === 'ok' ? 'Đã bật đồng bộ nhãn giữa các máy ✓' : 'Chưa đồng bộ được nhãn — thử lại sau.', tagSync.state === 'ok' ? 'ok' : 'error');
    } catch (e) { flash('Chưa bật được đồng bộ: ' + e.message); }
  }
  function syncNote(id) {
    if (Local.is(id)) return el('div', { class: 'tm-note' }, 'Nhãn của thư mục trên máy chỉ lưu ở trình duyệt này.');
    if (!signedIn()) return el('div', { class: 'tm-note' }, 'Nhãn chỉ lưu trên máy này. Đăng nhập Google để dùng chung giữa các máy.');
    if (tagSync.state === 'need') return el('button', { type: 'button', class: 'tm-sync', onclick: e => { e.stopPropagation(); closeTagMenu(); enableTagSync(); } }, '☁ Bật đồng bộ nhãn giữa các máy');
    return el('div', { class: 'tm-note' }, tagSync.state === 'ok' ? '☁ Đã đồng bộ với tài khoản Google' : '☁ Đồng bộ với tài khoản Google');
  }
  function paintTags(card) {
    const t = tagsOf(card.dataset.id);
    const row = card.querySelector('.tagrow');
    row.replaceChildren(...t.map(x => el('span', { class: 'tag t-' + x }, TAG_SHORT[x])));
    const btn = card.querySelector('.tag-btn');
    btn.classList.toggle('on', t.length > 0);
  }
  let tagMenu = null;
  function closeTagMenu() { if (tagMenu) { tagMenu.remove(); tagMenu = null; } }
  function openTagMenu(btn, card) {
    const same = tagMenu && tagMenu._card === card;
    closeTagMenu();
    if (same) return;
    const id = card.dataset.id, name = card.dataset.name;
    const m = el('div', { class: 'tagmenu', role: 'menu' }, Object.entries(TAGS).map(([k, label]) => {
      const on = tagsOf(id).includes(k);
      return el('button', { type: 'button', class: on ? 'on' : '', role: 'menuitemcheckbox', 'aria-checked': String(on), onclick: e => {
        e.stopPropagation();
        toggleTag(id, name, k);
        const now = tagsOf(id).includes(k);
        e.currentTarget.classList.toggle('on', now); e.currentTarget.setAttribute('aria-checked', String(now));
        document.querySelectorAll(`.card.folder[data-id="${CSS.escape(id)}"]`).forEach(paintTags);
        if ($('#tagFilter').value) renderGrid();
      } }, el('span', { class: 'chk' }), label);
    }), syncNote(id));
    m._card = card;
    document.body.append(m);
    const r = btn.getBoundingClientRect();
    m.style.top = Math.min(r.bottom + 4, innerHeight - m.offsetHeight - 8) + 'px';
    m.style.left = Math.max(8, Math.min(r.right - m.offsetWidth, innerWidth - m.offsetWidth - 8)) + 'px';
    tagMenu = m;
  }
  document.addEventListener('click', e => { if (tagMenu && !tagMenu.contains(e.target) && !e.target.closest('.tag-btn')) closeTagMenu(); });
  window.addEventListener('scroll', closeTagMenu, { passive: true });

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
    const q = fold(state.filter.trim());
    const tf = $('#tagFilter').value;
    let items = q ? state.items.filter(f => fold(f.name).includes(q)) : state.items;
    if (tf) {
      const all = tagsAll();
      items = items.filter(f => f.mimeType === FOLDER && (tf === 'none' ? !all[f.id] : ((all[f.id] || {}).t || []).includes(tf)));
    }
    const folders = sorted(items.filter(f => f.mimeType === FOLDER));
    const visuals = sorted(items.filter(f => f.mimeType !== FOLDER && isVisual(f)));
    const models = sorted(items.filter(f => isStl(f) && !isVisual(f)));
    const others = sorted(items.filter(f => f.mimeType !== FOLDER && !isVisual(f) && !isStl(f)));
    const out = [];
    if (folders.length) out.push(el('div', { class: 'section-title' }, `${folders.some(f => f.zip) ? 'Thư mục và file nén' : 'Thư mục'} (${folders.length})`), el('div', { class: 'grid' }, folders.map(folderCard)));
    if (visuals.length) out.push(el('div', { class: 'section-title' }, `Ảnh (${visuals.length})`), el('div', { class: 'grid' }, visuals.map((f, i) => imageCard(f, i, visuals))));
    if (models.length) {
      const list = models.map(f => slimStl(f, ''));
      // Trong một thư mục có thư mục con (vd. TORSO/), ghép và lướt phải gồm cả STL bên trong chúng.
      const here = state.path.length ? state.path[state.path.length - 1] : null;
      const deep = !!(here && folders.length);
      const title = () => ($('#crumbs .cur') || {}).textContent || 'STL trong thư mục';
      const open = i => deep ? openStlFolder(here, title(), { start: list, startIndex: i }) : openStl(list, i, { title: 'STL trong thư mục' });
      const assemble = () => deep ? openStlFolder(here, title(), { assemble: true }) : openStl(list, 0, { title: 'STL trong thư mục', assemble: true });
      out.push(el('div', { class: 'section-title' }, `Mô hình 3D – STL (${models.length})`,
        models.length > 1 || deep ? el('button', { class: 'link-btn', onclick: assemble }, deep ? 'Ghép tất cả xem 3D (gồm cả thư mục con)' : 'Ghép tất cả xem 3D') : null),
      el('div', { class: 'grid' }, models.map((f, i) => stlCard(f, i, list, open))));
    }
    if (others.length) out.push(el('div', { class: 'section-title' }, `Tệp (${others.length})`), el('div', { class: 'grid' }, others.map(fileCard)));
    if (!out.length) out.push(el('div', { class: 'state' }, q || tf ? 'Không có mục nào khớp bộ lọc.' : (state.path.length ? 'Thư mục trống.' : 'Không có kết quả.')));
    main.replaceChildren(...out);
    watchCards();
  }
  // Ô nào sắp hiện ra màn hình mới dò ảnh / vẽ STL.
  function watchCards() {
    if (io) io.disconnect();
    io = new IntersectionObserver(entries => {
      for (const en of entries) if (en.isIntersecting) {
        io.unobserve(en.target);
        if (en.target.classList.contains('folder')) loadPreview(en.target); else loadStlCardThumb(en.target);
      }
    }, { rootMargin: '1500px 0px' });
    main.querySelectorAll('.card.folder').forEach(c => {
      if (pvMem.has(c.dataset.id)) fillCard(c, pvMem.get(c.dataset.id)); else io.observe(c);
    });
    main.querySelectorAll('.card.stl').forEach(c => io.observe(c));
  }

  function folderCard(f) {
    const zip = Local.isZip(f.id);
    const card = el('div', { class: 'card folder', 'data-id': f.id, 'data-name': f.name, tabindex: '0', role: 'link' },
      el('div', { class: 'meta', html: zip ? ICON_ZIP : ICON_FOLDER },
        el('span', { class: 'name', title: zip ? Local.path(f.id) : f.name }, f.name),
        el('button', { type: 'button', class: 'tag-btn', title: 'Gắn nhãn: Yêu thích / Muốn in / Đã in', 'aria-label': 'Gắn nhãn', html: ICON_TAG,
          onclick: e => { e.stopPropagation(); openTagMenu(e.currentTarget, card); } }),
        el('a', { class: 'ext-link', href: driveFolderUrl(f.id), target: '_blank', rel: 'noopener', title: 'Mở trên Google Drive', html: ICON_EXT, onclick: e => e.stopPropagation() })),
      el('div', { class: 'thumb' }, el('div', { class: 'shimmer' }), el('div', { class: 'tagrow' })),
      el('div', { class: 'sub' }, 'Đang dò ảnh…'));
    paintTags(card);
    const open = async () => {
      // Chrome quên quyền đọc sau khi đóng trang: xin lại ngay trong lần bấm này.
      if (card.classList.contains('locked') && await Local.grant(f.id).catch(() => false)) resetData();
      go(f.path || [...state.path, f.id]);
    };
    const quick = () => card.classList.contains('has-stl') && !card.classList.contains('has-img') ? openStlFolder(f.id, f.name) : openQuickLook(f.id, f.name);
    card.addEventListener('click', e => {
      if (e.target.closest('.thumb') && (card.classList.contains('has-img') || card.classList.contains('has-stl'))) quick();
      else open();
    });
    card.addEventListener('keydown', e => { if (e.target !== card) return; if (e.key === 'Enter') open(); if (e.key === ' ') { e.preventDefault(); quick(); } });
    return card;
  }

  async function loadPreview(card) {
    const view = state.view; if (!view) return;
    try {
      const r = await preview(card.dataset.id, { signal: view.ctrl.signal, queued: true });
      if (card.isConnected) fillCard(card, r);
    } catch (e) {
      if (isAbort(e) || !card.isConnected) return;
      const thumb = card.querySelector('.thumb'), locked = e.code === 'locperm';
      card.classList.toggle('locked', locked);
      thumb.replaceChildren(el('div', { class: locked ? 'noimg' : 'noimg err', html: ICON_FOLDER }, locked ? 'Bấm để cho phép đọc lại' : errText(e)), el('div', { class: 'tagrow' }));
      paintTags(card);
      card.querySelector('.sub').textContent = locked ? 'Thư mục trên máy' : 'Không đọc được';
    }
  }

  function fillCard(card, r) {
    const thumb = card.querySelector('.thumb');
    const sub = card.querySelector('.sub');
    const st = r.stats || {};
    const plus = r.more ? '+' : '';
    // Dòng tóm tắt: số ảnh · số STL · dung lượng · có file slicer nào.
    const zip = Local.isZip(card.dataset.id), segs = zip ? [extOf(card.dataset.name)] : [];
    if (r.count) segs.push(`${r.count}${plus} ảnh`);
    if (st.stl) segs.push(`${st.stl}${plus} STL`);
    if (st.bytes) segs.push(fmtSize(st.bytes) + plus);
    if (st.lys) segs.push('Lychee');
    if (st.ctb) segs.push('Chitubox');
    if (st.arc && !st.stl) segs.push(`${st.arc} file nén`);
    const parts = [];
    if (r.folders) parts.push(`${r.folders} thư mục`);
    if (r.files) parts.push(`${r.files} tệp`);
    if (segs.length === +zip) segs.push(parts.join(', ') || 'Trống');
    sub.textContent = segs.join(' · ');
    sub.title = [parts.join(', '), r.more ? 'Số liệu tính trên phần đã dò (thư mục lớn).' : ''].filter(Boolean).join(' — ');
    const tagrow = el('div', { class: 'tagrow' });
    if (r.images.length) {
      card.classList.add('has-img');
      const n = Math.min(r.images.length, 4);
      const extra = r.count - n;
      const mosaic = el('div', { class: `mosaic n${n}` }, r.images.slice(0, n).map((img, i) => el('div', {},
        makeImg(img, n === 1 || (n === 3 && i === 0) ? 600 : 360),
        img.v ? el('span', { class: 'badge-vid' }, '▶') : null,
        i === n - 1 && extra > 0 ? el('div', { class: 'more' }, `+${extra}${r.more ? '+' : ''}`) : null)));
      thumb.replaceChildren(mosaic, el('span', { class: 'quick' }, '🔍 Xem nhanh'), tagrow);
    } else if (st.stl) {
      // Không có ảnh nhưng có STL: vẽ mô hình làm ảnh đại diện.
      card.classList.add('has-stl');
      const box = el('div', { class: 'stlbox' }, el('div', { class: 'shimmer' }));
      thumb.replaceChildren(box, el('span', { class: 'badge-3d' }, '3D'), el('span', { class: 'quick' }, '🧊 Xem 3D'), tagrow);
      const fallback = msg => box.replaceChildren(el('div', { class: 'noimg', html: ICON_CUBE }, el('span', {}, msg),
        el('div', { class: 'chips' }, el('span', { class: 'chip' }, `STL ×${st.stl}${plus}`))));
      if (!r.stl) fallback('STL lớn — bấm để xem 3D');
      else stlThumb(r.stl, () => card.isConnected).then(url => {
        box.replaceChildren(el('img', { src: url, alt: r.stl.name, class: 'stlimg' }));
        box.title = 'Ảnh vẽ từ ' + r.stl.name;
      }).catch(e => { if (!isAbort(e)) fallback(e.code === 'toobig' ? 'STL lớn — bấm để xem 3D' : 'Không vẽ được — bấm để thử xem 3D'); else if (card.isConnected) fallback('Bấm để xem 3D'); });
    } else {
      const chips = Object.entries(r.exts).sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([x, c]) => el('span', { class: 'chip' }, `${x} ×${c}`));
      thumb.replaceChildren(el('div', { class: 'noimg', html: ICON_FOLDER },
        el('span', {}, r.files || r.folders ? 'Không thấy ảnh' : 'Thư mục trống'),
        chips.length ? el('div', { class: 'chips' }, chips) : null), tagrow);
    }
    paintTags(card);
  }

  // Ô file STL: ảnh thu nhỏ vẽ từ mô hình, bấm để xem 3D.
  function stlCard(f, i, list, open) {
    const s = list[i];
    const card = el('div', { class: 'card stl', tabindex: '0', 'data-i': i, onclick: () => open(i),
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(i); } } },
      el('div', { class: 'thumb' }, el('div', { class: 'stlbox' }, el('div', { class: 'shimmer' })), el('span', { class: 'badge-3d' }, '3D'), el('span', { class: 'quick' }, '🧊 Xem 3D')),
      el('div', { class: 'meta', html: ICON_CUBE },
        el('span', { class: 'name', title: f.name }, f.name),
        el('a', { class: 'ext-link', href: driveFileUrl(f.id), target: '_blank', rel: 'noopener', title: 'Mở trên Google Drive', html: ICON_EXT, onclick: e => e.stopPropagation() })),
      el('div', { class: 'sub' }, ['STL', fmtSize(f.size)].filter(Boolean).join(' · ')));
    card._stl = s;
    return card;
  }
  function loadStlCardThumb(card) {
    const s = card._stl, box = card.querySelector('.stlbox');
    const fallback = msg => box.replaceChildren(el('div', { class: 'noimg', html: ICON_CUBE }, el('span', {}, msg)));
    stlThumb(s, () => card.isConnected).then(url => box.replaceChildren(el('img', { src: url, alt: s.name, class: 'stlimg' })))
      .catch(e => {
        if (isAbort(e)) { if (card.isConnected) io && io.observe(card); return; }
        fallback(e.code === 'toobig' ? `File lớn (${fmtSize(s.size)}) — bấm để xem 3D` : 'Bấm để xem 3D');
      });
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

  // Tệp khác trên máy: PDF, chữ, video mở được ngay trong tab mới; còn lại chỉ báo chỗ nằm.
  const VIEWABLE = { PDF: 'application/pdf', TXT: 'text/plain;charset=utf-8', MD: 'text/plain;charset=utf-8', MP4: 'video/mp4', WEBM: 'video/webm', MP3: 'audio/mpeg' };
  async function openLocalFile(f) {
    const type = VIEWABLE[extOf(f.name)];
    if (!type) { flash('Trình duyệt không mở được loại tệp này. Tệp nằm ở: ' + Local.path(f.id), 'ok'); return; }
    try {
      const u = URL.createObjectURL(new Blob([await Local.file(f.id)], { type }));
      window.open(u, '_blank', 'noopener');
      setTimeout(() => URL.revokeObjectURL(u), 10 * 60e3);
    } catch (e) { flash(errText(e)); }
  }

  function fileCard(f) {
    const icon = f.iconLink ? f.iconLink.replace(/\/\d+\//, '/128/') : '';
    const thumb = el('div', { class: 'thumb' });
    if (f.hasThumbnail && f.thumbnailLink) thumb.append(makeImg({ id: f.id, t: f.thumbnailLink, name: f.name }, 480));
    else thumb.append(el('div', { class: 'fileicon' }, icon ? el('img', { src: icon, alt: '', referrerpolicy: 'no-referrer' }) : el('span', { html: ICON_FILE }), el('span', { class: 'extbig' }, extOf(f.name))));
    const local = Local.is(f.id);
    return el('a', { class: 'card file', href: driveFileUrl(f.id), target: '_blank', rel: 'noopener', tabindex: local ? '0' : null, title: local ? Local.path(f.id) : null,
      onclick: local ? () => openLocalFile(f) : null, onkeydown: local ? e => { if (e.key === 'Enter') openLocalFile(f); } : null, style: 'text-decoration:none;color:inherit' },
      thumb,
      el('div', { class: 'meta', html: icon ? '' : ICON_FILE }, icon ? el('img', { class: 'ico', src: f.iconLink, alt: '', referrerpolicy: 'no-referrer' }) : null,
        el('span', { class: 'name', title: f.name }, f.name)),
      el('div', { class: 'sub' }, [extOf(f.name), fmtSize(f.size)].filter(Boolean).join(' · ')));
  }

  // ---------- nút Lùi (chuột/trình duyệt) khi đang xem ảnh / 3D ----------
  // Mở khung xem thì thêm một mục lịch sử cùng địa chỉ; bấm Lùi chỉ đóng khung xem, vẫn ở thư mục đang mở.
  let skipPop = false;
  const viewerOpen = () => !$('#lightbox').hidden || !$('#viewer3d').hidden;
  function pushView() { if (!(history.state && history.state.dpView)) history.pushState({ dpView: 1 }, ''); }
  function popView() { if (history.state && history.state.dpView) { skipPop = true; history.back(); } }
  window.addEventListener('popstate', () => {
    if (skipPop) { skipPop = false; return; }
    if (viewerOpen()) { closeLightbox(); closeStl(); }
  });
  // Đóng do người dùng bấm ✕ / Esc / ra ngoài: bỏ luôn mục lịch sử đã thêm.
  const closeLightboxUI = () => { closeLightbox(); popView(); };
  const closeStlUI = () => { closeStl(); popView(); };

  // ---------- lightbox ----------
  const lb = { list: [], index: 0, token: 0, folder: null };
  const lbEl = $('#lightbox'), lbImg = $('#lbImg'), lbStrip = $('#lbStrip');

  function openLightbox(list, index, { title, folder = null, status = '' } = {}) {
    lb.list = list; lb.index = index; lb.token++; lb.folder = folder; lb.title = title;
    lbEl.hidden = false; document.body.style.overflow = 'hidden'; pushView();
    $('#lbGo').hidden = !folder; $('#lbStl').hidden = true;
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
      setHref($('#lbOpen'), lb.folder ? driveFolderUrl(lb.folder.id) : '#');
      return;
    }
    lb.index = (i + n) % n;
    const f = lb.list[lb.index];
    $('#lbName').textContent = f.name;
    $('#lbPath').textContent = [lb.title, f.p].filter(Boolean).join(' / ');
    $('#lbCount').textContent = `${lb.index + 1} / ${n}`;
    setHref($('#lbOpen'), driveFileUrl(f.id));
    zoomReset(false);
    // Hiện ảnh nhỏ (đã có trong cache) trước, rồi thay bằng ảnh nét.
    const isLocal = Local.is(f.id), small = thumbSrcs(f, 360), big = thumbSrcs(f, 1800);
    const tok = lb.token + ':' + lb.index; lbImg.dataset.tok = tok;
    lbImg.classList.add('loading'); lbImg.alt = f.name;
    lbImg.onerror = null;
    lbImg.src = isLocal ? imgReady.get('360:' + f.id) || imgReady.get('480:' + f.id) || BLANK : small[0];
    let bi = 0;
    const hi = new Image(); hi.referrerPolicy = 'no-referrer';
    hi.onload = () => { if (lbImg.dataset.tok === tok) { lbImg.src = hi.src; lbImg.classList.remove('loading'); } };
    hi.onerror = () => { if (!isLocal && ++bi < big.length) hi.src = big[bi]; else if (lbImg.dataset.tok === tok) lbImg.classList.remove('loading'); };
    if (isLocal) Local.url(f.id).then(u => { hi.src = u; }, e => { if (lbImg.dataset.tok === tok) { lbImg.classList.remove('loading'); setStatus('Lỗi: ' + errText(e)); } });
    else hi.src = big[0];
    [...lbStrip.children].forEach((c, k) => c.classList.toggle('active', k === lb.index));
    const act = lbStrip.children[lb.index];
    if (act) act.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
    // Tải trước ảnh kế tiếp.
    const nx = lb.list[(lb.index + 1) % n]; if (nx && n > 1 && !isLocal) { const p = new Image(); p.referrerPolicy = 'no-referrer'; p.src = thumbSrcs(nx, 1800)[0]; }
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
      // Thư mục có STL: thêm nút mở xem 3D.
      const stls = sortStls(r.stls);
      $('#lbStl').hidden = !stls.length;
      $('#lbStl').textContent = `🧊 3D (${stls.length})`;
      $('#lbStl').onclick = () => { closeLightbox(); openStl(stls, Math.max(0, stls.indexOf(pickStl(stls))), { title: name, folder: { id, name } }); };
    } catch (e) {
      if (lb.token === token) setStatus('Lỗi: ' + errText(e));
    }
  }

  // ---------- xem STL 3D ----------
  const v3 = { list: [], index: 0, token: 0, session: 0, viewer: null, ctrl: null, title: '', folder: null, spin: store.get('dp_spin', false), point: store.get('dp_point', false) === true, rate: ['sfw', 'nsfw'].includes(store.get('dp_rate_mode')) ? store.get('dp_rate_mode') : 'all', sync: store.get('dp_sync', true) };
  const v3El = $('#viewer3d');
  const sortStls = list => [...list].sort((a, b) => collator.compare(a.p || '', b.p || '') || collator.compare(a.name, b.name));
  const v3Msg = (text, err = false) => { const m = $('#v3Msg'); m.hidden = !text; m.textContent = text || ''; m.classList.toggle('err', err); };
  const v3Status = t => { $('#v3Status').textContent = t || ''; };

  async function ensureViewer() {
    if (v3.viewer) return v3.viewer;
    v3.viewer = await STL.viewer($('#v3Canvas'));
    v3.viewer.onPick(k => { if (v3.asm) selectPart(k, true); });
    paintPoint();
    return v3.viewer;
  }
  // ---------- trỏ chuột để biết phần đó là file nào ----------
  let tipK = null, tipBox = [0, 0];
  function showTip(i, x, y, color) {
    const k = i == null ? null : v3.asm ? i : v3.index, tip = $('#v3Tip'), f = k == null ? null : v3.list[k];
    // Chỉ dựng lại chữ khi sang phần khác; còn lại chỉ dời chỗ, để rê chuột không giật.
    if (k !== tipK) {
      $('#v3Strip').querySelectorAll('.hot').forEach(b => b.classList.remove('hot'));
      const row = k != null && stripBtnOf(k); if (row) row.classList.add('hot');
      tipK = k; tip.hidden = !f;
      if (f) {
        tip.replaceChildren(el('i', { style: 'background:' + color }), el('span', {}, el('b', {}, f.name), el('small', {}, [f.p, fmtSize(f.size), RATE_NAME[rate(k)]].filter(Boolean).join(' · '))));
        tipBox = [tip.offsetWidth, tip.offsetHeight];
      }
    }
    if (!f) return;
    // Nằm cạnh con trỏ; sát mép phải hoặc mép dưới thì lật sang phía kia.
    const W = tip.parentNode.clientWidth, H = tip.parentNode.clientHeight, [w, h] = tipBox;
    const left = x + 16 + w > W - 8 ? x - w - 12 : x + 16, top = y + 18 + h > H - 8 ? y - h - 12 : y + 18;
    tip.style.transform = `translate(${Math.max(8, left)}px, ${Math.max(8, top)}px)`;
  }
  // Tô sáng một phần trên mô hình và dòng của nó trong cột phải. reveal: cuộn cột phải tới dòng đó.
  function selectPart(k, reveal = false) {
    const a = v3.asm; if (!a || !a.viewer) return;
    a.sel = k; a.viewer.select(k);
    $('#v3Strip').querySelectorAll('.sel').forEach(b => b.classList.remove('sel'));
    const row = k != null && stripBtnOf(k); if (!row) return;
    row.classList.add('sel');
    if (reveal) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  function paintPoint() {
    const b = $('#v3Point'); b.classList.toggle('on', v3.point); b.setAttribute('aria-pressed', String(v3.point));
    if (v3.viewer) v3.viewer.hover(v3.point ? showTip : null);
  }
  $('#v3Point').addEventListener('click', () => { v3.point = !v3.point; store.set('dp_point', v3.point); paintPoint(); });
  function openStl(list, index, { title = '', folder = null, status = '', assemble = false } = {}) {
    closeLightbox();
    v3.asm = null; v3.list = list; v3.title = title; v3.folder = folder; v3.where = $('#crumbs').textContent; v3.token++; v3.session++;
    $('#v3Find').value = '';
    $('#v3Name').textContent = title; $('#v3Path').textContent = ''; $('#v3Count').textContent = ''; v3Msg(''); v3Status('');
    v3El.hidden = false; document.body.style.overflow = 'hidden'; pushView();
    if (v3.viewer) { v3.viewer.setActive(true); v3.viewer.newSet(); }
    pauseThumbs();
    if (v3.pre) v3.pre.abort();
    v3.pre = new AbortController();
    STL.preload().catch(() => {});
    buildV3Strip();
    if (assemble) assembleAll(); else showStl(index);
    if (status) v3Status(status);
    return v3.session;
  }
  function closeStl() {
    if (v3El.hidden) return;
    closeTagMenu();
    v3.asm = null;
    v3El.hidden = true; document.body.style.overflow = ''; v3.token++; v3.session++;
    if (v3.ctrl) v3.ctrl.abort();
    if (v3.pre) v3.pre.abort();
    if (v3.viewer) { v3.viewer.clear(); v3.viewer.setActive(false); }
    showPh(null);
    resumeThumbs();
  }
  // Ảnh thu nhỏ (nếu đã có) hiện mờ ở giữa trong lúc tải mô hình.
  function showPh(url) { const ph = $('#v3Ph'); ph.hidden = !url; if (url) ph.src = url; else ph.removeAttribute('src'); }
  // Xem xong phần này thì tải sẵn phần kế tiếp.
  function prefetchNext() {
    const n = v3.list.length; if (n < 2 || !v3.pre) return;
    const nx = v3.list[(v3.index + 1) % n];
    if (nx && nx.size <= 120 * MB && !memBufs.has(stlKey(nx))) getStl(nx, { signal: v3.pre.signal }).catch(() => {});
  }
  function stripBtn(f, i, label) {
    const b = el('button', { type: 'button', 'data-k': i, title: [f.p, f.name].filter(Boolean).join(' / '), onclick: () => (v3.asm ? toggleAsm(i) : showStl(i)) },
      el('span', { class: 'eye', title: 'Ẩn / hiện phần này', onclick: e => { if (!v3.asm) return; e.stopPropagation(); toggleEye(i); } }),
      el('span', { class: 'txt' }, el('span', { class: 'nm' }, (label || f.name.replace(/\.stl$/i, '')).split(/(?<=_)/).flatMap(x => [x, el('wbr')])), el('small', {}, fmtSize(f.size))),
      v3.asm ? rateBadge(i) : null,
      el('span', { class: 'solo', title: 'Xem riêng phần này', onclick: e => { e.stopPropagation(); showStl(i); } }, '🔍'));
    // Có sẵn ảnh thu nhỏ thì hiện kèm (không tải thêm gì).
    idbGet(thumbKey(f)).then(url => { if (url) b.prepend(el('img', { src: url, alt: '' })); });
    return b;
  }
  const stripBtnOf = k => $('#v3Strip').querySelector(`button[data-k="${k}"]`);
  // ---------- phần đế ----------
  // Nhận ra đế theo tên file hoặc tên thư mục: Oshino_Base_Donut, base01, Display Stand, "đế tròn"…
  // Bỏ qua hair_base (gốc tóc) và "base version"/"base body" (bản cơ bản).
  const BASE_WORD = /^(base|bases|stand|pedestal|plinth|podium|diorama)$/;
  const NOT_BEFORE = /^(chair|stool|seat|sofa|table|desk|lamp|screen|monitor|phone|hair|head|face|neck|body|torso|chest|arm|hand|leg|foot|wing|tail|ear|horn|weapon|sword|gun)s?$/;
  const NOT_AFTER = /^(ver|version|model|mesh|body|figure|character|color|colour|size)$/;
  function baseName(s) {
    if (/(^|[^\p{L}])(đế|bệ)(?!\p{L})/iu.test(s.normalize('NFC'))) return true;
    const w = fold(s.replace(/\.stl$/i, '').replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')).split(/[^a-z]+/).filter(Boolean);
    return w.some((x, i) => BASE_WORD.test(x) && !(i && NOT_BEFORE.test(w[i - 1])) && !(w[i + 1] && NOT_AFTER.test(w[i + 1])));
  }
  const isBase = f => baseName(f.name) || (f.p || '').split(' / ').some(baseName);
  const bare = f => f.name.replace(/\.stl$/i, '');
  // Trùng tên file ở nhiều thư mục thì ghi kèm thư mục.
  const fullLabel = k => { const f = v3.list[k], n = bare(f); return f.p && v3.list.some((g, j) => j !== k && bare(g) === n) ? f.p.split(' / ').pop() + ' / ' + n : n; };
  // Bỏ đoạn đầu/đuôi giống nhau: Oshino_Base_Donut, Oshino_Base_sweet → Donut, sweet.
  function shortLabels(ks) {
    const full = ks.map(fullLabel), t = full.map(n => n.split(/[_\-\s]+/));
    const same = at => t.every(x => x.length && at(x).toLowerCase() === at(t[0]).toLowerCase());
    if (t.length > 1) { while (t.every(x => x.length) && same(x => x[0])) t.forEach(x => x.shift()); while (t.every(x => x.length) && same(x => x.at(-1))) t.forEach(x => x.pop()); }
    return t.map((x, i) => x.join(' ') || (t.length > 1 ? 'gốc' : full[i]));
  }
  // Mỗi mục để so sánh: một file đế, hoặc cả cụm đế trong một bộ thay thế (thư mục).
  function baseUnits(a) {
    const by = new Map();
    v3.list.forEach((f, k) => {
      if (!isBase(f)) return;
      // Đế nguyên khối và bản cắt đôi của nó là một đế.
      const lk = a && !a.setOf.has(k) && a.lookOf.get(k), id = lk && lk.kind && lookOpt(lk, k);
      if (id) {
        if (/^cut/.test(id) && [...lk.options.keys()].some(x => /^w/.test(x))) return;
        if (!by.has(lk.key + id)) by.set(lk.key + id, { ks: [], label: lk.options.get(id).label });
        by.get(lk.key + id).ks.push(k); return;
      }
      const sk = a && a.setOf.get(k), opt = sk == null ? null : optOf(a, k), key = opt == null ? 'f' + k : `s${sk} / ${opt}`;
      if (!by.has(key)) by.set(key, { ks: [], label: opt == null ? fullLabel(k) : opt });
      by.get(key).ks.push(k);
    });
    return [...by.values()];
  }
  // Mọi đế đều là bản thay thế của nhau (Base, Base_Small, mỗi cái nguyên khối hoặc cắt đôi).
  function baseLook(a, ks = freeBases(a)) { const lk = a && ks.length > 1 && a.lookOf.get(ks[0]); return lk && lk.kind && ks.every(k => a.lookOf.get(k) === lk) ? lk : null; }
  const freeBases = a => v3.list.map((f, k) => k).filter(k => isBase(v3.list[k]) && !(a && a.setOf.has(k)));
  const baseReady = a => !!a.viewer && v3.list.every((f, k) => !isBase(f) || a.viewer.has(k) || a.failed.has(k));
  const mmText = v => v ? v.map(x => x.toLocaleString('vi-VN', { maximumFractionDigits: x < 100 ? 1 : 0 })).join(' × ') + ' mm' : '';
  function baseTools(a) {
    const ks = freeBases(a), out = [];
    const lk = baseLook(a, ks);
    if (lk) out.push(el('div', { class: 'chips' }, [...lk.options].map(([id, x]) => el('button', { type: 'button', class: 'chip', 'data-bopt': id, onclick: () => chooseLook(lk, id) }, x.label))));
    else if (a && ks.length > 1 && ks.length <= 10) {
      const names = shortLabels(ks);
      const oneOf = a.groupOf.has(ks[0]) && ks.every(k => a.groupOf.get(k) === a.groupOf.get(ks[0]));
      out.push(el('div', { class: 'chips' },
        oneOf ? null : el('button', { type: 'button', class: 'chip', 'data-base': 'all', onclick: () => onlyBase(null) }, 'Tất cả'),
        ks.map((k, i) => el('button', { type: 'button', class: 'chip', 'data-base': k, title: 'Chỉ hiện ' + bare(v3.list[k]), onclick: () => onlyBase(k) }, names[i]))));
    }
    if (baseUnits(a).length > 1) out.push(el('button', { type: 'button', class: 'cmp-btn', id: 'v3Cmp',
      onclick: () => (v3.asm ? setCompare(v3.asm.cmp !== 'base' && 'base') : assembleAll({ cmp: true })) }, '⇔ Đặt các đế cạnh nhau'));
    return out;
  }
  // Chỉ hiện một đế (null = hiện tất cả), phần còn lại của mô hình giữ nguyên.
  function onlyBase(k) {
    const a = v3.asm; if (!a || !a.viewer) return;
    const bl = k != null && baseLook(a); if (bl) return chooseLook(bl, lookOpt(bl, k));
    const mine = k != null && a.lookOf.has(k) ? a.lookOf.get(k).options.get(lookOpt(a.lookOf.get(k), k)).ks : [k]; // cắt đôi thì cả hai nửa
    if (k != null && a.groupOf.has(k)) a.pick.set(a.groupOf.get(k), k);
    for (const j of freeBases(a)) {
      if (!a.viewer.has(j)) continue;
      const g = a.groupOf.get(j);
      a.forced.delete(j);
      if (j === k && a.lookOf.has(j)) a.lookOf.get(j).pick = lookOpt(a.lookOf.get(j), j);
      if (k == null || mine.includes(j)) a.hidden.delete(j); else if (g == null) a.hidden.add(j);
      setOn(j, k == null ? wantOn(j) : mine.includes(j));
    }
    refreshCompare();
    asmStatus(k == null ? '' : 'Đang xem với đế: ' + bare(v3.list[k]));
  }
  // on: false | 'base' (true) | 'rate' (cả mô hình SFW | NSFW) | khoá của một nhóm bản thay thế.
  function cmpReady(a, on) {
    if (on === 'base') return baseReady(a);
    if (on === 'rate') return !!a.viewer && rateUnits().every(u => u.ks.every(k => a.viewer.has(k) || a.failed.has(k)));
    return a.looks.has(on) && lookReady(a.looks.get(on));
  }
  const cmpUnits = (a, on) => (on === 'base' ? baseUnits(a) : on === 'rate' ? rateUnits() : a.looks.has(on) ? lookUnits(a.looks.get(on)) : [])
    .map(u => ({ ...u, ks: u.ks.filter(k => a.viewer.has(k)), own: (u.own || u.ks).filter(k => a.viewer.has(k)) })).filter(u => u.own.length);
  function setCompare(on) {
    if (on === true) on = 'base';
    on = on || false;
    const a = v3.asm; if (!a || !a.viewer || (a.cmp || false) === on || (on && !cmpReady(a, on))) return;
    a.cmp = on; a.units = on ? cmpUnits(a, on) : null;
    // Đang so sánh thì ngừng tự xoay, kẻo các đế che nhau.
    a.viewer.spin(!on && v3.spin);
    a.viewer.layout(null); if (on) a.viewer.layout(a.units, mmText);
    $('#v3Strip').classList.toggle('cmp', !!on);
    paintAll(); asmStatus();
  }
  // Vừa đổi bản, ẩn/hiện hoặc sửa nhãn trong lúc so sánh: xếp lại, không thoát, giữ góc nhìn.
  function refreshCompare() {
    const a = v3.asm; if (!a || !a.cmp) return;
    const units = cmpUnits(a, a.cmp); if (units.length < 2) return setCompare(false);
    a.units = units; a.viewer.layout(units, mmText); paintAll();
  }
  // Phần k có đang hiện không: so sánh SFW | NSFW thì tính cả hai bên.
  const isShown = k => { const a = v3.asm; return a.cmp === 'rate' ? a.units.some(u => u.ks.includes(k)) : !!a.on.get(k); };
  function paintAll() { $('#v3Strip').querySelectorAll('button[data-k]').forEach(c => paintBtn(+c.dataset.k, c)); paintBases(); }
  function paintBases() {
    const a = v3.asm, strip = $('#v3Strip'); if (!a || !strip.classList.contains('asm')) return;
    const free = freeBases(a), on = free.filter(k => a.on.get(k));
    strip.querySelectorAll('[data-base]').forEach(c => {
      const b = c.dataset.base;
      c.classList.toggle('on', a.cmp !== 'base' && (b === 'all' ? !free.some(k => a.hidden.has(k)) : on.length === 1 && on[0] === +b && free.some(k => a.hidden.has(k))));
      c.disabled = b !== 'all' && !(a.viewer && a.viewer.has(+b));
    });
    const bl = baseLook(a, free), now = bl && lookPick(bl, v3.rate);
    strip.querySelectorAll('[data-bopt]').forEach(c => c.classList.toggle('on', c.dataset.bopt === now));
    const btn = $('#v3Cmp');
    strip.querySelectorAll('.grp').forEach(g => g.classList.toggle('cur', !!a.cmp && (a.cmp === 'rate' || (a.cmp === 'base' ? g.classList.contains('base') : [...g.querySelectorAll('[data-cmp]')].some(b => b.dataset.cmp === a.cmp)))));
    strip.querySelectorAll('[data-cmp]').forEach(b => {
      const key = b.dataset.cmp, on = a.cmp === key;
      b.disabled = !cmpReady(a, key); b.classList.toggle('on', on);
      b.textContent = on ? '✕ Thôi so sánh' : b.disabled ? 'Đang tải các bản…' : key === 'rate' ? '⇔ So sánh SFW | NSFW' : '⇔ Đặt các bản cạnh nhau';
    });
    if (btn) { btn.disabled = !baseReady(a); btn.classList.toggle('on', a.cmp === 'base'); btn.textContent = a.cmp === 'base' ? '✕ Thôi so sánh' : btn.disabled ? 'Đang tải các đế…' : '⇔ Đặt các đế cạnh nhau'; }
    if (a.viewer) v3.list.forEach((f, k) => {
      const c = isBase(f) && a.viewer.has(k) && stripBtnOf(k);
      if (c) { c.querySelector('small').textContent = [fmtSize(f.size), mmText(a.viewer.sizeOf([k])).replace(/ /g, '\u00a0')].filter(Boolean).join(' · '); }
    });
  }

  // ---------- SFW / NSFW ----------
  // Mỗi phần mang một nhãn: 'sfw', 'nsfw' hoặc null (phần chung, luôn hiện). Thứ tự ưu tiên:
  // nhãn tự đặt (nhớ trên máy) → tên file → tên thư mục (từ trong ra ngoài) → đoán theo số thứ tự (hiện dấu "?").
  const NSFW_WORD = /^(nude|nudes|naked|topless|bottomless|nip|nips|nipples?|uncensored|lewd|vag|vagina|pussy|anal|dildos?|cum|penis|futa|lactation|genitals?)$/;
  const SFW_WORD = /^(sfwish|censored|clothed|covered)$/;
  const words = s => fold(s.replace(/\.stl$/i, '').replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')).split(/[^a-z]+/).filter(Boolean);
  function nameRate(s) {
    const w = words(s), n = /nsfw/i.test(s) || w.some(x => NSFW_WORD.test(x)), c = /(^|[^n])sfw/i.test(s) || w.some(x => SFW_WORD.test(x));
    return n === c ? null : n ? 'nsfw' : 'sfw'; // "[SFW-NSFW]" có cả hai: không nói lên gì
  }
  const myRates = store.get('dp_rate', {}) || {};
  function namedRate(f) {
    for (const s of [f.name, ...(f.p || '').split(' / ').reverse()]) { const r = s && nameRate(s); if (r) return r; }
    return null;
  }
  // Shoe_L ↔ Shoe_R, hand_left ↔ hand_right: luôn đi theo cặp, một bên SFW một bên NSFW là mất một chân.
  const SIDE = /(^|[_\-\s.])(left|right|l|r)(?=$|[_\-\s.])/i;
  function twin(k) {
    const f = v3.list[k], n = bare(f), m = n.match(SIDE); if (!m) return -1;
    const o = { l: 'r', r: 'l', left: 'right', right: 'left' }[m[2].toLowerCase()], want = (n.slice(0, m.index) + m[1] + o + n.slice(m.index + m[0].length)).toLowerCase();
    return v3.list.findIndex(g => (g.p || '') === (f.p || '') && bare(g).toLowerCase() === want);
  }
  // Nhãn tự đặt, dùng chung cho cả cặp trái/phải. Hai bên lỡ đặt khác nhau thì coi như chưa đặt.
  function myRate(k) {
    const j = twin(k), x = myRates[v3.list[k].id], y = j < 0 ? undefined : myRates[v3.list[j].id];
    return x && y && x !== y ? undefined : x || y;
  }
  // { r: nhãn, by: 'me' | 'name' | 'guess' | '' }
  function rateInfo(k) {
    const a = v3.asm, f = v3.list[k], mine = myRate(k);
    if (mine) return { r: mine === 'any' ? null : mine, by: 'me' };
    const r = namedRate(f); if (r) return { r, by: 'name' };
    const g = a && a.guess.get(k);
    return g ? { r: g, by: 'guess' } : { r: null, by: '' };
  }
  const rate = k => rateInfo(k).r;
  const rateOf = ks => { const rs = ks.map(rate); return rs.includes('nsfw') ? 'nsfw' : rs.includes('sfw') ? 'sfw' : null; };
  const RATE_NAME = { sfw: 'SFW', nsfw: 'NSFW' };
  const fits = (r, mode) => mode === 'all' || !r || r === mode;

  // Các phần cùng tên đánh số trong một thư mục (Torso01…04, Head01…05, HairBack01…) có thể là bản thay thế (chỉ hiện
  // một) hoặc mảnh ghép (arm1/arm2 = trái/phải, chip01…06). Tên không phân biệt được, nên tải xong thì xem vị trí:
  // chồng cùng một chỗ = bản thay thế (settleLook). Phần không có bản khác (tay, chân…) luôn dùng chung.
  // Torso01_Part1 + Torso01_Part2 là hai mảnh của cùng một bản. Thư mục con "NSFW/" được gộp với thư mục cha.
  // Trước khi chia nhóm thì xem lại cách xếp thư mục:
  // (1) "01 Skirt Version" nằm ngoài mà "Girl/01 Skirt Version" cũng có: bộ ngoài là một bản khác của đúng phần đó,
  //     nên xếp vào cạnh bản trong, không phải thay cho cả mô hình;
  // (2) "Girl/Torso01" nằm lẻ trong khi Torso02…04 ở "Girl/01 Skirt Version": đưa vào cùng nhóm, và là bản mặc định.
  const OUT = ' (bản ngoài)';
  const stemOf = f => { const m = bare(f).match(LOOK); return (m ? m[1] : bare(f)).replace(/[_\-\s]+$/, ''); };
  function arrange(list) {
    const seg = list.map(f => (f.p ? f.p.split(' / ') : [])), lc = s => s.toLowerCase(), path = s => s.join(' / ');
    const kids = new Map(), out = new Set(), pulled = new Set();
    for (const s of seg) s.forEach((x, d) => { const q = path(s.slice(0, d)); if (!kids.has(q)) kids.set(q, new Map()); kids.get(q).set(lc(x), x); });
    const to = seg.map((s, k) => {
      for (let d = 0; d < s.length; d++) {
        const sib = kids.get(path(s.slice(0, d)));
        for (const x of sib.values()) {
          const inner = x !== s[d] && kids.get(path([...s.slice(0, d), x]));
          if (!inner || !inner.has(lc(s[d])) || [...inner.keys()].filter(n => sib.has(n) && ALT_WORD.test(n)).length < 2) continue;
          out.add(k); return [...s.slice(0, d), x, inner.get(lc(s[d])) + OUT, ...s.slice(d + 1)];
        }
      }
      return s;
    });
    list.forEach((f, k) => {
      const m = !out.has(k) && bare(f).match(LOOK), s = seg[k]; if (!m || !WHOLE.test(m[1])) return;
      const st = lc(stemOf(f)), at = new Set();
      list.forEach((g, j) => { if (!out.has(j) && seg[j].length > s.length && s.every((x, d) => x === seg[j][d]) && LOOK.test(bare(g)) && lc(stemOf(g)) === st) at.add(seg[j][s.length]); });
      if (at.size === 1) { to[k] = [...s, [...at][0]]; pulled.add(k); }
    });
    return { list: list.map((f, k) => ({ ...f, p: path(to[k]) })), out, pulled };
  }
  // Bra_Torso / Panty_Torso01, Bra_Pelvis01 / Panty_Pelvis: cùng một khúc thân, khác kiểu. pre = kiểu, noun = khúc thân.
  const KIND = /^(.*[a-z])[_\-\s]+(torso|bust|chest|pelvis|body)$/i, PIECE = /^(upper|lower|left|right|front|back|top|bottom|inner|outer|main|l|r)$/i;
  function kindOf(f) { const m = stemOf(f).match(KIND); return m && !words(m[1]).some(w => PIECE.test(w)) ? { pre: m[1].toLowerCase(), noun: m[2] } : null; }
  const LOOK = /^(.*?[a-z])[_\-\s]*(\d{1,2})(?!\d)(.*)$/i;
  // Chỉ đoán SFW/NSFW cho phần thân; đầu, tóc, đạo cụ để "chung".
  const BODY = /(torso|breasts?|boobs?|bust|chest|pelvis|panty|panties|nude|naked|body)[_\-\s]*v?$/i;
  // Mỗi mô hình chỉ có một: bản nhỏ nằm lọt trong bản lớn vẫn là bản thay thế.
  const WHOLE = /(torso|breasts?|boobs?|bust|chest|pelvis|panty|panties|nude|naked|body|head|face|skirt|hair[_\-\s]*(back|front)|(back|front)[_\-\s]*hair)[_\-\s]*v?$/i;
  function buildLooks(list, sets, setOf, groupOf, pulled = new Set()) {
    const by = new Map(), kinds = new Map(), kindAt = (f, q) => (f.p || '') + '|' + q.noun.toLowerCase();
    for (const f of list) { const q = kindOf(f); if (!q) continue; const at = kindAt(f, q); if (!kinds.has(at)) kinds.set(at, new Set()); kinds.get(at).add(q.pre); }
    list.forEach((f, k) => {
      if (groupOf.has(k) || isBase(f)) return;
      const q = kindOf(f), fam = q && kinds.get(kindAt(f, q)).size > 1 ? q : null;
      const m = bare(f).match(LOOK) || (fam && [0, stemOf(f), '0', '']); if (!m) return;
      if (fam) m[1] = fam.noun;
      const opt0 = setOf.has(k) ? optOf({ sets, setOf }, k) : null, tag = namedRate({ name: f.name, p: '' }) || (/(^| \/ )nsfw( \/ |$)/i.test(f.p || '') ? 'nsfw' : '');
      const dir = (f.p || '').split(' / ').filter(s => s === opt0 || !/^n?sfw$/i.test(s.trim())).join(' / ');
      const rest = m[3].replace(/[_\-\s]*n?sfw(?![a-z])/i, '').replace(/[_\-\s]*(part|pt)[_\-\s]*\d+/i, '').replace(/[_\-\s]+(l|r|left|right)$/i, '');
      const key = dir + ' / ' + m[1].toLowerCase().replace(/[_\-\s]+$/, ''), opt = (fam ? fam.pre + ' ' : '') + m[2] + rest.toLowerCase() + '|' + tag;
      if (!by.has(key)) by.set(key, { key, stem: m[1].replace(/[_\-\s]+$/, ''), dir, fam: !!fam, options: new Map() });
      const o = by.get(key).options;
      if (!o.has(opt)) o.set(opt, { ks: [], num: +m[2], pre: fam ? fam.pre : '', label: fam ? bare(f) : m[1].replace(/[_\-\s]+$/, '') + m[2] + rest.replace(/_/g, ' ') });
      o.get(opt).ks.push(k);
    });
    const looks = new Map(), lookOf = new Map(), guess = new Map();
    for (const lk of by.values()) {
      const nums = new Set([...lk.options.values()].map(o => o.num));
      if (lk.options.size < 2 || (nums.size < 2 && !BODY.test(lk.stem))) continue;
      // Bản SFW đứng trước, rồi theo số. Trùng số thì theo tên.
      lk.options = new Map([...lk.options].sort((x, y) => x[1].num - y[1].num || collator.compare(x[0], y[0])));
      lk.pick = ([...lk.options].find(([, x]) => x.ks.some(k => pulled.has(k))) || [...lk.options][0])[0];
      looks.set(lk.key, lk);
      for (const o of lk.options.values()) o.ks.forEach(k => lookOf.set(k, lk));
      if (!BODY.test(lk.stem)) continue;
      // Đoán khi tên không ghi: có bản ghi NSFW thì các bản còn lại là SFW; hoặc cả bộ ghi "SFW-NSFW"
      // thì bản số nhỏ nhất là SFW, các bản sau là NSFW.
      const opts = [...lk.options.values()], named = opts.map(o => o.ks.map(k => namedRate(list[k])).find(Boolean) || null);
      const both = [v3.title, v3.where, lk.dir].some(s => s && /nsfw/i.test(s) && /(^|[^n])sfw/i.test(s));
      const low = Math.min(...opts.map(o => o.num));
      opts.forEach((o, i) => {
        if (named[i]) return;
        const g = named.includes('nsfw') ? 'sfw' : named.includes('sfw') ? 'nsfw' : both ? (o.num === low ? 'sfw' : 'nsfw') : null;
        if (g) o.ks.forEach(k => guess.set(k, g));
      });
    }
    return { looks, lookOf, guess };
  }
  const lookOpt = (lk, k) => { for (const [o, x] of lk.options) if (x.ks.includes(k)) return o; };
  // Bản được dùng ở một chế độ: bản đang chọn nếu hợp, không thì bản đầu tiên hợp. NSFW mà không có bản nào hợp
  // thì giữ bản đang chọn cho đủ hình; SFW thì ẩn hẳn (null).
  function choose(entries, pick, mode, rater) {
    const ok = entries.filter(([, v]) => fits(rater(v), mode)).map(([o]) => o);
    const exact = ok.filter(o => rater(entries.find(e => e[0] === o)[1]) === mode);
    if (ok.includes(pick) && (mode === 'all' || !exact.length || exact.includes(pick))) return pick;
    return exact[0] ?? ok[0] ?? (mode === 'nsfw' ? pick : null);
  }
  // Bản tải lỗi thì bỏ qua, lấy bản kế tiếp.
// Bra_Torso đi với Bra_Pelvis, Panty_Torso đi với Panty_Pelvis: khúc thân trên quyết định, khúc dưới theo.
  function leadOf(lk) {
    if (!lk.fam) return null;
    const near = [...v3.asm.looks.values()].filter(l => l.fam && l.dir.replace(OUT, '') === lk.dir.replace(OUT, ''));
    const lead = near.find(l => /torso|bust|chest/i.test(l.stem)) || near[0]; return lead === lk ? null : lead;
  }
  function lookPick(lk, mode) {
    let ops = [...lk.options].filter(([, x]) => !x.ks.some(k => v3.asm.failed.has(k)));
    const lead = leadOf(lk), id = lead && lookPick(lead, mode), same = id != null ? ops.filter(([, x]) => x.pre === lead.options.get(id).pre) : [];
    if (same.length) ops = same;
    return choose(ops, (lk.by && lk.by[mode]) || lk.pick, mode, x => rateOf(x.ks));
  }
  // Bộ theo thư mục chỉ đổi khi chính tên thư mục con ghi SFW/NSFW.
  const setPick = (st, mode) => choose([...st.options.keys()].map(o => [o, o]), st.pick, mode, nameRate) ?? st.pick;
  // Phần k có hiện ở chế độ mode không.
  function wantOn(k, mode = v3.rate) {
    const a = v3.asm, sk = a.setOf.get(k), lk = a.lookOf.get(k), g = a.groupOf.get(k);
    if (a.hidden.has(k)) return false; // người dùng tự ẩn
    if (a.forced.has(k)) return true; // người dùng tự bật
    if (a.loose.has(k)) return false; // thước đo, đạo cụ chưa đặt vào chỗ
    // Đồ ôm khớp riêng một bản (áo ngực của Torso01) chỉ hiện cùng bản đó.
    const st0 = sk != null && a.sets.get(sk), o0 = st0 && setPick(st0, mode);
    const lent = st0 && optOf(a, k) !== o0 && (st0.lend.get(k) || []).includes(o0);
    const fit = !myRate(k) && !lent && a.fit.get(k);
    if (fit) return [...fit].some(([key, opts]) => {
      const l = a.looks.get(key); if (!l) return false;
      const j = [...l.options.values()][0].ks[0], s = a.setOf.get(j);
      return (s == null || optOf(a, j) === setPick(a.sets.get(s), mode)) && opts.has(lookPick(l, mode));
    });
    if (sk != null) { const st = a.sets.get(sk), o = setPick(st, mode); if (st.lend.has(k) ? !st.lend.get(k).includes(o) : optOf(a, k) !== o) return false; }
    if (lk) return lookOpt(lk, k) === lookPick(lk, mode);
    if (g != null) return choose(a.groups.get(g).map(j => [j, j]), a.pick.get(g), mode, rate) === k;
    if (mode !== 'all' && rate(k)) return rate(k) === mode;
    return ![...a.on.keys()].some(j => j !== k && geoVariant(k, j) && geoFirst(j, k) === j);
  }
  // Cặp _sfw/_nsfw khi hiện tất cả: bản vừa bấm chọn, không thì bản tên ngắn hơn.
  function geoFirst(x, y) {
    const a = v3.asm;
    if (a.rival.get(x) === y) return y;
    if (a.rival.get(y) === x) return x;
    return [x, y].sort((p, q) => v3.list[p].name.length - v3.list[q].name.length || p - q)[0];
  }
  function applyWant() {
    const a = v3.asm; if (!a || !a.viewer) return;
    for (const k of v3.list.keys()) if (a.viewer.has(k)) { const w = wantOn(k); if (a.on.get(k) !== w) setOn(k, w); }
  }
  const rated = () => v3.list.some((f, k) => rate(k));
  function setRate(mode) {
    const a = v3.asm; if (!a) return;
    v3.rate = mode; store.set('dp_rate_mode', mode);
    applyWant();
    buildV3Strip(true); refreshCompare();
    asmStatus(mode === 'all' ? '' : `Đang lọc: ${RATE_NAME[mode]}`);
  }
  // next: 'sfw' | 'nsfw' | 'any' | undefined (tự nhận). Đặt cho cả cặp trái/phải.
  function putRate(k, next) {
    const a = v3.asm; if (!a) return;
    for (const j of [k, twin(k)]) if (j >= 0) { if (next) myRates[v3.list[j].id] = next; else delete myRates[v3.list[j].id]; }
    store.set('dp_rate', myRates);
    applyWant(); buildV3Strip(true); refreshCompare();
    asmStatus(`${bare(v3.list[k])}${twin(k) >= 0 ? ' + ' + bare(v3.list[twin(k)]) : ''}: ${{ sfw: 'SFW', nsfw: 'NSFW', any: 'phần chung' }[next] || 'tự nhận'}`);
  }
  // Bấm nhãn thì mở bảng chọn, không đổi ngay: nhãn nhỏ, rất dễ bấm nhầm rồi mất một phần mà không hiểu vì sao.
  function openRateMenu(btn, k) {
    const same = tagMenu && tagMenu._card === btn; closeTagMenu(); if (same) return;
    const now = myRate(k), m = el('div', { class: 'tagmenu rate-menu', role: 'menu' }, [['sfw', 'Chỉ bản SFW'], ['nsfw', 'Chỉ bản NSFW'], ['any', 'Phần chung (luôn hiện)'], [undefined, 'Tự nhận theo tên']].map(([v, label]) =>
      el('button', { type: 'button', class: now === v ? 'on' : '', role: 'menuitemradio', 'aria-checked': String(now === v), onclick: e => { e.stopPropagation(); closeTagMenu(); putRate(k, v); } }, el('span', { class: 'chk' }), label)));
    m._card = btn; document.body.append(m);
    const r = btn.getBoundingClientRect();
    m.style.top = Math.min(r.bottom + 4, innerHeight - m.offsetHeight - 8) + 'px';
    m.style.left = Math.max(8, Math.min(r.right - m.offsetWidth, innerWidth - m.offsetWidth - 8)) + 'px';
    tagMenu = m;
  }
  function rateBadge(k) {
    const { r, by } = rateInfo(k);
    return el('span', { class: 'rate ' + (r || 'none') + (by === 'me' ? ' me' : ''), onclick: e => { e.stopPropagation(); openRateMenu(e.currentTarget, k); },
      title: ({ me: 'Nhãn bạn đặt', name: 'Nhận theo tên file/thư mục', guess: 'Đoán theo số thứ tự, có thể sai' }[by] || 'Phần chung, luôn hiện') + ' — bấm để đổi' },
      (r ? RATE_NAME[r] : 'chung') + (by === 'guess' ? '?' : ''));
  }
  function useLook(lk, opt) {
    const a = v3.asm, set = (l, id, r) => { l.pick = id; if (r) l.by = { ...l.by, [r]: id }; }; // nhớ riêng bản SFW và bản NSFW
    const { num, ks, pre = '' } = lk.options.get(opt), r = rateOf(ks); set(lk, opt, r);
    const lead = leadOf(lk), cur = lead && lookPick(lead, v3.rate);
    if (lead && (cur == null || lead.options.get(cur).pre !== pre)) { const m = [...lead.options].find(([, x]) => x.pre === pre); if (m) useLook(lead, m[0]); }
    ks.forEach(k => a.hidden.delete(k));
    // Đổi Torso02 ở bộ có áo khoác thì bộ không áo khoác cũng sang Torso02.
    if (!lk.kind) for (const l of a.looks.values()) if (l !== lk && !l.kind && l.stem.toLowerCase() === lk.stem.toLowerCase()) {
      const m = [...l.options].find(([, x]) => x.num === num && (x.pre || '') === pre && rateOf(x.ks) === r); if (m) set(l, m[0], r);
    }
  }
  function chooseLook(lk, opt) { useLook(lk, opt); applyWant(); refreshCompare(); asmStatus('Đang dùng: ' + lk.options.get(opt).label); }
  const lookReady = lk => { const a = v3.asm; return !!a.viewer && [...lk.options.values()].every(o => o.ks.every(k => a.viewer.has(k) || a.failed.has(k))); };
  // Tải đủ một nhóm: gom các bản chồng cùng một chỗ. Bản không chồng với bản nào là mảnh riêng, hiện như phần chung;
  // nếu cùng số với một bản (Torso04_Condom đi với Torso04) thì gắn theo bản đó.
  function settleLook(lk) {
    const a = v3.asm; if (lk.settled || !lookReady(lk)) return;
    lk.settled = true;
    const ops = [...lk.options].map(([id, o]) => ({ id, o, ks: o.ks.filter(k => a.viewer.has(k)) }));
    const live = ops.filter(x => x.ks.length), whole = WHOLE.test(lk.stem);
    const group = new Map(live.map(x => [x, x])), root = x => { while (group.get(x) !== x) x = group.get(x); return x; };
    live.forEach((x, i) => live.slice(i + 1).forEach(y => {
      const { iou, within } = a.viewer.overlap(x.ks, y.ks);
      if (iou >= 0.55 || (whole && within >= 0.9)) group.set(root(y), root(x));
    }));
    const teams = new Map();
    for (const x of live) { const r = root(x); if (!teams.has(r)) teams.set(r, []); teams.get(r).push(x); }
    const many = [...teams.values()].filter(t => t.length > 1), single = [...teams.values()].filter(t => t.length === 1).map(t => t[0]);
    if (many.length === 1 && !single.length) return;
    a.looks.delete(lk.key);
    for (const { o } of ops) o.ks.forEach(k => a.lookOf.delete(k));
    many.forEach((t, i) => {
      const nl = { ...lk, key: i ? `${lk.key}#${i}` : lk.key, options: new Map(t.map(x => [x.id, { ...x.o, ks: [...x.o.ks] }])) };
      if (!nl.options.has(nl.pick)) nl.pick = [...nl.options.keys()][0];
      a.looks.set(nl.key, nl);
      for (const o of nl.options.values()) o.ks.forEach(k => a.lookOf.set(k, nl));
    });
    for (const s of single) {
      const hosts = [...a.looks.values()].filter(l => many.length && l.key.split('#')[0] === lk.key).flatMap(l => [...l.options.values()].filter(o => o.num === s.o.num).map(o => [l, o]));
      if (hosts.length === 1) { const [l, o] = hosts[0]; o.ks.push(...s.o.ks); s.o.ks.forEach(k => a.lookOf.set(k, l)); }
      else s.o.ks.forEach(k => a.guess.delete(k));
    }
    applyWant(); buildV3Strip(true);
  }
  // Tải xong hết: (1) nhận ra phần nguyên khối và các mảnh cắt rời của nó (LegFull ↔ LegPart01 + LegPart02,
  // Base_Full ↔ Base_L + Base_R) — hiện cả hai thì hai màu đè nhau lốm đốm; (2) nhận ra đồ chỉ ôm khớp một bản.
  async function matchParts(tok) {
    const a = v3.asm, vw = a.viewer, ok = () => tok === v3.token && v3.asm === a;
    const all = [...v3.list.keys()].filter(k => vw.has(k)), dir = k => a.dirs[k] || '';
    alignOuter(a, all); setLoose(a, all);
    await settleLimbs(a, all, ok); if (!ok()) return;
    const near = (x, y) => dir(x) === dir(y) || dir(x).startsWith(dir(y) + ' / ') || dir(y).startsWith(dir(x) + ' / ');
    const where = k => a.setOf.has(k) ? a.setOf.get(k) + '|' + optOf(a, k) : '';
    const free = all.filter(k => !a.lookOf.has(k) && !a.groupOf.has(k) && !a.fit.has(k));
    const cov = new Map(), at = (p, f) => cov.get(p + '>' + f) || 0;
    const jobs = free.map(f => [f, free.filter(p => p !== f && where(p) === where(f) && near(p, f) && vw.inside(p, f) >= 0.95)]);
    const tops = [...a.looks.values()].filter(l => BODY.test(l.stem)).flatMap(l => [...l.options].map(([id, o]) => ({ l, id, k: o.ks.length === 1 ? o.ks[0] : null }))).filter(t => t.k != null && vw.has(t.k));
    const worn = free.filter(k => !isBase(v3.list[k]) && !rate(k));
    for (const t of tops) jobs.push([t.k, worn.filter(p => (!where(p) || where(p) === where(t.k)) && vw.inside(p, t.k) >= 0.9)]);
    for (const [f, ps] of jobs) {
      if (!ps.length) continue;
      await sleep(0); if (!ok()) return;
      vw.covers(f, ps).forEach((c, i) => cov.set(ps[i] + '>' + f, c));
    }
    // (1)
    const same = (x, y) => at(x, y) >= 0.8 && at(y, x) >= 0.8, piece = (p, f) => at(p, f) >= 0.8 && !same(p, f);
    const used = new Set();
    for (const f of free.slice().sort((x, y) => vw.triangles(y) - vw.triangles(x))) {
      if (used.has(f)) continue;
      const len = k => v3.list[k].name.length, short = (x, y) => len(x) - len(y) || x - y;
      // Cùng một khối, khác chi tiết nhỏ (Boot_L, Boot_L_WithKey): mỗi bản là một lựa chọn.
      const wholes = [f, ...free.filter(w => w !== f && !used.has(w) && same(w, f))];
      let parts = free.filter(p => !used.has(p) && !wholes.includes(p) && wholes.some(w => piece(p, w)));
      // Chỉ một mảnh mà to gần bằng cả khối (Necklace trong Necklace_Leash) thì cũng là một bản, không phải mảnh cắt.
      if (parts.length === 1) { if (vw.triangles(parts[0]) >= vw.triangles(f) * 0.5) wholes.push(parts[0]); parts = []; }
      // Mảnh có nhiều kiểu (BaseB, BaseB_PropsKey): bộ cắt rời lấy kiểu tên ngắn nhất, kiểu khác thành lựa chọn riêng.
      const byName = parts.slice().sort(short), cut = [], extra = [];
      for (const p of byName) (cut.some(q => same(p, q) || at(q, p) >= 0.8 || at(p, q) >= 0.8) ? extra : cut).push(p);
      if (cut.length === 1) { wholes.push(cut.pop()); }
      wholes.sort(short);
      if (wholes.length < 2 && !cut.length) continue;
      const options = new Map(), add = (id, ks, label) => options.set(id, { ks, num: options.size, label });
      wholes.forEach(w => add('w' + w, [w], bare(v3.list[w])));
      if (cut.length) add('cut', cut.sort((x, y) => x - y), 'Cắt rời');
      extra.forEach(e => add('e' + e, [e], bare(v3.list[e])));
      const lk = { key: 'split ' + f, kind: 'split', stem: bare(v3.list[wholes[0]]), dir: dir(f), options, pick: 'w' + wholes[0], settled: true };
      a.looks.set(lk.key, lk);
      for (const o of options.values()) o.ks.forEach(k => { a.lookOf.set(k, lk); used.add(k); });
    }
    if (mergeBases(a, all, used)) { await sleep(0); if (!ok()) return; }
    // (2) Khớp hẳn với bản này (≥ 30% bề mặt) mà bản khác thì không (dưới 40% mức đó).
    for (const p of worn) {
      if (used.has(p)) continue;
      const c = tops.filter(t => cov.has(p + '>' + t.k)).map(t => ({ ...t, c: at(p, t.k) })), max = Math.max(0, ...c.map(t => t.c));
      if (max < 0.3 || c.length < 2 || !c.some(t => t.c < max * 0.4)) continue;
      const fit = new Map(), hit = c.filter(t => t.c >= max * 0.6);
      for (const t of hit) { if (!fit.has(t.l.key)) fit.set(t.l.key, new Set()); fit.get(t.l.key).add(t.id); }
      if (a.fit.has(p)) continue;
      a.fit.set(p, fit);
      const r = new Set(hit.map(t => rate(t.k))); if (r.size === 1 && [...r][0]) a.guess.set(p, [...r][0]);
    }
    if (!used.size && !a.fit.size && !a.loose.size && !a.outer.size) return;
    applyWant(); buildV3Strip(true); refreshCompare();
  }
  // Bộ ngoài xuất ở gốc toạ độ khác: so các file trùng tên với bộ trong, lệch bao nhiêu thì dời về bấy nhiêu.
  function alignOuter(a, all) {
    const ks = all.filter(k => a.outer.has(k)); if (!ks.length) return;
    const diff = [];
    for (const k of ks) {
      const j = all.find(x => !a.outer.has(x) && bare(v3.list[x]).toLowerCase() === bare(v3.list[k]).toLowerCase() && a.dirs[k].replace(OUT, '') === a.dirs[x]); if (j == null) continue;
      const p = a.viewer.bounds([k]), q = a.viewer.bounds([j]); diff.push([0, 1, 2].map(i => q.min[i] - p.min[i]), [0, 1, 2].map(i => q.max[i] - p.max[i]));
    }
    if (!diff.length) return;
    const by = [0, 1, 2].map(i => diff.map(d => d[i]).sort((x, y) => x - y)[diff.length >> 1]), b = a.viewer.bounds(all), tol = Math.hypot(...[0, 1, 2].map(i => b.max[i] - b.min[i])) * 0.005;
    // Một nửa số mép trở lên phải cùng cho ra độ lệch này thì mới tin.
    const agree = [0, 1, 2].every(i => diff.filter(d => Math.abs(d[i] - by[i]) < tol).length * 2 >= diff.length);
    if (agree && Math.hypot(...by) > tol / 5) a.viewer.shift(ks, by);
  }
  // Đạo cụ mỗi món xuất riêng ở giữa gốc toạ độ (sách, điện thoại, hộp… chồng một đống dưới chân): để ẩn sẵn.
  // Món nào đứng riêng ngoài nhân vật (cái bàn phía trước) thì cất đi khi so sánh SFW | NSFW, kẻo che hết.
  function setLoose(a, all) {
    const by = new Map();
    for (const k of all) if (/(^|[^a-z])(props?|accessor(y|ies))([^a-z]|$)/i.test(a.dirs[k]) && !a.setOf.has(k) && !isBase(v3.list[k])) { if (!by.has(a.dirs[k])) by.set(a.dirs[k], []); by.get(a.dirs[k]).push(k); }
    if (by.size < 3 || [...by.values()].flat().length === all.length) return;
    const b = a.viewer.bounds(all), tol = Math.hypot(...[0, 1, 2].map(i => b.max[i] - b.min[i])) * 0.015;
    const at = [...by.values()].map(ks => { const q = a.viewer.stand(ks.filter(k => !a.loose.has(k))); return { ks, q }; }).filter(x => x.q);
    const near = x => at.filter(y => x.q.every((v, i) => Math.abs(v - y.q[i]) < tol)), best = at.map(near).sort((x, y) => y.length - x.length)[0] || [];
    if (best.length >= 3) {
      for (const { ks } of best) ks.forEach(k => a.loose.add(k));
      a.heap = { at: best[0].q, tol, props: at.filter(x => !best.includes(x)).map(x => x.ks) };
    }
    const prop = new Set([...by.values()].flat()), body = all.filter(k => !prop.has(k) && !a.loose.has(k) && !a.outer.has(k) && !isBase(v3.list[k])); if (!body.length) return;
    for (const { ks } of at) if (!ks.some(k => a.loose.has(k)) && a.viewer.within(ks, body) < 0.5) ks.forEach(k => a.aside.add(k));
    }
  // Nhiều đế chiếm cùng một chỗ (Base và Base_Small): chỉ dùng một. Đế lồng vào nhau (vòng + lõi) thì không đụng nhau nên vẫn hiện cả hai.
  function mergeBases(a, all, used) {
    const ks = all.filter(k => isBase(v3.list[k]) && !a.setOf.has(k) && !a.groupOf.has(k)), units = [];
    for (const k of ks) { const lk = a.lookOf.get(k); if (lk && units.some(u => u.lk === lk)) continue; units.push(lk ? { lk, ks: lk.options.get(lk.pick).ks } : { k, ks: [k] }); }
    const len = u => bare(v3.list[u.ks[0]]).length, team = []; let any = false;
    for (const u of units.sort((x, y) => len(x) - len(y) || x.ks[0] - y.ks[0])) { const t = team.find(t => a.dirs[t[0].ks[0]] === a.dirs[u.ks[0]] && a.viewer.solid(t[0].ks, u.ks) >= 0.5); if (t) t.push(u); else team.push([u]); }
    // Đế cũng xuất ở giữa gốc toạ độ như đống đồ rời: đặt lại dưới chân bàn ghế, mặt đế ngang mặt đất.
    if (a.heap && a.heap.props.length) for (const u of units) {
      const at = a.viewer.stand(u.ks); if (!at.every((v, i) => Math.abs(v - a.heap.at[i]) < a.heap.tol)) continue;
      a.viewer.seat(u.ks, u.lk ? [...new Set([...u.lk.options.values()].flatMap(x => x.ks))] : u.ks, a.heap.props, all.filter(k => a.setOf.has(k) && !a.outer.has(k))); any = true;
    }
    for (const t of team) {
      if (t.length < 2) continue;
      const options = new Map();
      for (const u of t) {
        if (!u.lk) { options.set('w' + u.k, { ks: [u.k], num: options.size, label: bare(v3.list[u.k]) }); continue; }
        a.looks.delete(u.lk.key);
        for (const [id, x] of u.lk.options) options.set(id === 'cut' ? 'cut' + x.ks[0] : id, { ...x, num: options.size, label: id === 'cut' ? u.lk.stem + ' cắt rời' : x.label });
      }
      const lk = { key: 'bases ' + t[0].ks[0], kind: 'bases', stem: 'Đế', dir: a.dirs[t[0].ks[0]], options, pick: [...options.keys()][0], settled: true };
      a.looks.set(lk.key, lk); any = true;
      for (const x of options.values()) x.ks.forEach(k => { a.lookOf.set(k, lk); used.add(k); });
    }
    return any;
  }
  // Bàn tay rời: (a) bộ nào đã đúc liền tay thì thôi cho mượn; (b) Hand_L_Shirt / Hand_L_UnderwearNude cùng một chỗ
  // thì mỗi bản thân chỉ dùng một: áo nào có chữ khớp thì dùng tay đó ("NoShirt" là không có áo), còn lại dùng tay kia.
  async function settleLimbs(a, all, ok) {
    const limb = k => words(v3.list[k].name).some(w => LIMB.test(w)), vw = a.viewer;
    for (const st of a.sets.values()) for (const [k, to] of st.lend) {
      if (!limb(k) || !vw.has(k)) continue;
      const left = [];
      for (const q of to) {
        const body = q === optOf(a, k) ? null : st.options.get(q).find(j => vw.has(j) && BODY.test((kindOf(v3.list[j]) || { noun: stemOf(v3.list[j]) }).noun) && vw.inside(k, j) >= 0.9);
        if (body != null) { await sleep(0); if (!ok()) return; if (vw.covers(body, [k])[0] >= 0.5) continue; }
        left.push(q);
      }
      if (left.length) st.lend.set(k, left); else st.lend.delete(k);
    }
    const hands = all.filter(k => limb(k) && a.setOf.has(k) && !a.lookOf.has(k)), done = new Set();
    const tell = f => words(bare(f).replace(/(No|Without)[_\-\s]?[A-Z][a-z]+/g, '')).filter(w => w.length > 2 && !LIMB.test(w));
    for (const k of hands) {
      if (done.has(k)) continue;
      const team = hands.filter(j => a.dirs[j] === a.dirs[k] && vw.overlap([k], [j]).iou >= 0.55); team.forEach(j => done.add(j));
      const lk = team.length > 1 && [...a.looks.values()].find(l => l.dir === a.dirs[k] && /torso|body|bust|chest/i.test(l.stem)); if (!lk) continue;
      const own = new Map(team.map(j => [j, tell(v3.list[j])])), use = new Map(team.map(j => [j, new Set()])), rest = [];
      const score = (j, x) => own.get(j).filter(w => x.ks.some(t => tell(v3.list[t]).includes(w))).length;
      for (const [id, x] of lk.options) { const best = team.slice().sort((p, q) => score(q, x) - score(p, x))[0]; if (score(best, x)) use.get(best).add(id); else rest.push(id); }
      const spare = team.find(j => !use.get(j).size) ?? team[0]; rest.forEach(id => use.get(spare).add(id));
      for (const [j, ids] of use) a.fit.set(j, new Map([[lk.key, ids]]));
    }
  }
  // So sánh các bản thân: kèm tay đang hiện (dùng chung) vào từng bản. Số đo vẫn là của riêng bản đó.
  const LIMB = /^(fore)?(arm|hand|sleeve)s?$/;
  function sharedLimbs(lk) {
    const a = v3.asm; if (lk.kind || !BODY.test(lk.stem)) return [];
    return [...v3.list.keys()].filter(k => a.on.get(k) && a.lookOf.get(k) !== lk && !isBase(v3.list[k]) && words(v3.list[k].name).some(w => LIMB.test(w)));
  }
  const fitOf = (lk, o) => { const a = v3.asm; return [...a.fit].filter(([k, m]) => !a.hidden.has(k) && [...(m.get(lk.key) || [])].some(id => lk.options.get(id) === o)).map(([k]) => k); };
  const lookUnits = lk => [...lk.options.values()].filter(o => fits(rateOf(o.ks), v3.rate))
    .map(o => ({ ks: [...o.ks, ...sharedLimbs(lk), ...fitOf(lk, o)], own: o.ks, label: o.label + (rateOf(o.ks) ? ' · ' + RATE_NAME[rateOf(o.ks)] : '') }));
  // Cả mô hình (kèm đế đang chọn) ở bản SFW và bản NSFW.
  const rateUnits = () => ['sfw', 'nsfw'].map(m => ({ label: RATE_NAME[m], ks: [...v3.list.keys()].filter(k => wantOn(k, m) && (!v3.asm.aside.has(k) || v3.asm.forced.has(k))) }));
  const sameKs = (x, y) => x.length === y.length && x.every((k, i) => k === y[i]);
  function lookTools(lk) {
    return el('div', { class: 'look' }, el('div', { class: 'glabel', title: 'Các bản thay thế — chỉ hiện một' }, lk.kind && lk.options.has('cut') ? `${lk.stem} · nguyên khối hoặc cắt rời` : `${lk.stem} · chọn 1 trong ${lk.options.size}`),
      !lk.kind && lookUnits(lk).length > 1 ? el('button', { type: 'button', class: 'cmp-btn', 'data-cmp': lk.key, onclick: () => setCompare(v3.asm.cmp !== lk.key && lk.key) }, '') : null);
  }
  function rateBar() {
    const n = { all: v3.list.length, sfw: 0, nsfw: 0 };
    v3.list.forEach((f, k) => { const r = rate(k); if (r) n[r]++; });
    const [x, y] = rateUnits();
    return sec('Lọc nội dung', [
      el('div', { class: 'chips' }, ['all', 'sfw', 'nsfw'].map(m => el('button', { type: 'button', class: 'chip' + (v3.rate === m ? ' on' : ''), 'data-rate': m, 'aria-pressed': String(v3.rate === m), onclick: () => setRate(m) },
        m === 'all' ? 'Tất cả' : RATE_NAME[m], el('small', {}, ` ${n[m]}`)))),
      sameKs(x.ks, y.ks) && v3.asm.cmp !== 'rate' ? null : el('button', { type: 'button', class: 'cmp-btn', 'data-cmp': 'rate', onclick: () => setCompare(v3.asm.cmp !== 'rate' && 'rate') }, ''),
    ], 'rating', 'Phần "chung" luôn hiện. Bấm nhãn trên từng phần để sửa.');
  }

  // ---------- tìm trong cột phần ----------
  function applyFind() {
    const q = fold($('#v3Find').value).split(/[^a-z\d]+/).filter(Boolean), strip = $('#v3Strip');
    let hit = 0; const rows = strip.querySelectorAll('button[data-k]');
    rows.forEach(b => {
      const f = v3.list[+b.dataset.k], hay = fold([f.p, bare(f), isBase(f) ? 'base đế' : ''].join(' '));
      const ok = q.every(w => hay.includes(w));
      b.classList.toggle('nohit', !ok); if (ok) hit++;
    });
    strip.classList.toggle('finding', q.length > 0);
    strip.querySelectorAll('.grp').forEach(g => g.classList.toggle('nohit', q.length > 0 && !g.querySelector('button[data-k]:not(.nohit)')));
    $('#v3FindN').textContent = q.length ? `${hit}/${v3.list.length}` : '';
    $('#v3None').hidden = !q.length || hit > 0;
  }
  const finding = () => !!$('#v3Find').value.trim();
  $('#v3Find').addEventListener('input', () => {
    // Đang tìm thì liệt kê cả các bộ thay thế không được chọn, nên phải dựng lại cột khi bắt đầu/kết thúc tìm.
    if (v3.asm && v3.asm.sets.size && finding() !== !!v3.asm.wide) buildV3Strip(true); else applyFind();
    $('#v3Strip').scrollTop = 0;
  });

  const sec = (label, kids, cls = '', title = '') => el('section', { class: 'grp ' + cls }, el('div', { class: 'glabel', title }, label), kids);
  // Cột bên phải. Khi ghép (v3.asm): bộ thay thế (thư mục) → nhóm phiên bản → phần còn lại.
  function buildV3Strip(grouped = false) {
    const strip = $('#v3Strip'), list = v3.list, a = grouped ? v3.asm : null;
    strip.classList.toggle('asm', !!a);
    strip.classList.toggle('cmp', !!(a && a.cmp));
    if (a) a.wide = finding();
    const top = a ? strip.scrollTop : 0;
    const out = [];
    if (a && rated()) out.push(rateBar());
    // Đế luôn đứng riêng một nhóm ở đầu (đế thuộc bộ thay thế thì nằm trong bộ của nó).
    const bases = freeBases(a), inBase = new Set(bases), tools = baseTools(a);
    if (bases.length || tools.length) out.push(sec(bases.length > 1 ? `Đế (base) · ${bases.length}` : 'Đế (base)',
      [...tools, ...bases.map(k => stripBtn(list[k], k, fullLabel(k)))], 'base'));
    if (!a) {
      // Xem từng phần: chia theo thư mục con nếu có nhiều thư mục.
      const others = list.map((f, k) => k).filter(k => !inBase.has(k));
      const paths = [...new Set(others.map(k => list[k].p || ''))];
      const rows = ks => ks.map(k => stripBtn(list[k], k));
      if (paths.length > 1) for (const pth of paths) out.push(sec(pth || 'Thư mục gốc', rows(others.filter(k => (list[k].p || '') === pth))));
      else if (out.length && others.length) out.push(sec('Phần khác', rows(others), 'rest'));
      else out.push(...rows(others));
    } else {
      // Các phần của một nhóm bản thay thế đứng liền nhau, có tiêu đề và nút so sánh.
      const lookRows = ks => {
        const seen = new Set(), rows = ks.filter(k => !a.lookOf.has(k)).map(k => stripBtn(list[k], k));
        for (const k of ks) { const lk = a.lookOf.get(k); if (!lk || seen.has(lk)) continue; seen.add(lk); rows.push(lookTools(lk), ...[...lk.options.values()].flatMap(o => o.ks).map(j => stripBtn(list[j], j))); }
        return rows;
      };
      for (const [key, st] of a.sets) {
        const chips = el('div', { class: 'chips' }, [...st.options].map(([opt, ks]) =>
          el('button', { type: 'button', class: 'chip' + (opt === setPick(st, v3.rate) ? ' on' : ''), onclick: () => chooseSet(key, opt) }, opt, el('small', {}, ` ${ks.length}`))));
        const rows = a.wide ? [...st.options].flatMap(([opt, ks]) => ks.map(k => stripBtn(list[k], k, `${opt} / ${bare(list[k])}`))) : lookRows(st.options.get(setPick(st, v3.rate)).concat([...st.lend].filter(([k, os]) => os.includes(setPick(st, v3.rate)) && optOf(a, k) !== setPick(st, v3.rate)).map(([k]) => k)));
        out.push(sec(st.label, [chips, ...rows], 'set', 'Các bộ thay thế — chỉ hiện một bộ'));
      }
      for (const [key, ks] of a.groups) if (!inBase.has(ks[0])) out.push(sec(key, ks.map(k => stripBtn(list[k], k, verLabel(list[k].name, key))), 'ver', 'Các phiên bản — chỉ hiện một'));
      for (const lk of a.looks.values()) { const ks = [...lk.options.values()].flatMap(o => o.ks); if (!a.setOf.has(ks[0]) && !inBase.has(ks[0])) out.push(sec(lk.dir || 'Thư mục gốc', lookRows(ks), 'ver')); }
      const rest = list.map((f, k) => (a.setOf.has(k) || a.lookOf.has(k) || a.groupOf.has(k) || inBase.has(k)) ? null : stripBtn(f, k)).filter(Boolean);
      if (rest.length) out.push(sec(out.length ? 'Phần khác' : 'Các phần', rest, 'rest'));
    }
    strip.replaceChildren(...out); strip.scrollTop = top;
    if (a) { strip.querySelectorAll('button[data-k]').forEach(c => paintBtn(+c.dataset.k, c)); paintBases(); }
    const n = list.length;
    $('#v3Side').classList.toggle('one', n < 2);
    $('#v3Find').placeholder = `Tìm trong ${n} phần…`;
    applyFind();
    $('#v3All').hidden = n < 2;
    $('#v3Prev').hidden = $('#v3Next').hidden = n < 2;
    setHref($('#v3Open'), v3.folder ? driveFolderUrl(v3.folder.id) : (list[0] ? driveFileUrl(list[0].id) : null));
  }
  function paintBtn(k, c = stripBtnOf(k)) {
    const a = v3.asm; if (!c || !a) return;
    const loaded = a.viewer && a.viewer.has(k), on = isShown(k);
    c.classList.toggle('sel', a.sel === k);
    c.classList.add('active');
    c.classList.toggle('pending', !loaded && !a.failed.has(k));
    c.classList.toggle('failed', a.failed.has(k));
    c.classList.toggle('off', loaded && !on);
    c.classList.toggle('variant', loaded && !on && (a.rival.has(k) || a.groupOf.has(k) || a.lookOf.has(k) || a.fit.has(k)));
    c.classList.toggle('rout', !fits(rate(k), v3.rate) && !on && a.cmp !== 'rate');
  }
  function markStrip(i) {
    const asm = i === 'all';
    if (asm || $('#v3Strip').classList.contains('asm') || !$('#v3Strip').children.length) buildV3Strip(asm);
    if (asm) return;
    $('#v3Strip').querySelectorAll('button[data-k]').forEach(c => c.classList.toggle('active', +c.dataset.k === i));
    const act = stripBtnOf(i);
    if (act) act.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  }
  const mb = b => (b / 2 ** 20).toFixed(b < 10 * 2 ** 20 ? 1 : 0);
  // "45 × 38 × 120 mm (rộng × sâu × cao)"
  function sizeText(viewer) {
    const v = viewer && viewer.size(); if (!v) return '';
    return mmText(v) + ' (rộng × sâu × cao)';
  }
  async function prepare() {
    if (v3.ctrl) v3.ctrl.abort();
    v3.ctrl = new AbortController();
    try { return await ensureViewer(); }
    catch (e) { v3Msg('Không mở được khung 3D: trình duyệt không hỗ trợ WebGL hoặc không tải được thư viện 3D (' + (e.message || e) + ').', true); return null; }
  }
  async function showStl(i) {
    const n = v3.list.length; if (!n) return;
    v3.index = (i + n) % n;
    v3.asm = null; $('#v3Sync').hidden = true;
    const f = v3.list[v3.index], tok = ++v3.token;
    $('#v3Name').textContent = f.name;
    $('#v3Path').textContent = [v3.title, f.p].filter(Boolean).join(' / ');
    $('#v3Count').textContent = n > 1 ? `${v3.index + 1} / ${n}` : '';
    setHref($('#v3Open'), driveFileUrl(f.id));
    markStrip(v3.index); v3Status('');
    const cached = memBufs.has(stlKey(f));
    v3Msg(cached ? '' : `Đang tải ${f.name}…`);
    const viewer = await prepare(); if (!viewer || tok !== v3.token) return;
    const signal = v3.ctrl.signal;
    if (!cached) {
      viewer.clear(); showPh(null);
      idbGet(thumbKey(f)).then(url => { if (url && tok === v3.token && !$('#v3Msg').hidden) showPh(url); });
    }
    const t0 = performance.now();
    try {
      const buf = await getStl(f, { signal, onProgress: (got, total) => {
        if (tok !== v3.token) return;
        const sec = (performance.now() - t0) / 1000, speed = sec > 0.5 ? ` · ${(got / MB / sec).toFixed(1)} MB/s` : '';
        v3Msg(`Đang tải ${f.name} — ${mb(got)}${total ? ' / ' + mb(total) : ''} MB${speed}`);
      } });
      if (tok !== v3.token) return;
      if (!cached) { v3Msg('Đang dựng mô hình…'); await sleep(16); }
      viewer.clear();
      const tris = viewer.add(buf, 0);
      viewer.frame(); viewer.spin(v3.spin);
      v3Msg(''); showPh(null);
      prefetchNext();
      v3Status(`${sizeText(viewer)} · ${tris.toLocaleString('vi-VN')} tam giác · ${fmtSize(f.size || buf.byteLength)} · kéo để xoay, cuộn để zoom, chuột giữa/phải để dời, nháy đúp để chọn tâm xoay`);
      // Tiện thể lưu ảnh thu nhỏ cho lần sau (nếu chưa có).
      if (!(await idbGet(thumbKey(f)))) STL.thumb(buf).then(url => { idbPut(thumbKey(f), url); thumbMem.set(thumbKey(f), Promise.resolve(url)); }).catch(() => {});
    } catch (e) {
      if (isAbort(e) || tok !== v3.token) return;
      showPh(null);
      v3Msg('Không tải được file: ' + errText(e), true);
    }
  }
  // Tải lần lượt mọi phần và đặt chung một cảnh: file tách từ cùng một mô hình
  // thường giữ nguyên vị trí, nên sẽ thấy cả figure đã ghép.
  // cmp: tải các đế trước, xong thì đặt cạnh nhau luôn.
  const RULER = /^\d+\s*(mm|cm|inch(es)?)$|(^|[_\-\s])(ruler|scale[_\-\s]*(ref|reference))([_\-\s]|$)/i; // que thước "20cm.stl"
  async function assembleAll({ cmp = false } = {}) {
    const list = v3.list, n = list.length; if (!n) return;
    const total = list.reduce((s, f) => s + (f.size || 0), 0);
    if (total > 600 * 2 ** 20 && !confirm(`Ghép ${n} phần sẽ tải khoảng ${fmtSize(total)}. Tiếp tục?`)) return;
    const tok = ++v3.token;
    $('#v3Name').textContent = `Ghép ${n} phần`;
    $('#v3Path').textContent = v3.title || '';
    $('#v3Count').textContent = '';
    const arr = arrange(list), { sets, setOf } = altSets(arr.list);
    const groups = variantGroups(arr.list, setOf);
    const groupOf = new Map(); for (const [key, ks] of groups) ks.forEach(k => groupOf.set(k, key));
    // Mặc định mỗi nhóm hiện bản có số phiên bản nhỏ nhất (v01).
    const pick = new Map([...groups].map(([key, ks]) => [key, ks.slice().sort((a, b) => verOf(list[a].name) - verOf(list[b].name) || a - b)[0]]));
    v3.asm = { on: new Map(), rival: new Map(), hidden: new Set(), forced: new Set(), fit: new Map(), failed: new Set(), viewer: null, groups, groupOf, pick, sets, setOf, dirs: arr.list.map(f => f.p), outer: arr.out, aside: new Set(), heap: null,
      loose: new Set([...list.keys()].filter(k => RULER.test(bare(list[k])))), ...buildLooks(arr.list, sets, setOf, groupOf, arr.pulled) };
    markStrip('all'); v3Status('');
    $('#v3Sync').hidden = !groups.size && !list.some(f => tagOf(f.name));
    const viewer = await prepare(); if (!viewer || tok !== v3.token) return;
    const signal = v3.ctrl.signal;
    viewer.clear(); viewer.spin(v3.spin); showPh(null);
    v3.asm.viewer = viewer;
    // Tải trước các phần sẽ hiện; bản thay thế đang ẩn tải sau.
    const first = new Set(list.keys()); for (const k of [...first]) if (!wantOn(k)) first.delete(k);
    const wantsOn = k => first.has(k);
    const order = list.map((f, k) => k).sort((x, y) => (cmp ? isBase(list[y]) - isBase(list[x]) : 0) || wantsOn(y) - wantsOn(x) || x - y);
    // Tải 3 phần cùng lúc; phần nào xong trước thì đặt vào cảnh trước.
    let done = 0, tris = 0, failed = 0, framed = false;
    const got = new Array(n).fill(0);
    const report = () => { if (tok === v3.token) v3Msg(`Đang ghép ${done}/${n} phần — ${mb(got.reduce((a, b) => a + b, 0))} / ${mb(total)} MB`); };
    const lim = limiter(3);
    await Promise.all(order.map(k => lim(async () => {
      const f = list[k];
      if (tok !== v3.token) return;
      try {
        const buf = await getStl(f, { signal, onProgress: g => { got[k] = g; report(); } });
        if (tok !== v3.token) return;
        got[k] = buf.byteLength;
        tris = viewer.add(buf, k); done++;
        placeVariant(k);
        if (v3.asm.lookOf.has(k)) settleLook(v3.asm.lookOf.get(k));
        paintBases();
        if (cmp && baseReady(v3.asm)) { cmp = false; setCompare(true); }
        if (!v3.asm.cmp && (!framed || done === n || done % 4 === 0)) { viewer.frame(); framed = true; }
        if (isBase(f) && f.size <= 80 * MB) baseThumb(f, k, buf, tok);
        report();
      } catch (e) {
        if (isAbort(e) || tok !== v3.token) return;
        failed++; v3.asm.failed.add(k); if (v3.asm.lookOf.has(k)) { settleLook(v3.asm.lookOf.get(k)); applyWant(); } paintBtn(k); paintBases();
      }
    })));
    if (tok !== v3.token) return;
    // Nhóm mà bản mặc định tải lỗi: hiện bản đầu tiên tải được.
    for (const [, ks] of groups) if (v3.rate === 'all' && !ks.some(k => v3.asm.on.get(k))) { const k = ks.find(x => viewer.has(x)); if (k != null) setOn(k, true); }
    v3Msg('Đang dò phần trùng nhau…'); await sleep(16);
    if (tok !== v3.token) return;
    await matchParts(tok);
    if (tok !== v3.token) return;
    if (!v3.asm.cmp) viewer.frame();
    v3Msg('');
    v3.asm.summary = `Đã ghép ${done}/${n} phần · ${tris.toLocaleString('vi-VN')} tam giác${failed ? ` · ${failed} phần lỗi` : ''}`;
    asmStatus();
  }

  // Ảnh nhỏ của từng đế trong cột, để nhìn là phân biệt được. Vẽ lần lượt cho đỡ khựng.
  let baseThumbQ = Promise.resolve();
  function baseThumb(f, k, buf, tok) {
    baseThumbQ = baseThumbQ.then(async () => {
      const key = thumbKey(f);
      if (tok !== v3.token || await idbGet(key)) return;
      const url = await STL.thumb(buf);
      idbPut(key, url); thumbMem.set(key, Promise.resolve(url));
      const b = tok === v3.token && stripBtnOf(k);
      if (b && !b.querySelector('img')) b.prepend(el('img', { src: url, alt: '' }));
    }).catch(() => {});
  }

  // ---------- bản thay thế ----------
  // Theo tên file: "torsov01", "torso_v02", "R_armv03_fix", "neck"/"neckv02" → nhóm "torso", "r_arm", "neck".
  // Số đứng trần (hair01, toy02) là các mảnh khác nhau, không phải phiên bản.
  function partKey(name) {
    let n = name.replace(/\.stl$/i, '').trim();
    n = n.replace(/([_\-\s]*(fix|fixed|final|edit|new|repair(ed)?)\d*)+$/i, '');
    const m = n.match(/^(.*?[a-z])[_\-\s]*v(?:er)?[_\-\s]?(\d+)[a-z]?$/i);
    if (m) return { key: m[1].replace(/[_\-\s]+$/, '').toLowerCase(), ver: +m[2] };
    return { key: n.replace(/[_\-\s]+$/, '').toLowerCase(), ver: null };
  }
  const verOf = name => { const v = partKey(name).ver; return v == null ? 1 : v; };
  function verLabel(name, key) {
    const v = partKey(name).ver;
    const full = name.replace(/\.stl$/i, '');
    return v == null ? (full.toLowerCase() === key ? 'gốc' : full) : 'v' + String(v).padStart(2, '0') + (/fix/i.test(full) ? ' fix' : '');
  }
  // Nhóm = các file cùng tên gốc, trong đó có ít nhất một file mang số phiên bản (vN). File thuộc bộ thay thế không tính.
  function variantGroups(list, setOf = new Map()) {
    const by = new Map();
    // Head02_v1, Head02_v2, Head03_v1: các đầu khác nhau, để buildLooks gom chung một nhóm.
    const num = f => { const m = bare(f).match(LOOK); return m && { at: (f.p || '') + '|' + stemOf(f).toLowerCase(), n: +m[2] }; }, nums = new Map();
    for (const f of list) { const m = num(f); if (m) { if (!nums.has(m.at)) nums.set(m.at, new Set()); nums.get(m.at).add(m.n); } }
    list.forEach((f, k) => { const m = num(f); if (setOf.has(k) || (m && WHOLE.test(stemOf(f)) && nums.get(m.at).size > 1)) return; const { key, ver } = partKey(f.name); if (!by.has(key)) by.set(key, { ks: [], ver: false }); const g = by.get(key); g.ks.push(k); if (ver != null) g.ver = true; });
    const out = new Map();
    for (const [key, g] of by) if (g.ks.length > 1 && g.ver) out.set(key, g.ks);
    return out;
  }
  // Bộ thay thế theo thư mục: vd. "TORSO VARIANTS/" có "sfwish ver/", "nsfw partial/", "nsfw fully/" — mỗi thư mục con
  // là một bộ thân đầy đủ, chỉ ghép một bộ. Nhận ra khi tên thư mục cha/con có từ kiểu variant/version/sfw…,
  // hoặc các thư mục con cùng chứa một loại phần (cùng có "torso", "neck"…).
  const ALT_WORD = /(variant|version|\bver\b|\bvers?\d|option|\balt\b|altern|choice|style|outfit|cloth|nude|naked|\bn?sfw|nsfw|sfwish|\bopen\b|clos|jacket|armou?r|bikini|swimsuit|\bpose)/i;
  const STOP = new Set(['stl', 'fix', 'fixed', 'final', 'left', 'right', 'part', 'parts', 'alt', 'ver', 'version', 'sfw', 'nsfw', 'new', 'old', 'hollowed', 'out', 'support', 'supported', 'presupported', 'the', 'and', 'for', 'with']);
  const tokens = name => new Set(name.toLowerCase().replace(/\.stl$/, '').replace(/v?\d+/g, ' ').split(/[^a-z]+/).filter(w => w.length >= 3 && !STOP.has(w)));
  // Thư mục chỉ ghi tên bộ phận (Arms, Heads, Base, Props…) là phần dùng chung, không phải bản thay thế.
  // Hai thư mục cùng bộ phận ("Head 1", "Head 2") thì vẫn có thể là bản thay thế.
  const ROLE = /^(bases?|props?|accessor(y|ies)|heads?|faces?|hairs?|arms?|hands?|legs?|foot|feet|torsos?|body|bodies|pelvis|breasts?|characters?|chairs?|machines?|furnitures?|fruits?|books?|weapons?|backgrounds?)$/;
  function sharedDirs(names, parentAlt) {
    const w = names.map(n => fold(n).split(/[^a-z]+/).filter(x => x.length > 1)), key = w.map(x => x.join(' '));
    // "Office Bases" và "Office Props" nằm cạnh "Office Girl": mỗi loại chỉ có một thì đều là phần chung.
    const prop = w.map((x, i) => (!nameRate(names[i]) && !x.some(y => /^(version|ver|vers|variants?)$/.test(y)) && (x.find(y => /^(bases?|props?)$/.test(y)) || '').replace(/s$/, '')) || '');
    return names.filter((n, i) => key.filter(x => x === key[i]).length === 1 && ((!parentAlt && w[i].length && w[i].every(x => ROLE.test(x))) || (prop[i] && prop.filter(x => x === prop[i]).length === 1)));
  }
  // Tay/chân nằm trong thư mục bản này nhưng tên ghi cho bản khác: "01 Skirt Version/Hand_L_UnderwearNude"
  // dùng cho "02 Underwears Version" và "03 Nude Version".
  function lendTo(options, list) {
    const stem = x => x.replace(/s$/, ''), own = new Map([...options.keys()].map(o => [o, words(o).map(stem).filter(x => x.length > 3 && !STOP.has(x) && !ROLE.test(x))]));
    const lend = new Map();
    const isVer = o => /\b(version|ver)\b/i.test(o);
    // Bộ ngoài thiếu khúc nào (chỉ có thân trên, không có váy) thì mượn khúc đó của bộ trong.
    const part = k => { const q = kindOf(list[k]); return (q ? q.noun : stemOf(list[k])).toLowerCase(); };
    for (const [o, ks] of options) {
      const inner = o.endsWith(OUT) && o.slice(0, -OUT.length); if (!inner || !options.has(inner)) continue;
      const has = new Set(ks.map(part)); for (const k of options.get(inner)) if (!has.has(part(k))) lend.set(k, [inner, o]);
    }
    for (const [o, ks] of options) if (isVer(o)) for (const k of ks) {
      const w = words(list[k].name).map(stem); if (!w.some(x => /^(hand|arm|leg|foot|feet|sleeve)$/.test(x))) continue;
      if (own.get(o).some(x => w.includes(x))) continue;
      const to = [...own].filter(([p, x]) => p !== o && p.endsWith(OUT) === o.endsWith(OUT) && isVer(p) && x.some(y => w.includes(y) && !own.get(o).includes(y))).map(([p]) => p);
      if (to.length) lend.set(k, to);
    }
    return lend;
  }
  const sideOnly = (a, b) => a.toLowerCase().replace(/\b(l|r|left|right)\b|[_\-\s]+(l|r)$/g, '').trim() === b.toLowerCase().replace(/\b(l|r|left|right)\b|[_\-\s]+(l|r)$/g, '').trim();
  function altSets(list) {
    const segs = list.map(f => (f.p ? f.p.split(' / ') : []));
    const sets = new Map(), setOf = new Map();
    const maxD = Math.max(0, ...segs.map(x => x.length));
    for (let d = 0; d < maxD; d++) {
      const byQ = new Map();
      list.forEach((f, k) => {
        if (setOf.has(k) || segs[k].length <= d) return;
        const q = segs[k].slice(0, d).join(' / ');
        if (!byQ.has(q)) byQ.set(q, new Map());
        const kids = byQ.get(q); const c = segs[k][d];
        if (!kids.has(c)) kids.set(c, []); kids.get(c).push(k);
      });
      for (const [q, kids] of byQ) {
        const qName = q.split(' / ').pop() || '';
        sharedDirs([...kids.keys()], ALT_WORD.test(qName)).forEach(n => kids.delete(n));
        if (kids.size < 2) continue;
        const names = [...kids.keys()];
        let alt = ALT_WORD.test(qName) || names.filter(n => ALT_WORD.test(n)).length >= 2;
        if (!alt && !names.some((x, i) => names.some((y, j) => i < j && sideOnly(x, y)))) {
          // Cùng loại phần ở ≥ 2 thư mục con (bỏ qua từ có trong quá nửa số file, như tên nhân vật).
          const all = [...kids.values()].flat(), cnt = new Map();
          all.forEach(k => tokens(list[k].name).forEach(w => cnt.set(w, (cnt.get(w) || 0) + 1)));
          const per = [...kids.values()].map(ks => new Set(ks.flatMap(k => [...tokens(list[k].name)]).filter(w => cnt.get(w) <= all.length / 2)));
          alt = per.some((A, i) => per.some((B, j) => i < j && [...A].some(w => B.has(w))));
        }
        if (!alt) continue;
        // Mặc định: bộ nhiều phần nhất (thường là bộ đầy đủ), hoà thì bộ đứng trước.
        const options = new Map([...kids].sort((x, y) => collator.compare(x[0], y[0])));
        const pickOpt = [...options].sort((x, y) => y[1].length - x[1].length)[0][0];
        const key = q || '·';
        sets.set(key, { label: qName || 'Bộ thay thế', options, pick: pickOpt, lend: lendTo(options, list) });
        for (const [opt, ks] of options) ks.forEach(k => setOf.set(k, key));
      }
    }
    return { sets, setOf };
  }
  const optOf = (a, k) => { const st = a.sets.get(a.setOf.get(k)); for (const [opt, ks] of st.options) if (ks.includes(k)) return opt; };
  function chooseSet(key, opt) {
    const a = v3.asm, st = a.sets.get(key); if (!st) return;
    st.pick = opt;
    // Tự chọn bộ khác với bộ lọc thì bỏ lọc, để bấm là thấy.
    if (!fits(nameRate(opt), v3.rate)) { v3.rate = 'all'; store.set('dp_rate_mode', 'all'); }
    st.options.get(opt).forEach(k => a.hidden.delete(k));
    applyWant();
    // Đang so sánh các bản thân của bộ cũ thì chuyển sang so sánh các bản thân của bộ vừa chọn.
    const lk = a.looks.get(a.cmp), of = l => [...l.options.values()][0].ks[0];
    if (lk && a.setOf.get(of(lk)) === key && optOf(a, of(lk)) !== opt) {
      const same = [...a.looks.values()].find(l => l.stem.toLowerCase() === lk.stem.toLowerCase() && a.setOf.get(of(l)) === key && optOf(a, of(l)) === opt);
      if (same && cmpReady(a, same.key)) a.cmp = same.key; else setCompare(false);
    }
    buildV3Strip(true);
    if (a.cmp) refreshCompare(); else if (a.viewer) a.viewer.frame();
    asmStatus(`Đang dùng bộ: ${st.label} / ${opt}`);
  }
  // Không tự ẩn theo vị trí trùng nhau nữa (hay nhầm: mask/head, tóc/đầu, váy/chân). Chỉ ghép cặp khi tên
  // ghi rõ: cùng tên, khác đuôi _sfw / _nsfw (legs_sfw ↔ legs_nsfw).
  const untag = name => name.replace(/\.stl$/i, '').replace(/(^|[_\-\s])n?sfw(?=[_\-\s]|$)/i, '$1').toLowerCase();
  function geoVariant(a, b) {
    const A = v3.list[a].name, B = v3.list[b].name;
    if (v3.asm.groupOf.has(a) || v3.asm.groupOf.has(b) || v3.asm.setOf.has(a) || v3.asm.setOf.has(b) || v3.asm.lookOf.has(a) || v3.asm.lookOf.has(b)) return false;
    const ta = tagOf(A), tb = tagOf(B);
    return !!ta && !!tb && ta !== tb && untag(A) === untag(B);
  }
  function setOn(k, on) {
    const a = v3.asm; a.on.set(k, on); a.viewer.setVisible(k, on);
    paintBtn(k); if (isBase(v3.list[k])) paintBases();
  }
  // Phần mới tải xong.
  function placeVariant(k) {
    const a = v3.asm; if (!a) return;
    if (a.loose.has(k) || a.setOf.has(k) || a.lookOf.has(k) || (v3.rate !== 'all' && rate(k))) { setOn(k, wantOn(k)); return; }
    const key = a.groupOf.get(k);
    if (key != null) {
      const want = a.pick.get(key);
      if (k === want) { a.groups.get(key).forEach(j => { if (j !== k && a.on.get(j)) setOn(j, false); }); setOn(k, true); }
      else setOn(k, false);
      asmStatus(); return;
    }
    const rivals = [...a.on.keys()].filter(j => a.on.get(j) && geoVariant(k, j));
    if (!rivals.length) { setOn(k, true); return; }
    // Giữ bản tên ngắn nhất ("base" hơn "base_castle"), hoà thì bản đứng trước.
    const first = [k, ...rivals].sort((x, y) => v3.list[x].name.length - v3.list[y].name.length || x - y)[0];
    for (const j of [k, ...rivals]) {
      if (j === first) setOn(j, true);
      else { a.rival.set(j, first); setOn(j, false); }
    }
    asmStatus();
  }
  // Chọn bản k trong nhóm của nó (ẩn các bản khác cùng nhóm).
  function chooseInGroup(key, k) {
    const a = v3.asm;
    a.pick.set(key, k); a.hidden.delete(k);
    a.groups.get(key).forEach(j => { if (j !== k) setOn(j, false); });
    if (a.viewer.has(k)) setOn(k, true);
  }
  // Bấm một dòng khi đang ghép: phần đang hiện thì tô sáng (bấm lại thì thôi), phần đang ẩn thì hiện ra rồi tô sáng.
  // Ẩn đi thì bấm chấm tròn đầu dòng. Đang so sánh thì vẫn ở lại màn so sánh.
  function toggleAsm(k) {
    const a = v3.asm; if (!a || !a.viewer || !a.viewer.has(k)) return;
    if (a.sel === k && isShown(k)) return selectPart(null);
    const lk = a.lookOf.get(k);
    if (a.cmp === 'base' && isBase(v3.list[k])) { if (a.setOf.has(k)) chooseSet(a.setOf.get(k), optOf(a, k)); else onlyBase(k); }
    else if (a.cmp && lk && a.cmp === lk.key) chooseLook(lk, lookOpt(lk, k));
    else if (!isShown(k)) { if (a.cmp === 'rate' && a.aside.has(k)) a.forced.add(k); showPart(k); refreshCompare(); }
    selectPart(k);
  }
  function toggleEye(k) {
    const a = v3.asm; if (!a || !a.viewer || !a.viewer.has(k)) return;
    if (a.cmp === 'rate' && a.aside.has(k) && !isShown(k)) a.forced.add(k);
    if (isShown(k)) {
      if (!a.forced.delete(k) || wantOn(k)) a.hidden.add(k);
      setOn(k, false); if (a.sel === k) selectPart(null);
      asmStatus();
    } else showPart(k);
    refreshCompare();
  }
  function showPart(k) {
    const a = v3.asm, key = a.groupOf.get(k);
    a.hidden.delete(k);
    if (a.loose.has(k)) { a.forced.add(k); setOn(k, true); asmStatus(); return; }
    if (a.fit.has(k)) { if (!wantOn(k)) a.forced.add(k); setOn(k, true); asmStatus(); return; }
    if (a.lookOf.has(k) && (!a.setOf.has(k) || setPick(a.sets.get(a.setOf.get(k)), v3.rate) === optOf(a, k))) { chooseLook(a.lookOf.get(k), lookOpt(a.lookOf.get(k), k)); return; }
    if (a.setOf.has(k)) { const sk = a.setOf.get(k), o = optOf(a, k); const now = setPick(a.sets.get(sk), v3.rate); if (now !== o && !(a.sets.get(sk).lend.get(k) || []).includes(now)) { if (a.lookOf.has(k)) useLook(a.lookOf.get(k), lookOpt(a.lookOf.get(k), k)); return chooseSet(sk, o); } setOn(k, true); asmStatus(); return; }
    if (key != null) {
      chooseInGroup(key, k);
      // Đồng bộ phiên bản: các nhóm khác có cùng số vN thì chuyển theo để khớp nối vừa nhau.
      const v = partKey(v3.list[k].name).ver;
      const synced = [];
      if (v3.sync && v != null) for (const [g, ks] of a.groups) {
        if (g === key) continue;
        const m = ks.find(j => partKey(v3.list[j].name).ver === v && a.viewer.has(j));
        if (m != null && !a.on.get(m)) { chooseInGroup(g, m); synced.push(g); }
      }
      asmStatus(synced.length ? `Đã chuyển theo v${String(v).padStart(2, '0')}: ${synced.join(', ')}` : '');
      return;
    }
    geoPick(k);
    // Đồng bộ kiểu: bật legs_nsfw thì dress_sfw / torso_sfw cũng đổi sang bản _nsfw tương ứng.
    const tg = tagOf(v3.list[k].name), synced = [];
    if (v3.sync && tg) for (const j of [...a.on.keys()]) {
      if (!a.on.get(j) || !tagOf(v3.list[j].name) || tagOf(v3.list[j].name) === tg) continue;
      const m = [...a.on.keys()].find(x => !a.on.get(x) && tagOf(v3.list[x].name) === tg && geoVariant(x, j));
      if (m != null) { geoPick(m); synced.push(v3.list[m].name.replace(/\.stl$/i, '')); }
    }
    asmStatus(synced.length ? `Đã chuyển theo ${tg}: ${synced.join(', ')}` : '');
  }
  const tagOf = name => { const m = name.replace(/\.stl$/i, '').match(/(?:^|[_\-\s])(n?sfw)(?=[_\-\s]|$)/i); return m ? m[1].toLowerCase() : null; };
  function geoPick(k) {
    const a = v3.asm;
    for (const j of a.on.keys()) if (j !== k && a.on.get(j) && geoVariant(k, j)) { a.rival.set(j, k); setOn(j, false); }
    a.rival.delete(k); setOn(k, true);
  }
  function asmStatus(extra = '') {
    const a = v3.asm; if (!a) return;
    if (a.cmp && a.cmp !== 'base') return v3Status((extra ? extra + ' · ' : '') + (a.cmp === 'rate' ? 'So sánh cả mô hình bản SFW và NSFW' + ([...a.aside].some(k => !a.forced.has(k) && a.on.get(k)) ? ' (đồ đứng phía ngoài tạm cất, bấm ● để hiện)' : '') : 'So sánh các bản, bấm một bản ở cột phải để dùng') + ' · cùng một tỉ lệ · số đo: rộng × sâu × cao · Esc để quay lại');
    if (a.cmp) return v3Status((extra ? extra + ' · ' : '') + 'So sánh đế, cùng một tỉ lệ · số đo: rộng × sâu × cao · bấm một đế ở cột phải để dùng đế đó · Esc để quay lại');
    const nOff = [...a.on.values()].filter(on => !on).length, nLoose = [...a.loose].filter(k => a.on.has(k) && !a.on.get(k)).length;
    v3Status([a.summary ? sizeText(a.viewer) : '', a.summary || '', extra, nOff ? `${nOff} phần đang ẩn${nLoose ? ` (gồm ${nLoose} thước đo và đồ rời chưa đặt chỗ)` : ''}` : '',
      'Bấm một phần (cột phải hoặc trên mô hình) để tô sáng, bấm bản đang ẩn để đổi · ● ẩn/hiện · 🔍 xem riêng'].filter(Boolean).join(' · '));
  }
  // Mở khung 3D cho cả thư mục (gồm mọi thư mục con). start: danh sách hiện ngay trong lúc dò.
  async function openStlFolder(id, name, { start = null, startIndex = 0, assemble = false } = {}) {
    const pv = pvMem.get(id) || {};
    if (!start) start = assemble ? [] : (pv.stl ? [pv.stl] : []);
    const token = openStl(start, assemble ? 0 : startIndex, { title: name, folder: { id, name }, status: 'Đang tìm tất cả file STL trong thư mục và thư mục con…' });
    if (!start.length || assemble) v3Msg('Đang tìm file STL trong cả thư mục con…');
    try {
      const r = await findImages(id, FULL, {});
      if (v3.session !== token) return;
      const list = sortStls(r.stls);
      if (!list.length) { v3Msg('Thư mục này không có file STL.', true); return; }
      if (assemble) { v3.list = list; buildV3Strip(); assembleAll(); return; }
      const curId = v3.list[v3.index] && v3.list[v3.index].id;
      v3.list = list; buildV3Strip();
      const keep = list.findIndex(x => x.id === curId);
      if (keep >= 0) { v3.index = keep; markStrip(keep); $('#v3Count').textContent = `${keep + 1} / ${list.length}`; v3Status(''); }
      else showStl(Math.max(0, list.indexOf(pickStl(list))));
    } catch (e) {
      if (v3.session === token) v3Status('Lỗi: ' + errText(e));
    }
  }
  $('#v3Close').onclick = closeStlUI;
  $('#v3Strip').addEventListener('scroll', closeTagMenu, { passive: true });
  $('#v3Prev').onclick = () => showStl(v3.index - 1);
  $('#v3Next').onclick = () => showStl(v3.index + 1);
  $('#v3All').onclick = () => assembleAll();
  $('#v3Reset').onclick = () => { if (!v3.viewer) return; if (v3.asm) v3.viewer.frame(); else v3.viewer.reset(); };
  $('#v3Sync').onclick = () => { v3.sync = !v3.sync; store.set('dp_sync', v3.sync); $('#v3Sync').classList.toggle('on', v3.sync); $('#v3Sync').title = syncTitle(); };
  const syncTitle = () => v3.sync ? 'Đồng bộ phiên bản: BẬT — chọn v02 (hoặc _nsfw) ở một phần thì các phần cùng loại cũng chuyển theo' : 'Đồng bộ phiên bản: TẮT — tự phối từng phần';
  $('#v3Sync').classList.toggle('on', v3.sync); $('#v3Sync').title = syncTitle();
  // ⇅: đổi chiều đứng khi mô hình bị nằm/ngược (tự nhận → Z lên → Y lên → … → tự nhận).
  const UP_ORDER = [null, '-z', '-y', '-x', '+z', '+y', '+x'];
  const UP_NAME = { '-z': 'Z hướng lên', '-y': 'Y hướng lên', '-x': 'X hướng lên', '+z': 'Z hướng xuống', '+y': 'Y hướng xuống', '+x': 'X hướng xuống' };
  $('#v3Up').onclick = () => {
    const vw = v3.viewer; if (!vw) return;
    const next = UP_ORDER[(UP_ORDER.indexOf(vw.manual) + 1) % UP_ORDER.length];
    vw.setDown(next);
    paintBases();
    v3Status((next ? `Chiều đứng: ${UP_NAME[next]} (bấm ⇅ tiếp để đổi)` : `Chiều đứng: tự nhận (${UP_NAME[vw.down] || ''})`) + (v3.asm && v3.asm.cmp ? '' : ' · ' + sizeText(vw)));
  };
  $('#v3Spin').onclick = () => { v3.spin = !v3.spin; store.set('dp_spin', v3.spin); if (v3.viewer) v3.viewer.spin(v3.spin); $('#v3Spin').classList.toggle('on', v3.spin); };
  $('#v3Spin').classList.toggle('on', v3.spin);
  document.addEventListener('keydown', e => {
    if (v3El.hidden) return;
    if (e.target.id === 'v3Find') {
      if (e.key !== 'Escape') return;
      if (e.target.value) { e.target.value = ''; e.target.dispatchEvent(new Event('input')); } else e.target.blur();
      e.preventDefault(); return;
    }
    if (e.key === 'Escape' && tagMenu) closeTagMenu();
    else if (e.key === 'Escape' && v3.asm && v3.asm.cmp) setCompare(false);
    else if (e.key === 'Escape') closeStlUI();
    else if (e.key === 'ArrowLeft') showStl(v3.index - 1);
    else if (e.key === 'ArrowRight') showStl(v3.index + 1);
  });

  // ---------- zoom ảnh ----------
  const zm = { s: 1, x: 0, y: 0 };
  const ZMAX = 10;
  function zoomApply(anim) {
    lbImg.classList.toggle('anim', !!anim);
    lbImg.style.transform = zm.s === 1 ? '' : `translate(${zm.x}px, ${zm.y}px) scale(${zm.s})`;
    lbImg.classList.toggle('zoomed', zm.s > 1);
    $('#lbZoomFit').textContent = Math.round(zm.s * 100) + '%';
  }
  function zoomClamp() {
    // Không cho kéo ảnh ra hẳn ngoài khung.
    const w = lbImg.offsetWidth, h = lbImg.offsetHeight;
    zm.x = Math.min(0, Math.max(w - w * zm.s, zm.x));
    zm.y = Math.min(0, Math.max(h - h * zm.s, zm.y));
  }
  function zoomReset(anim = true) { zm.s = 1; zm.x = 0; zm.y = 0; zoomApply(anim); }
  // Zoom tới mức ns, giữ nguyên điểm (cx, cy) trên màn hình.
  function zoomAt(cx, cy, ns, anim) {
    ns = Math.min(ZMAX, Math.max(1, ns));
    if (ns === 1) return zoomReset(anim);
    const r = lbImg.getBoundingClientRect(), bx = r.left - zm.x, by = r.top - zm.y;
    const px = (cx - bx - zm.x) / zm.s, py = (cy - by - zm.y) / zm.s;
    zm.x = cx - bx - ns * px; zm.y = cy - by - ns * py; zm.s = ns;
    zoomClamp(); zoomApply(anim);
  }
  const zoomCenter = (f) => { const r = lbImg.getBoundingClientRect(); zoomAt(r.left + r.width / 2, r.top + r.height / 2, zm.s * f, true); };
  $('#lbZoomIn').onclick = () => zoomCenter(1.5);
  $('#lbZoomOut').onclick = () => zoomCenter(1 / 1.5);
  $('#lbZoomFit').onclick = () => zoomReset();
  $('.lb-stage', lbEl).addEventListener('wheel', e => {
    if (lbImg.hidden) return;
    e.preventDefault();
    zoomAt(e.clientX, e.clientY, zm.s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018)));
  }, { passive: false });
  lbImg.addEventListener('dblclick', e => { if (zm.s > 1) zoomReset(); else zoomAt(e.clientX, e.clientY, 2.5, true); });
  // Kéo bằng chuột / một ngón khi đã zoom; hai ngón để zoom.
  const pts = new Map(); let pinch = null, drag = null;
  lbImg.addEventListener('pointerdown', e => {
    if (e.button > 1) return;
    e.preventDefault(); lbImg.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, s: zm.s }; drag = null;
    } else if (pts.size === 1) drag = { x: e.clientX, y: e.clientY, zx: zm.x, zy: zm.y, moved: false };
  });
  lbImg.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pts.size === 2) {
      const [a, b] = [...pts.values()];
      zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, pinch.s * Math.hypot(a.x - b.x, a.y - b.y) / pinch.d);
    } else if (drag && zm.s > 1) {
      zm.x = drag.zx + e.clientX - drag.x; zm.y = drag.zy + e.clientY - drag.y;
      if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 3) drag.moved = true;
      lbImg.classList.add('dragging'); zoomClamp(); zoomApply(false);
    }
  });
  let dragged = false;
  const ptrEnd = e => {
    if (drag) dragged = drag.moved;
    pts.delete(e.pointerId); lbImg.classList.remove('dragging');
    if (pts.size < 2) pinch = null;
    if (!pts.size) drag = null;
  };
  lbImg.addEventListener('pointerup', ptrEnd);
  // Bấm vào phần viền tối quanh ảnh (ngoài hình) thì đóng ảnh.
  lbImg.addEventListener('click', e => {
    if (dragged) { dragged = false; return; }
    const r = lbImg.getBoundingClientRect(), iw = lbImg.naturalWidth, ih = lbImg.naturalHeight;
    if (!iw || !ih) return;
    const k = Math.min(r.width / iw, r.height / ih), cw = iw * k, ch = ih * k;
    const x0 = r.left + (r.width - cw) / 2, y0 = r.top + (r.height - ch) / 2;
    if (e.clientX < x0 || e.clientX > x0 + cw || e.clientY < y0 || e.clientY > y0 + ch) closeLightboxUI();
  });
  lbImg.addEventListener('pointercancel', ptrEnd);
  window.addEventListener('resize', () => { if (!lbEl.hidden) zoomReset(false); });

  $('#lbClose').onclick = closeLightboxUI;
  $('#lbPrev').onclick = () => show(lb.index - 1);
  $('#lbNext').onclick = () => show(lb.index + 1);
  $('#lbGo').onclick = () => { const f = lb.folder; closeLightbox(); if (f) go([...state.path, f.id]); };
  lbEl.addEventListener('click', e => { if (e.target.classList.contains('lb-stage')) closeLightboxUI(); });
  document.addEventListener('keydown', e => {
    if (lbEl.hidden) return;
    if (e.key === 'Escape') closeLightboxUI();
    else if (e.key === 'ArrowLeft') show(lb.index - 1);
    else if (e.key === 'ArrowRight') show(lb.index + 1);
    else if (e.key === '+' || e.key === '=') zoomCenter(1.5);
    else if (e.key === '-' || e.key === '_') zoomCenter(1 / 1.5);
    else if (e.key === '0') zoomReset();
  });
  // Vuốt ngang để đổi ảnh — chỉ khi chưa zoom và chỉ một ngón.
  let tx = null;
  lbEl.addEventListener('touchstart', e => { tx = zm.s === 1 && e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
  lbEl.addEventListener('touchmove', e => { if (e.touches.length > 1 || zm.s > 1) tx = null; }, { passive: true });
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
  // Ẩn (làm mờ) ảnh xem trước của thư mục/ảnh trong lưới; nhớ trên máy này.
  const EYE = '<svg viewBox="0 0 24 24"><path d="M12 5C6.5 5 2.7 9.2 1.5 12c1.2 2.8 5 7 10.5 7s9.3-4.2 10.5-7C21.3 9.2 17.5 5 12 5zm0 11.5a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9zm0-2.3a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4z"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24"><path d="M2.3 3.7 3.7 2.3l18 18-1.4 1.4-3.4-3.4A11.6 11.6 0 0 1 12 19C6.5 19 2.7 14.8 1.5 12a13 13 0 0 1 4.2-5.1L2.3 3.7zm5.8 5.8a4.5 4.5 0 0 0 6.4 6.4l-1.6-1.6a2.2 2.2 0 0 1-3.2-3.2L8.1 9.5zM12 5c5.5 0 9.3 4.2 10.5 7a13 13 0 0 1-3 4.1l-3.1-3.1a4.5 4.5 0 0 0-5.4-5.4L8.6 5.5A11 11 0 0 1 12 5z"/></svg>';
  function applyHidePrev(on) {
    document.body.classList.toggle('hide-prev', on);
    const b = $('#hidePrevBtn');
    b.classList.toggle('on', on);
    b.innerHTML = on ? EYE_OFF : EYE;
    b.title = on ? 'Đang ẩn ảnh xem trước — bấm để hiện lại' : 'Ẩn ảnh xem trước (làm mờ ảnh trong các ô)';
  }
  applyHidePrev(!!store.get('dp_hideprev', false));
  $('#hidePrevBtn').onclick = () => { const on = !document.body.classList.contains('hide-prev'); store.set('dp_hideprev', on); applyHidePrev(on); };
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
  $('#tagFilter').addEventListener('change', () => { if (state.view && state.items.length) renderGrid(); });
  scheduleRenew();
  document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - tagSync.last > 30e3) syncTags(); });
  Promise.all([vault.load().catch(() => {}), Local.load()]).finally(() => { updateKeyBtn(); route(); syncTags(); });
})();
