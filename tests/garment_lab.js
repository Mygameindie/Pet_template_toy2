// Test helper loaded into the game page by smoke.spec.mjs (not by the game).
// Builds a ragdoll from plain shapes laid on the real skeleton
// (RAGDOLL_CONFIG) and one-piece garments of several shapes, poses it, and
// measures the result, so the same checks run in every game whatever its art.
(function () {
  const cfg = window.RAGDOLL_CONFIG, W = cfg.SRC_W, H = cfg.SRC_H, P = cfg.particles;
  const DEG = Math.PI / 180;
  const OX = Math.floor(W / 2), OY = Math.floor(H / 2);   // where the frame sits in a render (whole px)
  const mk = () => { const c = document.createElement("canvas"); c.width = W; c.height = H; return c; };
  const file = id => (cfg.parts.find(p => p.id === id) || {}).file || id;

  // Body parts: a torso box, arms and legs as thick round lines, a round head.
  function bodyImgs() {
    const imgs = {};
    const line = (a, b, w) => {
      const c = mk(), x = c.getContext("2d");
      x.strokeStyle = "#e8b896"; x.lineWidth = w; x.lineCap = "round";
      x.beginPath(); x.moveTo(a.x, a.y); x.lineTo(b.x, b.y); x.stroke();
      return c;
    };
    const torso = mk(), t = torso.getContext("2d");
    t.fillStyle = "#f2c9a8";
    t.fillRect(P.SL.x - 12, P.N.y - 4, P.SR.x - P.SL.x + 24, P.P.y - P.N.y + 14);
    imgs[file("body")] = torso;
    imgs[file("arm_L")] = line(P.SL, P.HL, 48);
    imgs[file("arm_R")] = line(P.SR, P.HR, 48);
    imgs[file("leg_L")] = line(P.HipL, P.FL, 56);
    imgs[file("leg_R")] = line(P.HipR, P.FR, 56);
    for (const id of ["chest_L", "chest_R"]) {
      const def = cfg.parts.find(p => p.id === id);
      if (!def || !def.region || def.region.t !== "ellipse") continue;
      const c = mk(), x = c.getContext("2d"), r = def.region;
      x.fillStyle = "#f2c9a8"; x.beginPath(); x.ellipse(r.cx, r.cy, r.rx * 0.8, r.ry * 0.8, 0, 0, 7); x.fill();
      imgs[def.file] = c;
    }
    const head = mk(), h = head.getContext("2d");
    h.fillStyle = "#f2c9a8"; h.beginPath(); h.arc(P.Hd.x, P.Hd.y, 80, 0, 7); h.fill();
    imgs[file("head")] = head;
    return imgs;
  }

  // A one-piece garment: bodice plus sleeves (length in source px along the
  // arm, 0 = none), drawn as ONE silhouette with one black outline.
  function garment({ sleeves = [0, 0], bottom = P.P.y - 28, flare = 0, color = "#e0302a" } = {}) {
    const c = mk(), x = c.getContext("2d");
    const shapes = [];
    const sleeve = (J, Hd, len) => x2 => {
      const dx = Hd.x - J.x, dy = Hd.y - J.y, L = Math.hypot(dx, dy), ux = dx / L, uy = dy / L, nx = -uy, ny = ux;
      const a = { x: J.x - ux * 10, y: J.y - uy * 10 }, b = { x: J.x + ux * len, y: J.y + uy * len };
      x2.moveTo(a.x + nx * 34, a.y + ny * 34); x2.lineTo(b.x + nx * 28, b.y + ny * 28);
      x2.lineTo(b.x - nx * 28, b.y - ny * 28); x2.lineTo(a.x - nx * 34, a.y - ny * 34);
    };
    if (sleeves[0]) shapes.push(sleeve(P.SL, P.HL, sleeves[0]));
    if (sleeves[1]) shapes.push(sleeve(P.SR, P.HR, sleeves[1]));
    const l = P.SL.x, r = P.SR.x, n = P.N;
    shapes.push(x2 => {
      x2.moveTo(l - 22, n.y + 2); x2.lineTo(n.x - 27, n.y - 8); x2.lineTo(n.x, n.y + 32); x2.lineTo(n.x + 27, n.y - 8);
      x2.lineTo(r + 22, n.y + 2); x2.lineTo(r + 35, n.y + 82); x2.lineTo(r + 14, n.y + 137); x2.lineTo(r + 8, Math.min(bottom, P.P.y - 8));
      x2.lineTo(r + 8 + flare, bottom); x2.lineTo(l - 8 - flare, bottom); x2.lineTo(l - 8, Math.min(bottom, P.P.y - 8));
      x2.lineTo(l - 14, n.y + 137); x2.lineTo(l - 35, n.y + 82);
    });
    x.strokeStyle = "#000"; x.lineWidth = 10; x.lineJoin = "round"; x.fillStyle = color;
    for (const s of shapes) { x.beginPath(); s(x); x.closePath(); x.stroke(); }
    for (const s of shapes) { x.beginPath(); s(x); x.closePath(); x.fill(); }
    return c;
  }
  const band = (src, y0, y1) => {
    const c = mk(), x = c.getContext("2d");
    x.beginPath(); x.rect(0, y0, W, y1 - y0); x.clip(); x.drawImage(src, 0, 0);
    return c;
  };
  const armLen = Math.hypot(P.HL.x - P.SL.x, P.HL.y - P.SL.y);
  const SHAPES = {
    long: () => ({ meshUpper: garment({ sleeves: [armLen * 0.8, armLen * 0.8] }) }),
    short: () => ({ meshUpper: garment({ sleeves: [100, 100] }) }),
    oneSleeve: () => ({ meshUpper: garment({ sleeves: [160, 0] }) }),
    asymmetric: () => ({ meshUpper: garment({ sleeves: [100, armLen * 0.8] }) }),
    sleeveless: () => ({ meshUpper: garment() }),
    dress: () => {
      const full = garment({ sleeves: [110, 110], bottom: P.P.y + 230, flare: 60 });
      return { meshUpper: band(full, 0, P.P.y + 2), skirt: band(full, P.P.y, H), cut: P.P.y };
    },
  };

  const body = new window.PetRagdoll.Ragdoll();
  const imgs = bodyImgs();
  function wear(shape) {
    const g = SHAPES[shape]();
    body.layout(1);
    const cloth = mk();
    body.buildArt(imgs, cloth, 1, null, null, null, g.skirt || null, g.cut || null, null, { meshUpper: g.meshUpper });
    body.snapToPose();
    return g;
  }
  const rot = (q, o, t) => {
    const dx = q.x - o.x, dy = q.y - o.y, c = Math.cos(t), s = Math.sin(t);
    q.x = o.x + dx * c - dy * s; q.y = o.y + dx * s + dy * c;
  };
  // Poses: a raise is positive for either arm (the left arm turns clockwise
  // on screen to go up, the right one anticlockwise).
  const POSES = {
    rest: () => {},
    leftUp: () => rot(body.p.HL, body.p.SL, 90 * DEG),
    rightUp: () => rot(body.p.HR, body.p.SR, -90 * DEG),
    bothUp: () => { rot(body.p.HL, body.p.SL, 115 * DEG); rot(body.p.HR, body.p.SR, -115 * DEG); },
    bothDown: () => { rot(body.p.HL, body.p.SL, -40 * DEG); rot(body.p.HR, body.p.SR, 40 * DEG); },
    leftUpRightDown: () => { rot(body.p.HL, body.p.SL, 70 * DEG); rot(body.p.HR, body.p.SR, 40 * DEG); },
    tilted: () => {
      rot(body.p.HL, body.p.SL, 60 * DEG);
      const o = { x: body.p.P.x, y: body.p.P.y };
      for (const n in body.p) rot(body.p[n], o, 50 * DEG);
    },
    upsideDown: () => {
      rot(body.p.HR, body.p.SR, -80 * DEG);
      const o = { x: body.p.P.x, y: body.p.P.y };
      for (const n in body.p) rot(body.p[n], o, 180 * DEG);
    },
  };
  function pose(name) { body.snapToPose(); POSES[name](); }

  // Alpha of a render of only these parts (pixels of the 851 x 1134 canvas,
  // with the pet drawn at 1:1 so that body.p is in canvas px).
  function render(ids) {
    const all = body.parts;
    body.parts = all.filter(p => ids.includes(p.id));
    const c = document.createElement("canvas"); c.width = W * 2; c.height = H * 2;
    const x = c.getContext("2d", { willReadFrequently: true });
    body.draw(x, -OX, -OY, 1);
    body.parts = all;
    const d = x.getImageData(0, 0, c.width, c.height).data;
    const a = new Uint8Array(c.width * c.height);
    for (let i = 0; i < a.length; i++) a[i] = d[i * 4 + 3];
    return { a, w: c.width, h: c.height, rgba: d };
  }
  // Pieces of the render: 8-connected groups of solid pixels (>= 60 px).
  function pieces(img) {
    const { a, w, h } = img, seen = new Uint8Array(a.length), q = new Int32Array(a.length);
    let count = 0, solid = 0;
    for (let s = 0; s < a.length; s++) {
      if (a[s] < 128 || seen[s]) continue;
      let head = 0, tail = 0; q[tail++] = s; seen[s] = 1;
      while (head < tail) {
        const i = q[head++], x = i % w, y = (i / w) | 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const j = ny * w + nx;
          if (seen[j] || a[j] < 128) continue;
          seen[j] = 1; q[tail++] = j;
        }
      }
      solid += tail;
      if (tail >= 60) count++;
    }
    return { count, solid };
  }
  // How far the garment mesh stretches or squeezes: the longest and shortest
  // cell edge as a multiple of its length at rest.
  function stretch() {
    const part = body.parts.find(p => p.id === "garment_mesh");
    const pose = part && body.meshPose(part);
    if (!pose) return { max: 1, min: 1 };
    const M = part.mesh, row = M.nx + 1, pts = M.pts;
    const cw = part.canvas.width, chh = part.canvas.height;
    const d = part.canvas.getContext("2d").getImageData(0, 0, cw, chh).data;
    const cloth = q => d[(Math.min(chh - 1, Math.round(q.v)) * cw + Math.min(cw - 1, Math.round(q.u))) * 4 + 3] > 128;
    let max = 1, min = 1;
    const edge = (i, j) => {
      if (!cloth(pts[i]) || !cloth(pts[j])) return;
      const rest = Math.hypot(pts[j].sx - pts[i].sx, pts[j].sy - pts[i].sy);
      const now = Math.hypot(pose.X[j] - pose.X[i], pose.Y[j] - pose.Y[i]) / body.k;
      if (rest > 0) { max = Math.max(max, now / rest); min = Math.min(min, now / rest); }
    };
    for (const c of M.cells) { edge(c, c + 1); edge(c, c + row); edge(c + 1, c + row + 1); edge(c + row, c + row + 1); }
    return { max, min };
  }
  // Is canvas px (x, y) of the garment, carried rigidly by arm `id` from the
  // rest pose to now, covered by the garment in the render?
  function followsArm(img, id, x, y) {
    const def = cfg.parts.find(p => p.id === id);
    const a0 = P[def.pivot], b0 = P[def.child], a = body.p[def.pivot], b = body.p[def.child];
    const t = Math.atan2(b.y - a.y, b.x - a.x) - Math.atan2(b0.y - a0.y, b0.x - a0.x);
    const dx = x - a0.x, dy = y - a0.y;
    const px = Math.round(a.x + dx * Math.cos(t) - dy * Math.sin(t) + OX);
    const py = Math.round(a.y + dx * Math.sin(t) + dy * Math.cos(t) + OY);
    return img.a[py * img.w + px] > 200;
  }
  function weight(id, x, y) {
    const part = body.parts.find(p => p.id === "garment_mesh");
    const f = part && part.mesh && part.mesh.field;
    if (!f) return 0;
    const k = f.ids.indexOf(id);
    return k < 0 ? 0 : f.at(x, y, k);
  }
  // Two renders differ inside a box (canvas px of the 851 x 1134 frame)?
  function differs(A, B, x0, y0, x1, y1) {
    for (let y = Math.round(y0) + OY; y < Math.round(y1) + OY; y++) for (let x = Math.round(x0) + OX; x < Math.round(x1) + OX; x++) {
      const i = y * A.w + x;
      if (Math.abs(A.a[i] - B.a[i]) > 8) return true;
    }
    return false;
  }
  window.__garmentLab = { cfg, P, body, imgs, armLen, SHAPES: Object.keys(SHAPES), POSES: Object.keys(POSES), wear, pose, render, pieces, stretch, followsArm, weight, differs, rot, DEG };
})();
