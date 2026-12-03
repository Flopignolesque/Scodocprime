// Coffre local : IndexedDB + clé AES-GCM NON EXPORTABLE générée sur l'appareil.
// Contenu : le blob scellé par le serveur (E_serveur(identifiants)), le dernier relevé, les notes déjà vues.
// La clé ne peut jamais être lue (ni par nous, ni par un script) : seulement utilisée pour chiffrer/déchiffrer ici.

const DB = "scodocprime";
const STORE = "kv";
const te = new TextEncoder();
const td = new TextDecoder();

function open() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req && req.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

const rawGet = (k) => tx("readonly", (s) => s.get(k));
const rawPut = (k, v) => tx("readwrite", (s) => s.put(v, k));
const rawDel = (k) => tx("readwrite", (s) => s.delete(k));

let keyPromise = null;
function deviceKey() {
  if (!keyPromise) {
    keyPromise = (async () => {
      let k = await rawGet("devkey");
      if (!k) {
        k = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
        await rawPut("devkey", k);
      }
      return k;
    })();
  }
  return keyPromise;
}

async function putSecret(name, value) {
  const key = await deviceKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const clear = te.encode(JSON.stringify(value));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(name) }, key, clear);
  clear.fill(0);
  await rawPut(name, { iv, ct });
}

async function getSecret(name) {
  const rec = await rawGet(name);
  if (!rec) return null;
  try {
    const key = await deviceKey();
    const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: rec.iv, additionalData: te.encode(name) }, key, rec.ct);
    return JSON.parse(td.decode(clear));
  } catch {
    await rawDel(name);
    return null;
  }
}

/** Blob scellé, rangé avec l'identifiant public de la session à laquelle il est lié. */
export const saveSealed = (pub, sealed) => putSecret("sealed", { pub, sealed });
export async function loadSealed(pub) {
  const v = await getSecret("sealed");
  if (!v) return null;
  if (v.pub !== pub) {
    await rawDel("sealed"); // session changée : le blob ne peut plus servir
    return null;
  }
  return v.sealed;
}
export const forgetSealed = () => rawDel("sealed");

export const saveReleve = (r) => putSecret("releve", { at: Date.now(), r });
export const loadReleve = () => getSecret("releve");

export const saveDist = (d) => putSecret("dist", d);
export const loadDist = () => getSecret("dist");

/** Préférences et collection (thème équipé, thèmes obtenus, compteurs du gacha). */
export const savePref = (k, v) => putSecret("pref:" + k, v);
export const loadPref = (k) => getSecret("pref:" + k);

export const saveSeen = (map) => putSecret("seen", map);
export const loadSeen = () => getSecret("seen");

/** Efface tout, clé de l'appareil comprise. */
export async function wipe() {
  keyPromise = null;
  await new Promise((resolve) => {
    const r = indexedDB.deleteDatabase(DB);
    r.onsuccess = r.onerror = r.onblocked = () => resolve();
  });
}
