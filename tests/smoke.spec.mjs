// Browser smoke tests for a pet game built on the shared engine.
//
// The tests read the game's own GAME_CONFIG at runtime, so the same file runs
// against the 1-pet template, the 2-pet template, and every downstream game
// (the release workflow points GAME_DIR at each game after copying the engine
// in). Two-pet checks are skipped when a game has a single pet.
//
// Run: npm test            (this repo)
//      GAME_DIR=../Game npm test   (another game folder)
import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";

const MODES = [
  ["#feed-btn", "feed"], ["#shower-btn", "shower"], ["#troll-btn", "trolling"],
  ["#karaoke-btn", "karaoke"], ["#sleep-btn", "sleep"], ["#doctor-btn", "doctor"],
  ["#playground-btn", "playground"], ["#garden-btn", "garden"], ["#normal-btn", "normal"],
];

// Missing art is normal (the engine probes optional pictures and falls back),
// so 404s for images are not failures. A missing script, stylesheet or data
// file is.
function watchPage(page) {
  const problems = [];
  page.on("pageerror", e => problems.push(`page error: ${e.message}`));
  page.on("response", r => {
    const url = new URL(r.url());
    if (r.status() >= 400 && /\.(js|css|json|html)$/i.test(url.pathname)) {
      problems.push(`${r.status()} ${url.pathname}`);
    }
  });
  return problems;
}

async function openGame(page) {
  await page.goto("/index.html");
  await page.waitForFunction(() => window._modeName === "normal" && !!window.PetStats, null, { timeout: 20_000 });
  // let the pets land after the first frames of physics
  await page.waitForTimeout(1500);
}

const petCount = page => page.evaluate(() => (window.GAME_CONFIG.pets || [{}]).length);

// Presses on a pet's body on the canvas (a real mouse press, the same as a
// player) and returns the index of the pet the engine selected, or null.
// A press counts only when the engine grabbed a pet (its drag handler calls
// preventDefault on a hit), so a press on empty canvas never passes.
async function pressPet(page, i) {
  const vp = page.viewportSize();
  await page.evaluate(() => {
    if (window.__pressWatch) return;
    window.__pressWatch = true;
    window.addEventListener("mousedown", e => { window.__pressHit = e.defaultPrevented; });
  });
  const xFrac = await page.evaluate(n => {
    const p = window.GAME_CONFIG.pets[n];
    return p.xFrac != null ? p.xFrac : (n + 1) / (window.GAME_CONFIG.pets.length + 1);
  }, i);
  for (const yFrac of [0.65, 0.6, 0.7, 0.55, 0.75, 0.5]) {
    for (const dx of [0, -15, 15]) {
      const x = Math.round(xFrac * vp.width + dx), y = Math.round(yFrac * vp.height);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.waitForTimeout(80);
      await page.mouse.up();
      await page.waitForTimeout(600); // let it settle before the next press
      if (await page.evaluate(n => window.__pressHit && window.activePetIndex === n, i)) return i;
    }
  }
  return null;
}

// Dress Up panel: pick a character, then the first category that has an item
// different from what it wears now; returns { category, item }.
async function dressCharacter(page, pet, avoid) {
  const panel = page.locator("#dressup-panel");
  if (!(await panel.isVisible())) await page.click("#dressup-btn");
  if ((await petCount(page)) > 1) {
    await panel.getByRole("button", { name: `🐾 Character ${pet + 1}`, exact: true }).click();
  }
  const cats = await page.evaluate(p => {
    const cat = window.dressUpCatalog[p] || {};
    return Object.keys(cat).map(k => ({ key: k, label: cat[k].label || k }));
  }, pet);
  for (const { key, label } of cats) {
    const tab = panel.getByRole("button", { name: label, exact: true });
    if (!(await tab.count())) continue;
    await tab.click();
    const current = await page.evaluate(([p, k]) => String(window.selectedClothes[p][k]), [pet, key]);
    const thumbs = panel.locator("button[title]");
    const n = await thumbs.count();
    for (let t = 0; t < n; t++) {
      const title = await thumbs.nth(t).getAttribute("title");
      if (!title || title === "None") continue;
      await thumbs.nth(t).click();
      const now = await page.evaluate(([p, k]) => String(window.selectedClothes[p][k]), [pet, key]);
      if (now !== current && !(avoid && avoid.category === key && avoid.item === now)) {
        return { category: key, item: now };
      }
    }
  }
  return null;
}

test.describe("shared engine smoke", () => {
  test("loads with no script errors", async ({ page }) => {
    const problems = watchPage(page);
    await openGame(page);
    const n = await petCount(page);
    expect(n).toBeGreaterThan(0);
    await expect(page.locator("#canvas")).toBeVisible();
    await expect(page.locator("#pet-stats-panel .stats-card")).toHaveCount(n);
    await expect(page.locator("#dressup-btn")).toBeVisible();
    expect(await page.evaluate(() => window.PET_DRAW_ORDER.length)).toBe(n);
    expect(problems).toEqual([]);
  });

  test("every mode button switches mode and back", async ({ page }) => {
    const problems = watchPage(page);
    await openGame(page);
    for (const [sel, name] of MODES) {
      if (!(await page.locator(sel).count())) continue; // a game may drop a mode
      await page.click(sel);
      await page.waitForFunction(m => window._modeName === m, name, { timeout: 10_000 });
      await expect(page.locator(sel)).toHaveClass(/active/);
    }
    expect(problems).toEqual([]);
  });

  test("pressing a pet selects it; Dress Up changes its clothes", async ({ page }) => {
    const problems = watchPage(page);
    await openGame(page);
    expect(await pressPet(page, 0)).toBe(0);
    const picked = await dressCharacter(page, 0);
    expect(picked, "no clothing item could be changed from the Dress Up panel").not.toBeNull();
    await expect(page.locator("#dressup-btn")).toHaveText(/Dress Up \(\d+ items?\)/);
    if (await page.locator("#confidence-btn").count()) {
      await page.click("#confidence-btn");
      await expect(page.locator("#hint")).toHaveText(/Confidence boosted/);
    }
    expect(problems).toEqual([]);
  });

  test("progress is saved and restored after reload", async ({ page }) => {
    const problems = watchPage(page);
    await openGame(page);
    const saveKey = await page.evaluate(() => window.GAME_CONFIG.saveKey || "purelilypet_save");
    const before = await page.evaluate(() => window.PetStats.getInventory());
    const food = Object.keys(before).find(k => before[k] > 0);

    // Player actions: mute with the sound button (UI), heal pet 1, use a food.
    await page.click("#mute-btn");
    await expect(page.locator("#mute-btn")).toHaveText("🔇");
    await page.evaluate(f => {
      window.PetStats.heal(0);
      if (f) window.PetStats.useInventory(f);
    }, food);
    const progress = await page.evaluate(() => ({
      stats: window.PetStats.get(0), inv: window.PetStats.getInventory(), muted: window.PetStats.isMuted(),
    }));
    const raw = await page.evaluate(k => localStorage.getItem(k), saveKey);
    expect(raw, `save not written under GAME_CONFIG.saveKey "${saveKey}"`).not.toBeNull();

    await page.reload();
    await page.waitForFunction(() => window._modeName === "normal" && !!window.PetStats);
    const after = await page.evaluate(() => ({
      stats: window.PetStats.get(0), inv: window.PetStats.getInventory(), muted: window.PetStats.isMuted(),
    }));
    expect(after.muted).toBe(true);
    await expect(page.locator("#mute-btn")).toHaveText("🔇");
    expect(after.inv).toEqual(progress.inv);
    if (food) expect(after.inv[food]).toBe(before[food] - 1);
    for (const k of ["hunger", "happiness", "cleanliness", "energy"]) {
      // stats decay a little per second; a reset to defaults would be far off
      expect(Math.abs(after.stats[k] - progress.stats[k]), k).toBeLessThan(3);
    }
    expect(problems).toEqual([]);
  });

  test("gender setting picks the boy art (games with a gender setting)", async ({ page }) => {
    // Serve game_config.js with gender "boy" (the file on disk is not changed).
    let hasGender = false;
    await page.route("**/game_config.js*", async route => {
      const res = await route.fetch();
      let body = await res.text();
      // the setting line itself, not the "gender: ..." examples in comments
      const setting = /^(\s*)gender:\s*"(girl|boy)"/m;
      hasGender = setting.test(body);
      body = body.replace(setting, '$1gender: "boy"');
      await route.fulfill({ response: res, body });
    });
    const problems = watchPage(page);
    await openGame(page);
    test.skip(!hasGender, "this game has no gender setting");
    expect(await page.evaluate(() => window.GAME_CONFIG.pets.map(p => p.artSuffix))).toEqual(["_2"]);
    expect(problems).toEqual([]);
  });
});

test.describe("two pets", () => {
  test("pressing a pet brings it to the front", async ({ page }) => {
    const problems = watchPage(page);
    await openGame(page);
    const n = await petCount(page);
    test.skip(n < 2, "single-pet game");
    const focus = await page.evaluate(() => !!window.GAME_CONFIG.focusToFront);
    const front = () => page.evaluate(() => window.PET_DRAW_ORDER[window.PET_DRAW_ORDER.length - 1]);
    const start = await front();
    const back = start === 0 ? 1 : 0;

    expect(await pressPet(page, back), `could not press pet ${back + 1} on the canvas`).toBe(back);
    expect(await front()).toBe(focus ? back : start);
    expect(await page.evaluate(() => window.PET_FRONT_FIRST[0])).toBe(await front());

    expect(await pressPet(page, start)).toBe(start);
    expect(await front()).toBe(start);

    // Choosing a character in Dress Up does the same.
    await page.click("#dressup-btn");
    await page.locator("#dressup-panel").getByRole("button", { name: `🐾 Character ${back + 1}`, exact: true }).click();
    expect(await page.evaluate(() => window.activePetIndex)).toBe(back);
    expect(await front()).toBe(focus ? back : start);
    expect(problems).toEqual([]);
  });

  test("each pet keeps its own outfit", async ({ page }) => {
    // A template may not ship clothing art for character 2 yet (the wardrobe
    // hides items without a picture). For this test only, a missing clothing
    // picture is served as a stand-in so both wardrobes have items.
    const STAND_IN = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    await page.route(/\/images\/[^/]+\.png(\?.*)?$/, async route => {
      const res = await route.fetch();
      if (res.status() !== 404) return route.fulfill({ response: res });
      return route.fulfill({ status: 200, contentType: "image/png", body: STAND_IN });
    });
    const problems = watchPage(page);
    await openGame(page);
    test.skip((await petCount(page)) < 2, "single-pet game");

    const snap = () => page.evaluate(() => JSON.parse(JSON.stringify(window.selectedClothes)));
    const start = await snap();

    const a = await dressCharacter(page, 0);
    expect(a, "nothing to change for character 1").not.toBeNull();
    const afterA = await snap();
    expect(afterA[1], "dressing character 1 changed character 2").toEqual(start[1]);

    const b = await dressCharacter(page, 1, a);
    expect(b, "nothing to change for character 2").not.toBeNull();
    const afterB = await snap();
    expect(afterB[0], "dressing character 2 changed character 1").toEqual(afterA[0]);
    expect(afterB[1][b.category]).toBe(b.item);
    expect(afterB[0][a.category]).toBe(a.item);
    expect(problems).toEqual([]);
  });
});


// ---- One-piece shirts and dresses (skinned mesh) ---------------------------
// tests/garment_lab.js lays plain shapes on the game's own skeleton and draws
// one-piece garments of several shapes (long / short sleeves, one sleeve,
// different sleeves, sleeveless, a dress with sleeves), so these checks do
// not depend on a game's art.
const LAB = fileURLToPath(new URL("./garment_lab.js", import.meta.url));
async function openLab(page) {
  await openGame(page);
  await page.addScriptTag({ path: LAB });
}

test("one-piece garments stay in one piece in every pose", async ({ page }) => {
  await openLab(page);
  const rows = await page.evaluate(() => {
    const L = window.__garmentLab, out = [];
    for (const shape of L.SHAPES) {
      L.wear(shape);
      const ids = L.body.parts.map(p => p.id);
      L.pose("rest");
      const rest = L.pieces(L.render(["garment_mesh"]));
      for (const pose of L.POSES) {
        L.pose(pose);
        const now = L.pieces(L.render(["garment_mesh"]));
        out.push({ shape, pose, mesh: ids.includes("garment_mesh"), cut: ids.some(id => /_round_cloth$/.test(id)),
          piecesRest: rest.count, pieces: now.count, area: now.solid / rest.solid, stretch: L.stretch().max });
      }
    }
    return out;
  });
  for (const r of rows) {
    const what = `${r.shape} / ${r.pose}`;
    expect(r.mesh, `${what}: one garment mesh`).toBe(true);
    expect(r.cut, `${what}: no sleeve cut off into its own piece`).toBe(false);
    expect(r.piecesRest, `${what}: drawn as one piece at rest`).toBe(1);
    expect(r.pieces, `${what}: still one piece (no gap or torn sleeve)`).toBe(1);
    expect(r.area, `${what}: no cloth lost`).toBeGreaterThan(0.8);
    expect(r.area, `${what}: no ballooning`).toBeLessThan(1.4);
    expect(r.stretch, `${what}: no cell stretched more than 8x`).toBeLessThan(8);
  }
});

test("each sleeve follows its own arm; neckline, bodice and sleeveless stay", async ({ page }) => {
  await openLab(page);
  const r = await page.evaluate(() => {
    const L = window.__garmentLab, P = L.P, cfg = L.cfg;
    // A point on each sleeve, 85 px down the arm from the shoulder (past the
    // shoulder's blend, so it is all arm).
    const along = (id, t) => {
      const d = cfg.parts.find(p => p.id === id), a = P[d.pivot], b = P[d.child], n = Math.hypot(b.x - a.x, b.y - a.y);
      return { x: Math.round(a.x + (b.x - a.x) * t / n), y: Math.round(a.y + (b.y - a.y) * t / n) };
    };
    const sl = along("arm_L", 85), sr = along("arm_R", 85);
    const out = {};
    for (const shape of ["long", "short", "oneSleeve", "asymmetric", "dress", "sleeveless"]) {
      L.wear(shape);
      L.pose("rest");
      const rest = L.render(["garment_mesh"]);
      const o = out[shape] = {
        wL: L.weight("arm_L", sl.x, sl.y), wR: L.weight("arm_R", sr.x, sr.y),
        neck: Math.max(L.weight("arm_L", P.N.x - 20, P.N.y + 5), L.weight("arm_R", P.N.x + 20, P.N.y + 5)),
        centre: Math.max(L.weight("arm_L", P.N.x, P.N.y + 80), L.weight("arm_R", P.N.x, P.N.y + 80)),
        shoulder: L.weight("arm_L", P.SL.x - 8, P.SL.y - 18),
      };
      L.pose("leftUp");
      let img = L.render(["garment_mesh"]);
      o.leftFollows = L.followsArm(img, "arm_L", sl.x, sl.y);
      o.leftLeavesRight = !L.differs(rest, img, Math.round(P.N.x + 40), 0, cfg.SRC_W, cfg.SRC_H);
      o.leftMoves = L.differs(rest, img, 0, 0, cfg.SRC_W, cfg.SRC_H);
      L.pose("rightUp");
      img = L.render(["garment_mesh"]);
      o.rightFollows = L.followsArm(img, "arm_R", sr.x, sr.y);
      o.rightLeavesLeft = !L.differs(rest, img, 0, 0, Math.round(P.N.x - 40), cfg.SRC_H);
      o.rightMoves = L.differs(rest, img, 0, 0, cfg.SRC_W, cfg.SRC_H);
      L.pose("bothDown");
      img = L.render(["garment_mesh"]);
      o.downFollows = L.followsArm(img, "arm_L", sl.x - 20, sl.y + 12) || L.followsArm(img, "arm_L", sl.x, sl.y);
      // The chest's bounce moves the bodice over it, not the far sleeve.
      L.pose("rest");
      L.body.p.CL.y += 8; L.body.p.CR.y += 8;
      img = L.render(["garment_mesh"]);
      o.chestMoves = L.differs(rest, img, Math.round(P.SL.x), Math.round(P.N.y + 30), Math.round(P.SR.x), Math.round(P.N.y + 130));
      const far = along("arm_L", 92);
      o.farSleeveStill = !L.differs(rest, img, far.x - 6, far.y - 6, far.x + 6, far.y + 6);
    }
    return out;
  });
  for (const shape of ["long", "short", "asymmetric", "dress"]) {
    const o = r[shape];
    expect(o.wL, `${shape}: left sleeve weighted to the left arm`).toBeGreaterThan(0.95);
    expect(o.wR, `${shape}: right sleeve weighted to the right arm`).toBeGreaterThan(0.95);
    expect(o.leftFollows && o.rightFollows && o.downFollows, `${shape}: sleeves follow the arms up and down`).toBe(true);
    expect(o.leftLeavesRight && o.rightLeavesLeft, `${shape}: one arm never moves the other side`).toBe(true);
    expect(o.shoulder, `${shape}: the shoulder blends between arm and torso`).toBeGreaterThan(0.1);
    expect(o.shoulder, `${shape}: the shoulder blends between arm and torso`).toBeLessThan(0.9);
  }
  for (const shape of Object.keys(r)) {
    expect(r[shape].neck, `${shape}: neckline stays on the torso`).toBeLessThan(0.02);
    expect(r[shape].centre, `${shape}: bodice centre stays on the torso`).toBeLessThan(0.02);
    expect(r[shape].chestMoves, `${shape}: bodice moves with the chest`).toBe(true);
    expect(r[shape].farSleeveStill, `${shape}: chest bounce leaves the sleeve`).toBe(true);
  }
  expect(r.oneSleeve.wL).toBeGreaterThan(0.95);
  expect(r.oneSleeve.wR, "one sleeve: the bare side is torso").toBeLessThan(0.02);
  expect(r.oneSleeve.leftFollows).toBe(true);
  expect(r.oneSleeve.rightMoves, "one sleeve: the bare arm moves nothing").toBe(false);
  expect(r.sleeveless.leftMoves || r.sleeveless.rightMoves, "sleeveless: arms move nothing").toBe(false);
});

test("a dress's skirt keeps its own physics; arms never bend it", async ({ page }) => {
  await openLab(page);
  const r = await page.evaluate(() => {
    const L = window.__garmentLab;
    L.wear("dress");
    const ids = L.body.parts.map(p => p.id);
    L.pose("rest");
    const skirt = L.render(["skirt"]), whole = L.pieces(L.render(["skirt", "garment_mesh"]));
    const out = { skirt: ids.includes("skirt"), restPieces: whole.count, poses: {} };
    for (const pose of ["leftUp", "rightUp", "bothUp", "bothDown", "leftUpRightDown"]) {
      L.pose(pose);
      out.poses[pose] = {
        skirtSame: !L.differs(skirt, L.render(["skirt"]), 0, 0, L.cfg.SRC_W, L.cfg.SRC_H),
        pieces: L.pieces(L.render(["skirt", "garment_mesh"])).count,
      };
    }
    // Falling: the skirt blows up and stays joined at the waist.
    L.pose("rest");
    L.body.skirtLift = 0.8;
    out.blownPieces = L.pieces(L.render(["skirt", "garment_mesh"])).count;
    out.blown = L.differs(skirt, L.render(["skirt"]), 0, 0, L.cfg.SRC_W, L.cfg.SRC_H);
    L.body.skirtLift = 0;
    return out;
  });
  expect(r.skirt, "the dress's skirt is its own part").toBe(true);
  expect(r.restPieces, "bodice and skirt meet at the waist").toBe(1);
  for (const [pose, p] of Object.entries(r.poses)) {
    expect(p.skirtSame, `${pose}: skirt untouched by the arms`).toBe(true);
    expect(p.pieces, `${pose}: bodice and skirt still joined`).toBe(1);
  }
  expect(r.blown, "the skirt still blows up while falling").toBe(true);
  expect(r.blownPieces, "a blown skirt stays joined at the waist").toBe(1);
});

// The game's own one-piece garments, worn for real: the arms stay free (cuffs
// or not), dragging by either hand and throwing never tear the garment into
// more pieces than it has at rest (a detached sleeve may touch the bodice and
// count as one with it), and a colour change rebuilds it.
test("real one-piece garments: free arms, drag by each hand, fall, colours", async ({ page }) => {
  const problems = watchPage(page);
  await openGame(page);
  const items = await page.evaluate(() => {
    const out = [];
    const n = (window.GAME_CONFIG.pets || [{}]).length;
    for (let p = 0; p < n; p++) {
      const cat = window.dressUpCatalog[p] || {};
      const seen = new Set();
      for (const k of Object.keys(cat)) {
        for (const id of Object.keys(cat[k].items)) {
          const it = cat[k].items[id];
          if (id === "0" || !it.img || it.img._failed || !it.img.naturalWidth) continue;
          if (!window.outfitUsesSleeveMesh(it) || seen.has(k)) continue;
          seen.add(k);
          out.push({ pet: p, key: k, id });
        }
      }
    }
    return out;
  });
  test.skip(!items.length, "this game has no one-piece top or dress art");
  for (const { pet, key, id } of items) {
    const what = `pet ${pet + 1} ${key} ${id}`;
    await page.evaluate(([p, k, i]) => {
      const sel = window.selectedClothes[p];
      Object.keys(sel).forEach(c => { sel[c] = 0; });
      sel[k] = i;
      // A cuffs: true flag must not lock the arms of a one-piece garment.
      window.dressUpCatalog[p][k].items[i].cuffs = true;
    }, [pet, key, id]);
    await page.waitForFunction(p => {
      const b = window.getPetBody(p);
      return b && b.parts && b.parts.some(q => q.id === "garment_mesh");
    }, pet, { timeout: 10_000 });
    const pieces = () => page.evaluate(p => {
      const b = window.getPetBody(p), cv = document.getElementById("canvas");
      const all = b.parts, c = document.createElement("canvas");
      c.width = cv.width; c.height = cv.height;
      const x = c.getContext("2d", { willReadFrequently: true });
      const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
      b.parts = all.filter(q => q.id === "garment_mesh");
      try { b.draw(x, 0, 0, dpr); } finally { b.parts = all; }
      const d = x.getImageData(0, 0, c.width, c.height).data, w = c.width, h = c.height;
      const seen = new Uint8Array(w * h), q = new Int32Array(w * h);
      let count = 0;
      for (let s = 0; s < w * h; s++) {
        if (d[s * 4 + 3] < 128 || seen[s]) continue;
        let head = 0, tail = 0; q[tail++] = s; seen[s] = 1;
        while (head < tail) {
          const i = q[head++], px = i % w, py = (i / w) | 0;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const nx = px + dx, ny = py + dy, j = ny * w + nx;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h || seen[j] || d[j * 4 + 3] < 128) continue;
            seen[j] = 1; q[tail++] = j;
          }
        }
        if (tail >= 40) count++;
      }
      return count;
    }, pet);
    expect(await page.evaluate(p => window.getPetBody(p).armsLocked, pet), `${what}: arms not locked`).toBe(false);
    await page.waitForTimeout(1500);
    const rest = await pieces();
    expect(rest, `${what}: drawn`).toBeGreaterThan(0);
    for (const hand of ["HL", "HR"]) {
      const at = await page.evaluate(([p, n]) => {
        const b = window.getPetBody(p), cv = document.getElementById("canvas"), r = cv.getBoundingClientRect();
        return { x: r.left + b.p[n].x * r.width / cv.width, y: r.top + b.p[n].y * r.height / cv.height };
      }, [pet, hand]);
      await page.mouse.move(at.x, at.y);
      await page.mouse.down();
      for (let s = 1; s <= 10; s++) { await page.mouse.move(at.x, at.y - s * 20); await page.waitForTimeout(30); }
      await page.waitForTimeout(400);
      const held = await page.evaluate(p => { const b = window.getPetBody(p); return b.pin && b.pin.name; }, pet);
      expect(held, `${what}: held by ${hand}`).toBe(hand);
      expect(await pieces(), `${what}: one piece while hanging by ${hand}`).toBeLessThanOrEqual(rest);
      for (let s = 1; s <= 5; s++) { await page.mouse.move(at.x + s * 50, at.y - 200 - s * 10); await page.waitForTimeout(16); }
      await page.mouse.up();
      await page.waitForTimeout(150);
      expect(await pieces(), `${what}: one piece while falling (${hand})`).toBeLessThanOrEqual(rest);
      await page.waitForTimeout(2500);
    }
    // A colour rebuilds the garment; still skinned and whole.
    await page.evaluate(([p, k]) => { (window.clothingColors[p] = window.clothingColors[p] || {})[k] = "Blue"; }, [pet, key]);
    await page.waitForFunction(p => {
      const b = window.getPetBody(p), m = b && b.parts && b.parts.find(q => q.id === "garment_mesh");
      return m && m.mesh && m.mesh.skinned;
    }, pet);
    await page.waitForTimeout(800);
    expect(await pieces(), `${what}: one piece after a colour change`).toBeLessThanOrEqual(rest);
  }
  expect(problems).toEqual([]);
});

// The older route, kept for games that turn the skinned mesh off
// (sleeveSkin: false in ragdoll_config.js): a single garment PNG is cut at
// circular shoulder joints. The sleeve cap and the torso overlap slightly;
// detached sleeves and sleeveless dresses must not lose any bodice pixels.
test("sleeveSkin: false still cuts round shoulder caps", async ({ page }) => {
  await openGame(page);
  const result = await page.evaluate(() => {
    const cfg = window.RAGDOLL_CONFIG, body = new window.PetRagdoll.Ragdoll();
    const skin = cfg.sleeveSkin;
    cfg.sleeveSkin = false;
    try {
    const mk = () => { const c = document.createElement("canvas"); c.width = cfg.SRC_W; c.height = cfg.SRC_H; return c; };
    const imgs = {};
    for (const name of ["body", "arm_L", "arm_R", "head"]) {
      const c = mk(); c.getContext("2d").fillRect(400, 630, 20, 20); imgs[name] = c;
    }
    const garment = mk(), x = garment.getContext("2d");
    const build = () => {
      body.layout(1);
      body.buildArt(imgs, null, 1, null, null, null, null, null, null, { meshUpper: garment });
    };
    const find = id => body.parts.find(p => p.id === id);
    const alpha = (part, x, y) => {
      if (!part) return 0;
      const p = cfg.particles[part.pivot];
      const u = Math.round(x - p.x + part.ox), v = Math.round(y - p.y + part.oy);
      if (u < 0 || v < 0 || u >= part.canvas.width || v >= part.canvas.height) return 0;
      return part.canvas.getContext("2d").getImageData(u, v, 1, 1).data[3];
    };
    x.fillStyle = "#ff0000"; x.fillRect(160, 590, 530, 190);
    build();
    const L = find("arm_L_round_cloth"), R = find("arm_R_round_cloth"), T = find("garment_mesh");
    const SL = cfg.particles.SL, SR = cfg.particles.SR, r = cfg.sleeveJoint.radius;
    const dx = Math.round(r * .6), dy = Math.round(r * .95);
    // The cap is cut along a seam just outside each shoulder joint: the
    // sleeve keeps the arm side, the bodice keeps the inner side (so a
    // neckline does not turn with the arm), and the two overlap along the seam.
    // arm_L is on the left of the picture: its outward side is -x.
    const left = !!L && L.pivot === "SL" && L.child === "HL" && alpha(L, SL.x - dx, SL.y) > 0 &&
      alpha(L, SL.x + dx, SL.y) === 0;
    const right = !!R && R.pivot === "SR" && R.child === "HR" && alpha(R, SR.x + dx, SR.y) > 0 &&
      alpha(R, SR.x - dx, SR.y) === 0;
    const round = alpha(L, SL.x + dx, SL.y + dy) === 0 && alpha(R, SR.x - dx, SR.y + dy) === 0;
    const center = alpha(T, cfg.particles.N.x, SL.y + 55) === 255;
    const seamOverlap = (part, joint, sign) => {
      for (let o = 0; o <= r; o++) if (alpha(part, joint.x + sign * o, joint.y) > 0 && alpha(T, joint.x + sign * o, joint.y) > 0) return true;
      return false;
    };
    const overlap = seamOverlap(L, SL, -1) && seamOverlap(R, SR, 1);
    const render = () => { const ctx = mk().getContext("2d"); body.draw(ctx, 0, 0, 1); return ctx.getImageData(0, 0, cfg.SRC_W, cfg.SRC_H).data; };
    const rest = render();
    body.p.HL.y -= 150;
    const leftPose = render();
    const leftMoves = rest.some((v, i) => v !== leftPose[i]);
    body.snapToPose();
    body.p.HR.y -= 150;
    const rightPose = render();
    const rightMoves = rest.some((v, i) => v !== rightPose[i]);
    body.snapToPose();
    x.clearRect(0, 0, cfg.SRC_W, cfg.SRC_H);
    x.fillRect(345, 600, 160, 150);
    x.fillRect(150, 650, 150, 120);
    x.fillRect(550, 650, 150, 120);
    build();
    const detached = !!find("arm_L_round_cloth") && !!find("arm_R_round_cloth") &&
      alpha(find("garment_mesh"), SL.x, SL.y) === 255 &&
      alpha(find("garment_mesh"), SR.x, SR.y) === 255;
    x.clearRect(0, 0, cfg.SRC_W, cfg.SRC_H);
    x.fillRect(336, 650, 179, 200);
    build();
    const sleeveless = !find("arm_L_round_cloth") && !find("arm_R_round_cloth") &&
      alpha(find("garment_mesh"), 340, 670) === 255;
    return { left, right, round, center, overlap, leftMoves, rightMoves, detached, sleeveless };
    } finally { cfg.sleeveSkin = skin; }
  });
  expect(result).toEqual({ left: true, right: true, round: true, center: true, overlap: true,
    leftMoves: true, rightMoves: true, detached: true, sleeveless: true });
});

// A character drawn with another character's art gets its drawFilter tint
// baked into cached copies of the parts. It must look like the old live
// ctx.filter, and drawing it must not set a filter on the screen canvas.
test("ragdoll tint is baked in and matches a live filter", async ({ page }) => {
  await openGame(page);
  const result = await page.evaluate(() => {
    const cfg = window.RAGDOLL_CONFIG, body = new window.PetRagdoll.Ragdoll();
    const mk = () => { const c = document.createElement("canvas"); c.width = cfg.SRC_W; c.height = cfg.SRC_H; return c; };
    const imgs = {};
    const colors = ["#e0a070", "#70a0e0", "#a0e070", "#e070a0", "#c0c040", "#40c0c0"];
    ["body", "head", "arm_L", "arm_R", "leg_L", "leg_R"].forEach((name, n) => {
      const c = mk(), x = c.getContext("2d");
      x.fillStyle = colors[n]; x.fillRect(250 + n * 30, 150 + n * 120, 250, 300);
      imgs[name] = c;
    });
    body.layout(1);
    body.buildArt(imgs, null, 1);
    const tint = "hue-rotate(140deg) saturate(1.2)";
    const render = live => {
      const ctx = mk().getContext("2d", { willReadFrequently: true });
      if (live) { ctx.filter = tint; body.draw(ctx, 0, 0, 1); }
      else body.draw(ctx, 0, 0, 1, tint);
      return { d: ctx.getImageData(0, 0, cfg.SRC_W, cfg.SRC_H).data, filter: ctx.filter };
    };
    const a = render(true), b = render(false);
    let worst = 0, opaque = 0;
    for (let i = 0; i < a.d.length; i++) {
      worst = Math.max(worst, Math.abs(a.d[i] - b.d[i]));
      if (i % 4 === 3 && b.d[i]) opaque++;
    }
    const before = body.tinted(body.parts[0].canvas, tint);
    return { worst, drawn: opaque > 1000, filter: b.filter, cached: body.tinted(body.parts[0].canvas, tint) === before };
  });
  expect(result.drawn).toBe(true);
  expect(result.filter).toBe("none");
  expect(result.cached).toBe(true);
  expect(result.worst).toBeLessThanOrEqual(3);   // rounding only
});
