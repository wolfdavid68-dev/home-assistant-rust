// climat-reglages.js : les calculs des onglets de réglage du planning du chauffage
// (modes, modèles, pièces, diagnostic, retour prévu, confort).
//
// Usage : node --test crates/ha-api/web/tests/*.test.mjs

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { load, plain } from "./charger.mjs";

const run = load("utils.js", "fenetres.js", "climat.js", "climat-reglages.js");
const f = (nom) => run(nom);

const doc = {
  zones: {
    "climate.salon": { schedule: { monday: { link: { template: "jour", mode: "full" } }, tuesday: { blocks: [{ start: "07:00", preset_key: "confort" }] } } },
    "climate.chambre": { schedule: {} },
  },
  templates: [{ key: "jour", name: "Journée", blocks: [{ start: "06:00", preset_key: "confort" }] }],
  block_presets: [{ key: "confort", name: "Confort", config: { action: "set_temperature", temperature: 20 } }],
  profiles: [
    { key: "vacances", name: "Vacances", zones: { "climate.salon": { behavior: "pause", action: "none" }, "climate.chambre": { behavior: "normal" } } },
    { key: "invites", name: "Invités", zones: { "climate.salon": { behavior: "schedule", schedule: { friday: { link: { template: "jour" } } } } } },
    { key: "chambre", name: "Chambre", zones: { "climate.chambre": { behavior: "pause", action: "turn_off" } } },
  ],
  modes: [{ key: "absence", name: "Absence", profile_ids: ["vacances"] }],
};
const vue = { document: doc, state: { zones: {} } };

describe("clés et noms", () => {
  test("climatCle : sans accents, unique", () => {
    assert.equal(f("climatCle")("Été à la mer"), "ete_a_la_mer");
    assert.equal(f("climatCle")("Été à la mer", ["ete_a_la_mer", "ete_a_la_mer_2"]), "ete_a_la_mer_3");
    assert.equal(f("climatCle")("!!!", [], "mode"), "mode");
  });
  test("nom de mode : réservé, déjà pris, le sien accepté", () => {
    const p = f("climatProblemeNomMode");
    assert.match(p(doc, ""), /Donne un nom/);
    assert.match(p(doc, "Manuel"), /réservé/);
    assert.match(p(doc, "normal"), /Normal/);
    assert.match(p(doc, "absence"), /déjà/);
    assert.equal(p(doc, "Absence", "absence"), "");
  });
  test("nom de modèle", () => {
    const p = f("climatProblemeNomModele");
    assert.match(p(doc, "  "), /Donne un nom/);
    assert.match(p(doc, "journée"), /déjà/);
    assert.equal(p(doc, "Journée", "jour"), "");
    assert.equal(p(doc, "Week-end"), "");
  });
});

describe("profils et modes", () => {
  test("un mode ne peut pas avoir deux profils sur la même pièce", () => {
    assert.deepEqual(plain(f("climatRecouvrement")(doc, ["vacances", "invites"])), { zone: "climate.salon", profils: ["vacances", "invites"] });
    assert.equal(f("climatRecouvrement")(doc, ["vacances", "chambre"]), null);
    assert.match(f("climatProblemeMode")(vue, "Fête", ["vacances", "invites"]), /règlent tous deux/);
    assert.match(f("climatProblemeMode")(vue, "Fête", []), /Coche/);
    assert.equal(f("climatProblemeMode")(vue, "Fête", ["invites", "chambre"]), "");
  });
  test("le profil du formulaire, prêt pour save_profile", () => {
    const b = { cle: null, nom: " Hiver ", couleur: "#e07a5f", description: "", zones: { "climate.salon": { choix: "arret" }, "climate.chambre": { choix: "normal" } } };
    const { profil, erreur } = f("climatProfilDuBrouillon")(b, doc);
    assert.equal(erreur, "");
    assert.deepEqual(plain(profil), { key: "hiver", name: "Hiver", color: "#E07A5F", zones: { "climate.salon": { behavior: "pause", action: "turn_off" } } });
    assert.match(f("climatProfilDuBrouillon")({ ...b, nom: "vacances" }, doc).erreur, /déjà/);
  });
  test("la couleur d'un profil sans couleur est stable", () => {
    const c = f("climatCouleurProfil");
    assert.equal(c({ key: "x", color: "#123456" }), "#123456");
    assert.equal(c({ key: "abc" }), c({ key: "abc" }));
    assert.ok(f("CLIMAT_COULEURS").includes(c({ key: "abc" })));
  });
});

describe("modèles et préréglages", () => {
  test("usages d'un modèle (pièces et profils)", () => {
    assert.deepEqual(plain(f("climatUsagesModele")(doc, "jour")), [
      { zone: "climate.salon", profil: null, jour: "monday" },
      { zone: "climate.salon", profil: "invites", jour: "friday" },
    ]);
    assert.deepEqual(plain(f("climatUsagesModele")(doc, "autre")), []);
  });
  test("usages d'un préréglage de bloc", () => {
    const u = plain(f("climatUsagesPrereglage")(doc, "confort"));
    assert.equal(u.length, 2);
    assert.deepEqual(u[1], { zone: null, profil: null, jour: null, modele: "jour" });
  });
  test("tranches → blocs : tri, heures en double, bornes, slot_id gardé", () => {
    const blocs = f("climatBlocsModele");
    const r = blocs([
      { start: "22:00", genre: "degres", temperature: "17", slot_id: "a_1", origine: { start: "22:00", slot_id: "a_1", temperature: 17 } },
      { start: "07:00", genre: "degres", temperature: "20,5", slot_id: null, origine: null },
      { start: "12:00", genre: "arret", slot_id: null, origine: null },
    ]);
    assert.deepEqual(plain(r), { blocs: [
      { start: "07:00", temperature: 20.5 },
      { start: "12:00", action: "turn_off" },
      { start: "22:00", temperature: 17, slot_id: "a_1" },
    ], erreur: "", index: -1 });
    assert.equal(blocs([{ start: "07:00", genre: "degres", temperature: "19" }, { start: "07:00", genre: "degres", temperature: "18" }]).index, 1);
    assert.match(blocs([{ start: "07:00", genre: "degres", temperature: "40" }]).erreur, /Entre/);
    assert.match(blocs([{ start: "7h", genre: "degres", temperature: "19" }]).erreur, /illisible/);
  });
  test("préréglage : formulaire ↔ config", () => {
    const forme = f("climatFormePrereglage");
    const config = f("climatConfigPrereglage");
    assert.deepEqual(plain(forme({ action: "set_temperature", temperature: 19.5 })), { type: "temperature", valeur: "19,5" });
    assert.deepEqual(plain(forme({ action: "set_climate_options", preset_mode: "eco" })), { type: "preset", valeur: "eco" });
    assert.deepEqual(plain(forme({ action: "turn_off" })), { type: "arret", valeur: "" });
    assert.deepEqual(plain(config("temperature", "19,5")), { config: { action: "set_temperature", temperature: 19.5 }, erreur: "" });
    assert.deepEqual(plain(config("mode", "heat")), { config: { action: "set_hvac_mode", hvac_mode: "heat" }, erreur: "" });
    assert.match(config("temperature", "abc").erreur, /température/);
    assert.match(config("preset", " ").erreur, /préréglage/);
  });
  test("nombres à la française", () => {
    assert.equal(f("climatLireNombre")("20,5"), 20.5);
    assert.ok(Number.isNaN(f("climatLireNombre")("20°")));
  });
});

describe("pièces", () => {
  test("ordre : monter, descendre, bords", () => {
    const d = f("climatOrdreDeplace");
    assert.deepEqual(plain(d(["a", "b", "c"], "b", -1)), ["b", "a", "c"]);
    assert.deepEqual(plain(d(["a", "b", "c"], "c", 1)), ["a", "b", "c"]);
  });
  test("thermostats libres : ni zone, ni membre d'un groupe", () => {
    const libres = f("climatThermostatsLibres")({ zones: { "climate.salon": {} }, room_groups: { "group.haut": { members: ["climate.bureau"] } } },
      ["climate.salon", "climate.bureau", "climate.cuisine", "light.x"]);
    assert.deepEqual(plain(libres), ["climate.cuisine"]);
  });
  test("pauses : la manuelle à part, en mots", () => {
    const st = { forcing: { pauses: [
      { pause_id: "climat.manual_adjustment", started_at: "2026-12-08T08:00:00Z", manual: { policy: "until_resumed", source: "external_change", changed_fields: ["temperature"] } },
      { started_at: "2026-12-08T08:00:00Z", action: "turn_off" },
    ] } };
    const { manuel, autres } = f("climatPausesZone")(st);
    assert.equal(manuel.pause_id, "climat.manual_adjustment");
    assert.equal(autres.length, 1);
    assert.equal(f("climatManuelMots")(manuel), "jusqu'à la reprise, changé sur l'appareil (température)");
    assert.equal(f("climatManuelMots")({ manual: { policy: "for_duration", duration_minutes: 120, source: "explicit" } }), "pendant 2 h, demandé ici");
    assert.equal(f("climatPauseMots")(autres[0]), "Pause sans fin, appareil arrêté");
    assert.deepEqual(plain(f("climatPausesZone")({})), { manuel: null, autres: [] });
  });
  test("réglage manuel : politique proposée et données envoyées", () => {
    const def = f("climatPolitiqueManuelleDefaut");
    assert.equal(def({ external_change_policy: { action: "for_duration" } }), "for_duration");
    assert.equal(def({ external_change_policy: { action: "keep_automatic" } }), "until_resumed");
    assert.deepEqual(plain(f("climatDonneesManuel")("for_duration", 60)), { policy: "for_duration", duration_minutes: 60 });
    assert.deepEqual(plain(f("climatDonneesManuel")("until_next_block", 60)), { policy: "until_next_block" });
  });
  test("il y a…", () => {
    const m = new Date("2026-12-08T12:00:00Z");
    assert.equal(f("climatIlYA")("2026-12-08T11:59:30Z", m), "à l'instant");
    assert.equal(f("climatIlYA")("2026-12-08T11:15:00Z", m), "il y a 45 min");
    assert.equal(f("climatIlYA")("2026-12-08T09:00:00Z", m), "il y a 3 h");
    assert.equal(f("climatIlYA")("x", m), "");
  });
});

describe("diagnostic détaillé", () => {
  const historique = [
    { at: "2026-12-08T08:00:00Z", kind: "detected", category: "availability", severity: "warning", zone: "climate.salon", code: "entity_unavailable", data: {} },
    { at: "2026-12-08T09:00:00Z", kind: "resolved", category: "availability", severity: null, zone: "climate.salon", code: "entity_unavailable", data: {} },
    { at: "2026-12-08T10:00:00Z", kind: "delivery", category: "delivery", severity: null, zone: "climate.chambre", code: "delivery_failed", data: { attempt: 2 } },
  ];
  test("filtres : genre, catégorie, texte (mots français et nom de pièce), plus récent d'abord", () => {
    const filtrer = f("climatFiltrerHistoriqueDiag");
    assert.deepEqual(filtrer(historique).map((x) => x.at), ["2026-12-08T10:00:00Z", "2026-12-08T09:00:00Z", "2026-12-08T08:00:00Z"]);
    assert.equal(filtrer(historique, { genre: "resolved" }).length, 1);
    assert.equal(filtrer(historique, { categorie: "delivery" })[0].code, "delivery_failed");
    assert.equal(filtrer(historique, { texte: "indisponible" }).length, 2);
    assert.equal(filtrer(historique, { texte: "Chambre" }, (z) => (z === "climate.chambre" ? "Chambre" : "Salon")).length, 1);
    assert.deepEqual(plain(filtrer(null)), []);
  });
  test("une mesure du confort en mots", () => {
    const m = f("climatMesureMots");
    assert.equal(m({ availability: "current", value: 27, unit: "°C", position: "above" }), "27 °C, trop haut");
    assert.equal(m({ availability: "current", value: 45.5, unit: "%", position: "within" }), "45,5 %, dans la plage");
    assert.equal(m({ availability: "missing" }), "—");
    assert.equal(m(null), "—");
  });
});

describe("retour prévu", () => {
  test("prévoir un retour : date, heure, absence tout de suite", () => {
    const c = f("climatCorpsRetour");
    assert.deepEqual(plain(c({ date: "2026-12-20", heure: "17:30", absent: false })), { data: { return_date: "2026-12-20", return_time: "17:30" }, erreur: "" });
    assert.deepEqual(plain(c({ date: "2026-12-20", heure: "07:05", absent: true })).data, { return_date: "2026-12-20", return_time: "07:05", apply_away_now: true });
    assert.match(c({ date: "", heure: "17:30" }).erreur, /jour/);
    assert.match(c({ date: "2026-12-20", heure: "" }).erreur, /heure/);
    assert.match(c({ date: "2026-12-01", heure: "17:30" }, "2026-12-08").erreur, /passé/);
  });
  test("réglages : délai, retours habituels, sources exigées", () => {
    const r = f("climatReglagesRetour");
    const b = { enabled: true, sources: ["person.a", "person.a", "zone.home"], absence: "absence", destination: "", delai: "15", hebdo: { monday: "17:30", saturday: "" } };
    assert.deepEqual(plain(r(b)), { data: {
      enabled: true, occupancy_entity_ids: ["person.a", "zone.home"], away_mode_id: "absence", destination_mode_id: "default", absence_delay_minutes: 15,
      weekly: { monday: "17:30", tuesday: null, wednesday: null, thursday: null, friday: null, saturday: null, sunday: null },
    }, erreur: "" });
    assert.match(r({ ...b, sources: [] }).erreur, /source/);
    assert.equal(r({ ...b, enabled: false, sources: [] }).erreur, "");
    assert.match(r({ ...b, delai: "2000" }).erreur, /délai/);
    assert.match(r({ ...b, hebdo: { monday: "25:00" } }).erreur, /lundi/);
  });
  test("sources de présence possibles", () => {
    const etats = new Map([["zone.maison", {}], ["zone.home", {}], ["person.a", {}], ["light.x", {}],
      ["binary_sensor.porte", { attributes: { device_class: "door" } }], ["binary_sensor.jour_ouvre", { attributes: {} }], ["binary_sensor.salon_presence", { attributes: { device_class: "occupancy" } }]]);
    assert.deepEqual(plain(f("climatSourcesPossibles")(etats)), ["binary_sensor.salon_presence", "person.a", "zone.home"]);
  });
  test("date du jour dans un fuseau", () => {
    const d = new Date("2026-12-08T23:30:00Z");
    assert.equal(f("climatDateIso")(d, "Europe/Paris"), "2026-12-09");
    assert.equal(f("climatDateIso")(d, "UTC", 1), "2026-12-09");
  });
});

describe("sondes", () => {
  test("par genre, sans les capteurs du planning", () => {
    const etats = new Map([
      ["sensor.salon_temperature", { attributes: { device_class: "temperature" } }],
      ["sensor.dehors", { attributes: { unit_of_measurement: "°C" } }],
      ["sensor.climat_salon_consigne", { attributes: { unit_of_measurement: "°C" } }],
      ["sensor.salon_humidite", { attributes: { unit_of_measurement: "%" } }],
      ["sensor.batterie", { attributes: { unit_of_measurement: "%" } }],
      ["sensor.salon_co2", { attributes: { unit_of_measurement: "ppm" } }],
    ]);
    assert.deepEqual(plain(f("climatSondes")(etats, "temperature")), ["sensor.dehors", "sensor.salon_temperature"]);
    assert.deepEqual(plain(f("climatSondes")(etats, "humidity")), ["sensor.salon_humidite"]);
    assert.deepEqual(plain(f("climatSondes")(etats, "co2")), ["sensor.salon_co2"]);
  });
});
