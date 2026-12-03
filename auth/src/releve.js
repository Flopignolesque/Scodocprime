// Mise en forme du relevé ScoDoc (port de app/.../data/Models.kt → Parser).
// Le navigateur ne reçoit que ce résumé : chaque champ est typé, borné en longueur, et rien d'autre ne passe.

const MAX_STR = 300;

function str(v) {
  if (v == null) return null;
  if (typeof v === "object") return Array.isArray(v) ? null : str(v.value);
  const t = String(v).trim();
  if (!t || t === "null") return null;
  return t.length > MAX_STR ? t.slice(0, MAX_STR) : t;
}
const s = (o, k) => (o && typeof o === "object" ? str(o[k]) : null);
const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);
const toD = (x) => {
  if (x == null) return null;
  const n = parseFloat(String(x).replace(",", ".").trim());
  return Number.isFinite(n) ? n : null;
};

export function isReal(v) {
  if (v == null) return false;
  const t = String(v).trim().toUpperCase();
  return t !== "" && !["~", "-", "NA", "ATT"].includes(t);
}

export function semestres(json) {
  const arr = Array.isArray(json) ? json : (obj(json) && (json.semestres || json.data)) || [];
  const out = [];
  for (const o of Array.isArray(arr) ? arr.slice(0, 40) : []) {
    if (o && typeof o === "object") {
      const id = s(o, "formsemestre_id") ?? s(o, "id");
      if (!id || !/^\d{1,12}$/.test(id)) continue;
      out.push({
        id,
        titre: s(o, "titre_num") ?? s(o, "titre") ?? s(o, "titre_formation") ?? "Semestre " + (s(o, "semestre_id") ?? id),
        annee: s(o, "annee_scolaire") ?? s(o, "anneescolaire") ?? s(o, "annee_universitaire"),
      });
    } else {
      const id = str(o);
      if (id && /^\d{1,12}$/.test(id)) out.push({ id, titre: "Semestre " + id, annee: null });
    }
  }
  return out;
}

export const current = (sems) =>
  sems.reduce((a, b) => (a == null || (Number(b.id) || 0) > (Number(a.id) || 0) ? b : a), null);

function fraction(o, a, b) {
  const v = s(o, a);
  if (v == null) return null;
  const t = s(o, b);
  return t != null ? `${v} / ${t}` : v;
}

function noteVal(any) {
  if (obj(any)) {
    const v = s(any, "value");
    return v == null ? null : { value: v, min: s(any, "min"), max: s(any, "max"), moy: s(any, "moy") };
  }
  const v = str(any);
  return v == null ? null : { value: v, min: null, max: null, moy: null };
}

const color = (c) => (typeof c === "string" && /^#[0-9a-fA-F]{3,8}$/.test(c.trim()) ? c.trim() : null);

function ue(code, o) {
  const m = o.moyenne;
  const modules = [];
  for (const key of ["ressources", "saes"]) {
    const mo = obj(o[key]);
    if (!mo) continue;
    for (const c of Object.keys(mo).slice(0, 80)) {
      const x = obj(mo[c]);
      modules.push({ code: str(c), coef: toD(s(x, "coef")), moyenne: toD(str(x && x.moyenne)) });
    }
  }
  return {
    code: str(code),
    titre: s(o, "titre") ?? str(code),
    color: color(o.color),
    moyenne: noteVal(m),
    rang: obj(m) ? fraction(m, "rang", "total") : null,
    ects: fraction(obj(o.ECTS), "acquis", "total"),
    bonus: s(o, "bonus"),
    malus: s(o, "malus"),
    modules,
  };
}

// ---------- Répartition des notes (format variable selon la passerelle) ----------

const REPART_KEYS = [
  "repartition", "répartition", "repartition_notes", "histogramme", "histogram", "histo",
  "distribution", "notes_promo", "notes_groupe", "notes",
];
const idx = (v) => Math.max(0, Math.min(19, Math.trunc(v)));
const firstNum = (t) => {
  const m = String(t ?? "").match(/-?\d+([.,]\d+)?/);
  return m ? toD(m[0]) : null;
};

function toBins(src) {
  const bins = new Array(20).fill(0);
  if (Array.isArray(src)) {
    if (!src.length) return null;
    if (obj(src[0])) {
      for (const o of src.slice(0, 500)) {
        if (!obj(o)) continue;
        const start = toD(s(o, "min") ?? s(o, "borne_inf") ?? s(o, "debut") ?? s(o, "note") ?? s(o, "valeur")) ?? firstNum(s(o, "label"));
        if (start == null) continue;
        const n = toD(s(o, "nb") ?? s(o, "count") ?? s(o, "effectif") ?? s(o, "n") ?? s(o, "nombre")) ?? 1;
        bins[idx(start)] += Math.max(0, Math.trunc(n));
      }
    } else {
      const values = src.slice(0, 2000).map((x) => toD(str(x))).filter((x) => x != null);
      if (!values.length) return null;
      const allInts = values.every((v) => v === Math.floor(v) && v >= 0);
      if (allInts && (values.length === 20 || values.length === 21)) values.forEach((c, i) => (bins[Math.min(i, 19)] += c));
      else values.forEach((v) => bins[idx(v)]++);
    }
  } else if (obj(src)) {
    for (const k of Object.keys(src).slice(0, 100)) {
      const start = firstNum(k);
      const n = toD(str(src[k]));
      if (start == null || n == null) continue;
      bins[idx(start)] += Math.max(0, Math.trunc(n));
    }
  } else return null;
  return bins;
}

function repartition(e) {
  const noteObj = obj(e.note);
  for (const k of REPART_KEYS) {
    const src = e[k] != null ? e[k] : noteObj ? noteObj[k] : null;
    const bins = src != null ? toBins(src) : null;
    if (bins && bins.reduce((a, b) => a + b, 0) > 0) return bins;
  }
  return null;
}

function modules(o, sae) {
  const out = [];
  if (!obj(o)) return out;
  for (const code of Object.keys(o).slice(0, 80)) {
    const m = obj(o[code]);
    if (!m) continue;
    const evs = Array.isArray(m.evaluations) ? m.evaluations.slice(0, 80) : [];
    const evals = [];
    evs.forEach((e, i) => {
      if (!obj(e)) return;
      const id = s(e, "id") ?? String(i);
      evals.push({
        key: `${str(code)}|${id}`,
        id,
        desc: s(e, "description") ?? `Évaluation ${i + 1}`,
        date: s(e, "date"),
        coef: s(e, "coef"),
        note: noteVal(e.note),
        repartition: repartition(e),
      });
    });
    out.push({ id: s(m, "id") ?? s(m, "moduleimpl_id"), code: str(code), titre: s(m, "titre") ?? str(code), sae, evals });
  }
  return out;
}

// ---------- Absences ----------

function isoTime(v) {
  const m = v && String(v).match(/T(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : null;
}

export function fmtHour(v) {
  if (v == null) return null;
  const d = toD(v);
  if (d != null && /^\s*\d+([.,]\d+)?\s*$/.test(v)) {
    const h = Math.trunc(d);
    const mi = Math.round((d - h) * 60);
    return mi === 0 ? `${h}h` : `${h}h${String(mi).padStart(2, "0")}`;
  }
  const m = String(v).match(/^(\d{1,2}):(\d{2})/);
  if (m) return m[2] === "00" ? `${Number(m[1])}h` : `${Number(m[1])}h${m[2]}`;
  return str(v);
}

function absence(o, keyDate) {
  const dateRaw =
    s(o, "date") ?? s(o, "date_debut") ?? s(o, "dateDebut") ?? s(o, "jour") ?? (keyDate && /^\d{4}-\d{2}-\d{2}/.test(keyDate) ? keyDate : null);
  const statut = s(o, "statut") ?? s(o, "etat") ?? s(o, "type");
  if (dateRaw == null && statut == null) return null;
  const debut = s(o, "debut") ?? s(o, "heure_debut") ?? isoTime(s(o, "date_debut"));
  const fin = s(o, "fin") ?? s(o, "heure_fin") ?? isoTime(s(o, "date_fin"));
  const j = o.justifie ?? o.est_just ?? o.justifiee ?? o.justif;
  const justifie =
    typeof j === "boolean" ? j : typeof j === "number" ? j !== 0 : typeof j === "string" ? /^(true|1|oui)$/i.test(j) : false;
  const matiere =
    s(o, "matiereComplet") ?? s(o, "matiere") ?? s(o, "module") ?? s(o, "titre_module") ?? s(o, "ressource") ?? s(o, "desc") ?? s(o, "description");
  const ens = s(o, "enseignant");
  return {
    date: dateRaw ? dateRaw.slice(0, 10) : null,
    debut: fmtHour(debut),
    fin: fmtHour(fin),
    matiere,
    statut,
    justifie,
    enseignant: ens && !/^non défini$/i.test(ens) ? ens : null,
    sortKey: (dateRaw ?? "") + " " + (debut ?? ""),
  };
}

function parseAbs(src) {
  let list = [];
  if (Array.isArray(src)) list = src.slice(0, 1000).map((o) => (obj(o) ? absence(o, null) : null));
  else if (obj(src)) {
    for (const k of Object.keys(src).slice(0, 1000)) {
      const v = src[k];
      if (Array.isArray(v)) for (const o of v.slice(0, 50)) list.push(obj(o) ? absence(o, k) : null);
      else if (obj(v)) list.push(absence(v, k));
    }
  }
  return list.filter((a) => a && !/pr[ée]sent/i.test(a.statut || ""));
}

export function releve(root, sem, sems) {
  root = obj(root) || {};
  const r = obj(root["relevé"]) || obj(root.releve) || root;
  const etu = obj(r.etudiant);
  const nom = etu ? (s(etu, "nomprenom") ?? ([s(etu, "prenom"), s(etu, "nom")].filter(Boolean).join(" ") || null)) : null;
  const formation = obj(r.formation) ? (s(r.formation, "titre_officiel") ?? s(r.formation, "titre")) : null;
  const se = obj(r.semestre);
  const rangAny = se ? se.rang : null;
  const rang = obj(rangAny) ? fraction(rangAny, "value", "total") : str(rangAny);
  const abs = se ? obj(se.absences) : null;
  const num = s(se, "numero");
  const annee = s(se, "annee_universitaire");
  const titreSemestre = num ? (annee ? `Semestre ${num} · ${annee}` : `Semestre ${num}`) : sem?.titre ?? null;

  const ues = obj(r.ues) ? Object.keys(r.ues).slice(0, 30).map((k) => (obj(r.ues[k]) ? ue(k, r.ues[k]) : null)).filter(Boolean) : [];
  const mods = [...modules(r.ressources, false), ...modules(r.saes, true)];
  const byId = new Map(mods.filter((m) => m.id).map((m) => [m.id, m]));

  let absRaw = [];
  for (const src of [root.absences, r.absences, root.assiduites, r.assiduites, root.absencesDetail]) {
    const l = parseAbs(src);
    if (l.length) {
      absRaw = l;
      break;
    }
  }
  const absences = absRaw
    .map((a) => {
      const m = a.matiere ? byId.get(a.matiere) : null;
      if (m) return { ...a, matiere: `${m.code} · ${m.titre}` };
      if (a.matiere && /^non défini$/i.test(a.matiere)) return { ...a, matiere: null };
      return a;
    })
    .sort((a, b) => b.sortKey.localeCompare(a.sortKey))
    .map(({ sortKey, ...a }) => a);

  return {
    semestre: sem ? { id: sem.id, titre: sem.titre } : null,
    semestres: (sems || []).map((x) => ({ id: x.id, titre: x.titre, annee: x.annee })),
    nom,
    formation,
    titreSemestre,
    moyenne: noteVal(se ? se.notes : null),
    rang,
    absInjust: s(abs, "injustifie"),
    absTotal: s(abs, "total"),
    absMetrique: s(abs, "metrique"),
    situation: s(se, "situation"),
    ects: fraction(se ? obj(se.ECTS) : null, "acquis", "total"),
    ues,
    modules: mods,
    absences,
  };
}
