// Faux ScoDoc étudiant + faux CAS, pour tester le Worker auth sans toucher aux vrais serveurs.
// Le Worker auth (mode test) envoie vers 127.0.0.1 les requêtes destinées aux VRAIS noms d'hôtes ;
// ces faux serveurs répondent donc avec des URL réelles (https://authc.univ-toulouse.fr/…).

import http from "node:http";

export const SCODOC = "https://scodocetudiant.iut-blagnac.fr";
export const CAS = "https://authc.univ-toulouse.fr";
export const XSS = `<img src=x onerror="window.__xss=1">"><script>window.__xss=2</script>`;

export function createFake({ user, pass }) {
  const state = {
    user,
    pass,
    mode: "normal", // normal | evil-redirect | evil-form-action | http-downgrade | slow
    log: [], // { host, method, path, body, headers }
    sessions: new Set(),
    tickets: new Set(),
    xss: false,
    extraNote: false, // une nouvelle note publiée (test des notifications « site fermé »)
  };

  const readBody = (req) =>
    new Promise((resolve) => {
      let b = "";
      req.on("data", (d) => (b += d));
      req.on("end", () => resolve(b));
    });

  function releve() {
    const title = state.xss ? XSS : "Développement efficace";
    return {
      relevé: {
        etudiant: { nomprenom: state.xss ? XSS : "Camille Test" },
        formation: { titre: "BUT Informatique" },
        semestre: {
          numero: 3,
          annee_universitaire: "2026-2027",
          notes: { value: "13.42", min: "6.10", max: "17.80", moy: "11.95" },
          rang: { value: 12, total: 98 },
          absences: { injustifie: 2, total: 5, metrique: "1/2 j." },
          ECTS: { acquis: 18, total: 30 },
        },
        ues: {
          "UE3.1": { titre: "Réaliser", color: "#B80004", moyenne: { value: "14.20", rang: 9, total: 98 }, ressources: { "R3.01": { coef: 12, moyenne: "15" } }, saes: {} },
          "UE3.2": { titre: state.xss ? XSS : "Optimiser", color: "javascript:alert(1)", moyenne: { value: "9.80" }, ressources: {}, saes: {} },
        },
        ressources: {
          "R3.01": {
            id: 501,
            titre: title,
            evaluations: [
              { id: 9001, description: state.xss ? XSS : "DS1", date: "2026-11-20", coef: "2", note: { value: "15.5", min: "4", max: "19", moy: "12.1" } },
              { id: 9002, description: "TP noté", date: "2026-11-28", coef: "1", note: { value: "~" } },
              ...(state.extraNote ? [{ id: 9003, description: "Partiel", date: "2026-12-02", coef: "3", note: { value: "17.25" } }] : []),
            ],
          },
        },
        saes: {
          "SAÉ3.01": { id: 777, titre: "Projet", evaluations: [{ id: 9100, description: "Soutenance", date: "2026-12-01", coef: "1", note: { value: "8" } }] },
        },
      },
      absences: [{ date: "2026-11-02", debut: 8, fin: 10, matiere: "501", statut: "absent", justifie: false }],
    };
  }

  const scodoc = http.createServer(async (req, res) => {
    const body = await readBody(req);
    state.log.push({ host: "scodoc", method: req.method, path: req.url, body, headers: req.headers });
    const url = new URL(req.url, SCODOC);
    const cookie = req.headers.cookie || "";
    const sid = (cookie.match(/PHPSESSID=([a-z0-9]+)/) || [])[1];
    const logged = sid && state.sessions.has(sid);

    if (url.pathname === "/services/doAuth.php") {
      const ticket = url.searchParams.get("ticket");
      if (ticket && state.tickets.has(ticket)) {
        state.tickets.delete(ticket);
        const s = Math.random().toString(36).slice(2);
        state.sessions.add(s);
        res.writeHead(302, { "Set-Cookie": `PHPSESSID=${s}; Path=/; Secure; HttpOnly`, Location: url.searchParams.get("href") || "/" });
        return res.end();
      }
      const service = `${SCODOC}/services/doAuth.php?href=${encodeURIComponent(SCODOC + "/")}`;
      let loc = `${CAS}/login?service=${encodeURIComponent(service)}`;
      if (state.mode === "evil-redirect") loc = `https://evil.example.com/login?service=${encodeURIComponent(service)}`;
      if (state.mode === "http-downgrade") loc = `http://authc.univ-toulouse.fr/login?service=${encodeURIComponent(service)}`;
      res.writeHead(302, { Location: loc });
      return res.end();
    }
    if (url.pathname === "/services/data.php") {
      res.setHeader("content-type", "application/json");
      if (!logged) return res.end(JSON.stringify({ redirect: "/services/doAuth.php?href=" + encodeURIComponent(SCODOC + "/") }));
      const q = url.searchParams.get("q");
      if (q === "semestresEtudiant") return res.end(JSON.stringify([{ formsemestre_id: 1201, titre_num: "BUT Info S3", annee_scolaire: "2026" }, { formsemestre_id: 1100, titre_num: "BUT Info S2" }]));
      if (q === "relevéEtudiant") return res.end(JSON.stringify(releve()));
      if (q === "listeNotes") {
        const ev = url.searchParams.get("eval");
        if (ev === "9100") return res.end(JSON.stringify(["too low"]));
        return res.end(JSON.stringify(["15.5", "12", "12.5", "8", "19", "4", "11,25", "ABS"]));
      }
      return res.end(JSON.stringify({ erreur: "inconnu" }));
    }
    res.writeHead(404);
    res.end();
  });

  const loginPage = (service) => {
    const action = state.mode === "evil-form-action" ? `${SCODOC}/steal` : `/login?service=${encodeURIComponent(service)}`;
    return `<!doctype html><html><body><form method="post" action="${action.replace(/&/g, "&amp;")}">
      <input type="text" name="username"><input type="password" name="password">
      <input type="hidden" name="execution" value="e1s1"><input type="hidden" name="_eventId" value="submit">
      <button type="submit" name="submit" value="LOGIN">Se connecter</button></form></body></html>`;
  };

  const cas = http.createServer(async (req, res) => {
    const body = await readBody(req);
    state.log.push({ host: "cas", method: req.method, path: req.url, body, headers: req.headers });
    const url = new URL(req.url, CAS);
    if (url.pathname !== "/login") {
      res.writeHead(404);
      return res.end();
    }
    const service = url.searchParams.get("service") || "";
    if (req.method === "POST") {
      const f = new URLSearchParams(body);
      if (f.get("username") === state.user && f.get("password") === state.pass && f.get("execution") === "e1s1") {
        const t = "ST-" + Math.random().toString(36).slice(2);
        state.tickets.add(t);
        res.writeHead(302, { Location: service + (service.includes("?") ? "&" : "?") + "ticket=" + t, "Set-Cookie": "TGC=abc; Path=/; Secure; HttpOnly" });
        return res.end();
      }
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(loginPage(service));
  });

  return {
    state,
    async start(pScodoc, pCas) {
      await new Promise((r) => scodoc.listen(pScodoc, "127.0.0.1", r));
      await new Promise((r) => cas.listen(pCas, "127.0.0.1", r));
    },
    async stop() {
      scodoc.closeAllConnections?.();
      cas.closeAllConnections?.();
      await new Promise((r) => scodoc.close(r));
      await new Promise((r) => cas.close(r));
    },
  };
}
