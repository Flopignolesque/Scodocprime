// Tests des notifications (web push) et de l'option « notifications site fermé ».
// Vérifie aussi que le mode en ligne est bien retiré du site (aucune route de jeu joignable).
import { sealForServer } from "../public/js/envelope.js";
import { decrypt, fakeDevice, verifyVapid } from "./fake-push.mjs";

let ipSeq = 100;
const freshIp = () => `198.51.100.${ipSeq++}`;

export default async function (ctx) {
  const { Client, ok, section, BASE, fake, push, CANARY } = ctx;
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
  section("Mode en ligne retiré du site");
  const a = await newClient();
  let r;
  for (const [m, p] of [["GET", "/api/online/me"], ["POST", "/api/online/link"], ["POST", "/api/online/register"], ["POST", "/api/online/daily"], ["POST", "/api/online/delete"], ["GET", "/api/online/quests"]]) {
    r = m === "GET" ? await G(a, p) : await W(a, p, { code: "0".repeat(64), pseudo: "Zoe" });
    ok(r.status === 404, `${m} ${p} : 404`);
  }
  ok(!("online" in (await G(a, "/api/session")).json), "la session ne parle plus du mode en ligne");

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

  section("Déconnexion");
  ok((await W(n, "/api/push/notes/enable", await sealForServer(pk, "notify", n.pub, { sealed }))).status === 200, "option réactivée");
  ok((await W(n, "/api/session/logout", {})).status === 200, "déconnexion");
  const n2 = await newClient();
  ok((await W(n2, "/api/push/notes/disable", {})).json.erased === false, "nouvelle session : rien à effacer");
}
