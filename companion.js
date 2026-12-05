/* =========================================================================
   Hades Companion: run helpers on top of live mode
     - status strip: health, Death Defiance, money, region + chamber
     - unlock tree: which Legendaries / special boons an offer would unlock
     - gods this run: who you've met, the 4-god pool, Duos still in reach
     - hammer planner: owned / still possible / ruled out for your weapon
     - Pom advisor: which of your boons gains most from a Pom
   Uses TRAITS (traits.js, by internal name) and the Oracle's data/calcs.
   ========================================================================= */
"use strict";

const Companion = (() => {
  const REGIONS = { Tartarus: "Tartarus", Asphodel: "Asphodel", Elysium: "Elysium",
                    Styx: "Temple of Styx", Secrets: "Chaos", Surface: "Surface" };
  const HAMMER_SLOTS = 2;             // 3 with the Anvil of Fates
  const GOD_POOL = 4;                 // Olympians per run, Hermes not counted

  // Beowulf loads Cast boons under a different name; treat them as the base boon.
  const norm = n => String(n || "").replace(/^ShieldLoadAmmo_/, "");

  let owned = new Set();              // internal names of traits you have
  let lastRun = null;

  /* ---------------------------- details popup --------------------------- */
  function showTrait(name) {
    const t = TRAITS[name];
    const pop = $("#infoPop");
    if (!t || !pop) return;
    $("#infoIcon").hidden = true;
    $("#infoName").textContent = t.n;
    const godNames = t.g.map(g => (GOD_BY_ID[g] || { name: g[0].toUpperCase() + g.slice(1) }).name).join(" + ");
    $("#infoSub").textContent = (t.leg ? "Legendary · " : t.duo ? "Duo · " : "") + godNames;
    $("#infoDesc").textContent = t.d || "";
    const note = $("#infoNote");
    note.hidden = !t.x.length;
    note.textContent = t.x.length ? "Can't be taken with: " + t.x.map(traitName).join(", ") : "";
    const req = $("#infoReq");
    req.innerHTML = "";
    if (t.t) {
      const head = { one: "Needs one of:", two: "Needs two of:", each: "Needs one from each:" }[t.t];
      req.appendChild(el("p", "info-req-h", head));
      const groups = t.t === "each" ? t.r : [t.r];
      for (const g of groups) {
        const have = g.some(n => owned.has(n));
        const row = el("div", "info-req-row" + (have ? " have" : ""));
        row.innerHTML = `<span class="info-req-mark">${have ? "✓" : "○"}</span><span>` +
          g.map(n => owned.has(n) ? `<b>${traitName(n)}</b>` : traitName(n)).join(" / ") + `</span>`;
        req.appendChild(row);
      }
    }
    if (pop.matches(":popover-open")) pop.hidePopover();
    pop.showPopover();
  }
  const traitName = n => (TRAITS[n] && TRAITS[n].n) || n;

  /* ---------------------------- prerequisites --------------------------- */
  function satisfied(t, have) {
    if (!t.t) return true;
    if (t.t === "one") return t.r.some(n => have.has(n));
    if (t.t === "two") return t.r.filter(n => have.has(n)).length >= 2;
    if (t.t === "each") return t.r.every(g => g.some(n => have.has(n)));
    return false;
  }
  const blocked = (t, have) => t.x.some(n => have.has(n));

  // Non-Duo boons with prerequisites that picking `name` would make available
  // (Duos are already covered by the Oracle's tree).
  function unlocksFrom(name, removed) {
    name = norm(name);
    const after = new Set(owned); after.add(name);
    if (removed) after.delete(norm(removed));      // the boon this pick swaps out
    const out = [];
    for (const [k, t] of Object.entries(TRAITS)) {
      if (t.duo || !t.t || owned.has(k) || k === name) continue;
      if (satisfied(t, owned) || !satisfied(t, after) || blocked(t, after)) continue;
      out.push(k);
    }
    // Legendaries first, then by name
    return out.sort((a, b) => (TRAITS[b].leg - TRAITS[a].leg) || TRAITS[a].n.localeCompare(TRAITS[b].n));
  }

  // Rows appended to an offer card in live.js
  function unlockRows(name) {
    const rows = [];
    const t = TRAITS[norm(name)];
    if (t && t.x.some(n => owned.has(n))) {
      const r = el("div", "tree-row tree-warn");
      r.innerHTML = `<span>Can't be taken with your <b>${t.x.filter(n => owned.has(n)).map(traitName).join(", ")}</b></span>`;
      rows.push(r);
    }
    for (const k of unlocksFrom(name)) {
      const u = TRAITS[k];
      const oid = NAME_MAP[k];                 // Oracle boon: has an icon and the full popup
      const r = el("div", "tree-row tappable " + (u.leg ? "tree-legendary" : "tree-unlock"));
      r.style.anchorName = "--pop-unlock-" + k;
      r.innerHTML = (oid && BOON_BY_ID[oid] ? `<img src="${iconSrc(BOON_BY_ID[oid].icon)}" alt="">`
                                             : `<span class="tree-star">${u.leg ? "★" : "◇"}</span>`) +
        `<span>Unlocks <b>${u.n}</b>${u.leg ? " <em>★ Legendary</em>" : ""}` +
        `<small>${(oid && BOON_BY_ID[oid] && BOON_BY_ID[oid].desc) || u.d}</small></span>`;
      r.addEventListener("click", ev => {
        ev.stopPropagation();
        if (oid && BOON_BY_ID[oid]) { openPop(oid, r); if (u.leg) Live.markPopRarity("Legendary"); }
        else showTrait(k);
      });
      rows.push(r);
    }
    return rows;
  }

  /* ------------------------------ status strip -------------------------- */
  function renderStrip(s) {
    const strip = $("#statusStrip");
    if (!strip) return;
    if (!s || !s.inRun) { strip.hidden = !s; if (s) strip.innerHTML = `<span class="ss-house">In the House</span>`; return; }
    strip.hidden = false;
    const hp = s.health, max = s.maxHealth;
    const pct = hp != null && max ? Math.max(0, Math.min(100, hp / max * 100)) : null;
    const low = pct != null && pct <= 30;
    const dd = s.deathDefianceLeft;
    const region = REGIONS[s.biome] || s.biome || "";
    strip.innerHTML =
      (pct != null ? `<div class="ss-hp${low ? " low" : ""}" title="Health"><div class="ss-hp-fill" style="width:${pct}%"></div>` +
        `<span>${Math.ceil(hp)} / ${Math.round(max)}</span></div>` : "") +
      (dd != null ? `<span class="ss-dd" title="Death Defiance">${"♥".repeat(dd) || "—"}</span>` : "") +
      (s.money != null ? `<span class="ss-money" title="Obols">◎ ${Math.floor(s.money)}</span>` : "") +
      `<span class="ss-where">${(WEAPON_BY_ID[state.weapon] || {}).name ? WEAPON_BY_ID[state.weapon].name + " · " : ""}` +
      `${region}${s.depth != null ? " · Chamber " + s.depth : ""}</span>`;
  }

  /* ------------------------------ gods panel ---------------------------- */
  function godsOf(name) {
    const id = resolveId(name);
    if (id && BOON_BY_ID[id]) return [BOON_BY_ID[id].god];
    const t = TRAITS[norm(name)];
    return t && !t.duo ? t.g : [];
  }
  let resolveId = () => null;        // set by live.js

  function renderGods(s) {
    const box = $("#godsSection"), list = $("#godsList");
    if (!box) return;
    if (!s || !s.inRun) { box.hidden = true; return; }
    const counts = {};
    for (const t of s.traits || []) for (const g of godsOf(t.name)) counts[g] = (counts[g] || 0) + 1;   // boons per god
    const olympians = Object.keys(counts).filter(g => g !== "hermes" && GOD_BY_ID[g]);
    box.hidden = false;
    $("#godsCount").textContent = `${olympians.length} of ${GOD_POOL}`;
    list.innerHTML = "";
    const chips = el("div", "hc-god-chips");
    for (const g of Object.keys(counts).filter(g => GOD_BY_ID[g])) {
      const c = el("span", "hc-god-chip");
      c.style.setProperty("--c", GOD_BY_ID[g].color);
      c.textContent = `${GOD_BY_ID[g].name} ${counts[g]}`;
      chips.appendChild(c);
    }
    if (!chips.children.length) chips.appendChild(el("span", "empty-note", "No god boons yet."));
    list.appendChild(chips);
    if (olympians.length >= GOD_POOL) {
      list.appendChild(el("p", "god-note", "Your god pool is full: new gods are unlikely now except through a god's Keepsake."));
    }

    // Duos in reach: both gods met and not complete yet
    const sel = state.selected;
    const met = new Set(olympians);
    const haveDuo = new Set((s.traits || []).map(t => resolveId(t.name)).filter(id => id && DUO_BY_ID[id]));
    const open = DUOS.filter(d => !haveDuo.has(d.id));
    const inReach = open.filter(d => !duoReady(d, sel) && d.gods.every(g => met.has(g)));
    const oneAway = open.filter(d => !duoReady(d, sel) && d.gods.filter(g => met.has(g)).length === 1);
    const ready = open.filter(d => duoReady(d, sel));
    const mineDuos = DUOS.filter(d => haveDuo.has(d.id));
    const section = (title, duos, line) => {
      if (!duos.length) return;
      list.appendChild(el("p", "info-req-h god-h", title));
      for (const d of duos) {
        const row = el("div", "tree-row tappable tree-open");
        row.innerHTML = `<img src="${iconSrc(d.icon)}" alt=""><span><b>${d.name}</b><small>${line(d)}</small></span>`;
        row.addEventListener("click", () => Live.showInfo(d.id));
        list.appendChild(row);
      }
    };
    section("Your Duos", mineDuos, d => d.effect);
    section("Duos available now", ready, () => "Ready: either god can offer it");
    section("Duos in reach", inReach, d => "needs " + d.req.filter(g => !groupMet(g, sel)).map(Live.needText).join(" + "));
    if (olympians.length < GOD_POOL) {
      section("One more god away", oneAway.slice(0, 6), d =>
        "needs " + d.gods.filter(g => !met.has(g)).map(g => GOD_BY_ID[g].name).join(" + "));
    }
  }

  /* ----------------------------- hammer planner ------------------------- */
  function renderHammers(s) {
    const box = $("#hammerSection"), list = $("#hammerList");
    if (!box) return;
    if (!s || !s.inRun) { box.hidden = true; return; }
    box.hidden = false;
    const w = state.weapon;
    const mine = state.daedala[w] || new Set();
    const all = DAEDALA.filter(d => d.weapon === w);
    const ruledOut = new Map();
    for (const id of mine) for (const x of (DAEDALUS_BY_ID[id].excl || [])) if (!mine.has(x)) ruledOut.set(x, id);
    $("#hammerCount").textContent = `${mine.size} of ${HAMMER_SLOTS}`;
    list.innerHTML = "";
    const group = (title, items, cls, sub) => {
      if (!items.length) return;
      list.appendChild(el("p", "info-req-h god-h", title));
      const wrap = el("div", "hammer-chips");
      for (const d of items) {
        const c = el("button", "hammer-chip tappable " + cls);
        c.type = "button";
        c.innerHTML = `<img src="${iconSrc(d.icon)}" alt=""><span>${d.name}${sub ? `<small>${sub(d)}</small>` : ""}</span>`;
        c.addEventListener("click", () => Live.showInfo(d.id));
        wrap.appendChild(c);
      }
      list.appendChild(wrap);
    };
    group("Yours", all.filter(d => mine.has(d.id)), "have");
    group("Still possible", all.filter(d => !mine.has(d.id) && !ruledOut.has(d.id)), "");
    group("Ruled out", all.filter(d => ruledOut.has(d.id)), "out", d => "conflicts with " + DAEDALUS_BY_ID[ruledOut.get(d.id)].name);
    list.appendChild(el("p", "god-note", "2 hammers per run, 3 with the Anvil of Fates. Some hammers also depend on your weapon Aspect."));
  }

  /* ------------------------------ Pom advisor --------------------------- */
  const expected = st => ((st.min + st.max) / 2) * (st.hits || 1);
  function renderPom(s) {
    const box = $("#pomSection"), list = $("#pomList");
    if (!box) return;
    if (!s || !s.inRun) { box.hidden = true; return; }
    const cands = [...state.selected].filter(id => BOON_BY_ID[id].pom);
    box.hidden = cands.length === 0;
    list.innerHTML = "";
    if (!cands.length) return;
    const before = computeDamage();
    const rows = [];
    for (const id of cands) {
      const b = BOON_BY_ID[id];
      const cur = bonusOf(id);
      if (cur.l >= MAX_LEVEL) { rows.push({ id, gain: -1, text: "already at the calculator's level cap" }); continue; }
      const saved = cur.l;
      cur.l = saved + 1;
      const after = computeDamage();
      cur.l = saved;
      const parts = [];
      let best = 0;
      for (const slot of ["attack", "special", "cast"]) {
        const a = expected(before[slot]), z = expected(after[slot]);
        if (z > a + 0.05) {
          const pct = a > 0 ? (z - a) / a * 100 : 100;
          best = Math.max(best, pct);
          parts.push(`${slot[0].toUpperCase() + slot.slice(1)} ${fmt(a)} → ${fmt(z)} (+${fmt(pct)}%)`);
        }
      }
      if (!parts.length) {
        // utility or non-slot numbers (dash, call, revenge...): show the boon's own values
        for (const e of b.dmg || []) {
          const v0 = entryValue(e, cur.r, saved), v1 = entryValue(e, cur.r, saved + 1);
          if (v1 !== v0) parts.push(entryLine(e, v0) + " → " + fmt(v1));
        }
      }
      rows.push({ id, gain: best, text: parts.join(" · ") || "effect grows, no damage numbers to compare" });
    }
    rows.sort((x, y) => y.gain - x.gain);
    rows.forEach((r, i) => {
      const b = BOON_BY_ID[r.id];
      const row = el("div", "tree-row tappable pom-row" + (i === 0 && r.gain > 0 ? " pom-best" : ""));
      row.style.anchorName = "--pop-pom-" + r.id;
      row.innerHTML = `<img src="${iconSrc(b.icon)}" alt=""><span><b>${b.name}</b> <em>Lv ${bonusOf(r.id).l}</em>` +
        `<small>${r.text}</small></span>`;
      row.addEventListener("click", () => openPop(r.id, row));
      list.appendChild(row);
    });
  }

  /* ------------------------------- entry --------------------------------- */
  // The strip updates every time; the panels only when boons, levels, weapon
  // or hammers changed (so a popup opened from a panel isn't knocked closed).
  function update(s, resolver, changed) {
    if (resolver) resolveId = resolver;
    lastRun = s;
    owned = new Set(((s && s.inRun && s.traits) || []).map(t => norm(t.name)));
    renderStrip(s);
    if (changed) {
      renderGods(s);
      renderHammers(s);
      renderPom(s);
    }
  }

  // Remember which helper sections you collapsed (per device).
  document.addEventListener("DOMContentLoaded", () => {
    for (const d of document.querySelectorAll("details[data-key]")) {
      const k = "hc-open-" + d.dataset.key;
      try { const v = localStorage.getItem(k); if (v !== null) d.open = v === "1"; } catch {}
      d.addEventListener("toggle", () => { try { localStorage.setItem(k, d.open ? "1" : "0"); } catch {} });
    }
  });

  return { update, unlockRows, unlocksFrom, showTrait, norm, traitName };
})();
