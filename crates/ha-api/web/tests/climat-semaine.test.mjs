// Les calculs de l'éditeur de semaine (climat-semaine.js), sans page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { load, plain } from "./charger.mjs";

const run = load("utils.js", "climat.js", "climat-semaine.js");
const caps = (c = {}) => plain(run(`climatCapacites(${JSON.stringify({ hvac_modes: ["heat", "off"], min_temp: 7, max_temp: 25, target_temp_step: 0.5, preset_modes: ["confort", "eco"], ...c })})`));
const appel = (fn, ...args) => plain(run(`${fn}(${args.map((a) => JSON.stringify(a)).join(", ")})`));

const doc = {
  zones: {
    "climate.salon": {
      day_layout: "individual",
      schedule: {
        monday: { blocks: [{ start: "08:30", temperature: 18.5 }, { start: "06:15", action: "set_climate_options", preset_mode: "confort" }] },
        tuesday: { link: { template: "nuit", mode: "full" } },
        wednesday: { link: { template: "nuit", mode: "hours", bindings: { nuit_1: { temperature: 20 } } } },
        thursday: {}, friday: {}, saturday: {}, sunday: {},
      },
    },
  },
  profiles: [{ key: "vacances", name: "Vacances", zones: { "climate.salon": { behavior: "schedule", day_layout: "all", schedule: { monday: { blocks: [{ start: "07:00", temperature: 16 }] } } } } }],
  templates: [{ key: "nuit", name: "Réduit la nuit", blocks: [{ slot_id: "nuit_0", start: "00:00", temperature: 17 }, { slot_id: "nuit_1", start: "06:30", temperature: 21 }] }],
  block_presets: [{ key: "doux", name: "Doux", config: { temperature: 19 } }],
};

test("le plan : tranches triées, liens gardés, planning d'un profil", () => {
  const plan = appel("climatSemPlan", doc, "climate.salon", null);
  assert.deepEqual(plan.semaine.monday.blocks.map((b) => b.start), ["06:15", "08:30"]);
  assert.deepEqual(plan.semaine.tuesday, { link: { template: "nuit", mode: "full", bindings: {} } });
  assert.deepEqual(plan.semaine.thursday, { blocks: [] });
  assert.equal(plan.disposition, "individual");
  const profil = appel("climatSemPlan", doc, "climate.salon", "vacances");
  assert.equal(profil.disposition, "all");
  assert.equal(profil.semaine.monday.blocks[0].temperature, 16);
  assert.equal(appel("climatSemPlan", doc, "climate.salon", "inconnu").existe, false);
});

test("le genre d'une tranche", () => {
  const g = (b) => appel("climatSemGenre", b);
  assert.equal(g({ start: "06:00", temperature: 19 }), "degres");
  assert.equal(g({ action: "set_temperature", target_temp_low: 18, target_temp_high: 24 }), "plage");
  assert.equal(g({ action: "set_climate_options", preset_mode: "eco" }), "prereglage");
  assert.equal(g({ action: "set_climate_options", fan_mode: "low" }), "autre");
  assert.equal(g({ preset_key: "doux" }), "reference");
  assert.equal(g({ action: "set_hvac_mode", hvac_mode: "heat" }), "mode");
  assert.equal(g({ action: "turn_off" }), "arret");
});

test("les genres proposés suivent l'appareil", () => {
  const noms = (c, p = [], a = null) => appel("climatSemGenres", c, p, a).map((x) => x.valeur);
  assert.deepEqual(noms(caps()), ["degres", "prereglage", "arret"]);
  assert.deepEqual(noms(caps({ preset_modes: [] })), ["degres", "arret"]);
  assert.deepEqual(noms(caps({ preset_modes: [], hvac_modes: ["heat"] }), [{ key: "doux" }]), ["degres", "reference"]);
  assert.deepEqual(noms(caps({ hvac_modes: ["heat", "cool", "off"] })), ["degres", "prereglage", "mode", "arret"]);
  assert.deepEqual(noms(caps({ preset_modes: [] }), [], "prereglage"), ["degres", "arret", "prereglage"]);
});

test("changer de genre garde ce qui peut l'être, aligné sur le pas", () => {
  const c = caps({ target_temp_step: 1 });
  assert.deepEqual(appel("climatSemConfig", "degres", c, [], { action: "set_climate_options", preset_mode: "eco" }), { temperature: 19 });
  assert.deepEqual(appel("climatSemConfig", "degres", c, [], { temperature: 30.3 }), { temperature: 25 });
  assert.deepEqual(appel("climatSemConfig", "degres", caps(), [], { temperature: 18.3 }), { temperature: 18.5 });
  assert.deepEqual(appel("climatSemConfig", "prereglage", caps(), [], {}), { action: "set_climate_options", preset_mode: "eco" });
  assert.deepEqual(appel("climatSemConfig", "arret", caps(), [], { temperature: 19 }), { action: "turn_off" });
  assert.deepEqual(appel("climatSemConfig", "reference", caps(), [{ key: "doux" }], {}), { preset_key: "doux" });
});

test("ajouter une tranche : une heure après la dernière, triée", () => {
  const blocs = appel("climatSemAjouter", [{ start: "06:15", temperature: 20 }, { start: "21:30", temperature: 17 }], caps(), []);
  assert.deepEqual(blocs.map((b) => b.start), ["06:15", "21:30", "22:30"]);
  assert.equal(blocs[2].temperature, 19);
  assert.deepEqual(appel("climatSemAjouter", [], caps({ hvac_modes: ["off"] }), []).map((b) => b.start), ["08:00"]);
});

test("déplacer une tranche : aimantée au quart d'heure, jamais sur une autre", () => {
  const blocs = [{ start: "06:15", temperature: 20 }, { start: "08:30", temperature: 18 }];
  const r = appel("climatSemDeplacer", blocs, 1, 5 * 60 + 7);
  assert.equal(r.erreur, "");
  assert.deepEqual(r.blocs.map((b) => b.start), ["05:00", "06:15"]);
  assert.equal(r.blocs[0].temperature, 18);
  const refus = appel("climatSemDeplacer", blocs, 1, 6 * 60 + 20);
  assert.match(refus.erreur, /6 h 15/);
  assert.deepEqual(refus.blocs.map((b) => b.start), ["06:15", "08:30"]);
  assert.deepEqual(appel("climatSemBornes", blocs, 1), { min: 390, max: 1425 });
  assert.deepEqual(appel("climatSemBornes", blocs, 0), { min: 0, max: 495 });
});

test("copier un jour vers d'autres", () => {
  const plan = appel("climatSemPlan", doc, "climate.salon", null);
  const s = appel("climatSemCopier", plan.semaine, "monday", ["saturday", "sunday", "monday"]);
  assert.deepEqual(s.saturday, plan.semaine.monday);
  assert.deepEqual(s.sunday, plan.semaine.monday);
  assert.deepEqual(s.friday, { blocks: [] });
});

test("un jour lié : tranches du modèle, affectations en mode horaires, délier", () => {
  const plan = appel("climatSemPlan", doc, "climate.salon", null);
  assert.deepEqual(appel("climatSemTranches", plan.semaine.tuesday, doc).map((t) => [t.start, t.config.temperature]), [["00:00", 17], ["06:30", 21]]);
  assert.deepEqual(appel("climatSemTranches", plan.semaine.wednesday, doc).map((t) => t.config.temperature), [17, 20]);
  assert.deepEqual(appel("climatSemDelier", plan.semaine.wednesday, doc), { blocks: [{ start: "00:00", temperature: 17 }, { start: "06:30", temperature: 20 }] });
  const resolue = appel("climatSemResolue", plan.semaine, doc);
  assert.deepEqual(resolue.tuesday[1], { start: "06:30", intent: { temperature: 21 } });
});

test("les problèmes : bornes, pas, heure en double, préréglage inconnu, modèle absent", () => {
  const c = caps();
  const p = (jour) => appel("climatSemProblemes", jour, c, doc).map((x) => `${x.i}:${x.texte}`);
  assert.deepEqual(p({ blocks: [{ start: "06:00", temperature: 19 }] }), []);
  assert.match(p({ blocks: [{ start: "06:00", temperature: 30 }] })[0], /^0:Entre 7° et 25°/);
  assert.match(p({ blocks: [{ start: "06:00", temperature: 19.2 }] })[0], /pas de 0,5/);
  assert.match(p({ blocks: [{ start: "06:00", temperature: 19 }, { start: "06:00", temperature: 20 }] })[0], /^1:Deux tranches/);
  assert.match(p({ blocks: [{ start: "06:00", action: "set_climate_options", preset_mode: "boost" }] })[0], /Boost/);
  assert.match(p({ blocks: [{ start: "06:00", action: "set_temperature", target_temp_low: 22, target_temp_high: 20 }] })[0], /bas de la plage/);
  assert.match(p({ link: { template: "parti", mode: "full" } })[0], /^-1:Le modèle « parti »/);
  assert.deepEqual(p({ link: { template: "nuit", mode: "full" } }), []);
});

test("les ordres : jours identiques ensemble, lien, profil, disposition", () => {
  const origine = appel("climatSemPlan", doc, "climate.salon", null);
  const brouillon = JSON.parse(JSON.stringify(origine));
  assert.deepEqual(appel("climatSemOrdres", brouillon, origine, null), []);
  brouillon.semaine.saturday = { blocks: [{ start: "08:00", temperature: 20.5 }] };
  brouillon.semaine.sunday = { blocks: [{ start: "08:00", temperature: 20.5 }] };
  brouillon.semaine.thursday = { link: { template: "nuit", mode: "full", bindings: {} } };
  brouillon.semaine.monday = { blocks: [] };
  brouillon.disposition = "weekdays_weekend";
  const ordres = appel("climatSemOrdres", brouillon, origine, null);
  assert.deepEqual(ordres.map((o) => o.data), [
    { weekday: "monday", blocks: [] },
    { weekday: "thursday", template_link: { template: "nuit", mode: "full" } },
    { weekdays: ["saturday", "sunday"], blocks: [{ start: "08:00", temperature: 20.5 }] },
    { day_layout: "weekdays_weekend" },
  ]);
  assert.equal(ordres[3].service, "set_zone_options");
  const profil = appel("climatSemOrdres", brouillon, origine, "vacances");
  assert.equal(profil.length, 3);
  assert.equal(profil[0].data.profile_id, "vacances");
});

test("le document de l'aperçu porte le brouillon", () => {
  const origine = appel("climatSemPlan", doc, "climate.salon", null);
  origine.semaine.friday = { blocks: [{ start: "07:00", temperature: 21 }] };
  const d = appel("climatSemDocumentAvec", doc, "climate.salon", null, origine);
  assert.deepEqual(d.zones["climate.salon"].schedule.friday, { blocks: [{ start: "07:00", temperature: 21 }] });
  assert.deepEqual(d.zones["climate.salon"].schedule.thursday, {});
  assert.deepEqual(d.zones["climate.salon"].schedule.tuesday, { link: { template: "nuit", mode: "full" } });
  const p = appel("climatSemDocumentAvec", doc, "climate.salon", "vacances", origine);
  assert.equal(p.profiles[0].zones["climate.salon"].behavior, "schedule");
  assert.deepEqual(p.zones["climate.salon"].schedule, doc.zones["climate.salon"].schedule);
});

test("les mots : groupes de jours et résumé d'un jour", () => {
  assert.equal(appel("climatSemNomGroupe", ["monday", "tuesday", "wednesday", "thursday", "friday"]), "Du lundi au vendredi");
  assert.equal(appel("climatSemNomGroupe", ["saturday"]), "Samedi");
  assert.deepEqual(appel("climatSemGroupe", "weekdays_weekend", "sunday"), ["saturday", "sunday"]);
  assert.equal(appel("climatSemResumeJour", { link: { template: "nuit", mode: "full" } }, doc), "modèle « Réduit la nuit »");
  assert.equal(appel("climatSemResumeJour", { blocks: [{ start: "06:00" }, { start: "07:00" }] }, doc), "2 tranches");
});

test("l'onglet Semaine est déclaré (rang 20) avec sa garde", () => {
  assert.deepEqual(plain(run("CLIMAT_ONGLETS.map((o) => [o.id, o.rang])")), [["maintenant", 10], ["semaine", 20]]);
  assert.equal(run("typeof CLIMAT_ONGLETS[1].modifie"), "function");
  assert.equal(run("typeof climatOuvrirSemaine"), "function");
});

test("une heure tapée", () => {
  const h = (t) => run(`climatSemLireHeure(${JSON.stringify(t)})`);
  assert.equal(h("6:15"), 375);
  assert.equal(h("06h15"), 375);
  assert.equal(h("615"), 375);
  assert.equal(h("1830"), 1110);
  assert.equal(h("18"), 1080);
  assert.equal(h("18h"), 1080);
  assert.equal(h("24:00"), null);
  assert.equal(h("6:75"), null);
  assert.equal(h("midi"), null);
});

test("lier un jour : en « horaires », un réglage par créneau", () => {
  const lie = appel("climatSemLier", { blocks: [] }, doc, "nuit", "hours");
  assert.deepEqual(lie, { link: { template: "nuit", mode: "hours", bindings: { nuit_0: { temperature: 17 }, nuit_1: { temperature: 21 } } } });
  const garde = appel("climatSemLier", doc.zones["climate.salon"].schedule.wednesday, doc, "nuit", "hours");
  assert.equal(garde.link.bindings.nuit_1.temperature, 20);
  assert.deepEqual(appel("climatSemLier", lie, doc, "nuit", "full"), { link: { template: "nuit", mode: "full", bindings: {} } });
  const p = appel("climatSemProblemes", { link: { template: "nuit", mode: "hours", bindings: { nuit_0: { temperature: 17 } } } }, caps(), doc);
  assert.deepEqual(p.map((x) => x.i), [1]);
});
