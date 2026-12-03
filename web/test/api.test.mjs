// Tests de l'API : session, en-têtes, connexion, rejeu, CSRF, liste blanche, limites.
import { sealForServer } from "../public/js/envelope.js";

let ipSeq = 10;
const freshIp = () => `203.0.113.${ipSeq++}`;

export default async function (ctx) {
  const { Client, ok, section, BASE, fake, CANARY } = ctx;

  const pubkey = async (c) => (await c.req("GET", "/api/notes/pubkey")).json;
  const env = async (c, purpose, payload, now) => sealForServer(await pubkey(c), purpose, c.pub, payload, now);
  const as = (c, ip) => ({ "cf-connecting-ip": ip || c.ip });
  const newClient = async () => {
    const c = new Client();
    c.ip = freshIp();
    await c.session();
    return c;
  };
  const login = async (c, payload, extra = {}) => c.write("/api/notes/login", await env(c, "login", payload), { ...as(c), ...extra });
  const useUser = (u) => (fake.state.user = u);

  // -------------------------------------------------------------------------
  section("Session et en-têtes de sécurité");
  const c = new Client();
  c.ip = freshIp();
  const s = await c.req("GET", "/api/session");
  const sc = s.headers.getSetCookie()[0] || "";
  ok(/^__Host-sid=[A-Za-z0-9_-]{43};/.test(sc), "cookie __Host-sid aléatoire (256 bits)");
  ok(/; HttpOnly/.test(sc) && /; Secure/.test(sc) && /; SameSite=Strict/.test(sc) && /; Path=\//.test(sc) && !/Domain=/i.test(sc), "cookie HttpOnly; Secure; SameSite=Strict; Path=/ sans Domain");
  c.csrf = s.json.csrf;
  c.pub = s.json.pub;
  ok(c.csrf && c.csrf.length >= 43 && !s.text.includes(c.cookies.get("__Host-sid")), "jeton CSRF renvoyé, le cookie de session jamais dans le corps");
  const s2 = await c.req("GET", "/api/session");
  ok(s2.json.csrf === c.csrf && s2.headers.getSetCookie().length === 0, "même session au rechargement");

  for (const p of ["/", "/api/session", "/js/app.js", "/nimporte-quoi"]) {
    const r = await c.req("GET", p);
    const h = r.headers;
    const csp = h.get("content-security-policy") || "";
    ok(
      csp.includes("default-src 'self'") && csp.includes("script-src 'self'") && !csp.includes("unsafe-") && csp.includes("frame-ancestors 'none'") && csp.includes("object-src 'none'"),
      `CSP stricte sur ${p}`,
    );
    ok(
      /max-age=\d{8}/.test(h.get("strict-transport-security") || "") && h.get("x-frame-options") === "DENY" && h.get("referrer-policy") === "no-referrer" && h.get("x-content-type-options") === "nosniff",
      `HSTS, X-Frame-Options DENY, Referrer-Policy no-referrer, nosniff sur ${p}`,
    );
  }
  ok((await c.req("GET", "/api/session")).headers.get("cache-control") === "no-store", "réponses /api jamais mises en cache");
  const html = (await c.req("GET", "/")).text;
  ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html) && !/\son[a-z]+=/i.test(html) && !/style=/i.test(html), "index.html : aucun script, style ou gestionnaire en ligne");
  ok(!/https?:\/\//.test(html.replace(/http:\/\/www\.w3\.org[^"]*/g, "")), "index.html : aucune ressource externe");

  // -------------------------------------------------------------------------
  section("Connexion");
  useUser("camille.test");
  let r = await login(c, { user: "camille.test", pass: CANARY, remember: true });
  ok(r.status === 200 && r.json.releve && r.json.releve.moyenne.value === "13.42", "connexion réussie, relevé reçu");
  ok(r.json.releve.ues.length === 2 && r.json.releve.modules.length === 2 && r.json.releve.absences.length === 1, "relevé complet (UE, modules, absences)");
  ok(r.json.releve.absences[0].matiere === "R3.01 · Développement efficace", "absence rattachée au module");
  ok(r.json.releve.ues[1].color === null, "couleur d'UE non hexadécimale rejetée (javascript:…)");
  ok(typeof r.json.sealed === "string" && r.json.sealed.startsWith("s1."), "blob scellé renvoyé (rester connecté)");
  const sealedA = r.json.sealed;

  r = await login(c, { user: "camille.test", pass: CANARY, remember: false });
  ok(r.status === 200 && r.json.sealed == null, "sans « rester connecté » : aucun blob");

  r = await login(c, { user: "camille.test", pass: "mauvais-mot-de-passe" });
  ok(r.status === 401 && r.json.error === "Identifiant ou mot de passe incorrect", "mauvais mot de passe : 401 et message clair");

  r = await c.write("/api/notes/refresh", await env(c, "refresh", { sealed: sealedA }), as(c));
  ok(r.status === 200 && r.json.releve.moyenne.value === "13.42" && r.json.sealed === undefined, "actualisation avec le blob scellé");

  r = await c.write("/api/notes/refresh", await env(c, "refresh", { sealed: sealedA, sem: "1100" }), as(c));
  ok(r.status === 200 && r.json.releve.semestre.id === "1100", "choix du semestre");

  r = await c.write("/api/notes/refresh", await env(c, "refresh", { sealed: sealedA, dist: ["9001", "9100", "424242", "../x", 5] }), as(c));
  const dist = r.json && r.json.releve && r.json.releve.dist;
  ok(r.status === 200 && dist && dist["9001"] && dist["9001"].n === 7 && dist["9001"].bins.length === 21 && dist["9001"].bins[15] === 1, "répartition de la promo renvoyée (21 colonnes)");
  ok(dist && dist["9100"] && dist["9100"].few === true, "répartition « too low » : signalée comme trop peu d'étudiants");
  ok(dist && !("424242" in dist) && !("../x" in dist) && Object.keys(dist).length === 2, "évaluation absente du relevé ou id invalide : ignorés");
  ok(!fake.state.log.some((l) => /eval=(424242|\.\.)/.test(l.path)), "aucune requête ScoDoc pour une évaluation hors relevé");

  const tampered = sealedA.slice(0, -4) + (sealedA.slice(-4) === "AAAA" ? "BBBB" : "AAAA");
  r = await c.write("/api/notes/refresh", await env(c, "refresh", { sealed: tampered }), as(c));
  ok(r.status === 401 && r.json.relogin === true, "blob scellé modifié : refusé");

  const other = await newClient();
  r = await other.write("/api/notes/refresh", await env(other, "refresh", { sealed: sealedA }), as(other));
  ok(r.status === 401 && r.json.relogin === true, "blob scellé volé, utilisé depuis une autre session : refusé");

  // -------------------------------------------------------------------------
  section("Anti-rejeu de l'enveloppe chiffrée");
  useUser("rejeu.test");
  let e = await env(c, "login", { user: "rejeu.test", pass: CANARY });
  r = await c.write("/api/notes/login", e, as(c));
  ok(r.status === 200, "première utilisation acceptée");
  r = await c.write("/api/notes/login", e, as(c));
  ok(r.status === 400, "même enveloppe rejouée : refusée");
  r = await other.write("/api/notes/login", e, as(other));
  ok(r.status === 400, "enveloppe rejouée depuis une autre session : refusée");
  e = await env(c, "login", { user: "rejeu.test", pass: CANARY }, Date.now() - 3 * 60 * 1000);
  r = await c.write("/api/notes/login", e, as(c));
  ok(r.status === 400 && r.json.error === "Requête expirée, réessaie", "horodatage vieux de 3 min : refusé");
  e = await env(c, "login", { user: "rejeu.test", pass: CANARY }, Date.now() + 3 * 60 * 1000);
  r = await c.write("/api/notes/login", e, as(c));
  ok(r.status === 400, "horodatage dans le futur : refusé");
  e = await env(c, "login", { user: "rejeu.test", pass: CANARY });
  r = await c.write("/api/notes/refresh", e, as(c));
  ok(r.status === 400, "enveloppe de connexion utilisée pour une autre action : refusée");
  e = await env(c, "login", { user: "rejeu.test", pass: CANARY });
  r = await c.write("/api/notes/login", { ...e, ct: e.ct.slice(0, -2) + (e.ct.endsWith("AA") ? "BB" : "AA") }, as(c));
  ok(r.status === 400, "enveloppe modifiée : refusée");
  r = await c.write("/api/notes/login", { user: "rejeu.test", pass: CANARY }, as(c));
  ok(r.status === 400, "identifiants envoyés en clair (sans enveloppe) : refusés");

  // -------------------------------------------------------------------------
  section("CSRF");
  useUser("csrf.test");
  const good = () => env(c, "login", { user: "csrf.test", pass: CANARY });
  r = await c.req("POST", "/api/notes/login", { body: await good(), headers: { origin: BASE, ...as(c) } });
  ok(r.status === 403, "sans en-tête X-CSRF : 403");
  r = await c.write("/api/notes/login", await good(), { "x-csrf": "x".repeat(43), ...as(c) });
  ok(r.status === 403, "mauvais jeton X-CSRF : 403");
  r = await c.write("/api/notes/login", await good(), { "x-csrf": other.csrf, ...as(c) });
  ok(r.status === 403, "jeton CSRF d'une autre session : 403");
  r = await c.write("/api/notes/login", await good(), { origin: "https://evil.example.com", ...as(c) });
  ok(r.status === 403, "Origin étranger : 403");
  r = await c.req("POST", "/api/notes/login", { body: await good(), headers: { "x-csrf": c.csrf, ...as(c) } });
  ok(r.status === 403, "sans Origin : 403");
  r = await c.write("/api/notes/login", await good(), { "sec-fetch-site": "cross-site", ...as(c) });
  ok(r.status === 403, "Sec-Fetch-Site cross-site : 403");
  r = await c.write("/api/notes/login", JSON.stringify(await good()), { "content-type": "text/plain", ...as(c) });
  ok(r.status === 415, "Content-Type text/plain (formulaire simple) : refusé");
  const anon = new Client();
  r = await anon.req("POST", "/api/notes/login", { body: await good(), headers: { origin: BASE, "x-csrf": c.csrf } });
  ok(r.status === 401, "sans cookie de session : 401");
  r = await c.write("/api/session/logout", {}, { "x-csrf": "nope", ...as(c) });
  ok(r.status === 403, "déconnexion forcée sans CSRF : 403");
  r = await c.req("PUT", "/api/session");
  ok(r.status === 405, "méthode PUT refusée");

  // -------------------------------------------------------------------------
  section("Liste blanche des hôtes");
  useUser("liste.blanche");
  const casPostsBefore = fake.state.log.filter((l) => l.method === "POST").length;
  for (const [mode, label] of [
    ["evil-redirect", "redirection vers un hôte inconnu"],
    ["http-downgrade", "redirection vers le CAS en HTTP"],
    ["evil-form-action", "formulaire CAS qui poste vers un autre hôte"],
  ]) {
    fake.state.mode = mode;
    const x = await newClient();
    r = await login(x, { user: "liste.blanche", pass: CANARY });
    ok(r.status === 502 && r.json.error === "Connexion à ScoDoc impossible pour le moment", `${label} : refusé, message générique`);
  }
  fake.state.mode = "normal";
  ok(fake.state.log.filter((l) => l.method === "POST").length === casPostsBefore, "aucun mot de passe posté pendant ces trois attaques");
  ok(!fake.state.log.some((l) => l.path.startsWith("/steal")), "rien envoyé à l'URL piégée");

  // -------------------------------------------------------------------------
  section("Déconnexion");
  const d = await newClient();
  r = await d.write("/api/session/logout", {}, as(d));
  ok(r.status === 200 && /Max-Age=0/.test(r.headers.getSetCookie()[0] || ""), "déconnexion : cookie effacé");
  r = await d.req("POST", "/api/notes/login", { body: {}, headers: { origin: BASE, "x-csrf": d.csrf, cookie: "__Host-sid=" + "A".repeat(43) } });
  ok(r.status === 401, "ancienne session inutilisable");

  ctx.rateLimitTests = async () => {
    section("Limites de tentatives");
    useUser("limite.test");
    const ip = freshIp();
    let last;
    for (let i = 0; i < 5; i++) {
      const x = await newClient();
      x.ip = ip;
      last = await login(x, { user: "limite.test", pass: "faux" + i });
    }
    ok(last.status === 401, "5 échecs d'affilée");
    let x = await newClient();
    x.ip = ip;
    r = await login(x, { user: "limite.test", pass: CANARY });
    ok(r.status === 429, "6e essai depuis la même IP bloqué, même avec le bon mot de passe");
    x = await newClient();
    r = await login(x, { user: "limite.test", pass: CANARY });
    ok(r.status === 429, "même identifiant depuis une autre IP : bloqué aussi");
    useUser("autre.compte");
    x = await newClient();
    r = await login(x, { user: "autre.compte", pass: CANARY });
    ok(r.status === 200, "autre compte depuis une autre IP : non affecté");
  };
}
