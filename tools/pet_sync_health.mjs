#!/usr/bin/env node
// ===========================================================
// tools/pet_sync_health.mjs — flow F: daily integrity check of the pet sync.
//
//   node tools/pet_sync_health.mjs [--out DIR] [--owner NAME]
//
// For every registered repo (pet-sync/registry.json): live default branch,
// engine version + hash of its default branch against the release tag of
// that version and against the newest canonical engine, pet count, the
// upstream workflow file, the latest run of each workflow (failures), open
// pet-sync / pet-sync-conflict PRs in the hubs (stale after 24 h), pause
// flags, ENGINE_SYNC_TOKEN expiry (registry "token.expires"), and unregistered
// repos of the owner that look like pet games (engine/ + game_config.js;
// listed as candidates, never connected automatically).
// Writes DIR/report.md, DIR/status.json, DIR/history-line.json (default
// ./pet-sync-health). Needs `gh` (GH_TOKEN) and git; run from the canonical
// template with its tags fetched. Exit 1 when there is an error.
// ===========================================================
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as ps from "./petsync.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const args = process.argv.slice(2);
const opt = k => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
const OUT = path.resolve(opt("out") || "pet-sync-health");
fs.mkdirSync(OUT, { recursive: true });
const { registry, manifest } = ps.load({});
const OWNER = opt("owner") || registry.owner;
const NOW = new Date();

const sh = (cmd, a, o = {}) => execFileSync(cmd, a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20, ...o }).trim();
const tryj = (f, d = null) => { try { return f(); } catch { return d; } };
const gh = (...a) => JSON.parse(sh("gh", ["api", ...a]) || "null");
const engineHash = dir => sh("node", [path.join(HERE, "engine.mjs"), "hash", "--dir", dir]);
const lockAt = ref => tryj(() => JSON.parse(sh("git", ["-C", ROOT, "show", `${ref}:engine.lock`])));

const problems = []; // {level: error|warning|info, repo, text}
const add = (level, repo, text) => problems.push({ level, repo, text });

// ------------------------------------------------------------ canonical engine
const canonLock = lockAt("HEAD") || JSON.parse(fs.readFileSync(path.join(ROOT, "engine.lock"), "utf8"));
const newest = canonLock.version;
const tagHash = v => (lockAt(`refs/tags/engine-v${v}`) || {}).hash || null;
const upstreamWf = tryj(() => fs.readFileSync(path.join(ROOT, ".github/workflows/pet_sync_upstream.yml"), "utf8"));

// ------------------------------------------------------------ token expiry
const tok = registry.token || {};
if (tok.expires) {
  const days = Math.floor((new Date(tok.expires + "T00:00:00Z") - NOW) / 86400000);
  const warnDays = tok.warnDaysBefore || 14;
  if (days < 0) add("error", "all", `${tok.secret || "ENGINE_SYNC_TOKEN"} expired on ${tok.expires}: every sync push fails. Create a new token and update the secret in all connected repos, then update token.expires in pet-sync/registry.json.`);
  else if (days <= warnDays) add("warning", "all", `${tok.secret || "ENGINE_SYNC_TOKEN"} expires on ${tok.expires} (in ${days} day(s)). Renew it and update the secret in all connected repos, then token.expires in pet-sync/registry.json.`);
  else add("info", "all", `${tok.secret || "ENGINE_SYNC_TOKEN"} expires on ${tok.expires} (in ${days} days).`);
} else add("warning", "all", "pet-sync/registry.json has no token.expires: the token expiry cannot be watched.");

// ------------------------------------------------------------ pause
if (process.env.PET_SYNC_PAUSED === "true") add("warning", "all", "Actions variable PET_SYNC_PAUSED=true in Pet_template_toy: releases are paused.");
if (registry.paused) add("warning", "all", "registry: the whole ecosystem is paused.");
for (const [g, d] of Object.entries(registry.groups)) if (d.paused) add("warning", `group ${g}`, "registry: group paused.");

// ------------------------------------------------------------ per repo
const rows = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pet-sync-health-"));
for (const e of registry.repos) {
  const row = { repo: e.name, group: e.group, petCountExpected: e.petCount, paused: ps.isPaused(registry, e.name, {}).paused };
  rows.push(row);
  try {
    const info = gh(`repos/${e.name}`);
    row.defaultBranch = info.default_branch;
    if (info.archived) add("error", e.name, "repository is archived");
    if (info.default_branch !== e.defaultBranch) add("info", e.name, `default branch is ${info.default_branch} (registry note says ${e.defaultBranch}; tools read it live)`);
    const dir = path.join(tmp, e.name.replace("/", "_"));
    sh("git", ["clone", "--quiet", "--depth", "1", "--filter=blob:none", "--sparse", "--branch", info.default_branch, `https://github.com/${e.name}.git`, dir]);
    sh("git", ["-C", dir, "sparse-checkout", "set", "--no-cone", "/engine/", "/game_config.js", "/engine.lock", "/sync_engine.sh", "/index.html", "/.github/workflows/pet_sync_upstream.yml"]);
    row.head = sh("git", ["-C", dir, "rev-parse", "--short", "HEAD"]);
    row.lastCommit = sh("git", ["-C", dir, "log", "-1", "--format=%cI %s"]);
    const sync = sh("git", ["-C", dir, "log", "-1", "--format=%B"]);
    row.lastCommitIsSync = ps.hasSyncTrailer(sync);
    row.version = tryj(() => fs.readFileSync(path.join(dir, "engine/VERSION"), "utf8").trim(), "none");
    row.hash = tryj(() => engineHash(dir), "none");
    const th = row.version !== "none" ? tagHash(row.version) : null;
    if (!th) { row.engine = "❌ unknown release"; add("error", e.name, `engine ${row.version} has no release tag engine-v${row.version} in Pet_template_toy`); }
    else if (th !== row.hash) { row.engine = "❌ differs from its release"; add("error", e.name, `engine/ differs from release ${row.version} (an engine edit that was not synced, or drift). The upstream workflow should have opened a pet-sync PR; check its last run.`); }
    else if (ps.cmpSemver(row.version, newest) < 0) { row.engine = `⚠️ behind (${newest} released)`; add("warning", e.name, `on engine ${row.version}, newest release is ${newest}`); }
    else if (ps.cmpSemver(row.version, newest) > 0) { row.engine = "❌ newer than canonical"; add("error", e.name, `engine ${row.version} is newer than the canonical ${newest}`); }
    else row.engine = "✅ newest release";
    // index.html is protected (never synced): which engine files it loads, and their ?v= cache-bust tokens
    const html = tryj(() => fs.readFileSync(path.join(dir, "index.html"), "utf8"), "");
    row.engineRefs = [...new Set([...html.matchAll(/engine\/[\w.-]+\.(?:js|css)/g)].map(m => m[0]))];
    row.cacheTokens = [...new Set([...html.matchAll(/engine\/[\w.-]+\.(?:js|css)\?v=([^"'&\s>]+)/g)].map(m => m[1]))];
    for (const f of row.engineRefs) if (!fs.existsSync(path.join(dir, f))) add("warning", e.name, `index.html loads ${f}, which is not in its engine/`);
    row.petCount = tryj(() => ps.petCount(dir), "?");
    if (row.petCount !== e.petCount) add("error", e.name, `game_config.js has ${row.petCount} pet(s), the registry says ${e.petCount}`);
    const wf = tryj(() => fs.readFileSync(path.join(dir, ".github/workflows/pet_sync_upstream.yml"), "utf8"));
    row.upstreamWorkflow = !wf ? "❌ missing" : upstreamWf && wf.replace(/\r\n/g, "\n") !== upstreamWf.replace(/\r\n/g, "\n") ? "⚠️ differs" : "✅";
    if (!wf) add("warning", e.name, ".github/workflows/pet_sync_upstream.yml is missing: edits made here are not sent upstream");
    else if (row.upstreamWorkflow.includes("differs")) add("warning", e.name, "pet_sync_upstream.yml differs from Pet_template_toy's copy");
    // latest run of each workflow on the default branch
    const runs = tryj(() => gh(`repos/${e.name}/actions/runs?branch=${encodeURIComponent(info.default_branch)}&per_page=40`).workflow_runs, []);
    const latest = new Map();
    for (const r of runs) if (!latest.has(r.name) && r.status === "completed") latest.set(r.name, r);
    row.failedRuns = [];
    for (const [name, r] of latest) {
      if (["failure", "timed_out", "startup_failure"].includes(r.conclusion) && name !== "pages-build-deployment") {
        row.failedRuns.push(`[${name}](${r.html_url})`);
        add("error", e.name, `latest "${name}" run failed: ${r.html_url}`);
      }
    }
  } catch (err) {
    row.engine = "❌ not readable";
    add("error", e.name, `could not be checked: ${String(err.message || err).split("\n")[0]}`);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });

// An engine release that ADDS an engine file needs a script/link tag in each
// game's index.html (protected, never synced): warn when the group master
// loads an engine file that a member does not.
for (const row of rows) {
  const e = registry.repos.find(x => x.name === row.repo);
  const master = rows.find(x => x.repo === e.master);
  if (!master || master === row || !master.engineRefs || !row.engineRefs) continue;
  const missing = master.engineRefs.filter(f => !row.engineRefs.includes(f));
  if (missing.length) add("warning", row.repo, `index.html does not load ${missing.join(", ")} (loaded by ${master.repo}); add the tag by hand — index.html is never synced`);
}
const tokens = rows.map(r => `${r.repo.split("/")[1]}: ${(r.cacheTokens || []).join(", ") || "none"}`).join("; ");
add("info", "all", `index.html ?v= cache-bust tokens of engine files are not changed by a sync (browsers may keep an older engine cached until they change): ${tokens}`);

// ------------------------------------------------------------ pet-sync PRs in the hubs
const hubs = [...new Set([manifest.L1.hub, ...Object.values(manifest.L2).map(x => x.hub)])];
const prs = [];
for (const hub of hubs) {
  const list = tryj(() => JSON.parse(sh("gh", ["pr", "list", "-R", hub, "--state", "open", "--limit", "100", "--json", "number,title,url,createdAt,labels,headRefName"])), []);
  for (const p of list) {
    const labels = p.labels.map(l => l.name);
    if (!p.headRefName.startsWith("pet-sync/") && !labels.some(l => l.startsWith("pet-sync"))) continue;
    const hours = Math.round((NOW - new Date(p.createdAt)) / 3600000);
    prs.push({ hub, ...p, labels, hours });
    if (labels.includes("pet-sync-conflict")) add("error", hub, `conflict PR needs a person: ${p.url}`);
    else if (labels.includes("pet-sync-review")) add("warning", hub, `group-file PR waits for review: ${p.url}`);
    else if (hours > 24) add("warning", hub, `pet-sync PR open for ${hours} h (checks failing or not merged): ${p.url}`);
  }
}

// ------------------------------------------------------------ candidates
const candidates = [];
const known = new Set(registry.repos.map(r => r.name.toLowerCase()));
const owned = tryj(() => JSON.parse(sh("gh", ["api", `users/${OWNER}/repos?per_page=100`, "--paginate", "--jq", "[.[] | {full_name, archived, fork}]"]).replace(/\]\s*\[/g, ",")), []);
for (const r of owned) {
  if (known.has(r.full_name.toLowerCase()) || r.archived) continue;
  const hasCfg = tryj(() => !!gh(`repos/${r.full_name}/contents/game_config.js`), false);
  if (!hasCfg) continue;
  const hasEngine = tryj(() => Array.isArray(gh(`repos/${r.full_name}/contents/engine`)), false);
  if (hasEngine) candidates.push(r.full_name);
}

// ------------------------------------------------------------ report
const errors = problems.filter(p => p.level === "error"), warnings = problems.filter(p => p.level === "warning");
const headline = errors.length ? `❌ ${errors.length} problem(s)` : warnings.length ? `⚠️ ok with ${warnings.length} warning(s)` : "✅ healthy";
const md = [
  `## Pet sync health: ${headline}`, "",
  `Checked ${NOW.toISOString().replace(/\.\d+Z$/, "Z")} · newest engine release **${newest}** · ${process.env.GITHUB_RUN_ID ? `[run](${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID})` : "local run"}`, "",
  "| Repo | Group | Default branch | Engine | Status | Pets (reg.) | Upstream workflow | Last commit | Failed runs | Paused |",
  "|---|---|---|---|---|---|---|---|---|---|",
  ...rows.map(r => `| ${r.repo} | ${r.group} | ${r.defaultBranch || "?"} | ${r.version || "?"} | ${r.engine || "?"} | ${r.petCount ?? "?"} (${r.petCountExpected}) | ${r.upstreamWorkflow || "?"} | ${(r.lastCommit || "").slice(0, 80).replace(/\|/g, "/")}${r.lastCommitIsSync ? " (sync)" : ""} | ${(r.failedRuns || []).join(", ") || "—"} | ${r.paused ? "⏸" : "—"} |`),
  "",
  "### Problems", "", ...(errors.length + warnings.length ? [...errors, ...warnings].map(p => `- ${p.level === "error" ? "❌" : "⚠️"} **${p.repo}**: ${p.text}`) : ["- none"]), "",
  "### Open pet-sync pull requests", "", ...(prs.length ? prs.map(p => `- ${p.hub} [#${p.number}](${p.url}) ${p.title} — ${p.labels.join(", ")} — open ${p.hours} h`) : ["- none"]), "",
  "### Candidates (not connected; register with the \"Register pet repo\" workflow)", "", ...(candidates.length ? candidates.map(c => `- ${c}`) : ["- none"]), "",
  "### Notes", "", ...problems.filter(p => p.level === "info").map(p => `- ${p.repo}: ${p.text}`), "",
];
fs.writeFileSync(path.join(OUT, "report.md"), md.join("\n"));
const status = { checkedAt: NOW.toISOString(), newest, headline, errors: errors.length, warnings: warnings.length, repos: rows, prs: prs.map(p => ({ hub: p.hub, number: p.number, url: p.url, labels: p.labels, hours: p.hours })), candidates, problems };
fs.writeFileSync(path.join(OUT, "status.json"), JSON.stringify(status, null, 2) + "\n");
fs.writeFileSync(path.join(OUT, "history-line.json"), JSON.stringify({ checkedAt: status.checkedAt, newest, errors: errors.length, warnings: warnings.length, repos: rows.map(r => ({ repo: r.repo, version: r.version, engine: r.engine, head: r.head })) }) + "\n");
console.log(md.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md.join("\n") + "\n");
process.exit(errors.length ? 1 : 0);
