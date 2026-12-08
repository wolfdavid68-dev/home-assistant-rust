// Tableau de bord — le planning du chauffage (module `ha-climat`, étape 107).
//
// Une seule fenêtre, la même dans les trois apparences (v3, v4, Cadran) : elle
// prend leurs couleurs comme les autres fenêtres. Ses onglets :
//   - Maintenant (ce fichier) : chaque zone, sa consigne, d'où elle vient, le
//     prochain changement, l'envoi ; le mode de la maison, la pause ; les
//     gestes rapides (coup de chaud, pause, réglage manuel, reprise) ;
//   - Semaine (climat-semaine.js) : l'éditeur de la semaine d'une zone ;
//   - Modes, Pièces, Diagnostic… (climat-reglages.js).
// Les accueils v3/v4 (hub-v4-climat.js) et Cadran (cadran-climat.js) y mènent.
//
// Données : `GET /api/climat` (la vue du moteur), `POST /api/climat/action`
// (un service `climat.*`), `POST /api/climat/preview` (le même, sans rien
// enregistrer). La vue est relue sur l'événement `climat_event` et quand une
// entité du planning change (app.js appelle `climatEvenement` et
// `climatEtatChange`).
//
// Rien ne s'exécute au chargement : des déclarations seulement (les essais
// chargent ce fichier sans page, tests/climat.test.mjs).
"use strict";

// ---------------------------------------------------------------- Mots et calculs (sans écran)

const CLIMAT_JOURS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const CLIMAT_JOUR = { monday: "Lundi", tuesday: "Mardi", wednesday: "Mercredi", thursday: "Jeudi", friday: "Vendredi", saturday: "Samedi", sunday: "Dimanche" };
const CLIMAT_JOUR_COURT = { monday: "Lun", tuesday: "Mar", wednesday: "Mer", thursday: "Jeu", friday: "Ven", saturday: "Sam", sunday: "Dim" };
// Les dispositions des jours : les groupes édités ensemble (comme `DayLayout::groups`).
const CLIMAT_DISPOSITIONS = {
  individual: { nom: "Jour par jour", groupes: CLIMAT_JOURS.map((j) => [j]) },
  weekdays_weekend: { nom: "Semaine et week-end", groupes: [CLIMAT_JOURS.slice(0, 5), CLIMAT_JOURS.slice(5)] },
  all: { nom: "Tous les jours pareils", groupes: [CLIMAT_JOURS.slice()] },
};
// Les préréglages connus, en mots ; un autre garde son nom, avec une majuscule.
const CLIMAT_PREREGLAGE = { confort: "Confort", comfort: "Confort", eco: "Éco", "éco": "Éco", hors_gel: "Hors gel", frost_protection: "Hors gel", absent: "Absent", away: "Absent", boost: "Boost", sleep: "Nuit", home: "Maison", none: "Aucun", activity: "Activité" };
const CLIMAT_MODE_CVC = { heat: "Chauffe", cool: "Froid", heat_cool: "Chaud et froid", auto: "Auto", dry: "Déshumidification", fan_only: "Ventilation", off: "Arrêt" };
// D'où vient la consigne d'une zone (`state.zones.<z>.source`).
const CLIMAT_SOURCE = {
  global_pause: "planning en pause",
  suppressed: "envoi retenu",
  zone_pause: "en pause",
  manual: "réglage manuel",
  boost: "coup de chaud",
  planned_return: "retour prévu",
  profile_pause: "en pause par le mode",
  disabled: "zone désactivée",
  preheat: "préchauffage",
  schedule: "planning",
  no_block: "aucune tranche",
  invalid: "tranche impossible",
};
// L'état de l'envoi (`delivery.status`) : le mot et sa couleur (ok, attente, alerte, neutre).
const CLIMAT_ENVOI = {
  idle: ["rien à envoyer", "neutre"],
  observing: ["observation : rien n'est envoyé", "neutre"],
  sending: ["envoi en cours", "attente"],
  success: ["reçu par l'appareil", "ok"],
  retrying: ["nouvel essai", "attente"],
  recovered: ["rétabli", "ok"],
  unconfirmed: ["envoyé, pas confirmé", "attente"],
  exhausted: ["abandonné après plusieurs essais", "alerte"],
  failed: ["échec", "alerte"],
  unavailable: ["appareil injoignable", "alerte"],
  cancelled: ["annulé", "neutre"],
  invalid_intent: ["consigne impossible pour cet appareil", "alerte"],
};
const CLIMAT_PASTILLE = {
  ok: "bg-ok-soft text-text",
  attente: "bg-glow-soft text-glow-ink",
  alerte: "bg-alert-soft text-alert-ink",
  neutre: "bg-card-2 text-text-2",
};

const climatNombre = new Intl.NumberFormat("fr", { maximumFractionDigits: 1 });
const climatLookup = (table, key) => (typeof key === "string" && Object.hasOwn(table, key) ? table[key] : undefined);
const climatFini = (x) => typeof x === "number" && Number.isFinite(x);

/** « confort » → « Confort », « eco » → « Éco », un inconnu avec une majuscule. */
function climatNomPrereglage(preset) {
  if (typeof preset !== "string" || !preset) return "";
  return climatLookup(CLIMAT_PREREGLAGE, preset.toLowerCase()) ?? preset.charAt(0).toUpperCase() + preset.slice(1).replaceAll("_", " ");
}

function climatNomModeCvc(mode) {
  return climatLookup(CLIMAT_MODE_CVC, mode) ?? (typeof mode === "string" ? mode : "");
}

/** « 20,5° » */
const climatDegres = (x) => `${climatNombre.format(x)}°`;

/** Ce que demande une intention ou un bloc, en mots courts : « 20,5° »,
 *  « Confort », « Arrêt », « Chauffe ». `presets` : les préréglages de bloc
 *  (`document.block_presets`), pour une référence. */
function climatTexteConsigne(intent, presets = []) {
  if (!intent || typeof intent !== "object") return "—";
  if (typeof intent.preset_key === "string") {
    const preset = Array.isArray(presets) ? presets.find((p) => p.key === intent.preset_key) : null;
    return preset ? preset.name : intent.preset_key;
  }
  const action = intent.action ?? "set_temperature";
  if (action === "turn_off") return "Arrêt";
  if (action === "set_hvac_mode") return climatNomModeCvc(intent.hvac_mode);
  const mots = [];
  if (action === "set_temperature") {
    if (climatFini(intent.temperature)) mots.push(climatDegres(intent.temperature));
    else if (climatFini(intent.target_temp_low) && climatFini(intent.target_temp_high)) {
      mots.push(`${climatNombre.format(intent.target_temp_low)}–${climatDegres(intent.target_temp_high)}`);
    }
  }
  if (intent.preset_mode) mots.push(climatNomPrereglage(intent.preset_mode));
  if (intent.fan_mode) mots.push(`ventilation ${intent.fan_mode}`);
  if (climatFini(intent.humidity)) mots.push(`humidité ${climatNombre.format(intent.humidity)} %`);
  if (action === "set_temperature" && intent.hvac_mode && intent.hvac_mode !== "heat") mots.push(climatNomModeCvc(intent.hvac_mode).toLowerCase());
  return mots.join(" · ") || "—";
}

/** La teinte d'une tranche : « chaud », « doux », « eco », « gel », « arret », « mode ». */
function climatTeinte(intent, presets = []) {
  if (!intent || typeof intent !== "object") return "arret";
  if (typeof intent.preset_key === "string") {
    const preset = Array.isArray(presets) ? presets.find((p) => p.key === intent.preset_key) : null;
    return preset ? climatTeinte(preset.config, []) : "mode";
  }
  const action = intent.action ?? "set_temperature";
  if (action === "turn_off") return "arret";
  if (action === "set_hvac_mode") return "mode";
  const p = typeof intent.preset_mode === "string" ? intent.preset_mode.toLowerCase() : "";
  if (["confort", "comfort", "boost", "home", "activity"].includes(p)) return "chaud";
  if (["eco", "éco", "sleep"].includes(p)) return "eco";
  if (["hors_gel", "frost_protection", "absent", "away"].includes(p)) return "gel";
  const t = climatFini(intent.temperature) ? intent.temperature : climatFini(intent.target_temp_low) ? intent.target_temp_low : null;
  if (t === null) return "mode";
  if (t >= 20) return "chaud";
  if (t >= 18.5) return "doux";
  if (t >= 12) return "eco";
  return "gel";
}

// Les classes de chaque teinte, écrites en entier (Tailwind ne lit que les noms complets).
const CLIMAT_TEINTE = {
  chaud: "bg-heat text-white",
  doux: "bg-heat-soft text-heat-ink",
  eco: "bg-accent-soft text-text",
  gel: "bg-card-2 text-text-2",
  arret: "bg-line text-muted",
  mode: "bg-glow-soft text-glow-ink",
};
const CLIMAT_TEINTE_NOM = { chaud: "confort", doux: "doux", eco: "éco", gel: "hors gel", arret: "arrêt", mode: "mode" };

/** « 06:15 » → 375 ; null si l'heure n'est pas lisible. */
function climatMinutes(hm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm ?? ""));
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  return h < 24 && mi < 60 ? h * 60 + mi : null;
}

/** 375 → « 06:15 » */
const climatHm = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** 375 → « 6 h 15 », 0 → « minuit » */
function climatHeureMots(minutes) {
  if (minutes === 0 || minutes === 1440) return "minuit";
  const h = Math.floor(minutes / 60), m = minutes % 60;
  return `${h} h${m ? ` ${String(m).padStart(2, "0")}` : ""}`;
}

/** Aimanté au quart d'heure, entre 0 et 23:45. */
const climatAimanter = (minutes) => Math.max(0, Math.min(1425, Math.round(minutes / 15) * 15));

/** L'heure d'une nouvelle tranche : une heure après la dernière (8 h si le
 *  jour est vide), au plus 23 h, et jamais sur une heure déjà prise. */
function climatHeureNouvelle(blocs) {
  const prises = new Set((blocs ?? []).map((b) => climatMinutes(b.start)).filter((m) => m !== null));
  let m = prises.size ? Math.min(Math.max(...prises) + 60, 23 * 60) : 8 * 60;
  while (prises.has(m) && m < 1425) m += 15;
  while (prises.has(m) && m > 0) m -= 15;
  return climatHm(m);
}

/** Les tranches d'une journée sur 24 h : [{ a, b, intent, i, herite }] en
 *  minutes. Avant la première tranche, c'est celle de la veille qui dure
 *  (`veille` : sa dernière intention, ou null) : `herite` est vrai. */
function climatSegments(blocs, veille = null) {
  const tries = (blocs ?? [])
    .map((b, i) => ({ m: climatMinutes(b.start), b, i }))
    .filter((x) => x.m !== null)
    .sort((x, y) => x.m - y.m);
  const out = [];
  if (!tries.length) return veille ? [{ a: 0, b: 1440, intent: veille, i: -1, herite: true }] : [];
  if (tries[0].m > 0 && veille) out.push({ a: 0, b: tries[0].m, intent: veille, i: -1, herite: true });
  tries.forEach((x, k) => out.push({ a: x.m, b: k + 1 < tries.length ? tries[k + 1].m : 1440, intent: x.b.intent ?? x.b, i: x.i, herite: false }));
  return out;
}

/** La dernière intention qui dure en entrant dans `jour`, d'après une semaine
 *  résolue (`weeks.<zone>` : jour → [{ start, intent }]) : la dernière tranche
 *  du premier jour non vide en remontant (une semaine entière au plus). */
function climatVeille(semaine, jour) {
  if (!semaine || typeof semaine !== "object" || semaine.pause) return null;
  const k = CLIMAT_JOURS.indexOf(jour);
  for (let d = 1; d <= 7; d++) {
    const j = CLIMAT_JOURS[(k - d + 7) % 7];
    const liste = Array.isArray(semaine[j]) ? semaine[j] : [];
    if (liste.length) return liste[liste.length - 1].intent ?? null;
  }
  return null;
}

/** Les jours d'un groupe ont-ils la même journée ? */
function climatJoursEgaux(semaine, jours) {
  const cle = (j) => JSON.stringify(semaine?.[j] ?? {});
  return jours.every((j) => cle(j) === cle(jours[0]));
}

/** Le jour de la semaine (« monday ») d'une date, dans le fuseau du hub. */
function climatJourDe(date, fuseau) {
  const nom = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: fuseau || undefined }).format(date).toLowerCase();
  return CLIMAT_JOURS.includes(nom) ? nom : CLIMAT_JOURS[(date.getDay() + 6) % 7];
}

/** Les minutes depuis minuit d'une date, dans le fuseau du hub. */
function climatMinutesDe(date, fuseau) {
  const parts = new Intl.DateTimeFormat("fr", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: fuseau || undefined }).formatToParts(date);
  const v = (t) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return v("hour") * 60 + v("minute");
}

/** « à 21 h 30 », « demain à 6 h 15 », « jeudi à 8 h » : un instant à venir,
 *  dit par rapport à `maintenant`, dans le fuseau du hub. */
function climatQuand(iso, maintenant = new Date(), fuseau = undefined) {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const heure = climatHeureMots(climatMinutesDe(t, fuseau));
  const cle = (d) => new Intl.DateTimeFormat("fr-CA", { timeZone: fuseau || undefined }).format(d);
  const jours = Math.round((Date.parse(cle(t)) - Date.parse(cle(maintenant))) / 86400000);
  if (jours === 0) return `à ${heure}`;
  if (jours === 1) return `demain à ${heure}`;
  if (jours === -1) return `hier à ${heure}`;
  if (jours > 1 && jours < 7) return `${CLIMAT_JOUR[climatJourDe(t, fuseau)].toLowerCase()} à ${heure}`;
  return `le ${new Intl.DateTimeFormat("fr", { day: "numeric", month: "long", timeZone: fuseau || undefined }).format(t)} à ${heure}`;
}

/** « 1 h 30 », « 45 min », « 2 jours » */
function climatDuree(minutes) {
  if (!climatFini(minutes) || minutes <= 0) return "";
  if (minutes < 60) return `${Math.round(minutes)} min`;
  if (minutes < 48 * 60) {
    const h = Math.floor(minutes / 60), m = Math.round(minutes % 60);
    return `${h} h${m ? ` ${String(m).padStart(2, "0")}` : ""}`;
  }
  return `${Math.round(minutes / 1440)} jours`;
}

/** Ce que peut recevoir une zone, d'après `capabilities.<zone>` :
 *  { degres, plage, prereglages: [], modes: [] (sans off), arret, min, max, pas }. */
function climatCapacites(cap) {
  const c = cap && typeof cap === "object" ? cap : {};
  const modes = Array.isArray(c.hvac_modes) ? c.hvac_modes.filter((m) => typeof m === "string") : [];
  const format = c.target_format ?? "single";
  const chauffe = modes.some((m) => m !== "off");
  return {
    disponible: c.available !== false,
    degres: chauffe && format !== "range",
    plage: chauffe && (format === "range" || format === "mixed"),
    prereglages: Array.isArray(c.preset_modes) ? c.preset_modes.filter((p) => typeof p === "string" && p !== "none") : [],
    modes: modes.filter((m) => m !== "off"),
    arret: modes.includes("off"),
    min: climatFini(c.min_temp) ? c.min_temp : 5,
    max: climatFini(c.max_temp) ? c.max_temp : 35,
    pas: climatFini(c.target_temp_step) && c.target_temp_step > 0 ? c.target_temp_step : 0.5,
  };
}

/** Une consigne valable pour la zone ? "" si oui, sinon le problème, en mots. */
function climatProblemeConsigne(t, caps) {
  if (!climatFini(t)) return "Indique une température.";
  if (t < caps.min - caps.pas / 2 || t > caps.max + caps.pas / 2) return `Entre ${climatDegres(caps.min)} et ${climatDegres(caps.max)} pour cet appareil.`;
  const n = (t - caps.min) / caps.pas;
  if (Math.abs(n - Math.round(n)) > 1e-6) return `Par pas de ${climatNombre.format(caps.pas)}°.`;
  return "";
}

/** Les zones dans l'ordre choisi (`settings.zone_order`), puis les autres. */
function climatZonesDe(vue) {
  const zones = Object.keys(vue?.document?.zones ?? {});
  const ordre = Array.isArray(vue?.document?.settings?.zone_order) ? vue.document.settings.zone_order : [];
  return [...ordre.filter((z) => zones.includes(z)), ...zones.filter((z) => !ordre.includes(z)).sort()];
}

/** Le nom d'une zone : celui du planning, sinon celui de l'appareil. */
function climatNomZone(vue, zone) {
  const nom = vue?.document?.zones?.[zone]?.name ?? vue?.document?.room_groups?.[zone]?.name;
  if (typeof nom === "string" && nom.trim()) return nom.trim();
  const etat = typeof entities !== "undefined" ? entities.get(zone) : null;
  if (etat && typeof nameOf === "function") return nameOf(etat);
  return String(zone).split(".").pop().replaceAll("_", " ");
}

/** La phrase « d'où vient la consigne » d'une zone : « planning », « coup de
 *  chaud jusqu'à 15 h 30 », « en pause jusqu'à demain à 6 h 15 »… */
function climatOrigine(vue, zone, maintenant = new Date()) {
  const z = vue?.state?.zones?.[zone];
  if (!z) return "";
  const fuseau = vue.time_zone;
  const src = z.source;
  let mot = climatLookup(CLIMAT_SOURCE, src) ?? String(src ?? "");
  if (src === "schedule" && z.owner?.type === "profile") {
    const p = (vue.document.profiles ?? []).find((x) => x.key === z.owner.profile_id);
    if (p) mot = `planning du profil « ${p.name} »`;
  }
  const jusqua = (iso) => ` ${climatJusqua(iso, maintenant, fuseau)}`;
  if (src === "boost" && z.forcing?.boost?.until) mot += jusqua(z.forcing.boost.until);
  if (src === "zone_pause") {
    const fins = (z.forcing?.pauses ?? []).filter((p) => !climatPauseManuelle(p)).map((p) => p.until);
    mot += fins.length && fins.every(Boolean) ? jusqua(fins.sort().pop()) : ", sans fin";
  }
  if (src === "global_pause") {
    const fin = vue.state.global?.paused_until;
    mot += fin ? jusqua(fin) : ", sans fin";
  }
  if (src === "manual") {
    const m = (z.forcing?.pauses ?? []).find(climatPauseManuelle);
    if (m?.until) mot += jusqua(m.until);
    else if (m?.manual?.policy === "until_resumed") mot += ", jusqu'à la reprise";
  }
  return mot;
}

/** « jusqu'à 15 h 30 », « jusqu'à demain à 6 h 15 » */
function climatJusqua(iso, maintenant = new Date(), fuseau = undefined) {
  const quand = climatQuand(iso, maintenant, fuseau);
  return quand.startsWith("à ") ? `jusqu'${quand}` : `jusqu'à ${quand.replace(/^le /, "")}`;
}

/** La raison de pause réservée au réglage manuel. */
const climatPauseManuelle = (p) => p?.pause_id === "climat.manual_adjustment";

/** Une zone a-t-elle un forçage à lever (coup de chaud, pause, réglage manuel) ? */
function climatForcee(zoneEtat) {
  const f = zoneEtat?.forcing;
  return Boolean(f && (f.boost || f.manual || (Array.isArray(f.pauses) && f.pauses.length)));
}

/** Les services qui ramènent une zone à son planning, dans l'ordre. */
function climatServicesReprise(zoneEtat) {
  const f = zoneEtat?.forcing ?? {};
  const out = [];
  if (f.boost) out.push(["cancel_boost", {}]);
  if (f.manual) out.push(["resume_automatic_control", {}]);
  if ((f.pauses ?? []).some((p) => !climatPauseManuelle(p))) out.push(["resume_zone", { resume_all: true }]);
  return out;
}

// ---------------------------------------------------------------- Données

const climat = {
  vue: null, // la dernière vue lue (GET /api/climat), ou null
  statut: 0, // le code de la dernière lecture (0 : jamais lue ; 503 : le planning ne tourne pas)
  lu: 0, // Date.now() de la dernière lecture
  enCours: null, // la lecture en cours (une promesse)
  minuterie: 0,
  abonnes: new Set(), // fonctions appelées après chaque lecture
  ui: null, // la fenêtre, une fois créée
  onglet: "maintenant",
  zone: null, // la zone choisie (onglets Semaine, Diagnostic)
  geste: null, // le geste rapide ouvert : { zone, quoi }
  message: null, // { texte, genre: "ok" | "alerte" } sous l'en-tête
};

/** Relit la vue (une seule lecture à la fois). Renvoie la vue, ou null. */
function climatCharger() {
  if (climat.enCours) return climat.enCours;
  if (typeof api !== "function") return Promise.resolve(null);
  climat.enCours = api("GET", "/api/climat")
    .then(({ status, data }) => {
      climat.statut = status;
      climat.lu = Date.now();
      climat.vue = status === 200 && data && typeof data === "object" && data.document ? data : null;
      return climat.vue;
    })
    .catch(() => {
      climat.statut = -1;
      return climat.vue;
    })
    .finally(() => {
      climat.enCours = null;
      for (const f of climat.abonnes) {
        try { f(climat.vue); } catch (err) { console.error("climat :", err); }
      }
    });
  return climat.enCours;
}

/** Relire bientôt (plusieurs changements d'affilée : une seule lecture). */
function climatRelireBientot(delai = 400) {
  if (!climat.lu && !climat.ui?.dialog.open && !climat.abonnes.size) return;
  clearTimeout(climat.minuterie);
  climat.minuterie = setTimeout(() => climatCharger(), delai);
}

/** app.js : un événement du hub. */
function climatEvenement(evenement) {
  if (evenement?.event_type === "climat_event") climatRelireBientot();
}

/** app.js : une entité a changé. Celles du planning, et les thermostats
 *  gérés (la température mesurée, l'écho d'un ordre), font relire la vue. */
function climatEtatChange(entityId) {
  if (typeof entityId !== "string") return;
  if (/^(sensor|select|switch)\.climat_/.test(entityId)) climatRelireBientot();
  else if (climat.vue?.document?.zones?.[entityId] && climat.ui?.dialog.open) climatRelireBientot(1500);
}

/**
 * Les modes d'une zone du planning, tels qu'une carte thermostat les propose : { mode, modes, pilote }.
 * Le préréglage « programme » de l'appareil (son programme interne) n'est jamais proposé. À sa
 * place, « programme » veut dire « suivre le planning du hub » : il n'apparaît que si le planning
 * pilote la zone pour de vrai (`zoneEtat` : son état dans `GET /api/climat`, ni en observation ni
 * désactivée), et il est le mode en cours tant que rien ne force la zone. La même règle que la
 * carte de Cadran (cadranPur.modesChauffage).
 */
function climatModesZone(prereglages, actuel, zoneEtat = null) {
  const reels = (Array.isArray(prereglages) ? prereglages : []).filter((m) => typeof m === "string" && m !== "programme");
  const pilote = Boolean(zoneEtat && zoneEtat.enabled !== false && zoneEtat.observe_only === false);
  const reel = typeof actuel === "string" && actuel !== "programme" ? actuel : null;
  return { mode: pilote && !climatForcee(zoneEtat) ? "programme" : reel, modes: pilote ? [...reels, "programme"] : reels, pilote };
}

/**
 * Les modes d'une carte thermostat de v3 / v4, d'après la dernière vue lue. Une entité hors du
 * planning (le ballon d'eau chaude) garde ses préréglages tels quels, « programme » compris :
 * c'est le sien. Tant que la vue n'a jamais été lue, on ne sait pas : « programme » est masqué.
 */
function climatModesCarte(entityId, prereglages, actuel) {
  const z = climat.vue?.state?.zones?.[entityId] ?? null;
  const geree = Boolean(z || climat.vue?.document?.zones?.[entityId]);
  if (!geree && climat.statut !== 0) {
    return { mode: typeof actuel === "string" ? actuel : null, modes: (Array.isArray(prereglages) ? prereglages : []).filter((m) => typeof m === "string"), pilote: false };
  }
  return climatModesZone(prereglages, actuel, z);
}

/** Une carte thermostat suit les lectures du planning : `f` après chaque lecture, et une première
 *  lecture si aucune n'a eu lieu. Renvoie de quoi se désabonner. */
function climatSuivreCarte(f) {
  climat.abonnes.add(f);
  if (climat.statut === 0 && !climat.enCours) climatCharger();
  return () => climat.abonnes.delete(f);
}

/** Le bouton « Programme » d'une carte : la zone reprend son planning (rien n'est envoyé à
 *  l'appareil d'ici, le moteur remet le bloc courant). { ok, erreur }. */
async function climatSuivrePlanning(entityId) {
  const z = climat.vue?.state?.zones?.[entityId] ?? null;
  if (!climatModesZone([], null, z).pilote) return { ok: false, erreur: "Le planning ne pilote pas cette zone." };
  for (const [service, data] of climatServicesReprise(z)) {
    const r = await climatAction(service, entityId, data);
    if (!r.ok) { await climatCharger(); return { ok: false, erreur: r.erreur }; }
  }
  await climatCharger();
  return { ok: true, erreur: "" };
}

/** Un service `climat.*` : { ok, statut, revision, erreur }. `revision` :
 *  la révision attendue (409 si elle a changé). */
async function climatAction(service, entityId = null, data = {}, revision = undefined) {
  const corps = { service, data };
  if (entityId) corps.entity_id = entityId;
  if (Number.isInteger(revision)) corps.expected_revision = revision;
  try {
    const { status, data: reponse } = await api("POST", "/api/climat/action", corps);
    const ok = status === 200 && reponse?.ok === true;
    return { ok, statut: status, revision: reponse?.revision, erreur: ok ? "" : climatErreur(status, reponse) };
  } catch (err) {
    return { ok: false, statut: 0, revision: undefined, erreur: `La maison ne répond pas (${err.message}).` };
  }
}

/** L'aperçu d'un service : { ok, vue: { document, weeks, zones, timeline }, erreur }. */
async function climatApercu(service, entityId = null, data = {}) {
  const corps = { service, data };
  if (entityId) corps.entity_id = entityId;
  try {
    const { status, data: reponse } = await api("POST", "/api/climat/preview", corps);
    return status === 200 ? { ok: true, vue: reponse, erreur: "" } : { ok: false, vue: null, erreur: climatErreur(status, reponse) };
  } catch (err) {
    return { ok: false, vue: null, erreur: `La maison ne répond pas (${err.message}).` };
  }
}

/** Le message d'un refus, en mots. */
function climatErreur(statut, reponse) {
  const detail = typeof reponse?.error === "string" ? reponse.error : "";
  if (statut === 409) return "Le planning a été modifié ailleurs pendant ce temps.";
  if (statut === 403) return "Ce compte ne peut pas faire ce changement.";
  if (statut === 503) return "Le planning du chauffage ne tourne pas sur ce hub.";
  return detail ? detail.charAt(0).toUpperCase() + detail.slice(1) : `Refusé par le hub (${statut}).`;
}

/** Ce compte peut-il modifier les plannings (comme les automatisations) ? */
const climatPeutEditer = () => typeof account === "object" && account?.permissions?.automations === true;

// ---------------------------------------------------------------- Petits éléments partagés

/** Un groupe de choix (un seul pressé) : [{ valeur, texte }] ; `choisir(valeur)`. */
function climatChoix(options, valeur, choisir, etiquette = "") {
  const groupe = el("div", { class: "climat-choix-groupe flex flex-wrap gap-1.5", role: "group", ...(etiquette && { "aria-label": etiquette }) });
  for (const o of options) {
    const b = el("button", {
      type: "button",
      class: "climat-choix min-h-11 px-3.5 rounded-full border border-line bg-card text-courant text-text-2 font-medium aria-pressed:bg-accent aria-pressed:border-accent aria-pressed:text-accent-ink disabled:opacity-50",
      "aria-pressed": String(o.valeur === valeur),
      text: o.texte,
    });
    if (o.titre) b.title = o.titre;
    if (o.desactive) b.disabled = true;
    b.addEventListener("click", () => choisir(o.valeur));
    groupe.append(b);
  }
  return groupe;
}

/** Une pastille d'état : genre ok, attente, alerte ou neutre. */
function climatPastille(texte, genre = "neutre") {
  return el("span", { class: `climat-pastille inline-flex items-center gap-1 py-0.5 px-2.5 rounded-full text-legende font-semibold ${climatLookup(CLIMAT_PASTILLE, genre) ?? CLIMAT_PASTILLE.neutre}`, text: texte });
}

/** Un panneau de la fenêtre (une carte dans la carte). */
function climatPanneau(...enfants) {
  return el("section", { class: "climat-panneau grid gap-3 p-4 rounded-panneau bg-card-2/60 border border-line min-w-0" }, ...enfants);
}

/** Le titre d'un panneau, avec des éléments à droite. */
function climatTitre(texte, ...droite) {
  return el("div", { class: "flex flex-wrap items-center justify-between gap-2" },
    el("h3", { class: "m-0 font-titre text-moyen font-semibold text-text", text: texte }), ...droite);
}

/** Un bouton de la fenêtre (ghost / primary du tableau de bord). */
function climatBouton(texte, onClick, genre = "secondaire", attrs = {}) {
  const classes = { principal: "primary min-h-11 px-4 rounded-champ", secondaire: "ghost min-h-11 px-4 rounded-champ", danger: "ghost danger min-h-11 px-4 rounded-champ" };
  const b = el("button", { type: "button", class: classes[genre] ?? classes.secondaire, text: texte, ...attrs });
  if (onClick) b.addEventListener("click", onClick);
  return b;
}

/** La frise d'une journée : les tranches côte à côte sur 24 h, le moment
 *  présent marqué (`maintenant` en minutes, ou null). Lecture seule. */
function climatFrise(segments, presets = [], maintenant = null, etiquette = "") {
  const frise = el("div", { class: "climat-frise relative h-7 rounded-trait overflow-hidden bg-card-2 flex", role: "img", "aria-label": etiquette || climatFriseMots(segments, presets) });
  for (const s of segments) {
    const teinte = climatTeinte(s.intent, presets);
    const part = el("span", {
      class: `climat-tranche relative min-w-0 overflow-hidden whitespace-nowrap text-ellipsis text-legende font-semibold px-1 leading-7 border-r border-card ${CLIMAT_TEINTE[teinte]}${s.herite ? " opacity-60" : ""}`,
      title: `${climatHm(s.a)} – ${s.b === 1440 ? "24:00" : climatHm(s.b)} · ${climatTexteConsigne(s.intent, presets)}${s.herite ? " (depuis la veille)" : ""}`,
      "data-teinte": teinte,
    });
    part.style.width = `${((s.b - s.a) / 1440) * 100}%`;
    if (s.b - s.a >= 120) part.textContent = climatTexteConsigne(s.intent, presets);
    frise.append(part);
  }
  if (maintenant !== null) {
    const trait = el("span", { class: "climat-maintenant absolute top-0 bottom-0 w-0.5 bg-text pointer-events-none", "aria-hidden": "true" });
    trait.style.left = `${(maintenant / 1440) * 100}%`;
    frise.append(trait);
  }
  return frise;
}

/** La frise en mots, pour les lecteurs d'écran. */
function climatFriseMots(segments, presets = []) {
  if (!segments.length) return "Aucune tranche.";
  return segments.filter((s) => !s.herite).map((s) => `${climatHeureMots(s.a)} : ${climatTexteConsigne(s.intent, presets)}`).join(", ") || "La journée garde la tranche de la veille.";
}

/** Les graduations 0 h, 6 h, 12 h, 18 h, 24 h sous une frise. */
function climatGraduations() {
  return el("div", { class: "climat-graduations flex justify-between text-micro text-muted tabular-nums", "aria-hidden": "true" },
    ...["0 h", "6 h", "12 h", "18 h", "24 h"].map((t) => el("span", { text: t })));
}

// ---------------------------------------------------------------- La fenêtre

// Les onglets : { id, nom, rendre(boite, vue), visible(vue) }. Les autres
// fichiers en ajoutent par `climatOnglet`.
const CLIMAT_ONGLETS = [];

/** Ajoute (ou remplace) un onglet de la fenêtre. `rang` : sa place. */
function climatOnglet(onglet) {
  const i = CLIMAT_ONGLETS.findIndex((o) => o.id === onglet.id);
  if (i >= 0) CLIMAT_ONGLETS.splice(i, 1);
  CLIMAT_ONGLETS.push(onglet);
  CLIMAT_ONGLETS.sort((a, b) => (a.rang ?? 50) - (b.rang ?? 50));
}

/** La fenêtre, créée une fois. */
function climatFenetre() {
  if (climat.ui) return climat.ui;
  const dialog = el("dialog", {
    id: "climat",
    class: "fenetre history-dialog climat-fenetre border-0 rounded-fenetre bg-card text-text shadow-flottant p-0 open:flex open:flex-col overflow-hidden [width:min(1120px,_calc(100vw_-_2rem))] [height:calc(100dvh_-_2rem)] [max-height:calc(100dvh_-_2rem)] max-w-none max-sm:[width:100vw] max-sm:[height:100dvh] max-sm:[max-height:100dvh] max-sm:rounded-none max-sm:m-0 [&::backdrop]:[background:rgb(14_20_32_/_0.45)] [&::backdrop]:[backdrop-filter:blur(3px)]",
    "aria-labelledby": "climat-titre",
  });
  const entete = el("div", { class: "climat-entete flex-none px-5 pt-4 max-sm:px-4 max-sm:[padding-top:max(1rem,_env(safe-area-inset-top,_0px))]" });
  const onglets = el("nav", { class: "climat-onglets flex-none flex gap-1 px-5 pb-3 overflow-x-auto [scrollbar-width:none] max-sm:px-4", "aria-label": "Rubriques du planning" });
  const message = el("p", { class: "climat-message flex-none mx-5 mb-2 mt-0 py-2 px-3 rounded-champ text-corps font-medium max-sm:mx-4", role: "status", hidden: "" });
  const corps = el("div", { class: "climat-corps flex-1 min-h-0 overflow-y-auto overscroll-contain px-5 pb-6 max-sm:px-4 max-sm:[padding-bottom:max(1.5rem,_env(safe-area-inset-bottom,_0px))]" });
  dialog.append(entete, onglets, message, corps);
  document.body.append(dialog);
  // Un éditeur avec des changements non enregistrés demande avant de fermer.
  fenetreGarde(dialog, () => CLIMAT_ONGLETS.some((o) => typeof o.modifie === "function" && o.modifie()));
  dialog.addEventListener("close", () => {
    climat.abonnes.delete(climatRendreSiOuvert);
    climat.geste = null;
    for (const o of CLIMAT_ONGLETS) if (typeof o.fermer === "function") o.fermer();
  });
  climat.ui = { dialog, entete, onglets, message, corps };
  return climat.ui;
}

/** Ouvre le planning. `onglet` : « maintenant », « semaine »… ; `zone` : la
 *  zone à montrer. */
async function climatOuvrir(onglet = "maintenant", zone = null) {
  const ui = climatFenetre();
  if (CLIMAT_ONGLETS.some((o) => o.id === onglet)) climat.onglet = onglet;
  if (zone) climat.zone = zone;
  climat.message = null;
  climat.abonnes.add(climatRendreSiOuvert);
  climatRendre();
  ouvrirFenetre(ui.dialog, false);
  await climatCharger();
}

function climatRendreSiOuvert() {
  if (climat.ui?.dialog.open) climatRendre();
}

/** Change d'onglet (en demandant si l'éditeur a des changements). */
async function climatAllerA(onglet, zone = null) {
  const actuel = CLIMAT_ONGLETS.find((o) => o.id === climat.onglet);
  if (onglet !== climat.onglet && typeof actuel?.modifie === "function" && actuel.modifie()) {
    if (!(await abandonnerChangements())) return;
    actuel.abandonner?.();
  }
  climat.onglet = onglet;
  if (zone) climat.zone = zone;
  climat.message = null;
  climat.geste = null;
  climatRendre();
  climat.ui.corps.scrollTop = 0;
}

/** Un message sous l'en-tête : `genre` ok ou alerte ; vide l'efface. */
function climatDire(texte, genre = "ok") {
  climat.message = texte ? { texte, genre } : null;
  if (!climat.ui) return;
  const p = climat.ui.message;
  p.hidden = !texte;
  p.textContent = texte || "";
  p.className = `climat-message flex-none mx-5 mb-2 mt-0 py-2 px-3 rounded-champ text-corps font-medium max-sm:mx-4 ${genre === "alerte" ? "bg-alert-soft text-alert-ink" : "bg-ok-soft text-text"}`;
}

/** Redessine l'en-tête, les onglets et l'onglet ouvert. */
function climatRendre() {
  const ui = climatFenetre();
  const vue = climat.vue;
  const fermer = () => fenetreFermer(ui.dialog);
  ui.entete.replaceChildren(fenetreEntete("Planning du chauffage", climatSousTitre(vue), fermer, "climat-titre"));
  const visibles = CLIMAT_ONGLETS.filter((o) => !o.visible || (vue && o.visible(vue)));
  if (!visibles.some((o) => o.id === climat.onglet)) climat.onglet = visibles[0]?.id ?? "maintenant";
  swap(ui.onglets, ...visibles.map((o) => {
    const b = el("button", {
      type: "button",
      class: "climat-onglet flex-none min-h-11 px-4 rounded-full border-0 bg-transparent text-courant font-medium text-text-2 hover:bg-card-2 aria-[current=page]:bg-accent aria-[current=page]:text-accent-ink",
      text: o.nom,
      ...(o.id === climat.onglet && { "aria-current": "page" }),
    });
    b.addEventListener("click", () => climatAllerA(o.id));
    return b;
  }));
  climatDire(climat.message?.texte ?? "", climat.message?.genre);
  if (!vue) {
    ui.corps.replaceChildren(climat.statut === 0
      ? el("p", { class: "text-muted py-8 text-center", text: "Lecture du planning…" })
      : etatVide(ICONS.flame, climat.statut === 503
        ? "Le planning du chauffage ne tourne pas sur ce hub."
        : climat.statut === 403 ? "Ce compte ne peut pas voir le planning du chauffage." : "Le planning du chauffage n'a pas pu être lu.",
      { texte: "Réessayer", onClick: () => climatCharger() }));
    return;
  }
  const onglet = visibles.find((o) => o.id === climat.onglet);
  // L'onglet garde ce qui est en cours (un champ, le défilement) : il sait se mettre à jour.
  const haut = ui.corps.scrollTop;
  const actif = document.activeElement;
  const garde = actif && ui.corps.contains(actif) && actif.matches("input, select, textarea") ? actif : null;
  if (garde && onglet?.garderSaisie) return;
  onglet?.rendre(ui.corps, vue);
  ui.corps.scrollTop = haut;
}

/** Sous le titre : « 2 zones · mode Normal · planning en marche ». */
function climatSousTitre(vue) {
  if (!vue) return "";
  const n = climatZonesDe(vue).length;
  const g = vue.state?.global ?? {};
  const mots = [n ? `${n} zone${n > 1 ? "s" : ""}` : "aucune zone"];
  mots.push(`mode ${climatNomSelection(g.selection)}`);
  mots.push(g.mode === "paused" ? "planning en pause" : "planning en marche");
  return mots.join(" · ");
}

/** « Défaut » → « Normal » (le mot de l'écran) ; « Manuel » reste. */
const climatNomSelection = (s) => (s === "Défaut" || !s ? "Normal" : s);

// ---------------------------------------------------------------- Onglet « Maintenant »

/** L'onglet « Maintenant » : la maison, puis une carte par zone. */
function climatRendreMaintenant(boite, vue) {
  const zones = climatZonesDe(vue);
  const maintenant = new Date();
  const contenu = [climatPanneauMaison(vue, maintenant)];
  if (!zones.length) {
    contenu.push(etatVide(ICONS.flame, "Aucun thermostat n'est encore suivi par le planning.",
      climatPeutEditer() ? { texte: "Ajouter un thermostat", onClick: () => climatAllerA("pieces") } : null));
  }
  const grille = el("div", { class: "grid gap-3 [grid-template-columns:repeat(auto-fill,_minmax(min(100%,_330px),_1fr))]" },
    ...zones.map((z) => climatCarteZone(vue, z, maintenant)));
  if (zones.length) contenu.push(grille);
  const prochains = climatProchains(vue, maintenant);
  if (prochains) contenu.push(prochains);
  boite.replaceChildren(el("div", { class: "climat-maintenant-vue grid gap-4" }, ...contenu));
}

/** Le panneau de la maison : son mode, la pause du planning. */
function climatPanneauMaison(vue, maintenant) {
  const g = vue.state.global ?? {};
  const modes = vue.document.modes ?? [];
  const options = [{ valeur: "Défaut", texte: "Normal" }, ...modes.map((m) => ({ valeur: m.name, texte: m.name }))];
  const selection = g.selection === "Manuel" ? "Manuel" : g.selection ?? "Défaut";
  if (selection === "Manuel") options.push({ valeur: "Manuel", texte: "Sur mesure", titre: "Des pièces suivent un autre profil que le mode", desactive: true });
  const choix = climatChoix(options, selection, (valeur) => climatGeste("set_mode", null, { mode: valeur }, `Mode « ${climatNomSelection(valeur)} » choisi.`), "Mode de la maison");
  const enPause = g.mode === "paused";
  const pause = el("div", { class: "grid gap-2" });
  if (enPause) {
    pause.append(el("p", { class: "m-0 text-corps text-text-2", text: g.paused_until ? `Le planning est en pause ${climatJusqua(g.paused_until, maintenant, vue.time_zone)}. Les appareils gardent leur réglage.` : "Le planning est arrêté : les appareils gardent leur réglage." }),
      el("div", { class: "flex flex-wrap gap-2" }, climatBouton("Reprendre le planning", () => climatGeste("resume", null, {}, "Le planning reprend."), "principal")));
  } else {
    const durees = [[60, "1 h"], [180, "3 h"], [720, "12 h"], [null, "Sans fin"]];
    pause.append(el("p", { class: "m-0 text-corps text-text-2", text: "Mettre tout le planning en pause : plus aucun ordre ne part, les appareils gardent leur réglage." }),
      el("div", { class: "flex flex-wrap gap-2" }, ...durees.map(([m, t]) => climatBouton(`Pause ${t === "Sans fin" ? "sans fin" : t}`,
        () => climatGeste("pause", null, m ? { duration_minutes: m } : {}, m ? `Planning en pause pour ${t}.` : "Planning arrêté jusqu'à la reprise.")))));
  }
  return climatPanneau(
    climatTitre("La maison", climatPastille(enPause ? "Planning en pause" : "Planning en marche", enPause ? "attente" : "ok")),
    el("div", { class: "grid gap-2" }, el("span", { class: "text-petit font-semibold text-muted uppercase tracking-wide", text: "Mode de la maison" }), choix,
      modes.length ? null : el("p", { class: "m-0 text-petit text-muted", text: "Un mode (Jour, Vacances…) se crée dans l'onglet « Modes »." })),
    pause,
  );
}

/** La carte d'une zone : la consigne, son origine, la suite, l'envoi, les gestes. */
function climatCarteZone(vue, zone, maintenant) {
  const z = vue.state.zones?.[zone] ?? {};
  const doc = vue.document.zones?.[zone] ?? {};
  const presets = vue.document.block_presets ?? [];
  const fuseau = vue.time_zone;
  const appareil = typeof entities !== "undefined" ? entities.get(zone) : null;
  const mesure = appareil?.attributes?.current_temperature;
  const teinte = climatTeinte(z.intent, presets);
  const carte = el("article", { class: "climat-zone grid gap-3 p-4 rounded-carte bg-card border border-line shadow-carte min-w-0", "data-zone": zone, "aria-label": climatNomZone(vue, zone) });
  const pastilles = el("div", { class: "flex flex-wrap gap-1.5" });
  if (z.observe_only) pastilles.append(climatPastille("Observation", "neutre"));
  if (z.enabled === false) pastilles.append(climatPastille("Désactivée", "neutre"));
  if (z.forcing?.boost) pastilles.append(climatPastille("Coup de chaud", "attente"));
  if (z.forcing?.manual) pastilles.append(climatPastille("Manuel", "attente"));
  carte.append(el("div", { class: "flex items-start justify-between gap-3" },
    el("div", { class: "min-w-0" },
      el("h3", { class: "m-0 font-titre text-moyen font-semibold text-text [overflow-wrap:anywhere]", text: climatNomZone(vue, zone) }),
      el("p", { class: "m-0 text-petit text-muted", text: climatFini(mesure) ? `il fait ${climatDegres(mesure)}` : "température inconnue" })),
    pastilles));
  // La consigne en grand, et d'où elle vient.
  carte.append(el("div", { class: "flex items-baseline flex-wrap gap-x-3 gap-y-1" },
    el("span", { class: `climat-consigne inline-flex items-center px-3 py-1 rounded-champ font-titre text-titre-l font-semibold leading-tight ${CLIMAT_TEINTE[teinte]}`, text: z.intent ? climatTexteConsigne(z.intent, presets) : "—" }),
    el("span", { class: "text-corps text-text-2", text: climatOrigine(vue, zone, maintenant) })));
  if (z.error) carte.append(el("p", { class: "m-0 text-petit font-semibold text-alert-ink", text: z.error }));
  // Ensuite.
  if (z.next) {
    carte.append(el("p", { class: "climat-ensuite m-0 text-corps text-text" },
      "Ensuite ", el("strong", { text: climatTexteConsigne(z.next.intent, presets) }), ` ${climatQuand(z.next.target_when ?? z.next.when, maintenant, fuseau)}`,
      z.next.target_when ? el("span", { class: "text-muted", text: ` (préchauffage dès ${climatHeureMots(climatMinutesDe(new Date(z.next.when), fuseau))})` }) : ""));
  }
  // La journée.
  const semaine = vue.weeks?.[zone];
  const jour = climatJourDe(maintenant, fuseau);
  if (semaine && !semaine.pause) {
    const segs = climatSegments(semaine[jour] ?? [], climatVeille(semaine, jour));
    carte.append(el("div", { class: "grid gap-1" }, climatFrise(segs, presets, climatMinutesDe(maintenant, fuseau), `Aujourd'hui : ${climatFriseMots(segs, presets)}`), climatGraduations()));
  } else if (semaine?.pause) {
    carte.append(el("p", { class: "m-0 text-petit text-muted", text: semaine.pause === "turn_off" ? "Le mode met cette zone à l'arrêt." : "Le mode met cette zone en pause." }));
  }
  // L'envoi.
  const envoi = z.delivery ?? {};
  const [mot, genre] = climatLookup(CLIMAT_ENVOI, envoi.status) ?? [String(envoi.status ?? "—"), "neutre"];
  const ligneEnvoi = el("div", { class: "flex flex-wrap items-center gap-2 text-petit text-text-2" }, el("span", { text: "Envoi :" }), climatPastille(mot, genre));
  if (z.observe_only && Array.isArray(envoi.would_send) && envoi.would_send.length) {
    ligneEnvoi.append(el("span", { class: "text-muted", text: `serait envoyé : ${envoi.would_send.map(climatOrdreMots).join(", ")}` }));
  } else if (z.observe_only) {
    ligneEnvoi.append(el("span", { class: "text-muted", text: "rien ne serait envoyé (l'appareil y est déjà)" }));
  }
  if (envoi.last_error) ligneEnvoi.append(el("span", { class: "text-alert-ink", text: envoi.last_error }));
  carte.append(ligneEnvoi);
  // Les gestes.
  carte.append(climatGestesZone(vue, zone, z));
  if (climat.geste?.zone === zone) carte.append(climatFeuilleGeste(vue, zone, climat.geste.quoi));
  return carte;
}

/** « préréglage confort », « 21° », « mode chauffe » : un ordre qui serait envoyé. */
function climatOrdreMots(ordre) {
  const d = ordre?.data ?? {};
  switch (ordre?.service) {
    case "climate.set_preset_mode": return `préréglage ${climatNomPrereglage(d.preset_mode).toLowerCase()}`;
    case "climate.set_temperature": return climatFini(d.temperature) ? climatDegres(d.temperature) : `${climatNombre.format(d.target_temp_low)}–${climatDegres(d.target_temp_high)}`;
    case "climate.set_hvac_mode": return `mode ${climatNomModeCvc(d.hvac_mode).toLowerCase()}`;
    case "climate.turn_off": return "arrêt";
    case "climate.turn_on": return "mise en marche";
    default: return String(ordre?.service ?? "?").replace(/^climate\./, "");
  }
}

/** Les boutons de geste d'une zone. */
function climatGestesZone(vue, zone, z) {
  const barre = el("div", { class: "climat-gestes flex flex-wrap gap-2" });
  const ouvrir = (quoi) => () => {
    climat.geste = climat.geste?.zone === zone && climat.geste.quoi === quoi ? null : { zone, quoi };
    climatRendre();
    climat.ui.corps.querySelector(`[data-zone="${CSS.escape(zone)}"] .climat-feuille input, [data-zone="${CSS.escape(zone)}"] .climat-feuille .primary`)?.focus();
  };
  const presse = (quoi) => ({ "aria-expanded": String(climat.geste?.zone === zone && climat.geste.quoi === quoi) });
  if (climatForcee(z)) barre.append(climatBouton("Reprendre le planning", () => climatReprendre(zone, z), "principal"));
  if (!z.forcing?.boost && !(z.forcing?.pauses ?? []).some((p) => !climatPauseManuelle(p))) barre.append(climatBouton("Coup de chaud", ouvrir("boost"), "secondaire", presse("boost")));
  if (!(z.forcing?.pauses ?? []).some((p) => !climatPauseManuelle(p))) barre.append(climatBouton("Pause", ouvrir("pause"), "secondaire", presse("pause")));
  if (!z.forcing?.manual) barre.append(climatBouton("Je règle moi-même", ouvrir("manuel"), "secondaire", presse("manuel")));
  barre.append(climatBouton("Semaine", () => climatAllerA("semaine", zone), "secondaire", { "aria-label": `La semaine de ${climatNomZone(vue, zone)}` }));
  return barre;
}

/** Lever les forçages d'une zone, dans l'ordre. */
async function climatReprendre(zone, z) {
  for (const [service, data] of climatServicesReprise(z)) {
    const r = await climatAction(service, zone, data);
    if (!r.ok) { climatDire(r.erreur, "alerte"); await climatCharger(); return; }
  }
  climatDire(`${climatNomZone(climat.vue, zone)} reprend son planning.`);
  await climatCharger();
}

/** Un geste du quotidien : le service, puis la vue relue. */
async function climatGeste(service, zone, data, reussite) {
  const r = await climatAction(service, zone, data);
  climat.geste = null;
  climatDire(r.ok ? reussite : r.erreur, r.ok ? "ok" : "alerte");
  await climatCharger();
  return r.ok;
}

/** La feuille d'un geste (sous la carte) : coup de chaud, pause, manuel. */
function climatFeuilleGeste(vue, zone, quoi) {
  const caps = climatCapacites(vue.capabilities?.[zone]);
  const z = vue.state.zones?.[zone] ?? {};
  const feuille = el("div", { class: "climat-feuille grid gap-3 p-3.5 rounded-panneau bg-card-2 border border-line" });
  const nom = climatNomZone(vue, zone);
  const duree = { valeur: quoi === "boost" ? 60 : quoi === "pause" ? 180 : 120 };
  const choixDuree = (options) => {
    const box = el("div", { class: "grid gap-1.5" }, el("span", { class: "text-petit font-semibold text-muted", text: "Pendant" }));
    const dessiner = () => box.replaceChildren(box.firstChild, climatChoix(options, duree.valeur, (v) => { duree.valeur = v; dessiner(); }, "Durée"));
    dessiner();
    return box;
  };
  const annuler = climatBouton("Annuler", () => { climat.geste = null; climatRendre(); });
  if (quoi === "boost") {
    feuille.append(el("p", { class: "m-0 text-corps text-text-2", text: `Plus chaud tout de suite dans ${nom}, puis retour au planning.` }));
    feuille.append(choixDuree([30, 60, 120, 180].map((m) => ({ valeur: m, texte: climatDuree(m) }))));
    const consigne = climatChampConsigne(caps, z, "boost");
    feuille.append(consigne.noeud);
    feuille.append(el("div", { class: "flex flex-wrap justify-end gap-2" }, annuler, climatBouton("Lancer le coup de chaud", async () => {
      const valeur = consigne.lire();
      if (valeur.erreur) { champErreur(consigne.champ, valeur.erreur); return; }
      await climatGeste("boost", zone, { duration_minutes: duree.valeur, ...valeur.data }, `Coup de chaud dans ${nom} pour ${climatDuree(duree.valeur)}.`);
    }, "principal")));
  } else if (quoi === "pause") {
    feuille.append(el("p", { class: "m-0 text-corps text-text-2", text: `Le planning n'envoie plus rien à ${nom} pendant la pause.` }));
    const options = [{ valeur: 60, texte: "1 h" }, { valeur: 180, texte: "3 h" }, { valeur: "suite", texte: "Jusqu'à la prochaine tranche", desactive: !z.next }, { valeur: "fin", texte: "Sans fin" }];
    feuille.append(choixDuree(options));
    const couper = el("input", { type: "checkbox" });
    if (caps.arret) feuille.append(el("label", { class: "check flex items-center gap-2 text-corps text-text min-h-11" }, couper, "Couper le chauffage pendant la pause"));
    feuille.append(el("div", { class: "flex flex-wrap justify-end gap-2" }, annuler, climatBouton("Mettre en pause", async () => {
      const data = { action: couper.checked ? "turn_off" : "none" };
      if (duree.valeur === "suite") data.until_next_block = true;
      else if (typeof duree.valeur === "number") data.duration_minutes = duree.valeur;
      await climatGeste("pause_zone", zone, data, `${nom} en pause.`);
    }, "principal")));
  } else if (quoi === "manuel") {
    feuille.append(el("p", { class: "m-0 text-corps text-text-2", text: `Le planning laisse ${nom} tranquille : tu règles l'appareil toi-même (ici ou sur le thermostat).` }));
    duree.valeur = "suite";
    feuille.append(choixDuree([{ valeur: "suite", texte: "Jusqu'à la prochaine tranche", desactive: !z.next }, { valeur: 120, texte: "2 h" }, { valeur: 240, texte: "4 h" }, { valeur: "reprise", texte: "Jusqu'à ce que je reprenne" }]));
    const consigne = climatChampConsigne(caps, z, "manuel");
    feuille.append(consigne.noeud);
    feuille.append(el("div", { class: "flex flex-wrap justify-end gap-2" }, annuler, climatBouton("Passer en manuel", async () => {
      const valeur = consigne.lire();
      if (valeur.erreur) { champErreur(consigne.champ, valeur.erreur); return; }
      const data = duree.valeur === "suite" ? { policy: "until_next_block" } : duree.valeur === "reprise" ? { policy: "until_resumed" } : { policy: "for_duration", duration_minutes: duree.valeur };
      const ok = await climatGeste("enter_manual_adjustment", zone, data, `${nom} en réglage manuel.`);
      // Puis la consigne voulue, un ordre ponctuel (rien n'est enregistré dans le planning).
      if (ok && valeur.data && Object.keys(valeur.data).length) {
        const service = "temperature" in valeur.data ? "set_temperature" : null;
        if (service) await climatGeste(service, zone, valeur.data, `${nom} en réglage manuel, à ${climatDegres(valeur.data.temperature)}.`);
      }
    }, "principal")));
  }
  return feuille;
}

/** Le champ de consigne d'un geste : degrés (pas à pas) ou préréglage,
 *  selon l'appareil. `lire()` → { data, erreur }. */
function climatChampConsigne(caps, z, pour) {
  const noeud = el("div", { class: "grid gap-1.5" });
  const reponse = { noeud, champ: null, lire: () => ({ data: {}, erreur: "" }) };
  const actuel = z.intent;
  const prereglages = caps.prereglages;
  const boostPreset = prereglages.find((p) => ["boost", "confort", "comfort"].includes(p.toLowerCase()));
  // Un appareil qui ne sait que des préréglages (Somfy) : le choix d'un préréglage.
  if (pour === "boost" && prereglages.length && (!caps.degres || boostPreset)) {
    const etat = { valeur: boostPreset ?? prereglages[0] };
    const options = prereglages.map((p) => ({ valeur: p, texte: climatNomPrereglage(p) }));
    if (caps.degres) options.push({ valeur: "__degres", texte: "Une température" });
    const degres = climatChampDegres(caps, Math.min(caps.max, Math.max(caps.min, (climatFini(actuel?.temperature) ? actuel.temperature : 19) + 2)));
    const dessiner = () => noeud.replaceChildren(el("span", { class: "text-petit font-semibold text-muted", text: "Réglage" }),
      climatChoix(options, etat.valeur, (v) => { etat.valeur = v; dessiner(); }, "Réglage du coup de chaud"),
      etat.valeur === "__degres" ? degres.noeud : "");
    dessiner();
    reponse.champ = degres.champ;
    reponse.lire = () => (etat.valeur === "__degres" ? degres.lire() : { data: { preset_mode: etat.valeur }, erreur: "" });
    return reponse;
  }
  if (!caps.degres) {
    noeud.hidden = true;
    reponse.lire = () => (pour === "boost" ? { data: {}, erreur: "Cet appareil n'a ni consigne ni préréglage." } : { data: {}, erreur: "" });
    return reponse;
  }
  const depart = climatFini(actuel?.temperature) ? actuel.temperature : 19;
  const degres = climatChampDegres(caps, pour === "boost" ? Math.min(caps.max, depart + 2) : depart, pour === "manuel");
  noeud.append(el("span", { class: "text-petit font-semibold text-muted", text: pour === "boost" ? "Température" : "Température (facultatif)" }), degres.noeud);
  reponse.champ = degres.champ;
  reponse.lire = degres.lire;
  return reponse;
}

/** Un champ de degrés avec − et + (un pas de l'appareil à chaque toucher). */
function climatChampDegres(caps, valeur, facultatif = false) {
  const champ = el("input", { type: "number", inputmode: "decimal", step: String(caps.pas), min: String(caps.min), max: String(caps.max), class: "w-24 min-h-11 text-center tabular-nums rounded-champ", "aria-label": "Température en degrés", ...(!facultatif && { value: String(valeur) }) });
  if (facultatif) champ.placeholder = climatNombre.format(valeur);
  const pas = (sens) => () => {
    const v = Number(String(champ.value || champ.placeholder).replace(",", "."));
    const n = Math.min(caps.max, Math.max(caps.min, Math.round(((climatFini(v) ? v : valeur) + sens * caps.pas) / caps.pas) * caps.pas));
    champ.value = String(Math.round(n * 100) / 100);
    champErreur(champ);
  };
  const bouton = (texte, sens, nom) => el("button", { type: "button", class: "ghost w-11 h-11 p-0 rounded-full text-grand leading-none", "aria-label": nom, text: texte });
  const moins = bouton("−", -1, "Un pas de moins"), plus = bouton("+", 1, "Un pas de plus");
  moins.addEventListener("click", pas(-1));
  plus.addEventListener("click", pas(1));
  const noeud = el("div", { class: "flex items-center gap-2" }, moins, champ, el("span", { class: "text-courant text-text-2", text: "°C" }), plus);
  return {
    noeud,
    champ,
    lire() {
      const brut = String(champ.value).trim().replace(",", ".");
      if (!brut && facultatif) return { data: {}, erreur: "" };
      const t = Number(brut);
      const probleme = climatProblemeConsigne(t, caps);
      return probleme ? { data: {}, erreur: probleme } : { data: { temperature: t }, erreur: "" };
    },
  };
}

/** Les prochains changements de toutes les zones (la chronologie). */
function climatProchains(vue, maintenant) {
  const presets = vue.document.block_presets ?? [];
  const liste = (Array.isArray(vue.timeline) ? vue.timeline : []).slice(0, 8);
  if (!liste.length) return null;
  return climatPanneau(climatTitre("Prochains changements"),
    el("ol", { class: "m-0 p-0 list-none grid gap-1" }, ...liste.map((o) => {
      const li = el("li", { class: "flex flex-wrap items-center gap-x-3 gap-y-0.5 py-1.5 border-b border-line last:border-0 text-corps" },
        el("span", { class: "min-w-32 tabular-nums text-text-2", text: climatQuand(o.target_when ?? o.when, maintenant, vue.time_zone).replace(/^à /, "") }),
        el("span", { class: "font-semibold text-text", text: climatNomZone(vue, o.zone) }),
        el("span", { class: `inline-flex px-2 rounded-trait text-petit font-semibold ${CLIMAT_TEINTE[climatTeinte(o.intent, presets)]}`, text: climatTexteConsigne(o.intent, presets) }));
      if (o.target_when) li.append(el("span", { class: "text-petit text-muted", text: `préchauffage dès ${climatHeureMots(climatMinutesDe(new Date(o.when), vue.time_zone))}` }));
      return li;
    })));
}

climatOnglet({ id: "maintenant", nom: "Maintenant", rang: 10, rendre: climatRendreMaintenant });

// ---------------------------------------------------------------- Entrées du tableau de bord

/** Le bouton « Chauffage » de l'en-tête du tableau complet : montré quand le
 *  planning tourne et que ce compte peut le lire. */
function climatPreparerEntrees() {
  const bouton = typeof document.getElementById === "function" ? document.getElementById("open-climat") : null;
  if (!bouton || bouton.dataset.pret) return;
  bouton.dataset.pret = "1";
  bouton.addEventListener("click", () => climatOuvrir());
  climat.abonnes.add(() => { bouton.hidden = !climat.vue; });
  climatCharger();
}
