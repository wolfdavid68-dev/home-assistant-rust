// cadran.js : le moteur de l'apparence « Cadran » (gabarits, heures, arcs, récit, ordres).
//
// Usage : node --test crates/ha-api/web/tests/*.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { load, plain } from "./charger.mjs";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = load("cadran-icones.js", "cadran.js");
const moteur = run("cadranMoteur");
const E = moteur.essai;

// Un document minuscule : juste ce que le constructeur de gabarits appelle.
function faux() {
  const noeud = (props) => ({
    childNodes: [], attrs: {},
    get firstChild() { return this.childNodes[0]; },
    appendChild(n) { if (n.fragment) { this.childNodes.push(...n.childNodes); n.childNodes = []; } else this.childNodes.push(n); return n; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    ...props,
  });
  return {
    createElement: (tag) => noeud({ tag, ns: "html", nodeType: 1, style: { cssText: "" } }),
    createElementNS: (ns, tag) => noeud({ tag, ns: "svg", nodeType: 1, style: { cssText: "" } }),
    createTextNode: (t) => ({ texte: t, nodeType: 3 }),
    createDocumentFragment: () => noeud({ fragment: true, nodeType: 11 }),
  };
}
const avecDocument = (fn) => { run("(d) => { document = d; }")(faux()); return fn(); };
const texte = (n) => (n.texte != null ? n.texte : n.childNodes.map(texte).join(""));

// Les données d'une maison d'exemple, dans la forme du contrat.
const maison = (plus = {}) => ({
  maintenant: 19.05, date: "samedi 28 novembre", prenom: "Camille",
  dehors: { t: -0.4, ressenti: -3.6, gel: true },
  jours: [
    { court: "Aujourd'hui", plein: "samedi 28 novembre", long: "aujourd'hui", date: "sam. 28", ic: "cloud", min: -3.1, max: 1.4, temps: "nuageux", gris: false,
      soleil: [7.33, 7.92, 16.72, 17.3], chauffage: [[0, 6.25, "f-eco"], [6.25, 21.5, "f-confort"], [21.5, 24, "f-eco"]], poste: false, rdv: [[20, 21, "Réunion"]] },
    { court: "dim. 29", plein: "dimanche 29 novembre", long: "dimanche", date: "dim. 29", ic: "cloud-rain", min: -2, max: 4.5, temps: "pluie", gris: true,
      soleil: [7.35, 7.93, 16.72, 17.3], chauffage: [[0, 6.25, "f-eco"], [6.25, 21.5, "f-confort"], [21.5, 24, "f-eco"]], poste: false, rdv: [[8.5, 16.5, "Formation"], [0, 24, "Anniversaire", true]] },
  ],
  plusTard: [],
  pieces: [
    { id: "salon", nom: "Salon", genre: "fenetre", lampes: [{ id: "light.salon", nom: "Lampadaire", niveau: 80, variable: true }, { id: "light.salon_2", nom: "Applique", niveau: 0, variable: true }],
      volets: [{ id: "cover.salon", pos: 100, reglable: true }], temp: 21.9, note: "" },
    { id: "cuisine", nom: "Cuisine", genre: "fenetre", lampes: [{ id: "light.cuisine", nom: "Plafonnier", niveau: 0, variable: false }],
      volets: [{ id: "cover.cuisine", pos: 0, reglable: false }, { id: "cover.cuisine_2", pos: 0, reglable: false }], temp: null, note: "" },
    { id: "sdb", nom: "Salle de bain", genre: "machine", lampes: [], volets: [], temp: null, note: "lave-linge arrêté" },
  ],
  zones: [{ id: "climate.rdc", nom: "Rez-de-chaussée", fait: 20, consigne: 18.5, mode: "confort", modes: ["confort", "eco"], pas: 0.5, min: 7, max: 30 }],
  eau: null, pac: { etat: "chauffage" },
  musique: { id: "media_player.salon", nom: "Salon", joue: false, titre: "", artiste: "", fait: null, total: null, volume: 35 },
  service: [], avis: null, notices: 0, mot: null, sonnette: null, peut: { voix: false },
  ...plus,
});

describe("le fichier", () => {
  const src = readFileSync(join(web, "cadran.js"), "utf8");
  const icones = readFileSync(join(web, "cadran-icones.js"), "utf8");
  test("un seul nom global par fichier", () => {
    assert.deepEqual(src.match(/^(const|let|var|function|class) \w+/gm), ["const cadranMoteur"]);
    assert.deepEqual(icones.match(/^(const|let|var|function|class) \w+/gm), ["const CADRAN_ICONES"]);
  });
  test("aucun des mots refusés par le dépôt", () => {
    const refuses = [".inner" + "HTML", ".outer" + "HTML", ".insertAdjacent" + "HTML(", "document." + "write(", "ev" + "al(", "new " + "Function(", "DOM" + "Parser", "set" + "HTML"];
    for (const f of [src, icones, readFileSync(fileURLToPath(import.meta.url), "utf8")]) for (const mot of refuses) assert.ok(!f.includes(mot), mot);
  });
  test("le chargement ne touche à rien et expose l'API", () => {
    assert.deepEqual(Object.keys(moteur).sort(), ["aller", "demonter", "essai", "etendre", "monte", "monter", "rafraichir"]);
    assert.equal(moteur.monte(), false);
    moteur.rafraichir(); // sans écran : ne fait rien
  });
  test("les icônes sont des tracés", () => {
    const ic = run("CADRAN_ICONES");
    for (const n of ["home", "flame", "bell", "sun", "moon", "cloud", "cloud-rain", "cloud-fog", "cloud-snow", "cloud-storm", "wind", "check", "volet-bas"]) {
      assert.ok(Array.isArray(ic[n]) && ic[n].length, n);
      for (const d of ic[n]) assert.match(d, /^M[\d\s.,a-zA-Z-]+$/);
    }
  });
});

describe("analyser (les parties fixes d'un gabarit)", () => {
  const plan = (strings) => plain(E.analyser(strings));
  test("éléments, attributs, trous dans l'ordre", () => {
    const p = plan(['<div class="a ', '" data-k="', '">', "<b>x</b></div>"]);
    assert.equal(p.kids.length, 1);
    const div = p.kids[0];
    assert.equal(div.tag, "div");
    assert.deepEqual(div.attrs, [{ nom: "class", parts: ["a ", 0] }, { nom: "data-k", parts: [1] }]);
    assert.deepEqual(div.kids[0], 2);
    assert.equal(div.kids[1].tag, "b");
  });
  test("le SVG garde la casse et son espace de noms descend", () => {
    const p = plan(['<svg viewBox="0 0 1 1"><linearGradient id="g"><stop offset="0"/></linearGradient><path pathLength="24" d="M0 0"/></svg>']);
    const svg = p.kids[0];
    assert.equal(svg.svg, true);
    assert.equal(svg.attrs[0].nom, "viewBox");
    assert.equal(svg.kids[0].tag, "linearGradient");
    assert.equal(svg.kids[0].svg, true);
    assert.equal(svg.kids[0].kids[0].tag, "stop");
    assert.equal(svg.kids[1].attrs[0].nom, "pathLength");
  });
  test("un morceau de dessin (sg) est en SVG dès la racine", () => {
    assert.equal(plain(E.analyser(["<rect/>"], true)).kids[0].svg, true);
    assert.equal(plan(["<rect/>"]).kids[0].svg, false);
  });
  test("attributs sans valeur, valeur entière, objet d'attributs", () => {
    const p = plan(["<button data-fermer ", ' aria-label="', '" disabled>', "</button>"]);
    const b = p.kids[0];
    assert.deepEqual(b.sprd, [0]);
    assert.deepEqual(b.attrs, [{ nom: "data-fermer", parts: [] }, { nom: "aria-label", parts: [1] }, { nom: "disabled", parts: [] }]);
    assert.deepEqual(b.kids, [2]);
  });
  test("éléments vides et blancs d'indentation", () => {
    const p = plan(['\n  <p>un\n    <img alt="">deux</p>\n  ']);
    assert.equal(p.kids.length, 1);
    assert.deepEqual(p.kids[0].kids[0], "un ");
    assert.equal(p.kids[0].kids[1].tag, "img");
    assert.deepEqual(p.kids[0].kids[2], "deux");
  });
  test("un gabarit mal formé est refusé", () => {
    assert.throws(() => E.analyser(["<div><b></div>"]));
    assert.throws(() => E.analyser(["<div>"]));
    assert.throws(() => E.analyser(["<p class=x></p>"]));
  });
});

describe("h (les valeurs ne deviennent jamais du balisage)", () => {
  test("texte, attributs, style par le CSSOM, présence d'un attribut", () => avecDocument(() => {
    const piege = '<img src=x onerror="alert(1)">';
    const n = E.h(['<button class="b ', '" aria-pressed="', '" style="', '" ', ">", "</button>"], "x", false, "--v:3", { disabled: true, hidden: false, title: "t" }, piege);
    assert.equal(n.tag, "button");
    assert.equal(n.attrs.class, "b x");
    assert.equal(n.attrs["aria-pressed"], "false");
    assert.equal(n.attrs.style, undefined);
    assert.equal(n.style.cssText, "--v:3");
    assert.equal(n.attrs.disabled, "");
    assert.equal("hidden" in n.attrs, false);
    assert.equal(n.attrs.title, "t");
    assert.equal(n.childNodes.length, 1);
    assert.equal(n.childNodes[0].texte, piege); // un nœud de texte, rien d'autre
  }));
  test("null, false et vide ne posent rien ; listes et nœuds s'insèrent", () => avecDocument(() => {
    const enfant = E.h(["<i>", "</i>"], "a");
    const n = E.h(['<p title="', '">', "", "", "", "</p>"], null, null, false, ["", [enfant, 3]], "");
    assert.equal("title" in n.attrs, false);
    assert.equal(n.childNodes.length, 2);
    assert.equal(n.childNodes[0], enfant);
    assert.equal(n.childNodes[1].texte, "3");
  }));
  test("plusieurs racines : un fragment ; SVG dans le bon espace de noms", () => avecDocument(() => {
    const f = E.h(["<b></b><i></i>"]);
    assert.equal(f.fragment, true);
    assert.equal(f.childNodes.length, 2);
    const s = E.h(['<svg viewBox="0 0 24 24"><path d="', '"/></svg>'], "M0 0");
    assert.equal(s.ns, "svg");
    assert.equal(s.childNodes[0].ns, "svg");
    assert.equal(s.childNodes[0].attrs.d, "M0 0");
    assert.equal(E.sg(['<circle r="', '"/>'], 4).ns, "svg");
    assert.equal(E.h(["<circle/>"]).ns, "html");
  }));
  test("le plan est gardé par l'identité du gabarit", () => avecDocument(() => {
    const strings = Object.freeze(["<b>", "</b>"]);
    assert.equal(texte(E.h(strings, "un")), "un");
    assert.equal(texte(E.h(strings, "deux")), "deux");
  }));
});

describe("nombres et heures", () => {
  test("virgule et vrai signe moins", () => {
    assert.equal(E.nb(-0.4), "−0,4");
    assert.equal(E.nb(18.5), "18,5");
    assert.equal(E.nb(18), "18");
    assert.equal(E.nb(4.56, 0), "5");
    assert.equal(E.deg(-3.6), "−3,6°");
  });
  test("heures écrites", () => {
    assert.equal(E.heure(0), "minuit");
    assert.equal(E.heure(21.5), "21 h 30");
    assert.equal(E.heure(6.25), "6 h 15");
    assert.equal(E.heure(18), "18 h");
    assert.equal(E.horloge(19.05), "19:03");
    assert.equal(E.horloge(8.5), "8:30");
    assert.equal(E.duree(15.25), "15 h 15");
    assert.equal(E.duree(0), "0 h");
  });
  test("pluriels et listes", () => {
    assert.equal(E.pluriel(1, "lampe"), "1 lampe");
    assert.equal(E.pluriel(3, "lampe"), "3 lampes");
    assert.equal(E.liste(["a"]), "a");
    assert.equal(E.liste(["a", "b", "c"]), "a, b et c");
  });
});

describe("le cadran", () => {
  const jour = { soleil: [7.33, 7.92, 16.72, 17.3] };
  test("minuit devant, midi derrière, 6 h à gauche", () => {
    const [x0, y0] = E.pos(0, 100), [x12, y12] = E.pos(12, 100), [x6] = E.pos(6, 100);
    assert.ok(Math.abs(x0) < 1e-9 && y0 > 0);
    assert.ok(Math.abs(x12) < 1e-9 && y12 < 0);
    assert.ok(x6 < -99);
  });
  test("moment du dessin", () => {
    assert.equal(E.moment(jour, 3), "nuit");
    assert.equal(E.moment(jour, 8), "crepuscule");
    assert.equal(E.moment(jour, 12), "jour");
    assert.equal(E.moment(jour, 16.5), "crepuscule");
    assert.equal(E.moment(jour, 19), "nuit");
    assert.equal(E.moment({ soleil: null }, 12), "jour");
  });
  test("clarté : sombre la nuit, claire à midi, jamais grise ; sans soleil, clair", () => {
    assert.equal(E.clarte(jour, 2), 0);
    assert.equal(E.clarte(jour, 13), 1);
    assert.ok(E.clarte(jour, 8.4) < 0.5 && E.clarte(jour, 8.6) >= 0.5);
    assert.equal(E.clarte({ soleil: null }, 2), 1);
  });
  test("mélange oklab", () => {
    assert.equal(E.melange([0.5, 0, 0], [0.7, 0, 0], 0.5), "oklab(0.6000 0.0000 0.0000)");
  });
  test("arcs : ce qui est passé s'efface, coupé à l'heure", () => {
    const m = plain(E.morceaux([[0, 6, "f-eco"], [6, 21.5, "f-confort"], [21.5, 24, "f-eco"]], 19));
    assert.equal(m.length, 4);
    assert.deepEqual(m.map((x) => [x.a, x.b, x.passe]), [[0, 6, true], [6, 19, true], [19, 21.5, false], [21.5, 24, false]]);
    assert.deepEqual(plain(E.morceaux([[0, 24, "x"]], 0)).map((x) => x.passe), [false]);
  });
  test("le ciel d'un jour", () => {
    assert.equal(E.ambiance({ temps: "averses" }), "pluie");
    assert.equal(E.ambiance({ temps: "brouillard" }), "brouillard");
    assert.equal(E.ambiance({ temps: "nuageux", min: -2 }), "givre");
    assert.equal(E.ambiance({ temps: "soleil", min: 4 }), "");
  });
});

describe("données", () => {
  test("normaliser comble ce qui manque, sans inventer", () => {
    const d = plain(E.normaliser({ maintenant: 8, pieces: [{ id: "a", nom: "A" }] }));
    assert.equal(d.jours.length, 1);
    assert.equal(d.jours[0].chauffage, null);
    assert.deepEqual(d.pieces[0].lampes, []);
    assert.deepEqual(d.pieces[0].volets, []);
    assert.equal(d.pieces[0].genre, "fenetre");
    assert.equal(d.musique, null);
    assert.deepEqual(d.service, []);
    assert.equal(plain(E.normaliser(null)).maintenant, 12);
  });
  test("la signature ignore l'heure", () => {
    assert.equal(E.signature(E.normaliser(maison({ maintenant: 1 }))), E.signature(E.normaliser(maison({ maintenant: 2 }))));
    assert.notEqual(E.signature(E.normaliser(maison())), E.signature(E.normaliser(maison({ notices: 3 }))));
  });
  test("état d'une pièce, volets", () => {
    E.poser(maison());
    assert.equal(E.etatPiece("salon"), "1 sur 2 allumées");
    assert.equal(E.etatPiece("salon", true), "1 sur 2 à 80 %, volet ouvert");
    assert.equal(E.etatPiece("cuisine", true), "Éteint, volets fermés");
    assert.equal(E.etatPiece("sdb"), "Lave-linge arrêté");
    assert.equal(E.voletDe("salon"), 100);
    assert.equal(E.voletDe("sdb"), null);
    assert.equal(E.totalAllumees(), 1);
    assert.equal(E.voletsOuverts(), 1);
  });
  test("les volets qu'il reste à ouvrir : tout ce qui n'est pas grand ouvert, sauf une hauteur inconnue", () => {
    const avec = (...pos) => maison({ pieces: [{ id: "a", nom: "A", lampes: [], volets: pos.map((p, i) => ({ id: `cover.v${i}`, pos: p, reglable: true })) }] });
    E.poser(avec(100, 0, 0, 40, null));
    assert.equal(E.voletsAOuvrir(), 3);
    assert.equal(E.voletsFermes(), 2);
    assert.equal(E.voletsOuverts(), 2);
    E.poser(avec(100, 100));
    assert.equal(E.voletsAOuvrir(), 0);
    assert.equal(E.voletsFermes(), 0);
    E.poser(avec(0, 0));
    assert.equal(E.voletsAOuvrir(), 2);
    assert.equal(E.voletsOuverts(), 0);
  });
  test("tous les volets : ce qu'on en dit, et ce qu'il reste à faire dans chaque sens", () => {
    const avec = (...pos) => maison({ pieces: [{ id: "a", nom: "A", lampes: [], volets: pos.map((p, i) => ({ id: `cover.v${i}`, pos: p, reglable: true })) }] });
    const lu = (...pos) => { E.poser(avec(...pos)); return plain(E.tousVolets()); };
    assert.deepEqual(lu(100, 100), { dit: "tous ouverts", ouvrir: false, fermer: true });
    assert.deepEqual(lu(0, 0), { dit: "tous fermés", ouvrir: true, fermer: false });
    assert.deepEqual(lu(100), { dit: "ouvert", ouvrir: false, fermer: true });
    assert.deepEqual(lu(0), { dit: "fermé", ouvrir: true, fermer: false });
    assert.deepEqual(lu(100, 0, 0), { dit: "1 sur 3 ouvert", ouvrir: true, fermer: true });
    assert.deepEqual(lu(100, 40, 60), { dit: "2 à demi", ouvrir: true, fermer: true });
    // Une hauteur inconnue : on ne sait pas ce qui est déjà fait, les deux touches restent.
    assert.deepEqual(lu(100, null), { dit: "1 sur 2 ouvert", ouvrir: true, fermer: true });
    assert.deepEqual(lu(null, null), { dit: "", ouvrir: true, fermer: true });
    assert.deepEqual(lu(), { dit: "", ouvrir: false, fermer: false });
  });
  test("prochains rendez-vous : ceux d'aujourd'hui encore à venir, puis les jours suivants (sans les journées entières)", () => {
    E.poser(maison());
    assert.deepEqual(plain(E.prochains()), [{ i: 0, a: 20, b: 21, nom: "Réunion" }, { i: 1, a: 8.5, b: 16.5, nom: "Formation" }]);
  });
  test("la semaine : un seul fil, le confort d'un jour, la nuit en éco", () => {
    const j = maison().jours;
    assert.deepEqual(plain(E.fil(j)), [[0, 6.25, "f-eco"], [6.25, 21.5, "f-confort"], [21.5, 30.25, "f-eco"], [30.25, 45.5, "f-confort"], [45.5, 48, "f-eco"]]);
    assert.equal(E.confortDe(j[0]), 15.25);
    assert.equal(E.spiMot(j[0]), "éco de 21 h 30 à 6 h 15");
    assert.equal(E.spiMot({ chauffage: null }), "");
  });
});

describe("le récit", () => {
  test("en direct : le salut, le prénom, le gel, les lampes, les volets, la suite du chauffage", () => {
    E.poser(maison());
    const r = E.recit();
    assert.equal(r.sur, "samedi 28 novembre");
    assert.equal(r.titre, "Bonsoir Camille. Il gèle dehors, 1 lampe est allumée et 1 volet est encore ouvert.");
    assert.equal(r.sous, "Ensuite, chauffage en éco à 21 h 30.");
  });
  test("sans prénom, sans lampe ni volet, sans chauffage", () => {
    E.poser(maison({ prenom: "", dehors: null, pieces: [], jours: [{ ...maison().jours[0], chauffage: null, rdv: [] }] }));
    assert.equal(E.recit().titre, "Bonsoir. Tout est calme.");
    assert.equal(E.recit().sous, "");
  });
  test("le matin, un rendez-vous en cours", () => {
    E.poser(maison({ maintenant: 9, jours: [{ ...maison().jours[0], rdv: [[8.5, 10, "Visite"], [0, 24, "Fête", true]] }] }));
    const r = E.recit();
    assert.match(r.titre, /^Bonjour Camille\./);
    assert.equal(r.sous, "En ce moment : Visite jusqu'à 10 h. Aujourd'hui : Fête. Ensuite, chauffage en éco à 21 h 30.");
  });
  test("en aperçu : ce que fera la maison ce jour-là", () => {
    E.poser(maison(), { jour: 1, apercu: 10 });
    const r = E.recit();
    assert.equal(r.sur, "Aperçu, dimanche 29 novembre");
    assert.equal(r.titre, "Formation jusqu'à 16 h 30. Chauffage en confort.");
    assert.equal(r.sous, "Il fera entre −2° et 5° ce jour-là.");
  });
  test("un mot de la maison passe avant la phrase", () => {
    E.poser(maison({ mot: { cle: "k1", titre: "Le lave-linge a fini.", sous: "Le linge attend.", piece: "sdb" } }));
    const r = E.recit();
    assert.equal(r.neuf, true);
    assert.equal(r.titre, "Le lave-linge a fini.");
    assert.equal(r.vu, true);
  });
  test("on sonne", () => {
    E.poser(maison({ sonnette: { depuis: Date.now(), duree: 30, camera: null } }), { inc: "sonnette" });
    const r = E.recit();
    assert.equal(r.titre, "On sonne à la porte.");
    assert.match(r.sous, /revient dans (29|30) secondes\.$/);
  });
});

describe("les réponses du bas de l'accueil", () => {
  const dites = (d) => { E.poser(d); return plain(E.reponses()); };
  test("les lampes, les volets, le prochain rendez-vous", () => {
    assert.deepEqual(dites(maison()), [["pieces", "1", "lampe allumée"], ["volets", "1 sur 3", "volets ouverts"], ["agenda", "20:00", "Réunion"]]);
  });
  test("tout éteint, tout fermé ; un rendez-vous d'un autre jour dit sa date et son heure", () => {
    const d = maison({ maintenant: 22 });
    d.pieces[0].lampes[0].niveau = 0; d.pieces[0].volets[0].pos = 0;
    assert.deepEqual(dites(d), [["pieces", "Éteintes", "lampes"], ["volets", "Fermés", "volets"], ["agenda", "dim. 29", "Formation, 8:30"]]);
    d.pieces.forEach((p) => p.volets.forEach((v) => { v.pos = 100; }));
    assert.deepEqual(dites(d)[1], ["volets", "Ouverts", "volets"]);
    d.pieces[0].volets[0].pos = 50;
    assert.deepEqual(dites(d)[1], ["volets", "1 à demi", "volets"]);
  });
  test("une maison sans lampe, ni volet, ni rendez-vous ne dit rien", () => {
    assert.deepEqual(dites({ pieces: [], jours: [] }), []);
  });
});
describe("les ordres changent la copie locale tout de suite", () => {
  const d = () => E.normaliser(maison());
  test("lampes, volets, consigne, mode, musique", () => {
    const x = d();
    E.changement("lampes", [["light.salon", "light.cuisine"], 0])(x);
    assert.deepEqual(x.pieces.flatMap((p) => p.lampes.map((l) => l.niveau)), [0, 0, 0]);
    E.changement("volets", [["cover.cuisine"], "ouvrir"])(x);
    assert.deepEqual(x.pieces[1].volets.map((v) => v.pos), [100, 0]);
    E.changement("volets", [["cover.salon"], 40])(x);
    assert.equal(x.pieces[0].volets[0].pos, 40);
    assert.equal(E.changement("volets", [["cover.salon"], "stop"]), null);
    E.changement("consigne", ["climate.rdc", 19])(x);
    E.changement("mode", ["climate.rdc", "eco"])(x);
    assert.deepEqual([x.zones[0].consigne, x.zones[0].mode], [19, "eco"]);
    E.changement("musique", ["media_player.salon", "lecture"])(x);
    E.changement("musique", ["media_player.salon", "volume", 60])(x);
    assert.deepEqual([x.musique.joue, x.musique.volume], [true, 60]);
    assert.equal(E.changement("musique", ["media_player.salon", "suivant"]), null);
    assert.equal(E.changement("ouvrir", ["agenda"]), null);
  });
});

describe("les extensions (cadranMoteur.etendre)", () => {
  // Un bac à sable à part : une extension reste inscrite pour toute la vie de la page.
  const run2 = load("cadran-icones.js", "cadran.js");
  const m = run2("cadranMoteur");
  test("la fabrique reçoit les outils, ses crochets complètent D et les ordres", () => {
    let outils = null;
    m.etendre("essai", (o) => {
      outils = o;
      return {
        normaliser(out, brut) { out.essai = brut.essai && typeof brut.essai.n === "number" ? { n: brut.essai.n } : null; },
        changement(nom, args) { return nom === "essai" ? (d) => { d.essai = { n: args[0] }; } : null; },
      };
    });
    assert.equal(typeof outils.h, "function");
    assert.equal(typeof outils.gabarit, "function");
    assert.equal(outils.d(), null);
    assert.equal(plain(m.essai.normaliser({})).essai, null);
    assert.deepEqual(plain(m.essai.normaliser({ essai: { n: 3, autre: 1 } })).essai, { n: 3 });
    const d = m.essai.normaliser({ essai: { n: 3 } });
    m.essai.changement("essai", [7])(d);
    assert.equal(d.essai.n, 7);
    assert.equal(m.essai.changement("inconnu", []), null);
    // ce que D contient en plus compte dans la signature : un changement redessine
    assert.notEqual(m.essai.signature(m.essai.normaliser({ essai: { n: 3 } })), m.essai.signature(d));
  });
  test("un nom déjà pris, ou une fabrique qui n'en est pas une : ignorés", () => {
    let appels = 0;
    m.etendre("essai", () => { appels += 1; return {}; });
    m.etendre("autre", null);
    m.etendre(null, () => { appels += 1; });
    assert.equal(appels, 0);
  });
  test("une extension qui se trompe ne casse pas le moteur", () => {
    m.etendre("fautive", () => ({ normaliser() { throw new Error("essai"); } }));
    const erreur = console.error;
    console.error = () => {};
    try { assert.equal(m.essai.normaliser({ date: "lundi" }).date, "lundi"); } finally { console.error = erreur; }
  });
});

describe("les calques vivants du dessin", () => {
  const forme = { xl: 0.4, tl: 0.2, bl: 0.6, xr: 0.6, tr: 0.3, br: 0.7 };
  test("une fenêtre s'éclaire avec sa pièce (D d'abord, sinon ce que dit l'hôte)", () => {
    E.poser(maison());
    assert.equal(E.calqueVu({ url: "a", piece: "salon", vu: false }), "");
    assert.equal(E.calqueVu({ url: "a", piece: "cuisine", vu: true }), null);
    assert.equal(E.calqueVu({ url: "a", piece: "grenier", vu: true }), "");
    assert.equal(E.calqueVu({ url: "a", vu: false }), null);
  });
  test("un volet : absent grand ouvert, entier fermé, coupé selon la pente entre les deux", () => {
    E.poser(maison());
    assert.equal(E.calqueVu({ url: "a", volet: "cover.salon", pos: 0, forme }), null); // ouvert à 100 dans D
    assert.equal(E.calqueVu({ url: "a", volet: "cover.cuisine", pos: 100, forme }), ""); // fermé dans D
    assert.equal(E.calqueVu({ url: "a", volet: "cover.ailleurs", pos: null, forme }), null);
    assert.equal(E.calqueVu({ url: "a", volet: "cover.ailleurs", pos: 40, forme: null }), "");
    assert.equal(E.calqueVu({ url: "a", volet: "cover.ailleurs", pos: 50, forme }), "polygon(0% 0%, 100% 0%, 100% 70.00%, 0% 20.00%)");
  });
  test("un calque de jour ou de nuit suit le soleil de l'heure regardée", () => {
    const j = maison().jours[0];
    assert.equal(E.calqueDuMoment("always", j, 3), true);
    assert.equal(E.calqueDuMoment(undefined, j, 12), true);
    assert.equal(E.calqueDuMoment("day", j, 12), true);
    assert.equal(E.calqueDuMoment("night", j, 12), false);
    assert.equal(E.calqueDuMoment("night", j, 19), true);
    assert.equal(E.calqueDuMoment("day", j, 7.5), false); // l'aube : le soleil n'est pas levé
  });
});
