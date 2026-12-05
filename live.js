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
    const n = Companion.norm(name);     // Beowulf: ShieldLoadAmmo_X -> X
    return learned[name] || learned[n] || NAME_MAP[n] || null;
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

  // Every update, whether polled here or pushed by the Android app, lands here.
  let lastUpdateAt = 0;            // when the content last changed (ms)
  let lastReason = "";
  function ingest(raw) {
    if (!enabled) return;
    if (!raw) {
      // Nothing to read. Only say "waiting" if nothing has ever arrived; an
      // empty read must not override updates the Android app is pushing.
      if (!lastUpdateAt) setStatus(bridge || STATE_URL ? "waiting for game" : "manual", false);
      return;
    }
    if (raw === lastRaw) return;
    let s;
    try { s = JSON.parse(raw); } catch { return; }      // half-written file; next read gets it
    if (s.error) { setStatus(s.error, false); return; }
    lastRaw = raw;
    lastState = s;
    lastUpdateAt = Date.now();
    lastReason = s.reason || "";
    apply(s);
  }

  async function poll() {
    if (!enabled) return;
    let raw = "";
    try { raw = await readRaw(); } catch { raw = ""; }
    ingest(raw);
  }

  // Called by the Android app whenever the state file changes on disk.
  function push(raw) { try { ingest(raw); } catch (e) { console.error(e); } }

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
  // Signature of what's on screen, so updates that change nothing visible
  // (room cleared, money) don't redraw and knock an open popup closed.
  let shownSig = "";

  function apply(s) {
    if (s.mod && s.mod !== modVersion) { modVersion = s.mod; renderVersion(); }
    renderPact(s.pact);
    if (!s.inRun) {
      // In the House (or before a save loads): last run's boons are history.
      setStatus("in the House", true);
      renderOffer(null);
      if (state.selected.size || Object.values(state.daedala).some(d => d.size)) {
        state.selected = new Set();
        state.bonus = {};
        state.daedala = Object.fromEntries(Object.keys(state.daedala).map(w => [w, new Set()]));
        syncDaedalaLane();
        refresh();
      }
      shownSig = "";
      unmatched = new Map();
      renderUnmatched();
      Companion.update(s, resolve, true);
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

    const sig = JSON.stringify([state.weapon, [...sel].sort(), bonus,
      Object.entries(dae).map(([w, set]) => [w, [...set].sort()])]);
    const changed = sig !== shownSig;
    if (changed) {
      shownSig = sig;
      state.selected = sel;
      state.bonus = bonus;
      state.daedala = dae;
      syncDaedalaLane();
      refresh();
    }
    Companion.update(s, resolve, changed);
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

  // Short text for any id: a boon's description, a Duo's effect, a hammer's description.
  const descOf = id => {
    if (BOON_BY_ID[id]) return BOON_BY_ID[id].desc || "";
    if (DUO_BY_ID[id]) return DUO_BY_ID[id].effect || "";
    if (DAEDALUS_BY_ID[id]) return DAEDALUS_BY_ID[id].desc || "";
    return "";
  };

  // Tap anything with an id to see what it does: boons get the Oracle's full
  // popup (rarity, level, damage, Duos); Duos and hammers get the info popup.
  function showDetails(id, anchorEl) {
    if (BOON_BY_ID[id]) { openPop(id, anchorEl); return; }
    showInfo(id);
  }

  function showInfo(id) {
    const pop = $("#infoPop");
    const duo = DUO_BY_ID[id], hammer = DAEDALUS_BY_ID[id];
    if (!pop || !(duo || hammer)) return;
    $("#infoIcon").hidden = false;
    $("#infoIcon").src = iconSrc(iconOf(id));
    $("#infoName").textContent = nameOf(id);
    $("#infoSub").textContent = duo
      ? "Duo · " + duo.gods.map(g => (GOD_BY_ID[g] || { name: g }).name).join(" + ")
      : "Daedalus Hammer · " + (WEAPON_BY_ID[hammer.weapon] || { name: hammer.weapon }).name;
    $("#infoDesc").textContent = descOf(id);
    const note = $("#infoNote");
    note.textContent = duo && duo.note ? duo.note : "";
    note.hidden = !(duo && duo.note);
    const req = $("#infoReq");
    req.innerHTML = "";
    if (duo) {
      req.appendChild(el("p", "info-req-h", "Needs one from each:"));
      for (const group of duo.req) {
        const have = group.some(b => state.selected.has(b));
        const row = el("div", "info-req-row" + (have ? " have" : ""));
        row.innerHTML = `<span class="info-req-mark">${have ? "✓" : "○"}</span>` +
          `<span>${group.map(b => state.selected.has(b) ? `<b>${nameOf(b)}</b>` : nameOf(b)).join(" / ")}</span>`;
        req.appendChild(row);
      }
    }
    if (pop.matches(":popover-open")) pop.hidePopover();
    pop.showPopover();
  }

  /* --------------------------- Pact / Heat ------------------------------ */
  // "EnemyDamageShrineUpgrade" -> "Enemy Damage" when we don't know its name.
  const pactName = n => (PACT_INFO[n] && PACT_INFO[n].name) ||
    n.replace(/ShrineUpgrade$/, "").replace(/([a-z])([A-Z])/g, "$1 $2");

  let shownPactSig = null;
  function renderPact(pact) {
    const sig = JSON.stringify(pact || null);
    if (sig === shownPactSig) return;
    shownPactSig = sig;
    const box = $("#pactSection");
    const list = $("#pactList");
    list.innerHTML = "";
    const conds = (pact && pact.conditions) || [];
    box.hidden = !pact;
    if (!pact) return;
    const heat = pact.gameHeat ?? pact.heat;
    $("#pactHeat").textContent = heat != null ? `Heat ${heat}` : "";
    if (!conds.length) { list.appendChild(el("span", "empty-note", "No Heat this run.")); return; }
    for (const c of conds) {
      const chip = el("button", "pact-chip tappable");
      chip.type = "button";
      const pips = c.max ? "●".repeat(c.rank) + "○".repeat(Math.max(0, c.max - c.rank)) : "rank " + c.rank;
      chip.innerHTML = `<b>${pactName(c.name)}</b><span class="pact-pips">${pips}</span>` +
        (c.heat != null ? `<span class="pact-cost">+${c.heat}</span>` : "");
      chip.addEventListener("click", () => showPactInfo(c));
      list.appendChild(chip);
    }
  }

  function showPactInfo(c) {
    const pop = $("#infoPop");
    const info = PACT_INFO[c.name];
    $("#infoIcon").removeAttribute("src");
    $("#infoIcon").hidden = true;
    $("#infoName").textContent = pactName(c.name);
    $("#infoSub").textContent = `Pact of Punishment · rank ${c.rank}${c.max ? " of " + c.max : ""}` +
      (c.heat != null ? ` · +${c.heat} Heat` : "");
    $("#infoDesc").textContent = info ? info.desc : "No description yet for this condition.";
    const note = $("#infoNote");
    note.textContent = c.name;            // internal name, handy for fixing names
    note.hidden = false;
    $("#infoReq").innerHTML = "";
    if (pop.matches(":popover-open")) pop.hidePopover();
    pop.showPopover();
  }

  let shownOfferSig = "";
  function renderOffer(offer) {
    const box = $("#offerSection");
    const list = $("#offerList");
    const opts = (offer && offer.options) || [];
    // Same offer, same boons: leave the cards alone (keeps a popup anchored).
    const sig = JSON.stringify([opts, [...state.selected].sort()]);
    if (sig === shownOfferSig) return;
    shownOfferSig = sig;
    list.innerHTML = "";
    box.hidden = opts.length === 0;
    if (!opts.length) return;

    const sel = state.selected;
    opts.forEach((o, i) => {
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

      if (id && descOf(id)) card.appendChild(el("p", "offer-desc", descOf(id)));

      if (id) {
        card.classList.add("tappable");
        card.style.anchorName = "--pop-offer-" + i;
        card.addEventListener("click", ev => {
          if (ev.target.closest(".tree-row")) return;   // rows open their own Duo
          showDetails(id, card);
        });
      }

      const tr = TRAITS[Companion.norm(o.name)];
      if (!id && tr) {
        card.querySelector(".offer-title b").textContent = tr.n;
        if (tr.d) card.appendChild(el("p", "offer-desc", tr.d));
        card.classList.add("tappable");
        card.addEventListener("click", ev => { if (!ev.target.closest(".tree-row")) Companion.showTrait(Companion.norm(o.name)); });
      } else if (!id) {
        card.appendChild(el("p", "offer-empty", "Not matched yet. Pair it under Unmatched below."));
      } else if (DUO_BY_ID[id]) {
        card.appendChild(el("p", "offer-complete", "◆ Duo boon"));
      } else if (BOON_BY_ID[id]) {
        const { completes, opens } = duoTree(id, sel);
        if (!completes.length && !opens.length) {
          card.appendChild(el("p", "offer-empty", "No new Duos from this pick."));
        }
        const addRow = (cls, duo, html) => {
          const row = el("div", "tree-row tappable " + cls);
          row.innerHTML = `<img src="${iconSrc(duo.icon)}" alt="">` + html;
          row.addEventListener("click", () => showInfo(duo.id));
          card.appendChild(row);
        };
        for (const d of completes) addRow("tree-complete", d, `<span>Completes <b>${d.name}</b><small>${d.effect}</small></span>`);
        for (const { duo, needs } of opens) {
          const need = needs.map(g => g.map(nameOf).join(" / ")).join("  +  ");
          addRow("tree-open", duo, `<span>Opens <b>${duo.name}</b><small>then needs: ${need}</small></span>`);
        }
      }
      for (const row of Companion.unlockRows(o.name)) card.appendChild(row);
      list.appendChild(card);
    });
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
  // "● live · 4s · AddTrait": how long since the game last sent something,
  // and why. If this keeps counting up while you play, the game isn't sending;
  // if it resets but the screen doesn't change, the app isn't applying it.
  let statusText = "", statusOk = false;
  function ago(ms) {
    const s = Math.round(ms / 1000);
    return s < 60 ? s + "s" : s < 3600 ? Math.round(s / 60) + "m" : Math.round(s / 3600) + "h";
  }
  function renderStatus() {
    const pill = $("#livePill");
    if (!pill) return;
    let t = enabled ? "● " + statusText : "❚❚ paused";
    if (enabled && lastUpdateAt) t += " · " + ago(Date.now() - lastUpdateAt) + (lastReason ? " · " + lastReason : "");
    pill.textContent = t;
    // The mod checks in at least every 5 s; much longer means it has stopped.
    const stale = enabled && statusOk && lastUpdateAt && Date.now() - lastUpdateAt > 10000;
    pill.classList.toggle("ok", enabled && statusOk && !stale);
    pill.classList.toggle("stale", !!stale);
  }
  function setStatus(text, ok) {
    statusText = text; statusOk = ok;
    renderStatus();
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
    document.body.classList.add("live-mode");
    poll();
    setInterval(poll, POLL_MS);
    setInterval(renderStatus, 1000);
  }

  return { init, duoTree, push, showInfo };
})();

document.addEventListener("DOMContentLoaded", () => setTimeout(Live.init, 0));
