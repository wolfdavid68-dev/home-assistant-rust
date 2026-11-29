// cadran-prevoir.js : dire d'avance si les conditions d'une automatisation
// passeront. Les essais des modèles reprennent ceux du hub (ha-automation,
// template.rs) : mêmes textes, mêmes réponses.
//
// Usage : node --test crates/ha-api/web/tests/*.test.mjs

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { load, plain } from "./charger.mjs";

const run = load("cadran-prevoir.js");
const V = run("cadranPrevoir");

const etats = new Map(Object.entries({
  "sensor.meteo_temperature": { state: "21.456", attributes: { friendly_name: "Température extérieure", unit_of_measurement: "°C" } },
  "sensor.vigilance_meteo": { state: "Orange", attributes: { friendly_name: "Vigilance météo", "Vent violent": "Jaune", niveau_actuel: "Jaune" } },
  "light.salon": { state: "on", attributes: { brightness: 128 } },
  "sensor.dehors": { state: "8.5", attributes: {} },
  "zone.home": { state: "2", attributes: { persons: ["camille", "alice"] } },
}));
const r = (source, quand) => V.rendre(source, { etat: (id) => etats.get(id), quand });

describe("les modèles, comme le hub", () => {
  test("états et attributs", () => {
    assert.equal(r("Il fait {{ states('sensor.meteo_temperature') | round(1) }} °C."), "Il fait 21.5 °C.");
    assert.equal(r("{{ state_attr('sensor.vigilance_meteo', 'niveau_actuel') | lower }}"), "jaune");
    assert.equal(r("{{ is_state('light.salon', \"on\") }}"), true);
    assert.equal(r("{{ state_attr('light.salon', 'brightness') }}"), 128);
    assert.equal(r("{{ states('sensor.meteo_temperature') | float }}"), 21.456);
    assert.equal(r("{{ states('sensor.meteo_temperature') | int }}"), 21);
    assert.equal(r("{{ states.light.salon.state }}"), "on");
    assert.equal(r("{{ states.sensor.vigilance_meteo.name }}"), "Vigilance météo");
    assert.equal(r("{{ states.sensor.vigilance_meteo.attributes['Vent violent'] }}"), "Jaune");
    assert.equal(r("{{ states.light.salon.attributes.brightness + 1 }}"), 129);
  });
  test("une valeur absente : rien, ou la valeur par défaut", () => {
    assert.equal(r("[{{ state_attr('light.salon', 'couleur') }}]"), "[]");
    assert.equal(r("{{ state_attr('light.cuisine', 'brightness') | default('?') }}"), "?");
    assert.equal(r("{{ states('light.cuisine') }}"), "unknown");
    assert.equal(r("{{ states('light.cuisine') | float(0) }}"), 0);
    assert.equal(r("{{ states('light.cuisine') | round(1) }}"), "");
    assert.equal(r("{{ is_state('light.cuisine', 'on') }}"), false);
  });
  test("calculs, comparaisons, et / ou / non, si / sinon, in", () => {
    assert.equal(r("{{ (states('sensor.meteo_temperature') | float - states('sensor.dehors') | float) | round(1) }}"), 13);
    assert.equal(r("{{ 1 + 2 * 3 }}"), 7);
    assert.equal(r("{{ (1 + 2) * 3 }}"), 9);
    assert.equal(r("{{ 7 / 2 }}"), 3.5);
    assert.equal(r("{{ 7 // 2 }}"), 3);
    assert.equal(r("{{ -7 % 3 }}"), 2);
    assert.equal(r("{{ -(2 + 3) | abs }}"), -5, "le filtre passe avant le moins");
    assert.equal(r("{{ 'Il fait ' ~ 21 ~ ' °C' }}"), "Il fait 21 °C");
    assert.equal(r("{{ 'a' + 'b' }}"), "ab");
    assert.equal(r("{{ 1 / 0 }}"), "");
    assert.equal(r("{{ (1 / 0) | default(0) }}"), 0);
    assert.equal(r("{{ states('sensor.dehors') + 1 }}"), "", "un texte, sans | float");
    assert.equal(r("{{ states('sensor.dehors') | float < 10 }}"), true);
    assert.equal(r("{{ states('sensor.dehors') == '8.5' }}"), true);
    assert.equal(r("{{ states('sensor.dehors') == 8.5 }}"), false, "texte et nombre");
    assert.equal(r("{{ is_state('light.salon', 'on') and states('sensor.dehors') | float < 10 }}"), true);
    assert.equal(r("{{ not is_state('light.salon', 'on') or false }}"), false);
    assert.equal(r("{{ state_attr('light.salon', 'couleur') or 'blanc' }}"), "blanc");
    assert.equal(r("{{ 'froid' if states('sensor.dehors') | float < 10 else 'doux' }}"), "froid");
    assert.equal(r("{{ 'a' if false else 'b' if true else 'c' }}"), "b");
    assert.equal(r("{{ states('light.salon') in ['on', 'off'] }}"), true);
    assert.equal(r("{{ 'camille' in state_attr('zone.home', 'persons') }}"), true);
    assert.equal(r("{{ 'paul' not in state_attr('zone.home', 'persons') }}"), true);
    assert.equal(r("{{ 'Vent' in 'Vent violent' }}"), true);
    assert.equal(r("{{ state_attr('zone.home', 'persons') }}"), "['camille', 'alice']");
    assert.equal(r("{{ -2.5 | round }}"), -3, "à mi-chemin, on s'éloigne de zéro");
    assert.equal(r("{{ 'été' | upper }} {{ 'SALON' | capitalize }} {{ 'a-b-c' | replace('-', ' ') }}"), "ÉTÉ Salon a b c");
    assert.equal(r("{{ none | lower }}"), "", "rien reste rien");
    assert.equal(r("{{ '' | float }}"), "", "un texte vide n'est pas zéro");
    assert.equal(r("{{ ' 12 ' | int + 1 }}"), 13);
  });
  test("l'heure est celle de l'instant regardé", () => {
    const mercredi = new Date(2026, 11, 2, 6, 15, 30);
    assert.equal(r("{{ now().hour }}:{{ now().minute }}:{{ now().second }}", mercredi), "6:15:30");
    assert.equal(r("{{ now().year }}-{{ now().month }}-{{ now().day }}", mercredi), "2026-12-2");
    assert.equal(r("{{ now().weekday() }}", mercredi), 2, "0 le lundi");
    assert.equal(r("{{ now().isoweekday() }}", new Date(2026, 11, 6, 6)), 7, "7 le dimanche");
  });
  test("vrai ou faux, comme Home Assistant", () => {
    for (const oui of [true, 1, 2.5, "on", "True", " yes "]) assert.equal(V.estVrai(oui), true, String(oui));
    for (const non of [false, 0, "off", "", "unknown", null, ["on"]]) assert.equal(V.estVrai(non), false, String(non));
  });
  test("ce que le hub refuse est illisible ; ce qui ne se prévoit pas est inconnu", () => {
    for (const mauvais of ["Bonjour", "", "{% if x %}", "{{ }}", "{{ 1 = 1 }}", "{{ 1 < 2 < 3 }}", "{{ 'a }}", "{{ states(light.salon) }}",
      "{{ 1 | arrondi }}", "{{ inconnue('x') }}", "{{ 1 2 }}", "{{ 'a' | replace('', 'b') }}", "{{ now().siecle }}", "}} {{ 1"]) {
      assert.throws(() => r(mauvais), V.Illisible, mauvais);
    }
    for (const flou of ["{{ trigger.id }}", "{{ now() }}", "{{ as_timestamp(now()) }}", "{{ '2026-01-01' | as_timestamp }}", "{{ states.light.salon.last_changed }}"]) {
      assert.throws(() => r(flou), V.Inconnu, flou);
    }
  });
});

// Un agenda tel que le hub le publie : ses rendez-vous dans l'ordre.
const rdv = (summary, start, end, all_day = false) => ({ uid: summary, summary, description: null, start, end, all_day });
const agenda = (...events) => ({ state: "off", attributes: { friendly_name: "Maison", events } });

describe("l'état d'un agenda à un instant", () => {
  const a = agenda(rdv("Dentiste", "2026-10-15T18:30:00", "2026-10-15T19:00:00"), rdv("Vacances", "2026-10-17T00:00:00", "2026-10-24T00:00:00", true));
  test("le rendez-vous en cours, sinon le prochain", () => {
    const avant = V.etatAgenda(a.attributes, new Date(2026, 9, 15, 18, 0));
    assert.equal(avant.state, "off");
    assert.equal(avant.attributes.message, "Dentiste");
    assert.equal(avant.attributes.start_time, "2026-10-15 18:30:00");
    const pendant = V.etatAgenda(a.attributes, new Date(2026, 9, 15, 18, 45));
    assert.equal(pendant.state, "on");
    assert.equal(pendant.attributes.message, "Dentiste");
    const apres = V.etatAgenda(a.attributes, new Date(2026, 9, 15, 19, 0));
    assert.equal(apres.state, "off");
    assert.equal(apres.attributes.message, "Vacances");
    assert.equal(apres.attributes.all_day, true);
  });
  test("plus rien de publié à cette date : on ne sait pas", () => {
    assert.equal(V.etatAgenda(a.attributes, new Date(2026, 9, 24, 0, 0)), null);
    assert.equal(V.etatAgenda(agenda().attributes, new Date(2026, 9, 15)), null);
    assert.equal(V.etatAgenda({}, new Date(2026, 9, 15)), null);
    assert.equal(V.etatAgenda(a.attributes, new Date(NaN)), null);
  });
});

describe("les conditions d'une automatisation", () => {
  // Une semaine : lundi « Jour » de 7 h 30 à 19 h 30, mardi rien avant le soir, mercredi une nuit qui finit à 7 h 30,
  // samedi « Jour » mais « Libre » toute la journée.
  const hub = new Map(Object.entries({
    "calendar.maison": agenda(
      rdv("Jour", "2026-11-30T07:30:00", "2026-11-30T19:30:00"),
      rdv("Dîner", "2026-12-01T19:00:00", "2026-12-01T22:00:00"),
      rdv("Nuit", "2026-12-01T22:30:00", "2026-12-02T07:30:00"),
      rdv("Poste-J2", "2026-12-03T07:30:00", "2026-12-03T19:30:00"),
      rdv("Libre", "2026-12-05T00:00:00", "2026-12-06T00:00:00", true),
      rdv("Jour", "2026-12-05T07:30:00", "2026-12-05T19:30:00"),
      rdv("Journal", "2026-12-07T09:00:00", "2026-12-07T10:00:00"),
    ),
    "binary_sensor.presence": { state: "on", attributes: {} },
  }));
  const etat = (id) => hub.get(id);
  const titre = "(' ' ~ (state_attr('calendar.maison', 'message') | default('') | lower | replace('-', ' ')) ~ ' ')";
  const jour = { condition: "template", value_template: `{{ ' jour ' in ${titre}\n   or ' j2 ' in ${titre} }}` };
  const samediLibre = { condition: "and", conditions: [
    { condition: "time", weekday: ["sat"] },
    { condition: "template", value_template: "{{ 'libre' in (state_attr('calendar.maison', 'message') | default('') | lower) }}" },
  ] };
  const eco = [jour, { condition: "not", conditions: [samediLibre] }];
  const confort = [{ condition: "or", conditions: [samediLibre, { condition: "template", value_template: `{{ not (' jour ' in ${titre} or ' j2 ' in ${titre}) }}` }] }];
  const a = (liste, ...quand) => V.conditions(liste, { quand: new Date(...quand), etat });

  test("un jour de poste se voit d'avance dans l'agenda", () => {
    // lundi 30 : « Jour » est le prochain rendez-vous à 6 h
    assert.equal(a(eco, 2026, 10, 30, 6, 0), true);
    assert.equal(a(confort, 2026, 10, 30, 6, 15), false);
    // mardi 1er : le prochain est « Dîner »
    assert.equal(a(eco, 2026, 11, 1, 6, 0), false);
    assert.equal(a(confort, 2026, 11, 1, 6, 15), true);
    // mercredi 2 : « Nuit » est en cours à 6 h
    assert.equal(a(eco, 2026, 11, 2, 6, 0), false);
    assert.equal(a(confort, 2026, 11, 2, 6, 15), true);
    // jeudi 3 : « Poste-J2 », le tiret vaut une espace
    assert.equal(a(eco, 2026, 11, 3, 6, 0), true);
    assert.equal(a(confort, 2026, 11, 3, 6, 15), false);
    // samedi 5 : « Libre » toute la journée passe devant « Jour »
    assert.equal(a(eco, 2026, 11, 5, 6, 0), false);
    assert.equal(a(confort, 2026, 11, 5, 6, 15), true);
    // dimanche 6 : le prochain est « Journal », qui n'est pas « jour »
    assert.equal(a(eco, 2026, 11, 6, 6, 0), false);
    assert.equal(a(confort, 2026, 11, 6, 6, 15), true);
  });
  test("au-delà des rendez-vous publiés, on ne sait pas", () => {
    assert.equal(a(eco, 2026, 11, 8, 6, 0), null);
    assert.equal(a(confort, 2026, 11, 8, 6, 15), null);
    assert.equal(V.conditions(eco, { quand: new Date(2026, 10, 30, 6), etat: () => undefined }), null, "sans agenda");
  });
  test("le jour et l'heure se prévoient toujours", () => {
    assert.equal(a([{ condition: "time", weekday: "mon" }], 2026, 10, 30, 6), true);
    assert.equal(a([{ condition: "time", weekday: ["sam", "dim"] }], 2026, 10, 30, 6), false);
    assert.equal(a([{ condition: "time", after: "05:00", before: "07:00:00" }], 2026, 10, 30, 6), true);
    assert.equal(a([{ condition: "time", after: "22:00", before: "06:00" }], 2026, 10, 30, 6), false, "avant 6 h : 6 h est dehors");
    assert.equal(a([{ condition: "time", after: "22:00", before: "06:00" }], 2026, 10, 30, 23), true, "une plage qui passe minuit");
    assert.equal(a([{ condition: "time" }], 2026, 10, 30, 6), null, "le hub la refuse");
    assert.equal(a([{ condition: "time", weekday: "lundi" }], 2026, 10, 30, 6), null);
    assert.equal(a([], 2026, 10, 30, 6), true, "sans condition, elle passe");
    assert.equal(a([{ condition: "template", value_template: "{{ now().hour == 6 and now().weekday() == 0 }}" }], 2026, 10, 30, 6), true);
  });
  test("l'état d'un agenda, par une condition state", () => {
    assert.equal(a([{ condition: "state", entity_id: "calendar.maison", state: "on" }], 2026, 10, 30, 8), true);
    assert.equal(a([{ condition: "state", entity_id: "calendar.maison", state: "on" }], 2026, 10, 30, 6), false);
    assert.equal(a([{ condition: "state", entity_id: "calendar.maison", attribute: "message", state: ["Jour", "J2"] }], 2026, 10, 30, 6), true);
    assert.equal(a([{ condition: "state", entity_id: "calendar.maison", attribute: "all_day", state: "true" }], 2026, 11, 5, 6), true);
    assert.equal(a([{ condition: "template", value_template: "{{ is_state('calendar.maison', 'on') }}" }], 2026, 10, 30, 8), true);
  });
  test("une autre entité fait un doute, sauf si le reste suffit à répondre", () => {
    const presence = { condition: "state", entity_id: "binary_sensor.presence", state: "on" };
    const lundi = { condition: "time", weekday: ["mon"] };
    const mardi = { condition: "time", weekday: ["tue"] };
    assert.equal(a([presence], 2026, 10, 30, 6), null);
    assert.equal(a([presence, lundi], 2026, 10, 30, 6), null);
    assert.equal(a([presence, mardi], 2026, 10, 30, 6), false, "un faux suffit à un « et »");
    assert.equal(a([{ condition: "or", conditions: [presence, lundi] }], 2026, 10, 30, 6), true, "un vrai suffit à un « ou »");
    assert.equal(a([{ condition: "or", conditions: [presence, mardi] }], 2026, 10, 30, 6), null);
    assert.equal(a([{ condition: "not", conditions: [presence, lundi] }], 2026, 10, 30, 6), false);
    assert.equal(a([{ condition: "not", conditions: [presence, mardi] }], 2026, 10, 30, 6), null);
    assert.equal(a([{ condition: "template", value_template: "{{ is_state('binary_sensor.presence', 'on') }}" }], 2026, 10, 30, 6), null);
    assert.equal(a([{ condition: "template", value_template: "{{ now().hour == 7 and is_state('binary_sensor.presence', 'on') }}" }], 2026, 10, 30, 6), false);
    for (const autre of [{ condition: "sun", after: "sunset" }, { condition: "numeric_state", entity_id: "sensor.x", above: 3 }, { condition: "trigger", id: "a" },
      { condition: "template", value_template: "{{ trigger.id == 'a' }}" }, { condition: "template", value_template: "pas un modèle" }, { condition: "and", conditions: [] }, null, "texte"]) {
      assert.equal(a([autre], 2026, 10, 30, 6), null, JSON.stringify(autre));
    }
  });
  test("sans instant ou sans lecteur : on ne sait pas", () => {
    assert.equal(V.conditions(eco, {}), null);
    assert.equal(V.conditions(eco, { quand: new Date(NaN), etat }), null);
    assert.equal(V.conditions(eco), null);
    assert.equal(plain(V.conditions([], { quand: new Date(2026, 0, 1), etat })), true);
  });
});
