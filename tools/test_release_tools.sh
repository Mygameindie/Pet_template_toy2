#!/usr/bin/env bash
# ===========================================================
# tools/test_release_tools.sh — tests for the drift check and the release
# (sync) tools, on throw-away local git repos. No network, no token, nothing
# outside a temporary folder is changed. Run from the template's folder:
#   npm run test:tools            (RUN_TESTS=0 skips the browser part)
# ===========================================================
set -uo pipefail

TEMPLATE="$(cd "$(dirname "$0")/.." && pwd)"
ENGINE="node $TEMPLATE/tools/engine.mjs"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/engine-tools-test.XXXXXX")"
RUN_TESTS="${RUN_TESTS:-1}"
KEEP="${KEEP:-0}"
[ "$KEEP" = "1" ] || trap 'rm -rf "$TMP"' EXIT
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.invalid GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.invalid
export GIT_CONFIG_GLOBAL="$TMP/gitconfig"   # no user hooks / autocrlf in the fixtures
git config --file "$GIT_CONFIG_GLOBAL" init.defaultBranch main
git config --file "$GIT_CONFIG_GLOBAL" core.autocrlf false
unset GITHUB_ACTIONS GITHUB_STEP_SUMMARY GITHUB_OUTPUT

pass=0; failn=0
ok()   { echo "  PASS $1"; pass=$((pass + 1)); }
bad()  { echo "  FAIL $1"; failn=$((failn + 1)); }
# expect <0|1> <name> <command...>  (exit code 0 = pass, non-zero = fail)
expect() {
  local want="$1" name="$2"; shift 2
  local out code; out="$("$@" 2>&1)"; code=$?
  if { [ "$want" = 0 ] && [ $code = 0 ]; } || { [ "$want" != 0 ] && [ $code != 0 ]; }; then ok "$name"
  else bad "$name (exit $code)"; echo "$out" | sed 's/^/      /'; fi
  LAST="$out"
}
has() { if printf '%s' "$LAST" | grep -q "$2"; then ok "$1"; else bad "$1 (missing: $2)"; printf '%s\n' "$LAST" | sed 's/^/      /'; fi; }
commit() { git -C "$1" add -A && git -C "$1" commit -q -m "$2"; }

# The files a game/template has (git archive = no untracked/ignored files).
export_tree() { mkdir -p "$2" && git -C "$TEMPLATE" archive "$1" | tar -x -C "$2"; }

echo "== fixtures in $TMP"
# canonical template: this repo's current commit, as its own repo
CAN="$TMP/canonical"; export_tree HEAD "$CAN"
(cd "$CAN" && git init -q && echo '{"canonical":true}' >/dev/null)
node -e '
  const f=process.argv[1]; const fs=require("fs"); const l=JSON.parse(fs.readFileSync(f,"utf8"));
  l.canonical=true; l.source={repo:"fixture/canonical"}; delete l.consumers; fs.writeFileSync(f, JSON.stringify(l,null,2)+"\n");
' "$CAN/engine.lock"
commit "$CAN" "canonical 1.0.0"
VER="$($ENGINE version --dir "$CAN")"
git -C "$CAN" tag "engine-v$VER"
# the next versions, whatever the current engine version is
V1="$(node "$TEMPLATE/tools/petsync.mjs" bump "$VER")"
V2="$(node -e 'const [a,b]=process.argv[1].split(".");console.log(a+"."+(Number(b)+1)+".0")' "$VER")"

echo "== drift: canonical template"
expect 0 "clean canonical passes" $ENGINE check --dir "$CAN" --require-release
echo "// local edit" >> "$CAN/engine/pet_art.js"
expect 1 "engine edit without lock fails" $ENGINE check --dir "$CAN"
has "  says to bump VERSION and lock" "Bump engine/VERSION"
expect 1 "lock refuses an engine change without a version bump" $ENGINE lock --dir "$CAN"
# simulate someone hand-editing the lock hash but keeping the version
node -e '
  const [f,h]=process.argv.slice(1); const fs=require("fs"); const l=JSON.parse(fs.readFileSync(f,"utf8"));
  l.hash=h; fs.writeFileSync(f, JSON.stringify(l,null,2)+"\n");
' "$CAN/engine.lock" "$($ENGINE hash --dir "$CAN")"
commit "$CAN" "engine change, same version"
expect 1 "changed engine with the same version fails against base" $ENGINE check --dir "$CAN" --base HEAD~1
has "  explains the missing bump" "version is still"
expect 1 "release check: existing tag with different engine fails" $ENGINE check --dir "$CAN" --require-release
has "  names the tag" "already exists with a different engine"
git -C "$CAN" reset -q --hard HEAD~1
# proper update: edit, bump, lock
echo "// fix" >> "$CAN/engine/pet_art.js"
echo "$V1" > "$CAN/engine/VERSION"
expect 0 "lock after a version bump" $ENGINE lock --dir "$CAN"
commit "$CAN" "engine $V1"
expect 0 "bumped engine passes against base" $ENGINE check --dir "$CAN" --base HEAD~1 --require-release
has "  reports the version change" "$VER -> $V1"
git -C "$CAN" branch -q feature/coordinated
git -C "$CAN" tag "engine-v$V1"

echo "== drift: pinned copy (2-pet template)"
FOL="$TMP/follower"; mkdir -p "$FOL"
if [ -n "${FOLLOWER_TREE:-}" ]; then cp -R "$FOLLOWER_TREE/." "$FOL/"; else export_tree HEAD "$FOL"; fi
rm -f "$FOL/engine.lock"
git -C "$FOL" init -q
SRC="$TMP/source-checkout"
git clone -q "$CAN" "$SRC" && git -C "$SRC" checkout -q "engine-v$V1"
expect 0 "pull from the release tag" $ENGINE pull --dir "$FOL" --from "$SRC" --repo fixture/canonical
has "  pins the tag" "fixture/canonical@engine-v$V1"
commit "$FOL" "pin $V1"
expect 0 "pinned copy at a release passes the release check" $ENGINE check --dir "$FOL" --source "$SRC" --require-release
echo "// hotfix in the wrong repo" >> "$FOL/engine/ragdoll.js"
expect 1 "edited pinned copy fails (drift)" $ENGINE check --dir "$FOL" --source "$SRC"
has "  tells to change it in the canonical template" "Do not edit engine/ here"
git -C "$FOL" checkout -q -- engine
# coordinated update: canonical work branch ahead of the release
git -C "$CAN" checkout -q feature/coordinated
echo "// new feature" >> "$CAN/engine/pet_modes.js"; echo "$V2" > "$CAN/engine/VERSION"
$ENGINE lock --dir "$CAN" >/dev/null && commit "$CAN" "engine $V2 (unreleased)"
git -C "$SRC" fetch -q origin && git -C "$SRC" checkout -q origin/feature/coordinated
expect 0 "pull from a canonical work branch" $ENGINE pull --dir "$FOL" --from "$SRC" --repo fixture/canonical --ref feature/coordinated
commit "$FOL" "pin work branch"
expect 0 "work branch pin passes a branch check (warning)" $ENGINE check --dir "$FOL" --source "$SRC"
has "  warns it is not a release" "not to a release tag"
expect 1 "work branch pin fails the release check" $ENGINE check --dir "$FOL" --source "$SRC" --require-release
# lock names a release tag that the source does not have
node -e '
  const f=process.argv[1]; const fs=require("fs"); const l=JSON.parse(fs.readFileSync(f,"utf8"));
  l.source.ref="engine-v"+l.version; fs.writeFileSync(f, JSON.stringify(l,null,2)+"\n");
' "$FOL/engine.lock"
expect 1 "pin to a tag that does not exist fails the release check" $ENGINE check --dir "$FOL" --source "$SRC" --require-release
has "  says to release first" "does not exist"
# source checkout at another commit than the lock
git -C "$SRC" checkout -q "engine-v$VER"
expect 1 "source checkout at a different commit fails" $ENGINE check --dir "$FOL" --source "$SRC"

echo "== release (sync) to disposable game repos"
REM="$TMP/remotes"; mkdir -p "$REM"
make_game() { # name tree-ish [mutator]
  local w="$TMP/seed_$1"; export_tree "$2" "$w"
  rm -rf "$w/tools" "$w/tests" "$w/.github" "$w/package.json" "$w/package-lock.json" "$w/playwright.config.mjs" "$w/engine.lock" "$w/sync_targets.txt"
  [ -n "${3:-}" ] && (cd "$w" && eval "$3")
  git -C "$w" init -q && commit "$w" "game $1"
  git clone -q --bare "$w" "$REM/$1.git"
}
# the commit before engine.lock was added = a game on the old, unversioned engine
OLD="$(git -C "$TEMPLATE" log --diff-filter=A --format=%H -- engine.lock | tail -1)~1"
make_game old-one-pet "$OLD"                                     # unversioned older engine
make_game current HEAD                                          # already has this engine
# game whose page breaks in the browser (its game_config.js still reads fine)
make_game broken "$OLD" "printf '\nif (typeof document !== \"undefined\") throw new Error(\"broken game\");\n' >> game_config.js"
make_game rejecting "$OLD"
printf '#!/bin/sh\necho "protected branch" >&2\nexit 1\n' > "$REM/rejecting.git/hooks/pre-receive"
chmod +x "$REM/rejecting.git/hooks/pre-receive"
make_game newer HEAD "echo 9.9.9 > engine/VERSION"                # has a NEWER engine than the candidate
make_game wrong-count HEAD                                       # registered with the wrong pet count
make_game l2-guard HEAD "echo '// own setting' >> game_config.js"  # its group's L2 list names a protected file

# Pet sync registry for the fixtures (the real one names the real repos).
# PET_SYNC_MANIFEST may point at the canonical manifest (Pet_template_toy2 CI).
REAL_MANIFEST="${PET_SYNC_MANIFEST:-$TEMPLATE/pet-sync/manifest.json}"
PS_DIR="$TMP/pet-sync"; mkdir -p "$PS_DIR"
fixture_registry() { # dir canonical-name  name=petCount[:group] ...
  node -e '
    const fs = require("fs"); const [dir, canon, real, ...repos] = process.argv.slice(1);
    const m = JSON.parse(fs.readFileSync(real, "utf8"));
    m.L1.hub = canon; m.L2 = { g: { hub: canon, paths: [] }, guarded: { hub: canon, paths: ["game_config.js"] } };
    const reg = { schema: 1, owner: "fixture", paused: false, groups: { g: { master: canon, petCount: 1, paused: false }, guarded: { master: canon, petCount: 1, paused: false } }, repos: [] };
    for (const r of [canon + "=1", ...repos]) {
      const [name, rest] = r.split("="); const [n, group] = rest.split(":");
      reg.repos.push({ name, url: "https://github.com/" + name, role: name === canon ? "canonical" : "game", group: group || "g", master: canon,
        petCount: Number(n), defaultBranch: "main", sharedPaths: m.L1.paths, protectedPaths: ["L3"], uniqueFeatures: "fixture", paused: false });
    }
    fs.writeFileSync(dir + "/registry.json", JSON.stringify(reg, null, 2)); fs.writeFileSync(dir + "/manifest.json", JSON.stringify(m, null, 2));
  ' "$@"
}
pc() { node "$TEMPLATE/tools/petsync.mjs" pet-count --dir "$TMP/seed_$1"; }
if [ -f "$REAL_MANIFEST" ]; then
  fixture_registry "$PS_DIR" fixture/canonical "$REAL_MANIFEST" \
    "fixture/old-one-pet=$(pc old-one-pet)" "fixture/current=$(pc current)" "fixture/broken=$(pc broken)" \
    "fixture/rejecting=$(pc rejecting)" "fixture/missing=1" "fixture/creds=1" "fixture/notoken=1" "fixture/phased=$(pc old-one-pet)" \
    "fixture/newer=$(pc newer)" "fixture/wrong-count=$(( $(pc wrong-count) + 1 ))" "fixture/l2-guard=$(pc l2-guard):guarded"
  export PET_SYNC_REGISTRY="$PS_DIR/registry.json" PET_SYNC_MANIFEST="$PS_DIR/manifest.json"
  PETSYNC_TESTS=1
else
  echo "  (no pet-sync manifest: pet sync validation tests skipped; set PET_SYNC_MANIFEST)"
  PETSYNC_TESTS=0
fi
RES="$TMP/results"; WORK="$TMP/work"
CAND="$($ENGINE version)"
# A fake token: it must never show up in a URL, git config, the tested
# folder, the test processes' environment, logs or results.
FAKE="FAKE-TOKEN-do-not-leak-$$"
FAKE64="$(printf 'x-access-token:%s' "$FAKE" | base64 | tr -d '\n')"
sync() { SYNC_TOKEN="$FAKE" RESULT_DIR="$RES" RUN_TESTS="${RUN_TESTS_OVERRIDE:-$RUN_TESTS}" "$TEMPLATE/tools/sync_target.sh" all "$1" "$REM/$2.git" "$WORK"; }
phase() { SYNC_TOKEN="$FAKE" RESULT_DIR="$RES" "$TEMPLATE/tools/sync_target.sh" "$@"; }
field() { node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))[process.argv[2]]))' "$RES/${1//\//_}.json" "$2"; }
before_old="$(git -C "$REM/old-one-pet.git" rev-parse HEAD)"
before_cur="$(git -C "$REM/current.git" rev-parse HEAD)"
before_brk="$(git -C "$REM/broken.git" rev-parse HEAD)"
before_rej="$(git -C "$REM/rejecting.git" rev-parse HEAD)"

DRY_RUN=1 expect 0 "dry run reports a change and pushes nothing" sync fixture/old-one-pet old-one-pet
has "  dry run result" "result: dry-run"
[ "$(git -C "$REM/old-one-pet.git" rev-parse HEAD)" = "$before_old" ] && ok "  remote unchanged after dry run" || bad "  remote changed after dry run"
case "$(field fixture/old-one-pet resultVersion)" in unversioned*) ok "  dry run records the engine the game still has" ;; *) bad "  dry run resultVersion: $(field fixture/old-one-pet resultVersion)" ;; esac
[ "$(field fixture/old-one-pet candidateVersion)" = "$CAND" ] && ok "  dry run records the candidate $CAND" || bad "  candidate version"
rm -rf "$RES"

expect 0 "out-of-date game is updated" sync fixture/old-one-pet old-one-pet
has "  shows engine before, candidate, after" "engine unversioned (.*) (candidate $CAND, now $CAND)"
after_old="$(git -C "$REM/old-one-pet.git" rev-parse HEAD)"
if [ "$after_old" != "$before_old" ] && [ "$(git -C "$REM/old-one-pet.git" show HEAD:engine/VERSION | tr -d '\r\n')" = "$CAND" ]; then
  ok "  remote got the engine and engine/VERSION"; else bad "  remote not updated"; fi
changed="$(git -C "$REM/old-one-pet.git" diff --name-only "$before_old" HEAD | grep -v -E '^(engine/|sync_engine.sh$|README.md$)' || true)"
[ -z "$changed" ] && ok "  only shared files changed (game files untouched)" || bad "  game files changed: $changed"
git -C "$REM/old-one-pet.git" log -1 --format=%s | grep -q "^Engine $CAND from " && ok "  commit message names the version" || bad "  commit message"

expect 0 "up-to-date game is left alone" sync fixture/current current
has "  up to date" "result: up-to-date"
[ "$(git -C "$REM/current.git" rev-parse HEAD)" = "$before_cur" ] && ok "  no commit pushed" || bad "  unexpected push"

expect 1 "missing repo fails" sync fixture/missing missing
has "  clone failure reported" "could not clone"
[ "$(field fixture/missing phase)" = "prepare" ] && ok "  failure phase recorded (prepare)" || bad "  phase"

RUN_TESTS_OVERRIDE=0 expect 1 "push rejected by the remote fails" sync fixture/rejecting rejecting
has "  push failure reported" "push failed"
case "$(field fixture/rejecting resultVersion)" in unversioned*) ok "  failed push records the engine the game still has" ;; *) bad "  failed push resultVersion: $(field fixture/rejecting resultVersion)" ;; esac
[ "$(git -C "$REM/rejecting.git" rev-parse HEAD)" = "$before_rej" ] && ok "  rejecting remote unchanged" || bad "  rejecting remote changed"

if [ "$PETSYNC_TESTS" = 1 ]; then
  echo "== pet sync: validation before publish, no downgrade, loop trailers"
  git -C "$REM/old-one-pet.git" log -1 --format=%B | grep -q "^Pet-Sync-Id: down-$CAND-" && ok "  sync commit carries Pet-Sync-Id" || bad "  Pet-Sync-Id trailer missing"
  git -C "$REM/old-one-pet.git" log -1 --format=%B | grep -q "^Pet-Sync-Origin: " && ok "  sync commit carries Pet-Sync-Origin" || bad "  Pet-Sync-Origin trailer missing"
  msgs="$TMP/msgs.txt"; git -C "$REM/old-one-pet.git" log -1 --format=%B > "$msgs"
  expect 0 "upstream guard reads the trailer" node "$TEMPLATE/tools/petsync.mjs" skip-upstream --repo fixture/old-one-pet --messages-file "$msgs"
  has "  sync commits are skipped (no loop)" "^skip .*Pet-Sync-Id"
  before_new="$(git -C "$REM/newer.git" rev-parse HEAD)"
  RUN_TESTS_OVERRIDE=0 expect 1 "a newer engine is never replaced by an older one" sync fixture/newer newer
  has "  downgrade refused" "refusing to downgrade"
  [ "$(git -C "$REM/newer.git" rev-parse HEAD)" = "$before_new" ] && ok "  newer game unchanged" || bad "  newer game was pushed"
  before_wc="$(git -C "$REM/wrong-count.git" rev-parse HEAD)"
  RUN_TESTS_OVERRIDE=0 expect 1 "pet count different from the registry blocks the release" sync fixture/wrong-count wrong-count
  has "  pet count reported" "the registry says"
  [ "$(git -C "$REM/wrong-count.git" rev-parse HEAD)" = "$before_wc" ] && ok "  wrong-count game unchanged" || bad "  wrong-count game was pushed"
  [ "$(field fixture/wrong-count phase)" = "test" ] && ok "  stopped in the test phase" || bad "  phase"
  before_l2="$(git -C "$REM/l2-guard.git" rev-parse HEAD)"
  RUN_TESTS_OVERRIDE=0 expect 1 "a sync that would change a protected file is refused" sync fixture/l2-guard l2-guard
  has "  protected file named" "protected file(s) in fixture/l2-guard: game_config.js"
  [ "$(git -C "$REM/l2-guard.git" rev-parse HEAD)" = "$before_l2" ] && ok "  protected game unchanged" || bad "  protected game was pushed"
  SAVED_REG="$PET_SYNC_REGISTRY"; PET_SYNC_REGISTRY="$TMP/none.json"
  PET_SYNC_REQUIRE_REGISTRY=1 RUN_TESTS_OVERRIDE=0 DRY_RUN=1 expect 1 "CI without a registry fails" sync fixture/noreg current
  has "  names the registry" "registry not found"
  PET_SYNC_REGISTRY="$SAVED_REG"
  rm -f "$RES"/fixture_newer.json "$RES"/fixture_wrong-count.json "$RES"/fixture_l2-guard.json "$RES"/fixture_noreg.json
fi

echo "== credentials stay out of URLs, config, served files and tests"
expect 1 "clone URL with credentials is refused" phase prepare fixture/creds "https://user:secret@github.com/x/y.git" "$WORK"
has "  refusal reported" "refusing a clone URL with credentials"
SYNC_TOKEN="" REQUIRE_TOKEN=1 RESULT_DIR="$RES" expect 1 "publishing without a token fails early" "$TEMPLATE/tools/sync_target.sh" prepare fixture/notoken "$REM/current.git" "$WORK"
has "  names the missing secret" "ENGINE_SYNC_TOKEN secret missing"
expect 0 "prepare (credentialed)" phase prepare fixture/phased "$REM/old-one-pet.git" "$WORK"
expect 1 "publish refuses a game that was not tested" phase publish fixture/phased "$WORK"
has "  explains why" "test phase did not pass"
expect 0 "prepare again" phase prepare fixture/phased "$REM/old-one-pet.git" "$WORK"
ENVDUMP="$TMP/test-phase-env.txt"
RUN_TESTS=1 SMOKE_CMD="env > '$ENVDUMP'" expect 0 "test phase runs" phase test fixture/phased "$WORK"
if [ -s "$ENVDUMP" ] && ! grep -q -e "$FAKE" -e "$FAKE64" -e '^SYNC_TOKEN=' "$ENVDUMP"; then ok "  test processes get no token"; else bad "  token visible to the test phase"; fi
grep -q '^GAME_DIR=' "$ENVDUMP" && ok "  test phase got GAME_DIR" || bad "  GAME_DIR missing"
if cat "$WORK"/game_*/.git/config | grep -q -i -e extraheader -e "$FAKE" -e credential; then bad "  credentials in a game's git config"; else ok "  no credentials in any game's git config"; fi
leaks="$(grep -r -l -e "$FAKE" -e "$FAKE64" "$WORK" "$RES" 2>/dev/null || true)"
[ -z "$leaks" ] && ok "  fake token appears in no file (work dir, served games, results)" || bad "  token found in: $leaks"

if [ "$RUN_TESTS" = "1" ]; then
  expect 1 "game whose smoke tests fail is not pushed" sync fixture/broken broken
  has "  test failure reported" "smoke tests failed"
  [ "$(git -C "$REM/broken.git" rev-parse HEAD)" = "$before_brk" ] && ok "  broken game unchanged" || bad "  broken game was pushed"
  [ "$(field fixture/broken phase)" = "test" ] && ok "  failure phase recorded (test)" || bad "  phase"
fi

echo "== report"
rm -f "$RES/fixture_creds.json" "$RES/fixture_notoken.json" "$RES/fixture_phased.json" "$RES/fixture_broken.json"
TARGETS='["fixture/old-one-pet","fixture/current","fixture/missing","fixture/rejecting","fixture/never-ran"]'
expect 1 "report fails the run on a partial failure" node "$TEMPLATE/tools/sync_report.mjs" "$RES" "$TARGETS" --stage gate=success --stage tag=skipped --stage plan=success
has "  headline says partial" "Partial release"
has "  per-game row: before, candidate, after" "| fixture/old-one-pet | unversioned ([0-9a-f]*) | $CAND | $CAND |"
has "  failed push keeps the old engine in 'after'" "| fixture/rejecting | unversioned ([0-9a-f]*) | $CAND | unversioned"
has "  job that never reported = setup failure" "fixture/never-ran .*job setup failed"
has "  stage table" "| tag | ⏭ skipped |"
echo "$LAST" | sed 's/^/      /'
expect 1 "gate failure: report fails, games not attempted" node "$TEMPLATE/tools/sync_report.mjs" "$TMP/none" "$TARGETS" --stage gate=failure --stage tag=skipped --stage plan=success
has "  stopped headline" "Stopped: gate failure"
has "  games not attempted" "not attempted: gate failure"
expect 1 "tag failure: games not attempted" node "$TEMPLATE/tools/sync_report.mjs" "$TMP/none" "$TARGETS" --stage gate=success --stage tag=failure --stage plan=success
has "  names the tag stage" "not attempted: release tag failure"
expect 0 "push run (no publishing): verified, games not run, not failed" node "$TEMPLATE/tools/sync_report.mjs" "$TMP/none" "$TARGETS" --stage gate=success --stage tag=success --stage plan=success --publish no
has "  verified headline" "Verified (games are released by a manual run)"
has "  games marked not run" "⏸ not run"
mkdir -p "$TMP/good" && cp "$RES/fixture_old-one-pet.json" "$RES/fixture_current.json" "$TMP/good/"
expect 0 "report passes when every game is ok" node "$TEMPLATE/tools/sync_report.mjs" "$TMP/good" '["fixture/old-one-pet","fixture/current"]' --stage gate=success
has "  all ok headline" "All 2 game(s) ok"

if [ "$PETSYNC_TESTS" = 1 ]; then
  echo "== pet sync upstream (flow B): an engine edit in a game becomes a hub PR"
  UP="$TMP/up"; mkdir -p "$UP"
  # hub = a canonical template, released as engine-v<VER>; game = a copy of it
  HUBW="$UP/hub-work"; export_tree HEAD "$HUBW"
  node -e '
    const f=process.argv[1]; const fs=require("fs"); const l=JSON.parse(fs.readFileSync(f,"utf8"));
    l.canonical=true; l.source={repo:"fixture/up-hub"}; delete l.consumers; fs.writeFileSync(f, JSON.stringify(l,null,2)+"\n");
  ' "$HUBW/engine.lock"
  git -C "$HUBW" init -q && commit "$HUBW" "hub"
  HV="$($ENGINE version --dir "$HUBW")"; git -C "$HUBW" tag "engine-v$HV"
  git clone -q --bare "$HUBW" "$REM/up-hub.git"
  make_game up-game HEAD
  GW="$UP/game-work"; git clone -q "$REM/up-game.git" "$GW"
  fixture_registry "$UP" fixture/up-hub "$REAL_MANIFEST" "fixture/up-game=$(pc up-game)"
  PRLOG="$UP/prs.log"
  cat > "$UP/fake-pr.sh" <<'EOS'
#!/usr/bin/env bash
# fake "gh pr create": records hub, base, branch, label
echo "$1|$2|$3|$6" >> "$PRLOG"; echo "https://example.invalid/$1/pull/$(wc -l < "$PRLOG" | tr -d ' ')"
EOS
  chmod +x "$UP/fake-pr.sh"
  upstream() { # sha [extra env...]
    PET_SYNC_REGISTRY="$UP/registry.json" PET_SYNC_MANIFEST="$UP/manifest.json" PRLOG="$PRLOG" \
      ORIGIN_URL="$REM/up-game.git" HUB_URL="$REM/up-hub.git" WORK="$UP/w-$RANDOM" \
      PR_CMD="${PR_CMD_OVERRIDE-$UP/fake-pr.sh}" SYNC_TOKEN="" \
      "$TEMPLATE/tools/pet_sync_upstream.sh" fixture/up-game "$1"
  }
  gpush() { commit "$GW" "$1" && git -C "$GW" push -q origin HEAD; git -C "$GW" rev-parse HEAD; }

  echo "// the game's own setting" >> "$GW/game_config.js"
  S0="$(gpush "own config only")"
  expect 0 "a change of protected files only proposes nothing" upstream "$S0"
  has "  nothing to do" "result: nothing-to-do"

  echo "// harmless engine change from the game" >> "$GW/engine/pet_art.js"
  S1="$(gpush "edit the engine in the game")"
  BR="pet-sync/up/up-game-${S1:0:7}"
  PR_CMD_OVERRIDE="" expect 0 "without a token: dry run, nothing pushed" upstream "$S1"
  has "  dry run" "result: dry-run.*no ENGINE_SYNC_TOKEN"
  git -C "$REM/up-hub.git" rev-parse -q --verify "refs/heads/$BR" >/dev/null && bad "  branch pushed in a dry run" || ok "  no branch pushed"

  expect 0 "engine edit in a game opens a hub PR" upstream "$S1"
  has "  proposed" "result: proposed"
  if git -C "$REM/up-hub.git" rev-parse -q --verify "refs/heads/$BR" >/dev/null; then ok "  hub branch $BR pushed"; else bad "  hub branch missing"; fi
  files="$(git -C "$REM/up-hub.git" diff --name-only main "$BR" | tr '\n' ' ')"
  [ "$files" = "engine.lock engine/VERSION engine/pet_art.js " ] && ok "  only the engine file, VERSION and lock change" || bad "  hub branch changes: $files"
  NV="$(node "$TEMPLATE/tools/petsync.mjs" bump "$HV")"
  [ "$(git -C "$REM/up-hub.git" show "$BR:engine/VERSION" | tr -d '\r\n')" = "$NV" ] && ok "  engine/VERSION bumped $HV -> $NV" || bad "  VERSION not bumped"
  git -C "$REM/up-hub.git" log -1 --format=%B "$BR" | grep -q "^Pet-Sync-Id: up-up-game-${S1:0:7}" && ok "  hub commit carries Pet-Sync-Id" || bad "  trailer missing"
  git -C "$REM/up-hub.git" log -1 --format=%B "$BR" | grep -q "^Pet-Sync-Origin: fixture/up-game@$S1" && ok "  hub commit names the origin commit" || bad "  origin trailer missing"
  grep -q "^fixture/up-hub|main|$BR|pet-sync$" "$PRLOG" && ok "  PR opened against the hub default branch, labelled pet-sync" || bad "  PR call: $(cat "$PRLOG")"
  CHK="$UP/check"; git clone -q --branch "$BR" "$REM/up-hub.git" "$CHK"
  expect 0 "  the hub branch passes the drift check against main" $ENGINE check --dir "$CHK" --base origin/main
  grep -q "harmless engine change" "$CHK/engine/pet_art.js" && ok "  the edit is in the hub branch" || bad "  edit missing"

  expect 0 "same push again: nothing new" upstream "$S1"
  has "  already proposed" "result: already-proposed"

  # conflict: the hub changed the same lines differently since the release
  HC="$UP/hub-edit"; git clone -q "$REM/up-hub.git" "$HC"
  echo "// hub: different change" >> "$HC/engine/pet_art.js"
  echo "$NV" > "$HC/engine/VERSION"; $ENGINE lock --dir "$HC" >/dev/null
  commit "$HC" "hub engine $NV" && git -C "$HC" push -q origin HEAD
  echo "// one more setting" >> "$GW/game_config.js"
  S3="$(gpush "another push of the game")"; BR3="pet-sync/up/up-game-${S3:0:7}"
  expect 0 "a conflicting edit opens a conflict PR" upstream "$S3"
  has "  conflict reported" "result: conflict"
  tail -1 "$PRLOG" | grep -q "|pet-sync-conflict$" && ok "  labelled pet-sync-conflict (never auto-merged)" || bad "  label: $(tail -1 "$PRLOG")"
  CHK2="$UP/check2"; git clone -q --branch "$BR3" "$REM/up-hub.git" "$CHK2"
  grep -q '^<<<<<<<' "$CHK2/engine/pet_art.js" && ok "  conflict markers committed for a person" || bad "  no conflict markers"
  expect 1 "  the conflict branch fails the drift check (cannot merge)" $ENGINE check --dir "$CHK2"
  [ "$(tr -d '\r\n' < "$CHK2/engine/VERSION")" = "$(node "$TEMPLATE/tools/petsync.mjs" bump "$NV")" ] && ok "  version above the hub's newer engine" || bad "  version not above $NV"

  # the hub itself: an engine edit without a version bump gets a bump PR
  HS="$UP/hub-self"; git clone -q "$REM/up-hub.git" "$HS"
  echo "// edited in the hub, no bump" >> "$HS/engine/ragdoll.js"
  commit "$HS" "hub edit without bump" && git -C "$HS" push -q origin HEAD
  HSHA="$(git -C "$HS" rev-parse HEAD)"
  self() { PET_SYNC_REGISTRY="$UP/registry.json" PET_SYNC_MANIFEST="$UP/manifest.json" PRLOG="$PRLOG" \
      HUB_URL="$REM/up-hub.git" WORK="$UP/w-$RANDOM" PR_CMD="$UP/fake-pr.sh" "$TEMPLATE/tools/pet_sync_upstream.sh" fixture/up-hub "$1"; }
  expect 0 "hub edit without a version bump gets a bump + lock PR" self "$HSHA"
  has "  proposed" "result: proposed"
  CHK3="$UP/check3"; git clone -q --branch "pet-sync/up/up-hub-${HSHA:0:7}" "$REM/up-hub.git" "$CHK3"
  expect 0 "  that branch passes the drift check" $ENGINE check --dir "$CHK3" --base origin/main~1
  expect 0 "a properly released hub commit needs nothing" self "$(git -C "$HS" rev-parse HEAD~1)"
  has "  nothing to do" "result: nothing-to-do"

  echo "== pet sync downstream pin (flow A): a consumer template gets a PR pinning the new release"
  git -C "$HC" tag "engine-v$NV" HEAD~0 && git -C "$HC" push -q origin "engine-v$NV"
  TPW="$UP/tpl-work"; export_tree HEAD "$TPW"; rm -f "$TPW/engine.lock"; git -C "$TPW" init -q
  PSRC="$UP/pin-src"; git clone -q --branch "engine-v$HV" "$REM/up-hub.git" "$PSRC" 2>/dev/null
  $ENGINE pull --dir "$TPW" --from "$PSRC" --repo fixture/up-hub >/dev/null && commit "$TPW" "template pinned at $HV"
  git clone -q --bare "$TPW" "$REM/up-tpl.git"
  fixture_registry "$UP" fixture/up-hub "$REAL_MANIFEST" "fixture/up-game=$(pc up-game)" "fixture/up-tpl=$(node "$TEMPLATE/tools/petsync.mjs" pet-count --dir "$TPW")"
  pin() { PET_SYNC_REGISTRY="$UP/registry.json" PET_SYNC_MANIFEST="$UP/manifest.json" PRLOG="$PRLOG" \
      CANONICAL=fixture/up-hub CANONICAL_URL="$REM/up-hub.git" CONSUMER_URL="$REM/up-tpl.git" WORK="$UP/w-$RANDOM" \
      PR_CMD="${PR_CMD_OVERRIDE-$UP/fake-pr.sh}" SYNC_TOKEN="" "$TEMPLATE/tools/pet_sync_pin.sh" fixture/up-tpl "$1"; }
  PR_CMD_OVERRIDE="" expect 0 "pin without a token: dry run" pin "engine-v$NV"
  has "  dry run" "result: dry-run"
  expect 0 "pin PR for the new release" pin "engine-v$NV"
  has "  proposed" "result: proposed"
  tail -1 "$PRLOG" | grep -q "^fixture/up-tpl|main|pet-sync/down/engine-v$NV|pet-sync$" && ok "  PR labelled pet-sync on the template default branch" || bad "  PR call: $(tail -1 "$PRLOG")"
  CHK4="$UP/check4"; git clone -q --branch "pet-sync/down/engine-v$NV" "$REM/up-tpl.git" "$CHK4"
  [ "$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).source.ref)' "$CHK4/engine.lock")" = "engine-v$NV" ] && ok "  engine.lock pins engine-v$NV" || bad "  pin ref wrong"
  PSRC2="$UP/pin-src2"; git clone -q --branch "engine-v$NV" "$REM/up-hub.git" "$PSRC2" 2>/dev/null
  expect 0 "  the pinned template passes the release check" $ENGINE check --dir "$CHK4" --source "$PSRC2" --require-release
  git -C "$CHK4" log -1 --format=%B | grep -q "^Pet-Sync-Id: down-pin-engine-v$NV" && ok "  pin commit carries Pet-Sync-Id" || bad "  trailer missing"
  files="$(git -C "$CHK4" diff --name-only origin/main HEAD | grep -v -E '^(engine/|engine.lock$)' || true)"
  [ -z "$files" ] && ok "  only engine/ and engine.lock change" || bad "  other files: $files"
  expect 0 "an older release is never pinned" pin "engine-v$HV"
  has "  not older" "result: up-to-date"
fi

echo
echo "release tools: $pass passed, $failn failed"
[ "$KEEP" = "1" ] && echo "(fixtures kept in $TMP)"
[ "$failn" = 0 ]
