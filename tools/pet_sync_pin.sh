#!/usr/bin/env bash
# ===========================================================
# tools/pet_sync_pin.sh — flow A: after the canonical template released
# engine-v<version>, open a PR in a consumer template (Pet_template_toy2)
# that pins the new release (npm run engine:pull from the tag).
#
#   tools/pet_sync_pin.sh <consumer owner/repo> <tag>
#
# Branch pet-sync/down/<tag>, label pet-sync: pet_sync_automerge.yml merges it
# when the consumer's Engine check passes; that push releases the engine to
# the consumer's games. Never moves a consumer to an OLDER engine.
# Environment: SYNC_TOKEN (push + PR; without it, or DRY_RUN=1: report only),
#   CANONICAL (default Mygameindie/Pet_template_toy), CANONICAL_URL,
#   CONSUMER_URL, PR_CMD (tests), WORK, RESULT_FILE.
# ===========================================================
set -uo pipefail

CONSUMER="${1:-}"; TAG="${2:-}"
[ -n "$CONSUMER" ] && [ -n "$TAG" ] || { echo "usage: pet_sync_pin.sh <owner/repo> <engine-vX.Y.Z>" >&2; exit 2; }
TEMPLATE="$(cd "$(dirname "$0")/.." && pwd)"
PETSYNC="node $TEMPLATE/tools/petsync.mjs"
CANONICAL="${CANONICAL:-Mygameindie/Pet_template_toy}"
CANONICAL_URL="${CANONICAL_URL:-https://github.com/$CANONICAL.git}"
CONSUMER_URL="${CONSUMER_URL:-https://github.com/$CONSUMER.git}"
WORK="${WORK:-$(mktemp -d "${TMPDIR:-/tmp}/pet-sync-pin.XXXXXX")}"
mkdir -p "$WORK"; WORK="$(cd "$WORK" && pwd)"
RESULT_FILE="${RESULT_FILE:-$WORK/pin-result.json}"
VER="${TAG#engine-v}"
BR="pet-sync/down/$TAG"
C="$WORK/consumer"; SRC="$WORK/source"

log() { echo "[pet-sync pin $CONSUMER <- $TAG] $*"; }
result() {
  node -e '
    const fs=require("fs"); const [f, consumer, tag, status, detail, pr, summary] = process.argv.slice(1);
    fs.writeFileSync(f, JSON.stringify({ consumer, tag, status, detail, pr, time: new Date().toISOString() }, null, 2));
    if (summary) fs.appendFileSync(summary, `### Pin ${tag} in ${consumer}: ${status}\n\n${detail}${pr ? " — " + pr : ""}\n\n`);
  ' "$RESULT_FILE" "$CONSUMER" "$TAG" "$1" "${2:-}" "${3:-}" "${GITHUB_STEP_SUMMARY:-}"
  log "result: $1${2:+ — $2}"
}
fail() { [ -n "${GITHUB_ACTIONS:-}" ] && echo "::error title=Pet sync pin::$1"; result failed "$1"; exit 1; }
done_ok() { result "$1" "${2:-}" "${3:-}"; exit 0; }
git_auth() {
  if [ -n "${SYNC_TOKEN:-}" ]; then
    local b64; b64="$(printf 'x-access-token:%s' "$SYNC_TOKEN" | base64 | tr -d '\n')"
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.https://github.com/.extraheader" \
      GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $b64" GIT_TERMINAL_PROMPT=0 git "$@"
  else GIT_TERMINAL_PROMPT=0 git "$@"; fi
}
open_pr() {
  if [ -n "${PR_CMD:-}" ]; then $PR_CMD "$@"; return; fi
  GH_TOKEN="$SYNC_TOKEN" gh pr create -R "$1" --base "$2" --head "$3" --title "$4" --body-file "$5" --label "$6" 2>"$WORK/pr.err" \
    || GH_TOKEN="$SYNC_TOKEN" gh pr create -R "$1" --base "$2" --head "$3" --title "$4" --body-file "$5" 2>>"$WORK/pr.err" \
    || { cat "$WORK/pr.err" >&2; return 1; }
}

$PETSYNC paused --repo "$CONSUMER" 2>/dev/null | grep -q '^true' && done_ok "paused" "$($PETSYNC paused --repo "$CONSUMER")"
BASE="$(git_auth ls-remote --symref "$CONSUMER_URL" HEAD 2>/dev/null | sed -n 's#^ref: refs/heads/\(.*\)\tHEAD$#\1#p')"
[ -n "$BASE" ] || fail "cannot read the default branch of $CONSUMER"
if git_auth ls-remote --exit-code --heads "$CONSUMER_URL" "$BR" >/dev/null 2>&1; then done_ok "already-proposed" "branch $BR exists"; fi
rm -rf "$C" "$SRC"
git_auth clone --quiet --branch "$BASE" "$CONSUMER_URL" "$C" 2>"$WORK/clone.err" || { cat "$WORK/clone.err"; fail "cannot clone $CONSUMER"; }
OLD="$(node -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version||"")}catch{}' "$C/engine.lock")"
if [ -n "$OLD" ] && [ "$($PETSYNC cmp "$OLD" "$VER")" != "-1" ]; then done_ok "up-to-date" "$CONSUMER already pins $OLD (not older than $VER)"; fi
git clone --quiet --branch "$TAG" "$CANONICAL_URL" "$SRC" 2>"$WORK/src.err" || { cat "$WORK/src.err"; fail "cannot clone $CANONICAL at $TAG"; }
git -C "$C" checkout -q -b "$BR"
node "$C/tools/engine.mjs" pull --dir "$C" --from "$SRC" --repo "$CANONICAL" --ref "$TAG" > "$WORK/pull.log" 2>&1 || { cat "$WORK/pull.log"; fail "engine:pull failed"; }
git -C "$C" add -A -- engine engine.lock
CHANGED="$(git -C "$C" -c core.quotePath=false diff --cached --name-only)"
[ -n "$CHANGED" ] || done_ok "up-to-date" "nothing changes"
if ! out="$(printf '%s\n' "$CHANGED" | $PETSYNC guard --repo "$CONSUMER" --template --stdin 2>&1)"; then echo "$out"; fail "refusing: the pin would touch protected files"; fi
SHA="$(git -C "$SRC" rev-parse HEAD)"
MSG="Pet sync: take engine $VER ($TAG) from $CANONICAL"
git -C "$C" -c user.name="${GIT_AUTHOR_NAME:-engine-sync-bot}" -c user.email="${GIT_AUTHOR_EMAIL:-engine-sync-bot@users.noreply.github.com}" \
  commit -q -m "$MSG" -m "$($PETSYNC trailers --id "down-pin-$TAG" --origin "$CANONICAL@$SHA")" || fail "commit failed"
if [ "${DRY_RUN:-0}" = "1" ] || [ -z "${SYNC_TOKEN:-}${PR_CMD:-}" ]; then
  git -C "$C" diff --stat "origin/$BASE" HEAD | tail -1
  done_ok "dry-run" "would open a pet-sync PR in $CONSUMER: $OLD -> $VER ($(echo "$CHANGED" | wc -l | tr -d ' ') files)"
fi
git_auth -C "$C" push --quiet origin "HEAD:refs/heads/$BR" 2>"$WORK/push.err" || { cat "$WORK/push.err"; fail "push of $BR failed (token access?)"; }
BODY="$WORK/body.md"
printf 'Automatic pet sync (downstream): pin engine **%s** (`%s`, %s@%s).\n\nMerged automatically when the Engine check passes; the merge then releases the engine to this template'"'"'s games.\n' "$VER" "$TAG" "$CANONICAL" "${SHA:0:12}" > "$BODY"
PR="$(open_pr "$CONSUMER" "$BASE" "$BR" "$MSG" "$BODY" pet-sync)" || fail "branch pushed but the PR could not be opened"
done_ok "proposed" "pet-sync PR in $CONSUMER: $OLD -> $VER" "$PR"
