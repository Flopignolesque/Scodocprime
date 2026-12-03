# ScoDoc Prime Web — plan (PWA iPhone)

## Contexte
Les potes sur iPhone n'ont pas l'appli Android. On fait un site installable (PWA, iOS 16.4+ pour le web push) qui reprend :
notes + simulateur + courbe + absences, tout le mode en ligne (même compte que l'appli via le code de récupération),
puis thèmes + gacha. Le navigateur ne peut pas lire scodocetudiant (CORS) : les notes passent par notre serveur.
Sécurité = priorité absolue (exigences 1 à 11 du message, toutes reprises ci-dessous).

Faits établis en lisant le code :
- `ios/ScoDocPrime.js` : login CAS manuel (redirections suivies à la main, cookies par saut, `findForm`, `login`,
  `getData` sur `services/data.php?q=semestresEtudiant|relevéEtudiant`, `summarize`). On le porte tel quel dans le Worker auth.
- `app/.../data/Models.kt` : parsing complet du relevé (UE, ressources, SAÉ, absences détaillées `parseAbs`, ECTS).
  `ScodocClient.listeNotes` (`q=listeNotes&eval=`) sert à la courbe/distribution.
- `server/` (Worker `scodocprime-paris` + D1) : compte = pseudo + `token_hash`, le **code de récupération = le jeton Bearer**
  (`Online.kt:334`). Routes dans `route()` (`server/src/index.js:1095`). Pas de quêtes aujourd'hui.
- Gacha : 100 % local dans l'appli (`ui/Gacha.kt`, `Prefs.owned()`), seul un résumé part au serveur (`/me/profile`).
- CI : `.github/workflows/build.yml` se déclenche à chaque push (toute branche), actions non figées par SHA.
- Ce conteneur ne joint pas scodocetudiant ni le CAS : tests avec un **faux CAS** local ; essai réel par toi sur iPhone.
- CAS = `authc.univ-toulouse.fr` (donné par toi). Adresse du site : sous-domaine workers.dev existant.

## Architecture (3 Workers, même compte Cloudflare)
```
iPhone (PWA) ──HTTPS──▶ scodocprime-web   (assets statiques + passerelle, cookie de session, CSRF, en-têtes)
                           ├─ service binding ─▶ scodocprime-auth  (seul à parler au CAS/ScoDoc, clé privée ECDH, D1 « auth » séparée)
                           └─ service binding ─▶ scodocprime-paris (existant, + route interne pour sessions web, + quêtes)
```
- `web/` : site (HTML/CSS/JS vanilla, zéro dépendance, aucun CDN), service worker, manifest. Le Worker `web` sert les fichiers
  et relaie `/api/notes/*` → auth et `/api/online/*` → paris. Il ne voit jamais le mot de passe en clair (enveloppe ECDH déchiffrable
  seulement par auth).
- `auth/` : Worker séparé. N'a **pas** de route publique (`workers_dev = false`), joignable uniquement par service binding.
  Sa propre base D1 `scodocprime-auth` (vide par défaut), séparée de celle des paris.
- `server/` (paris) : inchangé pour l'appli Android ; ajouts : sessions web, quêtes, suppression de compte complète.

## Étape 1 — Auth sécurisée + notes
**Crypto du mot de passe (exig. 1, 3)**
- Clé ECDH P-256 du serveur : privée en secret Worker `AUTH_ECDH_PRIV` (JWK), publique servie par `/api/notes/pubkey` (+ `kid` pour rotation).
- Navigateur : paire éphémère ECDH → HKDF-SHA256 → AES-256-GCM. Clair = `{user, pass, ts, nonce}` ; AAD = `kid|purpose|sessionId`.
- Auth vérifie `|now - ts| ≤ 120 s` et que le nonce (128 bits) n'a jamais servi : nonces stockés 2 min en D1 auth (`INSERT` unique, purge cron).
- Après un login réussi, auth renvoie un **blob scellé** `S = AES-GCM(K_seal, {user, pass}, AAD = sessionId)` (K_seal en secret Worker).
  Le navigateur range seulement `S`, re-chiffré par une clé AES-GCM **non exportable** dans IndexedDB.
  Chaque rafraîchissement envoie `S` dans une nouvelle enveloppe ECDH (ts + nonce neufs) → le rejeu reste bloqué, et `S` volé
  sans le cookie de session ne sert à rien (AAD = sessionId).
- Rien n'est écrit côté serveur par défaut (ni mot de passe, ni notes).

**Worker auth (exig. 2, 7)**
- `safeFetch(url)` : HTTPS obligatoire, hôte ∈ {`scodocetudiant.iut-blagnac.fr`, `authc.univ-toulouse.fr`}, `redirect: "manual"`,
  chaque saut revérifié, 15 redirections max, timeout. Tout autre hôte → arrêt, mot de passe jamais envoyé.
- Port de `request/findForm/login/getData/summarize` depuis `ios/ScoDocPrime.js` ; le mot de passe n'est posté que si la page
  **et** l'action du formulaire sont sur `authc.univ-toulouse.fr`.
- Bocal de cookies = variable locale à la requête, jamais persistée. Mot de passe effacé (référence mise à `null`, octets
  de déchiffrement remplis de zéros) dès le POST fait. Limite honnête : JS ne garantit pas l'effacement des chaînes en mémoire.
- Réponse = relevé résumé (même format que `Models.kt` : UE, modules, évaluations, absences, ECTS, rang) + `listeNotes` à la demande.
- `[observability] enabled = false`, aucun `console.*` dans auth, `logpush` off, erreurs génériques (« Connexion impossible »).
- Limites : 5 essais/10 min par IP, 5 par identifiant (empreinte HMAC de l'identifiant, pas l'identifiant), 30/h global par session.
  Pic d'échecs (> 20 échecs/10 min) → alerte web push à l'admin (toi) + compteur visible dans une route admin protégée.

**Worker web (exig. 5, 6)**
- Session : cookie `__Host-sid` (HttpOnly; Secure; SameSite=Strict; Path=/), 256 bits aléatoires, stocké haché (D1 paris, table
  `web_sessions`), 30 jours glissants. Jamais de jeton en localStorage.
- Anti-CSRF : toute requête non-GET exige l'en-tête `X-CSRF` = jeton lié à la session (renvoyé par `/api/session`), plus
  vérification `Origin` = site et `Sec-Fetch-Site: same-origin`.
- En-têtes sur tout : `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:;
  connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; require-trusted-types-for 'script'`,
  `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
  `X-Content-Type-Options: nosniff`, `Permissions-Policy` minimal, `Cross-Origin-Opener-Policy: same-origin`.
- Front : helper `el(tag, props, ...children)` qui n'utilise que `textContent`/`setAttribute` sur liste blanche ; règle de lint
  (grep en CI) qui refuse `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `new Function`.

**Écrans** : connexion (identifiant + mot de passe, case « rester connecté »), accueil notes (moyenne, rang, UE, dernières notes,
nouveautés), détail module, réglages (se déconnecter, tout effacer). PWA : manifest, icônes, service worker (cache des assets seulement,
**jamais** des réponses `/api`).

## Étape 2 — Simulateur, courbe, absences
- Simulateur : notes hypothétiques par évaluation → moyennes module/UE/générale recalculées côté navigateur (coefs du relevé).
- Courbe : distribution de la promo via `listeNotes` (SVG dessiné à la main, pas de lib), position de l'étudiant.
- Absences : liste détaillée (logique `parseAbs` de `Models.kt`), totaux justifiés/injustifiés.
- Données gardées seulement en mémoire + cache local chiffré (même clé IndexedDB non exportable) pour l'affichage hors ligne.

## Étape 3 — Mode en ligne
- Lier le compte : saisie du code de récupération une fois → le Worker web appelle paris (`/internal/web-login`, accessible seulement
  par service binding) qui crée une session web liée au `user_id`. Le code n'est jamais stocké dans le navigateur.
  Création de compte possible depuis le site (même `register`).
- Le Worker web ajoute `X-Internal-User` uniquement sur l'appel service binding ; paris ne l'accepte que via la binding
  (secret partagé `INTERNAL_KEY` en plus), jamais depuis Internet.
- Écrans : Scoins + bonus quotidien, groupes, paris (créer, miser, signaler, trancher, annuler), roulette, blackjack solo/table,
  classement, amis, échanges, boutique.
- **Quêtes (nouveau, serveur + site)** : quêtes quotidiennes/hebdo tirées côté serveur (ex. « miser sur 2 paris », « jouer 3 mains
  de blackjack », « se connecter 5 jours »), progression calculée à partir des actions déjà enregistrées, récompense en Scoins
  réclamée une fois (garde SQL `GUARD`). Migration `0003_quests.sql`. L'appli Android ne les montrera qu'après sa mise à jour.
- Web push (iOS 16.4+, installé à l'écran d'accueil) : VAPID + chiffrement RFC 8291 en WebCrypto pur. Abonnements en D1 paris
  (endpoint + clés, rien d'autre). Événements : pari réglé, demande d'ami, échange reçu.
- **Suppression de compte (exig. 9)** : route qui efface user, membres, mises, signalements, events, échanges, amis, boutique,
  sessions web, abonnements push, quêtes, et côté auth tout ce qui est lié à la session (identifiants, empreintes).

## Étape 4 — Thèmes + gacha
- Thèmes Commun/Rare/Épique en CSS (variables + décor), repris de `ui/Themes.kt`. Légendaires/Secrets en version simplifiée
  d'abord (palette + 1 animation CSS/canvas), enrichis ensuite.
- Gacha : mêmes règles que `ui/Gacha.kt` (pas de doublons, garantie, ON FIRE), état local (IndexedDB) comme sur Android.
  Thèmes de la boutique = ceux du serveur (`owned_shop`). Résumé envoyé à `/me/profile` comme l'appli.

## Option « notifications site fermé » (exig. 4) — étape 1 côté serveur, interface en étape 3
- Désactivée par défaut ; écran d'explication clair (ce qui est stocké, où, risques, comment l'effacer).
- Activée : identifiants chiffrés **en enveloppe** dans D1 auth : DEK aléatoire par compte (AES-256-GCM) chiffre `{user, pass}`,
  AAD = identifiant du compte ; la DEK est chiffrée par la clé maîtresse `AUTH_MASTER_KEY_v{n}` (secret Worker). Rotation : nouvelle
  version de clé, re-chiffrement des DEK par un cron, l'ancienne retirée ensuite.
- Notes vues : seulement `HMAC(K_notes, evalId|note)` (HMAC et pas SHA-256 nu, car une note se devine en 2000 essais).
- Cron toutes les 30 min dans auth : login, comparaison des empreintes, push « nouvelle note en R2.01 » (sans la valeur).
- Bouton « effacer mes identifiants du serveur » (suppression immédiate de la ligne + DEK).

## Chaîne d'outils, CI, déploiement (exig. 8)
- Zéro dépendance npm à l'exécution. `wrangler` reste en devDependency figée, avec lockfile.
- Nouveau workflow `.github/workflows/web.yml` (et mise à jour de `build.yml`) : toutes les actions figées par SHA de commit,
  `permissions` minimales par job, déploiement uniquement depuis la branche dédiée puis `main`.
- Jeton Cloudflare de déploiement **nouveau et minimal** : Workers Scripts:Edit + D1:Edit sur le compte, rien d'autre ;
  c'est toi qui le crées et le mets en secret GitHub (`CLOUDFLARE_API_TOKEN`) — je te donne la procédure, je ne le vois jamais.
- Secrets Worker (`AUTH_ECDH_PRIV`, `K_seal`, `AUTH_MASTER_KEY_v1`, `K_notes`, `INTERNAL_KEY`, VAPID) : générés **dans la CI** au
  premier déploiement s'ils manquent (`wrangler secret put` depuis un script qui ne les affiche jamais), jamais dans le repo ni le chat.
- Branche : `claude/beautiful-lovelace-m8q5sc`. URL du site donnée à la fin de chaque étape.

## Tests (exig. 10) — `npm test` lance tout en local (`wrangler dev` + faux CAS)
- Faux CAS + faux ScoDoc (serveur Node local) qui imitent redirections, formulaire, cookies, relevé.
- **Non-fuite** : mot de passe canari `CANARI-<aléa>` utilisé pour login, rafraîchissement, option notifications activée puis effacée ;
  on vérifie qu'il n'apparaît dans **aucune** réponse HTTP (corps + en-têtes), **aucun** log capturé de `wrangler dev`,
  **aucune** ligne des bases D1 (dump SQL complet des 2 bases), aucun fichier de cache. Idem pour l'identifiant en clair dans D1.
- Liste blanche : faux CAS qui redirige vers un hôte non autorisé → requête refusée, mot de passe jamais envoyé.
- Rejeu : même enveloppe envoyée deux fois → 2e refusée ; `ts` trop vieux / futur → refusé.
- CSRF : requête sans `X-CSRF`, avec mauvais jeton, avec `Origin` étranger → 403.
- XSS : pseudo et question de pari `<img src=x onerror=…>` / `"><script>` → test navigateur (Playwright préinstallé) qui charge
  les écrans et vérifie qu'aucun script ne s'exécute et que le texte s'affiche littéralement ; vérif de la CSP et des en-têtes.
- Cookie : attributs exacts ; aucun jeton dans localStorage/sessionStorage.
- Suppression de compte : après effacement, plus aucune ligne liée dans les 2 bases.
- Tests existants `server/test.mjs` toujours verts.

## Fin de mission (exig. 11)
`/security-review` complet sur la branche, corrections, puis liste honnête des risques restants. Déjà prévus :
- Le JS est servi par notre serveur : si le compte Cloudflare ou GitHub est compromis, un attaquant peut servir un JS qui vole
  le mot de passe à la saisie. Le chiffrement ECDH protège le transport et les logs, pas contre ça.
- Le Worker auth voit forcément le mot de passe en clair le temps du login (il le poste au CAS) ; Cloudflare l'exécute.
- Option notifications activée : clé maîtresse et données dans le même compte Cloudflare → compromission du compte = identifiants lisibles.
- Toutes les connexions CAS partent des IP Cloudflare : la fac peut les bloquer ou les trouver suspectes.
- L'effacement mémoire en JS n'est pas garanti.

## Vérification par étape
1. `npm test` (unitaires + intégration faux CAS + non-fuite + attaques) vert en local.
2. Push → CI déploie → je vérifie en ligne : en-têtes (curl), page qui charge, `/api` refuse sans CSRF.
3. Toi : test réel sur iPhone avec ton compte fac (je ne peux pas joindre le CAS depuis ici).
