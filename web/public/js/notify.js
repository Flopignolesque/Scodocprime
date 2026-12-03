// Notifications : abonnement web push de l'appareil + option « nouvelles notes, site fermé » (désactivée par défaut).

import { get, post, sealedPost, session } from "./api.js";
import { el } from "./dom.js";
import { actions, registry } from "./state.js";
import * as vault from "./vault.js";

const nt = { push: null }; // { subscribed, notesNotify, device }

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

const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const standalone = () => window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

async function pushStatus() {
  try {
    nt.push = await get("/api/push/status");
  } catch {
    nt.push = null;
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
  const p = nt.push;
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
      el("p", { text: subscribed ? "Activées sur cet appareil." : "Autorise les notifications sur cet appareil (nécessaire pour l'option ci-dessous)." }),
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

function adminInfo() {
  if (!nt.push || !nt.push.device) return null;
  return el(
    "details",
    { class: "how" },
    el("summary", { text: "Avancé" }),
    el("p", { class: "meta", text: "Identifiant anonyme de cet appareil (pour recevoir les alertes de sécurité du serveur, à mettre dans le secret ADMIN_PUBS) :" }),
    el("p", { class: "code-box small", text: nt.push.device }),
  );
}

registry.settings.push(() => [notifySettings(), adminInfo()]);

const prevBoot = actions.onBoot;
actions.onBoot = async () => {
  if (prevBoot) await prevBoot();
  await pushStatus();
  actions.rerender();
};
