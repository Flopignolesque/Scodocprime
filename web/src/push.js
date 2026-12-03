// Web push (RFC 8030 / 8291 / 8292) en WebCrypto pur, sans dépendance.
// - VAPID : JWT ES256 signé avec la clé privée WEB_VAPID_PRIV (secret Worker, JWK P-256).
// - Contenu chiffré « aes128gcm » pour l'appareil (clés p256dh + auth fournies par le navigateur).
// - Anti-SSRF : on n'envoie qu'aux services de push connus, en HTTPS, sans port ni identifiants.

const te = new TextEncoder();

const PUSH_HOSTS = new Set(["web.push.apple.com", "fcm.googleapis.com", "updates.push.services.mozilla.com"]);
const PUSH_SUFFIXES = [".notify.windows.com", ".push.apple.com"];

export function b64u(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64uDec(s) {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("b64");
  return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
}

/** Vérifie un abonnement envoyé par le navigateur. Renvoie { endpoint, p256dh, auth } ou null. */
export function checkSubscription(sub) {
  if (!sub || typeof sub !== "object") return null;
  const { endpoint } = sub;
  const keys = sub.keys || {};
  if (typeof endpoint !== "string" || endpoint.length > 1024) return null;
  let u;
  try {
    u = new URL(endpoint);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.port !== "" || u.username || u.password) return null;
  if (!PUSH_HOSTS.has(u.hostname) && !PUSH_SUFFIXES.some((s) => u.hostname.endsWith(s))) return null;
  try {
    const p = b64uDec(keys.p256dh);
    const a = b64uDec(keys.auth);
    if (p.length !== 65 || p[0] !== 4 || a.length !== 16) return null;
  } catch {
    return null;
  }
  return { endpoint: u.href, p256dh: keys.p256dh, auth: keys.auth };
}

let vapidCache = null;
async function vapid(env) {
  if (vapidCache && vapidCache.src === env.WEB_VAPID_PRIV) return vapidCache;
  if (!env.WEB_VAPID_PRIV) throw new Error("vapid");
  const jwk = JSON.parse(env.WEB_VAPID_PRIV);
  const priv = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", d: jwk.d, x: jwk.x, y: jwk.y, ext: false },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const pub = new Uint8Array(65);
  pub[0] = 4;
  pub.set(b64uDec(jwk.x), 1);
  pub.set(b64uDec(jwk.y), 33);
  vapidCache = { src: env.WEB_VAPID_PRIV, priv, pub: b64u(pub) };
  return vapidCache;
}

export async function vapidPublicKey(env) {
  return (await vapid(env)).pub;
}

async function vapidHeader(env, endpoint, subject, now) {
  const v = await vapid(env);
  const aud = new URL(endpoint).origin;
  const header = b64u(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(te.encode(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, v.priv, te.encode(header + "." + claims));
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${v.pub}`;
}

async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

/** Chiffrement RFC 8291 (aes128gcm, un seul enregistrement). */
export async function encryptPayload(sub, plaintext) {
  const uaPub = b64uDec(sub.p256dh);
  const authSecret = b64uDec(sub.auth);
  const as = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const ua = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: ua }, as.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(te.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const data = concat(te.encode(plaintext), new Uint8Array([2])); // délimiteur du dernier enregistrement
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, data));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

/**
 * Mode test uniquement : le transport des services de push autorisés part vers un faux serveur local.
 * La vérification d'hôte reste faite sur la vraie URL.
 */
function transport(env, endpoint) {
  if (!env.TEST_PUSH) return endpoint;
  if (!/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(env.TEST_PUSH)) throw new Error("test");
  const u = new URL(endpoint);
  return env.TEST_PUSH + u.pathname + u.search;
}

/**
 * Envoie une notification. `msg` = { title, body, url, tag } : textes courts, jamais de note ni de donnée sensible.
 * Renvoie "ok" | "gone" (abonnement expiré, à supprimer) | "error".
 */
export async function sendPush(env, sub, msg, subject, now = Date.now()) {
  if (!checkSubscription({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } })) return "gone";
  const payload = JSON.stringify({
    title: String(msg.title || "ScoDoc Prime").slice(0, 80),
    body: String(msg.body || "").slice(0, 180),
    url: /^\/[a-z0-9/#-]*$/i.test(msg.url || "") ? msg.url : "/",
    tag: String(msg.tag || "sp").slice(0, 32),
  });
  try {
    const body = await encryptPayload(sub, payload);
    const r = await fetch(transport(env, sub.endpoint), {
      method: "POST",
      redirect: "manual",
      headers: {
        Authorization: await vapidHeader(env, sub.endpoint, subject, now),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: "86400",
        Urgency: "normal",
      },
      body,
      signal: AbortSignal.timeout(10000),
    });
    await r.body?.cancel();
    if (r.status === 404 || r.status === 410) return "gone";
    return r.ok ? "ok" : "error";
  } catch {
    return "error";
  }
}
