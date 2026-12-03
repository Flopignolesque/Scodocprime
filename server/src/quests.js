// Quêtes : 3 quêtes du jour (tirées pour chaque joueur) + 1 quête de la semaine.
// La progression vient de compteurs incrémentés par les actions réelles (mise, roulette, blackjack…).
// Une récompense ne peut être réclamée qu'une fois : clé primaire (joueur, période, quête) dans la même
// transaction que le crédit de Scoins.

import { HttpError, parisDay, sha256 } from "./lib.js";

const POOL = [
  { id: "daily", kind: "daily", goal: 1, reward: 3, label: "Récupère ton bonus quotidien" },
  { id: "wager1", kind: "wager", goal: 1, reward: 4, label: "Mise sur un pari" },
  { id: "wager2", kind: "wager", goal: 2, reward: 8, label: "Mise sur 2 paris" },
  { id: "create", kind: "create_bet", goal: 1, reward: 6, label: "Crée un pari dans un groupe" },
  { id: "roulette3", kind: "roulette", goal: 3, reward: 5, label: "Fais 3 tours de roulette" },
  { id: "bj3", kind: "bj", goal: 3, reward: 6, label: "Joue 3 mains de blackjack" },
  { id: "bj1", kind: "bj", goal: 1, reward: 3, label: "Joue une main de blackjack" },
  { id: "report", kind: "report", goal: 1, reward: 5, label: "Envoie un résultat pour régler un pari" },
  { id: "friend", kind: "friend", goal: 1, reward: 4, label: "Ajoute un ami ou accepte une demande" },
];
const WEEKLY = { id: "week5", kind: "daily", goal: 5, reward: 25, label: "Récupère le bonus quotidien 5 jours cette semaine" };
export const QUEST_KINDS = new Set([...POOL.map((q) => q.kind)]);

/** Lundi (heure de Paris) de la semaine qui contient `ms`, au format AAAA-MM-JJ. */
function weekStart(ms) {
  const day = parisDay(ms);
  const d = new Date(day + "T12:00:00Z");
  const back = (d.getUTCDay() + 6) % 7;
  return new Date(d.getTime() - back * 86400000).toISOString().slice(0, 10);
}

function weekDays(ms) {
  const start = new Date(weekStart(ms) + "T12:00:00Z").getTime();
  return Array.from({ length: 7 }, (_, i) => new Date(start + i * 86400000).toISOString().slice(0, 10));
}

/** Tirage déterministe de 3 quêtes différentes (et de types différents) pour ce joueur ce jour-là. */
async function todays(userId, day) {
  const h = await sha256(`quests|${userId}|${day}`);
  const out = [];
  for (let i = 0; out.length < 3 && i < 32; i++) {
    const q = POOL[parseInt(h.slice(i * 2, i * 2 + 2), 16) % POOL.length];
    if (!out.some((x) => x.kind === q.kind)) out.push(q);
  }
  return out;
}

/** Instruction SQL qui ajoute 1 au compteur du jour (à joindre à une transaction, ou à lancer seule). */
export function bumpStmt(env, userId, kind, now) {
  return env.DB.prepare(
    "INSERT INTO quest_counters(user_id, day, kind, n) VALUES(?, ?, ?, 1) ON CONFLICT(user_id, day, kind) DO UPDATE SET n = n + 1",
  ).bind(userId, parisDay(now), kind);
}

export async function bump(env, userId, kind, now) {
  await bumpStmt(env, userId, kind, now).run().catch(() => {}); // une quête ne doit jamais casser l'action
}

async function counters(env, userId, days) {
  const rows = (await env.DB.prepare(
    `SELECT day, kind, n FROM quest_counters WHERE user_id = ? AND day IN (${days.map(() => "?").join(",")})`,
  ).bind(userId, ...days).all()).results;
  return rows;
}

export async function listQuests(env, user, now) {
  const day = parisDay(now);
  const week = "S-" + weekStart(now);
  const days = weekDays(now);
  const rows = await counters(env, user.id, days);
  const claims = new Set(
    (await env.DB.prepare("SELECT period, quest_id FROM quest_claims WHERE user_id = ? AND period IN (?, ?)").bind(user.id, day, week).all())
      .results.map((r) => r.period + "|" + r.quest_id),
  );
  const today = (kind) => rows.find((r) => r.day === day && r.kind === kind)?.n || 0;
  const view = (q, period, progress) => ({
    id: q.id,
    label: q.label,
    goal: q.goal,
    reward: q.reward,
    progress: Math.min(q.goal, progress),
    done: progress >= q.goal,
    claimed: claims.has(period + "|" + q.id),
  });
  const weekProgress = new Set(rows.filter((r) => r.kind === "daily" && r.n > 0).map((r) => r.day)).size;
  return {
    day,
    daily: (await todays(user.id, day)).map((q) => view(q, day, today(q.kind))),
    weekly: view(WEEKLY, week, weekProgress),
  };
}

export async function claimQuest(env, user, id, now) {
  const list = await listQuests(env, user, now);
  const weekly = id === WEEKLY.id;
  const q = weekly ? list.weekly : list.daily.find((x) => x.id === id);
  if (!q) throw new HttpError(404, "Cette quête n'est pas au programme aujourd'hui");
  if (!q.done) throw new HttpError(400, "Quête pas encore terminée");
  if (q.claimed) throw new HttpError(409, "Récompense déjà récupérée");
  const period = weekly ? "S-" + weekStart(now) : list.day;
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO quest_claims(user_id, period, quest_id, reward, created) VALUES(?, ?, ?, ?, ?)").bind(user.id, period, id, q.reward, now),
      env.DB.prepare("UPDATE users SET balance = balance + ? WHERE id = ?").bind(q.reward, user.id),
    ]);
  } catch {
    throw new HttpError(409, "Récompense déjà récupérée");
  }
  const u = await env.DB.prepare("SELECT balance FROM users WHERE id = ?").bind(user.id).first();
  return { reward: q.reward, balance: u.balance, quests: await listQuests(env, user, now) };
}

export function purgeQuestsStmt(env, now) {
  return env.DB.prepare("DELETE FROM quest_counters WHERE day < ?").bind(parisDay(now - 15 * 86400000));
}
