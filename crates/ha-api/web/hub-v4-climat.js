// Accueils v3 et v4 — le planning du chauffage en une rangée (étape 107).
//
// Sous les zones de la section « Chauffage » de l'accueil, une rangée dit
// l'essentiel du planning (« mode Normal · ensuite Éco à 21 h 30 », « en pause
// jusqu'à 15 h », « Salon : coup de chaud jusqu'à 15 h ») et ouvre sa fenêtre
// (climat.js). hub-v3.js l'ajoute (`hubClimatEntree`) ; rien tant que le
// planning ne tourne pas ou n'a pas de zone.
//
// Rien ne s'exécute au chargement : des déclarations seulement (les essais
// chargent ce fichier sans page, tests/hub-v4-climat.test.mjs).
"use strict";

// L'accueil suit-il déjà les lectures du planning ? A-t-il demandé la première ?
const hubClimatSuivi = { abonne: false, demande: false };

/** Le résumé du planning pour l'accueil : { titre, texte, mots } (`mots` : la
 *  phrase entière, pour les lecteurs d'écran), ou null (planning pas encore lu).
 *  Sans zone, l'entrée reste là : c'est par elle qu'on ajoute la première. Pur : la vue (`GET /api/climat`) et l'instant suffisent. */
function hubClimatResume(vue, maintenant = new Date()) {
  if (!vue || typeof vue !== "object" || !vue.document || !vue.state) return null;
  const zones = climatZonesDe(vue);
  if (!zones.length) {
    const texte = "aucun thermostat suivi · ouvrir pour en ajouter un";
    return { titre: "Planning", texte, mots: `Planning du chauffage : ${texte}.` };
  }
  const g = vue.state.global ?? {};
  const etats = vue.state.zones ?? {};
  const fuseau = vue.time_zone;
  const parts = [];
  let titre = "Planning";
  if (g.mode === "paused") {
    titre = "Planning en pause";
    parts.push(g.paused_until ? climatJusqua(g.paused_until, maintenant, fuseau) : "jusqu'à la reprise");
  } else {
    parts.push(g.selection === "Manuel" ? "mode sur mesure" : `mode ${climatNomSelection(g.selection)}`);
    // Une zone forcée (coup de chaud, pause, réglage manuel) passe avant la suite du planning.
    const forcees = zones.filter((z) => climatForcee(etats[z]) || ["boost", "zone_pause", "manual"].includes(etats[z]?.source));
    if (forcees.length) {
      const z = forcees[0];
      parts.push(`${climatNomZone(vue, z)} : ${climatOrigine(vue, z, maintenant)}${forcees.length > 1 ? ` (et ${forcees.length - 1} autre${forcees.length > 2 ? "s" : ""})` : ""}`);
    } else {
      const suite = hubClimatProchain(vue, zones, maintenant);
      if (suite) parts.push(suite);
    }
  }
  const observees = zones.filter((z) => etats[z]?.observe_only);
  if (observees.length) {
    parts.push(observees.length === 1 && zones.length === 1 ? "en observation"
      : `${observees.length} zone${observees.length > 1 ? "s" : ""} en observation`);
  }
  const texte = parts.join(" · ");
  const mots = `${g.mode === "paused" ? "Planning du chauffage en pause" : "Planning du chauffage"} : ${texte}.`;
  return { titre, texte, mots };
}

/** « ensuite Éco à 21 h 30 » : le prochain changement de toutes les zones
 *  (avec le nom de la zone s'il y en a plusieurs et qu'elles diffèrent). */
function hubClimatProchain(vue, zones, maintenant) {
  const presets = vue.document.block_presets ?? [];
  const suites = zones
    .map((z) => ({ z, n: vue.state.zones?.[z]?.next }))
    .filter((x) => x.n && typeof (x.n.target_when ?? x.n.when) === "string")
    .map((x) => ({ ...x, t: Date.parse(x.n.target_when ?? x.n.when), mot: climatTexteConsigne(x.n.intent, presets) }))
    .filter((x) => Number.isFinite(x.t))
    .sort((a, b) => a.t - b.t);
  if (!suites.length) return "";
  const premier = suites[0];
  const memes = suites.filter((x) => x.t === premier.t);
  const quand = climatQuand(new Date(premier.t).toISOString(), maintenant, vue.time_zone);
  const tous = memes.length === zones.length && memes.every((x) => x.mot === premier.mot);
  const ou = zones.length > 1 && !tous ? ` (${climatNomZone(vue, premier.z)})` : "";
  return `ensuite ${premier.mot} ${quand}${ou}`;
}

/** L'accueil se redessine quand la vue du planning a été relue. */
function hubClimatRedessiner() {
  if (typeof hubV3 === "undefined" || !hubV3.ui || typeof hubV3RenderHeating !== "function") return;
  hubV3RenderHeating();
}

/** hub-v3.js : la rangée du planning dans la section « Chauffage » de
 *  l'accueil (v4 : avec chevron), ou null. Le nœud est le même tant que rien
 *  ne change (la section se redessine par `swap`). */
function hubClimatEntree(v4) {
  if (typeof climat !== "object" || !climat || typeof climatCharger !== "function") return null;
  if (!hubClimatSuivi.abonne) {
    hubClimatSuivi.abonne = true;
    climat.abonnes.add(hubClimatRedessiner);
  }
  if (climat.lu === 0 && !climat.enCours && !hubClimatSuivi.demande) {
    hubClimatSuivi.demande = true;
    climatCharger();
  }
  const r = hubClimatResume(climat.vue, new Date());
  if (!r) return null;
  const enfants = [el("span", { class: "hub-v3-zone-text" }, el("b", { text: r.titre }), el("small", { text: r.texte }))];
  if (v4) enfants.push(el("span", { class: "hub-v4-chevron", "aria-hidden": "true" }, svgIcon(HUB_V4_ICONS.go)));
  const bouton = el("button", {
    type: "button",
    class: v4 ? "hub-v3-zone hub-v4-zone hub-climat-entree" : "hub-v3-zone hub-climat-entree",
    title: "Ouvrir le planning du chauffage",
    "aria-label": `${r.mots} Ouvrir le planning.`,
  }, ...enfants);
  bouton.addEventListener("click", () => climatOuvrir());
  return bouton;
}

/** house-tableau.js (v3, disposition « tableau ») : sous les cadrans de la
 *  section Chauffage, une rangée qui résume le planning et ouvre sa fenêtre.
 *  Le nœud se tient à jour seul (abonné aux lectures du planning) : la
 *  section ne se redessine que quand les thermostats changent. */
function tableauClimatEntree() {
  if (typeof climat !== "object" || !climat || typeof climatCharger !== "function") return null;
  const titre = el("b", { class: "block text-corps font-semibold text-text" });
  const texte = el("small", { class: "block text-petit text-muted truncate" });
  const bouton = el("button", {
    type: "button",
    class: "tableau-climat-entree ghost min-h-11 w-full min-w-0 max-w-full overflow-hidden mt-1.5 flex items-center justify-between gap-2 text-left",
    title: "Ouvrir le planning du chauffage",
  }, el("span", { class: "min-w-0 flex-1 overflow-hidden" }, titre, texte), el("span", { class: "flex-none", "aria-hidden": "true", text: "›" }));
  const maj = () => {
    const r = hubClimatResume(climat.vue, new Date());
    bouton.hidden = !r;
    if (!r) return;
    titre.textContent = r.titre;
    texte.textContent = r.texte;
    bouton.setAttribute("aria-label", `${r.mots} Ouvrir le planning.`);
  };
  bouton.addEventListener("click", () => climatOuvrir());
  // Abonné tant que la rangée est dans la page (une rangée remplacée se retire).
  let posee = false;
  const suivre = () => {
    if (bouton.isConnected) { posee = true; maj(); } else if (posee) climat.abonnes.delete(suivre);
  };
  climat.abonnes.add(suivre);
  if (climat.lu === 0 && !climat.enCours) climatCharger();
  maj();
  return bouton;
}
