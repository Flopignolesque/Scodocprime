// État partagé de l'appli + petites fonctions de mise en forme.

export const state = {
  releve: null,
  fetchedAt: null,
  fresh: new Set(),
  dist: {}, // id d'évaluation -> { bins, n } | { few: true } | null
  distLoading: false,
  tab: "notes",
  stack: [], // vues empilées au-dessus de l'onglet : { type: "module" | "ue" | …, … }
  busy: false,
  error: null,
  offline: false,
  hasSealed: false,
  online: null, // données du mode en ligne (étape 3)
};

let renderFn = () => {};
export const setRender = (fn) => (renderFn = fn);
export const rerender = () => renderFn();

export const num = (s) => {
  if (s == null) return null;
  const n = parseFloat(String(s).replace(",", "."));
  return Number.isFinite(n) ? n : null;
};
export const isReal = (x) => x != null && !["", "~", "-", "NA", "ATT"].includes(String(x).trim().toUpperCase());

export function fmt(x) {
  const n = typeof x === "number" ? x : num(x);
  if (n == null) return x == null ? "–" : String(x);
  return n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "").replace(".", ",");
}

export function fmtDate(d) {
  const m = String(d || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}` : "";
}

export function fmtDay(d) {
  const m = String(d || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return d || "";
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return dt.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
}

export function grade(n) {
  if (n == null) return "none";
  if (n >= 14) return "high";
  if (n >= 10) return "ok";
  if (n >= 8) return "warn";
  return "low";
}

export function timeAgo(ms) {
  return new Date(ms).toLocaleString("fr-FR", { weekday: "long", hour: "2-digit", minute: "2-digit" });
}

export const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

/** Actions fournies par app.js (navigation, actualisation…), utilisées par les écrans. */
export const actions = {
  go: () => {},
  back: () => {},
  refresh: async () => {},
  loadDist: async () => {},
};

/** Points d'extension pour les modules optionnels (mode en ligne, thèmes) : onglets, vues, sections de réglages. */
export const registry = { tabs: [], settings: [], views: {} };
