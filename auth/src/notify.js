// Option « notifications site fermé » : identifiants chiffrés en enveloppe + empreintes des notes déjà vues.
//
// Secrets (jamais dans le dépôt) :
//   AUTH_MASTER_KEY_V<n>  32 octets base64url, clé maîtresse version n (AUTH_MASTER_KEY_VERSION, 1 par défaut)
//   AUTH_NOTES_KEY        32 octets base64url, HMAC des notes vues
// Rotation : poser AUTH_MASTER_KEY_V2 puis AUTH_MASTER_KEY_VERSION=2 ; le cron rechiffre les DEK (rewrap),
// et l'ancienne clé peut être retirée quand plus aucune ligne n'a kv = 1 (voir docs/web/SECURITE.md).

import { b64uDec, b64uEnc } from "./crypto.js";

const te = new TextEncoder();
const td = new TextDecoder();

export class NotifyError extends Error {}

const masterVersion = (env) => {
  const v = Number(env.AUTH_MASTER_KEY_VERSION || 1);
  return Number.isInteger(v) && v > 0 && v < 100 ? v : 1;
};

const keyCache = new Map();
async function importRaw(secret, usage, algo) {
  const id = algo.name + "|" + secret;
  if (!keyCache.has(id)) keyCache.set(id, await crypto.subtle.importKey("raw", b64uDec(secret), algo, false, usage));
  return keyCache.get(id);
}

async function master(env, v) {
  const s = env["AUTH_MASTER_KEY_V" + v];
  if (!s) throw new NotifyError("config");
  return importRaw(s, ["encrypt", "decrypt"], { name: "AES-GCM" });
}

const dekAad = (v, pub) => te.encode(`sp-dek-v1|${v}|${pub}`);
const credAad = (pub) => te.encode(`sp-notify-v1|${pub}`);

async function gcm(key, aad, clear) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, clear));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return b64uEnc(out);
}

async function ungcm(key, aad, s) {
  const raw = b64uDec(s);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12), additionalData: aad }, key, raw.slice(12)));
}

/** Chiffre les identifiants pour le stockage : renvoie { kv, wdek, creds }. */
export async function wrapCreds(env, pub, creds) {
  const v = masterVersion(env);
  const dekRaw = crypto.getRandomValues(new Uint8Array(32));
  const dek = await crypto.subtle.importKey("raw", dekRaw, "AES-GCM", false, ["encrypt"]);
  const wdek = await gcm(await master(env, v), dekAad(v, pub), dekRaw);
  dekRaw.fill(0);
  const clear = te.encode(JSON.stringify({ u: creds.user, p: creds.pass }));
  const enc = await gcm(dek, credAad(pub), clear);
  clear.fill(0);
  return { kv: v, wdek, creds: enc };
}

export async function unwrapCreds(env, row) {
  let dekRaw;
  let clear;
  try {
    dekRaw = await ungcm(await master(env, row.kv), dekAad(row.kv, row.pub), row.wdek);
    const dek = await crypto.subtle.importKey("raw", dekRaw, "AES-GCM", false, ["decrypt"]);
    clear = await ungcm(dek, credAad(row.pub), row.creds);
    const o = JSON.parse(td.decode(clear));
    return { user: o.u, pass: o.p };
  } catch (e) {
    if (e instanceof NotifyError) throw e;
    throw new NotifyError("decrypt");
  } finally {
    if (dekRaw) dekRaw.fill(0);
    if (clear) clear.fill(0);
  }
}

/** Rotation : rechiffre la DEK avec la clé maîtresse courante (les identifiants ne sont jamais déchiffrés ici). */
export async function rewrap(env, row) {
  const v = masterVersion(env);
  if (row.kv === v) return null;
  const dekRaw = await ungcm(await master(env, row.kv), dekAad(row.kv, row.pub), row.wdek);
  const wdek = await gcm(await master(env, v), dekAad(v, row.pub), dekRaw);
  dekRaw.fill(0);
  return { kv: v, wdek };
}

/** Empreintes à clé des notes du relevé (une note se devine en 2000 essais : un SHA-256 nu ne suffirait pas). */
export async function noteHashes(env, pub, releve) {
  if (!env.AUTH_NOTES_KEY) throw new NotifyError("config");
  const key = await importRaw(env.AUTH_NOTES_KEY, ["sign"], { name: "HMAC", hash: "SHA-256" });
  const out = [];
  for (const m of releve.modules || []) {
    for (const e of m.evals || []) {
      const v = e.note && e.note.value;
      if (v == null || ["", "~", "-", "NA", "ATT"].includes(String(v).trim().toUpperCase())) continue;
      const sig = await crypto.subtle.sign("HMAC", key, te.encode(`${pub}|${e.key}|${v}`));
      out.push({ h: b64uEnc(new Uint8Array(sig)).slice(0, 22), code: m.code });
    }
  }
  return out;
}

export const masterKeyVersion = masterVersion;
