// Test navigateur (Chromium préinstallé, profil iPhone) : parcours complet + attaques XSS via le relevé.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const SHOTS = process.env.SHOTS_DIR || null;

export default async function ({ ok, section, BASE, fake, CANARY }) {
  let chromium, devices;
  try {
    ({ chromium, devices } = require("playwright"));
  } catch {
    ok(false, "Playwright introuvable : test navigateur non joué");
    return;
  }
  section("Navigateur : parcours et XSS");
  fake.state.user = "xss.test";
  fake.state.xss = true;

  const browser = await chromium.launch();
  const context = await browser.newContext({ ...devices["iPhone 13"], locale: "fr-FR", serviceWorkers: "block" });
  const page = await context.newPage();
  const violations = [];
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("console", (m) => {
    if (/Content Security Policy|Trusted Type/i.test(m.text())) violations.push(m.text());
  });
  page.on("dialog", (d) => d.accept());
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      window.__csp = (window.__csp || []).concat(e.violatedDirective + " " + e.blockedURI);
    });
  });

  try {
    await page.goto(BASE + "/");
    await page.waitForSelector("#user");
    ok(true, "écran de connexion affiché");

    await page.fill("#user", "xss.test");
    await page.fill("#pass", "mauvais");
    await page.click("button[type=submit]");
    await page.waitForFunction(() => document.querySelector(".form-error")?.textContent.length > 0);
    ok((await page.textContent(".form-error")) === "Identifiant ou mot de passe incorrect", "mauvais mot de passe : message affiché");
    ok((await page.inputValue("#pass")) === "", "champ mot de passe vidé après l'envoi");

    await page.fill("#pass", CANARY);
    await page.click("button[type=submit]");
    await page.waitForSelector(".hero", { timeout: 20000 });
    ok((await page.textContent(".avg-n")) === "13,42", "moyenne affichée");
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "notes.png"), fullPage: true });

    const body = await page.textContent("body");
    ok(body.includes('<img src=x onerror="window.__xss=1">'), "nom et titres piégés affichés comme du texte brut");
    ok((await page.evaluate(() => window.__xss)) === undefined, "aucun script injecté exécuté (window.__xss intact)");
    ok((await page.locator("img, script:not([src])").count()) === 0, "aucune balise <img>/<script> injectée dans le DOM");
    ok((await page.evaluate(() => [...document.querySelectorAll("[style]")].every((e) => !/javascript:/i.test(e.getAttribute("style"))))), "couleur piégée (javascript:) jamais appliquée");

    const storage = await page.evaluate(() => ({ ls: localStorage.length, ss: sessionStorage.length }));
    ok(storage.ls === 0 && storage.ss === 0, "rien dans localStorage ni sessionStorage");
    const cookies = await context.cookies();
    const sid = cookies.find((c) => c.name === "__Host-sid");
    ok(sid && sid.httpOnly && sid.secure && sid.sameSite === "Strict", "cookie de session HttpOnly, Secure, SameSite=Strict");
    ok(!(await page.evaluate(() => document.cookie)).includes("__Host-sid"), "cookie de session illisible par le JavaScript de la page");
    const idb = await page.evaluate(
      () =>
        new Promise((res) => {
          const r = indexedDB.open("scodocprime");
          r.onsuccess = () => {
            const t = r.result.transaction("kv").objectStore("kv");
            const all = t.getAll();
            const keys = t.getAllKeys();
            t.transaction.oncomplete = () => res({ keys: keys.result, dump: JSON.stringify(all.result.map((v) => (v && v.ct ? Array.from(new Uint8Array(v.ct)) : String(v)))), devkey: all.result.find((v) => v instanceof CryptoKey) });
          };
        }),
    );
    ok(idb.keys.includes("sealed") && idb.keys.includes("devkey"), "blob scellé rangé dans IndexedDB");
    ok(!idb.dump.includes(CANARY) && !idb.dump.includes("xss.test"), "IndexedDB ne contient ni le mot de passe ni l'identifiant en clair");
    const extractable = await page.evaluate(
      () =>
        new Promise((res) => {
          const r = indexedDB.open("scodocprime");
          r.onsuccess = () => {
            const g = r.result.transaction("kv").objectStore("kv").get("devkey");
            g.onsuccess = async () => {
              try {
                await crypto.subtle.exportKey("raw", g.result);
                res(true);
              } catch {
                res(g.result.extractable);
              }
            };
          };
        }),
    );
    ok(extractable === false, "clé de l'appareil non exportable");

    // Étape 2 : détail d'un module, UE + simulateur, absences, bouton retour.
    await page.waitForFunction(() => !document.querySelector(".status .spin"), null, { timeout: 20000 });
    await page.locator(".block:has(h2:text('Ressources et SAÉ')) .row-btn").first().click();
    await page.waitForSelector(".eval-card");
    ok((await page.locator(".eval-card").count()) === 2, "détail du module : ses évaluations");
    ok((await page.locator(".promobar").count()) >= 1, "barre min / moyenne / max de la promo");
    await page.waitForSelector("svg.histo", { timeout: 20000 });
    ok((await page.locator("svg.histo rect.is-me").count()) === 1, "courbe de répartition avec ta position");
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "module.png"), fullPage: true });
    await page.goBack();
    await page.waitForSelector(".hero");
    ok(true, "retour (geste iOS / bouton précédent) : retour aux notes");
    await page.locator(".ue .row-btn").first().click();
    await page.waitForSelector(".sim");
    const msg1 = await page.textContent(".sim-msg");
    await page.locator(".sim-target input[type=range]").fill("16");
    const msg2 = await page.textContent(".sim-msg");
    ok(msg1 !== msg2 && /16|impossible|assuré|atteint/.test(msg2 + (await page.textContent(".sim-target"))), "simulateur : l'objectif change le résultat");
    const before = await page.textContent(".sim-head .big");
    await page.locator(".sim-row input[type=range]").first().fill("20");
    ok((await page.textContent(".sim-head .big")) !== before || before === "20", "simulation libre recalculée");
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "ue.png"), fullPage: true });
    await page.click(".back");
    await page.waitForSelector(".hero");
    await page.click("[data-tab=absences]");
    await page.waitForSelector(".abs-stats");
    ok((await page.locator(".tag.bad").count()) === 1 && /Développement|window/.test(await page.textContent("main")), "onglet absences : liste et totaux");
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "absences.png"), fullPage: true });
    await page.click("[data-tab=notes]");
    ok((await page.evaluate(() => window.__xss)) === undefined && (await page.locator("img, script:not([src])").count()) === 0, "écrans de détail : toujours aucun script injecté");

    // Étape 3 : mode en ligne, avec un nom de groupe et une question de pari piégés.
    await page.click("[data-tab=online]");
    await page.waitForSelector("#olpseudo");
    await page.fill("#olpseudo", "Zoe" + Math.random().toString(36).slice(2, 6));
    await page.locator("form:has(#olpseudo) button[type=submit]").click();
    await page.waitForSelector(".code-box");
    ok(/^[a-f0-9]{64}$/.test((await page.textContent(".code-box")).trim()), "création du compte : code de récupération affiché une fois");
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "code.png") });
    await page.click("text=C'est noté");
    await page.waitForSelector(".wallet");
    ok((await page.locator(".quest").count()) === 4, "quêtes du jour et de la semaine affichées");
    await page.fill("input[placeholder='Nom du groupe']", '<img src=x onerror=window.__xss=6>Potes');
    await page.click("form:has(input[placeholder='Nom du groupe']) button");
    await page.waitForSelector("text=Code ");
    await page.locator(".rows .row-btn:has-text('Potes')").first().click();
    await page.waitForSelector("text=Nouveau pari");
    await page.click("text=Nouveau pari");
    await page.selectOption("select >> nth=0", "libre");
    await page.fill("input[placeholder='Qui arrive en retard demain ?']", '<script>window.__xss=7</script><img src=x onerror="window.__xss=8"> Qui gagne ?');
    await page.fill("textarea", "<b>Moi</b>\nToi");
    await page.click("text=Créer le pari");
    await page.waitForSelector(".row-btn:has-text('Qui gagne')", { timeout: 10000 });
    await page.locator(".row-btn:has-text('Qui gagne')").first().click();
    await page.waitForSelector("text=Donner la réponse");
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "pari.png"), fullPage: true });
    ok((await page.textContent("h1.page-title")).includes("<script>window.__xss=7</script>"), "question piégée affichée comme du texte");
    ok((await page.evaluate(() => window.__xss)) === undefined && (await page.locator("img, script:not([src]), b").count()) === 0, "XSS via nom de groupe, question et choix : rien exécuté, aucune balise injectée");
    await page.click(".back");
    await page.click(".back");
    await page.waitForSelector(".wallet");
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "online.png"), fullPage: true });
    await page.click("[data-tab=notes]");

    // Étape 4 : thèmes + gacha.
    for (let i = 0; i < 25; i++) {
      await page.click(".avg");
      if (await page.locator(".win-overlay").count()) await page.click(".win-overlay >> text=Plus tard");
    }
    await page.click("[data-tab=collection]");
    await page.waitForSelector(".gacha-card");
    ok(/25/.test(await page.textContent(".abs-stats")), "gacha : chaque appui sur la moyenne compte comme un tirage");
    ok((await page.locator(".row-title:text-is('???')").count()) === 3, "thèmes Secrets cachés (???) tant qu'ils ne sont pas obtenus");
    ok((await page.locator(".row-title:text-is('Hentai')").count()) === 0, "thèmes 18+ masqués par défaut");
    const sim = await page.evaluate(() => import("/js/themes.js").then((m) => m.simulate(600)));
    ok(sim.got >= 1, "garantie : au moins un thème en 600 tirages");
    await page.locator(".theme-row:has-text('Violet') button").click();
    const accent = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim().toUpperCase());
    ok(["#6B4EBF", "#D0BCFF"].includes(await accent()), "équiper un thème change les couleurs");
    ok(!!(await page.waitForSelector(".theme-row:has-text('Violet') .tag.ok", { timeout: 5000 }).catch(() => null)), "thème marqué « équipé »");
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "themes.png"), fullPage: true });
    ok((await page.locator(".theme-row:has-text('Bureau 98') button").count()) === 1, "thèmes de la boutique proposés en Scoins");
    await page.click("[data-tab=notes]");

    // Rechargement : reconnexion automatique avec le blob scellé, sans retaper le mot de passe.
    const nPosts = fake.state.log.filter((l) => l.method === "POST").length;
    await page.reload();
    await page.waitForSelector(".status:not(.is-off) .btn", { timeout: 20000 });
    await page.waitForFunction(() => /À jour/.test(document.querySelector(".status")?.textContent || ""), null, { timeout: 20000 });
    ok(fake.state.log.filter((l) => l.method === "POST").length > nPosts, "au rechargement : notes actualisées sans retaper le mot de passe");
    ok(["#6B4EBF", "#D0BCFF"].includes(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim().toUpperCase())), "thème équipé gardé après rechargement");

    await page.click("[data-tab=settings]");
    await page.click("text=Se déconnecter et tout effacer");
    await page.waitForSelector("#user");
    const after = await page.evaluate(
      () =>
        new Promise((res) => {
          const r = indexedDB.open("scodocprime");
          r.onupgradeneeded = () => res("vide");
          r.onsuccess = () => res(r.result.objectStoreNames.length ? "reste" : "vide");
        }),
    );
    ok(after === "vide", "« Se déconnecter et tout effacer » vide IndexedDB");

    const csp = await page.evaluate(() => window.__csp || []);
    ok(csp.length === 0 && violations.length === 0, "aucune violation de CSP pendant le parcours" + (csp.length ? " : " + csp.join(", ") : ""));
    ok(pageErrors.length === 0, "aucune erreur JavaScript" + (pageErrors.length ? " : " + pageErrors.join(" | ") : ""));

    // Le service worker doit pouvoir s'enregistrer malgré Trusted Types.
    const ctx2 = await browser.newContext({ ...devices["iPhone 13"] });
    const p2 = await ctx2.newPage();
    await p2.goto(BASE + "/");
    const swOk = await p2.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready;
      return !!reg.active || !!reg.installing || !!reg.waiting;
    });
    ok(swOk, "service worker enregistré (PWA installable)");
    const cachedApi = await p2.evaluate(async () => {
      const keys = await caches.keys();
      for (const k of keys) for (const r of await (await caches.open(k)).keys()) if (new URL(r.url).pathname.startsWith("/api/")) return true;
      return false;
    });
    ok(!cachedApi, "aucune réponse /api dans le cache du service worker");
    await ctx2.close();
  } catch (e) {
    ok(false, "parcours navigateur : " + e.message);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "erreur.png") }).catch(() => {});
  } finally {
    fake.state.xss = false;
    await browser.close();
  }
}
