// Thèmes + gacha (mêmes règles que l'appli Android, ui/Gacha.kt) :
// - chaque appui sur la moyenne générale = un tirage ;
// - raretés du gacha : Commun 1 %, Rare 0,1 %, Épique 0,03 %, Secret 0,001 % (par thème manquant) ;
// - pas de doublons ; garantie Rare/Épique tous les 600 tirages (0,7 % de chance d'un Secret à la place) ;
// - ON FIRE : appuis d'affilée (moins de 5 s d'écart) → ×2 tous les 1000 appuis, ×5 maximum.
// État local (IndexedDB chiffré), comme sur Android ; seul un résumé part au serveur (/me/profile).
// Les thèmes de la boutique sont ceux achetés en Scoins (serveur).

import { post } from "./api.js";
import { el } from "./dom.js";
import { actions, registry, state } from "./state.js";
import { THEMES } from "./themes-data.js";
import * as vault from "./vault.js";

const PROB = { COMMUN: 0.01, RARE: 0.001, EPIQUE: 0.0003, LEGENDAIRE: 0.0001, SECRET: 0.00001 };
const RARITY = {
  COMMUN: { label: "Commun", color: "#9E9E9E", pct: "1 %" },
  RARE: { label: "Rare", color: "#2F80ED", pct: "0,1 %" },
  EPIQUE: { label: "Épique", color: "#9B51E0", pct: "0,03 %" },
  LEGENDAIRE: { label: "Légendaire", color: "#F2B01E", pct: "boutique" },
  SECRET: { label: "Secret", color: "#FF4FD8", pct: "0,001 %" },
};
const PITY_LIMIT = 600;
const SECRET_IN_PITY = 0.007;
const FIRE_STEP = 1000;
const FIRE_MAX = 5;
const FIRE_TIMEOUT = 5000;

const SEEDS = {
  1: ["#3355CC", "#7A5279", "#B4C5FF", "#DEBCDF"],
  2: ["#6B4EBF", "#984061", "#D0BCFF", "#FFB0C8"],
  3: ["#2E7D4F", "#3B6470", "#96D5A9", "#A3CDDA"],
  4: ["#B3541E", "#6D5E0F", "#FFB691", "#DBC66E"],
  5: ["#B0306A", "#7C5635", "#FFB0CA", "#F0BC95"],
};
const FONT = {
  copie: "hand", terminal: "mono", journal: "serif", mamie: "hand", noir: "type", trader: "mono", philo: "serif",
  kawaii: "round", casino: "serif", glitch: "mono", neant: "serif", divin: "serif", pixel: "mono", vaporwave: "wide",
  noiror: "serif", hentai: "round", feet: "hand",
};

const byId = new Map(THEMES.map((t) => [t.id, t]));
const GACHA = THEMES.filter((t) => t.rarity && !t.shop);
const SHOP = THEMES.filter((t) => t.shop);

const g = {
  owned: {}, // id -> 1 (gacha)
  rolls: 0,
  pity: 0,
  equipped: "auto",
  nsfw: false,
  streak: 0,
  lastTap: 0,
  shop: [], // thèmes de la boutique possédés (serveur)
  loaded: false,
};

// ---------------------------------------------------------------------------
// Application d'un thème : variables CSS sur <html> (CSSOM, compatible CSP), classe de décor et de police
// ---------------------------------------------------------------------------

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

function setVars(vars) {
  const s = document.documentElement.style;
  for (const k of ["--paper", "--surface", "--ink", "--ink-2", "--line", "--accent", "--accent-2", "--on-accent", "--hero-ink"]) s.removeProperty(k);
  for (const [k, v] of Object.entries(vars)) if (/^#[0-9A-Fa-f]{6}$/.test(v)) s.setProperty(k, v);
}

function applyTheme(id) {
  const t = byId.get(id) || byId.get("auto");
  const root = document.documentElement;
  for (const c of [...root.classList]) if (/^(deco|font|mode)-/.test(c)) root.classList.remove(c);
  if (!t.rarity) {
    const seed = SEEDS[t.seed];
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", seed ? seed[0] : "#3355CC");
    if (!seed) setVars({});
    else setVars(darkQuery.matches ? { "--accent": seed[2], "--accent-2": seed[3] } : { "--accent": seed[0], "--accent-2": seed[1] });
    return;
  }
  const dark = t.force === "dark" || (t.force !== "light" && darkQuery.matches);
  const sc = (dark ? t.dark : t.light) || t.dark || t.light;
  root.classList.add("mode-" + (dark && t.dark ? "dark" : "light"));
  if (sc) {
    setVars({
      "--paper": sc.bg,
      "--surface": sc.surface || sc.bg,
      "--ink": sc.onSurface,
      "--ink-2": sc.onVariant,
      "--line": sc.outline || sc.container,
      "--accent": sc.primary,
      "--on-accent": sc.onPrimary,
      "--accent-2": sc.tertiary,
      "--hero-ink": sc.onPrimary,
    });
  } else setVars({ "--accent": t.preview[0], "--accent-2": t.preview[1] || t.preview[0] });
  if (t.deco && t.deco !== "None") root.classList.add("deco-" + t.deco.toLowerCase());
  if (FONT[t.id]) root.classList.add("font-" + FONT[t.id]);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && sc) meta.setAttribute("content", sc.bg);
}
darkQuery.addEventListener("change", () => applyTheme(g.equipped));

const isOwned = (id) => {
  const t = byId.get(id);
  if (!t) return false;
  if (!t.rarity) return true;
  if (t.shop) return g.shop.includes(id);
  return !!g.owned[id];
};

async function equip(id) {
  if (!isOwned(id)) return;
  g.equipped = id;
  applyTheme(id);
  await vault.savePref("equipped", id).catch(() => {});
  syncProfile();
  actions.rerender();
}

// ---------------------------------------------------------------------------
// Gacha
// ---------------------------------------------------------------------------

const missing = () => GACHA.filter((t) => !g.owned[t.id]);
const rareLeft = (owned) => GACHA.some((t) => !owned[t.id] && ["RARE", "EPIQUE", "COMMUN"].includes(t.rarity));
const fireMult = (streak) => Math.min(FIRE_MAX, 1 + Math.floor(streak / FIRE_STEP));

/** Nombre aléatoire uniforme dans [0, 1) tiré de crypto.getRandomValues. */
function rnd() {
  const a = new Uint32Array(2);
  crypto.getRandomValues(a);
  return (a[0] * 2 ** 21 + (a[1] >>> 11)) / 2 ** 53;
}

/** Un tirage. Renvoie { theme, fromPity } (theme = null si rien). */
export function roll(mult = 1) {
  g.rolls++;
  const pool = missing();
  if (!pool.length) return { theme: null };
  let pick = null;
  const x = rnd();
  let acc = 0;
  for (const t of pool) {
    acc += PROB[t.rarity] * mult;
    if (x < acc) {
      pick = t;
      break;
    }
  }
  let pity = g.pity + 1;
  let fromPity = false;
  if ((!pick || pick.rarity === "COMMUN") && pity >= PITY_LIMIT) {
    const secs = pool.filter((t) => t.rarity === "SECRET");
    let cands = pool.filter((t) => t.rarity === "RARE" || t.rarity === "EPIQUE");
    if (!cands.length) cands = pool.filter((t) => t.rarity === "COMMUN");
    if (secs.length && rnd() < SECRET_IN_PITY) {
      pick = secs[Math.floor(rnd() * secs.length)];
      fromPity = true;
    } else if (cands.length) {
      const total = cands.reduce((s, t) => s + PROB[t.rarity], 0);
      let y = rnd() * total;
      pick = cands.find((t) => (y -= PROB[t.rarity]) < 0) || cands[cands.length - 1];
      fromPity = true;
    }
  }
  if (pick && (pick.rarity === "RARE" || pick.rarity === "EPIQUE")) pity = 0;
  const after = pick ? { ...g.owned, [pick.id]: 1 } : g.owned;
  if (!rareLeft(after)) pity = 0;
  g.pity = pity;
  if (pick) g.owned[pick.id] = 1;
  return { theme: pick, fromPity };
}

let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    vault.savePref("gacha", { owned: g.owned, rolls: g.rolls, pity: g.pity }).catch(() => {});
  }, 800);
}

let fireBadge = null;
function tapAverage(ev) {
  const now = Date.now();
  g.streak = now - g.lastTap < FIRE_TIMEOUT ? g.streak + 1 : 1;
  g.lastTap = now;
  const mult = fireMult(g.streak);
  const r = roll(mult);
  saveSoon();
  const btn = ev && ev.currentTarget;
  if (btn) {
    btn.classList.remove("tapped");
    void btn.offsetWidth;
    btn.classList.add("tapped");
  }
  if (mult > 1) {
    if (!fireBadge || !fireBadge.isConnected) {
      fireBadge = el("span", { class: "fire", "aria-live": "polite" });
      if (btn && btn.parentNode) btn.parentNode.appendChild(fireBadge);
    }
    fireBadge.textContent = `🔥 ON FIRE ×${mult}`;
  } else if (fireBadge) fireBadge.textContent = "";
  if (r.theme) {
    showWin(r.theme, r.fromPity);
    syncProfile();
  }
}

function showWin(t, fromPity) {
  const rar = RARITY[t.rarity];
  const close = () => overlay.remove();
  const overlay = el(
    "div",
    { class: "win-overlay", role: "dialog", "aria-label": "Nouveau thème", on: { click: (e) => e.target === overlay && close() } },
    el(
      "div",
      { class: "win-card", vars: { "--r": rar.color } },
      el("p", { class: "win-rarity", text: rar.label + (fromPity ? " · garantie" : "") }),
      el("p", { class: "win-emoji", text: t.emoji }),
      el("h2", { text: t.name }),
      t.desc ? el("p", { class: "meta", text: t.desc }) : null,
      el(
        "div",
        { class: "actions-row" },
        el("button", {
          class: "btn primary",
          type: "button",
          text: "Équiper",
          on: {
            click: () => {
              close();
              equip(t.id);
            },
          },
        }),
        el("button", { class: "btn ghost", type: "button", text: "Plus tard", on: { click: close } }),
      ),
    ),
  );
  document.body.appendChild(overlay);
  overlay.querySelector(".btn.primary").focus();
}

// ---------------------------------------------------------------------------
// Profil en ligne (résumé seulement : compteurs + thème équipé)
// ---------------------------------------------------------------------------

let profileTimer = null;
function syncProfile() {
  clearTimeout(profileTimer);
  profileTimer = setTimeout(() => {
    const ol = actions.online;
    if (!ol || !ol.linked) return;
    const eq = byId.get(g.equipped) || byId.get("auto");
    const visible = THEMES.filter((t) => t.rarity && (g.nsfw || !t.nsfw));
    post("/api/online/me/profile", {
      themes: visible.filter((t) => isOwned(t.id)).length,
      themesTotal: visible.length,
      secrets: GACHA.filter((t) => t.rarity === "SECRET" && g.owned[t.id]).length,
      equipped: eq.name,
      equippedEmoji: eq.emoji,
    }).catch(() => {});
  }, 3000);
}

// ---------------------------------------------------------------------------
// Écran Collection
// ---------------------------------------------------------------------------

function swatch(t, known) {
  return el(
    "span",
    { class: "swatch" + (known ? "" : " unknown"), vars: { "--a": t.preview[0], "--b": t.preview[1] || t.preview[0], "--c": t.preview[2] || t.preview[1] || t.preview[0] } },
    el("span", { text: known ? t.emoji : "?" }),
  );
}

function themeRow(t) {
  const owned = isOwned(t.id);
  const secretHidden = t.rarity === "SECRET" && !owned;
  const rar = t.rarity ? RARITY[t.rarity] : null;
  let right;
  if (owned) {
    right = g.equipped === t.id
      ? el("span", { class: "tag ok", text: "équipé" })
      : el("button", { class: "btn small", type: "button", text: "Équiper", on: { click: () => equip(t.id) } });
  } else if (t.shop) {
    right = el("button", { class: "btn small ghost", type: "button", text: `${t.shop} Scoins`, on: { click: () => (actions.online && actions.online.linked ? actions.go({ type: "shop", online: true }) : actions.setTab("online")) } });
  } else right = el("span", { class: "meta", text: rar.pct });
  return el(
    "li",
    { class: "row theme-row" + (owned ? "" : " locked") },
    swatch(t, !secretHidden),
    el(
      "span",
      { class: "row-main" },
      el("span", { class: "row-title", text: secretHidden ? "???" : t.name }),
      el("span", { class: "meta" }, rar ? el("span", { class: "rar", vars: { "--r": rar.color }, text: rar.label }) : null, !secretHidden && t.desc ? " · " + t.desc : ""),
    ),
    right,
  );
}

function collectionScreen() {
  const visible = THEMES.filter((t) => g.nsfw || !t.nsfw);
  const collectible = visible.filter((t) => t.rarity);
  const ownedCount = collectible.filter((t) => isOwned(t.id)).length;
  const left = missing();
  const chance = left.reduce((s, t) => s + PROB[t.rarity], 0);
  const nsfw = el("input", {
    id: "nsfw",
    type: "checkbox",
    checked: g.nsfw,
    on: {
      change: async (e) => {
        g.nsfw = e.target.checked;
        await vault.savePref("nsfw", g.nsfw).catch(() => {});
        if (!g.nsfw && byId.get(g.equipped)?.nsfw) await equip("auto");
        actions.rerender();
      },
    },
  });
  const group = (title, list) => (list.length ? [el("h2", { text: title }), el("ul", { class: "rows" }, list.map(themeRow))] : null);
  return el(
    "main",
    { class: "screen" },
    el("h1", { class: "page-title", text: "Collection" }),
    el(
      "section",
      { class: "card gacha-card" },
      el("p", { class: "big", text: `${ownedCount}/${collectible.length}` }),
      el("p", { class: "meta", text: "Appuie sur ta moyenne générale (onglet Notes) : chaque appui est un tirage. Pas de doublons." }),
      el("dl", { class: "abs-stats" },
        el("div", {}, el("dt", { text: "Tirages" }), el("dd", { text: g.rolls.toLocaleString("fr-FR") })),
        el("div", {}, el("dt", { text: "Garantie" }), el("dd", { text: rareLeft(g.owned) ? `${g.pity}/${PITY_LIMIT}` : "—" })),
        el("div", {}, el("dt", { text: "Chance" }), el("dd", { text: left.length ? (chance * 100).toFixed(2).replace(".", ",") + " %" : "complet" })),
      ),
      el("span", { class: "qbar", vars: { "--p": `${Math.min(100, (g.pity / PITY_LIMIT) * 100)}%` } }),
      el("p", { class: "meta", text: "Rare ou Épique garanti tous les 600 tirages. ON FIRE : appuie sans t'arrêter, ×2 tous les 1000 appuis (×5 max)." }),
    ),
    group("De base", visible.filter((t) => !t.rarity)),
    group("Gacha", visible.filter((t) => t.rarity && !t.shop)),
    group("Boutique (Scoins)", visible.filter((t) => t.shop)),
    el("label", { class: "check nsfw-toggle", for: "nsfw" }, nsfw, el("span", { text: "Afficher les thèmes 18+" })),
  );
}

// ---------------------------------------------------------------------------
// Branchements
// ---------------------------------------------------------------------------

registry.tabs.push({ id: "collection", label: "Thèmes", screen: collectionScreen });

actions.tapAverage = tapAverage;
actions.equipTheme = equip;
actions.nsfwVisible = () => g.nsfw;
actions.themeInfo = (id) => {
  const t = byId.get(id);
  return t ? { name: t.name, emoji: t.emoji, nsfw: t.nsfw, rarity: t.rarity ? RARITY[t.rarity].label : "" } : null;
};
const prevWipe = actions.beforeWipe;
actions.beforeWipe = async () => {
  if (prevWipe) await prevWipe();
  clearTimeout(saveTimer);
  clearTimeout(profileTimer);
  Object.assign(g, { owned: {}, rolls: 0, pity: 0, equipped: "auto", nsfw: false, shop: [] });
  applyTheme("auto");
};
const prevMe = actions.onOnlineMe;
actions.onOnlineMe = (me) => {
  if (prevMe) prevMe(me);
  g.shop = Array.isArray(me.shop) ? me.shop.map(String) : [];
  if (byId.get(g.equipped)?.shop && !g.shop.includes(g.equipped)) {
    g.equipped = "auto"; // thème échangé ou vendu : on revient au thème de base
    applyTheme("auto");
  }
  syncProfile();
};

// Chargé avant le premier affichage (app.js attend ce module).
const [saved, eq, nsfw] = await Promise.all([
  vault.loadPref("gacha").catch(() => null),
  vault.loadPref("equipped").catch(() => null),
  vault.loadPref("nsfw").catch(() => null),
]);
if (saved && typeof saved === "object") {
  g.owned = saved.owned && typeof saved.owned === "object" ? saved.owned : {};
  g.rolls = Number(saved.rolls) || 0;
  g.pity = Number(saved.pity) || 0;
}
g.nsfw = nsfw === true;
g.equipped = typeof eq === "string" && byId.has(eq) ? eq : "auto";
applyTheme(g.equipped);
g.loaded = true;

/** Pour les tests : simulation du gacha sans toucher à l'état. */
export function simulate(n) {
  const save = { owned: g.owned, rolls: g.rolls, pity: g.pity };
  g.owned = {};
  g.rolls = 0;
  g.pity = 0;
  let got = 0;
  for (let i = 0; i < n; i++) if (roll().theme) got++;
  const res = { got, pityHits: got, total: GACHA.length, owned: Object.keys(g.owned).length };
  Object.assign(g, save);
  return res;
}
