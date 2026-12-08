// Tableau de bord — les onglets de réglage du planning du chauffage.
//
// Ajoutés à la fenêtre de climat.js par `climatOnglet` :
//   - Modes (30) : les modes de la maison, les profils, les exceptions par pièce ;
//   - Modèles (40) : les modèles de journée et les préréglages de bloc ;
//   - Pièces (50) : les zones suivies, observation ou pilotage réel, réglages ;
//   - Diagnostic (60) : l'état détaillé de chaque zone, et la vue
//     `extensions.diagnostics` (problèmes, historique filtrable) ;
//   - Retour prévu (70 : `extensions.planned_return`) et Confort (80 :
//     `extensions.preheat`, `room`, `comfort`), montrés quand le moteur en publie une.
//
// Chaque formulaire garde son brouillon dans `climatRgl` (pas dans le DOM) :
// la vue relue redessine l'onglet sans rien perdre. Les onglets ont
// `garderSaisie` : pas de redessin tant qu'un champ a le focus.
//
// Rien ne s'exécute au chargement qui touche au DOM (tests/climat-reglages.test.mjs).
"use strict";

// ---------------------------------------------------------------- Calculs (sans écran)

/** Une clé tirée d'un nom : « Été à la mer » → « ete_a_la_mer », unique
 *  parmi `prises` (« _2 », « _3 »…). 1 à 64 caractères a-z, 0-9, _. */
function climatCle(nom, prises = [], repli = "x") {
  const base = String(nom ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 56) || repli;
  const deja = new Set(prises);
  if (!deja.has(base)) return base;
  for (let n = 2; ; n++) if (!deja.has(`${base}_${n}`)) return `${base}_${n}`;
}

/** Un profil dit-il quelque chose de cette zone (autre que « normal ») ? */
function climatProfilCouvre(profil, zone) {
  const z = profil?.zones?.[zone];
  return Boolean(z && z.behavior && z.behavior !== "normal");
}

/** Deux profils de la liste couvrent-ils la même zone ? { zone, profils: [a, b] } ou null. */
function climatRecouvrement(doc, ids) {
  const vus = new Map();
  for (const id of ids ?? []) {
    const p = (doc?.profiles ?? []).find((x) => x.key === id);
    if (!p) continue;
    for (const zone of Object.keys(p.zones ?? {})) {
      if (!climatProfilCouvre(p, zone)) continue;
      if (vus.has(zone)) return { zone, profils: [vus.get(zone), id] };
      vus.set(zone, id);
    }
  }
  return null;
}

/** Les profils qui couvrent une zone. */
const climatProfilsCouvrant = (doc, zone) => (doc?.profiles ?? []).filter((p) => climatProfilCouvre(p, zone));

/** Toutes les semaines du document : [{ zone, profil (clé ou null), semaine }]. */
function climatSemainesDe(doc) {
  const out = [];
  for (const [zone, z] of Object.entries(doc?.zones ?? {})) out.push({ zone, profil: null, semaine: z?.schedule ?? {} });
  for (const p of doc?.profiles ?? []) {
    for (const [zone, z] of Object.entries(p.zones ?? {})) {
      if (z?.behavior === "schedule") out.push({ zone, profil: p.key, semaine: z.schedule ?? {} });
    }
  }
  return out;
}

/** Les jours liés à un modèle : [{ zone, profil, jour }]. */
function climatUsagesModele(doc, cle) {
  const out = [];
  for (const { zone, profil, semaine } of climatSemainesDe(doc)) {
    for (const jour of CLIMAT_JOURS) if (semaine?.[jour]?.link?.template === cle) out.push({ zone, profil, jour });
  }
  return out;
}

/** Les endroits où sert un préréglage de bloc : [{ zone, profil, jour, modele }]. */
function climatUsagesPrereglage(doc, cle) {
  const out = [];
  for (const { zone, profil, semaine } of climatSemainesDe(doc)) {
    for (const jour of CLIMAT_JOURS) {
      const d = semaine?.[jour] ?? {};
      for (const b of d.blocks ?? []) if (b?.preset_key === cle) out.push({ zone, profil, jour, modele: null });
      for (const c of Object.values(d.link?.bindings ?? {})) if (c?.preset_key === cle) out.push({ zone, profil, jour, modele: null });
    }
  }
  for (const t of doc?.templates ?? []) {
    for (const b of t.blocks ?? []) if (b?.preset_key === cle) out.push({ zone: null, profil: null, jour: null, modele: t.key });
  }
  return out;
}

/** Les usages en mots : « Chambre le lundi, Salon (profil Vacances) le mardi, modèle Réduit la nuit ». */
function climatUsagesMots(usages, vue, max = 6) {
  const doc = vue?.document ?? {};
  const mots = usages.slice(0, max).map((u) => {
    if (u.modele) return `modèle « ${(doc.templates ?? []).find((t) => t.key === u.modele)?.name ?? u.modele} »`;
    const p = u.profil ? (doc.profiles ?? []).find((x) => x.key === u.profil) : null;
    return `${climatNomZone(vue, u.zone)}${u.profil ? ` (profil ${p?.name ?? u.profil})` : ""} le ${CLIMAT_JOUR[u.jour]?.toLowerCase() ?? u.jour}`;
  });
  if (usages.length > max) mots.push(`et ${usages.length - max} autre${usages.length - max > 1 ? "s" : ""}`);
  return mots.join(", ");
}

/** « 20,5 » ou « 20.5 » → 20.5 ; NaN si ce n'est pas un nombre. */
function climatLireNombre(texte) {
  const t = String(texte ?? "").trim().replace(",", ".");
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
}

const CLIMAT_MODES_CVC = ["heat", "cool", "heat_cool", "auto", "dry", "fan_only"];

/** Ce que porte un préréglage de bloc, pour son formulaire :
 *  { type: "temperature"|"preset"|"mode"|"arret"|"autre", valeur }. */
function climatFormePrereglage(config) {
  const c = config ?? {};
  const action = c.action ?? "set_temperature";
  if (action === "turn_off") return { type: "arret", valeur: "" };
  if (action === "set_hvac_mode") return { type: "mode", valeur: c.hvac_mode ?? "" };
  if (action === "set_climate_options" && c.preset_mode && !c.fan_mode && !c.swing_mode && !climatFini(c.humidity)) return { type: "preset", valeur: c.preset_mode };
  if (action === "set_temperature" && climatFini(c.temperature) && !c.hvac_mode && !c.preset_mode) return { type: "temperature", valeur: climatNombre.format(c.temperature) };
  return { type: "autre", valeur: "" };
}

/** Le `config` d'un préréglage de bloc depuis son formulaire : { config, erreur }.
 *  `bornes` : { min, max } des réglages généraux. */
function climatConfigPrereglage(type, valeur, bornes = { min: 5, max: 35 }) {
  if (type === "arret") return { config: { action: "turn_off" }, erreur: "" };
  if (type === "temperature") {
    const t = climatLireNombre(valeur);
    if (!climatFini(t)) return { config: null, erreur: "Indique une température, par exemple 19,5." };
    if (t < bornes.min || t > bornes.max) return { config: null, erreur: `Entre ${climatDegres(bornes.min)} et ${climatDegres(bornes.max)}.` };
    return { config: { action: "set_temperature", temperature: t }, erreur: "" };
  }
  if (type === "preset") {
    const p = String(valeur ?? "").trim();
    return p ? { config: { action: "set_climate_options", preset_mode: p }, erreur: "" } : { config: null, erreur: "Choisis un préréglage de l'appareil." };
  }
  if (type === "mode") {
    return CLIMAT_MODES_CVC.includes(valeur) ? { config: { action: "set_hvac_mode", hvac_mode: valeur }, erreur: "" } : { config: null, erreur: "Choisis un mode." };
  }
  return { config: null, erreur: "Choisis ce que fait ce préréglage." };
}

/** Le genre d'une tranche de modèle, pour son formulaire : degres, arret, autre. */
function climatGenreTranche(bloc) {
  if (!bloc || typeof bloc.preset_key === "string") return "autre";
  const action = bloc.action ?? "set_temperature";
  if (action === "turn_off") return "arret";
  if (action === "set_temperature" && climatFini(bloc.temperature)) return "degres";
  return "autre";
}

/** Un bloc à plat → la tranche du formulaire d'un modèle. */
function climatTrancheDe(bloc) {
  const genre = climatGenreTranche(bloc);
  return { start: bloc.start ?? "", slot_id: bloc.slot_id ?? null, genre, temperature: genre === "degres" ? climatNombre.format(bloc.temperature) : "", origine: bloc };
}

/** Les tranches du formulaire → les blocs de `save_template` : { blocs, erreur, index }.
 *  `index` : la tranche fautive (ou -1). */
function climatBlocsModele(tranches, bornes = { min: 5, max: 35 }) {
  const blocs = [];
  const heures = new Set();
  for (let i = 0; i < tranches.length; i++) {
    const t = tranches[i];
    const m = climatMinutes(t.start);
    if (m === null) return { blocs: null, erreur: "Heure illisible (HH:MM).", index: i };
    if (heures.has(m)) return { blocs: null, erreur: `Deux tranches commencent à ${climatHeureMots(m)}.`, index: i };
    heures.add(m);
    const { start: _s, slot_id: _id, ...orig } = t.origine ?? {};
    let config;
    if (t.genre === "arret") config = { action: "turn_off" };
    else if (t.genre === "degres") {
      const n = climatLireNombre(t.temperature);
      if (!climatFini(n)) return { blocs: null, erreur: "Indique une température.", index: i };
      if (n < bornes.min || n > bornes.max) return { blocs: null, erreur: `Entre ${climatDegres(bornes.min)} et ${climatDegres(bornes.max)}.`, index: i };
      config = climatGenreTranche(t.origine) === "degres" ? { ...orig, temperature: n } : { temperature: n };
    } else config = orig;
    const bloc = { start: climatHm(m), ...config };
    if (t.slot_id) bloc.slot_id = t.slot_id;
    blocs.push(bloc);
  }
  blocs.sort((a, b) => climatMinutes(a.start) - climatMinutes(b.start));
  return { blocs, erreur: "", index: -1 };
}

/** Un nom de mode refusé ? "" si non, sinon le problème en mots. `cle` : celle
 *  du mode modifié (son propre nom ne compte pas comme déjà pris). */
function climatProblemeNomMode(doc, nom, cle = null) {
  const n = String(nom ?? "").trim();
  if (!n) return "Donne un nom au mode.";
  if (n.length > 255) return "Ce nom est trop long.";
  const bas = n.toLowerCase();
  if (["default", "manual", "défaut", "defaut", "manuel", "predeterminado", "unknown", "unavailable"].includes(bas)) return `Le nom « ${n} » est réservé.`;
  if (bas === "normal") return "« Normal » est déjà le nom du planning sans mode.";
  if ((doc?.modes ?? []).some((m) => m.key !== cle && m.name.trim().toLowerCase() === bas)) return `Un mode s'appelle déjà « ${n} ».`;
  return "";
}

/** Un mode refusé ? "" si non, sinon pourquoi, en mots (avant d'envoyer). */
function climatProblemeMode(vue, nom, ids, cle = null) {
  const doc = vue?.document ?? {};
  const probleme = climatProblemeNomMode(doc, nom, cle);
  if (probleme) return probleme;
  if (!ids?.length) return "Coche au moins un profil.";
  const r = climatRecouvrement(doc, ids);
  if (r) {
    const nomP = (k) => (doc.profiles ?? []).find((p) => p.key === k)?.name ?? k;
    return `« ${nomP(r.profils[0])} » et « ${nomP(r.profils[1])} » règlent tous deux ${climatNomZone(vue, r.zone)} : un mode ne peut en garder qu'un pour une même pièce.`;
  }
  return "";
}

/** Déplace une zone d'un cran dans l'ordre (`sens` : -1 monte, +1 descend). */
function climatOrdreDeplace(ordre, zone, sens) {
  const liste = ordre.slice();
  const i = liste.indexOf(zone), j = i + sens;
  if (i < 0 || j < 0 || j >= liste.length) return liste;
  [liste[i], liste[j]] = [liste[j], liste[i]];
  return liste;
}

/** Les thermostats pas encore suivis (ni zone, ni membre d'un groupe de pièce). */
function climatThermostatsLibres(doc, ids) {
  const membres = new Set(Object.values(doc?.room_groups ?? {}).flatMap((g) => g?.members ?? []));
  return [...ids].filter((id) => id.startsWith("climate.") && !doc?.zones?.[id] && !membres.has(id)).sort();
}

/** « il y a 5 min », « il y a 2 h », « à l'instant ». */
function climatIlYA(iso, maintenant = new Date()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const min = (maintenant.getTime() - t) / 60000;
  if (min < 1) return "à l'instant";
  if (min < 60) return `il y a ${Math.floor(min)} min`;
  if (min < 48 * 60) return `il y a ${Math.floor(min / 60)} h`;
  return `il y a ${Math.floor(min / 1440)} jours`;
}

// La politique d'une zone quand quelqu'un change l'appareil à la main.
const CLIMAT_POLITIQUE = {
  keep_automatic: "Garder le planning",
  until_next_block: "Manuel jusqu'à la prochaine tranche",
  for_duration: "Manuel pendant un temps",
  until_resumed: "Manuel jusqu'à la reprise",
};
const CLIMAT_CONTROLE = { automatic: "automatique", manual: "manuel", observation: "observation" };
const CLIMAT_POLITIQUE_MANUEL = { until_next_block: "jusqu'à la prochaine tranche", for_duration: "pendant un temps", until_resumed: "jusqu'à la reprise" };
// `ManualSource` du moteur : un geste sur l'appareil, ou le service `enter_manual_adjustment`.
const CLIMAT_ORIGINE_MANUEL = { external_change: "changé sur l'appareil", explicit: "demandé ici" };

// Les teintes proposées pour un profil (et celles d'un profil sans couleur, d'après sa clé).
const CLIMAT_COULEURS = ["#E07A5F", "#F2A541", "#81B29A", "#3D85C6", "#6D597A", "#E56B6F", "#2A9D8F", "#8D99AE"];

/** La couleur d'un profil : la sienne, sinon une des 8 teintes d'après sa clé. */
function climatCouleurProfil(profil) {
  if (/^#[0-9a-f]{6}$/i.test(profil?.color ?? "")) return profil.color;
  let h = 0;
  for (const c of String(profil?.key ?? "")) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return CLIMAT_COULEURS[h % CLIMAT_COULEURS.length];
}

// Les mots de quelques clés des données d'un événement du diagnostic.
const CLIMAT_CLES = {
  enabled: "activé", status: "état", state: "état", zone: "zone", zones: "zones", until: "jusqu'à", at: "à", when: "quand",
  reason: "raison", error: "erreur", errors: "erreurs", events: "événements", history: "historique", temperature: "température",
  humidity: "humidité", co2: "CO₂", target: "cible", minutes: "minutes", started_at: "début", ended_at: "fin", updated_at: "mis à jour",
  message: "message", category: "catégorie", type: "type", level: "niveau", value: "valeur", name: "nom", count: "nombre",
  lead_minutes: "avance (min)", learning: "apprentissage", sensor: "sonde", offset: "écart", comfort: "confort", score: "note",
  presence: "présence", return_at: "retour à", arrival: "arrivée", departure: "départ", mode: "mode", source: "source",
};

/** Une clé JSON en mots : « started_at » → « Début », « lead_time » → « Lead time ». */
function climatCleLisible(cle) {
  const k = String(cle);
  const mot = climatLookup(CLIMAT_CLES, k) ?? k.replaceAll("_", " ");
  return mot.charAt(0).toUpperCase() + mot.slice(1);
}

const climatEstDate = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) && Number.isFinite(Date.parse(v));

/** Une valeur simple en mots : oui/non, nombre à la française, date lisible. */
function climatValeurMots(v, maintenant = new Date(), fuseau = undefined) {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "boolean") return v ? "oui" : "non";
  if (typeof v === "number") return Number.isFinite(v) ? climatNombre.format(v) : "—";
  if (climatEstDate(v)) return climatQuand(v, maintenant, fuseau);
  return String(v);
}

// ---------------------------------------------------------------- État des onglets

const climatRgl = {
  mode: null, // brouillon du mode : { cle, nom, ids: [], sale, erreur }
  profil: null, // brouillon du profil : { cle, nom, couleur, description, zones: { z: {…} }, sale, erreur }
  modele: null, // brouillon du modèle : { cle, nom, tranches: [], sale, erreur, index }
  prereglage: null, // brouillon du préréglage : { cle, nom, type, valeur, sale, erreur }
  ajout: { entite: "", nom: "" }, // ajout d'un thermostat
  renommer: null, // { zone, nom, sale }
  manuel: null, // passer une zone en manuel : { zone, policy, duree, erreur }
  reglages: null, // réglages généraux : { first_weekday, min, max, apply_on_startup, sale, erreur }
  filtreDiag: { texte: "", genre: "", categorie: "" }, // historique du diagnostic détaillé
  retourPrevu: null, // prévoir un retour : { date, heure, absent, sale, erreur }
  retour: null, // réglages du retour prévu : { enabled, sources, absence, destination, delai, hebdo, sale, erreur }
  sonde: {}, // sonde choisie par zone, avant « Corriger d'après la sonde »
  confort: {}, // sondes du confort par zone : { temperature_entity, humidity_entity, co2_entity, sale }
  focus: null, // le champ à rendre focus après le prochain dessin (data-focus)
};

/** Un formulaire de cet onglet a-t-il des changements ? */
const climatRglSale = (...brouillons) => brouillons.some((b) => b?.sale);

/** Redessine la fenêtre en gardant le focus (les éléments à data-focus). */
function climatRedessiner(focus = null) {
  const actif = document.activeElement;
  const cle = focus ?? actif?.dataset?.focus ?? null;
  if (climat.ui?.corps.contains(actif)) actif.blur();
  climatRendre();
  const cible = cle ? climat.ui?.corps.querySelector(`[data-focus="${CSS.escape(cle)}"]`) : null;
  cible?.focus();
}

/** Après le dessin : met le focus sur le champ demandé (ouverture d'un formulaire). */
function climatRglFocus(boite) {
  if (!climatRgl.focus) return;
  const cible = boite.querySelector(`[data-focus="${CSS.escape(climatRgl.focus)}"]`);
  climatRgl.focus = null;
  cible?.focus();
}

/** Un service, avec le bouton en attente ; le message, puis la vue relue.
 *  `brouillon` : l'erreur y est notée (montrée dans le formulaire). */
async function climatRglEnvoyer(service, entite, data, reussite, bouton = null, brouillon = null) {
  const retablir = bouton ? boutonEnCours(bouton) : null;
  const r = await climatAction(service, entite, data);
  retablir?.();
  if (brouillon) brouillon.erreur = r.ok ? "" : r.erreur;
  climatDire(r.ok ? reussite : r.erreur, r.ok ? "ok" : "alerte");
  await climatCharger();
  return r.ok;
}

// ---------------------------------------------------------------- Petits éléments

/** Une ligne de liste : un contenu à gauche, des boutons à droite. */
function climatLigne(gauche, ...droite) {
  return el("div", { class: "climat-ligne flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2.5 border-b border-line last:border-0 min-w-0" },
    el("div", { class: "grid gap-1 min-w-0 flex-1 basis-56" }, ...gauche),
    droite.length ? el("div", { class: "flex flex-wrap gap-2" }, ...droite.filter(Boolean)) : "");
}

/** Un formulaire déplié (fenêtre interne) : un titre et ses champs. */
function climatFeuille(titre, ...enfants) {
  return el("div", { class: "climat-feuille grid gap-3 p-3.5 rounded-panneau bg-card border border-line shadow-carte min-w-0", role: "group", "aria-label": titre },
    el("h4", { class: "m-0 font-titre text-courant font-semibold text-text", text: titre }), ...enfants.filter(Boolean));
}

/** Un champ et son étiquette (au-dessus), avec une aide facultative. */
function climatEtiquette(texte, champ, aide = "") {
  return el("label", { class: "grid gap-1.5 min-w-0" },
    el("span", { class: "text-petit font-semibold text-muted", text: texte }), champ,
    aide ? el("span", { class: "text-petit text-muted", text: aide }) : "");
}

/** Une zone de texte liée à `objet[cle]` (le brouillon est marqué modifié). */
function climatSaisie(objet, cle, attrs = {}, apres = null) {
  const tag = attrs.tag === "textarea" ? "textarea" : "input";
  const { tag: _t, ...reste } = attrs;
  const champ = el(tag, { class: "w-full min-h-11 rounded-champ", ...(tag === "input" && { type: "text" }), ...reste });
  champ.value = String(objet[cle] ?? "");
  champ.addEventListener("input", () => {
    objet[cle] = champ.value;
    objet.sale = true;
    apres?.(champ.value);
  });
  return champ;
}

/** Les boutons-choix de climat.js, chacun avec son data-focus (garde le focus au redessin). */
function climatChoixF(options, valeur, choisir, etiquette, prefixe) {
  const groupe = climatChoix(options, valeur, choisir, etiquette);
  [...groupe.children].forEach((b, i) => { b.dataset.focus = `${prefixe}:${options[i].valeur}`; });
  return groupe;
}

/** Un bouton-bascule (plusieurs pressés possibles), au style des choix. */
function climatBascule(texte, presse, basculer, focus) {
  const b = el("button", {
    type: "button",
    class: "climat-choix min-h-11 px-3.5 rounded-full border border-line bg-card text-courant text-text-2 font-medium aria-pressed:bg-accent aria-pressed:border-accent aria-pressed:text-accent-ink",
    "aria-pressed": String(presse),
    "data-focus": focus,
    text: texte,
  });
  b.addEventListener("click", basculer);
  return b;
}

/** Une liste de termes et de valeurs (diagnostic). */
function climatTermes(lignes) {
  const dl = el("dl", { class: "climat-termes m-0 grid gap-x-3 gap-y-1.5 [grid-template-columns:minmax(7rem,max-content)_minmax(0,1fr)] text-corps" });
  for (const [terme, valeur] of lignes) {
    if (valeur === null || valeur === undefined) continue;
    dl.append(el("dt", { class: "text-muted", text: terme }),
      el("dd", { class: "m-0 text-text min-w-0 [overflow-wrap:anywhere]" }, typeof valeur === "string" ? valeur : valeur));
  }
  return dl;
}

/** La phrase des comptes qui ne peuvent rien changer. */
const climatLectureSeule = () => el("p", { class: "m-0 py-2 px-3 rounded-champ bg-card-2 text-corps text-text-2", text: "Ce compte peut voir ces réglages, pas les changer." });

/** Le texte d'erreur d'un formulaire (annoncé). */
const climatErreurFeuille = (b) => (b?.erreur ? el("p", { class: "m-0 text-petit font-semibold text-alert-ink", role: "alert", text: b.erreur }) : "");

/** Un rond de couleur (celle d'un profil, posée par le CSSOM). */
function climatRond(couleur, taille = "w-3.5 h-3.5") {
  const r = el("span", { class: `inline-block flex-none rounded-full border border-line ${taille === "w-6 h-6" ? "w-6 h-6" : "w-3.5 h-3.5"}`, "aria-hidden": "true" });
  r.style.backgroundColor = couleur;
  return r;
}

/** Ouvre l'éditeur de la semaine d'une zone (planning d'un profil). */
function climatVersSemaine(zone, profil = null) {
  if (typeof climatOuvrirSemaine === "function") climatOuvrirSemaine(zone, profil);
  else climatAllerA("semaine", zone);
}

// ---------------------------------------------------------------- Onglet « Modes »

function climatRendreModes(boite, vue) {
  const edite = climatPeutEditer();
  const contenu = [];
  if (!edite) contenu.push(climatLectureSeule());
  contenu.push(climatPanneauModes(vue, edite), climatPanneauProfils(vue, edite), climatPanneauExceptions(vue));
  boite.replaceChildren(el("div", { class: "climat-reglages-modes grid gap-4" }, ...contenu));
  climatRglFocus(boite);
}

/** Les modes de la maison : Normal, puis chacun ; activer, créer, modifier, supprimer. */
function climatPanneauModes(vue, edite) {
  const doc = vue.document;
  const g = vue.state.global ?? {};
  const nomP = (k) => (doc.profiles ?? []).find((p) => p.key === k)?.name ?? k;
  const liste = el("div", { class: "grid" });
  const normalActif = (g.selection ?? "Défaut") === "Défaut";
  liste.append(climatLigne([
    el("div", { class: "flex flex-wrap items-center gap-2" }, el("strong", { class: "text-text", text: "Normal" }), normalActif ? climatPastille("Actif", "ok") : ""),
    el("span", { class: "text-petit text-muted", text: "Chaque pièce suit son planning normal." }),
  ], normalActif ? null : climatBouton("Activer", (e) => climatRglEnvoyer("set_mode", null, { mode: "Défaut" }, "Mode « Normal » activé.", e.currentTarget), "secondaire", { "aria-label": "Activer le mode Normal" })));
  for (const m of doc.modes ?? []) {
    const actif = g.active_mode === m.key;
    const ouvert = climatRgl.mode?.cle === m.key;
    liste.append(climatLigne([
      el("div", { class: "flex flex-wrap items-center gap-2" }, el("strong", { class: "text-text [overflow-wrap:anywhere]", text: m.name }), actif ? climatPastille("Actif", "ok") : ""),
      el("span", { class: "text-petit text-muted", text: `Active ${m.profile_ids.map((k) => `« ${nomP(k)} »`).join(", ")}` }),
    ],
    actif ? null : climatBouton("Activer", (e) => climatRglEnvoyer("set_mode", null, { mode: m.name }, `Mode « ${m.name} » activé.`, e.currentTarget), "secondaire", { "aria-label": `Activer le mode ${m.name}` }),
    edite ? climatBouton("Modifier", () => climatOuvrirMode(m), "secondaire", { "aria-expanded": String(ouvert), "aria-label": `Modifier le mode ${m.name}` }) : null,
    edite ? climatBouton("Supprimer", (e) => climatSupprimerMode(m, e.currentTarget), "danger", { "aria-label": `Supprimer le mode ${m.name}` }) : null));
    if (ouvert) liste.append(climatFeuilleMode(vue));
  }
  if (g.selection === "Manuel") {
    liste.append(el("p", { class: "m-0 pt-2 text-petit text-text-2", text: "Sur mesure : des pièces suivent un autre profil que le mode (voir « Exceptions par pièce »)." }));
  }
  const panneau = climatPanneau(climatTitre("Modes de la maison",
    edite && !climatRgl.mode ? climatBouton("Nouveau mode", () => climatOuvrirMode(null), "secondaire", { "data-focus": "nouveau-mode" }) : ""),
  el("p", { class: "m-0 text-corps text-text-2", text: "Un mode active un ou plusieurs profils d'un coup (Vacances, Jour de travail…)." }),
  liste);
  if (climatRgl.mode && !climatRgl.mode.cle) panneau.append(climatFeuilleMode(vue));
  return panneau;
}

function climatOuvrirMode(m) {
  climatRgl.mode = m ? { cle: m.key, nom: m.name, ids: m.profile_ids.slice(), sale: false, erreur: "" } : { cle: null, nom: "", ids: [], sale: false, erreur: "" };
  climatRgl.focus = "mode-nom";
  climatRedessiner();
}

/** Le formulaire d'un mode : son nom, les profils qu'il active. */
function climatFeuilleMode(vue) {
  const b = climatRgl.mode;
  const doc = vue.document;
  const profils = doc.profiles ?? [];
  const probleme = el("p", { class: "m-0 text-petit font-semibold text-alert-ink", "aria-live": "polite" });
  const verifier = () => {
    const r = climatRecouvrement(doc, b.ids);
    probleme.textContent = r ? climatProblemeMode(vue, "x", b.ids) : "";
  };
  const nom = climatSaisie(b, "nom", { maxlength: "255", "data-focus": "mode-nom", autocomplete: "off" });
  const choix = el("div", { class: "flex flex-wrap gap-1.5", role: "group", "aria-label": "Profils activés par ce mode" },
    ...profils.map((p) => climatBascule(p.name, b.ids.includes(p.key), () => {
      b.ids = b.ids.includes(p.key) ? b.ids.filter((k) => k !== p.key) : [...b.ids, p.key];
      b.sale = true;
      climatRedessiner();
    }, `mode-profil:${p.key}`)));
  verifier();
  const enregistrer = climatBouton("Enregistrer", async (e) => {
    const souci = climatProblemeMode(vue, b.nom, b.ids, b.cle);
    if (souci) {
      if (!b.nom.trim() || /nom|réservé|s'appelle/.test(souci)) champErreur(nom, souci);
      else { b.erreur = souci; climatRedessiner(); }
      return;
    }
    const cle = b.cle ?? climatCle(b.nom, (doc.modes ?? []).map((m) => m.key), "mode");
    const ok = await climatRglEnvoyer("save_mode", null, { mode: { key: cle, name: b.nom.trim(), profile_ids: b.ids } }, `Mode « ${b.nom.trim()} » enregistré.`, e.currentTarget, b);
    if (ok) climatRgl.mode = null;
    climatRedessiner();
  }, "principal");
  return climatFeuille(b.cle ? `Modifier le mode « ${b.nom || "…"} »` : "Nouveau mode",
    climatEtiquette("Nom", nom),
    el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Profils activés" }),
      profils.length ? choix : el("p", { class: "m-0 text-corps text-text-2", text: "Crée d'abord un profil (plus bas) : c'est lui qui dit ce que devient chaque pièce." }),
      el("span", { class: "text-petit text-muted", text: "Deux profils d'un même mode ne peuvent pas régler la même pièce." })),
    probleme,
    climatErreurFeuille(b),
    el("div", { class: "flex flex-wrap justify-end gap-2" }, climatBouton("Annuler", () => { climatRgl.mode = null; climatRedessiner(); }), enregistrer));
}

async function climatSupprimerMode(m, bouton) {
  const actif = climat.vue?.state?.global?.active_mode === m.key;
  const texte = `Supprimer le mode « ${m.name} » ? Ses profils restent.${actif ? " Il est actif : les pièces gardent ses profils jusqu'au prochain choix de mode." : ""}`;
  if (!(await confirmer(texte, { titre: "Supprimer le mode", ok: "Supprimer", danger: true }))) return;
  await climatRglEnvoyer("delete_mode", null, { mode_id: m.key }, `Mode « ${m.name} » supprimé.`, bouton);
}

// Ce qu'un profil fait d'une zone, pour son formulaire.
const CLIMAT_COMPORTEMENT = { normal: "Suit le planning normal", schedule: "Planning propre", pause: "Pause", arret: "Pause et arrêt" };

/** Le comportement d'un profil pour une zone, en mots courts. */
function climatComportementMots(z) {
  if (!z || z.behavior === "normal" || !z.behavior) return "planning normal";
  if (z.behavior === "schedule") return "planning propre";
  return z.action === "turn_off" ? "pause et arrêt" : "pause";
}

/** Les profils : liste, pastilles, formulaire. */
function climatPanneauProfils(vue, edite) {
  const doc = vue.document;
  const g = vue.state.global ?? {};
  const base = new Set(g.base_profile_ids ?? []);
  const exceptions = new Set(Object.values(g.zone_profile_overrides ?? {}).filter(Boolean));
  const zones = climatZonesDe(vue);
  const liste = el("div", { class: "grid" });
  for (const p of doc.profiles ?? []) {
    const ouvert = climatRgl.profil?.cle === p.key;
    const pastilles = el("div", { class: "flex flex-wrap items-center gap-2" },
      climatRond(climatCouleurProfil(p)), el("strong", { class: "text-text [overflow-wrap:anywhere]", text: p.name }),
      base.has(p.key) ? climatPastille("dans le mode actif", "ok") : "", exceptions.has(p.key) ? climatPastille("exception", "attente") : "");
    const resume = zones.filter((z) => climatProfilCouvre(p, z)).map((z) => `${climatNomZone(vue, z)} : ${climatComportementMots(p.zones[z])}`);
    const plannings = zones.filter((z) => p.zones?.[z]?.behavior === "schedule").map((z) =>
      climatBouton(`Planning : ${climatNomZone(vue, z)}`, () => climatVersSemaine(z, p.key), "secondaire", { "aria-label": `Modifier le planning de ${climatNomZone(vue, z)} dans le profil ${p.name}` }));
    liste.append(climatLigne([
      pastilles,
      p.description ? el("span", { class: "text-petit text-text-2 [overflow-wrap:anywhere]", text: p.description }) : "",
      el("span", { class: "text-petit text-muted", text: resume.length ? resume.join(" · ") : "Ne change aucune pièce." }),
    ], ...(edite ? plannings : []),
    edite ? climatBouton("Modifier", () => climatOuvrirProfil(vue, p), "secondaire", { "aria-expanded": String(ouvert), "aria-label": `Modifier le profil ${p.name}` }) : null,
    edite ? climatBouton("Supprimer", (e) => climatSupprimerProfil(vue, p, e.currentTarget), "danger", { "aria-label": `Supprimer le profil ${p.name}` }) : null));
    if (ouvert) liste.append(climatFeuilleProfil(vue));
  }
  if (!(doc.profiles ?? []).length) liste.append(el("p", { class: "m-0 text-corps text-muted", text: "Aucun profil pour l'instant." }));
  const panneau = climatPanneau(climatTitre("Profils",
    edite && !climatRgl.profil ? climatBouton("Nouveau profil", () => climatOuvrirProfil(vue, null), "secondaire") : ""),
  el("p", { class: "m-0 text-corps text-text-2", text: "Un profil dit, pièce par pièce, ce qui change : un autre planning, une pause, ou rien." }),
  liste);
  if (climatRgl.profil && !climatRgl.profil.cle) panneau.append(climatFeuilleProfil(vue));
  return panneau;
}

function climatOuvrirProfil(vue, p) {
  const zones = {};
  for (const z of climatZonesDe(vue)) {
    const c = p?.zones?.[z];
    if (c?.behavior === "schedule") zones[z] = { choix: "schedule", schedule: c.schedule, day_layout: c.day_layout ?? "individual", enregistre: true };
    else if (c?.behavior === "pause") zones[z] = { choix: c.action === "turn_off" ? "arret" : "pause" };
    else zones[z] = { choix: "normal" };
  }
  climatRgl.profil = p
    ? { cle: p.key, nom: p.name, couleur: p.color ?? "", description: p.description ?? "", icone: p.icon, zones, sale: false, erreur: "" }
    : { cle: null, nom: "", couleur: CLIMAT_COULEURS[(vue.document.profiles ?? []).length % CLIMAT_COULEURS.length], description: "", zones, sale: false, erreur: "" };
  climatRgl.focus = "profil-nom";
  climatRedessiner();
}

/** Le profil du formulaire, prêt pour `save_profile` : { profil, erreur }. */
function climatProfilDuBrouillon(b, doc) {
  const nom = String(b.nom ?? "").trim();
  if (!nom) return { profil: null, erreur: "Donne un nom au profil." };
  if (nom.length > 100) return { profil: null, erreur: "Ce nom est trop long (100 caractères au plus)." };
  if (String(b.description ?? "").length > 500) return { profil: null, erreur: "La description fait plus de 500 caractères." };
  if ((doc?.profiles ?? []).some((p) => p.key !== b.cle && p.name.trim().toLowerCase() === nom.toLowerCase())) return { profil: null, erreur: `Un profil s'appelle déjà « ${nom} ».` };
  const profil = { key: b.cle ?? climatCle(nom, (doc?.profiles ?? []).map((p) => p.key), "profil"), name: nom, zones: {} };
  if (b.icone) profil.icon = b.icone;
  if (/^#[0-9a-f]{6}$/i.test(b.couleur ?? "")) profil.color = b.couleur.toUpperCase();
  if (String(b.description ?? "").trim()) profil.description = b.description.trim();
  for (const [z, c] of Object.entries(b.zones ?? {})) {
    if (c.choix === "schedule") profil.zones[z] = { behavior: "schedule", schedule: c.schedule ?? {}, day_layout: c.day_layout ?? "individual" };
    else if (c.choix === "pause") profil.zones[z] = { behavior: "pause", action: "none" };
    else if (c.choix === "arret") profil.zones[z] = { behavior: "pause", action: "turn_off" };
  }
  return { profil, erreur: "" };
}

/** Le formulaire d'un profil : nom, couleur, description, et chaque pièce. */
function climatFeuilleProfil(vue) {
  const b = climatRgl.profil;
  const doc = vue.document;
  const nom = climatSaisie(b, "nom", { maxlength: "100", "data-focus": "profil-nom", autocomplete: "off" });
  const compteur = el("span", { class: "text-petit text-muted tabular-nums", "aria-live": "polite", text: `${String(b.description).length} / 500` });
  const description = climatSaisie(b, "description", { tag: "textarea", rows: "2", maxlength: "500", "data-focus": "profil-description" },
    (v) => { compteur.textContent = `${v.length} / 500`; });
  const couleurs = el("div", { class: "flex flex-wrap gap-1.5", role: "group", "aria-label": "Couleur du profil" },
    ...CLIMAT_COULEURS.map((c, i) => {
      const bouton = el("button", { type: "button", class: "grid place-items-center w-11 h-11 rounded-full border-2 border-transparent bg-transparent p-0 aria-pressed:border-text", "aria-pressed": String((b.couleur ?? "").toUpperCase() === c), "aria-label": `Teinte ${i + 1}`, "data-focus": `profil-couleur:${c}` },
        climatRond(c, "w-6 h-6"));
      bouton.addEventListener("click", () => { b.couleur = c; b.sale = true; climatRedessiner(); });
      return bouton;
    }));
  const pieces = el("div", { class: "grid gap-3" });
  for (const z of climatZonesDe(vue)) {
    const c = b.zones[z] ?? (b.zones[z] = { choix: "normal" });
    const caps = climatCapacites(vue.capabilities?.[z]);
    const options = ["normal", "schedule", "pause", ...(caps.arret ? ["arret"] : [])].map((v) => ({ valeur: v, texte: CLIMAT_COMPORTEMENT[v] }));
    const ligne = el("div", { class: "grid gap-1.5 py-2 border-t border-line first:border-0" },
      el("span", { class: "text-corps font-semibold text-text", text: climatNomZone(vue, z) }),
      climatChoixF(options, c.choix, (v) => {
        if (v === "schedule" && !c.schedule) {
          // À la création : une copie du planning normal de la pièce, à modifier ensuite.
          c.schedule = JSON.parse(JSON.stringify(doc.zones?.[z]?.schedule ?? {}));
          c.day_layout = doc.zones?.[z]?.day_layout ?? "individual";
        }
        c.choix = v;
        b.sale = true;
        climatRedessiner();
      }, `Comportement de ${climatNomZone(vue, z)}`, `profil-zone:${z}`));
    if (c.choix === "schedule") {
      ligne.append(c.enregistre && b.cle
        ? el("div", { class: "flex flex-wrap items-center gap-2" },
          el("span", { class: "text-petit text-muted", text: "Son propre planning, qui part d'une copie du planning normal." }),
          climatBouton("Modifier ce planning", async () => {
            if (b.sale && !(await abandonnerChangements("Les changements du profil qui ne sont pas enregistrés seront perdus."))) return;
            climatRgl.profil = null;
            climatVersSemaine(z, b.cle);
          }))
        : el("span", { class: "text-petit text-muted", text: "Copie du planning normal de la pièce. Enregistre le profil, puis « Modifier ce planning »." }));
    } else if (c.choix === "arret") {
      ligne.append(el("span", { class: "text-petit text-muted", text: "Le planning arrête l'appareil tant que le profil est actif." }));
    } else if (c.choix === "pause") {
      ligne.append(el("span", { class: "text-petit text-muted", text: "Le planning n'envoie plus rien : l'appareil garde son réglage." }));
    }
    pieces.append(ligne);
  }
  const enregistrer = climatBouton("Enregistrer", async (e) => {
    const { profil, erreur } = climatProfilDuBrouillon(b, doc);
    if (erreur) {
      if (/nom|profil s'appelle/i.test(erreur)) champErreur(nom, erreur); else champErreur(description, erreur);
      return;
    }
    const ok = await climatRglEnvoyer("save_profile", null, { profile: profil }, `Profil « ${profil.name} » enregistré.`, e.currentTarget, b);
    if (ok) climatRgl.profil = null;
    climatRedessiner();
  }, "principal");
  return climatFeuille(b.cle ? `Modifier le profil « ${b.nom || "…"} »` : "Nouveau profil",
    climatEtiquette("Nom", nom),
    el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Couleur" }), couleurs),
    el("label", { class: "grid gap-1.5" }, el("span", { class: "flex justify-between gap-2 text-petit font-semibold text-muted" }, "Description (facultative)", compteur), description),
    el("div", { class: "grid gap-1" }, el("span", { class: "text-petit font-semibold text-muted", text: "Chaque pièce" }), pieces),
    climatErreurFeuille(b),
    el("div", { class: "flex flex-wrap justify-end gap-2" }, climatBouton("Annuler", () => { climatRgl.profil = null; climatRedessiner(); }), enregistrer));
}

async function climatSupprimerProfil(vue, p, bouton) {
  const modes = (vue.document.modes ?? []).filter((m) => m.profile_ids.includes(p.key));
  if (modes.length) {
    climatDire(`Le profil « ${p.name} » sert au mode ${modes.map((m) => `« ${m.name} »`).join(", ")} : retire-le de ce mode (ou supprime le mode) avant de le supprimer.`, "alerte");
    return;
  }
  if (!(await confirmer(`Supprimer le profil « ${p.name} » ? Ses plannings propres seront perdus.`, { titre: "Supprimer le profil", ok: "Supprimer", danger: true }))) return;
  await climatRglEnvoyer("delete_profile", null, { profile_id: p.key }, `Profil « ${p.name} » supprimé.`, bouton);
}

/** Les exceptions par pièce : quel profil chaque pièce suit, et le choix. */
function climatPanneauExceptions(vue) {
  const doc = vue.document;
  const g = vue.state.global ?? {};
  const exceptions = g.zone_profile_overrides ?? {};
  const nomP = (k) => (doc.profiles ?? []).find((p) => p.key === k)?.name ?? k;
  const lignes = climatZonesDe(vue).map((z) => {
    const owner = vue.state.zones?.[z]?.owner ?? { type: "default" };
    let suit = "le planning normal";
    if (owner.type === "base") suit = `le profil « ${nomP(owner.profile_id)} »${owner.mode_id ? " (du mode)" : ""}`;
    if (owner.type === "exception") suit = owner.profile_id ? `le profil « ${nomP(owner.profile_id)} » (exception)` : "le planning normal (exception)";
    const valeur = !Object.hasOwn(exceptions, z) ? "__mode" : exceptions[z] === null ? "__normal" : exceptions[z];
    const options = [{ valeur: "__mode", texte: "Comme le mode" }, { valeur: "__normal", texte: "Planning normal" },
      ...climatProfilsCouvrant(doc, z).map((p) => ({ valeur: p.key, texte: p.name }))];
    const nom = climatNomZone(vue, z);
    return el("div", { class: "grid gap-1.5 py-2.5 border-b border-line last:border-0" },
      el("div", { class: "flex flex-wrap items-baseline gap-x-2" }, el("strong", { class: "text-text", text: nom }), el("span", { class: "text-petit text-muted", text: `suit en ce moment ${suit}` })),
      climatChoixF(options, valeur, (v) => {
        if (v === valeur) return;
        if (v === "__mode") climatRglEnvoyer("clear_profile_overrides", z, {}, `${nom} suit de nouveau le mode.`);
        else climatRglEnvoyer("set_zone_profile", z, { profile_id: v === "__normal" ? null : v }, `${nom} suit maintenant ${v === "__normal" ? "son planning normal" : `le profil « ${nomP(v)} »`}.`);
      }, `Profil suivi par ${nom}`, `exception:${z}`));
  });
  const aDes = Object.keys(exceptions).length > 0;
  return climatPanneau(
    climatTitre("Exceptions par pièce", aDes ? climatBouton("Tout remettre comme le mode", (e) => climatRglEnvoyer("clear_profile_overrides", null, {}, "Toutes les pièces suivent de nouveau le mode.", e.currentTarget)) : ""),
    el("p", { class: "m-0 text-corps text-text-2", text: "Une pièce peut suivre un autre profil que le mode, le temps qu'il faut. Seuls les profils qui règlent cette pièce sont proposés." }),
    lignes.length ? el("div", { class: "grid" }, ...lignes) : el("p", { class: "m-0 text-corps text-muted", text: "Aucune pièce suivie." }));
}

// ---------------------------------------------------------------- Onglet « Modèles »

function climatRendreModeles(boite, vue) {
  const edite = climatPeutEditer();
  const contenu = [];
  if (!edite) contenu.push(climatLectureSeule());
  contenu.push(climatPanneauModeles(vue, edite), climatPanneauPrereglages(vue, edite));
  boite.replaceChildren(el("div", { class: "climat-reglages-modeles grid gap-4" }, ...contenu));
  climatRglFocus(boite);
}

/** Les bornes de température des réglages généraux. */
const climatBornes = (vue) => ({ min: vue.document.settings?.min_temperature ?? 5, max: vue.document.settings?.max_temperature ?? 35 });

function climatPanneauModeles(vue, edite) {
  const doc = vue.document;
  const presets = doc.block_presets ?? [];
  const liste = el("div", { class: "grid" });
  for (const t of doc.templates ?? []) {
    const usages = climatUsagesModele(doc, t.key);
    const ouvert = climatRgl.modele?.cle === t.key;
    const segs = climatSegments(t.blocks ?? []);
    liste.append(climatLigne([
      el("strong", { class: "text-text [overflow-wrap:anywhere]", text: t.name }),
      segs.length ? el("div", { class: "grid gap-1" }, climatFrise(segs, presets, null, `${t.name} : ${climatFriseMots(segs, presets)}`), climatGraduations())
        : el("span", { class: "text-petit text-muted", text: "Aucune tranche : la journée garde la tranche de la veille." }),
      el("span", { class: "text-petit text-muted", text: usages.length ? `Lié à ${usages.length} jour${usages.length > 1 ? "s" : ""} : ${climatUsagesMots(usages, vue)}` : "Aucun jour n'y est lié." }),
    ],
    edite ? climatBouton("Modifier", () => climatOuvrirModele(t), "secondaire", { "aria-expanded": String(ouvert), "aria-label": `Modifier le modèle ${t.name}` }) : null,
    edite ? climatBouton("Supprimer", (e) => climatSupprimerModele(vue, t, e.currentTarget), "danger", { "aria-label": `Supprimer le modèle ${t.name}` }) : null));
    if (ouvert) liste.append(climatFeuilleModele(vue));
  }
  if (!(doc.templates ?? []).length) liste.append(el("p", { class: "m-0 text-corps text-muted", text: "Aucun modèle." }));
  const panneau = climatPanneau(climatTitre("Modèles de journée",
    edite && !climatRgl.modele ? climatBouton("Nouveau modèle", () => climatOuvrirModele(null), "secondaire", { "data-focus": "nouveau-modele" }) : ""),
  el("p", { class: "m-0 text-corps text-text-2", text: "Une journée type, réutilisée par plusieurs jours ou pièces (dans l'onglet Semaine, « lier à un modèle »)." }),
  liste);
  if (climatRgl.modele && !climatRgl.modele.cle) panneau.append(climatFeuilleModele(vue));
  return panneau;
}

/** Un nom de modèle refusé ? "" si non. `cle` : celle du modèle modifié. */
function climatProblemeNomModele(doc, nom, cle = null) {
  const n = String(nom ?? "").trim();
  if (!n) return "Donne un nom au modèle.";
  if (n.length > 100) return "Ce nom est trop long (100 caractères au plus).";
  if ((doc?.templates ?? []).some((t) => t.key !== cle && String(t.name).trim().toLowerCase() === n.toLowerCase())) return `Un modèle s'appelle déjà « ${n} ».`;
  return "";
}

function climatOuvrirModele(t) {
  climatRgl.modele = t
    ? { cle: t.key, nom: t.name, tranches: (t.blocks ?? []).map(climatTrancheDe), sale: false, erreur: "", index: -1 }
    // Un modèle neuf : une journée simple à adapter (confort le jour, réduit la nuit).
    : { cle: null, nom: "", tranches: [{ start: "07:00", slot_id: null, genre: "degres", temperature: "20", origine: null }, { start: "22:00", slot_id: null, genre: "degres", temperature: "17", origine: null }], sale: false, erreur: "", index: -1 };
  climatRgl.focus = "modele-nom";
  climatRedessiner();
}

/** Le formulaire d'un modèle : son nom et ses tranches. */
function climatFeuilleModele(vue) {
  const b = climatRgl.modele;
  const bornes = climatBornes(vue);
  const presets = vue.document.block_presets ?? [];
  const nom = climatSaisie(b, "nom", { maxlength: "100", "data-focus": "modele-nom", autocomplete: "off" });
  const tranches = el("div", { class: "grid gap-2" });
  b.tranches.forEach((t, i) => {
    const heure = climatSaisie(t, "start", { type: "time", step: "60", class: "w-32 min-h-11 rounded-champ tabular-nums", "aria-label": `Heure de la tranche ${i + 1}`, "data-focus": `modele-heure:${i}` }, () => { b.sale = true; });
    const ligne = el("div", { class: "flex flex-wrap items-center gap-2 py-1.5 border-b border-line last:border-0" }, heure);
    if (t.genre === "autre") {
      ligne.append(el("span", { class: "text-corps text-text-2", text: `${climatTexteConsigne(t.origine?.preset_key ? { preset_key: t.origine.preset_key } : t.origine, presets)} (se change dans l'onglet Semaine)` }));
    } else {
      ligne.append(climatChoixF([{ valeur: "degres", texte: "Degrés" }, { valeur: "arret", texte: "Arrêt" }], t.genre, (v) => {
        t.genre = v;
        if (v === "degres" && !t.temperature) t.temperature = "19";
        b.sale = true;
        climatRedessiner();
      }, `Tranche ${i + 1}`, `modele-genre:${i}`));
      if (t.genre === "degres") {
        ligne.append(el("span", { class: "flex items-center gap-1" },
          climatSaisie(t, "temperature", { inputmode: "decimal", class: "w-20 min-h-11 rounded-champ text-center tabular-nums", "aria-label": `Température de la tranche ${i + 1}, en degrés`, "data-focus": `modele-temp:${i}` }, () => { b.sale = true; }),
          el("span", { class: "text-courant text-text-2", text: "°C" })));
      }
    }
    ligne.append(el("span", { class: "flex-1" }), climatBouton("Retirer", () => {
      b.tranches.splice(i, 1);
      b.sale = true;
      climatRedessiner("modele-ajouter");
    }, "secondaire", { "aria-label": `Retirer la tranche ${i + 1}` }));
    if (b.index === i && b.erreur) ligne.append(el("p", { class: "basis-full m-0 text-petit font-semibold text-alert-ink", role: "alert", text: b.erreur }));
    tranches.append(ligne);
  });
  if (!b.tranches.length) tranches.append(el("p", { class: "m-0 text-corps text-muted", text: "Aucune tranche : la journée garderait la tranche de la veille." }));
  const ajouter = climatBouton("Ajouter une tranche", () => {
    const start = climatHeureNouvelle(b.tranches);
    b.tranches.push({ start, slot_id: null, genre: "degres", temperature: "19", origine: null });
    b.sale = true;
    climatRedessiner(`modele-heure:${b.tranches.length - 1}`);
  }, "secondaire", { "data-focus": "modele-ajouter" });
  const apercu = climatBlocsModele(b.tranches, bornes);
  const segs = apercu.blocs ? climatSegments(apercu.blocs) : [];
  const enregistrer = climatBouton("Enregistrer", async (e) => {
    const n = b.nom.trim();
    const souci = climatProblemeNomModele(vue.document, n, b.cle);
    if (souci) { champErreur(nom, souci); return; }
    const r = climatBlocsModele(b.tranches, bornes);
    if (r.erreur) { b.erreur = r.erreur; b.index = r.index; climatRedessiner(); return; }
    b.index = -1;
    const cle = b.cle ?? climatCle(n, (vue.document.templates ?? []).map((t) => t.key), "modele");
    const ok = await climatRglEnvoyer("save_template", null, { key: cle, name: n, blocks: r.blocs }, `Modèle « ${n} » enregistré.`, e.currentTarget, b);
    if (ok) climatRgl.modele = null;
    climatRedessiner();
  }, "principal");
  const usages = b.cle ? climatUsagesModele(vue.document, b.cle) : [];
  return climatFeuille(b.cle ? `Modifier le modèle « ${b.nom || "…"} »` : "Nouveau modèle",
    climatEtiquette("Nom", nom),
    el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Tranches (chacune dure jusqu'à la suivante)" }), tranches, el("div", {}, ajouter)),
    segs.length ? el("div", { class: "grid gap-1" }, climatFrise(segs, presets, null), climatGraduations()) : "",
    usages.length ? el("p", { class: "m-0 text-petit text-text-2", text: `Les ${usages.length} jour${usages.length > 1 ? "s" : ""} lié${usages.length > 1 ? "s" : ""} à ce modèle suivront ces changements.` }) : "",
    b.index < 0 ? climatErreurFeuille(b) : "",
    el("div", { class: "flex flex-wrap justify-end gap-2" }, climatBouton("Annuler", () => { climatRgl.modele = null; climatRedessiner(); }), enregistrer));
}

async function climatSupprimerModele(vue, t, bouton) {
  const usages = climatUsagesModele(vue.document, t.key);
  if (usages.length) {
    climatDire(`Le modèle « ${t.name} » est lié à : ${climatUsagesMots(usages, vue, 12)}. Délie ces jours (onglet Semaine) avant de le supprimer.`, "alerte");
    return;
  }
  if (!(await confirmer(`Supprimer le modèle « ${t.name} » ?`, { titre: "Supprimer le modèle", ok: "Supprimer", danger: true }))) return;
  await climatRglEnvoyer("delete_template", null, { key: t.key }, `Modèle « ${t.name} » supprimé.`, bouton);
}

const CLIMAT_TYPES_PREREGLAGE = [
  { valeur: "temperature", texte: "Température" },
  { valeur: "preset", texte: "Préréglage" },
  { valeur: "mode", texte: "Mode" },
  { valeur: "arret", texte: "Arrêt" },
];

function climatPanneauPrereglages(vue, edite) {
  const doc = vue.document;
  const presets = doc.block_presets ?? [];
  const liste = el("div", { class: "grid" });
  for (const p of presets) {
    const usages = climatUsagesPrereglage(doc, p.key);
    const ouvert = climatRgl.prereglage?.cle === p.key;
    const teinte = climatTeinte(p.config, []);
    liste.append(climatLigne([
      el("div", { class: "flex flex-wrap items-center gap-2" }, el("strong", { class: "text-text [overflow-wrap:anywhere]", text: p.name }),
        el("span", { class: `inline-flex px-2 rounded-trait text-petit font-semibold ${CLIMAT_TEINTE[teinte]}`, text: climatTexteConsigne(p.config, []) })),
      el("span", { class: "text-petit text-muted", text: usages.length ? `Utilisé ${usages.length} fois : ${climatUsagesMots(usages, vue)}` : "Utilisé nulle part." }),
    ],
    edite ? climatBouton("Modifier", () => climatOuvrirPrereglage(p), "secondaire", { "aria-expanded": String(ouvert), "aria-label": `Modifier le préréglage ${p.name}` }) : null,
    edite ? climatBouton("Supprimer", (e) => climatSupprimerPrereglage(vue, p, e.currentTarget), "danger", { "aria-label": `Supprimer le préréglage ${p.name}` }) : null));
    if (ouvert) liste.append(climatFeuillePrereglage(vue));
  }
  if (!presets.length) liste.append(el("p", { class: "m-0 text-corps text-muted", text: "Aucun préréglage de bloc." }));
  const panneau = climatPanneau(climatTitre("Préréglages de bloc",
    edite && !climatRgl.prereglage ? climatBouton("Nouveau préréglage", () => climatOuvrirPrereglage(null), "secondaire") : ""),
  el("p", { class: "m-0 text-corps text-text-2", text: "Un réglage nommé (« Confort », « Nuit »…), choisi pour une tranche : le changer ici change toutes les tranches qui l'utilisent." }),
  liste);
  if (climatRgl.prereglage && !climatRgl.prereglage.cle) panneau.append(climatFeuillePrereglage(vue));
  return panneau;
}

function climatOuvrirPrereglage(p) {
  const forme = p ? climatFormePrereglage(p.config) : { type: "temperature", valeur: "19" };
  climatRgl.prereglage = { cle: p?.key ?? null, nom: p?.name ?? "", type: forme.type, valeur: forme.valeur, sale: false, erreur: "" };
  climatRgl.focus = "prereglage-nom";
  climatRedessiner();
}

/** Le formulaire d'un préréglage de bloc : nom, type, valeur. */
function climatFeuillePrereglage(vue) {
  const b = climatRgl.prereglage;
  const doc = vue.document;
  const bornes = climatBornes(vue);
  const nom = climatSaisie(b, "nom", { maxlength: "100", "data-focus": "prereglage-nom", autocomplete: "off" });
  const types = climatChoixF(CLIMAT_TYPES_PREREGLAGE, b.type, (v) => {
    if (v === b.type) return;
    b.type = v;
    b.valeur = v === "temperature" ? "19" : "";
    b.sale = true;
    climatRedessiner();
  }, "Ce que fait ce préréglage", "prereglage-type");
  let valeur = "";
  let champValeur = null;
  if (b.type === "temperature") {
    champValeur = climatSaisie(b, "valeur", { inputmode: "decimal", class: "w-28 min-h-11 rounded-champ text-center tabular-nums", "data-focus": "prereglage-valeur", "aria-label": "Température en degrés" });
    valeur = el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Température (virgule ou point)" }),
      el("span", { class: "flex items-center gap-2" }, champValeur, el("span", { class: "text-courant text-text-2", text: "°C" })));
  } else if (b.type === "preset") {
    const connus = [...new Set(Object.values(vue.capabilities ?? {}).flatMap((c) => climatCapacites(c).prereglages))].sort();
    valeur = connus.length
      ? el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Préréglage de l'appareil" }),
        climatChoixF(connus.map((p) => ({ valeur: p, texte: climatNomPrereglage(p) })), b.valeur, (v) => { b.valeur = v; b.sale = true; climatRedessiner(); }, "Préréglage de l'appareil", "prereglage-preset"),
        el("span", { class: "text-petit text-muted", text: "Une pièce dont l'appareil ne connaît pas ce préréglage refusera la tranche." }))
      : climatEtiquette("Nom du préréglage de l'appareil", champValeur = climatSaisie(b, "valeur", { "data-focus": "prereglage-valeur" }));
  } else if (b.type === "mode") {
    valeur = el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Mode de l'appareil" }),
      climatChoixF(CLIMAT_MODES_CVC.map((m) => ({ valeur: m, texte: climatNomModeCvc(m) })), b.valeur, (v) => { b.valeur = v; b.sale = true; climatRedessiner(); }, "Mode de l'appareil", "prereglage-mode"));
  } else if (b.type === "arret") {
    valeur = el("p", { class: "m-0 text-corps text-text-2", text: "La tranche arrête l'appareil." });
  } else {
    valeur = el("p", { class: "m-0 text-corps text-text-2", text: "Ce préréglage porte plusieurs réglages : choisis un type pour le remplacer." });
  }
  const enregistrer = climatBouton("Enregistrer", async (e) => {
    const n = b.nom.trim();
    if (!n) { champErreur(nom, "Donne un nom au préréglage."); return; }
    if ((doc.block_presets ?? []).some((p) => p.key !== b.cle && p.name.trim().toLowerCase() === n.toLowerCase())) { champErreur(nom, `Un préréglage s'appelle déjà « ${n} ».`); return; }
    const { config, erreur } = climatConfigPrereglage(b.type, b.valeur, bornes);
    if (erreur) {
      if (champValeur) champErreur(champValeur, erreur); else { b.erreur = erreur; climatRedessiner(); }
      return;
    }
    const cle = b.cle ?? climatCle(n, (doc.block_presets ?? []).map((p) => p.key), "prereglage");
    const ok = await climatRglEnvoyer("update_block_preset", null, { preset_key: cle, operation: "replace", name: n, config }, `Préréglage « ${n} » enregistré.`, e.currentTarget, b);
    if (ok) climatRgl.prereglage = null;
    climatRedessiner();
  }, "principal");
  return climatFeuille(b.cle ? `Modifier le préréglage « ${b.nom || "…"} »` : "Nouveau préréglage",
    climatEtiquette("Nom", nom),
    el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Type" }), types),
    valeur,
    climatErreurFeuille(b),
    el("div", { class: "flex flex-wrap justify-end gap-2" }, climatBouton("Annuler", () => { climatRgl.prereglage = null; climatRedessiner(); }), enregistrer));
}

async function climatSupprimerPrereglage(vue, p, bouton) {
  const usages = climatUsagesPrereglage(vue.document, p.key);
  if (usages.length) {
    climatDire(`Le préréglage « ${p.name} » est utilisé ${usages.length} fois (${climatUsagesMots(usages, vue, 8)}) : change ces tranches avant de le supprimer.`, "alerte");
    return;
  }
  if (!(await confirmer(`Supprimer le préréglage « ${p.name} » ?`, { titre: "Supprimer le préréglage", ok: "Supprimer", danger: true }))) return;
  await climatRglEnvoyer("delete_block_preset", null, { preset_key: p.key }, `Préréglage « ${p.name} » supprimé.`, bouton);
}

// ---------------------------------------------------------------- Onglet « Pièces »

function climatRendrePieces(boite, vue) {
  const edite = climatPeutEditer();
  const contenu = [];
  if (!edite) contenu.push(climatLectureSeule());
  contenu.push(climatPanneauZones(vue, edite));
  if (edite) contenu.push(climatPanneauAjout(vue));
  contenu.push(climatPanneauGeneral(vue, edite));
  boite.replaceChildren(el("div", { class: "climat-reglages-pieces grid gap-4" }, ...contenu));
  climatRglFocus(boite);
}

/** Le nom de l'appareil d'une zone (celui du hub). */
function climatNomAppareil(zone) {
  const etat = typeof entities !== "undefined" ? entities.get(zone) : null;
  return etat && typeof nameOf === "function" ? nameOf(etat) : zone;
}

function climatPanneauZones(vue, edite) {
  const zones = climatZonesDe(vue);
  const presets = vue.document.block_presets ?? [];
  const cartes = zones.map((z, i) => {
    const doc = vue.document.zones?.[z] ?? {};
    const st = vue.state.zones?.[z] ?? {};
    const nom = climatNomZone(vue, z);
    const observe = doc.observe_only !== false;
    const active = doc.enabled !== false;
    const carte = el("article", { class: "climat-piece grid gap-2.5 p-3.5 rounded-panneau bg-card border border-line min-w-0", "data-zone": z, "aria-label": nom });
    carte.append(el("div", { class: "flex flex-wrap items-start justify-between gap-2" },
      el("div", { class: "grid gap-0.5 min-w-0" },
        el("strong", { class: "font-titre text-moyen text-text [overflow-wrap:anywhere]", text: nom }),
        el("span", { class: "text-petit text-muted [overflow-wrap:anywhere]", text: `Appareil : ${climatNomAppareil(z)} (${z})` })),
      el("div", { class: "flex flex-wrap gap-1.5" },
        climatPastilleControle(st.control ?? (observe ? "observation" : "automatic")),
        active ? "" : climatPastille("Désactivée", "attente"))));
    if (observe) {
      const envoi = st.delivery?.would_send;
      carte.append(el("p", { class: "m-0 text-corps text-text-2", text: Array.isArray(envoi) && envoi.length
        ? `En observation : rien n'est envoyé. Maintenant, le planning enverrait ${envoi.map(climatOrdreMots).join(", ")}.`
        : "En observation : rien n'est envoyé (l'appareil est déjà réglé comme le planning le voudrait)." }));
    } else if (st.control === "manual") {
      carte.append(el("p", { class: "m-0 text-corps text-text-2", text: "En manuel : le planning n'envoie rien à cet appareil, on le règle soi-même." }));
    } else {
      carte.append(el("p", { class: "m-0 text-corps text-text-2", text: `Le planning règle cet appareil (en ce moment : ${st.intent ? climatTexteConsigne(st.intent, presets) : "rien"}).` }));
    }
    const prereglages = climatCapacites(vue.capabilities?.[z]).prereglages;
    if (prereglages.length) carte.append(el("p", { class: "m-0 text-petit text-muted", text: `Préréglages de l'appareil : ${prereglages.map(climatNomPrereglage).join(", ")}.` }));
    carte.append(climatControleZone(vue, z, st, edite));
    if (climatRgl.renommer?.zone === z) carte.append(climatFeuilleRenommer(vue, z));
    if (edite) {
      carte.append(el("div", { class: "flex flex-wrap gap-2" },
        climatBouton(active ? "Désactiver" : "Activer", (e) => climatRglEnvoyer("set_zone_options", z, { enabled: !active }, active ? `${nom} désactivée : le planning l'ignore.` : `${nom} activée.`, e.currentTarget), "secondaire",
          { title: active ? "Le planning ignore la pièce, sans perdre son planning" : "Le planning reprend la pièce" }),
        climatRgl.renommer?.zone === z ? null : climatBouton("Renommer", () => { climatRgl.renommer = { zone: z, nom: doc.name ?? "", sale: false }; climatRgl.focus = "renommer-nom"; climatRedessiner(); }, "secondaire", { "aria-label": `Renommer ${nom}` }),
        zones.length > 1 ? climatBouton("Monter", () => climatDeplacerZone(vue, z, -1), "secondaire", { "aria-label": `Monter ${nom}`, "data-focus": `monter:${z}`, ...(i === 0 && { disabled: "" }) }) : null,
        zones.length > 1 ? climatBouton("Descendre", () => climatDeplacerZone(vue, z, 1), "secondaire", { "aria-label": `Descendre ${nom}`, "data-focus": `descendre:${z}`, ...(i === zones.length - 1 && { disabled: "" }) }) : null,
        climatBouton("Retirer", (e) => climatRetirerZone(z, nom, e.currentTarget), "danger", { "aria-label": `Retirer ${nom} du planning` })));
      carte.append(climatPolitique(vue, z, doc));
    } else {
      const pol = doc.external_change_policy ?? {};
      carte.append(el("p", { class: "m-0 text-petit text-muted", text: `Si quelqu'un change l'appareil à la main : ${(climatLookup(CLIMAT_POLITIQUE, pol.action) ?? "garder le planning").toLowerCase()}${pol.action === "for_duration" ? ` (${climatDuree(pol.duration_minutes)})` : ""}.` }));
    }
    return carte;
  });
  return climatPanneau(climatTitre("Pièces suivies"),
    el("p", { class: "m-0 text-corps text-text-2", text: "Une pièce ajoutée commence en observation : le planning calcule et montre ce qu'il ferait, sans rien envoyer. Le pilotage réel se choisit pièce par pièce." }),
    cartes.length ? el("div", { class: "grid gap-3 [grid-template-columns:repeat(auto-fill,_minmax(min(100%,_420px),_1fr))]" }, ...cartes)
      : etatVide(ICONS.flame, "Aucun thermostat n'est suivi : ajoute-en un ci-dessous."));
}

// Le contrôle d'une zone (`state.zones.<z>.control`), en mots et en pastille.
const CLIMAT_CONTROLE_NOM = { observation: "Observation", automatic: "Pilotage réel", manual: "Manuel" };

function climatPastilleControle(controle) {
  if (controle === "automatic") return climatPastille("Pilotage réel", "ok");
  if (controle === "manual") return climatPastille("Manuel", "attente");
  return climatPastille("Observation", "neutre");
}

/** Les pauses d'une zone : { manuel: la pause `climat.manual_adjustment` ou null, autres: [] }. */
function climatPausesZone(st) {
  const pauses = Array.isArray(st?.forcing?.pauses) ? st.forcing.pauses : [];
  return { manuel: pauses.find(climatPauseManuelle) ?? null, autres: pauses.filter((p) => !climatPauseManuelle(p)) };
}

/** Le réglage manuel en mots : « jusqu'à la reprise, changé sur l'appareil (température) ». */
function climatManuelMots(pause, maintenant = new Date(), fuseau = undefined) {
  const m = pause?.manual ?? {};
  const morceaux = [climatLookup(CLIMAT_POLITIQUE_MANUEL, m.policy) ?? "jusqu'à la reprise"];
  if (m.policy === "for_duration" && m.duration_minutes) morceaux[0] = `pendant ${climatDuree(m.duration_minutes)}`;
  if (pause?.until) morceaux.push(climatJusqua(pause.until, maintenant, fuseau));
  const origine = climatLookup(CLIMAT_ORIGINE_MANUEL, m.source);
  if (origine) morceaux.push(origine + (m.changed_fields?.length ? ` (${m.changed_fields.map((c) => climatLookup(CLIMAT_CHAMPS_CHANGES, c) ?? c.replaceAll("_", " ")).join(", ")})` : ""));
  return morceaux.join(", ");
}
const CLIMAT_CHAMPS_CHANGES = { temperature: "température", target_temp_low: "bas de plage", target_temp_high: "haut de plage", hvac_mode: "mode", preset_mode: "préréglage", fan_mode: "ventilation", swing_mode: "oscillation", humidity: "humidité" };

/** Une pause (autre que manuelle) en mots. */
function climatPauseMots(pause, maintenant = new Date(), fuseau = undefined) {
  return `Pause${pause?.pause_id ? ` « ${pause.pause_id} »` : ""} ${pause?.until ? climatJusqua(pause.until, maintenant, fuseau) : "sans fin"}${pause?.action === "turn_off" ? ", appareil arrêté" : ""}`;
}

/** La politique proposée pour un réglage manuel : celle de la zone si elle en est une, sinon « jusqu'à la reprise ». */
function climatPolitiqueManuelleDefaut(zoneDoc) {
  const a = zoneDoc?.external_change_policy?.action;
  return Object.hasOwn(CLIMAT_POLITIQUE_MANUEL, a ?? "") ? a : "until_resumed";
}

/** Les données de `enter_manual_adjustment`. */
const climatDonneesManuel = (policy, duree) => (policy === "for_duration" ? { policy, duration_minutes: duree } : { policy });

/** Contrôle d'une zone : observation, pilotage réel ou manuel ; le réglage manuel et les pauses en cours. */
function climatControleZone(vue, z, st, edite) {
  const nom = climatNomZone(vue, z);
  const doc = vue.document.zones?.[z] ?? {};
  const controle = st.control ?? (doc.observe_only !== false ? "observation" : "automatic");
  const { manuel, autres } = climatPausesZone(st);
  const maintenant = new Date();
  const bloc = el("div", { class: "grid gap-1.5 pt-2 border-t border-line" },
    el("span", { class: "text-petit font-semibold text-muted", text: "Contrôle" }));
  if (edite) {
    const observe = controle === "observation";
    bloc.append(climatChoixF([
      { valeur: "observation", texte: "Observation", titre: "Le planning calcule sans rien envoyer" },
      { valeur: "automatic", texte: "Pilotage réel", titre: "Le planning envoie ses ordres à l'appareil" },
      { valeur: "manual", texte: "Manuel", desactive: observe, titre: observe ? "Passe d'abord en pilotage réel" : "Le planning laisse l'appareil comme on le règle" },
    ], controle, (v) => climatChoisirControle(vue, z, controle, v), `Contrôle de ${nom}`, `controle:${z}`));
  } else {
    bloc.append(el("span", { class: "text-corps text-text", text: CLIMAT_CONTROLE_NOM[controle] ?? controle }));
  }
  if (manuel) {
    bloc.append(el("div", { class: "flex flex-wrap items-center justify-between gap-2 py-2 px-3 rounded-champ bg-heat-soft" },
      el("span", { class: "text-corps text-text min-w-0 [overflow-wrap:anywhere]", text: `Réglé à la main ${climatManuelMots(manuel, maintenant, vue.time_zone)}.` }),
      climatBouton("Reprendre le planning", (e) => climatRglEnvoyer("resume_automatic_control", z, {}, `${nom} reprend son planning.`, e.currentTarget), "secondaire", { "aria-label": `Reprendre le planning de ${nom}` })));
  }
  for (const p of autres) {
    bloc.append(el("div", { class: "flex flex-wrap items-center justify-between gap-2 py-2 px-3 rounded-champ bg-card-2" },
      el("span", { class: "text-corps text-text min-w-0 [overflow-wrap:anywhere]", text: `${climatPauseMots(p, maintenant, vue.time_zone)}.` }),
      climatBouton("Lever la pause", (e) => climatRglEnvoyer("resume_zone", z, p.pause_id ? { pause_id: p.pause_id } : {}, `${nom} : pause levée.`, e.currentTarget), "secondaire", { "aria-label": `Lever la pause de ${nom}` })));
  }
  if (climatRgl.manuel?.zone === z) bloc.append(climatFeuilleManuel(vue, z));
  return bloc;
}

/** Un changement de contrôle : chaque passage a son service. */
async function climatChoisirControle(vue, z, avant, apres) {
  if (avant === apres) return;
  const nom = climatNomZone(vue, z);
  if (apres === "observation") {
    climatRgl.manuel = null;
    await climatRglEnvoyer("set_zone_options", z, { observe_only: true }, `${nom} revient en observation : plus aucun ordre ne part.`);
  } else if (apres === "automatic") {
    climatRgl.manuel = null;
    if (avant === "observation") await climatPilotageReel(vue, z, null);
    else await climatRglEnvoyer("resume_automatic_control", z, {}, `${nom} reprend son planning.`);
  } else if (apres === "manual") {
    climatRgl.manuel = { zone: z, policy: climatPolitiqueManuelleDefaut(vue.document.zones?.[z]), duree: vue.document.zones?.[z]?.external_change_policy?.duration_minutes || 120 };
    climatRgl.focus = `manuel-politique:${z}:${climatRgl.manuel.policy}`;
    climatRedessiner();
  }
}

/** Passer une zone en manuel : jusqu'à quand. */
function climatFeuilleManuel(vue, z) {
  const b = climatRgl.manuel;
  const nom = climatNomZone(vue, z);
  const ok = climatBouton("Passer en manuel", async (e) => {
    const fait = await climatRglEnvoyer("enter_manual_adjustment", z, climatDonneesManuel(b.policy, b.duree),
      `${nom} est en manuel ${b.policy === "for_duration" ? `pendant ${climatDuree(b.duree)}` : CLIMAT_POLITIQUE_MANUEL[b.policy]} : le planning ne lui envoie plus rien.`, e.currentTarget, b);
    if (fait) climatRgl.manuel = null;
    climatRedessiner();
  }, "principal");
  return climatFeuille(`${nom} en manuel`,
    el("p", { class: "m-0 text-corps text-text-2", text: "Le planning n'envoie plus rien à l'appareil : on le règle soi-même." }),
    el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Jusqu'à quand" }),
      climatChoixF(Object.entries(CLIMAT_POLITIQUE_MANUEL).map(([valeur, texte]) => ({ valeur, texte: texte.charAt(0).toUpperCase() + texte.slice(1) })), b.policy,
        (v) => { b.policy = v; climatRedessiner(); }, "Jusqu'à quand", `manuel-politique:${z}`)),
    b.policy === "for_duration"
      ? climatChoixF([30, 60, 120, 240, 480].map((m) => ({ valeur: m, texte: climatDuree(m) })), b.duree, (v) => { b.duree = v; climatRedessiner(); }, "Durée", `manuel-duree:${z}`)
      : "",
    climatErreurFeuille(b),
    el("div", { class: "flex flex-wrap justify-end gap-2" }, climatBouton("Annuler", () => { climatRgl.manuel = null; climatRedessiner(); }), ok));
}

/** « Si quelqu'un change l'appareil à la main » d'une zone (envoyé aussitôt). */
function climatPolitique(vue, z, doc) {
  const pol = doc.external_change_policy ?? { action: "keep_automatic", duration_minutes: 120 };
  const nom = climatNomZone(vue, z);
  const envoyer = (policy, duree) => climatRglEnvoyer("set_external_change_policy", z, policy === "for_duration" ? { policy, duration_minutes: duree } : { policy },
    `${nom} : ${CLIMAT_POLITIQUE[policy].toLowerCase()}${policy === "for_duration" ? ` (${climatDuree(duree)})` : ""}.`);
  const bloc = el("div", { class: "grid gap-1.5 pt-2 border-t border-line" },
    el("span", { class: "text-petit font-semibold text-muted", text: "Si quelqu'un change l'appareil à la main" }),
    climatChoixF(Object.entries(CLIMAT_POLITIQUE).map(([valeur, texte]) => ({ valeur, texte })), pol.action ?? "keep_automatic",
      (v) => { if (v !== pol.action) envoyer(v, pol.duration_minutes || 120); }, `Changement à la main sur ${nom}`, `politique:${z}`));
  if (pol.action === "for_duration") {
    bloc.append(climatChoixF([30, 60, 120, 240, 480].map((m) => ({ valeur: m, texte: climatDuree(m) })), pol.duration_minutes,
      (v) => { if (v !== pol.duration_minutes) envoyer("for_duration", v); }, `Durée du réglage manuel de ${nom}`, `politique-duree:${z}`));
  }
  if ((doc.observe_only ?? true) !== false) bloc.append(el("span", { class: "text-petit text-muted", text: "En observation, les changements à la main ne sont pas suivis." }));
  return bloc;
}

function climatFeuilleRenommer(vue, z) {
  const b = climatRgl.renommer;
  const champ = climatSaisie(b, "nom", { maxlength: "100", placeholder: climatNomAppareil(z), "data-focus": "renommer-nom", autocomplete: "off" });
  const ok = climatBouton("Enregistrer", async (e) => {
    const nom = b.nom.trim();
    const fait = await climatRglEnvoyer("set_zone_options", z, { name: nom }, nom ? `Pièce renommée « ${nom} ».` : "La pièce reprend le nom de l'appareil.", e.currentTarget, b);
    if (fait) climatRgl.renommer = null;
    climatRedessiner();
  }, "principal");
  champ.addEventListener("keydown", (e) => { if (e.key === "Enter") ok.click(); });
  return climatFeuille("Renommer",
    climatEtiquette("Nom dans le planning", champ, "Vide : le nom de l'appareil."),
    climatErreurFeuille(b),
    el("div", { class: "flex flex-wrap justify-end gap-2" }, climatBouton("Annuler", () => { climatRgl.renommer = null; climatRedessiner(); }), ok));
}

/** Passer une zone en pilotage réel : une confirmation qui dit ce que cela change. */
async function climatPilotageReel(vue, z, bouton) {
  const nom = climatNomZone(vue, z);
  const st = vue.state.zones?.[z] ?? {};
  const consigne = st.intent ? climatTexteConsigne(st.intent, vue.document.block_presets ?? []) : "aucune tranche";
  const texte = `Le planning enverra désormais ses ordres à ${nom} : tout de suite la tranche en cours (${consigne}), puis à chaque changement. Les automatisations qui règlent aussi cet appareil continueront de le faire : pense à les désactiver.`;
  if (!(await confirmer(texte, { titre: "Passer en pilotage réel", ok: "Piloter pour de vrai" }))) return;
  await climatRglEnvoyer("set_zone_options", z, { observe_only: false }, `${nom} est en pilotage réel.`, bouton);
}

async function climatRetirerZone(z, nom, bouton) {
  if (!(await confirmer(`Retirer ${nom} du planning ? Son planning et sa place dans les profils seront perdus. L'appareil garde son réglage actuel.`, { titre: "Retirer la pièce", ok: "Retirer", danger: true }))) return;
  await climatRglEnvoyer("remove_zone", z, {}, `${nom} n'est plus suivie par le planning.`, bouton);
}

function climatDeplacerZone(vue, z, sens) {
  const ordre = climatOrdreDeplace(climatZonesDe(vue), z, sens);
  climatRgl.focus = `${sens < 0 ? "monter" : "descendre"}:${z}`;
  climatRglEnvoyer("set_settings", null, { zone_order: ordre }, `${climatNomZone(vue, z)} ${sens < 0 ? "monte" : "descend"} d'un cran.`);
}

/** Ajouter un thermostat (en observation). */
function climatPanneauAjout(vue) {
  const b = climatRgl.ajout;
  const libres = climatThermostatsLibres(vue.document, typeof entities !== "undefined" ? entities.keys() : []);
  if (!libres.length) {
    return climatPanneau(climatTitre("Ajouter un thermostat"), el("p", { class: "m-0 text-corps text-muted", text: "Tous les thermostats du hub sont déjà suivis." }));
  }
  if (!libres.includes(b.entite)) b.entite = libres[0];
  const choix = el("select", { class: "w-full min-h-11 rounded-champ", "data-focus": "ajout-entite" },
    ...libres.map((id) => el("option", { value: id, text: `${climatNomAppareil(id)} (${id})` })));
  choix.value = b.entite;
  choix.addEventListener("change", () => { b.entite = choix.value; });
  const nom = climatSaisie(b, "nom", { maxlength: "100", placeholder: "Facultatif", autocomplete: "off" });
  const ajouter = climatBouton("Ajouter", async (e) => {
    const n = b.nom.trim();
    const appareil = climatNomAppareil(b.entite);
    const ok = await climatRglEnvoyer("add_zone", b.entite, { ...(n && { name: n }), observe_only: true },
      `${n || appareil} ajouté, en observation : rien n'est envoyé tant que tu ne passes pas en pilotage réel.`, e.currentTarget);
    if (ok) { b.nom = ""; b.entite = ""; }
    climatRedessiner();
  }, "principal");
  return climatPanneau(climatTitre("Ajouter un thermostat"),
    el("div", { class: "grid gap-3 [grid-template-columns:repeat(auto-fit,_minmax(min(100%,_240px),_1fr))] items-end" },
      climatEtiquette("Thermostat", choix), climatEtiquette("Nom dans le planning", nom)),
    el("p", { class: "m-0 text-petit text-muted", text: "Il commence en observation, avec une semaine vide à remplir dans l'onglet Semaine." }),
    el("div", { class: "flex justify-end" }, ajouter));
}

/** Réglages généraux : premier jour, bornes de température, renvoi au démarrage. */
function climatPanneauGeneral(vue, edite) {
  const s = vue.document.settings ?? {};
  if (!climatRgl.reglages?.sale) {
    climatRgl.reglages = { first_weekday: s.first_weekday ?? "monday", min: climatNombre.format(s.min_temperature ?? 5), max: climatNombre.format(s.max_temperature ?? 35), apply_on_startup: Boolean(s.apply_on_startup), sale: false, erreur: "" };
  }
  const b = climatRgl.reglages;
  if (!edite) {
    return climatPanneau(climatTitre("Réglages généraux"), climatTermes([
      ["Premier jour", CLIMAT_JOUR[s.first_weekday] ?? s.first_weekday],
      ["Températures", `de ${climatDegres(s.min_temperature ?? 5)} à ${climatDegres(s.max_temperature ?? 35)}`],
      ["Au démarrage", s.apply_on_startup ? "renvoie la tranche en cours" : "attend le prochain changement"],
    ]));
  }
  const jour = el("select", { class: "w-full min-h-11 rounded-champ" }, ...CLIMAT_JOURS.map((j) => el("option", { value: j, text: CLIMAT_JOUR[j] })));
  jour.value = b.first_weekday;
  jour.addEventListener("change", () => { b.first_weekday = jour.value; b.sale = true; });
  const min = climatSaisie(b, "min", { inputmode: "decimal", class: "w-24 min-h-11 rounded-champ text-center tabular-nums" });
  const max = climatSaisie(b, "max", { inputmode: "decimal", class: "w-24 min-h-11 rounded-champ text-center tabular-nums" });
  const demarrage = el("input", { type: "checkbox" });
  demarrage.checked = b.apply_on_startup;
  demarrage.addEventListener("change", () => { b.apply_on_startup = demarrage.checked; b.sale = true; });
  const enregistrer = climatBouton("Enregistrer les réglages", async (e) => {
    const mn = climatLireNombre(b.min), mx = climatLireNombre(b.max);
    if (!climatFini(mn)) { champErreur(min, "Indique un nombre."); return; }
    if (!climatFini(mx)) { champErreur(max, "Indique un nombre."); return; }
    if (mn >= mx) { champErreur(max, "Le maximum doit dépasser le minimum."); return; }
    const ok = await climatRglEnvoyer("set_settings", null, { first_weekday: b.first_weekday, min_temperature: mn, max_temperature: mx, apply_on_startup: b.apply_on_startup }, "Réglages enregistrés.", e.currentTarget, b);
    if (ok) climatRgl.reglages = null;
    climatRedessiner();
  }, "principal");
  return climatPanneau(climatTitre("Réglages généraux"),
    el("div", { class: "grid gap-3 [grid-template-columns:repeat(auto-fit,_minmax(min(100%,_200px),_1fr))] items-end" },
      climatEtiquette("Premier jour de la semaine", jour),
      el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Températures permises" }),
        el("div", { class: "flex flex-wrap items-center gap-2 text-corps text-text-2" }, "de", min, "à", max, "°C"))),
    el("label", { class: "check flex items-center gap-2 text-corps text-text min-h-11" }, demarrage, "Renvoyer la tranche en cours au démarrage du hub"),
    climatErreurFeuille(b),
    el("div", { class: "flex flex-wrap justify-end gap-2" },
      b.sale ? climatBouton("Annuler", () => { climatRgl.reglages = null; climatRedessiner(); }) : null, enregistrer));
}

// ---------------------------------------------------------------- Onglet « Diagnostic »

function climatRendreDiagnostic(boite, vue) {
  const contenu = [climatDiagnosticGlobal(vue)];
  if (vue.extensions?.diagnostics != null) contenu.push(climatPanneauDiagnosticDetaille(vue.extensions.diagnostics, vue));
  contenu.push(...climatZonesDe(vue).map((z) => climatDiagnosticZone(vue, z)));
  boite.replaceChildren(el("div", { class: "climat-reglages-diagnostic grid gap-4" }, ...contenu));
}

function climatDiagnosticGlobal(vue) {
  const g = vue.state.global ?? {};
  const doc = vue.document;
  const maintenant = new Date();
  const nomP = (k) => (doc.profiles ?? []).find((p) => p.key === k)?.name ?? k;
  const exc = Object.entries(g.zone_profile_overrides ?? {});
  return climatPanneau(climatTitre("La maison"), climatTermes([
    ["Planning", g.mode === "paused" ? (g.paused_until ? `en pause ${climatJusqua(g.paused_until, maintenant, vue.time_zone)}` : "arrêté (pause sans fin)") : "en marche"],
    g.paused_started_at ? ["Pause depuis", climatValeurMots(g.paused_started_at, maintenant, vue.time_zone)] : null,
    ["Sélection", g.selection === "Manuel" ? "sur mesure (des exceptions)" : `mode ${climatNomSelection(g.selection)}`],
    ["Mode actif", g.active_mode ? (doc.modes ?? []).find((m) => m.key === g.active_mode)?.name ?? g.active_mode : "aucun"],
    ["Profils de base", (g.base_profile_ids ?? []).length ? g.base_profile_ids.map(nomP).join(", ") : "aucun"],
    ["Exceptions", exc.length ? exc.map(([z, p]) => `${climatNomZone(vue, z)} → ${p ? nomP(p) : "planning normal"}`).join(" ; ") : "aucune"],
    ["Révision", String(vue.revision ?? "—")],
  ].filter(Boolean)));
}

function climatDiagnosticZone(vue, z) {
  const st = vue.state.zones?.[z] ?? {};
  const presets = vue.document.block_presets ?? [];
  const maintenant = new Date();
  const tz = vue.time_zone;
  const caps = climatCapacites(vue.capabilities?.[z]);
  const cap = vue.capabilities?.[z] ?? {};
  const envoi = st.delivery ?? {};
  const [mot, genre] = climatLookup(CLIMAT_ENVOI, envoi.status) ?? [String(envoi.status ?? "—"), "neutre"];
  const quand = (iso) => (iso ? `${climatValeurMots(iso, maintenant, tz)} (${climatIlYA(iso, maintenant)})` : null);
  const f = st.forcing ?? {};
  const forcages = [];
  if (f.boost) forcages.push(`coup de chaud ${climatJusqua(f.boost.until, maintenant, tz)} (${climatTexteConsigne(f.boost.intent, presets)})`);
  for (const p of f.pauses ?? []) {
    if (climatPauseManuelle(p)) {
      const m = p.manual ?? {};
      forcages.push(`manuel ${climatLookup(CLIMAT_POLITIQUE_MANUEL, m.policy) ?? m.policy ?? ""}${m.duration_minutes ? ` (${climatDuree(m.duration_minutes)})` : ""}${p.until ? `, ${climatJusqua(p.until, maintenant, tz)}` : ""}${m.source ? `, ${climatLookup(CLIMAT_ORIGINE_MANUEL, m.source) ?? m.source}` : ""}${m.changed_fields?.length ? ` [${m.changed_fields.join(", ")}]` : ""}`);
    } else {
      forcages.push(`pause${p.pause_id ? ` « ${p.pause_id} »` : ""} ${p.until ? climatJusqua(p.until, maintenant, tz) : "sans fin"}${p.action === "turn_off" ? ", appareil arrêté" : ""}`);
    }
  }
  const pol = vue.document.zones?.[z]?.external_change_policy;
  const lignes = [
    ["Contrôle", climatLookup(CLIMAT_CONTROLE, st.control) ?? String(st.control ?? "—")],
    ["Activée", st.enabled === false ? "non" : "oui"],
    ["Source", climatOrigine(vue, z, maintenant) || "—"],
    ["Intention", st.intent ? climatTexteConsigne(st.intent, presets) : "aucune"],
    st.block ? ["Tranche en cours", `depuis ${CLIMAT_JOUR[st.block.weekday]?.toLowerCase() ?? ""} ${climatHeureMots(climatMinutes(st.block.start) ?? 0)}`] : null,
    st.next ? ["Ensuite", `${climatTexteConsigne(st.next.intent, presets)} ${climatQuand(st.next.target_when ?? st.next.when, maintenant, tz)}`] : null,
    ["Envoi", el("span", { class: "inline-flex flex-wrap items-center gap-2" }, climatPastille(mot, genre), envoi.source ? el("span", { class: "text-petit text-muted", text: `(${envoi.source.replaceAll("_", " ")})` }) : "")],
    envoi.updated_at ? ["Mis à jour", quand(envoi.updated_at)] : null,
    ["Nouveaux essais", String(envoi.retry_count ?? 0)],
    envoi.last_error ? ["Dernière erreur", `${envoi.last_error}${envoi.last_error_at ? ` — ${quand(envoi.last_error_at)}` : ""}`] : null,
    ["Dernier ordre reçu", envoi.last_accepted ? `${typeof envoi.last_accepted === "string" ? envoi.last_accepted : climatTexteConsigne(envoi.last_accepted, presets)}${envoi.last_accepted_at ? ` — ${quand(envoi.last_accepted_at)}` : ""}` : "aucun"],
    st.observe_only ? ["Serait envoyé", Array.isArray(envoi.would_send) && envoi.would_send.length ? envoi.would_send.map(climatOrdreMots).join(", ") : "rien (l'appareil y est déjà)"] : null,
    st.error ? ["Erreur", el("span", { class: "font-semibold text-alert-ink", text: st.error })] : null,
    ["Forçages", forcages.length ? forcages.join(" ; ") : "aucun"],
    ["À la main", pol ? `${(climatLookup(CLIMAT_POLITIQUE, pol.action) ?? pol.action).toLowerCase()}${pol.action === "for_duration" ? ` (${climatDuree(pol.duration_minutes)})` : ""}` : null],
  ];
  const appareil = [
    ["Disponible", caps.disponible ? "oui" : "non"],
    ["Modes", (cap.hvac_modes ?? []).map(climatNomModeCvc).join(", ") || "aucun"],
    ["Préréglages", caps.prereglages.map(climatNomPrereglage).join(", ") || "aucun"],
    ["Consigne", `${caps.degres ? "degrés" : ""}${caps.degres && caps.plage ? " et " : ""}${caps.plage ? "plage" : ""}${!caps.degres && !caps.plage ? "aucune" : ""}, de ${climatDegres(caps.min)} à ${climatDegres(caps.max)}, pas de ${climatNombre.format(caps.pas)}°`],
    (cap.fan_modes ?? []).length ? ["Ventilation", cap.fan_modes.join(", ")] : null,
    (st.members ?? []).length > 1 ? ["Appareils", st.members.join(", ")] : null,
  ];
  return climatPanneau(
    climatTitre(climatNomZone(vue, z), st.observe_only ? climatPastille("Observation", "neutre") : climatPastille("Pilotage réel", "ok")),
    climatTermes(lignes.filter(Boolean)),
    el("h4", { class: "m-0 pt-1 text-petit font-semibold text-muted uppercase tracking-wide", text: "L'appareil" }),
    climatTermes(appareil.filter(Boolean)));
}

// ---------------------------------------------------------------- Vues des extensions : mots

const CLIMAT_DIAG_STATUT = { ok: ["Tout va bien", "ok"], warning: ["Avertissement", "attente"], error: ["Erreur", "alerte"] };
const CLIMAT_DIAG_GRAVITE = { error: ["erreur", "alerte"], warning: ["avertissement", "attente"] };
const CLIMAT_DIAG_CODE = {
  entity_missing: "appareil introuvable", delivery_exhausted: "envois abandonnés", delivery_invalid_intent: "ordre impossible pour l'appareil",
  schedule_invalid: "planning invalide", entity_unavailable: "appareil indisponible", entity_unknown: "état de l'appareil inconnu",
  hvac_modes_not_reported: "modes non annoncés par l'appareil", temperature_range_not_reported: "plage de température non annoncée",
  block_invalid_for_device: "tranche impossible pour l'appareil", delivery_failed: "envoi raté", delivery_retrying: "nouvel essai d'envoi",
  delivery_unconfirmed: "envoi non confirmé", schedule_empty: "planning vide", associated_sensor_unavailable: "sonde indisponible",
};
const CLIMAT_DIAG_GENRE = { detected: "apparu", resolved: "résolu", delivery: "envoi", applied: "ordre appliqué" };
const CLIMAT_DIAG_CATEGORIE = { control: "pilotage", delivery: "envoi", availability: "disponibilité", comfort: "confort" };

const CLIMAT_RETOUR_STATUT = {
  disabled: ["Désactivé", "neutre"], idle: ["Rien de prévu", "neutre"], confirming_absence: ["Confirmation de l'absence", "attente"],
  armed: ["En attente du départ", "attente"], away: ["Absents", "attente"], preparing: ["Préparation du retour", "ok"],
  fulfilled: ["Retour fait", "ok"], cancelled: ["Annulé", "neutre"], skipped: ["Ignoré", "neutre"], error: ["Erreur", "alerte"],
};
/** Les états où un retour est en cours (annulable, heure modifiable). */
const CLIMAT_RETOUR_EN_COURS = ["confirming_absence", "armed", "away", "preparing"];
const CLIMAT_RETOUR_PREPARATION = { adaptive: "anticipée", arrival_only: "à l'heure du retour", none: "aucune" };
const CLIMAT_RETOUR_ETAT_ZONE = { configured: "prête", pending: "en attente", preparing: "chauffe", reached: "atteinte", suspended: "suspendue", unavailable: "indisponible" };
const CLIMAT_PRESENCE = { present: "quelqu'un est là", absent: "personne", unknown: "inconnue" };
const CLIMAT_ORIGINE_RETOUR = { automatic: "automatique (départ détecté)", manual: "prévu à la main" };

const CLIMAT_PRECHAUFFAGE_STATUT = { disabled: ["Désactivé", "neutre"], idle: ["Rien de prévu", "neutre"], planned: ["Prévu", "ok"], active: ["En cours", "attente"] };
const CLIMAT_PRECHAUFFAGE_RAISON = {
  disabled: "désactivé", scheduler_not_auto: "planning en pause", zone_disabled: "pièce désactivée", boost: "coup de chaud en cours",
  paused: "pièce en pause", profile_paused: "pause du profil", no_next_block: "aucune tranche à venir", temperature_unavailable: "température inconnue",
  delta_too_small: "déjà presque à la bonne température", target_not_resolved: "consigne inconnue", off_block: "la tranche suivante arrête l'appareil",
  not_a_temperature_block: "la tranche suivante n'est pas en degrés", climate_off: "appareil arrêté", unsupported_mode: "mode de l'appareil non pris en charge",
  range_reference_not_configured: "borne de plage non choisie", unsupported_range_mode: "plage non prise en charge", limited_by_min_start: "trop proche pour anticiper",
  no_lead_time: "aucune avance nécessaire", predecessor_window: "la tranche d'avant n'est pas finie", master_missing: "pièce maîtresse absente",
  master_no_preconditioning: "la pièce maîtresse n'anticipe pas", master_direction_mismatch: "la pièce maîtresse va dans l'autre sens",
  master_start_after_target: "la pièce maîtresse démarre trop tard", waiting_for_master: "attend la pièce maîtresse",
};
const CLIMAT_SONDE_STATUT = { unavailable: "alerte", not_configured: "neutre", disabled: "neutre", blocked: "attente", idle: "neutre", holding: "ok", assisting: "ok", ready: "neutre" };
const CLIMAT_SONDE_RAISON = {
  preset_only: "l'appareil ne connaît que des préréglages", off_block: "tranche d'arrêt", no_temperature_block: "tranche sans degrés", climate_off: "appareil arrêté",
  unsupported_mode: "mode non pris en charge", scheduler_not_auto: "planning en pause", zone_disabled: "pièce désactivée", manual_adjustment: "réglage manuel en cours",
  paused: "pièce en pause", boost: "coup de chaud en cours", profile_paused: "pause du profil", no_block: "aucune tranche", invalid_schedule: "planning invalide",
  climate_unavailable: "appareil indisponible", no_measurement: "pas de mesure",
};
const CLIMAT_QUALITE_DONNEES = { complete: "complètes", unverified: "non vérifiées", partial: "partielles", stale: "trop anciennes", unavailable: "indisponibles" };
const CLIMAT_POSITION = { below: "trop bas", within: "dans la plage", above: "trop haut" };
const CLIMAT_PLAGE = { within_range: "dans la plage", outside_range: "hors de la plage", mixed: "en partie dans la plage", unavailable: "inconnu" };
const CLIMAT_CONSEIL = {
  co2_elevated: "Le CO₂ monte : aérer.", co2_poor: "Trop de CO₂ : aérer vite.", ventilation_has_tradeoff: "Aérer aiderait d'un côté et gênerait de l'autre.",
  ventilation_may_help_cool: "Aérer rafraîchirait la pièce.", ventilation_may_help_warm: "Aérer réchaufferait la pièce.",
  ventilation_may_help_reduce_humidity: "Aérer assécherait l'air.", ventilation_may_help_increase_humidity: "Aérer rendrait l'air moins sec.",
  humidex_feels_warmer: "L'humidité rend la chaleur plus lourde.",
};
const CLIMAT_MODELE_CONFORT = { simple: "simple", guided: "guidé", temperature_aware: "selon la température" };

/** Un mot d'une table, sinon la clé sans soulignés. */
const climatMot = (table, cle) => climatLookup(table, cle) ?? String(cle ?? "—").replaceAll("_", " ");

/** L'historique du diagnostic filtré (texte, genre, catégorie), du plus récent au plus ancien. */
function climatFiltrerHistoriqueDiag(historique, filtre = {}, nomZone = (z) => z) {
  const t = String(filtre.texte ?? "").trim().toLowerCase();
  return (Array.isArray(historique) ? historique : [])
    .filter((x) => !filtre.genre || x?.kind === filtre.genre)
    .filter((x) => !filtre.categorie || x?.category === filtre.categorie)
    .filter((x) => !t || [x?.code, climatLookup(CLIMAT_DIAG_CODE, x?.code), x?.zone, x?.zone ? nomZone(x.zone) : "", x?.entity_id, JSON.stringify(x?.data ?? {})]
      .some((m) => typeof m === "string" && m.toLowerCase().includes(t)))
    .sort((a, b) => (Date.parse(b?.at) || 0) - (Date.parse(a?.at) || 0));
}

/** Une mesure du confort en mots : « 27 °C, trop haut ». */
function climatMesureMots(m) {
  if (!m || m.availability === "missing" || !climatFini(m.value)) return m?.availability === "stale" ? "trop ancienne" : "—";
  const unite = m.unit ? (m.unit === "%" ? " %" : ` ${m.unit}`) : "";
  const pos = climatLookup(CLIMAT_POSITION, m.position);
  return `${climatNombre.format(m.value)}${unite}${pos ? `, ${pos}` : ""}${m.availability === "stale" ? " (ancienne)" : ""}`;
}

/** « AAAA-MM-JJ » d'une date dans le fuseau (le jour + `decalage` jours). */
function climatDateIso(date = new Date(), fuseau = undefined, decalage = 0) {
  const d = new Date(date.getTime() + decalage * 86400000);
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: fuseau, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

/** Les données de `start_planned_return` depuis le formulaire : { data, erreur }. */
function climatCorpsRetour(b, aujourdhui = null) {
  const date = String(b?.date ?? "").trim();
  const heure = String(b?.heure ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`))) return { data: null, erreur: "Choisis le jour du retour." };
  if (climatMinutes(heure) === null) return { data: null, erreur: "Choisis l'heure du retour (HH:MM)." };
  if (aujourdhui && date < aujourdhui) return { data: null, erreur: "Ce jour est déjà passé." };
  return { data: { return_date: date, return_time: climatHm(climatMinutes(heure)), ...(b.absent && { apply_away_now: true }) }, erreur: "" };
}

/** Les sources de présence possibles parmi les états du hub (Map id → état) :
 *  personnes, traceurs, groupes, interrupteurs virtuels, la zone maison, et
 *  les capteurs binaires de présence (pas une porte ni un « jour ouvré »). */
function climatSourcesPossibles(etats) {
  const out = [];
  for (const [id, s] of etats) {
    const classe = s?.attributes?.device_class;
    if (/^(person|device_tracker|input_boolean|group)\./.test(id) || id === "zone.home"
      || (id.startsWith("binary_sensor.") && ["presence", "occupancy", "motion"].includes(classe))) out.push(id);
  }
  return out.sort();
}

/** Les données de `set_planned_return_settings` depuis le formulaire : { data, erreur }. */
function climatReglagesRetour(b) {
  const delai = climatLireNombre(b?.delai);
  if (!Number.isInteger(delai) || delai < 0 || delai > 1440) return { data: null, erreur: "Le délai d'absence va de 0 à 1440 minutes." };
  const weekly = {};
  for (const j of CLIMAT_JOURS) {
    const h = String(b?.hebdo?.[j] ?? "").trim();
    if (!h) { weekly[j] = null; continue; }
    const m = climatMinutes(h);
    if (m === null) return { data: null, erreur: `Heure illisible le ${CLIMAT_JOUR[j].toLowerCase()} (HH:MM).` };
    weekly[j] = climatHm(m);
  }
  const sources = [...new Set(b?.sources ?? [])];
  if (b?.enabled && !sources.length) return { data: null, erreur: "Choisis au moins une source de présence pour activer le retour prévu." };
  return {
    data: { enabled: Boolean(b?.enabled), occupancy_entity_ids: sources, away_mode_id: b?.absence || "default", destination_mode_id: b?.destination || "default", absence_delay_minutes: delai, weekly },
    erreur: "",
  };
}

/** Les sondes d'un genre (temperature, humidity, co2) parmi les états du hub : [id]. */
function climatSondes(etats, genre) {
  const out = [];
  for (const [id, s] of etats) {
    if (!id.startsWith("sensor.") || id.startsWith("sensor.climat_")) continue;
    const a = s?.attributes ?? {};
    const unite = String(a.unit_of_measurement ?? "");
    const ok = genre === "temperature" ? a.device_class === "temperature" || /°[CF]/.test(unite)
      : genre === "humidity" ? a.device_class === "humidity" || (unite === "%" && /humid/i.test(id))
        : genre === "co2" ? a.device_class === "carbon_dioxide" || unite === "ppm" : false;
    if (ok) out.push(id);
  }
  return out.sort();
}

// ---------------------------------------------------------------- Vues des extensions : petits éléments

/** Un menu déroulant : options [{ valeur, texte }]. */
function climatMenu(options, valeur, changer, attrs = {}) {
  const menu = el("select", { class: "w-full min-h-11 rounded-champ", ...attrs }, ...options.map((o) => el("option", { value: o.valeur, text: o.texte })));
  menu.value = valeur;
  menu.addEventListener("change", () => changer(menu.value));
  return menu;
}

/** Le nom d'une entité du hub, avec son identifiant. */
const climatNomEntite = (id) => (id ? `${climatNomAppareil(id)}${climatNomAppareil(id) === id ? "" : ` (${id})`}` : "aucune");

/** Une sous-partie d'un panneau, par pièce. */
function climatSousPanneau(titre, droite, ...enfants) {
  return el("article", { class: "grid content-start gap-2 p-3.5 rounded-panneau bg-card border border-line min-w-0", "aria-label": titre },
    el("div", { class: "flex flex-wrap items-center justify-between gap-2" }, el("strong", { class: "font-titre text-courant text-text [overflow-wrap:anywhere]", text: titre }), droite ?? ""),
    ...enfants.filter(Boolean));
}

/** Les pièces d'une vue d'extension, dans l'ordre du planning (puis les autres). */
function climatZonesVue(vue, zones) {
  const cles = Object.keys(zones ?? {});
  const ordre = climatZonesDe(vue).filter((z) => cles.includes(z));
  return [...ordre, ...cles.filter((z) => !ordre.includes(z)).sort()];
}

// ---------------------------------------------------------------- Diagnostic détaillé (lot 4)

function climatPanneauDiagnosticDetaille(d, vue) {
  const maintenant = new Date();
  const tz = vue.time_zone;
  const [mot, genre] = climatLookup(CLIMAT_DIAG_STATUT, d?.status) ?? [d?.label ?? "—", "neutre"];
  const issues = Array.isArray(d?.issues) ? d.issues : [];
  const problemes = el("div", { class: "grid" },
    ...issues.map((i) => {
      const [g, ton] = climatLookup(CLIMAT_DIAG_GRAVITE, i.severity) ?? ["", "neutre"];
      return climatLigne([
        el("div", { class: "flex flex-wrap items-center gap-2" }, climatPastille(g || "info", ton),
          el("strong", { class: "text-text", text: climatMot(CLIMAT_DIAG_CODE, i.code) }),
          i.zone ? el("span", { class: "text-petit text-muted", text: climatNomZone(vue, i.zone) }) : ""),
        i.message ? el("span", { class: "text-corps text-text-2 [overflow-wrap:anywhere]", text: i.message }) : "",
        el("span", { class: "text-petit text-muted", text: [i.entity_id, climatLookup(CLIMAT_DIAG_CATEGORIE, i.category), i.since ? `apparu ${climatValeurMots(i.since, maintenant, tz)} (${climatIlYA(i.since, maintenant)})` : ""].filter(Boolean).join(" · ") }),
      ]);
    }));
  if (!issues.length) problemes.append(el("p", { class: "m-0 text-corps text-muted", text: "Aucun problème en ce moment." }));
  const zones = Object.entries(d?.zones ?? {});
  const parZone = zones.length ? el("div", { class: "grid" }, ...climatZonesVue(vue, d.zones).map((z) => {
    const x = d.zones[z] ?? {};
    const [m, ton] = climatLookup(CLIMAT_DIAG_STATUT, x.status) ?? ["—", "neutre"];
    const envoi = x.delivery ? (climatLookup(CLIMAT_ENVOI, x.delivery)?.[0] ?? x.delivery) : "aucun depuis le démarrage";
    return climatLigne([
      el("div", { class: "flex flex-wrap items-center gap-2" }, el("strong", { class: "text-text", text: climatNomZone(vue, z) }), climatPastille(m, ton),
        x.observe_only ? climatPastille("Observation", "neutre") : "", x.enabled === false ? climatPastille("Désactivée", "attente") : ""),
      el("span", { class: "text-petit text-muted [overflow-wrap:anywhere]", text: [
        `envoi : ${envoi}`,
        `confort ${x.comfort_enabled ? "suivi" : "non suivi"}`,
        (x.issue_codes ?? []).length ? `problèmes : ${x.issue_codes.map((c) => climatMot(CLIMAT_DIAG_CODE, c)).join(", ")}` : "",
        (x.devices ?? []).length ? `appareils : ${x.devices.map((a) => `${a.entity_id} (${a.state ?? "?"})`).join(", ")}` : "",
      ].filter(Boolean).join(" · ") }),
    ]);
  })) : "";
  return climatPanneau(
    climatTitre("Diagnostic détaillé", climatPastille(mot, genre)),
    el("p", { class: "m-0 text-corps text-text-2", text: `${d?.error_count ?? 0} erreur${(d?.error_count ?? 0) > 1 ? "s" : ""}, ${d?.warning_count ?? 0} avertissement${(d?.warning_count ?? 0) > 1 ? "s" : ""}.` }),
    el("h4", { class: "m-0 text-courant font-semibold text-text", text: "Problèmes" }), problemes,
    parZone ? el("h4", { class: "m-0 text-courant font-semibold text-text", text: "Par pièce" }) : "", parZone,
    climatHistoriqueDiag(d, vue));
}

/** L'historique du diagnostic : filtres (genre, catégorie, texte) et « Vider ». */
function climatHistoriqueDiag(d, vue) {
  const f = climatRgl.filtreDiag;
  const historique = Array.isArray(d?.history) ? d.history : [];
  const liste = el("ol", { class: "climat-historique m-0 p-0 list-none grid", "aria-label": "Historique du diagnostic" });
  const compte = el("span", { class: "text-petit text-muted", "aria-live": "polite" });
  const dessiner = () => {
    const tous = climatFiltrerHistoriqueDiag(historique, f, (z) => climatNomZone(vue, z));
    compte.textContent = `${tous.length} sur ${historique.length}${d?.history_limit ? ` (${d.history_limit} gardés au plus)` : ""}`;
    liste.replaceChildren(...tous.slice(0, 150).map((x) => {
      const [g, ton] = climatLookup(CLIMAT_DIAG_GRAVITE, x.severity) ?? [null, "neutre"];
      const details = Object.entries(x.data ?? {}).map(([k, v]) => `${climatCleLisible(k)} : ${typeof v === "object" ? JSON.stringify(v) : climatValeurMots(v, new Date(), vue.time_zone)}`);
      return el("li", { class: "grid gap-1 py-2 border-b border-line last:border-0 [grid-template-columns:minmax(8rem,max-content)_minmax(0,1fr)] max-sm:grid-cols-1" },
        el("span", { class: "text-petit text-text-2 tabular-nums", text: climatValeurMots(x.at, new Date(), vue.time_zone) }),
        el("div", { class: "grid gap-0.5 min-w-0" },
          el("div", { class: "flex flex-wrap items-center gap-2" },
            climatPastille(climatMot(CLIMAT_DIAG_GENRE, x.kind), x.kind === "resolved" ? "ok" : ton),
            el("span", { class: "text-corps text-text", text: climatMot(CLIMAT_DIAG_CODE, x.code) }),
            g ? el("span", { class: "text-petit text-muted", text: g }) : ""),
          el("span", { class: "text-petit text-muted [overflow-wrap:anywhere]", text: [x.zone ? climatNomZone(vue, x.zone) : "", x.entity_id, climatLookup(CLIMAT_DIAG_CATEGORIE, x.category), ...details].filter(Boolean).join(" · ") })));
    }));
    if (!tous.length) liste.append(el("li", { class: "py-2 text-corps text-muted", text: historique.length ? "Rien ne correspond." : "Rien pour l'instant." }));
  };
  const recherche = el("input", { type: "search", class: "w-full min-h-11 rounded-champ", placeholder: "Chercher (pièce, problème…)", "aria-label": "Chercher dans l'historique", autocomplete: "off", "data-focus": "diag-recherche" });
  recherche.value = f.texte;
  recherche.addEventListener("input", () => { f.texte = recherche.value; dessiner(); });
  const presents = (champ) => [...new Set(historique.map((x) => x?.[champ]).filter((c) => typeof c === "string"))].sort();
  const filtres = el("div", { class: "grid gap-2" });
  const dessinerFiltres = () => {
    filtres.replaceChildren(
      climatChoix([{ valeur: "", texte: "Tout" }, ...presents("kind").map((c) => ({ valeur: c, texte: climatMot(CLIMAT_DIAG_GENRE, c) }))], f.genre, (v) => { f.genre = v; dessinerFiltres(); dessiner(); }, "Genre d'événement"),
      climatChoix([{ valeur: "", texte: "Toutes catégories" }, ...presents("category").map((c) => ({ valeur: c, texte: climatMot(CLIMAT_DIAG_CATEGORIE, c) }))], f.categorie, (v) => { f.categorie = v; dessinerFiltres(); dessiner(); }, "Catégorie"));
  };
  dessinerFiltres();
  dessiner();
  const vider = historique.length
    ? climatBouton("Vider l'historique", async (e) => {
      if (!(await confirmer("Vider l'historique du diagnostic ? Les problèmes en cours restent affichés.", { titre: "Vider l'historique", ok: "Vider", danger: true }))) return;
      await climatRglEnvoyer("clear_diagnostic_history", null, {}, "Historique du diagnostic vidé.", e.currentTarget);
    }, "danger")
    : "";
  return el("div", { class: "grid gap-2" },
    el("div", { class: "flex flex-wrap items-center justify-between gap-2" },
      el("h4", { class: "m-0 text-courant font-semibold text-text", text: "Historique" }), el("div", { class: "flex flex-wrap items-center gap-2" }, compte, vider)),
    recherche, filtres, liste);
}

// ---------------------------------------------------------------- Retour prévu (lot 2)

function climatNomModeCle(vue, cle) {
  if (!cle || cle === "default") return "Normal";
  return (vue.document.modes ?? []).find((m) => m.key === cle)?.name ?? cle;
}

function climatPanneauRetour(r, vue) {
  const maintenant = new Date();
  const tz = vue.time_zone;
  const ep = r?.episode ?? {};
  const [mot, genre] = climatLookup(CLIMAT_RETOUR_STATUT, r?.status) ?? [String(r?.status ?? "—"), "neutre"];
  const enCours = CLIMAT_RETOUR_EN_COURS.includes(r?.status);
  const presence = r?.presence ?? {};
  const lignes = [
    ["Présence", `${climatMot(CLIMAT_PRESENCE, presence.aggregate)}${Object.keys(presence.sources ?? {}).length ? ` — ${Object.entries(presence.sources).map(([id, v]) => `${climatNomAppareil(id)} : ${climatMot(CLIMAT_PRESENCE, v)}`).join(", ")}` : ""}`],
    r?.error ? ["Erreur", el("span", { class: "font-semibold text-alert-ink", text: r.error })] : null,
    r?.confirm_at ? ["Absence confirmée", climatQuand(r.confirm_at, maintenant, tz)] : null,
    ep.return_at && (enCours || ep.state) ? ["Retour", climatQuand(ep.return_at, maintenant, tz)] : null,
    ep.departure_at ? ["Départ", climatValeurMots(ep.departure_at, maintenant, tz)] : null,
    ep.origin ? ["Origine", climatMot(CLIMAT_ORIGINE_RETOUR, ep.origin)] : null,
    ep.away_mode_id ? ["Pendant l'absence", `mode ${climatNomModeCle(vue, ep.away_mode_id)}`] : null,
    ep.destination_mode_id ? ["Au retour", `mode ${climatNomModeCle(vue, ep.destination_mode_id)}`] : null,
    ep.awaiting_departure_confirmation ? ["Départ", "en attente de confirmation"] : null,
    ep.reason ? ["Raison", ep.reason.replaceAll("_", " ")] : null,
    r?.weekly_return_today ? ["Retour habituel aujourd'hui", climatQuand(r.weekly_return_today, maintenant, tz)] : null,
  ].filter(Boolean);
  const prep = Array.isArray(r?.preparation) ? r.preparation : [];
  const tableau = prep.length ? el("div", { class: "grid" }, ...prep.map((p) => climatLigne([
    el("div", { class: "flex flex-wrap items-center gap-2" }, el("strong", { class: "text-text", text: climatNomZone(vue, p.zone) }),
      climatPastille(climatMot(CLIMAT_RETOUR_ETAT_ZONE, p.state), p.state === "reached" ? "ok" : p.state === "unavailable" ? "alerte" : "neutre")),
    el("span", { class: "text-petit text-muted", text: [
      `préparation ${climatMot(CLIMAT_RETOUR_PREPARATION, p.preparation)}`,
      p.arrival_intent ? `au retour : ${climatTexteConsigne(p.arrival_intent, vue.document.block_presets ?? [])}` : "",
      p.start ? `chauffe dès ${climatQuand(p.start, maintenant, tz)}` : "",
      climatFini(p.lead_minutes) && p.lead_minutes > 0 ? `${climatDuree(p.lead_minutes)} d'avance` : "",
      climatFini(p.current_temperature) ? `il fait ${climatDegres(p.current_temperature)}${climatFini(p.target_temperature) ? `, vise ${climatDegres(p.target_temperature)}` : ""}` : "",
      p.reason ? p.reason.replaceAll("_", " ") : "",
    ].filter(Boolean).join(" · ") }),
  ]))) : "";
  const actions = enCours
    ? el("div", { class: "flex flex-wrap gap-2" },
      climatBouton("Annuler le retour", async (e) => {
        if (!(await confirmer("Annuler le retour prévu ? La maison reprend les modes d'avant l'absence.", { titre: "Annuler le retour", ok: "Annuler le retour", danger: true }))) return;
        await climatRglEnvoyer("cancel_planned_return", null, {}, "Retour prévu annulé : la maison reprend ses modes d'avant.", e.currentTarget);
      }, "danger"),
      climatBouton("Laisser tel quel", (e) => climatRglEnvoyer("cancel_planned_return", null, { skip: true }, "Retour prévu ignoré : les modes restent comme ils sont.", e.currentTarget), "secondaire",
        { title: "Arrête le retour prévu sans remettre les modes d'avant" }))
    : "";
  return climatPanneau(
    climatTitre("Retour prévu", climatPastille(mot, genre)),
    el("p", { class: "m-0 text-corps text-text-2", text: "Quand la maison est vide, le planning passe en mode absence, puis prépare les pièces pour l'heure du retour." }),
    climatTermes(lignes), tableau, actions, climatFeuilleRetour(r, vue, enCours));
}

/** Prévoir un retour (ou changer son heure). */
function climatFeuilleRetour(r, vue, enCours) {
  if (!climatRgl.retourPrevu) {
    const tz = vue.time_zone;
    const ep = r?.episode ?? {};
    const quand = enCours && ep.return_at ? new Date(ep.return_at) : null;
    climatRgl.retourPrevu = {
      date: quand ? climatDateIso(quand, tz) : climatDateIso(new Date(), tz, 1),
      heure: quand ? climatHm(climatMinutesDe(quand, tz)) : "17:30",
      absent: false, sale: false, erreur: "",
    };
  }
  const b = climatRgl.retourPrevu;
  const date = climatSaisie(b, "date", { type: "date", class: "w-full min-h-11 rounded-champ tabular-nums", "data-focus": "retour-date" });
  const heure = climatSaisie(b, "heure", { type: "time", step: "60", class: "w-full min-h-11 rounded-champ tabular-nums", "data-focus": "retour-heure" });
  const absent = el("input", { type: "checkbox", "data-focus": "retour-absent" });
  absent.checked = b.absent;
  absent.addEventListener("change", () => { b.absent = absent.checked; b.sale = true; });
  const ok = climatBouton(enCours ? "Changer l'heure du retour" : "Prévoir le retour", async (e) => {
    const { data, erreur } = climatCorpsRetour(b, climatDateIso(new Date(), vue.time_zone));
    if (erreur) { champErreur(/jour/.test(erreur) ? date : heure, erreur); return; }
    const fait = await climatRglEnvoyer("start_planned_return", null, data, `Retour prévu le ${data.return_date.split("-").reverse().join("/")} à ${climatHeureMots(climatMinutes(data.return_time))}.`, e.currentTarget, b);
    if (fait) climatRgl.retourPrevu = null;
    climatRedessiner();
  }, "principal");
  return climatFeuille(enCours ? "Changer l'heure du retour" : "Prévoir un retour",
    el("div", { class: "grid gap-3 [grid-template-columns:repeat(auto-fit,_minmax(min(100%,_180px),_1fr))] items-end" },
      climatEtiquette("Jour du retour", date), climatEtiquette("Heure du retour", heure)),
    enCours ? "" : el("label", { class: "check flex items-center gap-2 text-corps text-text min-h-11" }, absent, "Passer en absence tout de suite (sans attendre que la maison soit vide)"),
    climatErreurFeuille(b),
    el("div", { class: "flex flex-wrap justify-end gap-2" }, ok));
}

/** Les réglages du retour prévu (sources, modes, délai, retours habituels). */
function climatPanneauReglagesRetour(r, vue) {
  const s = r?.settings ?? {};
  if (!climatRgl.retour?.sale) {
    climatRgl.retour = {
      enabled: Boolean(s.enabled), sources: [...(s.occupancy_entity_ids ?? [])], absence: s.away_mode_id ?? "default", destination: s.destination_mode_id ?? "default",
      delai: String(s.absence_delay_minutes ?? 10), hebdo: Object.fromEntries(CLIMAT_JOURS.map((j) => [j, s.weekly?.[j] ?? ""])), sale: false, erreur: "",
    };
  }
  const b = climatRgl.retour;
  const edite = climatPeutEditer();
  const modes = [{ valeur: "default", texte: "Normal" }, ...(vue.document.modes ?? []).map((m) => ({ valeur: m.key, texte: m.name }))];
  if (!edite) {
    return climatPanneau(climatTitre("Réglages du retour prévu"), climatTermes([
      ["Activé", s.enabled ? "oui" : "non"],
      ["Présence", (s.occupancy_entity_ids ?? []).map(climatNomEntite).join(", ") || "aucune source"],
      ["Pendant l'absence", `mode ${climatNomModeCle(vue, s.away_mode_id)}`],
      ["Au retour", `mode ${climatNomModeCle(vue, s.destination_mode_id)}`],
      ["Délai", `${s.absence_delay_minutes ?? 10} min`],
      ["Retours habituels", CLIMAT_JOURS.filter((j) => s.weekly?.[j]).map((j) => `${CLIMAT_JOUR_COURT[j]} ${s.weekly[j]}`).join(", ") || "aucun"],
    ]));
  }
  const sale = () => { b.sale = true; };
  const possibles = [...new Set([...climatSourcesPossibles(typeof entities !== "undefined" ? entities : new Map()), ...b.sources])].sort();
  const sources = el("div", { class: "flex flex-wrap gap-1.5", role: "group", "aria-label": "Sources de présence" },
    ...possibles.map((id) => climatBascule(id === "zone.home" ? "La maison (zone.home)" : climatNomAppareil(id), b.sources.includes(id), () => {
      b.sources = b.sources.includes(id) ? b.sources.filter((x) => x !== id) : [...b.sources, id];
      sale();
      climatRedessiner();
    }, `retour-source:${id}`)));
  const actif = el("input", { type: "checkbox", "data-focus": "retour-actif" });
  actif.checked = b.enabled;
  actif.addEventListener("change", () => { b.enabled = actif.checked; sale(); });
  const delai = climatSaisie(b, "delai", { inputmode: "numeric", class: "w-24 min-h-11 rounded-champ text-center tabular-nums", "aria-label": "Délai avant de confirmer l'absence, en minutes" });
  const hebdo = el("div", { class: "grid gap-2 [grid-template-columns:repeat(auto-fill,_minmax(8.5rem,_1fr))]" },
    ...CLIMAT_JOURS.map((j) => climatEtiquette(CLIMAT_JOUR[j], climatSaisie(b.hebdo, j, { type: "time", step: "60", class: "w-full min-h-11 rounded-champ tabular-nums" }, sale))));
  const ok = climatBouton("Enregistrer", async (e) => {
    const { data, erreur } = climatReglagesRetour(b);
    if (erreur) { b.erreur = erreur; climatRedessiner(); return; }
    const fait = await climatRglEnvoyer("set_planned_return_settings", null, data, "Réglages du retour prévu enregistrés.", e.currentTarget, b);
    if (fait) climatRgl.retour = null;
    climatRedessiner();
  }, "principal");
  return climatPanneau(climatTitre("Réglages du retour prévu"),
    el("label", { class: "check flex items-center gap-2 text-corps text-text min-h-11" }, actif, "Activer le retour prévu"),
    el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Qui compte pour « quelqu'un est là »" }),
      possibles.length ? sources : el("p", { class: "m-0 text-corps text-muted", text: "Aucune personne ni capteur de présence sur ce hub." })),
    el("div", { class: "grid gap-3 [grid-template-columns:repeat(auto-fit,_minmax(min(100%,_200px),_1fr))] items-end" },
      climatEtiquette("Mode pendant l'absence", climatMenu(modes, b.absence, (v) => { b.absence = v; sale(); })),
      climatEtiquette("Mode au retour", climatMenu(modes, b.destination, (v) => { b.destination = v; sale(); })),
      el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Absence confirmée après" }),
        el("div", { class: "flex items-center gap-2 text-corps text-text-2" }, delai, "min"))),
    el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Retours habituels (vide : aucun ce jour-là)" }), hebdo),
    el("p", { class: "m-0 text-petit text-muted", text: "Enregistrer annule le retour en cours, s'il y en a un." }),
    climatErreurFeuille(b),
    el("div", { class: "flex flex-wrap justify-end gap-2" }, b.sale ? climatBouton("Annuler", () => { climatRgl.retour = null; climatRedessiner(); }) : null, ok));
}

// ---------------------------------------------------------------- Préchauffage, sonde de pièce (lot 2)

function climatPanneauPrechauffage(v, vue) {
  const edite = climatPeutEditer();
  const maintenant = new Date();
  const tz = vue.time_zone;
  const zones = v?.zones ?? {};
  const cartes = climatZonesVue(vue, zones).map((z) => {
    const x = zones[z] ?? {};
    const nom = climatNomZone(vue, z);
    const [mot, genre] = climatLookup(CLIMAT_PRECHAUFFAGE_STATUT, x.status) ?? [String(x.status ?? "—"), "neutre"];
    const p = x.plan;
    const appr = x.learning ?? {};
    const comptes = (d) => (appr[d] ? `${appr[d].complete ?? 0} complètes, ${appr[d].partial ?? 0} partielles, ${appr[d].invalid ?? 0} écartées` : null);
    const lignes = [
      p ? ["Départ", `${climatQuand(p.preconditioning_when, maintenant, tz)} (${climatDuree(p.lead_minutes)} d'avance)`] : null,
      p ? ["Pour", `${climatFini(p.target_temperature) ? climatDegres(p.target_temperature) : "la tranche"} ${climatQuand(p.scheduled_when, maintenant, tz)}`] : null,
      p && climatFini(p.current_temperature) ? ["Il fait", `${climatDegres(p.current_temperature)}${climatFini(p.temperature_delta) ? ` (écart ${climatDegres(p.temperature_delta)})` : ""}${climatFini(p.outdoor_temperature) ? `, dehors ${climatDegres(p.outdoor_temperature)}` : ""}`] : null,
      p ? ["Calcul", p.model_source === "history" ? `d'après ${p.complete_sample_count ?? 0} mesures (${p.comfort_percentile ?? 80} %)` : "modèle de départ (pas encore assez de mesures)"] : null,
      p?.dependency ? ["Attend", `${climatNomZone(vue, p.dependency.master)} (${climatQuand(p.dependency.master_start, maintenant, tz)})`] : null,
      !p && x.reason ? ["Pourquoi rien", climatMot(CLIMAT_PRECHAUFFAGE_RAISON, x.reason)] : null,
      x.session ? ["En cours", `lancé ${climatValeurMots(x.session.accepted_at, maintenant, tz)}, de ${climatDegres(x.session.start_temperature ?? 0)} vers ${climatDegres(x.session.target_temperature ?? 0)}`] : null,
      ["Apprentissage (chauffe)", comptes("heat") ?? "rien"],
      appr.cool && (appr.cool.complete || appr.cool.partial) ? ["Apprentissage (froid)", comptes("cool")] : null,
      x.master_entity_id ? ["Pièce maîtresse", climatNomZone(vue, x.master_entity_id)] : null,
    ].filter(Boolean);
    const boutons = edite ? el("div", { class: "flex flex-wrap gap-2" },
      climatBouton(x.enabled ? "Désactiver" : "Activer", (e) => climatRglEnvoyer("set_preheat_settings", z, { enabled: !x.enabled }, `${nom} : préchauffage ${x.enabled ? "désactivé" : "activé"}.`, e.currentTarget), x.enabled ? "secondaire" : "principal",
        { "aria-label": `${x.enabled ? "Désactiver" : "Activer"} le préchauffage de ${nom}` }),
      climatBouton("Oublier l'apprentissage", async (e) => {
        if (!(await confirmer(`Oublier tout ce que le préchauffage a appris de ${nom} ? Il repartira du modèle de départ.`, { titre: "Oublier l'apprentissage", ok: "Oublier", danger: true }))) return;
        await climatRglEnvoyer("reset_preheat_learning", z, {}, `${nom} : apprentissage oublié.`, e.currentTarget);
      }, "danger", { "aria-label": `Oublier l'apprentissage de ${nom}` })) : "";
    return climatSousPanneau(nom, climatPastille(mot, genre), climatTermes(lignes), boutons);
  });
  return climatPanneau(climatTitre("Préchauffage"),
    el("p", { class: "m-0 text-corps text-text-2", text: "Le planning commence à chauffer en avance pour que la pièce soit à la bonne température à l'heure de la tranche. Il apprend de chaque matin." }),
    cartes.length ? el("div", { class: "grid gap-3 [grid-template-columns:repeat(auto-fill,_minmax(min(100%,_380px),_1fr))]" }, ...cartes) : el("p", { class: "m-0 text-corps text-muted", text: "Aucune pièce." }));
}

function climatPanneauSonde(v, vue) {
  const edite = climatPeutEditer();
  const zones = v?.zones ?? {};
  const sondes = typeof entities !== "undefined" ? climatSondes(entities, "temperature") : [];
  const cartes = climatZonesVue(vue, zones).map((z) => {
    const x = zones[z] ?? {};
    const nom = climatNomZone(vue, z);
    const cible = Array.isArray(x.target_temperature) ? x.target_temperature.map(climatDegres).join(" à ") : climatFini(x.target_temperature) ? climatDegres(x.target_temperature) : null;
    const lignes = [
      ["Sonde", climatNomEntite(x.room_temperature_entity_id)],
      climatFini(x.room_temperature) ? ["Dans la pièce", climatDegres(x.room_temperature)] : null,
      climatFini(x.device_temperature) ? ["À l'appareil", climatDegres(x.device_temperature)] : null,
      cible ? ["Planning", cible] : null,
      climatFini(x.applied_temperature) ? ["Envoyé", `${climatDegres(x.applied_temperature)}${climatFini(x.applied_offset) ? ` (correction ${x.applied_offset > 0 ? "+" : ""}${climatNombre.format(x.applied_offset)}°)` : ""}${x.clamped ? ", limité" : ""}`] : null,
      climatFini(x.calculated_temperature) && x.calculated_temperature !== x.applied_temperature ? ["Calculé", `${climatDegres(x.calculated_temperature)}${x.pending_since ? " (attend de se confirmer)" : ""}`] : null,
      climatFini(x.deadband_low) && climatFini(x.deadband_high) ? ["Marge", `${climatDegres(x.deadband_low)} – ${climatDegres(x.deadband_high)}`] : null,
      x.reason ? ["Pourquoi", climatMot(CLIMAT_SONDE_RAISON, x.reason)] : null,
    ].filter(Boolean);
    const choisie = climatRgl.sonde[z] ?? x.room_temperature_entity_id ?? sondes[0] ?? "";
    const options = [...new Set([...sondes, ...(x.room_temperature_entity_id ? [x.room_temperature_entity_id] : [])])].sort();
    const boutons = edite ? el("div", { class: "grid gap-2" },
      x.enabled ? "" : options.length ? climatEtiquette("Sonde de la pièce", climatMenu(options.map((id) => ({ valeur: id, texte: climatNomEntite(id) })), choisie, (val) => { climatRgl.sonde[z] = val; }, { "aria-label": `Sonde de ${nom}` }))
        : el("p", { class: "m-0 text-petit text-muted", text: "Aucune sonde de température sur ce hub." }),
      el("div", { class: "flex flex-wrap gap-2" }, x.enabled
        ? climatBouton("Arrêter la correction", (e) => climatRglEnvoyer("disable_room_sensor_assist", z, {}, `${nom} : le planning ne corrige plus d'après la sonde.`, e.currentTarget), "secondaire", { "aria-label": `Arrêter la correction de ${nom}` })
        : options.length ? climatBouton("Corriger d'après la sonde", (e) => climatRglEnvoyer("enable_room_sensor_assist", z, { room_temperature_entity_id: climatRgl.sonde[z] ?? choisie }, `${nom} : le planning corrige d'après ${climatNomAppareil(climatRgl.sonde[z] ?? choisie)}.`, e.currentTarget), "principal", { "aria-label": `Corriger ${nom} d'après la sonde` }) : "")) : "";
    return climatSousPanneau(nom, climatPastille(x.label ?? climatMot({}, x.status), climatLookup(CLIMAT_SONDE_STATUT, x.status) ?? "neutre"), climatTermes(lignes), boutons);
  });
  return climatPanneau(climatTitre("Sonde de pièce"),
    el("p", { class: "m-0 text-corps text-text-2", text: "Une sonde posée dans la pièce corrige la consigne envoyée quand l'appareil mesure mal (trop près du radiateur, d'une fenêtre…)." }),
    cartes.length ? el("div", { class: "grid gap-3 [grid-template-columns:repeat(auto-fill,_minmax(min(100%,_380px),_1fr))]" }, ...cartes) : el("p", { class: "m-0 text-corps text-muted", text: "Aucune pièce." }));
}

// ---------------------------------------------------------------- Confort et qualité d'air (lot 4)

function climatPanneauConfort(v, vue) {
  const edite = climatPeutEditer();
  const zones = v?.zones ?? {};
  const etats = typeof entities !== "undefined" ? entities : new Map();
  const cartes = climatZonesVue(vue, zones).map((z) => {
    const x = zones[z] ?? {};
    const a = x.assessment ?? {};
    const s = x.settings ?? {};
    const lab = x.labels ?? {};
    const nom = climatNomZone(vue, z);
    const suivi = s.enabled ?? a.enabled;
    const ton = !suivi ? "neutre" : /comfortable/.test(a.condition ?? "") ? "ok" : a.condition === "no_readings" ? "neutre" : "attente";
    const out = a.outdoor;
    const comp = out?.comparison ?? {};
    const lignes = suivi ? [
      ["Température", climatMesureMots(a.temperature)],
      ["Humidité", climatMesureMots(a.humidity)],
      a.co2 && a.co2.availability !== "missing" ? ["CO₂", `${climatMesureMots(a.co2)}${lab.air_quality ? ` — ${lab.air_quality}` : ""}`] : null,
      a.derived_metrics?.humidex && climatFini(a.derived_metrics.humidex.value) ? ["Ressenti (humidex)", climatMesureMots(a.derived_metrics.humidex)] : null,
      a.derived_metrics?.dew_point && climatFini(a.derived_metrics.dew_point.value) ? ["Point de rosée", climatMesureMots(a.derived_metrics.dew_point)] : null,
      a.comfort_zone ? ["Plage de confort", `${climatDegres(a.comfort_zone.temperature_min)} – ${climatDegres(a.comfort_zone.temperature_max)}, ${climatNombre.format(a.comfort_zone.effective_humidity_range?.minimum ?? a.comfort_zone.humidity_min)} – ${climatNombre.format(a.comfort_zone.effective_humidity_range?.maximum ?? a.comfort_zone.humidity_max)} % (modèle ${climatMot(CLIMAT_MODELE_CONFORT, a.comfort_zone.model)})`] : null,
      a.range_summary ? ["En résumé", climatMot(CLIMAT_PLAGE, a.range_summary.status)] : null,
      out?.enabled && climatFini(comp.temperature?.delta) ? ["Dehors", `${comp.temperature.delta === 0 ? "même température" : `${climatNombre.format(Math.abs(comp.temperature.delta))}° de ${comp.temperature.delta < 0 ? "moins" : "plus"}`}${climatFini(comp.humidity?.equivalent_indoor_relative_humidity) ? `, l'air du dehors ferait ${climatNombre.format(comp.humidity.equivalent_indoor_relative_humidity)} % ici` : ""}`] : null,
      lab.ventilation ? ["Aérer", lab.ventilation] : null,
      ["Données", `${climatMot(CLIMAT_QUALITE_DONNEES, a.data_quality)}${(a.data_issues ?? []).length ? ` (${a.data_issues.map((i) => i.replaceAll("_", " ")).join(", ")})` : ""}`],
    ].filter(Boolean) : [];
    const conseils = (a.insights ?? []).map((i) => el("li", { class: "text-corps text-text", text: climatLookup(CLIMAT_CONSEIL, i.code) ?? i.code.replaceAll("_", " ") }));
    let reglages = "";
    if (edite) {
      const b = climatRgl.confort[z] ?? (climatRgl.confort[z] = { temperature_entity: s.temperature_entity ?? "", humidity_entity: s.humidity_entity ?? "", co2_entity: s.co2_entity ?? "", sale: false });
      const menu = (genre, cle, etiquette) => {
        const ids = [...new Set([...climatSondes(etats, genre), ...(b[cle] ? [b[cle]] : [])])].sort();
        return climatEtiquette(etiquette, climatMenu([{ valeur: "", texte: genre === "temperature" ? "Celle de l'appareil" : "Aucune" }, ...ids.map((id) => ({ valeur: id, texte: climatNomEntite(id) }))], b[cle], (val) => { b[cle] = val; b.sale = true; }, { "aria-label": `${etiquette} de ${nom}` }));
      };
      reglages = el("div", { class: "grid gap-2 pt-2 border-t border-line" },
        el("div", { class: "flex flex-wrap gap-2" },
          climatBouton(suivi ? "Ne plus suivre" : "Suivre le confort", (e) => climatRglEnvoyer("set_comfort", z, { enabled: !suivi }, `${nom} : confort ${suivi ? "plus suivi" : "suivi"}.`, e.currentTarget), suivi ? "secondaire" : "principal",
            { "aria-label": `${suivi ? "Ne plus suivre" : "Suivre"} le confort de ${nom}` })),
        suivi ? el("div", { class: "grid gap-2 [grid-template-columns:repeat(auto-fit,_minmax(min(100%,_200px),_1fr))] items-end" },
          menu("temperature", "temperature_entity", "Sonde de température"), menu("humidity", "humidity_entity", "Sonde d'humidité"), menu("co2", "co2_entity", "Sonde de CO₂")) : "",
        suivi ? el("div", { class: "flex justify-end" }, climatBouton("Enregistrer les sondes", async (e) => {
          const data = { temperature_entity: b.temperature_entity || null, humidity_entity: b.humidity_entity || null, co2_entity: b.co2_entity || null };
          const fait = await climatRglEnvoyer("set_comfort", z, data, `${nom} : sondes du confort enregistrées.`, e.currentTarget, b);
          if (fait) delete climatRgl.confort[z];
          climatRedessiner();
        }, "principal", { "aria-label": `Enregistrer les sondes du confort de ${nom}` })) : "");
    }
    return climatSousPanneau(nom, climatPastille(suivi ? (lab.condition ?? climatMot({}, a.condition)) : "Non suivi", ton),
      suivi ? climatTermes(lignes) : el("p", { class: "m-0 text-corps text-muted", text: "Le confort de cette pièce n'est pas suivi." }),
      conseils.length ? el("ul", { class: "m-0 pl-5 grid gap-1" }, ...conseils) : "",
      reglages);
  });
  return climatPanneau(climatTitre("Confort et qualité d'air"),
    el("p", { class: "m-0 text-corps text-text-2", text: "Température, humidité et CO₂ de chaque pièce, comparés à une plage de confort, et quand aérer aide. Rien n'est envoyé aux appareils." }),
    cartes.length ? el("div", { class: "grid gap-3 [grid-template-columns:repeat(auto-fill,_minmax(min(100%,_380px),_1fr))]" }, ...cartes) : el("p", { class: "m-0 text-corps text-muted", text: "Aucune pièce." }));
}

const climatExt = (vue, cle) => vue?.extensions?.[cle] ?? null;

function climatRendreRetour(boite, vue) {
  const r = climatExt(vue, "planned_return");
  boite.replaceChildren(el("div", { class: "climat-reglages-retour grid gap-4" }, climatPanneauRetour(r, vue), climatPanneauReglagesRetour(r, vue)));
  climatRglFocus(boite);
}

function climatRendreConfort(boite, vue) {
  const contenu = [];
  if (climatExt(vue, "preheat") !== null) contenu.push(climatPanneauPrechauffage(vue.extensions.preheat, vue));
  if (climatExt(vue, "room") !== null) contenu.push(climatPanneauSonde(vue.extensions.room, vue));
  if (climatExt(vue, "comfort") !== null) contenu.push(climatPanneauConfort(vue.extensions.comfort, vue));
  boite.replaceChildren(el("div", { class: "climat-reglages-confort grid gap-4" }, ...contenu));
}

// ---------------------------------------------------------------- Les onglets

climatOnglet({
  id: "modes", nom: "Modes", rang: 30, rendre: climatRendreModes, garderSaisie: true,
  modifie: () => climatRglSale(climatRgl.mode, climatRgl.profil),
  abandonner: () => { climatRgl.mode = null; climatRgl.profil = null; },
  fermer: () => { climatRgl.mode = null; climatRgl.profil = null; },
});
climatOnglet({
  id: "modeles", nom: "Modèles", rang: 40, rendre: climatRendreModeles, garderSaisie: true,
  modifie: () => climatRglSale(climatRgl.modele, climatRgl.prereglage),
  abandonner: () => { climatRgl.modele = null; climatRgl.prereglage = null; },
  fermer: () => { climatRgl.modele = null; climatRgl.prereglage = null; },
});
climatOnglet({
  id: "pieces", nom: "Pièces", rang: 50, rendre: climatRendrePieces, garderSaisie: true,
  modifie: () => climatRglSale(climatRgl.renommer, climatRgl.reglages),
  abandonner: () => { climatRgl.renommer = null; climatRgl.reglages = null; },
  fermer: () => { climatRgl.renommer = null; climatRgl.reglages = null; climatRgl.manuel = null; climatRgl.ajout = { entite: "", nom: "" }; },
});
climatOnglet({ id: "diagnostic", nom: "Diagnostic", rang: 60, rendre: climatRendreDiagnostic, garderSaisie: true });
climatOnglet({
  id: "retour", nom: "Retour prévu", rang: 70, rendre: climatRendreRetour, garderSaisie: true,
  visible: (vue) => climatExt(vue, "planned_return") !== null,
  modifie: () => climatRglSale(climatRgl.retour, climatRgl.retourPrevu),
  abandonner: () => { climatRgl.retour = null; climatRgl.retourPrevu = null; },
  fermer: () => { climatRgl.retour = null; climatRgl.retourPrevu = null; },
});
climatOnglet({
  id: "confort", nom: "Confort", rang: 80, rendre: climatRendreConfort, garderSaisie: true,
  visible: (vue) => ["comfort", "preheat", "room"].some((k) => climatExt(vue, k) !== null),
  modifie: () => Object.values(climatRgl.confort).some((b) => b?.sale),
  abandonner: () => { climatRgl.confort = {}; climatRgl.sonde = {}; },
  fermer: () => { climatRgl.confort = {}; climatRgl.sonde = {}; },
});
