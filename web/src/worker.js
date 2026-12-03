// Worker « web » : sert le site (fichiers statiques) et la passerelle /api.
// - Session : cookie __Host-sid (HttpOnly; Secure; SameSite=Strict), stocké haché en base.
// - Anti-CSRF : en-tête X-CSRF lié à la session + Origin/Sec-Fetch-Site vérifiés sur toute écriture.
// - En-têtes de sécurité (CSP stricte, HSTS, DENY…) sur TOUTES les réponses.
// - Il ne voit jamais un mot de passe en clair : il relaie une enveloppe chiffrée que seul le Worker auth ouvre.
// - Aucun console.* et observabilité coupée : les corps de requête ne sont jamais journalisés.

import FILES from "./assets.gen.js";

const COOKIE = "__Host-sid";
const SESSION_TTL = 30 * 24 * 3600 * 1000;
const TOUCH_EVERY = 3600 * 1000;
const MAX_BODY = 16 * 1024;

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "require-trusted-types-for 'script'",
  "trusted-types sp-sw",
].join("; ");

const SECURITY_HEADERS = {
  "Content-Security-Policy": CSP,
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
};

function withSecurity(resp, { noStore = false } = {}) {
  const r = new Response(resp.body, resp);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) r.headers.set(k, v);
  if (noStore) r.headers.set("Cache-Control", "no-store");
  r.headers.delete("Server-Timing");
  return r;
}

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...extra } });

class HttpError extends Error {
  constructor(status, msg) {
    super(msg);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Outils
// ---------------------------------------------------------------------------

const te = new TextEncoder();

function b64u(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const randomId = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", te.encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmac(env, label, data) {
  if (!env.WEB_HMAC_KEY) throw new HttpError(500, "Erreur serveur");
  const s = env.WEB_HMAC_KEY;
  const raw = Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, te.encode(label + "\u0000" + data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Comparaison en temps constant. */
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function readCookie(req) {
  const h = req.headers.get("cookie") || "";
  for (const part of h.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) {
      const val = v.join("=");
      return /^[A-Za-z0-9_-]{43}$/.test(val) ? val : null;
    }
  }
  return null;
}

const setCookie = (sid) => `${COOKIE}=${sid}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL / 1000}`;
const clearCookie = () => `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;

async function rateLimit(env, key, now, limit, windowMs) {
  const bucket = Math.floor(now / windowMs);
  const row = await env.DB.prepare(
    "INSERT INTO ratelimit(key, minute, count) VALUES(?, ?, 1) ON CONFLICT(key, minute) DO UPDATE SET count = count + 1 RETURNING count",
  ).bind(key, bucket).first();
  if (row && row.count > limit) throw new HttpError(429, "Trop de requêtes, réessaie plus tard");
}

const clientIp = (req) => req.headers.get("cf-connecting-ip") || "local";

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

async function loadSession(env, req, now) {
  const sid = readCookie(req);
  if (!sid) return null;
  const hash = await sha256(sid);
  const s = await env.DB.prepare("SELECT * FROM web_sessions WHERE id_hash = ?").bind(hash).first();
  if (!s) return null;
  if (now - s.last_seen > SESSION_TTL) {
    await env.DB.prepare("DELETE FROM web_sessions WHERE id_hash = ?").bind(hash).run();
    return null;
  }
  s.touched = false;
  if (now - s.last_seen > TOUCH_EVERY) {
    await env.DB.prepare("UPDATE web_sessions SET last_seen = ? WHERE id_hash = ?").bind(now, hash).run();
    s.touched = sid; // on renouvelle aussi la durée du cookie
  }
  return s;
}

async function createSession(env, req, now) {
  await rateLimit(env, "ws:" + (await hmac(env, "ip", clientIp(req))), now, 30, 3600 * 1000);
  const sid = randomId(32);
  const s = { id_hash: await sha256(sid), pub_id: randomId(18), csrf: randomId(32), user_id: null, created: now, last_seen: now };
  await env.DB.prepare("INSERT INTO web_sessions(id_hash, pub_id, csrf, user_id, created, last_seen) VALUES(?, ?, ?, ?, ?, ?)")
    .bind(s.id_hash, s.pub_id, s.csrf, null, now, now).run();
  return { s, sid };
}

/** Vérifie une requête d'écriture : session valide, Origin = ce site, Sec-Fetch-Site same-origin, X-CSRF correct. */
async function requireWrite(env, req, now) {
  const url = new URL(req.url);
  const origin = req.headers.get("origin");
  if (origin !== url.origin) throw new HttpError(403, "Requête refusée");
  const sfs = req.headers.get("sec-fetch-site");
  if (sfs && sfs !== "same-origin") throw new HttpError(403, "Requête refusée");
  const ct = req.headers.get("content-type") || "";
  if (!ct.startsWith("application/json")) throw new HttpError(415, "Requête refusée");
  const s = await loadSession(env, req, now);
  if (!s) throw new HttpError(401, "Session expirée, recharge la page");
  if (!safeEqual(req.headers.get("x-csrf") || "", s.csrf)) throw new HttpError(403, "Requête refusée");
  return s;
}

async function readBody(req) {
  const len = Number(req.headers.get("content-length") || 0);
  if (len > MAX_BODY) throw new HttpError(413, "Requête trop grande");
  const text = await req.text();
  if (text.length > MAX_BODY) throw new HttpError(413, "Requête trop grande");
  return text;
}

// ---------------------------------------------------------------------------
// Relais vers le Worker auth (service binding, pas d'accès Internet direct)
// ---------------------------------------------------------------------------

async function toAuth(env, path, init, s, req) {
  const headers = new Headers({ "content-type": "application/json" });
  if (s) {
    headers.set("x-sp-pub", s.pub_id);
    headers.set("x-sp-ip", clientIp(req));
  }
  const r = await env.AUTH.fetch("https://auth.internal" + path, { ...init, headers });
  const body = await r.text(); // relayé tel quel, jamais journalisé
  return new Response(body, { status: r.status, headers: { "content-type": "application/json; charset=utf-8" } });
}

// ---------------------------------------------------------------------------
// Routeur
// ---------------------------------------------------------------------------

async function api(req, env, now) {
  const url = new URL(req.url);
  const p = url.pathname;
  const m = req.method;

  if (p === "/api/session" && m === "GET") {
    let s = await loadSession(env, req, now);
    const headers = {};
    if (!s) {
      const created = await createSession(env, req, now);
      s = created.s;
      headers["Set-Cookie"] = setCookie(created.sid);
    } else if (s.touched) headers["Set-Cookie"] = setCookie(s.touched);
    return json({ csrf: s.csrf, pub: s.pub_id, online: s.user_id != null }, 200, headers);
  }

  if (p === "/api/session/logout" && m === "POST") {
    const s = await requireWrite(env, req, now);
    await env.DB.prepare("DELETE FROM web_sessions WHERE id_hash = ?").bind(s.id_hash).run();
    return json({ ok: true }, 200, { "Set-Cookie": clearCookie() });
  }

  if (p === "/api/notes/pubkey" && m === "GET") return toAuth(env, "/pubkey", { method: "GET" });

  if ((p === "/api/notes/login" || p === "/api/notes/refresh") && m === "POST") {
    const s = await requireWrite(env, req, now);
    const body = await readBody(req);
    return toAuth(env, p.slice("/api/notes".length), { method: "POST", body }, s, req);
  }

  throw new HttpError(404, "Introuvable");
}

// ---------------------------------------------------------------------------
// Fichiers du site (embarqués dans le Worker par scripts/build-assets.mjs)
// ---------------------------------------------------------------------------

const decoded = new Map();
function fileBytes(key) {
  if (!decoded.has(key)) decoded.set(key, Uint8Array.from(atob(FILES[key].b64), (c) => c.charCodeAt(0)));
  return decoded.get(key);
}

function serveFile(req, url) {
  const key = url.pathname === "/" ? "/index.html" : url.pathname;
  const f = Object.prototype.hasOwnProperty.call(FILES, key) ? FILES[key] : null;
  if (!f) return new Response("Introuvable", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  const headers = { "content-type": f.type, etag: f.etag, "cache-control": "no-cache" };
  if (key === "/sw.js") headers["Service-Worker-Allowed"] = "/";
  if (req.headers.get("if-none-match") === f.etag) return new Response(null, { status: 304, headers });
  return new Response(req.method === "HEAD" ? null : fileBytes(key), { status: 200, headers });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const now = Date.now();
    if (!["GET", "HEAD", "POST"].includes(req.method)) {
      return withSecurity(json({ error: "Méthode refusée" }, 405), { noStore: true });
    }
    if (url.pathname.startsWith("/api/")) {
      try {
        return withSecurity(await api(req, env, now), { noStore: true });
      } catch (e) {
        const status = e instanceof HttpError ? e.status : 500;
        const msg = e instanceof HttpError ? e.message : "Erreur serveur";
        return withSecurity(json({ error: msg }, status), { noStore: true });
      }
    }
    if (req.method === "POST") return withSecurity(json({ error: "Méthode refusée" }, 405), { noStore: true });
    return withSecurity(serveFile(req, url));
  },
};
