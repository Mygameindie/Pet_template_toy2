#!/usr/bin/env bash
# ===========================================================
# tools/pet_sync_register.sh — flow G: connect a new pet repo (opens PRs only).
#
#   tools/pet_sync_register.sh <owner/repo> <group>
#
# Checks the repo: public clone works, engine/ + engine/VERSION (a released
# engine-v<version>), game_config.js, index.html, and its pet count equals the
# group's petCount. Then opens PRs labelled pet-sync-review (a person merges
# them; merge all of them together):
#   1. Pet_template_toy: the repo added to pet-sync/registry.json (and to
#      sync_targets.txt when the group master is Pet_template_toy);
#   2. the group master, when it is another template: its sync_targets.txt;
#   3. the new repo: .github/workflows/pet_sync_upstream.yml.
# The ENGINE_SYNC_TOKEN must also be given access to the new repo and the
# secret added there (by a person; the workflow cannot do it).
# DRY_RUN=1 (or no SYNC_TOKEN): checks + reports the changes, pushes nothing.
# ===========================================================
set -uo pipefail

REPO="${1:-}"; GROUP="${2:-}"
[ -n "$REPO" ] && [ -n "$GROUP" ] || { echo "usage: pet_sync_register.sh <owner/repo> <group>" >&2; exit 2; }
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "not a repo name: $REPO" >&2; exit 2; }
TEMPLATE="$(cd "$(dirname "$0")/.." && pwd)"
PETSYNC="node $TEMPLATE/tools/petsync.mjs"
REG="${PET_SYNC_REGISTRY:-$TEMPLATE/pet-sync/registry.json}"
WORK="${WORK:-$(mktemp -d "${TMPDIR:-/tmp}/pet-sync-register.XXXXXX")}"
REPO_URL="${REPO_URL:-https://github.com/$REPO.git}"
G="$WORK/game"
say() { echo "[register $REPO] $*"; [ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "- $*" >> "$GITHUB_STEP_SUMMARY"; return 0; }
fail() { [ -n "${GITHUB_ACTIONS:-}" ] && echo "::error title=Register pet repo::$*"; say "FAILED: $*"; exit 1; }
git_auth() {
  if [ -n "${SYNC_TOKEN:-}" ]; then
    local b64; b64="$(printf 'x-access-token:%s' "$SYNC_TOKEN" | base64 | tr -d '\n')"
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.https://github.com/.extraheader" \
      GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $b64" GIT_TERMINAL_PROMPT=0 git "$@"
  else GIT_TERMINAL_PROMPT=0 git "$@"; fi
}
DRY=0; { [ "${DRY_RUN:-0}" = "1" ] || [ -z "${SYNC_TOKEN:-}" ]; } && DRY=1

# --- checks ---------------------------------------------------------------------------
node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const [repo, group] = process.argv.slice(2);
  if (!r.groups[group]) { console.error(`unknown group ${group} (groups: ${Object.keys(r.groups).join(", ")})`); process.exit(1); }
  if (r.repos.some(x => x.name.toLowerCase() === repo.toLowerCase())) { console.error(`${repo} is already registered`); process.exit(1); }
' "$REG" "$REPO" "$GROUP" || fail "invalid request"
MASTER="$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(r.groups[process.argv[2]].master)' "$REG" "$GROUP")"
WANT="$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.groups[process.argv[2]].petCount))' "$REG" "$GROUP")"
BRANCH="$(git_auth ls-remote --symref "$REPO_URL" HEAD 2>/dev/null | sed -n 's#^ref: refs/heads/\(.*\)\tHEAD$#\1#p')"
[ -n "$BRANCH" ] || fail "cannot read $REPO (missing, private without token access, or empty)"
git_auth clone -q --depth 1 --branch "$BRANCH" "$REPO_URL" "$G" || fail "cannot clone $REPO"
for f in engine engine/VERSION game_config.js index.html; do [ -e "$G/$f" ] || fail "layout: $f is missing (not the current engine layout)"; done
VER="$(tr -d ' \r\n' < "$G/engine/VERSION")"
TAGLOCK="$(git -C "$TEMPLATE" show "refs/tags/engine-v$VER:engine.lock" 2>/dev/null)" || fail "engine $VER has no release tag engine-v$VER: not a released engine"
HASH="$(node "$TEMPLATE/tools/engine.mjs" hash --dir "$G")"
[ "$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).hash)' "$TAGLOCK")" = "$HASH" ] || say "warning: engine/ differs from release $VER (local edits); the first release will replace them"
N="$($PETSYNC pet-count --dir "$G")" || fail "game_config.js cannot be read"
[ "$N" = "$WANT" ] || fail "pet count $N, group $GROUP needs $WANT"
say "ok: branch $BRANCH, engine $VER, $N pet(s), group $GROUP (master $MASTER)"

# --- the changes ------------------------------------------------------------------------
NEWREG="$WORK/registry.json"
node -e '
  const fs = require("fs"); const [src, out, repo, group, branch, n] = process.argv.slice(1);
  const r = JSON.parse(fs.readFileSync(src, "utf8")); const m = r.groups[group].master;
  const like = r.repos.find(x => x.group === group) || r.repos[0];
  r.repos.push({ name: repo, url: "https://github.com/" + repo, role: "game", group, master: m, petCount: Number(n),
    defaultBranch: branch, sharedPaths: like.sharedPaths, protectedPaths: ["L3"], uniqueFeatures: "(describe this game)", paused: false });
  fs.writeFileSync(out, JSON.stringify(r, null, 2) + "\n");
' "$REG" "$NEWREG" "$REPO" "$GROUP" "$BRANCH" "$N"
PET_SYNC_REGISTRY="$NEWREG" $PETSYNC validate || fail "the new registry would be invalid"
say "registry entry: $(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify(r.repos[r.repos.length-1]))' "$NEWREG")"
if [ "$DRY" = 1 ]; then say "dry run: would open PRs in Mygameindie/Pet_template_toy (registry$([ "${MASTER,,}" = "mygameindie/pet_template_toy" ] && echo " + sync_targets.txt")), $([ "${MASTER,,}" != "mygameindie/pet_template_toy" ] && echo "$MASTER (sync_targets.txt), ")$REPO (upstream workflow)"; exit 0; fi

NAME="${REPO#*/}"; BR="pet-sync/register-$NAME"
base_of() { git_auth ls-remote --symref "https://github.com/$1.git" HEAD 2>/dev/null | sed -n 's#^ref: refs/heads/\(.*\)\tHEAD$#\1#p'; }
clone_at() { # repo dir base
  git_auth clone -q --depth 1 --branch "$3" "https://github.com/$1.git" "$2" && git -C "$2" checkout -q -b "$BR"
}
pr_in() { # repo dir base title body
  git -C "$2" -c user.name=engine-sync-bot -c user.email=engine-sync-bot@users.noreply.github.com commit -q -m "$4" || return 1
  git_auth -C "$2" push -q origin "HEAD:refs/heads/$BR" || return 1
  GH_TOKEN="$SYNC_TOKEN" gh pr create -R "$1" --base "$3" --head "$BR" --title "$4" --body "$5" --label pet-sync-review \
    || GH_TOKEN="$SYNC_TOKEN" gh pr create -R "$1" --base "$3" --head "$BR" --title "$4" --body "$5"
}
BODY="Register $REPO in pet sync (group $GROUP, $N pet(s), engine $VER). Merge the registration PRs together. Also give ENGINE_SYNC_TOKEN access to $REPO and add the secret there."
H="$WORK/hub"; HB="$(base_of Mygameindie/Pet_template_toy)"
clone_at Mygameindie/Pet_template_toy "$H" "$HB" || fail "cannot clone Pet_template_toy"
cp "$NEWREG" "$H/pet-sync/registry.json"
[ "${MASTER,,}" = "mygameindie/pet_template_toy" ] && echo "${REPO,,}" >> "$H/sync_targets.txt"
git -C "$H" add -A && pr_in Mygameindie/Pet_template_toy "$H" "$HB" "Pet sync: register $REPO" "$BODY" || fail "registry PR failed"
if [ "${MASTER,,}" != "mygameindie/pet_template_toy" ]; then
  M="$WORK/master"; MB="$(base_of "$MASTER")"
  clone_at "$MASTER" "$M" "$MB" || fail "cannot clone $MASTER"
  echo "${REPO,,}" >> "$M/sync_targets.txt"
  git -C "$M" add -A && pr_in "$MASTER" "$M" "$MB" "Pet sync: release the engine to $REPO" "$BODY" || fail "sync_targets PR in $MASTER failed"
fi
GW="$WORK/newrepo"; GB="$BRANCH"
clone_at "$REPO" "$GW" "$GB" || fail "cannot clone $REPO for the workflow PR"
mkdir -p "$GW/.github/workflows" && cp "$TEMPLATE/.github/workflows/pet_sync_upstream.yml" "$GW/.github/workflows/"
git -C "$GW" add -A && pr_in "$REPO" "$GW" "$GB" "Pet sync: send shared-engine edits upstream" "$BODY" || fail "workflow PR in $REPO failed (the token needs Workflows: write on it)"
say "PRs opened"
