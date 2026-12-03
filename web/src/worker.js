// Worker « web » : sert le site (fichiers statiques) et la passerelle /api.
// - Session : cookie __Host-sid (HttpOnly; Secure; SameSite=Strict), stocké haché en base.
// - Anti-CSRF : en-tête X-CSRF lié à la session + Origin/Sec-Fetch-Site vérifiés sur toute écriture.
// - En-têtes de sécurité (CSP stricte, HSTS, DENY…) sur TOUTES les réponses.
// - Il ne voit jamais un mot de passe en clair : il relaie une enveloppe chiffrée que seul le Worker auth ouvre.
// - Aucun console.* et observabilité coupée : les corps de requête ne sont jamais journalisés.

import FILES from "./assets.gen.js";
import { checkSubscription, sendPush, vapidPublicKey } from "./push.js";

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
// Mode en ligne : relais vers le serveur des paris (point d'entrée interne, service binding)
// ---------------------------------------------------------------------------

// Routes du jeu autorisées depuis le site (le reste est refusé ici, avant même d'atteindre le serveur).
const ONLINE_ROUTES = [
  ["GET", /^\/me$/], ["POST", /^\/me$/], ["POST", /^\/daily$/], ["GET", /^\/me\/pending$/], ["GET", /^\/me\/events$/],
  ["GET", /^\/leaderboard$/], ["GET", /^\/quests$/], ["POST", /^\/quests\/[a-z0-9]{2,20}\/claim$/],
  ["POST", /^\/groups$/], ["POST", /^\/groups\/join$/], ["GET", /^\/groups\/\d{1,10}$/], ["POST", /^\/groups\/\d{1,10}\/leave$/],
  ["POST", /^\/bets$/], ["GET", /^\/bets\/\d{1,10}$/], ["POST", /^\/bets\/\d{1,10}\/(wager|report|resolve|cancel)$/],
  ["POST", /^\/roulette\/spin$/],
  ["GET", /^\/bj\/solo$/], ["POST", /^\/bj\/solo\/(start|hit|stand|double)$/],
  ["GET", /^\/bj\/tables$/], ["POST", /^\/bj\/tables$/], ["GET", /^\/bj\/tables\/\d{1,10}$/],
  ["POST", /^\/bj\/tables\/\d{1,10}\/(join|leave|bet|deal|hit|stand|double|next)$/],
  ["POST", /^\/me\/profile$/], ["GET", /^\/friends$/], ["POST", /^\/friends\/request$/], ["GET", /^\/friends\/\d{1,10}$/],
  ["POST", /^\/friends\/\d{1,10}\/(accept|remove)$/], ["POST", /^\/shop\/buy$/],
  ["GET", /^\/trades$/], ["POST", /^\/trades$/], ["POST", /^\/trades\/\d{1,10}\/(accept|decline|cancel)$/],
];
const QUERY_KEYS = { since: /^\d{1,12}$/, groupId: /^\d{1,10}$/ };

function onlineQuery(url) {
  const q = new URLSearchParams();
  for (const [k, re] of Object.entries(QUERY_KEYS)) {
    const v = url.searchParams.get(k);
    if (v != null && re.test(v)) q.set(k, v);
  }
  return q.toString();
}

async function online(req, env, now, url, sub) {
  const m = req.method;
  if (!ONLINE_ROUTES.some(([mm, re]) => mm === m && re.test(sub))) throw new HttpError(404, "Introuvable");
  const s = m === "GET" ? await loadSession(env, req, now) : await requireWrite(env, req, now);
  if (!s) throw new HttpError(401, "Session expirée, recharge la page");
  if (s.user_id == null) throw new HttpError(401, "Mode en ligne non activé");
  const body = m === "POST" ? await readBody(req) : "";
  const r = await env.PARIS.call(s.user_id, m, sub, onlineQuery(url), body);
  if (r.data && r.data.unlinked) await env.DB.prepare("UPDATE web_sessions SET user_id = NULL WHERE id_hash = ?").bind(s.id_hash).run();
  return json(r.data, r.status);
}

const CODE_RE = /^[a-f0-9]{64}$/i;

async function parseJson(req) {
  const text = await readBody(req);
  try {
    const o = JSON.parse(text || "{}");
    return o && typeof o === "object" ? o : {};
  } catch {
    throw new HttpError(400, "Requête invalide");
  }
}

async function linkAccount(req, env, now) {
  const s = await requireWrite(env, req, now);
  const ipKey = await hmac(env, "ip", clientIp(req));
  await rateLimit(env, "lk:" + ipKey, now, 10, 3600 * 1000);
  await rateLimit(env, "lks:" + s.pub_id, now, 10, 3600 * 1000);
  const b = await parseJson(req);
  const code = typeof b.code === "string" ? b.code.trim() : "";
  if (!CODE_RE.test(code)) throw new HttpError(400, "Le code de récupération fait 64 caractères (0-9, a-f)");
  const u = await env.PARIS.link(code);
  b.code = null;
  if (!u) throw new HttpError(401, "Code de récupération inconnu");
  await env.DB.prepare("UPDATE web_sessions SET user_id = ? WHERE id_hash = ?").bind(u.userId, s.id_hash).run();
  return json({ ok: true, pseudo: u.pseudo });
}

async function registerAccount(req, env, now) {
  const s = await requireWrite(env, req, now);
  if (s.user_id != null) throw new HttpError(400, "Cet appareil est déjà relié à un compte");
  const b = await parseJson(req);
  const r = await env.PARIS.register(String(b.pseudo ?? ""), b.allowBets !== false, await hmac(env, "ip", clientIp(req)));
  if (r.status !== 200) return json(r.data, r.status);
  await env.DB.prepare("UPDATE web_sessions SET user_id = ? WHERE id_hash = ?").bind(r.data.userId, s.id_hash).run();
  // Le code de récupération est montré UNE fois au joueur ; il n'est gardé ni ici ni dans le navigateur.
  return json({ code: r.data.token, me: r.data.me });
}

async function forgetDevice(env, s) {
  await env.DB.prepare("DELETE FROM push_subs WHERE pub_id = ?").bind(s.pub_id).run();
  await env.AUTH.fetch("https://auth.internal/notify/forget", { method: "POST", headers: { "x-sp-pub": s.pub_id } }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Notifications push
// ---------------------------------------------------------------------------

// Contact annoncé aux services de push (VAPID « sub ») : l'adresse https du site.
const DEFAULT_SITE = "https://scodocprime-web.florian-taesch-wolffer-gaming.workers.dev";
const subjectOf = (env, url) => (url && url.protocol === "https:" ? url.origin : DEFAULT_SITE);

async function pushRoutes(req, env, now, url, p) {
  if (p === "/api/push/key" && req.method === "GET") return json({ key: await vapidPublicKey(env) });
  const s = req.method === "GET" ? await loadSession(env, req, now) : await requireWrite(env, req, now);
  if (!s) throw new HttpError(401, "Session expirée, recharge la page");

  if (p === "/api/push/status" && req.method === "GET") {
    const row = await env.DB.prepare("SELECT notes_notify, last_notes_check FROM push_subs WHERE pub_id = ?").bind(s.pub_id).first();
    let stored = false;
    if (row && row.notes_notify) {
      const r = await env.AUTH.fetch("https://auth.internal/notify/status", { headers: { "x-sp-pub": s.pub_id } });
      stored = !!(await r.json().catch(() => ({}))).stored;
    }
    return json({ subscribed: !!row, notesNotify: !!(row && row.notes_notify && stored), lastCheck: row ? row.last_notes_check : 0, device: s.pub_id });
  }
  if (p === "/api/push/subscribe" && req.method === "POST") {
    await rateLimit(env, "ps:" + s.pub_id, now, 20, 3600 * 1000);
    const sub = checkSubscription(await parseJson(req));
    if (!sub) throw new HttpError(400, "Abonnement refusé (service de notification inconnu)");
    const last = s.user_id != null ? await env.DB.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events WHERE user_id = ?").bind(s.user_id).first() : { id: 0 };
    await env.DB.prepare(
      "INSERT INTO push_subs(pub_id, endpoint, p256dh, auth, last_event_id, created) VALUES(?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(pub_id) DO UPDATE SET endpoint = excluded.endpoint, p256dh = excluded.p256dh, auth = excluded.auth, failures = 0",
    ).bind(s.pub_id, sub.endpoint, sub.p256dh, sub.auth, last.id, now).run();
    return json({ ok: true });
  }
  if (p === "/api/push/unsubscribe" && req.method === "POST") {
    await forgetDevice(env, s);
    return json({ ok: true });
  }
  if (p === "/api/push/test" && req.method === "POST") {
    await rateLimit(env, "pt:" + s.pub_id, now, 5, 3600 * 1000);
    const row = await env.DB.prepare("SELECT * FROM push_subs WHERE pub_id = ?").bind(s.pub_id).first();
    if (!row) throw new HttpError(400, "Notifications pas activées sur cet appareil");
    const r = await sendPush(env, row, { title: "ScoDoc Prime", body: "Les notifications marchent 🎉", tag: "test" }, subjectOf(env, url), now);
    return json({ ok: r === "ok" });
  }
  // Option « notifications site fermé » pour les notes : le blob scellé part au Worker auth dans une enveloppe neuve.
  if (p === "/api/push/notes/enable" && req.method === "POST") {
    const row = await env.DB.prepare("SELECT 1 FROM push_subs WHERE pub_id = ?").bind(s.pub_id).first();
    if (!row) throw new HttpError(400, "Active d'abord les notifications sur cet appareil");
    const body = await readBody(req);
    const r = await toAuth(env, "/notify/enable", { method: "POST", body }, s, req);
    if (r.status === 200) await env.DB.prepare("UPDATE push_subs SET notes_notify = 1, last_notes_check = ? WHERE pub_id = ?").bind(now, s.pub_id).run();
    return r;
  }
  if (p === "/api/push/notes/disable" && req.method === "POST") {
    await env.DB.prepare("UPDATE push_subs SET notes_notify = 0 WHERE pub_id = ?").bind(s.pub_id).run();
    const r = await env.AUTH.fetch("https://auth.internal/notify/forget", { method: "POST", headers: { "x-sp-pub": s.pub_id } });
    const j = await r.json().catch(() => ({}));
    return json({ ok: r.ok, erased: !!j.erased });
  }
  throw new HttpError(404, "Introuvable");
}

// Textes des notifications du mode en ligne : courts, sans aucune note.
function describeEvent(e) {
  const p = e.payload || {};
  const q = String(p.question || "").slice(0, 90);
  switch (e.type) {
    case "bet_won": return { title: `Pari gagné : +${Number(p.payout) || 0} Scoins`, body: q };
    case "bet_lost": return { title: "Pari perdu", body: q };
    case "bet_refund": return { title: `Mise remboursée (${Number(p.stake) || 0})`, body: q };
    case "bet_cancelled": return { title: "Pari annulé, mise remboursée", body: q };
    case "bet_new": return { title: `Nouveau pari de ${String(p.by || "").slice(0, 20)}`, body: q };
    case "friend_request": return { title: "Demande d'ami", body: `${String(p.from || "").slice(0, 20)} veut t'ajouter` };
    case "friend_accepted": return { title: "Nouvel ami", body: `${String(p.by || "").slice(0, 20)} a accepté ta demande` };
    case "trade_offer": return { title: "Proposition d'échange", body: `De ${String(p.from || "").slice(0, 20)}` };
    case "trade_accepted": return { title: "Échange accepté", body: `Par ${String(p.by || "").slice(0, 20)}` };
    case "trade_declined": return { title: "Échange refusé", body: `Par ${String(p.by || "").slice(0, 20)}` };
    case "table_open": return { title: "Table de blackjack ouverte", body: `Par ${String(p.by || "").slice(0, 20)}` };
    default: return null;
  }
}

async function deliver(env, row, msg, subject, now) {
  const r = await sendPush(env, row, msg, subject, now);
  if (r === "gone") await env.DB.prepare("DELETE FROM push_subs WHERE pub_id = ?").bind(row.pub_id).run();
  else if (r === "error") await env.DB.prepare("UPDATE push_subs SET failures = failures + 1 WHERE pub_id = ?").bind(row.pub_id).run();
  else if (row.failures) await env.DB.prepare("UPDATE push_subs SET failures = 0 WHERE pub_id = ?").bind(row.pub_id).run();
  return r;
}

const MAX_PUSH_PER_RUN = 25;
const MAX_NOTES_CHECKS_PER_RUN = 8; // chaque vérification = une connexion CAS dans le Worker auth
const NOTES_EVERY = 30 * 60 * 1000;

async function cron(env, now) {
  const subject = subjectOf(env);
  let sent = 0;
  // Abonnements orphelins (session expirée ou effacée) ou en échec répété : supprimés.
  await env.DB.prepare("DELETE FROM push_subs WHERE failures >= 20 OR pub_id NOT IN (SELECT pub_id FROM web_sessions)").run();

  // 1. Événements du mode en ligne.
  const subs = (await env.DB.prepare(
    `SELECT p.*, w.user_id FROM push_subs p JOIN web_sessions w ON w.pub_id = p.pub_id
     WHERE w.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM events e WHERE e.user_id = w.user_id AND e.id > p.last_event_id) LIMIT ?`,
  ).bind(MAX_PUSH_PER_RUN).all()).results;
  for (const row of subs) {
    const evs = (await env.DB.prepare("SELECT id, type, payload FROM events WHERE user_id = ? AND id > ? ORDER BY id LIMIT 20").bind(row.user_id, row.last_event_id).all()).results
      .map((e) => ({ id: e.id, type: e.type, payload: JSON.parse(e.payload) }));
    if (!evs.length) continue;
    await env.DB.prepare("UPDATE push_subs SET last_event_id = ? WHERE pub_id = ?").bind(evs[evs.length - 1].id, row.pub_id).run();
    const described = evs.map(describeEvent).filter(Boolean);
    if (!described.length) continue;
    const msg = described.length === 1 ? described[0] : { title: `${described.length} nouveautés en ligne`, body: described.map((d) => d.title).join(" · ") };
    await deliver(env, row, { ...msg, url: "/#online", tag: "online" }, subject, now);
    sent++;
  }

  // 2. Nouvelles notes (option « site fermé »), au plus une vérification par appareil toutes les 30 min.
  const due = (await env.DB.prepare(
    "SELECT * FROM push_subs WHERE notes_notify = 1 AND last_notes_check <= ? ORDER BY last_notes_check LIMIT ?",
  ).bind(now - (env.TEST_PUSH ? 0 : NOTES_EVERY), MAX_NOTES_CHECKS_PER_RUN).all()).results;
  for (const row of due) {
    await env.DB.prepare("UPDATE push_subs SET last_notes_check = ? WHERE pub_id = ?").bind(now, row.pub_id).run();
    let res;
    try {
      const r = await env.AUTH.fetch("https://auth.internal/notify/check", { method: "POST", headers: { "x-sp-pub": row.pub_id } });
      res = await r.json();
    } catch {
      continue;
    }
    if (res.gone) {
      await env.DB.prepare("UPDATE push_subs SET notes_notify = 0 WHERE pub_id = ?").bind(row.pub_id).run();
      if (res.badcreds && sent < MAX_PUSH_PER_RUN) {
        await deliver(env, row, { title: "Notifications de notes coupées", body: "Ton mot de passe a changé : identifiants effacés du serveur. Réactive l'option si tu veux.", tag: "notes" }, subject, now);
        sent++;
      }
      continue;
    }
    if (res.fresh > 0 && sent < MAX_PUSH_PER_RUN) {
      const mods = (res.modules || []).map((x) => String(x).slice(0, 20)).join(", ");
      await deliver(env, row, { title: res.fresh > 1 ? `${res.fresh} nouvelles notes` : "Nouvelle note", body: mods ? `En ${mods}` : "Ouvre l'appli pour la voir", url: "/", tag: "notes" }, subject, now);
      sent++;
    }
  }

  // 3. Alerte de pic d'échecs de connexion (appareils admin listés dans le secret ADMIN_PUBS).
  try {
    const r = await env.AUTH.fetch("https://auth.internal/alerts");
    const a = await r.json();
    if (a.alert && env.ADMIN_PUBS) {
      for (const pub of String(env.ADMIN_PUBS).split(",").map((x) => x.trim()).filter((x) => /^[A-Za-z0-9_-]{22,64}$/.test(x))) {
        const row = await env.DB.prepare("SELECT * FROM push_subs WHERE pub_id = ?").bind(pub).first();
        if (row) await deliver(env, row, { title: "⚠️ Alerte sécurité", body: `${Number(a.fails) || 0} échecs de connexion en 10 min`, tag: "alert" }, subject, now);
      }
    }
  } catch {
    /* rien */
  }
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
    await forgetDevice(env, s);
    await env.DB.prepare("DELETE FROM web_sessions WHERE id_hash = ?").bind(s.id_hash).run();
    return json({ ok: true }, 200, { "Set-Cookie": clearCookie() });
  }

  if (p === "/api/notes/pubkey" && m === "GET") return toAuth(env, "/pubkey", { method: "GET" });

  if ((p === "/api/notes/login" || p === "/api/notes/refresh") && m === "POST") {
    const s = await requireWrite(env, req, now);
    const body = await readBody(req);
    return toAuth(env, p.slice("/api/notes".length), { method: "POST", body }, s, req);
  }

  if (p === "/api/online/link" && m === "POST") return linkAccount(req, env, now);
  if (p === "/api/online/register" && m === "POST") return registerAccount(req, env, now);
  if (p === "/api/online/unlink" && m === "POST") {
    const s = await requireWrite(env, req, now);
    await env.DB.prepare("UPDATE web_sessions SET user_id = NULL WHERE id_hash = ?").bind(s.id_hash).run();
    return json({ ok: true });
  }
  if (p === "/api/online/delete" && m === "POST") {
    const s = await requireWrite(env, req, now);
    const b = await parseJson(req);
    if (b.confirm !== "SUPPRIMER") throw new HttpError(400, "Confirmation manquante");
    // Tous les appareils reliés à ce compte : abonnements push et identifiants stockés pour les notifications.
    const pubs = s.user_id != null
      ? (await env.DB.prepare("SELECT pub_id FROM web_sessions WHERE user_id = ?").bind(s.user_id).all()).results.map((r) => r.pub_id)
      : [];
    if (s.user_id != null) await env.PARIS.deleteAccount(s.user_id);
    for (const pub_id of new Set([s.pub_id, ...pubs])) await forgetDevice(env, { pub_id });
    return json({ ok: true, deleted: true });
  }
  if (p.startsWith("/api/online/")) return online(req, env, now, url, p.slice("/api/online".length));
  if (p.startsWith("/api/push/")) return pushRoutes(req, env, now, url, p);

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
  async scheduled(event, env, ctx) {
    ctx.waitUntil(cron(env, Date.now()).catch(() => {}));
  },
};
