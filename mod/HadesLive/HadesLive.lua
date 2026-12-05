--[[
  HadesLive: writes the current run state to a JSON file so a companion
  app (e.g. on the AYN Thor's bottom screen) can show it live.

  Requires ModUtil. Install into Hades/Content/Mods/HadesLive and run modimporter.
]]

-- Without ModUtil this mod does nothing, rather than breaking the game.
if type(ModUtil) ~= "table" or not (ModUtil.Mod and ModUtil.Path) then
  print("HadesLive: ModUtil not found - install ModUtil in Content/Mods/ModUtil. HadesLive is disabled.")
  return
end

ModUtil.Mod.Register("HadesLive")

-- Stamped with the release tag by CI (see .github/workflows/release.yml).
HadesLive.Version = "dev"
HadesLive.Label = "Hades Live modded " .. HadesLive.Version

HadesLive.Config = {
  Enabled = true,
  -- Where to write. Must be a drive mapped to Android shared storage
  -- (in GameNative/Winlator, D: usually points at a shared folder).
  -- Try these in order; the first one that opens for writing wins.
  OutputPaths = {
    "D:/HadesLive/state.json",
    "D:/state.json",
    "Z:/sdcard/Download/HadesLive/state.json",
    "Z:/sdcard/Download/state.json",
    "Z:/storage/emulated/0/Download/state.json",
  },
  -- Also print each update to the game log/stdout (useful for debugging,
  -- and lets StyxScribe pick it up if direct file writes are blocked).
  PrintToLog = false,
}

-- ---------- tiny JSON encoder ----------
-- ModUtil 2.10.1 replaces table.concat with a version that breaks after its
-- first call ("bad argument #1 to 'rawset'"); it keeps the original as
-- table.rawconcat, so use that when present.
local concat = table.rawconcat or table.concat
local function esc(s)
  s = tostring(s)
  s = s:gsub('\\', '\\\\'):gsub('"', '\\"'):gsub('\n', '\\n'):gsub('\r', '\\r'):gsub('\t', '\\t')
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

local function encode(v)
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
      for i = 1, #v do parts[#parts + 1] = encode(v[i]) end
      return "[" .. concat(parts, ",") .. "]"
    end
    for k, val in pairs(v) do
      parts[#parts + 1] = '"' .. esc(k) .. '":' .. encode(val)
    end
    return "{" .. concat(parts, ",") .. "}"
  end
  return "null"
end

-- ---------- state collection ----------
-- Hades may not expose the os library; a timestamp is optional.
local function now()
  if type(os) == "table" and type(os.time) == "function" then
    local ok, t = pcall(os.time)
    if ok then return t end
  end
  return nil
end
local seq = 0

local function safe(f, default)
  local ok, res = pcall(f)
  if ok and res ~= nil then return res end
  return default
end

local function collectTraits(hero)
  -- In Hades 1, each Pom level adds another copy of the trait, so
  -- level = number of copies.
  local byName, order = {}, {}
  for _, trait in ipairs(hero.Traits or {}) do
    local name = trait.Name
    if name then
      local entry = byName[name]
      if not entry then
        entry = {
          name = name,
          level = 0,
          rarity = trait.Rarity,
          slot = trait.Slot,
          god = trait.God,
        }
        byName[name] = entry
        order[#order + 1] = entry
      end
      entry.level = entry.level + 1
      if trait.Rarity then entry.rarity = trait.Rarity end
    end
  end
  return order
end

function HadesLive.Snapshot(reason)
  local run = CurrentRun
  if not run or not run.Hero then
    return { inRun = false, reason = reason, time = now(), seq = seq, mod = HadesLive.Version }
  end
  local hero = run.Hero
  local room = run.CurrentRoom or {}
  return {
    inRun = true,
    mod = HadesLive.Version,
    reason = reason,
    time = now(),
    seq = seq,
    health = safe(function() return hero.Health end),
    maxHealth = safe(function() return hero.MaxHealth end),
    money = safe(function() return run.Money end),
    depth = safe(function() return run.RunDepthCache end),
    room = room.Name,
    biome = safe(function() return run.CurrentRoom.RoomSetName end),
    weapon = safe(function() return GetEquippedWeapon() end),
    deathDefianceLeft = safe(function() return hero.LastStands and #hero.LastStands end),
    traits = collectTraits(hero),
    offer = HadesLive.Offer,
  }
end

-- Last outcome, shown in the in-game notice: the path written, or why not.
HadesLive.WriteStatus = "not tried yet"

local function writeFile(json)
  local lastErr = nil
  for _, path in ipairs(HadesLive.Config.OutputPaths) do
    local ok, f, err = pcall(io.open, path, "w")
    if ok and f then
      f:write(json)
      f:close()
      HadesLive.WriteStatus = "writing to " .. path
      return path
    end
    lastErr = ok and err or f
  end
  HadesLive.WriteStatus = "no writable path (" .. tostring(lastErr) .. ")"
  return nil
end

local warned = false
function HadesLive.Publish(reason)
  if not HadesLive.Config.Enabled then return end
  seq = seq + 1
  local ok, json = pcall(function() return encode(HadesLive.Snapshot(reason)) end)
  if not ok then
    HadesLive.WriteStatus = "couldn't build state: " .. tostring(json)
    return
  end

  local wrote = nil
  if io and io.open then
    wrote = writeFile(json)
  else
    HadesLive.WriteStatus = "file writing unavailable (no Lua io)"
  end
  if not wrote and not warned then
    warned = true
    print("HadesLive: could not write state file (io unavailable or path not writable)")
  end
  if HadesLive.Config.PrintToLog or not wrote then
    print("HadesLive: State: " .. json)
  end
end

-- ---------- current offer (boon choice menu) ----------
HadesLive.Offer = nil

local function collectOffer(lootData)
  if not lootData then return nil end
  local options = {}
  for _, opt in ipairs(lootData.UpgradeOptions or {}) do
    options[#options + 1] = {
      name = opt.ItemName,
      rarity = opt.Rarity,
      type = opt.Type,                   -- "Trait", "Consumable", "TransformingTrait" (Chaos)
      replaces = opt.TraitToReplace,     -- set when the offer would swap an existing boon
      secondary = opt.SecondaryItemName, -- Chaos curse half
    }
  end
  return {
    source = lootData.Name,              -- e.g. "ZeusUpgrade", "WeaponUpgrade" (Daedalus)
    god = lootData.GodLoot and lootData.Name or nil,
    options = options,
  }
end

-- ---------- "mod loaded" notice ----------
-- Shown once per game session, on the first room you enter, using ModUtil's
-- on-screen print helpers (whichever one this ModUtil version has).
local announced = false
-- Can Lua write a file at all? Tries the game's own working folder, which
-- separates "no file access" from "the D: path is wrong".
local function ioProbe()
  if not (io and io.open) then return "no Lua io" end
  local ok, f = pcall(io.open, "HadesLive_probe.txt", "w")
  if ok and f then f:write("ok"); f:close(); return "io works" end
  return "io present but can't write"
end

function HadesLive.Announce()
  if announced then return end
  announced = true
  local h = ModUtil and ModUtil.Hades
  if not h then return end
  local lines = { HadesLive.Label, HadesLive.WriteStatus .. " | " .. ioProbe() }
  for _, line in ipairs(lines) do
    if not (h.PrintStack and pcall(h.PrintStack, line, 12)) and h.PrintDisplay then
      pcall(h.PrintDisplay, line, 12)
    end
  end
end

-- ---------- hooks ----------
-- Only wraps game functions that exist; a wrong name is skipped, never fatal.
local function hook(name, fn)
  if type(_G[name]) ~= "function" then
    print("HadesLive: skipping hook, game function not found: " .. name)
    return
  end
  local ok, err = pcall(ModUtil.Path.Wrap, name, fn, HadesLive)
  if not ok then print("HadesLive: could not hook " .. name .. ": " .. tostring(err)) end
end

-- Boon / hammer / Chaos choice menu opens: publish what is on offer
hook("OpenUpgradeChoiceMenu", function(base, lootData, ...)
  HadesLive.Offer = safe(function() return collectOffer(lootData) end)
  HadesLive.Publish("OfferOpened")
  return base(lootData, ...)
end)

-- Menu closed (picked or rerolled away): clear the offer
hook("CloseUpgradeChoiceScreen", function(base, ...)
  local r = base(...)
  HadesLive.Offer = nil
  HadesLive.Publish("OfferClosed")
  return r
end)

-- Entering a room
hook("StartRoom", function(base, currentRun, currentRoom)
  local r = base(currentRun, currentRoom)
  HadesLive.Publish("StartRoom")
  pcall(HadesLive.Announce)
  return r
end)

-- Gaining a boon / hammer / Pom / keepsake
hook("AddTraitToHero", function(base, args)
  local r = base(args)
  HadesLive.Publish("AddTrait")
  return r
end)

-- Losing a boon (Chaos curses ending, selling at Purging Pool)
hook("RemoveTrait", function(base, ...)
  local r = base(...)
  HadesLive.Publish("RemoveTrait")
  return r
end)

-- Room cleared (health/money after fights)
hook("DoUnlockRoomExits", function(base, ...)
  local r = base(...)
  HadesLive.Publish("RoomCleared")
  return r
end)

-- Death
hook("KillHero", function(base, ...)
  HadesLive.Publish("Death")
  return base(...)
end)
