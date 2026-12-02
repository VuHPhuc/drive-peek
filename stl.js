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
    if (!g.attributes.normal) g.computeVertexNormals();
    return g;
  }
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
    // File STL thường dựng trục Z hướng lên; three.js dùng Y hướng lên.
    const model = new THREE.Group(); model.rotation.x = -Math.PI / 2;
    const holder = new THREE.Group(); holder.add(model); scene.add(holder);
    return { scene, camera, model, holder };
  }
  // Đặt mô hình vào giữa và lùi camera cho vừa khung (nhìn chéo 3/4 từ phía trước).
  function frame(L, s, aspect, controls) {
    const { THREE } = L;
    s.holder.position.set(0, 0, 0);
    const box = new THREE.Box3().setFromObject(s.holder);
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
    let active = true, raf = 0, tris = 0;
    const aspect = () => (host.clientWidth || 4) / (host.clientHeight || 3);
    const resize = () => {
      renderer.setSize(host.clientWidth, host.clientHeight, false);
      s.camera.aspect = aspect(); s.camera.updateProjectionMatrix();
    };
    new ResizeObserver(resize).observe(host); resize();
    const loop = () => { if (!active) return; controls.update(); renderer.render(s.scene, s.camera); raf = requestAnimationFrame(loop); };
    loop();
    const meshes = new Map();
    return {
      clear() { disposeModel(s); meshes.clear(); tris = 0; },
      add(buf, i = 0) {
        const g = parse(L, buf);
        g.computeBoundingBox();
        const mesh = new THREE.Mesh(g, material(L, i));
        s.model.add(mesh); meshes.set(i, mesh);
        tris += triCount(g);
        return tris;
      },
      has: i => meshes.has(i),
      setVisible(i, on) { const m = meshes.get(i); if (m) m.visible = on; },
      // Mức trùng chỗ của hai phần: thể tích giao / thể tích phần nhỏ hơn, và tỉ lệ kích thước.
      overlap(i, j) {
        const a = meshes.get(i), b = meshes.get(j);
        if (!a || !b) return { inter: 0, ratio: 0 };
        const A = a.geometry.boundingBox, B = b.geometry.boundingBox;
        const vol = bx => { const v = bx.getSize(new THREE.Vector3()); return Math.max(v.x, 1e-9) * Math.max(v.y, 1e-9) * Math.max(v.z, 1e-9); };
        const I = A.clone().intersect(B);
        const vi = I.isEmpty() ? 0 : vol(I), va = vol(A), vb = vol(B);
        return { inter: vi / Math.min(va, vb), ratio: Math.min(va, vb) / Math.max(va, vb) };
      },
      frame() { resize(); frame(L, s, aspect(), controls); },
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
    s.model.add(new THREE.Mesh(parse(L, buf), material(L, 0)));
    frame(L, s, w / h);
    renderer.setClearColor(0x000000, 0);
    renderer.render(s.scene, s.camera);
    const c = renderer.domElement;
    let url = c.toDataURL('image/webp', 0.85);
    if (!url.startsWith('data:image/webp')) url = c.toDataURL('image/png');
    disposeModel(s);
    return url;
  }

  return { viewer, thumb, preload: () => lib() };
})();
