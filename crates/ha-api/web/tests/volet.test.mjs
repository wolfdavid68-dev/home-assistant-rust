// volet.js : la fenêtre d'un volet (étape 108), ses calculs sans écran.
//
// Usage : node --test crates/ha-api/web/tests/*.test.mjs

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { load, plain } from "./charger.mjs";

const run = load("utils.js", "volet.js");
const voletPositionDe = run("voletPositionDe");
const voletOuvert = run("voletOuvert");
const voletDit = run("voletDit");
const voletDuPoint = run("voletDuPoint");
const voletGlisse = run("voletGlisse");
const voletNomFavori = run("voletNomFavori");
const voletFavorisLus = run("voletFavorisLus");
const voletFavorisEcrits = run("voletFavorisEcrits");
const voletFavoriPossible = run("voletFavoriPossible");
const voletCibleVue = run("voletCibleVue");
const voletHauteur = run("voletHauteur");
const VOLET_ATTENTE_MS = run("VOLET_ATTENTE_MS");

const cover = (state, attributes = {}) => ({ entity_id: "cover.salon", state, attributes });

describe("voletPositionDe et voletOuvert", () => {
  test("la position connue d'abord, arrondie et bornée, sinon l'état", () => {
    assert.equal(voletPositionDe(cover("open", { current_position: 40.4 })), 40);
    assert.equal(voletPositionDe(cover("open", { current_position: 140 })), 100);
    assert.equal(voletPositionDe(cover("closed")), 0);
    assert.equal(voletPositionDe(cover("open")), 100);
    assert.equal(voletPositionDe(cover("unavailable", { current_position: 30 })), null);
    assert.equal(voletPositionDe(cover("unknown")), null);
  });
  test("ouvert, même un peu", () => {
    assert.equal(voletOuvert(cover("open", { current_position: 3 })), true);
    assert.equal(voletOuvert(cover("closed", { current_position: 0 })), false);
    assert.equal(voletOuvert(cover("open")), true);
    assert.equal(voletOuvert(cover("unknown")), false);
  });
  test("ce qu'on en dit", () => {
    assert.equal(voletDit(0), "Fermé");
    assert.equal(voletDit(100), "Ouvert");
    assert.equal(voletDit(35), "Ouvert à 35\u202f%");
    assert.equal(voletDit(null), "Position inconnue");
  });
});

describe("toucher et glisser", () => {
  test("le bas du volet vient sous le doigt ; près des bouts, le bout", () => {
    assert.equal(voletDuPoint(0), 100);
    assert.equal(voletDuPoint(1), 0);
    assert.equal(voletDuPoint(0.5), 50);
    assert.equal(voletDuPoint(0.985), 0);
    assert.equal(voletDuPoint(0.015), 100);
  });
  test("glisser part de la position actuelle ; descendre ferme", () => {
    assert.equal(voletGlisse(60, 0.2), 40);
    assert.equal(voletGlisse(60, -0.2), 80);
    assert.equal(voletGlisse(60, 2), 0);
    assert.equal(voletGlisse(60, 0), 60);
  });
  test("la hauteur du volet dessiné", () => {
    assert.equal(voletHauteur(100), 0);
    assert.equal(voletHauteur(0), run("VOLET_DESSIN.vh"));
    assert.equal(voletHauteur(50), run("VOLET_DESSIN.vh") / 2);
  });
});

describe("les favoris", () => {
  test("jamais choisis : Mi-hauteur ; un volet qui ne se règle pas n'en a pas", () => {
    assert.deepEqual(plain(voletFavorisLus(null, "cover.salon")), [50]);
    assert.deepEqual(plain(voletFavorisLus("{\"cover.autre\":[30]}", "cover.salon")), [50]);
    assert.deepEqual(plain(voletFavorisLus(null, "cover.salon", false)), []);
    assert.deepEqual(plain(voletFavorisLus("pas du json", "cover.salon")), [50]);
  });
  test("lus propres : du plus ouvert au plus fermé, sans doublon ni bout", () => {
    const texte = JSON.stringify({ "cover.salon": [30, 75, 30, 0, 100, 12.5, "50"] });
    assert.deepEqual(plain(voletFavorisLus(texte, "cover.salon")), [75, 30]);
    assert.deepEqual(plain(voletFavorisLus("{\"cover.salon\":[]}", "cover.salon")), []);
  });
  test("écrits sans toucher aux autres volets", () => {
    const avant = JSON.stringify({ "cover.bureau": [20] });
    const apres = JSON.parse(voletFavorisEcrits(avant, "cover.salon", [40, 70]));
    assert.deepEqual(apres, { "cover.bureau": [20], "cover.salon": [70, 40] });
    assert.deepEqual(JSON.parse(voletFavorisEcrits("[1]", "cover.salon", [])), { "cover.salon": [] });
  });
  test("ce qu'on peut garder", () => {
    assert.equal(voletFavoriPossible([50], 30), true);
    assert.equal(voletFavoriPossible([50], 50), false);
    assert.equal(voletFavoriPossible([50], 0), false);
    assert.equal(voletFavoriPossible([50], 100), false);
    assert.equal(voletFavoriPossible([50], null), false);
    assert.equal(voletFavoriPossible([90, 80, 70, 60, 50, 40, 30, 20], 10), false);
  });
  test("leur nom", () => {
    assert.equal(voletNomFavori(50), "Mi-hauteur");
    assert.equal(voletNomFavori(30), "30\u202f%");
  });
});

describe("la position demandée (le fantôme)", () => {
  const t = 1_000_000;
  test("montrée tant que le volet n'y est pas", () => {
    assert.equal(voletCibleVue({ position: 30, depuis: t }, 80, t + 5000), 30);
    assert.equal(voletCibleVue({ position: 30, depuis: t }, 31, t + 5000), null);
    assert.equal(voletCibleVue({ position: 30, depuis: t }, null, t + 5000), 30);
  });
  test("au plus le temps d'attente, et rien sans demande", () => {
    assert.equal(voletCibleVue({ position: 30, depuis: t }, 80, t + VOLET_ATTENTE_MS + 1), null);
    assert.equal(voletCibleVue(undefined, 80, t), null);
  });
});
