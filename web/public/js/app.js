// ScoDoc Prime — site installable. Écrans : connexion, notes, réglages.
import { ApiError, logout, sealedPost, session } from "./api.js";
import { el, mount, safeColor } from "./dom.js";
import * as vault from "./vault.js";

const root = document.getElementById("app");
const state = { releve: null, fetchedAt: null, fresh: new Set(), tab: "notes", busy: false, error: null, offline: false };

// ---------------------------------------------------------------------------
// Mise en forme
// ---------------------------------------------------------------------------

const num = (s) => {
  if (s == null) return null;
  const n = parseFloat(String(s).replace(",", "."));
  return Number.isFinite(n) ? n : null;
};
const isReal = (x) => x != null && !["", "~", "-", "NA", "ATT"].includes(String(x).trim().toUpperCase());
function fmt(x) {
  const n = num(x);
  if (n == null) return x == null ? "–" : String(x);
  return n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "").replace(".", ",");
}
function fmtDate(d) {
  const m = String(d || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}` : "";
}
function grade(n) {
  if (n == null) return "none";
  if (n >= 14) return "high";
  if (n >= 10) return "ok";
  if (n >= 8) return "warn";
  return "low";
}
function timeAgo(ms) {
  const d = new Date(ms);
  return d.toLocaleString("fr-FR", { weekday: "long", hour: "2-digit", minute: "2-digit" });
}

// ---------------------------------------------------------------------------
// Données
// ---------------------------------------------------------------------------

function noteMap(r) {
  const m = {};
  for (const mod of r.modules || []) for (const e of mod.evals) if (e.note && isReal(e.note.value)) m[e.key] = e.note.value;
  return m;
}

async function accept(releve) {
  const prev = (await vault.loadSeen()) || null;
  const now = noteMap(releve);
  const fresh = new Set();
  if (prev) for (const [k, v] of Object.entries(now)) if (prev[k] !== v) fresh.add(k);
  state.releve = releve;
  state.fetchedAt = Date.now();
  state.fresh = fresh;
  state.offline = false;
  await vault.saveReleve(releve);
  await vault.saveSeen(now);
}

async function refresh(sem) {
  const s = await session();
  const sealed = await vault.loadSealed(s.pub);
  if (!sealed) return false;
  state.busy = true;
  render();
  try {
    const res = await sealedPost("/api/notes/refresh", "refresh", { sealed, sem: sem || undefined });
    await accept(res.releve);
    state.error = null;
  } catch (e) {
    if (e instanceof ApiError && e.data && e.data.relogin) {
      await vault.forgetSealed();
      state.error = e.message;
      state.busy = false;
      showLogin(e.message);
      return true;
    }
    state.error = e.message;
    state.offline = true;
  } finally {
    state.busy = false;
  }
  render();
  return true;
}

// ---------------------------------------------------------------------------
// Écran de connexion
// ---------------------------------------------------------------------------

function showLogin(message) {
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

  const form = el(
    "form",
    {
      class: "login",
      on: {
        submit: async (ev) => {
          ev.preventDefault();
          if (state.busy) return;
          state.busy = true;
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
            } else await vault.forgetSealed();
            await accept(res.releve);
            state.busy = false;
            state.error = null;
            state.tab = "notes";
            render();
          } catch (e) {
            err.textContent = e.message || "Connexion impossible";
            pass.focus();
          } finally {
            payload.pass = null;
            state.busy = false;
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
// Écran des notes
// ---------------------------------------------------------------------------

function pill(note) {
  const v = note && note.value;
  const real = isReal(v);
  return el("span", { class: "pill g-" + (real ? grade(num(v)) : "none"), text: real ? fmt(v) : "—" });
}

function hero(r) {
  const moy = r.moyenne && r.moyenne.value;
  const band = el(
    "div",
    { class: "band", role: "img", "aria-label": "Moyennes par compétence" },
    (r.ues || []).map((u) => {
      const n = num(u.moyenne && u.moyenne.value);
      return el(
        "span",
        { class: "band-bar", vars: { "--h": n == null ? 0.06 : Math.max(0.06, Math.min(1, n / 20)), "--c": safeColor(u.color, "var(--accent)") } },
        el("span", { class: "band-code", text: u.code }),
      );
    }),
  );
  const stats = [
    r.rang ? ["Rang", r.rang] : null,
    r.moyenne && r.moyenne.moy != null ? ["Moyenne promo", fmt(r.moyenne.moy)] : null,
    r.ects ? ["ECTS", r.ects] : null,
  ].filter(Boolean);
  return el(
    "section",
    { class: "hero" },
    el("p", { class: "who" }, r.nom ? el("strong", { text: r.nom }) : null, r.titreSemestre ? el("span", { text: r.titreSemestre }) : null),
    el("p", { class: "avg", "aria-label": "Moyenne générale " + fmt(moy) + " sur 20" }, el("span", { class: "avg-n", text: fmt(moy) }), el("span", { class: "avg-d", text: "/20" })),
    band,
    stats.length ? el("dl", { class: "stats" }, stats.map(([k, v]) => el("div", {}, el("dt", { text: k }), el("dd", { text: v })))) : null,
  );
}

function latest(r) {
  const out = [];
  for (const m of r.modules || []) for (const e of m.evals) if (e.note && isReal(e.note.value)) out.push({ m, e });
  out.sort((a, b) => String(b.e.date || "").localeCompare(String(a.e.date || "")));
  const fresh = out.filter((x) => state.fresh.has(x.e.key));
  const list = (fresh.length ? fresh : out).slice(0, fresh.length ? 20 : 5);
  if (!list.length) return null;
  return el(
    "section",
    { class: "block" },
    el("h2", { text: fresh.length ? (fresh.length > 1 ? `${fresh.length} nouvelles notes` : "Nouvelle note") : "Dernières notes" }),
    el(
      "ul",
      { class: "rows" },
      list.map(({ m, e }) =>
        el(
          "li",
          { class: "row" + (state.fresh.has(e.key) ? " is-new" : "") },
          el("div", { class: "row-main" }, el("span", { class: "code", text: m.code }), el("span", { class: "row-title", text: e.desc }), el("span", { class: "meta", text: m.titre })),
          pill(e.note),
        ),
      ),
    ),
  );
}

function ues(r) {
  if (!r.ues || !r.ues.length) return null;
  return el(
    "section",
    { class: "block" },
    el("h2", { text: "Compétences" }),
    el(
      "ul",
      { class: "rows" },
      r.ues.map((u) => {
        const n = num(u.moyenne && u.moyenne.value);
        return el(
          "li",
          { class: "row ue", vars: { "--c": safeColor(u.color, "var(--accent)") } },
          el(
            "div",
            { class: "row-main" },
            el("span", { class: "code", text: u.code }),
            el("span", { class: "row-title", text: u.titre }),
            el("span", { class: "meta", text: [u.rang ? "Rang " + u.rang : null, u.ects ? u.ects + " ECTS" : null].filter(Boolean).join(", ") }),
          ),
          el("span", { class: "big g-" + grade(n), text: fmt(u.moyenne && u.moyenne.value) }),
        );
      }),
    ),
  );
}

function modules(r) {
  const list = (r.modules || []).slice().sort((a, b) => Number(a.sae) - Number(b.sae));
  if (!list.length) return null;
  return el(
    "section",
    { class: "block" },
    el("h2", { text: "Ressources et SAÉ" }),
    list.map((m) => {
      const graded = m.evals.filter((e) => e.note && isReal(e.note.value)).length;
      const hasNew = m.evals.some((e) => state.fresh.has(e.key));
      return el(
        "details",
        { class: "module", open: hasNew },
        el(
          "summary",
          {},
          el("span", { class: "code", text: m.code + (m.sae ? " · SAÉ" : "") }),
          el("span", { class: "row-title", text: m.titre }),
          el("span", { class: "meta", text: `${graded} note${graded > 1 ? "s" : ""} sur ${m.evals.length}` }),
        ),
        m.evals.length
          ? el(
              "ul",
              { class: "rows evals" },
              m.evals.map((e) =>
                el(
                  "li",
                  { class: "row" + (state.fresh.has(e.key) ? " is-new" : "") },
                  el(
                    "div",
                    { class: "row-main" },
                    el("span", { class: "row-title", text: e.desc }),
                    el("span", {
                      class: "meta",
                      text: [
                        fmtDate(e.date),
                        e.coef != null ? "coef " + fmt(e.coef) : null,
                        e.note && isReal(e.note.value) && e.note.moy != null ? "promo " + fmt(e.note.moy) : null,
                      ].filter(Boolean).join(", "),
                    }),
                  ),
                  pill(e.note),
                ),
              ),
            )
          : el("p", { class: "meta", text: "Aucune évaluation pour l'instant" }),
      );
    }),
  );
}

function statusBar() {
  const parts = [];
  if (state.busy) parts.push(el("span", { class: "spin", "aria-hidden": "true" }), el("span", { text: "Actualisation…" }));
  else if (state.offline) parts.push(el("span", { text: `${state.error || "Hors ligne"}. Notes du ${timeAgo(state.fetchedAt)}.` }));
  else if (state.fetchedAt) parts.push(el("span", { text: "À jour, " + timeAgo(state.fetchedAt) }));
  return el(
    "div",
    { class: "status" + (state.offline ? " is-off" : ""), role: "status", "aria-live": "polite" },
    ...parts,
    el("button", { class: "btn ghost", type: "button", disabled: state.busy, text: "Actualiser", on: { click: () => refreshOrLogin() } }),
  );
}

function semesterPicker(r) {
  if (!r.semestres || r.semestres.length < 2) return null;
  return el(
    "label",
    { class: "sem" },
    el("span", { text: "Semestre" }),
    el(
      "select",
      { on: { change: (ev) => refresh(ev.target.value) } },
      r.semestres.map((s) => el("option", { value: s.id, selected: r.semestre && s.id === r.semestre.id, text: s.titre + (s.annee ? " (" + s.annee + ")" : "") })),
    ),
  );
}

function notesScreen() {
  const r = state.releve;
  return el("main", { class: "screen" }, statusBar(), hero(r), semesterPicker(r), latest(r), ues(r), modules(r));
}

// ---------------------------------------------------------------------------
// Réglages
// ---------------------------------------------------------------------------

function settingsScreen() {
  return el(
    "main",
    { class: "screen" },
    el("h1", { class: "page-title", text: "Réglages" }),
    el(
      "section",
      { class: "block prose" },
      el("h2", { text: "Ce que garde ton téléphone" }),
      el("p", { text: "Ton dernier relevé et, si tu as choisi « Rester connecté », tes identifiants chiffrés. Le tout est chiffré par une clé que ce navigateur ne peut pas exporter." }),
      el("h2", { text: "Ce que garde le serveur" }),
      el("p", { text: "Rien de tes notes ni de ton mot de passe. Seulement une session anonyme et des compteurs anti-abus." }),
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
            await vault.wipe();
            try {
              await logout();
            } catch {
              /* hors ligne : la session expirera seule */
            }
            state.releve = null;
            state.fetchedAt = null;
            await session(true).catch(() => {});
            showLogin("Déconnecté. Tout a été effacé de cet appareil.");
          },
        },
      }),
    ),
  );
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

const TABS = [
  ["notes", "Notes"],
  ["settings", "Réglages"],
];

function tabBar() {
  return el(
    "nav",
    { class: "tabs", "aria-label": "Sections" },
    TABS.map(([id, label]) =>
      el("button", {
        type: "button",
        class: "tab",
        "data-tab": id,
        "aria-current": state.tab === id ? "page" : null,
        text: label,
        on: {
          click: () => {
            state.tab = id;
            render();
            window.scrollTo(0, 0);
          },
        },
      }),
    ),
  );
}

function render() {
  if (!state.releve) return;
  mount(root, state.tab === "settings" ? settingsScreen() : notesScreen(), tabBar());
}

async function refreshOrLogin() {
  if (!(await refresh(state.releve && state.releve.semestre ? state.releve.semestre.id : undefined))) {
    showLogin("Reconnecte-toi pour actualiser tes notes.");
  }
}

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

  const cached = await vault.loadReleve().catch(() => null);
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
  if (!(await refresh())) {
    if (!cached) showLogin();
    else {
      state.error = "Reconnecte-toi pour actualiser";
      render();
    }
  }
}

boot();
