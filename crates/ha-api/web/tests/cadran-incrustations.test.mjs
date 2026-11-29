// cadran-incrustations.js : les huit incrustations du lot 2 de l'apparence « Cadran »
// (météo, Tempo, annonce, Assist, qui est là, machines, eau chaude, sécurité).
//
// Usage : node --test crates/ha-api/web/tests/*.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { load, plain } from "./charger.mjs";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = load("utils.js", "hub-v3.js", "hub-v4.js", "hub-v4-pieces.js", "hub-v4-energie.js", "hub-v4-incrustations.js",
  "cadran-icones.js", "cadran.js", "cadran-donnees.js", "cadran-incrustations.js");
const X = run("cadranIncrustations");
const E = X.essai;
const M = run("cadranMoteur").essai;

// Le même document minuscule que cadran.test.mjs : juste ce que le constructeur de gabarits appelle.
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
run("(d) => { document = d; }")(faux());
const texte = (n) => (n == null ? "" : n.texte != null ? n.texte : (n.childNodes || []).map(texte).join(""));
const tous = (n, f, out = []) => { if (n && n.nodeType === 1) { if (f(n)) out.push(n); for (const c of n.childNodes) tous(c, f, out); } else if (n && n.childNodes) for (const c of n.childNodes) tous(c, f, out); return out; };
const ix = (n) => tous(n, (x) => x.attrs["data-ix"] != null).map((x) => x.attrs["data-ix"]);

// Une maison d'exemple, dans la forme du contrat, avec les huit blocs.
const base = () => ({
  maintenant: 19.05, date: "samedi 28 novembre", prenom: "",
  jours: [{ court: "Aujourd'hui", soleil: [7.33, 7.92, 16.72, 17.3], chauffage: [], rdv: [] }],
  pieces: [
    { id: "salon", nom: "Salon", genre: "fenetre", lampes: [{ id: "light.salon", nom: "Lampe", niveau: 0, variable: false }], volets: [], temp: null, note: "" },
    { id: "buanderie", nom: "Buanderie", genre: "machine", lampes: [], volets: [], temp: null, note: "" },
  ],
  zones: [], service: [],
  meteo: { t: -0.4, ressenti: -3.6, temps: "nuageux", ic: "cloud", vent: { kmh: 14, rafales: 30, de: 225, mot: "vent modéré" }, humidite: 88, heures: [],
    jours: [{ nom: "dim.", ic: "cloud-rain", min: -2, max: 5, de: 0.1, a: 0.6, pluie: 70 }, { nom: "lun.", ic: "sun", min: 0, max: 7, de: 0.3, a: 0.9, pluie: null }] },
  tempo: { auj: "bleu", demain: "blanc", restants: { bleu: 180, blanc: 40, rouge: 22 } },
  annonce: { enceintes: [{ id: "media_player.cuisine", nom: "Cuisine" }, { id: "media_player.salon", nom: "Salon" }], dernier: "Le dîner est prêt" },
  assist: { lignes: [{ de: "moi", texte: "Éteins la cuisine", erreur: false }, { de: "maison", texte: "C'est fait.", erreur: false }], idees: ["Éteins le salon"], attente: false },
  presence: [{ nom: "Alex", la: true, mot: "à la maison depuis 18 h 02" }, { nom: "Sam", la: false, mot: "absent" }],
  machines: { liste: [{ id: "sensor.lave_linge", nom: "Lave-linge", appareil: "lave-linge", piece: "Buanderie", phase: "marche", cycle: "coton", fin: "20:10", reste: 42, avance: 55, depuis: null }], historique: true },
  ballon: { id: "climate.eau", nom: "Eau chaude", etat: "heat", fait: 52, niveau: 71, consigne: 55, mode: "eco", modes: ["confort", "eco", "boost"], pas: 1, min: 40, max: 65, reglable: true },
  securite: { appareils: [{ id: "binary_sensor.porte", nom: "Porte d'entrée", genre: "porte", souci: true, mot: "Ouverte", ouvert: true },
    { id: "binary_sensor.fumee", nom: "Détecteur de fumée", genre: "fumee", souci: false, mot: "Calme", ouvert: false }],
  journal: [{ a: "18:40", texte: "Porte d'entrée ouverte" }], permis: true },
});
const poser = (plus = {}, s = {}) => M.poser({ ...base(), ...plus }, s);

describe("le fichier", () => {
  const src = readFileSync(join(web, "cadran-incrustations.js"), "utf8");
  test("un seul nom global, aucun des mots refusés par le dépôt", () => {
    assert.deepEqual(src.match(/^(const|let|var|function|class) \w+/gm), ["const cadranIncrustations"]);
    const refuses = [".inner" + "HTML", ".outer" + "HTML", ".insertAdjacent" + "HTML(", "document." + "write(", "ev" + "al(", "new " + "Function(", "DOM" + "Parser", "set" + "HTML", "setAttribute(\"st" + "yle\"", "data" + ":image"];
    for (const f of [src, readFileSync(fileURLToPath(import.meta.url), "utf8")]) for (const mot of refuses) assert.ok(!f.includes(mot), mot);
  });
  test("le chargement n'expose que les essais, et les ordres sont ajoutés", () => {
    assert.deepEqual(Object.keys(X), ["essai"]);
    for (const n of ["annonce", "assist", "eau", "voir"]) assert.equal(run(`typeof cadranOrdres.${n}`), "function", n);
  });
});

describe("les fonctions pures", () => {
  test("météo : prévisions par jour → les jours ; horaires → les heures ; vent en km/h", () => {
    const jours = ["2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"].map((j, i) => ({ datetime: `${j}T11:00:00Z`, condition: "rainy", temperature: 5 + i, templow: -1 + i, precipitation_probability: 60 }));
    const w = { state: "cloudy", attributes: { temperature: -0.4, apparent_temperature: -3.6, humidity: 88, wind_speed: 4, wind_speed_unit: "m/s", wind_gust_speed: 8, wind_bearing: 225, forecast: jours } };
    const m = plain(E.meteo(w, Date.parse("2026-11-28T18:00:00Z"), run("hubV4WeatherDays"), run("hubV4Wind")));
    assert.equal(m.t, -0.4);
    assert.equal(m.ressenti, -3.6);
    assert.deepEqual(m.vent, { kmh: 14, rafales: 29, de: 225, mot: "vent modéré" });
    assert.equal(m.heures.length, 0);
    assert.equal(m.jours.length, 4);
    for (const j of m.jours) assert.ok(j.de >= 0 && j.a <= 1 && j.de <= j.a);
    const h = (k) => ({ datetime: new Date(Date.parse("2026-11-28T18:00:00Z") + k * 36e5).toISOString(), condition: "sunny", temperature: k, precipitation_probability: k === 2 ? 40 : 10 });
    const mh = plain(E.meteo({ state: "sunny", attributes: { temperature: 3, forecast: [0, 1, 2, 3].map(h) } }, Date.parse("2026-11-28T18:30:00Z")));
    assert.equal(mh.jours.length, 0);
    assert.deepEqual(mh.heures.map((x) => [x.t, x.pluie]), [[0, null], [1, null], [2, 40], [3, null]]);
    assert.equal(mh.vent, null);
    assert.equal(E.meteo(null), null);
    assert.equal(E.meteo({ state: "x", attributes: {} }), null, "sans rien de connu : pas de météo");
  });
  test("le vent vient d'un point cardinal", () => {
    assert.equal(E.venantDe(0), E.venantDe(360));
    assert.notEqual(E.venantDe(90), E.venantDe(270));
    assert.equal(E.venantDe(null), "");
  });
  test("Tempo : couleurs, jours restants lus dans les attributs, rien si rien n'est connu", () => {
    const de = run("hubV4TempoDay");
    const t = plain(E.tempo({ state: "Bleu", attributes: { jours_restants_rouge: 22, jours_restants_blanc: 40 } }, { state: "Rouge", attributes: {} }, de));
    assert.deepEqual(t, { auj: "bleu", demain: "rouge", restants: { rouge: 22, blanc: 40 } });
    assert.equal(E.tempo({ state: "Blanc", attributes: {} }, { state: "unknown", attributes: {} }, de).demain, null);
    assert.equal(E.tempo({ state: "unavailable", attributes: {} }, null, de), null);
    assert.equal(E.tempo(null, null, de), null);
  });
  test("annonce : les enceintes, la dernière phrase ; rien sans enceinte", () => {
    const a = plain(E.annonce({ tts: { entity_id: "tts.x", attributes: { dernier_message: "  Bonne nuit " } }, speakers: ["media_player.a"] }, () => "Cuisine"));
    assert.deepEqual(a, { enceintes: [{ id: "media_player.a", nom: "Cuisine" }], dernier: "Bonne nuit" });
    assert.equal(E.annonce({ tts: {}, speakers: [] }), null);
    assert.equal(E.annonce(null), null);
  });
  test("Assist : on attend tant que la dernière bulle est la nôtre", () => {
    const a = plain(E.assist([{ from: "me", text: "Éteins" }, { from: "home", text: " " }], ["a", "b", "c", "d"]));
    assert.deepEqual(a.lignes, [{ de: "moi", texte: "Éteins", erreur: false }]);
    assert.equal(a.attente, true);
    assert.equal(a.idees.length, 3);
    assert.equal(E.assist([{ from: "home", text: "Oui", error: true }]).attente, false);
  });
  test("qui est là : présents d'abord, heures en français ; personne → null", () => {
    const p = plain(E.presence([{ state: "not_home", n: "Zoé" }, { state: "home", n: "Yann" }], (s) => s.n, (s) => (s.state === "home" ? "à la maison depuis 18:02" : "absent")));
    assert.deepEqual(p, [{ nom: "Yann", la: true, mot: "à la maison depuis 18 h 02" }, { nom: "Zoé", la: false, mot: "absent" }]);
    assert.equal(E.presence([], (s) => s.n), null);
    assert.equal(E.heures("de 7:05 à 18:40"), "de 7 h 05 à 18 h 40");
  });
  test("une machine : phase, reste, avancée", () => {
    const s = (state, a = {}) => ({ entity_id: "sensor.lave_linge", state, last_changed: "2026-11-28T17:00:00Z", attributes: { appareil: "lave-linge", ...a } });
    const m = plain(E.machine(s("En marche", { cycle: "Coton", reste_minutes: 42.4, fin_heure: "20:10" }), "Lave-linge", "Buanderie", () => ({ progress: 55.2 })));
    assert.deepEqual([m.phase, m.cycle, m.reste, m.fin, m.avance, m.piece], ["marche", "coton", 42, "20:10", 55, "Buanderie"]);
    assert.equal(E.machine(s("Terminé"), "x").avance, 100);
    assert.equal(E.machine(s("En pause"), "x").phase, "pause");
    assert.equal(E.machine(s("Arrêt"), "").nom, "lave-linge");
  });
  test("le ballon : sans température, pas de niveau inventé ; éteint, pas de consigne", () => {
    const s = (state, a = {}) => ({ entity_id: "climate.eau", state, attributes: { temperature: 55, preset_mode: "eco", preset_modes: ["confort", "eco", "boost"], ...a } });
    const b = plain(E.ballon(s("heat"), "Eau chaude", { step: 1, min: 40, max: 65 }, run("hubV4TankLevel")));
    assert.deepEqual([b.fait, b.niveau, b.consigne, b.mode, b.reglable, b.pas], [null, null, 55, "eco", true, 1]);
    assert.equal(E.ballon(s("heat", { current_temperature: 51, max_temp: 65 }), "x", null, run("hubV4TankLevel")).niveau, 69);
    assert.equal(E.ballon(s("off"), "x").consigne, null);
    assert.equal(E.ballon(null), null);
  });
  test("la sécurité : genre de chaque appareil, ce qui cloche d'abord", () => {
    const g = (entity_id, device_class) => E.genreSecu({ entity_id, attributes: { device_class } });
    assert.deepEqual([g("lock.a"), g("binary_sensor.a", "door"), g("binary_sensor.a", "window"), g("binary_sensor.a", "smoke"), g("cover.a", "gate"), g("siren.a"), g("binary_sensor.a", "moisture")],
      ["serrure", "porte", "fenetre", "fumee", "portail", "alarme", "alerte"]);
    const etats = [{ entity_id: "binary_sensor.b", state: "off", attributes: { device_class: "smoke" }, n: "Fumée" }, { entity_id: "binary_sensor.a", state: "on", attributes: { device_class: "door" }, n: "Porte" }];
    const s = plain(E.securite(etats, { souci: (x) => x.state === "on", mot: (x) => (x.state === "on" ? "Ouverte" : "Calme"), nom: (x) => x.n }, [{ a: "1:00", texte: "t" }]));
    assert.deepEqual(s.appareils.map((a) => [a.nom, a.souci, a.ouvert, a.genre]), [["Porte", true, true, "porte"], ["Fumée", false, false, "fumee"]]);
    assert.equal(s.journal.length, 1);
    assert.equal(E.securite([], { souci() {}, mot() {}, nom() {} }), null);
  });
});

describe("normaliser : D ne garde que des formes sûres", () => {
  test("chaque bloc absent, faux ou mal formé vaut null", () => {
    const out = {};
    E.normaliser(out, { meteo: "x", tempo: null, annonce: { enceintes: [] }, presence: [], machines: { liste: [{}] }, ballon: { nom: "sans id" }, securite: { appareils: [] } });
    for (const k of ["meteo", "tempo", "annonce", "assist", "presence", "machines", "ballon", "securite"]) assert.equal(out[k], null, k);
  });
  test("les valeurs bizarres sont bornées ou retirées", () => {
    const out = {};
    E.normaliser(out, {
      tempo: { auj: "vert", demain: "rouge", restants: { bleu: "beaucoup", rouge: 3 } },
      machines: { liste: [{ id: "sensor.m", phase: "danse", reste: NaN }], historique: 1 },
      securite: { appareils: Array.from({ length: 30 }, (_, i) => ({ id: `binary_sensor.${i}`, nom: "x" })), journal: [{ texte: "" }] },
      assist: { lignes: Array.from({ length: 12 }, (_, i) => ({ de: "?", texte: `l${i}` })) },
    });
    assert.deepEqual(plain(out.tempo), { auj: null, demain: "rouge", restants: { rouge: 3 } });
    assert.deepEqual([out.machines.liste[0].phase, out.machines.liste[0].reste, out.machines.historique], ["arret", null, true]);
    assert.equal(out.securite.appareils.length, 16);
    assert.equal(out.securite.journal.length, 0);
    assert.equal(out.assist.lignes.length, 8);
    assert.equal(out.assist.lignes[0].de, "maison");
  });
});

describe("changement : l'effet immédiat d'un ordre, rejouable sans rien doubler", () => {
  test("eau : mode et consigne, seulement sur le bon ballon", () => {
    const d = { ballon: { id: "climate.eau", mode: "eco", consigne: 55 } };
    E.changement("eau", ["climate.eau", "mode", "boost"])(d);
    E.changement("eau", ["climate.eau", "consigne", 60])(d);
    E.changement("eau", ["climate.autre", "consigne", 40])(d);
    assert.deepEqual(d.ballon, { id: "climate.eau", mode: "boost", consigne: 60 });
    E.changement("eau", ["climate.eau", "mode", "eco"])({ ballon: null });
  });
  test("assist : une seule bulle, même rejoué, et l'attente", () => {
    const d = { assist: { lignes: [{ de: "maison", texte: "Bonjour" }], attente: false } };
    const f = E.changement("assist", ["  Éteins tout "]);
    f(d); f(d); f(d);
    assert.equal(d.assist.lignes.length, 2);
    assert.deepEqual(plain(d.assist.lignes[1]), { de: "moi", texte: "Éteins tout", erreur: false });
    assert.equal(d.assist.attente, true);
    d.assist.lignes.push({ de: "maison", texte: "C'est fait." });
    f(d);
    assert.equal(d.assist.lignes.length, 3, "le hub a déjà répondu pendant le rejeu : rien de doublé");
    assert.equal(d.assist.attente, false);
  });
  test("les autres ordres n'ont pas d'effet immédiat ici", () => {
    assert.equal(E.changement("annonce", ["partout", "x", 50]), null);
    assert.equal(E.changement("voir", ["journal"]), null);
  });
});

describe("les feuilles", () => {
  const ids = ["meteo", "tempo", "annonce", "assist", "presence", "machine", "eau", "securite"];
  const blocDe = { meteo: "meteo", tempo: "tempo", annonce: "annonce", assist: "assist", presence: "presence", machine: "machines", eau: "ballon", securite: "securite" };
  test("chacune se dessine dans le gabarit commun, avec son objet et sa phrase", () => {
    poser();
    for (const id of ids) {
      const f = E.inc(id);
      assert.ok(f, id);
      assert.equal(f.attrs["data-inc"], id);
      assert.equal(f.attrs.role, "dialog");
      assert.ok(texte(tous(f, (n) => n.attrs.id === "cd-inc-etat")[0]).trim().length > 3, `${id} : une phrase d'état`);
      assert.equal(tous(f, (n) => n.attrs["data-fermer"] != null).length, 1, `${id} : Fermer`);
    }
  });
  test("chacune disparaît quand le hub ne sait pas", () => {
    for (const id of ids) {
      poser({ [blocDe[id]]: null });
      assert.equal(E.inc(id), null, id);
    }
  });
  test("météo : vent, humidité et jours, sans lien en plus", () => {
    poser();
    const t = texte(E.inc("meteo"));
    for (const mot of ["14", "88", "dim.", "lun."]) assert.ok(t.includes(mot), mot);
    assert.equal(tous(E.inc("meteo"), (n) => (n.attrs.class || "").includes("inc-plus")).length, 0);
  });
  test("Tempo : demain inconnu se dit, les jours restants se comptent", () => {
    poser({ tempo: { auj: "bleu", demain: null, restants: null } });
    assert.ok(/demain/i.test(texte(E.inc("tempo"))));
    poser();
    assert.ok(texte(E.inc("tempo")).includes("22"));
  });
  test("annonce : où (partout, chaque enceinte, carillon), volume, envoyer ; le texte en cours est remis", () => {
    E.L.annonce.texte = "À table";
    poser();
    const f = E.inc("annonce");
    const a = ix(f);
    for (const x of ["annonce-ou:partout", "annonce-ou:media_player.cuisine", "annonce-ou:carillon", "annonce-vol:50", "annonce-envoyer"]) assert.ok(a.includes(x), x);
    const champ = tous(f, (n) => n.attrs.id === "cd-ix-annonce")[0];
    assert.ok(champ, "le champ");
    assert.ok(texte(champ) === "À table" || champ.value === "À table" || champ.attrs.value === "À table", "le texte en cours");
    E.L.annonce.texte = "";
    poser({ annonce: { enceintes: [{ id: "media_player.seule", nom: "Seule" }], dernier: "" } });
    assert.ok(!ix(E.inc("annonce")).includes("annonce-ou:media_player.seule"), "une seule enceinte : « Partout » suffit");
  });
  test("Assist : les bulles, l'attente, le champ et le lien vers la fenêtre", () => {
    poser();
    const f = E.inc("assist");
    assert.equal(tous(f, (n) => /\bde-moi\b/.test(n.attrs.class || "")).length, 1);
    assert.equal(tous(f, (n) => /\bde-maison\b/.test(n.attrs.class || "")).length, 1);
    assert.ok(tous(f, (n) => n.attrs.id === "cd-ix-assist").length === 1);
    assert.ok(ix(f).includes("voir:assist"));
    poser({ assist: { lignes: [{ de: "moi", texte: "Allume", erreur: false }], idees: [], attente: true } });
    assert.ok(/réfléchit/.test(texte(E.inc("assist"))));
  });
  test("machine : le choix entre deux machines, le lien historique selon le droit", () => {
    const deux = base().machines;
    deux.liste.push({ ...deux.liste[0], id: "sensor.seche_linge", nom: "Sèche-linge", phase: "fini" });
    poser({ machines: deux });
    const a = ix(E.inc("machine"));
    assert.ok(a.includes("machine:sensor.lave_linge") && a.includes("machine:sensor.seche_linge"));
    assert.ok(a.some((x) => x.startsWith("voir:historique:")));
    poser({ machines: { ...base().machines, historique: false } });
    assert.ok(!ix(E.inc("machine")).some((x) => x.startsWith("voir:historique")));
  });
  test("eau chaude : les modes sauf boost, « Relancer maintenant », le chauffage", () => {
    poser();
    const a = ix(E.inc("eau"));
    assert.ok(a.includes("eau-mode:confort") && a.includes("eau-mode:eco") && a.includes("eau-mode:boost"));
    assert.equal(a.filter((x) => x === "eau-mode:boost").length, 1);
    assert.ok(a.includes("voir:chauffage"));
    assert.ok(/Relancer/.test(texte(E.inc("eau"))));
  });
  test("sécurité : chaque appareil, le journal, le lien selon le droit", () => {
    poser();
    const t = texte(E.inc("securite"));
    assert.ok(t.includes("Porte d'entrée") && t.includes("Détecteur de fumée") && t.includes("18:40"));
    assert.ok(ix(E.inc("securite")).includes("voir:journal"));
    poser({ securite: { ...base().securite, permis: false } });
    assert.ok(!ix(E.inc("securite")).includes("voir:journal"));
  });
});

describe("les entrées depuis l'accueil", () => {
  test("le service, l'état du chauffage, le schéma ouvrent la bonne feuille", () => {
    poser();
    assert.equal(E.lien("service", { genre: "porte", texte: "Porte fermée" })["data-inc"], "securite");
    assert.equal(E.lien("service", { genre: "fumee", texte: "Calme" })["data-inc"], "securite");
    assert.equal(E.lien("service", { genre: "dehors", texte: "−0,4°" })["data-inc"], "meteo");
    assert.equal(E.lien("service", { genre: "wifi", texte: "Internet" }), null);
    assert.equal(E.lien("chauffage")["data-inc"], "eau");
    assert.equal(E.lien("synoptique", {})["data-inc"], "eau");
    poser({ securite: null, meteo: null, ballon: null });
    assert.equal(E.lien("service", { genre: "porte", texte: "x" }), null);
    assert.equal(E.lien("service", { genre: "dehors", texte: "x" }), null);
    assert.equal(E.lien("chauffage"), null);
  });
  test("présence, Tempo, parler, rail ; chacune disparaît avec son bloc", () => {
    poser();
    assert.equal(E.entrees("hg").attrs["data-inc"], "presence");
    assert.equal(E.entrees("legende").attrs["data-inc"], "tempo");
    const parler = E.entrees("bd");
    assert.deepEqual(tous(parler, (n) => n.attrs["data-inc"] != null).map((n) => n.attrs["data-inc"]), ["assist", "annonce"]);
    assert.equal(E.entrees("rail").attrs["data-inc"], "assist");
    poser({ assist: null });
    assert.deepEqual(tous(E.entrees("bd"), (n) => n.attrs["data-inc"] != null).map((n) => n.attrs["data-inc"]), ["annonce"]);
    assert.equal(E.entrees("rail"), null);
    poser({ presence: null, tempo: null, assist: null, annonce: null });
    for (const ou of ["hg", "legende", "bd", "rail", "ailleurs"]) assert.equal(E.entrees(ou), null, ou);
  });
});

describe("les blocs et les ordres, lus dans un hub d'exemple", () => {
  const appels = [];
  run(`
    entities.clear();
    const ajoute = (s) => entities.set(s.entity_id, { last_changed: "2026-11-28T17:00:00Z", ...s });
    ajoute({ entity_id: "weather.maison", state: "cloudy", attributes: { friendly_name: "Météo", temperature: 2, humidity: 80, wind_speed: 10, forecast: [] } });
    ajoute({ entity_id: "climate.eau_chaude", state: "heat", attributes: { friendly_name: "Eau chaude", temperature: 55, preset_mode: "eco", preset_modes: ["confort", "eco", "boost"], min_temp: 40, max_temp: 65, target_temp_step: 1 } });
    ajoute({ entity_id: "sensor.lave_linge", state: "Arrêt", attributes: { friendly_name: "Lave-linge", appareil: "lave-linge" } });
    ajoute({ entity_id: "binary_sensor.porte", state: "off", attributes: { friendly_name: "Porte", device_class: "door" } });
    ajoute({ entity_id: "tts.maison", state: "idle", attributes: { friendly_name: "Voix" } });
    ajoute({ entity_id: "media_player.cuisine", state: "idle", attributes: { friendly_name: "Cuisine" } });
    function agree(s, mot) { return mot; } // tiles-outils.js, non chargé ici
    function hubAnnouncer() { return { tts: entities.get("tts.maison"), speakers: ["media_player.cuisine", "media_player.salon"] }; }
  `);
  run("(a) => { globalThis.callService = (d, s, data) => { a.push([d, s, JSON.parse(JSON.stringify(data))]); return true; }; }")(appels);
  test("les blocs : ce que le hub sait, et null pour le reste", () => {
    const D = plain(run("cadranDonnees()"));
    assert.equal(D.meteo.t, 2);
    assert.equal(D.meteo.vent.kmh, 10);
    assert.equal(D.ballon.id, "climate.eau_chaude");
    assert.equal(D.ballon.fait, null, "pas de température : rien d'inventé");
    assert.equal(D.machines.liste[0].phase, "arret");
    assert.equal(D.securite.appareils[0].genre, "porte");
    assert.deepEqual(D.annonce.enceintes.map((e) => e.id), ["media_player.cuisine", "media_player.salon"]);
    assert.equal(D.presence, null, "personne de déclaré");
    assert.equal(D.assist, null, "sans la fenêtre Assist");
  });
  test("annonce : partout, une enceinte, le carillon ; jamais de phrase vide ni d'enceinte inconnue", () => {
    appels.length = 0;
    const O = run("cadranOrdres");
    O.annonce("partout", "À table", 70);
    O.annonce("media_player.salon", "Bonne nuit", 30);
    O.annonce("carillon", "", 50);
    O.annonce("partout", "   ", 50);
    O.annonce("media_player.inconnu", "x", 50);
    assert.deepEqual(plain(appels).map(([d, s, x]) => [d, s, x.media_player_entity_id, x.message ?? null, x.volume]), [
      ["tts", "speak", ["media_player.cuisine", "media_player.salon"], "À table", 70],
      ["tts", "speak", ["media_player.salon"], "Bonne nuit", 30],
      ["tts", "speak", ["media_player.cuisine", "media_player.salon"], null, 50],
    ]);
  });
  test("eau : le mode passe par l'ordre du chauffage", () => {
    appels.length = 0;
    run("cadranOrdres").eau("climate.eau_chaude", "mode", "boost");
    assert.equal(appels.length, 1);
    assert.equal(appels[0][0], "climate");
    assert.equal(appels[0][2].entity_id, "climate.eau_chaude");
  });
});
