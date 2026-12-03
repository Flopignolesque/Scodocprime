// Tests du mode en ligne : liaison par code, routes autorisées, CSRF, XSS stockée, notifications push,
// option « notifications site fermé », suppression de compte.
import { sealForServer } from "../public/js/envelope.js";
import { decrypt, fakeDevice, verifyVapid } from "./fake-push.mjs";

let ipSeq = 100;
const freshIp = () => `198.51.100.${ipSeq++}`;
export const XSS_Q = `<img src=x onerror="window.__xss=3"> Qui gagne ?<script>window.__xss=4</script>`;

export default async function (ctx) {
  const { Client, ok, section, BASE, fake, push, CANARY, codes } = ctx;
  const newClient = async () => {
    const c = new Client();
    c.ip = freshIp();
    await c.session();
    return c;
  };
  const W = (c, p, body) => c.write(p, body, { "cf-connecting-ip": c.ip });
  const G = (c, p) => c.req("GET", p, { headers: { "cf-connecting-ip": c.ip } });
  const uniq = Math.random().toString(36).slice(2, 6);
  const cron = () => fetch(BASE + "/__scheduled?cron=" + encodeURIComponent("*/10 * * * *"));
  const waitPush = async (n0, ms = 8000) => {
    const t0 = Date.now();
    while (push.received.length <= n0 && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 100));
    return push.received.slice(n0);
  };

  // -------------------------------------------------------------------------
  section("Mode en ligne : compte et liaison");
  const a = await newClient();
  let r = await G(a, "/api/online/me");
  ok(r.status === 401 && r.json.error === "Mode en ligne non activé", "sans compte relié : 401");
  r = await a.req("POST", "/api/online/register", { body: { pseudo: "Alice" + uniq }, headers: { origin: BASE, "cf-connecting-ip": a.ip } });
  ok(r.status === 403, "création de compte sans CSRF : 403");
  r = await W(a, "/api/online/register", { pseudo: `<img src=x onerror=alert(1)>` });
  ok(r.status === 400, "pseudo piégé (balises HTML) : refusé par le serveur");
  r = await W(a, "/api/online/register", { pseudo: "Alice" + uniq });
  ok(r.status === 200 && /^[a-f0-9]{64}$/.test(r.json.code) && r.json.me.pseudo === "Alice" + uniq, "compte créé, code de récupération montré une fois");
  const codeA = r.json.code;
  codes.push(codeA);
  ok((await G(a, "/api/session")).json.online === true, "session web reliée au compte");
  r = await W(a, "/api/online/register", { pseudo: "Autre" + uniq });
  ok(r.status === 400, "un appareil déjà relié ne crée pas un 2e compte");
  r = await G(a, "/api/online/me");
  ok(r.status === 200 && r.json.balance === 30 && !JSON.stringify(r.json).includes(codeA), "/me : solde de départ, jamais le code");

  const a2 = await newClient();
  r = await W(a2, "/api/online/link", { code: "0".repeat(64) });
  ok(r.status === 401, "code inconnu : refusé");
  r = await W(a2, "/api/online/link", { code: "pas-un-code" });
  ok(r.status === 400, "code mal formé : refusé");
  r = await W(a2, "/api/online/link", { code: codeA.toUpperCase() });
  ok(r.status === 200 && r.json.pseudo === "Alice" + uniq && !r.text.includes(codeA), "2e téléphone relié avec le code (le code n'est pas renvoyé)");

  const brute = await newClient();
  let last;
  for (let i = 0; i < 11; i++) last = await W(brute, "/api/online/link", { code: i.toString(16).padStart(64, "a") });
  ok(last.status === 429, "force brute du code : bloquée après 10 essais");

  section("Mode en ligne : routes, CSRF");
  ok((await G(a, "/api/online/register")).status === 404, "route hors liste : 404");
  ok((await W(a, "/api/online/test/cron", {})).status === 404, "route de test du serveur : inaccessible");
  ok((await W(a, "/api/online/me/delete", { confirm: "SUPPRIMER" })).status === 404, "suppression : seulement par la route dédiée");
  ok((await a.req("POST", "/api/online/daily", { body: {}, headers: { origin: BASE, "x-csrf": "x".repeat(43), "cf-connecting-ip": a.ip } })).status === 403, "écriture sans bon jeton CSRF : 403");
  ok((await a.req("POST", "/api/online/daily", { body: {}, headers: { origin: "https://evil.example.com", "x-csrf": a.csrf, "cf-connecting-ip": a.ip } })).status === 403, "écriture depuis un autre site : 403");
  r = await W(a, "/api/online/daily", {});
  ok(r.status === 200 && r.json.granted && r.json.balance === 40, "bonus du jour");
  r = await G(a, "/api/online/quests");
  ok(r.status === 200 && r.json.daily.length === 3, "quêtes du jour");
  ok((await new Client().req("GET", "/api/online/me")).status === 401, "sans session : 401");

  section("Mode en ligne : paris et XSS stockée");
  const b = await newClient();
  r = await W(b, "/api/online/register", { pseudo: "Bob" + uniq });
  codes.push(r.json.code);
  const g = (await W(a, "/api/online/groups", { name: `<b>P</b><script>window.__xss=5</script>` })).json;
  ok(g.id && g.code, "groupe créé (nom piégé accepté comme du texte)");
  ok((await W(b, "/api/online/groups/join", { code: g.code })).status === 200, "Bob rejoint le groupe");
  r = await W(a, "/api/online/bets", { groupId: g.id, kind: "libre", question: XSS_Q, choices: ["<i>A</i>", "B"], closesAt: Date.now() + 86400000 });
  ok(r.status === 200 && r.json.bet.question === XSS_Q, "pari avec question piégée : stocké tel quel (affiché en texte)");
  const betId = r.json.bet.id;
  r = await W(b, `/api/online/bets/${betId}/wager`, { prediction: 1, stake: 5 });
  ok(r.status === 200 && r.json.balance === 25, "Bob mise 5");
  ok((await W(b, `/api/online/bets/${betId}/resolve`, { choice: 1 })).status === 403, "seul le créateur règle un pari libre");
  ok((await W(a, `/api/online/bets/${betId}/resolve`, { choice: 1 })).status === 200, "Alice règle le pari");
  r = await G(b, "/api/online/me/events?since=0");
  ok(r.json.events.some((e) => e.type === "bet_won"), "Bob voit son pari gagné");
  ok((await G(b, `/api/online/groups/${g.id}`)).json.bets[0].question === XSS_Q, "groupe : question rendue brute par l'API (le site l'affiche en texte)");
  ctx.online = { codeA, groupId: g.id, betId };

  // -------------------------------------------------------------------------
  section("Notifications push");
  const dev = await fakeDevice("dev-a-" + uniq);
  r = await W(a, "/api/push/subscribe", { ...dev.sub, endpoint: "https://evil.example.com/x" });
  ok(r.status === 400, "service de push inconnu : refusé (anti-SSRF)");
  r = await W(a, "/api/push/subscribe", { ...dev.sub, endpoint: "http://web.push.apple.com/x" });
  ok(r.status === 400, "service de push en HTTP : refusé");
  r = await W(a, "/api/push/subscribe", { endpoint: dev.sub.endpoint, keys: { p256dh: "AAAA", auth: dev.sub.keys.auth } });
  ok(r.status === 400, "clés d'abonnement invalides : refusées");
  r = await W(a, "/api/push/subscribe", dev.sub);
  ok(r.status === 200, "abonnement accepté (web.push.apple.com)");
  const key = (await G(a, "/api/push/key")).json.key;
  let n0 = push.received.length;
  ok((await W(a, "/api/push/test", {})).status === 200, "notification de test envoyée");
  let got = await waitPush(n0);
  const msg = got.length ? await decrypt(dev, got[0].body).catch(() => null) : null;
  ok(msg && msg.title === "ScoDoc Prime", "notification chiffrée (RFC 8291), déchiffrable seulement par l'appareil");
  ok(got.length && got[0].headers["content-encoding"] === "aes128gcm" && (await verifyVapid(got[0].headers.authorization, key, "https://web.push.apple.com")), "signature VAPID valide");

  n0 = push.received.length;
  await W(b, "/api/online/friends/request", { pseudo: "Alice" + uniq });
  await cron();
  got = await waitPush(n0);
  const ev = got.length ? await decrypt(dev, got[0].body).catch(() => null) : null;
  ok(ev && ev.title === "Demande d'ami" && ev.body.includes("Bob" + uniq), "cron : demande d'ami notifiée");

  // -------------------------------------------------------------------------
  section("Option « notifications site fermé »");
  const userN = "notif.test";
  fake.state.user = userN;
  const n = await newClient();
  const pk = (await G(n, "/api/notes/pubkey")).json;
  r = await W(n, "/api/notes/login", await sealForServer(pk, "login", n.pub, { user: userN, pass: CANARY, remember: true }));
  const sealed = r.json.sealed;
  ok(r.status === 200 && sealed, "connexion notes avec « rester connecté »");
  r = await W(n, "/api/push/notes/enable", await sealForServer(pk, "notify", n.pub, { sealed }));
  ok(r.status === 400, "activation sans abonnement push : refusée");
  const devN = await fakeDevice("dev-n-" + uniq);
  await W(n, "/api/push/subscribe", devN.sub);
  const envN = await sealForServer(pk, "notify", n.pub, { sealed });
  r = await W(n, "/api/push/notes/enable", envN);
  ok(r.status === 200 && r.json.enabled, "option activée (identifiants chiffrés en enveloppe côté auth)");
  r = await W(n, "/api/push/notes/enable", envN);
  ok(r.status === 400, "activation rejouée : refusée");
  const other = await newClient();
  await W(other, "/api/push/subscribe", (await fakeDevice("dev-o-" + uniq)).sub);
  r = await W(other, "/api/push/notes/enable", await sealForServer(pk, "notify", other.pub, { sealed }));
  ok(r.status === 401, "blob scellé volé, activé depuis une autre session : refusé");
  ok((await G(n, "/api/push/status")).json.notesNotify === true, "état : activé");

  n0 = push.received.length;
  await cron();
  await new Promise((res) => setTimeout(res, 1500));
  ok(push.received.slice(n0).every((x) => !x.path.includes("dev-n-")), "pas de nouvelle note : pas de notification");
  fake.state.extraNote = true;
  n0 = push.received.length;
  await cron();
  got = (await waitPush(n0)).filter((x) => x.path.includes("dev-n-"));
  const nm = got.length ? await decrypt(devN, got[0].body).catch(() => null) : null;
  ok(nm && nm.title === "Nouvelle note" && nm.body === "En R3.01", "nouvelle note : notifiée avec le module seulement");
  ok(nm && !JSON.stringify(nm).includes("17"), "la valeur de la note n'est jamais dans la notification");
  n0 = push.received.length;
  await cron();
  await new Promise((res) => setTimeout(res, 1500));
  ok(push.received.slice(n0).every((x) => !x.path.includes("dev-n-")), "même note : pas notifiée deux fois");
  fake.state.extraNote = false;

  r = await W(n, "/api/push/notes/disable", {});
  ok(r.status === 200 && r.json.erased === true, "« effacer mes identifiants du serveur » : effacés");
  r = await W(n, "/api/push/notes/disable", {});
  ok(r.json.erased === false, "plus rien à effacer ensuite");
  ok((await G(n, "/api/push/status")).json.notesNotify === false, "état : désactivé");

  // -------------------------------------------------------------------------
  section("Suppression de compte");
  // Un autre appareil relié au même compte, avec l'option « site fermé » active.
  ok((await W(n, "/api/online/link", { code: codeA })).status === 200, "2e appareil relié au compte (pour la suppression)");
  r = await W(n, "/api/push/notes/enable", await sealForServer(pk, "notify", n.pub, { sealed }));
  ok(r.status === 200, "option réactivée sur ce 2e appareil");
  r = await W(a, "/api/online/delete", {});
  ok(r.status === 400, "sans confirmation : refusée");
  r = await W(a, "/api/online/delete", { confirm: "SUPPRIMER" });
  ok(r.status === 200 && r.json.deleted, "compte supprimé");
  ok((await G(a, "/api/online/me")).status === 401 && (await G(a2, "/api/online/me")).status === 401, "plus aucun appareil relié");
  ok((await G(a, "/api/push/status")).json.subscribed === false, "abonnement push de l'appareil effacé");
  ok((await W(n, "/api/push/notes/disable", {})).json.erased === false, "identifiants « site fermé » des autres appareils du compte effacés aussi");
  const relink = await newClient();
  ok((await W(relink, "/api/online/link", { code: codeA })).status === 401, "l'ancien code ne marche plus");
  r = await G(b, "/api/online/friends");
  ok(r.json.incoming.length === 0 && r.json.outgoing.length === 0, "demandes d'ami liées : effacées");
}
