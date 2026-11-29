// Tableau de bord — l'apparence « Cadran » : les heures du chauffage.
//
// Changer l'heure du confort ou de l'éco depuis l'anneau : c'est réécrire
// l'heure d'une automatisation du hub, après confirmation.
// Une extension du moteur (cadranMoteur.etendre, cadran.js) et des données
// (cadranHub, cadran-donnees.js).
//
// Le programme n'est pas un objet du hub : il se déduit des automatisations à
// heure fixe qui posent un préréglage (cadranPur.segmentsChauffage). Chaque
// passage (« confort à 6 h 15 ») est une borne de D.horaires :
//   { auto, nom, h, mode: "f-confort" | "f-eco", jours: null | [0..6],
//     sousCondition, dans: [indices de D.jours], reglable }
// Une borne n'est réglable que si son automatisation se réécrit sans risque :
// de l'éditeur, valide, un seul déclencheur à heure fixe, seule à porter ce
// passage, et ce compte a le droit de la modifier.
// Pendant qu'on tire une braise de la spirale ou l'heure de la phrase, tout
// suit (anneau, spirale, phrase) ; rien ne part au relâchement : un bandeau
// dit le changement, avec « Appliquer » et « Annuler ».
const cadranHoraires = (() => {
  "use strict";

  // ------------------------------------------------------------ Les calculs (sans écran)

  const QUART = 0.25;
  const BORNES = [0.25, 23.75]; // une heure ne traverse pas minuit
  const PRES = 0.006; // deux heures « égales » (les segments sont arrondis au centième)
  const pres = (a, b) => Math.abs(a - b) < PRES;
  const quart = (h) => Math.round(h * 4) / 4;
  const borne = (x, a, b) => Math.min(b, Math.max(a, x));
  const unOuPlus = (v) => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
  const arrondi = (v) => Math.round(v * 100) / 100;
  const JOURS = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
  const NOM = { "f-confort": "confort", "f-eco": "éco" };

  /** 6,75 → « 6 h 45 » ; 0 → « minuit » (comme le moteur). */
  function heureMots(t) {
    const m = Math.round(t * 60), a = Math.floor(m / 60) % 24, b = m % 60;
    return a === 0 && b === 0 ? "minuit" : `${a} h${b ? " " + String(b).padStart(2, "0") : ""}`;
  }

  /** 6,75 → « 06:45:00 » (l'heure d'un déclencheur, à la minute). */
  function texteHeure(h) {
    const m = borne(Math.round(h * 60), 0, 24 * 60 - 1);
    return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00`;
  }

  /** « 06:30 » ou « 06:30:15 » → 6,5… ; autre chose (une entité…) → null. */
  function lireHeure(texte) {
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(typeof texte === "string" ? texte.trim() : "");
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59 || Number(m[3] ?? 0) > 59) return null;
    return Number(m[1]) + Number(m[2]) / 60 + Number(m[3] ?? 0) / 3600;
  }

  /** L'heure d'une automatisation qui n'a qu'un déclencheur, à heure fixe : { h, texte }, sinon null. */
  function heureSeule(config) {
    const declencheurs = unOuPlus(config?.triggers);
    if (declencheurs.length !== 1) return null;
    const t = declencheurs[0];
    if (!t || typeof t !== "object" || t.trigger !== "time") return null;
    const at = unOuPlus(t.at);
    if (at.length !== 1) return null;
    const h = lireHeure(at[0]);
    return h === null ? null : { h, texte: at[0] };
  }

  /** La même configuration, à une autre heure : seule l'heure du déclencheur change. Null si elle ne s'y prête pas. */
  function avecHeure(config, h) {
    if (!heureSeule(config) || !Number.isFinite(h)) return null;
    const copie = JSON.parse(JSON.stringify(config));
    const t = Array.isArray(copie.triggers) ? copie.triggers[0] : copie.triggers;
    t.at = Array.isArray(t.at) ? [texteHeure(h)] : texteHeure(h);
    return copie;
  }

  /** Une automatisation qu'on sait réécrire : de l'éditeur (pas du fichier), valide, une seule heure fixe. */
  function modifiable(entree) {
    return !!entree && entree.source === "editor" && !entree.error && !!entree.config
      && entree.config.id === entree.id && heureSeule(entree.config) !== null;
  }

  const debutJour = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const plusJours = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  const heureDe = (d) => d.getHours() + d.getMinutes() / 60 + d.getSeconds() / 3600;

  /**
   * Une automatisation sous condition (l'agenda, une présence…) compte-t-elle ?
   * - aujourd'hui, une fois son heure passée : ce qu'elle a fait ce matin
   *   (son dernier passage date d'aujourd'hui) ;
   * - sinon, ce qui se prévoit (`prevu` : vrai ou faux d'après l'agenda et le
   *   jour, voir cadran-prevoir.js) ;
   * - sinon, le jour type : ce qu'elle a fait à son dernier passage d'avant
   *   aujourd'hui (les traces gardées par le hub), à défaut son dernier passage.
   */
  function retenue(entree, r, { debut, traces = [], aujourdhui = false, prevu = null }) {
    const run = entree?.last_run;
    const quand = (x) => (x && typeof x.started === "string" ? Date.parse(x.started) : NaN);
    if (aujourdhui && run) {
      const t = quand(run);
      if (Number.isFinite(t) && t >= debut && heureDe(new Date(t)) >= r.h - 1 / 60) return run.outcome === "finished";
    }
    if (prevu === true || prevu === false) return prevu;
    const avant = [...unOuPlus(traces), run].filter((x) => Number.isFinite(quand(x)) && quand(x) < debut).sort((a, b) => quand(b) - quand(a))[0];
    if (avant) return avant.outcome === "finished";
    return run?.outcome === "finished";
  }

  /** Les passages du programme d'une date, tels que segmentsChauffage les compte. */
  function bornesDuJour(automatisations, date, zones, retenir, P) {
    const suivies = Array.isArray(zones) && zones.length > 0 ? new Set(zones) : null;
    const jour = date.getDay(), out = [];
    for (const entree of unOuPlus(automatisations)) {
      if (!entree || entree.enabled === false || entree.error || !entree.config || entree.config.enabled === false) continue;
      const lus = P.lireAutomatisation(entree.config);
      if (!lus) continue;
      for (const r of lus) {
        if (r.sousCondition && !retenir(entree, r, date)) continue;
        if (r.jours !== null && !r.jours.has(jour)) continue;
        if (!(suivies ? r.ids.filter((id) => suivies.has(id)) : r.ids).length) continue;
        out.push({ entree, h: arrondi(r.h), mode: r.mode, jours: r.jours ? [...r.jours].sort((a, b) => a - b) : null, sousCondition: r.sousCondition });
      }
    }
    return out;
  }

  /**
   * Le programme des n jours à venir, et ses passages : { bornes, jours: [{ chauffage, poste }] }.
   * `poste` : le programme du jour n'est pas celui du jour type (le plus fréquent de la semaine).
   * Aujourd'hui est exact pour les automatisations sous condition déjà passées ; les jours à venir
   * suivent ce que `prevoir(entree, réglage, date)` sait dire d'avance (l'agenda), sinon le jour type.
   */
  function programme({ automatisations, editable = false, maintenant = new Date(), n = 5, zones = null, traces = null, prevoir = null, P = typeof cadranPur === "object" ? cadranPur : null } = {}) {
    if (!Array.isArray(automatisations) || !P) return null;
    const aujourdhui = debutJour(maintenant), debut = aujourdhui.getTime();
    const tracesDe = (id) => (traces && typeof traces.get === "function" ? traces.get(id) : traces?.[id]) || [];
    const prevu = (e, r, d) => (typeof prevoir === "function" && d ? prevoir(e, r, d) : null);
    const type = (e, r, d) => retenue(e, r, { debut, traces: tracesDe(e.id), prevu: prevu(e, r, d) });
    const exact = (e, r, d) => retenue(e, r, { debut, traces: tracesDe(e.id), aujourdhui: true, prevu: prevu(e, r, d) });
    // le jour type : le programme le plus fréquent de la semaine
    const compte = new Map();
    for (let i = 0; i < 7; i += 1) {
      const s = P.segmentsChauffage(automatisations, plusJours(aujourdhui, i), zones, type);
      if (s) compte.set(JSON.stringify(s), (compte.get(JSON.stringify(s)) || 0) + 1);
    }
    let typeCle = null;
    for (const [cle, k] of compte) if (typeCle === null || k > compte.get(typeCle)) typeCle = cle;
    const bornes = new Map(), doublons = new Set(), jours = [];
    for (let i = 0; i < n; i += 1) {
      const date = plusJours(aujourdhui, i), regle = i === 0 ? exact : type;
      const chauffage = P.segmentsChauffage(automatisations, date, zones, regle);
      jours.push({ chauffage, poste: !!chauffage && typeCle !== null && JSON.stringify(chauffage) !== typeCle });
      if (!chauffage) continue;
      const duJour = bornesDuJour(automatisations, date, zones, regle, P);
      for (const x of duJour) {
        // deux automatisations au même passage : aucune ne se règle seule
        if (duJour.some((y) => y !== x && y.entree.id !== x.entree.id && pres(y.h, x.h) && y.mode === x.mode)) doublons.add(x.entree.id);
        const cle = `${x.entree.id}|${x.h}|${x.mode}`;
        if (!bornes.has(cle)) {
          const seule = heureSeule(x.entree.config);
          bornes.set(cle, {
            auto: String(x.entree.id), nom: String(x.entree.config.alias || x.entree.id), h: x.h, mode: x.mode, jours: x.jours,
            sousCondition: x.sousCondition, dans: [], reglable: editable === true && modifiable(x.entree) && !!seule && pres(arrondi(seule.h), x.h),
          });
        }
        bornes.get(cle).dans.push(i);
      }
    }
    const liste = [...bornes.values()].map((b) => (doublons.has(b.auto) ? { ...b, reglable: false } : b)).sort((a, b) => a.h - b.h);
    return { bornes: liste, jours };
  }

  /** La course permise d'un passage : sans traverser un autre passage des mêmes jours (à 15 min près), ni minuit. */
  function voisines(bornes, b) {
    let bas = BORNES[0] - QUART, haut = BORNES[1] + QUART;
    for (const x of bornes) {
      if (x === b || (x.auto === b.auto && x.mode === b.mode && pres(x.h, b.h)) || !x.dans.some((i) => b.dans.includes(i))) continue;
      if (x.h < b.h - PRES) bas = Math.max(bas, x.h);
      else if (x.h > b.h + PRES) haut = Math.min(haut, x.h);
      else return [b.h, b.h]; // deux passages à la même heure : on n'y touche pas
    }
    return [Math.min(b.h, Math.max(BORNES[0], bas + QUART)), Math.max(b.h, Math.min(BORNES[1], haut - QUART))];
  }

  /** L'heure voulue, au quart d'heure, dans sa course. */
  const borner = (bornes, b, h) => { const [mi, ma] = voisines(bornes, b); return borne(quart(h), mi, ma); };

  /**
   * Déplacer un passage dans D (sur place) : la borne et les segments des jours où elle compte.
   * Vrai si la borne est trouvée. Un passage qui ne change pas de mode (confort sur confort) n'a pas de trait à bouger.
   */
  function deplacer(d, auto, mode, de, vers) {
    const b = (d.horaires || []).find((x) => x.auto === auto && x.mode === mode && pres(x.h, de));
    if (!b) return false;
    for (const i of b.dans) {
      const s = d.jours && d.jours[i] && d.jours[i].chauffage;
      if (!Array.isArray(s)) continue;
      const k = s.findIndex((x, j) => j > 0 && pres(x[0], de) && x[2] === mode && s[j - 1][2] !== mode);
      if (k > 0) { s[k][0] = vers; s[k - 1][1] = vers; }
    }
    b.h = vers;
    return true;
  }

  /** Les jours d'une borne, en mots : « tous les jours », « du lundi au vendredi », « le samedi et le dimanche ». */
  function portee(b) {
    const j = b.jours;
    let s;
    if (!j || j.length === 7) s = "Tous les jours";
    else if (j.join() === "1,2,3,4,5") s = "Du lundi au vendredi";
    else {
      const noms = [...j].sort((x, y) => ((x + 6) % 7) - ((y + 6) % 7)).map((x) => `le ${JOURS[x]}`);
      s = noms.length < 2 ? noms.join("") : `${noms.slice(0, -1).join(", ")} et ${noms[noms.length - 1]}`;
      s = s.charAt(0).toUpperCase() + s.slice(1);
    }
    return b.sousCondition ? `${s}, quand sa condition est remplie` : s;
  }

  /** « Confort à 6 h 45 au lieu de 6 h 15 ». */
  const dire = (mode, h, h0) => `${mode === "f-eco" ? "Éco" : "Confort"} à ${heureMots(h)} au lieu de ${heureMots(h0)}`;

  /** D.horaires sous une forme sûre (inconnu : []). */
  function valider(liste) {
    if (!Array.isArray(liste)) return [];
    return liste.filter((b) => b && typeof b.auto === "string" && Number.isFinite(b.h) && b.h >= 0 && b.h <= 24 && NOM[b.mode])
      .map((b) => ({
        auto: b.auto, nom: typeof b.nom === "string" ? b.nom : b.auto, h: b.h, mode: b.mode,
        jours: Array.isArray(b.jours) ? b.jours.filter((x) => Number.isInteger(x) && x >= 0 && x <= 6) : null,
        sousCondition: b.sousCondition === true,
        dans: Array.isArray(b.dans) ? b.dans.filter((x) => Number.isInteger(x) && x >= 0) : [],
        reglable: b.reglable === true,
      }));
  }
  const segmentsSurs = (s) => s === null || (Array.isArray(s) && s.every((x) => Array.isArray(x) && Number.isFinite(x[0]) && Number.isFinite(x[1]) && typeof x[2] === "string"));

  // ------------------------------------------------------------ L'extension du moteur

  let o = null; // les outils du moteur
  let tire = null; // le geste en cours : { c, x0, y0, h0, parti }
  let refocus = null, monFocus = null; // le focus à rendre après un rendu (les braises sont posées après le rendu)
  const S_ = () => o.S;
  const etat = () => S_().horaires || null; // { auto, mode, h0, h, etat: "pret" | "envoi" }
  const cleDe = (b) => `horaire:${b.auto}`;
  const choix = (v) => `[data-c="${typeof CSS === "object" && CSS.escape ? CSS.escape(v) : v}"]`;
  const borneDe = (x) => {
    const id = typeof x === "string" ? x : x && x.dataset ? String(x.dataset.c || "").slice(8) : "";
    return (o.d().horaires || []).find((b) => b.auto === id && b.reglable) || null;
  };
  const enEnvoi = () => !!(etat() && etat().etat === "envoi");
  const vibrer = () => { try { if (!o.calme() && typeof navigator === "object" && navigator.vibrate) navigator.vibrate(4); } catch { /* sans vibreur */ } };

  // Ce qui se lit d'un passage réglable, pour un lecteur d'écran.
  function aria(e, b) {
    const [mi, ma] = voisines(o.d().horaires, b);
    e.setAttribute("aria-valuemin", Math.round(mi * 60));
    e.setAttribute("aria-valuemax", Math.round(ma * 60));
    e.setAttribute("aria-valuenow", Math.round(b.h * 60));
    e.setAttribute("aria-valuetext", heureMots(b.h));
  }

  // L'heure du prochain passage, dans la phrase de l'accueil : un mot qu'on tire.
  function motHeure(suite) {
    const [a, , mode] = suite;
    const b = (o.d().horaires || []).find((x) => x.reglable && x.mode === mode && pres(x.h, a) && x.dans.includes(0));
    if (!b) return null;
    const e = o.h`<span class="mot-h" data-c="${cleDe(b)}" role="slider" tabindex="0" aria-label="${`Heure du passage en ${NOM[b.mode]}. ${portee(b)}.`}">${heureMots(b.h)}</span>`;
    aria(e, b);
    return e;
  }

  // Une braise de la spirale : là où le chauffage change de mode, sur le tour du jour regardé.
  function geometrie(b, d0) {
    const T = d0 * 24 + b.h, [x, y] = o.spiXY(T);
    let [tx, ty] = o.spiXY(T, 32);
    const bord = Math.abs(tx) > 245;
    if (bord) { tx = x; ty = y - 33; }
    return { x, y, tx: tx - x, ty: ty - y + 5, ancre: bord ? "middle" : tx < -40 ? "end" : tx > 40 ? "start" : "middle" };
  }
  function prise(b, d0) {
    const g = geometrie(b, d0);
    const e = o.sg`<g class="${`spi-prise ${b.mode}`}" data-c="${cleDe(b)}" transform="${`translate(${g.x.toFixed(1)} ${g.y.toFixed(1)})`}" role="slider" tabindex="0" aria-label="${`Passage en ${NOM[b.mode]}. ${portee(b)}.`}"><circle class="cible" r="44"/><circle class="braise" r="11"/><text class="spi-h" x="${g.tx.toFixed(1)}" y="${g.ty.toFixed(1)}" text-anchor="${g.ancre}">${heureMots(b.h)}</text></g>`;
    aria(e, b);
    return e;
  }
  function poserPrise(e, b, d0) {
    const g = geometrie(b, d0), t = e.querySelector(".spi-h");
    e.setAttribute("transform", `translate(${g.x.toFixed(1)} ${g.y.toFixed(1)})`);
    if (t) { t.setAttribute("x", g.tx.toFixed(1)); t.setAttribute("y", g.ty.toFixed(1)); t.setAttribute("text-anchor", g.ancre); t.textContent = heureMots(b.h); }
    aria(e, b);
  }
  // Les passages qu'on voit sur le tour d'un jour : un vrai changement de mode, à cette heure-là.
  function visibles(d0) {
    const d = o.d(), j = d.jours[d0], s = j && j.chauffage;
    if (!Array.isArray(s)) return [];
    return (d.horaires || []).filter((b) => b.reglable && b.dans.includes(d0) && s.some((x, k) => k > 0 && pres(x[0], b.h) && x[2] === b.mode && s[k - 1][2] !== b.mode));
  }

  // Le bandeau : ce qui changerait, avec « Appliquer » et « Annuler ». Rien ne part sans lui.
  function bandeau() {
    const a = etat(), b = a && (o.d().horaires || []).find((x) => x.auto === a.auto);
    if (!a || !b) return null;
    const envoi = a.etat === "envoi";
    return o.h`<div class="${`horaire-bandeau${envoi ? " envoi" : ""}`}" id="cd-horaire" role="group" aria-label="Changer l'heure du chauffage" tabindex="-1">
      <span class="hb-braise" aria-hidden="true">${o.ic("flame")}</span>
      <span class="hb-mots" role="status"><b>${dire(a.mode, a.h, a.h0)}</b><small>${envoi ? "Enregistrement dans le hub…" : `${portee(b)}, par « ${b.nom} ».`}</small></span>
      <span class="hb-touches"><button class="btn" data-horaire="annuler" id="cd-horaire-annuler" ${{ disabled: envoi }}>Annuler</button><button class="btn btn-fort" data-horaire="appliquer" id="cd-horaire-appliquer" ${{ disabled: envoi }}>${o.ic("check")}Appliquer</button></span>
    </div>`;
  }
  function poserBandeau() {
    const app = o.$("#cd-app"), avant = o.$("#cd-horaire"), n = bandeau();
    if (avant) avant.remove();
    const main = app && app.querySelector(":scope > main");
    if (n && main) main.appendChild(n);
  }

  // Pendant le geste : on ne redessine rien, on remplace ce qui dépend de l'heure.
  function remplir(e, contenu) { const f = document.createDocumentFragment(); o.inserer(f, contenu); e.replaceChildren(f); }
  function majPartielle() {
    const d = o.d(), app = o.$("#cd-app");
    if (app) app.classList.remove("trace"); // les anneaux ne se retracent pas
    const ach = o.$("#cd-a-chauffe");
    if (ach) remplir(ach, o.arcsChauffe());
    for (const e of o.$$('.mot-h[data-c^="horaire:"]')) { const b = borneDe(e); if (b) { e.textContent = heureMots(b.h); aria(e, b); } }
    const spi = o.$("#cd-spi");
    if (spi) {
      const prises = [...spi.querySelectorAll(".spi-prise")];
      for (const n of [...spi.childNodes]) if (!prises.includes(n)) n.remove();
      const f = document.createDocumentFragment();
      o.inserer(f, o.spiDedans());
      spi.insertBefore(f, prises[0] || null);
      for (const e of prises) { const b = borneDe(e); if (b) poserPrise(e, b, o.S.spi); }
      const c = o.$("#cd-spi-centre"), l = o.$("#cd-spi-liste"), m = o.$("#cd-spi-mot");
      if (c) remplir(c, o.spiCentre());
      if (l) remplir(l, o.spiListe());
      if (m) m.textContent = o.spiMot(d.jours[0]);
    }
    poserBandeau();
  }

  // Changer l'aperçu : une seule heure à la fois ; en toucher une autre remet la première à sa place.
  function aller(b, h) {
    const d = o.d(), a = etat();
    if (a && a.auto !== b.auto) { deplacer(d, a.auto, a.mode, a.h, a.h0); o.S.horaires = null; }
    const h0 = etat() ? etat().h0 : b.h;
    if (pres(h, b.h)) return false;
    deplacer(d, b.auto, b.mode, b.h, h);
    o.S.horaires = pres(h, h0) ? null : { auto: b.auto, mode: b.mode, h0, h, etat: "pret" };
    return true;
  }
  function annuler() {
    const a = etat();
    if (!a || a.etat === "envoi") return;
    deplacer(o.d(), a.auto, a.mode, a.h, a.h0);
    o.S.horaires = null;
    refocus = choix(`horaire:${a.auto}`);
  }
  function appliquer() {
    const a = etat();
    if (!a || a.etat === "envoi") return;
    a.etat = "envoi";
    refocus = "#cd-horaire";
    let fini_ = false;
    const fin = () => {
      if (fini_) return;
      fini_ = true;
      // réussi ou non, l'anneau montre ensuite ce que le hub a vraiment (relu par l'hôte)
      if (o.S.horaires === a) o.S.horaires = null;
      // relire, puis redessiner : l'aperçu valait déjà le nouvel état, D peut n'avoir pas changé (le bandeau, si)
      if (o.monte()) { o.rafraichir(); o.rendre(); }
    };
    o.ordre("horaire", a.auto, a.h, a.h0, fin);
    // un hôte sans ordre « horaire » ne rappelle jamais : rien n'est parti, on revient à l'état réel
    const hote = o.hote();
    if (!hote || !hote.ordres || typeof hote.ordres.horaire !== "function") fin();
  }

  function apresRendu() {
    const racine = o.racine(), d = o.d();
    if (!racine) return;
    // ailleurs qu'à l'accueil ou au chauffage, l'aperçu n'a plus de sens : il se défait
    if (etat() && etat().etat === "pret" && !["accueil", "piece", "chauffage"].includes(o.S.ecran)) { annuler(); refocus = null; setTimeout(() => { if (o.monte()) o.rendre(); }, 0); return; }
    const spi = o.$("#cd-spi");
    if (spi && d.jours[o.S.spi]) {
      const l = visibles(o.S.spi);
      for (const b of l) spi.appendChild(prise(b, o.S.spi));
      const aide = l.length ? o.$(".spi-aide") : null;
      if (aide && aide.lastChild && aide.lastChild.nodeType === 3) aide.lastChild.textContent = "Un tour, c'est un jour : minuit en bas, midi en haut. Tire une braise pour changer l'heure du chauffage.";
    }
    poserBandeau();
    const a = document.activeElement, perdu = !a || a === document.body || !racine.contains(a);
    const cible = refocus || (perdu ? monFocus : null);
    refocus = null;
    if (cible) { const e = o.$(cible); if (e && document.activeElement !== e) e.focus({ preventScroll: true }); }
  }

  // Le focus sur une de nos touches : retenu, pour le rendre après un rendu.
  function auFocus(ev) {
    const e = ev.target;
    if (!e || !e.closest) { monFocus = null; return; }
    const c = e.closest('[data-c^="horaire:"]');
    monFocus = c ? choix(c.dataset.c) : e.id && e.id.startsWith("cd-horaire") ? `#${e.id}` : null;
  }

  if (typeof cadranMoteur === "object" && cadranMoteur) cadranMoteur.etendre("horaires", (outils) => {
    o = outils;
    return {
      normaliser(out, brut) {
        const p = brut && brut.horaires;
        out.horaires = valider(p && p.bornes);
        if (p && Array.isArray(p.jours)) {
          p.jours.forEach((x, i) => {
            if (!out.jours[i] || !x || !segmentsSurs(x.chauffage)) return;
            out.jours[i].chauffage = x.chauffage && x.chauffage.map((s) => [s[0], s[1], s[2]]);
            out.jours[i].poste = x.poste === true;
          });
        }
        // l'aperçu (ou l'envoi) en cours tient sur chaque D reçu ; si le passage a changé entre-temps, il tombe
        const a = o && o.S.horaires;
        if (a && !deplacer(out, a.auto, a.mode, a.h0, a.h) && a.etat === "pret") o.S.horaires = null;
      },
      motHeure,
      clic(d) {
        if (d.horaire === "annuler") { annuler(); return true; }
        if (d.horaire === "appliquer") { appliquer(); return true; }
        return false;
      },
      clavier(ev) {
        if (ev.key === "Escape" && etat() && etat().etat === "pret") { annuler(); o.rendre(); return true; }
        const c = ev.target && ev.target.closest && ev.target.closest('[data-c^="horaire:"]');
        if (!c) return false;
        const pas = { ArrowRight: QUART, ArrowUp: QUART, ArrowLeft: -QUART, ArrowDown: -QUART, PageUp: 1, PageDown: -1 }[ev.key];
        const bout = { Home: 0, End: 1 }[ev.key];
        if (pas == null && bout == null) return false;
        ev.preventDefault();
        const b = borneDe(c);
        if (!b || enEnvoi()) return true;
        const [mi, ma] = voisines(o.d().horaires, b);
        if (aller(b, bout != null ? [mi, ma][bout] : borner(o.d().horaires, b, b.h + pas))) vibrer();
        refocus = choix(c.dataset.c);
        o.rendre();
        return true;
      },
      curseurs: {
        horaire: {
          glisse(ev, c) {
            const b = borneDe(c);
            if (!b || enEnvoi()) return;
            if (!tire || tire.c !== c) { tire = { c, x0: ev.clientX, y0: ev.clientY, h0: b.h, parti: false }; c.classList.add("tenu"); }
            if (!tire.parti) { if (Math.hypot(ev.clientX - tire.x0, ev.clientY - tire.y0) < 6) return; tire.parti = true; }
            let h;
            if (c.classList.contains("mot-h")) h = tire.h0 + Math.round((ev.clientX - tire.x0) / 12) * QUART;
            else {
              // l'heure sous le doigt (minuit en bas, sens des aiguilles), du côté de minuit le plus proche de l'heure tenue
              const svg = c.ownerSVGElement || c.closest("svg"), r = svg.getBoundingClientRect();
              let t = Math.atan2(-(ev.clientX - r.left - r.width / 2), ev.clientY - r.top - r.height / 2) / (2 * Math.PI) * 24;
              if (t < 0) t += 24;
              h = [t - 24, t, t + 24].reduce((m, x) => (Math.abs(x - b.h) < Math.abs(m - b.h) ? x : m));
            }
            h = borner(o.d().horaires, b, h);
            if (document.activeElement === c) refocus = choix(c.dataset.c);
            if (aller(b, h)) { majPartielle(); vibrer(); }
          },
          ordre() { if (tire) { if (document.activeElement === tire.c) refocus = choix(tire.c.dataset.c); tire = null; } }, // relâché : rien ne part, le bandeau attend
        },
      },
      apresRendu,
      monter() { const r = o.racine(); if (r) r.addEventListener("focusin", auFocus); },
      demonter() { const r = o.racine(); if (r) r.removeEventListener("focusin", auFocus); tire = null; refocus = monFocus = null; o.S.horaires = null; },
    };
  });

  // ------------------------------------------------------------ Les données et l'ordre (le tableau de bord)

  if (typeof cadranHub === "object" && cadranHub && typeof cadranOrdres === "object") {
    const H = cadranHub;
    const NOM_MODE = { "f-confort": "Confort", "f-eco": "Éco" };
    const traces = { lu: -1, parId: new Map() };
    const dire_ = (texte) => { if (H.existe("flash")) H.lire(() => flash(texte)); };

    // Les dernières exécutions des automatisations sous condition (pour le jour type), relues avec le programme.
    function lireTraces(liste, lu) {
      traces.lu = lu;
      if (!H.existe("api") || typeof cadranPur !== "object") return;
      const ids = liste.filter((e) => e && e.config && (H.lire(() => cadranPur.lireAutomatisation(e.config), null) || []).some((r) => r.sousCondition)).map((e) => e.id);
      Promise.all(ids.map((id) => api("GET", `/api/automations/${encodeURIComponent(id)}/traces`).then(({ status, data }) => {
        if (status === 200 && Array.isArray(data?.traces)) traces.parId.set(id, data.traces.map((t) => ({ started: t.started, outcome: t.outcome })));
      }).catch(() => {}))).then(() => { if (ids.length) H.rafraichir(); });
    }

    H.bloc("horaires", () => {
      const p = H.programme();
      if (!p || !p.liste) return null;
      if (p.lu !== traces.lu) lireTraces(p.liste, p.lu);
      return programme({ automatisations: p.liste, editable: p.editable, maintenant: new Date(), zones: H.zones(), traces: traces.parId, prevoir: H.prevu });
    });

    // La confirmation d'identité du hub (editor.js) : `ensuite` si elle est donnée, `sinon` si on la ferme.
    function identite(ensuite, sinon) {
      const fenetre = document.querySelector("#confirm");
      if (!H.existe("askConfirmation") || !fenetre) { sinon(); return; }
      let fait = false;
      askConfirmation(() => { fait = true; ensuite(); });
      fenetre.addEventListener("close", () => { if (!fait) sinon(); }, { once: true });
    }

    async function enregistrer(id, config) {
      const { status, data } = await api("PUT", `/api/automations/${encodeURIComponent(id)}`, { config });
      if (status === 403 && data?.confirm) {
        return new Promise((fin) => identite(() => enregistrer(id, config).then(fin, () => fin("Le hub ne répond pas : rien n'est changé.")), () => fin("Rien n'est changé.")));
      }
      if (status !== 200 && status !== 201) return `Rien n'est changé : ${String(data?.error || "le hub a refusé").replace(/\.$/, "")}.`;
      return true;
    }

    // Relire l'automatisation, ne changer que l'heure, vérifier, enregistrer : vrai, ou le message du refus.
    async function ecrire(auto, h, avant, sortie) {
      if (!H.existe("api")) return "Rien n'est changé : le hub n'est pas joignable.";
      const { status, data } = await api("GET", "/api/automations");
      if (status !== 200 || !Array.isArray(data?.automations)) return "Rien n'est changé : le hub ne donne pas ses automatisations.";
      const entree = data.automations.find((e) => e && e.id === auto);
      if (!entree || data.editable !== true || !modifiable(entree)) return "Cette heure ne se règle pas d'ici : ouvre l'automatisation.";
      const seule = heureSeule(entree.config);
      sortie.mode = (H.lire(() => cadranPur.lireAutomatisation(entree.config), null) || [])[0]?.mode;
      if (!Number.isFinite(avant) || Math.abs(seule.h - avant) > 1 / 60) return "L'automatisation a changé entre-temps : rien n'est changé.";
      const config = avecHeure(entree.config, h);
      const verif = await api("POST", "/api/automations/check", { config });
      if (verif.status !== 200) return `Rien n'est changé : ${String(verif.data?.error || "automatisation refusée").replace(/\.$/, "")}.`;
      return enregistrer(auto, config);
    }

    /**
     * Changer l'heure d'un passage du chauffage : `auto` (identifiant de l'automatisation), `h` (heure voulue),
     * `avant` (l'heure qu'on lui connaît), `fin(ok)` appelé une fois le programme relu. Rend une promesse (vrai si
     * c'est enregistré). Le hub dit lui-même le résultat ; en cas de refus, l'anneau revient à l'état réel.
     */
    cadranOrdres.horaire = (auto, h, avant, fin) => {
      const sortie = { mode: null };
      return Promise.resolve()
        .then(() => (typeof auto === "string" && Number.isFinite(h) ? ecrire(auto, quart(h), avant, sortie) : "Rien n'est changé."))
        .catch(() => "Le hub ne répond pas : rien n'est changé.")
        .then(async (r) => {
          if (r === true) dire_(`${NOM_MODE[sortie.mode] || "Le chauffage"} à ${heureMots(quart(h))} : c'est enregistré.`);
          else dire_(r);
          await H.relireProgramme().catch(() => {});
          return r === true;
        })
        .then((ok) => { if (typeof fin === "function") H.lire(() => fin(ok)); return ok; });
    };
  }

  return { heureMots, texteHeure, lireHeure, heureSeule, avecHeure, modifiable, retenue, bornesDuJour, programme, voisines, borner, deplacer, portee, dire, valider };
})();
