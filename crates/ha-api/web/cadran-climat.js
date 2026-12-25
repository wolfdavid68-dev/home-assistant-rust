// Tableau de bord — l'apparence « Cadran » : le planning du chauffage (étape 107).
//
// Sur la page Chauffage, une section « Le planning » : le mode de la maison,
// la pause du planning, puis chaque zone (sa consigne, d'où elle vient, la
// suite, l'envoi) avec ses gestes rapides (coup de chaud, pause, reprise,
// sa semaine) ; « Tout le planning » ouvre la fenêtre de climat.js. Sur
// l'accueil, une entrée discrète quand une zone est forcée ou le planning en
// pause. Une extension du moteur (cadranMoteur.etendre, cadran.js) et des
// données (cadranHub, cadran-donnees.js) ; les mots viennent de climat.js.
//
// D.climat (null sans planning ou sans zone) :
//   maison: { mode: "Normal", modes: ["Normal", "Jour"…], pause: bool, jusqua: "jusqu'à 15 h" | "" }
//   zones: [{ id, nom, consigne (mots), teinte, origine, ensuite, envoi, alerte, observation, forcee,
//             boost, enPause, coup: { duration_minutes, temperature | preset_mode } | null, coupMots, pause: bool }]
//   annonce: "Coup de chaud jusqu'à 15 h · Salon" | ""    (pour l'accueil)
//   message: { texte, genre: "ok" | "alerte" } | null      (le résultat du dernier geste)
//   peut: bool                                              (les gestes du quotidien)
// Seul nom global : cadranClimat.
const cadranClimat = (() => {
  "use strict";

  // ---------- les calculs (sans écran, testés) ----------
  const fini = (v) => typeof v === "number" && Number.isFinite(v);
  const txt = (v) => (typeof v === "string" ? v.slice(0, 300) : "");
  const majuscule = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
  const TEINTES = ["chaud", "doux", "eco", "gel", "arret", "mode"];
  const DUREE_COUP = 60;

  /** Le coup de chaud d'une zone : 1 h, le préréglage confort si l'appareil
   *  n'a que des préréglages, sinon 2° de plus que la consigne (celle du
   *  planning, sinon celle de l'appareil, sinon 19°). null : rien à proposer. */
  function coupDeChaud(caps, intent, consigneAppareil = null) {
    if (!caps || !caps.disponible) return null;
    if (caps.degres) {
      const base = fini(intent?.temperature) ? intent.temperature : fini(consigneAppareil) ? consigneAppareil : 19;
      const t = Math.min(caps.max, Math.max(caps.min, Math.round((base + 2) / caps.pas) * caps.pas));
      return { duration_minutes: DUREE_COUP, temperature: Math.round(t * 100) / 100 };
    }
    const p = caps.prereglages.find((x) => ["confort", "comfort", "boost"].includes(x.toLowerCase()));
    return p ? { duration_minutes: DUREE_COUP, preset_mode: p } : null;
  }

  /** « 1 h à 23° », « 1 h en Confort » */
  const coupMots = (c) => (!c ? "" : fini(c.temperature) ? `1 h à ${climatDegres(c.temperature)}` : `1 h en ${climatNomPrereglage(c.preset_mode)}`);

  /** La vue du moteur (`GET /api/climat`) → D.climat. `consigneDe(zone)` : la
   *  consigne de l'appareil (pour le coup de chaud), `message` : le dernier geste. */
  function bloc(vue, maintenant = new Date(), consigneDe = () => null, message = null) {
    if (!vue || typeof vue !== "object" || !vue.document || !vue.state) return null;
    const ids = climatZonesDe(vue); // sans zone, le panneau reste : il mène à la fenêtre où l'on ajoute la première
    const g = vue.state.global ?? {};
    const presets = vue.document.block_presets ?? [];
    const fuseau = vue.time_zone;
    const pause = g.mode === "paused";
    const modes = ["Normal", ...(Array.isArray(vue.document.modes) ? vue.document.modes : []).map((m) => txt(m?.name)).filter((n) => n && n !== "Normal")];
    const zones = ids.map((id) => {
      const z = vue.state.zones?.[id] ?? {};
      const caps = climatCapacites(vue.capabilities?.[id]);
      const pauses = (z.forcing?.pauses ?? []).filter((p) => !climatPauseManuelle(p));
      const boost = Boolean(z.forcing?.boost);
      const enPause = pauses.length > 0;
      const [motEnvoi, genre] = Object.hasOwn(CLIMAT_ENVOI, z.delivery?.status ?? "") ? CLIMAT_ENVOI[z.delivery.status] : ["", "neutre"];
      const coup = boost || enPause || z.enabled === false ? null : coupDeChaud(caps, z.intent, consigneDe(id));
      return {
        id,
        nom: climatNomZone(vue, id),
        consigne: z.intent ? climatTexteConsigne(z.intent, presets) : "—",
        teinte: climatTeinte(z.intent, presets),
        origine: climatOrigine(vue, id, maintenant),
        ensuite: z.next ? `${climatTexteConsigne(z.next.intent, presets)} ${climatQuand(z.next.target_when ?? z.next.when, maintenant, fuseau)}` : "",
        envoi: z.observe_only ? "observation : rien n'est envoyé" : motEnvoi ? `envoi : ${motEnvoi}` : "",
        alerte: !z.observe_only && genre === "alerte",
        observation: Boolean(z.observe_only),
        forcee: climatForcee(z),
        boost,
        enPause,
        coup,
        coupMots: coupMots(coup),
        // la pause rapide dure jusqu'à la prochaine tranche : il en faut une
        pause: !enPause && z.enabled !== false && Boolean(z.next),
      };
    });
    const forcee = zones.find((z) => z.forcee);
    const annonce = pause
      ? `Planning en pause ${g.paused_until ? climatJusqua(g.paused_until, maintenant, fuseau) : "jusqu'à la reprise"}`
      : forcee ? `${majuscule(forcee.origine)} · ${forcee.nom}` : "";
    return {
      maison: {
        mode: g.selection === "Manuel" ? "Sur mesure" : climatNomSelection(g.selection),
        modes,
        pause,
        jusqua: pause ? (g.paused_until ? climatJusqua(g.paused_until, maintenant, fuseau) : "jusqu'à la reprise") : "",
      },
      zones,
      annonce,
      message: message && message.texte ? { texte: txt(message.texte), genre: message.genre === "alerte" ? "alerte" : "ok" } : null,
      peut: true,
    };
  }

  /** D.climat tel que le moteur le lit : des mots et des drapeaux, rien d'autre (null si mal formé). */
  function propre(c) {
    if (!c || typeof c !== "object" || !c.maison || !Array.isArray(c.zones)) return null;
    const m = c.maison;
    const coup = (x) => {
      if (!x || typeof x !== "object" || !fini(x.duration_minutes)) return null;
      if (fini(x.temperature)) return { duration_minutes: x.duration_minutes, temperature: x.temperature };
      return typeof x.preset_mode === "string" && x.preset_mode ? { duration_minutes: x.duration_minutes, preset_mode: x.preset_mode } : null;
    };
    const zones = c.zones.filter((z) => z && typeof z.id === "string" && z.id).map((z) => ({
      id: z.id, nom: txt(z.nom) || z.id, consigne: txt(z.consigne) || "—", teinte: TEINTES.includes(z.teinte) ? z.teinte : "mode",
      origine: txt(z.origine), ensuite: txt(z.ensuite), envoi: txt(z.envoi), alerte: z.alerte === true,
      observation: z.observation === true, forcee: z.forcee === true, boost: z.boost === true, enPause: z.enPause === true,
      coup: coup(z.coup), coupMots: txt(z.coupMots), pause: z.pause === true,
    }));
    const modes = (Array.isArray(m.modes) ? m.modes : []).map(txt).filter(Boolean);
    return {
      maison: { mode: txt(m.mode), modes: modes.length ? modes : ["Normal"], pause: m.pause === true, jusqua: txt(m.jusqua) },
      zones,
      annonce: txt(c.annonce),
      message: c.message && txt(c.message.texte) ? { texte: txt(c.message.texte), genre: c.message.genre === "alerte" ? "alerte" : "ok" } : null,
      peut: c.peut === true,
    };
  }

  /** Le service d'un mode choisi : « Normal » (le premier) est le mode par défaut. */
  const valeurMode = (modes, i) => (i === 0 ? "Défaut" : modes[i]);

  const pur = { coupDeChaud, coupMots, bloc, propre, valeurMode };

  // ---------- l'écran ----------
  let o = null;
  const C = () => (o && o.d() ? o.d().climat : null);

  function panneau() {
    const c = C();
    if (!c) return null;
    const { h, ic } = o;
    const m = c.maison;
    const gestes = c.peut;
    if (!c.zones.length) {
      return h`<section class="panneau climat-planning" aria-labelledby="cd-climat-t">
      <div class="sec-t"><h2 id="cd-climat-t">Le planning</h2><button class="btn" id="cd-climat-tout" data-climat="tout">Tout le planning${ic("chevron-right")}</button></div>
      <p class="mot">Aucun thermostat n'est encore suivi par le planning. Ouvre « Tout le planning » pour en ajouter un.</p>
    </section>`;
    }
    const zone = (z) => h`<li class="${`climat-z${z.forcee ? " forcee" : ""}`}">
      <div class="climat-z-t"><h3>${z.nom}</h3><span class="climat-consigne" data-teinte="${z.teinte}">${z.consigne}</span></div>
      <p class="climat-origine">${majuscule(z.origine)}${z.ensuite ? h`<span class="mot"> · ensuite <b>${z.ensuite}</b></span>` : null}</p>
      ${z.envoi ? h`<p class="${`climat-envoi mot${z.alerte ? " alerte" : ""}`}"><i class="${z.alerte ? "pastille alerte" : z.observation ? "pastille" : "pastille ok"}"></i>${z.envoi}</p>` : null}
      ${gestes ? h`<div class="climat-gestes" role="group" aria-label="${`Gestes pour ${z.nom}`}">
        ${z.forcee ? h`<button class="btn btn-fort" id="${`cd-climat-reprise-${z.id}`}" data-climat="reprise-zone" data-cz="${z.id}" aria-label="${`${z.nom} : reprendre le planning`}">${ic("history")}Reprendre le planning</button>` : null}
        ${z.coup ? h`<button class="btn" id="${`cd-climat-coup-${z.id}`}" data-climat="coup" data-cz="${z.id}" title="${`Coup de chaud : ${z.coupMots}, puis retour au planning`}" aria-label="${`Coup de chaud dans ${z.nom} : ${z.coupMots}`}">${ic("flame")}Coup de chaud</button>` : null}
        ${z.pause ? h`<button class="btn" id="${`cd-climat-pause-${z.id}`}" data-climat="pause-zone" data-cz="${z.id}" title="Pause jusqu'à la prochaine tranche" aria-label="${`Pause pour ${z.nom} jusqu'à la prochaine tranche`}">${ic("player-pause")}Pause</button>` : null}
        <button class="btn" id="${`cd-climat-semaine-${z.id}`}" data-climat="semaine" data-cz="${z.id}" aria-label="${`La semaine de ${z.nom}`}">${ic("calendar")}Semaine</button>
      </div>` : null}
    </li>`;
    return h`<section class="panneau climat-planning" aria-labelledby="cd-climat-t">
      <div class="sec-t"><h2 id="cd-climat-t">Le planning</h2><button class="btn" id="cd-climat-tout" data-climat="tout">Tout le planning${ic("chevron-right")}</button></div>
      ${c.message ? h`<p class="${`climat-message${c.message.genre === "alerte" ? " alerte" : ""}`}" role="status">${c.message.texte}</p>` : null}
      <div class="climat-maison">
        <div class="climat-ligne"><span class="climat-etiquette">Mode de la maison</span>
          ${m.modes.length > 1 && gestes
            ? h`<div class="seg climat-modes" role="group" aria-label="Mode de la maison">${m.modes.map((nom, i) => h`<button id="${`cd-climat-mode-${i}`}" data-climat="mode" data-cv="${i}" aria-pressed="${m.mode === nom}">${nom}</button>`)}</div>`
            : h`<b class="climat-mode">${m.mode}</b>`}
        </div>
        <div class="climat-ligne"><p class="mot"><i class="${m.pause ? "pastille alerte" : "pastille ok"}"></i>${m.pause ? `Planning en pause${m.jusqua ? ` ${m.jusqua}` : ""}` : "Planning en marche"}</p>
          ${gestes ? (m.pause
            ? h`<button class="btn btn-fort" id="cd-climat-reprise" data-climat="reprise">${ic("player-play")}Reprendre</button>`
            : h`<button class="btn" id="cd-climat-pause" data-climat="pause" title="Plus aucun ordre ne part pendant 3 h ; les appareils gardent leur réglage">${ic("player-pause")}Pause 3 h</button>`) : null}
        </div>
      </div>
      <ul class="climat-zones">${c.zones.map(zone)}</ul>
    </section>`;
  }

  function entrees(ou) {
    if (ou === "chauffage") return panneau();
    const c = C();
    if (ou === "hg" && c && c.annonce) {
      return o.h`<button class="climat-entree" data-aller="chauffage" aria-label="${`${c.annonce}. Ouvrir le chauffage.`}">${o.ic("flame")}<span>${c.annonce}</span></button>`;
    }
    return null;
  }

  function clic(d) {
    const q = d.climat;
    const c = C();
    if (!q || !c) return null;
    const z = d.cz ? c.zones.find((x) => x.id === d.cz) : null;
    switch (q) {
      case "tout": o.ordre("climatOuvrir"); return "fait";
      case "semaine": if (z) o.ordre("climatSemaine", z.id); return "fait";
      case "mode": {
        const i = +d.cv;
        if (!c.maison.modes[i] || c.maison.modes[i] === c.maison.mode) return "fait";
        o.ordre("climat", "set_mode", null, { mode: valeurMode(c.maison.modes, i) }, `Mode « ${c.maison.modes[i]} » choisi.`);
        return true;
      }
      case "pause": o.ordre("climat", "pause", null, { duration_minutes: 180 }, "Planning en pause pour 3 h."); return true;
      case "reprise": o.ordre("climat", "resume", null, {}, "Le planning reprend."); return true;
      case "coup":
        if (z && z.coup) o.ordre("climat", "boost", z.id, { ...z.coup }, `Coup de chaud dans ${z.nom} : ${z.coupMots}.`);
        return true;
      case "pause-zone":
        if (z && z.pause) o.ordre("climat", "pause_zone", z.id, { until_next_block: true, action: "none" }, `${z.nom} en pause jusqu'à la prochaine tranche.`);
        return true;
      case "reprise-zone": if (z) o.ordre("climatReprise", z.id); return true;
      default: return null;
    }
  }

  // L'effet immédiat d'un geste sur D (rejoué sur chaque D reçu pendant 1,5 s : il ne double rien).
  function changement(nom, args) {
    if (nom === "climatReprise") {
      const [id] = args;
      return (d) => { const z = d.climat && d.climat.zones.find((x) => x.id === id); if (z) z.forcee = false; };
    }
    if (nom !== "climat") return null;
    const [service, id, data] = args;
    return (d) => {
      const c = d.climat;
      if (!c) return;
      const z = id ? c.zones.find((x) => x.id === id) : null;
      if (service === "set_mode") {
        const i = c.maison.modes.findIndex((n, k) => valeurMode(c.maison.modes, k) === data.mode);
        if (i >= 0) c.maison.mode = c.maison.modes[i];
      } else if (service === "pause") { c.maison.pause = true; c.maison.jusqua = ""; }
      else if (service === "resume") { c.maison.pause = false; c.maison.jusqua = ""; }
      else if (service === "boost" && z) { z.forcee = true; z.boost = true; z.coup = null; }
      else if (service === "pause_zone" && z) { z.forcee = true; z.enPause = true; z.pause = false; z.coup = null; }
    };
  }

  if (typeof cadranMoteur === "object" && cadranMoteur) cadranMoteur.etendre("climat", (outils) => {
    o = outils;
    return {
      normaliser(out, brut) { out.climat = propre(brut.climat); },
      entrees, clic, changement,
      monter() { o.ordre("climatSuivre", true); },
      demonter() { o.ordre("climatSuivre", false); },
    };
  });

  // ---------- les données et les ordres : seulement avec le tableau de bord ----------
  if (typeof cadranHub === "object" && cadranHub && typeof cadranOrdres === "object") {
    const H = cadranHub;
    const etat = { message: null, minute: 0 };
    const relire = () => H.rafraichir();
    const planning = () => typeof climat === "object" && climat && typeof climatCharger === "function" && typeof climatAction === "function";
    const dire = (texte, genre = "ok") => {
      etat.message = texte ? { texte, genre } : null;
      clearTimeout(etat.minute);
      if (texte) etat.minute = setTimeout(() => { etat.message = null; H.rafraichir(); }, genre === "alerte" ? 9000 : 5000);
      H.rafraichir();
    };

    H.bloc("climat", () => {
      if (!planning()) return null;
      const consigneDe = (id) => { const s = H.etat(id); return s && H.fini(s.attributes?.temperature) ? s.attributes.temperature : null; };
      return bloc(climat.vue, new Date(), consigneDe, etat.message);
    });

    // Au montage : suivre les lectures du planning (chaque `climat_event` la fait relire), et la lire.
    cadranOrdres.climatSuivre = (oui) => {
      if (!planning()) return;
      if (oui) { climat.abonnes.add(relire); climatCharger(); } else climat.abonnes.delete(relire);
    };
    cadranOrdres.climat = async (service, zone, data, reussite) => {
      if (!planning()) return;
      const r = await climatAction(service, zone, data);
      dire(r.ok ? reussite : r.erreur, r.ok ? "ok" : "alerte");
      await climatCharger();
    };
    cadranOrdres.climatReprise = async (zone) => {
      if (!planning()) return;
      const z = climat.vue?.state?.zones?.[zone];
      for (const [service, data] of climatServicesReprise(z)) {
        const r = await climatAction(service, zone, data);
        if (!r.ok) { dire(r.erreur, "alerte"); await climatCharger(); return; }
      }
      dire(`${climatNomZone(climat.vue, zone)} reprend son planning.`);
      await climatCharger();
    };
    cadranOrdres.climatOuvrir = () => { if (planning() && typeof climatOuvrir === "function") climatOuvrir(); };
    cadranOrdres.climatSemaine = (zone) => {
      if (typeof climatOuvrirSemaine === "function") climatOuvrirSemaine(zone);
      else if (typeof climatOuvrir === "function") climatOuvrir("semaine", zone);
    };
  }

  return { pur };
})();
