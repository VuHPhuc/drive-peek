'use strict';
/* So file trên Drive với file trên máy để biết trên Drive bỏ được gì. Chỉ đọc, không xoá gì.
   Hai file chỉ được coi là trùng khi giống hệt từng byte (cùng dung lượng và cùng MD5), không xét tên. */
window.Dups = (() => {
  const FOLDER = 'application/vnd.google-apps.folder';
  // Thư mục do ứng dụng Google Drive đồng bộ: xoá trên Drive là mất luôn ở đây, nên không được tính là "bản trên máy".
  const SYNCED = /^(my drive|drive của tôi|google ?drive)$/i;
  const Local = window.LocalFS;

  async function walk(roots, signal, tick) {
    const bySize = new Map(), skipped = []; let count = 0, failed = 0;
    async function dir(id, name) {
      if (signal.aborted) return;
      if (SYNCED.test(name.normalize())) { skipped.push(Local.path(id)); return; }
      let kids;
      try { kids = await Local.list(id); } catch { failed++; return; }
      const subs = [];
      for (const f of kids) {
        if (f.mimeType === FOLDER && !f.zip) { subs.push(f); continue; }
        if (f.size == null) { failed++; continue; }
        count++;
        if (!bySize.has(f.size)) bySize.set(f.size, []);
        bySize.get(f.size).push(f);
      }
      tick(count);
      await Promise.all(subs.map(f => dir(f.id, f.name)));
    }
    for (const r of roots) await dir(r.id, r.name);
    return { bySize, count, failed, skipped };
  }

  // Một worker, làm từng file một. Bấm dừng thì tắt hẳn worker.
  function hasher(url, signal, onRead) {
    let w = null, stop = null;
    signal.addEventListener('abort', () => { if (w) w.terminate(); if (stop) stop(new DOMException('aborted', 'AbortError')); }, { once: true });
    return {
      md5: file => new Promise((res, rej) => {
        if (signal.aborted) return rej(new DOMException('aborted', 'AbortError'));
        if (!w) w = new Worker(url);
        stop = rej;
        w.onmessage = ({ data }) => { if (data.read) onRead(data.read); else if (data.md5) res(data.md5); else rej(new Error(data.error)); };
        w.onerror = e => { w.terminate(); w = null; rej(new Error(e.message || 'worker')); };
        w.postMessage(file);
      }),
      close() { if (w) w.terminate(); },
    };
  }

  // drive: file/thư mục của người dùng. known: { id: [dung lượng, giờ sửa, md5] } từ lần dò trước (được cập nhật tại chỗ).
  // Trả về match: Map<id trên Drive, id trên máy>. Bấm dừng giữa chừng thì trả về phần đã đối chiếu xong.
  async function compare({ drive, roots, known, signal, progress, worker }) {
    const want = new Map();
    for (const f of drive) if (f.md5Checksum) { const n = +f.size; if (!want.has(n)) want.set(n, []); want.get(n).push(f); }
    const disk = await walk(roots, signal, n => progress({ step: 'walk', count: n }));
    const groups = []; let total = 0, read = 0;
    for (const [size, list] of disk.bySize) {
      const ds = want.get(size); if (!ds) continue;
      const names = new Set(ds.map(f => f.name.normalize().toLowerCase()));
      const same = f => names.has(f.name.normalize().toLowerCase());
      groups.push({ size, ds, list: [...list].sort((a, b) => same(b) - same(a)) }); // cùng tên thì thử trước
      total += size * list.length;
    }
    groups.sort((a, b) => b.size - a.size);
    const match = new Map(); let failed = disk.failed;
    const show = () => progress({ step: 'hash', read, total, found: match.size });
    show();
    async function run() {
      const h = hasher(worker, signal, n => { read += n; show(); });
      try {
        while (groups.length && !signal.aborted) {
          const g = groups.shift(), left = new Set(g.ds.map(f => f.md5Checksum));
          for (const [i, f] of g.list.entries()) {
            if (!left.size) { read += g.size * (g.list.length - i); show(); break; }
            const before = read, k = known[f.id]; let sum = null;
            if (k && k[0] === f.size && k[1] === f.modifiedTime) sum = k[2];
            else {
              try { sum = await h.md5(await Local.file(f.id)); known[f.id] = [f.size, f.modifiedTime, sum]; }
              catch (e) { if (signal.aborted) return; failed++; }
            }
            if (read === before) { read += g.size; show(); }
            if (sum && left.delete(sum)) { for (const d of g.ds) if (d.md5Checksum === sum) match.set(d.id, f.id); show(); }
          }
        }
      } finally { h.close(); }
    }
    await Promise.all([run(), run()]); // hai luồng: nhanh trên SSD mà ổ cứng quay vẫn chịu được
    return { match, count: disk.count, failed, skipped: disk.skipped, stopped: signal.aborted };
  }

  // Gom kết quả: thư mục mà mọi file bên trong đều đã có trên máy, rồi tới các file lẻ.
  // blocked: thư mục có thứ khác bên trong (file của người khác, lối tắt…) nên không được coi là đủ.
  function group(drive, match, blocked = new Set()) {
    const dirs = new Map(), files = [];
    for (const f of drive) if (f.mimeType === FOLDER) dirs.set(f.id, { f, subs: [], files: [] });
    const up = f => dirs.get((f.parents || [])[0]);
    for (const f of drive) {
      const p = up(f);
      if (f.mimeType === FOLDER) { if (p) p.subs.push(dirs.get(f.id)); } else { files.push(f); if (p) p.files.push(f); }
    }
    const sum = d => {
      if (d.n != null) return d;
      d.n = 0; d.bytes = 0; d.ids = [d.f.id]; d.full = !blocked.has(d.f.id) && !!(d.f.parents || []).length;
      for (const f of d.files) { d.n++; d.bytes += +f.size || 0; if (!match.has(f.id)) d.full = false; }
      for (const s of d.subs) { sum(s); d.n += s.n; d.bytes += s.bytes; d.ids = d.ids.concat(s.ids); if (!s.full && (s.n || blocked.has(s.f.id))) d.full = false; }
      if (!d.n) d.full = false;
      return d;
    };
    dirs.forEach(sum);
    const covered = f => { for (let p = up(f); p; p = up(p.f)) if (p.full) return true; return false; };
    const where = f => { const out = []; for (let p = up(f); p; p = up(p.f)) if ((p.f.parents || []).length) out.unshift(p.f.name); return ['Drive của tôi', ...out].join(' / '); };
    const big = (a, b) => b.bytes - a.bytes;
    return {
      folders: [...dirs.values()].filter(d => d.full && !covered(d.f)).map(d => ({ id: d.f.id, name: d.f.name, n: d.n, bytes: d.bytes, ids: d.ids, where: where(d.f) })).sort(big),
      files: files.filter(f => match.has(f.id) && !covered(f)).map(f => ({ id: f.id, name: f.name, bytes: +f.size || 0, where: where(f), at: match.get(f.id) })).sort(big),
      bytes: files.reduce((s, f) => s + (match.has(f.id) ? +f.size || 0 : 0), 0), n: files.filter(f => match.has(f.id)).length,
    };
  }
  return { compare, group };
})();
