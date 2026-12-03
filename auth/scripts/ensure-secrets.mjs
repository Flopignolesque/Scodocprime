// Crée les secrets manquants d'un Worker, directement chez Cloudflare. N'affiche JAMAIS une valeur.
// Usage (CI) : node auth/scripts/ensure-secrets.mjs <wrangler.toml> NOM:type [NOM:type …]
//   type = ecdh  (clé privée P-256 + kid, au format JWK)
//        | key32 (32 octets aléatoires, base64url)
// Les secrets existants ne sont jamais remplacés (rotation : voir docs/web/SECURITE.md).

import { spawnSync } from "node:child_process";
import { randomBytes, webcrypto } from "node:crypto";
import path from "node:path";

const [config, ...specs] = process.argv.slice(2);
if (!config || !specs.length) {
  console.error("usage : ensure-secrets.mjs <wrangler.toml> NOM:type …");
  process.exit(2);
}
const WRANGLER = process.env.WRANGLER || path.resolve("node_modules/.bin/wrangler");

function run(args, input) {
  const r = spawnSync(WRANGLER, args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CI: "1" } });
  return r;
}

const list = run(["secret", "list", "-c", config, "--format", "json"]);
let existing = [];
try {
  existing = JSON.parse(list.stdout.slice(list.stdout.indexOf("["))).map((s) => s.name);
} catch {
  console.error("Impossible de lister les secrets (le Worker est-il déployé ?)");
  process.exit(1);
}

for (const spec of specs) {
  const [name, type] = spec.split(":");
  if (existing.includes(name)) {
    console.log(`${name} : déjà présent`);
    continue;
  }
  let value;
  if (type === "key32") value = randomBytes(32).toString("base64url");
  else if (type === "ecdh") {
    const kp = await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const jwk = await webcrypto.subtle.exportKey("jwk", kp.privateKey);
    value = JSON.stringify({ kid: "k" + Date.now().toString(36), d: jwk.d, x: jwk.x, y: jwk.y });
  } else {
    console.error(`${name} : type inconnu`);
    process.exit(2);
  }
  const r = run(["secret", "put", name, "-c", config], value);
  value = null;
  if (r.status !== 0) {
    console.error(`${name} : échec de l'enregistrement`); // pas de sortie de wrangler : elle pourrait citer la valeur
    process.exit(1);
  }
  console.log(`${name} : créé`);
}
