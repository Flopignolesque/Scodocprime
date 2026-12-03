// Mode en ligne : même compte que l'appli Android (lié par le code de récupération).
// Scoins, quêtes, groupes, paris, roulette, blackjack, amis, échanges, boutique, classement, notifications.
// Toute donnée venant d'autres joueurs (pseudo, question…) est affichée via el() → textContent uniquement.

import { ApiError, get, post, sealedPost, session } from "./api.js";
import { el } from "./dom.js";
import { actions, fmt, isReal, registry, state } from "./state.js";
import * as vault from "./vault.js";

const ol = {
  linked: false,
  me: null,
  quests: null,
  events: [],
  newCode: null, // code de récupération affiché une seule fois après la création du compte
  error: null,
  loading: false,
  cache: {}, // vues chargées : clé -> données
  push: null, // { subscribed, notesNotify, device }
};

const SHOP_FALLBACK = {
  bureau98: 150, pixel: 150, aurore: 150, vaporwave: 150,
  cosmos: 400, aquarium: 400, noiror: 400, hologramme: 400, hentai: 400, armpit: 400, feet: 400,
};
const themeName = (id) => (actions.themeInfo && actions.themeInfo(id)) || { name: id, emoji: "🎨", nsfw: false };

const api = (p) => get("/api/online" + p);
const act = (p, body) => post("/api/online" + p, body || {});

// ---------------------------------------------------------------------------
// Chargement
// ---------------------------------------------------------------------------

async function loadMe() {
  try {
    const [me, quests] = await Promise.all([api("/me"), api("/quests")]);
    ol.me = me;
    ol.quests = quests;
    ol.linked = true;
    ol.error = null;
    if (actions.onOnlineMe) actions.onOnlineMe(me);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      ol.linked = false;
      ol.me = null;
    } else ol.error = e.message;
  }
}

async function reload(view) {
  ol.loading = true;
  actions.rerender();
  try {
    await loadMe();
    if (view) await loadView(view);
  } finally {
    ol.loading = false;
    actions.rerender();
  }
}

async function loadView(v) {
  const key = viewKey(v);
  try {
    if (v.type === "group") ol.cache[key] = await api("/groups/" + v.id);
    else if (v.type === "bet") ol.cache[key] = await api("/bets/" + v.id);
    else if (v.type === "friends") ol.cache[key] = await api("/friends");
    else if (v.type === "trades") ol.cache[key] = await api("/trades");
    else if (v.type === "leaderboard") ol.cache[key] = await api("/leaderboard");
    else if (v.type === "blackjack") ol.cache[key] = await api("/bj/solo");
    else if (v.type === "table") ol.cache[key] = await api("/bj/tables/" + v.id);
    else if (v.type === "activity") ol.cache[key] = await api("/me/events?since=0");
    else if (v.type === "friend") ol.cache[key] = await api("/friends/" + v.id);
  } catch (e) {
    ol.cache[key] = { error: e.message };
  }
}

const viewKey = (v) => v.type + ":" + (v.id || "");

/** Ouvre une vue du mode en ligne (pile de navigation) puis charge ses données. */
function open(view) {
  actions.go({ ...view, online: true });
  loadView(view).then(() => actions.rerender());
}

async function run(fn, okMsg) {
  try {
    const r = await fn();
    if (okMsg) toast(okMsg);
    return r;
  } catch (e) {
    toast(e.message || "Erreur", true);
    return null;
  }
}

// Petit message temporaire (role=status), jamais de HTML.
let toastTimer = null;
function toast(text, bad = false) {
  let t = document.getElementById("toast");
  if (!t) {
    t = el("div", { id: "toast", class: "toast", role: "status", "aria-live": "polite" });
    document.body.appendChild(t);
  }
  t.textContent = text;
  t.className = "toast show" + (bad ? " bad" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = "toast"), 3200);
}

// ---------------------------------------------------------------------------
// Envoi automatique des résultats (comme l'appli Android) : ta note pour les paris sur toi,
// les stats de promo pour les paris de promo. Rien d'autre ne quitte le téléphone.
// ---------------------------------------------------------------------------

async function autoReport(releve) {
  if (!ol.linked || !releve) return;
  let pending;
  try {
    pending = (await api("/me/pending")).reports || [];
  } catch {
    return;
  }
  const evals = new Map();
  for (const m of releve.modules || []) for (const e of m.evals) evals.set(String(e.id), e);
  for (const p of pending) {
    const e = evals.get(String(p.evalId));
    if (!e || !e.note || !isReal(e.note.value)) continue;
    const pick = p.kind === "note" ? e.note.value : p.stat === "min" ? e.note.min : p.stat === "max" ? e.note.max : e.note.moy;
    const v = Number(String(pick ?? "").replace(",", "."));
    if (!Number.isFinite(v)) continue;
    await act(`/bets/${Number(p.betId)}/report`, { value: v }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Composants
// ---------------------------------------------------------------------------

const coins = (n) => `${Number(n || 0).toLocaleString("fr-FR")} Scoins`;

function head(title, sub) {
  return el(
    "header",
    { class: "detail-head" },
    el("button", { class: "back", type: "button", text: "‹ Retour", on: { click: () => actions.back() } }),
    el("h1", { class: "page-title", text: title }),
    sub ? el("p", { class: "meta", text: sub }) : null,
  );
}

function field(label, input, hint) {
  return el("label", { class: "field" }, el("span", { class: "field-label", text: label }), input, hint ? el("span", { class: "meta", text: hint }) : null);
}

function input(props) {
  return el("input", { autocomplete: "off", spellcheck: "false", ...props });
}

function formOf(onSubmit, ...children) {
  let busy = false;
  return el(
    "form",
    {
      class: "card form",
      on: {
        submit: async (ev) => {
          ev.preventDefault();
          if (busy) return;
          busy = true;
          const btn = ev.target.querySelector("button[type=submit]");
          if (btn) btn.disabled = true;
          try {
            await onSubmit(ev.target);
          } finally {
            busy = false;
            if (btn) btn.disabled = false;
          }
        },
      },
    },
    ...children,
  );
}

function rowLink(title, sub, onClick, right) {
  return el(
    "li",
    { class: "row-li" },
    el(
      "button",
      { class: "row row-btn", type: "button", on: { click: onClick } },
      el("span", { class: "row-main" }, el("span", { class: "row-title", text: title }), sub ? el("span", { class: "meta", text: sub }) : null),
      right || null,
    ),
  );
}

function loadingOr(v, fn) {
  const d = ol.cache[viewKey(v)];
  if (!d) return el("p", { class: "meta" }, el("span", { class: "spin", "aria-hidden": "true" }), " Chargement…");
  if (d.error) return el("p", { class: "form-error", role: "alert", text: d.error });
  return fn(d);
}

const dateTime = (ms) => new Date(ms).toLocaleString("fr-FR", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

// ---------------------------------------------------------------------------
// Accueil du mode en ligne
// ---------------------------------------------------------------------------

function linkScreen() {
  const code = input({ id: "olcode", type: "password", inputmode: "text", autocapitalize: "none", maxlength: 64, minlength: 64, required: true });
  const pseudo = input({ id: "olpseudo", type: "text", maxlength: 20, minlength: 3, required: true, autocapitalize: "none" });
  const allow = el("input", { id: "olallow", type: "checkbox", checked: true });
  return el(
    "main",
    { class: "screen" },
    el("h1", { class: "page-title", text: "En ligne" }),
    el("p", { class: "lede", text: "Paris entre potes en Scoins (monnaie fictive), casino, quêtes, amis. Même compte que l'appli Android." }),
    el("h2", { text: "J'ai déjà un compte" }),
    formOf(
      async () => {
        const r = await run(() => post("/api/online/link", { code: code.value.trim() }));
        code.value = "";
        if (r) {
          toast("Compte relié : " + r.pseudo);
          await session(true).catch(() => {});
          await reload();
          autoReport(state.releve);
        }
      },
      field("Code de récupération", code, "Dans l'appli Android : Paris → Réglages → Code de récupération. Il n'est pas gardé sur ce téléphone."),
      el("button", { class: "btn primary", type: "submit", text: "Relier ce téléphone" }),
    ),
    el("h2", { text: "Nouveau compte" }),
    formOf(
      async () => {
        const r = await run(() => post("/api/online/register", { pseudo: pseudo.value.trim(), allowBets: allow.checked }));
        if (r) {
          ol.newCode = r.code;
          await reload();
        }
      },
      field("Pseudo", pseudo, "3 à 20 caractères, visible par les autres joueurs."),
      el("label", { class: "check", for: "olallow" }, allow, el("span", { text: "Les autres peuvent parier sur mes notes" })),
      el("button", { class: "btn primary", type: "submit", text: "Créer mon compte" }),
    ),
    el("p", { class: "meta prose", text: "Le serveur ne connaît que ton pseudo et ton solde : jamais tes identifiants de la fac ni tes notes (sauf la valeur envoyée pour régler un pari sur toi)." }),
  );
}

function codeScreen() {
  return el(
    "main",
    { class: "screen" },
    el("h1", { class: "page-title", text: "Ton code de récupération" }),
    el("p", { class: "lede", text: "Note-le maintenant : il ne sera plus jamais affiché. Il sert à retrouver ton compte (sur l'appli Android ou un autre téléphone). Ne le donne à personne." }),
    el("p", { class: "code-box", text: ol.newCode }),
    el("button", {
      class: "btn ghost",
      type: "button",
      text: "Copier",
      on: {
        click: async () => {
          try {
            await navigator.clipboard.writeText(ol.newCode);
            toast("Copié");
          } catch {
            toast("Copie impossible : recopie-le à la main", true);
          }
        },
      },
    }),
    el("button", {
      class: "btn primary",
      type: "button",
      text: "C'est noté",
      on: {
        click: () => {
          ol.newCode = null;
          actions.rerender();
        },
      },
    }),
  );
}

function questsBlock() {
  const q = ol.quests;
  if (!q) return null;
  const item = (x) =>
    el(
      "li",
      { class: "row quest" + (x.claimed ? " is-claimed" : "") },
      el(
        "div",
        { class: "row-main" },
        el("span", { class: "row-title", text: x.label }),
        el("span", { class: "qbar", vars: { "--p": `${(x.progress / x.goal) * 100}%` } }),
        el("span", { class: "meta", text: `${x.progress}/${x.goal} · +${x.reward} Scoins` }),
      ),
      x.claimed
        ? el("span", { class: "tag ok", text: "fait" })
        : el("button", {
            class: "btn small",
            type: "button",
            disabled: !x.done,
            text: x.done ? "Récupérer" : "En cours",
            on: {
              click: async () => {
                const r = await run(() => act(`/quests/${x.id}/claim`), `+${x.reward} Scoins`);
                if (r) {
                  ol.quests = r.quests;
                  if (ol.me) ol.me.balance = r.balance;
                  actions.rerender();
                }
              },
            },
          }),
    );
  return el(
    "section",
    { class: "block" },
    el("h2", { text: "Quêtes du jour" }),
    el("ul", { class: "rows" }, q.daily.map(item)),
    el("h2", { class: "sub", text: "Quête de la semaine" }),
    el("ul", { class: "rows" }, item(q.weekly)),
  );
}

function homeScreen() {
  if (ol.newCode) return codeScreen();
  if (!ol.linked) {
    if (ol.loading || !ol.checked) return el("main", { class: "screen" }, el("p", { class: "meta" }, el("span", { class: "spin" }), " Chargement…"));
    return linkScreen();
  }
  const me = ol.me;
  const groupCode = input({ type: "text", maxlength: 12, required: true, autocapitalize: "characters", placeholder: "Code" });
  const groupName = input({ type: "text", maxlength: 40, minlength: 2, required: true, placeholder: "Nom du groupe" });
  return el(
    "main",
    { class: "screen" },
    ol.error ? el("p", { class: "form-error", role: "alert", text: ol.error }) : null,
    el(
      "section",
      { class: "wallet" },
      el("p", { class: "who" }, el("strong", { text: me.pseudo })),
      el("p", { class: "wallet-n" }, el("span", { text: Number(me.balance).toLocaleString("fr-FR") }), el("span", { class: "avg-d", text: " Scoins" })),
      me.dailyAvailable
        ? el("button", {
            class: "btn light",
            type: "button",
            text: "Bonus du jour : +10",
            on: {
              click: async () => {
                const r = await run(() => act("/daily"), "+10 Scoins");
                if (r) await reload();
              },
            },
          })
        : el("p", { class: "meta-light", text: "Bonus du jour récupéré, prochain à minuit" }),
    ),
    questsBlock(),
    el("h2", { text: "Groupes" }),
    me.groups.length
      ? el("ul", { class: "rows" }, me.groups.map((g) => rowLink(g.name, "Code " + g.code, () => open({ type: "group", id: g.id }))))
      : el("p", { class: "meta", text: "Pas encore de groupe : crée-en un et donne le code à tes potes." }),
    el(
      "div",
      { class: "two" },
      formOf(
        async () => {
          const r = await run(() => act("/groups/join", { code: groupCode.value.trim() }), "Groupe rejoint");
          if (r) {
            groupCode.value = "";
            await reload();
          }
        },
        groupCode,
        el("button", { class: "btn small", type: "submit", text: "Rejoindre" }),
      ),
      formOf(
        async () => {
          const r = await run(() => act("/groups", { name: groupName.value.trim() }), "Groupe créé");
          if (r) {
            groupName.value = "";
            await reload();
          }
        },
        groupName,
        el("button", { class: "btn small", type: "submit", text: "Créer" }),
      ),
    ),
    el("h2", { text: "Jouer" }),
    el(
      "ul",
      { class: "rows" },
      rowLink("Roulette", "Rouge, noir, pair, numéro…", () => actions.go({ type: "roulette", online: true })),
      rowLink("Blackjack", "Contre la banque", () => open({ type: "blackjack" })),
    ),
    el("h2", { text: "Entre potes" }),
    el(
      "ul",
      { class: "rows" },
      rowLink("Amis", "Demandes, classement entre amis", () => open({ type: "friends" })),
      rowLink("Échanges", "Scoins et thèmes", () => open({ type: "trades" })),
      rowLink("Boutique", "Thèmes à acheter en Scoins", () => actions.go({ type: "shop", online: true })),
      rowLink("Classement", "Tout le monde, mis à jour à minuit", () => open({ type: "leaderboard" })),
      rowLink("Activité", "Paris gagnés, perdus, demandes…", () => open({ type: "activity" })),
    ),
  );
}

// ---------------------------------------------------------------------------
// Groupe, paris
// ---------------------------------------------------------------------------

const STATUS = { open: "ouvert", resolved: "réglé", cancelled: "annulé" };

function betRow(b) {
  const sub = [b.creatorPseudo, STATUS[b.status], b.status === "open" ? "jusqu'au " + dateTime(b.closesAt) : null, b.mine ? `ta mise : ${b.mine.stake}` : null]
    .filter(Boolean)
    .join(" · ");
  return rowLink(b.question, sub, () => open({ type: "bet", id: b.id }), el("span", { class: "pill soft g-none", text: String(b.totalStake) }));
}

function groupScreen(v) {
  return el(
    "main",
    { class: "screen" },
    loadingOr(v, (g) => [
      head(g.name, `Code ${g.code} · ${g.members.length} membre${g.members.length > 1 ? "s" : ""}`),
      el(
        "div",
        { class: "actions-row" },
        el("button", { class: "btn primary", type: "button", text: "Nouveau pari", on: { click: () => actions.go({ type: "newbet", id: g.id, online: true }) } }),
        el("button", {
          class: "btn ghost",
          type: "button",
          text: "Ouvrir une table",
          on: {
            click: async () => {
              const t = await run(() => act("/bj/tables", { groupId: g.id }));
              if (t) open({ type: "table", id: t.id });
            },
          },
        }),
      ),
      g.tables.length
        ? [el("h2", { text: "Tables de blackjack" }), el("ul", { class: "rows" }, g.tables.map((t) => rowLink(`Table de ${t.players[0] || "?"}`, t.players.join(", "), () => open({ type: "table", id: t.id }))))]
        : null,
      el("h2", { text: "Paris" }),
      g.bets.length ? el("ul", { class: "rows" }, g.bets.map(betRow)) : el("p", { class: "meta", text: "Aucun pari pour l'instant." }),
      el("h2", { text: "Membres" }),
      el("ul", { class: "rows" }, g.members.map((m) => el("li", { class: "row" }, el("span", { class: "row-title", text: m.pseudo }), m.allowBets ? null : el("span", { class: "meta", text: "pas de paris sur ses notes" })))),
      el("button", {
        class: "btn danger",
        type: "button",
        text: "Quitter le groupe",
        on: {
          click: async () => {
            if (!confirm("Quitter « " + g.name + " » ?")) return;
            if (await run(() => act(`/groups/${g.id}/leave`), "Groupe quitté")) {
              actions.back();
              reload();
            }
          },
        },
      }),
    ]),
  );
}

function betScreen(v) {
  return el(
    "main",
    { class: "screen" },
    loadingOr(v, (b) => {
      const me = ol.me || {};
      const now = Date.now();
      const isCreator = b.creatorId === me.id;
      const canWager = b.status === "open" && now < b.closesAt && !b.reported && !b.mine && !(b.kind === "note" && b.targetId === me.id) && !(b.kind === "libre" && isCreator);
      const parts = [head(b.question, `Par ${b.creatorPseudo} · ${STATUS[b.status]}`)];
      parts.push(
        el(
          "dl",
          { class: "abs-stats" },
          el("div", {}, el("dt", { text: "Mises" }), el("dd", { text: String(b.wagerCount) })),
          el("div", {}, el("dt", { text: "En jeu" }), el("dd", { text: String(b.totalStake) })),
          el("div", {}, el("dt", { text: b.status === "open" ? "Fermeture" : "Résultat" }), el("dd", { class: "small-dd", text: b.status === "open" ? dateTime(b.closesAt) : b.kind === "libre" && b.choices ? b.choices[Number(b.result)] ?? "—" : fmt(b.result) })),
        ),
      );
      if (b.kind !== "libre") parts.push(el("p", { class: "meta", text: `Gagné si l'écart est au plus de ±${fmt(b.tolerance)} point.` }));
      if (b.mine) {
        parts.push(
          el("p", { class: "note-info", text: `Ta mise : ${b.mine.stake} sur « ${b.kind === "libre" && b.choices ? b.choices[Number(b.mine.prediction)] : fmt(b.mine.prediction)} » (cote ${fmt(b.mine.odds)})${b.mine.payout != null ? `, gain ${b.mine.payout}` : ""}` }),
        );
      }
      if (canWager) {
        const stake = input({ type: "number", min: 1, max: 150, value: 10, inputmode: "numeric", required: true });
        const pred =
          b.kind === "libre"
            ? el("select", { required: true }, b.choices.map((c, i) => el("option", { value: String(i), text: c })))
            : input({ type: "number", min: 0, max: 20, step: 0.25, inputmode: "decimal", required: true, placeholder: "ex. 12,5" });
        parts.push(
          el("h2", { text: "Parier" }),
          formOf(
            async () => {
              const r = await run(() => act(`/bets/${b.id}/wager`, { prediction: Number(String(pred.value).replace(",", ".")), stake: Number(stake.value) }), "Mise placée");
              if (r) {
                ol.cache[viewKey(v)] = r.bet;
                if (ol.me) ol.me.balance = r.balance;
                actions.rerender();
              }
            },
            field(b.kind === "libre" ? "Ta réponse" : "Ta prédiction (sur 20)", pred),
            field("Mise (1 à 150 Scoins)", stake, `Solde : ${coins(me.balance)}`),
            el("button", { class: "btn primary", type: "submit", text: "Miser" }),
          ),
        );
      }
      if (b.status === "open" && b.kind === "note" && b.targetId === me.id) {
        parts.push(el("p", { class: "note-info", text: "Ta note sera envoyée automatiquement dès qu'elle sera publiée (et seulement elle)." }));
      }
      if (b.status === "open" && b.kind === "libre" && isCreator) {
        const choice = el("select", {}, b.choices.map((c, i) => el("option", { value: String(i), text: c })));
        parts.push(
          el("h2", { text: "Donner la réponse" }),
          formOf(
            async () => {
              if (!confirm("Régler le pari avec cette réponse ?")) return;
              if (await run(() => act(`/bets/${b.id}/resolve`, { choice: Number(choice.value) }), "Pari réglé")) await loadView(v).then(actions.rerender);
            },
            choice,
            el("button", { class: "btn primary", type: "submit", text: "Régler" }),
          ),
        );
      }
      if (b.status === "open" && isCreator && !b.reported) {
        parts.push(
          el("button", {
            class: "btn danger",
            type: "button",
            text: "Annuler le pari (tout le monde est remboursé)",
            on: {
              click: async () => {
                if (!confirm("Annuler ce pari ?")) return;
                if (await run(() => act(`/bets/${b.id}/cancel`), "Pari annulé")) await loadView(v).then(actions.rerender);
              },
            },
          }),
        );
      }
      if (b.wagers && b.wagers.length) {
        parts.push(
          el("h2", { text: "Mises" }),
          el(
            "ul",
            { class: "rows" },
            b.wagers.map((w) =>
              el(
                "li",
                { class: "row" },
                el("span", { class: "row-main" }, el("span", { class: "row-title", text: w.pseudo }), el("span", { class: "meta", text: `« ${b.kind === "libre" && b.choices ? b.choices[Number(w.prediction)] : fmt(w.prediction)} », mise ${w.stake}, cote ${fmt(w.odds)}` })),
                el("span", { class: "pill soft " + (w.payout > w.stake ? "g-high" : "g-low"), text: w.payout == null ? "—" : (w.payout > 0 ? "+" : "") + w.payout }),
              ),
            ),
          ),
        );
      } else if (b.status === "open") parts.push(el("p", { class: "meta", text: "Les prédictions des autres restent cachées jusqu'au résultat." }));
      return parts;
    }),
  );
}

function newBetScreen(v) {
  const groupKey = viewKey({ type: "group", id: v.id });
  const g = ol.cache[groupKey];
  const me = ol.me || {};
  const kind = el("select", {}, el("option", { value: "promo", text: "Stat de la promo (moyenne, min, max)" }), el("option", { value: "note", text: "La note d'un membre" }), el("option", { value: "libre", text: "Question libre" }));
  const evals = [];
  for (const m of (state.releve && state.releve.modules) || []) for (const e of m.evals) if (!(e.note && isReal(e.note.value))) evals.push({ m, e });
  const evalSel = el("select", {}, evals.length ? evals.map(({ m, e }, i) => el("option", { value: String(i), text: `${m.code} – ${e.desc}` })) : el("option", { value: "", text: "Aucune évaluation à venir dans ton relevé" }));
  const target = el("select", {}, ((g && g.members) || []).filter((x) => x.allowBets).map((x) => el("option", { value: String(x.id), text: x.pseudo + (x.id === me.id ? " (toi)" : "") })));
  const stat = el("select", {}, el("option", { value: "moy", text: "Moyenne de la promo" }), el("option", { value: "min", text: "Note la plus basse" }), el("option", { value: "max", text: "Meilleure note" }));
  const tol = el("select", {}, el("option", { value: "0.5", text: "±0,5" }), el("option", { value: "1", text: "±1", selected: true }), el("option", { value: "2", text: "±2" }));
  const question = input({ type: "text", minlength: 5, maxlength: 140, placeholder: "Qui arrive en retard demain ?" });
  const choices = el("textarea", { rows: 4, maxlength: 300, placeholder: "Un choix par ligne (2 à 6)" });
  const d = new Date(Date.now() + 2 * 86400000);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  const closes = input({ type: "datetime-local", value: d.toISOString().slice(0, 16), required: true });

  const noteFields = el("div", { class: "fields" }, field("Évaluation", evalSel, "Seulement celles pas encore notées dans ton relevé."), field("Tolérance", tol));
  const targetField = field("Sur la note de", target);
  const statField = field("Statistique", stat);
  const libreFields = el("div", { class: "fields" }, field("Question", question), field("Choix", choices));
  const sync = () => {
    const k = kind.value;
    noteFields.hidden = k === "libre";
    targetField.hidden = k !== "note";
    statField.hidden = k !== "promo";
    libreFields.hidden = k !== "libre";
  };
  kind.addEventListener("change", sync);
  sync();
  return el(
    "main",
    { class: "screen" },
    head("Nouveau pari", g ? g.name : ""),
    el("p", { class: "meta", text: me.create ? `Créations restantes : ${me.create.remaining}/${me.create.max} (recharge 12 h)` : "" }),
    formOf(
      async () => {
        const body = { groupId: v.id, kind: kind.value, closesAt: new Date(closes.value).getTime() };
        if (kind.value === "libre") {
          body.question = question.value.trim();
          body.choices = choices.value.split("\n").map((x) => x.trim()).filter(Boolean);
        } else {
          const pick = evals[Number(evalSel.value)];
          if (!pick) return toast("Choisis une évaluation", true);
          body.evalId = String(pick.e.id);
          body.moduleCode = pick.m.code;
          body.evalLabel = pick.e.desc.slice(0, 80);
          body.tolerance = Number(tol.value);
          if (kind.value === "note") body.targetId = Number(target.value);
          else body.stat = stat.value;
        }
        const r = await run(() => act("/bets", body), "Pari créé");
        if (r) {
          actions.back();
          await loadView({ type: "group", id: v.id });
          reload();
        }
      },
      field("Type", kind),
      targetField,
      statField,
      noteFields,
      libreFields,
      field("Fermeture des mises", closes),
      el("button", { class: "btn primary", type: "submit", text: "Créer le pari" }),
    ),
  );
}

// ---------------------------------------------------------------------------
// Casino
// ---------------------------------------------------------------------------

const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);

function rouletteScreen() {
  const amount = input({ type: "number", min: 1, max: 150, value: 5, inputmode: "numeric" });
  const number = input({ type: "number", min: 0, max: 36, value: 17, inputmode: "numeric" });
  const result = el("div", { class: "wheel", "aria-live": "polite" }, el("span", { class: "wheel-n", text: "?" }));
  let spinning = false;
  const spin = async (bet) => {
    if (spinning) return;
    spinning = true;
    result.className = "wheel spinning";
    const r = await run(() => act("/roulette/spin", { bets: [{ ...bet, amount: Number(amount.value) }] }));
    setTimeout(() => {
      spinning = false;
      if (!r) {
        result.className = "wheel";
        return;
      }
      result.className = "wheel " + (r.color || (r.number === 0 ? "green" : RED.has(r.number) ? "red" : "black"));
      result.firstChild.textContent = String(r.number);
      if (ol.me) ol.me.balance = r.balance;
      toast(r.payout > 0 ? `Gagné : +${r.payout} Scoins` : `Perdu (−${r.stake})`, r.payout === 0);
      bal.textContent = coins(r.balance);
    }, 900);
  };
  const bal = el("p", { class: "meta", text: coins(ol.me && ol.me.balance) });
  const b = (label, bet, cls) => el("button", { class: "btn chipbtn " + (cls || ""), type: "button", text: label, on: { click: () => spin(bet) } });
  return el(
    "main",
    { class: "screen" },
    head("Roulette", "Européenne, un seul zéro"),
    result,
    bal,
    field("Mise (1 à 150)", amount),
    el(
      "div",
      { class: "chips-grid" },
      b("Rouge ×2", { type: "red" }, "red"),
      b("Noir ×2", { type: "black" }, "black"),
      b("Pair ×2", { type: "even" }),
      b("Impair ×2", { type: "odd" }),
      b("1–18 ×2", { type: "low" }),
      b("19–36 ×2", { type: "high" }),
    ),
    el("div", { class: "two" }, field("Numéro (0–36)", number), el("button", { class: "btn primary", type: "button", text: "Sur ce numéro ×36", on: { click: () => spin({ type: "number", value: Number(number.value) }) } })),
  );
}

function cards(list, label) {
  return el(
    "div",
    { class: "hand", "aria-label": label },
    list.map((c) => el("span", { class: "card-pc" + (/[♥♦]/.test(c) ? " red" : "") + (c === "?" ? " back" : ""), text: c })),
  );
}

const OUTCOME = { win: "Gagné", lose: "Perdu", push: "Égalité", blackjack: "Blackjack !", bust: "Sauté" };

function blackjackScreen(v) {
  return el(
    "main",
    { class: "screen" },
    head("Blackjack", "La banque tire jusqu'à 17"),
    loadingOr(v, (d) => {
      const g = d.game;
      const setGame = (r) => {
        if (!r) return;
        ol.cache[viewKey(v)] = r;
        if (ol.me) ol.me.balance = r.balance;
        actions.rerender();
      };
      const parts = [];
      if (g) {
        parts.push(
          el("p", { class: "meta", text: "Banque" + (g.dealerValue != null ? ` : ${g.dealerValue}` : "") }),
          cards(g.dealer, "Cartes de la banque"),
          el("p", { class: "meta", text: `Toi : ${g.playerValue}` }),
          cards(g.player, "Tes cartes"),
        );
      }
      if (g && g.status === "playing") {
        parts.push(
          el(
            "div",
            { class: "actions-row" },
            el("button", { class: "btn primary", type: "button", text: "Carte", on: { click: async () => setGame(await run(() => act("/bj/solo/hit"))) } }),
            el("button", { class: "btn ghost", type: "button", text: "Rester", on: { click: async () => setGame(await run(() => act("/bj/solo/stand"))) } }),
            g.canDouble ? el("button", { class: "btn ghost", type: "button", text: "Doubler", on: { click: async () => setGame(await run(() => act("/bj/solo/double"))) } }) : null,
          ),
        );
      } else {
        if (g && g.outcome) parts.push(el("p", { class: "result-big", text: `${OUTCOME[g.outcome] || g.outcome}${g.payout ? ` : +${g.payout}` : ""}` }));
        const bet = input({ type: "number", min: 1, max: 150, value: 10, inputmode: "numeric" });
        parts.push(
          el("p", { class: "meta", text: "Solde : " + coins(d.balance) }),
          formOf(async () => setGame(await run(() => act("/bj/solo/start", { bet: Number(bet.value) }))), field("Mise", bet), el("button", { class: "btn primary", type: "submit", text: "Distribuer" })),
        );
      }
      return parts;
    }),
  );
}

let tableTimer = null;
function tableScreen(v) {
  clearInterval(tableTimer);
  tableTimer = setInterval(async () => {
    const top = state.stack[state.stack.length - 1];
    if (!top || top.type !== "table" || top.id !== v.id || document.hidden) return clearInterval(tableTimer);
    const before = JSON.stringify(ol.cache[viewKey(v)]);
    await loadView(v);
    if (JSON.stringify(ol.cache[viewKey(v)]) !== before) actions.rerender();
  }, 3000);
  return el(
    "main",
    { class: "screen" },
    head("Table de blackjack", "Jusqu'à 4 joueurs"),
    loadingOr(v, (t) => {
      const doAct = async (a, body) => {
        const r = await run(() => act(`/bj/tables/${t.id}/${a}`, body));
        if (r) {
          ol.cache[viewKey(v)] = r;
          actions.rerender();
        }
      };
      if (t.status !== "open") return el("p", { class: "meta", text: "Table fermée." });
      const mine = t.seats.find((x) => x.userId === t.me);
      const parts = [
        el("p", { class: "meta", text: "Banque" + (t.dealerValue != null ? ` : ${t.dealerValue}` : "") }),
        cards(t.dealer, "Cartes de la banque"),
        el(
          "ul",
          { class: "rows seats" },
          t.seats.map((x) =>
            el(
              "li",
              { class: "row" + (t.turnUserId === x.userId ? " is-turn" : "") },
              el("div", { class: "row-main" }, el("span", { class: "row-title", text: x.pseudo + (x.userId === t.me ? " (toi)" : "") }), el("span", { class: "meta", text: [x.bet ? `mise ${x.bet}` : "pas de mise", x.value != null ? `total ${x.value}` : null, x.outcome ? OUTCOME[x.outcome] || x.outcome : null].filter(Boolean).join(" · ") }), cards(x.cards, "Cartes de " + x.pseudo)),
            ),
          ),
        ),
      ];
      const row = [];
      if (!mine) row.push(el("button", { class: "btn primary", type: "button", text: "S'asseoir", on: { click: () => doAct("join") } }));
      else {
        if (t.phase === "betting" && !mine.bet) {
          const amt = input({ type: "number", min: 1, max: 150, value: 10, inputmode: "numeric" });
          parts.push(formOf(() => doAct("bet", { amount: Number(amt.value) }), field("Mise", amt), el("button", { class: "btn primary", type: "submit", text: "Miser" })));
        }
        if (t.phase === "betting") row.push(el("button", { class: "btn ghost", type: "button", text: "Distribuer", on: { click: () => doAct("deal") } }));
        if (t.phase === "playing" && t.turnUserId === t.me) {
          row.push(
            el("button", { class: "btn primary", type: "button", text: "Carte", on: { click: () => doAct("hit") } }),
            el("button", { class: "btn ghost", type: "button", text: "Rester", on: { click: () => doAct("stand") } }),
            mine.cards.length === 2 && !mine.doubled ? el("button", { class: "btn ghost", type: "button", text: "Doubler", on: { click: () => doAct("double") } }) : null,
          );
        }
        if (t.phase === "done") row.push(el("button", { class: "btn primary", type: "button", text: "Main suivante", on: { click: () => doAct("next") } }));
        row.push(el("button", { class: "btn ghost", type: "button", text: "Se lever", on: { click: () => doAct("leave") } }));
      }
      parts.push(el("div", { class: "actions-row" }, row));
      if (t.phase === "playing" && t.turnDeadline) parts.push(el("p", { class: "meta", text: "20 s par tour, sinon on reste automatiquement." }));
      return parts;
    }),
  );
}

// ---------------------------------------------------------------------------
// Amis, échanges, boutique, classement, activité
// ---------------------------------------------------------------------------

const seen = (ms) => (ms ? "vu " + new Date(ms).toLocaleString("fr-FR", { weekday: "short", hour: "2-digit", minute: "2-digit" }) : "jamais vu");

function friendsScreen(v) {
  const pseudo = input({ type: "text", minlength: 3, maxlength: 20, required: true, placeholder: "Pseudo" });
  const refresh = () => loadView(v).then(actions.rerender);
  return el(
    "main",
    { class: "screen" },
    head("Amis"),
    formOf(
      async () => {
        if (await run(() => act("/friends/request", { pseudo: pseudo.value.trim() }), "Demande envoyée")) {
          pseudo.value = "";
          refresh();
        }
      },
      pseudo,
      el("button", { class: "btn small", type: "submit", text: "Ajouter" }),
    ),
    loadingOr(v, (d) => [
      d.incoming.length
        ? [
            el("h2", { text: "Demandes reçues" }),
            el(
              "ul",
              { class: "rows" },
              d.incoming.map((x) => el("li", { class: "row" }, el("span", { class: "row-title", text: x.pseudo }), el("button", { class: "btn small", type: "button", text: "Accepter", on: { click: async () => (await run(() => act(`/friends/${x.id}/accept`), "Ami ajouté")) && refresh() } }))),
            ),
          ]
        : null,
      el("h2", { text: "Classement entre amis" }),
      el("ul", { class: "rows" }, d.board.map((x) => el("li", { class: "row" }, el("span", { class: "row-title", text: `${x.rank}. ${x.pseudo}` }), el("span", { class: "meta", text: coins(x.balance) })))),
      el("h2", { text: "Amis" }),
      d.friends.length
        ? el(
            "ul",
            { class: "rows" },
            d.friends.map((f) =>
              rowLink(
                (f.profile && f.profile.equippedEmoji ? f.profile.equippedEmoji + " " : "") + f.pseudo,
                [seen(f.lastSeen), f.profile ? `${f.profile.themes}/${f.profile.themesTotal} thèmes` : null].filter(Boolean).join(" · "),
                () => open({ type: "friend", id: f.id }),
              ),
            ),
          )
        : el("p", { class: "meta", text: "Pas encore d'amis." }),
      d.outgoing.length ? el("p", { class: "meta", text: "En attente : " + d.outgoing.map((x) => x.pseudo).join(", ") }) : null,
    ]),
  );
}

function friendScreen(v) {
  return el(
    "main",
    { class: "screen" },
    loadingOr(v, (f) => [
      head(f.pseudo, seen(f.lastSeen)),
      el(
        "dl",
        { class: "abs-stats" },
        el("div", {}, el("dt", { text: "Solde" }), el("dd", { text: String(f.balance) })),
        el("div", {}, el("dt", { text: "Paris gagnés" }), el("dd", { text: `${f.stats.wins}/${f.stats.bets}` })),
        el("div", {}, el("dt", { text: "Bilan" }), el("dd", { text: (f.stats.net > 0 ? "+" : "") + f.stats.net })),
      ),
      f.profile ? el("p", { class: "meta", text: `Collection : ${f.profile.themes}/${f.profile.themesTotal} thèmes, ${f.profile.secrets} secret(s). Thème : ${f.profile.equipped || "—"}` }) : null,
      el("button", {
        class: "btn danger",
        type: "button",
        text: "Retirer des amis",
        on: {
          click: async () => {
            if (confirm("Retirer " + f.pseudo + " ?") && (await run(() => act(`/friends/${f.id}/remove`), "Retiré"))) actions.back();
          },
        },
      }),
    ]),
  );
}

function themesText(list) {
  return list.map((id) => themeName(id).name).join(", ");
}

function tradesScreen(v) {
  const refresh = () => loadView(v).then(actions.rerender);
  const to = input({ type: "text", minlength: 3, maxlength: 20, required: true, placeholder: "Pseudo" });
  const giveCoins = input({ type: "number", min: 0, value: 0, inputmode: "numeric" });
  const wantCoins = input({ type: "number", min: 0, value: 0, inputmode: "numeric" });
  const mine = (ol.me && ol.me.shop) || [];
  const shopIds = Object.keys(SHOP_FALLBACK);
  const giveThemes = el("select", { class: "multi", multiple: true }, mine.map((id) => el("option", { value: id, text: themeName(id).name })));
  const wantThemes = el("select", { class: "multi", multiple: true }, shopIds.filter((id) => !mine.includes(id)).map((id) => el("option", { value: id, text: themeName(id).name })));
  const sel = (s) => [...s.selectedOptions].map((o) => o.value);
  return el(
    "main",
    { class: "screen" },
    head("Échanges", "Scoins et thèmes de la boutique"),
    loadingOr(v, (d) =>
      d.trades.length
        ? el(
            "ul",
            { class: "rows" },
            d.trades.map((t) => {
              const give = [t.giveCoins ? coins(t.giveCoins) : null, t.giveThemes.length ? themesText(t.giveThemes) : null].filter(Boolean).join(" + ") || "rien";
              const want = [t.wantCoins ? coins(t.wantCoins) : null, t.wantThemes.length ? themesText(t.wantThemes) : null].filter(Boolean).join(" + ") || "rien";
              const btns = [];
              if (t.status === "pending" && t.incoming) {
                btns.push(
                  el("button", { class: "btn small", type: "button", text: "Accepter", on: { click: async () => confirm("Accepter cet échange ?") && (await run(() => act(`/trades/${t.id}/accept`), "Échange fait")) && (refresh(), reload()) } }),
                  el("button", { class: "btn small ghost", type: "button", text: "Refuser", on: { click: async () => (await run(() => act(`/trades/${t.id}/decline`))) && refresh() } }),
                );
              }
              if (t.status === "pending" && !t.incoming) btns.push(el("button", { class: "btn small ghost", type: "button", text: "Annuler", on: { click: async () => (await run(() => act(`/trades/${t.id}/cancel`))) && refresh() } }));
              return el(
                "li",
                { class: "row trade" },
                el("div", { class: "row-main" }, el("span", { class: "row-title", text: t.incoming ? `${t.from} te propose` : `À ${t.to}` }), el("span", { class: "meta", text: `${t.incoming ? "Il donne" : "Tu donnes"} : ${give}` }), el("span", { class: "meta", text: `${t.incoming ? "Contre" : "Contre"} : ${want}` }), el("span", { class: "tag", text: { pending: "en attente", accepted: "accepté", declined: "refusé", cancelled: "annulé" }[t.status] || t.status })),
                el("div", { class: "btn-col" }, btns),
              );
            }),
          )
        : el("p", { class: "meta", text: "Aucun échange." }),
    ),
    el("h2", { text: "Proposer un échange" }),
    formOf(
      async () => {
        const r = await run(() => act("/trades", { to: to.value.trim(), giveCoins: Number(giveCoins.value) || 0, wantCoins: Number(wantCoins.value) || 0, giveThemes: sel(giveThemes), wantThemes: sel(wantThemes) }), "Proposition envoyée");
        if (r) refresh();
      },
      field("À", to),
      el("div", { class: "two" }, field("Tu donnes (Scoins)", giveCoins), field("Tu demandes (Scoins)", wantCoins)),
      mine.length ? field("Tes thèmes à donner", giveThemes) : null,
      field("Thèmes demandés", wantThemes),
      el("button", { class: "btn primary", type: "submit", text: "Proposer" }),
    ),
  );
}

function shopScreen() {
  const owned = new Set((ol.me && ol.me.shop) || []);
  const showNsfw = actions.nsfwVisible ? actions.nsfwVisible() : false;
  return el(
    "main",
    { class: "screen" },
    head("Boutique", "Solde : " + coins(ol.me && ol.me.balance)),
    el(
      "ul",
      { class: "rows" },
      Object.entries(SHOP_FALLBACK)
        .filter(([id]) => showNsfw || !themeName(id).nsfw)
        .map(([id, price]) => {
          const t = themeName(id);
          return el(
            "li",
            { class: "row" },
            el("span", { class: "row-main" }, el("span", { class: "row-title", text: `${t.emoji} ${t.name}` }), el("span", { class: "meta", text: (t.rarity || "") + (owned.has(id) ? " · à toi" : "") })),
            owned.has(id)
              ? el("button", { class: "btn small ghost", type: "button", text: "Équiper", on: { click: () => actions.equipTheme && actions.equipTheme(id) } })
              : el("button", {
                  class: "btn small",
                  type: "button",
                  text: `${price} Scoins`,
                  on: {
                    click: async () => {
                      if (!confirm(`Acheter ${t.name} pour ${price} Scoins ?`)) return;
                      const r = await run(() => act("/shop/buy", { themeId: id }), "Thème acheté");
                      if (r) {
                        ol.me = r;
                        if (actions.onOnlineMe) actions.onOnlineMe(r);
                        actions.rerender();
                      }
                    },
                  },
                }),
          );
        }),
    ),
  );
}

function leaderboardScreen(v) {
  return el(
    "main",
    { class: "screen" },
    head("Classement", "Instantané pris chaque nuit à minuit"),
    loadingOr(v, (d) => [
      d.me ? el("p", { class: "note-info", text: `Ton rang : ${d.me.rank} (${coins(d.me.balance)})` }) : null,
      d.rows.length ? el("ul", { class: "rows" }, d.rows.map((r) => el("li", { class: "row" + (ol.me && r.pseudo === ol.me.pseudo ? " is-me" : "") }, el("span", { class: "row-title", text: `${r.rank}. ${r.pseudo}` }), el("span", { class: "meta", text: coins(r.balance) })))) : el("p", { class: "meta", text: "Premier classement cette nuit." }),
    ]),
  );
}

const EVENT_TEXT = {
  bet_won: (p) => `Pari gagné : +${p.payout} — ${p.question}`,
  bet_lost: (p) => `Pari perdu (−${p.stake}) — ${p.question}, résultat ${p.result}`,
  bet_refund: (p) => `Mise remboursée (${p.stake}) — ${p.question}`,
  bet_cancelled: (p) => `Pari annulé par ${p.by}, ${p.stake} remboursés — ${p.question}`,
  bet_new: (p) => `Nouveau pari de ${p.by} : ${p.question}`,
  friend_request: (p) => `${p.from} veut t'ajouter en ami`,
  friend_accepted: (p) => `${p.by} a accepté ta demande d'ami`,
  trade_offer: (p) => `${p.from} te propose un échange`,
  trade_accepted: (p) => `${p.by} a accepté ton échange`,
  trade_declined: (p) => `${p.by} a refusé ton échange`,
  table_open: (p) => `${p.by} a ouvert une table de blackjack`,
};

function activityScreen(v) {
  return el(
    "main",
    { class: "screen" },
    head("Activité"),
    loadingOr(v, (d) =>
      d.events.length
        ? el("ul", { class: "rows" }, d.events.slice().reverse().map((e) => el("li", { class: "row" }, el("span", { class: "row-main" }, el("span", { class: "row-title", text: (EVENT_TEXT[e.type] || (() => e.type))(e.payload || {}) }), el("span", { class: "meta", text: dateTime(e.created) })))))
        : el("p", { class: "meta", text: "Rien pour l'instant." }),
    ),
  );
}

// ---------------------------------------------------------------------------
// Réglages : notifications, compte
// ---------------------------------------------------------------------------

const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const standalone = () => window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

async function pushStatus() {
  try {
    ol.push = await get("/api/push/status");
  } catch {
    ol.push = null;
  }
}

async function enablePush() {
  if (!pushSupported()) return toast(standalone() ? "Notifications non disponibles sur ce navigateur" : "Sur iPhone : ajoute d'abord le site à l'écran d'accueil (Partager → Sur l'écran d'accueil), puis ouvre-le depuis l'icône.", true);
  const perm = await Notification.requestPermission();
  if (perm !== "granted") return toast("Notifications refusées dans les réglages", true);
  const { key } = await get("/api/push/key");
  const reg = await navigator.serviceWorker.ready;
  const raw = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((key.length + 3) % 4)), (c) => c.charCodeAt(0));
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
  await run(() => post("/api/push/subscribe", sub.toJSON()), "Notifications activées");
  await pushStatus();
  actions.rerender();
}

async function disablePush() {
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) await sub.unsubscribe();
  } catch {
    /* rien */
  }
  await run(() => post("/api/push/unsubscribe", {}), "Notifications coupées, identifiants effacés du serveur");
  await pushStatus();
  actions.rerender();
}

async function enableNotesNotify() {
  const s = await session();
  const sealed = await vault.loadSealed(s.pub);
  if (!sealed) return toast("Reconnecte-toi en cochant « Rester connecté » d'abord", true);
  const r = await run(() => sealedPost("/api/push/notes/enable", "notify", { sealed }), "Notifications de notes activées");
  if (r) {
    await pushStatus();
    actions.rerender();
  }
}

async function disableNotesNotify() {
  const r = await run(() => post("/api/push/notes/disable", {}));
  if (r) toast(r.erased ? "Identifiants effacés du serveur" : "Rien n'était stocké sur le serveur");
  await pushStatus();
  actions.rerender();
}

function notifySettings() {
  const p = ol.push;
  const subscribed = p && p.subscribed;
  return el(
    "section",
    { class: "block" },
    el("h2", { text: "Notifications" }),
    !standalone() && /iPhone|iPad/.test(navigator.userAgent)
      ? el("p", { class: "note-info", text: "Sur iPhone, les notifications ne marchent que si le site est ajouté à l'écran d'accueil (bouton Partager → « Sur l'écran d'accueil »), puis ouvert depuis l'icône. iOS 16.4 minimum." })
      : null,
    el(
      "div",
      { class: "card prose" },
      el("p", { text: subscribed ? "Activées sur cet appareil : paris réglés, demandes d'ami, échanges." : "Reçois une notification quand un pari est réglé, qu'un ami t'ajoute ou te propose un échange (mode en ligne)." }),
      subscribed
        ? el(
            "div",
            { class: "actions-row" },
            el("button", { class: "btn ghost", type: "button", text: "Tester", on: { click: () => run(() => post("/api/push/test", {}), "Envoyée") } }),
            el("button", { class: "btn ghost", type: "button", text: "Couper", on: { click: disablePush } }),
          )
        : el("button", { class: "btn primary", type: "button", text: "Activer les notifications", on: { click: () => enablePush().catch((e) => toast(e.message || "Impossible", true)) } }),
    ),
    el("h2", { class: "sub", text: "Nouvelles notes, site fermé" }),
    el(
      "div",
      { class: "card prose" },
      el("p", { text: "Désactivé par défaut. Pour te prévenir d'une nouvelle note même quand le site est fermé, le serveur doit se connecter à ScoDoc à ta place, toutes les 30 minutes environ." }),
      el(
        "details",
        { class: "how" },
        el("summary", { text: "Ce que ça change, honnêtement" }),
        el("p", { text: "Ton identifiant et ton mot de passe de la fac sont alors stockés sur notre serveur, chiffrés deux fois : par une clé propre à ton compte, elle-même chiffrée par une clé maîtresse gardée dans les secrets du serveur. Personne ne peut les lire dans la base de données seule." }),
        el("p", { text: "Mais quelqu'un qui prendrait le contrôle du compte Cloudflare du serveur pourrait les déchiffrer. Sans cette option, ce risque n'existe pas." }),
        el("p", { text: "Pour tes notes, le serveur ne garde que des empreintes (impossibles à relire) des notes déjà vues, pour savoir lesquelles sont nouvelles. La notification dit seulement le module, jamais la note." }),
        el("p", { text: "Tu peux tout effacer à tout moment avec le bouton ci-dessous. Si ton mot de passe change, tout est effacé automatiquement." }),
      ),
      !subscribed
        ? el("p", { class: "meta", text: "Active d'abord les notifications ci-dessus." })
        : p.notesNotify
          ? el("button", { class: "btn danger", type: "button", text: "Effacer mes identifiants du serveur", on: { click: disableNotesNotify } })
          : el("button", {
              class: "btn ghost",
              type: "button",
              text: "Activer (j'ai compris)",
              on: { click: () => confirm("Stocker tes identifiants chiffrés sur le serveur pour les notifications de notes ?") && enableNotesNotify() },
            }),
    ),
  );
}

function accountSettings() {
  if (!ol.linked) return null;
  return el(
    "section",
    { class: "block" },
    el("h2", { text: "Compte en ligne" }),
    el(
      "div",
      { class: "card prose" },
      el("p", { text: `Connecté en tant que ${ol.me ? ol.me.pseudo : "?"}.` }),
      el(
        "div",
        { class: "actions-row" },
        el("button", {
          class: "btn ghost",
          type: "button",
          text: "Délier ce téléphone",
          on: {
            click: async () => {
              if (!confirm("Délier ce téléphone ? Tu pourras le relier avec ton code de récupération.")) return;
              if (await run(() => post("/api/online/unlink", {}), "Téléphone délié")) {
                ol.linked = false;
                ol.me = null;
                actions.rerender();
              }
            },
          },
        }),
      ),
      el("button", {
        class: "btn danger",
        type: "button",
        text: "Supprimer mon compte en ligne",
        on: {
          click: async () => {
            const w = prompt("Tout sera effacé : compte, Scoins, paris, amis, échanges, thèmes achetés, quêtes, notifications et identifiants stockés. Tape SUPPRIMER pour confirmer.");
            if (w !== "SUPPRIMER") return;
            if (await run(() => post("/api/online/delete", { confirm: "SUPPRIMER" }), "Compte supprimé, tout a été effacé")) {
              ol.linked = false;
              ol.me = null;
              await pushStatus();
              actions.rerender();
            }
          },
        },
      }),
    ),
  );
}

function adminInfo() {
  if (!ol.push || !ol.push.device) return null;
  return el(
    "details",
    { class: "how" },
    el("summary", { text: "Avancé" }),
    el("p", { class: "meta", text: "Identifiant anonyme de cet appareil (pour recevoir les alertes de sécurité du serveur, à mettre dans le secret ADMIN_PUBS) :" }),
    el("p", { class: "code-box small", text: ol.push.device }),
  );
}

// ---------------------------------------------------------------------------
// Enregistrement auprès de l'appli
// ---------------------------------------------------------------------------

registry.tabs.push({
  id: "online",
  label: "En ligne",
  screen: homeScreen,
  badge: () => (ol.quests ? ol.quests.daily.filter((q) => q.done && !q.claimed).length + (ol.quests.weekly.done && !ol.quests.weekly.claimed ? 1 : 0) : 0) || (ol.me && ol.me.dailyAvailable ? 1 : 0),
});
registry.settings.push(() => [notifySettings(), accountSettings(), adminInfo()]);
Object.assign(registry.views, {
  group: groupScreen,
  bet: betScreen,
  newbet: newBetScreen,
  roulette: rouletteScreen,
  blackjack: blackjackScreen,
  table: tableScreen,
  friends: friendsScreen,
  friend: friendScreen,
  trades: tradesScreen,
  shop: shopScreen,
  leaderboard: leaderboardScreen,
  activity: activityScreen,
});

const prevOnReleve = actions.onReleve;
actions.onReleve = (r) => {
  if (prevOnReleve) prevOnReleve(r);
  autoReport(r);
};
const prevBoot = actions.onBoot;
actions.onBoot = async () => {
  if (prevBoot) prevBoot();
  await Promise.all([loadMe(), pushStatus()]);
  ol.checked = true;
  if (location.hash === "#online") state.tab = "online";
  actions.rerender();
};
actions.online = ol;
