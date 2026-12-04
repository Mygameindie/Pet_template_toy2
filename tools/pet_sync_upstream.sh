#!/usr/bin/env bash
# ===========================================================
# tools/pet_sync_upstream.sh — flow B: send a shared-engine edit made in ANY
# connected repo back to its hub as a pull request (docs/PET_SYNC.md).
#
#   tools/pet_sync_upstream.sh <origin owner/repo> <origin sha>
#
# L1 (engine/**, sync_engine.sh; hub = canonical Pet_template_toy):
#   base = the engine release the origin carries (engine.lock pin of a
#   template, else tag engine-v<engine/VERSION> of a game). The L1 diff
#   base..origin (engine/VERSION excluded) is applied with `git apply --3way`
#   on a new hub branch pet-sync/up/<repo>-<sha7>, engine/VERSION gets the
#   next patch number, engine.lock is re-locked, and a PR labelled pet-sync
#   is opened (auto-merged by pet_sync_automerge.yml when its checks pass).
#   A 3-way conflict is committed WITH conflict markers, labelled
#   pet-sync-conflict and never auto-merged (its checks fail on purpose).
#   Origin = the hub itself: when engine/ was changed without a version bump
#   or lock, a PR adds the bump + lock; otherwise nothing to do.
# L2 (LAYER=L2; group files; hub = group master): the origin's copy of the
#   group's L2 files is proposed as a PR labelled pet-sync-review (no
#   auto-merge: there is no release base for a 3-way merge).
#
# Environment (all optional):
#   LAYER=L1|L2        ORIGIN_URL (default https://github.com/<origin>.git)
#   ORIGIN_BEFORE      sha before the push (fallback for the engine base)
#   HUB_URL            clone URL of the hub (default https://github.com/<hub>.git)
#   SYNC_TOKEN         token for the hub push + PR (git header only, never in a
#                      URL or config). Without it, or with DRY_RUN=1, nothing
#                      is pushed: the run reports what it would propose.
#   PR_CMD             command that opens the PR (tests); called as
#                      PR_CMD <hub> <base> <branch> <title> <body-file> <label>
#   WORK               work folder (default: a new temp folder)
#   RESULT_FILE        JSON result (default $WORK/upstream-result.json)
# Exit 0 = ok (proposed, nothing to do, skipped, dry run), 1 = failed.
# ===========================================================
set -uo pipefail

ORIGIN="${1:-}"; ORIGIN_SHA="${2:-}"
[ -n "$ORIGIN" ] && [ -n "$ORIGIN_SHA" ] || { echo "usage: pet_sync_upstream.sh <owner/repo> <sha>" >&2; exit 2; }
TEMPLATE="$(cd "$(dirname "$0")/.." && pwd)"
PETSYNC="node $TEMPLATE/tools/petsync.mjs"
LAYER="${LAYER:-L1}"
ORIGIN_URL="${ORIGIN_URL:-https://github.com/$ORIGIN.git}"
WORK="${WORK:-$(mktemp -d "${TMPDIR:-/tmp}/pet-sync-up.XXXXXX")}"
mkdir -p "$WORK"; WORK="$(cd "$WORK" && pwd)"
RESULT_FILE="${RESULT_FILE:-$WORK/upstream-result.json}"
HUBDIR="$WORK/hub"
SHA7="${ORIGIN_SHA:0:7}"
NAME="${ORIGIN#*/}"

log() { echo "[pet-sync up $ORIGIN@$SHA7 $LAYER] $*"; }
ann() { if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::$1 title=Pet sync upstream::$2"; else echo "$1: $2"; fi; }
result() { # status detail [pr] [branch] [version]
  node -e '
    const fs = require("fs");
    const [f, origin, sha, layer, status, detail, pr, branch, version, summary] = process.argv.slice(1);
    const r = { origin, sha, layer, status, detail, pr, branch, version, time: new Date().toISOString() };
    fs.writeFileSync(f, JSON.stringify(r, null, 2));
    if (summary) fs.appendFileSync(summary, `### Pet sync upstream (${layer}): ${origin}@${sha.slice(0, 7)}\n\n| Result | Details | Hub branch | New engine | PR |\n|---|---|---|---|---|\n| ${status} | ${detail} | ${branch || "—"} | ${version || "—"} | ${pr || "—"} |\n\n`);
  ' "$RESULT_FILE" "$ORIGIN" "$ORIGIN_SHA" "$LAYER" "$1" "${2:-}" "${3:-}" "${4:-}" "${5:-}" "${GITHUB_STEP_SUMMARY:-}"
  log "result: $1${2:+ — $2}"
}
fail() { ann error "$1"; result failed "$1"; exit 1; }
done_ok() { result "$1" "${2:-}" "${3:-}" "${4:-}" "${5:-}"; exit 0; }

git_auth() { # token only as a per-command header
  if [ -n "${SYNC_TOKEN:-}" ]; then
    local b64; b64="$(printf 'x-access-token:%s' "$SYNC_TOKEN" | base64 | tr -d '\n')"
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.https://github.com/.extraheader" \
      GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $b64" GIT_TERMINAL_PROMPT=0 git "$@"
  else GIT_TERMINAL_PROMPT=0 git "$@"; fi
}
hg() { git -C "$HUBDIR" "$@"; }
open_pr() { # hub base branch title body label
  if [ -n "${PR_CMD:-}" ]; then $PR_CMD "$@"; return; fi
  local url
  url="$(GH_TOKEN="$SYNC_TOKEN" gh pr create -R "$1" --base "$2" --head "$3" --title "$4" --body-file "$5" --label "$6" 2>"$WORK/pr.err")" \
    || url="$(GH_TOKEN="$SYNC_TOKEN" gh pr create -R "$1" --base "$2" --head "$3" --title "$4" --body-file "$5" 2>>"$WORK/pr.err")" \
    || { cat "$WORK/pr.err" >&2; return 1; }
  echo "$url"
}

# --- registry ------------------------------------------------------------------
INFO="$($PETSYNC repo-info --repo "$ORIGIN" 2>&1)" || fail "$INFO"
jget() { node -e 'const o=JSON.parse(process.argv[1]);const v=o[process.argv[2]];process.stdout.write(Array.isArray(v)?v.join("\n"):String(v??""))' "$INFO" "$1"; }
ORIGIN="$(jget name)"; NAME="${ORIGIN#*/}"   # registry spelling
if [ "$LAYER" = "L2" ]; then HUB="$(jget l2Hub)"; else HUB="$(jget l1Hub)"; fi
HUB_URL="${HUB_URL:-https://github.com/$HUB.git}"
mapfile -t SPECS < <($PETSYNC upstream-paths --repo "$ORIGIN" --layer "$LAYER")
[ "${#SPECS[@]}" -gt 0 ] || done_ok "nothing-to-do" "no $LAYER paths for group $(jget group)"
if [ "$LAYER" = "L2" ] && [ "${HUB,,}" = "${ORIGIN,,}" ]; then done_ok "nothing-to-do" "origin is the L2 hub; the downstream release carries its L2 files"; fi

# --- hub + origin commits in one repository ----------------------------------------
HUB_BRANCH="$(git_auth ls-remote --symref "$HUB_URL" HEAD 2>/dev/null | sed -n 's#^ref: refs/heads/\(.*\)\tHEAD$#\1#p')"
[ -n "$HUB_BRANCH" ] || fail "cannot read the default branch of $HUB"
rm -rf "$HUBDIR"
git_auth clone --quiet --branch "$HUB_BRANCH" "$HUB_URL" "$HUBDIR" 2>"$WORK/clone.err" || { cat "$WORK/clone.err"; fail "cannot clone $HUB"; }
hg config user.name "${GIT_AUTHOR_NAME:-engine-sync-bot}"
hg config user.email "${GIT_AUTHOR_EMAIL:-engine-sync-bot@users.noreply.github.com}"
if [ "${HUB,,}" != "${ORIGIN,,}" ]; then
  for s in "$ORIGIN_SHA" ${ORIGIN_BEFORE:+"$ORIGIN_BEFORE"}; do
    [[ "$s" =~ ^0+$ ]] && continue
    git_auth -C "$HUBDIR" fetch --quiet --depth 1 "$ORIGIN_URL" "$s" 2>"$WORK/fetch.err" || [ "$s" != "$ORIGIN_SHA" ] || { cat "$WORK/fetch.err"; fail "cannot fetch $ORIGIN@$ORIGIN_SHA"; }
  done
fi
hg cat-file -e "$ORIGIN_SHA^{commit}" 2>/dev/null || fail "commit $ORIGIN_SHA not found in $ORIGIN"
SUFFIX=""; [ "$LAYER" = "L2" ] && SUFFIX="-l2"
BR="pet-sync/up/${NAME}-${SHA7}${SUFFIX}"
SYNC_ID="up-${NAME}-${SHA7}${SUFFIX}"
if git_auth ls-remote --exit-code --heads "$HUB_URL" "$BR" >/dev/null 2>&1; then
  done_ok "already-proposed" "branch $BR already exists in $HUB" "" "$BR"
fi
hg checkout -q -b "$BR" "origin/$HUB_BRANCH"
PATCH="$WORK/upstream.patch"
CONFLICT=0; NEWVER=""

if [ "$LAYER" = "L2" ]; then
  # ---------------------------------------------------------------- L2
  if hg diff --quiet "origin/$HUB_BRANCH" "$ORIGIN_SHA" -- "${SPECS[@]}"; then done_ok "nothing-to-do" "L2 files equal the hub"; fi
  hg diff --full-index --binary "origin/$HUB_BRANCH" "$ORIGIN_SHA" -- "${SPECS[@]}" > "$PATCH"
  hg apply --index "$PATCH" || fail "could not apply the L2 change"
  LABEL="pet-sync-review"
elif [ "${HUB,,}" = "${ORIGIN,,}" ]; then
  # ---------------------------------------------------------------- self (canonical)
  hg worktree add -q --detach "$WORK/at-origin" "$ORIGIN_SHA" || fail "cannot check out $ORIGIN_SHA"
  if node "$WORK/at-origin/tools/engine.mjs" check --dir "$WORK/at-origin" >"$WORK/check.log" 2>&1; then
    done_ok "nothing-to-do" "the canonical engine is versioned and locked at this commit"
  fi
  if node "$HUBDIR/tools/engine.mjs" check --dir "$HUBDIR" >"$WORK/check.log" 2>&1; then
    done_ok "nothing-to-do" "already versioned and locked on the default branch"
  fi
  LOCKVER="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version)' "$HUBDIR/engine.lock")"
  CUR="$(tr -d ' \r\n' < "$HUBDIR/engine/VERSION")"
  NEWVER="$CUR"
  [ "$CUR" = "$LOCKVER" ] && NEWVER="$($PETSYNC bump "$LOCKVER")"
  echo "$NEWVER" > "$HUBDIR/engine/VERSION"
  node "$HUBDIR/tools/engine.mjs" lock --dir "$HUBDIR" >"$WORK/lock.log" 2>&1 || { cat "$WORK/lock.log"; fail "engine:lock failed"; }
  hg add -A -- engine engine.lock
  LABEL="pet-sync"
else
  # ---------------------------------------------------------------- L1
  BASE=""
  if LOCK="$(hg show "$ORIGIN_SHA:engine.lock" 2>/dev/null)"; then
    BASE="$(node -e 'const l=JSON.parse(process.argv[1]);process.stdout.write((l.source&&l.source.commit)||"")' "$LOCK")"
  fi
  if [ -z "$BASE" ]; then
    for s in "$ORIGIN_SHA" ${ORIGIN_BEFORE:+"$ORIGIN_BEFORE"}; do
      v="$(hg show "$s:engine/VERSION" 2>/dev/null | tr -d ' \r\n')"
      if [ -n "$v" ] && hg rev-parse -q --verify "refs/tags/engine-v$v^{commit}" >/dev/null; then BASE="$(hg rev-parse "refs/tags/engine-v$v^{commit}")"; break; fi
    done
  fi
  [ -n "$BASE" ] || fail "cannot find the engine release $ORIGIN is based on (no engine.lock pin and no engine-v<engine/VERSION> tag)"
  hg cat-file -e "$BASE^{commit}" 2>/dev/null || fail "base commit $BASE is not in $HUB"
  if hg diff --quiet "$BASE" "$ORIGIN_SHA" -- "${SPECS[@]}"; then
    done_ok "nothing-to-do" "no shared-engine change against its release $(hg describe --tags --exact-match "$BASE" 2>/dev/null || echo "${BASE:0:7}")"
  fi
  hg diff --full-index --binary "$BASE" "$ORIGIN_SHA" -- "${SPECS[@]}" > "$PATCH"
  if ! hg apply --3way --index "$PATCH" >"$WORK/apply.log" 2>&1; then
    if [ -n "$(hg diff --name-only --diff-filter=U)" ]; then CONFLICT=1
    else cat "$WORK/apply.log"; fail "the change does not apply to $HUB (see log)"; fi
  fi
  if [ "$CONFLICT" = 0 ] && hg diff --cached --quiet; then
    done_ok "nothing-to-do" "the hub already has this change"
  fi
  CUR="$(tr -d ' \r\n' < "$HUBDIR/engine/VERSION")"
  NEWVER="$($PETSYNC bump "$CUR")"
  OV="$(hg show "$ORIGIN_SHA:engine/VERSION" 2>/dev/null | tr -d ' \r\n')"
  if [ -n "$OV" ] && [ "$($PETSYNC cmp "$OV" "$NEWVER" 2>/dev/null)" = "1" ]; then NEWVER="$OV"; fi
  echo "$NEWVER" > "$HUBDIR/engine/VERSION"
  if [ "$CONFLICT" = 0 ]; then
    node "$HUBDIR/tools/engine.mjs" lock --dir "$HUBDIR" >"$WORK/lock.log" 2>&1 || { cat "$WORK/lock.log"; fail "engine:lock failed"; }
    LABEL="pet-sync"
  else
    ann warning "3-way conflict in: $(hg diff --name-only --diff-filter=U | tr '\n' ' ')— PR opened with conflict markers for a person to resolve"
    LABEL="pet-sync-conflict"
  fi
  hg add -A -- engine engine.lock sync_engine.sh 2>/dev/null
fi

# --- the hub branch may only touch shared files -----------------------------------------
CHANGED="$(hg -c core.quotePath=false diff --cached --name-only "origin/$HUB_BRANCH")"
if ! out="$(printf '%s\n' "$CHANGED" | $PETSYNC guard --repo "$HUB" --template --stdin 2>&1)"; then echo "$out"; fail "refusing: the change touches protected files"; fi

MSG="Pet sync: shared engine change from ${ORIGIN}@${SHA7}${NEWVER:+ (engine $NEWVER)}"
[ "$CONFLICT" = 1 ] && MSG="$MSG — CONFLICT, needs a person"
hg commit -q -m "$MSG" -m "Files: $(echo "$CHANGED" | tr '\n' ' ')" -m "$($PETSYNC trailers --id "$SYNC_ID" --origin "$ORIGIN@$ORIGIN_SHA")" || fail "commit failed"
STAT="$(hg diff --stat "origin/$HUB_BRANCH" HEAD | tail -1)"

if [ "${DRY_RUN:-0}" = "1" ] || [ -z "${SYNC_TOKEN:-}${PR_CMD:-}" ]; then
  why="dry run"; [ -z "${SYNC_TOKEN:-}${PR_CMD:-}" ] && why="no ENGINE_SYNC_TOKEN"
  hg diff --stat "origin/$HUB_BRANCH" HEAD
  done_ok "dry-run" "$why: would open a $LABEL PR in $HUB ($STAT)" "" "$BR" "$NEWVER"
fi

git_auth -C "$HUBDIR" push --quiet origin "HEAD:refs/heads/$BR" 2>"$WORK/push.err" || { cat "$WORK/push.err"; fail "push of $BR to $HUB failed (token access?)"; }
BODY="$WORK/pr-body.md"
{
  echo "Automatic pet sync (upstream, $LAYER)."
  echo ""
  echo "- Origin: https://github.com/${ORIGIN}/commit/${ORIGIN_SHA} (\`${ORIGIN}@${ORIGIN_SHA}\`)"
  [ -n "$NEWVER" ] && echo "- New engine version: **$NEWVER**"
  echo "- Files: $(echo "$CHANGED" | tr '\n' ' ')"
  echo ""
  case "$LABEL" in
    pet-sync) echo "Merged automatically when the Engine check passes; the release then brings it to every connected repo (the origin only gets the version bump)." ;;
    pet-sync-conflict) echo "**Conflict:** the change did not merge cleanly with the newer engine here. The conflict markers are committed so the checks fail. Resolve them on this branch (and run \`npm run engine:lock\`), then merge by hand." ;;
    *) echo "Group (L2) files: review and merge by hand." ;;
  esac
} > "$BODY" 2>/dev/null || true
PR_URL="$(open_pr "$HUB" "$HUB_BRANCH" "$BR" "$MSG" "$BODY" "$LABEL")" || fail "the branch $BR was pushed but the PR could not be opened"
[ "$CONFLICT" = 1 ] && ann warning "conflict PR: $PR_URL"
done_ok "$([ "$CONFLICT" = 1 ] && echo conflict || echo proposed)" "$LABEL PR in $HUB ($STAT)" "$PR_URL" "$BR" "$NEWVER"
