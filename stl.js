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
  function frame(L, s, aspect, controls) {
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
    const vfov = s.camera.fov * Math.PI / 180;
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * aspect);
    const radius = size.length() / 2;
    const dist = radius / Math.sin(Math.min(vfov, hfov) / 2) * 0.92;
    s.camera.position.copy(new THREE.Vector3(0.45, 0.25, 1).normalize().multiplyScalar(dist));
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
    const applyOrient = () => {
      const auto = pickDown([...scores.values()], hint);
      if ([...scores.values()].some(x => x && x.frac >= 0.12)) hint = auto; // nhớ cho các phần khác cùng bộ
      orient(L, s, manual || auto);
    };
    let active = true, raf = 0, tris = 0;
    const aspect = () => (host.clientWidth || 4) / (host.clientHeight || 3);
    const resize = () => {
      renderer.setSize(host.clientWidth, host.clientHeight, false);
      s.camera.aspect = aspect(); s.camera.updateProjectionMatrix();
    };
    new ResizeObserver(resize).observe(host); resize();
    // Mặt cắt gần đi theo khoảng cách tới tâm xoay, để zoom sát không bị cắt mất phần trước mặt.
    const clip = () => {
      const d = s.camera.position.distanceTo(controls.target);
      const n = Math.max(d / 100, (s.camera.far || 1) / 1e6);
      if (Math.abs(n - s.camera.near) > n * 0.05) { s.camera.near = n; s.camera.updateProjectionMatrix(); }
    };
    const loop = () => { if (!active) return; controls.update(); clip(); renderer.render(s.scene, s.camera); raf = requestAnimationFrame(loop); };
    loop();
    const meshes = new Map();
    return {
      clear() { disposeModel(s); meshes.clear(); scores.clear(); tris = 0; },
      add(buf, i = 0) {
        const g = parse(L, buf);
        scores.set(i, flatBottom(g));
        const mesh = new THREE.Mesh(g, material(L, i));
        s.model.add(mesh); meshes.set(i, mesh);
        tris += triCount(g);
        applyOrient();
        return tris;
      },
      // Chiều đứng: null = tự nhận; '-z' nghĩa là đáy nằm phía -Z (Z hướng lên)…
      get down() { return s.down; },
      get manual() { return manual; },
      setDown(d) { manual = d; applyOrient(); frame(L, s, aspect(), controls); },
      newSet() { manual = null; hint = null; },
      has: i => meshes.has(i),
      setVisible(i, on) { const m = meshes.get(i); if (m) m.visible = on; },
      frame() { resize(); frame(L, s, aspect(), controls); },
      // Kích thước các phần đang hiện, theo chiều đứng hiện tại: [rộng, sâu, cao]. STL không ghi đơn vị, thông lệ là mm.
      size() {
        const box = new THREE.Box3();
        s.holder.updateMatrixWorld(true);
        s.model.children.forEach(m => { if (m.visible) box.expandByObject(m); });
        if (box.isEmpty()) return null;
        const v = box.getSize(new THREE.Vector3());
        return [v.x, v.z, v.y];
      },
      reset() { controls.reset(); },
      get spinning() { return controls.autoRotate; },
      spin(on) { controls.autoRotate = on; },
      setActive(on) { if (on === active) return; active = on; cancelAnimationFrame(raf); if (on) loop(); },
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
