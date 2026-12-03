// Vérifications statiques du code (règles de sécurité du projet).
import fs from "node:fs";
import path from "node:path";

function files(dir, ext) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...files(f, ext));
    else if (ext.some((x) => f.endsWith(x))) out.push(f);
  }
  return out;
}
// Retire seulement les lignes entières de commentaire (un retrait plus « malin » avale du code, ex. "*/*").
const strip = (src) => src.split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");

export default function ({ ok, section, ROOT }) {
  section("Règles statiques");
  const front = files(path.join(ROOT, "web/public"), [".js", ".html"]);
  const sinks = /\binnerHTML\b|\bouterHTML\b|insertAdjacentHTML|document\.write|\beval\s*\(|new\s+Function\s*\(|setTimeout\s*\(\s*["'`]|\.setAttribute\(\s*["']on|srcdoc/;
  const bad = front.filter((f) => sinks.test(strip(fs.readFileSync(f, "utf8"))));
  ok(bad.length === 0, "front : aucun innerHTML / outerHTML / insertAdjacentHTML / document.write / eval / new Function" + (bad.length ? " : " + bad.join(", ") : ""));
  const ext = front.filter((f) => /<script[^>]+src=["']https?:|import\s[^;]*from\s+["']https?:|import\(\s*["']https?:/.test(fs.readFileSync(f, "utf8")));
  ok(ext.length === 0, "front : aucun script ni module chargé depuis un autre site");
  ok(!fs.readdirSync(path.join(ROOT, "web/public/js")).some((f) => /\.min\.js$/.test(f)), "front : aucune bibliothèque tierce embarquée");
  const ls = front.filter((f) => /localStorage|sessionStorage|document\.cookie/.test(strip(fs.readFileSync(f, "utf8"))));
  ok(ls.length === 0, "front : jamais de localStorage / sessionStorage / document.cookie");

  const workers = [...files(path.join(ROOT, "auth/src"), [".js"]), ...files(path.join(ROOT, "web/src"), [".js"])];
  const logs = workers.filter((f) => /\bconsole\s*\./.test(strip(fs.readFileSync(f, "utf8"))));
  ok(logs.length === 0, "Workers auth et web : aucun console.*" + (logs.length ? " : " + logs.join(", ") : ""));
  const fetchers = files(path.join(ROOT, "auth/src"), [".js"]).filter((f) => /(^|[^.\w])fetch\s*\(/.test(strip(fs.readFileSync(f, "utf8")).replace(/async\s+fetch\s*\(/g, "")));
  ok(fetchers.length === 1 && fetchers[0].endsWith("cas.js"), "Worker auth : un seul appel réseau (safeFetch dans cas.js)");
  const cas = fs.readFileSync(path.join(ROOT, "auth/src/cas.js"), "utf8");
  ok(/ALLOWED_HOSTS = new Set\(\[SCODOC_HOST, CAS_HOST\]\)/.test(cas) && /"authc\.univ-toulouse\.fr"/.test(cas) && /"scodocetudiant\.iut-blagnac\.fr"/.test(cas), "liste blanche = ScoDoc étudiant + CAS de l'université, rien d'autre");

  for (const w of ["auth", "web"]) {
    const t = fs.readFileSync(path.join(ROOT, w, "wrangler.toml"), "utf8");
    ok(/\[observability\]\s*\nenabled = false/.test(t) && /logpush = false/.test(t) && !/tail_consumers/.test(t), `${w} : observabilité et logpush coupés, pas de tail consumer`);
    ok(!/TEST_UPSTREAM|\[vars\]/.test(t), `${w} : aucune variable de test ni variable en clair dans la config`);
  }
  ok(/workers_dev = false/.test(fs.readFileSync(path.join(ROOT, "auth/wrangler.toml"), "utf8")), "auth : aucune adresse publique (workers_dev = false)");

  const pkgs = ["web", "server"].map((d) => JSON.parse(fs.readFileSync(path.join(ROOT, d, "package.json"), "utf8")));
  ok(pkgs.every((p) => !p.dependencies || !Object.keys(p.dependencies).length), "zéro dépendance npm à l'exécution");
}
