// ===========================================================
// 🪆 ragdoll.js — a standing "active ragdoll" built from the part PNGs
// ===========================================================
// The pet is a skeleton of joints (see ragdoll_config.js) simulated with
// position-based dynamics: every joint is a point, every bone a distance
// constraint, and gravity pulls on all of it. On top of that sits the part that
// keeps it standing — each joint is also pulled back toward the standing pose
// by a spring whose strength (`stiffness`, 0..1) is what the pet "decides":
//
//   stiffness 1    standing: the pose wins, the pet is just the picture
//   stiffness ~0   limp: pure ragdoll, it dangles, tumbles and piles up
//
// Grab the pet and it goes limp and hangs from the exact joint you picked up.
// Let go and it falls limp; once it lands the stiffness ramps back up and it
// pulls itself upright again.
//
// Besides the skeleton there are "soft" joints — the chest and the end of the
// back hair — that hang off the body on springs instead of being pulled to the
// box. They lag, overshoot and settle, which is all the chest bounce and hair
// sway are: the body moves, they follow a moment later.
//
// The sim is in screen pixels and knows nothing about Electron — main.js still
// owns where the pet's box is; this only decides how the body hangs off it. The
// file also loads in Node (module.exports) so the physics can be tested without
// a window.
// ===========================================================

(function (root) {
  'use strict';

  const CFG = (typeof module !== 'undefined' && module.exports && typeof require === 'function')
    ? require('./ragdoll_config.js')
    : root.RAGDOLL_CONFIG;

  const STEP = 1 / 60;
  const GRAVITY = 2600;           // px/s², the same as main.js, so a falling box and a falling limb agree
  const DAMPING = 0.92;           // share of a joint's speed (relative to the box) kept per step
  const DAMPING_STILL = 0.75;     // the same while held and the cursor is still
  const BLOW_BAND = 14;            // source px of a skirt's top (its waistband) that stays put when it blows
  const SKIRT_FROM = 250;          // px/s (default size) falling before the skirt starts to lift
  const SKIRT_FULL = 1400;         // px/s at which it is blown right up
  const SKIRT_WIDEN = 0.7;         // how much wider it billows, fully blown (a skirt without a mesh)
  const SKIRT_FOLD = 0.55;         // how much shorter its front gets, fully blown (lifted toward the hips)
  const SKIRT_OPEN = 0.75;         // radians its sides swing up and out, fully blown (an umbrella opening)
  const LEG_FOLLOW = 0.7;          // how much of a leg's swing a skirt's hem takes (0..1)
  const MESH_CELLS = 7;            // cells across the longer side of a bending layer's mesh (the bend is smooth,
                                   // so a coarse mesh looks the same and draws far fewer triangles)
  const FINE_CELLS = 10;           // the same for cloth (skirts, the bodice): its outline bends, and a
                                   // coarse mesh shows that as a jagged edge
  const HEM_K = 0.14;              // how hard a skirt's hem is pulled toward where it hangs (per step)
  const HEM_DAMP = 0.78;           // share of the hem's swing kept per step
  const HEM_INERTIA = 0.0035;      // how much the hem lags when the hips are pushed sideways
  const HEM_DRAPE = 0.45;          // how far the hem swings toward the floor when the body tilts
  const HEM_MAX = 0.8;             // radians the hem may swing either way
  const HELD_SWING_MAX = 1200;    // px/s (at the default pet size) a held body may move round the held point
  const HELD_STILL_STEPS = 30;    // steps (half a second) without the box moving before that kicks in

  const EDGE_BOUNCE = 0.6;        // share of speed a limb keeps bouncing off the side or top of the screen
  const FLOOR_FRICTION = 0.6;     // sideways speed kept per step while touching the floor
  const FLOOR_SINK = 40;          // px below the floor past which a joint is lifted out with no speed
  const ITERATIONS = 8;
  const STIFF_HELD = 0.012;       // dangling from the cursor
  const STIFF_AIR = 0.03;         // in the air after a throw
  const GET_UP_RATE = 0.9;        // stiffness per second once back on the floor
  const LIE_STILL = 0.4;          // seconds it lies there after landing limp, before getting up
  const JOINT_FRICTION = 0.9;     // share of a limb's swing (relative to its joint) kept per step while limp
  const SETTLE_DIST = 0.6;        // px from the standing pose that counts as "standing"
  const SETTLE_SPEED = 0.06;      // px/step
  const DEG = Math.PI / 180;

  const SKEL = Object.keys(CFG.particles);
  const SOFT = Object.keys(CFG.soft);
  const ALL = SKEL.concat(SOFT);
  const SIDED = ['SL', 'SR', 'HipL', 'HipR'];   // joints that belong on one side of the spine
  const ARM_LIMITS = CFG.limits.filter(L => L.tip === 'HL' || L.tip === 'HR');

  const wrap = a => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
  const TINTS = new WeakMap();          // part canvas -> Map(tint -> tinted copy), see tinted()
  const TINT_COLORS = new Map();        // "colour|tint" -> tinted CSS colour, see tintedColor()

  class Ragdoll {
    constructor() {
      this.k = 1;                          // source px -> screen px
      this.box = { x: 0, y: 0 };           // top-left of the pet's box, screen px
      this.boxVel = { x: 0, y: 0 };        // px/s, smoothed
      this.boxStamp = 0;
      this.idleSteps = 0;                  // steps since the box last moved
      this.floorY = Infinity;
      this.walls = null;                   // screen edges { left, right, top } the limbs bounce off
      this.held = false;
      this.airborne = false;
      this.stiffness = 1;
      this.groundT = 0;                    // seconds on the floor since it was last held or airborne
      this.up = null;                      // getting up: how far the standing pose is still turned/shifted
      this.skirtLift = 0;                  // 0..1, how far the air has blown the skirt up (see blowSkirt)
      this.hem = { L: { a: 0, v: 0 }, R: { a: 0, v: 0 } };   // each side of a skirt's swing about its hip (see swingHem)
      this.hipVel = null;
      this.pin = null;
      this.settled = false;
      this.acc = 0;
      this.p = {};                         // live joints
      this.rest = {};                      // rest offsets from the box, screen px
      this.links = [];
      this.parts = null;                   // sliced art, built by buildArt()
      this.gravity = GRAVITY;              // px/s²; the game sets this to match its own box gravity
      this._init = false;
    }

    // ---- Setup -----------------------------------------------------------
    // k scales the 851×1134 source art to the on-screen sprite height.
    layout(k) {
      if (k === this.k && this._init) return;
      this.k = k;
      const shift = CFG.SRC_H - CFG.SOLE_Y;   // feet stand ON the floor
      const put = (n, s, kk) => { this.rest[n] = { x: s.x * k, y: (s.y + shift) * k, r: s.r * k, kk, im: 1 / (s.m || 1), wake: s.wake || 0 }; };
      for (const n of SKEL) put(n, CFG.particles[n], CFG.particles[n].k);
      for (const n of SOFT) {
        put(n, CFG.soft[n], CFG.soft[n].k);
        this.rest[n].max = CFG.soft[n].max * k;
        this.rest[n].maxX = (CFG.soft[n].maxX === undefined ? CFG.soft[n].max : CFG.soft[n].maxX) * k;
        this.rest[n].gs = CFG.soft[n].gravity === undefined ? 1 : CFG.soft[n].gravity;
      }
      this.links = CFG.rigid.map(([a, b]) => {
        const d = Math.hypot(this.rest[a].x - this.rest[b].x, this.rest[a].y - this.rest[b].y);
        return { a, b, len: d };
      });
      // Which side of the spine (neck to pelvis) each shoulder and hip is on.
      const ax = this.rest.P.x - this.rest.N.x, ay = this.rest.P.y - this.rest.N.y;
      this.sideOf = {};
      for (const name of SIDED) {
        this.sideOf[name] = Math.sign(ax * (this.rest[name].y - this.rest.N.y) - ay * (this.rest[name].x - this.rest.N.x));
      }
      this._init = true;
      this.snapToPose();
    }

    snapToPose() {
      this.up = null;
      this.skirtLift = 0;
      this.hem = { L: { a: 0, v: 0 }, R: { a: 0, v: 0 } };
      this.hipVel = null;
      for (const n of SKEL) {
        const t = this.target(n);
        this.p[n] = { x: t.x, y: t.y, px: t.x, py: t.y };
      }
      for (const n of SOFT) {
        const t = this.softTarget(n);
        this.p[n] = { x: t.x, y: t.y, px: t.x, py: t.y };
      }
      this.pin = null;
      this.settled = true;
    }

    // Where joint n would be standing. While getting up, that standing pose is
    // turned by `up.a` about the pelvis and shifted by `up.ox/oy`, both shrinking
    // to nothing, so the pet rises from wherever it lies instead of being yanked
    // straight to its feet.
    target(n) {
      const r = this.rest[n];
      const up = this.up;
      if (!up) return { x: this.box.x + r.x, y: this.box.y + r.y };
      const pr = this.rest.P;
      const dx = r.x - pr.x, dy = r.y - pr.y;
      const c = Math.cos(up.a), si = Math.sin(up.a);
      return {
        x: this.box.x + pr.x + up.ox + dx * c - dy * si,
        y: this.box.y + pr.y + up.oy + dx * si + dy * c,
      };
    }

    // ---- Frames ----------------------------------------------------------
    restAng(a, b) { return Math.atan2(this.rest[b].y - this.rest[a].y, this.rest[b].x - this.rest[a].x); }
    ang(a, b) { return Math.atan2(this.p[b].y - this.p[a].y, this.p[b].x - this.p[a].x); }

    // How far the torso (or the head) has turned from standing, in radians.
    frameAngle(frame) {
      return frame === 'head'
        ? this.ang('N', 'Hd') - this.restAng('N', 'Hd')
        : this.ang('N', 'P') - this.restAng('N', 'P');
    }

    // Where a soft joint would sit if it were bolted to its frame.
    softTarget(n) {
      const s = CFG.soft[n];
      const th = this.frameAngle(s.anchor);
      const dx = this.rest[n].x - this.rest.N.x, dy = this.rest[n].y - this.rest.N.y;
      const c = Math.cos(th), si = Math.sin(th);
      return { x: this.p.N.x + dx * c - dy * si, y: this.p.N.y + dx * si + dy * c };
    }

    // ---- Inputs from the scene ------------------------------------------
    // `now` is a millisecond timestamp, used to estimate how fast the box moves.
    setBox(x, y, now) {
      if (x === this.box.x && y === this.box.y) return;
      const dt = this.boxStamp ? Math.max((now - this.boxStamp) / 1000, 1 / 240) : 0;
      if (dt > 0 && dt < 0.25) {
        const vx = (x - this.box.x) / dt, vy = (y - this.box.y) / dt;
        this.boxVel.x += (vx - this.boxVel.x) * 0.5;
        this.boxVel.y += (vy - this.boxVel.y) * 0.5;
      } else {
        this.boxVel.x = 0; this.boxVel.y = 0;
      }
      this.boxStamp = now;
      this.idleSteps = 0;
      this.box.x = x; this.box.y = y;
      this.settled = false;
    }

    setFloor(y) { if (y !== this.floorY) { this.floorY = y; this.settled = false; } }

    setWalls(left, right, top) {
      const w = this.walls;
      if (w && w.left === left && w.right === right && w.top === top) return;
      this.walls = { left, right, top };
      this.settled = false;
    }

    // held: the cursor has it. airborne: off the floor with gravity on.
    setMode(held, airborne) {
      if (held !== this.held || airborne !== this.airborne) this.settled = false;
      this.held = held;
      this.airborne = airborne;
    }

    // Pick the skeleton joint nearest to a point (screen px) and pin it there.
    grab(wx, wy) {
      let best = null, bd = Infinity;
      for (const n of SKEL) {
        const j = this.p[n];
        const d = Math.hypot(j.x - wx, j.y - wy) - this.rest[n].r * 0.6;
        if (d < bd) { bd = d; best = n; }
      }
      const j = this.p[best];
      this.pin = { name: best, ax: j.x, ay: j.y, bx: this.box.x, by: this.box.y };
      this.settled = false;
      return best;
    }

    release() { this.pin = null; this.settled = false; }

    // Landing: the limbs, head and chest are thrown downward by the impact (0..1).
    impact(strength) {
      const s = Math.max(0, Math.min(1, strength));
      const kick = (n, v) => { const j = this.p[n]; j.py -= v * s * this.k * 30; };
      for (const n of ['Hd', 'HL', 'HR']) kick(n, 0.35);
      for (const n of ['CL', 'CR']) kick(n, 0.5);
      kick('Hr', 0.3);
      if (this.p.Tt) kick('Tt', 0.3);
      kick('P', 0.12);
      this.settled = false;
    }

    // ---- Simulation ------------------------------------------------------
    // Advance by real elapsed seconds. Returns true while anything is moving.
    tick(dt) {
      if (this.settled) return false;
      this.acc += Math.min(dt, 0.05);
      let guard = 0;
      while (this.acc >= STEP && guard++ < 6) { this.acc -= STEP; this.step(STEP); }
      return !this.settled;
    }

    step(dt) {
      // Stiffness: collapses at once when grabbed or thrown, climbs back while
      // the pet is on its feet.
      // Back on the floor after going limp: lie there a moment, then get up.
      this.groundT = (this.held || this.airborne) ? 0 : this.groundT + dt;
      const lying = this.groundT < LIE_STILL && this.stiffness < 0.6;
      const want = this.held ? STIFF_HELD : this.airborne ? STIFF_AIR : lying ? this.stiffness : 1;
      if (want < this.stiffness) this.stiffness += (want - this.stiffness) * Math.min(1, dt * 14);
      else this.stiffness = Math.min(want, this.stiffness + GET_UP_RATE * dt);
      const s = this.stiffness;

      // Getting up: start from the pose it is lying in and turn upright the
      // short way round at a steady pace. Pulled straight to its standing pose,
      // a pet lying down was flung up off the floor and, if it lay head-down,
      // swung most of the way round to get there.
      if (this.held || this.airborne || lying || s >= 1 && !this.up) {
        if (this.held || this.airborne || lying) this.up = null;
      } else if (!this.up) {
        const pr = this.rest.P;
        const a = wrap(this.frameAngle('torso'));
        const ox = this.p.P.x - (this.box.x + pr.x), oy = this.p.P.y - (this.box.y + pr.y);
        this.up = { a, ox, oy, a0: a, ox0: ox, oy0: oy, s0: Math.min(s, 0.95) };
      }
      if (this.up) {
        // Turned and shifted back in step with the stiffness coming back, so
        // the body can follow it the whole way rather than being snapped up
        // once it is stiff enough to.
        const up = this.up;
        const left = 1 - Math.max(0, Math.min(1, (s - up.s0) / (1 - up.s0)));
        up.a = up.a0 * left; up.ox = up.ox0 * left; up.oy = up.oy0 * left;
        if (left === 0) this.up = null;
      }

      // The box speed is only refreshed when the box moves, so let it fade once
      // the box has stopped (a few frames of grace for uneven state updates).
      if (++this.idleSteps > 4) { this.boxVel.x *= 0.7; this.boxVel.y *= 0.7; }

      // A standing pet holds itself up, so gravity only wins as the stiffness
      // drops — otherwise the soft hands would sag below the pose forever.
      // Each joint wakes at its own point of the get-up (feet first, arms last).
      const sOf = n => {
        const w = this.rest[n].wake;
        return s >= 1 ? 1 : Math.max(0, Math.min(1, (s - w) / (1 - w)));
      };
      const g = this.gravity * dt * dt;
      const bx = this.boxVel.x * dt, by = this.boxVel.y * dt;

      // Held still by the cursor, a body jammed against the floor can keep
      // trembling between the floor and its joint limits; once the cursor has
      // been still for a moment, damp it hard so it comes to rest.
      const damp = this.held && this.idleSteps > HELD_STILL_STEPS ? DAMPING_STILL : DAMPING;
      for (const n of ALL) {
        const j = this.p[n];
        let vx = j.x - j.px, vy = j.y - j.py;
        // Damp the speed *relative to the box*, so a fall or a throw isn't
        // braked by air drag but loose joints still settle.
        vx = bx + (vx - bx) * damp;
        vy = by + (vy - by) * damp;
        j.px = j.x; j.py = j.y;
        j.x += vx;
        const lift = SKEL.includes(n) ? 1 - sOf(n) : (1 - s) * (this.rest[n].gs === undefined ? 1 : this.rest[n].gs);
        j.y += vy + g * lift;
      }

      // The balance springs pull the skeleton to the standing pose...
      for (const n of SKEL) {
        const j = this.p[n], t = this.target(n);
        const a = sOf(n) * this.rest[n].kk;
        j.x += (t.x - j.x) * a;
        j.y += (t.y - j.y) * a;
      }
      // ...and the soft joints to wherever their part of the body has got to.
      for (const n of SOFT) {
        const j = this.p[n], t = this.softTarget(n);
        const a = this.rest[n].kk;
        j.x += (t.x - j.x) * a;
        j.y += (t.y - j.y) * a;
      }

      for (let it = 0; it < ITERATIONS; it++) {
        this.pinJoint();
        for (const l of this.links) this.solve(l);
        this.keepSides();
        for (const lim of CFG.limits) this.limit(lim);
        this.clampSoft();
        this.screenEdges();
        this.floor();
      }
      this.pinJoint();
      // The arms get the last word: the bones solved after their limit could
      // carry an arm over the head or into the body, and once it was there the
      // limits pulled it the wrong way and the body went spinning.
      for (const lim of ARM_LIMITS) this.limit(lim, true);

      // Joint friction: a loose limb's swing about its joint dies down instead
      // of whipping on, which is most of what makes a real body look heavy.
      if (s < 1) {
        for (const L of CFG.limits) {
          const piv = this.p[L.pivot], tip = this.p[L.tip];
          if (this.pin && this.pin.name === L.tip) continue;
          const vpx = piv.x - piv.px, vpy = piv.y - piv.py;
          const rx = (tip.x - tip.px) - vpx, ry = (tip.y - tip.py) - vpy;
          tip.px = tip.x - (vpx + rx * JOINT_FRICTION);
          tip.py = tip.y - (vpy + ry * JOINT_FRICTION);
        }
      }

      this.capHeldSwing(dt);
      this.blowSkirt(dt);
      this.swingHem();
      this.checkSettled();
    }

    // How far the air blows the skirt up (0..1): by how fast the body is moving
    // feet-first through the air, i.e. along its own downward axis. It flips up
    // quickly and falls back a little slower.
    blowSkirt(dt) {
      const n = this.p.N, pl = this.p.P;
      const ax = pl.x - n.x, ay = pl.y - n.y, al = Math.hypot(ax, ay) || 1;
      const v = ((pl.x - pl.px) * ax + (pl.y - pl.py) * ay) / al / dt / (this.k / (250 / 1134));
      let want = Math.max(0, Math.min(1, (v - SKIRT_FROM) / (SKIRT_FULL - SKIRT_FROM)));
      // Upside down, a skirt falls over toward the waist (the same fold, made by gravity).
      const upside = -Math.cos(this.frameAngle('torso'));
      want = Math.max(want, Math.max(0, Math.min(1, (upside - 0.2) / 0.7)) * 0.9);
      const rate = want > this.skirtLift ? 12 : 4;
      this.skirtLift += (want - this.skirtLift) * Math.min(1, rate * dt);
      if (this.skirtLift < 0.002) this.skirtLift = 0;
    }

    // A skirt's hem is cloth, not part of the legs: each side swings about its
    // hip on a spring toward where it would hang (most of its leg's turn, plus a
    // drape toward the floor when the body tilts), lags behind when the hips are
    // pushed sideways, overshoots and settles.
    swingHem() {
      const th = this.frameAngle('torso');
      const P = this.p.P, vx = P.x - P.px, vy = P.y - P.py;
      const lv = this.hipVel || { x: vx, y: vy };
      this.hipVel = { x: vx, y: vy };
      // Sideways push on the hips, along the torso's own left-right axis, in source px.
      const side = ((vx - lv.x) * Math.cos(th) + (vy - lv.y) * Math.sin(th)) / this.k;
      const drape = -Math.sin(th) * HEM_DRAPE;
      for (const [s, hip, foot] of [['L', 'HipL', 'FL'], ['R', 'HipR', 'FR']]) {
        const H = this.hem[s];
        const leg = wrap(this.ang(hip, foot) - this.restAng(hip, foot) - th);
        H.v += (LEG_FOLLOW * leg + drape - H.a) * HEM_K + side * HEM_INERTIA;
        H.v *= HEM_DAMP;
        H.a = Math.max(-HEM_MAX, Math.min(HEM_MAX, H.a + H.v));
      }
    }

    // A body hanging from the cursor swings round the held point like a
    // pendulum, and a cursor moving in circles can pump it until it loops right
    // over the top and keeps spinning. To loop, a pendulum this size needs about
    // 1800 px/s at the bottom, so its speed round the held point is capped below
    // that: it swings as much as you like but can't go all the way round.
    capHeldSwing(dt) {
      if (!this.pin) return;
      const pj = this.p[this.pin.name];
      const pvx = pj.x - pj.px, pvy = pj.y - pj.py;
      const max = HELD_SWING_MAX * dt * this.k / (250 / 1134);
      for (const n of ALL) {
        if (n === this.pin.name) continue;
        const j = this.p[n];
        const rx = (j.x - j.px) - pvx, ry = (j.y - j.py) - pvy;
        const sp = Math.hypot(rx, ry);
        if (sp <= max) continue;
        const f = max / sp;
        j.px = j.x - (pvx + rx * f);
        j.py = j.y - (pvy + ry * f);
      }
    }

    // Every bone length can be kept with the torso turned inside out: a shoulder
    // or hip flipped over the spine to the other side, the body's mirror image.
    // Nothing pulled it back from there, so the arms crossed each other and
    // came out through the body. Put any joint that has crossed the spine (the
    // neck-pelvis line) back on its own side, mirrored across it.
    keepSides() {
      const n = this.p.N, pl = this.p.P;
      const ax = pl.x - n.x, ay = pl.y - n.y;
      const len2 = ax * ax + ay * ay;
      if (len2 < 1e-6) return;
      for (const name of SIDED) {
        const j = this.p[name];
        const side = ax * (j.y - n.y) - ay * (j.x - n.x);
        if (Math.sign(side) === this.sideOf[name]) continue;
        // Mirror a point (and where it was, so it isn't thrown) across a line.
        const mirror = (q, ox, oy, dx, dy) => {
          const d2 = dx * dx + dy * dy || 1e-6;
          for (const [kx, ky] of [['x', 'y'], ['px', 'py']]) {
            const t = ((q[kx] - ox) * dx + (q[ky] - oy) * dy) / d2;
            q[kx] = 2 * (ox + dx * t) - q[kx];
            q[ky] = 2 * (oy + dy * t) - q[ky];
          }
        };
        if (this.pin && this.pin.name === name) continue;   // held by the cursor: leave it
        mirror(j, n.x, n.y, ax, ay);
      }
    }

    pinJoint() {
      if (!this.pin) return;
      const j = this.p[this.pin.name];
      j.x = this.pin.ax + (this.box.x - this.pin.bx);
      j.y = this.pin.ay + (this.box.y - this.pin.by);
    }

    solve(l) {
      const a = this.p[l.a], b = this.p[l.b];
      const dx = b.x - a.x, dy = b.y - a.y;
      const d = Math.hypot(dx, dy) || 1e-6;
      const diff = (d - l.len) / d;
      // Heavier joints move less: split the correction by inverse mass.
      // A soft joint (the hair) hangs off the body but never drags it: it is
      // pulled by a spring that turns with the body, and letting it push back
      // fed energy into the skeleton, so a held pet never stopped wobbling.
      const ia = (this.pin && this.pin.name === l.a) || SOFT.includes(l.b) ? 0 : this.rest[l.a].im;
      const ib = (this.pin && this.pin.name === l.b) || SOFT.includes(l.a) ? 0 : this.rest[l.b].im;
      const sum = ia + ib || 1;
      const wa = ia / sum, wb = ib / sum;
      a.x += dx * diff * wa; a.y += dy * diff * wa;
      b.x -= dx * diff * wb; b.y -= dy * diff * wb;
    }

    // Keep a limb within the angles it is allowed, relative to its frame. When the
    // far end is held by the cursor the limb may go further (`held` in the
    // config) and the BODY is swung to respect it, so a pet picked up by the hand
    // hangs with that arm raised rather than bent back. A limb with no `held`
    // range is left alone while its end is held.
    limit(L, last) {
      const tipHeld = this.pin && this.pin.name === L.tip;
      // On the last pass only free arms are fixed (a held arm is handled by
      // swinging the body, which needs the bone solve that follows it).
      if (last && tipHeld) return;
      let lo = L.lo, hi = L.hi;
      if (this.armsLocked && ARM_LIMITS.includes(L)) { lo = hi = 0; }   // cuffs worn: arms stay put
      else if (tipHeld) {
        // Only the side named in heldLo/heldHi is widened (the arm may go further
        // UP when the pet hangs from that hand, never further down into the body).
        if (L.held === undefined && L.heldLo === undefined && L.heldHi === undefined) return;
        if (L.held !== undefined) { lo = -L.held; hi = L.held; }
        if (L.heldLo !== undefined) lo = L.heldLo;
        if (L.heldHi !== undefined) hi = L.heldHi;
      }
      const piv = this.p[L.pivot], tip = this.p[L.tip];
      const frame = this.frameAngle(L.frame);
      const base = this.restAng(L.pivot, L.tip) + frame;
      const cur = Math.atan2(tip.y - piv.y, tip.x - piv.x);
      const d = wrap(cur - base);
      if (d >= lo * DEG && d <= hi * DEG) return;
      // Snap to whichever limit is nearer going round the circle. A plain clamp
      // picks the wrong one once the limb is more than halfway round, and the
      // body then gets flung across to the far side every step — that is what
      // made a pet held by its hand spin.
      const toLo = Math.abs(wrap(d - lo * DEG)), toHi = Math.abs(wrap(d - hi * DEG));
      const a = base + (toLo < toHi ? lo : hi) * DEG;
      const len = Math.hypot(tip.x - piv.x, tip.y - piv.y);
      if (tipHeld) {
        // Turn the whole body (everything but the held hand) about the
        // shoulder until the arm is back in range. Turning it as one piece
        // can't fold a shoulder over the spine (shoving the shoulder alone
        // could, turning the body inside out), and turning where each joint
        // was by the same amount keeps from adding speed: in this sim a move IS
        // a speed, and a limit pushing speed in kept a held pet cartwheeling.
        const phi = wrap(d - Math.atan2(Math.sin(a - base), Math.cos(a - base)));
        const c = Math.cos(phi), si = Math.sin(phi);
        const ox = piv.x, oy = piv.y;
        const turn = (q, kx, ky) => {
          const dx = q[kx] - ox, dy = q[ky] - oy;
          q[kx] = ox + dx * c - dy * si;
          q[ky] = oy + dx * si + dy * c;
        };
        for (const n of ALL) {
          if (n === L.tip) continue;
          const q = this.p[n];
          turn(q, 'x', 'y'); turn(q, 'px', 'py');
        }
      } else {
        // While held, and on the last pass for the arms, the same for a limb
        // pushed back inside its range: that pass pushed a hand lying on the
        // floor along by a few pixels every step, which slid the whole body
        // away across the floor. (Except
        // the head resting on the floor: there the floor and the neck limit take
        // turns moving it, and carrying the speed along rocked the body). Not
        // while standing up, or the limits hold the pet a few degrees off upright.
        const nx = piv.x + Math.cos(a) * len, ny = piv.y + Math.sin(a) * len;
        const headDown = L.tip === 'Hd' && tip.y >= this.floorY - this.rest.Hd.r - 1;
        if ((this.held || last) && !headDown) { tip.px += nx - tip.x; tip.py += ny - tip.y; }
        tip.x = nx; tip.y = ny;
      }
    }

    clampSoft() {
      for (const n of SOFT) {
        const j = this.p[n], t = this.softTarget(n), r = this.rest[n];
        let dx = j.x - t.x, dy = j.y - t.y;
        // Measure the stray in the body's own frame: across it (x) and along it (y).
        const th = this.frameAngle(CFG.soft[n].anchor);
        const c = Math.cos(th), s = Math.sin(th);
        let lx = dx * c + dy * s, ly = -dx * s + dy * c;
        lx = Math.max(-r.maxX, Math.min(r.maxX, lx));
        const d = Math.hypot(lx, ly);
        if (d > r.max) { lx *= r.max / d; ly *= r.max / d; }
        dx = lx * c - ly * s; dy = lx * s + ly * c;
        j.x = t.x + dx; j.y = t.y + dy;
      }
    }

    // The left, right and top edges of the screen: a joint that reaches one
    // bounces back off it, the way the pet itself bounces off them.
    screenEdges() {
      const w = this.walls;
      if (!w) return;
      for (const n of ALL) {
        const j = this.p[n], r = this.rest[n].r;
        if (j.x < w.left + r) {
          const v = j.x - j.px;
          j.x = w.left + r;
          if (v < 0) j.px = j.x + v * EDGE_BOUNCE;
        } else if (j.x > w.right - r) {
          const v = j.x - j.px;
          j.x = w.right - r;
          if (v > 0) j.px = j.x + v * EDGE_BOUNCE;
        }
        if (j.y < w.top + r) {
          const v = j.y - j.py;
          j.y = w.top + r;
          if (v < 0) j.py = j.y + v * EDGE_BOUNCE;
        }
      }
    }

    floor() {
      // While the cursor holds the pet it just hangs, over the taskbar if need
      // be. Dragged along the floor, the floor's grip rolled the body round the
      // held point like a wheel, so it spun the whole time it was carried.
      if (this.held) return;
      for (const n of ALL) {
        const j = this.p[n];
        const lim = this.floorY - this.rest[n].r;
        if (j.y > lim) {
          // Deep below the floor (let go of while hanging over the taskbar):
          // lift it out without turning the lift into an upward throw.
          if (j.y - lim > FLOOR_SINK) j.py -= j.y - lim;
          j.y = lim;
          // Friction: scrub sideways speed while lying or standing on the floor.
          j.px = j.x - (j.x - j.px) * FLOOR_FRICTION;
        }
      }
    }

    checkSettled() {
      if (this.held || this.airborne || this.pin || this.stiffness < 1) return;
      let worst = 0, fast = 0;
      for (const n of SKEL) {
        const j = this.p[n], t = this.target(n);
        worst = Math.max(worst, Math.hypot(j.x - t.x, j.y - t.y));
      }
      for (const n of SOFT) {
        const j = this.p[n], t = this.softTarget(n);
        worst = Math.max(worst, Math.hypot(j.x - t.x, j.y - t.y));
      }
      for (const n of ALL) { const j = this.p[n]; fast = Math.max(fast, Math.hypot(j.x - j.px, j.y - j.py)); }
      for (const s in this.hem) {
        // A hem still swinging (measured at the hem: about 40 source px from the hip).
        worst = Math.max(worst, Math.abs(this.hem[s].a) * 40 * this.k);
        fast = Math.max(fast, Math.abs(this.hem[s].v) * 40 * this.k);
      }
      if (worst < SETTLE_DIST && fast < SETTLE_SPEED && Math.hypot(this.boxVel.x, this.boxVel.y) < 1) {
        this.snapToPose();
      }
    }

    // ---- Art -------------------------------------------------------------
    // imgs: { <file name>: loaded image } for the parts that exist.
    // cloth: a canvas with only the clothes drawn on it (or null), the same
    // size as the scaled 851×1134 sprite — its pixels are handed to whichever
    // part's region they fall in, so a sleeve moves with the arm.
    // cs: canvas pixels per source pixel.
    // hang (optional): the shape of the clothes that hang from the hips (a
    // skirt, a dress). Below the hips those go with the body instead of being
    // split between the legs, so the legs swing underneath them.
    // over / under (optional): clothes carried by the body but drawn over the
    // chest (bra straps, so they don't bounce with it) or under it.
    // blow (optional): the skirts and dresses that blow up while falling; below
    // their waistband (blowFrom, source px, or BLOW_BAND under their top) they
    // become the `skirt` part.
    // stiff (optional): garments kept whole over the chest (a top): over the
    // chest they go on the body's over-the-chest layer, but their sleeves and
    // anything else on the arms, legs or head still go with those parts.
    // back (optional): clothes drawn BEHIND the body (a dress's <name>_back.png),
    // carried by the torso and drawn behind the legs.
    // overTop (optional): over-the-chest pictures of the garments worn on top
    // (a dress's bust pieces): on the same layer as `over` but above `stiff`.
    buildArt(imgs, cloth, cs, hang, over, under, blow, blowFrom, stiff, armCloth, back, overTop) {
      const CW = Math.round(CFG.SRC_W * cs), CH = Math.round(CFG.SRC_H * cs);
      const mk = (w, h) => { const c = document.createElement('canvas'); c.width = Math.max(1, w); c.height = Math.max(1, h); return c; };
      const mkRead = (w, h) => { const c = mk(w, h); return { c, x: c.getContext('2d', { willReadFrequently: true }) }; };

      // Sleeves drawn as their own per-arm pictures (<garment>_arm_L/_arm_R.png):
      // when the worn garments have them, nothing is cut along the arms and the
      // stiff garments stay whole. Without them the old cuts are used.
      const armPic = id => {
        if (!armCloth || !armCloth[id]) return false;
        const d = armCloth[id].getContext('2d').getImageData(0, 0, CW, CH).data;
        for (let i = 3; i < d.length; i += 4) if (d[i] > 6) return true;
        return false;
      };
      const armArt = !!(armPic('arm_L') || armPic('arm_R') || (armCloth && armCloth.armArt));
      // The old sidecar switch only applies to the legacy stiff layer, not
      // to other worn items such as gloves. Unified tops have their own mesh.
      const hasRegion = p => p.region;

      const bboxOf = (ctx) => {
        // Same box as checking every pixel, but it skips what cannot change
        // it: the empty rows above and below, and the middle of each row
        // between the leftmost and rightmost opaque pixel found so far.
        const d = ctx.getImageData(0, 0, CW, CH).data;
        const on = (x, y) => d[(y * CW + x) * 4 + 3] > 6;
        const rowHas = y => { for (let x = 0; x < CW; x++) if (on(x, y)) return true; return false; };
        let y0 = 0, y1 = CH - 1;
        while (y0 < CH && !rowHas(y0)) y0++;
        if (y0 === CH) return null;
        while (y1 > y0 && !rowHas(y1)) y1--;
        let x0 = CW, x1 = -1;
        for (let y = y0; y <= y1; y++) {
          for (let x = 0; x < x0; x++) if (on(x, y)) { x0 = x; break; }
          for (let x = CW - 1; x > x1; x--) if (on(x, y)) { x1 = x; break; }
        }
        return { x0, y0, x1: x1 + 1, y1: y1 + 1 };
      };

      const shape = (ctx, r) => {
        ctx.beginPath();
        if (r.t === 'ellipse') ctx.ellipse(r.cx * cs, r.cy * cs, r.rx * cs, r.ry * cs, 0, 0, Math.PI * 2);
        else {
          // Whole pixels, so two pieces cut along the same line meet without a seam.
          const x0 = Math.round(r.x0 * cs), y0 = Math.round(r.y0 * cs);
          ctx.rect(x0, y0, Math.round(r.x1 * cs) - x0, Math.round(r.y1 * cs) - y0);
        }
        ctx.fill();
      };

      // The skin colour of a picture: its most common light colour.
      const skinOf = (ctx) => {
        const all = ctx.getImageData(0, 0, CW, CH).data;
        const count = new Map();
        for (let i = 0; i < all.length; i += 16) {
          if (all[i + 3] < 250 || all[i] + all[i + 1] + all[i + 2] < 450) continue;
          const key = (all[i] >> 3) << 10 | (all[i + 1] >> 3) << 5 | (all[i + 2] >> 3);
          count.set(key, (count.get(key) || 0) + 1);
        }
        let best = -1, bestN = 0;
        for (const [k2, n] of count) if (n > bestN) { bestN = n; best = k2; }
        if (best < 0) return null;
        return [((best >> 10) & 31) * 8 + 4, ((best >> 5) & 31) * 8 + 4, (best & 31) * 8 + 4];
      };

      // Paint a limb's outline over in its own skin colour inside a box.
      const unline = (ctx, r) => {
        const skin = skinOf(ctx);
        if (!skin) return;
        const [sr, sg, sb] = skin;
        const x0 = Math.max(0, Math.floor(r.x0 * cs)), y0 = Math.max(0, Math.floor(r.y0 * cs));
        const x1 = Math.min(CW, Math.ceil(r.x1 * cs)), y1 = Math.min(CH, Math.ceil(r.y1 * cs));
        if (x1 <= x0 || y1 <= y0) return;
        const im = ctx.getImageData(x0, y0, x1 - x0, y1 - y0), d = im.data;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] === 0) continue;
          const dark = 1 - Math.min(1, (d[i] + d[i + 1] + d[i + 2]) / (sr + sg + sb));
          if (dark <= 0.02) continue;
          d[i] = sr; d[i + 1] = sg; d[i + 2] = sb;
        }
        ctx.putImageData(im, x0, y0);
      };

      const regionParts = CFG.parts.filter(p => hasRegion(p) && imgs[p.file]);

      // A layer that bends while drawn gets a mesh: a grid of points laid over
      // its picture, each with weights for how it follows the body (see
      // drawMesh). Only the grid cells with something in them are kept.
      // c: the layer's canvas, (ox, oy): its pivot inside it, weigh(ax, ay) gets
      // a point in source px and returns its weights.
      const meshOf = (c, ox, oy, pivot, weigh, n = MESH_CELLS) => {
        const W = c.width, H = c.height;
        const d = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
        const G = Math.max(8, Math.ceil(Math.max(W, H) / n));
        const nx = Math.ceil(W / G), ny = Math.ceil(H / G);
        const pv = CFG.particles[pivot];
        const pts = [];
        for (let j = 0; j <= ny; j++) {
          for (let i = 0; i <= nx; i++) {
            const u = Math.min(W, i * G), v = Math.min(H, j * G);
            const sx = (u - ox) / cs, sy = (v - oy) / cs;          // source px from the pivot
            pts.push(Object.assign({ u, v, sx, sy }, weigh(pv.x + sx, pv.y + sy)));
          }
        }
        const cells = [];
        for (let j = 0; j < ny; j++) {
          for (let i = 0; i < nx; i++) {
            const x0 = i * G, y0 = j * G, x1 = Math.min(W, x0 + G), y1 = Math.min(H, y0 + G);
            let any = false;
            for (let y = y0; y < y1 && !any; y++) {
              for (let x = x0; x < x1; x++) if (d[(y * W + x) * 4 + 3]) { any = true; break; }
            }
            if (any) cells.push(j * (nx + 1) + i);
          }
        }
        return { nx, pts, cells };
      };
      // Skirt-like layers hang from the middle of their waistband: t is how far
      // down a point is (0 waist .. 1 hem), side how far across (-1 left edge
      // .. +1 right edge). The waistband stays on the body; further down the
      // cloth swings and blows more and more (see drawMesh).
      const legMesh = (c, ox, oy, x0, topY, x1, botY) => {
        const cx = CFG.particles.P.x, half = Math.max(1, cx - x0, x1 - cx);
        const m = meshOf(c, ox, oy, 'P', (ax, ay) => ({
          t: Math.max(0, Math.min(1, (ay - topY) / Math.max(1, botY - topY))),
          side: Math.max(-1, Math.min(1, (ax - cx) / half)),
        }), FINE_CELLS);
        m.waist = topY - CFG.particles.P.y;               // the waistband, source px below the pivot
        return m;
      };
      // The over-the-chest layer: fully on the chest inside its circle, fading
      // out to nothing toward the shoulders and the belly, so a top or a bra
      // stretches with the bounce instead of tearing.
      const chestParts = CFG.parts.filter(p => p.offset && p.region && p.region.t === 'ellipse' && imgs[p.file]);
      // Above the top of the chest (the neckline, the tops of the shoulders) it
      // doesn't bounce at all, so a collar stays round the neck.
      const chestWeights = (ax, ay) => {
        const wt = {};
        for (const q of chestParts) {
          const r = q.region;
          const e = Math.hypot((ax - r.cx) / r.rx, (ay - r.cy) / r.ry);
          const n0 = r.cy - r.ry + 10, n1 = r.cy - r.ry * 0.25;
          const nt = Math.max(0, Math.min(1, (ay - n0) / (n1 - n0)));
          const neck = nt * nt * (3 - 2 * nt);
          wt[q.offset] = neck * (e <= 0.75 ? 1 : e >= 1.8 ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * (e - 0.75) / 1.05));
        }
        return wt;
      };
      const chestMesh = (c, ox, oy, sleeveSeams = []) => meshOf(c, ox, oy, 'N', (ax, ay) => {
        const wc = chestWeights(ax, ay);
        for (const { joint, sign, edge } of sleeveSeams) {
          const dy = ay - joint.y;
          const inside = edge(dy) - sign * (ax - joint.x);
          // Anchor the underarm fabric to the sleeve seam. Let the center
          // of the bodice and the fabric farther down follow the chest.
          const hold = (1 - smooth((inside - 3) / 18)) * (1 - smooth((dy - 54) / 20));
          for (const offset in wc) wc[offset] *= 1 - hold;
        }
        return { wc };
      }, FINE_CELLS);

      const smooth = t => { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); };

      // ---- One-piece shirts and dresses: skinning weights ------------------
      // Every point of a one-piece garment (one PNG: bodice and both sleeves)
      // gets a weight for each arm; the rest of 1 is the torso's. They are
      // worked out once per outfit from the garment's own pixels, the body
      // and arm pictures and the skeleton, so any shape works: short or long
      // sleeves, sleeveless, one sleeve, loose or detached sleeves.
      //  - "arm" seeds: garment over (or near) an arm, outside the body and
      //    away from the shoulder joint. They follow that arm exactly.
      //  - "torso" seeds: garment over the body, away from both shoulder
      //    joints and at least SKIN.armpit from any arm seed (the neckline,
      //    the bodice, the waist).
      //  - everything else (the shoulder caps, the armpits, flaps of cloth)
      //    is filled in smoothly between them, along the fabric only (a
      //    harmonic fill over the garment's own pixels), so a sleeve that is
      //    not connected to the bodice never pulls it along.
      // Source px; tune in ragdoll_config.js (sleeveSkin).
      const SKIN = Object.assign({ joint: 34, armpit: 24, reach: 30, step: 4, cell: 12 }, CFG.sleeveSkin || {});
      const skinField = source => {
        const S = Math.max(2, SKIN.step), SW = CFG.SRC_W, SH = CFG.SRC_H;
        const gw = Math.ceil(SW / S), gh = Math.ceil(SH / S), n = gw * gh;
        const raster = paint => {
          const r = mkRead(gw, gh);
          r.x.imageSmoothingQuality = 'high';
          r.x.scale(gw / SW, gh / SH);
          paint(r.x);
          const d = r.x.getImageData(0, 0, gw, gh).data, m = new Uint8Array(n);
          for (let i = 0; i < n; i++) m[i] = d[i * 4 + 3] > 8 ? 1 : 0;
          return m;
        };
        // Chamfer distance (source px) to the nearest cell of a mask.
        const distTo = m => {
          const D = new Float32Array(n);
          for (let i = 0; i < n; i++) D[i] = m[i] ? 0 : 1e9;
          const pass = (y0, y1, dy, x0, x1, dx) => {
            for (let y = y0; y !== y1; y += dy) {
              for (let x = x0; x !== x1; x += dx) {
                const i = y * gw + x;
                if (!D[i]) continue;
                let v = D[i];
                const px = x - dx, py = y - dy;
                if (px >= 0 && px < gw) v = Math.min(v, D[i - dx] + 3);
                if (py >= 0 && py < gh) {
                  v = Math.min(v, D[i - dy * gw] + 3);
                  if (px >= 0 && px < gw) v = Math.min(v, D[i - dy * gw - dx] + 4);
                  if (x + dx >= 0 && x + dx < gw) v = Math.min(v, D[i - dy * gw + dx] + 4);
                }
                D[i] = v;
              }
            }
          };
          pass(0, gh, 1, 0, gw, 1);
          pass(gh - 1, -1, -1, gw - 1, -1, -1);
          for (let i = 0; i < n; i++) D[i] *= S / 3;
          return D;
        };
        const P = CFG.particles, neck = P.N;
        const armDefs = ['arm_L', 'arm_R'].map(id => CFG.parts.find(p => p.id === id)).filter(d => d && imgs[d.file]);
        const legPivots = CFG.parts.filter(p => p.drop && P[p.pivot]).map(p => P[p.pivot]);
        const garment = raster(x => x.drawImage(source, 0, 0, SW, SH));
        const body = raster(x => {
          if (bodyImg) x.drawImage(bodyImg, 0, 0, SW, SH);
          for (const q of chestParts) x.drawImage(imgs[q.file], 0, 0, SW, SH);
          // The skeleton's own torso as well, for body art with gaps in it.
          const hull = armDefs.map(d => P[d.pivot]).concat(legPivots.slice().reverse());
          if (hull.length >= 3) {
            x.beginPath();
            hull.forEach((q, k) => (k ? x.lineTo(q.x, q.y) : x.moveTo(q.x, q.y)));
            x.closePath();
            x.fill();
          }
        });
        const dBody = distTo(body);
        const arms = armDefs.map(def => {
          const J = P[def.pivot], H = P[def.child];
          const mask = raster(x => {
            x.drawImage(imgs[def.file], 0, 0, SW, SH);
            // The bone itself, as wide as a thin arm, for art that is missing.
            x.lineWidth = 44; x.lineCap = 'round';
            x.beginPath(); x.moveTo(J.x, J.y); x.lineTo(H.x, H.y); x.stroke();
          });
          return { id: def.id, J, side: Math.sign(J.x - neck.x) || 1, dArm: distTo(mask) };
        });
        // -2: not garment, -1: free (filled in), 0: torso seed, 1 + k: arm k's seed.
        const label = new Int8Array(n).fill(-2);
        let gy1 = -1;
        for (let i = 0; i < n; i++) {
          if (!garment[i]) continue;
          label[i] = -1;
          const x = (i % gw + 0.5) * S, y = (Math.floor(i / gw) + 0.5) * S;
          gy1 = Math.max(gy1, y);
          let best = -1, bestD = Infinity;
          arms.forEach((a, k) => {
            if (a.side * (x - neck.x) <= 0) return;
            const rJ = Math.hypot(x - a.J.x, y - a.J.y);
            // Clearly outside the body: a bodice that bulges a little past
            // the chest's outline (under a resting arm) stays the torso's.
            if (rJ > SKIN.joint && dBody[i] > SKIN.armpit && a.dArm[i] <= SKIN.reach && a.dArm[i] < bestD) {
              best = k; bestD = a.dArm[i];
            }
          });
          if (best >= 0) label[i] = 1 + best;
        }
        // A sleeve wraps its arm: keep a group of arm cells only if it covers
        // the arm's bone past the shoulder. Cloth that merely sticks out
        // beside the arm (a wide bodice under it) goes back to being free.
        arms.forEach((a, k) => {
          const H = P[armDefs[k].child], bx = H.x - a.J.x, by = H.y - a.J.y, bl = bx * bx + by * by || 1;
          const onBone = (x, y) => {
            const t = Math.max(0, Math.min(1, ((x - a.J.x) * bx + (y - a.J.y) * by) / bl));
            return Math.hypot(x - a.J.x - bx * t, y - a.J.y - by * t) <= S * 1.5;
          };
          const seen = new Uint8Array(n), queue = new Int32Array(n);
          for (let s = 0; s < n; s++) {
            if (label[s] !== 1 + k || seen[s]) continue;
            let head = 0, tail = 0, wraps = false;
            queue[tail++] = s; seen[s] = 1;
            while (head < tail) {
              const i = queue[head++], x = i % gw;
              if (!wraps && onBone((x + 0.5) * S, (Math.floor(i / gw) + 0.5) * S)) wraps = true;
              for (const j of [x > 0 ? i - 1 : -1, x < gw - 1 ? i + 1 : -1, i - gw, i + gw]) {
                if (j < 0 || j >= n || seen[j] || label[j] !== 1 + k) continue;
                seen[j] = 1; queue[tail++] = j;
              }
            }
            if (!wraps) for (let q = 0; q < tail; q++) label[queue[q]] = -1;
          }
        });
        const ids = arms.map(a => a.id);
        const seeded = new Uint8Array(n);
        let anyArm = false;
        for (let i = 0; i < n; i++) if (label[i] >= 1) { seeded[i] = 1; anyArm = true; }
        const fields = arms.map(() => new Float32Array(n));
        if (!anyArm) return { ids, at: () => 0 };          // sleeveless: all torso
        const dSeed = distTo(seeded);
        const free = [];
        for (let i = 0; i < n; i++) {
          if (label[i] !== -1) continue;
          const x = (i % gw + 0.5) * S, y = (Math.floor(i / gw) + 0.5) * S;
          const rJ = Math.min(...arms.map(a => Math.hypot(x - a.J.x, y - a.J.y)));
          const inBody = dBody[i] <= S && rJ > SKIN.joint;
          const waist = y > gy1 - 20 && dBody[i] <= SKIN.armpit;     // the hem / a dress's waist stays on the body
          // The farther from the shoulder, the farther a raised sleeve swings,
          // so the armpit's band of bending cloth widens with the distance.
          if ((inBody || waist) && dSeed[i] > SKIN.armpit + 0.25 * Math.max(0, rJ - SKIN.joint)) label[i] = 0;
          else free.push(i);
        }
        // Harmonic fill of the free cells (over-relaxed Gauss-Seidel), each
        // arm on its own; seeds stay fixed, the garment's edge is a free edge.
        const nb = i => {
          const x = i % gw, out = [];
          if (x > 0 && label[i - 1] !== -2) out.push(i - 1);
          if (x < gw - 1 && label[i + 1] !== -2) out.push(i + 1);
          if (i >= gw && label[i - gw] !== -2) out.push(i - gw);
          if (i + gw < n && label[i + gw] !== -2) out.push(i + gw);
          return out;
        };
        const links = free.map(nb);
        fields.forEach((v, k) => {
          for (let i = 0; i < n; i++) if (label[i] === 1 + k) v[i] = 1;
          for (let it = 0; it < 600; it++) {
            let delta = 0;
            for (let f = 0; f < free.length; f++) {
              const L = links[f];
              if (!L.length) continue;
              let s = 0;
              for (const j of L) s += v[j];
              const i = free[f], nv = Math.max(0, Math.min(1, v[i] + 1.85 * (s / L.length - v[i])));
              delta = Math.max(delta, Math.abs(nv - v[i]));
              v[i] = nv;
            }
            if (delta < 1e-4) break;
          }
        });
        // Carry the values a few cells past the garment's edge (mesh points
        // sit on a coarser grid, some of them just outside the cloth).
        let ring = [];
        const known = new Uint8Array(n);
        for (let i = 0; i < n; i++) if (label[i] !== -2) { known[i] = 1; ring.push(i); }
        for (let r = 0; r < 6 && ring.length; r++) {
          const next = [];
          for (const i of ring) {
            const x = i % gw;
            for (const j of [x > 0 ? i - 1 : -1, x < gw - 1 ? i + 1 : -1, i - gw, i + gw]) {
              if (j < 0 || j >= n || known[j]) continue;
              known[j] = 1;
              fields.forEach(v => { v[j] = v[i]; });
              next.push(j);
            }
          }
          ring = next;
        }
        // Bilinear sample of arm k's weight at source px (ax, ay).
        const at = (ax, ay, k) => {
          const v = fields[k];
          const fx = Math.max(0, Math.min(gw - 1.001, ax / S - 0.5)), fy = Math.max(0, Math.min(gh - 1.001, ay / S - 0.5));
          const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0, i = y0 * gw + x0;
          return (v[i] * (1 - tx) + v[i + 1] * tx) * (1 - ty) + (v[i + gw] * (1 - tx) + v[i + gw + 1] * tx) * ty;
        };
        return { ids, at, label, gw, gh, step: S };
      };
      // The one-piece garment's mesh: each point follows the torso (and the
      // chest's bounce) and each arm by its weights; drawMesh blends the
      // arms' turns by angle, so the shoulders and armpits bend like cloth
      // instead of folding flat. Cells are drawn sleeves first, bodice last:
      // where a lowered sleeve tucks in, the bodice stays on top of it.
      const sleeveMesh = (c, ox, oy, field) => {
        const cells = Math.max(MESH_CELLS, Math.ceil(Math.max(c.width, c.height) / (Math.max(4, SKIN.cell) * cs)));
        const m = meshOf(c, ox, oy, 'N', (ax, ay) => {
          const wa = {};
          let arm = 0;
          field.ids.forEach((id, k) => {
            const w = field.at(ax, ay, k);
            if (w > 0.002) { wa[id] = w; arm += w; }
          });
          const wc = chestWeights(ax, ay);
          for (const o in wc) wc[o] *= Math.max(0, 1 - arm);
          return { wa, wc };
        }, cells);
        const row = m.nx + 1;
        const armOf = i => { const q = m.pts[i]; let s = 0; for (const id in q.wa) s += q.wa[id]; return s; };
        const key = c0 => Math.max(armOf(c0), armOf(c0 + 1), armOf(c0 + row), armOf(c0 + row + 1));
        m.cells = m.cells.map(c0 => [c0, key(c0)]).sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(e => e[0]);
        m.skinned = true;
        m.field = field;                   // weights by source px: field.at(x, y, k) for field.ids[k]
        return m;
      };
      // The blowing part of a skirt: its pixels below the waistband line.
      let blowMask = null, blowY = 0;
      if (blow && cloth) {
        const bm = mkRead(CW, CH);
        bm.x.drawImage(blow, 0, 0);
        const bb = bboxOf(bm.x);
        if (bb) {
          blowY = blowFrom != null ? Math.round(blowFrom * cs) : bb.y0 + Math.round(BLOW_BAND * cs);
          bm.x.globalCompositeOperation = 'destination-in';
          bm.x.fillRect(0, blowY, CW, CH - blowY);
          blowMask = bm.c;
        }
      }
      const carried = CFG.parts.filter(p => p.carry && imgs[p.file]);
      const bodyPart = CFG.parts.find(p => p.rest);
      const bodyImg = bodyPart && imgs[bodyPart.file];
      let hangCut = null;                  // what hangs over the legs, cut out in the loop below
      const out = [];
      for (const part of CFG.parts) {
        const img = imgs[part.file];
        if (!img) continue;

        const art = mkRead(CW, CH);
        const putCarry = () => {
          art.x.save();
          art.x.beginPath();
          const c0 = part.carry, cx0 = Math.round(c0.x0 * cs), cy0 = Math.round(c0.y0 * cs);
          art.x.rect(cx0, cy0, Math.round(c0.x1 * cs) - cx0, Math.round(c0.y1 * cs) - cy0);
          art.x.clip();
          art.x.drawImage(bodyImg, 0, 0, CW, CH);
          art.x.restore();
        };
        if (part.carry && part.carryBelow && bodyImg) putCarry();
        if (!(part.drop && armCloth && armCloth.hideLegs)) art.x.drawImage(img, 0, 0, CW, CH);
        if (part.unline) unline(art.x, part.unline);
        if (part.rest) {
          const skin = skinOf(art.x);
          if (skin) this.skin = `rgb(${skin[0]},${skin[1]},${skin[2]})`;
          // The lumps that travel with the limbs are taken out of the torso...
          art.x.globalCompositeOperation = 'destination-out';
          for (const o of carried) shape(art.x, o.carry);
          art.x.globalCompositeOperation = 'source-over';
        } else if (part.carry && !part.carryBelow && bodyImg) {
          // ...and put on top of the limb that carries them.
          putCarry();
        }
        let box = bboxOf(art.x);

        // The clothes that belong to this part.
        let worn = null;
        if (cloth) {
          const w = mkRead(CW, CH);
          w.x.drawImage(cloth, 0, 0);
          if (hasRegion(part)) {
            w.x.globalCompositeOperation = 'destination-in';
            shape(w.x, part.region);
            // The chest wins where its region overlaps another (the arms
            // reach in over the side of the chest), so a bra cup only ever
            // moves with the chest.
            if (!part.offset) {
              w.x.globalCompositeOperation = 'destination-out';
              for (const o of regionParts) if (o.offset) shape(w.x, o.region);
            }
            if (part.drop && hang) {
              // A couple of pixels wider than the skirt itself, so its soft
              // edge doesn't leave a ghost outline on the legs.
              w.x.globalCompositeOperation = 'destination-out';
              const g = Math.max(1, Math.round(2 * cs));
              for (const [dx, dy] of [[0, 0], [g, 0], [-g, 0], [0, g], [0, -g]]) w.x.drawImage(hang, dx, dy);
            }
            if (blowMask) {
              w.x.globalCompositeOperation = 'destination-out';
              w.x.drawImage(blowMask, 0, 0);
            }
            if (!armArt && stiff && !part.offset) {
              const t = mkRead(CW, CH);
              t.x.drawImage(stiff, 0, 0);
              t.x.globalCompositeOperation = 'destination-in';
              shape(t.x, part.region);
              w.x.globalCompositeOperation = 'source-over';
              w.x.drawImage(t.c, 0, 0);
            }
          } else if (part.rest) {
            // The body takes whatever no other part claimed...
            w.x.globalCompositeOperation = 'destination-out';
            // bodyKeeps: the legs sit that many px lower than drawn, so the body keeps
            // a strip of clothes under the cut line (pants, tights). It covers the
            // gap that would open between the waist and the legs' clothes.
            for (const o of regionParts) {
              shape(w.x, o.bodyKeeps && o.region.t === 'rect'
                ? Object.assign({}, o.region, { y0: o.region.y0 + o.bodyKeeps }) : o.region);
            }
            // ...plus whatever hangs from the hips over the legs...
            if (hang) {
              const h = mkRead(CW, CH);
              h.x.drawImage(cloth, 0, 0);
              h.x.globalCompositeOperation = 'destination-in';
              h.x.drawImage(hang, 0, 0);
              const legs = mkRead(CW, CH);
              for (const o of regionParts) if (o.drop) shape(legs.x, o.region);
              h.x.drawImage(legs.c, 0, 0);
              // Its own part (built after this loop), so it can bend with the legs.
              hangCut = h.c;
            }
            // ...and a blowing skirt's waistband. (Below that it is the skirt
            // part, built after this loop.)
            if (blowMask) {
              const t = mkRead(CW, CH);
              t.x.drawImage(blow, 0, 0);
              // Cut along the line, not by the skirt's own soft edge, or a
              // faint ghost of its hem stays behind when it lifts.
              t.x.clearRect(0, blowY, CW, CH - blowY);
              w.x.globalCompositeOperation = 'source-over';
              w.x.drawImage(t.c, 0, 0);
            }
            if (under) {
              w.x.globalCompositeOperation = 'destination-over';
              w.x.drawImage(under, 0, 0);
            }
          } else {
            w.x.clearRect(0, 0, CW, CH);
          }
          const wb = bboxOf(w.x);
          if (wb) { worn = w.c; box = box ? { x0: Math.min(box.x0, wb.x0), y0: Math.min(box.y0, wb.y0), x1: Math.max(box.x1, wb.x1), y1: Math.max(box.y1, wb.y1) } : wb; }
        }
        if (!box) continue;

        const c = mk(box.x1 - box.x0, box.y1 - box.y0);
        const cx = c.getContext('2d');
        cx.drawImage(art.c, -box.x0, -box.y0);
        if (worn) cx.drawImage(worn, -box.x0, -box.y0);

        const pv = CFG.particles[part.pivot];
        const ch = CFG.particles[part.child] || CFG.soft[part.child];
        out.push({
          id: part.id, pivot: part.pivot, child: part.child, offset: part.offset, canvas: c,
          ox: pv.x * cs - box.x0, oy: pv.y * cs - box.y0,       // pivot inside the part's canvas
          restAngle: Math.atan2(ch.y - pv.y, ch.x - pv.x),
        });
      }
      // The skirt: the part of a blowing garment below its waistband, in one
      // piece. It turns with the body and is drawn right after it, over the
      // legs. While the pet falls it flares up from the waistband (see draw()).
      if (blowMask) {
        // `blow` holds the blowing clothes on their own (not in `cloth`), so
        // whatever is worn under the skirt is still there when it lifts.
        const h = mkRead(CW, CH);
        h.x.drawImage(blow, 0, 0);
        h.x.globalCompositeOperation = 'destination-in';
        // From 3 px above the waistband line, so it overlaps what the body
        // keeps and no seam shows where the two meet.
        h.x.fillRect(0, blowY - 3, CW, CH - blowY + 3);
        const bx = bboxOf(h.x);
        if (bx) {
          const c = mk(bx.x1 - bx.x0, bx.y1 - bx.y0);
          c.getContext('2d').drawImage(h.c, -bx.x0, -bx.y0);
          const pv = CFG.particles.P, ch = CFG.particles.N;
          const at = out.findIndex(o => o.id === 'body') + 1;
          const ox = pv.x * cs - bx.x0, oy = pv.y * cs - bx.y0;
          out.splice(at, 0, {
            id: 'skirt', pivot: 'P', child: 'N', canvas: c, flare: blowY / cs,
            ox, oy, restAngle: Math.atan2(ch.y - pv.y, ch.x - pv.x),
            mesh: legMesh(c, ox, oy, bx.x0 / cs, bx.y0 / cs, bx.x1 / cs, bx.y1 / cs),
          });
        }
      }
      // What hangs from the hips over the legs (panties, a skirt or dress that
      // doesn't blow): drawn right after the body, under a blowing skirt, and
      // bent with the legs like the skirt.
      if (hangCut) {
        const hb = bboxOf(hangCut.getContext('2d', { willReadFrequently: true }));
        if (hb) {
          const c = mk(hb.x1 - hb.x0, hb.y1 - hb.y0);
          c.getContext('2d').drawImage(hangCut, -hb.x0, -hb.y0);
          const pv = CFG.particles.P, ch = CFG.particles.N;
          const ox = pv.x * cs - hb.x0, oy = pv.y * cs - hb.y0;
          out.splice(out.findIndex(o => o.id === 'body') + 1, 0, {
            id: 'hang', pivot: 'P', child: 'N', canvas: c,
            ox, oy, restAngle: Math.atan2(ch.y - pv.y, ch.x - pv.x),
            mesh: legMesh(c, ox, oy, hb.x0 / cs, hb.y0 / cs, hb.x1 / cs, hb.y1 / cs),
          });
        }
      }

      // The body's over-the-chest layer: a copy of the body's frame drawn after
      // the chest, so it moves with the body but covers the chest.
      let overAll = over;
      if (stiff) {
        // A stiff garment's share: all of it but what the arms, legs and head took
        // (all of it when the sleeves are their own pictures).
        const t = mkRead(CW, CH);
        if (over) t.x.drawImage(over, 0, 0);   // under the top: a top covers a bra
        const st = mkRead(CW, CH);
        st.x.drawImage(stiff, 0, 0);
        if (!armArt) {
          st.x.globalCompositeOperation = 'destination-out';
          for (const o of regionParts) if (!o.offset) shape(st.x, o.region);
        }
        t.x.drawImage(st.c, 0, 0);
        overAll = t.c;
      }
      if (overTop) {
        const t = mkRead(CW, CH);
        if (overAll) t.x.drawImage(overAll, 0, 0);
        t.x.drawImage(overTop, 0, 0);
        overAll = t.c;
      }
      if (overAll && bboxOf(overAll.getContext('2d', { willReadFrequently: true }))) {
        const o = mkRead(CW, CH);
        o.x.drawImage(overAll, 0, 0);
        const b = bboxOf(o.x);
        const c = mk(b.x1 - b.x0, b.y1 - b.y0);
        c.getContext('2d').drawImage(o.c, -b.x0, -b.y0);
        const pv = CFG.particles.N, ch = CFG.particles.P;
        let at = out.length;
        for (let i = out.length - 1; i >= 0; i--) if (out[i].offset || out[i].id === 'body') { at = i + 1; break; }
        const ox = pv.x * cs - b.x0, oy = pv.y * cs - b.y0;
        const mesh = chestParts.length ? chestMesh(c, ox, oy) : null;
        out.splice(at, 0, {
          id: 'body_over', pivot: 'N', child: 'P', canvas: c,
          ox, oy, restAngle: Math.atan2(ch.y - pv.y, ch.x - pv.x),
          mesh,
        });
      }
      // Sleeves: each arm's clothing is its own picture, drawn above the body and
      // turned with that arm (nothing is cut out of the garments).
      for (const id of ['arm_L', 'arm_R', 'leg_L', 'leg_R']) {
        const src = armCloth && armCloth[id];
        const def = CFG.parts.find(p => p.id === id);
        if (!src || !def) continue;
        const r = mkRead(CW, CH);
        r.x.drawImage(src, 0, 0);
        const b = bboxOf(r.x);
        if (!b) continue;
        const c = mk(b.x1 - b.x0, b.y1 - b.y0);
        c.getContext('2d').drawImage(r.c, -b.x0, -b.y0);
        const pv = CFG.particles[def.pivot], ch = CFG.particles[def.child];
        const sleeve = {
          id: id + '_cloth', pivot: def.pivot, child: def.child, canvas: c, lift: def.lift,   // lift: the sleeve rides up with its arm
          ox: pv.x * cs - b.x0, oy: pv.y * cs - b.y0,
          restAngle: Math.atan2(ch.y - pv.y, ch.x - pv.x),
        };
        if (def.drop) {
          // Leg pictures (<garment>_L / _R: shoes, socks) turn with their leg,
          // right above it.
          const legAt = out.findIndex(o => o.id === id);
          if (legAt >= 0) out.splice(legAt + 1, 0, sleeve); else out.push(sleeve);
          // What is worn over the leg pictures (pants over shoes): this leg's share
          // of it, drawn again right above them.
          if (armCloth.legTop && def.region) {
            const t = mkRead(CW, CH);
            t.x.drawImage(armCloth.legTop, 0, 0);
            t.x.globalCompositeOperation = 'destination-in';
            shape(t.x, def.region);
            const tb = bboxOf(t.x);
            if (tb) {
              const tc = mk(tb.x1 - tb.x0, tb.y1 - tb.y0);
              tc.getContext('2d').drawImage(t.c, -tb.x0, -tb.y0);
              out.splice(out.indexOf(sleeve) + 1, 0, {
                id: id + '_cloth_top', pivot: def.pivot, child: def.child, canvas: tc,
                ox: pv.x * cs - tb.x0, oy: pv.y * cs - tb.y0,
                restAngle: sleeve.restAngle,
              });
            }
          }
          continue;
        }
        // A sleeve goes just behind the top (the body's over-the-chest layer), so
        // the top's own picture lies over the sleeve root; without one, last.
        const topAt = out.findIndex(o => o.id === 'body_over');
        if (topAt >= 0) out.splice(topAt, 0, sleeve); else out.push(sleeve);
      }
      // A single source PNG can be sliced into rounded sleeves at runtime.
      // The circular cap is concentric with the real shoulder pivot, so it
      // does not sweep a square edge across the bodice when an arm turns.
      // Flood-fill only opaque pixels reachable from the outer sleeve: a
      // detached sleeve must not cut a phantom circle out of the bodice.
      const roundSleeves = source => {
        const base = mkRead(CW, CH);
        base.x.drawImage(source, 0, 0);
        const original = base.x.getImageData(0, 0, CW, CH);
        const torso = base.x.getImageData(0, 0, CW, CH);
        const pixels = original.data, count = CW * CH, sleeves = [];
        const options = CFG.sleeveJoint || {};
        const radius = Math.max(12, Math.min(48, Number(options.radius) || 32));
        const overlap = Math.max(0, Math.min(radius / 3, Number(options.overlap ?? 4) || 0));
        const queue = new Int32Array(count);
        for (const [id, sign] of [['arm_L', -1], ['arm_R', 1]]) {
          const def = CFG.parts.find(p => p.id === id);
          if (!def || !imgs[def.file]) continue;
          const joint = CFG.particles[def.pivot];
          const mask = new Uint8Array(count);
          const x0 = sign < 0 ? 0 : Math.max(0, Math.floor((joint.x - radius) * cs));
          const x1 = sign < 0 ? Math.min(CW, Math.ceil((joint.x + radius) * cs)) : CW;
          const y0 = Math.max(0, Math.floor(Math.min(575, joint.y - radius) * cs));
          const y1 = Math.min(CH, Math.ceil(Math.max(def.region.y1, joint.y + radius) * cs));
          let tail = 0;
          // Curve the cut toward the armpit as it moves down the bodice.
          // Clip the inward side of the round cap along that same seam so
          // neckline and bodice outlines do not rotate with the sleeve.
          const edge = dy => {
            const t = Math.max(0, Math.min(1, (dy + 3) / (2.2 * radius)));
            return radius * (0.11 + 1.07 * Math.sin(t * Math.PI / 2) + 0.34 * (1 - t) * Math.sin(t * Math.PI));
          };
          const seam = Array.from({ length: y1 - y0 }, (_, row) => edge((y0 + row + 0.5) / cs - joint.y));
          const candidate = (outward, dy, cut, inset) => {
            const rr = radius - inset;
            return outward >= cut + inset ||
              (outward >= cut - 2 + inset && outward * outward + dy * dy <= rr * rr);
          };
          for (let y = y0; y < y1; y++) {
            const dy = (y + 0.5) / cs - joint.y;
            for (let x = x0; x < x1; x++) {
              const i = y * CW + x;
              if (!pixels[i * 4 + 3]) continue;
              const dx = (x + 0.5) / cs - joint.x;
              const outward = sign * dx, cut = seam[y - y0];
              if (!candidate(outward, dy, cut, 0)) continue;
              mask[i] = 1;
              // Seed from well inside the sleeve. A wide bodice by
              // itself should never produce a moving shoulder cap.
              if (outward >= radius + 14 && outward >= cut + 8) {
                mask[i] = 2;
                queue[tail++] = i;
              }
            }
          }
          if (!tail) continue;
          for (let q = 0; q < tail; q++) {
            const i = queue[q], x = i % CW, y = Math.floor(i / CW);
            for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) {
              const nx = x + ox, ny = y + oy;
              if ((!ox && !oy) || nx < x0 || nx >= x1 || ny < y0 || ny >= y1) continue;
              const j = ny * CW + nx;
              if (mask[j] !== 1) continue;
              mask[j] = 2;
              queue[tail++] = j;
            }
          }
          const sleeve = mkRead(CW, CH), data = sleeve.x.createImageData(CW, CH);
          for (let q = 0; q < tail; q++) {
            const i = queue[q], j = i * 4, x = i % CW, y = Math.floor(i / CW);
            data.data.set(pixels.subarray(j, j + 4), j);
            const dx = (x + 0.5) / cs - joint.x, dy = (y + 0.5) / cs - joint.y;
            // Keep a small overlap along the cut to cover chest movement
            // and antialiasing. Keep it narrow away from the joint.
            const cap = dx * dx + dy * dy <= radius * radius;
            if (candidate(sign * dx, dy, seam[y - y0], cap ? overlap : Math.min(2, overlap))) {
              torso.data[j + 3] = 0;
            }
          }
          sleeve.x.putImageData(data, 0, 0);
          const b = bboxOf(sleeve.x);
          if (!b) continue;
          const c = mk(b.x1 - b.x0, b.y1 - b.y0);
          c.getContext('2d').drawImage(sleeve.c, -b.x0, -b.y0);
          const tip = CFG.particles[def.child];
          const jointPixel = Math.floor(joint.y * cs) * CW + Math.floor((joint.x + sign * (edge(0) + 3)) * cs);
          sleeves.push({
            id: id + '_round_cloth', pivot: def.pivot, child: def.child,
            shoulderCovered: mask[jointPixel] === 2 && pixels[jointPixel * 4 + 3] > 127,
            seam: { joint, sign, edge },
            canvas: c, lift: def.lift,
            ox: joint.x * cs - b.x0, oy: joint.y * cs - b.y0,
            restAngle: Math.atan2(tip.y - joint.y, tip.x - joint.x),
          });
        }
        base.x.putImageData(torso, 0, 0);
        return { torso: base.c, sleeves };
      };

      // One upper garment, drawn above the body/chest and under the head.
      // By default it stays in one piece and is skinned to the torso and
      // both arms (sleeveMesh). sleeveSkin: false in ragdoll_config.js
      // brings back the older rigid round sleeve caps (sleeveJoint).
      if (armCloth && armCloth.meshUpper) {
        const round = CFG.sleeveSkin === false && !!CFG.sleeveJoint;
        const cut = round ? roundSleeves(armCloth.meshUpper) : { torso: armCloth.meshUpper, sleeves: [] };
        const at = out.findIndex(o => o.id === 'head');
        const insertAt = at < 0 ? out.length : at;
        out.splice(insertAt, 0, ...cut.sleeves);
        const b = bboxOf(cut.torso.getContext('2d', { willReadFrequently: true }));
        if (b) {
          const c = mk(b.x1 - b.x0, b.y1 - b.y0);
          c.getContext('2d').drawImage(cut.torso, -b.x0, -b.y0);
          const pv = CFG.particles.N, ch = CFG.particles.P;
          const ox = pv.x * cs - b.x0, oy = pv.y * cs - b.y0;
          const seams = cut.sleeves.filter(sleeve => sleeve.shoulderCovered).map(sleeve => sleeve.seam);
          out.splice(insertAt + cut.sleeves.length, 0, {
            id: 'garment_mesh', pivot: 'N', child: 'P', canvas: c, ox, oy,
            restAngle: Math.atan2(ch.y - pv.y, ch.x - pv.x),
            mesh: round ? (chestParts.length ? chestMesh(c, ox, oy, seams) : null) : sleeveMesh(c, ox, oy, skinField(cut.torso)),
          });
        }
      }
      // The collar of a suit, over the neck (see buildArt's caller): rides with the chest.
      if (armCloth && armCloth.collar) {
        const r = mkRead(CW, CH);
        r.x.drawImage(armCloth.collar, 0, 0);
        const b = bboxOf(r.x);
        if (b) {
          const c = mk(b.x1 - b.x0, b.y1 - b.y0);
          c.getContext('2d').drawImage(r.c, -b.x0, -b.y0);
          const pv = CFG.particles.N, ch = CFG.particles.P;
          const ox = pv.x * cs - b.x0, oy = pv.y * cs - b.y0;
          out.push({
            id: 'collar', pivot: 'N', child: 'P', canvas: c,
            ox, oy, restAngle: Math.atan2(ch.y - pv.y, ch.x - pv.x),
            mesh: chestParts.length ? chestMesh(c, ox, oy) : null,
          });
        }
      }
      // Back pieces of clothes: behind the legs and body, turned with the torso.
      if (back) {
        const r = mkRead(CW, CH);
        r.x.drawImage(back, 0, 0);
        const b = bboxOf(r.x);
        if (b) {
          const c = mk(b.x1 - b.x0, b.y1 - b.y0);
          c.getContext('2d').drawImage(r.c, -b.x0, -b.y0);
          const pv = CFG.particles.N, ch = CFG.particles.P;
          let at = out.findIndex(o => o.id === 'leg_L' || o.id === 'leg_R');
          if (at < 0) at = 0;
          out.splice(at, 0, {
            id: 'body_back', pivot: 'N', child: 'P', canvas: c,
            ox: pv.x * cs - b.x0, oy: pv.y * cs - b.y0,
            restAngle: Math.atan2(ch.y - pv.y, ch.x - pv.x),
          });
        }
      }
      this.parts = out;
      this.artScale = cs;
    }

    // A copy of `src` with the CSS filter `tint` baked in, made once per
    // picture and tint. A live ctx.filter re-filters every part on every
    // frame, which cost a borrowed-art character (drawFilter) most of the
    // frame; drawing a ready copy costs the same as drawing the plain one.
    // Part canvases are made new by every buildArt, so a cached copy is
    // never out of date.
    tinted(src, tint) {
      let byTint = TINTS.get(src);
      if (!byTint) TINTS.set(src, byTint = new Map());
      let c = byTint.get(tint);
      if (!c) {
        c = document.createElement('canvas');
        c.width = src.width; c.height = src.height;
        const x = c.getContext('2d');
        x.filter = tint;
        x.drawImage(src, 0, 0);
        byTint.clear();                    // one tint per picture is all a character uses
        byTint.set(tint, c);
      }
      return c;
    }

    // A CSS colour with the CSS filter `tint` applied, for the shapes that
    // draw() paints itself (the skin over the armpits).
    tintedColor(color, tint) {
      const key = color + '|' + tint;
      if (!TINT_COLORS.has(key)) {
        const c = document.createElement('canvas');
        c.width = c.height = 1;
        const x = c.getContext('2d', { willReadFrequently: true });
        x.filter = tint;
        x.fillStyle = color;
        x.fillRect(0, 0, 1, 1);
        const d = x.getImageData(0, 0, 1, 1).data;
        TINT_COLORS.set(key, d[3] ? `rgb(${d[0]},${d[1]},${d[2]})` : color);
      }
      return TINT_COLORS.get(key);
    }

    // Draw onto `ctx`, whose origin sits at screen (originX, originY) and whose
    // units are CSS px. Parts are stored at device resolution, hence 1/dpr.
    // `tint` (optional): a CSS filter (game_config.js drawFilter) for a
    // character drawn with another character's art. Same look as setting
    // ctx.filter around draw(), at the cost of a plain draw.
    draw(ctx, originX, originY, dpr, tint) {
      if (!this.parts) return;
      const inv = 1 / dpr;
      const tone = tint && tint !== 'none' && typeof document !== 'undefined' ? tint : null;
      this._tone = tone;
      const th = this.frameAngle('torso');
      const placed = {};                   // where each part was drawn, for the shoulder lines
      for (const part of this.parts) {
        const a = this.p[part.pivot], b = this.p[part.child];
        let ax = a.x, ay = a.y, ang;
        if (part.offset) {
          // The chest: turns with the torso, then slips by however far its
          // soft joint has strayed from where it would sit if bolted on.
          const t = this.softTarget(part.offset), j = this.p[part.offset];
          ax += j.x - t.x; ay += j.y - t.y;
          ang = th;
        } else {
          ang = Math.atan2(b.y - a.y, b.x - a.x) - part.restAngle;
          if (part.drop) {
            // The legs sit a little lower than drawn in the part files.
            const d = CFG.LEG_DROP * this.k;
            ax += -Math.sin(th) * d; ay += Math.cos(th) * d;
          }
          if (part.lift) {
            // Raising the arm lifts the shoulder: up the body, and a little inward.
            const L = CFG.shoulderLift;
            const raise = part.lift * wrap(this.ang(part.pivot, part.child) - (this.restAng(part.pivot, part.child) + th)) / DEG;
            const f = Math.max(0, Math.min(1.2, (raise - L.from) / (L.full - L.from)));
            const up = f * L.up * this.k, inward = f * L.in * this.k * part.lift;
            ax += Math.sin(th) * up + Math.cos(th) * inward;
            ay += -Math.cos(th) * up + Math.sin(th) * inward;
          }
        }
        ctx.save();
        ctx.translate(ax - originX, ay - originY);
        ctx.rotate(ang);
        if (part.flare !== undefined && !part.mesh && this.skirtLift > 0.002) {
          // The skirt blown up by the air while falling: it billows out
          // sideways and its hem lifts toward the hips, the more the faster
          // it falls.
          const lift = this.skirtLift;
          const hy = (part.flare - CFG.particles[part.pivot].y) * this.k;
          ctx.translate(0, hy);
          ctx.scale(1 + SKIRT_WIDEN * lift, 1 - SKIRT_FOLD * lift);
          ctx.translate(0, -hy);
        }
        const pic = tone ? this.tinted(part.canvas, tone) : part.canvas;
        if (!(part.mesh && this.drawMesh(ctx, part, inv, ang, pic))) {
          ctx.drawImage(pic, -part.ox * inv, -part.oy * inv, pic.width * inv, pic.height * inv);
        }
        ctx.restore();
        placed[part.id] = { x: ax, y: ay, ang, pivot: part.pivot, shoulderCovered: part.shoulderCovered };
        if (part.id === 'body') this.drawShoulders(ctx, originX, originY, th, placed, 'armpits');
      }
      // The shoulder lines go on last: the head picture's neck covers the top of
      // the shoulders, and drawn under it the lines vanished, leaving the arms
      // looking stuck straight into the chest.
      // A moving sleeve already has its own outline over the shoulder.
      this.drawShoulders(ctx, originX, originY, th, placed, 'shoulders');
    }

    // Draw a bending layer through its mesh, in its part's frame (already
    // translated to the pivot and turned by `ang`). Each mesh point moves by:
    //  - the chest's bounce (wc), turned into the part's frame, and/or
    //  - a skirt's swing (t / side): it turns about the middle of the waistband,
    //    each side by its own hem's angle and more the lower down it is, so the
    //    cloth bends like a pendulum instead of pivoting stiffly at the hips;
    //    and, while it blows (a skirt with `flare`), it opens like an umbrella:
    //    the sides swing up and out and the front lifts toward the waist.
    // Every cell is drawn as two triangles, each stretched from the picture to
    // where its corners went, so the layer bends smoothly with no gaps.
    // Returns false (draw it flat) when nothing has moved.
    drawMesh(ctx, part, inv, ang, pic = part.canvas) {
      const M = part.mesh, pts = M.pts;
      const pose = this.meshPose(part, ang);
      if (!pose) return false;
      const X = pose.X, Y = pose.Y;

      const cv = pic, row = M.nx + 1;
      // Each cell is drawn as one patch of the picture stretched onto the
      // parallelogram that best fits where its four corners went (no clipping,
      // which is what makes this cheap). A couple of px of overlap hides the
      // tiny mismatch between neighbouring patches.
      const OV = 2;
      // Into the part's frame: canvas px of the picture, with the pivot at 0.
      ctx.save();
      ctx.translate(-part.ox * inv, -part.oy * inv);
      const sx0 = part.ox * inv, sy0 = part.oy * inv;
      // One triangle of a cell, mapped exactly and clipped to itself (grown
      // by a fraction of a px so neighbours meet without a hairline).
      // (u0, v0) -> P, (u0 + du, v0) -> Q, (u0, v0 + dv) -> R.
      const tri = (P, Q, R, u0, v0, du, dv, uMin, vMin, uMax, vMax) => {
        const ax = (X[Q] - X[P]) / du, ay = (Y[Q] - Y[P]) / du;
        const bx = (X[R] - X[P]) / dv, by = (Y[R] - Y[P]) / dv;
        const ex = X[P] + sx0 - ax * u0 - bx * v0, ey = Y[P] + sy0 - ay * u0 - by * v0;
        const cx = (X[P] + X[Q] + X[R]) / 3 + sx0, cy = (Y[P] + Y[Q] + Y[R]) / 3 + sy0;
        ctx.save();
        ctx.beginPath();
        for (const i of [P, Q, R]) {
          const px = X[i] + sx0, py = Y[i] + sy0, d = Math.hypot(px - cx, py - cy) || 1, g = 1 + 0.9 / d;
          ctx.lineTo(cx + (px - cx) * g, cy + (py - cy) * g);
        }
        ctx.closePath();
        ctx.clip();
        ctx.transform(ax, ay, bx, by, ex, ey);
        ctx.drawImage(cv, uMin, vMin, uMax - uMin, vMax - vMin, uMin, vMin, uMax - uMin, vMax - vMin);
        ctx.restore();
      };
      // Cells that did not move at all (the bodice while only an arm moves)
      // are drawn together at the end as the flat picture clipped to them:
      // the same pixels as at rest, with no doubled edges between cells.
      const k = this.k, still = [];
      const unmoved = i => Math.abs(X[i] - pts[i].sx * k) < 0.05 && Math.abs(Y[i] - pts[i].sy * k) < 0.05;
      for (const c of M.cells) {
        const a0 = c, a1 = c + 1, a2 = c + row, a3 = c + row + 1;   // TL, TR, BL, BR
        const p0 = pts[a0], p3 = pts[a3];
        const cw = p3.u - p0.u, ch = p3.v - p0.v;
        if (cw <= 0 || ch <= 0) continue;
        if (unmoved(a0) && unmoved(a1) && unmoved(a2) && unmoved(a3)) { still.push(c); continue; }
        // A cell bent too much for one parallelogram (where a sleeve turns
        // away from the bodice) is drawn as its two triangles, exactly.
        const bx4 = X[a1] + X[a2] - X[a0] - X[a3], by4 = Y[a1] + Y[a2] - Y[a0] - Y[a3];
        if (M.skinned && bx4 * bx4 + by4 * by4 > 0.36) {
          const u0 = Math.max(0, p0.u - OV), v0 = Math.max(0, p0.v - OV);
          const u1 = Math.min(cv.width, p3.u + OV), v1 = Math.min(cv.height, p3.v + OV);
          tri(a0, a1, a2, p0.u, p0.v, cw, ch, u0, v0, u1, v1);
          tri(a3, a2, a1, p3.u, p3.v, -cw, -ch, u0, v0, u1, v1);
          continue;
        }
        // Axes: the average of the two horizontal edges and the two vertical ones.
        const ax = ((X[a1] - X[a0]) + (X[a3] - X[a2])) / 2 / cw, ay = ((Y[a1] - Y[a0]) + (Y[a3] - Y[a2])) / 2 / cw;
        const bx = ((X[a2] - X[a0]) + (X[a3] - X[a1])) / 2 / ch, by = ((Y[a2] - Y[a0]) + (Y[a3] - Y[a1])) / 2 / ch;
        const mx = (X[a0] + X[a1] + X[a2] + X[a3]) / 4 + sx0, my = (Y[a0] + Y[a1] + Y[a2] + Y[a3]) / 4 + sy0;
        const cu = p0.u + cw / 2, cvv = p0.v + ch / 2;
        const u0 = Math.max(0, p0.u - OV), v0 = Math.max(0, p0.v - OV);
        const u1 = Math.min(cv.width, p3.u + OV), v1 = Math.min(cv.height, p3.v + OV);
        ctx.save();
        // Maps picture px (u, v) to (mx, my) + (u - cu) * a + (v - cv) * b.
        ctx.transform(ax, ay, bx, by, mx - ax * cu - bx * cvv, my - ay * cu - by * cvv);
        ctx.drawImage(cv, u0, v0, u1 - u0, v1 - v0, u0, v0, u1 - u0, v1 - v0);
        ctx.restore();
      }
      if (still.length) {
        ctx.save();
        ctx.beginPath();
        for (const c of still) {
          const p0 = pts[c], p3 = pts[c + row + 1];
          ctx.rect(p0.u * inv, p0.v * inv, (p3.u - p0.u) * inv, (p3.v - p0.v) * inv);
        }
        ctx.clip();
        ctx.drawImage(cv, 0, 0, cv.width * inv, cv.height * inv);
        ctx.restore();
      }
      ctx.restore();
      return true;
    }

    // Where each point of a bending layer's mesh goes this frame, in the
    // part's frame (pivot at 0, turned by `ang`), CSS px: { X, Y, moved }, or
    // null when nothing has moved (draw it flat). The arrays are reused from
    // frame to frame. A one-piece garment's point turns with each arm by its
    // weight (wa): the turn is blended by ANGLE about that arm's shoulder,
    // so a half-weighted shoulder point turns half as far and keeps its
    // distance from the joint (blending the two positions instead would
    // pinch the cloth toward the shoulder as the arm rises).
    meshPose(part, ang) {
      const k = this.k, M = part.mesh, pts = M.pts;
      if (ang === undefined) {
        const a = this.p[part.pivot], b = this.p[part.child];
        ang = Math.atan2(b.y - a.y, b.x - a.x) - part.restAngle;
      }
      const ca = Math.cos(-ang), sa = Math.sin(-ang);
      const chest = {};
      for (const n of SOFT) {
        if (!CFG.soft[n] || CFG.soft[n].anchor !== 'torso') continue;
        const t = this.softTarget(n), j = this.p[n];
        const dx = j.x - t.x, dy = j.y - t.y;
        chest[n] = { x: dx * ca - dy * sa, y: dx * sa + dy * ca };   // screen -> part frame
      }
      // Arm transforms expressed in the torso layer's local coordinates.
      // This matches the same joint/angle used by the independent arm sprite.
      const arms = {};
      if (part.id === 'garment_mesh') {
        const origin = this.p[part.pivot], restOrigin = CFG.particles[part.pivot];
        for (const id of ['arm_L', 'arm_R']) {
          const def = CFG.parts.find(p => p.id === id);
          if (!def) continue;
          const a = this.p[def.pivot], b = this.p[def.child];
          if (!a || !b) continue;
          const source = CFG.particles[def.pivot];
          const rel = Math.atan2(b.y - a.y, b.x - a.x) - this.restAng(def.pivot, def.child) - ang;
          let dx = a.x - origin.x, dy = a.y - origin.y;
          if (def.lift) {
            const L = CFG.shoulderLift, th = this.frameAngle('torso');
            const raise = def.lift * wrap(this.ang(def.pivot, def.child) - (this.restAng(def.pivot, def.child) + th)) / DEG;
            const f = Math.max(0, Math.min(1.2, (raise - L.from) / (L.full - L.from)));
            dx += Math.sin(th) * f * L.up * k + Math.cos(th) * f * L.in * k * def.lift;
            dy += -Math.cos(th) * f * L.up * k + Math.sin(th) * f * L.in * k * def.lift;
          }
          arms[id] = { x: dx * ca - dy * sa, y: dx * sa + dy * ca,
            sx: source.x - restOrigin.x, sy: source.y - restOrigin.y,
            rel: wrap(rel) };
        }
      }
      const aL = this.hem.L.a, aR = this.hem.R.a;
      const lift = part.flare !== undefined ? this.skirtLift : 0;
      // Where each point goes, in the part's frame, CSS px.
      let moved = 0;
      if (!M.X || M.X.length !== pts.length) { M.X = new Float32Array(pts.length); M.Y = new Float32Array(pts.length); }
      const X = M.X, Y = M.Y;
      for (let i = 0; i < pts.length; i++) {
        const q = pts[i];
        let sx = q.sx, sy = q.sy;
        if (q.t !== undefined && q.t > 0) {
          // Source px from the middle of the waistband, as a distance and an
          // angle from straight down (positive toward the right).
          const dy = sy - M.waist;
          let rho = Math.hypot(sx, dy), phi = Math.atan2(sx, dy);
          const left = Math.max(0, Math.min(1, 0.5 - 0.7 * q.side));
          phi -= (aL * left + aR * (1 - left)) * Math.pow(q.t, 1.3);   // a hem angle turns clockwise
          if (lift) {
            const side = Math.abs(q.side), deep = Math.sqrt(q.t);
            const sm = side * side * (3 - 2 * side);
            phi += Math.sign(sx) * SKIRT_OPEN * lift * sm * deep;
            phi = Math.max(-1.9, Math.min(1.9, phi));
            rho *= 1 - SKIRT_FOLD * lift * (1 - sm) * deep;
          }
          sx = rho * Math.sin(phi); sy = M.waist + rho * Math.cos(phi);
        }
        let x = sx * k, y = sy * k;
        if (q.wa) for (const id in q.wa) {
          const a = arms[id], w = q.wa[id];
          if (!a || !w) continue;
          // Turned by w * the arm's turn about its rest shoulder, and moved
          // by w * how far the shoulder itself went (a raised arm's lift).
          const dx = (q.sx - a.sx) * k, dy = (q.sy - a.sy) * k;
          const t = w * a.rel, c = Math.cos(t) - 1, s = Math.sin(t);
          x += w * (a.x - a.sx * k) + dx * c - dy * s;
          y += w * (a.y - a.sy * k) + dx * s + dy * c;
        }
        if (q.wc) for (const n in q.wc) { const d = chest[n], w = q.wc[n]; if (d && w) { x += d.x * w; y += d.y * w; } }
        X[i] = x; Y[i] = y;
        moved = Math.max(moved, Math.abs(x - q.sx * k), Math.abs(y - q.sy * k));
      }
      if (moved < 0.25) return null;
      return { X, Y, moved };
    }

    // Redraw each shoulder line from the neck (on the body) to the arm, wherever
    // the arm has gone. `which` is 'armpits' (drawn over the body, under the
    // chest) or 'shoulders' (drawn over everything, see draw()).
    drawShoulders(ctx, originX, originY, th, placed, which) {
      const N = CFG.particles.N, n = this.p.N, k = this.k;
      const onBody = q => {
        const dx = (q[0] - N.x) * k, dy = (q[1] - N.y) * k;
        return [n.x + dx * Math.cos(th) - dy * Math.sin(th), n.y + dx * Math.sin(th) + dy * Math.cos(th)];
      };
      // Armpits first, so the shoulder line is drawn over their top.
      for (const L of which === 'armpits' ? CFG.armpitLines || [] : []) {
        const t = placed[L.part];
        if (!t) continue;
        const P = CFG.particles[t.pivot];
        const tip = this.p[CFG.parts.find(p => p.id === L.part).child];
        const raise = L.sign * wrap(Math.atan2(tip.y - this.p[t.pivot].y, tip.x - this.p[t.pivot].x)
          - (this.restAng(t.pivot, CFG.parts.find(p => p.id === L.part).child) + th)) / DEG;
        const alpha = Math.max(0, Math.min(1, (raise - 3) / 9));
        if (alpha <= 0) continue;
        const onArm = q => {
          const dx = (q[0] - P.x) * k, dy = (q[1] - P.y) * k;
          return [t.x + dx * Math.cos(t.ang) - dy * Math.sin(t.ang), t.y + dx * Math.sin(t.ang) + dy * Math.cos(t.ang)];
        };
        const a = onBody(L.side), b = onArm(L.arm), pv = onArm([P.x, P.y]), inn = onBody(L.inner);
        const c1 = onBody(L.ctrl), c2 = onArm(L.ctrl);
        const c = [(c1[0] + c2[0]) / 2, (c1[1] + c2[1]) / 2];
        const X = q => q[0] - originX, Y = q => q[1] - originY;
        ctx.save();
        ctx.globalAlpha = alpha;
        // Skin over the gap...
        const skin = this.skin || '#fde2cf';
        ctx.fillStyle = this._tone ? this.tintedColor(skin, this._tone) : skin;
        ctx.beginPath();
        ctx.moveTo(X(a), Y(a));
        ctx.quadraticCurveTo(X(c), Y(c), X(b), Y(b));
        ctx.lineTo(X(pv), Y(pv));
        ctx.lineTo(X(inn), Y(inn));
        ctx.closePath();
        ctx.fill();
        // ...and the outline along its edge.
        ctx.strokeStyle = '#000';
        ctx.lineWidth = L.w * k;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(X(a), Y(a));
        ctx.quadraticCurveTo(X(c), Y(c), X(b), Y(b));
        ctx.stroke();
        ctx.restore();
      }

      for (const L of which === 'shoulders' ? CFG.shoulderLines || [] : []) {
        const t = placed[L.part];
        if (!t || placed[L.part + '_round_cloth']?.shoulderCovered) continue;
        const P = CFG.particles[t.pivot];
        const onArm = q => {
          const dx = (q[0] - P.x) * k, dy = (q[1] - P.y) * k;
          return [t.x + dx * Math.cos(t.ang) - dy * Math.sin(t.ang), t.y + dx * Math.sin(t.ang) + dy * Math.cos(t.ang)];
        };
        const a = onBody(L.neck), b = onArm(L.arm);
        // A raised arm lifts its shoulder up to the neck, and the line shrinks
        // toward a dot; fade it out as it gets that short. Past straight up the
        // arm's own edge takes over and the line would curl into a hook: gone by 60 degrees up.
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]) / k;
        const def = CFG.parts.find(p => p.id === L.part);
        const raise = (def.lift || 1) * wrap(this.ang(t.pivot, def.child) - (this.restAng(t.pivot, def.child) + th)) / DEG;
        const alpha = Math.max(0, Math.min(1, (len - 10) / 12, (60 - raise) / 15));
        if (alpha <= 0) continue;
        const c1 = onBody(L.ctrl), c2 = onArm(L.ctrl);
        const c = [(c1[0] + c2[0]) / 2, (c1[1] + c2[1]) / 2];
        ctx.save();
        // Fade by thinning, not by transparency: a half-transparent outline
        // shows up as a grey smudge on the skin.
        ctx.strokeStyle = '#000';
        ctx.lineWidth = L.w * k * alpha;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(a[0] - originX, a[1] - originY);
        ctx.quadraticCurveTo(c[0] - originX, c[1] - originY, b[0] - originX, b[1] - originY);
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  const api = { Ragdoll, STEP };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PetRagdoll = api;
})(typeof window !== 'undefined' ? window : globalThis);
