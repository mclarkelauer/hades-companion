--[[
  HadesLive: writes the current run state to a JSON file so a companion
  app (e.g. on the AYN Thor's bottom screen) can show it live.

  Requires ModUtil 2.x (Hades 1 build). Install into Hades/Content/Mods/HadesLive
  and run modimporter (--game Hades under GameNative).

  Ground rules, learned the hard way:
  - Never let anything here raise an error into game code: every hook body
    runs inside pcall, and the game function always runs exactly once.
  - Hades' Lua may lack `os`, and the 64-bit build lacks `io`; check, don't assume.
  - ModUtil 2.10.1 replaces table.concat with a broken version; use the original.
  - Only copy plain values (strings, numbers, booleans) out of game tables.
]]

-- print may not exist in every Lua environment; never let logging fail.
local function log(msg)
  if type(print) == "function" then pcall(print, "HadesLive: " .. tostring(msg)) end
end

-- Without ModUtil this mod does nothing, rather than breaking the game.
if type(ModUtil) ~= "table" or type(ModUtil.Mod) ~= "table" or ModUtil.Path == nil then
  log("ModUtil not found - install ModUtil in Content/Mods/ModUtil. HadesLive is disabled.")
  return
end

ModUtil.Mod.Register("HadesLive")

-- Stamped with the release tag by CI (see .github/workflows/release.yml).
HadesLive.Version = "dev"
HadesLive.Label = "Hades Live modded " .. HadesLive.Version

HadesLive.Config = {
  Enabled = true,
  -- Where to write. Must be a drive mapped to Android shared storage
  -- (in GameNative/Winlator, D: usually points at the Download folder).
  -- Tried in order; the first one that opens for writing wins.
  OutputPaths = {
    "D:/HadesLive/state.json",
    "D:/state.json",
    "Z:/sdcard/Download/HadesLive/state.json",
    "Z:/sdcard/Download/state.json",
    "Z:/storage/emulated/0/Download/state.json",
  },
  -- The game's Lua library, for finding `io` on the 64-bit build.
  LuaLibraries = { "lua52.dll", "lua52", "Lua52.dll" },
  -- Also print each update to the game log/stdout (debugging, or for
  -- StyxScribe to pick up when direct file writes are blocked).
  PrintToLog = false,
}

-- Originals of library functions ModUtil may have replaced.
local concat = table.rawconcat or table.concat
local unpack = table.rawunpack or table.unpack or unpack
local pack = table.pack or function(...) return { n = select("#", ...), ... } end

-- ---------- tiny JSON encoder ----------
local function esc(s)
  s = tostring(s)
  s = s:gsub('\\', '\\\\'):gsub('"', '\\"')
  -- every control character, not just \n \r \t, must be escaped in JSON
  s = s:gsub("%c", function(c) return string.format("\\u%04x", c:byte()) end)
  return s
end

local function isArray(t)
  local n = 0
  for k in pairs(t) do
    if type(k) ~= "number" then return false end
    n = n + 1
  end
  for i = 1, n do if t[i] == nil then return false end end
  return true
end

local MAX_DEPTH = 8
local function encode(v, depth)
  depth = depth or 0
  if depth > MAX_DEPTH then return "null" end
  local tv = type(v)
  if tv == "nil" then return "null"
  elseif tv == "boolean" then return v and "true" or "false"
  elseif tv == "number" then
    if v ~= v or v == math.huge or v == -math.huge then return "null" end
    return tostring(v)
  elseif tv == "string" then return '"' .. esc(v) .. '"'
  elseif tv == "table" then
    local parts = {}
    if isArray(v) then
      for i = 1, #v do parts[#parts + 1] = encode(v[i], depth + 1) end
      return "[" .. concat(parts, ",") .. "]"
    end
    for k, val in pairs(v) do
      parts[#parts + 1] = '"' .. esc(k) .. '":' .. encode(val, depth + 1)
    end
    return "{" .. concat(parts, ",") .. "}"
  end
  return "null"
end

-- ---------- finding Lua's file library ----------
-- The 32-bit game exposes `io`; the 64-bit game hides it. It may still be
-- reachable: already loaded but unlisted, in Lua's registry, or loadable
-- from the game's own lua52.dll (already in the process, so it's the same
-- Lua the game runs). Tried in that order; the first that works is used.
local IO, IORoute = nil, "none"
local function usable(t) return type(t) == "table" and type(t.open) == "function" end
local function findIO()
  if usable(io) then return io, "io" end
  if type(package) == "table" and type(package.loaded) == "table" and usable(package.loaded.io) then
    return package.loaded.io, "package.loaded"
  end
  if type(debug) == "table" and type(debug.getregistry) == "function" then
    local ok, reg = pcall(debug.getregistry)
    if ok and type(reg) == "table" and type(reg._LOADED) == "table" and usable(reg._LOADED.io) then
      return reg._LOADED.io, "registry"
    end
  end
  if type(package) == "table" and type(package.loadlib) == "function" then
    for _, dll in ipairs(HadesLive.Config.LuaLibraries) do
      local ok, opener = pcall(package.loadlib, dll, "luaopen_io")
      if ok and type(opener) == "function" then
        local ok2, lib = pcall(opener, "io")
        if ok2 and usable(lib) then return lib, "loadlib " .. dll end
      end
    end
  end
  return nil, "none"
end

-- ---------- state collection ----------
-- Only plain values leave game tables (a game table could be huge or cyclic).
local function plain(v)
  local t = type(v)
  if t == "string" or t == "number" or t == "boolean" then return v end
  return nil
end

local function safe(f)
  local ok, res = pcall(f)
  if ok then return plain(res) end
  return nil
end

-- Hades may not expose the os library; a timestamp is optional.
local function now()
  if type(os) == "table" and type(os.time) == "function" then
    local ok, t = pcall(os.time)
    if ok then return t end
  end
  return nil
end
local seq = 0
-- Identifies this game session: seq restarts at 0 when the game restarts,
-- so the app compares seq only within the same session.
-- A table's address, plus os.time/os.clock when available, so a restart
-- that reuses the address still gets a different id. (The app also treats a
-- large backwards jump in seq as a restart.)
do
  local id = tostring({}):gsub("^table:%s*", ""):gsub("^0x", "")
  if type(os) == "table" then
    if type(os.time) == "function" then local ok, t = pcall(os.time); if ok then id = id .. "-" .. tostring(t) end end
    if type(os.clock) == "function" then local ok, c = pcall(os.clock); if ok then id = id .. "-" .. tostring(math.floor(c * 1000)) end end
  end
  HadesLive.Session = id
end

-- Rooms in the House of Hades, where CurrentRun isn't a live escape attempt.
local function inHouse(roomName)
  if type(roomName) ~= "string" then return false end
  return roomName:find("^DeathArea") ~= nil or roomName == "RoomPreRun"
end

local function collectTraits(hero)
  -- In Hades 1, each Pom level adds another copy of the trait, so
  -- level = number of copies (StackNum used instead if a trait has it).
  local byName, order = {}, {}
  local traits = type(hero.Traits) == "table" and hero.Traits or {}
  for _, trait in ipairs(traits) do
    local name = type(trait) == "table" and plain(trait.Name) or nil
    if name then
      local entry = byName[name]
      if not entry then
        entry = { name = name, level = 0 }
        byName[name] = entry
        order[#order + 1] = entry
      end
      entry.level = entry.level + 1
      entry.rarity = plain(trait.Rarity) or entry.rarity
      local stack = plain(trait.StackNum)
      if type(stack) == "number" and stack > entry.level then entry.level = stack end
    end
  end
  return order
end

-- Pact of Punishment: every "...ShrineUpgrade" entry in the game's own
-- MetaUpgradeData, with the rank you've set (GameState.MetaUpgrades) and the
-- Heat it adds, computed from the game's own Cost / CostTable. Discovered
-- at runtime, so no condition names are hard-coded here.
local function heatFor(data, rank)
  if type(data.CostTable) == "table" then
    local total = 0
    for i = 1, rank do
      local c = plain(data.CostTable[i])
      if type(c) ~= "number" then return nil end
      total = total + c
    end
    return total
  end
  local cost = plain(data.Cost)
  if type(cost) == "number" then return cost * rank end
  return nil
end

local function collectPact()
  local defs = MetaUpgradeData
  local owned = type(GameState) == "table" and GameState.MetaUpgrades or nil
  if type(defs) ~= "table" or type(owned) ~= "table" then return nil end
  local list, total, complete = {}, 0, true
  for name, data in pairs(defs) do
    if type(name) == "string" and name:find("ShrineUpgrade$") and type(data) == "table" then
      local rank = plain(owned[name])
      if type(rank) == "number" and rank > 0 then
        local heat = heatFor(data, rank)
        if heat then total = total + heat else complete = false end
        list[#list + 1] = { name = name, rank = rank, max = plain(data.MaxInvestment), heat = heat }
      end
    end
  end
  table.sort(list, function(a, b) return a.name < b.name end)
  local pact = { conditions = list, heat = complete and total or nil }
  -- The game's own total, if it has a function for it (name unconfirmed).
  if type(GetTotalSpentShrinePoints) == "function" then
    pact.gameHeat = safe(function() return GetTotalSpentShrinePoints() end)
  end
  return pact
end

function HadesLive.Snapshot(reason)
  local run = CurrentRun
  local base = { reason = reason, time = now(), seq = seq, mod = HadesLive.Version,
                 session = HadesLive.Session, heartbeat = HadesLive.HeartbeatStatus }
  local pok, pact = pcall(collectPact)
  if pok then base.pact = pact end
  if type(run) ~= "table" or type(run.Hero) ~= "table" then
    base.inRun = false
    return base
  end
  local hero = run.Hero
  local room = type(run.CurrentRoom) == "table" and run.CurrentRoom or {}
  local roomName = plain(room.Name)
  base.inRun = not inHouse(roomName)
  base.room = roomName
  base.biome = plain(room.RoomSetName)
  base.health = safe(function() return hero.Health end)
  base.maxHealth = safe(function() return hero.MaxHealth end)
  base.money = safe(function() return run.Money end)
  base.depth = safe(function() return run.RunDepthCache end)
  base.weapon = safe(function() return GetEquippedWeapon() end)
  base.deathDefianceLeft = safe(function()
    return type(hero.LastStands) == "table" and #hero.LastStands or nil
  end)
  base.traits = collectTraits(hero)
  base.offer = base.inRun and HadesLive.Offer or nil
  return base
end

-- Last outcome, shown in the in-game notice: the path written, or why not.
HadesLive.WriteStatus = "not tried yet"

local function writeFile(json)
  local lastErr = nil
  for _, path in ipairs(HadesLive.Config.OutputPaths) do
    local ok, f, err = pcall(IO.open, path, "w")
    if ok and f then
      local wok, werr = pcall(function() f:write(json) end)
      pcall(function() f:close() end)
      if wok then
        HadesLive.WriteStatus = "writing to " .. path
        return path
      end
      lastErr = werr
    else
      lastErr = ok and err or f
    end
  end
  HadesLive.WriteStatus = "no writable path (" .. tostring(lastErr) .. ")"
  return nil
end

local warned = false
-- What the run looks like, without the bookkeeping fields that change on
-- every write; used by the heartbeat to tell whether anything changed.
local lastContent = nil
local function contentOf(snap)
  local reason, t, sq = snap.reason, snap.time, snap.seq
  snap.reason, snap.time, snap.seq = nil, nil, nil
  local c = encode(snap)
  snap.reason, snap.time, snap.seq = reason, t, sq
  return c
end

local ticksSinceWrite = 0
local function publish(reason, onlyIfChanged)
  if not HadesLive.Config.Enabled then return end
  local snap
  local ok, err = pcall(function() snap = HadesLive.Snapshot(reason) end)
  if not ok then
    HadesLive.WriteStatus = "couldn't build state: " .. tostring(err)
    return
  end
  local content = contentOf(snap)
  if onlyIfChanged and content == lastContent then return end
  lastContent = content
  ticksSinceWrite = 0
  seq = seq + 1
  snap.seq = seq
  local json = encode(snap)
  local wrote = nil
  if not IO then IO, IORoute = findIO() end
  if IO then
    wrote = writeFile(json)
  else
    HadesLive.WriteStatus = "file writing unavailable (no Lua io): printing to the console for launch-hades.bat"
  end
  if not wrote and not warned then
    warned = true
    log("could not write state file: " .. HadesLive.WriteStatus)
  end
  if HadesLive.Config.PrintToLog or not wrote then
    log("State: " .. json)
  end
end

-- Public entry point; never raises.
function HadesLive.Publish(reason, onlyIfChanged)
  local ok, err = pcall(publish, reason, onlyIfChanged)
  if not ok then HadesLive.WriteStatus = "publish failed: " .. tostring(err) end
end

-- ---------- heartbeat ----------
-- Once a second: write if anything changed (health, money, rewards from
-- events no hook covers), and at least every AliveEvery seconds anyway so
-- the app can tell the mod is still running. Uses the game's own thread()
-- and wait(); if they don't exist, the event hooks still work on their own.
HadesLive.Config.TickSeconds = 1
HadesLive.Config.AliveEvery = 5
local loopGen = 0
HadesLive.HeartbeatStatus = "not started"

function HadesLive.Tick()
  ticksSinceWrite = ticksSinceWrite + 1
  if ticksSinceWrite >= HadesLive.Config.AliveEvery then
    HadesLive.Publish("Alive")
  else
    HadesLive.Publish("Tick", true)
  end
end

function HadesLive.StartHeartbeat()
  if type(thread) ~= "function" or type(wait) ~= "function" then
    HadesLive.HeartbeatStatus = "unavailable (no thread/wait)"
    return
  end
  -- Each start replaces the previous loop: the old one sees a newer
  -- generation and stops, so there is only ever one heartbeat running.
  loopGen = loopGen + 1
  local myGen = loopGen
  HadesLive.HeartbeatStatus = "running"          -- set first: the loop may report "stopped" itself
  local ok, err = pcall(thread, function()
    while myGen == loopGen do
      local wok, werr = pcall(wait, HadesLive.Config.TickSeconds)
      if not wok then
        if myGen == loopGen then HadesLive.HeartbeatStatus = "stopped: " .. tostring(werr) end
        return
      end
      if myGen ~= loopGen then break end
      pcall(HadesLive.Tick)
    end
  end)
  if not ok then HadesLive.HeartbeatStatus = "failed: " .. tostring(err) end
end

-- ---------- current offer (boon choice menu) ----------
HadesLive.Offer = nil

local function collectOffer(lootData)
  if type(lootData) ~= "table" then return nil end
  local options = {}
  local list = type(lootData.UpgradeOptions) == "table" and lootData.UpgradeOptions or {}
  for _, opt in ipairs(list) do
    if type(opt) == "table" then
      options[#options + 1] = {
        name = plain(opt.ItemName),
        rarity = plain(opt.Rarity),
        type = plain(opt.Type),                   -- "Trait", "Consumable", "TransformingTrait" (Chaos)
        replaces = plain(opt.TraitToReplace),     -- set when the offer would swap an existing boon
        secondary = plain(opt.SecondaryItemName), -- Chaos curse half
      }
    end
  end
  return { source = plain(lootData.Name), options = options }
end

-- ---------- "mod loaded" notice ----------
-- Shown once per game session, on the first room you enter.
local announced = false
-- Can Lua write a file at all? Tries the game's own working folder, which
-- separates "no file access" from "the D: path is wrong".
local function ioProbe()
  if not IO then IO, IORoute = findIO() end
  if not IO then return "no Lua io (tried io, package.loaded, registry, lua52.dll)" end
  local ok, f = pcall(IO.open, "HadesLive_probe.txt", "w")
  if ok and f then
    pcall(function() f:write("ok"); f:close() end)
    return "io works via " .. IORoute
  end
  return "io present but can't write"
end

function HadesLive.Announce()
  if announced then return end
  announced = true
  local h = ModUtil.Hades
  if type(h) ~= "table" then return end
  local lines = { HadesLive.Label, HadesLive.WriteStatus .. " | " .. ioProbe() .. " | heartbeat " .. HadesLive.HeartbeatStatus }
  for _, line in ipairs(lines) do
    local shown = h.PrintStack ~= nil and pcall(h.PrintStack, line, 12)
    if not shown and h.PrintDisplay ~= nil then pcall(h.PrintDisplay, line, 12) end
  end
end

-- ---------- hooks ----------
-- Wraps a game function so `before`/`after` run around it. The game function
-- always runs exactly once with all its arguments and returns all its results;
-- our code runs in pcall so it can never break the game. Missing game
-- functions are skipped (logged), never fatal.
local function hook(name, before, after)
  if type(_G[name]) ~= "function" then
    log("skipping hook, game function not found: " .. name)
    return
  end
  local ok, err = pcall(ModUtil.Path.Wrap, name, function(base, ...)
    if before then pcall(before, ...) end
    local results = pack(base(...))
    if after then pcall(after, ...) end
    return unpack(results, 1, results.n)
  end, HadesLive)
  if not ok then log("could not hook " .. name .. ": " .. tostring(err)) end
end

-- Boon / hammer / Chaos choice menu opens: publish what is on offer.
-- (The menu call may block until the choice is made, so publish before it.)
hook("OpenUpgradeChoiceMenu", function(lootData)
  HadesLive.Offer = collectOffer(lootData)
  HadesLive.Publish("OfferOpened")
end)

-- Menu closed (picked or rerolled away): clear the offer
hook("CloseUpgradeChoiceScreen", nil, function()
  HadesLive.Offer = nil
  HadesLive.Publish("OfferClosed")
end)

-- Entering a room: publish on entry (StartRoom may run on for a while),
-- clearing any offer left over if the close hook didn't fire.
hook("StartRoom", function()
  HadesLive.Offer = nil
  -- Start the heartbeat now: StartRoom runs the room's whole encounter, so
  -- waiting for it to return left fights without live updates. (Before the
  -- publish, so the written state already says the heartbeat is running.)
  HadesLive.StartHeartbeat()
  HadesLive.Publish("StartRoom")
end, function()
  HadesLive.StartHeartbeat()   -- and again after setup, in case the engine dropped threads on load
  HadesLive.Announce()         -- after setup, so the on-screen print has a HUD
end)

-- Gaining a boon / hammer / Pom / keepsake (picking from a menu also clears it)
hook("AddTraitToHero", nil, function()
  HadesLive.Offer = nil
  HadesLive.Publish("AddTrait")
end)

-- Losing a boon (Chaos curses ending, Purging Pool)
hook("RemoveTrait", nil, function()
  HadesLive.Publish("RemoveTrait")
end)

-- Room cleared (health/money after fights)
hook("DoUnlockRoomExits", nil, function()
  HadesLive.Publish("RoomCleared")
end)

-- Death
hook("KillHero", function()
  HadesLive.Publish("Death")
end)
