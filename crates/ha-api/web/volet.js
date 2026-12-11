// La fenêtre d'un volet (étape 108) : une seule fenêtre, partagée par les
// trois apparences (v3, v4, Cadran), qui prend leur habillage par les
// variables du thème (`dialog.history-dialog` en v4, `dialog` sous
// `:root[data-accueil="cadran"]` dans cadran.css).
//
// - Le dessin du volet (ses lames) montre sa position. Toucher le dessin y
//   met le volet ; le faire glisser part de la position actuelle. Au clavier
//   et pour un lecteur d'écran, le dessin est un curseur (role="slider").
// - Ouvrir / Stop / Fermer sous le dessin.
// - Pendant le mouvement, la position demandée est un repère à part (le
//   « fantôme ») ; le volet dessiné reste la position réelle.
// - Les positions favorites (« Mi-hauteur »…) se lancent d'un toucher, et
//   s'ajoutent ou se retirent ici. Elles sont gardées sur l'appareil
//   (localStorage), comme les scènes de la vue hub.
//
// Chargé après dialogs.js ; lit au moment du geste ce que d'autres fichiers
// déclarent (`callService` d'app.js, `coverOpenPercent` de house.js,
// `hubV4CanPosition` de hub-v4.js, `coverTitle` de house-tableau.js). Pas
// d'innerHTML : le dessin est construit nœud par nœud.
"use strict";

const VOLET_FAVORIS_CLE = "ha-volet-favoris";
const VOLET_FAVORIS_MAX = 8;
// Une position demandée reste affichée tant que le volet n'y est pas, au plus ce temps.
const VOLET_ATTENTE_MS = 90_000;
// Le clavier : l'ordre part un instant après la dernière touche.
const VOLET_CLAVIER_MS = 700;
// Un glissé commence au-delà de ces pixels ; avant, c'est un toucher.
const VOLET_SEUIL_PX = 6;
// Le dessin (unités du viewBox) : le cadre, la vitre, le coffre en haut.
const VOLET_DESSIN = { l: 160, h: 200, x: 16, y: 22, vl: 128, vh: 164, lame: 6.5 };
const VOLET_SVG = "http://www.w3.org/2000/svg";

const volet = { id: null, retour: null, ui: null, cibles: new Map(), geste: null, clavier: 0, minuteur: 0, edition: false, message: "" };

// ---------------------------------------------------------------- Sans écran (testé)

/** L'ouverture d'un volet, de 0 (fermé) à 100 (ouvert) ; `null` inconnue. */
function voletPositionDe(state) {
  if (!state || state.state === "unavailable" || state.state === "unknown") return null;
  const brute = state.attributes?.current_position;
  if (typeof brute === "number" && Number.isFinite(brute)) return Math.min(100, Math.max(0, Math.round(brute)));
  if (state.state === "closed") return 0;
  if (state.state === "open") return 100;
  return null;
}

/** Le volet sait-il aller à une position (et pas seulement ouvert / fermé) ? */
function voletReglable(state) {
  if (typeof hubV4CanPosition === "function") return hubV4CanPosition(state);
  return typeof state?.attributes?.current_position === "number";
}

/** Le volet est-il ouvert, même un peu ? (l'accent de sa tuile) */
function voletOuvert(state) {
  const p = voletPositionDe(state);
  return p === null ? state?.state === "open" || state?.state === "opening" : p > 0;
}

/** « Fermé », « Ouvert », « Ouvert à 40 % ». */
function voletDit(position) {
  if (position === null || position === undefined) return "Position inconnue";
  if (position <= 0) return "Fermé";
  if (position >= 100) return "Ouvert";
  return `Ouvert à ${position}\u202f%`;
}

/** Une position bornée, entière ; près des bouts, le bout (un doigt n'est pas précis). */
function voletBorne(position) {
  const p = Math.round(Math.min(100, Math.max(0, position)));
  if (p <= 2) return 0;
  if (p >= 98) return 100;
  return p;
}

/** Toucher le dessin : `fraction` = hauteur du doigt dans la vitre (0 en haut, 1 en bas).
 *  Le bas du volet vient sous le doigt : en haut, ouvert ; en bas, fermé. */
function voletDuPoint(fraction) {
  return voletBorne(100 - fraction * 100);
}

/** Glisser : depuis la position de départ ; descendre ferme. `fraction` = déplacement / hauteur de la vitre. */
function voletGlisse(depart, fraction) {
  return voletBorne(depart - fraction * 100);
}

/** Le nom d'une position favorite. */
function voletNomFavori(position) {
  return position === 50 ? "Mi-hauteur" : `${position}\u202f%`;
}

/** Les favoris d'un volet, lus du texte gardé : du plus ouvert au plus fermé.
 *  Jamais choisis : « Mi-hauteur » pour un volet réglable. */
function voletFavorisLus(texte, entityId, reglable = true) {
  if (!reglable) return [];
  let tout = null;
  try {
    tout = JSON.parse(texte ?? "null");
  } catch {
    tout = null;
  }
  const liste = tout && typeof tout === "object" && !Array.isArray(tout) ? tout[entityId] : undefined;
  if (!Array.isArray(liste)) return [50];
  return voletFavorisPropres(liste);
}

/** Entiers de 1 à 99, sans doublon, du plus ouvert au plus fermé, `VOLET_FAVORIS_MAX` au plus. */
function voletFavorisPropres(liste) {
  const bons = liste.filter((p) => Number.isInteger(p) && p > 0 && p < 100);
  return [...new Set(bons)].sort((a, b) => b - a).slice(0, VOLET_FAVORIS_MAX);
}

/** Le texte à garder après un changement des favoris d'un volet. */
function voletFavorisEcrits(texte, entityId, liste) {
  let tout = {};
  try {
    const lu = JSON.parse(texte ?? "null");
    if (lu && typeof lu === "object" && !Array.isArray(lu)) tout = lu;
  } catch {
    tout = {};
  }
  tout[entityId] = voletFavorisPropres(liste);
  return JSON.stringify(tout);
}

/** Peut-on garder cette position en favori ? (ni les bouts, qui ont leurs boutons, ni un doublon, ni trop) */
function voletFavoriPossible(liste, position) {
  return Number.isInteger(position) && position > 0 && position < 100
    && !liste.includes(position) && liste.length < VOLET_FAVORIS_MAX;
}

/** La position demandée, tant qu'elle vaut d'être montrée : le volet n'y est pas
 *  encore, et la demande est récente. `null` sinon. */
function voletCibleVue(cible, position, maintenant) {
  if (!cible || maintenant - cible.depuis > VOLET_ATTENTE_MS) return null;
  if (position !== null && Math.abs(position - cible.position) <= 1) return null;
  return cible.position;
}

/** La hauteur du volet dessiné (unités du dessin) pour une ouverture. */
function voletHauteur(position) {
  return (VOLET_DESSIN.vh * (100 - Math.min(100, Math.max(0, position)))) / 100;
}

// ---------------------------------------------------------------- Favoris gardés sur l'appareil

function voletFavorisTexte() {
  try {
    return localStorage.getItem(VOLET_FAVORIS_CLE);
  } catch {
    return null; // stockage bloqué : les favoris par défaut
  }
}

function voletFavoris(state) {
  return voletFavorisLus(voletFavorisTexte(), state.entity_id, voletReglable(state));
}

function voletFavorisGarder(entityId, liste) {
  try {
    localStorage.setItem(VOLET_FAVORIS_CLE, voletFavorisEcrits(voletFavorisTexte(), entityId, liste));
  } catch {
    // Stockage plein ou interdit : le changement ne dure que le temps de la page.
  }
}

// ---------------------------------------------------------------- Le dessin

function voletSvg(tag, attributs = {}) {
  const node = document.createElementNS(VOLET_SVG, tag);
  for (const [k, v] of Object.entries(attributs)) node.setAttribute(k, String(v));
  return node;
}

/** Le dessin : le cadre, la vitre et sa croisée, le volet à lames qui descend
 *  du coffre, et le repère fantôme de la position demandée. */
function voletDessin() {
  const D = VOLET_DESSIN;
  const svg = voletSvg("svg", { viewBox: `0 0 ${D.l} ${D.h}`, "aria-hidden": "true", focusable: "false", class: "block w-full h-full overflow-visible" });
  const clip = voletSvg("clipPath", { id: "volet-vitre" });
  clip.append(voletSvg("rect", { x: D.x, y: D.y, width: D.vl, height: D.vh }));
  const defs = voletSvg("defs");
  defs.append(clip);
  // Le cadre (le mur autour), la vitre : le jour qui passe.
  // Un fond plein d'abord : dans les thèmes en verre, la carte laisse voir derrière.
  const fond = voletSvg("rect", { x: 3, y: 3, width: D.l - 6, height: D.h - 6, rx: 14, class: "fill-bg stroke-none" });
  const cadre = voletSvg("rect", { x: 3, y: 3, width: D.l - 6, height: D.h - 6, rx: 14, class: "volet-cadre fill-card-2 stroke-line [stroke-width:1.5]" });
  const vitre = voletSvg("rect", { x: D.x, y: D.y, width: D.vl, height: D.vh, rx: 3, class: "volet-vitre fill-accent-soft stroke-none" });
  const croisee = voletSvg("path", {
    d: `M${D.x + D.vl / 2} ${D.y}v${D.vh}M${D.x} ${D.y + D.vh * 0.42}h${D.vl}`,
    class: "volet-croisee fill-none stroke-line [stroke-width:3]",
  });
  // Le tablier : un panneau plein, ses lames, la lame finale au bas. Il glisse
  // vers le haut (transform posé par le CSSOM), coupé par la vitre.
  const lames = [];
  for (let y = D.y + D.lame; y < D.y + D.vh; y += D.lame) lames.push(`M${D.x} ${y.toFixed(1)}h${D.vl}`);
  const tablier = voletSvg("g", { class: "volet-tablier [transition:transform_0.6s_cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:[transition:none] [.volet-glisse_&]:[transition:none]" });
  tablier.append(
    voletSvg("rect", { x: D.x, y: D.y, width: D.vl, height: D.vh, class: "fill-card stroke-none" }),
    voletSvg("path", { d: lames.join(""), class: "fill-none stroke-line [stroke-width:1.2]" }),
    voletSvg("rect", { x: D.x - 1, y: D.y + D.vh - 5, width: D.vl + 2, height: 5, rx: 2, class: "volet-lame-finale fill-text-2 stroke-none" }),
  );
  // Le fantôme : le volet tel qu'il sera, en voile léger, et sa lame finale en pointillé.
  const fantome = voletSvg("g", { class: "volet-fantome [transition:transform_0.25s_ease-out] motion-reduce:[transition:none] [.volet-glisse_&]:[transition:none]" });
  fantome.append(
    voletSvg("rect", { x: D.x, y: D.y, width: D.vl, height: D.vh, class: "fill-accent/15 stroke-none" }),
    voletSvg("path", { d: `M${D.x} ${D.y + D.vh - 1.5}h${D.vl}`, class: "fill-none stroke-accent [stroke-width:3] [stroke-dasharray:7_5] [stroke-linecap:round]" }),
  );
  const coupe = voletSvg("g", { "clip-path": "url(#volet-vitre)" });
  coupe.append(tablier, fantome);
  // Le coffre, en haut : le volet s'y enroule.
  const coffre = voletSvg("rect", { x: D.x - 4, y: D.y - 10, width: D.vl + 8, height: 12, rx: 4, class: "fill-line stroke-none" });
  svg.append(defs, fond, cadre, vitre, croisee, coupe, coffre);
  return { svg, tablier, fantome };
}

/** Pose la hauteur du volet dessiné et celle du fantôme (`null` : caché). */
function voletPoser(ui, position, cible) {
  const montre = position ?? 100;
  ui.tablier.style.setProperty("transform", `translateY(${(-(VOLET_DESSIN.vh - voletHauteur(montre))).toFixed(1)}px)`);
  ui.fantome.style.setProperty("transform", `translateY(${(-(VOLET_DESSIN.vh - voletHauteur(cible ?? montre))).toFixed(1)}px)`);
  ui.fantome.classList.toggle("hidden", cible === null);
}

// ---------------------------------------------------------------- La fenêtre

const VOLET_TOUCHE = "ghost flex-1 inline-flex items-center justify-center gap-2 min-h-12 px-3 rounded-champ text-courant font-semibold disabled:opacity-40 disabled:cursor-default [&_svg]:w-5 [&_svg]:h-5 [&_svg]:flex-none";
const VOLET_PUCE = "ghost inline-flex items-center gap-1.5 min-h-11 px-4 rounded-full text-corps font-semibold [font-variant-numeric:tabular-nums] disabled:opacity-40 disabled:cursor-default aria-pressed:border-accent aria-pressed:text-accent [&_svg]:w-4 [&_svg]:h-4";
const VOLET_CROIX = ["M7 7l10 10", "M17 7L7 17"];
const VOLET_PLUS = ["M12 5v14", "M5 12h14"];

function voletFenetre() {
  if (volet.ui) return volet.ui;
  const dialog = el("dialog", {
    id: "volet",
    class: `${FENETRE.petite} volet-fenetre [width:min(460px,_calc(100vw_-_2rem))]`,
    "aria-labelledby": "volet-titre",
    "data-fond-ferme": "",
  });
  const entete = el("div");
  const { svg, tablier, fantome } = voletDessin();
  const dessin = el("div", {
    class: "volet-dessin relative w-[min(46vw,_190px)] aspect-[4/5] flex-none rounded-panneau touch-none select-none cursor-ns-resize outline-none focus-visible:[outline:3px_solid_var(--accent)] focus-visible:[outline-offset:4px] [&[aria-disabled=true]]:cursor-default",
    role: "slider", tabindex: "0", "aria-orientation": "vertical", "aria-valuemin": "0", "aria-valuemax": "100",
  }, svg);
  const valeur = el("output", { class: "volet-valeur block font-titre text-affiche-l font-semibold leading-none [letter-spacing:-0.03em] [font-variant-numeric:tabular-nums] text-text" });
  const mot = el("span", { class: "volet-mot block mt-1.5 text-corps text-muted" });
  const demande = el("span", { class: "volet-demande hidden items-center gap-2 mt-3 py-1.5 px-3 rounded-full bg-accent-soft text-accent text-corps font-semibold [font-variant-numeric:tabular-nums] [&.montre]:inline-flex" });
  const lecture = el("div", { class: "min-w-0 flex-1" }, valeur, mot, demande);
  const haut = el("div", { class: "flex items-center gap-5 max-[360px]:gap-3" }, dessin, lecture);
  const touche = (service, icone, texte) => {
    const b = el("button", { type: "button", class: VOLET_TOUCHE }, svgIcon(icone), el("span", { text: texte }));
    b.dataset.service = service;
    b.addEventListener("click", () => voletOrdre(service));
    return b;
  };
  const touches = el("div", { class: "volet-touches flex gap-2 mt-5", role: "group", "aria-label": "Commandes" },
    touche("open_cover", ICONS.up, "Ouvrir"), touche("stop_cover", ICONS.stop, "Stop"), touche("close_cover", ICONS.down, "Fermer"));
  const modifier = el("button", { type: "button", class: "ghost small min-h-9 rounded-full" });
  modifier.addEventListener("click", () => {
    volet.edition = !volet.edition;
    voletRendre();
    modifier.focus();
  });
  const favoris = el("div", { class: "volet-favoris flex flex-wrap gap-2", role: "group", "aria-labelledby": "volet-favoris-titre" });
  const favorisBloc = el("section", { class: "volet-favoris-bloc mt-5 pt-4 border-t border-line" },
    el("div", { class: "flex items-center justify-between gap-3 mb-3" },
      el("h3", { id: "volet-favoris-titre", class: "m-0 text-corps font-semibold text-text-2 normal-case [letter-spacing:0]", text: "Positions favorites" }), modifier),
    favoris);
  const message = el("p", { class: "volet-message hidden m-0 mt-3 text-petit font-semibold text-alert-ink [&.montre]:block", role: "status" });
  dialog.append(entete, haut, touches, message, favorisBloc);
  document.body.append(dialog);
  dialog.addEventListener("close", () => {
    // Après fenetres.js, qui rend le focus à l'ouvreur s'il est encore là ; sinon, à `retour()`.
    const retour = volet.retour;
    volet.retour = null;
    if (retour) {
      setTimeout(() => {
        const perdu = !document.activeElement || document.activeElement === document.body;
        if (perdu) retour()?.focus();
      });
    }
    clearTimeout(volet.minuteur);
    volet.id = null;
    volet.edition = false;
    volet.geste = null;
  });
  voletGestes(dessin);
  volet.ui = { dialog, entete, dessin, tablier, fantome, valeur, mot, demande, touches, modifier, favoris, favorisBloc, message };
  return volet.ui;
}

/** Ouvre la fenêtre d'un volet (depuis une tuile, une ligne, une pièce, Cadran).
 *  `retour()` : où rendre le focus à la fermeture si ce qui l'a ouverte a été
 *  redessiné entre-temps (Cadran refait son écran). */
function ouvrirVolet(entityId, retour = null) {
  const state = entities.get(entityId);
  if (!state) return;
  const ui = voletFenetre();
  if (volet.id !== entityId) {
    volet.edition = false;
    volet.message = "";
  }
  volet.id = entityId;
  volet.retour = typeof retour === "function" ? retour : null;
  voletRendre();
  ouvrirFenetre(ui.dialog, ui.dessin.getAttribute("aria-disabled") === "true" ? false : ui.dessin);
}

/** Le titre : la pièce (« Salon »), ou « Cuisine · Baie » s'il y en a plusieurs. */
function voletTitre(state) {
  return typeof coverTitle === "function" ? coverTitle(state) : nameOf(state);
}

/** Un appareil a changé (app.js) : la fenêtre ouverte le suit. */
function voletEtatChange(entityId) {
  if (volet.id === entityId && volet.ui?.dialog.open) voletRendre();
}

/** Ce que montre le dessin : la position glissée, sinon la réelle. */
function voletCible(state) {
  if (volet.geste?.glisse) return volet.geste.position;
  return voletCibleVue(volet.cibles.get(state.entity_id), voletPositionDe(state), Date.now());
}

function voletRendre() {
  const ui = volet.ui;
  const state = entities.get(volet.id ?? "");
  if (!ui || !state) {
    if (ui?.dialog.open) ui.dialog.close();
    return;
  }
  const position = voletPositionDe(state);
  const reglable = voletReglable(state);
  const pret = canControl(state) && state.state !== "unavailable" && state.state !== "unknown";
  const cible = voletCible(state);
  const titre = voletTitre(state);
  const sous = state.state === "unavailable" ? "Indisponible" : !canControl(state) ? "Lecture seule" : reglable ? "Touche ou fais glisser le volet" : "Ouvert ou fermé seulement";
  if (ui.entete.dataset.cle !== `${titre}|${sous}`) {
    ui.entete.dataset.cle = `${titre}|${sous}`;
    ui.entete.replaceChildren(fenetreEntete(titre, sous, () => fenetreFermer(ui.dialog), "volet-titre"));
  }
  voletPoser(ui, position, cible);
  setText(ui.valeur, position === null ? "—" : `${position}\u202f%`);
  setText(ui.mot, position === null ? "position inconnue" : position <= 0 ? "fermé" : "ouvert");
  ui.demande.classList.toggle("montre", cible !== null);
  setText(ui.demande, cible === null ? "" : volet.geste?.glisse ? `Vers ${cible}\u202f%` : `En route vers ${cible}\u202f%`);
  // Le curseur : sa valeur est la position réelle, ou celle qu'on règle.
  const vue = cible ?? position;
  setAttr(ui.dessin, "aria-label", `Position de ${titre}`);
  setAttr(ui.dessin, "aria-valuenow", String(vue ?? 0));
  setAttr(ui.dessin, "aria-valuetext", cible === null ? voletDit(position) : `${voletDit(position)}, demandé ${cible}\u202f%`);
  setAttr(ui.dessin, "aria-disabled", String(!(pret && reglable)));
  ui.dessin.classList.toggle("volet-ouvert", (position ?? 0) > 0);
  for (const b of ui.touches.querySelectorAll("button")) {
    b.disabled = !pret || (b.dataset.service === "open_cover" && position === 100 && cible === null)
      || (b.dataset.service === "close_cover" && position === 0 && cible === null);
  }
  ui.message.classList.toggle("montre", volet.message !== "");
  setText(ui.message, volet.message);
  voletRendreFavoris(state, position, cible, pret && reglable);
  // La position demandée s'efface d'elle-même au bout du délai.
  clearTimeout(volet.minuteur);
  const enCours = volet.cibles.get(state.entity_id);
  if (enCours && cible !== null && !volet.geste) {
    volet.minuteur = setTimeout(voletRendre, Math.max(500, enCours.depuis + VOLET_ATTENTE_MS - Date.now() + 50));
  }
}

function voletRendreFavoris(state, position, cible, actif) {
  const ui = volet.ui;
  ui.favorisBloc.hidden = !voletReglable(state);
  if (ui.favorisBloc.hidden) return;
  const liste = voletFavoris(state);
  const garder = cible ?? position;
  const ajoutPossible = voletFavoriPossible(liste, garder);
  setText(ui.modifier, volet.edition ? "Terminé" : liste.length === 0 ? "Ajouter" : "Modifier");
  const cle = [liste.join(","), volet.edition, actif, position, cible, ajoutPossible].join("|");
  if (ui.favoris.dataset.cle === cle) return;
  ui.favoris.dataset.cle = cle;
  const puces = liste.map((p) => {
    const nom = voletNomFavori(p);
    const b = el("button", { type: "button", class: VOLET_PUCE });
    if (volet.edition) {
      b.append(el("span", { text: nom }), svgIcon(VOLET_CROIX));
      b.setAttribute("aria-label", `Retirer ${nom} des favoris`);
      b.addEventListener("click", () => {
        voletFavorisGarder(state.entity_id, liste.filter((x) => x !== p));
        voletRendre();
        (ui.favoris.querySelector("button") ?? ui.modifier).focus();
      });
    } else {
      b.append(el("span", { text: nom }));
      b.setAttribute("aria-label", p === 50 ? "Mettre à mi-hauteur" : `Mettre à ${p}\u202f%`);
      b.setAttribute("aria-pressed", String((cible ?? position) === p));
      b.disabled = !actif;
      b.addEventListener("click", () => voletOrdre("set_cover_position", p));
    }
    return b;
  });
  if (volet.edition) {
    const ajout = el("button", { type: "button", class: `${VOLET_PUCE} border-dashed` }, svgIcon(VOLET_PLUS),
      el("span", { text: Number.isInteger(garder) && garder > 0 && garder < 100 ? `Garder ${garder}\u202f%` : "Garder la position" }));
    ajout.disabled = !ajoutPossible;
    ajout.title = ajoutPossible ? "" : liste.length >= VOLET_FAVORIS_MAX ? `${VOLET_FAVORIS_MAX} favoris au plus` : "Mets d'abord le volet entre ouvert et fermé";
    ajout.addEventListener("click", () => {
      voletFavorisGarder(state.entity_id, [...liste, garder]);
      voletRendre();
      ui.favoris.querySelector("button.border-dashed")?.focus();
    });
    puces.push(ajout);
  } else if (liste.length === 0) {
    puces.push(el("p", { class: "m-0 text-corps text-muted", text: "Aucune pour l'instant : règle le volet, puis « Ajouter »." }));
  }
  ui.favoris.replaceChildren(...puces);
}

// ---------------------------------------------------------------- Les ordres

/** Envoie un ordre au volet ouvert ; la position demandée devient le fantôme. */
async function voletOrdre(service, position = null) {
  const id = volet.id;
  const state = entities.get(id ?? "");
  if (!state || !canControl(state)) return;
  const avant = voletPositionDe(state);
  const data = { entity_id: id };
  if (service === "set_cover_position") {
    if (!voletReglable(state) || !Number.isFinite(position)) return;
    data.position = voletBorne(position);
    volet.cibles.set(id, { position: data.position, depuis: Date.now() });
  } else if (service === "open_cover") volet.cibles.set(id, { position: 100, depuis: Date.now() });
  else if (service === "close_cover") volet.cibles.set(id, { position: 0, depuis: Date.now() });
  else volet.cibles.delete(id);
  // Déjà à la position voulue : rien ne bouge, rien ne s'affiche.
  if (avant !== null && volet.cibles.get(id)?.position === avant) volet.cibles.delete(id);
  volet.message = "";
  voletRendre();
  if (typeof markPending === "function") markPending(id);
  const issue = typeof serviceStatus === "function" ? await serviceStatus("cover", service, data) : "refus";
  if (issue === "refus") {
    volet.cibles.delete(id);
    const dit = document.getElementById("flash");
    volet.message = dit && !dit.hidden && dit.textContent ? dit.textContent : "L'ordre n'est pas parti.";
  } else if (issue === "attente") {
    volet.message = "L'ordre attend d'être validé.";
  }
  if (volet.id === id) voletRendre();
}

// ---------------------------------------------------------------- Toucher, glisser, clavier

function voletGestes(dessin) {
  const fraction = (y) => {
    const r = (dessin.querySelector("svg") ?? dessin).getBoundingClientRect();
    const haut = r.top + (VOLET_DESSIN.y / VOLET_DESSIN.h) * r.height;
    const hauteur = (VOLET_DESSIN.vh / VOLET_DESSIN.h) * r.height;
    return { de: (y - haut) / hauteur, par: hauteur };
  };
  const actif = () => dessin.getAttribute("aria-disabled") !== "true";
  dessin.addEventListener("pointerdown", (event) => {
    if (!actif() || event.button > 0) return;
    const state = entities.get(volet.id ?? "");
    if (!state) return;
    const depart = voletCible(state) ?? voletPositionDe(state) ?? 100;
    volet.geste = { id: event.pointerId, y: event.clientY, depart, position: depart, glisse: false };
    dessin.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  });
  dessin.addEventListener("pointermove", (event) => {
    const g = volet.geste;
    if (!g || g.id !== event.pointerId) return;
    const dy = event.clientY - g.y;
    if (!g.glisse && Math.abs(dy) < VOLET_SEUIL_PX) return;
    g.glisse = true;
    dessin.classList.add("volet-glisse");
    g.position = voletGlisse(g.depart, dy / fraction(event.clientY).par);
    voletRendre();
  });
  const fin = (event, annule) => {
    const g = volet.geste;
    if (!g || g.id !== event.pointerId) return;
    volet.geste = null;
    dessin.classList.remove("volet-glisse");
    if (annule) {
      voletRendre();
      return;
    }
    // Un toucher sans glisser : le bas du volet vient sous le doigt.
    const position = g.glisse ? g.position : voletDuPoint(Math.min(1, Math.max(0, fraction(event.clientY).de)));
    voletOrdre("set_cover_position", position);
  };
  dessin.addEventListener("pointerup", (event) => fin(event, false));
  dessin.addEventListener("pointercancel", (event) => fin(event, true));
  dessin.addEventListener("keydown", (event) => {
    if (!actif()) return;
    const state = entities.get(volet.id ?? "");
    if (!state) return;
    const pas = { ArrowUp: 5, ArrowRight: 5, ArrowDown: -5, ArrowLeft: -5, PageUp: 20, PageDown: -20 }[event.key];
    const bout = { Home: 0, End: 100 }[event.key];
    if (pas === undefined && bout === undefined) return;
    event.preventDefault();
    const depart = volet.geste?.clavier ? volet.geste.position : voletCible(state) ?? voletPositionDe(state) ?? 0;
    const position = bout ?? Math.min(100, Math.max(0, depart + pas));
    // Le « geste » du clavier : la position se règle sans rien envoyer, puis part d'un coup.
    volet.geste = { clavier: true, glisse: true, position };
    voletRendre();
    clearTimeout(volet.clavier);
    volet.clavier = setTimeout(() => {
      if (!volet.geste?.clavier) return;
      const voulue = volet.geste.position;
      volet.geste = null;
      voletOrdre("set_cover_position", voulue);
    }, VOLET_CLAVIER_MS);
  });
}
