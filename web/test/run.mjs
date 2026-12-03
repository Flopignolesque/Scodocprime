// Tests de bout en bout du site : `npm test` dans web/.
// Lance un faux CAS + faux ScoDoc, puis `wrangler dev` avec les Workers web + auth (secrets de test jetables),
// joue les scénarios (connexion, rejeu, CSRF, liste blanche, XSS…) et vérifie qu'un mot de passe canari
// n'apparaît dans AUCUNE réponse, AUCUN log, AUCUN fichier de base de données.

import { spawn, execFileSync } from "node:child_process";
import { randomBytes, webcrypto } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFake } from "./fake-upstream.mjs";
import { createFakePush } from "./fake-push.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const ROOT = path.resolve(WEB, "..");
const AUTH = path.join(ROOT, "auth");
const SERVER = path.join(ROOT, "server");
const PERSIST = path.join(WEB, ".wrangler-test");
const PORT = Number(process.env.PORT || 8790);
const BASE = `http://localhost:${PORT}`;
const P_SCODOC = 8801;
const P_CAS = 8802;
const P_PUSH = 8803;

// Identifiants factices. Le canari est cherché partout à la fin.
export const USER = "camille.test";
export const CANARY = "CANARI-" + randomBytes(12).toString("hex");

const b64u = (b) => Buffer.from(b).toString("base64url");

let fails = 0;
let passes = 0;
export function ok(cond, msg) {
  if (cond) {
    passes++;
    console.log("  ok    " + msg);
  } else {
    fails++;
    console.log("  ÉCHEC " + msg);
  }
}
export const section = (t) => console.log("\n" + t);

// ---------------------------------------------------------------------------
// Préparation
// ---------------------------------------------------------------------------

async function genSecrets() {
  const kp = await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const jwk = await webcrypto.subtle.exportKey("jwk", kp.privateKey);
  const vp = await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const vjwk = await webcrypto.subtle.exportKey("jwk", vp.privateKey);
  return {
    auth: {
      AUTH_ECDH_PRIV: JSON.stringify({ kid: "t1", d: jwk.d, x: jwk.x, y: jwk.y }),
      AUTH_SEAL_KEY: b64u(randomBytes(32)),
      AUTH_HMAC_KEY: b64u(randomBytes(32)),
      AUTH_MASTER_KEY_V1: b64u(randomBytes(32)),
      AUTH_NOTES_KEY: b64u(randomBytes(32)),
      TEST_UPSTREAM: JSON.stringify({
        "scodocetudiant.iut-blagnac.fr": `http://127.0.0.1:${P_SCODOC}`,
        "authc.univ-toulouse.fr": `http://127.0.0.1:${P_CAS}`,
      }),
    },
    web: {
      WEB_HMAC_KEY: b64u(randomBytes(32)),
      WEB_VAPID_PRIV: JSON.stringify({ kid: "v1", d: vjwk.d, x: vjwk.x, y: vjwk.y }),
      TEST_PUSH: `http://127.0.0.1:${P_PUSH}`,
    },
  };
}

const devVars = (o) => Object.entries(o).map(([k, v]) => `${k}='${v}'`).join("\n") + "\n";

function wrangler(args, cwd) {
  return execFileSync(path.join(WEB, "node_modules/.bin/wrangler"), args, {
    cwd,
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  }).toString();
}

export const responses = []; // toutes les réponses reçues (corps + en-têtes), pour la recherche du canari
let ctx_codes = []; // codes de récupération vus pendant les tests (cherchés ensuite dans les bases)

/** Client HTTP avec bocal à cookies, comme un navigateur sur le site. */
export class Client {
  constructor() {
    this.cookies = new Map();
    this.csrf = null;
    this.pub = null;
  }
  cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  async req(method, p, { body, headers = {}, raw = false } = {}) {
    const h = { ...headers };
    if (this.cookies.size) h.cookie = this.cookieHeader();
    if (body !== undefined && !h["content-type"]) h["content-type"] = "application/json";
    const r = await fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body), redirect: "manual" });
    for (const sc of r.headers.getSetCookie()) {
      const [kv] = sc.split(";");
      const [k, ...v] = kv.split("=");
      const val = v.join("=");
      if (/Max-Age=0/i.test(sc) || !val) this.cookies.delete(k);
      else this.cookies.set(k, val);
    }
    const text = await r.text();
    responses.push({ p, status: r.status, headers: [...r.headers].map((x) => x.join(": ")).join("\n"), text });
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* pas du JSON */
    }
    return { status: r.status, headers: r.headers, text, json, raw: raw ? r : undefined };
  }
  async session() {
    const r = await this.req("GET", "/api/session", { headers: this.ip ? { "cf-connecting-ip": this.ip } : {} });
    this.csrf = r.json.csrf;
    this.pub = r.json.pub;
    return r;
  }
  write(p, body, extra = {}) {
    return this.req("POST", p, { body, headers: { origin: BASE, "sec-fetch-site": "same-origin", "x-csrf": this.csrf, ...extra } });
  }
}

// ---------------------------------------------------------------------------
// Programme
// ---------------------------------------------------------------------------

async function waitReady(proc, logs) {
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    if (proc.exitCode != null) throw new Error("wrangler dev s'est arrêté :\n" + logs.join(""));
    try {
      const r = await fetch(BASE + "/api/notes/pubkey");
      if (r.status === 200) return;
    } catch {
      /* pas encore prêt */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("wrangler dev ne répond pas :\n" + logs.join(""));
}

function scanDir(dir, needles, hits) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) scanDir(f, needles, hits);
    else {
      const buf = fs.readFileSync(f);
      for (const n of needles) {
        if (buf.includes(Buffer.from(n, "utf8")) || buf.includes(Buffer.from(n, "utf16le"))) hits.push(`${n.slice(0, 12)}… dans ${path.relative(WEB, f)}`);
      }
    }
  }
}

async function main() {
  execFileSync(process.execPath, [path.join(WEB, "scripts/build-assets.mjs")], { stdio: "inherit" });
  (await import("./static.test.mjs")).default({ ok, section, ROOT });
  const secrets = await genSecrets();
  fs.rmSync(PERSIST, { recursive: true, force: true });
  fs.writeFileSync(path.join(AUTH, ".dev.vars"), devVars(secrets.auth), { mode: 0o600 });
  fs.writeFileSync(path.join(WEB, ".dev.vars"), devVars(secrets.web), { mode: 0o600 });

  const fake = createFake({ user: USER, pass: CANARY });
  await fake.start(P_SCODOC, P_CAS);
  const push = createFakePush();
  await push.start(P_PUSH);

  let proc;
  const logs = [];
  try {
    wrangler(["d1", "migrations", "apply", "scodocprime", "--local", "--persist-to", PERSIST], SERVER);
    wrangler(["d1", "migrations", "apply", "scodocprime-auth", "--local", "--persist-to", PERSIST], AUTH);

    proc = spawn(
      path.join(WEB, "node_modules/.bin/wrangler"),
      ["dev", "-c", "wrangler.toml", "-c", "../auth/wrangler.toml", "-c", "../server/wrangler.toml", "--test-scheduled", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", PERSIST, "--log-level", "log"],
      { cwd: WEB, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] },
    );
    proc.stdout.on("data", (d) => logs.push(d.toString()));
    proc.stderr.on("data", (d) => logs.push(d.toString()));
    await waitReady(proc, logs);

    ctx_codes = [];
    const ctx = { fake, push, BASE, USER, CANARY, Client, ok, section, responses, secrets, codes: ctx_codes };
    await (await import("./api.test.mjs")).default(ctx);
    await (await import("./online.test.mjs")).default(ctx);
    if (!process.env.SKIP_E2E) await (await import("./e2e.test.mjs")).default(ctx);
    await ctx.rateLimitTests(); // en dernier : bloque l'IP et l'identifiant de test pendant 10 min
  } finally {
    if (proc) {
      proc.kill("SIGINT");
      await new Promise((r) => {
        const t = setTimeout(() => {
          proc.kill("SIGKILL");
          r();
        }, 5000);
        proc.on("exit", () => {
          clearTimeout(t);
          r();
        });
      });
    }
    await fake.stop();
    await push.stop();
    fs.rmSync(path.join(AUTH, ".dev.vars"), { force: true });
    fs.rmSync(path.join(WEB, ".dev.vars"), { force: true });
  }

  // -------------------------------------------------------------------------
  // Non-fuite : le canari (mot de passe) et l'identifiant en clair
  // -------------------------------------------------------------------------
  section("Non-fuite du mot de passe canari");
  const inResponses = responses.filter((r) => r.text.includes(CANARY) || r.headers.includes(CANARY));
  ok(responses.length > 20 && inResponses.length === 0, `aucune des ${responses.length} réponses HTTP ne contient le mot de passe`);
  const allLogs = logs.join("");
  ok(allLogs.length > 0 && !allLogs.includes(CANARY), "aucun log de wrangler dev ne contient le mot de passe");
  ok(!allLogs.includes(USER), "aucun log ne contient l'identifiant");
  const hits = [];
  scanDir(PERSIST, [CANARY, USER], hits);
  ok(hits.length === 0, "aucun fichier des bases D1 (SQLite + WAL) ne contient le mot de passe ni l'identifiant (option notifications comprise)" + (hits.length ? " : " + hits.join(", ") : ""));
  const codeHits = [];
  scanDir(PERSIST, ctx_codes, codeHits);
  ok(ctx_codes.length > 0 && codeHits.length === 0, "aucun code de récupération stocké en clair (seulement son empreinte)" + (codeHits.length ? " : " + codeHits.join(", ") : ""));
  const pushLeak = push.received.filter((r) => r.body.includes(Buffer.from(CANARY)) || r.body.includes(Buffer.from("17.25")) || r.body.includes(Buffer.from("17,25")));
  ok(push.received.length > 0 && pushLeak.length === 0, "aucune notification ne contient le mot de passe ni une note (et elles sont chiffrées)");
  const upstreamLeak = fake.state.log.filter((l) => l.host !== "cas" && (l.body + l.path + JSON.stringify(l.headers)).includes(CANARY));
  ok(upstreamLeak.length === 0, "le mot de passe n'est envoyé qu'au CAS, jamais à ScoDoc");
  const casPosts = fake.state.log.filter((l) => l.host === "cas" && l.method === "POST" && l.body.includes(encodeURIComponent(CANARY)));
  ok(casPosts.length > 0, "le CAS a bien reçu le mot de passe (sinon le test ne prouverait rien)");

  fs.rmSync(PERSIST, { recursive: true, force: true });
  console.log(`\n${passes} réussis, ${fails} échecs`);
  process.exit(fails ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  fs.rmSync(path.join(AUTH, ".dev.vars"), { force: true });
  fs.rmSync(path.join(WEB, ".dev.vars"), { force: true });
  process.exit(1);
});
