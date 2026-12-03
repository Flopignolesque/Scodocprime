// Worker « auth » : seul composant qui parle au CAS et à ScoDoc.
// - Aucune route publique : appelé uniquement par le Worker web via service binding.
// - Aucun console.*, observabilité coupée (wrangler.toml), erreurs génériques.
// - Par défaut rien n'est stocké : ni mot de passe, ni notes. Seulement des nonces (2 min) et des compteurs
//   de tentatives indexés par empreinte HMAC (jamais l'identifiant ni l'IP en clair).

import { AuthError, CasSession, getData } from "./cas.js";
import { CryptoError, hmacHex, openEnvelope, publicKey, seal, unseal } from "./crypto.js";
import { current, releve, semestres } from "./releve.js";

const MIN = 60 * 1000;
const SEAL_TTL = 30 * 24 * 60 * MIN;
const MAX_BODY = 16 * 1024;

// Limites (fenêtre glissante par paquets)
const LIMITS = {
  ipTry: { max: 30, win: 10 * MIN },
  userTry: { max: 10, win: 10 * MIN },
  sessTry: { max: 30, win: 60 * MIN },
  ipFail: { max: 5, win: 10 * MIN },
  userFail: { max: 5, win: 10 * MIN },
};
const ALERT_FAILS = 20; // échecs (tous comptes) par 10 min avant alerte

class HttpError extends Error {
  constructor(status, msg, extra) {
    super(msg);
    this.status = status;
    this.extra = extra || {};
  }
}

const MSG = {
  invalid: "Requête invalide",
  expired: "Requête expirée, réessaie",
  rate: "Trop de tentatives, réessaie dans quelques minutes",
  badcreds: "Identifiant ou mot de passe incorrect",
  upstream: "Connexion à ScoDoc impossible pour le moment",
  relogin: "Reconnecte-toi",
  server: "Erreur serveur",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

// ---------------------------------------------------------------------------
// Compteurs
// ---------------------------------------------------------------------------

async function bump(env, key, lim, now) {
  const b = Math.floor(now / lim.win);
  const row = await env.AUTH_DB.prepare(
    "INSERT INTO rl(k, exp, c) VALUES(?, ?, 1) ON CONFLICT(k) DO UPDATE SET c = c + 1 RETURNING c",
  ).bind(`${key}@${b}`, (b + 2) * lim.win).first();
  return row ? row.c : 1;
}

async function peek(env, key, lim, now) {
  const b = Math.floor(now / lim.win);
  const row = await env.AUTH_DB.prepare("SELECT c FROM rl WHERE k = ?").bind(`${key}@${b}`).first();
  return row ? row.c : 0;
}

async function useNonceFactory(env) {
  return async (nonce, exp) => {
    const r = await env.AUTH_DB.prepare("INSERT OR IGNORE INTO nonces(n, exp) VALUES(?, ?)").bind(nonce, exp).run();
    return r.meta.changes === 1;
  };
}

async function purge(env, now) {
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("DELETE FROM nonces WHERE exp < ?").bind(now),
    env.AUTH_DB.prepare("DELETE FROM rl WHERE exp < ?").bind(now),
  ]);
}

async function recordFailure(env, keys, now) {
  await bump(env, keys.ipFail, LIMITS.ipFail, now);
  if (keys.userFail) await bump(env, keys.userFail, LIMITS.userFail, now);
  const b = Math.floor(now / (10 * MIN));
  await env.AUTH_DB.prepare(
    "INSERT INTO alerts(bucket, fails) VALUES(?, 1) ON CONFLICT(bucket) DO UPDATE SET fails = fails + 1",
  ).bind(b).run();
}

// ---------------------------------------------------------------------------
// Coeur : connexion CAS + lecture du relevé
// ---------------------------------------------------------------------------

const MAX_DIST = 30; // reste sous la limite de 50 sous-requêtes par exécution du Worker
const DIST_PARALLEL = 5;

/** Répartition des notes de la promo pour une évaluation (requête listeNotes du site). */
function distOf(raw) {
  if (!Array.isArray(raw)) return null;
  if (raw.length && String(raw[0]).toLowerCase() === "too low") return { few: true };
  const values = raw.slice(0, 2000).map((x) => parseFloat(String(x).replace(",", "."))).filter((x) => Number.isFinite(x) && x >= 0 && x <= 20);
  if (values.length < 5) return { few: true };
  const bins = new Array(21).fill(0); // 21 colonnes comme sur le site et l'appli : 0, 1, …, 20
  for (const v of values) bins[Math.min(20, Math.trunc(v))]++;
  return { bins, n: values.length };
}

async function fetchReleve(env, creds, semId, distIds) {
  const sess = new CasSession(env);
  const raw = await getData(sess, "semestresEtudiant", "", creds);
  const sems = semestres(raw);
  if (!sems.length) throw new AuthError("upstream");
  const sem = (semId && sems.find((x) => x.id === semId)) || current(sems);
  const rel = await getData(sess, "relevéEtudiant", "&semestre=" + encodeURIComponent(sem.id), creds);
  const out = releve(rel, sem, sems);
  if (distIds && distIds.length) {
    // Seulement des évaluations présentes dans CE relevé (pas de requête arbitraire vers ScoDoc).
    const known = new Set(out.modules.flatMap((m) => m.evals.map((e) => e.id)));
    const dist = {};
    const queue = distIds.filter((x) => known.has(x)).slice(0, MAX_DIST);
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        try {
          dist[id] = distOf(await getData(sess, "listeNotes", "&eval=" + encodeURIComponent(id), creds));
        } catch {
          dist[id] = null; // la répartition est un bonus : son échec ne casse pas le relevé
        }
      }
    };
    await Promise.all(Array.from({ length: DIST_PARALLEL }, worker));
    out.dist = dist;
  }
  return out;
}

async function readEnvelope(req) {
  const len = Number(req.headers.get("content-length") || 0);
  if (len > MAX_BODY) throw new HttpError(413, MSG.invalid);
  const text = await req.text();
  if (text.length > MAX_BODY) throw new HttpError(413, MSG.invalid);
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, MSG.invalid);
  }
}

function sessionInfo(req) {
  const pub = req.headers.get("x-sp-pub") || "";
  const ip = req.headers.get("x-sp-ip") || "";
  if (!/^[A-Za-z0-9_-]{22,64}$/.test(pub)) throw new HttpError(400, MSG.invalid);
  return { pub, ip };
}

async function loginOrRefresh(req, env, now, purpose) {
  const { pub, ip } = sessionInfo(req);
  const envelope = await readEnvelope(req);
  const ipKey = "ip:" + (await hmacHex(env, "ip", ip));

  // Limites avant tout travail coûteux.
  if ((await peek(env, ipKey + ":f", LIMITS.ipFail, now)) >= LIMITS.ipFail.max) throw new HttpError(429, MSG.rate);
  if ((await bump(env, ipKey, LIMITS.ipTry, now)) > LIMITS.ipTry.max) throw new HttpError(429, MSG.rate);
  if ((await bump(env, "s:" + pub, LIMITS.sessTry, now)) > LIMITS.sessTry.max) throw new HttpError(429, MSG.rate);

  let payload;
  try {
    payload = await openEnvelope(env, envelope, purpose, pub, now, await useNonceFactory(env));
  } catch (e) {
    if (e instanceof CryptoError) throw new HttpError(400, e.message === "expired" ? MSG.expired : MSG.invalid);
    throw e;
  }

  let creds = null;
  try {
    if (purpose === "login") {
      if (typeof payload.user !== "string" || typeof payload.pass !== "string") throw new HttpError(400, MSG.invalid);
      const user = payload.user.trim();
      if (!user || user.length > 128 || !payload.pass || payload.pass.length > 256) throw new HttpError(400, MSG.invalid);
      creds = { user, pass: payload.pass };
    } else {
      try {
        creds = await unseal(env, payload.sealed, pub, now);
      } catch {
        throw new HttpError(401, MSG.relogin, { relogin: true });
      }
    }
    payload.pass = null;
    payload.sealed = null;

    const userKey = "u:" + (await hmacHex(env, "user", creds.user.toLowerCase()));
    if ((await peek(env, userKey + ":f", LIMITS.userFail, now)) >= LIMITS.userFail.max) throw new HttpError(429, MSG.rate);
    if ((await bump(env, userKey, LIMITS.userTry, now)) > LIMITS.userTry.max) throw new HttpError(429, MSG.rate);

    // Scelle AVANT d'utiliser le mot de passe (login() l'efface après l'envoi au CAS).
    const wantSeal = purpose === "refresh" || payload.remember === true;
    const sealed = wantSeal ? await seal(env, creds, pub, now + SEAL_TTL) : null;
    const semId = typeof payload.sem === "string" && /^\d{1,12}$/.test(payload.sem) ? payload.sem : null;
    const distIds = Array.isArray(payload.dist)
      ? [...new Set(payload.dist.filter((x) => typeof x === "string" && /^\d{1,12}$/.test(x)))].slice(0, MAX_DIST)
      : null;

    let data;
    try {
      data = await fetchReleve(env, creds, semId, distIds);
    } catch (e) {
      if (e instanceof AuthError && e.code === "badcreds") {
        await recordFailure(env, { ipFail: ipKey + ":f", userFail: userKey + ":f" }, now);
        throw new HttpError(401, MSG.badcreds, { relogin: purpose === "refresh" });
      }
      throw new HttpError(502, MSG.upstream);
    }
    return { releve: data, sealed: purpose === "login" ? sealed : undefined };
  } finally {
    if (creds) {
      creds.pass = null;
      creds.user = null;
    }
    creds = null;
  }
}

async function route(req, env, now) {
  const url = new URL(req.url);
  const p = url.pathname;
  if (p === "/pubkey" && req.method === "GET") return publicKey(env);
  if (p === "/login" && req.method === "POST") return loginOrRefresh(req, env, now, "login");
  if (p === "/refresh" && req.method === "POST") return loginOrRefresh(req, env, now, "refresh");
  if (p === "/alerts" && req.method === "GET") {
    const b = Math.floor(now / (10 * MIN));
    const row = await env.AUTH_DB.prepare("SELECT fails FROM alerts WHERE bucket = ?").bind(b).first();
    const fails = row ? row.fails : 0;
    return { fails, alert: fails > ALERT_FAILS };
  }
  throw new HttpError(404, MSG.invalid);
}

export default {
  async fetch(req, env, ctx) {
    const now = Date.now();
    try {
      const res = json(await route(req, env, now));
      if (Math.random() < 0.05) ctx.waitUntil(purge(env, now).catch(() => {}));
      return res;
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, ...e.extra }, e.status);
      return json({ error: MSG.server }, 500); // pas de log : le message pourrait contenir des données
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(purge(env, Date.now()).catch(() => {}));
  },
};
