# Hades Companion

**A live boon companion for the AYN Thor's bottom screen, based on
[Hades — Boon Oracle](https://github.com/mikhasd/hades-boon-oracle) by mikhasd.**
It is a separate project, not the original Boon Oracle: it adds live game data,
a tree of what each offered boon unlocks, and an Android app. Please report
problems here, not upstream.

A small Hades mod (**HadesLive**) writes your run to a file. The app reads it
every second and:

- fills in **your boons**, rarity, Pom level, weapon and hammers from the game;
- shows **Offered now** whenever a boon/hammer/Chaos menu is open, and for each
  option the Duos it would **complete** or **open**, plus what those still need.

The original manual Boon Oracle still works: with no game data it behaves exactly
like upstream (`README.upstream.md`).

## Pieces

| Folder | What it is |
|---|---|
| repo root | the web app (Boon Oracle + `live.js`, `names.js`) |
| `mod/HadesLive/` | Hades Lua mod (needs ModUtil + ModImporter) |
| `android/` | Android WebView wrapper with a file bridge |
| `.github/workflows/release.yml` | builds the APK + mod zip and publishes a release on every push to `main` |

## Install

### 1. App (Obtainium)
Add this repo's URL in Obtainium. Every push to `main` publishes a release
(`v0.1.N`) with `HadesCompanion-v0.1.N.apk` and the mod zip.
On first launch, allow **All files access** so it can read the state file.

### 2. Mod (inside GameNative's Hades container)
1. Put `modimporter.exe` in `Hades/Content`.
2. Unzip **`HadesLive-with-ModUtil-2.10.1-vX.zip`** into `Hades/Content/Mods`.
   You get `Mods/HadesLive/` and `Mods/ModUtil/`, each with a `modfile.txt`
   directly inside. (Already have ModUtil 2.x for other mods? Use the
   mod-only `HadesLive-mod-vX.zip` instead so you don't replace it.)
   Bundled: [ModUtil](https://github.com/SGG-Modding/ModUtil) 2.10.1, the
   Hades 1 build, MIT license (included). The Thunderstore ModUtil 3.x/4.x
   packages are for Hades II and won't load here.
3. Put `run-modimporter.bat` (from the release) next to `modimporter.exe` in
   `Hades/Content` and run it once (and again after game or mod updates).
   GameNative mounts the game at a drive root like `A:\`, so plain
   `modimporter.exe` fails with `KeyError: 'A:'`; the .bat passes `--game Hades`.
   To undo all mods, run `clean-modimporter.bat` the same way.
4. Edit `OutputPaths` in `HadesLive.lua` if your container's shared drive isn't
   `D:` — it must point somewhere Android can see (e.g. Download).

### 3. Point the app at the file
Default locations checked: `Download/HadesLive/state.json`,
`HadesLive/state.json`, `Download/state.json`. Otherwise use
**Unmatched names → State file path…** in the app.

### 4. Cocoon
Hades tile → **Y → Edit → Companion App → Hades Companion**.

## 64-bit Hades (no file access)
The 64-bit game blocks Lua file access, so the mod prints each state to the
game's console instead. Run the game through `launch-hades.bat` (from the
release) to save that output where the app can read it:
1. Put `launch-hades.bat` in the Hades folder (next to `x64` and `Content`).
2. In GameNative, launch that .bat instead of `x64\Hades.exe`.
3. It writes `D:\HadesLive\console.log`; the app reads the newest
   `HadesLive: State:` line from it (`Download/HadesLive/console.log`).

If the log only fills in bursts, the game is buffering its console output.

## Unmatched names
Boons and Duos are matched by internal name (from
[orlp/hades-boons](https://github.com/orlp/hades-boons)). Daedalus hammers and a
few boons (Sunken Treasure, Deathless Stand, Last Stand, Rare Crop, Nourished
Soul, Premium Vintage) aren't mapped yet. They appear under **Unmatched names**;
pair each once and it's remembered. **Copy pairings** gives you JSON to fold into
`names.js`.

## Testing without the game
- Browser: serve the folder and open `index.html?demo=1`.
- Any URL: `index.html?state=http://host/state.json`.

## Untested assumptions
The mod hooks these Hades functions: `StartRoom`, `AddTraitToHero`,
`RemoveTrait`, `DoUnlockRoomExits`, `KillHero`, `OpenUpgradeChoiceMenu`,
`CloseUpgradeChoiceScreen`. If one is named differently in your game version,
ModUtil will complain in the log; the others keep working. Whether Lua `io` is
available to write the file under GameNative is the first thing to check — if
it isn't, the mod prints the state to the log instead (StyxScribe can bridge that).
The 64-bit game hides Lua's `io`; the mod tries to reach it anyway (already
loaded but unlisted, Lua's registry, or `luaopen_io` from the game's own
lua52.dll). The in-game notice says which route worked ("io works via ...").

## Signing
`android/release.keystore` is committed on purpose so every CI build has the
same signature and Obtainium can update in place. It's a personal sideload app;
don't reuse the key for anything else.

## Look
`theme.css` restyles the Oracle in the spirit of Hades' UI (underworld black,
blood red, gold trim, chamfered boon-choice frames). It uses no game art.
Fonts: [Cinzel](https://github.com/NDISCOVER/Cinzel) and
[Alegreya Sans](https://github.com/huertatipografica/Alegreya-Sans), both SIL
Open Font License (see `fonts/`).

## Credit
Boon data, icons and the Oracle UI: mikhasd/hades-boon-oracle (no license file
upstream — ask the author before redistributing). Internal-name data:
orlp/hades-boons.
