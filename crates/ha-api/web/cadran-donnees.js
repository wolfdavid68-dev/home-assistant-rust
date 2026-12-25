// Tableau de bord — l'apparence « Cadran » : ses données.
//
// L'état du hub (entities, areas, la météo, l'agenda, le chauffage…) devient
// un objet `D` neuf, celui que dessine le moteur (cadran.js) ; les ordres du
// moteur partent par les fonctions du tableau de bord (callService…), qui
// disent elles-mêmes les refus. Voir le contrat entre le moteur et les données.
//
// Chargé après les autres scripts : leurs fonctions ne sont appelées qu'à
// l'exécution, jamais au chargement, et chacune peut manquer (`typeof`) :
// le bloc qui en dépend vaut alors null (ou []), sans erreur.
//
// Noms globaux : cadranDonnees, cadranOrdres, cadranImage, cadranCalques, cadranPlans,
// cadranPhoto, cadranSonne, cadranHub (ce que les extensions cadran-*.js partagent : la
// lecture du hub, l'envoi des ordres, leurs propres blocs de `D`) et
// cadranPur (les calculs purs, pour les essais).
"use strict";

const cadranPur = (() => {
  "use strict";

  const fini = (v) => typeof v === "number" && Number.isFinite(v);
  const arrondi = (v, n = 2) => Math.round(v * 10 ** n) / 10 ** n;

  /** « Salle à manger » → « salle a manger » : sans accent ni casse. */
  const plier = (texte) => String(texte ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

  /** L'heure locale d'une date, en heures décimales (19 h 03 → 19,05). */
  function heureDecimale(date) {
    return arrondi(date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600, 4);
  }

  /** L'onglet du dessin après celui affiché (en boucle), et les pièces à toucher sur celui-ci. */
  function vues(toutes, affiche) {
    const pages = toutes.filter((p) => p.standalone !== true);
    const i = Math.max(0, pages.findIndex((p) => p.id === affiche));
    const page = pages[i], apres = pages.length > 1 ? pages[(i + 1) % pages.length] : null;
    return {
      suivante: apres ? { id: apres.id, nom: apres.name } : null,
      zones: zonesDe(page),
    };
  }
  const zonesDe = (page) => (page?.zones ?? []).filter((z) => z.area).map((z) => ({ piece: idPiece(z.area), nom: z.area, x: z.x, y: z.y, w: z.w, h: z.h }));

  /** L'onglet de la maison : celui qu'on regarde, sauf si c'est un plan à part. */
  function ongletMaison(pages, affiche) {
    const maisons = pages.filter((p) => p.standalone !== true);
    return maisons.find((p) => p.id === affiche) ?? maisons[0] ?? pages[0] ?? null;
  }

  /** Les plans à part (`standalone`) : l'intérieur d'un étage, à côté de la maison. `mesure` : le thermostat affiché sur l'onglet. */
  function plans(pages) {
    if (pages.every((p) => p.standalone === true)) return [];
    return pages.filter((p) => p.standalone === true && p.background).map((p) => ({
      id: p.id, nom: p.name, zones: zonesDe(p),
      mesure: (p.labels ?? []).find((l) => String(l.entity_id).startsWith("climate."))?.entity_id ?? null,
    }));
  }

  /** Un identifiant sûr tiré du nom : « Chambre d'Élise » → « chambre-d-elise ». */
  function idPiece(nom) {
    const id = plier(nom).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    return id || "piece";
  }

  /** La fenêtre qui dessine la pièce, d'après son nom. */
  function genre(nom) {
    const n = plier(nom);
    if (/\b(entree|hall|vestibule)\b/.test(n)) return "porte";
    if (/\b(couloir|palier|escaliers?|degagement)\b/.test(n)) return "hublot";
    if (/\b(grenier|combles?)\b/.test(n)) return "lucarne";
    return "fenetre";
  }

  /** Le premier mot du nom du compte, avec sa majuscule ; "" pour un identifiant technique. */
  function prenom(nom) {
    const mot = String(nom ?? "").trim().split(/[\s._@]+/)[0] ?? "";
    if (!mot || !/^[\p{L}][\p{L}'’-]*$/u.test(mot)) return "";
    return `${mot.charAt(0).toUpperCase()}${mot.slice(1)}`;
  }

  // ------------------------------------------------------------ Les dates

  const F_LONG = new Intl.DateTimeFormat("fr-FR", { weekday: "long" });
  const F_COURT = new Intl.DateTimeFormat("fr-FR", { weekday: "short" });
  const F_MOIS = new Intl.DateTimeFormat("fr-FR", { month: "long" });
  const debutJour = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const plusJours = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

  /** Les mots d'un jour : « samedi 28 novembre », « sam. 28 », « mar. 1er »… */
  function libelles(date, aujourdhui = false) {
    const jour = date.getDate() === 1 ? "1er" : String(date.getDate());
    let court = F_COURT.format(date);
    if (!court.endsWith(".")) court = `${court}.`;
    const long = F_LONG.format(date);
    const plein = `${long} ${jour} ${F_MOIS.format(date)}`;
    const petit = `${court} ${jour}`;
    return aujourdhui
      ? { court: "Aujourd'hui", plein, long: "aujourd'hui", date: petit }
      : { court: petit, plein, long, date: petit };
  }

  // ------------------------------------------------------------ Le soleil

  /**
   * L'aube, le lever, le coucher et le crépuscule d'aujourd'hui (heures
   * décimales), d'après les `next_*` de sun.sun : un événement déjà passé
   * est donné pour demain, à quelques minutes près le même. Sans lever ni
   * coucher : null.
   */
  function soleil(attributs, maintenant = new Date()) {
    const heure = (iso) => {
      const t = typeof iso === "string" ? Date.parse(iso) : NaN;
      return Number.isFinite(t) ? heureDecimale(new Date(t)) : null;
    };
    const a = attributs ?? {};
    const lever = heure(a.next_rising);
    const coucher = heure(a.next_setting);
    if (lever === null || coucher === null || coucher <= lever) return null;
    let aube = heure(a.next_dawn) ?? lever;
    let crep = heure(a.next_dusk) ?? coucher;
    // Le crépuscule passé minuit (l'été, au nord) : il finit la journée.
    if (aube > lever) aube = 0;
    if (crep < coucher) crep = 24;
    return [arrondi(aube), arrondi(lever), arrondi(coucher), arrondi(crep)];
  }

  // ------------------------------------------------------------ La météo

  // La condition (Home Assistant) → le temps (les mêmes que house.js).
  const TEMPS = {
    "sunny": "soleil", "clear-night": "soleil", "partlycloudy": "eclaircies", "cloudy": "nuageux",
    "fog": "brouillard", "windy": "vent", "windy-variant": "vent", "rainy": "pluie", "pouring": "averses",
    "lightning": "orage", "lightning-rainy": "orage", "hail": "grele", "snowy": "neige",
    "snowy-rainy": "pluie-neige", "exceptional": "nuageux",
  };
  const ICONE = {
    "soleil": "sun", "eclaircies": "cloud", "nuageux": "cloud", "brouillard": "cloud-fog", "vent": "wind",
    "pluie": "cloud-rain", "averses": "cloud-rain", "orage": "cloud-storm", "grele": "cloud-rain",
    "neige": "cloud-snow", "pluie-neige": "cloud-snow",
  };
  const GRIS = new Set(["nuageux", "brouillard", "pluie", "averses", "orage", "grele", "neige", "pluie-neige"]);
  const tempsDe = (condition) => (typeof condition === "string" && Object.hasOwn(TEMPS, condition) ? TEMPS[condition] : null);

  /** Les prévisions rangées par jour local : « 2026-11-28 » → { condition, min, max }. */
  function previsionsParJour(previsions) {
    const out = new Map();
    for (const p of Array.isArray(previsions) ? previsions : []) {
      const t = Date.parse(p?.datetime);
      if (!Number.isFinite(t)) continue;
      const d = new Date(t);
      const cle = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      const haut = fini(p.temperature) ? p.temperature : null;
      const bas = fini(p.templow) ? p.templow : haut;
      const vu = out.get(cle);
      if (!vu) {
        out.set(cle, { condition: p.condition, min: bas, max: haut });
        continue;
      }
      // Des prévisions heure par heure : les extrêmes du jour.
      if (bas !== null) vu.min = vu.min === null ? bas : Math.min(vu.min, bas);
      if (haut !== null) vu.max = vu.max === null ? haut : Math.max(vu.max, haut);
    }
    return out;
  }

  // ------------------------------------------------------------ L'agenda

  /** Deux fois le même rendez-vous (deux agendas) : une seule fois (comme hubMergeSame). */
  function sansDoublons(evenements) {
    const vus = new Set();
    return evenements.filter((e) => {
      const cle = `${e.allDay ? "jour" : e.startDate.getTime()}|${String(e.summary ?? "").trim().toLowerCase()}`;
      if (vus.has(cle)) return false;
      vus.add(cle);
      return true;
    });
  }

  const nomRdv = (e) => (typeof e.summary === "string" && e.summary.trim() ? e.summary.trim() : "Rendez-vous");
  // Une date (sans `instanceof` : elle peut venir d'un autre contexte).
  const date = (d) => typeof d?.getTime === "function" && Number.isFinite(d.getTime());
  const valide = (e) => e && date(e.startDate) && date(e.endDate);

  /** Les rendez-vous d'un jour, bornés à 0-24 h : [a, b, nom] ou [0, 24, nom, true]. */
  function rdvDuJour(evenements, jour) {
    const debut = debutJour(jour);
    const fin = plusJours(debut, 1);
    const du = sansDoublons(evenements.filter((e) => valide(e) && e.startDate < fin && e.endDate > debut));
    const out = du.map((e) => {
      if (e.allDay) return [0, 24, nomRdv(e), true];
      const a = e.startDate <= debut ? 0 : heureDecimale(e.startDate);
      const b = e.endDate >= fin ? 24 : heureDecimale(e.endDate);
      return [arrondi(a), arrondi(Math.max(a, b)), nomRdv(e)];
    });
    return out.sort((x, y) => x[0] - y[0] || y[1] - x[1]);
  }

  /** Après les jours montrés : 6 rendez-vous au plus, jusqu'à `fin` (exclue). */
  function plusTard(evenements, debut, fin, max = 6) {
    const liste = sansDoublons((Array.isArray(evenements) ? evenements : [])
      .filter((e) => valide(e) && e.startDate >= debut && e.startDate < fin))
      .sort((x, y) => x.startDate - y.startDate);
    return liste.slice(0, max).map((e) => {
      const jour = debutJour(e.startDate);
      const lendemain = plusJours(jour, 1);
      const out = { date: libelles(e.startDate).date, nom: nomRdv(e), a: 0, b: 24 };
      if (e.allDay) out.journee = true;
      else {
        out.a = arrondi(heureDecimale(e.startDate));
        out.b = e.endDate >= lendemain ? 24 : arrondi(heureDecimale(e.endDate));
      }
      return out;
    });
  }

  // ------------------------------------------------------------ Les jours

  /**
   * Les jours que montre le cadran ([0] = aujourd'hui). `actuel` : le temps
   * qu'il fait maintenant ({ condition, temps }), pour aujourd'hui ;
   * `chauffage(date)` : les segments du jour type, ou null.
   */
  function jours({ previsions = [], evenements = [], maintenant = new Date(), soleil: heures = null,
    chauffage = null, actuel = null, n = 5 } = {}) {
    const aujourdhui = debutJour(maintenant);
    const prevus = previsionsParJour(previsions);
    const rdv = Array.isArray(evenements) ? evenements : [];
    const out = [];
    for (let i = 0; i < n; i += 1) {
      const date = plusJours(aujourdhui, i);
      const p = prevus.get(`${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`) ?? null;
      let temps = i === 0 && actuel ? actuel.temps ?? tempsDe(actuel.condition) : null;
      if (temps === null && p) temps = tempsDe(p.condition);
      // La pluie annoncée par 1 °C ou moins : de la neige (comme house.js).
      if (i > 0 && (temps === "pluie" || temps === "averses") && fini(p?.max) && p.max <= 1) temps = "neige";
      let ic = temps === null ? null : ICONE[temps];
      if (i === 0 && actuel?.condition === "clear-night" && temps === "soleil") ic = "moon";
      let segments = null;
      if (typeof chauffage === "function") {
        try {
          segments = chauffage(date);
        } catch {
          segments = null;
        }
      }
      out.push({
        ...libelles(date, i === 0),
        ic,
        min: fini(p?.min) ? p.min : null,
        max: fini(p?.max) ? p.max : null,
        temps,
        gris: temps !== null && GRIS.has(temps),
        soleil: Array.isArray(heures) ? [...heures] : null,
        chauffage: segments,
        poste: false,
        rdv: rdvDuJour(rdv, date),
      });
    }
    return out;
  }

  // ------------------------------------------------------------ Le chauffage

  const JOURS = { sun: 0, dim: 0, mon: 1, lun: 1, tue: 2, mar: 2, wed: 3, mer: 3, thu: 4, jeu: 4, fri: 5, ven: 5, sat: 6, sam: 6 };
  const MODES = { eco: "f-eco", confort: "f-confort", comfort: "f-confort" };
  const unOuPlus = (v) => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

  /** « 06:30 » ou « 06:30:00 » → 6,5 ; autre chose (une entité…) → null. */
  function heureTexte(texte) {
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(typeof texte === "string" ? texte.trim() : "");
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
    return Number(m[1]) + Number(m[2]) / 60 + Number(m[3] ?? 0) / 3600;
  }

  /**
   * Ce qu'une automatisation dit du programme du chauffage : [{ h, mode, jours,
   * ids, sousCondition }], [] si elle n'en fait pas partie (elle ne touche pas
   * au chauffage, ou elle réagit à un événement et non à l'heure), null si on
   * ne sait pas la lire sûrement. `sousCondition` : elle dépend d'autre chose
   * que du jour de la semaine (l'agenda, une présence…).
   */
  function lireAutomatisation(config) {
    const actions = unOuPlus(config?.actions);
    const reglages = [];
    for (const action of actions) {
      if (action?.action !== "climate.set_preset_mode") continue;
      const preset = action.data?.preset_mode;
      const ids = [...unOuPlus(action.target?.entity_id), ...unOuPlus(action.data?.entity_id)].filter((id) => typeof id === "string");
      reglages.push({ preset, ids });
    }
    if (reglages.length === 0) return [];
    // Un seul mode par automatisation, eco ou confort, sur des appareils connus.
    const modes = new Set(reglages.map((r) => (typeof r.preset === "string" ? MODES[r.preset] : undefined)));
    if (modes.size !== 1 || modes.has(undefined)) return null;
    const ids = [...new Set(reglages.flatMap((r) => r.ids))];
    if (ids.length === 0) return null;
    const declencheurs = unOuPlus(config.triggers);
    // Une réaction (un état, un bouton…) n'est pas une heure du programme.
    if (declencheurs.length > 0 && declencheurs.every((t) => t?.trigger !== "time")) return [];
    if (declencheurs.length === 0 || declencheurs.some((t) => t?.trigger !== "time")) return null;
    const heures = declencheurs.flatMap((t) => unOuPlus(t.at)).map(heureTexte);
    if (heures.length === 0 || heures.includes(null)) return null;
    // Seules conditions comprises : les jours de la semaine. Toute autre la met « sous condition ».
    let jours = null;
    let sousCondition = false;
    for (const c of unOuPlus(config.conditions)) {
      const liste = c?.condition === "time" && c.after === undefined && c.before === undefined && c.weekday !== undefined
        ? unOuPlus(c.weekday).map((j) => (typeof j === "string" && Object.hasOwn(JOURS, j) ? JOURS[j] : undefined))
        : null;
      if (liste === null || liste.includes(undefined)) {
        sousCondition = true;
        continue;
      }
      const ici = new Set(liste);
      jours = jours === null ? ici : new Set([...jours].filter((j) => ici.has(j)));
    }
    const mode = [...modes][0];
    return heures.map((h) => ({ h, mode, jours, ids, sousCondition }));
  }

  /**
   * Le programme du chauffage d'une date (jour type) : [[a, b, "f-eco" |
   * "f-confort"]…] couvrant 0-24 h, d'après les automatisations actives à
   * heure fixe. Une automatisation sous condition (l'agenda, une présence…)
   * compte si `retenir(entree, réglage, date)` le dit (l'hôte y prévoit ce
   * qui se prévoit, voir cadran-prevoir.js) ; sans cette règle, si elle a agi
   * à son dernier passage (`last_run.outcome`).
   * `zones` : les thermostats à suivre (vide : tous). Null si rien de sûr :
   * une automatisation illisible, des zones qui ne suivent pas le même
   * programme, deux modes à la même heure.
   */
  function segmentsChauffage(automatisations, date, zones = null, retenir = null) {
    if (!Array.isArray(automatisations)) return null;
    const suivies = Array.isArray(zones) && zones.length > 0 ? new Set(zones) : null;
    const reglages = [];
    for (const entree of automatisations) {
      if (!entree || entree.enabled === false || entree.error || !entree.config) continue;
      if (entree.config.enabled === false) continue;
      const lus = lireAutomatisation(entree.config);
      if (lus === null) {
        // Douteuse mais sans rapport avec les zones suivies : on l'ignore.
        const vise = unOuPlus(entree.config.actions).some((a) => a?.action === "climate.set_preset_mode"
          && (!suivies || [...unOuPlus(a.target?.entity_id), ...unOuPlus(a.data?.entity_id)].some((id) => suivies.has(id))));
        if (vise) return null;
        continue;
      }
      for (const r of lus) {
        if (r.sousCondition && (retenir ? !retenir(entree, r, date) : entree.last_run?.outcome !== "finished")) continue;
        const ids = suivies ? r.ids.filter((id) => suivies.has(id)) : r.ids;
        if (ids.length > 0) reglages.push({ ...r, ids });
      }
    }
    if (reglages.length === 0) return null;
    // Les réglages d'un jour de la semaine, dans l'ordre des heures.
    const duJour = (j) => reglages.filter((r) => r.jours === null || r.jours.has(j)).sort((a, b) => a.h - b.h);
    const ids = [...new Set(reglages.flatMap((r) => r.ids))];
    let modele = null;
    for (const id of ids) {
      // Le programme de cette zone, toute la semaine.
      const semaine = [0, 1, 2, 3, 4, 5, 6].map((j) => duJour(j).filter((r) => r.ids.includes(id)).map((r) => `${r.h}:${r.mode}`).join(","));
      const cle = semaine.join("|");
      if (modele === null) modele = cle;
      else if (modele !== cle) return null;
    }
    const jour = date.getDay();
    const id0 = ids[0];
    const du = (j) => duJour(j).filter((r) => r.ids.includes(id0));
    const ici = du(jour);
    for (let i = 1; i < ici.length; i += 1) if (ici[i].h === ici[i - 1].h && ici[i].mode !== ici[i - 1].mode) return null;
    // Le mode à minuit : le dernier réglage des jours d'avant.
    let depart = null;
    for (let k = 1; k <= 7 && depart === null; k += 1) {
      const avant = du((jour - k + 7) % 7);
      if (avant.length > 0) depart = avant[avant.length - 1].mode;
    }
    if (depart === null) return null;
    const segments = [];
    let a = 0;
    let mode = depart;
    for (const r of ici) {
      if (r.h > a) segments.push([arrondi(a), arrondi(r.h), mode]);
      a = Math.max(a, r.h);
      mode = r.mode;
    }
    if (a < 24) segments.push([arrondi(a), 24, mode]);
    // Deux morceaux qui se suivent dans le même mode n'en font qu'un.
    return segments.reduce((liste, s) => {
      const der = liste[liste.length - 1];
      if (der && der[2] === s[2] && der[1] === s[0]) der[1] = s[1];
      else liste.push([...s]);
      return liste;
    }, []);
  }

  // ------------------------------------------------------------ Les pièces

  /** Une lampe telle que la montre le cadran. */
  function lampe(id, nom, pourcent, variable) {
    return { id, nom, niveau: fini(pourcent) ? Math.max(0, Math.min(100, Math.round(pourcent))) : 0, variable: variable === true };
  }

  /** Un volet : sa position (0 fermé, 100 ouvert, null inconnue), s'il se met à mi-hauteur, et son nom court. */
  function volet(id, position, reglable, nom = "") {
    return { id, pos: fini(position) ? Math.max(0, Math.min(100, Math.round(position))) : null, reglable: reglable === true, nom: String(nom ?? "") };
  }

  /** Ce que dit une machine sous le nom de la pièce : « lave-linge en marche · fin vers 11:20 ». */
  function noteMachine(appareil, etat, fin = "") {
    const nom = String(appareil ?? "").trim() || "machine";
    if (etat === "En marche") return fin ? `${nom} en marche · fin vers ${fin}` : `${nom} en marche`;
    if (etat === "En pause") return `${nom} en pause`;
    if (etat === "Terminé") return `${nom} a fini`;
    if (etat === "Arrêt") return `${nom} arrêté`;
    return nom;
  }

  /** Le mot quand une machine a fini depuis moins de 30 min, ou null. */
  function motMachine({ appareil, etat, depuis, piece = null }, maintenant = Date.now(), vus = new Set()) {
    if (etat !== "Terminé") return null;
    const t = Date.parse(depuis);
    if (!Number.isFinite(t) || maintenant - t < 0 || maintenant - t >= 30 * 60_000) return null;
    const nom = String(appareil ?? "").trim() || "machine";
    const cle = `${nom}:${depuis}`;
    if (vus.has(cle)) return null;
    const quoi = /linge/.test(plier(nom)) ? "Le linge attend" : /vaisselle/.test(plier(nom)) ? "La vaisselle attend" : "Elle attend";
    const quand = new Date(t);
    const h = `${quand.getHours()} h ${String(quand.getMinutes()).padStart(2, "0")}`;
    const article = /^[aeiouyh]/.test(plier(nom)) ? "L'" : "Le ";
    return { cle, titre: `${article}${nom} a fini.`, sous: `${quoi} depuis ${h}.`, piece };
  }

  // ------------------------------------------------------------ La ligne de service

  /** −3,6 ; 21 ; −0,4 (le signe moins typographique). */
  const nombre = (v) => String(arrondi(v, 1)).replace(".", ",").replace("-", "−");

  /** La pile la plus faible si elle est à 20 % ou moins, sinon null. */
  function pileFaible(piles) {
    const basses = (Array.isArray(piles) ? piles : []).filter((p) => fini(p?.v) && p.v <= 20).sort((a, b) => a.v - b.v);
    return basses[0] ?? null;
  }

  /**
   * La ligne de service, 5 objets au plus, les alertes d'abord :
   * `portes` [{ texte, alerte }], `pile` { nom, v } | null, `fumees`
   * [{ nom, alerte }], `internet` { coupe, debits } | null, `dehors` { t, ressenti } | null.
   */
  function service({ portes = [], pile = null, fumees = [], internet = null, dehors = null } = {}) {
    const out = [];
    for (const p of portes) out.push({ genre: "porte", texte: p.texte, ton: p.alerte ? "alerte" : "ok" });
    if (pile) out.push({ genre: "pile", texte: `Pile faible : ${pile.nom}`, ton: "alerte", v: pile.v });
    const enFeu = fumees.filter((f) => f.alerte);
    if (enFeu.length > 0) for (const f of enFeu) out.push({ genre: "fumee", texte: `Fumée : ${f.nom}`, ton: "alerte" });
    else if (fumees.length > 0) {
      out.push({ genre: "fumee", texte: fumees.length > 1 ? "Détecteurs de fumée : rien à signaler" : "Détecteur de fumée : rien à signaler", ton: "ok" });
    }
    if (internet) {
      out.push(internet.coupe ? { genre: "internet", texte: "Internet coupé", ton: "alerte" }
        : { genre: "internet", texte: internet.debits ? `Internet · ${internet.debits}` : "Internet en ligne", ton: "ok" });
    }
    if (dehors && fini(dehors.t)) {
      const ressenti = fini(dehors.ressenti) ? `, ressenti ${nombre(dehors.ressenti)}°` : "";
      out.push({ genre: "dehors", texte: `Dehors ${nombre(dehors.t)}°${ressenti}`, ton: "ok" });
    }
    const alertes = out.filter((o) => o.ton === "alerte");
    return [...alertes, ...out.filter((o) => o.ton !== "alerte")].slice(0, 5);
  }

  /**
   * Les modes d'une zone de chauffage, tels que la carte les propose : { mode, modes }.
   * Le préréglage « programme » de l'appareil (son programme interne) n'est jamais proposé. À sa
   * place, « programme » veut dire « suivre le planning du hub » : il n'apparaît que si le planning
   * pilote la zone pour de vrai (`zonePlanning` : son état dans `GET /api/climat`, ni en observation
   * ni désactivée), et il est le mode en cours tant que rien ne force la zone (coup de chaud,
   * pause, réglage manuel).
   */
  function modesChauffage(prereglages, actuel, zonePlanning = null) {
    const reels = (Array.isArray(prereglages) ? prereglages : []).filter((m) => typeof m === "string" && m !== "programme");
    const pilote = Boolean(zonePlanning && zonePlanning.enabled !== false && zonePlanning.observe_only === false);
    const f = pilote ? zonePlanning.forcing : null;
    const force = Boolean(f && (f.boost || f.manual || (Array.isArray(f.pauses) && f.pauses.length)));
    const reel = typeof actuel === "string" && actuel !== "programme" ? actuel : null;
    return { mode: pilote && !force ? "programme" : reel, modes: pilote ? [...reels, "programme"] : reels, pilote };
  }

  return {
    plier, heureDecimale, idPiece, vues, plans, ongletMaison, genre, prenom, libelles, soleil, tempsDe, jours, rdvDuJour, plusTard,
    heureTexte, lireAutomatisation, segmentsChauffage, lampe, volet, noteMachine, motMachine, pileFaible, service,
    modesChauffage,
  };
})();

// ---------------------------------------------------------------- Le lien avec le tableau de bord

const { cadranDonnees, cadranOrdres, cadranImage, cadranCalques, cadranVues, cadranPlans, cadranPhoto, cadranSonne, cadranHub } = (() => {
  "use strict";
  const P = cadranPur;
  const fini = (v) => typeof v === "number" && Number.isFinite(v);
  const existe = (nom) => typeof globalThis[nom] === "function";
  const lire = (fn, defaut = null) => {
    try {
      const v = fn();
      return v === undefined ? defaut : v;
    } catch {
      return defaut;
    }
  };
  // Les noms du tableau de bord déclarés par `const` / `let` (entities, areas,
  // account, house…) ne sont pas sur globalThis : on les lit par `typeof`.
  const etats = () => (typeof entities !== "undefined" ? entities : new Map());
  const etat = (id) => etats().get(id);
  const tous = () => [...etats().values()];
  const rafraichir = () => {
    try {
      if (typeof cadranMoteur !== "undefined" && cadranMoteur.monte()) cadranMoteur.rafraichir();
    } catch {
      // Le moteur s'est arrêté entre-temps : rien à redessiner.
    }
  };
  const nom = (s) => lire(() => nameOf(s), s.entity_id);
  const domaine = (s) => s.entity_id.split(".")[0];
  const pret = (s) => s && s.state !== "unavailable" && s.state !== "unknown";

  // ------------------------------------------------------------ Le chauffage (lu à part)

  const programme = { liste: null, editable: false, lu: 0, enCours: false };
  const DIX_MIN = 10 * 60_000;

  /** Les automatisations, relues toutes les 10 min au plus, sans attendre. */
  function lireProgramme() {
    if (programme.enCours || Date.now() - programme.lu < DIX_MIN) return;
    if (typeof account === "undefined" || !account.permissions?.automations || typeof api !== "function") return;
    programme.enCours = true;
    programme.lu = Date.now();
    api("GET", "/api/automations").then(({ status, data }) => {
      const avant = JSON.stringify(programme.liste);
      programme.liste = status === 200 && Array.isArray(data?.automations) ? data.automations : null;
      // `editable` : ce compte peut-il les modifier (et l'éditeur n'est-il pas en lecture seule) ?
      const peut = status === 200 && data?.editable === true;
      if (JSON.stringify(programme.liste) !== avant || peut !== programme.editable) {
        programme.editable = peut;
        rafraichir();
      }
    }).catch(() => {}).finally(() => { programme.enCours = false; });
  }

  // ------------------------------------------------------------ Les mots vus, la sonnette

  const CLE_VUS = "cadran-mots-vus";
  const vus = new Set();
  let vusLus = false;
  function motsVus() {
    if (!vusLus) {
      vusLus = true;
      try {
        const liste = JSON.parse(sessionStorage.getItem(CLE_VUS) ?? "[]");
        if (Array.isArray(liste)) for (const cle of liste) if (typeof cle === "string") vus.add(cle);
      } catch {
        // Stockage bloqué : la mémoire de la page suffit.
      }
    }
    return vus;
  }

  const sonnette = { courante: null, minuteur: null };

  // ------------------------------------------------------------ Les blocs de D

  function pieceDe(s) {
    const liste = typeof areas !== "undefined" && Array.isArray(areas) ? areas : [];
    const dedans = liste.find((a) => a.entities.some((e) => e.entity_id === s.entity_id));
    if (dedans) return dedans.name;
    // Une machine SmartThings dit sa pièce (attribut `piece`).
    const piece = typeof s.attributes.piece === "string" ? P.plier(s.attributes.piece) : "";
    return piece ? liste.find((a) => P.plier(a.name) === piece)?.name ?? null : null;
  }

  const machines = () => tous().filter((s) => domaine(s) === "sensor" && typeof s.attributes.appareil === "string");

  function blocPieces() {
    if (typeof shownAreas !== "function") return [];
    const parMachine = new Map();
    for (const m of machines()) {
      const ou = pieceDe(m);
      if (ou && !parMachine.has(ou)) parMachine.set(ou, m);
    }
    const ids = new Set();
    const out = [];
    for (const area of shownAreas()) {
      if (out.length >= 12) break;
      const piece = lire(() => {
        const lampes = existe("hubV3RoomLights") ? hubV3RoomLights(area) : [];
        const volets = existe("hubV3Members") ? hubV3Members("volets", area) : [];
        const machine = parMachine.get(area.name) ?? null;
        if (lampes.length === 0 && volets.length === 0 && !machine) return null;
        let id = P.idPiece(area.name);
        for (let n = 2; ids.has(id); n += 1) id = `${P.idPiece(area.name)}-${n}`;
        ids.add(id);
        const court = (texte) => (existe("hubV4ShortName") ? hubV4ShortName(texte, area.name) : texte);
        const info = existe("roomInfo") ? lire(() => roomInfo(area), {}) : {};
        let note = "";
        if (machine) note = P.noteMachine(machine.attributes.appareil, machine.state, machine.attributes.fin_heure);
        else {
          // Une porte ou une fenêtre de la pièce : son état.
          const ouverture = area.entities.map((e) => etat(e.entity_id))
            .find((s) => s && domaine(s) === "binary_sensor" && ["door", "window", "garage_door", "opening"].includes(s.attributes.device_class));
          if (ouverture && existe("hubV3SecurityWord")) note = `${court(nom(ouverture))} ${hubV3SecurityWord(ouverture).toLowerCase()}`;
        }
        return {
          id,
          nom: area.name,
          genre: lampes.length === 0 && volets.length === 0 ? "machine" : P.genre(area.name),
          lampes: lampes.map((s) => P.lampe(s.entity_id, court(nom(s)),
            existe("hubV4Percent") ? hubV4Percent(s) : s.state === "on" ? 100 : 0,
            existe("hubV4Dimmable") ? hubV4Dimmable(s) : false)),
          volets: volets.map((s) => P.volet(s.entity_id,
            existe("coverOpenPercent") ? coverOpenPercent(s) : null,
            existe("hubV4CanPosition") ? hubV4CanPosition(s) : false,
            court(nom(s)))),
          temp: fini(info?.temperature) ? Math.round(info.temperature * 10) / 10 : null,
          note,
        };
      });
      if (piece) out.push(piece);
    }
    return out;
  }

  /** L'état d'une zone dans le planning du chauffage (climat.js), s'il est lu. */
  const zonePlanning = (id) => (typeof climat === "object" && climat ? climat.vue?.state?.zones?.[id] ?? null : null);

  function zoneDe(s, nomZone) {
    const a = s.attributes;
    const bornes = existe("heatLimits") ? heatLimits(s) : { step: 0.5, min: 5, max: 30 };
    const consigne = existe("heatTarget") ? heatTarget(s) : fini(a.temperature) ? a.temperature : null;
    return {
      id: s.entity_id,
      nom: nomZone,
      fait: fini(a.current_temperature) ? a.current_temperature : null,
      consigne: fini(consigne) ? consigne : null,
      ...(({ mode, modes }) => ({ mode, modes }))(cadranPur.modesChauffage(a.preset_modes, a.preset_mode, zonePlanning(s.entity_id))),
      pas: bornes.step,
      min: bornes.min,
      max: bornes.max,
    };
  }

  function blocZones() {
    if (!existe("hubV4HeatZones")) return [];
    return hubV4HeatZones().map((z) => etat(z.id) && zoneDe(etat(z.id), z.name)).filter(Boolean);
  }

  const EAU = () => (typeof HUB_V3_WATER === "string" ? HUB_V3_WATER : "climate.eau_chaude");

  function blocEau() {
    const s = etat(EAU());
    if (!s) return null;
    const z = zoneDe(s, nom(s));
    return { id: z.id, consigne: z.consigne, mode: z.mode, modes: z.modes };
  }

  function blocPac() {
    const s = etat("sensor.pompe_a_chaleur");
    return pret(s) ? { etat: s.state } : null;
  }

  function blocMusique() {
    if (!existe("musicPlayer")) return null;
    const s = musicPlayer();
    if (!s) return null;
    const joue = s.state === "playing";
    const actif = joue || s.state === "paused";
    const morceau = actif && existe("hubV4Track") ? hubV4Track(s) : { title: "", artist: "" };
    const ou = actif && existe("musicPosition") ? lire(() => musicPosition(s), {}) : {};
    return {
      id: s.entity_id,
      nom: nom(s),
      joue,
      titre: morceau.title ?? "",
      artiste: morceau.artist ?? "",
      fait: fini(ou?.position) ? Math.floor(ou.position) : null,
      total: fini(ou?.duration) ? Math.round(ou.duration) : null,
      volume: existe("hubV4Volume") ? hubV4Volume(s) : null,
    };
  }

  const meteo = () => tous().find((s) => domaine(s) === "weather") ?? null;

  function blocDehors() {
    const t = existe("outsideTemperature") ? outsideTemperature() : NaN;
    if (!fini(t)) return null;
    const ressenti = meteo()?.attributes.apparent_temperature;
    const gelSonde = tous().some((s) => s.state === "on" && existe("hubV4IsFrost") && hubV4IsFrost(s));
    return { t: Math.round(t * 10) / 10, ressenti: fini(ressenti) ? ressenti : null, gel: t <= 0 || gelSonde };
  }

  function blocService(dehors) {
    const etatsListe = tous();
    const portes = [];
    if (existe("hubV3IsSecurity") && existe("hubV3SecurityIssue")) {
      // Ce qui cloche d'abord (ouvert, bloqué…), sinon la porte d'entrée.
      const ouvrants = ["door", "window", "garage_door", "opening"];
      const garde = (s) => hubV3IsSecurity(s) && (domaine(s) !== "binary_sensor" || ouvrants.includes(s.attributes.device_class));
      for (const s of etatsListe.filter(garde)) {
        const souci = hubV3SecurityIssue(s);
        if (souci && portes.length < 2) portes.push({ texte: souci, alerte: true });
      }
      if (portes.length === 0 && existe("hubV3SecurityWord")) {
        const porte = etatsListe.find((s) => domaine(s) === "lock")
          ?? etatsListe.find((s) => domaine(s) === "binary_sensor" && s.attributes.device_class === "door");
        if (pret(porte)) portes.push({ texte: `${nom(porte)} ${hubV3SecurityWord(porte).toLowerCase()}`, alerte: false });
      }
    }
    let pile = null;
    if (existe("batteryOf")) {
      const piles = etatsListe.map((s) => {
        const v = batteryOf(s);
        return { nom: nom(s), v: v === "low" ? 20 : v };
      });
      pile = P.pileFaible(piles);
    }
    const fumees = etatsListe.filter((s) => domaine(s) === "binary_sensor" && s.attributes.device_class === "smoke" && pret(s))
      .map((s) => ({ nom: nom(s), alerte: s.state === "on" }));
    let internet = null;
    const lien = etat("binary_sensor.freebox_internet")
      ?? etatsListe.find((s) => domaine(s) === "binary_sensor" && s.attributes.device_class === "connectivity" && /internet/i.test(nom(s)));
    if (pret(lien)) {
      const debit = (motif) => {
        const s = etatsListe.find((x) => domaine(x) === "sensor" && /bit\/s$/i.test(String(x.attributes.unit_of_measurement ?? ""))
          && motif.test(`${x.entity_id} ${P.plier(nom(x))}`));
        return s ? Number(s.state) : NaN;
      };
      const debits = existe("hubV4RateText") ? hubV4RateText(debit(/descend|download/), debit(/montant|upload/)) : "";
      internet = { coupe: lien.state === "off", debits };
    }
    return P.service({ portes, pile, fumees, internet, dehors });
  }

  function blocAvis() {
    if (!existe("alerts")) return null;
    const liste = alerts();
    if (liste.length === 0) return null;
    const { state, text } = liste[0];
    const plus = liste.length > 1 ? ` et ${liste.length - 1} de plus` : "";
    return { texte: `${nom(state)} : ${text}${plus}` };
  }

  function blocMot(pieces) {
    const deja = motsVus();
    for (const m of machines()) {
      const ou = pieceDe(m);
      const piece = ou ? pieces.find((p) => p.nom === ou)?.id ?? null : null;
      const mot = P.motMachine({ appareil: m.attributes.appareil, etat: m.state, depuis: m.last_changed, piece }, Date.now(), deja);
      if (mot) return mot;
    }
    return null;
  }

  function blocSonnette() {
    const s = sonnette.courante;
    if (!s) return null;
    if (Date.now() >= s.depuis + s.duree * 1000) {
      sonnette.courante = null;
      return null;
    }
    // La photo arrive après le coup de sonnette : `image` change avec elle.
    const camera = s.camera ? etat(s.camera) : null;
    const image = Number(camera?.attributes.image_at);
    return { depuis: s.depuis, duree: s.duree, camera: s.camera, image: Number.isFinite(image) && image > 0 ? image : null };
  }

  /**
   * Une automatisation sous condition agira-t-elle à son heure, ce jour-là ?
   * true, false, ou null quand rien ne permet de le dire (cadran-prevoir.js :
   * l'agenda, le jour et l'heure se prévoient, pas une présence ni le soleil).
   */
  function prevu(entree, r, date) {
    if (typeof cadranPrevoir !== "object" || !cadranPrevoir || !entree?.config || !fini(r?.h)) return null;
    return lire(() => {
      const quand = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, Math.round(r.h * 3600));
      return cadranPrevoir.conditions(entree.config.conditions, { quand, etat });
    }, null);
  }

  function blocJours(maintenant) {
    const sun = etat("sun.sun");
    const heures = sun ? P.soleil(sun.attributes, maintenant) : null;
    const w = meteo();
    let evenements = [];
    if (existe("agendaEvents")) {
      const debut = new Date(maintenant.getFullYear(), maintenant.getMonth(), maintenant.getDate());
      evenements = lire(() => agendaEvents(debut, new Date(debut.getFullYear(), debut.getMonth(), debut.getDate() + 14)), []);
    }
    lireProgramme();
    const zones = lire(() => blocZones().map((z) => z.id), []);
    // Sous condition : ce que l'agenda permet de prévoir, sinon ce qu'elle a fait à son dernier passage.
    const retenir = (entree, r, date) => prevu(entree, r, date) ?? entree.last_run?.outcome === "finished";
    const chauffage = programme.liste ? (date) => P.segmentsChauffage(programme.liste, date, zones, retenir) : null;
    const actuel = w ? { condition: w.state, temps: existe("weatherKind") ? lire(() => weatherKind(), null) : null } : null;
    const liste = P.jours({ previsions: w?.attributes.forecast ?? [], evenements, maintenant, soleil: heures, chauffage, actuel });
    const apres = liste.length;
    const debut = new Date(maintenant.getFullYear(), maintenant.getMonth(), maintenant.getDate() + apres);
    const fin = new Date(maintenant.getFullYear(), maintenant.getMonth(), maintenant.getDate() + 14);
    return { jours: liste, plusTard: P.plusTard(evenements, debut, fin) };
  }

  // Les blocs des extensions (cadran-energie.js…) : clé de `D` → fonction qui
  // la calcule. Une erreur ou une fonction du tableau de bord absente : null.
  const blocs = new Map();

  /** L'état du hub pour le moteur : un objet neuf, jamais d'erreur. */
  function cadranDonnees() {
    const maintenant = new Date();
    const temps = lire(() => blocJours(maintenant), { jours: [], plusTard: [] });
    const pieces = lire(blocPieces, []);
    const dehors = lire(blocDehors);
    return {
      maintenant: P.heureDecimale(maintenant),
      date: P.libelles(maintenant).plein,
      prenom: lire(() => (typeof account !== "undefined" ? P.prenom(account.user) : ""), ""),
      dehors,
      jours: temps.jours,
      plusTard: temps.plusTard,
      pieces,
      zones: lire(blocZones, []),
      eau: lire(blocEau),
      pac: lire(blocPac),
      musique: lire(blocMusique),
      service: lire(() => blocService(dehors), []),
      avis: lire(blocAvis),
      notices: lire(() => (existe("noticeStates") ? noticeStates().length : 0), 0),
      mot: lire(() => blocMot(pieces)),
      sonnette: lire(blocSonnette),
      peut: { voix: lire(() => typeof voice !== "undefined" && voice.listen === true, false) },
      ...Object.fromEntries([...blocs].map(([cle, fn]) => [cle, lire(fn)])),
    };
  }

  // ------------------------------------------------------------ Les ordres

  const commandable = (s) => s && (!existe("canControl") || canControl(s));

  /** Envoie des ordres ; avec un libellé, « Annuler » remet les appareils comme avant. */
  function envoyer(ordres, libelle = "") {
    if (ordres.length === 0) return;
    const ids = new Set(ordres.map(([, , data]) => data.entity_id));
    const avant = libelle && existe("undoSnapshot") ? lire(() => undoSnapshot(ids), null) : null;
    const partis = ordres.map(([domain, service, data]) => {
      if (existe("markPending")) lire(() => markPending(data.entity_id));
      return existe("callService") ? Promise.resolve(callService(domain, service, data)).catch(() => false) : Promise.resolve(false);
    });
    Promise.all(partis).then((resultats) => {
      if (!avant || avant.size === 0 || !resultats.includes(true)) return;
      if (existe("flashAction") && existe("undoGroup")) flashAction(`« ${libelle} » : c'est parti.`, "Annuler", () => undoGroup(avant));
    });
  }

  const cadranOrdres = {
    /** L'onglet suivant du dessin. Ses images sont prêtes (lues, détourées) avant qu'il s'affiche. */
    vue(id, temps) {
      const page = lire(() => house.pages.find((p) => p.id === id));
      if (!page || !existe("selectPage")) return;
      const urls = new Set(MOMENTS.map((m) => imageDe(page, temps, m)).filter(Boolean));
      Promise.all([...urls].map((url) => {
        detourer(url);
        return existe("makeCutout") && typeof houseCutouts !== "undefined" ? houseCutouts.get(url) : null;
      })).catch(() => {}).then(() => selectPage(id));
    },
    /** La fenêtre d'un volet (volet.js), la même qu'en v3 et en v4. */
    fenetreVolet(id) {
      // Cadran redessine son écran : le focus revient à la touche de ce volet, refaite.
      if (existe("ouvrirVolet")) ouvrirVolet(id, () => document.querySelector(`#cadran [data-fenetre-volet="${CSS.escape(id)}"]`));
    },
    /** `simple` : allumer sans imposer de niveau (la lampe reprend le sien). */
    lampes(ids, niveau, libelle = "", simple = false) {
      const ordres = [];
      for (const id of Array.isArray(ids) ? ids : [ids]) {
        const s = etat(id);
        if (!s || domaine(s) !== "light" || !commandable(s) || !pret(s)) continue;
        if (!fini(niveau) || niveau <= 0) ordres.push(["light", "turn_off", { entity_id: id }]);
        else {
          const variable = !simple && existe("hubV4Dimmable") && hubV4Dimmable(s);
          const pourcent = Math.min(100, Math.max(1, Math.round(niveau)));
          ordres.push(["light", "turn_on", variable
            ? { entity_id: id, brightness: existe("hubV4Brightness") ? hubV4Brightness(pourcent) : Math.round(pourcent * 2.55) }
            : { entity_id: id }]);
        }
      }
      envoyer(ordres, libelle);
    },
    volets(ids, ordre, libelle = "") {
      const ordres = [];
      for (const id of Array.isArray(ids) ? ids : [ids]) {
        const s = etat(id);
        if (!s || domaine(s) !== "cover" || !commandable(s) || !pret(s)) continue;
        if (ordre === "ouvrir") ordres.push(["cover", "open_cover", { entity_id: id }]);
        else if (ordre === "fermer") ordres.push(["cover", "close_cover", { entity_id: id }]);
        else if (ordre === "stop") ordres.push(["cover", "stop_cover", { entity_id: id }]);
        else if (fini(ordre)) {
          const position = Math.min(100, Math.max(0, Math.round(ordre)));
          if (existe("hubV4CanPosition") && hubV4CanPosition(s)) ordres.push(["cover", "set_cover_position", { entity_id: id, position }]);
          else ordres.push(["cover", position >= 50 ? "open_cover" : "close_cover", { entity_id: id }]);
        }
      }
      envoyer(ordres, libelle);
    },
    consigne(zone, valeur) {
      const s = etat(zone);
      if (!s || domaine(s) !== "climate" || !commandable(s) || !fini(valeur)) return;
      // setHeating regroupe les appuis rapides et montre tout de suite la valeur.
      if (existe("setHeating") && s.state === "heat") {
        setHeating(zone, valeur);
        return;
      }
      const { step, min, max } = existe("heatLimits") ? heatLimits(s) : { step: 0.5, min: 5, max: 30 };
      const temperature = Math.round(Math.min(max, Math.max(min, Math.round(valeur / step) * step)) * 10) / 10;
      envoyer([["climate", "set_temperature", { entity_id: zone, temperature }]]);
    },
    mode(zone, mode) {
      const s = etat(zone);
      if (!s || domaine(s) !== "climate" || !commandable(s) || typeof mode !== "string") return;
      // « Programme » d'une zone du planning : reprendre le planning (le bloc courant), jamais le
      // programme interne de l'appareil.
      const z = zonePlanning(zone);
      if (mode === "programme" && z) {
        if (cadranPur.modesChauffage([], null, z).pilote && typeof cadranOrdres.climatReprise === "function") cadranOrdres.climatReprise(zone);
        return;
      }
      envoyer([["climate", "set_preset_mode", { entity_id: zone, preset_mode: mode }]]);
    },
    musique(id, ordre, valeur) {
      const s = etat(id);
      if (!s || domaine(s) !== "media_player" || !commandable(s)) return;
      const services = { lecture: "media_play", pause: "media_pause", suivant: "media_next_track", precedent: "media_previous_track" };
      let service = Object.hasOwn(services, ordre) ? services[ordre] : null;
      let data = {};
      if (ordre === "volume" && fini(valeur)) {
        service = "volume_set";
        data = { volume_level: Math.min(100, Math.max(0, valeur)) / 100 };
      }
      if (!service) return;
      if (existe("musicCommand")) musicCommand(s, service, data);
      else envoyer([["media_player", service, { entity_id: id, ...data }]]);
    },
    ouvrir(quoi, detail) {
      const cliquer = (choix) => document.querySelector(choix)?.click();
      const quitter = () => existe("leaveHub") && leaveHub();
      lire(() => {
        switch (quoi) {
          case "agenda": {
            quitter();
            const jour = typeof detail?.getTime === "function" ? detail : fini(detail) && existe("addDays") ? addDays(new Date(), detail) : undefined;
            if (existe("openAgenda")) openAgenda(jour);
            break;
          }
          case "agenda-nouveau":
            quitter();
            if (existe("openAgenda")) openAgenda(new Date());
            // Le bouton « + Rendez-vous » de l'agenda, s'il est permis.
            setTimeout(() => {
              const bouton = document.querySelector("#agenda-add");
              if (bouton && !bouton.hidden) bouton.click();
            }, 0);
            break;
          case "musique":
            quitter();
            if (existe("openMusic")) openMusic(typeof detail === "string" ? detail : undefined);
            break;
          case "energie":
            if (existe("openEnergy")) openEnergy();
            break;
          case "reglages":
            cliquer("#open-account");
            break;
          case "avis":
            cliquer("#open-notices");
            break;
          case "tout":
            // Le tableau complet : on en revient par « Cadran » (en-tête) ou, sur la tablette, sans contact.
            cadranVue.tableau = true;
            if (existe("updateHub")) updateHub();
            break;
          case "voix":
            if (typeof voice !== "undefined" && voice.listen) cliquer("#hub-talk");
            break;
          default:
            break;
        }
      });
    },
    motVu(cle) {
      if (typeof cle !== "string") return;
      motsVus().add(cle);
      try {
        sessionStorage.setItem(CLE_VUS, JSON.stringify([...vus].slice(-50)));
      } catch {
        // Stockage bloqué : retenu jusqu'au rechargement.
      }
    },
    sonnetteVue() {
      sonnette.courante = null;
      clearTimeout(sonnette.minuteur);
    },
  };

  // ------------------------------------------------------------ La sonnette

  /**
   * On sonne (appelé par sonnette.js quand l'apparence Cadran est montée) :
   * la scène du cadran prend la place de la fenêtre de la sonnette. Vrai si
   * c'est pris en charge, faux sinon (la fenêtre habituelle s'ouvre alors).
   */
  function cadranSonne(etatSonnette, quand) {
    if (typeof cadranMoteur === "undefined" || !lire(() => cadranMoteur.monte(), false) || !etatSonnette) return false;
    const duree = typeof DOORBELL_OPEN === "number" ? Math.round(DOORBELL_OPEN / 1000) : 180;
    const camera = existe("doorbellCamera") ? lire(() => doorbellCamera(etatSonnette.entity_id)?.entity_id ?? null) : null;
    sonnette.courante = { depuis: fini(quand) ? quand : Date.now(), duree, camera };
    clearTimeout(sonnette.minuteur);
    // Passé le délai, D.sonnette redevient null : la scène se referme.
    sonnette.minuteur = setTimeout(rafraichir, duree * 1000 + 500);
    rafraichir();
    return true;
  }

  /** La photo de la sonnette (adresse blob:), ou null. */
  function cadranPhoto(camera) {
    const s = typeof camera === "string" ? etat(camera) : null;
    if (!s || !existe("cameraUrl")) return Promise.resolve(null);
    return Promise.resolve().then(() => cameraUrl(s)).catch(() => null);
  }

  // ------------------------------------------------------------ L'image de la maison

  const MOMENTS = ["jour", "crepuscule", "nuit"];
  const LES_TEMPS = ["soleil", "eclaircies", "nuageux", "brouillard", "vent", "pluie", "averses", "orage", "grele", "neige", "pluie-neige"];
  const dessin = { charge: false, attente: false };
  // Le détourage de chaque image : adresse → { masque } une fois calculé.
  const masques = new Map();

  function attendreDessin() {
    if (dessin.attente) return;
    dessin.attente = true;
    Promise.resolve(house.loading).then(() => {
      dessin.charge = true;
    }).catch(() => {}).finally(() => {
      dessin.attente = false;
      rafraichir();
    });
  }

  function detourer(url) {
    if (masques.has(url)) return masques.get(url);
    const enCours = { masque: undefined };
    masques.set(url, enCours);
    const fin = (masque) => {
      enCours.masque = masque ?? null;
      rafraichir();
    };
    if (!existe("makeCutout") || typeof houseCutouts === "undefined") {
      enCours.masque = null;
      return enCours;
    }
    // Le même cache que house.js (clé : l'adresse de l'image).
    if (!houseCutouts.has(url)) {
      const img = new Image();
      img.src = url;
      houseCutouts.set(url, img.decode().then(() => makeCutout(img)).catch(() => null));
    }
    houseCutouts.get(url).then((cut) => fin(cut?.mask), () => fin(null));
    return enCours;
  }

  /** L'adresse du fond d'un onglet pour un temps et un moment. */
  function imageDe(page, temps, moment) {
    const m = MOMENTS.includes(moment) ? moment : "jour";
    const t = LES_TEMPS.includes(temps) ? temps : "soleil";
    const cle = t === "soleil" ? m : `${m}-${t}`;
    const nomImage = existe("backgroundFor") ? backgroundFor(page, cle) : page.background;
    return houseUrl(nomImage) ?? houseUrl(page.background);
  }

  const pageMaison = () => P.ongletMaison(house.pages ?? [], house.config?.id);

  /**
   * Les plans à part, pour le temps du jour : { id, nom, zones, mesure, fonds
   * (jour, crépuscule, nuit), calques }. Un plan n'est donné qu'une fois ses fonds prêts.
   */
  function cadranPlans(temps) {
    return lire(() => {
      if (typeof house === "undefined" || !existe("houseUrl") || !dessin.charge) return [];
      return P.plans(house.pages ?? []).map((p) => {
        const page = house.pages.find((x) => x.id === p.id);
        const fonds = MOMENTS.map((m) => {
          const url = imageDe(page, temps, m), cut = url && detourer(url);
          return cut && cut.masque !== undefined ? { url, masque: cut.masque } : null;
        });
        return { ...p, fonds, calques: calquesDe(page) };
      }).filter((p) => p.fonds.every(Boolean));
    }, []);
  }

  /**
   * Le fond de la maison pour un temps et un moment : { url, masque } (masque
   * null si l'image n'a pas de fond uni), null tant que ce n'est pas prêt
   * (le moteur est rafraîchi ensuite) ou si le hub n'a pas de dessin.
   */
  function cadranImage(temps, moment) {
    return lire(() => {
      if (typeof house === "undefined" || !existe("houseUrl")) return null;
      if (!house.loading && existe("loadHouse") && typeof token !== "undefined" && token.get()) loadHouse();
      if (!dessin.charge) {
        if (house.loading) attendreDessin();
        return null;
      }
      // L'onglet affiché par l'accueil (house.config), sinon le premier.
      const page = pageMaison();
      if (!page?.background) return null;
      const url = imageDe(page, temps, moment);
      if (!url) return null;
      const cut = detourer(url);
      return cut.masque === undefined ? null : { url, masque: cut.masque };
    });
  }

  // La forme de chaque volet dans son image (house.js la lit une fois chargée).
  const volets = new Map();

  function formeVolet(url) {
    if (!existe("shutterShape")) return null;
    let img = volets.get(url);
    if (!img) {
      img = new Image();
      volets.set(url, img);
      img.addEventListener("load", rafraichir, { once: true });
      img.src = url;
    }
    return shutterShape(img);
  }

  /**
   * Les calques vivants de l'onglet du dessin, dans son ordre : une fenêtre
   * qui s'éclaire avec sa pièce (`piece`), un volet qui descend (`volet`,
   * `pos`, `forme`), un état du hub (`vu` : la saison, le givre…). `quand`
   * vaut "day", "night" ou "always". [] sans dessin.
   */
  function cadranCalques() {
    return lire(() => (typeof house === "undefined" ? [] : calquesDe(pageMaison())), []);
  }

  function calquesDe(page) {
    return lire(() => {
      if (!existe("houseUrl") || !dessin.charge) return [];
      const out = [];
      for (const calque of page?.layers ?? []) {
        const url = houseUrl(calque.image);
        if (!url) continue;
        const quand = calque.when === "day" || calque.when === "night" ? calque.when : "always";
        if (calque.area !== undefined) {
          out.push({ url, quand, piece: P.idPiece(calque.area), vu: existe("roomLit") && roomLit(calque.area) });
        } else if (calque.position) {
          const s = etat(calque.entity_id);
          const pos = s && existe("coverOpenPercent") ? coverOpenPercent(s) : null;
          out.push({ url, quand, volet: calque.entity_id, pos, forme: formeVolet(url) });
        } else {
          const s = etat(calque.entity_id);
          out.push({ url, quand, vu: Boolean(s) && calque.states.includes(s.state) !== calque.not });
        }
      }
      return out;
    }, []);
  }

  /**
   * Ce qui se touche sur le dessin : { suivante, zones }. `suivante` : l'onglet
   * d'après ({ id, nom }), null s'il n'y en a qu'un ; `zones` : les pièces de
   * l'onglet affiché ({ piece, nom, x, y, w, h }, en % de l'image).
   */
  function cadranVues() {
    return lire(() => {
      if (typeof house === "undefined" || !dessin.charge) return null;
      return P.vues(house.pages ?? [], house.config?.id);
    });
  }

  /** Pour les extensions : lire le hub comme ce fichier, envoyer des ordres,
   *  ajouter un bloc à `D` (`bloc("energie", () => …)`) ; leurs ordres
   *  s'ajoutent à `cadranOrdres`. */
  const cadranHub = {
    fini, existe, lire, etat, tous, nom, domaine, pret, commandable, envoyer, rafraichir, meteo, pieceDe, machines, prevu,
    /** Les automatisations telles que lues (null tant qu'on ne sait pas), les zones de chauffage suivies. */
    programme: () => ({ liste: programme.liste, editable: programme.editable, lu: programme.lu }),
    zones: () => lire(() => blocZones().map((z) => z.id), []),
    /** Relire les automatisations tout de suite (après une modification) : une promesse. */
    relireProgramme() {
      return new Promise((fin) => {
        let parti = false; // une lecture déjà en cours a pu partir avant la modification : on attend, puis on relit
        const suite = () => {
          if (programme.enCours) setTimeout(suite, 100);
          else if (parti) fin();
          else {
            parti = true;
            programme.lu = 0;
            lireProgramme();
            setTimeout(suite, 0);
          }
        };
        suite();
      });
    },
    bloc(cle, fn) {
      if (typeof cle === "string" && typeof fn === "function") blocs.set(cle, fn);
    },
  };

  return { cadranDonnees, cadranOrdres, cadranImage, cadranCalques, cadranVues, cadranPlans, cadranPhoto, cadranSonne, cadranHub };
})();

// ---------------------------------------------------------------- Le montage
// L'accueil Cadran prend l'écran comme la vue hub de la v4 (hub.js) : quand le
// tableau de bord est affiché, que rien n'est ouvert devant (agenda, lecteur)
// et qu'on ne l'a pas quitté pour le tableau complet.

/** Ce qu'on regarde : l'accueil Cadran, ou le tableau complet (« Toute la maison »). */
const cadranVue = { tableau: false };

/** L'apparence « Cadran » est-elle choisie sur cet appareil (hub-v3.js) ? */
function cadranOn() {
  return document.documentElement.dataset.accueil === "cadran";
}

/** L'accueil Cadran doit-il être à l'écran ? */
function cadranShouldShow() {
  if (!cadranOn() || $("#dashboard-view").hidden) return false;
  // La veille de Cadran (cadran-veille.js) prend l'écran, même depuis le tableau complet.
  if (typeof cadranVeille === "object" && cadranVeille.active()) return true;
  return !cadranVue.tableau && !hub.away && !hubCovered();
}

/** Du tableau complet, retour à l'accueil Cadran. */
function cadranRetour() {
  cadranVue.tableau = false;
  updateHub();
}

/** Le thème de la v4 vaut aussi ici : « Automatique » suit l'heure regardée. */
function cadranTheme() {
  const choix = typeof themeWanted === "function" ? themeWanted() : "auto";
  return choix === "light" ? "clair" : choix === "dark" ? "sombre" : "auto";
}

/** Monte, rafraîchit ou retire l'accueil Cadran. Appelé avec la vue hub
 *  (updateHub) : à chaque changement d'état et quand un réglage change. */
function updateCadran() {
  const racine = $("#cadran");
  if (!racine || typeof cadranMoteur === "undefined") return;
  if (!cadranOn()) cadranVue.tableau = false;
  const montrer = cadranShouldShow();
  racine.hidden = !montrer;
  document.documentElement.toggleAttribute("data-cadran", montrer);
  for (const retour of document.querySelectorAll("[data-cadran-retour]")) retour.hidden = !(cadranOn() && cadranVue.tableau);
  if (!montrer) {
    if (cadranMoteur.monte()) {
      cadranMoteur.demonter();
      // Le tableau de bord n'était plus redessiné sous Cadran : il se remet à jour.
      if (typeof scheduleHome === "function") scheduleHome();
    }
    return;
  }
  if (cadranMoteur.monte()) cadranMoteur.rafraichir();
  else
    cadranMoteur.monter(racine, {
      donnees: cadranDonnees,
      ordres: cadranOrdres,
      image: cadranImage,
      calques: cadranCalques,
      vues: cadranVues,
      plans: cadranPlans,
      photo: cadranPhoto,
      theme: cadranTheme,
    });
}

/** Clair ou sombre, tel que l'anneau l'a choisi ("light" | "dark"), ou `null` hors de Cadran.
 *  Les fenêtres (Réglages, journal…) et le tableau complet prennent ce ton (applyTheme, app.js) :
 *  « Automatique » suit ici l'heure regardée, pas l'appareil. Le tableau garde le dernier ton vu. */
let cadranTonVu = null;
function cadranTon() {
  return cadranOn() ? cadranTonVu : null;
}

/** Note le ton que le moteur vient de poser sur #cadran ; `true` s'il a changé. */
function cadranTonNote(ton) {
  if (ton !== "clair" && ton !== "sombre") return false; // démonté : le dernier ton reste
  const vu = ton === "sombre" ? "dark" : "light";
  if (vu === cadranTonVu) return false;
  cadranTonVu = vu;
  return true;
}

document.addEventListener("DOMContentLoaded", () => {
  for (const retour of document.querySelectorAll("[data-cadran-retour]")) retour.addEventListener("click", cadranRetour);
  const racine = document.getElementById("cadran");
  if (!racine || typeof MutationObserver === "undefined") return;
  new MutationObserver(() => {
    if (cadranTonNote(racine.dataset.theme) && typeof applyTheme === "function") applyTheme();
  }).observe(racine, { attributes: true, attributeFilter: ["data-theme"] });
});
