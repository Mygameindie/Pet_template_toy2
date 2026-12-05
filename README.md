# Pet Game — Shared Engine + Per-Game Content

Several games run on **the same engine** but are **different games**.
There are two families, each with one TEMPLATE repo that releases the engine
to its games. Both families run **one engine with one source**: `engine/` in
`Pet_template_toy` (its version is `engine/VERSION`). `Pet_template_toy2`
carries a pinned copy of a released version (`engine.lock`).

| Family | Template (releases to its games) | Games that get its engine |
|---|---|---|
| 1 pet | `Pet_template_toy` | `Seafairycookiepet` |
| 2+ pets | `Pet_template_toy2` | `Devilangelpet`, `Temu` |

```
engine/           SHARED — the same in every game. Edit it ONLY in
                  Pet_template_toy; it is released to the games (see below).
engine/VERSION    SHARED — the engine version every game shows.
sync_engine.sh    SHARED — the script that copies engine/ to another repo.
README.md         SHARED — this file.
sync_targets.txt  TEMPLATE ONLY — the games this template's engine goes to.
engine.lock       TEMPLATE ONLY — which engine version this template has.
tools/, tests/    TEMPLATE ONLY — release tools and browser smoke tests
                  (package.json etc. are for these only; the game needs no build).

game_config.js    PER-GAME — how many characters, their positions,
                  art suffixes, and fallback tints.
outfit_config.js  PER-GAME — each character's wardrobe (clothes lists).
outfit_presets.js PER-GAME — saved outfit "looks" (data only; the
                  Outfits button UI lives in engine/outfit_presets_ui.js).
feed_items.json   PER-GAME — foods (the starting bag of each food is
                  GAME_CONFIG.startInventory in game_config.js).
garden_items.json PER-GAME — garden plants.
toys.json         PER-GAME — toys. A toy id ending in a number (toy_1)
                  only works on that character; an id without a number
                  works on everyone.
images/           PER-GAME — all art.
index.html        PER-GAME — page title + script list.
```

## Pet sync (automatic, both directions)

The shared engine is synced automatically between the connected repos
(Pet_template_toy, Seafairycookiepet, Pet_template_toy2, Devilangelpet, Temu).
An edit of `engine/` or `sync_engine.sh` pushed to the default branch of ANY
of them is sent to `Pet_template_toy` as a pull request, merged when its
checks pass, released as the next engine version (`engine/VERSION`) and
brought to all of them, each game tested before it is updated. Game content
(art, audio, `game_config.js` and its pet count, outfits, items, `index.html`)
is never written by the sync. Pause it with the Actions variable
`PET_SYNC_PAUSED` = `true`. How it works, pausing, registering a repo and
troubleshooting: [docs/PET_SYNC.md](https://github.com/Mygameindie/Pet_template_toy/blob/HEAD/docs/PET_SYNC.md).

## How to change something

**Game behavior for every game** (physics, a mode, a bug fix):
1. In `Pet_template_toy`, on a work branch: edit `engine/`, raise the number
   in `engine/VERSION` (1.2.3 -> 1.2.4 for a fix, 1.3.0 for a feature), then
   run `npm run engine:lock` and commit `engine/` and `engine.lock` together.
2. Open a pull request. The **Engine check** runs the browser smoke tests on
   this template AND on `Pet_template_toy2` with the new engine. If you also
   change `Pet_template_toy2` for it, use a branch with the **same name** there:
   the check then tests the two branches together.
3. Merge. The **Release engine to games** workflow tests again, publishes
   the release tag `engine-v<version>` and (pet sync) releases the new
   version automatically: to this template's games, and as an auto-merged
   pin PR to `Pet_template_toy2`, which then releases to its games.
4. You can also release by hand: Actions tab -> **Release
   engine to games** -> Run workflow. First leave **Dry run** ticked: every
   game in `sync_targets.txt` gets the new engine in a throw-away copy and is
   smoke-tested; nothing is pushed. When the dry run is green, run it again
   with Dry run unticked: one job per game, each tested again and pushed only
   if its tests pass. A game whose tests fail is not changed; the run shows it
   as failed and the others still get the engine.
5. `Pet_template_toy2` takes the release when you choose: on a branch, run
   `git clone --branch engine-v<version> https://github.com/Mygameindie/Pet_template_toy ../engine-src`
   then `npm run engine:pull -- --from ../engine-src`, commit, open a pull
   request, merge, then do step 4 in `Pet_template_toy2` for its games.

Without pet sync, never edit `engine/` inside a game repo (Seafairycookiepet, Devilangelpet, Temu) or in
`Pet_template_toy2`: the Engine check fails on a changed copy ("engine
drift"), and the next release overwrites it. With pet sync, an edit pushed
to a connected repo's default branch is sent upstream instead (see above).

**Checks and releases on GitHub** (Actions tab):
- *Engine check* (every push and pull request): engine drift, smoke tests.
  A pull request into the default branch of `Pet_template_toy2` also needs
  its engine pinned to a release tag; a work branch may pin a branch of
  `Pet_template_toy` while both are being changed (a warning, not an error).
- *Release engine to games*: a push to the default branch that brings a new
  engine version releases it to the games (pet sync); any other push only
  runs the checks (and publishes the release tag in `Pet_template_toy`). A
  manual run releases too (Dry run ticked: test only). The run summary lists
  the stages (gate, tag, plan, pin) and one row per game: engine before, candidate,
  engine after this run (unchanged after a dry run or a failed push), smoke
  tests and result. A failed stage or game fails the run, so a partial
  release shows as a failed run.

Run the tests yourself: `npm ci`, `npx playwright install chromium`, then
`npm test` (`GAME_DIR=../<GameRepo> npm test` tests another game folder; the
port follows the folder, `PORT=<n>` sets it). `npm run test:server` checks the
test file server never serves anything outside the game folder or a dotfile
(`.git`, `.env`). `npm run engine:check` runs the drift check,
`npm run test:tools` the release tools' own tests (local throw-away repos, no
network, a fake token that must not leak).

Adding a new game to a family: add its `owner/repo` line to the template's
`sync_targets.txt` (and give the sync token access to it, see below).

Manual sync (no GitHub needed): from the template's folder run
`./sync_engine.sh ../<GameRepo>`, then commit and push the game repo.

One-time setup for the automatic sync: create a GitHub fine-grained token
(Settings → Developer settings → Fine-grained tokens) with
**Contents: Read and write** on every game repo in `sync_targets.txt`, then
add it to the template repo as an Actions secret named `ENGINE_SYNC_TOKEN`
(template repo → Settings → Secrets and variables → Actions). The workflow
gives it only to the clone and push commands, as a header for github.com: it
is never in a URL, in git config, in the tested game folder, or visible to
the smoke tests. A dry run of public games works without it.

**Content for ONE game** (characters, clothes, items, art):
1. Edit that game's `game_config.js` / `outfit_config.js` / JSON files / `images/`.
2. Commit and push just that repo. No sync needed.

## How the engine knows which game it's running

`index.html` loads `game_config.js` **first**. It defines
`window.GAME_CONFIG` — the list of characters (one entry per pet:
art filename suffix, screen position, fallback tint). Every engine
file reads that list instead of hardcoding a pet count, so the same
engine runs a 1-pet game, a 2-pet game, or more.

Per-character art convention: pet 1 uses plain names (`base.png`),
other pets add their `artSuffix` (`base_2.png`, `base_sick_2.png`,
`skirt1_2.png`, ...). If a pet's art file is missing, the engine
draws pet 1's art with that pet's `drawFilter` tint so it still
looks like a different character.

## Ragdoll (ported from Computer-pet)

In normal mode a character is a skeleton instead of a flat picture when every
required body part exists in `images/parts/` (`head`, `body`, `arm_L`, `arm_R`,
`leg_L`, `leg_R`; optional `chest_L/R`, `back_hair`, `wing_L/R`, `back_tail`
(renamed with `tailFile` in `game_config.js`, e.g. `tailFile: "tail"`);
character 2 adds `_2`, e.g. `head_2.png`). Pick it up by a hand and it hangs by
that hand, throw it and it tumbles limp, then gets back up. A character without
a full set keeps its normal sprite. Turn it off with `ragdoll: false` in
`game_config.js`.

- `engine/ragdoll_config.js` — joints, limb limits, and which canvas area of a
  garment moves with which body part.
- `engine/ragdoll.js` — the physics and the code that cuts the clothes up.
- Drawing parts: `sprite_template/README.md`. Drawing clothes:
  `clothing_template/README.md` (incl. one-piece tops and dresses whose sleeves
  bend with the arms, `onePieceSleeves`, the `hangs` / `blows` / `stiff` / `suit`
  flags and the optional `_over`, `_under`, `_arm_L`, `_arm_R` pictures).
- The other modes draw `base.png`. It is the parts stacked in the standing
  pose, so keep it in sync when you redraw a part.

## Shy, faces and Confidence (ported from Devilangelpet)

Every character has a **Shy** stat. Being picked up, a toy touching it, or
the troll blower under its skirt raises it; it fades slowly, and the
💪 Confidence button resets it. A shy pet wears `head_shy.png`
(`head_shy_1.png` while a toy or wind touches it). Other heads are set by
what you do: `head_happy`, `head_disgust`, `head_sick`, `head_heal`,
`head_music`, `head_shower`, `head_1` (toy). Put them in `images/parts/`;
character 2 adds `_2` (`head_shy_2.png`). A head with no picture is skipped,
so a character without the art just keeps its normal head.
