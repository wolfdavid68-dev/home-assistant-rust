// cadran-climat.js : le planning du chauffage dans l'apparence « Cadran ».
//
// Usage : node --test crates/ha-api/web/tests/*.test.mjs

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { load, plain } from "./charger.mjs";

const run = load("utils.js", "climat.js", "cadran-icones.js", "cadran.js", "cadran-climat.js");
const P = run("cadranClimat.pur");
const caps = run("climatCapacites");

// 19 h 00 à Paris, un lundi de décembre.
const MAINTENANT = new Date("2026-12-07T18:00:00Z");
const DEGRES = { available: true, hvac_modes: ["heat", "off"], preset_modes: [], min_temp: 7, max_temp: 25, target_temp_step: 0.5, target_format: "single" };
const PRESETS = { available: true, hvac_modes: [], preset_modes: ["eco", "confort", "hors_gel"] };

function vue(change = () => {}) {
  const zone = (intent, next) => ({
    intent, next, enabled: true, observe_only: false, source: "schedule",
    forcing: { boost: null, manual: false, pauses: [] }, delivery: { status: "success" },
  });
  const v = {
    time_zone: "Europe/Paris",
    document: {
      zones: { "climate.salon": { name: "Salon", enabled: true }, "climate.chambre": { name: "Chambre", enabled: true } },
      modes: [{ key: "jour", name: "Jour", profile_ids: [] }, { key: "vacances", name: "Vacances", profile_ids: [] }],
      block_presets: [],
    },
    capabilities: { "climate.salon": DEGRES, "climate.chambre": DEGRES },
    state: {
      global: { mode: "auto", selection: "Défaut", paused_until: null },
      zones: {
        "climate.salon": zone({ action: "set_temperature", temperature: 20 },
          { intent: { action: "set_temperature", temperature: 17 }, when: "2026-12-07T21:30:00Z", target_when: null }),
        "climate.chambre": zone({ action: "set_temperature", temperature: 18.5 },
          { intent: { action: "set_temperature", temperature: 16 }, when: "2026-12-07T22:00:00Z", target_when: null }),
      },
    },
  };
  change(v);
  return v;
}
const zoneDe = (c, id) => c.zones.find((z) => z.id === id);

describe("le coup de chaud proposé", () => {
  test("2° de plus que la consigne du planning, au pas de l'appareil, borné", () => {
    assert.deepEqual(plain(P.coupDeChaud(caps(DEGRES), { temperature: 19.3 })), { duration_minutes: 60, temperature: 21.5 });
    assert.deepEqual(plain(P.coupDeChaud(caps(DEGRES), { temperature: 24 })), { duration_minutes: 60, temperature: 25 });
  });
  test("sans consigne en degrés : celle de l'appareil, sinon 19°", () => {
    assert.equal(P.coupDeChaud(caps(DEGRES), { preset_mode: "eco" }, 20).temperature, 22);
    assert.equal(P.coupDeChaud(caps(DEGRES), null).temperature, 21);
  });
  test("un appareil à préréglages seulement : son confort", () => {
    assert.deepEqual(plain(P.coupDeChaud(caps(PRESETS), { preset_mode: "eco" })), { duration_minutes: 60, preset_mode: "confort" });
    assert.equal(P.coupDeChaud(caps({ ...PRESETS, preset_modes: ["eco"] }), null), null);
  });
  test("rien pour un appareil absent ou injoignable", () => {
    assert.equal(P.coupDeChaud(null, null), null);
    assert.equal(P.coupDeChaud(caps({ ...DEGRES, available: false }), null), null);
  });
  test("en mots", () => {
    assert.equal(P.coupMots({ duration_minutes: 60, temperature: 21.5 }), "1 h à 21,5°");
    assert.match(P.coupMots({ duration_minutes: 60, preset_mode: "confort" }), /^1 h en /);
    assert.equal(P.coupMots(null), "");
  });
});

describe("D.climat, depuis la vue du moteur", () => {
  test("rien sans vue ; sans zone, le panneau reste (vide)", () => {
    assert.equal(P.bloc(null, MAINTENANT), null);
    const c = plain(P.bloc(vue((v) => { v.document.zones = {}; v.state.zones = {}; }), MAINTENANT));
    assert.deepEqual(c.zones, []);
    assert.equal(c.annonce, "");
    assert.deepEqual(plain(P.propre(c)).zones, []);
  });
  test("la maison : le mode (Normal d'abord), le planning en marche", () => {
    const c = plain(P.bloc(vue(), MAINTENANT));
    assert.deepEqual(c.maison, { mode: "Normal", modes: ["Normal", "Jour", "Vacances"], pause: false, jusqua: "" });
    assert.equal(c.annonce, "");
    assert.equal(c.peut, true);
    assert.equal(c.message, null);
  });
  test("une zone qui suit son planning : consigne, suite, gestes proposés", () => {
    const z = zoneDe(plain(P.bloc(vue(), MAINTENANT)), "climate.salon");
    assert.equal(z.nom, "Salon");
    assert.equal(z.consigne, "20°");
    assert.equal(z.ensuite, "17° à 22 h 30");
    assert.equal(z.envoi, "envoi : reçu par l'appareil");
    assert.equal(z.forcee, false);
    assert.deepEqual(z.coup, { duration_minutes: 60, temperature: 22 });
    assert.equal(z.coupMots, "1 h à 22°");
    assert.equal(z.pause, true);
  });
  test("en observation, rien n'est envoyé", () => {
    const z = zoneDe(P.bloc(vue((v) => { v.state.zones["climate.salon"].observe_only = true; }), MAINTENANT), "climate.salon");
    assert.equal(z.observation, true);
    assert.equal(z.envoi, "observation : rien n'est envoyé");
    assert.equal(z.alerte, false);
  });
  test("un envoi en échec est une alerte", () => {
    const z = zoneDe(P.bloc(vue((v) => { v.state.zones["climate.salon"].delivery.status = "unavailable"; }), MAINTENANT), "climate.salon");
    assert.equal(z.alerte, true);
    assert.equal(z.envoi, "envoi : appareil injoignable");
  });
  test("un coup de chaud en cours : zone forcée, plus de coup ni de pause proposés, annonce sur l'accueil", () => {
    const c = P.bloc(vue((v) => {
      const z = v.state.zones["climate.chambre"];
      z.forcing.boost = { until: "2026-12-07T19:00:00Z" };
      z.source = "boost";
    }), MAINTENANT);
    const z = zoneDe(c, "climate.chambre");
    assert.equal(z.forcee, true);
    assert.equal(z.boost, true);
    assert.equal(z.coup, null);
    assert.match(c.annonce, / · Chambre$/);
    assert.match(c.annonce, /^[A-ZÀ-Ý]/);
  });
  test("une pause de zone (pas celle du réglage manuel) retire la pause et le coup de chaud", () => {
    const c = P.bloc(vue((v) => {
      v.state.zones["climate.salon"].forcing.pauses = [{ pause_id: "climat.user", until: "2026-12-07T21:30:00Z" }];
      v.state.zones["climate.chambre"].forcing.pauses = [{ pause_id: "climat.manual_adjustment", until: null }];
    }), MAINTENANT);
    const salon = zoneDe(c, "climate.salon"), chambre = zoneDe(c, "climate.chambre");
    assert.equal(salon.enPause, true);
    assert.equal(salon.pause, false);
    assert.equal(salon.coup, null);
    assert.equal(chambre.enPause, false);
    assert.equal(chambre.forcee, true); // le réglage manuel se reprend aussi
  });
  test("sans tranche suivante, pas de pause « jusqu'à la prochaine tranche »", () => {
    const z = zoneDe(P.bloc(vue((v) => { v.state.zones["climate.salon"].next = null; }), MAINTENANT), "climate.salon");
    assert.equal(z.pause, false);
    assert.equal(z.ensuite, "");
  });
  test("le planning en pause : la maison le dit, l'accueil l'annonce", () => {
    const c = P.bloc(vue((v) => { v.state.global.mode = "paused"; v.state.global.paused_until = "2026-12-07T21:00:00Z"; }), MAINTENANT);
    assert.equal(c.maison.pause, true);
    assert.equal(c.maison.jusqua, "jusqu'à 22 h");
    assert.equal(c.annonce, "Planning en pause jusqu'à 22 h");
    const sansFin = P.bloc(vue((v) => { v.state.global.mode = "paused"; }), MAINTENANT);
    assert.equal(sansFin.maison.jusqua, "jusqu'à la reprise");
  });
  test("le sur-mesure et un mode choisi", () => {
    assert.equal(P.bloc(vue((v) => { v.state.global.selection = "Manuel"; }), MAINTENANT).maison.mode, "Sur mesure");
    assert.equal(P.bloc(vue((v) => { v.state.global.selection = "Jour"; }), MAINTENANT).maison.mode, "Jour");
  });
  test("le message du dernier geste", () => {
    assert.deepEqual(plain(P.bloc(vue(), MAINTENANT, () => null, { texte: "Fait.", genre: "x" }).message), { texte: "Fait.", genre: "ok" });
    assert.deepEqual(plain(P.bloc(vue(), MAINTENANT, () => null, { texte: "Refusé.", genre: "alerte" }).message), { texte: "Refusé.", genre: "alerte" });
  });
});

describe("D.climat tel que le moteur le lit", () => {
  test("un bloc bien formé passe tel quel", () => {
    const c = plain(P.bloc(vue(), MAINTENANT));
    assert.deepEqual(plain(P.propre(c)), c);
  });
  test("le mal formé tombe : zone sans identifiant, mauvais types, teinte inconnue", () => {
    assert.equal(P.propre(null), null);
    assert.equal(P.propre({ maison: {} }), null);
    // sans zone (ou sans zone lisible), le panneau reste, vide
    assert.deepEqual(plain(P.propre({ maison: {}, zones: [] })).zones, []);
    assert.deepEqual(plain(P.propre({ maison: {}, zones: [{ nom: "sans id" }] })).zones, []);
    const c = plain(P.propre({
      maison: { mode: 3, modes: "Normal", pause: "oui" },
      zones: [{ id: "climate.x", teinte: "rouge", forcee: 1, coup: { duration_minutes: 60, temperature: "22" } }],
      peut: "oui",
    }));
    assert.deepEqual(c.maison, { mode: "", modes: ["Normal"], pause: false, jusqua: "" });
    assert.equal(c.zones[0].nom, "climate.x");
    assert.equal(c.zones[0].consigne, "—");
    assert.equal(c.zones[0].teinte, "mode");
    assert.equal(c.zones[0].forcee, false);
    assert.equal(c.zones[0].coup, null);
    assert.equal(c.peut, false);
  });
  test("le service d'un mode : le premier est le mode par défaut", () => {
    const modes = ["Normal", "Jour"];
    assert.equal(P.valeurMode(modes, 0), "Défaut");
    assert.equal(P.valeurMode(modes, 1), "Jour");
  });
});

describe("l'extension du moteur", () => {
  const E = run("cadranMoteur.essai");
  const D = () => E.normaliser({ climat: P.bloc(vue(), MAINTENANT) });
  test("normaliser : D.climat passe par propre, et manque sans planning", () => {
    assert.equal(E.normaliser({}).climat, null);
    assert.equal(D().climat.zones.length, 2);
  });
  test("l'effet immédiat des gestes sur D", () => {
    const d = D();
    E.changement("climat", ["boost", "climate.salon", { duration_minutes: 60, temperature: 22 }])(d);
    const salon = d.climat.zones.find((z) => z.id === "climate.salon");
    assert.equal(salon.forcee, true);
    assert.equal(salon.coup, null);
    E.changement("climatReprise", ["climate.salon"])(d);
    assert.equal(salon.forcee, false);
    E.changement("climat", ["pause_zone", "climate.chambre", { until_next_block: true, action: "none" }])(d);
    const chambre = d.climat.zones.find((z) => z.id === "climate.chambre");
    assert.equal(chambre.enPause, true);
    assert.equal(chambre.pause, false);
    E.changement("climat", ["set_mode", null, { mode: "Jour" }])(d);
    assert.equal(d.climat.maison.mode, "Jour");
    E.changement("climat", ["set_mode", null, { mode: "Défaut" }])(d);
    assert.equal(d.climat.maison.mode, "Normal");
    E.changement("climat", ["pause", null, { duration_minutes: 180 }])(d);
    assert.equal(d.climat.maison.pause, true);
    E.changement("climat", ["resume", null, {}])(d);
    assert.equal(d.climat.maison.pause, false);
  });
  test("un D sans planning ne casse pas un geste", () => {
    const d = E.normaliser({});
    assert.doesNotThrow(() => E.changement("climat", ["boost", "climate.salon", {}])(d));
  });
});
