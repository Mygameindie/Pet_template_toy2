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


// A single garment PNG is cut at circular shoulder joints. The sleeve cap
// and the torso overlap slightly; detached sleeves and sleeveless dresses
// must not lose any bodice pixels.
test("one-piece garment has independent round shoulder cuts", async ({ page }) => {
  await openGame(page);
  const result = await page.evaluate(() => {
    const cfg = window.RAGDOLL_CONFIG, body = new window.PetRagdoll.Ragdoll();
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
