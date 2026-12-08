// Tableau de bord — l'éditeur de la semaine d'une zone (planning du chauffage).
//
// Un onglet de la fenêtre de climat.js (rang 20), ouvert aussi par
// `climatOuvrirSemaine(zone, profilId)` (onglets Maintenant et Modes, Cadran) :
//   - le choix de la zone et du planning (par défaut, ou celui d'un profil) ;
//   - les sept jours en frises (la disposition : jour par jour, semaine et
//     week-end, tous pareils) ;
//   - le jour choisi : ses tranches (heure au quart d'heure, consigne en
//     degrés, préréglage, mode ou arrêt selon l'appareil), ou son lien à un
//     modèle de journée ; copier un jour vers d'autres ;
//   - l'aperçu (ce que ferait le hub), puis l'enregistrement, jour par jour
//     (`climat.set_daily_schedule`, avec la révision attendue).
//
// Le brouillon vit dans `climatSem` (pas dans le DOM) : la vue relue à chaque
// `climat_event` redessine l'onglet sans rien perdre.
//
// Rien ne s'exécute au chargement qui touche au DOM (tests/climat-semaine.test.mjs).
"use strict";

// ---------------------------------------------------------------- Calculs (sans écran)

// Les genres de tranche, en mots.
const CLIMAT_SEM_GENRE = {
  degres: "Température",
  plage: "Plage de températures",
  prereglage: "Préréglage",
  reference: "Réglage enregistré",
  mode: "Mode",
  arret: "Arrêt",
  autre: "Autre réglage",
};

const climatSemClone = (x) => JSON.parse(JSON.stringify(x ?? null));

/** Un jour du document, sous la forme du brouillon : `{ blocks: [...] }`
 *  (tranches triées) ou `{ link: { template, mode, bindings } }`. */
function climatSemJour(jour) {
  const lien = jour?.link;
  if (lien && typeof lien === "object" && typeof lien.template === "string") {
    return { link: { template: lien.template, mode: lien.mode === "full" ? "full" : "hours", bindings: climatSemClone(lien.bindings ?? {}) ?? {} } };
  }
  const blocs = Array.isArray(jour?.blocks) ? jour.blocks.filter((b) => b && typeof b === "object").map((b) => climatSemClone(b)) : [];
  return { blocks: climatSemTrier(blocs) };
}

/** Les tranches dans l'ordre des heures (les illisibles à la fin). */
function climatSemTrier(blocs) {
  const m = (b) => climatMinutes(b.start) ?? 9999;
  return blocs.slice().sort((a, b) => m(a) - m(b));
}

/** Une clé stable d'un jour (pour comparer brouillon et document). */
function climatSemCle(jour) {
  const trie = (v) => (Array.isArray(v) ? v.map(trie) : v && typeof v === "object"
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, trie(v[k])])) : v);
  const j = climatSemJour(jour);
  return JSON.stringify(trie(j.link ? { link: j.link } : { blocks: j.blocks }));
}

/** Le planning édité : `{ semaine: { monday: jour… }, disposition, existe }`,
 *  celui de la zone (profilId null) ou celui d'un profil. */
function climatSemPlan(doc, zone, profilId = null) {
  let semaine = null, disposition = null, existe = false;
  if (profilId) {
    const pz = (doc?.profiles ?? []).find((p) => p.key === profilId)?.zones?.[zone];
    if (pz?.behavior === "schedule") { semaine = pz.schedule; disposition = pz.day_layout; existe = true; }
  } else {
    const z = doc?.zones?.[zone];
    if (z) { semaine = z.schedule; disposition = z.day_layout; existe = true; }
  }
  return {
    semaine: Object.fromEntries(CLIMAT_JOURS.map((j) => [j, climatSemJour(semaine?.[j])])),
    disposition: Object.hasOwn(CLIMAT_DISPOSITIONS, disposition ?? "") ? disposition : "individual",
    existe,
  };
}

/** Les jours dont le brouillon diffère de l'origine. */
const climatSemJoursModifies = (brouillon, origine) =>
  CLIMAT_JOURS.filter((j) => climatSemCle(brouillon?.semaine?.[j]) !== climatSemCle(origine?.semaine?.[j]));

/** Le genre d'une tranche : degres, plage, prereglage, reference, mode, arret, autre. */
function climatSemGenre(b) {
  if (!b || typeof b !== "object") return "autre";
  if (typeof b.preset_key === "string") return "reference";
  const action = b.action ?? "set_temperature";
  if (action === "turn_off") return "arret";
  if (action === "set_hvac_mode") return "mode";
  if (action === "set_climate_options") {
    const autres = ["fan_mode", "swing_mode", "swing_horizontal_mode", "humidity"].some((k) => b[k] !== undefined);
    return typeof b.preset_mode === "string" && !autres ? "prereglage" : "autre";
  }
  if (typeof b.temperature === "number") return "degres";
  if (typeof b.target_temp_low === "number" || typeof b.target_temp_high === "number") return "plage";
  return "autre";
}

/** Une température dans les bornes de l'appareil, sur son pas. */
function climatSemAligner(t, caps) {
  const v = Number.isFinite(t) ? t : 19;
  const n = Math.round((Math.min(caps.max, Math.max(caps.min, v)) - caps.min) / caps.pas);
  return Math.round((caps.min + n * caps.pas) * 100) / 100;
}

/** Les genres proposés pour une zone (et celui de la tranche, même s'il n'est
 *  plus permis) : [{ valeur, texte }]. */
function climatSemGenres(caps, presets = [], actuel = null) {
  const g = [];
  if (caps.degres) g.push("degres");
  if (caps.plage) g.push("plage");
  if (caps.prereglages.length) g.push("prereglage");
  if (Array.isArray(presets) && presets.length) g.push("reference");
  if (caps.modes.length > 1) g.push("mode");
  if (caps.arret) g.push("arret");
  if (actuel && !g.includes(actuel)) g.push(actuel);
  return g.map((v) => ({ valeur: v, texte: CLIMAT_SEM_GENRE[v] }));
}

/** Les réglages d'une tranche d'un genre donné (sans l'heure), en gardant ce
 *  qui peut l'être de l'ancienne. */
function climatSemConfig(genre, caps, presets = [], ancienne = {}) {
  const a = ancienne ?? {};
  switch (genre) {
    case "degres": {
      const depart = typeof a.temperature === "number" ? a.temperature : typeof a.target_temp_low === "number" ? a.target_temp_low : 19;
      return { temperature: climatSemAligner(depart, caps) };
    }
    case "plage": {
      const bas = climatSemAligner(typeof a.target_temp_low === "number" ? a.target_temp_low : typeof a.temperature === "number" ? a.temperature : 19, caps);
      return { target_temp_low: bas, target_temp_high: climatSemAligner(Math.max(bas, typeof a.target_temp_high === "number" ? a.target_temp_high : bas + 4), caps) };
    }
    case "prereglage": {
      const garde = typeof a.preset_mode === "string" && caps.prereglages.includes(a.preset_mode) ? a.preset_mode : null;
      return { action: "set_climate_options", preset_mode: garde ?? caps.prereglages.find((p) => /^(eco|éco)$/i.test(p)) ?? caps.prereglages[0] ?? "eco" };
    }
    case "reference": return { preset_key: typeof a.preset_key === "string" ? a.preset_key : presets[0]?.key ?? "" };
    case "mode": return { action: "set_hvac_mode", hvac_mode: caps.modes.includes(a.hvac_mode) ? a.hvac_mode : caps.modes[0] ?? "heat" };
    case "arret": return { action: "turn_off" };
    default: { const { start: _s, slot_id: _i, ...reste } = a; return reste; }
  }
}

/** Le genre par défaut d'une nouvelle tranche. */
const climatSemGenreDefaut = (caps) => (caps.degres ? "degres" : caps.prereglages.length ? "prereglage" : caps.plage ? "plage" : caps.arret ? "arret" : "degres");

/** Ajoute une tranche (une heure après la dernière) : la nouvelle liste. */
function climatSemAjouter(blocs, caps, presets = []) {
  const start = climatHeureNouvelle(blocs);
  return climatSemTrier([...blocs, { start, ...climatSemConfig(climatSemGenreDefaut(caps), caps, presets) }]);
}

/** Déplace la tranche `i` à l'heure `minutes` (aimantée au quart d'heure) :
 *  `{ blocs, erreur }` ; refusé si une autre tranche commence déjà à cette heure. */
function climatSemDeplacer(blocs, i, minutes) {
  if (!blocs[i] || !Number.isFinite(minutes)) return { blocs, erreur: "Heure illisible." };
  const m = climatAimanter(minutes);
  if (blocs.some((b, k) => k !== i && climatMinutes(b.start) === m)) return { blocs, erreur: `Une tranche commence déjà à ${climatHeureMots(m)}.` };
  const copie = blocs.map((b, k) => (k === i ? { ...b, start: climatHm(m) } : b));
  return { blocs: climatSemTrier(copie), erreur: "" };
}

/** Une heure tapée : « 6:15 », « 06h15 », « 615 », « 18 » → minutes ; null sinon. */
function climatSemLireHeure(texte) {
  const t = String(texte ?? "").trim().toLowerCase().replace(/\s+/g, "");
  let m = /^(\d{1,2})(?:[:h.](\d{2})?)?$/.exec(t);
  if (!m && /^\d{3,4}$/.test(t)) m = [t, t.slice(0, -2), t.slice(-2)];
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2] ?? 0);
  return h < 24 && mi < 60 ? h * 60 + mi : null;
}

/** Les bornes d'un glissement de la tranche `i` (15 min des voisines). */
function climatSemBornes(blocs, i) {
  const avant = i > 0 ? climatMinutes(blocs[i - 1].start) : null;
  const apres = i + 1 < blocs.length ? climatMinutes(blocs[i + 1].start) : null;
  return { min: avant === null ? 0 : avant + 15, max: apres === null ? 1425 : apres - 15 };
}

/** Le jour `source` copié vers les jours `cibles` : la nouvelle semaine. */
function climatSemCopier(semaine, source, cibles) {
  const out = { ...semaine };
  for (const j of cibles) if (j !== source && CLIMAT_JOURS.includes(j)) out[j] = climatSemClone(semaine[source]);
  return out;
}

/** Les tranches d'un jour, liens au modèle résolus : [{ start, slot, config }]. */
function climatSemTranches(jour, doc) {
  const j = climatSemJour(jour);
  if (!j.link) return j.blocks.map((b) => { const { start, slot_id: _s, ...config } = b; return { start, slot: null, config }; });
  const modele = (doc?.templates ?? []).find((t) => t.key === j.link.template);
  return climatSemTrier(modele?.blocks ?? []).map((b) => {
    const { start, slot_id, ...config } = b;
    const lie = j.link.mode === "hours" && slot_id && j.link.bindings?.[slot_id];
    return { start, slot: slot_id ?? null, config: lie ? climatSemClone(lie) : config };
  });
}

/** Le jour lié au modèle `template` en mode `mode` ("full" | "hours"). En
 *  « horaires », chaque créneau du modèle reçoit son réglage (le hub les
 *  veut tous) : celui qu'il avait déjà, sinon celui du modèle. */
function climatSemLier(jour, doc, template, mode) {
  const j = climatSemJour(jour);
  const modele = (doc?.templates ?? []).find((t) => t.key === template);
  const bindings = {};
  if (mode === "hours") {
    for (const b of modele?.blocks ?? []) {
      if (!b.slot_id) continue;
      const { start: _s, slot_id, ...config } = b;
      const avant = j.link?.template === template ? j.link.bindings?.[slot_id] : null;
      bindings[slot_id] = climatSemClone(avant ?? config);
    }
  }
  return { link: { template, mode: mode === "full" ? "full" : "hours", bindings } };
}

/** Un jour lié rendu indépendant (copie des tranches du modèle). */
const climatSemDelier = (jour, doc) => ({ blocks: climatSemTranches(jour, doc).map((t) => ({ start: t.start, ...t.config })) });

/** La semaine en tranches résolues (forme de `weeks.<zone>`), pour les frises. */
function climatSemResolue(semaine, doc) {
  return Object.fromEntries(CLIMAT_JOURS.map((j) => [j, climatSemTranches(semaine?.[j], doc).map((t) => ({ start: t.start, intent: t.config }))]));
}

/** Les problèmes d'une configuration de tranche, en mots ("" si aucun). */
function climatSemProblemeConfig(c, caps, presets = []) {
  switch (climatSemGenre(c)) {
    case "degres": return climatProblemeConsigne(c.temperature, caps);
    case "plage": {
      const p = climatProblemeConsigne(c.target_temp_low, caps) || climatProblemeConsigne(c.target_temp_high, caps);
      if (p) return p;
      return c.target_temp_low > c.target_temp_high ? "Le bas de la plage dépasse le haut." : "";
    }
    case "prereglage":
      if (!c.preset_mode) return "Choisis un préréglage.";
      return caps.prereglages.length && !caps.prereglages.includes(c.preset_mode) ? `L'appareil ne connaît pas le préréglage « ${climatNomPrereglage(c.preset_mode)} ».` : "";
    case "reference":
      return (presets ?? []).some((p) => p.key === c.preset_key) ? "" : "Ce réglage enregistré n'existe plus.";
    case "mode":
      return caps.modes.length && !caps.modes.includes(c.hvac_mode) ? `L'appareil ne connaît pas le mode « ${climatNomModeCvc(c.hvac_mode)} ».` : "";
    case "arret": return caps.arret ? "" : "Cet appareil ne s'arrête pas par le planning.";
    default: return "";
  }
}

/** Les problèmes d'un jour : [{ i, texte }] (i : la tranche, ou -1 pour le jour). */
function climatSemProblemes(jour, caps, doc) {
  const out = [];
  const presets = doc?.block_presets ?? [];
  const j = climatSemJour(jour);
  if (j.link) {
    const modele = (doc?.templates ?? []).find((t) => t.key === j.link.template);
    if (!modele) return [{ i: -1, texte: `Le modèle « ${j.link.template} » n'existe plus.` }];
    if (j.link.mode === "hours") {
      climatSemTranches(j, doc).forEach((t, i) => {
        const p = t.slot && !j.link.bindings?.[t.slot] ? "Choisis le réglage de ce créneau." : climatSemProblemeConfig(t.config, caps, presets);
        if (p) out.push({ i, texte: p });
      });
    }
    return out;
  }
  const vues = new Map();
  j.blocks.forEach((b, i) => {
    const m = climatMinutes(b.start);
    if (m === null) out.push({ i, texte: "Heure illisible." });
    else if (vues.has(m)) out.push({ i, texte: `Deux tranches commencent à ${climatHeureMots(m)}.` });
    else vues.set(m, i);
    const p = climatSemProblemeConfig(b, caps, presets);
    if (p) out.push({ i, texte: p });
  });
  return out;
}

/** Les services qui enregistrent les jours modifiés (les jours identiques
 *  ensemble) : [{ service, data, jours }]. */
function climatSemOrdres(brouillon, origine, profilId = null) {
  const groupes = new Map();
  for (const j of climatSemJoursModifies(brouillon, origine)) {
    const cle = climatSemCle(brouillon.semaine[j]);
    if (!groupes.has(cle)) groupes.set(cle, []);
    groupes.get(cle).push(j);
  }
  const ordres = [];
  for (const jours of groupes.values()) {
    const jour = climatSemJour(brouillon.semaine[jours[0]]);
    const data = jours.length === 1 ? { weekday: jours[0] } : { weekdays: jours };
    if (jour.link) {
      data.template_link = { template: jour.link.template, mode: jour.link.mode };
      if (jour.link.mode === "hours" && Object.keys(jour.link.bindings ?? {}).length) data.template_link.bindings = climatSemClone(jour.link.bindings);
    } else {
      data.blocks = jour.blocks.map((b) => climatSemClone(b));
    }
    if (profilId) data.profile_id = profilId;
    ordres.push({ service: "set_daily_schedule", data, jours });
  }
  if (!profilId && brouillon.disposition !== origine.disposition) {
    ordres.push({ service: "set_zone_options", data: { day_layout: brouillon.disposition }, jours: [] });
  }
  return ordres;
}

/** Le document avec le brouillon à la place du planning (pour l'aperçu). */
function climatSemDocumentAvec(doc, zone, profilId, brouillon) {
  const out = climatSemClone(doc);
  const semaine = Object.fromEntries(CLIMAT_JOURS.map((j) => {
    const jour = climatSemJour(brouillon.semaine[j]);
    if (jour.link) {
      const link = { template: jour.link.template, mode: jour.link.mode };
      if (Object.keys(jour.link.bindings ?? {}).length) link.bindings = jour.link.bindings;
      return [j, { link }];
    }
    return [j, jour.blocks.length ? { blocks: jour.blocks } : {}];
  }));
  if (profilId) {
    const p = (out.profiles ?? []).find((x) => x.key === profilId);
    if (p) p.zones = { ...(p.zones ?? {}), [zone]: { behavior: "schedule", schedule: semaine, day_layout: brouillon.disposition } };
  } else if (out.zones?.[zone]) {
    out.zones[zone].schedule = semaine;
    out.zones[zone].day_layout = brouillon.disposition;
  }
  return out;
}

/** Le groupe de jours (selon la disposition) qui contient `jour`. */
function climatSemGroupe(disposition, jour) {
  const groupes = (CLIMAT_DISPOSITIONS[disposition] ?? CLIMAT_DISPOSITIONS.individual).groupes;
  return groupes.find((g) => g.includes(jour)) ?? [jour];
}

/** Le nom d'un groupe de jours : « Lundi », « Du lundi au vendredi », « Tous les jours ». */
function climatSemNomGroupe(jours) {
  if (jours.length === 1) return CLIMAT_JOUR[jours[0]];
  if (jours.length === 7) return "Tous les jours";
  return `Du ${CLIMAT_JOUR[jours[0]].toLowerCase()} au ${CLIMAT_JOUR[jours[jours.length - 1]].toLowerCase()}`;
}

/** « 4 tranches », « lié à Réduit la nuit », « vide ». */
function climatSemResumeJour(jour, doc) {
  const j = climatSemJour(jour);
  if (j.link) {
    const nom = (doc?.templates ?? []).find((t) => t.key === j.link.template)?.name ?? j.link.template;
    return `modèle « ${nom} »${j.link.mode === "full" ? "" : " (horaires)"}`;
  }
  const n = j.blocks.length;
  return n ? `${n} tranche${n > 1 ? "s" : ""}` : "vide (garde la veille)";
}

// ---------------------------------------------------------------- État de l'onglet

const climatSem = {
  zone: null, // la zone éditée
  profil: null, // le profil dont on édite le planning (null : le planning par défaut)
  base: null, // la révision lue au début du brouillon
  origine: null, // le planning du document au début du brouillon : { semaine, disposition }
  brouillon: null, // le planning en cours d'édition
  jour: null, // le jour choisi (le premier de son groupe)
  copie: null, // la feuille « Copier » ouverte : Set des jours cibles
  apercu: null, // { enCours, ok, erreur, vue }
  enCours: false, // enregistrement en cours
  erreur: "", // un geste refusé (heure en double…)
  focus: null, // l'élément à rendre focus après le prochain dessin (data-focus)
};

/** Le brouillon a-t-il des changements ? */
function climatSemModifie() {
  if (!climatSem.brouillon || !climatSem.origine) return false;
  return climatSemJoursModifies(climatSem.brouillon, climatSem.origine).length > 0
    || (!climatSem.profil && climatSem.brouillon.disposition !== climatSem.origine.disposition);
}

/** Oublie le brouillon (relu du document au prochain dessin). */
function climatSemAbandonner() {
  climatSem.brouillon = null;
  climatSem.origine = null;
  climatSem.copie = null;
  climatSem.apercu = null;
  climatSem.erreur = "";
}

/** Recharge le planning édité depuis la vue (zone, profil). */
function climatSemCharger(vue) {
  const plan = climatSemPlan(vue.document, climatSem.zone, climatSem.profil);
  climatSem.origine = climatSemClone({ semaine: plan.semaine, disposition: plan.disposition });
  climatSem.brouillon = climatSemClone(climatSem.origine);
  climatSem.base = vue.revision;
  climatSem.copie = null;
  climatSem.apercu = null;
  climatSem.erreur = "";
}

/** Accorde l'état à la vue : zone choisie, profil encore valable, brouillon
 *  relu s'il n'a pas de changement. Renvoie vrai si le document a changé
 *  ailleurs pendant un brouillon. */
function climatSemSynchroniser(vue) {
  const zones = climatZonesDe(vue);
  const voulue = climat.zone && zones.includes(climat.zone) ? climat.zone : zones[0];
  if (climatSem.zone !== voulue) {
    climatSem.zone = voulue;
    climatSem.profil = null;
    climatSemAbandonner();
  }
  climat.zone = voulue;
  if (climatSem.profil && !(vue.document.profiles ?? []).some((p) => p.key === climatSem.profil)) {
    climatSem.profil = null;
    climatSemAbandonner();
  }
  if (!climatSem.brouillon || (!climatSemModifie() && !climatSem.enCours)) {
    climatSemCharger(vue);
    return false;
  }
  if (climatSem.enCours) return false;
  const doc = climatSemPlan(vue.document, climatSem.zone, climatSem.profil);
  return CLIMAT_JOURS.some((j) => climatSemCle(doc.semaine[j]) !== climatSemCle(climatSem.origine.semaine[j]));
}

/** Ouvre l'éditeur de la semaine de `zone` (planning par défaut, ou celui
 *  du profil `profilId`). Appelée par l'onglet Maintenant, Modes, Cadran. */
async function climatOuvrirSemaine(zone, profilId = null) {
  const autre = zone !== climatSem.zone || (profilId ?? null) !== climatSem.profil;
  if (autre && climatSemModifie()) {
    if (!(await abandonnerChangements())) return;
  }
  if (autre) {
    climatSem.zone = zone;
    climatSem.profil = profilId ?? null;
    climatSem.jour = null;
    climatSemAbandonner();
  }
  if (zone) climat.zone = zone;
  // Un profil qui vient d'être créé (onglet Modes) : la vue est relue d'abord.
  const connu = (v) => !profilId || (v?.document?.profiles ?? []).some((p) => p.key === profilId);
  if (!connu(climat.vue)) await climatCharger();
  if (climat.ui?.dialog.open) await climatAllerA("semaine", zone);
  else await climatOuvrir("semaine", zone);
}

/** Change le planning édité (zone ou profil), en demandant s'il y a des changements. */
async function climatSemChoisir(zone, profilId) {
  if (zone === climatSem.zone && profilId === climatSem.profil) return;
  if (climatSemModifie() && !(await abandonnerChangements())) return;
  climatSem.zone = zone;
  climatSem.profil = profilId;
  climatSem.jour = null;
  climat.zone = zone;
  climatSemAbandonner();
  climatSemRedessiner();
}

/** Redessine l'onglet tout de suite (même si un champ a le focus), et remet
 *  le focus sur l'élément `focus` (data-focus) ou sur celui qui l'avait. */
function climatSemRedessiner(focus = null) {
  if (!climat.ui || climat.onglet !== "semaine" || !climat.vue) return;
  const actif = document.activeElement;
  climatSem.focus = focus ?? actif?.dataset?.focus ?? null;
  const haut = climat.ui.corps.scrollTop;
  climatRendreSemaine(climat.ui.corps, climat.vue);
  climat.ui.corps.scrollTop = haut;
}

/** Change le brouillon du jour choisi (et de son groupe), puis redessine. */
function climatSemChanger(modifier, focus = null) {
  const b = climatSem.brouillon;
  const jours = climatSemGroupe(b.disposition, climatSem.jour);
  const nouveau = modifier(climatSemJour(b.semaine[climatSem.jour]));
  for (const j of jours) b.semaine[j] = climatSemClone(nouveau);
  climatSem.apercu = null;
  climatSemRedessiner(focus);
}

// ---------------------------------------------------------------- L'onglet

function climatRendreSemaine(boite, vue) {
  const zones = climatZonesDe(vue);
  if (!zones.length) {
    boite.replaceChildren(etatVide(ICONS.calendar, "Aucun thermostat n'est encore suivi par le planning.",
      climatPeutEditer() ? { texte: "Ajouter un thermostat", onClick: () => climatAllerA("pieces") } : null));
    return;
  }
  const ailleurs = climatSemSynchroniser(vue);
  const b = climatSem.brouillon;
  const groupes = CLIMAT_DISPOSITIONS[b.disposition].groupes;
  const aujourdhui = climatJourDe(new Date(), vue.time_zone);
  if (!climatSem.jour || !CLIMAT_JOURS.includes(climatSem.jour)) climatSem.jour = aujourdhui;
  climatSem.jour = climatSemGroupe(b.disposition, climatSem.jour)[0];
  const edite = climatPeutEditer();
  const contenu = [climatSemPanneauChoix(vue, zones, edite)];
  if (!edite) contenu.push(el("p", { class: "m-0 py-2 px-3 rounded-champ bg-card-2 text-corps text-text-2", text: "Ce compte peut voir la semaine, pas la changer." }));
  if (ailleurs) contenu.push(climatSemAvisAilleurs(vue));
  contenu.push(climatSemPanneauSemaine(vue, groupes, aujourdhui));
  contenu.push(climatSemPanneauJour(vue, edite));
  if (climatSem.apercu) contenu.push(climatSemPanneauApercu(vue));
  if (edite && (climatSemModifie() || climatSem.enCours)) contenu.push(climatSemPied(vue));
  boite.replaceChildren(el("div", { class: "climat-semaine-vue grid gap-4" }, ...contenu));
  if (climatSem.focus) {
    const cible = boite.querySelector(`[data-focus="${CSS.escape(climatSem.focus)}"]`);
    climatSem.focus = null;
    cible?.focus({ preventScroll: true });
  }
}

/** La zone et le planning édités. */
function climatSemPanneauChoix(vue, zones, edite) {
  const doc = vue.document;
  const zone = climatSem.zone;
  const options = [{ valeur: null, texte: "Par défaut" }];
  for (const p of doc.profiles ?? []) {
    const pz = p.zones?.[zone];
    const couvre = typeof climatProfilCouvre === "function" ? climatProfilCouvre(p, zone) : Boolean(pz && pz.behavior !== "normal");
    if (pz?.behavior === "schedule" || p.key === climatSem.profil) options.push({ valeur: p.key, texte: `Profil ${p.name}` });
    else if (couvre) options.push({ valeur: p.key, texte: `Profil ${p.name}`, titre: "Ce profil met la zone en pause", desactive: true });
  }
  const enService = vue.state?.zones?.[zone]?.owner;
  const actif = enService?.type === "profile" ? enService.profile_id : null;
  const lignes = [
    el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Pièce" }),
      climatChoix(zones.map((z) => ({ valeur: z, texte: climatNomZone(vue, z) })), zone, (z) => climatSemChoisir(z, null), "Pièce")),
    el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Planning" }),
      climatChoix(options, climatSem.profil, (p) => climatSemChoisir(zone, p), "Planning à modifier"),
      el("p", { class: "m-0 text-petit text-muted", text: actif === climatSem.profil || (!actif && !climatSem.profil)
        ? "C'est le planning en service pour cette pièce."
        : `Le planning en service est ${actif ? `celui du profil « ${(doc.profiles ?? []).find((p) => p.key === actif)?.name ?? actif} »` : "celui par défaut"} : celui-ci servira quand ${climatSem.profil ? "son profil sera actif" : "aucun profil ne couvrira la pièce"}.` })),
  ];
  const dispo = el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Jours édités ensemble" }),
    climatChoix(Object.entries(CLIMAT_DISPOSITIONS).map(([v, d]) => ({ valeur: v, texte: d.nom, desactive: !edite })), climatSem.brouillon.disposition, (v) => {
      climatSem.brouillon.disposition = v;
      climatSem.copie = null;
      climatSemRedessiner();
    }, "Jours édités ensemble"));
  lignes.push(dispo);
  return climatPanneau(climatTitre(`Semaine de ${climatNomZone(vue, zone)}`),
    el("div", { class: "grid gap-x-6 gap-y-3 [grid-template-columns:repeat(auto-fit,_minmax(min(100%,_16rem),_1fr))] items-start" }, ...lignes));
}

/** Le document a changé ailleurs pendant le brouillon. */
function climatSemAvisAilleurs(vue) {
  return el("div", { class: "grid gap-2 p-3 rounded-panneau bg-alert-soft text-alert-ink", role: "alert" },
    el("p", { class: "m-0 text-corps font-semibold", text: "Cette semaine a été modifiée ailleurs (un autre écran, une automatisation) pendant que tu la changeais." }),
    el("div", { class: "flex flex-wrap gap-2" },
      climatBouton("Reprendre la version du hub", () => { climatSemAbandonner(); climatSemRedessiner(); }),
      climatBouton("Garder mes changements", () => {
        // Les changements restent, posés sur la version du hub.
        const plan = climatSemPlan(vue.document, climatSem.zone, climatSem.profil);
        climatSem.origine = climatSemClone({ semaine: plan.semaine, disposition: plan.disposition });
        climatSem.base = vue.revision;
        climatSemRedessiner();
      })));
}

/** Les sept jours en frises (ou les groupes de la disposition). */
function climatSemPanneauSemaine(vue, groupes, aujourdhui) {
  const doc = vue.document;
  const presets = doc.block_presets ?? [];
  const b = climatSem.brouillon;
  const resolue = climatSemResolue(b.semaine, doc);
  const modifies = new Set(climatSemJoursModifies(b, climatSem.origine));
  const maintenant = climatMinutesDe(new Date(), vue.time_zone);
  const liste = el("div", { class: "grid gap-1", role: "list" });
  for (const groupe of groupes) {
    const premier = groupe[0];
    const segs = climatSegments(resolue[premier], climatVeille(resolue, premier));
    const choisi = groupe.includes(climatSem.jour);
    const egaux = climatJoursEgaux(Object.fromEntries(groupe.map((j) => [j, climatSemCle(b.semaine[j])])), groupe);
    const nom = groupe.length === 1 ? CLIMAT_JOUR[premier] : groupe.length === 7 ? "Tous" : `${CLIMAT_JOUR_COURT[premier]}–${CLIMAT_JOUR_COURT[groupe[groupe.length - 1]]}`;
    const notes = [egaux ? climatSemResumeJour(b.semaine[premier], doc) : "horaires différents"];
    if (groupe.includes(aujourdhui)) notes.unshift("aujourd'hui");
    const bouton = el("button", {
      type: "button",
      class: "climat-sem-jour w-full grid grid-cols-[8rem_minmax(0,1fr)] max-sm:grid-cols-1 items-center gap-x-3 gap-y-1 min-h-11 py-1.5 px-2 rounded-champ border border-transparent bg-transparent text-left hover:bg-card-2 aria-pressed:bg-card aria-pressed:border-accent",
      "aria-pressed": String(choisi),
      "aria-label": `${climatSemNomGroupe(groupe)} : ${climatFriseMots(segs, presets)}${groupe.some((j) => modifies.has(j)) ? " (modifié, pas encore enregistré)" : ""}`,
      "data-focus": `jour-${premier}`,
    },
    el("span", { class: "grid min-w-0" },
      el("span", { class: "flex items-center gap-1.5 text-courant font-semibold text-text" }, nom,
        groupe.some((j) => modifies.has(j)) ? el("span", { class: "w-2 h-2 rounded-full bg-accent", title: "Modifié", "aria-hidden": "true" }) : ""),
      el("span", { class: "text-micro text-muted truncate", text: notes.join(" · ") })),
    climatFrise(segs, presets, groupe.includes(aujourdhui) ? maintenant : null, " "));
    bouton.querySelector(".climat-frise")?.setAttribute("aria-hidden", "true");
    bouton.addEventListener("click", () => {
      climatSem.jour = premier;
      climatSem.copie = null;
      climatSem.erreur = "";
      climatSemRedessiner(`jour-${premier}`);
    });
    liste.append(el("div", { role: "listitem" }, bouton));
  }
  return climatPanneau(climatTitre("La semaine"), liste,
    el("div", { class: "grid grid-cols-[8rem_minmax(0,1fr)] max-sm:grid-cols-1 gap-x-3 px-2" }, el("span", { class: "max-sm:hidden" }), climatGraduations()));
}

/** Le jour choisi : ses tranches ou son lien à un modèle. */
function climatSemPanneauJour(vue, edite) {
  const doc = vue.document;
  const zone = climatSem.zone;
  const presets = doc.block_presets ?? [];
  const caps = climatCapacites(vue.capabilities?.[zone]);
  const b = climatSem.brouillon;
  const groupe = climatSemGroupe(b.disposition, climatSem.jour);
  const jour = climatSemJour(b.semaine[climatSem.jour]);
  const modifie = groupe.some((j) => climatSemCle(b.semaine[j]) !== climatSemCle(climatSem.origine.semaine[j]));
  const contenu = [climatTitre(climatSemNomGroupe(groupe), modifie ? climatPastille("Non enregistré", "attente") : "")];

  // Un groupe dont les jours diffèrent : choisir le jour qui sert de base.
  const cles = groupe.map((j) => climatSemCle(b.semaine[j]));
  if (groupe.length > 1 && !cles.every((c) => c === cles[0])) {
    contenu.push(el("div", { class: "grid gap-2 p-3 rounded-panneau bg-glow-soft text-glow-ink" },
      el("p", { class: "m-0 text-corps", text: "Ces jours n'ont pas les mêmes horaires. Lequel sert de base pour tout le groupe ? (Rien n'est enregistré avant « Enregistrer ».)" }),
      el("div", { class: "flex flex-wrap gap-2" }, ...groupe.map((j) => climatBouton(CLIMAT_JOUR[j], () => {
        const source = climatSemClone(b.semaine[j]);
        for (const k of groupe) b.semaine[k] = climatSemClone(source);
        climatSemRedessiner();
      }, "secondaire", edite ? {} : { disabled: "" })))));
  }

  // La journée en frise (glisser une limite de tranche : en plus des champs).
  const resolue = climatSemResolue(b.semaine, doc);
  const segs = climatSegments(resolue[climatSem.jour], climatVeille(resolue, climatSem.jour));
  contenu.push(el("div", { class: "grid gap-1" }, climatSemFriseEditable(segs, presets, jour, edite && !jour.link), climatGraduations()));

  // Le lien à un modèle.
  const modeles = doc.templates ?? [];
  const lien = jour.link ? jour.link.mode : "aucun";
  if (edite || jour.link) {
    const choixLien = climatChoix([
      { valeur: "aucun", texte: "Ses propres tranches" },
      { valeur: "hours", texte: "Horaires d'un modèle", desactive: !modeles.length || !edite, titre: "Les heures viennent du modèle, les réglages se choisissent ici" },
      { valeur: "full", texte: "Tout d'un modèle", desactive: !modeles.length || !edite, titre: "Heures et réglages viennent du modèle" },
    ], lien, (v) => {
      if (!edite || v === lien) return;
      if (v === "aucun") climatSemChanger((j) => climatSemDelier(j, doc));
      else climatSemChanger((j) => climatSemLier(j, doc, j.link?.template ?? modeles[0].key, v));
    }, "Ce jour suit");
    const lignes = [el("span", { class: "text-petit font-semibold text-muted", text: "Ce jour suit" }), choixLien];
    if (jour.link) {
      const select = el("select", { class: "w-full max-w-sm min-h-11 rounded-champ", "aria-label": "Modèle de journée", "data-focus": "modele" },
        ...modeles.map((t) => el("option", { value: t.key, text: t.name })));
      if (!modeles.some((t) => t.key === jour.link.template)) select.append(el("option", { value: jour.link.template, text: `${jour.link.template} (n'existe plus)` }));
      select.value = jour.link.template;
      if (!edite) select.disabled = true;
      select.addEventListener("change", () => climatSemChanger((j) => climatSemLier(j, doc, select.value, j.link.mode), "modele"));
      lignes.push(el("div", { class: "flex flex-wrap items-center gap-2" }, select,
        edite ? climatBouton("Délier (garder une copie)", () => climatSemChanger((j) => climatSemDelier(j, doc)), "secondaire", { "data-focus": "delier" }) : ""));
      lignes.push(el("p", { class: "m-0 text-petit text-muted", text: jour.link.mode === "full"
        ? "Les heures et les réglages viennent du modèle : changer le modèle (onglet Modèles) change ce jour. Délier pour le modifier ici."
        : "Les heures viennent du modèle (le changer change ce jour) ; le réglage de chaque créneau se choisit ici." }));
    }
    contenu.push(el("div", { class: "grid gap-1.5" }, ...lignes));
  }

  // Les tranches.
  const problemes = climatSemProblemes(jour, caps, doc);
  if (!jour.link) contenu.push(climatSemListeTranches(jour, caps, presets, problemes, edite));
  else contenu.push(climatSemListeModele(jour, doc, caps, presets, problemes, edite));
  for (const p of problemes.filter((x) => x.i === -1)) contenu.push(el("p", { class: "m-0 text-petit font-semibold text-alert-ink", role: "alert", text: p.texte }));
  if (climatSem.erreur) contenu.push(el("p", { class: "m-0 text-petit font-semibold text-alert-ink", role: "alert", text: climatSem.erreur }));

  // Ajouter, vider, copier.
  if (edite) {
    const gestes = el("div", { class: "flex flex-wrap gap-2" });
    if (!jour.link) {
      gestes.append(climatBouton("Ajouter une tranche", () => {
        const blocs = climatSemAjouter(jour.blocks, caps, presets);
        const nouvelle = blocs.findIndex((x) => !jour.blocks.includes(x));
        climatSem.erreur = "";
        climatSemChanger(() => ({ blocks: blocs }), `heure-${Math.max(0, nouvelle)}`);
      }, "principal", { "data-focus": "ajouter" }));
      if (jour.blocks.length) gestes.append(climatBouton("Vider la journée", () => climatSemChanger(() => ({ blocks: [] }), "ajouter"), "secondaire"));
    }
    gestes.append(climatBouton("Copier vers d'autres jours", () => {
      climatSem.copie = climatSem.copie ? null : new Set();
      climatSemRedessiner("copier");
    }, "secondaire", { "aria-expanded": String(Boolean(climatSem.copie)), "data-focus": "copier" }));
    contenu.push(gestes);
    if (climatSem.copie) contenu.push(climatSemFeuilleCopie(groupe));
  }
  return el("section", { class: "climat-sem-edition grid gap-3 p-4 rounded-panneau bg-card border border-line shadow-carte min-w-0", "aria-label": `Édition : ${climatSemNomGroupe(groupe)}` }, ...contenu);
}

/** La frise du jour choisi ; des poignées pour glisser le début d'une tranche. */
function climatSemFriseEditable(segs, presets, jour, glisser) {
  const boite = el("div", { class: "climat-sem-frise relative" }, climatFrise(segs, presets, null));
  boite.firstChild.classList.add("h-11", "[&>.climat-tranche]:leading-11");
  if (!glisser) return boite;
  jour.blocks.forEach((bloc, i) => {
    const m = climatMinutes(bloc.start);
    if (m === null) return;
    const poignee = el("span", {
      class: "climat-sem-poignee absolute top-0 bottom-0 w-6 -ml-3 grid place-items-center cursor-ew-resize touch-none",
      "aria-hidden": "true",
      title: `Glisser pour changer l'heure (${bloc.start})`,
      "data-tranche": String(i),
    }, el("span", { class: "w-1 h-8 rounded-full bg-text/70 border border-card" }));
    poignee.style.left = `${(m / 1440) * 100}%`;
    poignee.addEventListener("pointerdown", (e) => climatSemGlisser(e, poignee, boite, i));
    boite.append(poignee);
  });
  return boite;
}

/** Glisser une poignée : l'heure suit le doigt, aimantée au quart d'heure. */
function climatSemGlisser(e, poignee, boite, i) {
  e.preventDefault();
  poignee.setPointerCapture?.(e.pointerId);
  const jour = climatSemJour(climatSem.brouillon.semaine[climatSem.jour]);
  const { min, max } = climatSemBornes(jour.blocks, i);
  let m = climatMinutes(jour.blocks[i].start);
  const bulle = el("span", { class: "absolute -top-7 -translate-x-1/2 py-0.5 px-1.5 rounded-trait bg-text text-card text-micro tabular-nums pointer-events-none", text: jour.blocks[i].start });
  bulle.style.left = poignee.style.left;
  boite.append(bulle);
  const suivre = (ev) => {
    const r = boite.getBoundingClientRect();
    m = Math.max(min, Math.min(max, climatAimanter(((ev.clientX - r.left) / r.width) * 1440)));
    poignee.style.left = bulle.style.left = `${(m / 1440) * 100}%`;
    bulle.textContent = climatHm(m);
  };
  const finir = () => {
    poignee.removeEventListener("pointermove", suivre);
    poignee.removeEventListener("pointerup", finir);
    poignee.removeEventListener("pointercancel", finir);
    const r = climatSemDeplacer(jour.blocks, i, m);
    climatSem.erreur = r.erreur;
    climatSemChanger(() => ({ blocks: r.blocs }));
  };
  poignee.addEventListener("pointermove", suivre);
  poignee.addEventListener("pointerup", finir);
  poignee.addEventListener("pointercancel", finir);
}

/** La liste des tranches d'un jour indépendant. */
function climatSemListeTranches(jour, caps, presets, problemes, edite) {
  if (!jour.blocks.length) {
    return el("p", { class: "m-0 py-3 text-corps text-muted", text: "Aucune tranche : ce jour garde le réglage de la veille. Ajoute une tranche pour le changer." });
  }
  const liste = el("ol", { class: "m-0 p-0 list-none grid gap-2", "aria-label": "Tranches du jour" });
  jour.blocks.forEach((bloc, i) => {
    const fin = i + 1 < jour.blocks.length ? jour.blocks[i + 1].start : "24:00";
    const ligne = el("li", { class: "climat-sem-tranche grid gap-2 p-2.5 rounded-champ bg-card-2 border border-line min-w-0", "aria-label": `Tranche de ${bloc.start} à ${fin}` });
    const haut = el("div", { class: "flex flex-wrap items-center gap-x-3 gap-y-2" });
    haut.append(climatSemChampHeure(jour, i, edite));
    const reglage = climatSemChampReglage(bloc, caps, presets, edite, `t${i}`, (config) =>
      climatSemChanger((j) => ({ blocks: j.blocks.map((x, k) => (k === i ? { start: x.start, ...config } : x)) })));
    reglage.classList.add("max-sm:order-3", "max-sm:basis-full");
    haut.append(reglage);
    if (edite) {
      const suppr = el("button", { type: "button", class: "ghost danger ml-auto max-sm:order-2 w-11 h-11 p-0 rounded-full grid place-items-center text-courant", "aria-label": `Supprimer la tranche de ${bloc.start}`, title: "Supprimer", "data-focus": `suppr-${i}`, text: "✕" });
      suppr.addEventListener("click", () => {
        climatSem.erreur = "";
        climatSemChanger((j) => ({ blocks: j.blocks.filter((_, k) => k !== i) }), jour.blocks.length > 1 ? `heure-${Math.max(0, i - 1)}` : "ajouter");
      });
      haut.append(suppr);
    }
    ligne.append(haut);
    for (const p of problemes.filter((x) => x.i === i)) ligne.append(el("p", { class: "m-0 text-petit font-semibold text-alert-ink", role: "alert", text: p.texte }));
    liste.append(ligne);
  });
  return liste;
}

/** Les créneaux d'un jour lié à un modèle (réglables en mode « horaires »). */
function climatSemListeModele(jour, doc, caps, presets, problemes, edite) {
  const tranches = climatSemTranches(jour, doc);
  if (!tranches.length) return el("p", { class: "m-0 py-3 text-corps text-muted", text: "Ce modèle n'a aucune tranche : le jour garde le réglage de la veille." });
  const liste = el("ol", { class: "m-0 p-0 list-none grid gap-2", "aria-label": "Créneaux du modèle" });
  tranches.forEach((t, i) => {
    const ligne = el("li", { class: "grid gap-2 p-2.5 rounded-champ bg-card-2 border border-line min-w-0" });
    const haut = el("div", { class: "flex flex-wrap items-center gap-x-3 gap-y-2" },
      el("span", { class: "min-w-16 text-courant font-semibold tabular-nums text-text", text: t.start }));
    if (jour.link.mode === "hours" && t.slot) {
      haut.append(climatSemChampReglage(t.config, caps, presets, edite, `c${i}`, (config) => climatSemChanger((j) => ({ link: { ...j.link, bindings: { ...j.link.bindings, [t.slot]: config } } }))));
    } else {
      haut.append(el("span", { class: `inline-flex px-2.5 py-1 rounded-trait text-corps font-semibold ${CLIMAT_TEINTE[climatTeinte(t.config, presets)]}`, text: climatTexteConsigne(t.config, presets) }));
    }
    ligne.append(haut);
    for (const p of problemes.filter((x) => x.i === i)) ligne.append(el("p", { class: "m-0 text-petit font-semibold text-alert-ink", role: "alert", text: p.texte }));
    liste.append(ligne);
  });
  return liste;
}

/** L'heure d'une tranche : − / + d'un quart d'heure, ou saisie (aimantée). */
function climatSemChampHeure(jour, i, edite) {
  const bloc = jour.blocks[i];
  const champ = el("input", { type: "text", inputmode: "numeric", autocomplete: "off", maxlength: "5", class: "w-20 min-h-11 rounded-champ text-center tabular-nums", "aria-label": `Début de la tranche ${i + 1} (heure, au quart d'heure)`, "data-focus": `heure-${i}`, value: bloc.start });
  if (!edite) { champ.disabled = true; return champ; }
  const aller = (minutes, focus) => {
    const r = climatSemDeplacer(jour.blocks, i, minutes);
    climatSem.erreur = r.erreur;
    if (r.erreur) { climatSemRedessiner(focus); return; }
    const k = r.blocs.findIndex((x) => x.start === climatHm(climatAimanter(minutes)));
    climatSemChanger(() => ({ blocks: r.blocs }), focus.replace(/-\d+$/, `-${k}`));
  };
  champ.addEventListener("change", () => {
    const m = climatSemLireHeure(champ.value);
    if (m === null) { champErreur(champ, "Une heure comme 6:15 ou 18:30."); return; }
    aller(m, `heure-${i}`);
  });
  const m = climatMinutes(bloc.start) ?? 0;
  const pas = (sens, nom) => {
    const b = el("button", { type: "button", class: "ghost w-11 h-11 p-0 rounded-full text-courant leading-none tabular-nums", "aria-label": nom, "data-focus": `${sens < 0 ? "tot" : "tard"}-${i}`, text: sens < 0 ? "−¼" : "+¼" });
    b.addEventListener("click", () => aller(Math.max(0, Math.min(1425, m + sens * 15)), `${sens < 0 ? "tot" : "tard"}-${i}`));
    return b;
  };
  return el("div", { class: "flex items-center gap-1" }, pas(-1, "Un quart d'heure plus tôt"), champ, pas(1, "Un quart d'heure plus tard"));
}

/** Le réglage d'une tranche : son genre, puis sa valeur. `changer(config)`. */
function climatSemChampReglage(config, caps, presets, edite, cle, changer) {
  const genre = climatSemGenre(config);
  const boite = el("div", { class: "flex flex-wrap items-center gap-2 min-w-0" });
  const genres = climatSemGenres(caps, presets, genre);
  const choix = el("select", { class: "min-h-11 rounded-champ", "aria-label": "Genre de réglage", "data-focus": `${cle}-genre` },
    ...genres.map((g) => el("option", { value: g.valeur, text: g.texte })));
  choix.value = genre;
  if (!edite) choix.disabled = true;
  choix.addEventListener("change", () => changer(climatSemConfig(choix.value, caps, presets, config)));
  boite.append(choix);
  const liste = (valeurs, actuelle, nom, mot, faire, focus) => {
    const s = el("select", { class: "min-h-11 rounded-champ", "aria-label": nom, "data-focus": focus },
      ...valeurs.map((v) => el("option", { value: v, text: mot(v) })));
    if (actuelle && !valeurs.includes(actuelle)) s.append(el("option", { value: actuelle, text: mot(actuelle) }));
    s.value = actuelle ?? "";
    if (!edite) s.disabled = true;
    s.addEventListener("change", () => faire(s.value));
    return s;
  };
  const degres = (valeur, nom, faire, focus) => {
    const c = climatChampDegres(caps, valeur);
    c.champ.setAttribute("aria-label", nom);
    c.champ.dataset.focus = focus;
    const [moins, plus] = c.noeud.querySelectorAll("button");
    moins.dataset.focus = `${focus}-moins`;
    plus.dataset.focus = `${focus}-plus`;
    if (!edite) { c.champ.disabled = moins.disabled = plus.disabled = true; return c.noeud; }
    const lire = () => {
      const t = Number(String(c.champ.value).trim().replace(",", "."));
      if (String(c.champ.value).trim() === "" || !Number.isFinite(t)) { champErreur(c.champ, "Indique une température."); return; }
      faire(t);
    };
    c.champ.addEventListener("change", lire);
    moins.addEventListener("click", lire);
    plus.addEventListener("click", lire);
    return c.noeud;
  };
  switch (genre) {
    case "degres":
      boite.append(degres(config.temperature, "Température de la tranche", (t) => changer({ ...config, temperature: t }), `${cle}-t`));
      break;
    case "plage":
      boite.append(el("span", { class: "text-petit text-muted", text: "de" }),
        degres(config.target_temp_low, "Température basse", (t) => changer({ ...config, target_temp_low: t }), `${cle}-bas`),
        el("span", { class: "text-petit text-muted", text: "à" }),
        degres(config.target_temp_high, "Température haute", (t) => changer({ ...config, target_temp_high: t }), `${cle}-haut`));
      break;
    case "prereglage":
      boite.append(liste(caps.prereglages, config.preset_mode, "Préréglage de l'appareil", climatNomPrereglage, (v) => changer({ action: "set_climate_options", preset_mode: v }), `${cle}-p`));
      break;
    case "reference":
      boite.append(liste((presets ?? []).map((p) => p.key), config.preset_key, "Réglage enregistré", (k) => (presets ?? []).find((p) => p.key === k)?.name ?? k, (v) => changer({ preset_key: v }), `${cle}-r`));
      break;
    case "mode":
      boite.append(liste(caps.modes, config.hvac_mode, "Mode de l'appareil", climatNomModeCvc, (v) => changer({ action: "set_hvac_mode", hvac_mode: v }), `${cle}-m`));
      break;
    case "arret":
      boite.append(el("span", { class: "text-corps text-text-2", text: "Le chauffage s'arrête." }));
      break;
    default:
      boite.append(el("span", { class: "text-corps text-text-2", text: climatTexteConsigne(config, presets) }));
  }
  return boite;
}

/** La feuille « Copier vers d'autres jours ». */
function climatSemFeuilleCopie(groupe) {
  const cibles = climatSem.copie;
  const source = climatSem.jour;
  const raccourcis = [["Lun–Ven", CLIMAT_JOURS.slice(0, 5)], ["Week-end", CLIMAT_JOURS.slice(5)], ["Tous", CLIMAT_JOURS]];
  const cases = CLIMAT_JOURS.map((j) => {
    const c = el("input", { type: "checkbox", "data-focus": `copie-${j}` });
    c.checked = cibles.has(j) || groupe.includes(j);
    if (groupe.includes(j)) c.disabled = true;
    c.addEventListener("change", () => { if (c.checked) cibles.add(j); else cibles.delete(j); climatSemRedessiner(); });
    return el("label", { class: "check inline-flex items-center gap-2 min-h-11 px-3 rounded-champ border border-line bg-card text-corps text-text has-disabled:opacity-60" }, c, CLIMAT_JOUR_COURT[j]);
  });
  const vers = [...cibles].filter((j) => !groupe.includes(j));
  return el("div", { class: "climat-feuille grid gap-3 p-3.5 rounded-panneau bg-card-2 border border-line", role: "group", "aria-label": "Copier vers d'autres jours" },
    el("p", { class: "m-0 text-corps text-text-2", text: `Les tranches ${groupe.length > 1 ? "de ces jours" : `du ${CLIMAT_JOUR[source].toLowerCase()}`} remplacent celles des jours cochés (dans le brouillon).` }),
    el("div", { class: "flex flex-wrap gap-2" }, ...raccourcis.map(([t, jours]) => climatBouton(t, () => {
      for (const j of jours) if (!groupe.includes(j)) cibles.add(j);
      climatSemRedessiner();
    }, "secondaire")), climatBouton("Aucun", () => { cibles.clear(); climatSemRedessiner(); }, "secondaire")),
    el("div", { class: "flex flex-wrap gap-2", role: "group", "aria-label": "Jours" }, ...cases),
    el("div", { class: "flex flex-wrap justify-end gap-2" },
      climatBouton("Annuler", () => { climatSem.copie = null; climatSemRedessiner("copier"); }),
      climatBouton(vers.length ? `Copier vers ${vers.length} jour${vers.length > 1 ? "s" : ""}` : "Copier", () => {
        const b = climatSem.brouillon;
        b.semaine = climatSemCopier(b.semaine, source, vers);
        climatSem.copie = null;
        climatSem.apercu = null;
        climatDire(`${climatSemNomGroupe(groupe)} copié vers ${vers.map((j) => CLIMAT_JOUR[j].toLowerCase()).join(", ")} (pas encore enregistré).`);
        climatSemRedessiner("copier");
      }, "principal", vers.length ? { "data-focus": "copier-ok" } : { disabled: "" })));
}

/** L'aperçu : ce que ferait le hub avec cette semaine. */
function climatSemPanneauApercu(vue) {
  const a = climatSem.apercu;
  const contenu = [climatTitre("Aperçu", climatBouton("Fermer l'aperçu", () => { climatSem.apercu = null; climatSemRedessiner("apercu"); }))];
  if (a.enCours) contenu.push(el("p", { class: "m-0 text-corps text-muted", text: "Le hub calcule…" }));
  else if (!a.ok) contenu.push(el("p", { class: "m-0 text-corps font-semibold text-alert-ink", role: "alert", text: `Le hub refuserait cette semaine : ${a.erreur}` }));
  else {
    const zone = climatSem.zone;
    const presets = a.vue.document?.block_presets ?? vue.document.block_presets ?? [];
    const z = a.vue.zones?.[zone] ?? {};
    const fuseau = vue.time_zone;
    const maintenant = new Date();
    contenu.push(el("p", { class: "m-0 text-corps text-text", text: "Le hub accepte cette semaine." }));
    const avant = vue.state?.zones?.[zone];
    contenu.push(el("p", { class: "m-0 text-corps text-text" }, "Maintenant : ", el("strong", { text: z.intent ? climatTexteConsigne(z.intent, presets) : "—" }),
      avant?.intent && climatTexteConsigne(avant.intent, presets) !== climatTexteConsigne(z.intent, presets) ? el("span", { class: "text-muted", text: ` (au lieu de ${climatTexteConsigne(avant.intent, presets)})` }) : "",
      z.source ? el("span", { class: "text-muted", text: ` · ${climatLookup(CLIMAT_SOURCE, z.source) ?? z.source}` }) : ""));
    if (z.next) {
      contenu.push(el("p", { class: "m-0 text-corps text-text" }, "Ensuite : ", el("strong", { text: climatTexteConsigne(z.next.intent, presets) }), ` ${climatQuand(z.next.target_when ?? z.next.when, maintenant, fuseau)}`));
    }
    const semaine = a.vue.weeks?.[zone];
    const jour = climatJourDe(maintenant, fuseau);
    if (semaine && !semaine.pause && vue.weeks?.[zone] && !vue.weeks[zone].pause) {
      const avantSegs = climatSegments(vue.weeks[zone][jour] ?? [], climatVeille(vue.weeks[zone], jour));
      const apresSegs = climatSegments(semaine[jour] ?? [], climatVeille(semaine, jour));
      const m = climatMinutesDe(maintenant, fuseau);
      contenu.push(el("div", { class: "grid gap-1" },
        el("span", { class: "text-petit font-semibold text-muted", text: "Aujourd'hui, avant" }), climatFrise(avantSegs, presets, m),
        el("span", { class: "text-petit font-semibold text-muted", text: "Aujourd'hui, après" }), climatFrise(apresSegs, presets, m), climatGraduations()));
    }
    if (vue.state?.zones?.[zone]?.observe_only) contenu.push(el("p", { class: "m-0 text-petit text-muted", text: "Pièce en observation : rien ne sera envoyé à l'appareil." }));
  }
  return el("section", { class: "climat-sem-apercu grid gap-3 p-4 rounded-panneau bg-card-2/60 border border-line min-w-0", "aria-live": "polite" }, ...contenu);
}

/** Calcule l'aperçu du brouillon (le document entier, sans rien enregistrer). */
async function climatSemCalculerApercu() {
  const vue = climat.vue;
  if (!vue) return;
  climatSem.apercu = { enCours: true };
  climatSemRedessiner("apercu");
  const doc = climatSemDocumentAvec(vue.document, climatSem.zone, climatSem.profil, climatSem.brouillon);
  const r = await climatApercu("replace_document", null, { document: doc });
  if (!climatSem.apercu) return;
  climatSem.apercu = { enCours: false, ok: r.ok, erreur: r.erreur, vue: r.vue };
  climatSemRedessiner("apercu");
}

/** Le pied : l'état du brouillon, Aperçu, Abandonner, Enregistrer. */
function climatSemPied(vue) {
  const modifie = climatSemModifie();
  const caps = climatCapacites(vue.capabilities?.[climatSem.zone]);
  const problemes = CLIMAT_JOURS.flatMap((j) => climatSemProblemes(climatSem.brouillon.semaine[j], caps, vue.document).map((p) => ({ ...p, j })));
  const jours = climatSemJoursModifies(climatSem.brouillon, climatSem.origine);
  const etat = problemes.length
    ? climatPastille(`À corriger : ${[...new Set(problemes.map((p) => CLIMAT_JOUR[p.j].toLowerCase()))].join(", ")}`, "alerte")
    : modifie ? climatPastille(jours.length ? `Non enregistré · ${jours.length} jour${jours.length > 1 ? "s" : ""}` : "Non enregistré", "attente") : climatPastille("Enregistré", "ok");
  const enregistrer = climatBouton(climatSem.enCours ? "Enregistrement…" : "Enregistrer", () => climatSemEnregistrer(), "principal", { "data-focus": "enregistrer" });
  if (!modifie || problemes.length || climatSem.enCours) enregistrer.disabled = true;
  const apercu = climatBouton("Aperçu", () => climatSemCalculerApercu(), "secondaire", { "data-focus": "apercu" });
  if (!modifie || problemes.length || climatSem.enCours) apercu.disabled = true;
  const abandonner = modifie ? climatBouton("Abandonner", async () => {
    if (!(await abandonnerChangements())) return;
    climatSemAbandonner();
    climatSemRedessiner();
  }, "secondaire") : "";
  return el("div", { class: "climat-sem-pied sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-2 py-3 px-3 rounded-panneau bg-card border border-line shadow-flottant" },
    el("div", { class: "flex flex-wrap items-center gap-2", role: "status" }, etat),
    el("div", { class: "flex flex-wrap gap-2 ml-auto" }, abandonner, apercu, enregistrer));
}

/** Enregistre les jours modifiés, l'un après l'autre, avec la révision
 *  attendue. Un 409 (planning changé ailleurs) : si cette semaine-ci n'a pas
 *  bougé, on réessaie une fois sur la nouvelle révision ; sinon on prévient. */
async function climatSemEnregistrer() {
  if (climatSem.enCours || !climatSemModifie()) return;
  climatSem.enCours = true;
  climatSem.apercu = null;
  climatSemRedessiner("enregistrer");
  const zone = climatSem.zone;
  let revision = climatSem.base;
  let reessai = true;
  const ordres = climatSemOrdres(climatSem.brouillon, climatSem.origine, climatSem.profil);
  for (let k = 0; k < ordres.length; k++) {
    const o = ordres[k];
    const r = await climatAction(o.service, zone, o.data, revision);
    if (r.ok) {
      revision = r.revision;
      climatSem.base = r.revision;
      for (const j of o.jours) climatSem.origine.semaine[j] = climatSemClone(climatSem.brouillon.semaine[j]);
      if (o.service === "set_zone_options") climatSem.origine.disposition = climatSem.brouillon.disposition;
      continue;
    }
    if (r.statut === 409 && reessai) {
      reessai = false;
      const vue = await climatCharger();
      const doc = vue ? climatSemPlan(vue.document, zone, climatSem.profil) : null;
      const intacte = doc && CLIMAT_JOURS.every((j) => climatSemCle(doc.semaine[j]) === climatSemCle(climatSem.origine.semaine[j]));
      if (intacte) { revision = vue.revision; climatSem.base = vue.revision; k--; continue; }
    }
    climatSem.enCours = false;
    climatDire(r.statut === 409
      ? "Le planning a été modifié ailleurs pendant ce temps : rien d'autre n'a été enregistré. Regarde la version du hub, puis choisis."
      : `Pas enregistré : ${r.erreur}`, "alerte");
    await climatCharger();
    climatSemRedessiner();
    return;
  }
  climatSem.enCours = false;
  climatDire(`Semaine de ${climatNomZone(climat.vue, zone)} enregistrée.`);
  await climatCharger();
  climatSemRedessiner();
}

climatOnglet({
  id: "semaine",
  nom: "Semaine",
  rang: 20,
  rendre: climatRendreSemaine,
  garderSaisie: true,
  modifie: climatSemModifie,
  abandonner: climatSemAbandonner,
  fermer: climatSemAbandonner,
});
