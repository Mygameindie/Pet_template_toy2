#!/usr/bin/env bash
# ===========================================================
# tools/pet_sync_automerge.sh — merge a pet-sync pull request whose checks
# passed (run by pet_sync_automerge.yml after the Engine check of the PR).
#
#   tools/pet_sync_automerge.sh <owner/repo> <pr-branch> <head-sha>
#
# Merges (squash, with the Pet-Sync trailers, pinned to <head-sha>) ONLY when:
#   - an open PR from <pr-branch> (pet-sync/...) of this same repo targets the
#     default branch, its head is <head-sha>, it has the label pet-sync and
#     not pet-sync-conflict / pet-sync-review / pet-sync-hold;
#   - sync is not paused for this repo;
#   - every changed file is a shared file (L1/L2) or engine.lock;
#   - every check run on <head-sha> is completed and passed;
#   - the PR's engine/VERSION is newer than the default branch's (a stale
#     upstream PR is refreshed instead: the default branch is merged into it,
#     the version re-bumped and re-locked, and the checks run again).
# Uses SYNC_TOKEN (gh + git; a merge made with it starts the release). With
# DRY_RUN=1 it only reports. Exit 0 = merged / not eligible / refreshed.
# ===========================================================
set -uo pipefail

REPO="${1:-}"; BR="${2:-}"; SHA="${3:-}"
[ -n "$REPO" ] && [ -n "$BR" ] && [ -n "$SHA" ] || { echo "usage: pet_sync_automerge.sh <owner/repo> <branch> <sha>" >&2; exit 2; }
TEMPLATE="$(cd "$(dirname "$0")/.." && pwd)"
PETSYNC="node $TEMPLATE/tools/petsync.mjs"
export GH_TOKEN="${SYNC_TOKEN:-${GH_TOKEN:-}}"
WORK="${WORK:-$(mktemp -d "${TMPDIR:-/tmp}/pet-sync-merge.XXXXXX")}"
say() { echo "[pet-sync merge $REPO $BR] $*"; [ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "- $*" >> "$GITHUB_STEP_SUMMARY"; return 0; }
skip() { say "not merged: $*"; exit 0; }
fail() { [ -n "${GITHUB_ACTIONS:-}" ] && echo "::error title=Pet sync merge::$*"; say "FAILED: $*"; exit 1; }

case "$BR" in pet-sync/*) ;; *) skip "branch $BR is not a pet-sync branch" ;; esac
$PETSYNC paused --repo "$REPO" | grep -q '^true' && skip "$($PETSYNC paused --repo "$REPO")"
DEFAULT="$(gh api "repos/$REPO" --jq .default_branch)" || fail "cannot read $REPO"
PR_JSON="$(gh pr list -R "$REPO" --head "$BR" --state open --json number,labels,headRefOid,baseRefName,isCrossRepository,title --jq '.[0] // empty')" || fail "cannot list PRs"
[ -n "$PR_JSON" ] || skip "no open PR from $BR"
pj() { node -e 'const o=JSON.parse(process.argv[1]);const k=process.argv[2];const v=k==="labels"?o.labels.map(l=>l.name).join(","):o[k];process.stdout.write(String(v))' "$PR_JSON" "$1"; }
NUM="$(pj number)"; LABELS=",$(pj labels),"; HEAD="$(pj headRefOid)"
say "PR #$NUM ($(pj title)), labels:${LABELS//,/ }"
[ "$(pj isCrossRepository)" = "false" ] || skip "PR #$NUM comes from a fork"
[ "$(pj baseRefName)" = "$DEFAULT" ] || skip "PR #$NUM targets $(pj baseRefName), not $DEFAULT"
[ "$HEAD" = "$SHA" ] || skip "PR #$NUM head is ${HEAD:0:7}, the passed check was for ${SHA:0:7} (a newer run decides)"
case "$LABELS" in *,pet-sync,*) ;; *) skip "PR #$NUM has no pet-sync label" ;; esac
for l in pet-sync-conflict pet-sync-review pet-sync-hold; do case "$LABELS" in *,$l,*) skip "PR #$NUM is labelled $l (a person merges it)" ;; esac; done

FILES="$(gh api "repos/$REPO/pulls/$NUM/files" --paginate --jq '.[].filename')" || fail "cannot list files"
out="$(printf '%s\n' "$FILES" | $PETSYNC guard --repo "$REPO" --template --stdin 2>&1)" || { echo "$out"; skip "PR #$NUM changes protected files: a person must review it"; }

CHECKS="$(gh api "repos/$REPO/commits/$SHA/check-runs?per_page=100" --jq '.check_runs[] | "\(.name)\t\(.status)\t\(.conclusion)"')" || fail "cannot read checks"
[ -n "$CHECKS" ] || skip "no check runs on ${SHA:0:7} yet"
bad="$(printf '%s\n' "$CHECKS" | awk -F'\t' '$2!="completed" || ($3!="success" && $3!="skipped" && $3!="neutral")')"
[ -z "$bad" ] || skip "checks not all green on ${SHA:0:7}: $(echo "$bad" | cut -f1,3 | tr '\t\n' ': ')"

ver_at() { gh api "repos/$REPO/contents/engine/VERSION?ref=$1" --jq .content 2>/dev/null | base64 -d 2>/dev/null | tr -d ' \r\n'; }
lockver_at() { gh api "repos/$REPO/contents/engine.lock?ref=$1" --jq .content 2>/dev/null | base64 -d 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).version)}catch{}})'; }
PRV="$(lockver_at "$SHA")"; BASEV="$(lockver_at "$DEFAULT")"
[ -n "$PRV" ] || PRV="$(ver_at "$SHA")"; [ -n "$BASEV" ] || BASEV="$(ver_at "$DEFAULT")"
if [ -n "$PRV" ] && [ -n "$BASEV" ] && [ "$($PETSYNC cmp "$PRV" "$BASEV")" != "1" ]; then
  case "$BR" in
    pet-sync/up/*)
      [ "${DRY_RUN:-0}" = "1" ] && skip "stale (engine $PRV, default branch has $BASEV): would refresh"
      say "stale: PR has engine $PRV, $DEFAULT has $BASEV — refreshing"
      b64="$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\n')"
      ga() { GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.https://github.com/.extraheader" GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $b64" GIT_TERMINAL_PROMPT=0 git "$@"; }
      D="$WORK/refresh"; rm -rf "$D"
      ga clone -q --branch "$BR" "https://github.com/$REPO.git" "$D" || fail "clone failed"
      git -C "$D" -c user.name=engine-sync-bot -c user.email=engine-sync-bot@users.noreply.github.com merge -q --no-edit "origin/$DEFAULT" >/dev/null 2>&1 || {
        git -C "$D" merge --abort 2>/dev/null
        gh pr edit "$NUM" -R "$REPO" --add-label pet-sync-conflict >/dev/null 2>&1
        gh pr comment "$NUM" -R "$REPO" --body "Pet sync: this change conflicts with the newer engine on \`$DEFAULT\` ($BASEV). Labelled pet-sync-conflict: please resolve by hand." >/dev/null
        skip "stale and conflicting: labelled pet-sync-conflict" ; }
      NV="$($PETSYNC bump "$BASEV")"; echo "$NV" > "$D/engine/VERSION"
      node "$D/tools/engine.mjs" lock --dir "$D" >/dev/null || fail "engine:lock failed while refreshing"
      git -C "$D" add -A -- engine engine.lock
      TR="$(gh api "repos/$REPO/commits/$SHA" --jq .commit.message | grep -E '^Pet-Sync-(Id|Origin):')"
      git -C "$D" -c user.name=engine-sync-bot -c user.email=engine-sync-bot@users.noreply.github.com commit -q -m "Pet sync: refresh onto engine $BASEV, now $NV" -m "$TR" || fail "commit failed"
      ga -C "$D" push -q origin "HEAD:refs/heads/$BR" || fail "push failed"
      skip "refreshed onto $BASEV as $NV; merged after its checks pass" ;;
    *)
      gh pr comment "$NUM" -R "$REPO" --body "Pet sync: \`$DEFAULT\` already has engine $BASEV (this PR: $PRV). Not merged; close it if a newer pin PR exists." >/dev/null 2>&1
      skip "stale: $DEFAULT already has engine $BASEV (PR: $PRV)" ;;
  esac
fi

TRAILERS="$(gh api "repos/$REPO/commits/$SHA" --jq .commit.message | grep -E '^Pet-Sync-(Id|Origin):')"
[ -n "$TRAILERS" ] || TRAILERS="$($PETSYNC trailers --id "merge-${BR//\//-}" --origin "$REPO@$SHA")"
[ "${DRY_RUN:-0}" = "1" ] && skip "dry run: would squash-merge PR #$NUM (engine $BASEV -> $PRV)"
gh api -X PUT "repos/$REPO/pulls/$NUM/merge" -f merge_method=squash -f sha="$SHA" \
  -f commit_title="$(pj title) (#$NUM)" -f commit_message="$TRAILERS" >/dev/null || fail "merge of PR #$NUM refused"
say "merged PR #$NUM (engine ${BASEV:-?} -> ${PRV:-?})"
