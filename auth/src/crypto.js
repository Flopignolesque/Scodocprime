// Crypto du Worker auth (WebCrypto uniquement).
// - openEnvelope : déchiffre une enveloppe ECDH du navigateur, vérifie horodatage (±2 min) et nonce unique.
// - seal / unseal : « blob scellé » des identifiants, rendu au navigateur, lié à la session (AAD).
// - hmacHex : empreintes à clé (limites de tentatives : jamais d'identifiant ni d'IP en clair en base).
//
// Secrets (wrangler secret, jamais dans le dépôt) :
//   AUTH_ECDH_PRIV  JWK de la clé privée P-256 + "kid"
//   AUTH_SEAL_KEY   32 octets base64url (AES-256-GCM)
//   AUTH_HMAC_KEY   32 octets base64url (HMAC-SHA256)

import { b64uDec, b64uEnc, envAad, envInfo } from "../../web/public/js/envelope.js";

export { b64uDec, b64uEnc };

const te = new TextEncoder();
const td = new TextDecoder();

export const WINDOW_MS = 2 * 60 * 1000;

export class CryptoError extends Error {}

let cache = null; // clés importées, réutilisées entre requêtes du même isolat

async function keys(env) {
  if (cache && cache.src === env.AUTH_ECDH_PRIV + env.AUTH_SEAL_KEY + env.AUTH_HMAC_KEY) return cache;
  if (!env.AUTH_ECDH_PRIV || !env.AUTH_SEAL_KEY || !env.AUTH_HMAC_KEY) throw new CryptoError("config");
  const jwk = JSON.parse(env.AUTH_ECDH_PRIV);
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(jwk.kid || "")) throw new CryptoError("config");
  const priv = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", d: jwk.d, x: jwk.x, y: jwk.y, ext: false },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const seal = await crypto.subtle.importKey("raw", b64uDec(env.AUTH_SEAL_KEY), "AES-GCM", false, ["encrypt", "decrypt"]);
  const hmac = await crypto.subtle.importKey("raw", b64uDec(env.AUTH_HMAC_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  cache = {
    src: env.AUTH_ECDH_PRIV + env.AUTH_SEAL_KEY + env.AUTH_HMAC_KEY,
    kid: jwk.kid,
    pub: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y },
    priv,
    seal,
    hmac,
  };
  return cache;
}

export async function publicKey(env) {
  const k = await keys(env);
  return { kid: k.kid, jwk: k.pub };
}

const B64U = /^[A-Za-z0-9_-]+$/;
function field(o, name, min, max) {
  const v = o && o[name];
  if (typeof v !== "string" || v.length < min || v.length > max || !B64U.test(v)) throw new CryptoError("format");
  return b64uDec(v);
}

/**
 * Déchiffre l'enveloppe et renvoie l'objet clair. `useNonce(nonce, expiresAt)` doit renvoyer false si le nonce
 * a déjà servi (rejeu). Le tampon clair est effacé dès qu'il est analysé.
 */
export async function openEnvelope(env, envelope, purpose, pub, now, useNonce) {
  const k = await keys(env);
  if (!envelope || envelope.v !== 1 || envelope.kid !== k.kid) throw new CryptoError("format");
  const epk = field(envelope, "epk", 80, 100); // 65 octets
  const salt = field(envelope, "salt", 40, 48); // 32 octets
  const iv = field(envelope, "iv", 16, 16); // 12 octets
  const ct = field(envelope, "ct", 24, 8192);
  if (epk.length !== 65 || salt.length !== 32 || iv.length !== 12) throw new CryptoError("format");

  let clear;
  try {
    const eph = await crypto.subtle.importKey("raw", epk, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: eph }, k.priv, 256);
    const ikm = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
    new Uint8Array(shared).fill(0);
    const key = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: envInfo(k.kid) },
      ikm,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    clear = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: envAad(k.kid, purpose, pub) }, key, ct));
  } catch {
    throw new CryptoError("decrypt");
  }
  let obj;
  try {
    obj = JSON.parse(td.decode(clear));
  } catch {
    obj = null;
  } finally {
    clear.fill(0);
  }
  if (!obj || typeof obj !== "object") throw new CryptoError("format");
  const ts = Number(obj.ts);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > WINDOW_MS) throw new CryptoError("expired");
  if (typeof obj.nonce !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(obj.nonce)) throw new CryptoError("format");
  if (!(await useNonce(obj.nonce, now + 2 * WINDOW_MS))) throw new CryptoError("replay");
  return obj;
}

const sealAad = (pub) => te.encode(`sp-seal-v1|${pub}`);

/** Scelle les identifiants pour le navigateur. Seul ce Worker peut les rouvrir, et seulement pour la même session. */
export async function seal(env, creds, pub, exp) {
  const k = await keys(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const clear = te.encode(JSON.stringify({ u: creds.user, p: creds.pass, exp }));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: sealAad(pub) }, k.seal, clear));
  clear.fill(0);
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return "s1." + b64uEnc(out);
}

export async function unseal(env, blob, pub, now) {
  const k = await keys(env);
  if (typeof blob !== "string" || !blob.startsWith("s1.") || blob.length > 4096 || !B64U.test(blob.slice(3))) {
    throw new CryptoError("format");
  }
  const raw = b64uDec(blob.slice(3));
  if (raw.length < 12 + 16) throw new CryptoError("format");
  let clear;
  try {
    clear = new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12), additionalData: sealAad(pub) }, k.seal, raw.slice(12)),
    );
  } catch {
    throw new CryptoError("decrypt");
  }
  let o;
  try {
    o = JSON.parse(td.decode(clear));
  } finally {
    clear.fill(0);
  }
  if (!o || typeof o.u !== "string" || typeof o.p !== "string" || !(Number(o.exp) > now)) throw new CryptoError("expired");
  return { user: o.u, pass: o.p };
}

export async function hmacHex(env, label, data) {
  const k = await keys(env);
  const sig = await crypto.subtle.sign("HMAC", k.hmac, te.encode(label + "\u0000" + data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
