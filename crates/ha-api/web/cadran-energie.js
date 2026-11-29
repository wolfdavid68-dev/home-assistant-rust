// Tableau de bord — l'apparence « Cadran » : la page Énergie.
//
// La maison en coupe : le courant et la chaleur qui y circulent, le compteur,
// ce que la maison a consommé jour après jour. Sans compteur, la page le dit
// simplement et garde ce que le hub sait (températures, pompe à chaleur, eau
// chaude, lampes, machines). Une extension du moteur (cadranMoteur.etendre,
// cadran.js) et des données (cadranHub, cadran-donnees.js).
//
// D.energie (toujours un objet, ce qui est inconnu vaut null ou []) :
//   linky: { puissance: VA | null, periode: "Heures creuses" | null } | null      le compteur est relié
//   bilan: { jour, mois, annee: kWh, cout: { jour, mois, annee: € } | null } | null  GET /api/energy, s'il a des compteurs
//   tempo: { auj: "bleu" | "blanc" | "rouge" | null, demain: idem } | null
//   pac: { total: kWh, parts: [{ cle: "chauffage" | "eau", kwh, pct }] } | null        depuis la mise en service
//   appareils: [{ nom, kwh, machine: bool, marche: bool, mot: "à l'arrêt" | "" }]     6 au plus
//   historique: { quoi: "compteur" | "pac", parts: ["maison"] | ["chauffage", "eau"] | ["pac"],
//                 jours: [{ date: "2026-11-15", kwh: [12, 3] (null = pas de mesure), encours: bool }] } | null
// Seul nom global : cadranEnergie.
const cadranEnergie = (() => {
  "use strict";

  // ---------- les calculs (sans écran, testés) ----------
  const fini = (v) => typeof v === "number" && Number.isFinite(v);
  const positif = (v) => (fini(v) && v >= 0 ? v : null);
  const F0 = new Intl.NumberFormat("fr", { maximumFractionDigits: 0 });
  const F1 = new Intl.NumberFormat("fr", { maximumFractionDigits: 1 });
  const EUROS = new Intl.NumberFormat("fr", { style: "currency", currency: "EUR" });
  /** « 3 832 », « 4,6 » (une décimale sous 10 kWh), comme hubV4KwhText. */
  // l'espace fine des milliers manque à la police des titres : une espace insécable ordinaire la remplace
  const espace = (t) => t.replace(/\u202f/g, "\u00a0");
  const kwh = (x) => espace((Math.abs(x) < 10 ? F1 : F0).format(x));
  const euros = (x) => espace(EUROS.format(x));
  const TEMPO = { Bleu: "bleu", Blanc: "blanc", Rouge: "rouge" };
  const tempo = (etat) => (typeof etat === "string" && Object.hasOwn(TEMPO, etat) ? TEMPO[etat] : null);
  const PARTS = ["maison", "pac", "chauffage", "eau"];
  const NOM_PART = { maison: "toute la maison", pac: "la pompe à chaleur", chauffage: "le chauffage", eau: "l'eau chaude" };

  /** « 2026-11-15 » pour une date locale. */
  const cleJour = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

  /** Le mot d'une machine (états SmartThings). */
  function motMachine(etat) {
    return { "En marche": "en marche", "En pause": "en pause", "Terminé": "a fini", "Arrêt": "à l'arrêt" }[etat] || "";
  }

  /**
   * L'historique par jour, de lignes { date, kwh: [..] } : les `n` derniers jours jusqu'à aujourd'hui
   * (un jour sans ligne : pas de mesure). Les jours d'avant la première mesure non nulle ne comptent pas
   * (les statistiques valent zéro avant d'exister), ni ce premier jour, entamé. null s'il reste moins de
   * deux jours mesurés.
   */
  function historique(quoi, parts, lignes, aujourdhui, n = 14) {
    if (!Array.isArray(lignes) || !parts.length) return null;
    const par = new Map();
    for (const l of lignes) {
      if (!l || typeof l.date !== "string" || !Array.isArray(l.kwh)) continue;
      par.set(l.date, parts.map((_, i) => positif(l.kwh[i])));
    }
    const jours = [];
    for (let k = n - 1; k >= 0; k--) {
      const d = new Date(aujourdhui.getFullYear(), aujourdhui.getMonth(), aujourdhui.getDate() - k);
      const date = cleJour(d);
      jours.push({ date, kwh: par.get(date) || parts.map(() => null), encours: k === 0 });
    }
    const vide = (j) => j.kwh.every((v) => v == null || v === 0);
    const avant = jours.length;
    while (jours.length && vide(jours[0])) jours.shift();
    // Les mesures ont commencé dans la période : leur premier jour n'est pas un jour entier, il ne compte pas.
    if (jours.length < avant && jours.length && !jours[0].encours) jours.shift();
    if (jours.filter((j) => j.kwh.some((v) => v != null)).length < 2) return null;
    return { quoi, parts: [...parts], jours };
  }

  /** Les points d'une statistique par jour (GET /api/statistics/…?period=day) → { date: kWh }. */
  function parJour(points) {
    const m = new Map();
    for (const p of Array.isArray(points) ? points : []) {
      const t = new Date(p && p.start);
      if (!Number.isFinite(t.getTime()) || !fini(p.change)) continue;
      m.set(cleJour(t), Math.max(0, p.change));
    }
    return m;
  }

  /** Plusieurs statistiques (une par part, dans l'ordre) → les lignes de historique(). */
  function lignesStatistiques(series) {
    const cartes = series.map(parJour), dates = new Set();
    cartes.forEach((c) => c.forEach((_, d) => dates.add(d)));
    return [...dates].sort().map((date) => ({ date, kwh: cartes.map((c) => (c.has(date) ? c.get(date) : null)) }));
  }

  /** Le bilan de GET /api/energy : ce qu'ont consommé tous les compteurs de consommation, jour par jour. */
  function lignesRapport(rapport) {
    const sources = Array.isArray(rapport && rapport.sources) ? rapport.sources : [];
    const conso = sources.map((s, i) => [s, i]).filter(([s]) => s && s.kind === "consumption").map(([, i]) => i);
    if (!conso.length) return [];
    return (Array.isArray(rapport.days) ? rapport.days : []).map((r) => {
      const v = conso.map((i) => (Array.isArray(r.kwh) ? positif(r.kwh[i]) : null)).filter((x) => x != null);
      return { date: r.date, kwh: [v.length ? v.reduce((a, b) => a + b, 0) : null] };
    });
  }

  /** Les totaux du bilan (aujourd'hui, ce mois-ci, cette année), avec leur coût s'il est connu. */
  function bilan(rapport) {
    const sources = Array.isArray(rapport && rapport.sources) ? rapport.sources : [];
    if (!sources.some((s) => s && s.kind === "consumption")) return null;
    const t = (x) => (x && positif(x.consumed_kwh) != null ? x.consumed_kwh : null);
    const c = (x) => (x && fini(x.cost) ? x.cost : null);
    const out = { jour: t(rapport.today), mois: t(rapport.month), annee: t(rapport.year), cout: null };
    if (c(rapport.today) != null || c(rapport.month) != null) out.cout = { jour: c(rapport.today), mois: c(rapport.month), annee: c(rapport.year) };
    return out;
  }

  /** D.energie sous une forme sûre : ce qui est inconnu vaut null ou []. */
  function propre(e) {
    const out = { linky: null, bilan: null, tempo: null, pac: null, appareils: [], historique: null };
    if (!e || typeof e !== "object") return out;
    if (e.linky && typeof e.linky === "object") out.linky = { puissance: positif(e.linky.puissance), periode: typeof e.linky.periode === "string" && e.linky.periode ? e.linky.periode : null };
    if (e.bilan && typeof e.bilan === "object") {
      const b = e.bilan, k = (x) => positif(x);
      out.bilan = { jour: k(b.jour), mois: k(b.mois), annee: k(b.annee), cout: b.cout && typeof b.cout === "object" ? { jour: k(b.cout.jour), mois: k(b.cout.mois), annee: k(b.cout.annee) } : null };
      if (out.bilan.jour == null && out.bilan.mois == null && out.bilan.annee == null) out.bilan = null;
    }
    if (e.tempo && typeof e.tempo === "object") {
      const ok = (x) => (["bleu", "blanc", "rouge"].includes(x) ? x : null);
      out.tempo = { auj: ok(e.tempo.auj), demain: ok(e.tempo.demain) };
    }
    if (e.pac && typeof e.pac === "object" && positif(e.pac.total) != null) {
      const parts = (Array.isArray(e.pac.parts) ? e.pac.parts : []).filter((p) => p && (p.cle === "chauffage" || p.cle === "eau") && positif(p.kwh) != null)
        .map((p) => ({ cle: p.cle, kwh: p.kwh, pct: fini(p.pct) ? Math.round(p.pct) : 0 }));
      out.pac = { total: e.pac.total, parts: parts.length === 2 ? parts : [] };
    }
    if (Array.isArray(e.appareils)) {
      out.appareils = e.appareils.filter((a) => a && typeof a.nom === "string" && positif(a.kwh) != null).slice(0, 6)
        .map((a) => ({ nom: a.nom, kwh: a.kwh, machine: !!a.machine, marche: !!a.marche, mot: typeof a.mot === "string" ? a.mot : "" }));
    }
    const h = e.historique;
    if (h && typeof h === "object" && Array.isArray(h.parts) && Array.isArray(h.jours) && h.parts.length && h.parts.every((p) => PARTS.includes(p))) {
      const jours = h.jours.filter((j) => j && /^\d{4}-\d\d-\d\d$/.test(j.date) && Array.isArray(j.kwh))
        .map((j) => ({ date: j.date, kwh: h.parts.map((_, i) => positif(j.kwh[i])), encours: !!j.encours }));
      if (jours.length >= 2) out.historique = { quoi: h.quoi === "compteur" ? "compteur" : "pac", parts: [...h.parts], jours };
    }
    return out;
  }

  // ---------- les jours, pour l'écran ----------
  const JOURS = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
  const MOIS = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
  const dateDe = (s) => { const [a, m, j] = s.split("-").map(Number); return new Date(a, m - 1, j); };
  const nomJour = (s) => { const d = dateDe(s); return `${JOURS[d.getDay()]} ${d.getDate() === 1 ? "1er" : d.getDate()} ${MOIS[d.getMonth()]}`; };
  const totalDe = (j) => (j.kwh.some((v) => v != null) ? j.kwh.reduce((a, v) => a + (v || 0), 0) : null);
  /** La hauteur de l'échelle : un peu au-dessus du plus gros jour, sur un nombre rond. */
  function echelle(jours) {
    const max = Math.max(0, ...jours.map((j) => totalDe(j) || 0));
    if (max <= 0) return 1;
    const pas = max > 50 ? 10 : max > 20 ? 5 : max > 5 ? 2 : 0.5;
    return Math.ceil((max * 1.06) / pas) * pas;
  }
  /** La moyenne des jours finis et mesurés (aujourd'hui n'est pas fini). */
  function moyenne(jours) {
    const l = jours.filter((j) => !j.encours).map(totalDe).filter((v) => v != null);
    return l.length ? l.reduce((a, b) => a + b, 0) / l.length : null;
  }
  /** Le jour lu par défaut : hier (le dernier jour fini et mesuré), sinon le dernier. */
  function jourParDefaut(jours) {
    for (let i = jours.length - 1; i >= 0; i--) if (!jours[i].encours && totalDe(jours[i]) != null) return i;
    return jours.length - 1;
  }
  /** Ce qu'on lit d'un jour : { titre, chiffre, detail }. */
  function lecture(h, i) {
    const j = h.jours[i], t = totalDe(j);
    const titre = j.encours ? "Aujourd'hui, depuis minuit" : majuscule(nomJour(j.date));
    if (t == null) return { titre, chiffre: "", detail: "Pas de mesure ce jour-là." };
    const detail = h.parts.length > 1 ? `${h.parts.map((p, k) => `${kwh(j.kwh[k] || 0)} pour ${NOM_PART[p]}`).join(", ")}.` : "";
    return { titre, chiffre: `${kwh(t)} kWh`, detail };
  }
  const majuscule = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  const pur = { kwh, euros, tempo, motMachine, historique, parJour, lignesStatistiques, lignesRapport, bilan, propre, echelle, moyenne, jourParDefaut, lecture, nomJour, cleJour };

  // ---------- l'écran ----------
  let o = null; // les outils du moteur
  let demander = () => {}; // la partie « données » demande l'historique quand la page est montrée
  const S = () => (o.S.energie || (o.S.energie = { jour: null }));

  // Le compteur dessiné. Relié : son écran s'allume, son voyant bat. Sinon, sa fiche pend en attendant.
  function linky(relie) {
    const corps = o.sg`<rect class="o-corps" x="6" y="4" width="50" height="76" rx="9"/><rect class="lk-ecran" x="14" y="13" width="34" height="17" rx="3.5"/>
      <path class="lk-tirets" d="M20 21.5h4.5M28.75 21.5h4.5M37.5 21.5h4.5"/><circle class="lk-voyant" cx="31" cy="42" r="3.2"/><rect class="o-pied" x="15" y="54" width="32" height="18" rx="3.5"/><path class="o-ouies" d="M22 60h18M22 66h18"/>`;
    return relie
      ? o.h`<svg class="o-linky relie" viewBox="0 0 112 96" aria-hidden="true"><path class="lk-cable" d="M31 78v4c0 9 7 10 16 10h57"/>${corps}</svg>`
      : o.h`<svg class="o-linky" viewBox="0 0 112 96" aria-hidden="true"><path class="lk-cable" d="M31 78v4c0 9 7 10 16 10h20c11 0 15-6 15-17V60"/><g class="lk-fiche"><rect class="o-corps" x="73" y="40" width="18" height="22" rx="5"/><path class="lk-broche" d="M78 40v-9M86 40v-9"/></g><path class="lk-mur" d="M104 8v40"/>${corps}</svg>`;
  }

  // Un objet du moteur (pompe, ballon, radiateur) posé dans le dessin de la coupe.
  function poser(svg, x, y, l, hh) {
    for (const [k, v] of [["x", x], ["y", y], ["width", l], ["height", hh]]) svg.setAttribute(k, v);
    svg.style.width = `${l}px`; svg.style.height = `${hh}px`; // la feuille donne une largeur à ces objets : on la remplace ici
    svg.removeAttribute("class");
    return svg;
  }

  // Les zones du chauffage : celle d'en haut (son nom le dit), celle d'en bas.
  function etages(zones) {
    const l = zones.filter((z) => z && z.nom);
    const haut = l.find((z) => /[ée]tage|haut|chambres|nuit/i.test(z.nom)) || null;
    const bas = l.find((z) => z !== haut) || null;
    return l.length === 1 ? { bas: l[0], haut: null, seule: true } : { bas, haut, seule: false };
  }
  const tiede = (z) => (z && z.fait != null ? o.borne((z.fait - 15) / 7, 0, 1).toFixed(2) : "0");

  /** Ce que sait le hub, pour la coupe : ce qui est dessiné et ce qui circule. */
  function sait(D, E) {
    const z = etages(D.zones);
    const internet = D.service.find((s) => s.genre === "internet") || null;
    const machine = E.appareils.find((a) => a.machine) || null;
    const lampes = D.pieces.some((p) => p.lampes.length);
    const n = o.totalAllumees();
    const pac = !!(D.pac || E.pac);
    return { z, internet, machine, lampes, n, pac, marche: o.enChauffe(), eau: D.eau, dehors: D.dehors,
      courant: n > 0 || o.enChauffe() || !!(machine && machine.marche) || !!(internet && internet.ton !== "alerte") || !!E.linky };
  }

  /** La phrase de la coupe, pour les lecteurs d'écran (le dessin, lui, est muet). */
  function dire(D, E, k) {
    const mots = [];
    const zone = (x, nom) => (x && x.fait != null ? `${nom || x.nom} ${o.deg(x.fait)}` : "");
    mots.push(...[zone(k.z.haut), zone(k.z.bas)].filter(Boolean));
    if (k.pac) mots.push(k.marche ? "la pompe à chaleur chauffe" : "la pompe à chaleur ne chauffe pas en ce moment");
    if (k.eau && k.eau.consigne != null) mots.push(`eau chaude à ${o.nb(k.eau.consigne, 0)}°`);
    if (k.lampes) mots.push(k.n ? `${o.pluriel(k.n, "lampe")} ${k.n > 1 ? "allumées" : "allumée"}` : "lampes éteintes");
    if (k.machine) mots.push(`${k.machine.nom.toLowerCase()} ${k.machine.mot || ""}`.trim());
    if (k.dehors) mots.push(`dehors ${o.deg(k.dehors.t)}`);
    mots.push(E.linky ? "le compteur est relié au hub" : "le compteur n'est pas relié au hub");
    return `La maison en coupe : ${mots.join(", ")}.`;
  }

  // ---------- la maison en coupe ----------
  // Le courant (ambre) arrive par le compteur et part vers ce qui marche ; la chaleur (braise) part de la pompe
  // vers les radiateurs et le ballon. Chaque étage prend la teinte de sa température. On ne dessine que ce que
  // le hub connaît : sans pompe, pas de tuyaux ; sans ballon, pas d'eau chaude.
  function coupe(D, E) {
    const { h, sg } = o, k = sait(D, E), { haut, bas, seule } = k.z;
    // Le hub ne sait pas à quel étage est chaque lampe : une lampe allumée éclaire le bas, deux ou plus les deux étages.
    const lampe = (x, y, rang) => sg`<g class="${`cp-lampe${k.n >= rang ? " on" : ""}`}"><path class="cp-halo" d="${`M${x} ${y + 17}l-50 75h100Z`}"/><path class="cp-cordon" d="${`M${x} ${y}v12`}"/><circle cx="${x}" cy="${y + 17}" r="5.5"/></g>`;
    const radiateur = (y) => poser(o.radiateur(), 386, y, 66, 60);
    const tHaut = seule ? tiede(bas) : tiede(haut), tBas = tiede(bas);
    const dessin = h`<svg class="coupe-dessin" viewBox="0 0 600 384" aria-hidden="true">
      <defs><linearGradient id="cd-cp-cone" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:var(--lampe);stop-opacity:0.5"/><stop offset="1" style="stop-color:var(--lampe);stop-opacity:0"/></linearGradient></defs>
      <rect class="cp-terre" x="0" y="318" width="600" height="66"/>
      <rect class="cp-piece" style="${`--t:${tHaut}`}" x="138" y="128" width="324" height="92"/>
      <rect class="cp-piece" style="${`--t:${tBas}`}" x="138" y="226" width="324" height="92"/>
      <path class="cp-comble" d="M140 124 300 48 460 124Z"/>
      ${k.lampes ? [lampe(262, 128, 2), lampe(372, 226, 1)] : null}
      <path class="cp-sol" d="M0 318H600"/>
      <path class="cp-fil-lit" d="${`M0 368H108V296${k.pac ? "M122 296V352H536V318" : ""}${k.internet ? "M122 352H244V260H238" : ""}`}"/>
      <path class="cp-fil reseau" d="M0 368H108V296"/>
      ${k.pac ? sg`<path class="cp-fil pac" d="M122 296V352H536V318"/>` : null}
      ${k.internet ? sg`<path class="cp-fil box" d="M122 352H244V260H238"/>` : null}
      ${k.pac && (bas || k.eau) ? sg`<path class="cp-tuyau-lit" d="${`${bas ? "M500 292H452" : ""}${bas && (haut || seule) ? "M456 292V198H452" : ""}${k.eau ? "M478 292V336H168V318" : ""}`}"/>` : null}
      ${k.pac && bas ? sg`<path class="cp-tuyau" d="M500 292H452"/>` : null}
      ${k.pac && bas && (haut || seule) ? sg`<path class="cp-tuyau" d="M456 292V198H452"/>` : null}
      ${k.pac && k.eau ? sg`<path class="cp-tuyau" d="M478 292V336H168V318"/>` : null}
      <path class="cp-mur" d="M135 318V126M465 318V126M135 223H465M250 226V258"/>
      <path class="cp-toit" d="M110 136 300 44 490 136"/>${k.dehors && k.dehors.gel ? sg`<path class="cp-givre" d="M118 126 300 38 482 126"/>` : null}
      ${k.internet ? sg`<g class="${`cp-box${k.internet.ton === "alerte" ? " coupee" : ""}`}"><rect class="cp-etagere" x="194" y="262" width="50" height="3" rx="1.5"/>
        <g transform="translate(198 232) scale(0.8636)"><path class="o-ouies" d="M34 16V4"/><rect class="o-corps" x="3" y="15" width="38" height="15" rx="6"/><circle class="o-led" cx="12" cy="22.5" r="1.9"/><circle class="o-led l2" cx="19" cy="22.5" r="1.9"/><circle class="o-led l3" cx="26" cy="22.5" r="1.9"/><rect class="o-pied" x="9" y="30" width="5" height="3" rx="1"/><rect class="o-pied" x="30" y="30" width="5" height="3" rx="1"/></g>
        <g class="cp-ondes"><path d="M207 228a11 11 0 0 1 16 0"/><path d="M202 222a18 18 0 0 1 26 0"/></g></g>` : null}
      ${k.machine ? sg`<g class="${`cp-machine${k.machine.marche ? " marche" : ""}`}"><rect class="o-corps" x="200" y="276" width="36" height="42" rx="5"/><circle class="o-grille" cx="218" cy="301" r="11"/><circle class="o-voyant" cx="207" cy="283" r="1.8"/><path class="o-ouies" d="M214 283h16"/></g>` : null}
      ${k.eau ? poser(o.ballon(), 148, 258, 40, 60) : null}
      ${bas ? radiateur(258) : null}${haut || seule ? radiateur(160) : null}
      ${k.pac ? poser(o.pac(), 500, 257, 72, 61.5) : null}
      <g class="${`cp-linky${E.linky ? " relie" : ""}`}"><rect class="cp-linky-corps" x="100" y="246" width="30" height="50" rx="5"/><rect class="cp-linky-ecran" x="105" y="253" width="20" height="11" rx="2"/><circle class="cp-linky-voyant" cx="115" cy="279" r="3"/></g>
    </svg>`;
    const etiquette = (cls, style, dedans) => h`<p class="${`cp-e${cls}`}" style="${style}">${dedans}</p>`;
    const nomZone = (z) => (/rez/i.test(z.nom) ? [h`<span class="long">${z.nom}</span>`, h`<span class="court">RdC</span>`] : z.nom);
    const lk = E.linky
      ? (E.linky.puissance != null ? h`<span class="n">${o.nb(E.linky.puissance / 1000, 1)} kVA</span>` : h`<span>relié</span>`)
      : h`<span>pas relié</span>`;
    return [h`<div class="${`coupe${k.marche ? " marche" : ""}${k.courant ? " courant" : ""}`}" role="img" aria-label="${dire(D, E, k)}">${dessin}
      ${haut && haut.fait != null ? etiquette("", "left:26%;top:35.5%", [h`<small>${haut.nom}</small>`, h`<b class="n">${o.deg(haut.fait)}</b>`]) : null}
      ${bas && bas.fait != null ? etiquette("", "left:44.5%;top:61%", [h`<small>${nomZone(bas)}</small>`, h`<b class="n">${o.deg(bas.fait)}</b>`]) : null}
      ${k.eau && k.eau.consigne != null ? etiquette(" petit", "left:24.5%;top:59.6%", h`<span class="n">eau ${o.nb(k.eau.consigne, 0)}°</span>`) : null}
      ${k.dehors ? etiquette(" petit cp-froid", "right:0;top:53%", [h`<small>dehors</small>`, h`<span class="n">${o.deg(k.dehors.t)}</span>`]) : null}
      ${etiquette(` petit cp-lk${E.linky ? " relie" : ""}`, "left:0;top:47%", [h`<small>Linky</small>`, lk])}
    </div>`,
    h`<div class="legende">${k.courant ? h`<span><i style="background:var(--lampe)"></i>le courant</span>` : null}${k.pac && (bas || k.eau) ? h`<span><i style="background:var(--chauffe)"></i>la chaleur</span>` : null}</div>`];
  }
  function motCoupe(D, E) {
    const k = sait(D, E), mots = [];
    if (k.dehors && k.dehors.gel) mots.push("il gèle dehors");
    if (k.pac) mots.push(k.marche ? "la pompe chauffe" : D.pac && D.pac.etat === "arret" ? "la pompe est à l'arrêt" : "la pompe se repose");
    else if (k.lampes) mots.push(k.n ? `${o.pluriel(k.n, "lampe")} ${k.n > 1 ? "allumées" : "allumée"}` : "tout est éteint");
    return mots.join(", ");
  }

  // ---------- le compteur ----------
  const NOM_TEMPO = { bleu: "Bleu", blanc: "Blanc", rouge: "Rouge" };
  function tempoRang(t) {
    const jour = (nom, c, vide) => o.h`<div class="tp" data-c="${c || "inconnu"}"><i class="tp-pastille"></i><span><small>${nom}</small><b>${c ? NOM_TEMPO[c] : vide}</b></span></div>`;
    return o.h`<div class="tempo-e" role="group" aria-label="Tempo, la couleur du jour EDF">${jour("Aujourd'hui", t.auj, "inconnu")}${jour("Demain", t.demain, "vers 11 h")}</div>`;
  }
  function panneauCompteur(E) {
    const { h, ic } = o, b = E.bilan, l = E.linky;
    if (!l && !b) {
      return h`<section class="panneau compteur-e">
        <div class="sec-t"><h2>${ic("bolt")}Le compteur</h2></div>
        <div class="vide">${linky(false)}<div class="vide-mots"><p>Le hub ne lit pas encore le compteur de la maison : il ne sait donc pas ce qu'elle consomme en tout.</p>
          <p class="mot">Pour le voir ici, branche le module de téléinformation sur le Linky (HA_TELEINFO), ou indique tes compteurs et leurs prix dans energy.yaml.</p></div></div>
        ${E.tempo ? tempoRang(E.tempo) : null}
      </section>`;
    }
    const chiffre = (nom, v, cout) => (v == null ? null : h`<div class="chiffre-e"><small>${nom}</small><b class="n">${kwh(v)}<span> kWh</span></b>${cout != null ? h`<span class="n mot">${euros(cout)}</span>` : null}</div>`);
    const c = b && b.cout;
    return h`<section class="panneau compteur-e">
      <div class="sec-t"><h2>${ic("bolt")}${l ? "Compteur Linky" : "Les compteurs"}</h2>${l && l.periode ? h`<span class="mot periode-e">${l.periode}</span>` : null}</div>
      <div class="lk-rang">${linky(!!l)}
        ${l && l.puissance != null ? h`<div class="puissance-e"><b class="n">${espace(F0.format(l.puissance))}</b><span>VA en ce moment</span></div>` : h`<div class="puissance-e"><span>${l ? "Relié au hub." : "Le bilan vient de energy.yaml."}</span></div>`}</div>
      ${b ? h`<div class="chiffres-e">${chiffre("Aujourd'hui", b.jour, c && c.jour)}${chiffre("Ce mois-ci", b.mois, c && c.mois)}${chiffre("Cette année", b.annee, c && c.annee)}</div>` : null}
      ${E.tempo ? tempoRang(E.tempo) : null}
      ${b && !E.historique ? lienBilan() : null}
    </section>`;
  }
  // La fenêtre Énergie du hub apporte davantage dès qu'il a des compteurs : jour par jour, mois par mois, les coûts.
  const lienBilan = () => o.h`<button class="inc-plus" data-ouvre="energie">Le bilan détaillé, jour par jour et mois par mois${o.ic("chevron-right")}</button>`;

  // ---------- la pompe à chaleur et les appareils mesurés ----------
  function panneauPac(D, E) {
    const { h, ic } = o, p = E.pac;
    if (!p && !E.appareils.length) return null;
    const ch = p && p.parts.find((x) => x.cle === "chauffage"), eau = p && p.parts.find((x) => x.cle === "eau");
    const part = (x, cls, nom) => h`<span class="${cls}" style="${`flex:${Math.max(x.kwh, p.total * 0.12).toFixed(1)}`}" title="${`${nom}, ${x.pct} %`}"><b>${nom}</b><span class="n">${kwh(x.kwh)} kWh</span></span>`;
    const ligne = (a) => h`<div class="ligne objet">${a.machine ? o.fen({ genre: "machine", lampes: [], volets: [] }) : h`<i class="prise-e" aria-hidden="true">${ic("bolt")}</i>`}<span class="ligne-mots"><b>${a.nom}</b>${p && p.total > 0 ? h`<small class="mot">${comparer(a.kwh, p.total)}</small>` : null}</span><span class="fin n">${[a.mot, `${kwh(a.kwh)} kWh au compteur`].filter(Boolean).join(", ")}</span></div>`;
    return h`<section class="panneau">
      <div class="sec-t"><h2>${ic(p ? "engine" : "bolt")}${p ? "Pompe à chaleur" : "Les appareils mesurés"}</h2>${p ? h`<span class="mot n">${kwh(p.total)} kWh depuis sa mise en service</span>` : null}</div>
      ${ch && eau ? h`<div class="barre2" role="img" aria-label="${`Chauffage ${ch.pct} %, eau chaude ${eau.pct} %`}">${part(ch, "a", "Chauffage")}${part(eau, "b", "Eau chaude")}</div>` : null}
      ${ch && eau ? h`<p class="mot pac-mot">${ch.pct >= eau.pct ? `Le chauffage en prend ${ch.pct} %, l'eau chaude ${eau.pct} %.` : `L'eau chaude en prend ${eau.pct} %, le chauffage ${ch.pct} %.`}</p>` : null}
      ${E.appareils.map(ligne)}
    </section>`;
  }
  /** Un appareil face à la pompe à chaleur (comme hubV4EnergyCompare, en plus court). */
  function comparer(x, pac) {
    if (!(pac > 0)) return "";
    if (x >= pac) return "plus que la pompe à chaleur";
    const pct = Math.round((x / pac) * 100);
    return pct < 1 ? "moins de 1 % de la pompe à chaleur" : `à peu près ${pct} % de la pompe à chaleur`;
  }

  // ---------- jour après jour ----------
  // Chaque jour est un puits creusé dans la matière ; ce qu'il a consommé le remplit depuis le fond (la braise du
  // chauffage, puis le bleu de l'eau chaude ; l'ambre du courant pour toute la maison). Une encoche dans chaque puits
  // marque la moyenne : alignées, elles font une ligne. On touche un jour pour lire ses chiffres.
  const COULEUR = { maison: "courant", pac: "chaleur", chauffage: "chaleur", eau: "eau" };
  const LEGENDE = { maison: "toute la maison", pac: "pompe à chaleur", chauffage: "chauffage", eau: "eau chaude" };
  function panneauJours(E) {
    const { h, ic } = o, hi = E.historique, jours = hi.jours, max = echelle(jours), moy = moyenne(jours);
    const s = S();
    if (s.jour == null || s.jour >= jours.length || s.cle !== jours[0].date) { s.jour = jourParDefaut(jours); s.cle = jours[0].date; }
    const l = lecture(hi, s.jour);
    const pc = (v) => (v == null ? 0 : o.borne(v / max * 100, 0, 100)).toFixed(1);
    const jour = (j, i) => {
      const t = totalDe(j), d = dateDe(j.date);
      let bas = 0;
      const parts = j.kwh.map((v, k) => { const y = bas; bas += v || 0; return v ? h`<i class="${`ej-part ${COULEUR[hi.parts[k]]}`}" style="${`--de:${pc(y)};--v:${pc(v)}`}"></i>` : null; });
      const dit = `${j.encours ? "Aujourd'hui, depuis minuit" : nomJour(j.date)} : ${t == null ? "pas de mesure" : `${kwh(t)} kWh`}`;
      return h`<button class="${`ej-j${j.encours ? " encours" : ""}${t == null ? " sans" : ""}`}" id="${`cd-ej-${i}`}" data-ej="${i}" aria-pressed="${i === s.jour}" aria-label="${dit}">
        <span class="ej-puits" style="${moy != null ? `--m:${pc(moy)}` : ""}">${parts}</span>
        <span class="ej-nom"><small>${j.encours ? "auj." : JOURS[d.getDay()].slice(0, 1)}</small><span class="n">${d.getDate()}</span></span></button>`;
    };
    const d0 = dateDe(jours[0].date), duree = jours.length;
    return h`<section class="panneau jours-e">
      <div class="sec-t"><h2>${ic("calendar")}Jour après jour</h2><span class="mot">${hi.quoi === "pac" ? "ce qu'a consommé la pompe à chaleur" : "ce qu'a consommé la maison"}</span></div>
      <div class="ej-lecture" aria-live="polite"><span class="ej-quand">${l.titre}</span> <b class="n">${l.chiffre}</b> <span class="mot">${l.detail}</span></div>
      <div class="ej" role="group" aria-label="${`Ce qui a été consommé chaque jour, depuis le ${d0.getDate()} ${MOIS[d0.getMonth()]}`}" style="${`--n:${duree}`}">${jours.map(jour)}</div>
      <div class="legende">${hi.parts.map((p) => h`<span><i class="${`ej-touche ${COULEUR[p]}`}"></i>${LEGENDE[p]}</span>`)}${moy != null ? h`<span><i class="ej-touche moy"></i>moyenne, ${kwh(moy)} kWh par jour</span>` : null}</div>
      <p class="mot ej-aide">${ic("hand-finger")}${hi.quoi === "pac" ? "Touche un jour pour lire ses chiffres. La pompe compte au kWh près." : "Touche un jour pour lire ses chiffres."}</p>
      ${E.bilan ? lienBilan() : null}
    </section>`;
  }

  // ---------- la page ----------
  function page() {
    const D = o.d(), E = D.energie || propre(null), { h, ic } = o;
    const rien = !E.linky && !E.bilan && !E.pac && !E.historique && !D.zones.length && !D.pac;
    return [h`<main class="page p-energie">${o.tete("Énergie")}
      <div class="col">
        <section class="panneau coupe-p"><div class="sec-t"><h2>${ic("home")}La maison en coupe</h2><span class="mot n">${motCoupe(D, E)}</span></div>
          ${coupe(D, E)}
          ${rien ? h`<p class="mot">Le hub ne connaît encore ni chauffage ni compteur. Le dessin se remplira à mesure que tu les ajoutes.</p>` : null}
        </section>
        ${panneauPac(D, E)}
      </div>
      <div class="col">
        ${panneauCompteur(E)}
        ${E.historique ? panneauJours(E) : null}
      </div>
    </main>`, o.rail("energie"), o.bas("energie")];
  }

  if (typeof cadranMoteur === "object") cadranMoteur.etendre("energie", (outils) => {
    o = outils;
    return {
      ecrans: { energie: page },
      normaliser(out, brut) { out.energie = propre(brut.energie); },
      clic(d) {
        if (d.ej == null || o.S.ecran !== "energie") return null;
        S().jour = +d.ej;
        return true;
      },
      apresRendu() { if (o.S.ecran === "energie") demander(); },
      monter() { demander(); },
    };
  });

  // ---------- les données : seulement avec le tableau de bord ----------
  if (typeof cadranHub === "object") {
    const H = cadranHub;
    const PAC = { chauffage: "sensor.pac_consommation_chauffage", eau: "sensor.pac_consommation_eau_chaude", total: "sensor.pac_consommation_totale" };
    const cache = { historique: null, bilan: null, lu: 0, enCours: false };
    const QUINZE_MIN = 15 * 60_000;
    const valeur = (s) => (H.existe("hubV4EnergyValue") ? hubV4EnergyValue(s) : s && s.state !== "" ? positif(Number(s.state)) : null);

    // Le bilan et l'historique : relus toutes les 15 min au plus, quand Cadran est monté.
    async function lireHistorique() {
      const auj = new Date();
      let rapport = null, hist = null;
      const r = await api("GET", "/api/energy?days=15").catch(() => null);
      if (r && r.status === 200) {
        rapport = bilan(r.data);
        if (rapport) hist = historique("compteur", ["maison"], lignesRapport(r.data), auj);
      }
      if (!hist) {
        // Sans compteur général : les compteurs de la pompe à chaleur ont leurs statistiques par jour.
        const deux = H.etat(PAC.chauffage) && H.etat(PAC.eau);
        const ids = deux ? [PAC.chauffage, PAC.eau] : H.etat(PAC.total) ? [PAC.total] : [];
        if (ids.length) {
          const l = await Promise.all(ids.map((id) => api("GET", `/api/statistics/${id}?period=day&days=15`).catch(() => null)));
          if (l.every((x) => x && x.status === 200)) hist = historique("pac", deux ? ["chauffage", "eau"] : ["pac"], lignesStatistiques(l.map((x) => x.data.points)), auj);
        }
      }
      return { historique: hist, bilan: rapport };
    }
    demander = () => {
      if (cache.enCours || Date.now() - cache.lu < QUINZE_MIN || typeof api !== "function") return;
      cache.enCours = true;
      cache.lu = Date.now();
      // Tant que le hub n'a pas encore envoyé ses états, on ne sait pas quels compteurs il a : on redemandera.
      const etatsLus = H.tous().length > 0;
      lireHistorique().then((r) => {
        if (!etatsLus) cache.lu = 0;
        const avant = JSON.stringify([cache.historique, cache.bilan]);
        cache.historique = r.historique;
        cache.bilan = r.bilan;
        if (JSON.stringify([cache.historique, cache.bilan]) !== avant) H.rafraichir();
      }).catch(() => {}).finally(() => { cache.enCours = false; });
    };

    H.bloc("energie", () => {
      const tous = H.tous();
      const linkyRelie = tous.some((s) => s.entity_id.startsWith("sensor.linky_"));
      const periode = H.etat("sensor.linky_periode");
      const auj = typeof TEMPO_TODAY === "string" ? H.etat(TEMPO_TODAY) : null;
      const demain = typeof TEMPO_TOMORROW === "string" ? H.etat(TEMPO_TOMORROW) : null;
      let pac = null;
      if (H.existe("hubV4PacReading")) {
        const r = H.lire(() => hubV4PacReading());
        if (r) pac = { total: r.total, parts: r.parts.map((x) => ({ cle: x.key === "heating" ? "chauffage" : "eau", kwh: x.kwh, pct: x.pct })) };
      } else {
        const t = valeur(H.etat(PAC.total));
        if (t != null) pac = { total: t, parts: [] };
      }
      const appareils = [];
      if (H.existe("hubV4EnergyMachines")) {
        for (const { machine, meter } of H.lire(() => hubV4EnergyMachines(), [])) {
          appareils.push({ nom: H.nom(machine), kwh: valeur(meter), machine: true, marche: machine.state === "En marche", mot: motMachine(machine.state) });
        }
        if (H.existe("hubV4EnergyMeters")) {
          const pris = H.lire(() => hubV4EnergyMachines().map((m) => m.meter.entity_id), []);
          for (const s of H.lire(() => hubV4EnergyMeters(tous, pris), []).slice(0, 6 - appareils.length)) {
            appareils.push({ nom: H.nom(s), kwh: valeur(s), machine: false, marche: false, mot: "" });
          }
        }
      }
      return {
        linky: linkyRelie ? { puissance: valeur(H.etat("sensor.linky_puissance")), periode: H.pret(periode) ? periode.state : null } : null,
        bilan: cache.bilan,
        tempo: auj ? { auj: tempo(auj.state), demain: tempo(demain && demain.state) } : null,
        pac,
        appareils,
        historique: cache.historique,
      };
    });
  }

  return { pur };
})();
