// cadran-veille.js : la veille de l'apparence « Cadran » et la maison qui écoute.
//
// Usage : node --test crates/ha-api/web/tests/*.test.mjs

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { load, plain } from "./charger.mjs";

const run = load("cadran-icones.js", "cadran.js", "cadran-veille.js");
const V = run("cadranVeille");
const E = V.essai;
const moteur = run("cadranMoteur");

describe("la veille", () => {
  test("ce que le fichier expose ; chargé sans tableau de bord, il ne montre rien", () => {
    assert.deepEqual(Object.keys(V).sort(), ["active", "cacher", "dit", "essai", "montrer", "prend", "voix"]);
    assert.equal(V.montrer(), false); // moteur non monté, pas de tableau de bord pour le monter
    assert.equal(V.cacher(), false);
    assert.equal(V.active(), false);
    assert.equal(V.prend(), false);
  });
  test("la nuit profonde va de minuit à 6 h 50", () => {
    assert.equal(E.nuitProfonde(0), true);
    assert.equal(E.nuitProfonde(2.25), true);
    assert.equal(E.nuitProfonde(6 + 49 / 60), true);
    assert.equal(E.nuitProfonde(6 + 50 / 60), false);
    assert.equal(E.nuitProfonde(19.05), false);
    assert.equal(E.nuitProfonde(23.99), false);
  });
  test("le décalage reste petit, et change chaque minute de la journée", () => {
    let avant = null;
    for (let m = 0; m < 1440; m++) {
      const [x, y] = E.decalage(m);
      assert.ok(Math.abs(x) <= 12 && Math.abs(y) <= 9, `${m} : ${x}, ${y}`);
      if (avant) assert.notDeepEqual([x, y], avant, `minute ${m}`);
      avant = [x, y];
    }
  });
  test("chaque pièce a sa case dans la silhouette de la maison, sans chevauchement", () => {
    assert.deepEqual(plain(E.cases(0)), []);
    for (let n = 1; n <= 12; n++) {
      const z = E.cases(n);
      assert.equal(z.length, n);
      for (const [x, y, l, h] of z) {
        assert.ok(x >= 176 && x + l <= 824 && y >= 100 && y + h <= 512 && l >= 60, `${n} : ${[x, y, l, h]}`);
      }
      for (let i = 0; i < n; i++) for (let k = i + 1; k < n; k++) {
        const [a, b] = [z[i], z[k]];
        const croise = a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
        assert.ok(!croise, `${n} : ${a} / ${b}`);
      }
    }
    assert.equal(new Set(E.cases(3).map((c) => c[1])).size, 1, "peu de pièces : une rangée");
    assert.equal(new Set(E.cases(10).map((c) => c[1])).size, 3, "beaucoup : le grenier aussi");
  });
  test("une étoile par lampe (6 au plus), allumée si la lampe l'est, toujours au même endroit", () => {
    const lampes = [0, 80, 1, 0, 50, 0, 100].map((niveau) => ({ niveau }));
    const a = plain(E.etoiles([190, 244, 150, 112], lampes, 2));
    assert.equal(a.length, 6);
    assert.deepEqual(a.map((x) => x[2]), [false, true, true, false, true, false]);
    assert.deepEqual(plain(E.etoiles([190, 244, 150, 112], lampes, 2)), a);
    for (const [x, y] of a) assert.ok(x > 180 && x < 350 && y > 230 && y < 370);
  });
  test("ce que dit la veille de nuit", () => {
    const d = (niveaux) => ({ pieces: niveaux.map((v, i) => ({ nom: `Pièce ${i + 1}`, lampes: v.map((niveau) => ({ niveau })) })) });
    assert.deepEqual(plain(E.motsNuit(d([[0], [0, 0]]))), { titre: "Tout dort.", sous: "Toutes les lampes sont éteintes." });
    assert.deepEqual(plain(E.motsNuit(d([[1], [0, 0]]))), { titre: "1 lampe veille encore.", sous: "Encore allumé : Pièce 1." });
    assert.equal(E.motsNuit(d([[1], [0, 80]])).sous, "Encore allumé : Pièce 1 et Pièce 2.");
    assert.equal(E.motsNuit(d([[1], [1], [1], [1], [1, 1]])).titre, "6 lampes veillent encore.");
    assert.equal(E.motsNuit(d([[1], [1], [1], [1], [1]])).sous, "Encore allumé : Pièce 1, Pièce 2, Pièce 3, Pièce 4…");
  });
  test("l'écran « veille » est déclaré au moteur", () => {
    assert.equal(typeof moteur.etendre, "function");
    // Un D sans écoute : rien n'est inventé.
    assert.equal(moteur.essai.normaliser({}).ecoute, null);
  });
});

describe("la maison écoute : D.ecoute", () => {
  test("forme sûre : inconnu = null, textes bornés, phrases filtrées", () => {
    for (const x of [null, 3, "ecoute", {}, { etat: "parle" }]) assert.equal(E.normaliserEcoute(x), null);
    const e = plain(E.normaliserEcoute({ etat: "ecoute", ouvre: 1, par: "inconnu", entendu: 4, reponse: "x".repeat(900), dires: ["Ferme les volets", 3, "", "a", "b", "c"] }));
    assert.deepEqual(e, { etat: "ecoute", ouvre: true, par: "toucher", entendu: "", reponse: "x".repeat(600), erreur: false, dires: ["Ferme les volets", "a", "b"] });
    assert.equal(E.normaliserEcoute({ etat: "repond", ouvre: true }).ouvre, false);
    assert.deepEqual(plain(moteur.essai.normaliser({ ecoute: { etat: "reflechit" } }).ecoute).etat, "reflechit");
  });
  test("les mots de chaque état", () => {
    assert.deepEqual(plain(E.motsEcoute({ etat: "ecoute" })), { titre: "Je t'écoute.", sous: "Dis-le, je comprends à la fin de la phrase." });
    assert.equal(E.motsEcoute({ etat: "ecoute", dires: ["Ferme les volets"] }).sous, "Dis-le, ou touche une phrase.");
    assert.equal(E.motsEcoute({ etat: "ecoute", ouvre: true }).sous, "Le micro s'ouvre…");
    assert.equal(E.motsEcoute({ etat: "ecoute", par: "appel" }).titre, "Oui ? Je t'écoute.");
    assert.equal(E.motsEcoute({ etat: "ecoute", par: "suite" }).titre, "Je t'écoute encore.");
    assert.deepEqual(plain(E.motsEcoute({ etat: "reflechit" })), { titre: "Je réfléchis…", sous: "J'ai entendu, un instant." });
    assert.equal(E.motsEcoute({ etat: "reflechit", entendu: "Ferme les volets" }).sous, "« Ferme les volets »");
    assert.deepEqual(plain(E.motsEcoute({ etat: "repond", entendu: "Allume le salon", reponse: "C'est allumé." })), { titre: "C'est allumé.", sous: "Tu as dit : « Allume le salon »" });
    assert.equal(E.motsEcoute({ etat: "repond", erreur: true }).titre, "Je n'ai pas compris.");
  });
});

describe("la maison écoute : la voix du tableau de bord", () => {
  // Le tableau de bord, en miniature : la voix (voix.js), Assist (account.js), et des minuteries qu'on avance à la main.
  const hub = load("utils.js", "hub-v3.js", "hub-v4.js", "cadran-icones.js", "cadran.js", "cadran-donnees.js", "cadran-veille.js");
  const minuteries = [];
  hub("(a, b) => { globalThis.setTimeout = a; globalThis.clearTimeout = b; }")(
    (f, ms) => { minuteries.push({ f, ms, fait: false }); return minuteries.length; },
    (n) => { if (minuteries[n - 1]) minuteries[n - 1].fait = true; },
  );
  const avancer = () => { for (const m of minuteries.splice(0)) if (!m.fait) m.f(); };
  hub(`var voice = { listen: true, state: "idle", woken: false, following: false };
    var appels = [];
    function voiceCancel() { appels.push("cancel"); voice.state = "idle"; cadranVeille.voix("idle"); }
    function voiceStart() { appels.push("start"); }
    function assistAsk(t) { appels.push("ask:" + t); }`);
  const VV = hub("cadranVeille");
  const etat = (s) => { hub(`voice.state = ${JSON.stringify(s)}`); VV.voix(s); };
  const D = () => plain(hub("cadranDonnees()")).ecoute;

  test("hors de l'accueil Cadran, Assist garde la voix : rien dans D", () => {
    VV.essai.accueil(false);
    etat("listening");
    VV.dit("home", "Je n'ai rien entendu.", "is-error");
    assert.equal(D(), null);
    etat("idle");
  });
  test("écoute, réflexion, réponse dite, puis le calme", () => {
    VV.essai.accueil(true);
    etat("starting");
    assert.deepEqual(D(), { etat: "ecoute", ouvre: true, par: "toucher", entendu: "", reponse: "", erreur: false, dires: [] });
    etat("listening");
    assert.equal(D().ouvre, false);
    etat("thinking");
    assert.equal(D().etat, "reflechit");
    VV.dit("me", "Allume le salon");
    VV.dit("home", "C'est allumé.", "");
    etat("speaking");
    assert.deepEqual([D().etat, D().entendu, D().reponse], ["repond", "Allume le salon", "C'est allumé."]);
    etat("idle");
    assert.equal(D().etat, "repond", "la réponse reste le temps de la lire");
    avancer();
    assert.equal(D(), null);
  });
  test("le mot d'appel et l'écoute de suite se reconnaissent", () => {
    hub("voice.woken = true");
    etat("listening");
    assert.equal(D().par, "appel");
    hub("voice.woken = false; voice.following = true");
    etat("listening");
    assert.equal(D().par, "suite");
    hub("voice.following = false");
    etat("idle");
    avancer();
    assert.equal(D(), null, "personne n'a parlé : retour au calme sans rien dire");
  });
  test("une erreur dite juste après l'arrêt du micro s'affiche", () => {
    etat("listening");
    etat("idle");
    VV.dit("home", "Je n'ai rien entendu. Touche le micro, puis parle.", "is-error");
    assert.deepEqual([D().etat, D().erreur], ["repond", true]);
    avancer();
    assert.equal(D(), null);
  });
  test("« Maison, allume la cuisine » : déjà obéi, la phrase et la réponse viennent sans écoute avant", () => {
    assert.equal(VV.prend(true), true);
    VV.dit("me", "Allume la cuisine");
    assert.deepEqual([D().etat, D().entendu], ["reflechit", "Allume la cuisine"]);
    VV.dit("home", "C'est allumé.", "");
    assert.equal(D().etat, "repond");
    avancer();
  });
  test("une ligne d'Assist tapée à la main, sans écoute en cours, est ignorée", () => {
    VV.essai.accueil(false); // (le mot d'appel de l'essai précédent est encore frais)
    VV.dit("me", "bonjour");
    VV.dit("home", "Bonjour.");
    assert.equal(D(), null);
    VV.essai.accueil(true);
  });
  test("les ordres : parler, finir, arrêter, dire une phrase", () => {
    const O = hub("cadranOrdres");
    hub("appels.length = 0");
    O.ecoute("parler");
    assert.deepEqual(plain(hub("appels")), ["start"]);
    etat("listening");
    O.ecoute("finir");
    assert.deepEqual(plain(hub("appels")), ["start", "start"], "le micro ouvert : la phrase part");
    O.ecoute("arreter");
    assert.equal(D(), null);
    assert.equal(plain(hub("appels")).at(-1), "cancel");
    etat("listening");
    O.ecoute("dire", "Ferme les volets");
    assert.deepEqual(plain(hub("appels")).slice(-2), ["cancel", "ask:Ferme les volets"]);
    assert.deepEqual([D().etat, D().entendu], ["reflechit", "Ferme les volets"]);
    VV.dit("me", "Ferme les volets");
    assert.equal(D().etat, "reflechit", "la phrase seule ne fait pas la réponse");
    VV.dit("home", "Les volets se ferment.", "");
    assert.deepEqual([D().etat, D().reponse], ["repond", "Les volets se ferment."]);
    O.ecoute("arreter");
    assert.equal(D(), null);
  });
  test("les phrases proposées : seulement ce qu'Assist sait faire ici", () => {
    const ent = hub("entities");
    ent.clear();
    assert.deepEqual(plain(VV.essai.dires()), []);
    ent.set("light.a", { entity_id: "light.a", state: "on", attributes: {} });
    ent.set("light.b", { entity_id: "light.b", state: "off", attributes: {} });
    ent.set("cover.salon", { entity_id: "cover.salon", state: "open", attributes: { device_class: "shutter" } });
    ent.set("person.a", { entity_id: "person.a", state: "home", attributes: {} });
    assert.deepEqual(plain(VV.essai.dires()), ["Ferme les volets", "Éteins toutes les lumières", "Qui est à la maison ?"]);
    // Un portail est un volet pour Assist : « ferme les volets » le fermerait aussi.
    ent.set("cover.portail", { entity_id: "cover.portail", state: "open", attributes: { device_class: "gate" } });
    assert.ok(!VV.essai.dires().includes("Ferme les volets"));
    // Au-delà de 30 lampes, Assist n'en commande que 30.
    for (let i = 0; i < 30; i++) ent.set(`light.x${i}`, { entity_id: `light.x${i}`, state: "off", attributes: {} });
    assert.ok(!VV.essai.dires().includes("Éteins toutes les lumières"));
    // Les phrases ne viennent qu'en écoutant.
    etat("listening");
    assert.deepEqual(D().dires, ["Qui est à la maison ?"]);
    etat("idle");
    avancer();
    ent.clear();
    VV.essai.accueil(null);
  });
});
