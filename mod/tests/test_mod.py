import json, os, glob
from lupa.lua52 import LuaRuntime

# Run: MODUTIL_SRC=/path/to/ModUtil/src python3 mod/tests/test_mod.py
# Needs `pip install lupa` (provides Lua 5.2, the version Hades uses).
import sys, tempfile
HERE = os.path.dirname(os.path.abspath(__file__))
MOD = open(os.path.join(HERE, '..', 'HadesLive', 'HadesLive.lua')).read()
MU = os.environ.get('MODUTIL_SRC', os.path.join(HERE, 'ModUtil', 'src')).rstrip('/') + '/'
OUT = os.path.join(tempfile.mkdtemp(), 'state.json')
results = []
def check(name, cond, detail=""):
    results.append((name, bool(cond), detail)); 

def game(load_modutil=True, with_print=True):
    L = LuaRuntime()
    assert L.eval("_VERSION") == "Lua 5.2", L.eval("_VERSION")
    L.execute("printed = {}; logs = {}")
    if not with_print: L.execute("print = nil")
    else: L.execute("local c = table.concat; print = function(...) logs[#logs+1] = c({...}, ' ') end")
    L.execute("OnAnyLoad = function() end; OnPreThingCreation = function() end; ModUtil_GameStubs = true")
    if load_modutil:
        for f in ["ModUtil.lua","ModUtil.Extra.lua","ModUtil.Main.lua","ModUtil.Compat.lua"]:
            try: L.eval("load")(open(MU+f).read(), f)()
            except Exception as e: L.execute("modutil_err = (modutil_err or '') .. ...", str(e)[:150])
        # ModUtil.Hades needs the real game; stub just the print helper.
        L.execute("ModUtil.Hades = ModUtil.Hades or {}; ModUtil.Hades.PrintStack = function(t) printed[#printed+1] = t end")
    # fake game functions with multiple args/returns
    L.execute(r'''
      calls = {}
      function StartRoom(run, room, extra) calls.start = (calls.start or 0) + 1; calls.startExtra = extra; return "r1", "r2" end
      function AddTraitToHero(args, extra) calls.add = extra; return "added" end
      function OpenUpgradeChoiceMenu(loot) calls.open = (calls.open or 0) + 1 end
      function CloseUpgradeChoiceScreen(screen, button) calls.close = button end
      function KillHero(victim, args) calls.kill = args end
      function GetEquippedWeapon() return "SpearWeapon" end
    ''')
    return L

def run_mod(L):
    L.eval("load")(MOD, "HadesLive.lua")()
    L.execute('HadesLive.Config.OutputPaths = {"/nonexistent/x.json", "%s"}' % OUT)

def read_state():
    return json.load(open(OUT))

# 1. real ModUtil loaded; args + multiple returns preserved; file written
if os.path.exists(OUT): os.remove(OUT)
L = game(); run_mod(L)
check("real ModUtil files loaded", L.eval("modutil_err") is None, str(L.eval("modutil_err")))
check("ModUtil table.concat is the broken one", L.eval("table.concat ~= table.rawconcat"))
L.execute(r'''
  cyc = {}; cyc.self = cyc
  CurrentRun = { Money = 42, RunDepthCache = 3,
    CurrentRoom = { Name = "A_Combat01", RoomSetName = "Tartarus" },
    Hero = { Health = 50.5, MaxHealth = 100, LastStands = {{},{}},
      Traits = {
        { Name = "ZeusWeaponTrait", Rarity = "Epic", God = cyc },
        { Name = "ZeusWeaponTrait", Rarity = "Epic" },
        { Name = "Weird\1\"Name", Rarity = "Rare" },
        { Rarity = "Common" },
        "not a table",
      } } }
  a, b = StartRoom(CurrentRun, CurrentRun.CurrentRoom, "x")
''')
check("StartRoom returns both values", (L.eval("a"), L.eval("b")) == ("r1", "r2"))
check("StartRoom gets its 3rd arg", L.eval("calls.startExtra") == "x")
s = read_state()
check("valid JSON with control chars", any(t["name"] == 'Weird\x01"Name' for t in s["traits"]))
check("Pom level from duplicates", [t["level"] for t in s["traits"] if t["name"] == "ZeusWeaponTrait"] == [2])
check("cyclic game table ignored", "god" not in json.dumps(s))
check("inRun true in Tartarus", s["inRun"] is True)
check("weapon captured", s["weapon"] == "SpearWeapon")
check("notice shown with write path", str(list(L.eval("printed").values())[1]).startswith("writing to %s | io works" % OUT), list(L.eval("printed").values()))

# 2. offer opens, is written, then cleared by close and by AddTrait
L.execute(r'''
  OpenUpgradeChoiceMenu({ Name = "AthenaUpgrade", UpgradeOptions = {
     { ItemName = "AthenaRushTrait", Rarity = "Rare", Type = "Trait" },
     { ItemName = "AthenaWeaponTrait", Rarity = "Common", Type = "Trait", TraitToReplace = "ZeusWeaponTrait" } } })
''')
s = read_state()
check("offer written", [o["name"] for o in s["offer"]["options"]] == ["AthenaRushTrait", "AthenaWeaponTrait"])
check("offer 'replaces' kept", s["offer"]["options"][1].get("replaces") == "ZeusWeaponTrait")
L.execute('r = AddTraitToHero({ TraitName = "AthenaRushTrait" }, "e")')
check("AddTraitToHero return + extra arg", L.eval("r") == "added" and L.eval("calls.add") == "e")
check("offer cleared after pick", "offer" not in read_state())
L.execute('OpenUpgradeChoiceMenu({ Name = "X", UpgradeOptions = {{ ItemName = "A" }} }); CloseUpgradeChoiceScreen({}, "btn")')
check("close hook passes args + clears offer", L.eval("calls.close") == "btn" and "offer" not in read_state())

# 3. house rooms are not "in run"
L.execute('CurrentRun.CurrentRoom = { Name = "DeathAreaBedroom" }; StartRoom(CurrentRun, CurrentRun.CurrentRoom)')
check("House -> inRun false", read_state()["inRun"] is False)

# 4. our code failing never breaks the game function
L.execute('HadesLive.Config.OutputPaths = {}; io = { open = function() error("boom") end }')
L.execute('ok_kill = pcall(KillHero, {}, "kargs")')
check("game still runs when writing errors", L.eval("ok_kill") and L.eval("calls.kill") == "kargs")
L.execute('CurrentRun = setmetatable({}, { __index = function() error("game table exploded") end })')
L.execute('ok_start = pcall(StartRoom, nil, nil)')
check("game still runs when game state errors", L.eval("ok_start"))
check("error surfaced in status", "failed" in str(L.eval("HadesLive.WriteStatus")) or "couldn't" in str(L.eval("HadesLive.WriteStatus")) or "no writable" in str(L.eval("HadesLive.WriteStatus")), L.eval("HadesLive.WriteStatus"))

# 5. no io, no os
L = game(); L.execute("io = nil; os = nil; package.loaded.io = nil; package.loadlib = nil"); run_mod(L)
L.execute('CurrentRun = { CurrentRoom = { Name = "A" }, Hero = { Traits = {} } }; StartRoom(CurrentRun, CurrentRun.CurrentRoom)')
check("no io -> status says so", str(list(L.eval("printed").values())[1]).startswith("file writing unavailable (no Lua io): printing to the console"))
state_lines = [v for v in L.eval("logs").values() if "HadesLive: State: " in str(v)]
ok_lines = bool(state_lines)
for v in state_lines:
    js = str(v).split("HadesLive: State: ", 1)[1]
    try: ok_lines = ok_lines and "\n" not in js and json.loads(js).get("seq") is not None
    except Exception: ok_lines = False
check("no io -> each state printed as one line of valid JSON", ok_lines, state_lines[:1])

# 6. no ModUtil and no print: mod quietly does nothing
L = game(load_modutil=False, with_print=False)
try: L.eval("load")(MOD)(); ok = True
except Exception as e: ok = False
check("no ModUtil + no print -> no error", ok and L.eval("HadesLive") is None)

# 7. a hook target missing -> skipped
L = game(); L.execute("RemoveTrait = nil; DoUnlockRoomExits = nil"); run_mod(L)
check("missing hooks skipped and logged", sum("skipping hook" in v for v in L.eval("logs").values()) == 2)

# 8. Pact of Punishment: discovered from game data, Heat from Cost / CostTable
L = game(); run_mod(L)
L.execute(r"""
  MetaUpgradeData = {
    EnemyDamageShrineUpgrade = { Cost = 1, MaxInvestment = 5 },
    BossDifficultyShrineUpgrade = { CostTable = { 1, 2, 3, 4 }, MaxInvestment = 4 },
    EnemySpeedShrineUpgrade = { Cost = 3, MaxInvestment = 2 },
    HealthMetaUpgrade = { Cost = 10 },            -- a mirror talent, not Pact
    WeirdShrineUpgrade = { MaxInvestment = 1 },   -- no cost info
  }
  GameState = { MetaUpgrades = { EnemyDamageShrineUpgrade = 3, BossDifficultyShrineUpgrade = 2,
                                 EnemySpeedShrineUpgrade = 0, HealthMetaUpgrade = 5 } }
  CurrentRun = { CurrentRoom = { Name = "A_Combat01" }, Hero = { Traits = {} } }
  StartRoom(CurrentRun, CurrentRun.CurrentRoom)
""")
pact = read_state().get("pact") or {}
conds = {c["name"]: c for c in pact.get("conditions", [])}
check("pact: only ranked ShrineUpgrades", set(conds) == {"EnemyDamageShrineUpgrade", "BossDifficultyShrineUpgrade"}, conds)
check("pact: flat cost heat", conds.get("EnemyDamageShrineUpgrade", {}).get("heat") == 3)
check("pact: cost table heat", conds.get("BossDifficultyShrineUpgrade", {}).get("heat") == 3)
check("pact: total heat", pact.get("heat") == 6, pact)
L.execute('GameState.MetaUpgrades.WeirdShrineUpgrade = 1; StartRoom(CurrentRun, CurrentRun.CurrentRoom)')
pact = read_state().get("pact") or {}
check("pact: unknown cost -> no wrong total", pact.get("heat") is None and len(pact["conditions"]) == 3, pact)
L.execute('MetaUpgradeData = nil; StartRoom(CurrentRun, CurrentRun.CurrentRoom)')
check("pact: missing game data is harmless", "pact" not in read_state() and read_state()["inRun"] is True)
L.execute('MetaUpgradeData = { EnemyDamageShrineUpgrade = { Cost = 1 } }; CurrentRun = nil; StartRoom(nil, nil)')
check("pact: sent in House / before a run", (read_state().get("pact") or {}).get("heat") == 3)

# 9. Heartbeat: game thread()/wait() simulated with coroutines; one step = one second
L = game()
L.execute(r"""
  threads = {}
  function thread(f, ...) local co = coroutine.create(f); threads[#threads+1] = co; coroutine.resume(co, ...) end
  function wait(t) coroutine.yield() end
  function step(n) for _ = 1, n or 1 do
    for i = #threads, 1, -1 do
      local co = threads[i]
      if coroutine.status(co) == "dead" then table.remove(threads, i) else coroutine.resume(co) end
    end end end
  function alive() local n = 0 for _, co in ipairs(threads) do if coroutine.status(co) ~= "dead" then n = n + 1 end end return n end
""")
run_mod(L)
L.execute('CurrentRun = { Money = 10, CurrentRoom = { Name = "A_Combat01" }, Hero = { Health = 80, MaxHealth = 100, Traits = {} } }; StartRoom(CurrentRun, CurrentRun.CurrentRoom)')
seq0 = read_state()["seq"]
check("heartbeat running after room start", L.eval("HadesLive.HeartbeatStatus") == "running")
L.execute("step(1)")
check("no change -> no write", read_state()["seq"] == seq0)
L.execute("CurrentRun.Hero.Health = 55; step(1)")
st = read_state()
check("health change written within a tick", st["health"] == 55 and st["reason"] == "Tick" and st["seq"] == seq0 + 1, st)
L.execute("step(5)")
st = read_state()
check("alive write at least every 5s", st["reason"] == "Alive" and st["seq"] == seq0 + 2, st)
L.execute("CurrentRun.Money = 99; step(1)")
check("money change written", read_state()["money"] == 99)
L.execute('StartRoom(CurrentRun, CurrentRun.CurrentRoom); StartRoom(CurrentRun, CurrentRun.CurrentRoom); step(2)')
check("only one heartbeat loop after several rooms", L.eval("alive()") == 1, L.eval("alive()"))
L.execute('io = { open = function() error("disk gone") end }; step(6)')
check("write errors don't kill the heartbeat", L.eval("alive()") == 1)
L2 = game(); L2.execute("thread = nil; wait = nil"); run_mod(L2)
L2.execute('CurrentRun = { CurrentRoom = { Name = "A" }, Hero = { Traits = {} } }; StartRoom(CurrentRun, CurrentRun.CurrentRoom)')
check("no thread/wait -> hooks still work", "unavailable" in L2.eval("HadesLive.HeartbeatStatus") and read_state()["reason"] == "StartRoom")

# 10. Heartbeat runs DURING a long room (StartRoom runs the whole encounter)
L = game()
L.execute(r"""
  threads = {}
  function thread(f, ...) local co = coroutine.create(f); threads[#threads+1] = co; coroutine.resume(co, ...) end
  function wait(t) coroutine.yield() end
  function step(n) for _ = 1, n or 1 do
    for i = #threads, 1, -1 do local co = threads[i]
      if coroutine.status(co) == "dead" then table.remove(threads, i) else coroutine.resume(co) end end end end
  function StartRoom(run, room) for _ = 1, 30 do wait(1) end end   -- a 30 s fight
""")
run_mod(L)
L.execute(r"""
  CurrentRun = { CurrentRoom = { Name = "A_Combat01" }, Hero = { Health = 80, MaxHealth = 100, Traits = {} } }
  thread(function() StartRoom(CurrentRun, CurrentRun.CurrentRoom) end)
  step(2); CurrentRun.Hero.Health = 40; step(2)
""")
st = read_state()
check("heartbeat live during the room's fight", st["health"] == 40 and st.get("heartbeat") == "running", st)
check("state carries a session id", isinstance(st.get("session"), str) and len(st["session"]) > 0, st.get("session"))
L.execute("step(40)")
check("one heartbeat after the room ends", L.eval("(function() local n=0 for _,c in ipairs(threads) do if coroutine.status(c)~='dead' then n=n+1 end end return n end)()") == 1)

# 11. A heartbeat whose wait() fails says so instead of claiming "running"
L = game()
L.execute(r"""
  threads = {}
  function thread(f, ...) local co = coroutine.create(f); threads[#threads+1] = co; coroutine.resume(co, ...) end
  function wait(t) error("engine refused") end
""")
run_mod(L)
L.execute('CurrentRun = { CurrentRoom = { Name = "A" }, Hero = { Traits = {} } }; StartRoom(CurrentRun, CurrentRun.CurrentRoom)')
check("dead heartbeat reported", str(L.eval("HadesLive.HeartbeatStatus")).startswith("stopped:"), L.eval("HadesLive.HeartbeatStatus"))
check("session id has no 'table:' prefix", "table" not in str(L.eval("HadesLive.Session")), L.eval("HadesLive.Session"))

# 12. 64-bit build: `io` hidden but reachable another way
def route_case(setup):
    L = game(); L.execute(setup); run_mod(L)
    L.execute('CurrentRun = { CurrentRoom = { Name = "A_Combat01" }, Hero = { Health = 7, MaxHealth = 9, Traits = {} } }; StartRoom(CurrentRun, CurrentRun.CurrentRoom)')
    return L
if os.path.exists(OUT): os.remove(OUT)
L = route_case("realio = io; io = nil")
check("io via package.loaded", os.path.exists(OUT) and read_state()["health"] == 7 and "via package.loaded" in str(list(L.eval("printed").values())[1]))
os.remove(OUT)
L = route_case("realio = io; io = nil; local reg = debug.getregistry(); package = nil")
check("io via registry", os.path.exists(OUT) and "via registry" in str(list(L.eval("printed").values())[1]))
os.remove(OUT)
L = route_case(r"""realio = io; io = nil; package.loaded.io = nil
  package.loadlib = function(dll, fn) if dll == "lua52.dll" and fn == "luaopen_io" then return function() return realio end end return nil, "not found" end""")
check("io via loadlib lua52.dll", os.path.exists(OUT) and "via loadlib lua52.dll" in str(list(L.eval("printed").values())[1]))
os.remove(OUT)
L = route_case('io = nil; package.loaded.io = nil; package.loadlib = function() error("loader exploded") end')
check("all routes fail safely", not os.path.exists(OUT) and "file writing unavailable" in str(L.eval("HadesLive.WriteStatus")))

w = max(len(n) for n,_,_ in results)
for n, ok, d in results: print(("PASS " if ok else "FAIL ") + n.ljust(w), "" if ok else d)
print(f"{sum(o for _,o,_ in results)}/{len(results)} passed")
sys.exit(0 if all(o for _,o,_ in results) else 1)
