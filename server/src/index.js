// Serveur ScoDoc Prime (Cloudflare Worker + D1) : Scoins, paris, casino, boutique, échanges, classement.
// Aucun identifiant de la fac ne transite ici : un compte = un pseudo + un jeton aléatoire.

import {
  GUARD, HttpError, MAX_STAKE, SHOP, TOLERANCES, cardLabel, dealerPlay, handValue, isBlackjack, json,
  newShoe, nextParisMidnight, oddsFor, parisDay, parisHour, randInt, randomCode, randomToken,
  rouletteColor, rouletteMultiplier, settleHand, sha256, validRouletteBet,
} from "./lib.js";
import { WorkerEntrypoint } from "cloudflare:workers";
import { bump, bumpStmt, claimQuest, listQuests, purgeQuestsStmt } from "./quests.js";

const H12 = 12 * 3600 * 1000;
const DAILY = 10;
const TABLE_IDLE = 5 * 60 * 1000;
const TURN_MS = 20 * 1000;
// Anti « je connais déjà la note » : une mise placée moins de 3 h avant le résultat est remboursée.
const SNIPE_MS = 3 * 3600 * 1000;

// =====================================================================
// Contexte de requête
// =====================================================================

function clock(req, env) {
  // Horloge simulée uniquement en développement local (tests).
  if (env.ALLOW_TEST_CLOCK === "1") {
    const t = Number(req.headers.get("x-test-now"));
    if (t > 0) return t;
  }
  return Date.now();
}

async function body(req) {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

async function rateLimit(env, key, now, limit, windowMs) {
  const bucket = Math.floor(now / windowMs);
  const row = await env.DB.prepare(
    "INSERT INTO ratelimit(key, minute, count) VALUES(?, ?, 1) ON CONFLICT(key, minute) DO UPDATE SET count = count + 1 RETURNING count",
  ).bind(key, bucket).first();
  if (row && row.count > limit) throw new HttpError(429, "Trop de requêtes, réessaie dans une minute");
}

async function auth(req, env, now) {
  const h = req.headers.get("authorization") || "";
  const m = h.match(/^Bearer\s+([a-f0-9]{64})$/i);
  if (!m) throw new HttpError(401, "Non connecté");
  const hash = await sha256(m[1].toLowerCase());
  const user = await env.DB.prepare("SELECT * FROM users WHERE token_hash = ?").bind(hash).first();
  if (!user) throw new HttpError(401, "Compte inconnu");
  await rateLimit(env, "u:" + hash, now, 120, 60000);
  // « Vu récemment » pour les amis (écrit au plus toutes les 5 minutes).
  if (!user.last_seen || now - user.last_seen > 5 * 60000) {
    await env.DB.prepare("UPDATE users SET last_seen = ? WHERE id = ?").bind(now, user.id).run();
  }
  return user;
}

async function batch(env, stmts, msg = "Opération impossible (solde insuffisant ou déjà traitée)") {
  try {
    return await env.DB.batch(stmts);
  } catch (e) {
    throw new HttpError(409, msg);
  }
}

const ev = (env, userId, type, payload, now) =>
  env.DB.prepare("INSERT INTO events(user_id, type, payload, created) VALUES(?, ?, ?, ?)").bind(userId, type, JSON.stringify(payload), now);

async function isMember(env, groupId, userId) {
  return !!(await env.DB.prepare("SELECT 1 FROM members WHERE group_id = ? AND user_id = ?").bind(groupId, userId).first());
}

async function requireMember(env, groupId, userId) {
  if (!(await isMember(env, groupId, userId))) throw new HttpError(403, "Tu n'es pas dans ce groupe");
}

function cleanText(s, min, max, what) {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  if (t.length < min || t.length > max) throw new HttpError(400, `${what} : entre ${min} et ${max} caractères`);
  return t;
}

// =====================================================================
// Compte, connexion quotidienne
// =====================================================================

async function createTokens(env, userId, now) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS c, MIN(ts) AS first FROM create_log WHERE user_id = ? AND ts > ?")
    .bind(userId, now - H12).first();
  const remaining = Math.max(0, 2 - (r?.c || 0));
  return { remaining, max: 2, nextRefillAt: r?.c ? r.first + H12 : null };
}

async function me(env, user, now) {
  const shop = (await env.DB.prepare("SELECT theme_id FROM owned_shop WHERE user_id = ?").bind(user.id).all()).results.map((r) => r.theme_id);
  const groups = (await env.DB.prepare(
    "SELECT g.id, g.name, g.code FROM groups g JOIN members m ON m.group_id = g.id WHERE m.user_id = ? ORDER BY g.id",
  ).bind(user.id).all()).results;
  const today = parisDay(now);
  return {
    id: user.id,
    pseudo: user.pseudo,
    allowBets: !!user.allow_bets,
    balance: user.balance,
    dailyAvailable: user.last_daily !== today,
    nextDailyAt: nextParisMidnight(now),
    create: await createTokens(env, user.id, now),
    shop,
    groups,
    now,
  };
}

const PSEUDO_RE = /^[\p{L}\p{N}_.\- ]{3,20}$/u;

async function register(req, env, now) {
  const ip = req.headers.get("cf-connecting-ip") || "local";
  await rateLimit(env, "reg:" + ip, now, 10, 3600000);
  const b = await body(req);
  const pseudo = String(b.pseudo ?? "").trim();
  if (!PSEUDO_RE.test(pseudo)) throw new HttpError(400, "Pseudo : 3 à 20 caractères (lettres, chiffres, espace, _ . -)");
  const token = randomToken();
  const hash = await sha256(token);
  try {
    await env.DB.prepare("INSERT INTO users(pseudo, token_hash, allow_bets, created) VALUES(?, ?, ?, ?)")
      .bind(pseudo, hash, b.allowBets === false ? 0 : 1, now).run();
  } catch {
    throw new HttpError(409, "Ce pseudo est déjà pris");
  }
  const user = await env.DB.prepare("SELECT * FROM users WHERE token_hash = ?").bind(hash).first();
  return { token, me: await me(env, user, now) };
}

async function patchMe(req, env, user, now) {
  const b = await body(req);
  if (b.pseudo !== undefined) {
    const p = String(b.pseudo).trim();
    if (!PSEUDO_RE.test(p)) throw new HttpError(400, "Pseudo : 3 à 20 caractères");
    try {
      await env.DB.prepare("UPDATE users SET pseudo = ? WHERE id = ?").bind(p, user.id).run();
    } catch {
      throw new HttpError(409, "Ce pseudo est déjà pris");
    }
  }
  if (b.allowBets !== undefined) {
    await env.DB.prepare("UPDATE users SET allow_bets = ? WHERE id = ?").bind(b.allowBets ? 1 : 0, user.id).run();
  }
  const u = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
  return me(env, u, now);
}

async function daily(env, user, now) {
  const today = parisDay(now);
  const r = await env.DB.prepare(
    "UPDATE users SET balance = balance + ?, last_daily = ? WHERE id = ? AND (last_daily IS NULL OR last_daily <> ?)",
  ).bind(DAILY, today, user.id, today).run();
  const granted = r.meta.changes === 1;
  if (granted) await bump(env, user.id, "daily", now);
  const u = await env.DB.prepare("SELECT balance FROM users WHERE id = ?").bind(user.id).first();
  return { granted, amount: granted ? DAILY : 0, balance: u.balance, nextDailyAt: nextParisMidnight(now) };
}

// =====================================================================
// Groupes
// =====================================================================

async function createGroup(req, env, user, now) {
  const b = await body(req);
  const name = cleanText(b.name, 2, 40, "Nom du groupe");
  const count = await env.DB.prepare("SELECT COUNT(*) AS c FROM members WHERE user_id = ?").bind(user.id).first();
  if (count.c >= 10) throw new HttpError(400, "10 groupes maximum");
  for (let i = 0; i < 5; i++) {
    const code = randomCode();
    try {
      const r = await env.DB.prepare("INSERT INTO groups(name, code, created_by, created) VALUES(?, ?, ?, ?) RETURNING id")
        .bind(name, code, user.id, now).first();
      await env.DB.prepare("INSERT INTO members(group_id, user_id, joined) VALUES(?, ?, ?)").bind(r.id, user.id, now).run();
      return { id: r.id, name, code };
    } catch {
      /* code déjà pris : on réessaie */
    }
  }
  throw new HttpError(500, "Impossible de créer le groupe");
}

async function joinGroup(req, env, user, now) {
  const b = await body(req);
  const code = String(b.code ?? "").trim().toUpperCase();
  const g = await env.DB.prepare("SELECT * FROM groups WHERE code = ?").bind(code).first();
  if (!g) throw new HttpError(404, "Code de groupe inconnu");
  await env.DB.prepare("INSERT OR IGNORE INTO members(group_id, user_id, joined) VALUES(?, ?, ?)").bind(g.id, user.id, now).run();
  return { id: g.id, name: g.name, code: g.code };
}

async function leaveGroup(env, user, groupId) {
  await env.DB.prepare("DELETE FROM members WHERE group_id = ? AND user_id = ?").bind(groupId, user.id).run();
  return { ok: true };
}

async function betView(env, bet, userId) {
  const wagers = (await env.DB.prepare(
    "SELECT w.user_id, u.pseudo, w.prediction, w.stake, w.odds, w.payout FROM wagers w JOIN users u ON u.id = w.user_id WHERE w.bet_id = ? ORDER BY w.created",
  ).bind(bet.id).all()).results;
  const revealed = bet.status !== "open";
  const mine = wagers.find((w) => w.user_id === userId) || null;
  const creator = await env.DB.prepare("SELECT pseudo FROM users WHERE id = ?").bind(bet.creator_id).first();
  const target = bet.target_id ? await env.DB.prepare("SELECT pseudo FROM users WHERE id = ?").bind(bet.target_id).first() : null;
  return {
    id: bet.id,
    groupId: bet.group_id,
    kind: bet.kind,
    question: bet.question,
    evalId: bet.eval_id,
    moduleCode: bet.module_code,
    stat: bet.stat,
    targetId: bet.target_id,
    targetPseudo: target?.pseudo ?? null,
    tolerance: bet.tolerance,
    choices: bet.choices ? JSON.parse(bet.choices) : null,
    status: bet.status,
    result: bet.result,
    closesAt: bet.closes_at,
    created: bet.created,
    creatorId: bet.creator_id,
    creatorPseudo: creator?.pseudo ?? "?",
    wagerCount: wagers.length,
    reported: !!(await env.DB.prepare("SELECT 1 FROM reports WHERE bet_id = ? LIMIT 1").bind(bet.id).first()),
    totalStake: wagers.reduce((s, w) => s + w.stake, 0),
    mine: mine && { prediction: mine.prediction, stake: mine.stake, odds: mine.odds, payout: mine.payout },
    // Prédictions des autres cachées tant que le pari n'est pas réglé.
    wagers: revealed ? wagers.map((w) => ({ pseudo: w.pseudo, prediction: w.prediction, stake: w.stake, odds: w.odds, payout: w.payout })) : null,
  };
}

async function groupDetail(env, user, groupId, now) {
  await requireMember(env, groupId, user.id);
  const g = await env.DB.prepare("SELECT id, name, code FROM groups WHERE id = ?").bind(groupId).first();
  const members = (await env.DB.prepare(
    "SELECT u.id, u.pseudo, u.allow_bets FROM members m JOIN users u ON u.id = m.user_id WHERE m.group_id = ? ORDER BY u.pseudo",
  ).bind(groupId).all()).results.map((m) => ({ id: m.id, pseudo: m.pseudo, allowBets: !!m.allow_bets }));
  const betsRows = (await env.DB.prepare(
    "SELECT * FROM bets WHERE group_id = ? AND (status = 'open' OR created > ?) ORDER BY status = 'open' DESC, id DESC LIMIT 60",
  ).bind(groupId, now - 30 * 86400000).all()).results;
  const bets = [];
  for (const b of betsRows) bets.push(await betView(env, b, user.id));
  return { ...g, members, bets, tables: await listTables(env, groupId, now) };
}

// =====================================================================
// Paris
// =====================================================================

const STAT_LABEL = { moy: "Moyenne", min: "Note la plus basse", max: "Meilleure note" };

function parseNote(v) {
  const n = Number(String(v).replace(",", "."));
  if (!Number.isFinite(n) || n < 0 || n > 20) throw new HttpError(400, "Note entre 0 et 20");
  return Math.round(n * 100) / 100;
}

async function createBet(req, env, user, now) {
  const b = await body(req);
  const groupId = Number(b.groupId);
  await requireMember(env, groupId, user.id);
  const tokens = await createTokens(env, user.id, now);
  if (tokens.remaining <= 0) throw new HttpError(429, "Plus de création disponible pour l'instant", { create: tokens });
  const open = await env.DB.prepare("SELECT COUNT(*) AS c FROM bets WHERE group_id = ? AND status = 'open'").bind(groupId).first();
  if (open.c >= 20) throw new HttpError(400, "20 paris ouverts maximum dans un groupe");

  const closesAt = Number(b.closesAt);
  if (!(closesAt >= now + 10 * 60000 && closesAt <= now + 60 * 86400000)) throw new HttpError(400, "Date limite : entre 10 minutes et 60 jours");

  const kind = b.kind;
  let question;
  let evalId = null;
  let moduleCode = null;
  let stat = null;
  let targetId = null;
  let tolerance = null;
  let choices = null;

  if (kind === "note" || kind === "promo") {
    evalId = cleanText(b.evalId, 1, 40, "Évaluation");
    moduleCode = cleanText(b.moduleCode, 1, 20, "Module");
    const evalLabel = cleanText(b.evalLabel, 1, 80, "Nom de l'évaluation");
    tolerance = Number(b.tolerance);
    if (!TOLERANCES.includes(tolerance)) throw new HttpError(400, "Tolérance : ±0,5, ±1 ou ±2");
    if (kind === "note") {
      targetId = Number(b.targetId);
      await requireMember(env, groupId, targetId).catch(() => {
        throw new HttpError(400, "Ce joueur n'est pas dans le groupe");
      });
      const t = await env.DB.prepare("SELECT pseudo, allow_bets FROM users WHERE id = ?").bind(targetId).first();
      if (!t || !t.allow_bets) throw new HttpError(403, "Ce joueur n'autorise pas les paris sur ses notes");
      question = `Combien aura ${t.pseudo} en ${moduleCode} – ${evalLabel} ?`;
    } else {
      stat = ["moy", "min", "max"].includes(b.stat) ? b.stat : "moy";
      question = `${STAT_LABEL[stat]} de la promo en ${moduleCode} – ${evalLabel} ?`;
    }
  } else if (kind === "libre") {
    question = cleanText(b.question, 5, 140, "Question");
    if (!Array.isArray(b.choices) || b.choices.length < 2 || b.choices.length > 6) throw new HttpError(400, "Entre 2 et 6 choix");
    choices = JSON.stringify(b.choices.map((c) => cleanText(c, 1, 40, "Choix")));
  } else {
    throw new HttpError(400, "Type de pari inconnu");
  }

  const res = await batch(env, [
    env.DB.prepare(
      "INSERT INTO bets(group_id, creator_id, kind, question, eval_id, module_code, stat, target_id, tolerance, choices, closes_at, created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id",
    ).bind(groupId, user.id, kind, question, evalId, moduleCode, stat, targetId, tolerance, choices, closesAt, now),
    env.DB.prepare("INSERT INTO create_log(user_id, ts) VALUES(?, ?)").bind(user.id, now),
    bumpStmt(env, user.id, "create_bet", now),
  ]);
  const id = res[0].results[0].id;
  // Prévenir les membres du groupe.
  const others = (await env.DB.prepare("SELECT user_id FROM members WHERE group_id = ? AND user_id <> ?").bind(groupId, user.id).all()).results;
  if (others.length) {
    await env.DB.batch(others.map((o) => ev(env, o.user_id, "bet_new", { betId: id, groupId, question, by: user.pseudo }, now)));
  }
  const bet = await env.DB.prepare("SELECT * FROM bets WHERE id = ?").bind(id).first();
  return { bet: await betView(env, bet, user.id), create: await createTokens(env, user.id, now) };
}

async function getBet(env, user, id) {
  const bet = await env.DB.prepare("SELECT * FROM bets WHERE id = ?").bind(id).first();
  if (!bet) throw new HttpError(404, "Pari introuvable");
  await requireMember(env, bet.group_id, user.id);
  return bet;
}

async function wager(req, env, user, betId, now) {
  const bet = await getBet(env, user, betId);
  if (bet.status !== "open" || now >= bet.closes_at) throw new HttpError(400, "Ce pari est fermé");
  if (bet.kind === "note" && bet.target_id === user.id) throw new HttpError(403, "Tu ne peux pas parier sur ta propre note");
  if (bet.kind === "libre" && bet.creator_id === user.id) throw new HttpError(403, "Tu ne peux pas parier sur ta propre question");
  const reported = await env.DB.prepare("SELECT 1 FROM reports WHERE bet_id = ? LIMIT 1").bind(bet.id).first();
  if (reported) throw new HttpError(400, "Le résultat est déjà connu : les mises sont fermées");
  const b = await body(req);
  const stake = Number(b.stake);
  if (!Number.isInteger(stake) || stake < 1 || stake > MAX_STAKE) throw new HttpError(400, `Mise entre 1 et ${MAX_STAKE}`);
  let prediction;
  if (bet.kind === "libre") {
    const n = JSON.parse(bet.choices).length;
    prediction = Number(b.prediction);
    if (!Number.isInteger(prediction) || prediction < 0 || prediction >= n) throw new HttpError(400, "Choix invalide");
  } else {
    prediction = parseNote(b.prediction);
  }
  const odds = oddsFor(bet, prediction);
  await batch(env, [
    env.DB.prepare("INSERT INTO wagers(bet_id, user_id, prediction, stake, odds, created) VALUES(?,?,?,?,?,?)")
      .bind(bet.id, user.id, String(prediction), stake, odds, now),
    env.DB.prepare("UPDATE users SET balance = balance - ? WHERE id = ?").bind(stake, user.id),
    bumpStmt(env, user.id, "wager", now),
  ], "Solde insuffisant, ou tu as déjà parié ici");
  const u = await env.DB.prepare("SELECT balance FROM users WHERE id = ?").bind(user.id).first();
  return { bet: await betView(env, bet, user.id), balance: u.balance };
}

/**
 * Règle un pari : paie les gagnants (mise × cote), les mises perdues sont détruites, le créateur ne touche rien.
 * Les mises placées moins de 3 h avant le résultat (`knownAt`) sont remboursées : on ne parie pas sur une note déjà publiée.
 */
async function settle(env, bet, result, now, knownAt = now) {
  const wagers = (await env.DB.prepare("SELECT * FROM wagers WHERE bet_id = ?").bind(bet.id).all()).results;
  if (bet.kind !== "libre" && knownAt - bet.created < SNIPE_MS) {
    // Pari créé alors que la note était (sans doute) déjà connue : annulé, tout le monde remboursé.
    await batch(env, [
      env.DB.prepare("UPDATE bets SET status = 'cancelled', result = ? WHERE id = ? AND status = 'open'").bind(String(result), bet.id),
      env.DB.prepare(GUARD),
      ...wagers.flatMap((w) => [
        env.DB.prepare("UPDATE wagers SET payout = ? WHERE bet_id = ? AND user_id = ?").bind(w.stake, bet.id, w.user_id),
        env.DB.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(w.stake, w.user_id),
        ev(env, w.user_id, "bet_refund", { betId: bet.id, question: bet.question, stake: w.stake }, now),
      ]),
    ], "Pari déjà réglé");
    return;
  }
  const stmts = [
    env.DB.prepare("UPDATE bets SET status = 'resolved', result = ? WHERE id = ? AND status = 'open'").bind(String(result), bet.id),
    env.DB.prepare(GUARD),
  ];
  for (const w of wagers) {
    if (bet.kind !== "libre" && w.created > knownAt - SNIPE_MS) {
      stmts.push(env.DB.prepare("UPDATE wagers SET payout = ? WHERE bet_id = ? AND user_id = ?").bind(w.stake, bet.id, w.user_id));
      stmts.push(env.DB.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(w.stake, w.user_id));
      stmts.push(ev(env, w.user_id, "bet_refund", { betId: bet.id, question: bet.question, stake: w.stake }, now));
      continue;
    }
    const win = bet.kind === "libre"
      ? Number(w.prediction) === Number(result)
      : Math.abs(Number(w.prediction) - Number(result)) <= Number(bet.tolerance) + 1e-9;
    const payout = win ? Math.floor(w.stake * w.odds) : 0;
    stmts.push(env.DB.prepare("UPDATE wagers SET payout = ? WHERE bet_id = ? AND user_id = ?").bind(payout, bet.id, w.user_id));
    if (payout > 0) stmts.push(env.DB.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(payout, w.user_id));
    stmts.push(ev(env, w.user_id, win ? "bet_won" : "bet_lost", { betId: bet.id, question: bet.question, result: String(result), stake: w.stake, payout }, now));
  }
  await batch(env, stmts, "Pari déjà réglé");
}

async function report(req, env, user, betId, now) {
  const bet = await getBet(env, user, betId);
  if (bet.status !== "open") return { ok: true, already: true };
  if (bet.kind === "libre") throw new HttpError(400, "Pari libre : c'est le créateur qui choisit la réponse");
  if (bet.kind === "note" && bet.target_id !== user.id) throw new HttpError(403, "Seul le joueur concerné peut envoyer sa note");
  const b = await body(req);
  const value = parseNote(b.value);
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO reports(bet_id, user_id, value, created) VALUES(?,?,?,?)").bind(bet.id, user.id, String(value), now).run();
  if (ins.meta.changes) await bump(env, user.id, "report", now);
  const reports = (await env.DB.prepare("SELECT user_id, value, created FROM reports WHERE bet_id = ?").bind(bet.id).all()).results;
  const knownAt = Math.min(...reports.map((r) => r.created));
  if (bet.kind === "note") {
    // Seule la personne concernée peut envoyer sa note.
    await settle(env, bet, value, now, knownAt);
    return { ok: true };
  }
  // Stat de promo : il faut 2 membres différents qui envoient la même valeur (anti-triche).
  const agree = reports.filter((r) => r.value === String(value));
  if (agree.length >= 2) {
    await settle(env, bet, value, now, knownAt);
    return { ok: true };
  }
  return { ok: true, waiting: true };
}

/** Stat de promo avec un seul rapport depuis 24 h : réglée si personne ne contredit, remboursée sinon. */
async function settleLonelyReports(env, now) {
  const rows = (await env.DB.prepare(
    "SELECT b.*, MIN(r.created) AS first, COUNT(DISTINCT r.value) AS vals, MIN(r.value) AS v FROM bets b JOIN reports r ON r.bet_id = b.id WHERE b.status = 'open' AND b.kind = 'promo' GROUP BY b.id HAVING MIN(r.created) < ?",
  ).bind(now - 86400000).all()).results;
  for (const b of rows) {
    if (b.vals === 1) {
      await settle(env, b, b.v, now, b.first).catch(() => {});
    } else {
      const ws = (await env.DB.prepare("SELECT user_id, stake FROM wagers WHERE bet_id = ?").bind(b.id).all()).results;
      await env.DB.batch([
        env.DB.prepare("UPDATE bets SET status = 'cancelled' WHERE id = ? AND status = 'open'").bind(b.id),
        env.DB.prepare(GUARD),
        ...ws.map((w) => env.DB.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(w.stake, w.user_id)),
        ...ws.map((w) => ev(env, w.user_id, "bet_refund", { betId: b.id, question: b.question, stake: w.stake }, now)),
      ]).catch(() => {});
    }
  }
}

async function resolveLibre(req, env, user, betId, now) {
  const bet = await getBet(env, user, betId);
  if (bet.kind !== "libre") throw new HttpError(400, "Seuls les paris libres se règlent à la main");
  if (bet.creator_id !== user.id) throw new HttpError(403, "Seul le créateur peut donner la réponse");
  if (bet.status !== "open") throw new HttpError(400, "Pari déjà réglé");
  const b = await body(req);
  const n = JSON.parse(bet.choices).length;
  const choice = Number(b.choice);
  if (!Number.isInteger(choice) || choice < 0 || choice >= n) throw new HttpError(400, "Choix invalide");
  await settle(env, bet, choice, now);
  return { ok: true };
}

/** Annulation par le créateur (avant tout résultat) : tout le monde est remboursé, sauf sa propre mise. */
async function cancelBet(env, user, betId, now) {
  const bet = await getBet(env, user, betId);
  if (bet.creator_id !== user.id) throw new HttpError(403, "Seul le créateur peut annuler");
  if (bet.status !== "open") throw new HttpError(400, "Ce pari est déjà terminé");
  const reported = await env.DB.prepare("SELECT 1 FROM reports WHERE bet_id = ? LIMIT 1").bind(bet.id).first();
  if (reported) throw new HttpError(400, "Le résultat est déjà arrivé : trop tard pour annuler");
  const ws = (await env.DB.prepare("SELECT user_id, stake FROM wagers WHERE bet_id = ?").bind(bet.id).all()).results;
  const stmts = [
    env.DB.prepare("UPDATE bets SET status = 'cancelled' WHERE id = ? AND status = 'open'").bind(bet.id),
    env.DB.prepare(GUARD),
  ];
  for (const w of ws) {
    const own = w.user_id === user.id;
    stmts.push(env.DB.prepare("UPDATE wagers SET payout = ? WHERE bet_id = ? AND user_id = ?").bind(own ? 0 : w.stake, bet.id, w.user_id));
    if (!own) {
      stmts.push(env.DB.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(w.stake, w.user_id));
      stmts.push(ev(env, w.user_id, "bet_cancelled", { betId: bet.id, question: bet.question, stake: w.stake, by: user.pseudo }, now));
    }
  }
  await batch(env, stmts, "Pari déjà terminé");
  return { ok: true };
}

/** Paris que cet appareil peut régler automatiquement (sa propre note, ou une stat de promo). */
async function pending(env, user) {
  const rows = (await env.DB.prepare(
    `SELECT b.id, b.kind, b.eval_id, b.module_code, b.stat FROM bets b
     JOIN members m ON m.group_id = b.group_id AND m.user_id = ?
     WHERE b.status = 'open' AND ((b.kind = 'note' AND b.target_id = ?) OR b.kind = 'promo')
       AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.bet_id = b.id AND r.user_id = ?)`,
  ).bind(user.id, user.id, user.id).all()).results;
  return { reports: rows.map((r) => ({ betId: r.id, kind: r.kind, evalId: r.eval_id, moduleCode: r.module_code, stat: r.stat })) };
}

async function events(env, user, since) {
  const rows = (await env.DB.prepare("SELECT id, type, payload, created FROM events WHERE user_id = ? AND id > ? ORDER BY id LIMIT 50")
    .bind(user.id, since).all()).results;
  return { events: rows.map((r) => ({ id: r.id, type: r.type, payload: JSON.parse(r.payload), created: r.created })) };
}

// =====================================================================
// Roulette européenne
// =====================================================================

async function roulette(req, env, user, now) {
  const b = await body(req);
  const bets = Array.isArray(b.bets) ? b.bets : [];
  if (!bets.length || bets.length > 20) throw new HttpError(400, "Entre 1 et 20 mises");
  let total = 0;
  for (const x of bets) {
    if (!validRouletteBet(x)) throw new HttpError(400, "Mise invalide");
    const a = Number(x.amount);
    if (!Number.isInteger(a) || a < 1) throw new HttpError(400, "Montant invalide");
    total += a;
  }
  if (total > MAX_STAKE) throw new HttpError(400, `Total des mises : ${MAX_STAKE} maximum`);
  const n = randInt(37);
  const payout = bets.reduce((s, x) => s + Number(x.amount) * rouletteMultiplier(x, n), 0);
  await batch(env, [
    env.DB.prepare("UPDATE users SET balance = balance - ? WHERE id = ?").bind(total, user.id),
    env.DB.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(payout, user.id),
    bumpStmt(env, user.id, "roulette", now),
  ], "Solde insuffisant");
  const u = await env.DB.prepare("SELECT balance FROM users WHERE id = ?").bind(user.id).first();
  return { number: n, color: rouletteColor(n), stake: total, payout, balance: u.balance };
}

// =====================================================================
// Blackjack solo
// =====================================================================

function soloView(g) {
  const s = JSON.parse(g.state);
  const done = g.status === "done";
  return {
    id: g.id,
    status: g.status,
    bet: s.bet,
    doubled: s.doubled,
    player: s.player.map(cardLabel),
    playerValue: handValue(s.player),
    dealer: done ? s.dealer.map(cardLabel) : [cardLabel(s.dealer[0]), "?"],
    dealerValue: done ? handValue(s.dealer) : null,
    canDouble: !done && s.player.length === 2 && !s.doubled,
    outcome: s.outcome ?? null,
    payout: s.payout ?? null,
  };
}

async function soloActive(env, user) {
  return env.DB.prepare("SELECT * FROM bj_games WHERE user_id = ? AND status = 'playing' ORDER BY id DESC LIMIT 1").bind(user.id).first();
}

function finishSolo(s) {
  if (handValue(s.player) <= 21) dealerPlay(s.dealer, s.shoe);
  const r = settleHand(s.player, s.dealer, s.bet * (s.doubled ? 2 : 1));
  s.outcome = r.outcome;
  s.payout = r.payout;
  return r.payout;
}

async function soloSave(env, user, g, s, done, extra = []) {
  const stmts = [
    env.DB.prepare("UPDATE bj_games SET state = ?, status = ? WHERE id = ? AND status = 'playing'").bind(JSON.stringify(s), done ? "done" : "playing", g.id),
    env.DB.prepare(GUARD),
    ...extra,
  ];
  if (done && s.payout > 0) stmts.push(env.DB.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(s.payout, user.id));
  await batch(env, stmts);
  const row = await env.DB.prepare("SELECT * FROM bj_games WHERE id = ?").bind(g.id).first();
  const u = await env.DB.prepare("SELECT balance FROM users WHERE id = ?").bind(user.id).first();
  return { game: soloView(row), balance: u.balance };
}

async function soloStart(req, env, user, now) {
  const active = await soloActive(env, user);
  if (active) return { game: soloView(active), balance: user.balance };
  const b = await body(req);
  const bet = Number(b.bet);
  if (!Number.isInteger(bet) || bet < 1 || bet > MAX_STAKE) throw new HttpError(400, `Mise entre 1 et ${MAX_STAKE}`);
  const shoe = newShoe();
  const s = { shoe, player: [shoe.pop()], dealer: [shoe.pop()], bet, doubled: false };
  s.player.push(shoe.pop());
  s.dealer.push(shoe.pop());
  let status = "playing";
  if (isBlackjack(s.player) || isBlackjack(s.dealer)) {
    const r = settleHand(s.player, s.dealer, bet);
    s.outcome = r.outcome;
    s.payout = r.payout;
    status = "done";
  }
  const stmts = [
    env.DB.prepare("UPDATE users SET balance = balance - ? WHERE id = ?").bind(bet, user.id),
    env.DB.prepare("INSERT INTO bj_games(user_id, state, status, created) VALUES(?,?,?,?) RETURNING id").bind(user.id, JSON.stringify(s), status, now),
    bumpStmt(env, user.id, "bj", now),
  ];
  if (status === "done" && s.payout > 0) stmts.push(env.DB.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(s.payout, user.id));
  const res = await batch(env, stmts, "Solde insuffisant");
  const row = await env.DB.prepare("SELECT * FROM bj_games WHERE id = ?").bind(res[1].results[0].id).first();
  const u = await env.DB.prepare("SELECT balance FROM users WHERE id = ?").bind(user.id).first();
  return { game: soloView(row), balance: u.balance };
}

async function soloAction(env, user, action) {
  const g = await soloActive(env, user);
  if (!g) throw new HttpError(400, "Aucune partie en cours");
  const s = JSON.parse(g.state);
  if (action === "hit") {
    s.player.push(s.shoe.pop());
    const v = handValue(s.player);
    if (v >= 21) {
      finishSolo(s);
      return soloSave(env, user, g, s, true);
    }
    return soloSave(env, user, g, s, false);
  }
  if (action === "stand") {
    finishSolo(s);
    return soloSave(env, user, g, s, true);
  }
  if (action === "double") {
    if (s.player.length !== 2 || s.doubled) throw new HttpError(400, "On ne peut doubler que sur les 2 premières cartes");
    s.doubled = true;
    s.player.push(s.shoe.pop());
    finishSolo(s);
    return soloSave(env, user, g, s, true, [env.DB.prepare("UPDATE users SET balance = balance - ? WHERE id = ?").bind(s.bet, user.id)]);
  }
  throw new HttpError(400, "Action inconnue");
}

// =====================================================================
// Blackjack : tables de groupe (jusqu'à 4 joueurs, on rejoint entre deux mains)
// =====================================================================

function tableView(t, userId, now) {
  const s = JSON.parse(t.state);
  const reveal = s.phase !== "playing";
  return {
    id: t.id,
    groupId: t.group_id,
    hostId: t.host_id,
    status: t.status,
    phase: s.phase,
    turnUserId: s.phase === "playing" && s.turn >= 0 ? s.seats[s.turn]?.userId ?? null : null,
    turnDeadline: s.phase === "playing" ? s.deadline : null,
    dealer: s.dealer.length ? (reveal ? s.dealer.map(cardLabel) : [cardLabel(s.dealer[0]), "?"]) : [],
    dealerValue: reveal && s.dealer.length ? handValue(s.dealer) : null,
    seats: s.seats.map((x) => ({
      userId: x.userId,
      pseudo: x.pseudo,
      bet: x.bet,
      doubled: !!x.doubled,
      cards: x.hand.map(cardLabel),
      value: x.hand.length ? handValue(x.hand) : null,
      status: x.status,
      outcome: x.outcome ?? null,
      payout: x.payout ?? null,
    })),
    me: userId,
    now,
  };
}

function nextTurn(s, from) {
  for (let i = from; i < s.seats.length; i++) if (s.seats[i].status === "playing") return i;
  return -1;
}

/** Fin de la main : le croupier joue, chaque siège est réglé. Renvoie la liste des crédits. */
function finishRound(s) {
  const credits = [];
  const anyAlive = s.seats.some((x) => x.bet > 0 && handValue(x.hand) <= 21);
  if (anyAlive) dealerPlay(s.dealer, s.shoe);
  for (const x of s.seats) {
    if (x.bet <= 0 || !x.hand.length) continue;
    const r = settleHand(x.hand, s.dealer, x.bet * (x.doubled ? 2 : 1));
    x.outcome = r.outcome;
    x.payout = r.payout;
    x.status = "done";
    if (r.payout > 0) credits.push([x.userId, r.payout]);
  }
  s.phase = "done";
  s.turn = -1;
  return credits;
}

/** Avance après le tour d'un joueur (ou un délai dépassé). */
function advance(s, now) {
  const i = nextTurn(s, 0);
  if (i === -1) return finishRound(s);
  s.turn = i;
  s.deadline = now + TURN_MS;
  return [];
}

async function saveTable(env, t, s, now, extra = [], credits = []) {
  const stmts = [
    env.DB.prepare("UPDATE bj_tables SET state = ?, version = version + 1, updated = ? WHERE id = ? AND version = ?").bind(JSON.stringify(s), now, t.id, t.version),
    env.DB.prepare(GUARD),
    ...extra,
  ];
  for (const [uid, amt] of credits) stmts.push(env.DB.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(amt, uid));
  await batch(env, stmts, "La table a changé entre-temps, réessaie");
}

async function loadTable(env, id) {
  const t = await env.DB.prepare("SELECT * FROM bj_tables WHERE id = ?").bind(id).first();
  if (!t) throw new HttpError(404, "Table introuvable");
  return t;
}

/** Applique les délais (tour dépassé = rester, table inactive = fermée et mises remboursées). */
async function tick(env, t, now) {
  if (t.status !== "open") return t;
  const s = JSON.parse(t.state);
  if (now - t.updated > TABLE_IDLE && s.phase !== "playing") {
    const refunds = s.phase === "betting" ? s.seats.filter((x) => x.bet > 0).map((x) => [x.userId, x.bet]) : [];
    const stmts = [env.DB.prepare("UPDATE bj_tables SET status = 'closed' WHERE id = ? AND version = ?").bind(t.id, t.version), env.DB.prepare(GUARD)];
    for (const [u, a] of refunds) stmts.push(env.DB.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(a, u));
    await env.DB.batch(stmts).catch(() => {});
    return loadTable(env, t.id);
  }
  if (s.phase === "playing" && s.turn >= 0 && now > s.deadline) {
    s.seats[s.turn].status = "stand";
    const credits = advance(s, now);
    await saveTable(env, t, s, now, [], credits).catch(() => {});
    return loadTable(env, t.id);
  }
  return t;
}

async function listTables(env, groupId, now) {
  const rows = (await env.DB.prepare("SELECT * FROM bj_tables WHERE group_id = ? AND status = 'open' ORDER BY id DESC LIMIT 10").bind(groupId).all()).results;
  const out = [];
  for (const r of rows) {
    const t = await tick(env, r, now);
    if (t.status !== "open") continue;
    const s = JSON.parse(t.state);
    out.push({ id: t.id, hostId: t.host_id, phase: s.phase, players: s.seats.map((x) => x.pseudo) });
  }
  return out;
}

async function openTable(req, env, user, now) {
  const b = await body(req);
  const groupId = Number(b.groupId);
  await requireMember(env, groupId, user.id);
  const s = { seats: [{ userId: user.id, pseudo: user.pseudo, bet: 0, hand: [], status: "waiting" }], dealer: [], shoe: newShoe(), phase: "betting", turn: -1, deadline: 0 };
  const r = await env.DB.prepare("INSERT INTO bj_tables(group_id, host_id, state, updated) VALUES(?,?,?,?) RETURNING id").bind(groupId, user.id, JSON.stringify(s), now).first();
  const others = (await env.DB.prepare("SELECT user_id FROM members WHERE group_id = ? AND user_id <> ?").bind(groupId, user.id).all()).results;
  if (others.length) await env.DB.batch(others.map((o) => ev(env, o.user_id, "table_open", { tableId: r.id, groupId, by: user.pseudo }, now)));
  return tableView(await loadTable(env, r.id), user.id, now);
}

async function tableAction(req, env, user, id, action, now) {
  let t = await loadTable(env, id);
  await requireMember(env, t.group_id, user.id);
  t = await tick(env, t, now);
  if (action === "view") return tableView(t, user.id, now);
  if (t.status !== "open") throw new HttpError(400, "Table fermée");
  const s = JSON.parse(t.state);
  const seatIdx = s.seats.findIndex((x) => x.userId === user.id);
  const seat = s.seats[seatIdx];
  const b = await body(req);

  switch (action) {
    case "join": {
      if (seat) return tableView(t, user.id, now);
      if (s.seats.length >= 4) throw new HttpError(400, "Table complète (4 joueurs)");
      s.seats.push({ userId: user.id, pseudo: user.pseudo, bet: 0, hand: [], status: "waiting" });
      await saveTable(env, t, s, now);
      break;
    }
    case "leave": {
      if (!seat) break;
      if (s.phase === "playing" && seat.bet > 0) throw new HttpError(400, "Attends la fin de la main");
      const refund = s.phase === "betting" && seat.bet > 0 ? [[user.id, seat.bet]] : [];
      s.seats.splice(seatIdx, 1);
      const extra = s.seats.length === 0 ? [env.DB.prepare("UPDATE bj_tables SET status = 'closed' WHERE id = ?").bind(t.id)] : [];
      await saveTable(env, t, s, now, extra, refund);
      break;
    }
    case "bet": {
      if (!seat) throw new HttpError(400, "Rejoins d'abord la table");
      if (s.phase !== "betting") throw new HttpError(400, "Attends la prochaine main");
      if (seat.bet > 0) throw new HttpError(400, "Mise déjà placée");
      const amount = Number(b.amount);
      if (!Number.isInteger(amount) || amount < 1 || amount > MAX_STAKE) throw new HttpError(400, `Mise entre 1 et ${MAX_STAKE}`);
      seat.bet = amount;
      seat.status = "ready";
      await saveTable(env, t, s, now, [env.DB.prepare("UPDATE users SET balance = balance - ? WHERE id = ?").bind(amount, user.id), bumpStmt(env, user.id, "bj", now)]);
      break;
    }
    case "deal": {
      if (s.phase !== "betting") throw new HttpError(400, "La main est déjà en cours");
      const betting = s.seats.filter((x) => x.bet > 0);
      if (!betting.length) throw new HttpError(400, "Personne n'a misé");
      const allReady = s.seats.every((x) => x.bet > 0);
      if (!allReady && user.id !== t.host_id) throw new HttpError(400, "Tout le monde n'a pas misé (seul l'hôte peut lancer)");
      if (s.shoe.length < 60) s.shoe = newShoe();
      s.dealer = [s.shoe.pop()];
      for (const x of betting) x.hand = [s.shoe.pop()];
      s.dealer.push(s.shoe.pop());
      for (const x of betting) {
        x.hand.push(s.shoe.pop());
        x.status = isBlackjack(x.hand) ? "blackjack" : "playing";
      }
      s.phase = "playing";
      const credits = isBlackjack(s.dealer) ? finishRound(s) : advance(s, now);
      await saveTable(env, t, s, now, [], credits);
      break;
    }
    case "hit":
    case "stand":
    case "double": {
      if (s.phase !== "playing" || s.turn !== seatIdx) throw new HttpError(400, "Ce n'est pas ton tour");
      let extra = [];
      if (action === "hit") {
        seat.hand.push(s.shoe.pop());
        const v = handValue(seat.hand);
        if (v > 21) seat.status = "bust";
        else if (v === 21) seat.status = "stand";
        else s.deadline = now + TURN_MS;
      } else if (action === "stand") {
        seat.status = "stand";
      } else {
        if (seat.hand.length !== 2 || seat.doubled) throw new HttpError(400, "On ne peut doubler que sur les 2 premières cartes");
        seat.doubled = true;
        seat.hand.push(s.shoe.pop());
        seat.status = handValue(seat.hand) > 21 ? "bust" : "stand";
        extra = [env.DB.prepare("UPDATE users SET balance = balance - ? WHERE id = ?").bind(seat.bet, user.id)];
      }
      const credits = seat.status === "playing" ? [] : advance(s, now);
      await saveTable(env, t, s, now, extra, credits);
      break;
    }
    case "next": {
      if (s.phase !== "done") throw new HttpError(400, "La main n'est pas finie");
      s.phase = "betting";
      s.dealer = [];
      s.turn = -1;
      for (const x of s.seats) {
        x.bet = 0;
        x.hand = [];
        x.status = "waiting";
        x.doubled = false;
        delete x.outcome;
        delete x.payout;
      }
      await saveTable(env, t, s, now);
      break;
    }
    default:
      throw new HttpError(400, "Action inconnue");
  }
  return tableView(await loadTable(env, t.id), user.id, now);
}

// =====================================================================
// Boutique et échanges
// =====================================================================

async function buy(req, env, user, now) {
  const b = await body(req);
  const id = String(b.themeId ?? "");
  const price = SHOP[id];
  if (!price) throw new HttpError(404, "Thème inconnu");
  await batch(env, [
    env.DB.prepare("INSERT INTO owned_shop(user_id, theme_id) VALUES(?, ?)").bind(user.id, id),
    env.DB.prepare("UPDATE users SET balance = balance - ? WHERE id = ?").bind(price, user.id),
  ], "Solde insuffisant, ou thème déjà possédé");
  const u = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
  return me(env, u, now);
}

function themeList(x) {
  if (!Array.isArray(x)) return [];
  const out = [...new Set(x.map(String))];
  for (const t of out) if (!SHOP[t]) throw new HttpError(400, `Thème inconnu : ${t}`);
  return out;
}

async function proposeTrade(req, env, user, now) {
  const b = await body(req);
  const to = await env.DB.prepare("SELECT id, pseudo FROM users WHERE pseudo = ?").bind(String(b.to ?? "").trim()).first();
  if (!to) throw new HttpError(404, "Joueur introuvable");
  if (to.id === user.id) throw new HttpError(400, "Pas d'échange avec soi-même");
  const giveCoins = Number(b.giveCoins || 0);
  const wantCoins = Number(b.wantCoins || 0);
  for (const c of [giveCoins, wantCoins]) if (!Number.isInteger(c) || c < 0 || c > 1_000_000) throw new HttpError(400, "Montant invalide");
  const giveThemes = themeList(b.giveThemes);
  const wantThemes = themeList(b.wantThemes);
  if (!giveCoins && !wantCoins && !giveThemes.length && !wantThemes.length) throw new HttpError(400, "Échange vide");
  const r = await env.DB.prepare(
    "INSERT INTO trades(from_id, to_id, give_coins, give_themes, want_coins, want_themes, created) VALUES(?,?,?,?,?,?,?) RETURNING id",
  ).bind(user.id, to.id, giveCoins, JSON.stringify(giveThemes), wantCoins, JSON.stringify(wantThemes), now).first();
  await ev(env, to.id, "trade_offer", { tradeId: r.id, from: user.pseudo }, now).run();
  return { id: r.id };
}

async function listTrades(env, user) {
  const rows = (await env.DB.prepare(
    `SELECT t.*, f.pseudo AS from_pseudo, d.pseudo AS to_pseudo FROM trades t
     JOIN users f ON f.id = t.from_id JOIN users d ON d.id = t.to_id
     WHERE (t.from_id = ? OR t.to_id = ?) ORDER BY t.status = 'pending' DESC, t.id DESC LIMIT 40`,
  ).bind(user.id, user.id).all()).results;
  return {
    trades: rows.map((t) => ({
      id: t.id,
      incoming: t.to_id === user.id,
      from: t.from_pseudo,
      to: t.to_pseudo,
      giveCoins: t.give_coins,
      giveThemes: JSON.parse(t.give_themes),
      wantCoins: t.want_coins,
      wantThemes: JSON.parse(t.want_themes),
      status: t.status,
      created: t.created,
    })),
  };
}

async function tradeAction(env, user, id, action, now) {
  const t = await env.DB.prepare("SELECT * FROM trades WHERE id = ?").bind(id).first();
  if (!t || t.status !== "pending") throw new HttpError(404, "Échange introuvable ou déjà traité");
  if (action === "cancel") {
    if (t.from_id !== user.id) throw new HttpError(403, "Seul l'auteur peut annuler");
    await env.DB.prepare("UPDATE trades SET status = 'cancelled' WHERE id = ? AND status = 'pending'").bind(id).run();
    return { ok: true };
  }
  if (t.to_id !== user.id) throw new HttpError(403, "Cet échange ne t'est pas destiné");
  if (action === "decline") {
    await env.DB.prepare("UPDATE trades SET status = 'declined' WHERE id = ? AND status = 'pending'").bind(id).run();
    await ev(env, t.from_id, "trade_declined", { tradeId: id, by: user.pseudo }, now).run();
    return { ok: true };
  }
  // Accepter : tout ou rien (transaction), avec vérification des soldes et des thèmes à ce moment précis.
  const move = (from, to, coins, themes) => {
    const s = [];
    if (coins > 0) {
      s.push(env.DB.prepare("UPDATE users SET balance = balance - ? WHERE id = ?").bind(coins, from));
      s.push(env.DB.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(coins, to));
    }
    for (const th of themes) {
      s.push(env.DB.prepare("DELETE FROM owned_shop WHERE user_id = ? AND theme_id = ?").bind(from, th));
      s.push(env.DB.prepare(GUARD));
      s.push(env.DB.prepare("INSERT INTO owned_shop(user_id, theme_id) VALUES(?, ?)").bind(to, th));
    }
    return s;
  };
  await batch(env, [
    env.DB.prepare("UPDATE trades SET status = 'accepted' WHERE id = ? AND status = 'pending'").bind(id),
    env.DB.prepare(GUARD),
    ...move(t.from_id, t.to_id, t.give_coins, JSON.parse(t.give_themes)),
    ...move(t.to_id, t.from_id, t.want_coins, JSON.parse(t.want_themes)),
    ev(env, t.from_id, "trade_accepted", { tradeId: id, by: user.pseudo }, now),
  ], "Échange impossible : solde insuffisant ou thème plus disponible / déjà possédé");
  return { ok: true };
}

// =====================================================================
// Amis
// =====================================================================

async function setProfile(req, env, user) {
  const b = await body(req);
  const n = (x, max) => Math.max(0, Math.min(max, Number.isInteger(Number(x)) ? Number(x) : 0));
  const profile = {
    themes: n(b.themes, 500),
    themesTotal: n(b.themesTotal, 500),
    secrets: n(b.secrets, 50),
    equipped: String(b.equipped ?? "").slice(0, 40),
    equippedEmoji: String(b.equippedEmoji ?? "").slice(0, 8),
  };
  await env.DB.prepare("UPDATE users SET profile = ? WHERE id = ?").bind(JSON.stringify(profile), user.id).run();
  return { ok: true };
}

async function betStats(env, userId) {
  const r = await env.DB.prepare(
    "SELECT COUNT(*) AS n, SUM(CASE WHEN payout > stake THEN 1 ELSE 0 END) AS wins, COALESCE(SUM(payout - stake), 0) AS net FROM wagers WHERE user_id = ? AND payout IS NOT NULL",
  ).bind(userId).first();
  return { bets: r.n || 0, wins: r.wins || 0, net: r.net || 0 };
}

async function areFriends(env, a, b) {
  return !!(await env.DB.prepare(
    "SELECT 1 FROM friends WHERE status = 'accepted' AND ((user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?))",
  ).bind(a, b, b, a).first());
}

async function friendRequest(req, env, user, now) {
  const b = await body(req);
  const to = await env.DB.prepare("SELECT id, pseudo FROM users WHERE pseudo = ?").bind(String(b.pseudo ?? "").trim()).first();
  if (!to) throw new HttpError(404, "Joueur introuvable");
  if (to.id === user.id) throw new HttpError(400, "Tu ne peux pas t'ajouter toi-même");
  if (await areFriends(env, user.id, to.id)) return { ok: true, already: true };
  // Si l'autre m'avait déjà demandé : on accepte directement.
  const reverse = await env.DB.prepare("SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ? AND status = 'pending'").bind(to.id, user.id).first();
  if (reverse) return friendAccept(env, user, to.id, now);
  const r = await env.DB.prepare("INSERT OR IGNORE INTO friends(user_id, friend_id, status, created) VALUES(?, ?, 'pending', ?)").bind(user.id, to.id, now).run();
  if (r.meta.changes) {
    await ev(env, to.id, "friend_request", { from: user.pseudo }, now).run();
    await bump(env, user.id, "friend", now);
  }
  return { ok: true };
}

async function friendAccept(env, user, fromId, now) {
  const r = await env.DB.prepare("UPDATE friends SET status = 'accepted' WHERE user_id = ? AND friend_id = ? AND status = 'pending'").bind(fromId, user.id).run();
  if (!r.meta.changes) throw new HttpError(404, "Aucune demande de ce joueur");
  await ev(env, fromId, "friend_accepted", { by: user.pseudo }, now).run();
  await bump(env, user.id, "friend", now);
  return { ok: true };
}

async function friendRemove(env, user, otherId) {
  await env.DB.prepare("DELETE FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)").bind(user.id, otherId, otherId, user.id).run();
  return { ok: true };
}

function publicUser(u) {
  return { id: u.id, pseudo: u.pseudo, balance: u.balance, lastSeen: u.last_seen ?? null, profile: u.profile ? JSON.parse(u.profile) : null };
}

async function friendsList(env, user) {
  const rows = (await env.DB.prepare(
    `SELECT u.*, f.status, f.user_id AS requester FROM friends f
     JOIN users u ON u.id = CASE WHEN f.user_id = ? THEN f.friend_id ELSE f.user_id END
     WHERE f.user_id = ? OR f.friend_id = ?`,
  ).bind(user.id, user.id, user.id).all()).results;
  const friends = rows.filter((r) => r.status === "accepted").map(publicUser);
  const incoming = rows.filter((r) => r.status === "pending" && r.requester !== user.id).map((r) => ({ id: r.id, pseudo: r.pseudo }));
  const outgoing = rows.filter((r) => r.status === "pending" && r.requester === user.id).map((r) => ({ id: r.id, pseudo: r.pseudo }));
  // Classement entre amis (toi compris), en direct.
  const board = [...friends.map((f) => ({ pseudo: f.pseudo, balance: f.balance })), { pseudo: user.pseudo, balance: user.balance }]
    .sort((a, b) => b.balance - a.balance)
    .map((x, i) => ({ rank: i + 1, ...x }));
  return { friends, incoming, outgoing, board };
}

async function friendProfile(env, user, id) {
  if (id !== user.id && !(await areFriends(env, user.id, id))) throw new HttpError(403, "Vous n'êtes pas amis");
  const u = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first();
  if (!u) throw new HttpError(404, "Joueur introuvable");
  return { ...publicUser(u), stats: await betStats(env, id) };
}

// =====================================================================
// Classement quotidien (instantané à minuit, heure de Paris)
// =====================================================================

async function snapshot(env, now) {
  const day = parisDay(now);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM leaderboard"),
    env.DB.prepare("INSERT INTO leaderboard(day, pseudo, balance) SELECT ?, pseudo, balance FROM users").bind(day),
  ]);
}

async function leaderboard(env, user) {
  const rows = (await env.DB.prepare("SELECT day, pseudo, balance FROM leaderboard ORDER BY balance DESC, pseudo LIMIT 100").all()).results;
  const day = rows[0]?.day ?? null;
  let mine = null;
  const my = await env.DB.prepare("SELECT balance FROM leaderboard WHERE pseudo = ?").bind(user.pseudo).first();
  if (my) {
    const r = await env.DB.prepare("SELECT COUNT(*) AS c FROM leaderboard WHERE balance > ?").bind(my.balance).first();
    mine = { rank: r.c + 1, balance: my.balance };
  }
  return { day, rows: rows.map((r, i) => ({ rank: i + 1, pseudo: r.pseudo, balance: r.balance })), me: mine };
}

async function maintenance(env, now) {
  await settleLonelyReports(env, now);
  // Paris jamais réglés 30 jours après leur date limite : remboursés.
  const stale = (await env.DB.prepare("SELECT id FROM bets WHERE status = 'open' AND closes_at < ?").bind(now - 30 * 86400000).all()).results;
  for (const b of stale) {
    const ws = (await env.DB.prepare("SELECT user_id, stake FROM wagers WHERE bet_id = ?").bind(b.id).all()).results;
    await env.DB.batch([
      env.DB.prepare("UPDATE bets SET status = 'cancelled' WHERE id = ?").bind(b.id),
      ...ws.map((w) => env.DB.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(w.stake, w.user_id)),
    ]);
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM ratelimit WHERE minute < ?").bind(Math.floor(now / 60000) - 1440),
    env.DB.prepare("DELETE FROM events WHERE created < ?").bind(now - 30 * 86400000),
    env.DB.prepare("DELETE FROM bj_games WHERE status = 'done' AND created < ?").bind(now - 86400000),
    purgeQuestsStmt(env, now),
  ]);
}

async function scheduled(env, now) {
  if (parisHour(now) !== 0) return false; // l'autre déclencheur (22h/23h UTC) tombe à 23h ou 1h à Paris
  await snapshot(env, now);
  await maintenance(env, now);
  return true;
}

// =====================================================================
// Suppression de compte : tout ce qui concerne le joueur est effacé
// =====================================================================

async function deleteAccount(env, userId, now) {
  // Paris ouverts créés par ce joueur : les autres sont remboursés avant l'effacement.
  const open = (await env.DB.prepare("SELECT id, question FROM bets WHERE creator_id = ? AND status = 'open'").bind(userId).all()).results;
  for (const b of open) {
    const ws = (await env.DB.prepare("SELECT user_id, stake FROM wagers WHERE bet_id = ? AND user_id <> ?").bind(b.id, userId).all()).results;
    await env.DB.batch([
      env.DB.prepare("UPDATE bets SET status = 'cancelled' WHERE id = ? AND status = 'open'").bind(b.id),
      env.DB.prepare(GUARD),
      ...ws.map((w) => env.DB.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(w.stake, w.user_id)),
      ...ws.map((w) => ev(env, w.user_id, "bet_cancelled", { betId: b.id, question: b.question, stake: w.stake, by: "un joueur parti" }, now)),
    ]).catch(() => {});
  }
  // Tables de blackjack de ce joueur : mises en cours remboursées, table fermée.
  const tables = (await env.DB.prepare("SELECT * FROM bj_tables WHERE host_id = ? AND status = 'open'").bind(userId).all()).results;
  for (const t of tables) {
    const st = JSON.parse(t.state);
    const refunds = st.seats.filter((x) => x.userId !== userId && x.bet > 0);
    await env.DB.batch([
      env.DB.prepare("UPDATE bj_tables SET status = 'closed' WHERE id = ? AND version = ?").bind(t.id, t.version),
      env.DB.prepare(GUARD),
      ...refunds.map((x) => env.DB.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(x.bet, x.userId)),
    ]).catch(() => {});
  }
  const u = await env.DB.prepare("SELECT pseudo FROM users WHERE id = ?").bind(userId).first();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM members WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM wagers WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM reports WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM events WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM owned_shop WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM trades WHERE from_id = ? OR to_id = ?").bind(userId, userId),
    env.DB.prepare("DELETE FROM bj_games WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM friends WHERE user_id = ? OR friend_id = ?").bind(userId, userId),
    env.DB.prepare("DELETE FROM create_log WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM quest_counters WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM quest_claims WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM leaderboard WHERE pseudo = ?").bind(u ? u.pseudo : ""),
    env.DB.prepare("DELETE FROM push_subs WHERE pub_id IN (SELECT pub_id FROM web_sessions WHERE user_id = ?)").bind(userId),
    env.DB.prepare("UPDATE web_sessions SET user_id = NULL WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId),
  ]);
  return { ok: true, deleted: true };
}

// =====================================================================
// Routeur
// =====================================================================

async function route(req, env, asUser = null) {
  const url = new URL(req.url);
  const p = url.pathname.replace(/\/+$/, "") || "/";
  const m = req.method;
  const now = clock(req, env);
  let g;

  if (!asUser) {
    if (p === "/" && m === "GET") return { name: "ScoDoc Prime – paris", ok: true };
    if (p === "/register" && m === "POST") return register(req, env, now);
    if (p === "/test/cron" && m === "POST" && env.ALLOW_TEST_CLOCK === "1") return { ran: await scheduled(env, now) };
  }

  const user = asUser || (await auth(req, env, now));

  if (p === "/quests" && m === "GET") return listQuests(env, user, now);
  if ((g = p.match(/^\/quests\/([a-z0-9]{2,20})\/claim$/)) && m === "POST") return claimQuest(env, user, g[1], now);
  if (p === "/me/delete" && m === "POST") {
    const b = await body(req);
    if (b.confirm !== "SUPPRIMER") throw new HttpError(400, "Confirmation manquante");
    return deleteAccount(env, user.id, now);
  }

  if (p === "/me" && m === "GET") return me(env, user, now);
  if (p === "/me" && (m === "PATCH" || m === "POST")) return patchMe(req, env, user, now);
  if (p === "/daily" && m === "POST") return daily(env, user, now);
  if (p === "/me/pending" && m === "GET") return pending(env, user);
  if (p === "/me/events" && m === "GET") return events(env, user, Number(url.searchParams.get("since") || 0));
  if (p === "/leaderboard" && m === "GET") return leaderboard(env, user);

  if (p === "/groups" && m === "POST") return createGroup(req, env, user, now);
  if (p === "/groups/join" && m === "POST") return joinGroup(req, env, user, now);
  if ((g = p.match(/^\/groups\/(\d+)$/)) && m === "GET") return groupDetail(env, user, Number(g[1]), now);
  if ((g = p.match(/^\/groups\/(\d+)\/leave$/)) && m === "POST") return leaveGroup(env, user, Number(g[1]));

  if (p === "/bets" && m === "POST") return createBet(req, env, user, now);
  if ((g = p.match(/^\/bets\/(\d+)$/)) && m === "GET") return betView(env, await getBet(env, user, Number(g[1])), user.id);
  if ((g = p.match(/^\/bets\/(\d+)\/wager$/)) && m === "POST") return wager(req, env, user, Number(g[1]), now);
  if ((g = p.match(/^\/bets\/(\d+)\/report$/)) && m === "POST") return report(req, env, user, Number(g[1]), now);
  if ((g = p.match(/^\/bets\/(\d+)\/resolve$/)) && m === "POST") return resolveLibre(req, env, user, Number(g[1]), now);
  if ((g = p.match(/^\/bets\/(\d+)\/cancel$/)) && m === "POST") return cancelBet(env, user, Number(g[1]), now);

  if (p === "/roulette/spin" && m === "POST") return roulette(req, env, user, now);

  if (p === "/bj/solo" && m === "GET") {
    const a = await soloActive(env, user);
    return { game: a ? soloView(a) : null, balance: user.balance };
  }
  if (p === "/bj/solo/start" && m === "POST") return soloStart(req, env, user, now);
  if ((g = p.match(/^\/bj\/solo\/(hit|stand|double)$/)) && m === "POST") return soloAction(env, user, g[1]);
  if (p === "/bj/tables" && m === "POST") return openTable(req, env, user, now);
  if (p === "/bj/tables" && m === "GET") {
    const gid = Number(url.searchParams.get("groupId"));
    await requireMember(env, gid, user.id);
    return { tables: await listTables(env, gid, now) };
  }
  if ((g = p.match(/^\/bj\/tables\/(\d+)$/)) && m === "GET") return tableAction(req, env, user, Number(g[1]), "view", now);
  if ((g = p.match(/^\/bj\/tables\/(\d+)\/(join|leave|bet|deal|hit|stand|double|next)$/)) && m === "POST")
    return tableAction(req, env, user, Number(g[1]), g[2], now);

  if (p === "/me/profile" && m === "POST") return setProfile(req, env, user);
  if (p === "/friends" && m === "GET") return friendsList(env, user);
  if (p === "/friends/request" && m === "POST") return friendRequest(req, env, user, now);
  if ((g = p.match(/^\/friends\/(\d+)\/accept$/)) && m === "POST") return friendAccept(env, user, Number(g[1]), now);
  if ((g = p.match(/^\/friends\/(\d+)\/remove$/)) && m === "POST") return friendRemove(env, user, Number(g[1]));
  if ((g = p.match(/^\/friends\/(\d+)$/)) && m === "GET") return friendProfile(env, user, Number(g[1]));
  if (p === "/shop/buy" && m === "POST") return buy(req, env, user, now);
  if (p === "/trades" && m === "POST") return proposeTrade(req, env, user, now);
  if (p === "/trades" && m === "GET") return listTrades(env, user);
  if ((g = p.match(/^\/trades\/(\d+)\/(accept|decline|cancel)$/)) && m === "POST") return tradeAction(env, user, Number(g[1]), g[2], now);

  throw new HttpError(404, "Route inconnue");
}

/**
 * Point d'entrée INTERNE, joignable uniquement par service binding depuis le Worker du site
 * (`entrypoint = "Internal"`), jamais depuis Internet. Le site y passe l'identifiant du joueur
 * de la session web ; le code de récupération n'est vu qu'au moment de la liaison.
 */
export class Internal extends WorkerEntrypoint {
  /** Code de récupération → joueur. Renvoie null si inconnu. */
  async link(code) {
    if (typeof code !== "string" || !/^[a-f0-9]{64}$/i.test(code.trim())) return null;
    const hash = await sha256(code.trim().toLowerCase());
    const u = await this.env.DB.prepare("SELECT id, pseudo FROM users WHERE token_hash = ?").bind(hash).first();
    return u ? { userId: u.id, pseudo: u.pseudo } : null;
  }

  async register(pseudo, allowBets, ip) {
    const req = new Request("https://internal/register", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "web:" + String(ip || "").slice(0, 64) },
      body: JSON.stringify({ pseudo, allowBets }),
    });
    try {
      const r = await register(req, this.env, Date.now());
      return { status: 200, data: { token: r.token, userId: r.me.id, me: r.me } };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, data: { error: e.message } };
      return { status: 500, data: { error: "Erreur serveur" } };
    }
  }

  /** Appel d'une route du jeu au nom du joueur `userId`. */
  async call(userId, method, path, query, bodyText) {
    const now = Date.now();
    try {
      const user = await this.env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(Number(userId)).first();
      if (!user) return { status: 401, data: { error: "Compte inconnu", unlinked: true } };
      await rateLimit(this.env, "w:" + user.id, now, 120, 60000);
      if (!user.last_seen || now - user.last_seen > 5 * 60000) {
        await this.env.DB.prepare("UPDATE users SET last_seen = ? WHERE id = ?").bind(now, user.id).run();
      }
      const url = "https://internal" + path + (query ? "?" + query : "");
      const init = { method, headers: { "content-type": "application/json" } };
      if (method !== "GET" && method !== "HEAD") init.body = bodyText || "{}";
      return { status: 200, data: await route(new Request(url, init), this.env, user) };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, data: { error: e.message, ...e.extra } };
      return { status: 500, data: { error: "Erreur serveur" } };
    }
  }

  /** Nouveaux événements des joueurs liés à des appareils abonnés aux notifications. */
  async eventsFor(userId, since) {
    const rows = (await this.env.DB.prepare("SELECT id, type, payload FROM events WHERE user_id = ? AND id > ? ORDER BY id LIMIT 20")
      .bind(Number(userId), Number(since) || 0).all()).results;
    return rows.map((r) => ({ id: r.id, type: r.type, payload: JSON.parse(r.payload) }));
  }

  async deleteAccount(userId) {
    return deleteAccount(this.env, Number(userId), Date.now());
  }
}

export default {
  async fetch(req, env) {
    try {
      return json(await route(req, env));
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, ...e.extra }, e.status);
      console.error(e);
      return json({ error: "Erreur serveur" }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(scheduled(env, event.scheduledTime));
  },
};
