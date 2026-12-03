// Écrans des notes : accueil, détail d'un module (répartition de la promo), détail d'une UE (simulateur), absences.
import { el, safeColor } from "./dom.js";
import { actions, fmt, fmtDate, fmtDay, grade, isReal, num, plural, state, timeAgo } from "./state.js";

// ---------------------------------------------------------------------------
// Petits composants
// ---------------------------------------------------------------------------

export function pill(note) {
  const v = note && note.value;
  const real = isReal(v);
  return el("span", { class: "pill g-" + (real ? grade(num(v)) : "none"), text: real ? fmt(v) : "—" });
}

function backBar(title, sub) {
  return el(
    "header",
    { class: "detail-head" },
    el("button", { class: "back", type: "button", "aria-label": "Retour", text: "‹ Retour", on: { click: () => actions.back() } }),
    el("h1", { class: "page-title", text: title }),
    sub ? el("p", { class: "meta", text: sub }) : null,
  );
}

/** Barre min / moyenne / max de la promo, avec ta note. */
function promoBar(note) {
  const pts = { min: num(note.min), moy: num(note.moy), max: num(note.max), me: num(note.value) };
  if (pts.min == null && pts.moy == null && pts.max == null) return null;
  const pos = (v) => `${Math.max(0, Math.min(100, (v / 20) * 100))}%`;
  const mark = (cls, v, label) =>
    v == null ? null : el("span", { class: "pb-mark " + cls, vars: { "--x": pos(v) }, title: label }, el("span", { class: "pb-label", text: `${label} ${fmt(v)}` }));
  return el(
    "div",
    { class: "promobar", role: "img", "aria-label": `Promo : min ${fmt(pts.min)}, moyenne ${fmt(pts.moy)}, max ${fmt(pts.max)} ; toi ${fmt(pts.me)}` },
    el("span", { class: "pb-track" }),
    pts.min != null && pts.max != null ? el("span", { class: "pb-range", vars: { "--a": pos(pts.min), "--b": pos(pts.max) } }) : null,
    mark("is-min", pts.min, "min"),
    mark("is-moy", pts.moy, "moy"),
    mark("is-max", pts.max, "max"),
    pts.me != null ? el("span", { class: "pb-me g-" + grade(pts.me), vars: { "--x": pos(pts.me) }, title: "toi" }) : null,
  );
}

/** Histogramme : une colonne par point (0 à 20), ta colonne en couleur. */
export function histogram(bins, mine, n) {
  const cols = bins.length;
  const max = Math.max(1, ...bins);
  const myBin = mine == null ? -1 : Math.min(cols - 1, Math.max(0, Math.trunc(mine)));
  const W = 210;
  const H = 64;
  const bw = W / cols;
  const svg = el(
    "svg",
    { class: "histo", viewBox: `0 0 ${W} ${H + 12}`, role: "img", "aria-label": `Répartition de la promo${n ? ` (${n} notes)` : ""}`, focusable: "false" },
    bins.map((c, i) => {
      const h = c === 0 ? 0 : Math.max(2, (c / max) * H);
      return el("rect", { class: i === myBin ? "h-bar is-me" : "h-bar", x: i * bw + 1, y: H - h, width: Math.max(1, bw - 2), height: h, rx: 1.5 });
    }),
    el("line", { class: "h-axis", x1: 0, y1: H + 0.5, x2: W, y2: H + 0.5 }),
    [0, 5, 10, 15, 20].map((t) => el("text", { class: "h-tick", x: Math.min(cols - 1, t) * bw + bw / 2, y: H + 10, "text-anchor": "middle", text: String(t) })),
  );
  return el("figure", { class: "histo-wrap" }, svg, el("figcaption", { class: "meta", text: n ? `Répartition de la promo (${n} notes)` : "Répartition de la promo" }));
}

// ---------------------------------------------------------------------------
// Accueil des notes
// ---------------------------------------------------------------------------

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
    el(
      "button",
      { class: "avg", type: "button", "aria-label": "Moyenne générale " + fmt(moy) + " sur 20", on: { click: (ev) => actions.tapAverage && actions.tapAverage(ev) } },
      el("span", { class: "avg-n", text: fmt(moy) }),
      el("span", { class: "avg-d", text: "/20" }),
    ),
    band,
    stats.length ? el("dl", { class: "stats" }, stats.map(([k, v]) => el("div", {}, el("dt", { text: k }), el("dd", { text: v })))) : null,
  );
}

function rowButton(onClick, ...children) {
  return el("li", { class: "row-li" }, el("button", { class: "row row-btn", type: "button", on: { click: onClick } }, ...children));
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
        rowButton(
          () => actions.go({ type: "module", code: m.code }),
          el(
            "span",
            { class: "row-main" + (state.fresh.has(e.key) ? " is-new" : "") },
            el("span", { class: "code", text: m.code }),
            el("span", { class: "row-title", text: e.desc }),
            el("span", { class: "meta", text: m.titre }),
          ),
          pill(e.note),
        ),
      ),
    ),
  );
}

function uesBlock(r) {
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
          { class: "row-li ue", vars: { "--c": safeColor(u.color, "var(--accent)") } },
          el(
            "button",
            { class: "row row-btn", type: "button", on: { click: () => actions.go({ type: "ue", code: u.code }) } },
            el(
              "span",
              { class: "row-main" },
              el("span", { class: "code", text: u.code }),
              el("span", { class: "row-title", text: u.titre }),
              el("span", { class: "meta", text: [u.rang ? "Rang " + u.rang : null, u.ects ? u.ects + " ECTS" : null, "simulateur"].filter(Boolean).join(", ") }),
            ),
            el("span", { class: "big g-" + grade(n), text: fmt(u.moyenne && u.moyenne.value) }),
          ),
        );
      }),
    ),
  );
}

function modulesBlock(r) {
  const list = (r.modules || []).slice().sort((a, b) => Number(a.sae) - Number(b.sae));
  if (!list.length) return null;
  return el(
    "section",
    { class: "block" },
    el("h2", { text: "Ressources et SAÉ" }),
    el(
      "ul",
      { class: "rows" },
      list.map((m) => {
        const graded = m.evals.filter((e) => e.note && isReal(e.note.value));
        const hasNew = m.evals.some((e) => state.fresh.has(e.key));
        const avg = moduleAverage(m);
        return rowButton(
          () => actions.go({ type: "module", code: m.code }),
          el(
            "span",
            { class: "row-main" + (hasNew ? " is-new" : "") },
            el("span", { class: "code", text: m.code + (m.sae ? " · SAÉ" : "") }),
            el("span", { class: "row-title", text: m.titre }),
            el("span", { class: "meta", text: `${graded.length} note${graded.length > 1 ? "s" : ""} sur ${m.evals.length}` }),
          ),
          avg == null ? el("span", { class: "pill g-none", text: "—" }) : el("span", { class: "pill soft g-" + grade(avg), text: fmt(avg) }),
        );
      }),
    ),
  );
}

/** Moyenne indicative d'un module, pondérée par les coefs des évaluations notées. */
export function moduleAverage(m) {
  let sum = 0;
  let w = 0;
  for (const e of m.evals) {
    const n = num(e.note && e.note.value);
    if (n == null || !isReal(e.note.value)) continue;
    const c = num(e.coef) ?? 1;
    if (c <= 0) continue;
    sum += n * c;
    w += c;
  }
  return w > 0 ? sum / w : null;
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
    el("button", { class: "btn ghost", type: "button", disabled: state.busy, text: "Actualiser", on: { click: () => actions.refresh() } }),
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
      { on: { change: (ev) => actions.refresh(ev.target.value) } },
      r.semestres.map((s) => el("option", { value: s.id, selected: r.semestre && s.id === r.semestre.id, text: s.titre + (s.annee ? " (" + s.annee + ")" : "") })),
    ),
  );
}

export function notesScreen() {
  const r = state.releve;
  return el(
    "main",
    { class: "screen" },
    statusBar(),
    actions.extraTop ? actions.extraTop() : null,
    hero(r),
    semesterPicker(r),
    latest(r),
    uesBlock(r),
    modulesBlock(r),
  );
}

// ---------------------------------------------------------------------------
// Détail d'un module
// ---------------------------------------------------------------------------

function distBlock(e) {
  const d = state.dist[e.id];
  const mine = num(e.note && e.note.value);
  if (d && d.bins) return histogram(d.bins, mine, d.n);
  if (d && d.few) return el("p", { class: "meta", text: "Pas assez d'étudiants pour afficher la répartition." });
  if (e.repartition) return histogram(e.repartition, mine, null);
  if (state.distLoading) return el("p", { class: "meta" }, el("span", { class: "spin", "aria-hidden": "true" }), " Chargement de la répartition…");
  return null;
}

export function moduleScreen(code) {
  const r = state.releve;
  const m = (r.modules || []).find((x) => x.code === code);
  if (!m) return el("main", { class: "screen" }, backBar("Module introuvable"));
  const ues = (r.ues || []).flatMap((u) => u.modules.filter((x) => x.code === code && x.coef).map((x) => ({ u, x })));
  const avg = moduleAverage(m);
  const needDist = m.evals.some((e) => e.note && isReal(e.note.value) && !(e.id in state.dist) && !e.repartition);
  return el(
    "main",
    { class: "screen" },
    backBar(m.code + (m.sae ? " · SAÉ" : ""), m.titre),
    el(
      "section",
      { class: "summary-card" },
      el("div", {}, el("span", { class: "meta", text: "Moyenne indicative" }), el("strong", { class: "big g-" + grade(avg), text: avg == null ? "—" : fmt(avg) })),
      ues.length
        ? el("ul", { class: "chips" }, ues.map(({ u, x }) => el("li", { class: "chip", vars: { "--c": safeColor(u.color, "var(--accent)") }, text: `${u.code} · coef ${fmt(x.coef)}` })))
        : null,
    ),
    needDist && !state.hasSealed
      ? el("p", { class: "note-info", text: "Pour voir la répartition de la promo, reconnecte-toi en cochant « Rester connecté »." })
      : null,
    el("h2", { text: "Évaluations" }),
    m.evals.length
      ? m.evals.map((e) =>
          el(
            "article",
            { class: "eval-card" + (state.fresh.has(e.key) ? " is-new" : "") },
            el(
              "div",
              { class: "eval-top" },
              el(
                "div",
                { class: "row-main" },
                el("span", { class: "row-title", text: e.desc }),
                el("span", { class: "meta", text: [fmtDate(e.date), e.coef != null ? "coef " + fmt(e.coef) : null].filter(Boolean).join(", ") }),
              ),
              pill(e.note),
            ),
            e.note && isReal(e.note.value) ? promoBar(e.note) : null,
            e.note && isReal(e.note.value) ? distBlock(e) : null,
          ),
        )
      : el("p", { class: "meta", text: "Aucune évaluation pour l'instant." }),
  );
}

// ---------------------------------------------------------------------------
// Détail d'une UE + simulateur
// ---------------------------------------------------------------------------

const sims = new Map(); // code UE -> { target, values: Map(module -> note) }

function simState(ue, mods) {
  if (!sims.has(ue.code)) sims.set(ue.code, { target: 10, values: new Map(mods.map((x) => [x.code, x.moyenne ?? 10])) });
  return sims.get(ue.code);
}

function slider(value, onInput, label) {
  return el("input", {
    type: "range",
    min: 0,
    max: 20,
    step: 0.5,
    value: String(value),
    "aria-label": label,
    on: { input: (ev) => onInput(Number(ev.target.value)) },
  });
}

export function ueScreen(code) {
  const r = state.releve;
  const ue = (r.ues || []).find((x) => x.code === code);
  if (!ue) return el("main", { class: "screen" }, backBar("Compétence introuvable"));
  const mods = ue.modules.filter((x) => (x.coef || 0) > 0);
  const total = mods.reduce((s, x) => s + x.coef, 0);
  const color = safeColor(ue.color, "var(--accent)");
  const sim = simState(ue, mods);
  const titleOf = (c) => ((r.modules || []).find((m) => m.code === c) || {}).titre || c;

  // --- Objectif ---
  const targetLabel = el("strong", { text: `${fmt(sim.target)}/20` });
  const targetMsg = el("p", { class: "sim-msg", "aria-live": "polite" });
  const known = mods.filter((x) => x.moyenne != null);
  const remaining = mods.filter((x) => x.moyenne == null);
  const knownSum = known.reduce((s, x) => s + x.coef * x.moyenne, 0);
  const remCoef = remaining.reduce((s, x) => s + x.coef, 0);
  const updateTarget = () => {
    targetLabel.textContent = `${fmt(sim.target)}/20`;
    if (!remaining.length) {
      const cur = total > 0 ? knownSum / total : 0;
      targetMsg.textContent = `Tous les modules sont notés : estimation ${fmt(cur)}/20, objectif ${cur >= sim.target ? "atteint" : "pas atteint"}.`;
    } else {
      const need = (sim.target * total - knownSum) / remCoef;
      const names = remaining.map((x) => x.code).join(", ");
      if (need <= 0) targetMsg.textContent = `Objectif déjà assuré, même avec 0 dans ${plural(remaining.length, "module pas encore noté", "modules pas encore notés")}.`;
      else if (need > 20) targetMsg.textContent = `Objectif impossible : il faudrait ${fmt(need)} de moyenne sur ce qui reste.`;
      else targetMsg.textContent = `Il te faut au moins ${fmt(need)} de moyenne sur ${names}.`;
    }
  };
  updateTarget();

  // --- Simulation libre ---
  const simOut = el("strong", { class: "big" });
  const updateSim = () => {
    const v = total > 0 ? mods.reduce((s, x) => s + x.coef * (sim.values.get(x.code) ?? 10), 0) / total : 0;
    simOut.textContent = fmt(v);
    simOut.className = "big g-" + grade(v);
  };
  const valueLabels = new Map();
  const simRows = mods.map((x) => {
    const lab = el("span", { class: "sim-val", text: fmt(sim.values.get(x.code)) });
    valueLabels.set(x.code, lab);
    return el(
      "div",
      { class: "sim-row" },
      el("span", { class: "code", text: x.code }),
      slider(sim.values.get(x.code), (v) => {
        sim.values.set(x.code, v);
        lab.textContent = fmt(v);
        updateSim();
      }, `Moyenne simulée en ${x.code}`),
      lab,
    );
  });
  updateSim();

  return el(
    "main",
    { class: "screen" },
    backBar(ue.code, ue.titre),
    el(
      "section",
      { class: "summary-card", vars: { "--c": color } },
      el("div", {}, el("span", { class: "meta", text: "Moyenne de l'UE" }), el("strong", { class: "big g-" + grade(num(ue.moyenne && ue.moyenne.value)), text: fmt(ue.moyenne && ue.moyenne.value) })),
      el("p", { class: "meta", text: [ue.rang ? "Rang " + ue.rang : null, ue.ects ? ue.ects + " ECTS" : null, ue.moyenne && ue.moyenne.moy ? "promo " + fmt(ue.moyenne.moy) : null].filter(Boolean).join(", ") }),
    ),
    mods.length
      ? [
          el("h2", { text: "Ce qui compte dans cette UE" }),
          el(
            "ul",
            { class: "rows" },
            mods
              .slice()
              .sort((a, b) => b.coef - a.coef)
              .map((x) =>
                rowButton(
                  () => actions.go({ type: "module", code: x.code }),
                  el(
                    "span",
                    { class: "row-main" },
                    el("span", { class: "code", text: x.code }),
                    el("span", { class: "row-title", text: titleOf(x.code) }),
                    el("span", { class: "meta", text: `coef ${fmt(x.coef)}, ${Math.round((x.coef / total) * 100)} % de l'UE` }),
                    el("span", { class: "share", vars: { "--w": `${(x.coef / total) * 100}%`, "--c": color } }),
                  ),
                  el("span", { class: "pill soft g-" + grade(x.moyenne), text: x.moyenne == null ? "—" : fmt(x.moyenne) }),
                ),
              ),
          ),
          el("h2", { text: "Simulateur" }),
          el(
            "section",
            { class: "card sim" },
            el("label", { class: "sim-target" }, el("span", {}, "Objectif : ", targetLabel), slider(sim.target, (v) => {
              sim.target = v;
              updateTarget();
            }, "Objectif de moyenne pour l'UE")),
            targetMsg,
            el("div", { class: "sim-head" }, el("div", {}, el("strong", { text: "Simulation libre" }), el("p", { class: "meta", text: "Bouge les moyennes pour voir le résultat." })), simOut),
            simRows,
            el("button", {
              class: "btn ghost",
              type: "button",
              text: "Réinitialiser",
              on: {
                click: () => {
                  sims.delete(ue.code);
                  actions.rerender();
                },
              },
            }),
            el("p", { class: "meta", text: "Estimation à partir des coefficients de l'UE, sans bonus ni malus. La moyenne officielle reste celle de ScoDoc." }),
          ),
        ]
      : el("p", { class: "meta", text: "Aucun coefficient connu pour cette UE." }),
  );
}

// ---------------------------------------------------------------------------
// Absences
// ---------------------------------------------------------------------------

export function absencesScreen() {
  const r = state.releve;
  const list = r.absences || [];
  const byDay = new Map();
  for (const a of list) {
    const k = a.date || "Date inconnue";
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(a);
  }
  const justified = list.filter((a) => a.justifie).length;
  return el(
    "main",
    { class: "screen" },
    el("h1", { class: "page-title", text: "Absences" }),
    el(
      "dl",
      { class: "abs-stats" },
      el("div", {}, el("dt", { text: "Injustifiées" }), el("dd", { class: "g-" + (Number(r.absInjust) > 0 ? "warn" : "high"), text: r.absInjust ?? String(list.length - justified) })),
      el("div", {}, el("dt", { text: "Total" }), el("dd", { text: r.absTotal ?? String(list.length) })),
      el("div", {}, el("dt", { text: "Unité" }), el("dd", { text: r.absMetrique || "—" })),
    ),
    list.length
      ? [...byDay].map(([day, items]) =>
          el(
            "section",
            { class: "block" },
            el("h2", { class: "day", text: fmtDay(day) }),
            el(
              "ul",
              { class: "rows" },
              items.map((a) =>
                el(
                  "li",
                  { class: "row" },
                  el(
                    "div",
                    { class: "row-main" },
                    el("span", { class: "row-title", text: a.matiere || "Matière non précisée" }),
                    el("span", { class: "meta", text: [a.debut && a.fin ? `${a.debut} – ${a.fin}` : a.debut, a.statut, a.enseignant].filter(Boolean).join(", ") }),
                  ),
                  el("span", { class: "tag " + (a.justifie ? "ok" : "bad"), text: a.justifie ? "justifiée" : "injustifiée" }),
                ),
              ),
            ),
          ),
        )
      : el("p", { class: "empty", text: "Aucune absence sur ce semestre." }),
  );
}
