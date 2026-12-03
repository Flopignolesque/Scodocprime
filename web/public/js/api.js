// Client de la passerelle /api : cookie de session HttpOnly (géré par le navigateur) + en-tête anti-CSRF.
// Aucun jeton n'est rangé dans localStorage / sessionStorage.

import { sealForServer } from "./envelope.js";

let sess = null;
let pubkey = null;

export class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.status = status;
    this.data = data || {};
  }
}

async function parse(r) {
  let j = null;
  try {
    j = await r.json();
  } catch {
    j = null;
  }
  if (!r.ok) throw new ApiError((j && j.error) || "Le serveur ne répond pas correctement", r.status, j);
  return j;
}

export async function session(force = false) {
  if (sess && !force) return sess;
  let r;
  try {
    r = await fetch("/api/session", { credentials: "same-origin", cache: "no-store" });
  } catch {
    throw new ApiError("Pas de connexion Internet", 0);
  }
  sess = await parse(r);
  return sess;
}

export async function post(path, body) {
  const s = await session();
  let r;
  try {
    r = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json", "x-csrf": s.csrf },
      body: JSON.stringify(body ?? {}),
    });
  } catch {
    throw new ApiError("Pas de connexion Internet", 0);
  }
  if (r.status === 401) {
    const j = await r.clone().json().catch(() => ({}));
    if (/Session expirée/.test(j.error || "")) sess = null;
  }
  return parse(r);
}

async function serverKey() {
  if (!pubkey) {
    let r;
    try {
      r = await fetch("/api/notes/pubkey", { credentials: "same-origin", cache: "no-store" });
    } catch {
      throw new ApiError("Pas de connexion Internet", 0);
    }
    pubkey = await parse(r);
  }
  return pubkey;
}

/** Envoie `payload` chiffré pour le Worker auth (le mot de passe ne part jamais en clair, même dans HTTPS). */
export async function sealedPost(path, purpose, payload) {
  const s = await session();
  const key = await serverKey();
  const envelope = await sealForServer(key, purpose, s.pub, payload);
  try {
    return await post(path, envelope);
  } catch (e) {
    if (e instanceof ApiError && e.status === 400) pubkey = null; // clé tournée côté serveur : on la recharge
    throw e;
  }
}

export async function get(path) {
  let r;
  try {
    r = await fetch(path, { credentials: "same-origin", cache: "no-store" });
  } catch {
    throw new ApiError("Pas de connexion Internet", 0);
  }
  return parse(r);
}

export async function logout() {
  try {
    await post("/api/session/logout", {});
  } finally {
    sess = null;
  }
}
