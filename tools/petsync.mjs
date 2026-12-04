#!/usr/bin/env node
// ===========================================================
// tools/petsync.mjs — pet sync rules (no dependencies)
//
// Reads pet-sync/registry.json (connected repos) and pet-sync/manifest.json
// (layers) of the canonical template Pet_template_toy, and answers the
// questions the sync workflows ask. See docs/PET_SYNC.md.
//
//   L1 universal  manifest.L1.paths          every connected repo (hub: canonical)
//   L2 group      manifest.L2[group].paths   every repo of one group (hub: master)
//   L3 protected  manifest.L3.paths + every path in no list: never written
//
// Files are found with --registry F / --manifest F, else $PET_SYNC_REGISTRY /
// $PET_SYNC_MANIFEST, else pet-sync/*.json next to this tools/ folder.
//
// Commands (exit 0 = ok, 1 = check failed, 2 = usage error)
//   validate                          registry + manifest are consistent
//   targets-check --repo R --file F   sync_targets.txt F lists exactly the
//                                     registry repos whose master is R
//   targets --repo R                  JSON array of R's release targets
//                                     (registry, paused repos removed)
//   paused-targets --repo R           JSON array of R's paused targets
//   consumers --repo R                every registered repo except R (JSON)
//   repo-info --repo R                registry entry + layers as JSON
//   classify --repo R PATH...         prints "<layer>\t<path>" per path
//   guard --repo R [--template] [--stdin | PATH...]
//                                     fails when a path is not allowed for a
//                                     downstream sync write (L1, L2, README.md;
//                                     engine.lock too with --template)
//   l2-paths --repo R                 the L2 globs of R's group, one per line
//   upstream-paths --repo R --layer L1|L2   git pathspecs of a layer
//   pet-count --dir D [--repo R]      pets in D/game_config.js; with --repo
//                                     fails when it differs from the registry
//   paused --repo R                   prints "true <reason>" or "false"
//   skip-upstream --repo R [--messages-file F] [--actor A]
//                                     prints "skip <reason>" or "run"
//   trailers --id ID --origin O       the commit trailer lines of a sync commit
//   bump VERSION                      next patch version
//   cmp A B                           -1 / 0 / 1 (semver order)
// ===========================================================
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TRAILER_ID = "Pet-Sync-Id";
export const TRAILER_ORIGIN = "Pet-Sync-Origin";
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

// ---------------------------------------------------------------- loading
export function loadJson(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }
export function findFile(kind, opt) {
  const env = { registry: process.env.PET_SYNC_REGISTRY, manifest: process.env.PET_SYNC_MANIFEST }[kind];
  const cands = [opt && opt !== true ? opt : null, env || null, path.join(HERE, "..", "pet-sync", `${kind}.json`)].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return path.resolve(c);
  return null;
}
export function load(opts = {}) {
  const r = findFile("registry", opts.registry), m = findFile("manifest", opts.manifest);
  if (!r || !m) throw new Error(`pet-sync ${!r ? "registry" : "manifest"} not found (pass --registry/--manifest or set PET_SYNC_REGISTRY/PET_SYNC_MANIFEST)`);
  return { registry: loadJson(r), manifest: loadJson(m) };
}

// ---------------------------------------------------------------- paths
const reCache = new Map();
export function globToRegex(glob) {
  if (reCache.has(glob)) return reCache.get(glob);
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const out = new RegExp(`^${re}$`);
  reCache.set(glob, out);
  return out;
}
export const matches = (p, globs) => globs.some(g => globToRegex(g).test(p));
const norm = p => String(p).replace(/\\/g, "/").replace(/^\.\//, "").replace(/^"|"$/g, "");

export function sameRepo(a, b) { return String(a || "").toLowerCase() === String(b || "").toLowerCase(); }
export function entry(registry, repo) {
  const e = registry.repos.find(r => sameRepo(r.name, repo));
  if (!e) throw new Error(`${repo} is not in the pet-sync registry`);
  return e;
}
export function l2Paths(manifest, group) { return (manifest.L2[group] && manifest.L2[group].paths) || []; }
export function protectedGlobs(manifest, e) {
  const extra = (e && e.protectedPaths || []).filter(p => p !== "L3");
  return [...manifest.L3.paths, ...extra];
}

// layer of one path for one repo: L3 (explicit) | L1 | L2 | downstream-only | template-meta | L3 (unknown)
export function classify(manifest, e, p) {
  p = norm(p);
  if (matches(p, protectedGlobs(manifest, e))) return "L3";
  if (matches(p, manifest.L1.paths)) return "L1";
  if (matches(p, l2Paths(manifest, e.group))) return "L2";
  if (matches(p, manifest.downstreamOnly.paths)) return "downstream-only";
  if (matches(p, manifest.templateMetadata.paths)) return "template-meta";
  return "L3-unknown";
}

// paths a downstream release may change in repo e
export function guard(manifest, e, paths, { template = false } = {}) {
  const allowed = new Set(["L1", "L2", "downstream-only", ...(template ? ["template-meta"] : [])]);
  return paths.map(norm).filter(Boolean).filter(p => !allowed.has(classify(manifest, e, p)));
}

// git pathspecs for one layer (upstream diff). VERSION is bumped, not copied.
export function upstreamPathspecs(manifest, e, layer) {
  const globs = layer === "L2" ? l2Paths(manifest, e.group) : manifest.L1.paths;
  const specs = globs.map(g => `:(glob)${g}`);
  if (layer !== "L2" && specs.length) specs.push(`:(exclude)${manifest.versionFile || "engine/VERSION"}`);
  for (const g of manifest.L3.paths) if (specs.length) specs.push(`:(glob,exclude)${g}`);
  return specs;
}

// ---------------------------------------------------------------- registry checks
export function validate(registry, manifest) {
  const errs = [];
  const names = registry.repos.map(r => r.name.toLowerCase());
  if (new Set(names).size !== names.length) errs.push("a repo is listed twice");
  const canon = registry.repos.filter(r => r.role === "canonical");
  if (canon.length !== 1) errs.push(`exactly one canonical repo is needed (found ${canon.length})`);
  else if (!sameRepo(canon[0].name, manifest.L1.hub)) errs.push(`manifest L1 hub ${manifest.L1.hub} is not the canonical repo ${canon[0].name}`);
  for (const [g, def] of Object.entries(registry.groups)) {
    if (!names.includes(String(def.master).toLowerCase())) errs.push(`group ${g}: master ${def.master} is not registered`);
    if (!manifest.L2[g]) errs.push(`group ${g} has no L2 entry in the manifest`);
    else if (!sameRepo(manifest.L2[g].hub, def.master)) errs.push(`group ${g}: manifest L2 hub ${manifest.L2[g].hub} != master ${def.master}`);
    for (const p of l2Paths(manifest, g)) {
      if (matches(p, manifest.L3.paths)) errs.push(`group ${g}: L2 path ${p} overlaps protected (L3) paths`);
      if (matches(p, manifest.L1.paths)) errs.push(`group ${g}: L2 path ${p} is already L1`);
    }
  }
  for (const r of registry.repos) {
    const g = registry.groups[r.group];
    if (!g) { errs.push(`${r.name}: unknown group ${r.group}`); continue; }
    if (!sameRepo(r.master, g.master)) errs.push(`${r.name}: master ${r.master} != group ${r.group} master ${g.master}`);
    if (!Number.isInteger(r.petCount) || r.petCount < 1) errs.push(`${r.name}: petCount must be a positive integer`);
    if (r.petCount !== g.petCount) errs.push(`${r.name}: petCount ${r.petCount} != group ${r.group} petCount ${g.petCount}`);
    const shared = [...manifest.L1.paths, ...l2Paths(manifest, r.group)];
    if (JSON.stringify([...(r.sharedPaths || [])].sort()) !== JSON.stringify([...shared].sort())) errs.push(`${r.name}: sharedPaths ${JSON.stringify(r.sharedPaths)} != manifest L1+L2 ${JSON.stringify(shared)}`);
    if (!Array.isArray(r.protectedPaths) || !r.protectedPaths.includes("L3")) errs.push(`${r.name}: protectedPaths must include "L3"`);
    if (typeof r.paused !== "boolean") errs.push(`${r.name}: paused must be true or false`);
    if (!/^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(r.url || "") || !r.url.toLowerCase().endsWith("/" + r.name.toLowerCase())) errs.push(`${r.name}: url must be https://github.com/${r.name}`);
  }
  return errs;
}

export function releaseTargets(registry, templateRepo, { includePaused = true } = {}) {
  return registry.repos
    .filter(r => sameRepo(r.master, templateRepo) && !sameRepo(r.name, templateRepo))
    .filter(r => includePaused || !isPaused(registry, r.name).paused)
    .map(r => r.name);
}
export function readTargetsFile(file) {
  return fs.readFileSync(file, "utf8").split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("#"));
}
export function targetsMismatch(registry, templateRepo, listed) {
  const want = releaseTargets(registry, templateRepo).map(s => s.toLowerCase()).sort();
  const have = listed.map(s => s.toLowerCase()).sort();
  const missing = want.filter(x => !have.includes(x)), extra = have.filter(x => !want.includes(x));
  return { missing, extra, ok: !missing.length && !extra.length };
}

// ---------------------------------------------------------------- pause / loop
export function isPaused(registry, repo, env = process.env) {
  if (String(env.PET_SYNC_PAUSED || "").toLowerCase() === "true") return { paused: true, reason: "Actions variable PET_SYNC_PAUSED=true" };
  if (registry.paused) return { paused: true, reason: "registry: whole ecosystem paused" };
  const e = registry.repos.find(r => sameRepo(r.name, repo));
  if (!e) return { paused: true, reason: `${repo} is not registered` };
  if (registry.groups[e.group] && registry.groups[e.group].paused) return { paused: true, reason: `registry: group ${e.group} paused` };
  if (e.paused) return { paused: true, reason: `registry: ${e.name} paused` };
  return { paused: false, reason: "" };
}
export function hasSyncTrailer(text) {
  return new RegExp(`^${TRAILER_ID}:\\s*\\S+`, "m").test(String(text || ""));
}
export const BOT_ACTORS = ["github-actions[bot]", "engine-sync-bot"];
export function skipUpstream(registry, repo, { messages = "", actor = "", env = process.env } = {}) {
  const p = isPaused(registry, repo, env);
  if (p.paused) return { skip: true, reason: `paused: ${p.reason}` };
  const bots = [...BOT_ACTORS, ...String(env.PET_SYNC_BOT || "").split(",").map(s => s.trim()).filter(Boolean)];
  if (actor && bots.some(b => b.toLowerCase() === actor.toLowerCase())) return { skip: true, reason: `pushed by the sync bot ${actor}` };
  if (hasSyncTrailer(messages)) return { skip: true, reason: `a commit carries a ${TRAILER_ID} trailer (made by the sync)` };
  return { skip: false, reason: "" };
}
export function trailers(id, origin) {
  if (!id || !origin) throw new Error("trailers need an id and an origin");
  return `${TRAILER_ID}: ${id}\n${TRAILER_ORIGIN}: ${origin}`;
}

// ---------------------------------------------------------------- versions
export function cmpSemver(a, b) {
  if (!SEMVER.test(a) || !SEMVER.test(b)) throw new Error(`not a version: ${!SEMVER.test(a) ? a : b}`);
  const pa = a.split("-")[0].split(".").map(Number), pb = b.split("-")[0].split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return Math.sign(pa[i] - pb[i]);
  const ra = a.includes("-"), rb = b.includes("-");
  if (ra !== rb) return ra ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}
export function bumpPatch(v) {
  if (!SEMVER.test(v)) throw new Error(`not a version: ${v}`);
  const [maj, min, pat] = v.split("-")[0].split(".").map(Number);
  return v.includes("-") ? `${maj}.${min}.${pat}` : `${maj}.${min}.${pat + 1}`;
}

// ---------------------------------------------------------------- pet count
// Runs game_config.js in an empty sandbox (no DOM, no network, 1 s limit).
export function petCount(dir) {
  const f = path.join(dir, "game_config.js");
  if (!fs.existsSync(f)) throw new Error(`no game_config.js in ${dir}`);
  const window = {};
  const ctx = vm.createContext({ window, console: { log() {}, warn() {}, error() {} } });
  vm.runInContext(fs.readFileSync(f, "utf8"), ctx, { timeout: 1000, filename: "game_config.js" });
  const cfg = window.GAME_CONFIG;
  if (!cfg) throw new Error("game_config.js does not set window.GAME_CONFIG");
  return Array.isArray(cfg.pets) && cfg.pets.length ? cfg.pets.length : 1;
}

// ---------------------------------------------------------------- CLI
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2), v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) out[k] = true; else { out[k] = v; i++; }
    } else out._.push(a);
  }
  return out;
}
const need = (o, k) => { if (!o[k] || o[k] === true) { console.error(`--${k} is required`); process.exit(2); } return o[k]; };
const GH = !!process.env.GITHUB_ACTIONS;
const errorLine = m => console.log(GH ? `::error title=Pet sync::${m}` : `ERROR: ${m}`);

const commands = {
  validate(o) {
    const { registry, manifest } = load(o);
    const errs = validate(registry, manifest);
    errs.forEach(errorLine);
    console.log(errs.length ? `registry INVALID (${errs.length})` : `registry ok: ${registry.repos.length} repos, groups ${Object.keys(registry.groups).join(", ")}`);
    return errs.length ? 1 : 0;
  },
  "targets-check"(o) {
    const { registry } = load(o);
    const repo = need(o, "repo"), file = need(o, "file");
    const listed = fs.existsSync(file) ? readTargetsFile(file) : [];
    const m = targetsMismatch(registry, repo, listed);
    if (!m.ok) {
      errorLine(`sync_targets.txt does not match pet-sync/registry.json for ${repo}: ${m.missing.length ? "missing " + m.missing.join(", ") : ""}${m.missing.length && m.extra.length ? "; " : ""}${m.extra.length ? "not registered " + m.extra.join(", ") : ""}`);
      return 1;
    }
    console.log(`sync_targets.txt matches the registry (${listed.length} game(s))`);
    return 0;
  },
  targets(o) { const { registry } = load(o); console.log(JSON.stringify(releaseTargets(registry, need(o, "repo"), { includePaused: false }))); return 0; },
  "paused-targets"(o) {
    const { registry } = load(o); const repo = need(o, "repo");
    console.log(JSON.stringify(releaseTargets(registry, repo).filter(t => isPaused(registry, t).paused)));
    return 0;
  },
  consumers(o) { const { registry } = load(o); const repo = need(o, "repo"); console.log(JSON.stringify(registry.repos.filter(r => !sameRepo(r.name, repo)).map(r => r.name))); return 0; },
  "repo-info"(o) {
    const { registry, manifest } = load(o); const e = entry(registry, need(o, "repo"));
    console.log(JSON.stringify({ ...e, l1Hub: manifest.L1.hub, l2Hub: (manifest.L2[e.group] || {}).hub, l2Paths: l2Paths(manifest, e.group), l1Paths: manifest.L1.paths }));
    return 0;
  },
  classify(o) {
    const { registry, manifest } = load(o); const e = entry(registry, need(o, "repo"));
    for (const p of o._) console.log(`${classify(manifest, e, p)}\t${norm(p)}`);
    return 0;
  },
  guard(o) {
    const { registry, manifest } = load(o); const e = entry(registry, need(o, "repo"));
    const paths = o.stdin ? fs.readFileSync(0, "utf8").split(/\r?\n/) : o._;
    const bad = guard(manifest, e, paths, { template: !!o.template });
    if (bad.length) { errorLine(`sync would change protected file(s) in ${e.name}: ${bad.join(", ")}`); return 1; }
    console.log(`only shared files change in ${e.name} (${paths.filter(Boolean).length} path(s))`);
    return 0;
  },
  "l2-paths"(o) {
    const { registry, manifest } = load(o); const e = entry(registry, need(o, "repo"));
    for (const g of l2Paths(manifest, e.group)) console.log(g);
    return 0;
  },
  "upstream-paths"(o) {
    const { registry, manifest } = load(o); const e = entry(registry, need(o, "repo"));
    for (const s of upstreamPathspecs(manifest, e, need(o, "layer"))) console.log(s);
    return 0;
  },
  "pet-count"(o) {
    const dir = path.resolve(need(o, "dir"));
    const n = petCount(dir);
    if (!o.repo || o.repo === true) { console.log(n); return 0; }
    const { registry } = load(o); const e = entry(registry, o.repo);
    if (n !== e.petCount) { errorLine(`${e.name}: game_config.js has ${n} pet(s), the registry says ${e.petCount}`); return 1; }
    console.log(`${e.name}: ${n} pet(s), as registered`);
    return 0;
  },
  paused(o) { const { registry } = load(o); const p = isPaused(registry, need(o, "repo")); console.log(p.paused ? `true ${p.reason}` : "false"); return 0; },
  "skip-upstream"(o) {
    const { registry } = load(o);
    const messages = o["messages-file"] && o["messages-file"] !== true ? fs.readFileSync(o["messages-file"], "utf8") : "";
    const r = skipUpstream(registry, need(o, "repo"), { messages, actor: o.actor === true ? "" : o.actor || "" });
    console.log(r.skip ? `skip ${r.reason}` : "run");
    return 0;
  },
  trailers(o) { console.log(trailers(need(o, "id"), need(o, "origin"))); return 0; },
  bump(o) { console.log(bumpPatch(o._[0])); return 0; },
  cmp(o) { console.log(cmpSemver(o._[0], o._[1])); return 0; },
};

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!commands[cmd]) { console.error(`usage: node tools/petsync.mjs <${Object.keys(commands).join("|")}> (see the top of this file)`); process.exit(2); }
  try { process.exit(commands[cmd](parseArgs(rest))); }
  catch (e) { console.error(`ERROR: ${e.message}`); process.exit(1); }
}
