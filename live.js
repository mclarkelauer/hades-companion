/* =========================================================================
   Hades Companion: live mode
   Reads the run state written by the HadesLive mod and drives the Oracle:
     - your boons, rarities, Pom levels, weapon and hammers come from the game
     - "Offered now" shows the current boon choice and, for each option,
       which Duos it would complete or open up (and what those still need)
   Sources, in order:
     1. Android app bridge: window.HadesBridge.readState()
     2. ?state=<url> query parameter (any URL serving state.json)
     3. ?demo=1 for fake data
   ========================================================================= */
"use strict";

const Live = (() => {
  const params = new URLSearchParams(location.search);
  const DEMO = params.has("demo");
  const STATE_URL = params.get("state");
  const bridge = window.HadesBridge || null;
  const POLL_MS = 1000;

  let enabled = true;
  let lastRaw = "";
  let lastState = null;
  let unmatched = new Map();       // internal name -> {rarity, level}

  /* --------------------- learned names (localStorage) -------------------- */
  const LS_KEY = "hc-learned-names";
  const IGN_KEY = "hc-ignored-names";
  const load = k => { try { return JSON.parse(localStorage.getItem(k) || "{}"); } catch { return {}; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
  let learned = load(LS_KEY);
  let ignored = load(IGN_KEY);

  const DAEDALA_IDS = new Set(DAEDALA.map(d => d.id));
  function resolve(name) {
    return learned[name] || NAME_MAP[name] || null;
  }

  /* ------------------------------ reading -------------------------------- */
  async function readRaw() {
    if (DEMO) return JSON.stringify(demoState());
    if (bridge) return bridge.readState();
    if (STATE_URL) {
      const r = await fetch(STATE_URL + (STATE_URL.includes("?") ? "&" : "?") + "t=" + Date.now(), { cache: "no-store" });
      return r.ok ? r.text() : "";
    }
    return "";
  }

  async function poll() {
    if (!enabled) return;
    let raw = "";
    try { raw = await readRaw(); } catch { raw = ""; }
    if (!raw) { setStatus(bridge || STATE_URL ? "waiting for game" : "manual", false); return; }
    if (raw === lastRaw) return;
    let s;
    try { s = JSON.parse(raw); } catch { return; }      // half-written file
    if (s.error) { setStatus(s.error, false); return; }
    lastRaw = raw;
    lastState = s;
    apply(s);
  }

  /* ------------------------------ version -------------------------------- */
  // "v0.1.5" from the Android app; plus "Hades Live modded v0.1.5" once the
  // mod has reported in (its version travels in every state file).
  const appVersion = (() => {
    try { return bridge && bridge.getAppVersion ? bridge.getAppVersion() : ""; } catch { return ""; }
  })();
  let modVersion = "";
  function renderVersion() {
    const line = $("#versionLine");
    if (!line) return;
    const parts = [];
    if (appVersion) parts.push(appVersion.startsWith("v") ? appVersion : "v" + appVersion);
    if (modVersion) parts.push("Hades Live modded " + modVersion);
    line.textContent = parts.length ? parts.join(" · ") : "Live boon oracle";
  }

  /* ------------------------------ applying ------------------------------- */
  function apply(s) {
    if (s.mod && s.mod !== modVersion) { modVersion = s.mod; renderVersion(); }
    if (!s.inRun) {
      setStatus("not in a run", true);
      renderOffer(null);
      return;
    }
    setStatus("live", true);

    if (s.weapon && WEAPON_MAP[s.weapon] && state.weapon !== WEAPON_MAP[s.weapon]) {
      state.weapon = WEAPON_MAP[s.weapon];
      weaponsLocked = true;
      updateWeapons();
      fillDaedalaLane();
    }

    const sel = new Set();
    const bonus = {};
    const dae = Object.fromEntries(Object.keys(state.daedala).map(w => [w, new Set()]));
    unmatched = new Map();

    for (const t of s.traits || []) {
      const id = resolve(t.name);
      if (id && BOON_BY_ID[id]) {
        sel.add(id);
        bonus[id] = {
          r: RARITY_INDEX[t.rarity] ?? 0,
          l: BOON_BY_ID[id].pom ? Math.min(Math.max(t.level || 1, 1), MAX_LEVEL) : 1,
        };
      } else if (id && DAEDALA_IDS.has(id)) {
        dae[DAEDALUS_BY_ID[id].weapon].add(id);
      } else if (id && DUO_BY_ID[id]) {
        // duo boons are derived from their parts; nothing to select
      } else if (id === "__ignore" || ignored[t.name]) {
        // aspects, keepsakes, etc.
      } else {
        unmatched.set(t.name, t);
      }
    }

    state.selected = sel;
    state.bonus = bonus;
    state.daedala = dae;
    syncDaedalaLane();
    refresh();
    renderOffer(s.offer);
    renderUnmatched();
  }

  /* --------------------------- offer + tree ------------------------------ */
  // For a candidate boon id, given the current selection:
  //   completes: duos not ready now that become ready with it
  //   opens:     duos it advances (fills a missing group) but that still need more
  function duoTree(id, sel) {
    const after = new Set(sel); after.add(id);
    const completes = [], opens = [];
    for (const duo of DUOS) {
      if (duoReady(duo, sel)) continue;
      const missingBefore = duo.req.filter(g => !groupMet(g, sel));
      if (!missingBefore.some(g => g.includes(id))) continue;
      if (duoReady(duo, after)) { completes.push(duo); continue; }
      const stillMissing = duo.req.filter(g => !groupMet(g, after));
      opens.push({ duo, needs: stillMissing });
    }
    return { completes, opens };
  }

  const nameOf = id => (BOON_BY_ID[id] || DUO_BY_ID[id] || DAEDALUS_BY_ID[id] || { name: id }).name;
  const iconOf = id => (BOON_BY_ID[id] || DUO_BY_ID[id] || DAEDALUS_BY_ID[id] || {}).icon;

  function renderOffer(offer) {
    const box = $("#offerSection");
    const list = $("#offerList");
    list.innerHTML = "";
    const opts = (offer && offer.options) || [];
    box.hidden = opts.length === 0;
    if (!opts.length) return;

    const sel = state.selected;
    for (const o of opts) {
      const id = resolve(o.name);
      const card = el("div", "offer-card");
      const rarity = (o.rarity || "").toLowerCase();
      const rColor = RARITY_COLOR[rarity] || "var(--ink-dim)";
      const god = id && BOON_BY_ID[id] ? GOD_BY_ID[BOON_BY_ID[id].god] : null;
      if (god) card.style.setProperty("--c", god.color);

      let head = `<div class="offer-head">`;
      if (id && iconOf(id)) head += `<img src="${iconSrc(iconOf(id))}" alt="">`;
      head += `<div class="offer-title"><b>${id ? nameOf(id) : o.name}</b>`;
      head += `<span class="offer-rarity" style="color:${rColor}">${o.rarity || ""}</span>`;
      if (o.replaces) head += `<span class="offer-note">replaces ${nameOf(resolve(o.replaces) || o.replaces)}</span>`;
      if (o.secondary) head += `<span class="offer-note">curse: ${o.secondary}</span>`;
      head += `</div></div>`;
      card.innerHTML = head;

      if (!id) {
        card.appendChild(el("p", "offer-empty", "Not matched yet. Pair it under Unmatched below."));
      } else if (DUO_BY_ID[id]) {
        card.appendChild(el("p", "offer-complete", "◆ Duo boon"));
      } else if (BOON_BY_ID[id]) {
        const { completes, opens } = duoTree(id, sel);
        if (!completes.length && !opens.length) {
          card.appendChild(el("p", "offer-empty", "No new Duos from this pick."));
        }
        for (const d of completes) {
          const row = el("div", "tree-row tree-complete");
          row.innerHTML = `<img src="${iconSrc(d.icon)}" alt=""><span>Completes <b>${d.name}</b></span>`;
          card.appendChild(row);
        }
        for (const { duo, needs } of opens) {
          const row = el("div", "tree-row tree-open");
          const need = needs.map(g => g.map(nameOf).join(" / ")).join("  +  ");
          row.innerHTML =
            `<img src="${iconSrc(duo.icon)}" alt="">` +
            `<span>Opens <b>${duo.name}</b><small>then needs: ${need}</small></span>`;
          card.appendChild(row);
        }
      }
      list.appendChild(card);
    }
  }

  /* ----------------------------- unmatched ------------------------------- */
  function renderUnmatched() {
    const box = $("#unmatchedSection");
    const list = $("#unmatchedList");
    list.innerHTML = "";
    box.hidden = unmatched.size === 0 && Object.keys(learned).length === 0;
    $("#unmatchedCount").textContent = unmatched.size;
    for (const [name] of unmatched) {
      const row = el("div", "um-row");
      const label = el("code", null, name);
      const pick = document.createElement("select");
      pick.innerHTML = `<option value="">Pair with…</option><option value="__ignore">Ignore (aspect, keepsake…)</option>` +
        `<optgroup label="Daedalus — ${WEAPON_BY_ID[state.weapon].name}">` +
        DAEDALA.filter(d => d.weapon === state.weapon).map(d => `<option value="${d.id}">${d.name}</option>`).join("") +
        `</optgroup>` +
        GODS.map(g => `<optgroup label="${g.name}">` +
          BOONS.filter(b => b.god === g.id).map(b => `<option value="${b.id}">${b.name}</option>`).join("") +
          `</optgroup>`).join("");
      pick.addEventListener("change", () => {
        if (!pick.value) return;
        if (pick.value === "__ignore") { ignored[name] = true; save(IGN_KEY, ignored); }
        else { learned[name] = pick.value; save(LS_KEY, learned); }
        lastRaw = ""; poll();
      });
      row.append(label, pick);
      list.appendChild(row);
    }
  }

  async function copyLearned() {
    const txt = JSON.stringify({ learned, ignored }, null, 1);
    try { await navigator.clipboard.writeText(txt); toast("Copied pairings"); }
    catch { prompt("Copy your pairings:", txt); }
  }

  /* ------------------------------ status --------------------------------- */
  function setStatus(text, ok) {
    const pill = $("#livePill");
    if (!pill) return;
    pill.textContent = enabled ? "● " + text : "❚❚ paused";
    pill.classList.toggle("ok", enabled && ok);
  }

  /* ------------------------------- demo ---------------------------------- */
  let demoStep = 0;
  function demoState() {
    if (Date.now() % 4000 < 1000) demoStep = (demoStep + 1) % 4;
    const base = [
      { name: "ZeusWeaponTrait", rarity: "Epic", level: 3 },
      { name: "PoseidonSecondaryTrait", rarity: "Rare", level: 1 },
      { name: "SwordCriticalParryTrait", level: 1 },
    ];
    const offers = [
      ["ArtemisWeaponTrait", "AthenaRushTrait", "DionysusRangedTrait"],
      ["AphroditeShoutTrait", "AresSecondaryTrait", "DemeterRangedTrait"],
      ["ZeusRushTrait", "ZeusShoutTrait", "ZeusLightningDebuff"],
      [],
    ][demoStep];
    return {
      inRun: true, mod: "demo", weapon: "SwordWeapon", health: 80, maxHealth: 100, traits: base,
      offer: offers.length ? { source: "Demo", options: offers.map((n, i) => ({ name: n, rarity: ["Common", "Rare", "Epic"][i] })) } : null,
    };
  }

  /* -------------------------------- init --------------------------------- */
  function init() {
    renderVersion();
    if (!bridge && !STATE_URL && !DEMO) { setStatus("manual", false); return; }
    $("#livePill").hidden = false;
    $("#livePill").addEventListener("click", () => {
      enabled = !enabled;
      if (enabled) { lastRaw = ""; poll(); } else setStatus("", false);
    });
    $("#btnCopyLearned").addEventListener("click", copyLearned);
    if (bridge && bridge.getStatePath) {
      const pathBtn = $("#btnStatePath");
      pathBtn.hidden = false;
      pathBtn.addEventListener("click", () => {
        const p = prompt("State file path on this device:", bridge.getStatePath());
        if (p) { bridge.setStatePath(p); lastRaw = ""; poll(); }
      });
    }
    poll();
    setInterval(poll, POLL_MS);
  }

  return { init, duoTree };
})();

document.addEventListener("DOMContentLoaded", () => setTimeout(Live.init, 0));
