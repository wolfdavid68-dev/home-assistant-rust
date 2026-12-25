// hub-v4-climat.js : la rangée du planning du chauffage sur l'accueil v3 / v4.
//
// Usage : node --test crates/ha-api/web/tests/*.test.mjs

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { load, plain } from "./charger.mjs";

const run = load("utils.js", "climat.js", "hub-v4-climat.js");
const resume = run("hubClimatResume");
const prochain = run("hubClimatProchain");

// 19 h 00 à Paris, un lundi de décembre.
const MAINTENANT = new Date("2026-12-07T18:00:00Z");

/** Une vue minimale de `GET /api/climat` : deux zones suivant leur planning. */
function vue(change = () => {}) {
  const zone = (intent, next, extra = {}) => ({
    intent, next, enabled: true, observe_only: false, source: "schedule",
    forcing: { boost: null, manual: false, pauses: [] }, delivery: { status: "success" }, ...extra,
  });
  const v = {
    time_zone: "Europe/Paris",
    document: {
      zones: { "climate.salon": { name: "Salon", enabled: true }, "climate.chambre": { name: "Chambre", enabled: true } },
      modes: [{ key: "jour", name: "Jour", profile_ids: [] }],
      block_presets: [],
    },
    capabilities: {},
    state: {
      global: { mode: "auto", selection: "Défaut", paused_until: null },
      zones: {
        "climate.salon": zone({ action: "set_climate_options", preset_mode: "confort" },
          { intent: { action: "set_climate_options", preset_mode: "eco" }, when: "2026-12-07T20:30:00Z", target_when: null }),
        "climate.chambre": zone({ action: "set_temperature", temperature: 20 },
          { intent: { action: "set_temperature", temperature: 17 }, when: "2026-12-07T22:00:00Z", target_when: null }),
      },
    },
  };
  change(v);
  return v;
}

describe("le résumé du planning sur l'accueil", () => {
  test("rien sans vue ou sans état ; sans zone, une invitation", () => {
    assert.equal(resume(null, MAINTENANT), null);
    assert.equal(resume({}, MAINTENANT), null);
    // sans zone, l'entrée reste : c'est par elle qu'on ajoute la première
    const vide = resume(vue((v) => { v.document.zones = {}; v.state.zones = {}; }), MAINTENANT);
    assert.equal(vide.titre, "Planning");
    assert.match(vide.texte, /aucun thermostat suivi/);
  });

  test("le mode, puis le prochain changement (avec la zone, s'il ne vaut pas pour toutes)", () => {
    const r = plain(resume(vue(), MAINTENANT));
    assert.equal(r.titre, "Planning");
    assert.equal(r.texte, "mode Normal · ensuite Éco à 21 h 30 (Salon)");
    assert.equal(r.mots, "Planning du chauffage : mode Normal · ensuite Éco à 21 h 30 (Salon).");
  });

  test("un même changement pour toutes les zones se dit sans nom de zone", () => {
    const r = resume(vue((v) => {
      v.state.zones["climate.chambre"].next = { ...v.state.zones["climate.salon"].next };
    }), MAINTENANT);
    assert.equal(r.texte, "mode Normal · ensuite Éco à 21 h 30");
  });

  test("le mode choisi, le sur-mesure", () => {
    assert.match(resume(vue((v) => { v.state.global.selection = "Jour"; }), MAINTENANT).texte, /^mode Jour · /);
    assert.match(resume(vue((v) => { v.state.global.selection = "Manuel"; }), MAINTENANT).texte, /^mode sur mesure · /);
  });

  test("une zone forcée passe avant la suite du planning", () => {
    const r = resume(vue((v) => {
      const z = v.state.zones["climate.chambre"];
      z.forcing.boost = { until: "2026-12-07T19:00:00Z" };
      z.source = "boost";
    }), MAINTENANT);
    assert.match(r.texte, /^mode Normal · Chambre : /);
    assert.doesNotMatch(r.texte, /ensuite/);
  });

  test("le planning en pause, avec ou sans fin", () => {
    const fin = resume(vue((v) => { v.state.global.mode = "paused"; v.state.global.paused_until = "2026-12-07T21:00:00Z"; }), MAINTENANT);
    assert.equal(fin.titre, "Planning en pause");
    assert.equal(fin.texte, "jusqu'à 22 h");
    assert.match(fin.mots, /^Planning du chauffage en pause : /);
    const sansFin = resume(vue((v) => { v.state.global.mode = "paused"; }), MAINTENANT);
    assert.equal(sansFin.texte, "jusqu'à la reprise");
  });

  test("les zones en observation sont comptées", () => {
    const une = resume(vue((v) => { v.state.zones["climate.salon"].observe_only = true; }), MAINTENANT);
    assert.match(une.texte, / · 1 zone en observation$/);
    const deux = resume(vue((v) => { for (const z of Object.values(v.state.zones)) z.observe_only = true; }), MAINTENANT);
    assert.match(deux.texte, / · 2 zones en observation$/);
  });

  test("le prochain changement : rien sans suite lisible", () => {
    const v = vue((x) => { for (const z of Object.values(x.state.zones)) z.next = { intent: z.intent, when: "pas une date" }; });
    assert.equal(prochain(v, Object.keys(v.state.zones), MAINTENANT), "");
  });
});

describe("la rangée de l'accueil", () => {
  test("sans planning chargé (climat.js absent), pas de rangée", () => {
    const seul = load("utils.js", "hub-v4-climat.js");
    assert.equal(seul("hubClimatEntree(true)"), null);
  });
});

describe("les modes d'une carte thermostat (v3, v4)", () => {
  const somfy = ["confort", "eco", "programme"];
  const zone = (forcing = {}, plus = {}) => ({ enabled: true, observe_only: false, forcing: { boost: null, manual: false, pauses: [], ...forcing }, ...plus });
  const carte = (vue, statut, id, actuel) => {
    run(`climat.vue = ${JSON.stringify(vue)}; climat.statut = ${statut};`);
    const r = plain(run(`climatModesCarte(${JSON.stringify(id)}, ${JSON.stringify(somfy)}, ${JSON.stringify(actuel)})`));
    run("climat.vue = null; climat.statut = 0;");
    return r;
  };
  const vue = (z) => ({ document: { zones: { "climate.rdc": {} } }, state: { zones: { "climate.rdc": z } } });
  test("vue jamais lue : « programme » masqué, rien d'autre ne change", () => {
    assert.deepEqual(carte(null, 0, "climate.rdc", "programme"), { mode: null, modes: ["confort", "eco"], pilote: false });
  });
  test("hors du planning (ballon d'eau chaude, planning arrêté) : les préréglages de l'appareil", () => {
    assert.deepEqual(carte(vue(zone()), 200, "climate.eau_chaude", "programme"), { mode: "programme", modes: somfy, pilote: false });
    assert.deepEqual(carte(null, 503, "climate.rdc", "eco"), { mode: "eco", modes: somfy, pilote: false });
  });
  test("zone en observation ou désactivée : jamais « programme »", () => {
    assert.deepEqual(carte(vue(zone({}, { observe_only: true })), 200, "climate.rdc", "eco"), { mode: "eco", modes: ["confort", "eco"], pilote: false });
    assert.deepEqual(carte(vue(zone({}, { enabled: false })), 200, "climate.rdc", "programme"), { mode: null, modes: ["confort", "eco"], pilote: false });
  });
  test("zone pilotée : « programme » = suivre le planning, en cours tant que rien ne force", () => {
    assert.deepEqual(carte(vue(zone()), 200, "climate.rdc", "confort"), { mode: "programme", modes: ["confort", "eco", "programme"], pilote: true });
    assert.equal(carte(vue(zone({ manual: true })), 200, "climate.rdc", "eco").mode, "eco");
    assert.equal(carte(vue(zone({ boost: { until: "x" } })), 200, "climate.rdc", "confort").mode, "confort");
    assert.equal(carte(vue(zone({ pauses: [{ pause_id: "p" }] })), 200, "climate.rdc", "eco").mode, "eco");
  });
  test("« Programme » sur une zone non pilotée : refusé, aucun service", async () => {
    const r = await run(`climatSuivrePlanning("climate.rdc")`);
    assert.equal(r.ok, false);
  });
});
