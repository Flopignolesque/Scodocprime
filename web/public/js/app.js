// ScoDoc Prime — site installable. Connexion, notes (module, UE + simulateur, absences), réglages.
import { ApiError, logout, sealedPost, session } from "./api.js";
import { el, mount } from "./dom.js";
import { absencesScreen, moduleScreen, notesScreen, ueScreen } from "./notes.js";
import { actions, isReal, registry, setRender, state } from "./state.js";
import * as vault from "./vault.js";

const root = document.getElementById("app");
const MAX_DIST = 30;
const extraTabs = registry.tabs;
const extraSettings = registry.settings;

// ---------------------------------------------------------------------------
// Données
// ---------------------------------------------------------------------------

function noteMap(r) {
  const m = {};
  for (const mod of r.modules || []) for (const e of mod.evals) if (e.note && isReal(e.note.value)) m[e.key] = e.note.value;
  return m;
}

/** Évaluations notées dont on n'a pas (ou plus) la répartition. Les plus récentes d'abord. */
function wantedDist(r, fresh) {
  const out = [];
  for (const m of r.modules || []) for (const e of m.evals) {
    if (!e.id || !e.note || !isReal(e.note.value) || e.repartition) continue;
    if (!(e.id in state.dist) || fresh.has(e.key)) out.push(e);
  }
  out.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
  return out.slice(0, MAX_DIST).map((e) => String(e.id));
}

async function accept(releve) {
  const prev = (await vault.loadSeen()) || null;
  const now = noteMap(releve);
  const fresh = new Set();
  if (prev) for (const [k, v] of Object.entries(now)) if (prev[k] !== v) fresh.add(k);
  if (releve.dist) {
    for (const [id, d] of Object.entries(releve.dist)) if (d) state.dist[id] = d;
    delete releve.dist;
    await vault.saveDist(state.dist).catch(() => {});
  }
  state.releve = releve;
  state.fetchedAt = Date.now();
  state.fresh = fresh;
  state.offline = false;
  await vault.saveReleve(releve);
  await vault.saveSeen(now);
  if (actions.onReleve) actions.onReleve(releve);
}

async function refresh(sem, opts = {}) {
  const s = await session();
  const sealed = await vault.loadSealed(s.pub);
  state.hasSealed = !!sealed;
  if (!sealed) return false;
  state.busy = true;
  state.distLoading = true;
  render();
  try {
    const dist = state.releve && (!sem || (state.releve.semestre && sem === state.releve.semestre.id)) ? wantedDist(state.releve, state.fresh) : [];
    const res = await sealedPost("/api/notes/refresh", "refresh", { sealed, sem: sem || undefined, dist: opts.dist || dist });
    await accept(res.releve);
    state.error = null;
  } catch (e) {
    if (e instanceof ApiError && e.data && e.data.relogin) {
      await vault.forgetSealed();
      state.hasSealed = false;
      state.busy = false;
      state.distLoading = false;
      showLogin(e.message);
      return true;
    }
    state.error = e.message;
    state.offline = true;
  } finally {
    state.busy = false;
    state.distLoading = false;
  }
  render();
  return true;
}

async function refreshOrLogin(sem) {
  const cur = state.releve && state.releve.semestre ? state.releve.semestre.id : undefined;
  if (!(await refresh(sem || cur))) showLogin("Reconnecte-toi pour actualiser tes notes.");
}

/** Charge les répartitions manquantes (une fois par ouverture de l'appli au plus). */
let distTried = false;
async function loadDist() {
  if (distTried || state.busy || !state.hasSealed || !state.releve) return;
  const ids = wantedDist(state.releve, new Set());
  if (!ids.length) return;
  distTried = true;
  await refresh(state.releve.semestre && state.releve.semestre.id, { dist: ids });
}

// ---------------------------------------------------------------------------
// Écran de connexion
// ---------------------------------------------------------------------------

function showLogin(message) {
  state.releve = state.releve || null;
  const err = el("p", { class: "form-error", role: "alert", "aria-live": "polite", text: message || "" });
  const user = el("input", {
    id: "user", name: "username", type: "text", autocomplete: "username", autocapitalize: "none", spellcheck: "false",
    required: true, maxlength: 128, enterkeyhint: "next",
  });
  const pass = el("input", {
    id: "pass", name: "password", type: "password", autocomplete: "current-password", required: true, maxlength: 256,
    enterkeyhint: "go",
  });
  const remember = el("input", { id: "remember", type: "checkbox", checked: true });
  const btn = el("button", { class: "btn primary", type: "submit", text: "Se connecter" });
  let sending = false;

  const form = el(
    "form",
    {
      class: "login",
      on: {
        submit: async (ev) => {
          ev.preventDefault();
          if (sending) return;
          sending = true;
          btn.disabled = true;
          btn.textContent = "Connexion…";
          err.textContent = "";
          const payload = { user: user.value.trim(), pass: pass.value, remember: remember.checked };
          pass.value = "";
          try {
            const res = await sealedPost("/api/notes/login", "login", payload);
            if (res.sealed) {
              const s = await session();
              await vault.saveSealed(s.pub, res.sealed);
              state.hasSealed = true;
            } else {
              await vault.forgetSealed();
              state.hasSealed = false;
            }
            await accept(res.releve);
            state.error = null;
            state.tab = "notes";
            state.stack = [];
            distTried = false;
            render();
            loadDist();
          } catch (e) {
            err.textContent = e.message || "Connexion impossible";
            pass.focus();
          } finally {
            payload.pass = null;
            sending = false;
            btn.disabled = false;
            btn.textContent = "Se connecter";
          }
        },
      },
    },
    el("label", { for: "user", text: "Identifiant de l'université" }),
    user,
    el("label", { for: "pass", text: "Mot de passe" }),
    pass,
    el("label", { class: "check", for: "remember" }, remember, el("span", { text: "Rester connecté sur cet appareil" })),
    err,
    btn,
  );

  mount(
    root,
    el(
      "main",
      { class: "screen login-screen" },
      el("div", { class: "brand" }, el("span", { class: "brand-mark", "aria-hidden": "true" }), el("h1", { text: "ScoDoc Prime" })),
      el("p", { class: "lede", text: "Tes notes de l'IUT de Blagnac, avec les mêmes identifiants que sur ScoDoc étudiant." }),
      form,
      el(
        "details",
        { class: "how" },
        el("summary", { text: "Où va mon mot de passe ?" }),
        el("p", {
          text:
            "Il est chiffré sur ton téléphone avant l'envoi, puis utilisé une seule fois par notre serveur pour se connecter au CAS de l'université. " +
            "Il n'est jamais enregistré sur le serveur.",
        }),
        el("p", {
          text:
            "Avec « Rester connecté », ton téléphone garde une version chiffrée que seul notre serveur sait ouvrir, et seulement depuis cette session. " +
            "« Se déconnecter » dans les réglages l'efface.",
        }),
      ),
    ),
  );
  (user.value ? pass : user).focus();
}

// ---------------------------------------------------------------------------
// Réglages
// ---------------------------------------------------------------------------

async function wipeAll() {
  if (actions.beforeWipe) await actions.beforeWipe().catch(() => {});
  await vault.wipe();
  try {
    await logout();
  } catch {
    /* hors ligne : la session expirera seule */
  }
  state.releve = null;
  state.fetchedAt = null;
  state.dist = {};
  state.stack = [];
  state.hasSealed = false;
  await session(true).catch(() => {});
  showLogin("Déconnecté. Tout a été effacé de cet appareil.");
}

function settingsScreen() {
  return el(
    "main",
    { class: "screen" },
    el("h1", { class: "page-title", text: "Réglages" }),
    extraSettings.map((fn) => fn()),
    el(
      "section",
      { class: "block prose" },
      el("h2", { text: "Ce que garde ton téléphone" }),
      el("p", { text: "Ton dernier relevé et, si tu as choisi « Rester connecté », tes identifiants chiffrés. Le tout est chiffré par une clé que ce navigateur ne peut pas exporter." }),
      el("h2", { text: "Ce que garde le serveur" }),
      el("p", { text: "Rien de tes notes ni de ton mot de passe (sauf si tu actives les notifications site fermé). Seulement une session et des compteurs anti-abus." }),
    ),
    el(
      "section",
      { class: "block actions" },
      el("button", {
        class: "btn danger",
        type: "button",
        text: "Se déconnecter et tout effacer",
        on: {
          click: async () => {
            if (!confirm("Effacer tes identifiants et tes notes de cet appareil ?")) return;
            await wipeAll();
          },
        },
      }),
    ),
  );
}

// ---------------------------------------------------------------------------
// Navigation : onglets + pile de vues (bouton retour et geste retour d'iOS)
// ---------------------------------------------------------------------------

function tabs() {
  return [
    { id: "notes", label: "Notes", screen: notesScreen },
    { id: "absences", label: "Absences", screen: absencesScreen },
    ...extraTabs,
    { id: "settings", label: "Réglages", screen: settingsScreen },
  ];
}

const VIEWS = registry.views;
VIEWS.module = (v) => moduleScreen(v.code);
VIEWS.ue = (v) => ueScreen(v.code);

function go(view) {
  state.stack.push(view);
  history.pushState({ depth: state.stack.length }, "");
  render();
  window.scrollTo(0, 0);
  if (view.type === "module") loadDist();
}

function back() {
  if (state.stack.length) history.back();
}

window.addEventListener("popstate", (ev) => {
  const depth = (ev.state && ev.state.depth) || 0;
  if (depth < state.stack.length) {
    state.stack.length = depth;
    render();
  }
});

function setTab(id) {
  state.tab = id;
  if (state.stack.length) {
    const n = state.stack.length;
    state.stack = [];
    history.go(-n);
  }
  render();
  window.scrollTo(0, 0);
}

function tabBar() {
  return el(
    "nav",
    { class: "tabs", "aria-label": "Sections" },
    tabs().map((t) =>
      el(
        "button",
        {
          type: "button",
          class: "tab",
          "data-tab": t.id,
          "aria-current": state.tab === t.id && !state.stack.length ? "page" : null,
          on: { click: () => setTab(t.id) },
        },
        el("span", { text: t.label }),
        t.badge && t.badge() ? el("span", { class: "badge", text: String(t.badge()) }) : null,
      ),
    ),
  );
}

function render() {
  if (!state.releve) return;
  const top = state.stack[state.stack.length - 1];
  let screen;
  if (top && VIEWS[top.type]) screen = VIEWS[top.type](top);
  else {
    const t = tabs().find((x) => x.id === state.tab) || tabs()[0];
    screen = t.screen();
  }
  mount(root, screen, tabBar());
}

setRender(render);
Object.assign(actions, { go, back, refresh: refreshOrLogin, loadDist, rerender: render, setTab, wipeAll });

// ---------------------------------------------------------------------------
// Démarrage
// ---------------------------------------------------------------------------

async function boot() {
  if (window.trustedTypes && "serviceWorker" in navigator) {
    // Seule URL de script autorisée par la CSP Trusted Types : /sw.js
    const policy = window.trustedTypes.createPolicy("sp-sw", {
      createScriptURL: (u) => {
        if (u !== "/sw.js") throw new TypeError("URL refusée");
        return u;
      },
    });
    navigator.serviceWorker.register(policy.createScriptURL("/sw.js"), { scope: "/" }).catch(() => {});
  } else if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
  }
  history.replaceState({ depth: 0 }, "");

  const [cached, dist] = await Promise.all([vault.loadReleve().catch(() => null), vault.loadDist().catch(() => null)]);
  if (dist && typeof dist === "object") state.dist = dist;
  if (cached) {
    state.releve = cached.r;
    state.fetchedAt = cached.at;
    state.offline = true;
    state.error = "Notes enregistrées";
    render();
  }
  try {
    await session();
  } catch (e) {
    if (!cached) mount(root, el("main", { class: "screen" }, el("p", { class: "form-error", role: "alert", text: e.message })));
    return;
  }
  if (actions.onBoot) actions.onBoot();
  if (!(await refresh())) {
    if (!cached) showLogin();
    else {
      state.error = "Reconnecte-toi pour actualiser";
      render();
    }
  }
}

// Les modules optionnels (mode en ligne, thèmes) s'enregistrent avant le démarrage.
Promise.allSettled([import("./notify.js"), import("./themes.js")]).finally(boot);
