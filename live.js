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
  let lastSession = null, lastSeq = -1;
  let lastReason = "";
  // writtenAt: when the state was written (ms since epoch). The Android app
  // passes the file's last-modified time; otherwise the mod's own clock if
  // the game had one; receive time only as a last resort (demo, ?state=).
  function ingest(raw, writtenAt) {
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
    // Two readers (Android push + page poll) can deliver out of order: never
    // go back to an older write from the same game session.
    // A big jump backwards is a game restart that happened to reuse the id
    // (the push/poll race only ever swaps writes a few apart).
    if (s.session && s.session === lastSession && typeof s.seq === "number" &&
        s.seq <= lastSeq && s.seq >= lastSeq - 20) return;
    if (s.session) { lastSession = s.session; lastSeq = typeof s.seq === "number" ? s.seq : -1; }
    lastRaw = raw;
    lastState = s;
    lastUpdateAt = writtenAt > 0 ? writtenAt
      : typeof s.time === "number" ? s.time * 1000
      : Date.now();
    lastReason = s.reason || "";
    apply(s);
  }

  async function poll() {
    if (!enabled) return;
    let raw = "";
    try { raw = await readRaw(); } catch { raw = ""; }
    let writtenAt = 0;
    try { if (bridge && bridge.getStateModified) writtenAt = Number(bridge.getStateModified()) || 0; } catch {}
    ingest(raw, writtenAt);
  }

  // Called by the Android app whenever the state file changes on disk.
  function push(raw, writtenAt) { try { ingest(raw, Number(writtenAt) || 0); } catch (e) { console.error(e); } }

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

    if (s.weapon && WEAPON_MAP[s.weapon]) {
      const w = WEAPON_MAP[s.weapon];
      const switched = state.weapon !== w;
      state.weapon = w;
      if (switched || !weaponsLocked) {
        weaponsLocked = true;            // the game decides; lock even if it's the default (Sword)
        updateWeapons();
        if (switched) fillDaedalaLane();
      }
      document.body.classList.add("weapon-locked");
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

    const allTraits = (s.traits || []).map(t => `${t.name}:${t.level || 1}:${t.rarity || ""}`).sort();
    const sig = JSON.stringify([state.weapon, [...sel].sort(), bonus,
      Object.entries(dae).map(([w, set]) => [w, [...set].sort()]), allTraits]);
    ownedSig = JSON.stringify(allTraits);
    ownedDuoIds = new Set((s.traits || []).map(t => resolve(t.name)).filter(x => x && DUO_BY_ID[x]));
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
  // The owned boon a pick would swap out: what the game says, else the boon
  // you hold in the same slot (Attack, Special, Cast, Dash, Call).
  const SWAP_SLOTS = new Set(["attack", "special", "cast", "dash", "call"]);
  function replacedBy(id, offer) {
    const r = offer && offer.replaces ? resolve(offer.replaces) : null;
    if (r && state.selected.has(r)) return r;
    const slot = BOON_BY_ID[id] && BOON_BY_ID[id].slot;
    if (!SWAP_SLOTS.has(slot)) return null;
    for (const x of state.selected) if (x !== id && BOON_BY_ID[x].slot === slot) return x;
    return null;
  }

  // For a candidate boon id, given the current selection (and the boon it
  // would replace, if any):
  //   completes: duos not ready now that become ready with it
  //   opens:     duos it advances but that still need more
  //   breaks:    duos ready now that the swap would take out of reach
  function duoTree(id, sel, replaced) {
    const after = new Set(sel); after.add(id);
    if (replaced) after.delete(replaced);
    const completes = [], opens = [], breaks = [];
    for (const duo of DUOS) {
      if (replaced && duoReady(duo, sel) && !duoReady(duo, after) && !ownedDuoIds.has(duo.id)) { breaks.push(duo); continue; }
      if (duoReady(duo, sel)) continue;
      const missingBefore = duo.req.filter(g => !groupMet(g, sel));
      if (!missingBefore.some(g => g.includes(id))) continue;
      if (duoReady(duo, after)) { completes.push(duo); continue; }
      const stillMissing = duo.req.filter(g => !groupMet(g, after));
      opens.push({ duo, needs: stillMissing });
    }
    return { completes, opens, breaks };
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
  let ownedSig = "";                 // all owned traits; set in apply()
  let ownedDuoIds = new Set();
  function renderOffer(offer) {
    const box = $("#offerSection");
    const list = $("#offerList");
    const opts = (offer && offer.options) || [];
    // Same offer, same boons: leave the cards alone (keeps a popup anchored).
    const sig = JSON.stringify([opts, [...state.selected].sort(), ownedSig]);
    if (sig === shownOfferSig) return;
    shownOfferSig = sig;
    list.innerHTML = "";
    box.hidden = opts.length === 0;
    if (!opts.length) return;

    const sel = state.selected;
    opts.forEach((o, i) => {
      const id = resolve(o.name);
      const tr = TRAITS[Companion.norm(o.name)];
      const card = el("div", "offer-card");
      const rarity = (o.rarity || "").toLowerCase();
      const rColor = RARITY_COLOR[rarity] || "var(--ink-dim)";
      const god = id && BOON_BY_ID[id] ? GOD_BY_ID[BOON_BY_ID[id].god] : null;
      if (god) card.style.setProperty("--c", god.color);

      const title = id ? nameOf(id) : tr ? tr.n : o.name;
      let head = `<div class="offer-head">`;
      if (id && iconOf(id)) head += `<img src="${iconSrc(iconOf(id))}" alt="">`;
      head += `<div class="offer-title"><b>${title}</b>`;
      head += `<span class="offer-rarity" style="color:${rColor}">${o.rarity || ""}</span>`;
      if (o.replaces && !(id && BOON_BY_ID[id])) head += `<span class="offer-note">replaces ${nameOf(resolve(o.replaces) || o.replaces)}</span>`;
      if (o.secondary) head += `<span class="offer-note">curse: ${o.secondary}</span>`;
      head += `</div></div>`;
      card.innerHTML = head;

      // What picking this does, strongest first: one verdict line per card.
      const swapped = id && BOON_BY_ID[id] ? replacedBy(id, o) : null;
      const tree = id && BOON_BY_ID[id] ? duoTree(id, sel, swapped) : { completes: [], opens: [], breaks: [] };
      const swappedName = swapped ? (((lastState && lastState.traits) || []).find(t => resolve(t.name) === swapped) || {}).name || null : null;
      const unlocks = Companion.unlocksFrom(o.name, swappedName);
      const legend = unlocks.filter(k => TRAITS[k].leg);
      let verdict = null;
      if (tree.breaks.length) verdict = ["v-breaks", `⚠ Replaces ${nameOf(swapped)}: loses ${tree.breaks.map(d => d.name).join(" & ")}`];
      else if (id && DUO_BY_ID[id]) verdict = ["v-duo", "◆ Duo boon"];
      else if (tree.completes.length) verdict = ["v-duo", "◆ Completes " + tree.completes.map(d => d.name).join(" & ")];
      else if (legend.length) verdict = ["v-legendary", "★ Unlocks " + legend.map(k => TRAITS[k].n).join(" & ")];
      else if (unlocks.length) verdict = ["v-unlock", "◇ Unlocks " + unlocks.map(k => TRAITS[k].n).join(", ")];
      else if (tree.opens.length) verdict = ["v-opens", `Opens ${tree.opens.length} Duo${tree.opens.length > 1 ? "s" : ""}`];
      if (verdict) card.appendChild(el("p", "offer-verdict " + verdict[0], verdict[1]));
      // A swap not already named by a warning: say what goes, plainly.
      if (swapped && !tree.breaks.length) {
        const b = bonusOf(swapped);
        card.appendChild(el("p", "offer-swap", `Replaces your ${nameOf(swapped)} (${RARITIES[b.r] || "common"}, Lv ${b.l})`));
      }

      const desc = descOf(id) || (tr && tr.d) || "";
      if (desc) card.appendChild(el("p", "offer-desc", desc));
      if (!id && !tr) card.appendChild(el("p", "offer-empty", "Unknown boon: the app doesn't have details for it yet."));

      // Tap the card for details, at the rarity on offer.
      if (id && BOON_BY_ID[id]) {
        card.classList.add("tappable");
        card.style.anchorName = "--pop-offer-" + i;
        card.addEventListener("click", ev => {
          if (ev.target.closest(".tree-row, .tree-toggle")) return;
          if (!state.selected.has(id)) { state.bonus[id] = { r: RARITY_INDEX[o.rarity] ?? 0, l: 1 }; previewBonusId = id; }
          openPop(id, card);
          markPopRarity(o.rarity);
        });
      } else if (id) {
        card.classList.add("tappable");
        card.addEventListener("click", ev => { if (!ev.target.closest(".tree-row, .tree-toggle")) showDetails(id, card); });
      } else if (tr) {
        card.classList.add("tappable");
        card.addEventListener("click", ev => { if (!ev.target.closest(".tree-row, .tree-toggle")) Companion.showTrait(Companion.norm(o.name)); });
      }

      // Detail rows: completed Duos and unlocks always shown; "opens" folded away.
      const addRow = (parent, cls, duo, html) => {
        const row = el("div", "tree-row tappable " + cls);
        row.innerHTML = `<img src="${iconSrc(duo.icon)}" alt="">` + html;
        row.addEventListener("click", () => showInfo(duo.id));
        parent.appendChild(row);
      };
      for (const d of tree.completes) addRow(card, "tree-complete", d, `<span>Completes <b>${d.name}</b><small>${d.effect}</small></span>`);
      for (const row of Companion.unlockRows(o.name)) card.appendChild(row);
      if (tree.opens.length) {
        const fold = el("div", "tree-fold");
        const toggle = el("button", "tree-toggle tappable", `Opens ${tree.opens.length} Duo${tree.opens.length > 1 ? "s" : ""} ▸`);
        toggle.type = "button";
        const rows = el("div", "tree-fold-rows");
        rows.hidden = true;
        for (const { duo, needs } of tree.opens) {
          addRow(rows, "tree-open", duo, `<span>${duo.name}<small>then needs ${needs.map(needText).join(" + ")}</small></span>`);
        }
        toggle.addEventListener("click", ev => {
          ev.stopPropagation();
          rows.hidden = !rows.hidden;
          toggle.textContent = toggle.textContent.replace(/[▸▾]$/, rows.hidden ? "▸" : "▾");
        });
        fold.append(toggle, rows);
        card.appendChild(fold);
      }
      list.appendChild(card);
    });
  }

  // An offer's rarity is a preview only: drop it when its popup closes.
  let previewBonusId = null;
  document.addEventListener("DOMContentLoaded", () => {
    const pop = $("#boonPop");
    if (pop) pop.addEventListener("toggle", e => {
      if (e.newState === "closed" && previewBonusId && !state.selected.has(previewBonusId)) delete state.bonus[previewBonusId];
      if (e.newState === "closed") previewBonusId = null;
    });
  });

  // "any Athena boon" when a requirement is a whole god's list, else "A / B".
  function needText(group) {
    const gods = new Set(group.map(id => BOON_BY_ID[id] && BOON_BY_ID[id].god));
    if (gods.size === 1 && group.length >= 4) {
      const g = GOD_BY_ID[[...gods][0]];
      if (g) return `any ${g.name} boon`;
    }
    return group.map(nameOf).join(" / ");
  }

  // In live mode the popup shows the rarity, not an editor. Legendary and Duo
  // aren't in the calculator's rarity list, so they get a plain tag.
  function markPopRarity(rarityName) {
    const pop = $("#boonPop");
    const special = /legendary|duo/i.test(rarityName || "");
    pop.classList.toggle("pop-special-rarity", special);
    let tag = $("#popRarityTag");
    if (!tag) { tag = el("span", "pop-rarity-tag"); tag.id = "popRarityTag"; $("#popRarity").after(tag); }
    tag.textContent = special ? rarityName : "";
    tag.style.color = RARITY_COLOR[(rarityName || "").toLowerCase()] || "";
  }

  /* ----------------------------- unmatched ------------------------------- */
  let shownUnmatchedSig = null;
  function renderUnmatched() {
    // Rebuild only when something about it changed, so an open pairing
    // menu isn't destroyed by the next heartbeat.
    const sig = JSON.stringify([[...unmatched.keys()].sort(), learned, ignored, state.weapon]);
    if (sig === shownUnmatchedSig) return;
    shownUnmatchedSig = sig;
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
        if (lastState) apply(lastState);          // re-read would be dropped as "not newer"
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
  // When the data was written, for old data: "9:41 PM", "Yesterday 9:41 PM", "Dec 3, 9:41 PM".
  function whenText(ms) {
    const d = new Date(ms), now = new Date();
    const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const days = Math.round((day(now) - day(d)) / 86400000);
    if (days === 0) return time;
    if (days === 1) return "Yesterday " + time;
    return d.toLocaleDateString([], { month: "short", day: "numeric" }) + ", " + time;
  }

  // The mod checks in at least every 5 s while the game runs.
  const STALE_MS = 10000, OLD_MS = 120000;
  function renderStatus() {
    const pill = $("#livePill");
    if (!pill) return;
    const age = lastUpdateAt ? Date.now() - lastUpdateAt : 0;
    const stale = enabled && statusOk && lastUpdateAt && age > STALE_MS;
    const old = stale && age > OLD_MS;
    let t;
    if (!enabled) t = "❚❚ paused";
    else if (old) t = "● Old data · last update " + whenText(lastUpdateAt);
    else if (stale) t = "● No update for " + ago(age);
    else t = "● " + statusText + (lastUpdateAt ? " · " + ago(age) : "") + (lastReason ? " · " + lastReason : "");
    pill.textContent = t;
    pill.classList.toggle("ok", enabled && statusOk && !stale);
    pill.classList.toggle("stale", !!stale);
    document.body.classList.toggle("old-data", !!old);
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
        const custom = bridge.getCustomPath ? bridge.getCustomPath() : "";
        const now = bridge.getStatePath();
        const p = prompt(
          (custom ? "Using your path." : "Automatic: reading the newest state file.") +
          "\nNow reading: " + now +
          "\n\nEnter a path to always read that file, or leave empty for automatic:", custom);
        if (p === null) return;                          // cancelled
        const next = p.trim();
        if (next === custom) return;                     // unchanged: don't pin anything
        bridge.setStatePath(next);                       // "" = back to automatic
        lastRaw = ""; lastSeq = -1; poll();
        toast(next ? "Reading " + next : "Back to automatic");
      });
    }
    document.body.classList.add("live-mode");
    // Any popup opened from elsewhere starts without a Legendary/Duo tag;
    // offer cards set their own rarity right after opening.
    const baseOpenPop = openPop;
    openPop = function (id, anchor) { baseOpenPop(id, anchor); markPopRarity(""); };
    // Live layout: the decision (offers) and your boons come first; the
    // damage calculator moves below them and shrinks to one tappable row.
    const page = document.querySelector(".page");
    const sel = document.querySelector(".sel-section");
    if (page && sel) { page.prepend(sel); page.prepend($("#offerSection")); }
    const dp = $("#dmgpanel");
    if (dp) dp.addEventListener("click", ev => {
      if (ev.target.closest(".dp-toggle, .dp-breakdown")) return;
      dp.classList.toggle("expanded");
    });
    poll();
    setInterval(poll, POLL_MS);
    setInterval(renderStatus, 1000);
  }

  return { init, duoTree, push, showInfo, markPopRarity, needText };
})();

document.addEventListener("DOMContentLoaded", () => setTimeout(Live.init, 0));
