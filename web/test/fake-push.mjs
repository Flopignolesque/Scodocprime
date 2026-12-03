// Faux service de push (remplace web.push.apple.com en test) + déchiffrement RFC 8291 côté « appareil ».
import http from "node:http";
import { webcrypto as wc } from "node:crypto";

export function createFakePush() {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", () => {
      received.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(201);
      res.end();
    });
  });
  return {
    received,
    start: (port) => new Promise((r) => server.listen(port, "127.0.0.1", r)),
    stop: () => new Promise((r) => {
      server.closeAllConnections?.();
      server.close(r);
    }),
  };
}

/** Abonnement d'un faux appareil : clés générées ici, comme le ferait le navigateur. */
export async function fakeDevice(path) {
  const kp = await wc.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const pub = new Uint8Array(await wc.subtle.exportKey("raw", kp.publicKey));
  const auth = wc.getRandomValues(new Uint8Array(16));
  return {
    kp,
    pub,
    auth,
    sub: { endpoint: "https://web.push.apple.com/" + path, keys: { p256dh: Buffer.from(pub).toString("base64url"), auth: Buffer.from(auth).toString("base64url") } },
  };
}

async function hkdf(salt, ikm, info, n) {
  const k = await wc.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await wc.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, n * 8));
}

export async function decrypt(device, body) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPub = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const as = await wc.subtle.importKey("raw", asPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await wc.subtle.deriveBits({ name: "ECDH", public: as }, device.kp.privateKey, 256));
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), device.pub, asPub]);
  const ikm = await hkdf(device.auth, shared, info, 32);
  const cek = await hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12);
  const key = await wc.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const clear = new Uint8Array(await wc.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ct));
  let end = clear.length - 1;
  while (end > 0 && clear[end] === 0) end--;
  if (clear[end] !== 2) throw new Error("délimiteur");
  return JSON.parse(Buffer.from(clear.subarray(0, end)).toString("utf8"));
}

/** Vérifie l'en-tête VAPID (JWT ES256) avec la clé publique servie par le site. */
export async function verifyVapid(header, publicKeyB64u, endpointOrigin) {
  const m = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(header || "");
  if (!m || m[2] !== publicKeyB64u) return false;
  const [h, c, s] = m[1].split(".");
  const raw = Buffer.from(publicKeyB64u, "base64url");
  const key = await wc.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const ok = await wc.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(s, "base64url"), Buffer.from(h + "." + c));
  const claims = JSON.parse(Buffer.from(c, "base64url").toString());
  return ok && claims.aud === endpointOrigin && claims.exp > Date.now() / 1000 && /^(https:|mailto:)/.test(claims.sub);
}
