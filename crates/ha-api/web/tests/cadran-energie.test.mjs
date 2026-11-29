// cadran-energie.js : la page Énergie de l'apparence « Cadran » (la forme de D.energie, l'historique, les calculs).
//
// Usage : node --test crates/ha-api/web/tests/*.test.mjs

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { load, plain } from "./charger.mjs";

const run = load("cadran-icones.js", "cadran.js", "cadran-energie.js");
const P = run("cadranEnergie.pur");
const E = run("cadranMoteur.essai");
const NBSP = " ";

// Le début d'un jour local, comme le hub l'écrit dans ses statistiques (en UTC).
const debut = (a, m, j) => new Date(a, m - 1, j).toISOString();

describe("la forme de D.energie", () => {
  test("un hub neuf : tout est vide, rien n'est inventé", () => {
    const vide = { linky: null, bilan: null, tempo: null, pac: null, appareils: [], historique: null };
    assert.deepEqual(plain(P.propre(undefined)), vide);
    assert.deepEqual(plain(P.propre("n'importe quoi")), vide);
    // le moteur la range dans D, même quand le hub n'en dit rien
    assert.deepEqual(plain(E.normaliser({}).energie), vide);
  });
  test("ce qui est mal formé tombe, ce qui est sûr reste", () => {
    const e = P.propre({
      linky: { puissance: -3, periode: "" },
      tempo: { auj: "Bleu", demain: "rouge" },
      pac: { total: 4171, parts: [{ cle: "chauffage", kwh: 2512, pct: 60.2 }] },
      appareils: [{ nom: "Lave-linge", kwh: 303.7, machine: 1, marche: 0 }, { nom: "Sans compteur", kwh: null }, { kwh: 3 }],
      historique: { quoi: "autre", parts: ["chauffage", "eau"], jours: [{ date: "2026-11-27", kwh: [15, 4] }, { date: "2026-11-28", kwh: [14, "x"], encours: 1 }, { date: "hier", kwh: [1, 1] }] },
    });
    assert.deepEqual(plain(e.linky), { puissance: null, periode: null });
    assert.deepEqual(plain(e.tempo), { auj: null, demain: "rouge" });
    // une seule part connue : pas de barre partagée, le total reste
    assert.deepEqual(plain(e.pac), { total: 4171, parts: [] });
    assert.deepEqual(plain(e.appareils), [{ nom: "Lave-linge", kwh: 303.7, machine: true, marche: false, mot: "" }]);
    assert.deepEqual(plain(e.historique), { quoi: "pac", parts: ["chauffage", "eau"], jours: [
      { date: "2026-11-27", kwh: [15, 4], encours: false }, { date: "2026-11-28", kwh: [14, null], encours: true }] });
  });
  test("un historique d'une part inconnue ou d'un seul jour n'est pas montré", () => {
    assert.equal(P.propre({ historique: { parts: ["gaz"], jours: [{ date: "2026-11-27", kwh: [1] }, { date: "2026-11-28", kwh: [1] }] } }).historique, null);
    assert.equal(P.propre({ historique: { parts: ["maison"], jours: [{ date: "2026-11-28", kwh: [1] }] } }).historique, null);
  });
  test("un bilan sans aucun chiffre ne compte pas", () => {
    assert.equal(P.propre({ bilan: { jour: null, mois: "x" } }).bilan, null);
    assert.deepEqual(plain(P.propre({ bilan: { jour: 4.2, mois: 120, annee: null, cout: null } }).bilan), { jour: 4.2, mois: 120, annee: null, cout: null });
  });
});

describe("l'historique jour par jour", () => {
  const auj = new Date(2026, 10, 29, 4, 0);
  test("les statistiques de la pompe : un jour par point, rangé à sa date locale", () => {
    const l = plain(P.lignesStatistiques([
      [{ start: debut(2026, 11, 27), change: 15 }, { start: debut(2026, 11, 28), change: 14 }, { start: "pas une date", change: 3 }],
      [{ start: debut(2026, 11, 28), change: 3 }, { start: debut(2026, 11, 29), change: -1 }],
    ]));
    assert.deepEqual(l, [
      { date: "2026-11-27", kwh: [15, null] }, { date: "2026-11-28", kwh: [14, 3] }, { date: "2026-11-29", kwh: [null, 0] }]);
  });
  test("les jours d'avant les mesures et leur premier jour, entamé, ne comptent pas ; un jour manquant reste vide", () => {
    const lignes = [
      { date: "2026-11-15", kwh: [0, 0] }, { date: "2026-11-16", kwh: [0, 0] },
      { date: "2026-11-17", kwh: [19, 11] }, // le jour où les statistiques ont commencé
      { date: "2026-11-18", kwh: [4, 5] }, { date: "2026-11-19", kwh: [3, 3] },
      { date: "2026-11-21", kwh: [9, 4] }, { date: "2026-11-29", kwh: [0, 1] },
    ];
    const h = plain(P.historique("pac", ["chauffage", "eau"], lignes, auj));
    assert.equal(h.quoi, "pac");
    assert.equal(h.jours[0].date, "2026-11-18");
    assert.equal(h.jours.length, 12);
    assert.deepEqual(h.jours.find((j) => j.date === "2026-11-20").kwh, [null, null]);
    assert.deepEqual(h.jours[h.jours.length - 1], { date: "2026-11-29", kwh: [0, 1], encours: true });
    assert.equal(h.jours.filter((j) => j.encours).length, 1);
  });
  test("quatorze jours mesurés : tous gardés, le plus ancien compris", () => {
    const lignes = Array.from({ length: 20 }, (_, i) => ({ date: P.cleJour(new Date(2026, 10, 10 + i)), kwh: [10 + i] }));
    const h = P.historique("compteur", ["maison"], lignes, auj);
    assert.equal(h.jours.length, 14);
    assert.equal(h.jours[0].date, "2026-11-16");
  });
  test("moins de deux jours mesurés : pas d'historique", () => {
    assert.equal(P.historique("pac", ["pac"], [{ date: "2026-11-29", kwh: [2] }], auj), null);
    assert.equal(P.historique("pac", ["pac"], [], auj), null);
    assert.equal(P.historique("pac", ["pac"], null, auj), null);
  });
  test("le bilan du hub : la consommation de tous les compteurs, sans la production", () => {
    const rapport = {
      sources: [{ kind: "consumption" }, { kind: "production" }, { kind: "consumption" }],
      days: [{ date: "2026-11-27", kwh: [8, 5, 2.5] }, { date: "2026-11-28", kwh: [null, 1, null] }],
      today: { consumed_kwh: 3.2, cost: 0.64 }, month: { consumed_kwh: 312, cost: 61.4 }, year: { consumed_kwh: 3480, cost: null },
    };
    assert.deepEqual(plain(P.lignesRapport(rapport)), [{ date: "2026-11-27", kwh: [10.5] }, { date: "2026-11-28", kwh: [null] }]);
    assert.deepEqual(plain(P.bilan(rapport)), { jour: 3.2, mois: 312, annee: 3480, cout: { jour: 0.64, mois: 61.4, annee: null } });
    assert.equal(P.bilan({ sources: [], days: [] }), null);
    assert.equal(P.bilan({ sources: [{ kind: "production" }] }), null);
    assert.deepEqual(plain(P.lignesRapport({ sources: [{ kind: "production" }], days: [{ date: "2026-11-27", kwh: [3] }] })), []);
  });
});

describe("les calculs de la page", () => {
  const jours = [
    { date: "2026-11-26", kwh: [12, 4], encours: false },
    { date: "2026-11-27", kwh: [15, 3], encours: false },
    { date: "2026-11-28", kwh: [null, null], encours: false },
    { date: "2026-11-29", kwh: [0, 1], encours: true },
  ];
  const h = { quoi: "pac", parts: ["chauffage", "eau"], jours };
  test("l'échelle tombe sur un nombre rond, au-dessus du plus gros jour", () => {
    assert.equal(P.echelle(jours), 20);
    assert.equal(P.echelle([{ kwh: [48] }]), 55);
    assert.equal(P.echelle([{ kwh: [null] }]), 1);
  });
  test("la moyenne : les jours finis et mesurés seulement", () => {
    assert.equal(P.moyenne(jours), 17);
    assert.equal(P.moyenne([jours[2], jours[3]]), null);
  });
  test("le jour lu d'abord : hier, ou le dernier jour mesuré", () => {
    assert.equal(P.jourParDefaut(jours), 1);
    assert.equal(P.jourParDefaut([jours[2], jours[3]]), 1);
  });
  test("ce qu'on lit d'un jour", () => {
    assert.deepEqual(plain(P.lecture(h, 1)), { titre: "Vendredi 27 novembre", chiffre: `18${NBSP}kWh`.replace(NBSP, " "), detail: "15 pour le chauffage, 3 pour l'eau chaude." });
    assert.deepEqual(plain(P.lecture(h, 2)), { titre: "Samedi 28 novembre", chiffre: "", detail: "Pas de mesure ce jour-là." });
    assert.equal(P.lecture(h, 3).titre, "Aujourd'hui, depuis minuit");
    assert.equal(P.lecture({ quoi: "compteur", parts: ["maison"], jours: [{ date: "2026-12-01", kwh: [7.25] }] }, 0).detail, "");
    assert.equal(P.nomJour("2026-12-01"), "mardi 1er décembre");
  });
  test("les kWh et les euros s'écrivent à la française", () => {
    assert.equal(P.kwh(4171), `4${NBSP}171`);
    assert.equal(P.kwh(4.62), "4,6");
    assert.equal(P.kwh(303.7), "304");
    assert.match(P.euros(1448), /^1 448,00\s€$/);
  });
  test("Tempo et les machines : les mots du hub", () => {
    assert.equal(P.tempo("Bleu"), "bleu");
    assert.equal(P.tempo("Rouge"), "rouge");
    assert.equal(P.tempo("unavailable"), null);
    assert.equal(P.tempo(undefined), null);
    assert.equal(P.motMachine("Arrêt"), "à l'arrêt");
    assert.equal(P.motMachine("En marche"), "en marche");
    assert.equal(P.motMachine("inconnu"), "");
  });
});
