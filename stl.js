'use strict';
/* STL 3D cho Drive Peek: khung xem xoay/zoom được và ảnh thu nhỏ.
   three.js chỉ được tải (qua import map trong index.html) khi thật sự cần. */
window.STL = (() => {
  let libP = null;
  const lib = () => libP || (libP = Promise.all([
    import('three'),
    import('three/addons/loaders/STLLoader.js'),
    import('three/addons/controls/OrbitControls.js'),
  ]).then(([THREE, a, b]) => ({ THREE, STLLoader: a.STLLoader, OrbitControls: b.OrbitControls }))
    .catch(e => { libP = null; throw e; }));

  // Màu nhạt cho từng phần khi ghép nhiều file.
  const PALETTE = [0xc9d1dc, 0xe3bfae, 0xa9d3c3, 0xdccb9f, 0xc8b5de, 0xa9c8e4, 0xe4abc4, 0xcbdcab, 0xe0c9a6, 0xb4d6dc];

  function parse(L, buf) {
    const g = new L.STLLoader().parse(buf);
    // Nhiều phần mềm xuất STL để trống pháp tuyến (toàn số 0), dùng nguyên thì mô hình đen thui: tính lại từ các mặt.
    const N = g.attributes.normal && g.attributes.normal.array;
    let ok = !!N;
    for (let i = 0; ok && i < N.length; i += 9) ok = N[i] * N[i] + N[i + 1] * N[i + 1] + N[i + 2] * N[i + 2] > 0.25;
    if (!ok) g.computeVertexNormals();
    return g;
  }
  // Tìm "đáy": mặt phẳng lớn nhất nằm sát một mặt của khối bao (đáy đế, mặt cắt phẳng).
  // Trả về { dir: '-z' | '+y' | …, frac } — frac = diện tích mặt phẳng / diện tích mặt khối bao.
  const DIRS = ['-z', '+z', '-y', '+y', '-x', '+x'];
  function flatBottom(g) {
    g.computeBoundingBox();
    const bb = g.boundingBox, mn = [bb.min.x, bb.min.y, bb.min.z], mx = [bb.max.x, bb.max.y, bb.max.z];
    const size = [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]];
    const tol = size.map(v => v * 0.006 + 1e-6);
    const area = { '-x': 0, '+x': 0, '-y': 0, '+y': 0, '-z': 0, '+z': 0 };
    const P = g.attributes.position.array, AX = ['x', 'y', 'z'];
    const n = g.index ? 0 : P.length / 9;
    for (let t = 0; t < n; t++) {
      const o = t * 9;
      const ux = P[o + 3] - P[o], uy = P[o + 4] - P[o + 1], uz = P[o + 5] - P[o + 2];
      const vx = P[o + 6] - P[o], vy = P[o + 7] - P[o + 1], vz = P[o + 8] - P[o + 2];
      const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
      const len = Math.hypot(cx, cy, cz); if (!len) continue;
      const c = [Math.abs(cx), Math.abs(cy), Math.abs(cz)];
      const k = c[0] > c[1] ? (c[0] > c[2] ? 0 : 2) : (c[1] > c[2] ? 1 : 2);
      if (c[k] < 0.98 * len) continue;
      const a = P[o + k], b = P[o + 3 + k], d = P[o + 6 + k];
      if (Math.abs(a - mn[k]) < tol[k] && Math.abs(b - mn[k]) < tol[k] && Math.abs(d - mn[k]) < tol[k]) area['-' + AX[k]] += len / 2;
      else if (Math.abs(a - mx[k]) < tol[k] && Math.abs(b - mx[k]) < tol[k] && Math.abs(d - mx[k]) < tol[k]) area['+' + AX[k]] += len / 2;
    }
    let best = null, frac = 0;
    for (const dir of DIRS) {
      const k = AX.indexOf(dir[1]);
      const face = size[(k + 1) % 3] * size[(k + 2) % 3] || 1;
      const f = area[dir] / face;
      if (f > frac) { frac = f; best = dir; }
    }
    return { dir: best, frac, area: best ? area[best] : 0 };
  }
  const dirVec = (THREE, dir) => new THREE.Vector3(dir[1] === 'x' ? 1 : 0, dir[1] === 'y' ? 1 : 0, dir[1] === 'z' ? 1 : 0).multiplyScalar(dir[0] === '-' ? 1 : -1);
  // Xoay mô hình để hướng "đáy" quay xuống dưới (-Y của three.js). Mặc định file Z hướng lên.
  function orient(L, s, down) {
    const { THREE } = L;
    const from = dirVec(THREE, down).negate(); // vector chỉ xuống trong toạ độ file
    s.model.quaternion.setFromUnitVectors(from, new THREE.Vector3(0, -1, 0));
    s.down = down;
  }
  const pickDown = (scores, hint) => {
    // Đáy phải đủ lớn (≥ 12% mặt khối bao) mới tin; không thì dùng chiều đã nhận trước đó, hoặc Z hướng lên.
    const good = scores.filter(x => x && x.dir && x.frac >= 0.12).sort((a, b) => b.area - a.area);
    return good.length ? good[0].dir : (hint || '-z');
  };
  function material(L, i) {
    return new L.THREE.MeshStandardMaterial({ color: PALETTE[i % PALETTE.length], roughness: 0.55, metalness: 0.05 });
  }
  // Ánh sáng gắn theo camera để mặt đang nhìn luôn sáng.
  function setupScene(L) {
    const { THREE } = L;
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(32, 4 / 3, 0.1, 1e6);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x3a3f4a, 1.15));
    const key = new THREE.DirectionalLight(0xffffff, 1.9); key.position.set(0.6, 0.9, 1);
    const rim = new THREE.DirectionalLight(0xffffff, 0.7); rim.position.set(-1, 0.3, -0.6);
    camera.add(key, rim); scene.add(camera);
    // File STL thường dựng trục Z hướng lên; three.js dùng Y hướng lên (sẽ chỉnh lại theo đáy tìm được).
    const model = new THREE.Group(); model.rotation.x = -Math.PI / 2;
    const holder = new THREE.Group(); holder.add(model); scene.add(holder);
    return { scene, camera, model, holder };
  }
  // Đặt mô hình vào giữa và lùi camera cho vừa khung (nhìn chéo 3/4 từ phía trước).
  // keep: chỉ đặt lại vào giữa, không đụng tới camera (trừ khi khối to nhỏ khác hẳn, kẻo tràn khung).
  function frame(L, s, aspect, controls, row = false, keep = false) {
    const { THREE } = L;
    s.holder.position.set(0, 0, 0);
    s.holder.updateMatrixWorld(true);
    // Chỉ căn theo các phần đang hiện (phần ẩn — bản thay thế — không làm lệch khung).
    const box = new THREE.Box3();
    s.model.children.forEach(m => { if (m.visible) box.expandByObject(m); });
    if (box.isEmpty()) box.setFromObject(s.holder);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
    s.holder.position.copy(center).negate();
    if (keep && Math.abs(size.length() / s.span - 1) < 0.15) return;
    s.span = size.length();
    const vfov = s.camera.fov * Math.PI / 180;
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * aspect);
    const radius = size.length() / 2;
    let dist = radius / Math.sin(Math.min(vfov, hfov) / 2) * 0.92;
    const dir = (row ? new THREE.Vector3(0, 0.6, 1) : new THREE.Vector3(0.45, 0.25, 1)).normalize();
    if (row) {
      // Hàng so sánh rất dẹt: lùi vừa đủ để cả 8 góc khối bao nằm trong khung, chừa chỗ cho tên.
      const right = new THREE.Vector3(1, 0, 0), up = new THREE.Vector3().crossVectors(dir, right), p = new THREE.Vector3();
      dist = 0;
      for (let i = 0; i < 8; i++) {
        p.set(i & 1 ? size.x : -size.x, i & 2 ? size.y : -size.y, i & 4 ? size.z : -size.z).multiplyScalar(0.5);
        dist = Math.max(dist, p.dot(dir) + 1.18 * Math.max(Math.abs(p.dot(right)) / Math.tan(hfov / 2), Math.abs(p.dot(up)) / Math.tan(vfov / 2)));
      }
    }
    s.camera.position.copy(dir.multiplyScalar(dist));
    s.camera.near = dist / 200; s.camera.far = dist * 50;
    s.camera.aspect = aspect; s.camera.updateProjectionMatrix();
    s.camera.lookAt(0, 0, 0);
    if (controls) { controls.target.set(0, 0, 0); controls.update(); controls.saveState(); }
  }
  function disposeModel(s) {
    for (const m of [...s.model.children]) { m.geometry.dispose(); m.material.dispose(); s.model.remove(m); }
  }
  const triCount = g => (g.index ? g.index.count : g.attributes.position.count) / 3;

  // ---------- khung xem tương tác ----------
  async function viewer(host) {
    const L = await lib(); const { THREE } = L;
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    host.append(renderer.domElement);
    const s = setupScene(L);
    const controls = new L.OrbitControls(s.camera, renderer.domElement);
    controls.enableDamping = true; controls.dampingFactor = 0.12; controls.autoRotateSpeed = 2.2;
    // Không cho camera chạm đúng đỉnh/đáy: ở đó kéo ngang sẽ làm hình xoay tròn như bị nghiêng.
    controls.minPolarAngle = 0.12; controls.maxPolarAngle = Math.PI - 0.12;
    // Cuộn thì zoom về phía con trỏ (tâm xoay đi theo chỗ đang nhìn); giữ chuột giữa hoặc chuột phải để dời
    // khung lên/xuống/ngang khi đã zoom sâu quá; nháy đúp vào mô hình để lấy điểm đó làm tâm xoay.
    controls.zoomToCursor = true;
    controls.screenSpacePanning = true;
    controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };
    // Chặn chế độ cuộn tự động của trình duyệt (biểu tượng ⊕) khi bấm chuột giữa lên khung 3D.
    renderer.domElement.addEventListener('mousedown', e => { if (e.button === 1) e.preventDefault(); });
    renderer.domElement.addEventListener('auxclick', e => { if (e.button === 1) e.preventDefault(); });
    const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
    renderer.domElement.addEventListener('dblclick', e => {
      const r = renderer.domElement.getBoundingClientRect();
      ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, s.camera);
      const hit = ray.intersectObjects(s.model.children.filter(m => m.visible), false)[0];
      if (!hit) return;
      // Dời camera theo cùng một đoạn: điểm vừa nháy về giữa khung và thành tâm xoay.
      const d = hit.point.clone().sub(controls.target);
      controls.target.add(d); s.camera.position.add(d);
      controls.update();
    });
    const scores = new Map(); let manual = null, hint = null;
    // Xếp cạnh nhau (so sánh đế): lay = [{ ks, label }], mỗi mục một ô, cùng tỉ lệ; phần khác tạm ẩn.
    // Phần có mặt ở nhiều ô thì các ô sau dùng bản sao (chung hình học, không tốn thêm bộ nhớ đáng kể).
    let lay = null, layFmt = null, tags = [], copies = [];
    const vis = new Map();
    const tagBox = document.createElement('div'); tagBox.className = 'v3-tags'; host.append(tagBox);
    const applyVis = () => { const inLay = lay && new Set(lay.flatMap(u => u.ks)); for (const [i, m] of meshes) m.visible = lay ? inLay.has(i) : vis.get(i) !== false; paint(); touch(); };
    const boxOf = ks => {
      const box = new THREE.Box3();
      s.holder.updateMatrixWorld(true);
      ks.forEach(i => { if (meshes.has(i)) box.expandByObject(meshes.get(i)); });
      return box;
    };
    const dims = ks => { const b = boxOf(ks); if (b.isEmpty()) return null; const v = b.getSize(new THREE.Vector3()); return [v.x, v.z, v.y]; };
    function relayout() {
      for (const m of meshes.values()) m.position.set(0, 0, 0);
      copies.forEach(m => s.model.remove(m)); copies = [];
      const used = new Set();
      tags = []; tagBox.replaceChildren();
      if (!lay) return;
      s.holder.position.set(0, 0, 0);
      const cells = lay.map(u => { const box = boxOf(u.ks); return { u, box, own: dims(u.own || u.ks), v: box.getSize(new THREE.Vector3()), c: box.getCenter(new THREE.Vector3()) }; });
      const most = k => Math.max(...cells.map(x => x.v[k]));
      const n = cells.length, cols = n <= 4 ? n : Math.ceil(Math.sqrt(n * 1.5));
      const w = most('x') * 1.15, h = most('y') + most('z') * 0.6 + w * 0.2, back = s.model.quaternion.clone().invert();
      cells.forEach(({ u, box, own, c }, i) => {
        const to = new THREE.Vector3((i % cols) * w, -Math.floor(i / cols) * h, 0);
        const d = to.sub(new THREE.Vector3(c.x, box.min.y, c.z)).applyQuaternion(back);
        u.ks.forEach(k => {
          let m = meshes.get(k);
          if (used.has(k)) { const from = m; m = new THREE.Mesh(m.geometry, m.material); m.userData.k = from.userData.k; copies.push(m); s.model.add(m); }
          used.add(k); m.position.copy(d);
        });
        const e = document.createElement('div'), b = document.createElement('b'), t = document.createElement('span');
        b.textContent = u.label; t.textContent = layFmt ? layFmt(own) : '';
        e.append(b, t); tagBox.append(e); tags.push({ e, box: box.clone().translate(d.clone().applyQuaternion(s.model.quaternion)) });
      });
    }
    // Tên nằm ngay dưới từng mô hình, đi theo khi xoay/zoom.
    const P = new THREE.Vector3();
    const placeTags = () => {
      const W = host.clientWidth, H = host.clientHeight;
      for (const { e, box } of tags) {
        let x0 = 1e9, x1 = -1e9, y1 = -1e9;
        for (let i = 0; i < 8; i++) {
          P.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).add(s.holder.position).project(s.camera);
          const x = (P.x + 1) / 2 * W, y = (1 - P.y) / 2 * H;
          x0 = Math.min(x0, x); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
        }
        e.style.transform = `translate(${(x0 + x1) / 2}px, ${y1 + 6}px) translateX(-50%)`;
        e.style.maxWidth = Math.max(90, x1 - x0) + 'px';
      }
    };
    const applyOrient = () => {
      const auto = pickDown([...scores.values()], hint);
      if ([...scores.values()].some(x => x && x.frac >= 0.12)) hint = auto; // nhớ cho các phần khác cùng bộ
      const was = s.down;
      orient(L, s, manual || auto);
      // Đang so sánh mà chiều đứng đổi thì xếp và căn khung lại; không đổi thì giữ nguyên góc đang nhìn.
      if (lay && s.down !== was) { relayout(); frame(L, s, aspect(), controls, true); }
    };
    let active = true, raf = 0, tris = 0;
    const aspect = () => (host.clientWidth || 4) / (host.clientHeight || 3);
    const resize = () => {
      renderer.setSize(host.clientWidth, host.clientHeight, false);
      s.camera.aspect = aspect(); s.camera.updateProjectionMatrix();
      resized();
    };
    let resized = () => {};
    new ResizeObserver(resize).observe(host); resize();
    // Mặt cắt gần đi theo khoảng cách tới tâm xoay, để zoom sát không bị cắt mất phần trước mặt.
    const clip = () => {
      const d = s.camera.position.distanceTo(controls.target);
      const n = Math.max(d / 100, (s.camera.far || 1) / 1e6);
      if (Math.abs(n - s.camera.near) > n * 0.05) { s.camera.near = n; s.camera.updateProjectionMatrix(); }
    };
    // ---------- trỏ / bấm vào phần nào ----------
    // Vẽ cả khung một lần, mỗi phần một màu mã số, rồi chép về một bảng. Sau đó rê chuột chỉ là tra bảng, không đụng tới
    // card đồ hoạ. Bảng chỉ vẽ lại khi góc nhìn hoặc các phần đang hiện thay đổi, và chép về theo kiểu không phải đứng chờ.
    const IDS = 2, gl = renderer.getContext(); // bảng bằng 1/2 khung mỗi chiều
    let onHover = null, onPick = null, hot = null, sel = null, ptr = null, ask = null;
    let ids = null, stale = true, busy = null, spot = null, idsAt = 0;
    const pickMats = [];
    function scan() {
      const W = Math.ceil(host.clientWidth / IDS), H = Math.ceil(host.clientHeight / IDS); if (!W || !H) return;
      if (!spot) spot = new THREE.WebGLRenderTarget(W, H); else if (spot.width !== W || spot.height !== H) spot.setSize(W, H);
      const shown = s.model.children.filter(m => m.visible), was = shown.map(m => m.material), alpha = renderer.getClearAlpha(), clearWas = renderer.getClearColor(new THREE.Color());
      ghosts.forEach(m => { m.visible = false; });
      shown.forEach((m, i) => {
        const id = i + 1;
        if (!pickMats[i]) { pickMats[i] = new THREE.MeshBasicMaterial(); pickMats[i].color.setRGB((id & 255) / 255, (id >> 8 & 255) / 255, (id >> 16 & 255) / 255); }
        m.material = pickMats[i];
      });
      const px = new Uint8Array(W * H * 4), job = { W, H, px, ks: shown.map(m => m.userData.k), ask };
      ask = null; stale = false; idsAt = performance.now();
      try {
        renderer.setClearColor(0x000000, 0); renderer.setRenderTarget(spot); renderer.clear(); renderer.render(s.scene, s.camera);
        if (gl.fenceSync) {
          job.pbo = gl.createBuffer();
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, job.pbo); gl.bufferData(gl.PIXEL_PACK_BUFFER, px.length, gl.STREAM_READ);
          gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, 0);
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
          job.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); gl.flush();
        } else renderer.readRenderTargetPixels(spot, 0, 0, W, H, px);
      } finally {
        renderer.setRenderTarget(null); renderer.setClearColor(clearWas, alpha);
        shown.forEach((m, i) => { m.material = was[i]; }); ghosts.forEach(m => { m.visible = true; });
      }
      busy = job;
    }
    // Card đồ hoạ vẽ xong bảng thì chép về.
    function collect() {
      const j = busy;
      if (j.sync) {
        const st = gl.clientWaitSync(j.sync, 0, 0); if (st === gl.TIMEOUT_EXPIRED) return;
        gl.deleteSync(j.sync);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, j.pbo); gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, j.px); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        gl.deleteBuffer(j.pbo);
      }
      busy = null; ids = j;
      if (j.ask) answer(j.ask);
      if (ptr) point();
    }
    function at(x, y) {
      if (!ids) return null;
      const cx = Math.floor(x / IDS), cy = ids.H - 1 - Math.floor(y / IDS); if (cx < 0 || cy < 0 || cx >= ids.W || cy >= ids.H) return null;
      const o = (cy * ids.W + cx) * 4, k = ids.ks[(ids.px[o] | ids.px[o + 1] << 8 | ids.px[o + 2] << 16) - 1];
      return k != null && meshes.has(k) ? k : null;
    }
    const answer = q => { if (onPick) onPick(at(q.x, q.y)); };
    // Phần được chọn: sáng lên, có lớp phủ xanh nhìn xuyên qua các phần che nó; phần khác tối đi.
    let ghosts = [];
    const ghostMat = new THREE.MeshBasicMaterial({ color: 0x4d9bff, transparent: true, opacity: 0.3, depthTest: false, depthWrite: false });
    function paint() {
      ghosts.forEach(m => m.removeFromParent()); ghosts = [];
      const lit = sel == null ? [] : s.model.children.filter(m => m.visible && m.userData.k === sel);
      for (const m of lit) { const g = new THREE.Mesh(m.geometry, ghostMat); g.renderOrder = 10; m.add(g); ghosts.push(g); }
      for (const [k, m] of meshes) {
        m.material.color.setHex(m.userData.color);
        if (lit.length && k !== sel && k !== hot) m.material.color.multiplyScalar(0.35);
        m.material.emissive.setHex(k === hot ? 0x2f5fa8 : lit.length && k === sel ? 0x173e78 : 0);
      }
      dirty = true;
    }
    function setHot(k) {
      if (k !== hot) { hot = k; paint(); }
      if (onHover) onHover(k, ptr && ptr.x, ptr && ptr.y, k == null ? '' : '#' + meshes.get(k).userData.color.toString(16).padStart(6, '0'));
    }
    const point = () => { if (onHover && ptr) setHot(at(ptr.x, ptr.y)); };
    const where = e => { const r = renderer.domElement.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    const track = e => { if (onHover) { ptr = where(e); point(); } };
    const forget = () => { if (ptr || hot != null) { ptr = null; setHot(null); } };
    // Đang kéo để xoay/dời thì tạm ẩn tên; trên màn hình cảm ứng thì chạm vào phần nào hiện tên phần đó.
    // Bấm mà không kéo thì chọn phần đó.
    let tap = null;
    renderer.domElement.addEventListener('pointermove', e => {
      if (e.pointerType === 'touch') return;
      if (!e.buttons) track(e); else if (!tap || Math.hypot(e.clientX - tap[0], e.clientY - tap[1]) >= 5) forget();
    });
    renderer.domElement.addEventListener('pointerdown', e => { tap = e.isPrimary && e.button === 0 ? [e.clientX, e.clientY] : null; if (e.pointerType === 'touch') forget(); });
    renderer.domElement.addEventListener('pointerup', e => {
      const still = tap && Math.hypot(e.clientX - tap[0], e.clientY - tap[1]) < (e.pointerType === 'touch' ? 8 : 5); tap = null;
      if (still || e.pointerType !== 'touch') track(e);
      if (!still || !onPick) return;
      if (ids && !stale && !busy) answer(where(e)); else { ask = where(e); stale = true; }
    });
    renderer.domElement.addEventListener('pointerleave', e => { if (e.pointerType !== 'touch') forget(); });
    renderer.domElement.addEventListener('webglcontextrestored', () => { busy = null; touch(); });
    // Chỉ vẽ lại khi có gì thay đổi: mô hình hàng chục triệu mặt mà vẽ liên tục thì máy nóng và rê chuột giật.
    let dirty = true, movedAt = 0;
    const touch = () => { dirty = true; stale = true; };
    resized = touch;
    controls.addEventListener('change', () => { touch(); movedAt = performance.now(); });
    const loop = () => {
      if (!active) return;
      raf = requestAnimationFrame(loop);
      controls.update();
      if (dirty) { clip(); dirty = false; renderer.render(s.scene, s.camera); if (tags.length) placeTags(); }
      if (busy) return collect();
      // Góc nhìn đứng yên một chút rồi mới dò lại; đang tự xoay thì khoảng 3 lần/giây.
      const now = performance.now();
      if (stale && (ask || (onHover && ptr && (controls.autoRotate ? now - idsAt > 300 : now - movedAt > 60)))) scan();
    };
    const meshes = new Map();
    loop();
    return {
      clear() { sel = null; ask = null; ids = null; forget(); lay = null; vis.clear(); relayout(); disposeModel(s); meshes.clear(); scores.clear(); tris = 0; paint(); touch(); },
      add(buf, i = 0) {
        const g = parse(L, buf);
        scores.set(i, flatBottom(g));
        const mesh = new THREE.Mesh(g, material(L, i));
        mesh.userData.k = i; mesh.userData.color = mesh.material.color.getHex(); s.model.add(mesh); meshes.set(i, mesh);
        tris += triCount(g);
        applyOrient(); applyVis();
        return tris;
      },
      // Chiều đứng: null = tự nhận; '-z' nghĩa là đáy nằm phía -Z (Z hướng lên)…
      get down() { return s.down; },
      get manual() { return manual; },
      setDown(d) { manual = d; applyOrient(); frame(L, s, aspect(), controls, !!lay); touch(); },
      newSet() { manual = null; hint = null; },
      // Bật/tắt trỏ chuột: fn(phần | null, x, y, màu); null = tắt.
      hover(fn) { if (!fn) forget(); onHover = fn; },
      // fn(phần | null): bấm (không kéo) vào mô hình.
      onPick(fn) { onPick = fn; },
      // Tô sáng một phần (null = thôi).
      select(k) { sel = k; paint(); },
      has: i => meshes.has(i),
      setVisible(i, on) { vis.set(i, on); applyVis(); },
      frame() { resize(); frame(L, s, aspect(), controls, !!lay); touch(); },
      // Xếp các mục cạnh nhau (null = trở lại như cũ). fmt: đổi [rộng, sâu, cao] ra chữ.
      // Đang so sánh mà chỉ đổi phần bên trong (số ô như cũ) thì giữ nguyên góc nhìn.
      layout(units, fmt = null) {
        const cells = lay ? lay.length : 0;
        lay = units && units.length ? units : null; layFmt = fmt; relayout(); applyVis();
        if (lay && lay.length === cells) { frame(L, s, aspect(), controls, true, true); touch(); } else this.frame();
      },
      sizeOf: dims,
      // Phần bề mặt của từng phần trong ks nằm sát bề mặt của phần f (0…1). Lấy mẫu mỗi phần 300 điểm,
      // rồi quét các đỉnh của f đúng một lượt.
      covers(f, ks) {
        const all = new THREE.Box3();
        for (const m of meshes.values()) { if (!m.geometry.boundingBox) m.geometry.computeBoundingBox(); all.union(m.geometry.boundingBox); }
        const tol = all.getSize(new THREE.Vector3()).length() * 0.0008 || 1e-6, N = 300;
        const cell = (x, y, z) => (x * 73856093) ^ (y * 19349663) ^ (z * 83492791), grid = new Map(), pts = [];
        ks.forEach((k, g) => {
          const P = meshes.get(k).geometry.attributes.position.array, n = P.length / 9;
          for (let i = 0; i < N; i++) {
            const o = Math.floor(i * n / N) * 9, p = [P[o], P[o + 1], P[o + 2], g, false], c = p.slice(0, 3).map(v => Math.floor(v / tol));
            pts.push(p);
            for (let x = -1; x < 2; x++) for (let y = -1; y < 2; y++) for (let z = -1; z < 2; z++) {
              const h = cell(c[0] + x, c[1] + y, c[2] + z), e = grid.get(h);
              if (e) e.push(p); else grid.set(h, [p]);
            }
          }
        });
        const F = meshes.get(f).geometry.attributes.position.array, t2 = tol * tol;
        for (let i = 0; i < F.length; i += 3) {
          const x = F[i], y = F[i + 1], z = F[i + 2], e = grid.get(cell(Math.floor(x / tol), Math.floor(y / tol), Math.floor(z / tol)));
          if (e) for (const p of e) if (!p[4] && (p[0] - x) ** 2 + (p[1] - y) ** 2 + (p[2] - z) ** 2 <= t2) p[4] = true;
        }
        const out = ks.map(() => 0); for (const p of pts) if (p[4]) out[p[3]] += 1 / N;
        return out;
      },
      // Phần khối bao của x nằm trong khối bao của y.
      inside(x, y) {
        const box = k => { const g = meshes.get(k).geometry; if (!g.boundingBox) g.computeBoundingBox(); return g.boundingBox; };
        const p = box(x), q = box(y); if (p.isEmpty() || q.isEmpty()) return 0;
        const vol = b => { const v = b.getSize(new THREE.Vector3()); return Math.max(v.x, 1e-6) * Math.max(v.y, 1e-6) * Math.max(v.z, 1e-6); };
        const both = p.clone().intersect(q); return both.isEmpty() ? 0 : vol(both) / vol(p);
      },
      // Khối bao theo toạ độ gốc trong file.
      bounds(ks) {
        const b = new THREE.Box3();
        ks.forEach(k => { const g = meshes.get(k).geometry; if (!g.boundingBox) g.computeBoundingBox(); b.union(g.boundingBox); });
        return { min: b.min.toArray(), max: b.max.toArray() };
      },
      // Chỗ đứng của một cụm: [giữa theo bề ngang, mặt đáy, giữa theo bề sâu], tính theo chiều đứng hiện tại.
      stand(ks) {
        if (!ks.length) return null;
        const { min, max } = this.bounds(ks), b = new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max)).applyMatrix4(new THREE.Matrix4().makeRotationFromQuaternion(s.model.quaternion));
        return [(b.min.x + b.max.x) / 2, b.min.y, (b.min.z + b.max.z) / 2];
      },
      // Bao nhiêu phần khối bao của cụm x nằm trong khối bao của cụm y (0…1).
      within(x, y) {
        const p = this.bounds(x), q = this.bounds(y), len = (b, i) => Math.max(b.max[i] - b.min[i], 1e-6);
        return [0, 1, 2].reduce((m, i) => m * Math.max(0, Math.min(p.max[i], q.max[i]) - Math.max(p.min[i], q.min[i])) / len(p, i), 1);
      },
      // Đặt đế vào dưới các món đồ đứng trên nó: mặt đế (đo trên f) ngang chân đồ, tâm đế ở giữa vòng tròn nhỏ nhất bao
      // hết các chân. Đế không đủ rộng thì bỏ bớt món xa nhân vật (body) nhất. ks: mọi phần của đế (nguyên khối, cắt đôi).
      seat(f, ks, groups, body) {
        const back = s.model.quaternion.clone().invert(), ax = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map(v => new THREE.Vector3(...v).applyQuaternion(back).toArray());
        const each = (k, fn) => { const P = meshes.get(k).geometry.attributes.position.array; for (let i = 0; i < P.length; i += 3) fn(...ax.map(v => P[i] * v[0] + P[i + 1] * v[1] + P[i + 2] * v[2])); };
        const mid = g => this.stand(g), b = this.bounds(f), at = mid(f), dim = new THREE.Vector3(...b.max).sub(new THREE.Vector3(...b.min)).applyQuaternion(s.model.quaternion), R = Math.min(Math.abs(dim.x), Math.abs(dim.z)) / 2;
        const N = 16, top = new Map();
        for (const k of f) each(k, (x, y, z) => { const i = Math.floor((x - at[0]) / R / 0.6 * N / 2), j = Math.floor((z - at[2]) / R / 0.6 * N / 2); if (Math.abs(i) > N / 2 || Math.abs(j) > N / 2) return; const c = i * 100 + j; if (!(top.get(c) >= y)) top.set(c, y); });
        const h = [...top.values()].sort((x, y) => x - y)[top.size >> 1], ground = Math.min(...groups.map(g => mid(g)[1])); if (h == null) return;
        const feet = groups.map(g => { const ext = new Map(); for (const k of g) each(k, (x, y, z) => { if (y > ground + R * 0.03) return; for (let i = 0; i < 24; i++) { const d = x * Math.cos(i * Math.PI / 12) + z * Math.sin(i * Math.PI / 12), e = ext.get(i); if (!e || d > e[0]) ext.set(i, [d, x, z]); } }); return { g, p: [...ext.values()].map(e => [e[1], e[2]]) }; }).filter(x => x.p.length);
        const o = body.length ? mid(body) : at, far = x => { const m = mid(x.g); return Math.hypot(m[0] - o[0], m[2] - o[2]); };
        feet.sort((x, y) => far(x) - far(y));
        const ring = () => {
          const P = feet.flatMap(x => x.p), c = [P.reduce((m, p) => m + p[0], 0) / P.length, P.reduce((m, p) => m + p[1], 0) / P.length]; let r = 0;
          for (let i = 1; i <= 400; i++) { let w = P[0]; r = 0; for (const p of P) { const d = Math.hypot(p[0] - c[0], p[1] - c[1]); if (d > r) { r = d; w = p; } } c[0] += (w[0] - c[0]) / (i + 1); c[1] += (w[1] - c[1]) / (i + 1); }
          return { c, r };
        };
        if (!feet.length) return;
        let q = ring(); while (q.r > R && feet.length > 1) { feet.pop(); q = ring(); }
        this.shift(ks, new THREE.Vector3(q.c[0] - at[0], ground - h, q.c[1] - at[2]).applyQuaternion(back).toArray());
      },
      // Dời hẳn các phần đi một đoạn (theo toạ độ gốc trong file).
      shift(ks, v) { ks.forEach(k => { const g = meshes.get(k).geometry; g.translate(...v); g.computeBoundingBox(); g.computeBoundingSphere(); }); touch(); },
      // Phần thể tích chung của hai cụm / cụm nhỏ (0…1): cắm 14×14 cột qua chỗ giao nhau rồi đo đoạn nằm trong cả hai.
      solid(x, y) {
        const p = this.bounds(x), q = this.bounds(y), lo = p.min.map((v, i) => Math.max(v, q.min[i])), hi = p.max.map((v, i) => Math.min(v, q.max[i]));
        const e = hi.map((v, i) => v - lo[i]); if (Math.min(...e) <= 0) return 0;
        const w = e.indexOf(Math.min(...e)), [u, v] = [0, 1, 2].filter(i => i !== w), N = 14, du = e[u] / N, dv = e[v] / N;
        const spans = ks => {
          const cols = Array.from({ length: N * N }, () => []);
          for (const k of ks) {
            const P = meshes.get(k).geometry.attributes.position.array, hit = new Map();
            for (let t = 0; t < P.length; t += 9) {
              const au = P[t + u], av = P[t + v], bu = P[t + 3 + u], bv = P[t + 3 + v], cu = P[t + 6 + u], cv = P[t + 6 + v];
              const i0 = Math.max(0, Math.ceil((Math.min(au, bu, cu) - lo[u]) / du - 0.4871)), i1 = Math.min(N - 1, Math.floor((Math.max(au, bu, cu) - lo[u]) / du - 0.4871)); if (i0 > i1) continue;
              const j0 = Math.max(0, Math.ceil((Math.min(av, bv, cv) - lo[v]) / dv - 0.5137)), j1 = Math.min(N - 1, Math.floor((Math.max(av, bv, cv) - lo[v]) / dv - 0.5137)); if (j0 > j1) continue;
              const d = (bu - au) * (cv - av) - (cu - au) * (bv - av); if (!d) continue;
              for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
                const U = lo[u] + (i + 0.4871) * du, V = lo[v] + (j + 0.5137) * dv, r = ((U - au) * (cv - av) - (cu - au) * (V - av)) / d, z = ((bu - au) * (V - av) - (U - au) * (bv - av)) / d;
                if (r < 0 || z < 0 || r + z > 1) continue;
                const c = i * N + j; if (!hit.has(c)) hit.set(c, []); hit.get(c).push(P[t + w] + r * (P[t + 3 + w] - P[t + w]) + z * (P[t + 6 + w] - P[t + w]));
              }
            }
            for (const [c, h] of hit) { h.sort((m, n) => m - n); for (let i = 0; i + 1 < h.length; i += 2) cols[c].push([h[i], h[i + 1]]); }
          }
          return cols;
        };
        const A = spans(x), B = spans(y), len = z => z.flat().reduce((m, [i, j]) => m + j - i, 0); let both = 0;
        A.forEach((c, i) => { for (const [a0, a1] of c) for (const [b0, b1] of B[i]) both += Math.max(0, Math.min(a1, b1) - Math.max(a0, b0)); });
        return both / (Math.min(len(A), len(B)) || 1);
      },
      triangles: k => meshes.has(k) ? triCount(meshes.get(k).geometry) : 0,
      // Khối bao của hai cụm phần: iou = độ trùng (1 = trùng khít), within = phần của cụm nhỏ nằm trong cụm lớn.
      overlap(x, y) {
        const p = boxOf(x), q = boxOf(y); if (p.isEmpty() || q.isEmpty()) return { iou: 0, within: 0 };
        const vol = b => { const v = b.getSize(new THREE.Vector3()); return Math.max(v.x, 1e-6) * Math.max(v.y, 1e-6) * Math.max(v.z, 1e-6); };
        const both = p.clone().intersect(q), i = both.isEmpty() ? 0 : vol(both);
        return { iou: i / (vol(p) + vol(q) - i), within: i / Math.min(vol(p), vol(q)) };
      },
      // Kích thước các phần đang hiện, theo chiều đứng hiện tại: [rộng, sâu, cao]. STL không ghi đơn vị, thông lệ là mm.
      size() {
        const box = new THREE.Box3();
        s.holder.updateMatrixWorld(true);
        s.model.children.forEach(m => { if (m.visible) box.expandByObject(m); });
        if (box.isEmpty()) return null;
        const v = box.getSize(new THREE.Vector3());
        return [v.x, v.z, v.y];
      },
      reset() { controls.reset(); touch(); },
      get spinning() { return controls.autoRotate; },
      spin(on) { controls.autoRotate = on; },
      setActive(on) { if (on === active) return; active = on; cancelAnimationFrame(raf); if (on) { touch(); loop(); } },
    };
  }

  // ---------- ảnh thu nhỏ ----------
  let shot = null;
  async function thumb(buf, w = 480, h = 360) {
    const L = await lib(); const { THREE } = L;
    if (!shot) {
      const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
      renderer.setPixelRatio(1);
      shot = { renderer, s: setupScene(L) };
    }
    const { renderer, s } = shot;
    renderer.setSize(w, h, false);
    disposeModel(s);
    const g = parse(L, buf);
    orient(L, s, pickDown([flatBottom(g)]));
    s.model.add(new THREE.Mesh(g, material(L, 0)));
    frame(L, s, w / h);
    renderer.setClearColor(0x000000, 0);
    renderer.render(s.scene, s.camera);
    const c = renderer.domElement;
    let url = c.toDataURL('image/webp', 0.85);
    if (!url.startsWith('data:image/webp')) url = c.toDataURL('image/png');
    disposeModel(s);
    return url;
  }

  return { viewer, thumb, preload: () => lib(), DIRS };
})();
