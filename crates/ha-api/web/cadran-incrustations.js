// Tableau de bord — l'apparence « Cadran » : les incrustations.
//
// Météo, Tempo, annonce, Assist, qui est là, les machines, l'eau chaude,
// la sécurité : des feuilles sur le gabarit du moteur, une seule à la fois.
// Chacune a son objet dessiné qui dit l'état d'un coup d'œil, une phrase,
// ses réglages et, quand le hub en a une, un lien vers sa fenêtre complète.
// On les ouvre depuis ce qui, sur l'accueil, dit déjà la chose (la ligne de
// service, l'état du chauffage, la fenêtre d'une machine, le jour regardé…).
// Une extension du moteur (cadranMoteur.etendre, cadran.js) et des données
// (cadranHub, cadran-donnees.js) ; les calculs viennent de hub-v4-incrustations.js.
// Seul nom global : cadranIncrustations.
const cadranIncrustations = (() => {
  "use strict";

  // ---------------------------------------------------------------- Les calculs purs
  // L'état du hub → les blocs de D. Les fonctions du tableau de bord arrivent en paramètre.

  const fini = (v) => typeof v === "number" && Number.isFinite(v);
  const texte = (v, max = 300) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const arrondi = (v, n = 1) => Math.round(v * 10 ** n) / 10 ** n;
  // « 18:40 » → « 18 h 40 », comme partout dans le cadran.
  const heures = (s) => String(s).replace(/\b(\d{1,2}):(\d{2})\b/g, (_, a, b) => `${+a} h ${b}`);
  const minutes = (m) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`);
  const hhmm = (ms) => { const d = new Date(ms); return `${d.getHours()} h ${String(d.getMinutes()).padStart(2, "0")}`; };

  const ICONE = {
    "sunny": "sun", "clear-night": "moon", "partlycloudy": "cloud", "cloudy": "cloud", "fog": "cloud-fog", "windy": "wind",
    "windy-variant": "wind", "rainy": "cloud-rain", "pouring": "cloud-rain", "lightning": "cloud-storm", "lightning-rainy": "cloud-storm",
    "hail": "cloud-rain", "snowy": "cloud-snow", "snowy-rainy": "cloud-snow", "exceptional": "alert-triangle",
  };
  const MOT_TEMPS = {
    "sunny": "Ensoleillé", "clear-night": "Nuit claire", "partlycloudy": "Éclaircies", "cloudy": "Nuageux", "fog": "Brouillard",
    "windy": "Du vent", "windy-variant": "Du vent", "rainy": "Pluie", "pouring": "Fortes pluies", "lightning": "Orages",
    "lightning-rainy": "Orages", "hail": "Grêle", "snowy": "Neige", "snowy-rainy": "Pluie et neige", "exceptional": "Temps exceptionnel",
  };
  const icone = (c) => (typeof c === "string" && Object.hasOwn(ICONE, c) ? ICONE[c] : "cloud");
  const ROSE = ["du nord", "du nord-est", "de l'est", "du sud-est", "du sud", "du sud-ouest", "de l'ouest", "du nord-ouest"];
  /** D'où vient le vent (degrés) : « du nord-ouest ». */
  const venantDe = (deg) => (fini(deg) ? ROSE[Math.round((((deg % 360) + 360) % 360) / 45) % 8] : "");
  const JOUR_COURT = new Intl.DateTimeFormat("fr", { weekday: "short" });

  /**
   * La météo : maintenant, le vent, l'humidité ; heure par heure si les prévisions
   * du hub sont horaires, sinon les jours qui viennent (`jours` = hubV4WeatherDays).
   */
  function meteo(w, maintenant = Date.now(), jours = null, ventMot = null) {
    if (!w || !w.attributes) return null;
    const a = w.attributes, f = (v) => (fini(v) ? arrondi(v) : null);
    const prev = (Array.isArray(a.forecast) ? a.forecast : []).filter((p) => p && fini(Date.parse(p.datetime)));
    const ecart = prev.length > 1 ? (Date.parse(prev[1].datetime) - Date.parse(prev[0].datetime)) / 36e5 : 24;
    const horaire = ecart > 0 && ecart <= 3;
    const pluie = (p) => (fini(p.precipitation_probability) && p.precipitation_probability >= 30 ? Math.round(p.precipitation_probability) : null);
    const lesHeures = horaire ? prev.filter((p) => Date.parse(p.datetime) > maintenant - ecart * 36e5).slice(0, 12).map((p) => {
      const d = new Date(Date.parse(p.datetime));
      return { h: d.getHours(), t: f(p.temperature), ic: icone(p.condition), pluie: pluie(p) };
    }) : [];
    const lesJours = !horaire && typeof jours === "function" ? (jours(prev) || []).map((j) => ({
      nom: JOUR_COURT.format(new Date(`${String(j.datetime).slice(0, 10)}T12:00`)),
      ic: icone(j.condition), min: j.low, max: j.high, de: arrondi(j.from, 3), a: arrondi(j.to, 3), pluie: j.rain,
    })) : [];
    let kmh = f(a.wind_speed), rafales = f(a.wind_gust_speed);
    if (a.wind_speed_unit === "m/s") { kmh = kmh == null ? null : Math.round(kmh * 3.6); rafales = rafales == null ? null : Math.round(rafales * 3.6); }
    const vent = kmh == null ? null : { kmh: Math.round(kmh), rafales: rafales == null ? null : Math.round(rafales), de: fini(a.wind_bearing) ? Math.round(a.wind_bearing) : null, mot: typeof ventMot === "function" ? ventMot(kmh) || "" : "" };
    const t = f(a.temperature);
    if (t == null && !lesJours.length && !lesHeures.length) return null;
    return {
      t, ressenti: f(a.apparent_temperature), temps: Object.hasOwn(MOT_TEMPS, w.state) ? MOT_TEMPS[w.state] : "", ic: icone(w.state),
      vent, humidite: fini(a.humidity) ? Math.round(a.humidity) : null, heures: lesHeures, jours: lesJours,
    };
  }

  const COULEURS = { blue: "bleu", white: "blanc", red: "rouge" };
  /** Tempo : la couleur du jour, celle de demain (null tant qu'elle n'est pas connue), les jours restants si le capteur les dit. */
  function tempo(auj, demain, couleurDe) {
    if (!auj || typeof couleurDe !== "function") return null;
    const c = (s) => (s ? COULEURS[couleurDe(s).tone] || null : null);
    const restants = {};
    for (const s of [auj, demain]) {
      for (const [k, v] of Object.entries((s && s.attributes) || {})) {
        const m = /restant/i.test(k) && /(bleu|blanc|rouge)/i.exec(k);
        if (m && fini(v) && v >= 0) restants[m[1].toLowerCase()] = Math.round(v);
      }
    }
    const out = { auj: c(auj), demain: c(demain), restants: Object.keys(restants).length ? restants : null };
    return out.auj || out.demain ? out : null;
  }

  /** L'annonce : les enceintes de la maison (hubAnnouncer), la dernière phrase dite. */
  function annonce(annonceur, nomDe = (id) => id) {
    if (!annonceur || !annonceur.tts || !Array.isArray(annonceur.speakers) || !annonceur.speakers.length) return null;
    return {
      enceintes: annonceur.speakers.map((id) => ({ id, nom: texte(nomDe(id), 60) || id })),
      dernier: texte(annonceur.tts.attributes && annonceur.tts.attributes.dernier_message, 200),
    };
  }

  /** Assist : les derniers échanges (hubV4AssistLines), des idées ; on attend tant que la dernière bulle est la nôtre. */
  function assist(lignes, idees = []) {
    const l = (Array.isArray(lignes) ? lignes : []).map((x) => ({ de: x.from === "me" ? "moi" : "maison", texte: texte(x.text, 600), erreur: !!x.error })).filter((x) => x.texte);
    return { lignes: l, idees: (Array.isArray(idees) ? idees : []).map((x) => texte(x, 80)).filter(Boolean).slice(0, 3), attente: !!l.length && l[l.length - 1].de === "moi" };
  }

  /** Qui est là : chaque personne, à la maison d'abord (hubV4Presence dit depuis quand). */
  function presence(personnes, nomDe, motDe, maintenant = new Date()) {
    const l = (Array.isArray(personnes) ? personnes : []).map((s) => {
      const nom = texte(nomDe(s), 60) || "Quelqu'un";
      return { nom, la: s.state === "home", mot: heures(typeof motDe === "function" ? motDe(s, maintenant) : s.state) };
    });
    if (!l.length) return null;
    return l.sort((a, b) => Number(b.la) - Number(a.la) || a.nom.localeCompare(b.nom, "fr"));
  }

  /** Une machine (capteur SmartThings avec `appareil`) : ce qu'elle fait, ce qui reste. `vue` = hubV4MachineView. */
  function machine(s, nom, piece, vue = null, maintenant = Date.now()) {
    const a = s.attributes || {};
    const phase = s.state === "En marche" ? "marche" : s.state === "En pause" ? "pause" : s.state === "Terminé" ? "fini" : "arret";
    const v = typeof vue === "function" ? vue(s, maintenant) : null;
    const depuis = Date.parse(s.last_changed);
    return {
      id: s.entity_id, nom: texte(nom, 60) || texte(a.appareil, 60) || "Machine", appareil: texte(a.appareil, 40), piece: piece || null, phase,
      cycle: texte(a.cycle, 40).toLowerCase(), fin: texte(a.fin_heure, 8) || null,
      reste: fini(a.reste_minutes) ? Math.max(0, Math.round(a.reste_minutes)) : null,
      avance: v && fini(v.progress) ? Math.round(v.progress) : phase === "fini" ? 100 : null,
      depuis: fini(depuis) ? depuis : null,
    };
  }

  /** Le ballon d'eau chaude : sa température si on la connaît (et son remplissage, hubV4TankLevel), la consigne, le mode. */
  function ballon(s, nom, limites, niveauDe = null, consigneDe = null) {
    if (!s || !s.attributes) return null;
    const a = s.attributes, fait = fini(a.current_temperature) ? arrondi(a.current_temperature) : null;
    const lim = limites || { step: 0.5, min: 5, max: 30 };
    const marche = s.state !== "off" && s.state !== "unavailable" && s.state !== "unknown";
    const c = marche ? (typeof consigneDe === "function" ? consigneDe(s) : a.temperature) : null;
    const niveau = fait != null && typeof niveauDe === "function" ? niveauDe(fait, a.max_temp) : null;
    return {
      id: s.entity_id, nom: texte(nom, 60) || "Eau chaude", etat: s.state, fait, niveau: fini(niveau) ? Math.round(niveau * 100) : null,
      consigne: fini(c) ? c : null, mode: typeof a.preset_mode === "string" ? a.preset_mode : null,
      modes: Array.isArray(a.preset_modes) ? a.preset_modes.filter((m) => typeof m === "string") : [],
      pas: lim.step, min: lim.min, max: lim.max, reglable: s.state === "heat",
    };
  }

  /** Le genre d'un appareil de sécurité : ce qu'on en dessine. */
  function genreSecu(s) {
    const d = s.entity_id.split(".")[0], c = s.attributes && s.attributes.device_class;
    if (d === "lock") return "serrure";
    if (d === "siren" || d === "alarm_control_panel") return "alarme";
    if (d === "cover") return "portail";
    if (c === "door" || c === "opening") return "porte";
    if (c === "garage_door") return "portail";
    if (c === "window") return "fenetre";
    if (c === "smoke" || c === "gas" || c === "carbon_monoxide" || c === "heat") return "fumee";
    return "alerte";
  }
  /** La sécurité : chaque appareil (ce qui cloche d'abord), et le journal des dernières 24 h s'il est lu. */
  function securite(etats, { souci, mot, nom }, journal = []) {
    const l = (Array.isArray(etats) ? etats : []).map((s) => ({
      id: s.entity_id, nom: texte(nom(s), 60), genre: genreSecu(s), souci: !!souci(s), mot: texte(mot(s), 40),
      ouvert: s.state === "on" || s.state === "open" || s.state === "unlocked",
    }));
    if (!l.length) return null;
    l.sort((a, b) => Number(b.souci) - Number(a.souci) || a.nom.localeCompare(b.nom, "fr"));
    return { appareils: l.slice(0, 16), journal: (Array.isArray(journal) ? journal : []).slice(0, 6) };
  }

  // ---------------------------------------------------------------- Mise en forme sûre (normaliser)

  const nombre = (v) => (fini(v) ? v : null);
  const tab = (v) => (Array.isArray(v) ? v : []);
  const COUL = new Set(["bleu", "blanc", "rouge"]);
  const sains = {
    meteo: (m) => ({
      t: nombre(m.t), ressenti: nombre(m.ressenti), temps: texte(m.temps, 40), ic: texte(m.ic, 20) || "cloud",
      vent: m.vent && fini(m.vent.kmh) ? { kmh: m.vent.kmh, rafales: nombre(m.vent.rafales), de: nombre(m.vent.de), mot: texte(m.vent.mot, 30) } : null,
      humidite: nombre(m.humidite),
      heures: tab(m.heures).filter((x) => x && fini(x.h)).slice(0, 12).map((x) => ({ h: x.h, t: nombre(x.t), ic: texte(x.ic, 20) || "cloud", pluie: nombre(x.pluie) })),
      jours: tab(m.jours).filter((x) => x && fini(x.min) && fini(x.max)).slice(0, 4).map((x) => ({ nom: texte(x.nom, 10), ic: texte(x.ic, 20) || "cloud", min: x.min, max: x.max, de: nombre(x.de) ?? 0, a: nombre(x.a) ?? 1, pluie: nombre(x.pluie) })),
    }),
    tempo: (t) => {
      const c = (x) => (COUL.has(x) ? x : null), r = t.restants && typeof t.restants === "object" ? t.restants : null;
      const restants = r ? Object.fromEntries(["bleu", "blanc", "rouge"].filter((k) => fini(r[k])).map((k) => [k, r[k]])) : null;
      return { auj: c(t.auj), demain: c(t.demain), restants: restants && Object.keys(restants).length ? restants : null };
    },
    annonce: (a) => (tab(a.enceintes).length ? { enceintes: tab(a.enceintes).filter((e) => e && typeof e.id === "string").map((e) => ({ id: e.id, nom: texte(e.nom, 60) || e.id })), dernier: texte(a.dernier, 200) } : null),
    assist: (a) => ({ lignes: tab(a.lignes).filter((l) => l && texte(l.texte)).slice(-8).map((l) => ({ de: l.de === "moi" ? "moi" : "maison", texte: texte(l.texte, 600), erreur: !!l.erreur })), idees: tab(a.idees).map((x) => texte(x, 80)).filter(Boolean).slice(0, 3), attente: !!a.attente }),
    presence: (l) => (tab(l).length ? tab(l).filter((p) => p && texte(p.nom)).slice(0, 8).map((p) => ({ nom: texte(p.nom, 60), la: !!p.la, mot: texte(p.mot, 80) })) : null),
    machines: (m) => {
      const l = tab(m.liste).filter((x) => x && typeof x.id === "string").slice(0, 6).map((x) => ({
        id: x.id, nom: texte(x.nom, 60) || "Machine", appareil: texte(x.appareil, 40), piece: typeof x.piece === "string" ? x.piece : null,
        phase: ["marche", "pause", "fini", "arret"].includes(x.phase) ? x.phase : "arret", cycle: texte(x.cycle, 40), fin: texte(x.fin, 8) || null,
        reste: nombre(x.reste), avance: nombre(x.avance), depuis: nombre(x.depuis),
      }));
      return l.length ? { liste: l, historique: !!m.historique } : null;
    },
    ballon: (b) => (typeof b.id === "string" ? {
      id: b.id, nom: texte(b.nom, 60) || "Eau chaude", etat: texte(b.etat, 20), fait: nombre(b.fait), niveau: nombre(b.niveau), consigne: nombre(b.consigne),
      mode: typeof b.mode === "string" ? b.mode : null, modes: tab(b.modes).filter((x) => typeof x === "string").slice(0, 6),
      pas: nombre(b.pas) || 0.5, min: nombre(b.min) ?? 5, max: nombre(b.max) ?? 65, reglable: !!b.reglable,
    } : null),
    securite: (s) => (tab(s.appareils).length ? {
      appareils: tab(s.appareils).filter((a) => a && typeof a.id === "string").slice(0, 16).map((a) => ({ id: a.id, nom: texte(a.nom, 60), genre: texte(a.genre, 12) || "alerte", souci: !!a.souci, mot: texte(a.mot, 40), ouvert: !!a.ouvert })),
      journal: tab(s.journal).filter((x) => x && texte(x.texte)).slice(0, 6).map((x) => ({ a: texte(x.a, 8), texte: texte(x.texte, 120) })),
      permis: !!s.permis,
    } : null),
  };
  function normaliser(out, brut) {
    for (const [cle, sain] of Object.entries(sains)) {
      const v = brut && brut[cle];
      let r = null;
      try { r = v && typeof v === "object" ? sain(v) : null; } catch { r = null; }
      out[cle] = r;
    }
  }

  // ---------------------------------------------------------------- Les icônes en plus (Tabler, MIT)
  // Gardées ici pour ne pas toucher cadran-icones.js : mêmes tracés 24 px.
  const MES_ICONES = {
    "message": ["M8 9h8", "M8 13h6", "M18 4a3 3 0 0 1 3 3v8a3 3 0 0 1 -3 3h-5l-5 3v-3h-2a3 3 0 0 1 -3 -3v-8a3 3 0 0 1 3 -3h12z"],
    "speakerphone": ["M18 8a3 3 0 0 1 0 6", "M10 8v11a1 1 0 0 1 -1 1h-1a1 1 0 0 1 -1 -1v-5", "M12 8l4.524 -3.77a.9 .9 0 0 1 1.476 .692v12.156a.9 .9 0 0 1 -1.476 .692l-4.524 -3.77h-8a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h8"],
    "users": ["M5 7a4 4 0 1 0 8 0a4 4 0 1 0 -8 0", "M3 21v-2a4 4 0 0 1 4 -4h4a4 4 0 0 1 4 4v2", "M16 3.13a4 4 0 0 1 0 7.75", "M21 21v-2a4 4 0 0 0 -3 -3.85"],
    "send": ["M10 14l11 -11", "M21 3l-6.5 18a.55 .55 0 0 1 -1 0l-3.5 -7l-7 -3.5a.55 .55 0 0 1 0 -1l18 -6.5"],
    "shield": ["M12 3a12 12 0 0 0 8.5 3a12 12 0 0 1 -8.5 15a12 12 0 0 1 -8.5 -15a12 12 0 0 0 8.5 -3"],
  };

  // ---------------------------------------------------------------- Le moteur

  let o = null; // les outils du moteur
  let chercherJournal = null; // posé par la partie « données », si le tableau de bord est là
  // Ce que la feuille garde d'un rendu à l'autre : le texte en cours, l'endroit choisi, ce qui vient de partir.
  const L = { annonce: { texte: "", ou: "partout", volume: 50, parti: null }, assist: { texte: "", vus: 0 }, machine: null, sel: null };
  const D = () => o.d();
  const icx = (n) => (Object.hasOwn(MES_ICONES, n) ? o.h`<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${MES_ICONES[n].map((d) => o.sg`<path d="${d}"/>`)}</svg>` : o.ic(n));
  const sec = (titre, contenu, cls = "") => o.h`<section class="${`sec ${cls}`.trim()}"><h2>${titre}</h2>${contenu}</section>`;
  const deg0 = (x) => `${o.nb(x, 0)}°`;

  // ----- La météo : la girouette (le vent autour, la température au centre), les heures ou les jours -----
  function girouette(m) {
    const crans = [];
    for (let k = 0; k < 16; k++) { const a = k * Math.PI / 8, r1 = k % 4 ? 52 : 49, r2 = 56; crans.push(o.sg`<line class="${k % 4 ? "gr-cran" : "gr-cran fort"}" x1="${(Math.sin(a) * r1).toFixed(1)}" y1="${(-Math.cos(a) * r1).toFixed(1)}" x2="${(Math.sin(a) * r2).toFixed(1)}" y2="${(-Math.cos(a) * r2).toFixed(1)}"/>`); }
    const v = m.vent, fleche = v && v.de != null
      // la flèche part d'où vient le vent et pointe vers le centre ; plus il souffle, plus elle est longue
      ? o.sg`<g class="gr-fleche" transform="${`rotate(${v.de})`}"><path class="gr-queue" d="${`M0 -56V${(-56 + 10 + Math.min(26, v.kmh / 2)).toFixed(1)}`}"/><path class="gr-pointe" d="${`M-5.5 ${(-46 + Math.min(26, v.kmh / 2)).toFixed(1)}L0 ${(-38 + Math.min(26, v.kmh / 2)).toFixed(1)}L5.5 ${(-46 + Math.min(26, v.kmh / 2)).toFixed(1)}Z`}"/></g>`
      : null;
    return o.h`<div class="girouette">
      <svg viewBox="-64 -64 128 128" aria-hidden="true"><circle class="gr-fond" r="58"/>${crans}
        <text class="gr-n" y="-38" text-anchor="middle" dominant-baseline="middle">N</text>${fleche}</svg>
      <div class="gr-centre">${m.t != null ? o.h`<b class="n">${o.deg(m.t)}</b>` : null}<span>${o.ic(m.ic)}</span></div></div>`;
  }
  function incMeteo() {
    const m = D().meteo;
    if (!m) return null;
    const v = m.vent;
    const ventDit = v ? [v.mot || "du vent", `${v.kmh} km/h`, v.de != null ? venantDe(v.de) : "", v.rafales && v.rafales > v.kmh + 9 ? `rafales à ${v.rafales}` : ""].filter(Boolean).join(", ") : "";
    const etat = [m.temps, m.ressenti != null ? `ressenti ${o.deg(m.ressenti)}` : ""].filter(Boolean).join(", ") || "Le temps qu'il fait";
    const mots = o.h`<div class="mt-mots">
      <b>${m.temps || "Dehors"}</b>
      ${m.ressenti != null ? o.h`<span>ressenti <b class="n">${o.deg(m.ressenti)}</b></span>` : null}
      ${ventDit ? o.h`<span>${o.ic("wind")}${ventDit}</span>` : null}
      ${m.humidite != null ? o.h`<span>${o.ic("droplet")}humidité <span class="n">${m.humidite} %</span></span>` : null}</div>`;
    const lesHeures = m.heures.length ? sec("Heure par heure", o.h`<ol class="mt-heures">${m.heures.map((x) => o.h`<li><small class="n">${x.h} h</small>${o.ic(x.ic)}<b class="n">${x.t != null ? deg0(x.t) : ""}</b>${x.pluie != null ? o.h`<small class="mt-pluie n">${x.pluie} %</small>` : null}</li>`)}</ol>`) : null;
    const lesJours = m.jours.length ? sec("Les jours qui viennent", o.h`<ol class="mt-jours">${m.jours.map((x) => o.h`<li aria-label="${`${x.nom} : de ${deg0(x.min)} à ${deg0(x.max)}${x.pluie != null ? `, pluie possible ${x.pluie} %` : ""}`}">
        <span class="mt-nom">${x.nom}</span>${o.ic(x.ic)}<span class="n mt-min">${deg0(x.min)}</span>
        <span class="mt-barre" aria-hidden="true"><i style="${`--de:${(x.de * 100).toFixed(1)}%;--a:${(x.a * 100).toFixed(1)}%`}"></i></span><b class="n">${deg0(x.max)}</b>
        ${x.pluie != null ? o.h`<small class="mt-pluie n">${o.ic("cloud-rain")}${x.pluie} %</small>` : o.h`<small class="mt-pluie"></small>`}</li>`)}</ol>`) : null;
    return o.gabarit("meteo", "Météo", o.ic(m.ic), etat, [o.h`<div class="mt-maintenant">${girouette(m)}${mots}</div>`, lesHeures, lesJours], null);
  }

  // ----- Tempo : deux pierres, la couleur du jour et celle de demain -----
  const MOT_COUL = { bleu: "Bleu", blanc: "Blanc", rouge: "Rouge" };
  const pierre = (c, petite = false) => o.h`<svg class="${`pierre${petite ? " petite" : ""}`}" data-c="${c || "inconnu"}" viewBox="0 0 60 44" aria-hidden="true"><path class="pi-corps" d="M8 14C11 5 24 2 34 3s20 6 22 15-3 19-15 22-27 2-32-6S5 22 8 14Z"/><path class="pi-reflet" d="M14 13c4-5 11-7 18-6"/></svg>`;
  function incTempo() {
    const t = D().tempo;
    if (!t) return null;
    const jour = (nom, c, attente) => o.h`<figure class="tp-jour" data-c="${c || "inconnu"}">${pierre(c)}<figcaption><small>${nom}</small><b>${c ? MOT_COUL[c] : attente}</b></figcaption></figure>`;
    const etat = t.auj ? `Jour ${t.auj} aujourd'hui.${t.demain ? ` Demain : ${t.demain}.` : " Demain : pas encore connu."}` : `Demain : ${t.demain}.`;
    const conseil = t.auj === "rouge" ? "Jour rouge : le courant est cher de 6 h à 22 h." : t.demain === "rouge" ? "Demain est un jour rouge : le courant sera cher de 6 h à 22 h." : "";
    const r = t.restants;
    return o.gabarit("tempo", "Tempo", pierre(t.auj, true), etat, [
      o.h`<div class="tp-pierres">${jour("Aujourd'hui", t.auj, "Inconnu")}${jour("Demain", t.demain, "Vers 11 h")}</div>`,
      o.h`<p class="mot tp-note">${conseil ? o.h`<b>${conseil}</b>` : null} Un jour Tempo va de 6 h à 6 h le lendemain.${t.demain ? "" : " La couleur de demain arrive en fin de matinée."}</p>`,
      r ? sec("Jours restants", o.h`<ul class="tp-restants">${["bleu", "blanc", "rouge"].filter((k) => r[k] != null).map((k) => o.h`<li>${pierre(k, true)}<b class="n">${r[k]}</b><span>${MOT_COUL[k].toLowerCase()}${r[k] > 1 ? "s" : ""}</span></li>`)}</ul>`) : null,
    ], "L'énergie de la maison", "energie");
  }

  // ----- L'annonce : où, quoi, à quel volume -----
  const IDEES = ["À table !", "On part dans 5 minutes", "Extinction des feux"];
  const VOLUMES = [30, 50, 70];
  const partiRecent = () => L.annonce.parti && Date.now() - L.annonce.parti.quand < 8000;
  function incAnnonce() {
    const a = D().annonce;
    if (!a) return null;
    const A = L.annonce;
    if (A.ou !== "partout" && A.ou !== "carillon" && !a.enceintes.some((e) => e.id === A.ou)) A.ou = "partout";
    const ou = [["partout", a.enceintes.length > 1 ? "Partout" : a.enceintes[0].nom], ...(a.enceintes.length > 1 ? a.enceintes.map((e) => [e.id, e.nom]) : []), ["carillon", "Carillon"]];
    const carillon = A.ou === "carillon", vide = !A.texte.trim();
    const champ = o.h`<textarea id="cd-ix-annonce" class="champ" rows="3" maxlength="200" placeholder="Le dîner est prêt" aria-label="Ce que la maison dira" ${{ hidden: carillon }}></textarea>`;
    champ.value = A.texte;
    const p = A.parti;
    const etat = p ? `Envoyée à ${p.a}${p.texte ? ` : « ${p.texte} »` : " : le carillon"}.` : a.dernier ? `Dernière annonce : « ${a.dernier} »` : "La maison le dit à voix haute.";
    return o.gabarit("annonce", "Annonce", o.h`<i class="${`haut-parleur${partiRecent() ? " parle" : ""}`}">${icx("speakerphone")}<i></i><i></i></i>`, etat, [
      sec("Où", o.h`<div class="seg seg-large" role="group" aria-label="Où">${ou.map(([id, nom]) => o.h`<button data-ix="${`annonce-ou:${id}`}" aria-pressed="${A.ou === id}">${nom}</button>`)}</div>`),
      carillon ? o.h`<p class="mot">Le carillon sonne, sans rien dire.</p>` : o.h`<section class="sec"><h2>Ce qu'elle dira</h2>${champ}
        <div class="idees" role="group" aria-label="Idées">${IDEES.map((x, i) => o.h`<button class="btn idee" data-ix="${`annonce-idee:${i}`}">${x}</button>`)}</div></section>`,
      sec("Volume", o.h`<div class="seg seg-large" role="group" aria-label="Volume">${VOLUMES.map((v) => o.h`<button data-ix="${`annonce-vol:${v}`}" aria-pressed="${A.volume === v}"><span class="n">${v} %</span></button>`)}</div>`),
      o.h`<button class="btn btn-fort grande envoyer" data-ix="annonce-envoyer" ${{ disabled: !carillon && vide }}>${icx("speakerphone")}${carillon ? "Faire sonner" : "Annoncer"}</button>`,
    ], null);
  }

  // ----- Assist : la conversation, un champ -----
  function incAssist() {
    const a = D().assist;
    if (!a) return null;
    const champ = o.h`<input id="cd-ix-assist" class="champ" type="text" maxlength="300" autocomplete="off" placeholder="Demande à la maison…" aria-label="Ta demande">`;
    champ.value = L.assist.texte;
    const fil = a.lignes.length || a.attente
      ? o.h`<ol class="as-fil" aria-live="polite">${a.lignes.map((l) => o.h`<li class="${`bulle de-${l.de}${l.erreur ? " erreur" : ""}`}">${l.texte}</li>`)}${a.attente ? o.h`<li class="bulle de-maison attente" aria-label="La maison réfléchit"><i></i><i></i><i></i></li>` : null}</ol>`
      : o.h`<p class="mot as-vide">Demande en français : « éteins le salon », « quel temps demain ? ».</p>`;
    return o.gabarit("assist", "Assist", icx("message"), a.attente ? "La maison réfléchit…" : "Écris à la maison, elle te répond.", [
      fil,
      a.idees.length ? o.h`<div class="idees" role="group" aria-label="Idées">${a.idees.map((x, i) => o.h`<button class="btn idee" data-ix="${`assist-idee:${i}`}">${x}</button>`)}</div>` : null,
      o.h`<div class="as-champ">${champ}<button class="btn btn-rond btn-fort" data-ix="assist-envoyer" aria-label="Envoyer" ${{ disabled: !L.assist.texte.trim() }}>${icx("send")}</button></div>`,
    ], "La fenêtre Assist", { "data-ix": "voir:assist" });
  }

  // ----- Qui est là : une pastille par personne, allumée quand elle est à la maison -----
  const initiale = (nom) => (Array.from(nom.trim())[0] || "?").toUpperCase();
  const pastille = (p) => o.h`<i class="${`pr-pastille${p.la ? " la" : ""}`}" aria-hidden="true">${initiale(p.nom)}</i>`;
  const motPresence = (l) => { const n = l.filter((p) => p.la).length; return n === 0 ? "Personne à la maison." : n === l.length ? (l.length > 1 ? "Tout le monde est là." : `${l[0].nom} est à la maison.`) : `${n} sur ${l.length} à la maison.`; };
  function incPresence() {
    const l = D().presence;
    if (!l) return null;
    return o.gabarit("presence", "Qui est là", icx("users"), motPresence(l), [
      o.h`<ul class="pr-liste">${l.map((p) => o.h`<li class="${p.la ? "la" : ""}">${pastille(p)}<span><b>${p.nom}</b><small>${p.mot}</small></span></li>`)}</ul>`,
    ], "Les comptes", "reglages");
  }

  // ----- Les machines : le hublot, l'avancée en arc autour, le tambour qui tourne -----
  const machineVue = () => { const m = D().machines; if (!m) return null; return m.liste.find((x) => x.id === L.machine) || m.liste.find((x) => x.phase !== "arret") || m.liste[0]; };
  function hublot(x) {
    const av = x.avance != null ? o.borne(x.avance, 0, 100) : 0;
    return o.h`<svg class="${`hublot ${x.phase}`}" viewBox="0 0 120 132" aria-hidden="true">
      <rect class="hb-caisse" x="4" y="4" width="112" height="124" rx="16"/><path class="hb-filet" d="M4 28h112"/><circle class="hb-bouton" cx="18" cy="16" r="4"/><circle class="hb-bouton" cx="31" cy="16" r="4"/><rect class="hb-ecran" x="72" y="11" width="32" height="10" rx="3"/>
      <circle class="hb-piste" cx="60" cy="78" r="44" pathLength="100"/>${x.avance != null ? o.sg`<circle class="hb-avance" cx="60" cy="78" r="44" pathLength="100" style="${`stroke-dasharray:${av.toFixed(1)} 100`}"/>` : null}
      <circle class="hb-porte" cx="60" cy="78" r="37"/><circle class="hb-verre" cx="60" cy="78" r="29"/>
      <g class="hb-tambour"><path d="M60 52v9M82.5 91l-7.8-4.5M37.5 91l7.8-4.5"/><circle cx="60" cy="78" r="23"/></g>
      ${x.phase === "fini" ? o.sg`<path class="hb-linge" d="M37 86c7-6 14 4 23-1s15-5 23 1v2a29 29 0 0 1-46 0Z"/>` : null}
      <path class="hb-reflet" d="M40 66a24 24 0 0 1 14-11"/></svg>`;
  }
  function etatMachine(x) {
    if (x.phase === "marche") return [x.fin ? `fin vers ${heures(x.fin)}` : "en marche", x.reste != null ? `encore ${minutes(x.reste)}` : ""].filter(Boolean).join(", ");
    if (x.phase === "pause") return "en pause";
    if (x.phase === "fini") return x.depuis ? `a fini à ${hhmm(x.depuis)}` : "a fini";
    return "à l'arrêt";
  }
  function incMachine() {
    const m = D().machines, x = machineVue();
    if (!x) return null;
    const gros = x.phase === "marche" ? (x.fin ? heures(x.fin) : x.reste != null ? minutes(x.reste) : "En marche") : x.phase === "pause" ? "En pause" : x.phase === "fini" ? "Fini" : "À l'arrêt";
    const sous = x.phase === "marche" ? [x.fin ? "fin prévue" : "", x.reste != null && x.fin ? `encore ${minutes(x.reste)}` : ""].filter(Boolean).join(", ")
      : x.phase === "fini" ? `${x.depuis ? `depuis ${hhmm(x.depuis)}, ` : ""}${/linge/i.test(x.appareil || x.nom) ? "le linge attend" : /vaisselle/i.test(x.appareil || x.nom) ? "la vaisselle attend" : "elle attend"}` : "";
    return o.gabarit("machine", x.nom, o.ic("wash-machine"), `${o.majuscule(etatMachine(x))}.`, [
      o.h`<div class="ma-objet">${hublot(x)}<div class="ma-mots"><b class="n">${gros}</b>${sous ? o.h`<span>${sous}</span>` : null}${x.cycle ? o.h`<span>programme ${x.cycle}</span>` : null}${x.avance != null && x.phase !== "fini" ? o.h`<span class="n">${x.avance} % du cycle</span>` : null}</div></div>`,
      m.liste.length > 1 ? sec("Les machines", o.h`<div class="ma-liste" role="group" aria-label="Les machines">${m.liste.map((y) => o.h`<button class="btn" data-ix="${`machine:${y.id}`}" aria-pressed="${y.id === x.id}">${o.ic("wash-machine")}<span><b>${y.nom}</b><small>${etatMachine(y)}</small></span></button>`)}</div>`) : null,
    ], m.historique ? "Son historique" : null, { "data-ix": `voir:historique:${x.id}` });
  }

  // ----- L'eau chaude : le ballon, rempli à sa température si on la connaît, la braise dessous quand on relance -----
  const relance = (b) => b.mode === "boost";
  function dessinBallon(b) {
    const h = b.niveau != null ? o.borne(b.niveau, 0, 100) : null, y = h != null ? (14 + 112 * (1 - h / 100)).toFixed(1) : null;
    return o.h`<svg class="${`ballon-grand${relance(b) ? " relance" : ""}`}" viewBox="0 0 90 160" aria-hidden="true">
      <ellipse class="bl-braise" cx="45" cy="150" rx="30" ry="6"/><path class="bl-flamme" d="M45 155c-6-3-7-8-3-13 0 3 2 4 3 4 1-4 3-6 6-8-1 4 2 6 2 10 0 4-3 7-8 7Z"/>
      <rect class="bl-pied" x="20" y="132" width="10" height="11" rx="3"/><rect class="bl-pied" x="60" y="132" width="10" height="11" rx="3"/>
      <defs><clipPath id="cd-bl-cuve"><rect x="12" y="14" width="66" height="122" rx="30"/></clipPath></defs>
      <rect class="bl-cuve" x="12" y="14" width="66" height="122" rx="30"/>
      ${y != null ? o.sg`<g clip-path="url(#cd-bl-cuve)"><rect class="bl-eau" x="12" y="${y}" width="66" height="${(136 - y).toFixed(1)}"/><path class="bl-surface" d="${`M12 ${y}h66`}"/></g>` : null}
      <path class="bl-reflet" d="M22 44c0-12 6-20 14-24-4 8-6 16-6 26v50c0 6-8 6-8 0Z"/><rect class="bl-bord" x="12" y="14" width="66" height="122" rx="30"/>
      <path class="bl-tuyau" d="M33 14V4M57 14V4"/></svg>`;
  }
  function incEau() {
    const b = D().ballon;
    if (!b) return null;
    const nomM = (m) => o.nomMode(m);
    const autres = b.modes.filter((m) => m !== "boost"), peutRelancer = b.modes.includes("boost");
    const etat = b.etat === "off" ? "À l'arrêt." : relance(b) ? "Relance en cours : le ballon chauffe." : [b.mode ? nomM(b.mode) : "", b.consigne != null ? `consigne ${deg0(b.consigne)}` : ""].filter(Boolean).join(", ") + ".";
    const pasConsigne = b.reglable && b.consigne != null ? o.h`<div class="pas"><button class="btn" data-ix="eau-pas:-1" aria-label="Baisser la consigne" ${{ disabled: b.consigne - b.pas < b.min - 1e-9 }}>${o.ic("minus")}</button><output class="n" aria-label="Consigne">${deg0(b.consigne)}</output><button class="btn" data-ix="eau-pas:1" aria-label="Monter la consigne" ${{ disabled: b.consigne + b.pas > b.max + 1e-9 }}>${o.ic("plus")}</button></div>` : null;
    return o.gabarit("eau", "Eau chaude", o.ic("droplet"), etat, [
      o.h`<div class="ea-objet">${dessinBallon(b)}<div class="ea-mots">
        ${b.fait != null ? o.h`<b class="n">${deg0(b.fait)}</b><span>dans le ballon</span>` : b.consigne != null ? o.h`<b class="n">${deg0(b.consigne)}</b><span>de consigne</span>` : o.h`<b>${b.etat === "off" ? "Arrêt" : "En service"}</b>`}
        ${b.fait != null && b.consigne != null ? o.h`<span>consigne <span class="n">${deg0(b.consigne)}</span></span>` : null}
        ${relance(b) ? o.h`<span class="ea-relance">${o.ic("flame")}relance en cours</span>` : b.mode ? o.h`<span>${nomM(b.mode)}</span>` : null}
        ${b.fait == null ? o.h`<small class="mot">Le hub ne dit pas la température de l'eau.</small>` : null}</div></div>`,
      pasConsigne ? sec("Consigne", pasConsigne, "ea-consigne") : null,
      autres.length ? sec("Mode", o.h`<div class="seg seg-large" role="group" aria-label="Mode">${autres.map((m) => o.h`<button data-ix="${`eau-mode:${m}`}" aria-pressed="${b.mode === m}">${nomM(m)}</button>`)}</div>`) : null,
      peutRelancer ? o.h`<button class="${`btn grande relancer${relance(b) ? "" : " btn-fort"}`}" data-ix="eau-mode:boost" aria-pressed="${relance(b)}" ${{ disabled: relance(b) || b.etat === "off" }}>${o.ic("flame")}${relance(b) ? "Relance en cours" : "Relancer maintenant"}</button>` : null,
    ], "Le chauffage", { "data-ix": "voir:chauffage" });
  }

  // ----- La sécurité : chaque porte, fenêtre, serrure ou détecteur dessiné dans son état -----
  function objetSecu(a) {
    const o_ = a.ouvert, sg = o.sg;
    let dedans;
    if (a.genre === "porte" || a.genre === "portail") dedans = o_
      ? sg`<rect class="se-cadre" x="7" y="3" width="26" height="42" rx="3"/><rect class="se-vide" x="10" y="6" width="20" height="39" rx="1.5"/><path class="se-battant" d="M10 6 22 10V42L10 45Z"/><circle class="se-poignee" cx="19.5" cy="27" r="1.4"/>`
      : sg`<rect class="se-cadre" x="7" y="3" width="26" height="42" rx="3"/><rect class="se-battant" x="10" y="6" width="20" height="39" rx="1.5"/><rect class="se-moulure" x="13" y="10" width="14" height="13" rx="1.5"/><rect class="se-moulure" x="13" y="27" width="14" height="13" rx="1.5"/><circle class="se-poignee" cx="27" cy="26" r="1.4"/>`;
    else if (a.genre === "fenetre") dedans = o_
      ? sg`<rect class="se-cadre" x="4" y="6" width="32" height="36" rx="3"/><rect class="se-vide" x="7" y="9" width="26" height="30" rx="1.5"/><rect class="se-vitre" x="7" y="9" width="12.5" height="30" rx="1.5"/><path class="se-battant vitre" d="M20.5 9 29 13V35L20.5 39Z"/>`
      : sg`<rect class="se-cadre" x="4" y="6" width="32" height="36" rx="3"/><rect class="se-vitre" x="7" y="9" width="12.5" height="30" rx="1.5"/><rect class="se-vitre" x="20.5" y="9" width="12.5" height="30" rx="1.5"/>`;
    else if (a.genre === "serrure") dedans = sg`<path class="se-anse" d="${o_ ? "M13 21v-8a7 7 0 0 1 14 0v-2" : "M13 21v-6a7 7 0 0 1 14 0v6"}"/><rect class="se-battant" x="9" y="21" width="22" height="19" rx="4"/><circle class="se-trou" cx="20" cy="29" r="2.2"/><path class="se-trou" d="M20 30v4"/>`;
    else if (a.genre === "fumee") dedans = sg`<circle class="se-battant" cx="20" cy="24" r="15"/><circle class="se-cadre fin" cx="20" cy="24" r="10"/><path class="se-grille" d="M14 21h12M13 24h14M14 27h12"/><circle class="se-led" cx="20" cy="15.5" r="2"/>`;
    else dedans = sg`<path class="se-battant" d="M20 5a17 17 0 0 0 12 4a17 17 0 0 1 -12 32a17 17 0 0 1 -12 -32a17 17 0 0 0 12 -4"/>`;
    return o.h`<svg class="${`se-objet ${a.genre}`}" viewBox="0 0 40 48" aria-hidden="true">${dedans}</svg>`;
  }
  function incSecurite() {
    const s = D().securite;
    if (!s) return null;
    const soucis = s.appareils.filter((a) => a.souci);
    const etat = soucis.length === 0 ? "Tout est calme." : soucis.length === 1 ? `${soucis[0].nom} : ${soucis[0].mot.toLowerCase()}.` : `${soucis.length} choses à voir.`;
    return o.gabarit("securite", "Sécurité", icx("shield"), etat, [
      o.h`<ul class="se-grille">${s.appareils.map((a) => o.h`<li class="${a.souci ? "souci" : ""}">${objetSecu(a)}<span><b>${a.nom}</b><small>${a.mot}</small></span></li>`)}</ul>`,
      s.journal.length ? sec("Ces dernières 24 heures", o.h`<ol class="se-journal">${s.journal.map((x) => o.h`<li><time class="n">${x.a}</time><span>${x.texte}</span></li>`)}</ol>`) : null,
    ], s.permis ? "Le journal" : null, { "data-ix": "voir:journal" });
  }

  // ---------------------------------------------------------------- Les entrées, sur l'accueil
  const SERVICE = { porte: "securite", fumee: "securite", dehors: "meteo" };
  function lien(ou, x) {
    const d = D();
    if (ou === "service" && x && Object.hasOwn(SERVICE, x.genre) && d[SERVICE[x.genre]]) return { "data-inc": SERVICE[x.genre], "aria-label": `${x.texte}. Ouvrir ${SERVICE[x.genre] === "meteo" ? "la météo" : "la sécurité"}.` };
    if ((ou === "chauffage" || ou === "synoptique") && d.ballon) return { "data-inc": "eau", "aria-label": ou === "chauffage" ? "Le chauffage et l'eau chaude : ouvrir l'eau chaude" : "Ouvrir l'eau chaude" };
    return null;
  }
  function entrees(ou) {
    const d = D();
    if (ou === "hg" && d.presence) {
      return o.h`<button class="presence-entree" data-inc="presence" aria-label="${`Qui est là : ${motPresence(d.presence)}`}">${d.presence.slice(0, 5).map(pastille)}<span>${motPresence(d.presence).replace(/\.$/, "")}</span></button>`;
    }
    if (ou === "legende" && d.tempo) {
      const t = d.tempo;
      return o.h`<button class="tempo-entree" data-inc="tempo" aria-label="${`Tempo : aujourd'hui ${t.auj || "inconnu"}, demain ${t.demain || "pas encore connu"}`}">${pierre(t.auj, true)}${pierre(t.demain, true)}Tempo</button>`;
    }
    // parler à la maison : lui écrire (Assist), ou lui faire dire une phrase (annonce)
    if (ou === "bd" && (d.annonce || d.assist)) {
      return o.h`<div class="parler" role="group" aria-label="Parler à la maison">
        ${d.assist ? o.h`<button class="btn" data-inc="assist" aria-label="Écrire à la maison">${icx("message")}Écrire</button>` : null}
        ${d.annonce ? o.h`<button class="btn" data-inc="annonce" aria-label="Faire une annonce dans la maison">${icx("speakerphone")}Annonce</button>` : null}</div>`;
    }
    if (ou === "rail" && d.assist) return o.h`<button data-inc="assist" aria-label="Écrire à la maison" title="Écrire à la maison">${icx("message")}</button>`;
    return null;
  }

  // ---------------------------------------------------------------- Les gestes
  const champ = () => { const a = document.activeElement; return a && (a.id === "cd-ix-annonce" || a.id === "cd-ix-assist") ? a : null; };
  function envoyerAnnonce() {
    const a = D().annonce, A = L.annonce;
    if (!a) return false;
    const t = A.texte.trim();
    if (A.ou !== "carillon" && !t) return false;
    o.ordre("annonce", A.ou, A.ou === "carillon" ? "" : t, A.volume);
    const m = o.hm(o.d().maintenant);
    A.parti = { texte: A.ou === "carillon" ? "" : t, a: `${m[0]} h ${String(m[1]).padStart(2, "0")}`, quand: Date.now() };
    A.texte = "";
    return true;
  }
  function demander(t) {
    t = String(t || "").trim();
    if (!t || !D().assist) return false;
    o.ordre("assist", t);
    L.assist.texte = "";
    return true;
  }
  function clic(d, b) {
    // le jour regardé, touché de nouveau : sa météo
    if (d.jour != null && +d.jour === o.S.jour && o.S.jour === 0 && D().meteo && o.S.apercu == null) { o.ouvrirInc("meteo"); return true; }
    // la fenêtre d'une pièce qui n'a qu'une machine : la machine
    if (d.ouvrir) {
      const p = D().pieces.find((x) => x.id === d.ouvrir), m = D().machines;
      const x = p && m && !p.lampes.length && !p.volets.length ? m.liste.find((y) => y.piece === p.nom) : null;
      if (x) { L.machine = x.id; o.ouvrirInc("machine"); return true; }
      return false;
    }
    const ix = d.ix;
    if (!ix) return false;
    const k = ix.indexOf(":"), quoi = k < 0 ? ix : ix.slice(0, k), v = k < 0 ? "" : ix.slice(k + 1);
    switch (quoi) {
      case "annonce-ou": L.annonce.ou = v; return true;
      case "annonce-vol": L.annonce.volume = +v || 50; return true;
      case "annonce-idee": L.annonce.texte = IDEES[+v] || ""; L.sel = { id: "cd-ix-annonce", a: L.annonce.texte.length, b: L.annonce.texte.length, focus: true }; return true;
      case "annonce-envoyer": envoyerAnnonce(); return true;
      case "assist-idee": { const a = D().assist; demander(a && a.idees[+v]); return true; }
      case "assist-envoyer": demander(L.assist.texte); L.sel = { id: "cd-ix-assist", a: 0, b: 0, focus: true }; return true;
      case "machine": L.machine = v; return true;
      case "eau-mode": { const bl = D().ballon; if (bl) o.ordre("eau", bl.id, "mode", v); return true; }
      case "eau-pas": {
        const bl = D().ballon;
        if (!bl || bl.consigne == null) return true;
        o.ordre("eau", bl.id, "consigne", o.borne(Math.round((bl.consigne + (+v) * bl.pas) / bl.pas) * bl.pas, bl.min, bl.max));
        return true;
      }
      case "voir": {
        if (v === "chauffage") { o.fermerInc(); o.S.ecran = "chauffage"; return true; }
        const j = v.indexOf(":");
        o.ordre("voir", j < 0 ? v : v.slice(0, j), j < 0 ? undefined : v.slice(j + 1));
        return "fait";
      }
      default: return false;
    }
  }
  // Ce qu'on tape vit dans L : un nouveau rendu (l'état du hub a changé) le remet, avec le curseur.
  function aLaSaisie(ev) {
    const t = ev.target;
    if (!t || (t.id !== "cd-ix-annonce" && t.id !== "cd-ix-assist")) return;
    if (t.id === "cd-ix-annonce") L.annonce.texte = t.value; else L.assist.texte = t.value;
    L.sel = { id: t.id, a: t.selectionStart, b: t.selectionEnd };
    const bouton = o.$(t.id === "cd-ix-annonce" ? '[data-ix="annonce-envoyer"]' : '[data-ix="assist-envoyer"]');
    if (bouton) bouton.disabled = !t.value.trim();
  }
  const garderCurseur = () => { const c = champ(); if (c) L.sel = { id: c.id, a: c.selectionStart, b: c.selectionEnd }; };
  function clavier(ev) {
    const c = champ();
    if (!c || ev.key !== "Enter" || ev.shiftKey || ev.isComposing) return false;
    ev.preventDefault();
    if (c.id === "cd-ix-annonce" ? envoyerAnnonce() : demander(L.assist.texte)) { L.sel = { id: c.id, a: 0, b: 0, focus: true }; o.rendre(); }
    return true;
  }
  function apresRendu() {
    // le curseur du champ, là où il était
    const s = L.sel;
    if (s) {
      const e = o.$(`#${s.id}`);
      if (e && (s.focus || document.activeElement === e)) {
        if (document.activeElement !== e) e.focus({ preventScroll: true });
        try { e.setSelectionRange(Math.min(s.a, e.value.length), Math.min(s.b, e.value.length)); } catch { /* champ caché */ }
      }
      if (s.focus) L.sel = { ...s, focus: false };
    }
    // la conversation descend à la dernière bulle quand il en arrive une
    const fil = o.$(".as-fil"), a = D() && D().assist;
    if (fil && a) { const n = a.lignes.length * 2 + (a.attente ? 1 : 0); if (n !== L.assist.vus) { fil.scrollTop = fil.scrollHeight; L.assist.vus = n; } }
    if (o.S.inc === "securite" && typeof chercherJournal === "function") chercherJournal();
  }
  // L'effet immédiat d'un ordre sur D (rejoué sur chaque D reçu pendant 1,5 s : il ne doit rien doubler).
  function changement(nom, args) {
    if (nom === "eau") {
      const [id, quoi, v] = args;
      return (d) => { if (d.ballon && d.ballon.id === id) { if (quoi === "mode") d.ballon.mode = v; else if (quoi === "consigne") d.ballon.consigne = v; } };
    }
    if (nom === "assist") {
      const t = String(args[0] || "").trim();
      return (d) => {
        if (!d.assist) return;
        // déjà là (le hub l'a reçue, et peut-être déjà répondu) : rien à ajouter
        const deja = d.assist.lignes.slice(-2).some((l) => l.de === "moi" && l.texte === t);
        if (!deja) d.assist.lignes.push({ de: "moi", texte: t, erreur: false });
        d.assist.attente = d.assist.lignes[d.assist.lignes.length - 1].de === "moi";
      };
    }
    return null;
  }

  let ecoute = null;
  if (typeof cadranMoteur === "object") cadranMoteur.etendre("incrustations", (outils) => {
    o = outils;
    return {
      incs: { meteo: incMeteo, tempo: incTempo, annonce: incAnnonce, assist: incAssist, presence: incPresence, machine: incMachine, eau: incEau, securite: incSecurite },
      normaliser, clic, changement, clavier, apresRendu, lien, entrees,
      monter() {
        const r = o.racine();
        ecoute = { r, saisie: aLaSaisie, curseur: garderCurseur };
        r.addEventListener("input", aLaSaisie);
        r.addEventListener("keyup", garderCurseur);
        r.addEventListener("pointerup", garderCurseur);
      },
      demonter() {
        if (ecoute) { ecoute.r.removeEventListener("input", ecoute.saisie); ecoute.r.removeEventListener("keyup", ecoute.curseur); ecoute.r.removeEventListener("pointerup", ecoute.curseur); }
        ecoute = null; L.annonce.parti = null; L.sel = null; L.assist.vus = 0;
      },
    };
  });

  // ---------------------------------------------------------------- Les données et les ordres (le tableau de bord)
  if (typeof cadranHub === "object") {
    const H = cadranHub;
    const dom = (s) => H.domaine(s);

    H.bloc("meteo", () => meteo(H.meteo(), Date.now(), H.existe("hubV4WeatherDays") ? hubV4WeatherDays : null, H.existe("hubV4Wind") ? hubV4Wind : null));
    H.bloc("tempo", () => (typeof TEMPO_TODAY === "string" && H.existe("hubV4TempoDay")
      ? tempo(H.etat(TEMPO_TODAY), typeof TEMPO_TOMORROW === "string" ? H.etat(TEMPO_TOMORROW) : null, hubV4TempoDay) : null));
    H.bloc("annonce", () => (H.existe("hubAnnouncer") ? annonce(hubAnnouncer(), (id) => { const s = H.etat(id); return s ? H.nom(s) : id; }) : null));

    // La conversation vit dans la fenêtre Assist (#assist-log) : on la regarde, et le cadran suit.
    let observe = null;
    H.bloc("assist", () => {
      const log = typeof document === "object" ? document.querySelector("#assist-log") : null;
      if (!log || !H.existe("assistAsk") || !H.existe("hubV4AssistLines")) return null;
      if (observe !== log && typeof MutationObserver === "function") {
        observe = log;
        new MutationObserver(() => H.rafraichir()).observe(log, { childList: true, subtree: true, characterData: true });
      }
      const idees = [...document.querySelectorAll("#assist-examples button")].map((b) => b.textContent.trim());
      return assist(hubV4AssistLines([...log.children]), idees);
    });

    H.bloc("presence", () => presence(H.tous().filter((s) => dom(s) === "person"), H.nom, H.existe("hubV4Presence") ? hubV4Presence : null));
    H.bloc("machines", () => {
      const l = H.machines().map((s) => machine(s, H.nom(s), H.pieceDe(s), H.existe("hubV4MachineView") ? hubV4MachineView : null));
      const permis = typeof account === "undefined" || !account.permissions || account.permissions.history !== false;
      return l.length ? { liste: l, historique: permis && H.existe("openHistory") } : null;
    });
    H.bloc("ballon", () => {
      const s = H.etat(typeof HUB_V3_WATER === "string" ? HUB_V3_WATER : "climate.eau_chaude");
      if (!s || dom(s) !== "climate") return null;
      return ballon(s, H.nom(s), H.existe("heatLimits") ? heatLimits(s) : null, H.existe("hubV4TankLevel") ? hubV4TankLevel : null, H.existe("heatTarget") ? heatTarget : null);
    });

    // Le journal des dernières 24 h : lu seulement quand la feuille Sécurité est ouverte, toutes les 2 min au plus.
    const journal = { entrees: [], lu: 0, enCours: false };
    const permisJournal = () => typeof account === "undefined" || !account.permissions || account.permissions.history !== false;
    const appareilsSecu = () => (H.existe("hubV3IsSecurity") ? H.tous().filter(hubV3IsSecurity) : []);
    chercherJournal = () => {
      if (journal.enCours || Date.now() - journal.lu < 120_000 || !permisJournal() || typeof api !== "function" || !H.existe("hubV4SecurityLog")) return;
      journal.enCours = true;
      journal.lu = Date.now();
      api("GET", "/api/logbook?hours=24").then(({ status, data }) => {
        if (status !== 200) return;
        const avant = JSON.stringify(journal.entrees);
        journal.entrees = hubV4SecurityLog(data && data.entries, appareilsSecu().map((s) => s.entity_id), 6).map((e) => {
          const s = H.etat(e.entity_id);
          const qui = s ? H.nom(s) : texte(e.name, 60);
          const d = new Date(Date.parse(e.at));
          return { a: `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`, texte: `${qui} ${texte(e.message, 60)}`.trim() };
        });
        if (JSON.stringify(journal.entrees) !== avant) H.rafraichir();
      }).catch(() => {}).finally(() => { journal.enCours = false; });
    };
    H.bloc("securite", () => {
      if (!H.existe("hubV3SecurityIssue") || !H.existe("hubV3SecurityWord")) return null;
      const s = securite(appareilsSecu(), { souci: hubV3SecurityIssue, mot: hubV3SecurityWord, nom: H.nom }, journal.entrees);
      return s && { ...s, permis: permisJournal() && H.existe("openLogbook") };
    });

    /** Dire une phrase (ou le carillon seul) : `ou` = "partout", "carillon" ou l'id d'une enceinte ; volume 0-100. */
    cadranOrdres.annonce = (ou, message, volume) => {
      if (!H.existe("hubAnnouncer") || !H.existe("hubV4SayData")) return;
      const a = hubAnnouncer();
      if (!a || !H.commandable(a.tts)) return;
      if (ou !== "partout" && ou !== "carillon" && !a.speakers.includes(ou)) return; // une enceinte inconnue : rien plutôt que partout
      const data = hubV4SayData(a, ou === "carillon" ? "chime" : "all", message, H.fini(volume) ? volume : 50);
      if (!data) return;
      if (ou !== "partout" && ou !== "carillon" && a.speakers.includes(ou)) data.media_player_entity_id = [ou];
      H.envoyer([["tts", "speak", data]]);
    };
    /** Une demande écrite à Assist (la réponse arrive dans sa conversation). */
    cadranOrdres.assist = (message) => { if (H.existe("assistAsk") && typeof message === "string" && message.trim()) assistAsk(message); };
    /** Le ballon : "mode" (dont "boost" = relancer) ou "consigne". */
    cadranOrdres.eau = (id, quoi, valeur) => {
      if (quoi === "mode") cadranOrdres.mode(id, valeur);
      else if (quoi === "consigne") cadranOrdres.consigne(id, valeur);
    };
    /** Les fenêtres complètes du hub : "historique" (d'un appareil), "journal", "assist". */
    cadranOrdres.voir = (quoi, detail) => {
      H.lire(() => {
        if (quoi === "historique" && typeof detail === "string" && H.existe("openHistory")) openHistory(detail);
        else if (quoi === "journal" && H.existe("openLogbook")) openLogbook();
        else if (quoi === "assist") { const b = document.querySelector("#open-assist"); if (b) b.click(); }
      });
    };
  }

  return Object.freeze({
    // Les fonctions sans écran, pour les essais (node --test).
    essai: Object.freeze({
      meteo, tempo, annonce, assist, presence, machine, ballon, securite, genreSecu, venantDe, heures, normaliser, changement,
      lien: (ou, x) => lien(ou, x), entrees: (ou) => entrees(ou), L,
      inc: (id) => ({ meteo: incMeteo, tempo: incTempo, annonce: incAnnonce, assist: incAssist, presence: incPresence, machine: incMachine, eau: incEau, securite: incSecurite })[id](),
    }),
  });
})();
