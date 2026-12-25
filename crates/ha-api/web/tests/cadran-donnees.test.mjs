// cadran-donnees.js : l'état du hub → les données de l'apparence « Cadran ».
//
// Usage : node --test crates/ha-api/web/tests/*.test.mjs

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { load, plain } from "./charger.mjs";

const run = load("utils.js", "hub-v3.js", "hub-v4.js", "cadran-donnees.js");
const P = run("cadranPur");
const iso = (...parts) => new Date(...parts).toISOString();
const rdv = (summary, start, end, allDay = false) => ({ summary, startDate: start, endDate: end, allDay });

describe("les petits calculs", () => {
  test("heure décimale locale", () => {
    assert.equal(P.heureDecimale(new Date(2026, 10, 28, 19, 3)), 19.05);
    assert.equal(P.heureDecimale(new Date(2026, 10, 28, 0, 0)), 0);
    assert.equal(P.heureDecimale(new Date(2026, 10, 28, 7, 30, 36)), 7.51);
  });
  test("identifiant de pièce : minuscules, sans accent, tirets", () => {
    assert.equal(P.idPiece("Salle à manger"), "salle-a-manger");
    assert.equal(P.idPiece("Chambre d'Élise"), "chambre-d-elise");
    assert.equal(P.idPiece("  Entrée / Hall  "), "entree-hall");
    assert.equal(P.idPiece("§§"), "piece");
  });
  test("ce qui se touche sur le dessin : les pièces, et la vue d'après, en boucle", () => {
    const pages = [{ id: "maison", name: "Maison", zones: [{ entity_id: "light.a", x: 1, y: 1, w: 1, h: 1 }] },
      { id: "plan", name: "Rez", zones: [{ area: "Salle à manger", x: 5, y: 6, w: 7, h: 8 }] }];
    assert.deepEqual(plain(P.vues(pages, "maison")), { suivante: { id: "plan", nom: "Rez" }, zones: [] });
    assert.deepEqual(plain(P.vues(pages, "plan")),
      { suivante: { id: "maison", nom: "Maison" }, zones: [{ piece: "salle-a-manger", nom: "Salle à manger", x: 5, y: 6, w: 7, h: 8 }] });
    assert.deepEqual(plain(P.vues(pages.slice(0, 1), undefined)), { suivante: null, zones: [] });
    assert.deepEqual(plain(P.vues([], "x")), { suivante: null, zones: [] });
  });
  test("un plan à part n'est ni une vue du tour, ni la maison ; il donne ses pièces et son thermostat", () => {
    const pages = [{ id: "rdc", name: "Rez", standalone: true, background: "rdc", zones: [{ area: "Salon", x: 1, y: 2, w: 3, h: 4 }], labels: [{ entity_id: "sensor.porte" }, { entity_id: "climate.rdc" }] },
      { id: "maison", name: "Maison", background: "maison" }, { id: "vide", name: "Vide", standalone: true }];
    assert.deepEqual(plain(P.vues(pages, "rdc")), { suivante: null, zones: [] });
    assert.equal(P.ongletMaison(pages, "rdc").id, "maison");
    assert.equal(P.ongletMaison(pages.slice(0, 1), "rdc").id, "rdc", "sans autre onglet, le plan tient lieu de maison");
    assert.equal(P.ongletMaison([], "x"), null);
    assert.deepEqual(plain(P.plans(pages)), [{ id: "rdc", nom: "Rez", zones: [{ piece: "salon", nom: "Salon", x: 1, y: 2, w: 3, h: 4 }], mesure: "climate.rdc" }]);
    assert.deepEqual(plain(P.plans(pages.slice(0, 1))), []);
  });
  test("genre d'une pièce d'après son nom", () => {
    assert.equal(P.genre("Entrée"), "porte");
    assert.equal(P.genre("HALL"), "porte");
    assert.equal(P.genre("Couloir de l'étage"), "hublot");
    assert.equal(P.genre("Palier"), "hublot");
    assert.equal(P.genre("Dégagement"), "hublot");
    assert.equal(P.genre("Combles"), "lucarne");
    assert.equal(P.genre("Grenier"), "lucarne");
    assert.equal(P.genre("Salon"), "fenetre");
    assert.equal(P.genre("Chambre"), "fenetre");
  });
  test("prénom : le premier mot du compte, sinon rien", () => {
    assert.equal(P.prenom("camille"), "Camille");
    assert.equal(P.prenom("Camille Martin"), "Camille");
    assert.equal(P.prenom("admin2"), "");
    assert.equal(P.prenom(""), "");
    assert.equal(P.prenom(undefined), "");
  });
  test("les mots d'un jour, en français", () => {
    assert.deepEqual(plain(P.libelles(new Date(2026, 10, 28), true)),
      { court: "Aujourd'hui", plein: "samedi 28 novembre", long: "aujourd'hui", date: "sam. 28" });
    assert.deepEqual(plain(P.libelles(new Date(2026, 10, 29))),
      { court: "dim. 29", plein: "dimanche 29 novembre", long: "dimanche", date: "dim. 29" });
    assert.equal(P.libelles(new Date(2026, 11, 1)).plein, "mardi 1er décembre");
    assert.equal(P.libelles(new Date(2026, 11, 1)).date, "mar. 1er");
  });
});

describe("soleil", () => {
  test("en journée : le lever de demain vaut pour aujourd'hui", () => {
    const now = new Date(2026, 10, 28, 12, 0);
    const sun = {
      next_dawn: iso(2026, 10, 29, 7, 20), next_rising: iso(2026, 10, 29, 7, 55),
      next_setting: iso(2026, 10, 28, 16, 43), next_dusk: iso(2026, 10, 28, 17, 18),
    };
    assert.deepEqual(plain(P.soleil(sun, now)), [7.33, 7.92, 16.72, 17.3]);
  });
  test("tard le soir, tout est pour demain", () => {
    const now = new Date(2026, 10, 28, 23, 30);
    const sun = {
      next_dawn: iso(2026, 10, 29, 7, 21), next_rising: iso(2026, 10, 29, 7, 56),
      next_setting: iso(2026, 10, 29, 16, 43), next_dusk: iso(2026, 10, 29, 17, 18),
    };
    assert.deepEqual(plain(P.soleil(sun, now)), [7.35, 7.93, 16.72, 17.3]);
  });
  test("crépuscule après minuit : la journée finit à 24 h", () => {
    const sun = {
      next_dawn: iso(2026, 5, 22, 3, 0), next_rising: iso(2026, 5, 22, 4, 30),
      next_setting: iso(2026, 5, 21, 22, 40), next_dusk: iso(2026, 5, 22, 0, 30),
    };
    const heures = P.soleil(sun, new Date(2026, 5, 21, 21, 0));
    assert.equal(heures[3], 24);
    assert.equal(heures[2], 22.67);
  });
  test("sans aube ni crépuscule : le lever et le coucher ; sans lever : rien", () => {
    const sun = { next_rising: iso(2026, 10, 29, 8, 0), next_setting: iso(2026, 10, 28, 17, 0) };
    assert.deepEqual(plain(P.soleil(sun)), [8, 8, 17, 17]);
    assert.equal(P.soleil({ next_setting: iso(2026, 10, 28, 17, 0) }), null);
    assert.equal(P.soleil(null), null);
  });
});

describe("rendez-vous", () => {
  const jour = new Date(2026, 10, 28);
  test("bornés à la journée, journée entière à part", () => {
    const liste = P.rdvDuJour([
      rdv("Formation", new Date(2026, 10, 28, 8, 30), new Date(2026, 10, 28, 16, 30)),
      rdv("Anniversaire", new Date(2026, 10, 28), new Date(2026, 10, 29), true),
    ], jour);
    assert.deepEqual(plain(liste), [[0, 24, "Anniversaire", true], [8.5, 16.5, "Formation"]]);
  });
  test("un rendez-vous qui déborde sur deux jours", () => {
    const nuit = rdv("Garde", new Date(2026, 10, 28, 20, 0), new Date(2026, 10, 29, 8, 0));
    assert.deepEqual(plain(P.rdvDuJour([nuit], jour)), [[20, 24, "Garde"]]);
    assert.deepEqual(plain(P.rdvDuJour([nuit], new Date(2026, 10, 29))), [[0, 8, "Garde"]]);
    assert.deepEqual(plain(P.rdvDuJour([nuit], new Date(2026, 10, 30))), []);
  });
  test("le même rendez-vous dans deux agendas : une fois ; sans titre : « Rendez-vous »", () => {
    const a = new Date(2026, 10, 28, 10, 0);
    const b = new Date(2026, 10, 28, 11, 0);
    assert.equal(P.rdvDuJour([rdv("Dentiste", a, b), rdv(" dentiste ", a, b)], jour).length, 1);
    assert.equal(P.rdvDuJour([rdv("", a, b)], jour)[0][2], "Rendez-vous");
  });
  test("plus tard : après les jours montrés, 6 au plus, dans l'ordre", () => {
    const liste = [];
    for (let i = 10; i >= 3; i -= 1) liste.push(rdv(`R${i}`, new Date(2026, 11, i, 19, 30), new Date(2026, 11, i, 20, 30)));
    liste.push(rdv("Avant", new Date(2026, 10, 29, 9), new Date(2026, 10, 29, 10)));
    const tard = P.plusTard(liste, new Date(2026, 11, 3), new Date(2026, 11, 12));
    assert.equal(tard.length, 6);
    assert.deepEqual(plain(tard[0]), { date: "jeu. 3", nom: "R3", a: 19.5, b: 20.5 });
    assert.equal(tard.at(-1).nom, "R8");
    const entier = P.plusTard([rdv("Congé", new Date(2026, 11, 4), new Date(2026, 11, 5), true)], new Date(2026, 11, 3), new Date(2026, 11, 12));
    assert.deepEqual(plain(entier[0]), { date: "ven. 4", nom: "Congé", a: 0, b: 24, journee: true });
  });
});

describe("jours", () => {
  const now = new Date(2026, 10, 28, 19, 3);
  const previsions = [
    { datetime: iso(2026, 10, 28, 12), condition: "cloudy", temperature: 1.4, templow: -3.1 },
    { datetime: iso(2026, 10, 29, 12), condition: "rainy", temperature: 4.5, templow: -2 },
    { datetime: iso(2026, 10, 30, 12), condition: "rainy", temperature: 0.5, templow: -4 },
  ];
  test("cinq jours, aujourd'hui d'abord, avec la météo du moment", () => {
    const liste = P.jours({ previsions, maintenant: now, soleil: [7.33, 7.92, 16.72, 17.3], actuel: { condition: "partlycloudy", temps: "eclaircies" } });
    assert.equal(liste.length, 5);
    assert.equal(liste[0].court, "Aujourd'hui");
    assert.equal(liste[0].temps, "eclaircies");
    assert.equal(liste[0].gris, false);
    assert.equal(liste[0].min, -3.1);
    assert.equal(liste[1].ic, "cloud-rain");
    assert.equal(liste[1].gris, true);
    assert.deepEqual(plain(liste[4].soleil), [7.33, 7.92, 16.72, 17.3]);
    assert.equal(liste[4].poste, false);
  });
  test("pluie par 1 °C au plus : neige ; prévision absente : rien d'inventé", () => {
    const liste = P.jours({ previsions, maintenant: now });
    assert.equal(liste[2].temps, "neige");
    assert.equal(liste[2].ic, "cloud-snow");
    assert.equal(liste[3].temps, null);
    assert.equal(liste[3].ic, null);
    assert.equal(liste[3].min, null);
    assert.equal(liste[3].soleil, null);
    assert.equal(liste[3].chauffage, null);
  });
  test("sans aucune prévision ni météo", () => {
    const liste = P.jours({ maintenant: now });
    assert.equal(liste[0].temps, null);
    assert.equal(liste[0].gris, false);
    assert.deepEqual(plain(liste[0].rdv), []);
  });
  test("nuit claire : la lune", () => {
    assert.equal(P.jours({ maintenant: now, actuel: { condition: "clear-night", temps: "soleil" } })[0].ic, "moon");
  });
});

describe("segmentsChauffage", () => {
  const regle = (at, preset, extra = {}) => ({
    enabled: true,
    config: {
      triggers: [{ trigger: "time", at }],
      actions: [{ action: "climate.set_preset_mode", target: { entity_id: "climate.salon" }, data: { preset_mode: preset } }],
      ...extra,
    },
  });
  const samedi = new Date(2026, 10, 28);
  const lundi = new Date(2026, 10, 30);
  test("matin confort, soir éco : le jour type", () => {
    const liste = [regle("06:15", "confort"), regle("21:30:00", "eco")];
    assert.deepEqual(plain(P.segmentsChauffage(liste, samedi)), [[0, 6.25, "f-eco"], [6.25, 21.5, "f-confort"], [21.5, 24, "f-eco"]]);
  });
  test("jours de la semaine pris en compte", () => {
    const semaine = { conditions: [{ condition: "time", weekday: ["lun", "mar", "mer", "jeu", "ven"] }] };
    const liste = [regle("06:30", "confort", semaine), regle("08:00", "confort", { conditions: [{ condition: "time", weekday: ["sat", "sun"] }] }), regle("22:00", "eco")];
    assert.deepEqual(plain(P.segmentsChauffage(liste, lundi)), [[0, 6.5, "f-eco"], [6.5, 22, "f-confort"], [22, 24, "f-eco"]]);
    assert.deepEqual(plain(P.segmentsChauffage(liste, samedi)), [[0, 8, "f-eco"], [8, 22, "f-confort"], [22, 24, "f-eco"]]);
  });
  test("sous une autre condition : compte si elle a agi à son dernier passage", () => {
    const condition = { conditions: [{ condition: "template", value_template: "{{ true }}" }] };
    const habituelle = { ...regle("06:15", "confort", condition), last_run: { outcome: "finished" } };
    const exception = { ...regle("06:00", "eco", condition), last_run: { outcome: "conditions_failed" } };
    const jamais = regle("12:00", "eco", condition);
    const liste = [exception, habituelle, jamais, regle("18:00", "confort"), regle("21:30", "eco")];
    assert.deepEqual(plain(P.segmentsChauffage(liste, samedi)), [[0, 6.25, "f-eco"], [6.25, 21.5, "f-confort"], [21.5, 24, "f-eco"]]);
    // Seule une automatisation sous condition qui n'a pas agi : rien à montrer.
    assert.equal(P.segmentsChauffage([exception], samedi), null);
  });
  test("une réaction (un état, pas une heure) ne fait pas partie du programme", () => {
    const garde = regle("06:30", "confort");
    garde.config.triggers = [{ trigger: "state", entity_id: "climate.salon" }];
    assert.deepEqual(plain(P.segmentsChauffage([garde, regle("06:15", "confort"), regle("21:30", "eco")], samedi)),
      [[0, 6.25, "f-eco"], [6.25, 21.5, "f-confort"], [21.5, 24, "f-eco"]]);
    assert.equal(P.segmentsChauffage([garde], samedi), null);
  });
  test("un autre mode, un déclencheur mêlé ou deux zones différentes : null", () => {
    assert.equal(P.segmentsChauffage([regle("06:30", "programme"), regle("22:00", "eco")], samedi), null);
    const mele = regle("06:30", "confort");
    mele.config.triggers.push({ trigger: "state", entity_id: "binary_sensor.porte" });
    assert.equal(P.segmentsChauffage([mele, regle("22:00", "eco")], samedi), null);
    const etage = regle("07:00", "confort");
    etage.config.actions[0].target.entity_id = "climate.etage";
    assert.equal(P.segmentsChauffage([regle("06:30", "confort"), regle("22:00", "eco"), etage], samedi), null);
  });
  test("désactivées, sans rapport, ou rien du tout : ignorées / null", () => {
    const off = { ...regle("12:00", "eco"), enabled: false };
    const lampe = { enabled: true, config: { triggers: [{ trigger: "state", entity_id: "x" }], actions: [{ action: "light.turn_on" }] } };
    assert.deepEqual(plain(P.segmentsChauffage([regle("06:30", "confort"), regle("22:00", "eco"), off, lampe], samedi)),
      [[0, 6.5, "f-eco"], [6.5, 22, "f-confort"], [22, 24, "f-eco"]]);
    assert.equal(P.segmentsChauffage([lampe], samedi), null);
    assert.equal(P.segmentsChauffage(null, samedi), null);
  });
  test("une zone qui n'est pas suivie ne gêne pas", () => {
    const eau = regle("03:00", "boost");
    eau.config.actions[0].target.entity_id = "climate.eau_chaude";
    const liste = [regle("06:30", "confort"), regle("22:00", "eco"), eau];
    assert.equal(P.segmentsChauffage(liste, samedi, ["climate.salon"]).length, 3);
  });
});

describe("pièces, machines, service", () => {
  test("lampe non variable, volet sans position", () => {
    assert.deepEqual(plain(P.lampe("light.salon", "Plafond", 0, false)), { id: "light.salon", nom: "Plafond", niveau: 0, variable: false });
    assert.deepEqual(plain(P.volet("cover.salon", null, false)), { id: "cover.salon", pos: null, reglable: false, nom: "" });
    assert.equal(P.volet("cover.salon", 40, true, "Baie").nom, "Baie");
    assert.equal(P.volet("cover.salon", 112, true).pos, 100);
  });
  test("note et mot d'une machine", () => {
    assert.equal(P.noteMachine("lave-linge", "En marche", "11:20"), "lave-linge en marche · fin vers 11:20");
    assert.equal(P.noteMachine("lave-linge", "Arrêt"), "lave-linge arrêté");
    const depuis = iso(2026, 10, 28, 19, 1);
    const t = Date.parse(depuis);
    const mot = P.motMachine({ appareil: "lave-linge", etat: "Terminé", depuis, piece: "sdb" }, t + 10 * 60_000);
    assert.equal(mot.titre, "Le lave-linge a fini.");
    assert.equal(mot.sous, "Le linge attend depuis 19 h 01.");
    assert.equal(mot.piece, "sdb");
    assert.equal(P.motMachine({ appareil: "lave-linge", etat: "Terminé", depuis }, t + 31 * 60_000), null);
    assert.equal(P.motMachine({ appareil: "lave-linge", etat: "Terminé", depuis }, t + 60_000, new Set([mot.cle])), null);
    assert.equal(P.motMachine({ appareil: "lave-linge", etat: "En marche", depuis }, t), null);
  });
  test("la ligne de service : alertes d'abord, 5 au plus", () => {
    assert.deepEqual(plain(P.pileFaible([{ nom: "A", v: 80 }, { nom: "B", v: 12 }, { nom: "C", v: 18 }])), { nom: "B", v: 12 });
    assert.equal(P.pileFaible([{ nom: "A", v: 21 }]), null);
    const liste = P.service({
      portes: [{ texte: "Porte d'entrée fermée", alerte: false }],
      pile: { nom: "Détecteur", v: 12 },
      fumees: [{ nom: "Fumée salon", alerte: false }],
      internet: { coupe: false, debits: "35,8 / 0,1 Mbit/s" },
      dehors: { t: -0.4, ressenti: -3.6 },
    });
    assert.equal(liste.length, 5);
    assert.equal(liste[0].genre, "pile");
    assert.equal(liste[0].ton, "alerte");
    assert.equal(liste.at(-1).texte, "Dehors −0,4°, ressenti −3,6°");
    assert.equal(P.service({ internet: { coupe: true, debits: "" } })[0].texte, "Internet coupé");
    assert.deepEqual(plain(P.service()), []);
  });
});

describe("cadranDonnees, dans le bac à sable", () => {
  test("rien de connu : un D complet, sans erreur", () => {
    const D = plain(run("cadranDonnees()"));
    assert.equal(typeof D.maintenant, "number");
    assert.equal(D.jours.length, 5);
    assert.deepEqual(D.pieces, []);
    assert.equal(D.musique, null);
    assert.equal(D.sonnette, null);
    assert.equal(D.mot, null);
    assert.deepEqual(D.peut, { voix: false });
  });
  test("les pièces : lampes, volets, pièces vides retirées", () => {
    run(`
      entities.set("light.salon_plafond", { entity_id: "light.salon_plafond", state: "on",
        attributes: { friendly_name: "Salon plafond", brightness: 204, supported_color_modes: ["brightness"] } });
      entities.set("light.salon_lampe", { entity_id: "light.salon_lampe", state: "on", attributes: { friendly_name: "Lampe", supported_color_modes: ["onoff"] } });
      entities.set("cover.salon", { entity_id: "cover.salon", state: "open", attributes: { friendly_name: "Volet" } });
      entities.set("light.entree", { entity_id: "light.entree", state: "off", attributes: { friendly_name: "Entrée" } });
      areas = [
        { name: "Salon", entities: [{ entity_id: "light.salon_plafond", name: null }, { entity_id: "light.salon_lampe", name: null }, { entity_id: "cover.salon", name: null }] },
        { name: "Entrée", entities: [{ entity_id: "light.entree", name: null }] },
        { name: "Cave", entities: [] },
      ];
      function shownAreas() { return areas; }
    `);
    const D = plain(run("cadranDonnees()"));
    assert.deepEqual(D.pieces.map((p) => [p.id, p.genre]), [["salon", "fenetre"], ["entree", "porte"]]);
    const salon = D.pieces[0];
    assert.deepEqual(salon.lampes, [
      { id: "light.salon_plafond", nom: "Plafond", niveau: 80, variable: true },
      { id: "light.salon_lampe", nom: "Lampe", niveau: 100, variable: false },
    ]);
    assert.deepEqual(salon.volets, [{ id: "cover.salon", pos: null, reglable: false, nom: "Volet" }]);
  });
  test("le bloc d'une extension entre dans D ; s'il se trompe, il vaut null", () => {
    const hub = run("cadranHub");
    hub.bloc("essai", () => ({ n: 3 }));
    hub.bloc("fautif", () => { throw new Error("essai"); });
    const d = plain(run("cadranDonnees()"));
    assert.deepEqual(d.essai, { n: 3 });
    assert.equal(d.fautif, null);
    assert.equal(typeof hub.etat, "function");
    assert.equal(typeof hub.envoyer, "function");
  });
  test("au chargement, rien ne touche au document ni au stockage", () => {
    assert.equal(run("typeof cadranOrdres.lampes"), "function");
    assert.equal(run("typeof cadranImage(\"soleil\", \"jour\")"), "object");
    assert.equal(run("cadranSonne({ entity_id: \"binary_sensor.porte_sonnette\" }, 1)"), false);
  });
});

describe("le ton des fenêtres (Réglages, journal, tableau complet)", () => {
  test("hors de Cadran, rien ; avec Cadran, le dernier ton choisi par l'anneau", () => {
    run("document.documentElement = { dataset: {} }");
    try {
      assert.equal(run("cadranTonNote('sombre')"), true);
      assert.equal(run("cadranTon()"), null); // une autre apparence : le thème de l'appareil
      run("document.documentElement.dataset.accueil = 'cadran'");
      assert.equal(run("cadranTon()"), "dark");
      assert.equal(run("cadranTonNote('sombre')"), false); // rien de neuf : pas de nouveau calcul du thème
      assert.equal(run("cadranTonNote(undefined)"), false); // moteur démonté (tableau complet) : le ton reste
      assert.equal(run("cadranTon()"), "dark");
      assert.equal(run("cadranTonNote('clair')"), true);
      assert.equal(run("cadranTon()"), "light");
    } finally {
      run("delete document.documentElement");
    }
  });
});

describe("les modes d'une zone de chauffage", () => {
  const somfy = ["confort", "eco", "programme"];
  const pilotee = (forcing = {}) => ({ enabled: true, observe_only: false, forcing: { boost: null, manual: false, pauses: [], ...forcing } });
  test("le programme interne de l'appareil n'est jamais proposé", () => {
    assert.deepEqual(plain(P.modesChauffage(somfy, "programme", null)), { mode: null, modes: ["confort", "eco"], pilote: false });
    const observation = { ...pilotee(), observe_only: true };
    assert.deepEqual(plain(P.modesChauffage(somfy, "eco", observation)), { mode: "eco", modes: ["confort", "eco"], pilote: false });
  });
  test("« programme » = suivre le planning, pour une zone pilotée", () => {
    assert.deepEqual(plain(P.modesChauffage(somfy, "confort", pilotee())), { mode: "programme", modes: ["confort", "eco", "programme"], pilote: true });
  });
  test("une zone forcée montre le préréglage de l'appareil", () => {
    assert.equal(P.modesChauffage(somfy, "eco", pilotee({ manual: true })).mode, "eco");
    assert.equal(P.modesChauffage(somfy, "confort", pilotee({ boost: { until: "x" } })).mode, "confort");
    assert.equal(P.modesChauffage(somfy, "eco", pilotee({ pauses: [{ pause_id: "p" }] })).mode, "eco");
  });
});
