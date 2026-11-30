/* ============================================================
 * Holographic 3D quad: attitude replay + live telemetry HUD
 * Requires THREE (r128 UMD). Degrades gracefully without it.
 * ============================================================ */
const HOLO = (() => {
  const CYAN = 0x38e1ff, GREEN = 0x39ff88, PINK = 0xff2e97, AMBER = 0xffc23d;
  const RM = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const has3D = () => typeof THREE !== "undefined";

  // ---------- Attitude reconstruction from gyro (with gentle levelling) ----------
  function buildAttitude(fl) {
    const n = fl.n, fs = fl.fs, outHz = 120, step = Math.max(1, Math.round(fs / outHz));
    const m = Math.floor(n / step);
    const q = new Float32Array(m * 4), t = new Float32Array(m), idx = new Int32Array(m);
    let w = 1, x = 0, y = 0, z = 0; // quaternion (three.js order x,y,z,w)
    const D = Math.PI / 180;
    const [gr, gp, gy] = fl.gyro;
    for (let i = 0, k = 0; i < n; i++) {
      const dt = i ? Math.min(0.02, Math.max(0, fl.t[i] - fl.t[i - 1])) : 0;
      // body rates in three.js body frame: right=+X, up=+Y, forward=-Z
      // BF: +roll = right wing down, +pitch = nose down, +yaw = nose right
      const wx = -gp[i] * D, wy = -gy[i] * D, wz = -gr[i] * D;
      const mag = Math.hypot(wx, wy, wz);
      if (mag > 1e-9 && dt > 0) {
        const h = mag * dt / 2, s = Math.sin(h) / mag, c = Math.cos(h);
        const bx = wx * s, by = wy * s, bz = wz * s, bw = c;
        // q = q * b (local rotation)
        const nw = w * bw - x * bx - y * by - z * bz;
        const nx = w * bx + x * bw + y * bz - z * by;
        const ny = w * by - x * bz + y * bw + z * bx;
        const nz = w * bz + x * by - y * bx + z * bw;
        w = nw; x = nx; y = ny; z = nz;
      }
      // gentle levelling when cruising (stops drift without hiding flips)
      if (Math.abs(gr[i]) < 40 && Math.abs(gp[i]) < 40 && dt > 0) {
        // current up vector = q * (0,1,0)
        const ux = 2 * (x * y - w * z), uy = 1 - 2 * (x * x + z * z), uz = 2 * (y * z + w * x);
        // axis = up x worldY = (uz*0 - ... ) -> (−uz, 0, ux)
        let ax = -uz, az = ux; const sn = Math.hypot(ax, az);
        if (sn > 1e-6) {
          const ang = Math.atan2(sn, uy) * Math.min(1, dt * 0.6); ax /= sn; az /= sn;
          const h = ang / 2, s = Math.sin(h), bw = Math.cos(h), bx = ax * s, bz = az * s;
          // q = b * q (world rotation)
          // q = b(bx,0,bz,bw) * q(x,y,z,w)
          const nw = bw * w - bx * x - bz * z;
          const rx = bw * x + bx * w - bz * y;
          const ry = bw * y - bx * z + bz * x;
          const rz = bw * z + bx * y + bz * w;
          w = nw; x = rx; y = ry; z = rz;
        }
      }
      const nn = Math.hypot(w, x, y, z) || 1; w /= nn; x /= nn; y /= nn; z /= nn;
      if (i % step === 0 && k < m) { q[k * 4] = x; q[k * 4 + 1] = y; q[k * 4 + 2] = z; q[k * 4 + 3] = w; t[k] = fl.t[i]; idx[k] = i; k++; }
    }
    return { q, t, idx, m };
  }

  // ---------- Worst moment: largest sustained tracking error (roll/pitch) ----------
  function worstMoment(fl, range) {
    const [s, e] = range, win = Math.max(1, Math.round(fl.fs * 0.15));
    let best = -1, bi = s, acc = 0; const err = i => Math.abs(fl.gyro[0][i] - fl.setpoint[0][i]) + Math.abs(fl.gyro[1][i] - fl.setpoint[1][i]);
    for (let i = s; i < e; i++) { acc += err(i); if (i - s >= win) acc -= err(i - win); if (acc > best) { best = acc; bi = i; } }
    return Math.max(0, fl.t[bi] - 1.2);
  }

  // ---------- Scene ----------
  function makeScene(canvas) {
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x05060d, 0.07);
    const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100);
    const add = (o) => { scene.add(o); return o; };

    const fillMat = (c, o = 0.14) => new THREE.MeshBasicMaterial({ color: c, transparent: true, opacity: o, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
    const lineMat = (c, o = 0.95) => new THREE.LineBasicMaterial({ color: c, transparent: true, opacity: o, blending: THREE.AdditiveBlending, depthWrite: false });
    function holo(geo, c = CYAN, fo = 0.12, lo = 0.9) {
      const g = new THREE.Group();
      g.add(new THREE.Mesh(geo, fillMat(c, fo)));
      g.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo, 20), lineMat(c, lo)));
      return g;
    }

    // projector base
    const base = add(new THREE.Group()); base.position.y = -1.35;
    const rings = [];
    [[1.9, 1.95, 0.6], [1.45, 1.5, 0.35], [2.4, 2.42, 0.25]].forEach(([a, b, o], i) => {
      const r = new THREE.Mesh(new THREE.RingGeometry(a, b, 96, 1, 0, i === 1 ? Math.PI * 1.4 : Math.PI * 2), fillMat(i === 1 ? GREEN : CYAN, o)); r.rotation.x = -Math.PI / 2; base.add(r); rings.push(r);
    });
    const ticks = new THREE.Group(); for (let i = 0; i < 48; i++) { const m = new THREE.Mesh(new THREE.PlaneGeometry(0.02, i % 4 ? 0.08 : 0.18), fillMat(CYAN, 0.7)); const a = i / 48 * Math.PI * 2; m.position.set(Math.cos(a) * 2.15, 0, Math.sin(a) * 2.15); m.rotation.x = -Math.PI / 2; m.rotation.z = -a + Math.PI / 2; ticks.add(m); } base.add(ticks);
    const grid = new THREE.GridHelper(12, 24, CYAN, CYAN); grid.material.transparent = true; grid.material.opacity = 0.12; grid.material.blending = THREE.AdditiveBlending; grid.position.y = -0.01; base.add(grid);
    const beam = new THREE.Mesh(new THREE.CylinderGeometry(1.9, 0.5, 2.6, 48, 1, true), new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      uniforms: { time: { value: 0 }, col: { value: new THREE.Color(CYAN) } },
      vertexShader: "varying vec2 vUv; void main(){ vUv=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);} ",
      fragmentShader: "uniform float time; uniform vec3 col; varying vec2 vUv; void main(){ float a = (1.0 - vUv.y) * 0.0 + vUv.y; float fade = pow(1.0 - vUv.y, 1.6) * 0.16; float lines = 0.55 + 0.45 * step(0.5, fract(vUv.y * 40.0 - time * 1.5)); gl_FragColor = vec4(col, fade * lines); }",
    }));
    beam.position.y = 1.3; base.add(beam);

    // particles
    const PN = 140, pg = new THREE.BufferGeometry(), pp = new Float32Array(PN * 3), pv = new Float32Array(PN);
    for (let i = 0; i < PN; i++) { const r = Math.random() * 1.8, a = Math.random() * 6.28; pp[i * 3] = Math.cos(a) * r; pp[i * 3 + 1] = Math.random() * 3 - 1.3; pp[i * 3 + 2] = Math.sin(a) * r; pv[i] = 0.2 + Math.random() * 0.5; }
    pg.setAttribute("position", new THREE.BufferAttribute(pp, 3));
    const parts = add(new THREE.Points(pg, new THREE.PointsMaterial({ color: CYAN, size: 0.03, transparent: true, opacity: 0.7, blending: THREE.AdditiveBlending, depthWrite: false })));

    // world-level horizon ring (shows tilt against it)
    const horizon = add(new THREE.Mesh(new THREE.TorusGeometry(1.75, 0.006, 6, 128), fillMat(GREEN, 0.5))); horizon.rotation.x = Math.PI / 2;

    // quad
    const quad = add(new THREE.Group());
    const frame = new THREE.Group(); quad.add(frame);
    const armGeo = new THREE.BoxGeometry(2.7, 0.07, 0.16);
    [Math.PI / 4, -Math.PI / 4].forEach(r => { const a = holo(armGeo, CYAN, 0.1); a.rotation.y = r; frame.add(a); });
    const body = holo(new THREE.BoxGeometry(0.62, 0.22, 1.05), CYAN, 0.16); body.position.y = 0.13; frame.add(body);
    const stack = holo(new THREE.BoxGeometry(0.4, 0.12, 0.4), GREEN, 0.18); stack.position.y = 0.3; frame.add(stack);
    const cam = holo(new THREE.BoxGeometry(0.24, 0.22, 0.2), PINK, 0.25, 1); cam.position.set(0, 0.16, -0.58); cam.rotation.x = -0.4; frame.add(cam);
    const lens = new THREE.Mesh(new THREE.CircleGeometry(0.07, 20), fillMat(PINK, 0.9)); lens.position.set(0, 0.2, -0.69); lens.rotation.x = -0.4; frame.add(lens);
    const batt = holo(new THREE.BoxGeometry(0.5, 0.28, 0.9), CYAN, 0.06, 0.5); batt.position.y = 0.48; frame.add(batt);
    // motors: BF quad-X order: 1 RR, 2 FR, 3 RL, 4 FL  (forward = -Z)
    const MP = [[0.95, 0.95], [0.95, -0.95], [-0.95, 0.95], [-0.95, -0.95]];
    const motors = MP.map(([mx, mz], i) => {
      const g = new THREE.Group(); g.position.set(mx, 0, mz); frame.add(g);
      const bell = holo(new THREE.CylinderGeometry(0.17, 0.17, 0.2, 24), CYAN, 0.2); bell.position.y = 0.1; g.add(bell);
      const disc = new THREE.Mesh(new THREE.CircleGeometry(0.62, 48), fillMat(mz < 0 ? PINK : CYAN, 0.06)); disc.rotation.x = -Math.PI / 2; disc.position.y = 0.24; g.add(disc);
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.6, 0.63, 64), fillMat(mz < 0 ? PINK : CYAN, 0.55)); ring.rotation.x = -Math.PI / 2; ring.position.y = 0.24; g.add(ring);
      const prop = new THREE.Group(); prop.position.y = 0.25; g.add(prop);
      for (let b = 0; b < 3; b++) { const bl = holo(new THREE.BoxGeometry(0.58, 0.01, 0.09), mz < 0 ? PINK : CYAN, 0.2, 0.8); bl.position.x = 0.29; const arm = new THREE.Group(); arm.rotation.y = b * Math.PI * 2 / 3; bl.rotation.x = 0.25; arm.add(bl); prop.add(arm); }
      const thrust = new THREE.Mesh(new THREE.ConeGeometry(0.32, 1, 24, 1, true), fillMat(GREEN, 0.0)); thrust.rotation.x = Math.PI; thrust.position.y = -0.55; g.add(thrust);
      return { g, prop, thrust, ring, dir: (i === 0 || i === 3) ? 1 : -1, angle: 0 };
    });
    // labels for motors (small sprites)
    function label(text, color) {
      const c = document.createElement("canvas"); c.width = 64; c.height = 32; const x = c.getContext("2d"); x.font = "bold 20px sans-serif"; x.fillStyle = color; x.textAlign = "center"; x.textBaseline = "middle"; x.fillText(text, 32, 16);
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false })); s.scale.set(0.36, 0.18, 1); return s;
    }
    motors.forEach((m, i) => { const l = label("M" + (i + 1), "#b8ffd6"); l.position.set(0, 0.55, 0); m.g.add(l); });

    // propwash: dirty air rising back up through the props after a throttle chop
    const washGeo = new THREE.TorusGeometry(0.45, 0.016, 6, 48);
    const wash = motors.map(m => [0, 1, 2].map(k => { const r = new THREE.Mesh(washGeo, fillMat(PINK, 0)); r.rotation.x = Math.PI / 2; r.visible = false; m.g.add(r); return { r, ph: k / 3 }; }));
    const wTag = (() => {
      const c = document.createElement("canvas"); c.width = 256; c.height = 48; const x = c.getContext("2d");
      x.font = "bold 26px Orbitron, sans-serif"; x.textAlign = "center"; x.textBaseline = "middle"; x.shadowColor = "#ff2e97"; x.shadowBlur = 12; x.fillStyle = "#ff8cc6"; x.fillText("PROPWASH", 128, 24);
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false, opacity: 0 })); sp.scale.set(1.6, 0.3, 1); sp.position.y = 1.35; sp.visible = false; scene.add(sp); return sp;
    })();
    const pCol = new THREE.Color(CYAN), pPink = new THREE.Color(PINK), pBase = new THREE.Color(CYAN);
    let pwLvl = 0;

    let W = 0, H = 0;
    function resize() { const r = canvas.parentElement.getBoundingClientRect(); if (r.width === W && r.height === H) return; W = r.width; H = r.height; renderer.setSize(W, H, false); camera.aspect = W / Math.max(1, H); camera.updateProjectionMatrix(); }

    let orbit = 0.6, clock = 0;
    const qTmp = new THREE.Quaternion();
    function frameUpdate(dt, state) {
      clock += dt; resize();
      orbit += dt * 0.08;
      const camR = W < 500 ? 7.2 : 6.2;
      camera.position.set(Math.sin(orbit) * camR, 2.4 + Math.sin(clock * 0.3) * 0.15, Math.cos(orbit) * camR);
      camera.lookAt(0, -0.1, 0);
      rings[0].rotation.z += dt * 0.2; rings[1].rotation.z -= dt * 0.5; rings[2].rotation.z += dt * 0.05; ticks.rotation.y -= dt * 0.1;
      beam.material.uniforms.time.value = clock;
      for (let i = 0; i < PN; i++) { pp[i * 3 + 1] += pv[i] * dt; if (pp[i * 3 + 1] > 1.7) pp[i * 3 + 1] = -1.3; }
      pg.attributes.position.needsUpdate = true;
      // ease the propwash effect in and out so it reads as a wave of turbulence
      const pwT = state && state.pw ? state.pw : 0;
      pwLvl += (pwT - pwLvl) * Math.min(1, dt * (pwT > pwLvl ? 10 : 3));
      const pw = pwLvl > 0.02 ? pwLvl : 0;
      for (const set of wash) for (const w of set) {
        w.r.visible = pw > 0;
        if (!pw) continue;
        const u = (clock * 1.6 + w.ph) % 1; // 0 = below the motor, 1 = up through the prop
        w.r.position.y = -1.1 + u * 1.45;
        const sc = 0.55 + u * 0.9 + Math.sin(clock * 23 + w.ph * 9) * 0.05 * pw; w.r.scale.set(sc, sc, sc);
        w.r.rotation.z = clock * 3 + w.ph * 6; w.r.rotation.y = Math.sin(clock * 17 + w.ph * 5) * 0.25 * pw;
        w.r.material.opacity = Math.sin(u * Math.PI) * 0.55 * pw;
        w.r.material.color.setHex(u > 0.6 ? AMBER : PINK);
      }
      wTag.visible = pw > 0.15; wTag.material.opacity = Math.min(1, pw * 1.4) * (0.75 + 0.25 * Math.sin(clock * 14));
      pCol.copy(pBase).lerp(pPink, pw); parts.material.color.copy(pCol);
      if (pw) for (let i = 0; i < PN; i++) { const x = pp[i * 3], z = pp[i * 3 + 2], a = dt * 2.5 * pw; pp[i * 3] = x * Math.cos(a) - z * Math.sin(a); pp[i * 3 + 2] = x * Math.sin(a) + z * Math.cos(a); pp[i * 3 + 1] += pv[i] * dt * 3 * pw; }
      frame.position.set(pw ? (Math.random() - 0.5) * 0.03 * pw : 0, pw ? (Math.random() - 0.5) * 0.03 * pw : 0, pw ? (Math.random() - 0.5) * 0.03 * pw : 0);
      quad.position.y = Math.sin(clock * 1.4) * 0.05;
      if (state && state.q) { qTmp.set(state.q[0], state.q[1], state.q[2], state.q[3]); quad.quaternion.slerp(qTmp, Math.min(1, dt * 25)); }
      else { quad.rotation.set(Math.sin(clock * 0.7) * 0.18, clock * 0.35, Math.sin(clock * 0.5) * 0.14); }
      motors.forEach((m, i) => {
        const pct = state ? Math.max(0, Math.min(100, state.motors[i] ?? 0)) : 35 + 10 * Math.sin(clock * 2 + i);
        m.angle += m.dir * dt * (6 + pct * 0.9); m.prop.rotation.y = m.angle;
        const h = 0.3 + pct / 100 * 1.3; m.thrust.scale.set(0.6 + pct / 250, h, 0.6 + pct / 250); m.thrust.position.y = -h / 2 - 0.02;
        const c = pct < 50 ? new THREE.Color(GREEN) : pct < 80 ? new THREE.Color(AMBER) : new THREE.Color(PINK);
        m.thrust.material.color = c; m.thrust.material.opacity = 0.05 + pct / 100 * 0.25;
        m.ring.material.opacity = 0.3 + pct / 100 * 0.6;
      });
      renderer.render(scene, camera);
    }
    return { frameUpdate, renderer, dispose: () => renderer.dispose() };
  }

  // ---------- HUD controller ----------
  function create(root, opts = {}) {
    const canvas = root.querySelector("canvas.holo3d");
    let scene = null;
    if (has3D()) { try { scene = makeScene(canvas); } catch (e) { console.warn("WebGL unavailable", e); } }
    if (!scene) root.classList.add("no3d");
    let fl = null, att = null, play = !RM, speed = 1, tNow = 0, last = performance.now(), visible = true, raf = 0, ui = opts.ui || {};
    const io = new IntersectionObserver(es => { visible = es[0].isIntersecting; if (visible) loop(); }, { threshold: 0.01 }); io.observe(root);

    let pwEv = [];
    function setPropwash(list) { pwEv = (list || []).filter(e => e.rms > 5.5 && e.ratio > 1.4).map(e => ({ t0: fl.t[e.i], t1: fl.t[Math.min(fl.n - 1, e.e)], amt: Math.max(0.4, Math.min(1, (e.rms - 4) / 25)) })); }
    function pwAt(t) { for (const e of pwEv) { if (t < e.t0 - 0.05) break; if (t <= e.t1 + 0.15) return e.amt; } return 0; }
    function setFlight(f, range) {
      fl = f; att = buildAttitude(f); pwEv = []; tNow = f.t[range ? range[0] : f.range[0]];
      if (ui.scrub) { ui.scrub.min = 0; ui.scrub.max = f.t[f.n - 1].toFixed(2); ui.scrub.step = 0.01; }
      loop();
    }
    function sampleAt(t) {
      if (!att) return null; let lo = 0, hi = att.m - 1; while (lo < hi) { const mid = (lo + hi) >> 1; if (att.t[mid] < t) lo = mid + 1; else hi = mid; }
      const k = lo, i = att.idx[k];
      return { k, i, q: [att.q[k * 4], att.q[k * 4 + 1], att.q[k * 4 + 2], att.q[k * 4 + 3]], motors: fl.motorPct.map(m => m[i]), pw: pwAt(t) };
    }
    function loop() {
      cancelAnimationFrame(raf);
      const tickF = now => {
        const dt = Math.min(0.05, (now - last) / 1000); last = now;
        let st = null;
        if (fl) {
          if (play) { tNow += dt * speed; if (tNow > fl.t[fl.range[1] - 1]) tNow = fl.t[fl.range[0]]; }
          st = sampleAt(tNow);
          if (ui.onSample) ui.onSample(st, tNow);
        }
        if (scene) scene.frameUpdate(RM ? 0 : dt, st);
        if (visible && (!RM || !fl)) raf = requestAnimationFrame(tickF);
      };
      last = performance.now(); raf = requestAnimationFrame(tickF);
    }
    loop();
    return {
      setFlight, setPropwash, propwashEvents: () => pwEv, seek: t => { tNow = t; if (RM) loop(); }, setPlay: p => { play = p; loop(); }, isPlaying: () => play, setSpeed: s => speed = s,
      time: () => tNow, worst: () => fl ? worstMoment(fl, fl.range) : 0, has3D: !!scene,
    };
  }

  return { create, buildAttitude };
})();
