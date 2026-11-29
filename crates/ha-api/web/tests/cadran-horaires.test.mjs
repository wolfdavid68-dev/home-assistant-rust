// cadran-horaires.js : les heures du chauffage de l'apparence « Cadran ».
//
// Usage : node --test crates/ha-api/web/tests/*.test.mjs

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { load, plain } from "./charger.mjs";

const run = load("utils.js", "hub-v3.js", "hub-v4.js", "cadran-donnees.js", "cadran-horaires.js");
const C = run("cadranHoraires");
const P = run("cadranPur");

const ZONES = ["climate.rdc", "climate.etage"];
const auto = (id, at, preset, plus = {}) => ({
  id, source: "editor", enabled: true, error: null,
  config: { id, alias: `Chauffage ${preset} ${at}`, triggers: [{ trigger: "time", at }], actions: [{ action: "climate.set_preset_mode", target: { entity_id: ZONES }, data: { preset_mode: preset } }], ...plus.config },
  ...plus.entree,
});
const surAgenda = { conditions: [{ condition: "template", value_template: "{{ is_state('calendar.maison', 'on') }}" }] };
// samedi 28 novembre 2026, 19 h 03
const SAMEDI = new Date(2026, 10, 28, 19, 3);
const tot = (h, jour = 28) => new Date(2026, 10, jour, Math.floor(h), Math.round((h % 1) * 60)).toISOString();

describe("l'heure d'un déclencheur", () => {
  test("écrite HH:MM:SS, à la minute", () => {
    assert.equal(C.texteHeure(6.75), "06:45:00");
    assert.equal(C.texteHeure(21.5), "21:30:00");
    assert.equal(C.texteHeure(0), "00:00:00");
    assert.equal(C.texteHeure(23.999), "23:59:00");
    assert.equal(C.texteHeure(6 + 20 / 60), "06:20:00");
  });
  test("lue HH:MM ou HH:MM:SS, rien d'autre", () => {
    assert.equal(C.lireHeure("06:15"), 6.25);
    assert.equal(C.lireHeure("21:30:00"), 21.5);
    assert.equal(C.lireHeure("24:00"), null);
    assert.equal(C.lireHeure("input_datetime.reveil"), null);
    assert.equal(C.lireHeure(615), null);
  });
  test("en mots, comme le moteur", () => {
    assert.equal(C.heureMots(6.25), "6 h 15");
    assert.equal(C.heureMots(18), "18 h");
    assert.equal(C.heureMots(0), "minuit");
    assert.equal(C.dire("f-confort", 6.75, 6.25), "Confort à 6 h 45 au lieu de 6 h 15");
    assert.equal(C.dire("f-eco", 22, 21.5), "Éco à 22 h au lieu de 21 h 30");
  });
});

describe("réécrire une automatisation", () => {
  test("une seule heure fixe : on la lit", () => {
    assert.deepEqual(plain(C.heureSeule(auto("a", "06:15", "confort").config)), { h: 6.25, texte: "06:15" });
    assert.deepEqual(plain(C.heureSeule({ triggers: [{ trigger: "time", at: ["06:15"] }] })), { h: 6.25, texte: "06:15" });
  });
  test("deux heures, deux déclencheurs, une entité ou une réaction : non", () => {
    assert.equal(C.heureSeule({ triggers: [{ trigger: "time", at: ["06:15", "07:00"] }] }), null);
    assert.equal(C.heureSeule({ triggers: [{ trigger: "time", at: "06:15" }, { trigger: "time", at: "07:00" }] }), null);
    assert.equal(C.heureSeule({ triggers: [{ trigger: "time", at: "input_datetime.reveil" }] }), null);
    assert.equal(C.heureSeule({ triggers: [{ trigger: "state", entity_id: "climate.rdc" }] }), null);
    assert.equal(C.heureSeule({}), null);
  });
  test("seule l'heure change : nom, conditions, actions, mode restent à l'identique", () => {
    const a = auto("matin", "06:15", "confort", { config: { mode: "restart", ...surAgenda } });
    a.config.triggers[0].id = "le_matin";
    const avant = JSON.stringify(a.config);
    const b = C.avecHeure(a.config, 6.75);
    assert.equal(JSON.stringify(a.config), avant, "l'original n'est pas touché");
    assert.deepEqual(plain(b), { ...JSON.parse(avant), triggers: [{ trigger: "time", at: "06:45:00", id: "le_matin" }] });
    assert.deepEqual(plain(C.avecHeure({ id: "x", triggers: [{ trigger: "time", at: ["06:15"] }], actions: [] }, 7)).triggers, [{ trigger: "time", at: ["07:00:00"] }]);
    assert.equal(C.avecHeure({ triggers: [{ trigger: "sun", event: "sunset" }] }, 7), null);
    assert.equal(C.avecHeure(a.config, NaN), null);
  });
  test("modifiable : de l'éditeur, valide, même identifiant, une seule heure", () => {
    assert.equal(C.modifiable(auto("a", "06:15", "confort")), true);
    assert.equal(C.modifiable(auto("a", "06:15", "confort", { entree: { source: "file" } })), false);
    assert.equal(C.modifiable(auto("a", "06:15", "confort", { entree: { error: "invalide" } })), false);
    assert.equal(C.modifiable({ ...auto("a", "06:15", "confort"), id: "b" }), false);
    assert.equal(C.modifiable(auto("a", "06:15", "confort", { config: { triggers: [{ trigger: "time", at: ["06:15", "07:00"] }] } })), false);
  });
});

describe("les automatisations sous condition", () => {
  const debut = new Date(2026, 10, 28).getTime();
  const r = { h: 6.25 };
  test("aujourd'hui, son heure passée : ce qu'elle a fait ce matin", () => {
    const e = auto("a", "06:15", "confort", { entree: { last_run: { started: tot(6.25), outcome: "conditions_failed" } } });
    assert.equal(C.retenue(e, r, { debut, aujourdhui: true, traces: [{ started: tot(6.25, 27), outcome: "finished" }] }), false);
    e.last_run.outcome = "finished";
    assert.equal(C.retenue(e, r, { debut, aujourdhui: true }), true);
  });
  test("le jour type : son dernier passage d'avant aujourd'hui", () => {
    const e = auto("a", "06:15", "confort", { entree: { last_run: { started: tot(6.25), outcome: "conditions_failed" } } });
    const traces = [{ started: tot(6.25), outcome: "conditions_failed" }, { started: tot(6.25, 27), outcome: "finished" }, { started: tot(6.25, 26), outcome: "conditions_failed" }];
    assert.equal(C.retenue(e, r, { debut, traces }), true);
    assert.equal(C.retenue(e, r, { debut, traces: [] }), false, "rien d'avant aujourd'hui : son dernier passage");
    e.last_run = { started: tot(6.25, 27), outcome: "finished" };
    assert.equal(C.retenue(e, r, { debut }), true);
    assert.equal(C.retenue(auto("a", "06:15", "confort"), r, { debut }), false, "jamais passée : on ne la compte pas");
  });
  test("aujourd'hui, pas encore son heure : le jour type", () => {
    const e = auto("a", "06:15", "confort", { entree: { last_run: { started: tot(6.25, 27), outcome: "finished" } } });
    assert.equal(C.retenue(e, r, { debut, aujourdhui: true }), true);
  });
});

// La maison type : confort à 6 h 15 (sauf un jour particulier, d'après l'agenda), éco à 21 h 30, et un jour
// particulier (même agenda) qui garde l'éco jusqu'à 18 h.
function maison({ matin = "finished", particulier = "conditions_failed", quand = 27, traces = null } = {}) {
  return {
    automatisations: [
      auto("matin", "06:15", "confort", { config: surAgenda, entree: { last_run: { started: tot(6.25, quand), outcome: matin } } }),
      auto("particulier", "06:00", "eco", { config: surAgenda, entree: { last_run: { started: tot(6, quand), outcome: particulier } } }),
      auto("retour", "18:00", "confort", { entree: { last_run: { started: tot(18, 27), outcome: "finished" } } }),
      auto("soir", "21:30", "eco", { entree: { last_run: { started: tot(21.5, 27), outcome: "finished" } } }),
    ],
    traces,
  };
}
const NORMAL = [[0, 6.25, "f-eco"], [6.25, 21.5, "f-confort"], [21.5, 24, "f-eco"]];
const PARTICULIER = [[0, 18, "f-eco"], [18, 21.5, "f-confort"], [21.5, 24, "f-eco"]];

describe("le programme et ses passages", () => {
  test("un jour ordinaire : les passages, réglables, et le confort de 18 h qu'on ne voit pas", () => {
    const p = C.programme({ ...maison(), editable: true, maintenant: SAMEDI, zones: ZONES, P });
    assert.equal(p.jours.length, 5);
    for (const j of p.jours) assert.deepEqual(plain(j), { chauffage: NORMAL, poste: false });
    assert.deepEqual(plain(p.bornes).map((b) => [b.auto, b.h, b.mode, b.reglable, b.dans.join(""), b.sousCondition]), [
      ["matin", 6.25, "f-confort", true, "01234", true],
      ["retour", 18, "f-confort", true, "01234", false],
      ["soir", 21.5, "f-eco", true, "01234", false],
    ]);
    assert.equal(p.bornes[2].nom, "Chauffage eco 21:30");
    assert.equal(p.bornes[2].jours, null);
  });
  test("ce compte ne peut pas modifier : rien n'est réglable, tout reste lu", () => {
    const p = C.programme({ ...maison(), editable: false, maintenant: SAMEDI, zones: ZONES, P });
    assert.equal(p.bornes.length, 3);
    assert.ok(p.bornes.every((b) => b.reglable === false));
    assert.deepEqual(plain(p.jours[0].chauffage), NORMAL);
  });
  test("une automatisation du fichier, ou à deux heures : lue, pas réglable", () => {
    const m = maison();
    m.automatisations[3].source = "file";
    m.automatisations[1].config.triggers = [{ trigger: "time", at: ["06:00", "06:05"] }];
    const p = C.programme({ ...m, editable: true, maintenant: SAMEDI, zones: ZONES, P });
    assert.equal(p.bornes.find((b) => b.auto === "soir").reglable, false);
    assert.equal(p.bornes.find((b) => b.auto === "matin").reglable, true);
  });
  test("deux automatisations au même passage (une par zone) : aucune ne se règle seule", () => {
    const m = maison();
    m.automatisations[3].config.actions[0].target.entity_id = ["climate.rdc"];
    m.automatisations.push(auto("soir_etage", "21:30", "eco"));
    m.automatisations[4].config.actions[0].target.entity_id = ["climate.etage"];
    const p = C.programme({ ...m, editable: true, maintenant: SAMEDI, zones: ZONES, P });
    assert.deepEqual(plain(p.jours[0].chauffage), NORMAL);
    assert.deepEqual(plain(p.bornes.filter((b) => b.h === 21.5).map((b) => b.reglable)), [false, false]);
  });
  test("aujourd'hui est un jour particulier (déjà passé ce matin) : poste, et demain redevient ordinaire", () => {
    const m = maison({ matin: "conditions_failed", particulier: "finished", quand: 28,
      traces: { matin: [{ started: tot(6.25, 27), outcome: "finished" }], particulier: [{ started: tot(6, 27), outcome: "conditions_failed" }] } });
    const p = C.programme({ ...m, editable: true, maintenant: SAMEDI, zones: ZONES, P });
    assert.deepEqual(plain(p.jours[0]), { chauffage: PARTICULIER, poste: true });
    assert.deepEqual(plain(p.jours[1]), { chauffage: NORMAL, poste: false });
    const particulier = p.bornes.find((b) => b.auto === "particulier"), matin = p.bornes.find((b) => b.auto === "matin");
    assert.deepEqual(plain(particulier.dans), [0]);
    assert.deepEqual(plain(matin.dans), [1, 2, 3, 4]);
  });
  test("sans les traces d'avant aujourd'hui, le jour type suit le dernier passage (comme le lot 1)", () => {
    const m = maison({ matin: "conditions_failed", particulier: "finished", quand: 28 });
    const p = C.programme({ ...m, editable: true, maintenant: SAMEDI, zones: ZONES, P });
    assert.deepEqual(plain(p.jours[1].chauffage), PARTICULIER);
    assert.equal(p.jours[0].poste, false);
  });
  test("tôt le matin, avant le passage : aujourd'hui suit le jour type", () => {
    const p = C.programme({ ...maison(), editable: true, maintenant: new Date(2026, 10, 28, 4, 0), zones: ZONES, P });
    assert.deepEqual(plain(p.jours[0]), { chauffage: NORMAL, poste: false });
  });
  test("un programme limité à certains jours se prévoit : le week-end est particulier", () => {
    const m = maison();
    m.automatisations[0].config = { ...m.automatisations[0].config, conditions: [{ condition: "time", weekday: ["mon", "tue", "wed", "thu", "fri"] }] };
    m.automatisations.push(auto("matin_weekend", "08:00", "confort", { config: { conditions: [{ condition: "time", weekday: ["sat", "sun"] }] } }));
    const p = C.programme({ ...m, editable: true, maintenant: SAMEDI, zones: ZONES, P });
    // samedi, dimanche : confort à 8 h ; lundi… : 6 h 15
    assert.deepEqual(plain(p.jours.map((j) => j.chauffage[0][1])), [8, 8, 6.25, 6.25, 6.25]);
    assert.deepEqual(plain(p.jours.map((j) => j.poste)), [true, true, false, false, false]);
    const we = p.bornes.find((b) => b.auto === "matin_weekend"), sem = p.bornes.find((b) => b.auto === "matin");
    assert.deepEqual([plain(we.jours), plain(we.dans)], [[0, 6], [0, 1]]);
    assert.deepEqual([plain(sem.jours), plain(sem.dans)], [[1, 2, 3, 4, 5], [2, 3, 4]]);
    assert.equal(C.portee(we), "Le samedi et le dimanche");
    assert.equal(C.portee(sem), "Du lundi au vendredi");
  });
  test("rien de lisible : pas de programme", () => {
    assert.equal(C.programme({ automatisations: null, P }), null);
    const p = C.programme({ automatisations: [], maintenant: SAMEDI, P });
    assert.deepEqual(plain(p), { bornes: [], jours: [null, null, null, null, null].map(() => ({ chauffage: null, poste: false })) });
  });
});

describe("la course d'un passage", () => {
  const p = () => C.programme({ ...maison(), editable: true, maintenant: SAMEDI, zones: ZONES, P });
  test("entre ses voisines, à 15 min près, sans traverser minuit", () => {
    const { bornes } = p();
    const [matin, retour, soir] = bornes;
    assert.deepEqual(plain(C.voisines(bornes, matin)), [0.25, 17.75]);
    assert.deepEqual(plain(C.voisines(bornes, retour)), [6.5, 21.25]);
    assert.deepEqual(plain(C.voisines(bornes, soir)), [18.25, 23.75], "le confort de 18 h, même invisible, retient l'éco");
    assert.equal(C.borner(bornes, soir, 17), 18.25);
    assert.equal(C.borner(bornes, soir, 23.9), 23.75);
    assert.equal(C.borner(bornes, matin, 6.6), 6.5, "au quart d'heure");
    assert.equal(C.borner(bornes, matin, -1), 0.25);
  });
  test("des jours différents ne se gênent pas", () => {
    const b = [{ auto: "a", h: 8, mode: "f-confort", dans: [0, 1] }, { auto: "b", h: 6, mode: "f-confort", dans: [2] }, { auto: "c", h: 21, mode: "f-eco", dans: [1, 2] }];
    assert.deepEqual(plain(C.voisines(b, b[0])), [0.25, 20.75]);
  });
  test("déplacer : la borne et les traits des jours où elle compte", () => {
    const x = p();
    const d = { horaires: x.bornes, jours: x.jours };
    assert.equal(C.deplacer(d, "matin", "f-confort", 6.25, 6.75), true);
    assert.deepEqual(plain(d.jours[3].chauffage), [[0, 6.75, "f-eco"], [6.75, 21.5, "f-confort"], [21.5, 24, "f-eco"]]);
    assert.equal(d.horaires[0].h, 6.75);
    assert.equal(C.deplacer(d, "matin", "f-confort", 6.25, 7), false, "l'heure d'avant ne correspond plus");
    C.deplacer(d, "retour", "f-confort", 18, 17);
    assert.deepEqual(plain(d.jours[0].chauffage), [[0, 6.75, "f-eco"], [6.75, 21.5, "f-confort"], [21.5, 24, "f-eco"]], "un passage confort sur confort n'a pas de trait");
    C.deplacer(d, "matin", "f-confort", 6.75, 6.25);
    assert.deepEqual(plain(d.jours[4].chauffage), NORMAL, "et revient");
  });
});

describe("D.horaires sous une forme sûre", () => {
  test("ce qui est douteux tombe, ce qui manque est vide", () => {
    assert.deepEqual(plain(C.valider(null)), []);
    assert.deepEqual(plain(C.valider([{ auto: "a", h: 6.25, mode: "f-confort", dans: [0, -1, "x"], jours: [1, 9], reglable: "oui" }, { auto: 3, h: 1, mode: "f-eco" }, { auto: "b", h: 30, mode: "f-eco" }, { auto: "c", h: 2, mode: "f-boost" }])),
      [{ auto: "a", nom: "a", h: 6.25, mode: "f-confort", jours: [1], sousCondition: false, dans: [0], reglable: false }]);
  });
  test("ce que rend le programme passe par JSON", () => {
    const x = C.programme({ ...maison(), editable: true, maintenant: SAMEDI, zones: ZONES, P });
    assert.deepEqual(JSON.parse(JSON.stringify(x)), plain(x));
    assert.deepEqual(plain(C.valider(x.bornes)), plain(x.bornes));
  });
});

describe("cadran-donnees : la règle des jours particuliers", () => {
  test("segmentsChauffage garde sa règle par défaut, et en accepte une autre", () => {
    const { automatisations } = maison({ matin: "conditions_failed", particulier: "finished" });
    assert.deepEqual(plain(P.segmentsChauffage(automatisations, SAMEDI, ZONES)), PARTICULIER);
    assert.deepEqual(plain(P.segmentsChauffage(automatisations, SAMEDI, ZONES, (e) => e.id === "matin")), NORMAL);
  });
});

describe("un jour particulier se prévoit dans l'agenda", () => {
  const V = load("cadran-prevoir.js")("cadranPrevoir");
  const titre = "(' ' ~ (state_attr('calendar.maison', 'message') | default('') | lower) ~ ' ')";
  const poste = { conditions: [{ condition: "template", value_template: `{{ ' jour ' in ${titre} }}` }] };
  const sansPoste = { conditions: [{ condition: "template", value_template: `{{ ' jour ' not in ${titre} }}` }] };
  const presence = { conditions: [{ condition: "state", entity_id: "binary_sensor.presence", state: "on" }] };
  const rdv = (summary, start, end) => ({ summary, start, end, all_day: false });
  // lundi 30 : un « Jour » de 7 h 30 à 19 h 30 ; les autres jours, un rendez-vous ordinaire
  const hub = new Map([["calendar.maison", { state: "off", attributes: { events: [
    rdv("Courses", "2026-11-28T10:00:00", "2026-11-28T11:00:00"), rdv("Repas", "2026-11-29T12:00:00", "2026-11-29T14:00:00"),
    rdv("Jour", "2026-11-30T07:30:00", "2026-11-30T19:30:00"), rdv("Dentiste", "2026-12-01T17:00:00", "2026-12-01T18:00:00"),
    rdv("Repas", "2026-12-02T12:00:00", "2026-12-02T14:00:00"), rdv("Cinéma", "2026-12-09T20:00:00", "2026-12-09T22:00:00"),
  ] } }]]);
  const prevoir = (e, r, date) => V.conditions(e.config.conditions, {
    quand: new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, Math.round(r.h * 3600)), etat: (id) => hub.get(id),
  });
  // la veille (vendredi 27) : un jour ordinaire
  const automatisations = (matin = sansPoste, particulier = poste) => [
    auto("matin", "06:15", "confort", { config: matin, entree: { last_run: { started: tot(6.25, 27), outcome: "finished" } } }),
    auto("particulier", "06:00", "eco", { config: particulier, entree: { last_run: { started: tot(6, 27), outcome: "conditions_failed" } } }),
    auto("retour", "18:00", "confort"),
    auto("soir", "21:30", "eco"),
  ];

  test("le lundi « Jour » est en éco jusqu'à 18 h, marqué particulier ; les autres jours ne changent pas", () => {
    const p = C.programme({ automatisations: automatisations(), editable: true, maintenant: SAMEDI, zones: ZONES, prevoir, P });
    assert.deepEqual(plain(p.jours), [
      { chauffage: NORMAL, poste: false }, { chauffage: NORMAL, poste: false }, { chauffage: PARTICULIER, poste: true },
      { chauffage: NORMAL, poste: false }, { chauffage: NORMAL, poste: false },
    ]);
    assert.deepEqual(plain(p.bornes).map((b) => [b.auto, b.h, b.mode, b.dans.join("")]), [
      ["particulier", 6, "f-eco", "2"], ["matin", 6.25, "f-confort", "0134"], ["retour", 18, "f-confort", "01234"], ["soir", 21.5, "f-eco", "01234"],
    ]);
  });
  test("sans prévision, rien ne change : le jour type partout", () => {
    const p = C.programme({ automatisations: automatisations(), maintenant: SAMEDI, zones: ZONES, P });
    for (const j of p.jours) assert.deepEqual(plain(j), { chauffage: NORMAL, poste: false });
  });
  test("ce qui ne se prévoit pas (une présence) garde la règle du dernier passage", () => {
    const p = C.programme({ automatisations: automatisations(presence, presence), maintenant: SAMEDI, zones: ZONES, prevoir, P });
    for (const j of p.jours) assert.deepEqual(plain(j), { chauffage: NORMAL, poste: false });
  });
  test("aujourd'hui, une fois l'heure passée, c'est ce qu'elle a fait qui compte, pas l'agenda", () => {
    // ce samedi matin, « particulier » a agi (quelqu'un l'a lancée, ou l'agenda a changé depuis)
    const liste = automatisations();
    liste[0].last_run = { started: tot(6.25, 28), outcome: "conditions_failed" };
    liste[1].last_run = { started: tot(6, 28), outcome: "finished" };
    const p = C.programme({ automatisations: liste, maintenant: SAMEDI, zones: ZONES, prevoir, P });
    assert.deepEqual(plain(p.jours.map((j) => j.chauffage)), [PARTICULIER, NORMAL, PARTICULIER, NORMAL, NORMAL]);
  });
  test("segmentsChauffage donne la date à sa règle", () => {
    const vues = [];
    P.segmentsChauffage(automatisations(), new Date(2026, 10, 30), ZONES, (e, r, d) => { vues.push([e.id, r.h, d.getDate()]); return true; });
    assert.deepEqual(vues, [["matin", 6.25, 30], ["particulier", 6, 30]]);
  });
});
