// Tableau de bord — l'apparence « Cadran » : la veille, et la maison qui écoute.
//
// La veille : quand Cadran est choisi, l'écran de veille de la tablette
// (start.js : showSaver, hideSaver) est un écran du moteur, dans #cadran :
// la même scène que l'accueil sans ses commandes, et de minuit à 6 h 50 une
// constellation (une étoile par lampe, celles qui brillent sont allumées).
// Le premier contact réveille sans rien commander, comme la veille du
// tableau de bord ; le contenu se décale chaque minute pour ne pas marquer
// l'écran. L'accueil n'a pas besoin d'être monté : la veille le monte, et le
// rend au réveil (tableau complet, agenda…).
//
// La maison écoute : sous l'accueil Cadran, le micro (voix.js) n'ouvre plus
// Assist ; l'accueil s'efface, des ondes partent de la maison, puis viennent
// ce qu'elle a compris et sa réponse, et tout revient au calme. Le bloc
// `D.ecoute` suit les états de la voix (setVoiceState) et ses phrases
// (assistSay, account.js).
//
// Une extension du moteur (cadranMoteur.etendre, cadran.js) et des données
// (cadranHub, cadran-donnees.js).
"use strict";

const cadranVeille = (() => {
  "use strict";
  let o = null; // les outils du moteur

  // ---------- la veille ----------
  // De minuit à 6 h 50, la nuit profonde : l'écran ne doit plus éclairer la pièce.
  const NUIT = [0, 6 + 50 / 60];
  const nuitProfonde = (t) => t >= NUIT[0] && t < NUIT[1];
  // Le fond de la nuit profonde, plus sombre que la nuit de l'accueil ; et celui d'un soir de veille
  // quand le thème clair est imposé (une veille ne doit pas éclairer une pièce sombre).
  const FOND_NUIT = ["oklch(0.105 0.014 262)", "oklch(0.125 0.018 266)", "oklch(0.15 0.022 262)"];
  const FOND_SOIR = ["oklch(0.155 0.022 262)", "oklch(0.2 0.03 268)", "oklch(0.275 0.045 262)"];
  const REVEIL_MS = 700, REVEIL_CALME_MS = 300;

  // L'état de la veille : montrée, en train de se réveiller (la vague), l'écran qu'elle a pris.
  const V = { on: false, reveil: false, reste: true, pourVeille: false, avant: null, minuterie: 0, fantome: null, nuit: null };

  /** Quelques pixels de décalage, différents chaque minute : rien ne reste au même endroit des heures. */
  function decalage(minute) {
    const m = Math.max(0, Math.round(minute));
    return [((m * 7) % 25) - 12, ((m * 5) % 19) - 9];
  }

  /** Les cases des pièces dans la silhouette de la maison (repère 1000 × 560) : une rangée par étage,
   *  le grenier sous le toit quand il y a beaucoup de pièces. Rend [x, y, l, h] dans l'ordre reçu. */
  function cases(n) {
    if (n <= 0) return [];
    const RANGS = {
      grenier: [330, 112, 340, 100],
      haut: [190, 244, 620, 112],
      bas: [190, 382, 620, 118],
      seul: [190, 300, 620, 140],
    };
    let rangs;
    if (n <= 4) rangs = [["seul", n]];
    else if (n <= 8) rangs = [["haut", Math.floor(n / 2)], ["bas", n - Math.floor(n / 2)]];
    else {
      const g = Math.min(3, Math.floor(n / 5)), reste = n - g;
      rangs = [["grenier", g], ["haut", Math.floor(reste / 2)], ["bas", reste - Math.floor(reste / 2)]];
    }
    const out = [];
    for (const [nom, k] of rangs) {
      const [x, y, l, hh] = RANGS[nom], pas = l / k;
      for (let i = 0; i < k; i++) out.push([Math.round(x + i * pas + 5), y, Math.round(pas - 10), hh]);
    }
    return out;
  }

  /** Les étoiles d'une pièce dans sa case : au plus 6, un tirage fixe par pièce (le dessin ne bouge pas d'une minute à l'autre). */
  function etoiles(z, lampes, k) {
    const [x, y, l, hh] = z, m = Math.min(lampes.length, 6);
    let g = 11 + k * 7;
    const alea = () => (g = (g * 16807) % 2147483647) / 2147483647;
    return lampes.slice(0, m).map((v, i) => [
      +(x + l * (m === 1 ? 0.5 : 0.14 + (0.72 * i) / (m - 1)) + (alea() - 0.5) * 10).toFixed(1),
      +(y + hh * (m === 1 ? 0.34 : (i % 2 ? 0.5 : 0.18) + (alea() - 0.5) * 0.16)).toFixed(1),
      v.niveau > 0,
    ]);
  }

  /** Ce que dit la veille de nuit. */
  function motsNuit(d) {
    const pieces = d.pieces.filter((p) => p.lampes.some((l) => l.niveau > 0));
    const n = d.pieces.reduce((s, p) => s + p.lampes.filter((l) => l.niveau > 0).length, 0);
    if (!n) return { titre: "Tout dort.", sous: "Toutes les lampes sont éteintes." };
    return {
      titre: `${o.pluriel(n, "lampe")} ${n > 1 ? "veillent" : "veille"} encore.`,
      sous: `Encore allumé : ${pieces.length > 4 ? `${pieces.slice(0, 4).map((p) => p.nom).join(", ")}…` : `${o.liste(pieces.map((p) => p.nom))}.`}`,
    };
  }

  // Ce que la veille garde de la maison, en bas : la porte, ce qui ne va pas, le froid dehors.
  function pied(d) {
    const l = [];
    if (d.avis) l.push(o.h`<span class="alerte">${o.ic("alert-triangle")}${d.avis.texte}</span>`);
    for (const s of d.service) {
      if (s.genre === "porte" || s.ton === "alerte") l.push(o.h`<span class="${s.ton === "alerte" ? "alerte" : null}">${o.ic(s.genre === "porte" ? "lock" : "alert-triangle")}${s.texte}</span>`);
    }
    if (d.dehors && d.dehors.t != null) l.push(o.h`<span>${o.ic(d.dehors.gel ? "snowflake" : "temperature")}${o.deg(d.dehors.t)} dehors</span>`);
    return l.slice(0, 3);
  }

  // La nuit profonde : la silhouette de la maison en pointillés, une constellation par pièce.
  function constellation() {
    const d = o.d(), t = d.maintenant, mots = motsNuit(d);
    const avec = d.pieces.filter((p) => p.lampes.length).slice(0, 12), z = cases(avec.length);
    const dessin = [], noms = [];
    avec.forEach((p, k) => {
      const pts = etoiles(z[k], p.lampes, k), on = pts.some((x) => x[2]);
      pts.slice(1).forEach((b, i) => dessin.push(o.sg`<path class="${`cs-lien${pts[i][2] && b[2] ? " on" : ""}`}" d="${`M${pts[i][0]} ${pts[i][1]}L${b[0]} ${b[1]}`}"/>`));
      pts.forEach(([a, b, allume], i) => dessin.push(allume
        ? o.sg`<g class="cs-astre on" style="${`--i:${k * 3 + i}`}" transform="${`translate(${a} ${b})`}"><circle class="cs-halo" r="34"/><path d="M0-13Q0 0 13 0Q0 0 0 13Q0 0-13 0Q0 0 0-13Z"/><circle r="3"/></g>`
        : o.sg`<circle class="cs-astre" cx="${a}" cy="${b}" r="2.2"/>`));
      const [x, y, l, hh] = z[k];
      noms.push(o.h`<span class="${`cs-piece${on ? " on" : ""}`}" style="${`left:${x / 10}%;top:${(y / 5.6).toFixed(2)}%;width:${l / 10}%;height:${(hh / 5.6).toFixed(2)}%`}"><span>${p.nom}</span></span>`);
    });
    const etages = avec.length > 4;
    return o.h`<main class="cad en-veille nuit-profonde" aria-label="Veille de nuit">
      <div class="heure-geante" id="cd-geante" aria-label="${o.heure(t)}">${o.horloge(t)}</div>
      <section class="coin hg" aria-live="off">
        <div class="tete-date">La nuit, la maison veille</div>
        <h1 class="phrase">${mots.titre}</h1>
        <p class="sous">${mots.sous}</p>
      </section>
      <div class="constel" role="img" aria-label="${mots.titre}">
        <svg viewBox="0 0 1000 560" aria-hidden="true">
          <defs><radialGradient id="cd-cs-halo"><stop offset="0" style="stop-color:var(--lampe);stop-opacity:0.42"/><stop offset="0.3" style="stop-color:var(--lampe);stop-opacity:0.12"/><stop offset="1" style="stop-color:var(--lampe);stop-opacity:0"/></radialGradient></defs>
          <path class="cs-maison" d="M120 232 500 44 880 232M176 232V512H824V232M650 118V78H700V143"/><path class="cs-maison fin" d="${etages ? "M176 370H824M60 512H940" : "M60 512H940"}"/>
          ${dessin}
        </svg>
        ${noms}
      </div>
      <p class="cs-pied">${pied(d)}<span class="cs-reveil">Touche l'écran pour revenir</span></p>
    </main>`;
  }

  // Le jour et le soir : la scène de l'accueil, sans ses commandes (les règles .en-veille de la feuille).
  function veilleJour() {
    const tout = o.accueil(), l = Array.isArray(tout) ? tout : [tout];
    const main = l.find((n) => n && n.nodeType === 1 && n.tagName === "MAIN");
    if (!main) return tout;
    main.classList.add("en-veille");
    main.classList.remove("avec-inc", "en-scene");
    main.setAttribute("aria-label", "Veille");
    const d = o.d(), bas = o.h`<p class="veille-pied">${d.avis ? o.h`<span class="alerte">${o.ic("alert-triangle")}${d.avis.texte}</span>` : null}<span>Touche l'écran pour revenir</span></p>`;
    main.append(bas);
    return main;
  }

  const ecranVeille = () => (nuitProfonde(o.d().maintenant) ? constellation() : veilleJour());

  // Après chaque rendu (et à chaque minute) : le fond de la nuit, le décalage, l'heure de la constellation.
  function poserVeille() {
    const r = o.racine();
    if (!r) return;
    const enVeille = o.S.ecran === "veille", d = o.d();
    r.toggleAttribute("data-veille", enVeille || V.reveil);
    if (!enVeille) return;
    const nuit = nuitProfonde(d.maintenant);
    r.dataset.veille = nuit ? "nuit" : "jour";
    const ciel = r.querySelector("#cd-ciel");
    if (nuit || (o.themeVoulu() === "clair" && o.clarte(d.jours[0], d.maintenant) < 0.5)) {
      const f = nuit ? FOND_NUIT : FOND_SOIR;
      r.dataset.theme = "sombre";
      ["--fond-a", "--fond-b", "--halo"].forEach((p, i) => r.style.setProperty(p, f[i]));
      if (ciel) { ciel.style.setProperty("--nuit", "1"); if (nuit) ciel.dataset.temps = ""; }
    }
    const m = o.$("main.en-veille");
    if (m) {
      const [x, y] = decalage(d.maintenant * 60);
      m.style.setProperty("--cd-dx", `${x}px`);
      m.style.setProperty("--cd-dy", `${y}px`);
    }
    if (nuit) {
      const g = o.$("#cd-geante");
      if (g) { g.textContent = o.horloge(d.maintenant); g.setAttribute("aria-label", o.heure(d.maintenant)); }
    }
  }

  // Le premier contact réveille, et ne fait rien d'autre : il ne doit pas allumer la lampe qui se trouvait sous le doigt.
  // (Écouté sur #cadran en capture, comme start.js le fait sur #saver.)
  function avaler(ev) {
    if (!V.on && !V.reveil) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    if (ev.type === "pointerdown" && V.on) {
      if (typeof hideSaver === "function") hideSaver(ev);
      else cacher(ev);
    }
  }
  const TYPES = ["pointerdown", "pointerup", "click"];
  let ecoute = null; // la racine sur laquelle on avale les contacts
  function avalerSur(r) {
    if (ecoute === r) return;
    lacher();
    if (!r) return;
    for (const t of TYPES) r.addEventListener(t, avaler, { capture: true });
    ecoute = r;
  }
  function lacher() {
    if (!ecoute) return;
    for (const t of TYPES) ecoute.removeEventListener(t, avaler, { capture: true });
    ecoute = null;
  }

  // L'écran du moteur devient la veille ; on retient ce qu'on regardait.
  function entrer() {
    const S = o.S;
    if (S.ecran === "veille") return;
    V.avant = { ecran: S.ecran, piece: S.piece };
    if (S.inc) o.fermerInc();
    Object.assign(S, { ecran: "veille", piece: null, jour: 0, apercu: null });
  }

  /** start.js (showSaver) : montre la veille de Cadran. Faux si Cadran n'est pas choisi (la veille du tableau de bord sert). */
  function montrer() {
    if (!o || typeof cadranMoteur !== "object") return false;
    if (typeof cadranOn === "function" && !cadranOn()) return false;
    if (V.reveil) finReveil(false);
    V.on = true;
    V.pourVeille = !cadranMoteur.monte();
    // Monté s'il ne l'était pas (cadranShouldShow tient compte de la veille) ; le crochet monter() pose l'écran.
    if (V.pourVeille && typeof updateCadran === "function") updateCadran();
    if (!cadranMoteur.monte()) { V.on = false; V.pourVeille = false; return false; }
    entrer();
    avalerSur(o.racine());
    o.rendre();
    return true;
  }

  /** start.js (hideSaver) : le réveil. Faux si ce n'était pas la veille de Cadran. */
  function cacher(ev) {
    if (!V.on) return false;
    V.on = false;
    // Ce qui doit rester à l'écran une fois réveillé : l'accueil, ou le tableau d'où l'on venait.
    V.reste = typeof cadranShouldShow === "function" ? cadranShouldShow() : true;
    const r = o && o.racine();
    if (!r || !cadranMoteur.monte()) { finReveil(true); return true; }
    V.reveil = true;
    const calme = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const w = innerWidth, hh = innerHeight;
    const x = Number.isFinite(ev && ev.clientX) ? ev.clientX : w / 2, y = Number.isFinite(ev && ev.clientY) ? ev.clientY : hh / 2;
    const loin = Math.ceil(Math.hypot(Math.max(x, w - x), Math.max(y, hh - y))) + 60;
    // Ce qui s'ouvre en cercle depuis le doigt : une copie de la veille par-dessus l'accueil revenu,
    // ou tout #cadran quand c'est le tableau qui revient dessous.
    let voile = r;
    if (V.reste) {
      const app = r.querySelector("#cd-app");
      V.fantome = document.createElement("div");
      V.fantome.className = "cd-fantome";
      V.fantome.setAttribute("aria-hidden", "true");
      if (app) V.fantome.append(...app.childNodes);
      const S = o.S, a = V.avant || { ecran: "accueil", piece: null };
      Object.assign(S, { ecran: a.ecran === "veille" ? "accueil" : a.ecran, piece: a.piece, jour: 0, apercu: null });
      V.avant = null;
      o.rendre();
      r.append(V.fantome);
      voile = V.fantome;
    }
    voile.style.setProperty("--cd-x", `${x}px`);
    voile.style.setProperty("--cd-y", `${y}px`);
    voile.style.setProperty("--cd-loin", `${loin}px`);
    voile.setAttribute("data-reveil", calme ? "calme" : "onde");
    clearTimeout(V.minuterie);
    V.minuterie = setTimeout(() => finReveil(true), calme ? REVEIL_CALME_MS : REVEIL_MS);
    return true;
  }

  // Fin (ou abandon) de la vague : plus de copie, plus de voile ; le tableau revient s'il le faut.
  function finReveil(rendre) {
    clearTimeout(V.minuterie);
    V.minuterie = 0;
    if (V.fantome) { V.fantome.remove(); V.fantome = null; }
    const r = o && o.racine();
    if (r) { r.removeAttribute("data-reveil"); for (const p of ["--cd-x", "--cd-y", "--cd-loin"]) r.style.removeProperty(p); }
    const etait = V.reveil;
    V.reveil = false;
    if (!V.on) {
      lacher();
      if (r) { r.removeAttribute("data-veille"); }
    }
    if (!etait || !rendre) return;
    if (!V.reste || V.pourVeille) {
      V.pourVeille = false;
      if (typeof updateCadran === "function") updateCadran();
    }
  }

  // ---------- la maison écoute ----------
  const ETATS = ["ecoute", "reflechit", "repond"];
  const PAR = ["toucher", "appel", "suite"];
  const chaine = (s, n) => (typeof s === "string" ? s.slice(0, n) : "");

  /** D.ecoute sous une forme sûre : null, ou { etat, ouvre, par, entendu, reponse, erreur, dires }. */
  function normaliserEcoute(e) {
    if (!e || typeof e !== "object" || !ETATS.includes(e.etat)) return null;
    return {
      etat: e.etat, ouvre: e.etat === "ecoute" && !!e.ouvre, par: PAR.includes(e.par) ? e.par : "toucher",
      entendu: chaine(e.entendu, 300), reponse: chaine(e.reponse, 600), erreur: !!e.erreur,
      dires: (Array.isArray(e.dires) ? e.dires : []).filter((x) => typeof x === "string" && x).slice(0, 3),
    };
  }

  /** Les mots du bloc selon l'état : un titre, une ligne. */
  function motsEcoute(e) {
    if (e.etat === "ecoute") {
      const titre = e.par === "appel" ? "Oui ? Je t'écoute." : e.par === "suite" ? "Je t'écoute encore." : "Je t'écoute.";
      return { titre, sous: e.ouvre ? "Le micro s'ouvre…" : e.dires.length ? "Dis-le, ou touche une phrase." : "Dis-le, je comprends à la fin de la phrase." };
    }
    if (e.etat === "reflechit") return { titre: "Je réfléchis…", sous: e.entendu ? `« ${e.entendu} »` : "J'ai entendu, un instant." };
    return { titre: e.reponse || (e.erreur ? "Je n'ai pas compris." : "C'est fait."), sous: e.entendu ? `Tu as dit : « ${e.entendu} »` : "" };
  }

  function blocEcoute(e) {
    const m = motsEcoute(e), ecoute = e.etat === "ecoute";
    return o.h`<section class="${`ecoute${e.erreur ? " erreur" : ""}`}" data-etat="${e.etat}" aria-label="La maison écoute">
      <button class="micro" data-ecoute="${ecoute ? "finir" : "parler"}" aria-pressed="${ecoute}" aria-label="${ecoute ? "J'ai fini de parler" : "Parler encore"}">${ecoute && !e.ouvre ? [o.h`<i></i>`, o.h`<i></i>`] : null}${o.ic("microphone")}</button>
      <div class="ecoute-mots" aria-live="polite"><h2>${m.titre}</h2>${m.sous ? o.h`<p>${m.sous}</p>` : null}</div>
      ${ecoute && e.dires.length ? o.h`<div class="dires">${e.dires.map((t, i) => o.h`<button class="btn" data-dire="${i}">« ${t} »</button>`)}</div>` : null}
      <button class="btn btn-rond" data-ecoute="arreter" aria-label="${ecoute ? "Arrêter d'écouter" : "Fermer"}">${o.ic("x")}</button>
    </section>`;
  }

  let avaitEcoute = false, calmeDepuis = 0;
  // Après chaque rendu de l'accueil : l'accueil s'efface, les ondes partent de la maison, le bloc vient en bas.
  function poserEcoute() {
    const e = o.d().ecoute, main = o.$("main.cad:not(.en-veille)");
    const sur = !!main && (o.S.ecran === "accueil" || o.S.ecran === "piece");
    if (!sur || !e) {
      // Le retour au calme : l'accueil revient en fondu ; un rendu pendant le fondu le reprend où il en était.
      if (avaitEcoute) calmeDepuis = Date.now();
      const t = Date.now() - calmeDepuis;
      if (sur && t < 500) { main.classList.add("cd-calme"); main.style.setProperty("--cd-calme-t", `${-t}ms`); }
      avaitEcoute = false;
      return;
    }
    main.classList.add("en-ecoute");
    for (const b of o.$$('.rail-voix, .tete-outils [data-ouvre="voix"]')) { b.setAttribute("aria-pressed", "true"); b.setAttribute("aria-label", "Arrêter d'écouter"); }
    main.dataset.ecoute = e.etat;
    const c = o.$("#cd-cadran");
    if (c && e.etat !== "repond") c.insertBefore(o.h`<div class="plan-sol ondes-voix" aria-hidden="true"><i></i><i></i><i></i><i></i></div>`, o.$("#cd-scene"));
    const bloc = blocEcoute(e);
    if (avaitEcoute) bloc.classList.add("posee"); // déjà là : il ne rejoue pas son entrée
    main.append(bloc);
    if (focusEcoute) { const b = bloc.querySelector(`[data-ecoute="${focusEcoute}"]`) || bloc.querySelector('[data-ecoute="arreter"]'); if (b) b.focus({ preventScroll: true }); }
    focusEcoute = null;
    avaitEcoute = true;
  }
  let focusEcoute = null;

  // ---------- l'extension du moteur ----------
  if (typeof cadranMoteur === "object") cadranMoteur.etendre("veille", (outils) => {
    o = outils;
    return {
      ecrans: { veille: ecranVeille },
      normaliser(out, brut) { out.ecoute = normaliserEcoute(brut && brut.ecoute); },
      changement(nom, args) {
        if (nom !== "ecoute") return null;
        // Le moteur garde ce changement 1,5 s : une écoute rouverte entre-temps (micro, mot d'appel) ne doit pas être effacée.
        const t = ++E.tour;
        return args[0] === "arreter" ? (d) => { if (E.tour === t) d.ecoute = null; } : null;
      },
      clic(d) {
        if (V.on || V.reveil) return "fait";
        const e = o.d().ecoute;
        if (d.ouvre === "voix") { o.ordre("ecoute", e ? "arreter" : "parler"); return e ? true : "fait"; }
        if (d.ecoute === "arreter") { o.ordre("ecoute", "arreter"); return true; }
        if (d.ecoute === "finir" || d.ecoute === "parler") { o.ordre("ecoute", d.ecoute); return "fait"; }
        if (d.dire != null && e) { const t = e.dires[+d.dire]; if (t) o.ordre("ecoute", "dire", t); return "fait"; }
        // On quitte l'accueil : l'écoute s'arrête.
        if (e && (d.aller || d.ouvre || d.inc)) o.ordre("ecoute", "arreter");
        return null;
      },
      clavier(ev) {
        if (V.on || V.reveil) return true; // start.js réveille ; rien d'autre
        if (ev.key === "Escape" && o.d().ecoute && (o.S.ecran === "accueil" || o.S.ecran === "piece")) { o.ordre("ecoute", "arreter"); o.rendre(); return true; }
        return false;
      },
      evenements() {
        const a = typeof document === "object" ? document.activeElement : null;
        focusEcoute = a && a.closest && a.closest(".ecoute") ? a.dataset.ecoute || null : null;
      },
      monter() {
        // Monté pour la veille (on regardait le tableau complet) : la veille est le premier écran.
        if (V.on) { entrer(); avalerSur(o.racine()); }
      },
      demonter() {
        const r = o.racine();
        lacher();
        if (r) { r.removeAttribute("data-veille"); r.removeAttribute("data-reveil"); }
        clearTimeout(V.minuterie);
        V.fantome = null; V.reveil = false; V.pourVeille = false; avaitEcoute = false;
        // Démonté sous la veille (apparence changée, déconnexion) : le tableau de bord la referme.
        if (V.on) { V.on = false; if (typeof saver === "object" && saver.on && typeof hideSaver === "function") queueMicrotask(() => hideSaver()); }
      },
      apresRendu() { poserVeille(); poserEcoute(); },
      maj() {
        if (o.S.ecran !== "veille") return;
        // 6 h 50 : la constellation laisse la place à la scène (et minuit, l'inverse).
        const nuit = nuitProfonde(o.d().maintenant);
        if (V.nuit !== null && V.nuit !== nuit) { V.nuit = nuit; o.rendre(); return; }
        V.nuit = nuit;
        poserVeille();
      },
    };
  });

  // ---------- la partie « données » : la voix du tableau de bord ----------
  // Rien ici sans tableau de bord (banc, essais).
  const E = { ec: null, tenir: 0, fin: 0, demande: -Infinity, phrase: false, force: null, tour: 0 };
  const TENIR_MIN = 6000, TENIR_MAX = 14000;
  const maintenant = () => (typeof performance === "object" ? performance.now() : Date.now());

  function publier() {
    try {
      if (typeof cadranMoteur === "object" && cadranMoteur.monte()) cadranMoteur.rafraichir();
    } catch {
      // Le moteur s'est arrêté entre-temps.
    }
  }
  /** La réponse reste affichée le temps de la lire, puis l'accueil revient au calme. */
  function tenir() {
    clearTimeout(E.tenir);
    const n = E.ec ? (E.ec.reponse || "").length : 0;
    E.tenir = setTimeout(() => { E.ec = null; E.phrase = false; publier(); }, Math.min(TENIR_MAX, Math.max(TENIR_MIN, 3000 + n * 60)));
  }

  /** L'accueil Cadran est-il à l'écran, libre, pour montrer l'écoute (au lieu d'Assist) ? Avec `prendre`
   *  (le mot d'appel, voix.js) : oui, et les phrases qui vont suivre sont pour lui. */
  function prend(prendre = false) {
    if (E.force !== null) { if (E.force && prendre === true) E.demande = maintenant(); return E.force; } // les essais sans écran
    if (typeof cadranMoteur !== "object" || !cadranMoteur.monte() || V.on) return false;
    if (V.reveil && !V.reste) return false;
    const r = o && o.racine();
    if (!r || r.hidden || document.querySelector("dialog[open]")) return false;
    if (prendre === true) E.demande = maintenant();
    return true;
  }

  // L'écoute montre l'accueil en direct : on y revient si on regardait autre chose.
  function versAccueil() {
    if (!o || !cadranMoteur.monte()) return;
    const S = o.S;
    if (S.inc && S.inc !== "sonnette") o.fermerInc();
    Object.assign(S, { ecran: "accueil", piece: null, jour: 0, apercu: null });
  }

  function ouvrir(ec) {
    const neuf = !E.ec;
    if (neuf) E.tour++;
    E.ec = ec;
    if (neuf) versAccueil();
  }

  /** voix.js (setVoiceState) : l'état de la voix a changé. */
  function voix(etat) {
    const v = typeof voice === "object" ? voice : {};
    if (etat !== "idle" && !E.ec && !prend()) return; // Assist s'en occupe
    clearTimeout(E.tenir);
    if (etat === "starting" || etat === "listening") {
      E.phrase = false;
      ouvrir({ etat: "ecoute", ouvre: etat === "starting", par: v.woken ? "appel" : v.following ? "suite" : "toucher", entendu: "", reponse: "", erreur: false });
    } else if (etat === "thinking") {
      E.ec = { ...E.ec, etat: "reflechit", ouvre: false };
    } else if (etat === "speaking") {
      E.ec = { ...E.ec, etat: "repond", ouvre: false };
    } else {
      E.fin = maintenant();
      if (!E.ec || E.phrase) return; // une phrase touchée : sa réponse arrive par assistSay
      if (E.ec.reponse) { E.ec = { ...E.ec, etat: "repond", ouvre: false }; tenir(); }
      // Rien de dit (arrêté, personne n'a enchaîné) : une erreur peut encore suivre, sinon le calme.
      else E.tenir = setTimeout(() => { E.ec = null; publier(); }, 500);
    }
    publier();
  }

  /** account.js (assistSay) : une ligne d'Assist ; celles de l'écoute en cours vont dans le bloc. */
  function dit(de, texte, genre) {
    if (typeof texte !== "string") return;
    if (!E.ec) {
      // Juste après le micro touché (qui n'a pas pu s'ouvrir : pas de HTTPS…) ou le mot d'appel qui a déjà
      // obéi (« Maison, allume la cuisine ») : la phrase et la réponse viennent ici, sans écoute avant.
      if (maintenant() - E.demande > 1500 || !prend()) return;
      ouvrir({ etat: de === "me" ? "reflechit" : "repond", ouvre: false, par: "appel", entendu: "", reponse: "", erreur: false });
    }
    if (de === "me") E.ec = { ...E.ec, entendu: texte };
    else {
      clearTimeout(E.tenir);
      E.phrase = false;
      E.ec = { ...E.ec, reponse: texte, erreur: genre === "is-error" };
      if (typeof voice !== "object" || voice.state === "idle") { E.ec.etat = "repond"; tenir(); }
    }
    publier();
  }

  // Les phrases proposées : seulement celles qu'Assist sait faire ici (ha-assist : « ferme les volets » vise
  // tous les volets, « éteins toutes les lumières » toutes les lampes, au plus 30 appareils ; « qui » demande les personnes).
  function dires() {
    const H = cadranHub, tous = H.tous().filter((s) => H.pret(s));
    const de = (dom) => tous.filter((s) => H.domaine(s) === dom);
    const lampes = de("light").filter(H.commandable), volets = de("cover").filter(H.commandable);
    const l = [];
    if (volets.length && volets.length <= 30 && volets.every((s) => !["garage", "gate", "door"].includes(s.attributes && s.attributes.device_class))) l.push("Ferme les volets");
    if (lampes.length > 1 && lampes.length <= 30) l.push("Éteins toutes les lumières");
    if (de("person").length) l.push("Qui est à la maison ?");
    return l;
  }

  /** L'ordre « ecoute » du moteur : parler, finir la phrase, arrêter, dire une phrase. */
  function ordreEcoute(quoi, detail) {
    const v = typeof voice === "object" ? voice : null;
    if (quoi === "arreter") {
      clearTimeout(E.tenir);
      E.ec = null; E.phrase = false;
      if (v && v.state !== "idle" && typeof voiceCancel === "function") voiceCancel();
      publier();
    } else if (quoi === "parler") {
      E.demande = maintenant();
      if (v && v.listen && v.state === "idle" && typeof voiceStart === "function") voiceStart();
    } else if (quoi === "finir") {
      if (v && v.state === "listening" && typeof voiceStart === "function") voiceStart(); // déjà ouvert : la phrase part
    } else if (quoi === "dire" && typeof detail === "string" && detail && typeof assistAsk === "function") {
      if (v && v.state !== "idle" && typeof voiceCancel === "function") voiceCancel();
      clearTimeout(E.tenir);
      E.phrase = true;
      E.ec = { etat: "reflechit", ouvre: false, par: "toucher", entendu: detail, reponse: "", erreur: false };
      publier();
      assistAsk(detail);
    }
  }

  if (typeof cadranHub === "object") {
    cadranHub.bloc("ecoute", () => (E.ec ? { ...E.ec, dires: E.ec.etat === "ecoute" ? dires() : [] } : null));
    cadranOrdres.ecoute = ordreEcoute;
  }

  return Object.freeze({
    montrer, cacher, voix, dit, prend,
    /** La veille de Cadran a l'écran (montrée, ou en train de s'ouvrir sur ce qui revient). */
    active: () => V.on || V.reveil,
    essai: Object.freeze({ nuitProfonde, decalage, cases, etoiles, normaliserEcoute, motsEcoute: (e) => motsEcoute(normaliserEcoute(e)), motsNuit: (d) => motsNuit(d),
      // La partie « données » sans écran : faire comme si l'accueil Cadran était (ou non) à l'écran.
      accueil: (oui) => { E.force = oui == null ? null : !!oui; },
      dires: () => (typeof cadranHub === "object" ? dires() : []) }),
  });
})();
