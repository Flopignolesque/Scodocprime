// Connexion CAS + lecture de la passerelle ScoDoc étudiant (port de ios/ScoDocPrime.js).
//
// Règles de sécurité :
// - safeFetch est le SEUL appel réseau du Worker auth (vérifié par les tests) ;
// - HTTPS obligatoire, hôte dans la liste blanche, redirections suivies à la main et revérifiées à chaque saut ;
// - le mot de passe n'est posté que si la page ET la cible du formulaire sont sur l'hôte du CAS ;
// - les cookies vivent dans un objet local à la requête et disparaissent avec elle.

export const SCODOC_HOST = "scodocetudiant.iut-blagnac.fr";
export const CAS_HOST = "authc.univ-toulouse.fr";
export const ALLOWED_HOSTS = new Set([SCODOC_HOST, CAS_HOST]);
export const BASE = `https://${SCODOC_HOST}`;

const MAX_HOPS = 15;
const MAX_REQUESTS = 48; // connexion (~8) + relevé + jusqu'à 30 répartitions, sous la limite de 50 sous-requêtes
const TIMEOUT_MS = 15000;
const MAX_BODY = 4 * 1024 * 1024;

export class AuthError extends Error {
  constructor(code) {
    super(code);
    this.code = code; // "badcreds" | "blocked" | "upstream" | "auth"
  }
}

function parseUrl(u) {
  try {
    return new URL(u);
  } catch {
    return null;
  }
}

/** Vérifie qu'une URL est autorisée. Renvoie l'objet URL ou lève une AuthError("blocked"). */
export function checkUrl(u) {
  const p = parseUrl(u);
  if (!p || p.protocol !== "https:" || p.username || p.password || p.port !== "" || !ALLOWED_HOSTS.has(p.hostname)) {
    throw new AuthError("blocked");
  }
  return p;
}

/**
 * Mode test uniquement : redirige le TRANSPORT des hôtes autorisés vers un faux serveur local.
 * La vérification de la liste blanche reste faite sur l'URL réelle ; et la cible ne peut être que 127.0.0.1.
 * En production (aucune variable TEST_UPSTREAM), rien ne change ; si elle était posée par erreur, Cloudflare
 * refuse de toute façon les connexions vers 127.0.0.1.
 */
function transportUrl(env, p) {
  if (!env.TEST_UPSTREAM) return p.href;
  let map;
  try {
    map = JSON.parse(env.TEST_UPSTREAM);
  } catch {
    throw new AuthError("blocked");
  }
  const target = map[p.hostname];
  if (typeof target !== "string" || !/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(target)) throw new AuthError("blocked");
  return target + p.pathname + p.search;
}

export class CasSession {
  constructor(env) {
    this.env = env;
    this.jar = new Map(); // domaine -> Map(nom -> valeur)
    this.count = 0;
  }

  storeCookies(host, resp) {
    const list = typeof resp.headers.getSetCookie === "function" ? resp.headers.getSetCookie() : [];
    for (const line of list) {
      const parts = line.split(";").map((s) => s.trim());
      const m = parts[0].match(/^([^=\s]+)=(.*)$/);
      if (!m) continue;
      let domain = host;
      let expired = false;
      for (const a of parts.slice(1)) {
        const [k, ...v] = a.split("=");
        const key = k.toLowerCase();
        const val = v.join("=");
        if (key === "domain" && val) {
          const d = val.replace(/^\./, "").toLowerCase();
          if (host === d || host.endsWith("." + d)) domain = d; // pas de cookie posé pour un autre domaine
        } else if (key === "max-age" && Number(val) <= 0) expired = true;
        else if (key === "expires" && Date.parse(val) < Date.now()) expired = true;
      }
      if (!this.jar.has(domain)) this.jar.set(domain, new Map());
      if (expired || m[2] === "" || m[2] === "deleted") this.jar.get(domain).delete(m[1]);
      else this.jar.get(domain).set(m[1], m[2]);
    }
  }

  cookieHeader(host) {
    const out = [];
    for (const [d, cookies] of this.jar) {
      if (host === d || host.endsWith("." + d)) for (const [n, v] of cookies) out.push(`${n}=${v}`);
    }
    return out.join("; ");
  }

  /** Requête HTTP avec suivi manuel des redirections. Renvoie { code, body, url }. */
  async request(url, opts = {}) {
    let method = opts.method || "GET";
    let body = opts.body ?? null;
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const p = checkUrl(url);
      if (++this.count > MAX_REQUESTS) throw new AuthError("upstream");
      const headers = {
        Accept: "application/json, text/html;q=0.9, */*;q=0.8",
        "Accept-Language": "fr-FR,fr;q=0.9",
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
      };
      const ck = this.cookieHeader(p.hostname);
      if (ck) headers.Cookie = ck;
      if (body != null) {
        headers["Content-Type"] = "application/x-www-form-urlencoded";
        if (opts.referer) {
          const r = checkUrl(opts.referer);
          headers.Referer = r.href;
          headers.Origin = r.origin;
        }
      }
      let resp;
      try {
        // eslint-disable-next-line no-restricted-globals -- seul appel réseau du Worker auth
        resp = await fetch(transportUrl(this.env, p), {
          method,
          headers,
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch {
        throw new AuthError("upstream");
      }
      this.storeCookies(p.hostname, resp);
      const code = resp.status;
      if (code >= 300 && code < 400) {
        const loc = resp.headers.get("location");
        await resp.body?.cancel();
        if (!loc) return { code, body: "", url: p.href };
        url = new URL(loc, p.href).href; // vérifiée au tour suivant
        if (code !== 307 && code !== 308) {
          method = "GET";
          body = null;
        }
        continue;
      }
      const text = await readLimited(resp);
      return { code, body: text, url: p.href };
    }
    throw new AuthError("upstream");
  }
}

async function readLimited(resp) {
  const len = Number(resp.headers.get("content-length") || 0);
  if (len > MAX_BODY) throw new AuthError("upstream");
  const buf = await resp.arrayBuffer();
  if (buf.byteLength > MAX_BODY) throw new AuthError("upstream");
  return new TextDecoder().decode(buf);
}

// ---------------------------------------------------------------------------
// Formulaire CAS
// ---------------------------------------------------------------------------

function decodeHtml(s) {
  if (!s || s.indexOf("&") < 0) return s || "";
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|quot|apos|lt|gt);/g, (_, e) => {
    if (e === "amp") return "&";
    if (e === "quot") return '"';
    if (e === "apos") return "'";
    if (e === "lt") return "<";
    if (e === "gt") return ">";
    const n = e.startsWith("#x") ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
  });
}

function attrs(s) {
  const o = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m;
  while ((m = re.exec(s))) {
    const v = m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : m[5];
    o[m[1].toLowerCase()] = decodeHtml(v || "");
  }
  return o;
}

export function findForm(html, pageUrl) {
  if (!html || !/password/i.test(html)) return null;
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let f;
  while ((f = formRe.exec(html))) {
    const inputs = [];
    const inRe = /<(input|button)\b([^>]*)>/gi;
    let m;
    while ((m = inRe.exec(f[2]))) inputs.push({ tag: m[1].toLowerCase(), a: attrs(m[2]) });
    const pw = inputs.find((i) => (i.a.type || "").toLowerCase() === "password" && i.a.name);
    if (!pw) continue;
    const user = inputs.find((i) => {
      const t = (i.a.type || "text").toLowerCase();
      return i.tag === "input" && i.a.name && i.a.name !== pw.a.name && (t === "text" || t === "email");
    });
    if (!user) continue;
    const fields = {};
    for (const i of inputs) {
      if (!i.a.name) continue;
      const t = (i.a.type || (i.tag === "button" ? "submit" : "text")).toLowerCase();
      if (t === "hidden") fields[i.a.name] = i.a.value || "";
      else if (t === "submit" && !(i.a.name in fields)) fields[i.a.name] = i.a.value || "";
    }
    const action = attrs(f[1]).action || pageUrl;
    let actionUrl;
    try {
      actionUrl = new URL(action, pageUrl).href;
    } catch {
      continue;
    }
    return { action: actionUrl, fields, userField: user.a.name, passField: pw.a.name };
  }
  return null;
}

/**
 * Poste le formulaire CAS. `creds` est un objet { user, pass } : on efface pass dès l'envoi.
 * Mot de passe envoyé uniquement si la page et l'action sont en HTTPS sur l'hôte du CAS.
 */
export async function login(sess, page, creds) {
  const form = findForm(page.body, page.url);
  if (!form) throw new AuthError("auth");
  const pageUrl = checkUrl(page.url);
  const actionUrl = checkUrl(form.action);
  if (pageUrl.hostname !== CAS_HOST || actionUrl.hostname !== CAS_HOST) throw new AuthError("blocked");
  const fields = Object.assign({}, form.fields);
  fields[form.userField] = creds.user;
  fields[form.passField] = creds.pass;
  let body = new URLSearchParams(fields).toString();
  fields[form.passField] = null;
  creds.pass = null; // on ne garde plus le mot de passe (voir les limites de JS dans docs/web/SECURITE.md)
  const res = await sess.request(actionUrl.href, { method: "POST", body, referer: pageUrl.href });
  body = null;
  if (findForm(res.body, res.url)) throw new AuthError("badcreds");
  return res;
}

// ---------------------------------------------------------------------------
// API de la passerelle
// ---------------------------------------------------------------------------

function parseJson(text) {
  const t = String(text || "").trim().replace(/^﻿/, "");
  if (!t.startsWith("{") && !t.startsWith("[")) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

/**
 * Lit services/data.php?q=… ; se connecte au CAS si nécessaire (une seule fois avec le mot de passe).
 * `creds` peut déjà être consommé (pass = null) : on compte alors sur les cookies obtenus.
 */
export async function getData(sess, q, extra, creds) {
  const url = `${BASE}/services/data.php?q=${encodeURIComponent(q)}${extra || ""}`;
  let attempts = 0;
  const relog = async (page) => {
    if (findForm(page.body, page.url)) {
      if (creds.pass == null) throw new AuthError("auth");
      await login(sess, page, creds);
    }
  };
  for (;;) {
    const r = await sess.request(url);
    const parsed = parseJson(r.body);
    const isObj = parsed && !Array.isArray(parsed) && typeof parsed === "object";
    if (isObj && parsed.redirect) {
      if (attempts++ >= 2) throw new AuthError("auth");
      let target;
      try {
        target = new URL(String(parsed.redirect), BASE + "/").href;
      } catch {
        throw new AuthError("blocked");
      }
      await relog(await sess.request(target));
      continue;
    }
    if (isObj && (parsed.erreur || parsed.error)) {
      const msg = String(parsed.erreur || parsed.error);
      if (/auth|connect/i.test(msg)) {
        if (attempts++ >= 2) throw new AuthError("auth");
        await relog(await sess.request(`${BASE}/services/doAuth.php?href=${encodeURIComponent(BASE + "/")}`));
        continue;
      }
      throw new AuthError("upstream");
    }
    if (parsed !== undefined) return parsed;
    if (findForm(r.body, r.url) && attempts++ < 2) {
      await relog(r);
      continue;
    }
    throw new AuthError(r.code === 401 || r.code === 403 || String(r.body).trim().startsWith("<") ? "auth" : "upstream");
  }
}
