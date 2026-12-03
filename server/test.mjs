// Tests du serveur : lancer `npm run dev` dans un autre terminal, puis `node test.mjs`.
const BASE = process.env.BASE || "http://127.0.0.1:8787";
let fails = 0;
const ok = (c, m) => {
  if (c) console.log("  ok  " + m);
  else {
    fails++;
    console.log("  ÉCHEC " + m);
  }
};

// Horloge simulée : un mardi à 10h (heure de Paris, UTC+1 en hiver).
let NOW = Date.parse("2026-12-08T09:00:00Z");
const H = 3600 * 1000;

async function call(token, method, path, body) {
  const r = await fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json", "x-test-now": String(NOW), ...(token ? { authorization: "Bearer " + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json();
  return { status: r.status, ...j };
}

const uniq = Math.random().toString(36).slice(2, 6);

console.log("Comptes");
const A = await call(null, "POST", "/register", { pseudo: "Alice" + uniq });
const B = await call(null, "POST", "/register", { pseudo: "Bob" + uniq });
const C = await call(null, "POST", "/register", { pseudo: "Chloe" + uniq, allowBets: false });
ok(A.token && A.me.balance === 30, "inscription, solde de départ 30");
ok((await call(null, "POST", "/register", { pseudo: "alice" + uniq })).status === 409, "pseudo déjà pris (insensible à la casse)");
ok((await call("0".repeat(64), "GET", "/me")).status === 401, "jeton inconnu refusé");
const a = A.token, b = B.token, c = C.token;

console.log("Connexion quotidienne");
let d = await call(a, "POST", "/daily");
ok(d.granted && d.balance === 40, "+10 le premier jour");
d = await call(a, "POST", "/daily");
ok(!d.granted && d.balance === 40, "pas deux fois le même jour");
NOW += 14 * H; // 00h00 heure de Paris le lendemain
d = await call(a, "POST", "/daily");
ok(d.granted && d.balance === 50, "+10 après minuit (heure de Paris)");
NOW -= 14 * H;

console.log("Groupes");
const g = await call(a, "POST", "/groups", { name: "BUT Info 2" });
ok(g.code && g.code.length === 6, "création de groupe avec code");
ok((await call(b, "POST", "/groups/join", { code: g.code.toLowerCase() })).id === g.id, "rejoindre avec le code");
await call(c, "POST", "/groups/join", { code: g.code });
const det = await call(a, "GET", `/groups/${g.id}`);
ok(det.members.length === 3, "3 membres");

console.log("Création de paris (2 par 12 h)");
const close = NOW + 3 * 86400000;
const meB = (await call(b, "GET", "/me")).id;
const meC = (await call(c, "GET", "/me")).id;
const meA = (await call(a, "GET", "/me")).id;
ok((await call(a, "POST", "/bets", { groupId: g.id, kind: "note", targetId: meC, evalId: "501", moduleCode: "R3.01", evalLabel: "DS1", tolerance: 1, closesAt: close })).status === 403,
  "pari refusé sur quelqu'un qui n'autorise pas");
const bet1 = await call(a, "POST", "/bets", { groupId: g.id, kind: "note", targetId: meB, evalId: "501", moduleCode: "R3.01", evalLabel: "DS1", tolerance: 1, closesAt: close });
ok(bet1.bet && bet1.create.remaining === 1, "pari sur la note de Bob, il reste 1 création");
const bet2 = await call(a, "POST", "/bets", { groupId: g.id, kind: "promo", stat: "moy", evalId: "502", moduleCode: "R3.02", evalLabel: "TP", tolerance: 0.5, closesAt: close });
ok(bet2.bet && bet2.create.remaining === 0, "pari promo, plus de création");
const third = await call(a, "POST", "/bets", { groupId: g.id, kind: "libre", question: "Le prof sera en retard ?", choices: ["Oui", "Non"], closesAt: close });
ok(third.status === 429 && third.create.nextRefillAt === NOW + 12 * H, "3e création refusée, recharge dans 12 h");
NOW += 12 * H + 1000;
const bet3 = await call(a, "POST", "/bets", { groupId: g.id, kind: "libre", question: "Le prof sera en retard ?", choices: ["Oui", "Non", "Absent"], closesAt: close });
ok(bet3.bet, "création possible après 12 h");

console.log("Mises et cotes");
ok((await call(b, "POST", `/bets/${bet1.bet.id}/wager`, { prediction: 12, stake: 5 })).status === 403, "Bob ne peut pas parier sur sa propre note");
ok((await call(a, "POST", `/bets/${bet3.bet.id}/wager`, { prediction: 0, stake: 5 })).status === 403, "le créateur ne parie pas sur sa question libre");
ok((await call(c, "POST", `/bets/${bet1.bet.id}/wager`, { prediction: 12, stake: 151 })).status === 400, "mise > 150 refusée");
ok((await call(c, "POST", `/bets/${bet1.bet.id}/wager`, { prediction: 12, stake: 31 })).status === 409, "mise > solde refusée");
const wC = await call(c, "POST", `/bets/${bet1.bet.id}/wager`, { prediction: 12, stake: 20 });
const wA = await call(a, "POST", `/bets/${bet1.bet.id}/wager`, { prediction: 18, stake: 10 });
ok(wC.bet.mine.odds < wA.bet.mine.odds, `cote plus faible près de la moyenne (12 : ×${wC.bet.mine.odds}) qu'à 18 (×${wA.bet.mine.odds})`);
ok(wC.bet.wagers === null, "prédictions cachées tant que c'est ouvert");
ok((await call(c, "POST", `/bets/${bet1.bet.id}/wager`, { prediction: 13, stake: 1 })).status === 409, "une seule mise par pari");
const w3 = await call(b, "POST", `/bets/${bet3.bet.id}/wager`, { prediction: 1, stake: 10 });
ok(Math.abs(w3.bet.mine.odds - 3.15) < 0.01, "pari libre à 3 choix : cote 1,05 × 3 = 3,15");

ok((await call(c, "POST", `/bets/${bet2.bet.id}/wager`, { prediction: 11, stake: 5 })).bet, "mise de Chloé sur la stat de promo");
NOW += 4 * H; // le résultat tombe 4 h plus tard
console.log("Résolution");
const pendB = await call(b, "GET", "/me/pending");
ok(pendB.reports.some((r) => r.betId === bet1.bet.id), "Bob doit envoyer sa note (pari sur lui)");
const pendC = await call(c, "GET", "/me/pending");
ok(!pendC.reports.some((r) => r.betId === bet1.bet.id) && pendC.reports.some((r) => r.betId === bet2.bet.id), "Chloé ne règle que le pari promo");
ok((await call(c, "POST", `/bets/${bet1.bet.id}/report`, { value: 12.5 })).status === 403, "un autre que Bob ne peut pas envoyer sa note");
const balC0 = (await call(c, "GET", "/me")).balance;
await call(b, "POST", `/bets/${bet1.bet.id}/report`, { value: 12.5 });
const res1 = await call(a, "GET", `/bets/${bet1.bet.id}`);
ok(res1.status === "resolved" && res1.result === "12.5", "pari réglé avec la note de Bob");
const balC1 = (await call(c, "GET", "/me")).balance;
ok(balC1 - balC0 === Math.floor(20 * wC.bet.mine.odds), `Chloé gagne 20 × ${wC.bet.mine.odds}`);
ok(res1.wagers.find((w) => w.prediction === "18").payout === 0, "Alice (18) perd sa mise");
ok((await call(b, "POST", `/bets/${bet1.bet.id}/report`, { value: 3 })).already, "pas de double règlement");
ok((await call(b, "POST", `/bets/${bet3.bet.id}/resolve`, { choice: 1 })).status === 403, "seul le créateur règle un pari libre");
await call(a, "POST", `/bets/${bet3.bet.id}/resolve`, { choice: 1 });
ok((await call(b, "GET", `/bets/${bet3.bet.id}`)).mine.payout === Math.floor(10 * 3.15), "pari libre gagné");
const evB = await call(b, "GET", "/me/events?since=0");
ok(evB.events.some((e) => e.type === "bet_won"), "événement « pari gagné »");

console.log("Anti-triche");
await call(c, "POST", `/bets/${bet2.bet.id}/report`, { value: 11.2 });
ok((await call(a, "GET", `/bets/${bet2.bet.id}`)).status === "open", "un seul rapport de stat de promo ne règle pas le pari");
ok((await call(a, "POST", `/bets/${bet2.bet.id}/wager`, { prediction: 11.2, stake: 5 })).status === 400, "plus de mise une fois un résultat envoyé");
await call(b, "POST", `/bets/${bet2.bet.id}/report`, { value: 15 });
ok((await call(a, "GET", `/bets/${bet2.bet.id}`)).status === "open", "deux rapports différents : toujours en attente");
await call(a, "POST", `/bets/${bet2.bet.id}/report`, { value: 11.2 });
const r2 = await call(c, "GET", `/bets/${bet2.bet.id}`);
ok(r2.status === "resolved" && r2.result === "11.2", "2 membres d'accord : pari promo réglé");
const bet4 = await call(b, "POST", "/bets", { groupId: g.id, kind: "note", targetId: meA, evalId: "601", moduleCode: "S3.01", evalLabel: "Rendu", tolerance: 2, closesAt: NOW + 86400000 });
const snipe = await call(c, "POST", `/bets/${bet4.bet.id}/wager`, { prediction: 8, stake: 10 });
const balSnipe = (await call(c, "GET", "/me")).balance;
NOW += 60 * 1000;
await call(a, "POST", `/bets/${bet4.bet.id}/report`, { value: 8 });
ok(snipe.bet && (await call(c, "GET", "/me")).balance === balSnipe + 10, "mise placée juste avant le résultat : remboursée, pas gagnée");

console.log("Annulation et paris sur une note déjà connue");
const bet5 = await call(c, "POST", "/bets", { groupId: g.id, kind: "libre", question: "Qui arrive en retard demain ?", choices: ["Alice", "Bob"], closesAt: NOW + 86400000 });
await call(a, "POST", `/bets/${bet5.bet.id}/wager`, { prediction: 0, stake: 7 });
const balA5 = (await call(a, "GET", "/me")).balance;
ok((await call(a, "POST", `/bets/${bet5.bet.id}/cancel`)).status === 403, "seul le créateur peut annuler");
await call(c, "POST", `/bets/${bet5.bet.id}/cancel`);
ok((await call(a, "GET", "/me")).balance === balA5 + 7 && (await call(a, "GET", `/bets/${bet5.bet.id}`)).status === "cancelled", "annulation : les joueurs sont remboursés");
NOW += 12 * H + 1000;
const bet6 = await call(b, "POST", "/bets", { groupId: g.id, kind: "promo", stat: "max", evalId: "777", moduleCode: "R3.05", evalLabel: "QCM", tolerance: 1, closesAt: NOW + 86400000 });
await call(b, "POST", `/bets/${bet6.bet.id}/wager`, { prediction: 18, stake: 4 });
const balB6 = (await call(b, "GET", "/me")).balance;
await call(b, "POST", `/bets/${bet6.bet.id}/cancel`);
ok((await call(b, "GET", "/me")).balance === balB6, "le créateur qui annule perd sa propre mise");
const bet7 = await call(a, "POST", "/bets", { groupId: g.id, kind: "note", targetId: meB, evalId: "888", moduleCode: "R3.06", evalLabel: "DS", tolerance: 2, closesAt: NOW + 86400000 });
await call(c, "POST", `/bets/${bet7.bet.id}/wager`, { prediction: 12, stake: 5 });
const balC7 = (await call(c, "GET", "/me")).balance;
NOW += 30 * 60000; // la note tombe 30 min après la création du pari : elle était sûrement déjà connue
await call(b, "POST", `/bets/${bet7.bet.id}/report`, { value: 12 });
const r7 = await call(c, "GET", `/bets/${bet7.bet.id}`);
ok(r7.status === "cancelled" && (await call(c, "GET", "/me")).balance === balC7 + 5, "pari créé sur une note déjà connue : annulé et remboursé");

console.log("Amis");
ok((await call(a, "POST", "/friends/request", { pseudo: "Bob" + uniq })).ok, "demande d'ami envoyée");
let fb = await call(b, "GET", "/friends");
ok(fb.incoming.length === 1 && fb.friends.length === 0, "Bob voit la demande");
ok((await call(c, "GET", `/friends/${meA}`)).status === 403, "profil d'un non-ami refusé");
await call(b, "POST", `/friends/${meA}/accept`);
fb = await call(b, "GET", "/friends");
ok(fb.friends.length === 1 && fb.board.length === 2 && fb.board[0].balance >= fb.board[1].balance, "amis + classement entre amis");
await call(a, "POST", "/me/profile", { themes: 12, themesTotal: 18, secrets: 1, equipped: "Cosmos", equippedEmoji: "🪐" });
const pa = await call(b, "GET", `/friends/${meA}`);
ok(pa.profile.themes === 12 && pa.profile.equipped === "Cosmos" && typeof pa.stats.net === "number" && pa.lastSeen, "profil d'un ami (collection, thème, gains aux paris, vu récemment)");
await call(b, "POST", `/friends/${meA}/remove`);
ok((await call(a, "GET", "/friends")).friends.length === 0, "ami retiré");

console.log("Roulette");
const r0 = await call(c, "POST", "/roulette/spin", { bets: [{ type: "red", amount: 151 }] });
ok(r0.status === 400, "total > 150 refusé");
let spins = 0;
let coherent = true;
for (let i = 0; i < 20; i++) {
  const before = (await call(c, "GET", "/me")).balance;
  if (before < 2) break;
  const r = await call(c, "POST", "/roulette/spin", { bets: [{ type: "red", amount: 1 }, { type: "number", value: 7, amount: 1 }] });
  spins++;
  const exp = (r.color === "red" ? 2 : 0) + (r.number === 7 ? 36 : 0);
  if (r.payout !== exp || r.balance !== before - 2 + exp) coherent = false;
}
ok(spins > 0 && coherent, `paiements cohérents sur ${spins} tours`);

console.log("Blackjack solo");
let s = await call(b, "POST", "/bj/solo/start", { bet: 5 });
ok(s.game && s.game.player.length === 2, "partie démarrée");
let guard = 0;
while (s.game.status === "playing" && guard++ < 10) s = await call(b, "POST", "/bj/solo/" + (s.game.playerValue < 17 ? "hit" : "stand"));
ok(s.game.status === "done" && s.game.dealer.length >= 2 && !s.game.dealer.includes("?"), `partie finie : ${s.game.outcome}, croupier ${s.game.dealerValue}`);
ok(s.game.outcome === "bust" || s.game.playerValue > 21 || s.game.dealerValue >= 17 || s.game.outcome === "blackjack", "le croupier s'arrête à 17 ou plus");

console.log("Blackjack en table");
const t = await call(a, "POST", "/bj/tables", { groupId: g.id });
await call(b, "POST", `/bj/tables/${t.id}/join`);
await call(a, "POST", `/bj/tables/${t.id}/bet`, { amount: 5 });
ok((await call(b, "POST", `/bj/tables/${t.id}/deal`)).status === 400, "Bob ne lance pas tant que tout le monde n'a pas misé");
await call(b, "POST", `/bj/tables/${t.id}/bet`, { amount: 5 });
let tv = await call(b, "POST", `/bj/tables/${t.id}/deal`);
ok(tv.phase === "playing" || tv.phase === "done", "main distribuée");
if (tv.phase === "playing") {
  const notTurn = tv.turnUserId === meA ? b : a;
  ok((await call(notTurn, "POST", `/bj/tables/${t.id}/stand`)).status === 400, "on ne joue pas hors de son tour");
  NOW += 21000; // délai dépassé : le joueur reste automatiquement
  tv = await call(a, "GET", `/bj/tables/${t.id}`);
  NOW += 21000;
  tv = await call(a, "GET", `/bj/tables/${t.id}`);
}
ok(tv.phase === "done" && tv.seats.every((x) => x.outcome), "fin de main après les délais, sièges réglés");
await call(a, "POST", `/bj/tables/${t.id}/next`);
const late = await call(c, "POST", `/bj/tables/${t.id}/join`);
ok(late.seats.length === 3, "Chloé rejoint entre deux mains");

console.log("Boutique et échanges");
ok((await call(c, "POST", "/shop/buy", { themeId: "cosmos" })).status === 409, "achat refusé si solde insuffisant");
ok((await call(c, "POST", "/shop/buy", { themeId: "inconnu" })).status === 404, "thème inconnu");
// Crédit de test : on donne des pièces via des échanges successifs n'est pas possible, on passe par plusieurs jours de connexion.
for (let i = 0; i < 40; i++) {
  NOW += 24 * H;
  await call(a, "POST", "/daily");
}
const balA = (await call(a, "GET", "/me")).balance;
const bought = await call(a, "POST", "/shop/buy", { themeId: "bureau98" });
ok(bought.shop.includes("bureau98") && bought.balance === balA - 150, "achat Bureau 98 (150)");
ok((await call(a, "POST", "/shop/buy", { themeId: "bureau98" })).status === 409, "pas deux fois le même thème");
const tr = await call(a, "POST", "/trades", { to: "Bob" + uniq, giveThemes: ["bureau98"], wantCoins: 5 });
const bobBal = (await call(b, "GET", "/me")).balance;
ok((await call(a, "POST", `/trades/${tr.id}/accept`)).status === 403, "l'auteur ne peut pas accepter son propre échange");
await call(b, "POST", `/trades/${tr.id}/accept`);
const meBob = await call(b, "GET", "/me");
ok(meBob.shop.includes("bureau98") && meBob.balance === bobBal - 5, "échange accepté : thème contre 5 pièces");
ok(!(await call(a, "GET", "/me")).shop.includes("bureau98"), "Alice n'a plus le thème");
ok((await call(b, "POST", `/trades/${tr.id}/accept`)).status === 404, "pas de double acceptation");
const tr2 = await call(c, "POST", "/trades", { to: "Bob" + uniq, giveCoins: 100000 });
ok((await call(b, "POST", `/trades/${tr2.id}/accept`)).status === 409, "échange refusé si l'autre n'a plus les pièces (tout annulé)");

console.log("Classement");
NOW = Date.parse("2026-07-15T21:00:00Z"); // 23h à Paris (heure d'été) : pas de classement
ok(!(await call(null, "POST", "/test/cron")).ran, "pas d'instantané à 23h heure de Paris");
NOW = Date.parse("2026-07-15T22:00:00Z"); // minuit à Paris en été
ok((await call(null, "POST", "/test/cron")).ran, "instantané à minuit heure de Paris (été)");
const lb = await call(a, "GET", "/leaderboard");
ok(lb.rows.length >= 3 && lb.rows[0].balance >= lb.rows[1].balance && lb.me, "classement trié, avec mon rang");
ok(Object.keys(lb.rows[0]).sort().join() === "balance,pseudo,rank", "le classement ne contient que pseudo et solde");

console.log("Quêtes");
NOW = Date.parse("2026-12-09T09:00:00Z");
const D = await call(null, "POST", "/register", { pseudo: "Dora" + uniq });
const dd = D.token;
let q = await call(dd, "GET", "/quests");
ok(q.daily.length === 3 && new Set(q.daily.map((x) => x.id)).size === 3 && q.weekly.goal === 5, "3 quêtes du jour différentes + 1 de la semaine");
ok((await call(dd, "GET", "/quests")).daily.map((x) => x.id).join() === q.daily.map((x) => x.id).join(), "même tirage toute la journée");
const doQuest = async (id) => {
  for (let i = 0; i < 3; i++) {
    if (id === "daily") await call(dd, "POST", "/daily");
    if (id.startsWith("roulette")) await call(dd, "POST", "/roulette/spin", { bets: [{ type: "red", amount: 1 }] });
    if (id.startsWith("bj")) {
      const g = await call(dd, "POST", "/bj/solo/start", { bet: 1 });
      if (g.game && g.game.status === "playing") await call(dd, "POST", "/bj/solo/stand");
    }
  }
};
const easy = q.daily.find((x) => ["daily", "roulette3", "bj1", "bj3"].includes(x.id));
if (easy) {
  ok((await call(dd, "POST", `/quests/${easy.id}/claim`)).status === 400, "quête pas finie : pas de récompense");
  await doQuest(easy.id);
  const before = (await call(dd, "GET", "/me")).balance;
  const cl = await call(dd, "POST", `/quests/${easy.id}/claim`);
  ok(cl.reward > 0 && cl.balance === before + cl.reward, "quête finie : récompense créditée");
  ok((await call(dd, "POST", `/quests/${easy.id}/claim`)).status === 409, "pas deux fois la même récompense");
} else ok(true, "(aucune quête facile tirée aujourd'hui)");
ok((await call(dd, "POST", "/quests/wager2/claim")).status >= 400, "quête non tirée ou non finie : refusée");
for (let i = 0; i < 5; i++) {
  await call(dd, "POST", "/daily");
  NOW += 24 * H;
}
NOW -= 24 * H;
q = await call(dd, "GET", "/quests");
ok(q.weekly.progress >= 1, "quête de la semaine : progression comptée");

console.log("Suppression de compte");
const E = await call(null, "POST", "/register", { pseudo: "Eve" + uniq });
const e = E.token;
const ge = await call(e, "POST", "/groups", { name: "Groupe Eve" });
await call(dd, "POST", "/groups/join", { code: ge.code });
const be = await call(e, "POST", "/bets", { groupId: ge.id, kind: "libre", question: "Qui gagne le match ?", choices: ["A", "B"], closesAt: NOW + 48 * H });
const balD = (await call(dd, "GET", "/me")).balance;
await call(dd, "POST", `/bets/${be.bet.id}/wager`, { prediction: 0, stake: 5 });
await call(e, "POST", "/friends/request", { pseudo: "Dora" + uniq });
ok((await call(e, "POST", "/me/delete", {})).status === 400, "suppression sans confirmation : refusée");
const del = await call(e, "POST", "/me/delete", { confirm: "SUPPRIMER" });
ok(del.deleted === true, "compte supprimé");
ok((await call(e, "GET", "/me")).status === 401, "l'ancien code ne marche plus");
ok((await call(dd, "GET", "/me")).balance === balD, "mise sur le pari du compte supprimé : remboursée");
ok((await call(dd, "GET", "/friends")).incoming.length === 0, "demande d'ami du compte supprimé : effacée");
ok((await call(null, "POST", "/register", { pseudo: "Eve" + uniq })).token, "le pseudo est de nouveau libre");

console.log("Anti-spam");
let limited = false;
for (let i = 0; i < 130; i++) {
  const r = await call(c, "GET", "/me/events?since=0");
  if (r.status === 429) {
    limited = true;
    break;
  }
}
ok(limited, "plus de 120 requêtes/minute bloquées");

console.log(fails ? `\n${fails} échec(s)` : "\nTout est bon ✅");
process.exit(fails ? 1 : 0);
