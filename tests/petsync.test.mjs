// Unit tests of the pet sync rules (tools/petsync.mjs): node --test tests/petsync.test.mjs
// (npm run test:petsync). No network, no git.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ps from "../tools/petsync.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
// The registry lives in Pet_template_toy (pet-sync/); Pet_template_toy2 runs
// these tests with PET_SYNC_REGISTRY / PET_SYNC_MANIFEST pointing at it.
const regFile = ps.findFile("registry"), manFile = ps.findFile("manifest");
const test = regFile && manFile ? nodeTest : (name, fn) => nodeTest(name, { skip: "no pet-sync registry (set PET_SYNC_REGISTRY)" }, fn);
const registry = regFile ? ps.loadJson(regFile) : { repos: [], groups: {} };
const manifest = manFile ? ps.loadJson(manFile) : { L1: { paths: [] }, L2: {}, L3: { paths: [] } };
const clone = o => JSON.parse(JSON.stringify(o));
const game = regFile ? ps.entry(registry, "Mygameindie/Devilangelpet") : null;

test("the committed registry and manifest are valid", () => {
  assert.deepEqual(ps.validate(registry, manifest), []);
});

test("the registry matches both templates' sync_targets.txt", () => {
  const own = ps.readTargetsFile(path.join(here, "..", "sync_targets.txt"));
  const lock = JSON.parse(fs.readFileSync(path.join(here, "..", "engine.lock"), "utf8"));
  const me = lock.canonical ? "Mygameindie/Pet_template_toy" : "Mygameindie/Pet_template_toy2";
  assert.ok(ps.targetsMismatch(registry, me, own).ok);
});

test("path classification", () => {
  const c = p => ps.classify(manifest, game, p);
  assert.equal(c("engine/pet_art.js"), "L1");
  assert.equal(c("engine/VERSION"), "L1");
  assert.equal(c("engine/sub/dir/x.css"), "L1");
  assert.equal(c("sync_engine.sh"), "L1");
  assert.equal(c("README.md"), "downstream-only");
  assert.equal(c("engine.lock"), "template-meta");
  for (const p of ["game_config.js", "outfit_config.js", "outfit_presets.js", "feed_items.json", "garden_items.json",
    "toys.json", "index.html", "images/pet/a.png", "hammer.mp3", "sounds/x.ogg", "clothing_template/a.png",
    "sprite_template/b.png", "engine-source.json", "CNAME", ".env", ".env.local"]) assert.equal(c(p), "L3", p);
  assert.equal(c("tools/new.mjs"), "L3-unknown");
  assert.equal(c("some/unknown/file.txt"), "L3-unknown");
  assert.equal(c("engine/boom.mp3"), "L3", "protected wins over L1");
  assert.equal(c(".\\engine\\pet_art.js"), "L1", "windows paths");
});

test("glob matching", () => {
  assert.ok(ps.matches("a/b/c.png", ["a/**"]));
  assert.ok(ps.matches("x.mp3", ["**/*.mp3"]));
  assert.ok(ps.matches("d/x.mp3", ["**/*.mp3"]));
  assert.ok(!ps.matches("engineX/a.js", ["engine/**"]));
  assert.ok(!ps.matches("a/b.js", ["*.js"]));
});

test("protected-path guard", () => {
  assert.deepEqual(ps.guard(manifest, game, ["engine/a.js", "README.md", "sync_engine.sh", ""]), []);
  assert.deepEqual(ps.guard(manifest, game, ["engine/a.js", "game_config.js", "images/x.png", "tools/y"]), ["game_config.js", "images/x.png", "tools/y"]);
  assert.deepEqual(ps.guard(manifest, game, ["engine.lock"]), ["engine.lock"], "a game has no lock");
  assert.deepEqual(ps.guard(manifest, game, ["engine.lock"], { template: true }), []);
});

test("L2 paths are distributed only inside their group", () => {
  const m = clone(manifest); m.L2.dual.paths = ["shared/dual/**"];
  assert.equal(ps.classify(m, game, "shared/dual/a.js"), "L2");
  assert.equal(ps.classify(m, ps.entry(registry, "Mygameindie/Seafairycookiepet"), "shared/dual/a.js"), "L3-unknown");
  const r = clone(registry); r.repos.forEach(e => { if (e.group === "dual") e.sharedPaths = [...e.sharedPaths, "shared/dual/**"]; });
  assert.deepEqual(ps.validate(r, m), []);
  m.L2.dual.paths = ["game_config.js"];
  r.repos.forEach(e => { if (e.group === "dual") e.sharedPaths = ["engine/**", "sync_engine.sh", "game_config.js"]; });
  assert.ok(ps.validate(r, m).some(e => e.includes("overlaps protected")));
});

test("upstream pathspecs exclude VERSION and protected files", () => {
  const s = ps.upstreamPathspecs(manifest, game, "L1");
  assert.ok(s.includes(":(glob)engine/**") && s.includes(":(exclude)engine/VERSION"));
  assert.ok(s.includes(":(glob,exclude)game_config.js"));
  assert.deepEqual(ps.upstreamPathspecs(manifest, game, "L2"), [], "empty L2 = nothing to send");
});

test("registry validation catches mistakes", () => {
  const r = clone(registry);
  r.repos[1].petCount = 2;
  r.repos[2].master = "Mygameindie/Nope";
  r.repos.push({ ...r.repos[0] });
  const errs = ps.validate(r, manifest);
  assert.ok(errs.some(e => e.includes("listed twice")));
  assert.ok(errs.some(e => e.includes("petCount 2")));
  assert.ok(errs.some(e => e.includes("Mygameindie/Nope")));
  assert.ok(errs.some(e => e.includes("canonical")));
});

test("sync_targets.txt mismatch is reported", () => {
  const m = ps.targetsMismatch(registry, "Mygameindie/Pet_template_toy2", ["mygameindie/devilangelpet", "mygameindie/hana-earth"]);
  assert.equal(m.ok, false);
  assert.deepEqual(m.missing, ["mygameindie/temu"]);
  assert.deepEqual(m.extra, ["mygameindie/hana-earth"]);
  assert.ok(ps.targetsMismatch(registry, "Mygameindie/Pet_template_toy", ["MYGAMEINDIE/SEAFAIRYCOOKIEPET"]).ok, "case-insensitive");
});

test("pet-count guard reads game_config.js (single and dual layouts)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "petcount-"));
  try {
    const w = s => fs.writeFileSync(path.join(dir, "game_config.js"), s);
    w(`window.GAME_CONFIG = { gender: "girl" };\nwindow.GAME_CONFIG.pets = [ { artSuffix: window.GAME_CONFIG.gender === "boy" ? "_2" : "" } ];`);
    assert.equal(ps.petCount(dir), 1);
    w(`window.GAME_CONFIG = { pets: [ {}, {} ] };`);
    assert.equal(ps.petCount(dir), 2);
    w(`window.GAME_CONFIG = { saveKey: "x" };`);
    assert.equal(ps.petCount(dir), 1, "no pets list = the engine's single pet");
    w(`while (true) {}`);
    assert.throws(() => ps.petCount(dir), /timed out/i);
    w(`require("fs")`);
    assert.throws(() => ps.petCount(dir), /require/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("trailer loop guard", () => {
  const t = ps.trailers("up-Temu-abc1234", "Mygameindie/Temu@abc1234");
  assert.equal(t, "Pet-Sync-Id: up-Temu-abc1234\nPet-Sync-Origin: Mygameindie/Temu@abc1234");
  assert.ok(ps.hasSyncTrailer(`Engine 1.1.3 from x\n\n${t}\n`));
  assert.ok(!ps.hasSyncTrailer("Fix the shower: mention Pet-Sync-Id: in text"));
  const env = {};
  assert.deepEqual(ps.skipUpstream(registry, "Mygameindie/Temu", { messages: "a normal edit", env }), { skip: false, reason: "" });
  assert.equal(ps.skipUpstream(registry, "Mygameindie/Temu", { messages: `x\n\n${t}`, env }).skip, true);
  assert.equal(ps.skipUpstream(registry, "Mygameindie/Temu", { actor: "github-actions[bot]", env }).skip, true);
  assert.equal(ps.skipUpstream(registry, "Mygameindie/Temu", { actor: "sync-user", env: { PET_SYNC_BOT: "sync-user" } }).skip, true);
  assert.throws(() => ps.trailers("", "x"));
});

test("version ordering and bump", () => {
  assert.equal(ps.cmpSemver("1.1.2", "1.1.10"), -1);
  assert.equal(ps.cmpSemver("1.2.0", "1.1.99"), 1);
  assert.equal(ps.cmpSemver("1.1.2", "1.1.2"), 0);
  assert.equal(ps.cmpSemver("1.2.0-rc.1", "1.2.0"), -1);
  assert.equal(ps.bumpPatch("1.1.2"), "1.1.3");
  assert.equal(ps.bumpPatch("1.1.9"), "1.1.10");
  assert.equal(ps.bumpPatch("1.2.0-rc.1"), "1.2.0");
  assert.throws(() => ps.bumpPatch("v1"));
});

test("pause flags: variable, ecosystem, group, repo, unregistered", () => {
  const none = {};
  assert.equal(ps.isPaused(registry, "Mygameindie/Temu", none).paused, false);
  assert.match(ps.isPaused(registry, "Mygameindie/Temu", { PET_SYNC_PAUSED: "true" }).reason, /PET_SYNC_PAUSED/);
  let r = clone(registry); r.paused = true;
  assert.match(ps.isPaused(r, "Mygameindie/Temu", none).reason, /ecosystem/);
  r = clone(registry); r.groups.dual.paused = true;
  assert.match(ps.isPaused(r, "Mygameindie/Temu", none).reason, /group dual/);
  assert.equal(ps.isPaused(r, "Mygameindie/Seafairycookiepet", none).paused, false);
  r = clone(registry); ps.entry(r, "Mygameindie/Temu").paused = true;
  assert.match(ps.isPaused(r, "mygameindie/temu", none).reason, /Temu paused/);
  assert.deepEqual(ps.releaseTargets(r, "Mygameindie/Pet_template_toy2", { includePaused: false }), ["Mygameindie/Devilangelpet"]);
  assert.match(ps.isPaused(registry, "Mygameindie/Hana-earth", none).reason, /not registered/);
  assert.equal(ps.skipUpstream(r, "Mygameindie/Temu", { env: none }).skip, true);
});
