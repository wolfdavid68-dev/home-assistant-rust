// Tableau de bord — l'apparence « Cadran » : prévoir une condition.
//
// L'anneau du chauffage montre les jours à venir. Une automatisation à heure
// fixe peut dépendre de l'agenda (« en éco à 6 h si le rendez-vous du jour
// s'appelle… ») : le hub ne dira ce qu'elle fait qu'à son heure. Or tout est
// déjà là pour le savoir d'avance : chaque agenda publie ses rendez-vous à
// venir, et la condition est dans la configuration de l'automatisation.
//
// Ce fichier refait donc, pour un instant à venir, ce que le hub fera :
// - l'état d'un agenda à cet instant (ha-agenda, `calendar_state`) ;
// - les conditions `and`, `or`, `not`, `time`, `state` et `template`
//   (ha-automation, `condition_passes`) ;
// - les modèles `{{ … }}` (ha-automation, `template.rs`) : mêmes priorités,
//   mêmes filtres, mêmes valeurs.
// Ce qui ne se prévoit pas (une entité qui n'est pas un agenda, le soleil, le
// déclencheur, une date à comparer) donne « on ne sait pas » (null), jamais
// une supposition : l'appelant garde alors sa règle d'avant.
//
// Seul nom global : cadranPrevoir. Rien n'est lu au chargement.
const cadranPrevoir = (() => {
  "use strict";

  /** Ce qu'on ne peut pas savoir d'avance. */
  class Inconnu extends Error {}
  const inconnu = () => {
    throw new Inconnu();
  };
  /** Un modèle que le hub aurait refusé, ou hors de ce que ce fichier sait lire. */
  class Illisible extends Error {}
  const illisible = (quoi) => {
    throw new Illisible(quoi);
  };

  // ---------------------------------------------------------- Les valeurs
  // Rien : null. Un texte, un nombre, vrai ou faux, une liste.

  const estListe = Array.isArray;

  /** Une valeur du hub (JSON) : un objet ne vaut rien, comme `Val::from_json`. */
  function valeur(v) {
    if (typeof v === "string" || typeof v === "boolean") return v;
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (estListe(v)) return v.slice(0, 50).map(valeur);
    return null;
  }

  const NOMBRE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

  /** Le nombre d'une valeur : un nombre, ou un texte qui en est un. */
  function nombre(v) {
    if (typeof v === "number") return v;
    if (typeof v !== "string") return null;
    const t = v.trim();
    if (!NOMBRE.test(t)) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }

  /** `21` et non `21.0`. */
  const texteNombre = (n) => (Number.isInteger(n) && Math.abs(n) < 1e15 ? n.toFixed(0) : String(n));

  function texte(v) {
    if (v === null) return "";
    if (typeof v === "string") return v;
    if (typeof v === "number") return texteNombre(v);
    if (typeof v === "boolean") return v ? "True" : "False";
    return `[${v.map((x) => (typeof x === "string" ? `'${x}'` : texte(x))).join(", ")}]`;
  }

  /** Vrai ou faux, comme en Python : vide, zéro et rien sont faux. */
  function vrai(v) {
    if (v === null) return false;
    if (typeof v === "string" || estListe(v)) return v.length > 0;
    if (typeof v === "number") return v !== 0;
    return v;
  }

  /** Égaux ? Un nombre n'est jamais égal à un texte. */
  function egal(a, b) {
    if (estListe(a) && estListe(b)) return a.length === b.length && a.every((x, i) => egal(x, b[i]));
    if (estListe(a) || estListe(b)) return false;
    return a === b;
  }

  const contient = (dans, v) => (estListe(dans) ? dans.some((x) => egal(x, v)) : typeof dans === "string" && typeof v === "string" && dans.includes(v));

  const sur = (n) => (Number.isFinite(n) ? n : null);

  function operation(op, a, b) {
    const deux = typeof a === "number" && typeof b === "number";
    switch (op) {
      case "+":
        if (deux) return sur(a + b);
        return typeof a === "string" && typeof b === "string" ? a + b : null;
      case "-":
        return deux ? sur(a - b) : null;
      case "*":
        return deux ? sur(a * b) : null;
      case "/":
        return deux && b !== 0 ? sur(a / b) : null;
      case "//":
        return deux && b !== 0 ? sur(Math.floor(a / b)) : null;
      // Le reste, du signe du diviseur, comme en Python : -7 % 3 = 2.
      case "%":
        return deux && b !== 0 ? sur(a - b * Math.floor(a / b)) : null;
      case "~":
        return texte(a) + texte(b);
      case "==":
        return egal(a, b);
      case "!=":
        return !egal(a, b);
      case "in":
        return contient(b, a);
      case "not in":
        return !contient(b, a);
      default: {
        // < <= > >= : deux nombres ou deux textes, sinon rien.
        if (!(deux || (typeof a === "string" && typeof b === "string"))) return null;
        if (op === "<") return a < b;
        if (op === "<=") return a <= b;
        if (op === ">") return a > b;
        return a >= b;
      }
    }
  }

  // ---------------------------------------------------------- Les filtres

  const enTexte = (v, f) => (v === null ? null : f(texte(v)));
  /** Arrondi qui s'éloigne de zéro à mi-chemin, comme `f64::round`. */
  const arrondir = (n) => Math.sign(n) * Math.round(Math.abs(n));

  /** Un filtre et ses arguments → la fonction qui l'applique. */
  function filtre(nom, args) {
    const auPlus = (n) => {
      if (args.length > n) illisible(`filtre ${nom}`);
    };
    switch (nom) {
      case "round": {
        auPlus(1);
        const d = args.length ? args[0] : 0;
        if (typeof d !== "number" || d < 0 || d > 6 || !Number.isInteger(d)) illisible("round");
        const k = 10 ** d;
        return (v) => {
          const n = nombre(v);
          return n === null ? null : arrondir(n * k) / k;
        };
      }
      case "int":
      case "float": {
        auPlus(1);
        const defaut = args.length ? args[0] : null;
        return (v) => {
          const n = nombre(v);
          if (n === null) return defaut;
          return nom === "int" ? Math.trunc(n) : n;
        };
      }
      case "abs":
        auPlus(0);
        return (v) => {
          const n = nombre(v);
          return n === null ? null : Math.abs(n);
        };
      case "lower":
        auPlus(0);
        return (v) => enTexte(v, (t) => t.toLowerCase());
      case "upper":
        auPlus(0);
        return (v) => enTexte(v, (t) => t.toUpperCase());
      case "capitalize":
        auPlus(0);
        return (v) => enTexte(v, (t) => {
          const [premier = "", ...reste] = [...t];
          return premier.toUpperCase() + reste.join("").toLowerCase();
        });
      case "default":
        if (args.length !== 1) illisible("default");
        return (v) => (v === null ? args[0] : v);
      case "replace": {
        const [de, vers] = args;
        if (args.length !== 2 || typeof de !== "string" || typeof vers !== "string" || de === "") illisible("replace");
        return (v) => enTexte(v, (t) => t.split(de).join(vers));
      }
      // Une date en secondes : elle dépend du fuseau du hub, on ne s'y risque pas.
      case "as_timestamp":
        auPlus(0);
        return inconnu;
      default:
        return illisible(`filtre ${nom}`);
    }
  }

  // ---------------------------------------------------------- La lecture

  const LETTRE = /[A-Za-z_]/;
  const SUITE = /[A-Za-z0-9_]/;
  const SIMPLES = ".,|()[]";

  /** Le texte d'une expression → ses jetons : [genre, valeur]. */
  function jetons(source) {
    const out = [];
    let i = 0;
    while (i < source.length) {
      const c = source[i];
      const s = source[i + 1];
      i += 1;
      if (c === " " || c === "\t" || c === "\n" || c === "\r") continue;
      if (SIMPLES.includes(c)) out.push([c]);
      else if ("+-*%~".includes(c)) out.push(["op", c]);
      else if (c === "/") {
        if (s === "/") i += 1;
        out.push(["op", s === "/" ? "//" : "/"]);
      } else if ((c === "=" || c === "!") && s === "=") {
        i += 1;
        out.push(["op", `${c}=`]);
      } else if (c === "<" || c === ">") {
        if (s === "=") i += 1;
        out.push(["op", s === "=" ? `${c}=` : c]);
      } else if (c === "'" || c === '"') {
        const fin = source.indexOf(c, i);
        if (fin < 0) illisible("guillemets");
        out.push(["texte", source.slice(i, fin)]);
        i = fin + 1;
      } else if (c >= "0" && c <= "9") {
        let j = i;
        while (j < source.length && ((source[j] >= "0" && source[j] <= "9") || source[j] === ".")) j += 1;
        const n = Number(source.slice(i - 1, j));
        if (!Number.isFinite(n)) illisible("nombre");
        out.push(["nombre", n]);
        i = j;
      } else if (LETTRE.test(c)) {
        let j = i;
        while (j < source.length && SUITE.test(source[j])) j += 1;
        out.push(["nom", source.slice(i - 1, j)]);
        i = j;
      } else illisible(`caractère ${c}`);
    }
    return out;
  }

  const LITTERAUX = new Map([["true", true], ["True", true], ["false", false], ["False", false], ["none", null], ["None", null]]);
  const COMPARAISONS = new Set(["==", "!=", "<", "<=", ">", ">="]);
  const ENTITE = /^[a-z0-9_]+\.[a-z0-9_]+$/;
  const CHAMPS_HEURE = {
    year: (d) => d.getFullYear(),
    month: (d) => d.getMonth() + 1,
    day: (d) => d.getDate(),
    hour: (d) => d.getHours(),
    minute: (d) => d.getMinutes(),
    second: (d) => d.getSeconds(),
  };

  /**
   * Une expression → une fonction (env) → valeur. Par priorité : `if … else`,
   * `or`, `and`, `not`, une comparaison, `+ - ~`, `* / // %`, le moins devant
   * un nombre, les filtres, les valeurs. `env` : { etat(id), quand }.
   */
  function expression(source) {
    const liste = jetons(source);
    if (liste.length === 0) illisible("vide");
    let p = 0;
    const vu = (genre, v) => liste[p] !== undefined && liste[p][0] === genre && (v === undefined || liste[p][1] === v);
    const mot = (m) => vu("nom", m);
    const pris = (genre, v) => {
      if (!vu(genre, v)) illisible(`${v ?? genre} attendu`);
      p += 1;
      return liste[p - 1][1];
    };

    const ternaire = () => {
      const alors = ou();
      if (!mot("if")) return alors;
      p += 1;
      const condition = ou();
      pris("nom", "else");
      const sinon = ternaire();
      return (env) => (vrai(condition(env)) ? alors(env) : sinon(env));
    };
    // `and` et `or` rendent l'une des deux valeurs, comme en Python.
    function ou() {
      let gauche = et();
      while (mot("or")) {
        p += 1;
        const a = gauche;
        const b = et();
        gauche = (env) => {
          const v = a(env);
          return vrai(v) ? v : b(env);
        };
      }
      return gauche;
    }
    function et() {
      let gauche = non();
      while (mot("and")) {
        p += 1;
        const a = gauche;
        const b = non();
        gauche = (env) => {
          const v = a(env);
          return vrai(v) ? b(env) : v;
        };
      }
      return gauche;
    }
    function non() {
      if (!mot("not")) return comparaison();
      p += 1;
      const dedans = non();
      return (env) => !vrai(dedans(env));
    }
    // Une seule comparaison : `a < b < c` est refusé par le hub.
    function comparaison() {
      const gauche = somme();
      let op = null;
      if (vu("op") && COMPARAISONS.has(liste[p][1])) op = liste[p][1];
      else if (mot("in")) op = "in";
      else if (mot("not") && liste[p + 1] !== undefined && liste[p + 1][0] === "nom" && liste[p + 1][1] === "in") {
        p += 1;
        op = "not in";
      }
      if (op === null) return gauche;
      p += 1;
      const droite = somme();
      if ((vu("op") && COMPARAISONS.has(liste[p][1])) || mot("in")) illisible("deux comparaisons");
      return (env) => operation(op, gauche(env), droite(env));
    }
    function somme() {
      let gauche = produit();
      while (vu("op", "+") || vu("op", "-") || vu("op", "~")) {
        const op = liste[p][1];
        p += 1;
        const a = gauche;
        const b = produit();
        gauche = (env) => operation(op, a(env), b(env));
      }
      return gauche;
    }
    function produit() {
      let gauche = moins();
      while (vu("op", "*") || vu("op", "/") || vu("op", "//") || vu("op", "%")) {
        const op = liste[p][1];
        p += 1;
        const a = gauche;
        const b = moins();
        gauche = (env) => operation(op, a(env), b(env));
      }
      return gauche;
    }
    function moins() {
      if (!vu("op", "-")) return filtree();
      p += 1;
      const dedans = moins();
      return (env) => {
        const v = dedans(env);
        return typeof v === "number" ? -v : null;
      };
    }
    // Une valeur suivie de ses filtres : `states('x') | float | round(1)`.
    function filtree() {
      let noeud = primaire();
      while (vu("|")) {
        p += 1;
        const nom = pris("nom");
        let args = [];
        if (vu("(")) {
          p += 1;
          args = arguments_();
        }
        const f = filtre(nom, args);
        const dedans = noeud;
        noeud = (env) => f(dedans(env));
      }
      return noeud;
    }
    function primaire() {
      const j = liste[p];
      if (j === undefined) illisible("valeur attendue");
      p += 1;
      if (j[0] === "texte" || j[0] === "nombre") return () => j[1];
      if (j[0] === "(") {
        const dedans = ternaire();
        pris(")");
        return dedans;
      }
      if (j[0] === "[") {
        const elements = [];
        if (vu("]")) p += 1;
        else {
          for (;;) {
            elements.push(ternaire());
            if (vu(",")) p += 1;
            else {
              pris("]");
              break;
            }
          }
        }
        return (env) => elements.map((e) => e(env));
      }
      if (j[0] !== "nom") illisible("valeur attendue");
      const nom = j[1];
      // Ce qui a déclenché : à l'heure dite, rien qu'on puisse dire d'avance.
      if (nom === "trigger") inconnu();
      if (nom === "now") return maintenant();
      if (nom === "states" && vu(".")) return entite();
      if (nom === "as_timestamp") inconnu();
      if (LITTERAUX.has(nom)) return () => LITTERAUX.get(nom);
      return fonction(nom);
    }
    // `now()`, puis `.hour`, `.weekday()`… : l'heure de l'instant regardé.
    function maintenant() {
      pris("(");
      pris(")");
      // `now()` seul porte le décalage horaire du hub : on ne s'y risque pas.
      if (!vu(".")) return inconnu;
      p += 1;
      const champ = pris("nom");
      if (champ === "weekday" || champ === "isoweekday") {
        pris("(");
        pris(")");
        // 0 le lundi (weekday), 1 le lundi (isoweekday).
        return (env) => ((env.quand.getDay() + 6) % 7) + (champ === "weekday" ? 0 : 1);
      }
      if (!Object.hasOwn(CHAMPS_HEURE, champ)) illisible(`now().${champ}`);
      return (env) => CHAMPS_HEURE[champ](env.quand);
    }
    const membre = () => {
      if (vu(".")) {
        p += 1;
        return pris("nom");
      }
      pris("[");
      const nom = pris("texte");
      pris("]");
      return nom;
    };
    // `states.sensor.x.state`, `.name`, `.attributes.nom`.
    function entite() {
      pris(".");
      const domaine = pris("nom");
      pris(".");
      const id = `${domaine}.${pris("nom")}`;
      if (!ENTITE.test(id)) illisible(id);
      pris(".");
      const champ = pris("nom");
      if (champ === "state") return (env) => env.etat(id)?.state ?? null;
      if (champ === "entity_id") return (env) => (env.etat(id) ? id : null);
      if (champ === "name") {
        return (env) => {
          const s = env.etat(id);
          if (!s) return null;
          return typeof s.attributes?.friendly_name === "string" ? s.attributes.friendly_name : id;
        };
      }
      if (champ === "attributes") {
        const nom = membre();
        return (env) => {
          const s = env.etat(id);
          return s && s.attributes && Object.hasOwn(s.attributes, nom) ? valeur(s.attributes[nom]) : null;
        };
      }
      // Quand l'état a changé : pas encore arrivé.
      if (champ === "last_changed" || champ === "last_updated") return inconnu;
      return illisible(`states.${id}.${champ}`);
    }
    // `states('…')`, `state_attr('…', '…')`, `is_state('…', '…')`.
    function fonction(nom) {
      pris("(");
      const args = arguments_();
      const id = args[0];
      const attendu = nom === "states" ? 1 : 2;
      if (!["states", "state_attr", "is_state"].includes(nom) || args.length !== attendu) illisible(`fonction ${nom}`);
      if (typeof id !== "string" || !ENTITE.test(id) || (attendu === 2 && typeof args[1] !== "string")) illisible(nom);
      if (nom === "states") return (env) => env.etat(id)?.state ?? "unknown";
      if (nom === "is_state") return (env) => env.etat(id)?.state === args[1];
      return (env) => {
        const s = env.etat(id);
        return s && s.attributes && Object.hasOwn(s.attributes, args[1]) ? valeur(s.attributes[args[1]]) : null;
      };
    }
    // Les arguments (la parenthèse est déjà lue) : des textes et des nombres.
    function arguments_() {
      const valeurs = [];
      if (vu(")")) {
        p += 1;
        return valeurs;
      }
      for (;;) {
        const j = liste[p];
        p += 1;
        if (j === undefined) illisible("argument attendu");
        if (j[0] === "texte" || j[0] === "nombre") valeurs.push(j[1]);
        else if (j[0] === "op" && j[1] === "-") valeurs.push(-pris("nombre"));
        else if (j[0] === "nom" && LITTERAUX.has(j[1])) valeurs.push(LITTERAUX.get(j[1]));
        else illisible("argument");
        if (vu(")")) {
          p += 1;
          return valeurs;
        }
        pris(",");
        if (valeurs.length > 3) illisible("trop d'arguments");
      }
    }

    const racine = ternaire();
    if (p < liste.length) illisible("suite inattendue");
    return racine;
  }

  /**
   * Un texte à modèles → (env) → sa valeur. Une seule expression donne une
   * valeur typée (un nombre, vrai ou faux), sinon un texte. Lève Illisible si
   * ce n'est pas un modèle que le hub accepte.
   */
  function modele(source) {
    if (typeof source !== "string" || source.includes("{%") || source.includes("{#") || !source.includes("{{")) return illisible("modèle");
    const parts = [];
    let reste = source;
    for (let debut = reste.indexOf("{{"); debut >= 0; debut = reste.indexOf("{{")) {
      if (debut > 0) parts.push(reste.slice(0, debut));
      const apres = reste.slice(debut + 2);
      const fin = apres.indexOf("}}");
      if (fin < 0) illisible("{{ sans }}");
      parts.push(expression(apres.slice(0, fin)));
      reste = apres.slice(fin + 2);
    }
    if (reste.includes("}}")) illisible("}} sans {{");
    if (reste !== "") parts.push(reste);
    if (parts.length === 1) {
      return (env) => {
        const v = parts[0](env);
        return typeof v === "number" || typeof v === "boolean" ? v : texte(v);
      };
    }
    return (env) => parts.map((x) => (typeof x === "string" ? x : texte(x(env)))).join("");
  }

  const OUI = new Set(["true", "on", "yes", "open", "home", "1"]);
  /** Le résultat d'un modèle vaut-il « vrai » ? Comme `is_true` du hub. */
  function estVrai(v) {
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v !== 0;
    return typeof v === "string" && OUI.has(v.trim().toLowerCase());
  }

  // Les modèles déjà lus (le programme est recalculé à chaque nouvelle du hub).
  const lus = new Map();
  function modeleLu(source) {
    if (lus.has(source)) return lus.get(source);
    let f = null;
    try {
      f = modele(source);
    } catch {
      f = null;
    }
    if (lus.size >= 200) lus.clear();
    lus.set(source, f);
    return f;
  }

  // ---------------------------------------------------------- L'agenda

  const estDate = (d) => Object.prototype.toString.call(d) === "[object Date]" && !Number.isNaN(d.getTime());
  const deux = (n) => String(n).padStart(2, "0");
  /** « 2026-12-02T06:00:00 », l'heure locale telle que le hub l'écrit. */
  const instant = (d) => `${d.getFullYear()}-${deux(d.getMonth() + 1)}-${deux(d.getDate())}T${deux(d.getHours())}:${deux(d.getMinutes())}:${deux(d.getSeconds())}`;

  /**
   * L'état qu'aura un agenda à l'instant `quand`, d'après les rendez-vous
   * qu'il publie (`attributes.events`) : « on » pendant un rendez-vous ; les
   * attributs décrivent le rendez-vous en cours, sinon le prochain (comme
   * `calendar_state` du hub). Null si rien ne le dit : plus aucun rendez-vous
   * publié à cette date, le suivant est peut-être au-delà de ce que le hub
   * publie.
   */
  function etatAgenda(attributs, quand) {
    const liste = attributs?.events;
    if (!estListe(liste) || !estDate(quand)) return null;
    const t = instant(quand);
    const bons = liste.filter((e) => e && typeof e.start === "string" && typeof e.end === "string");
    const enCours = bons.find((e) => e.start <= t && t < e.end);
    const montre = enCours ?? bons.find((e) => e.start > t);
    if (!montre) return null;
    return {
      state: enCours ? "on" : "off",
      attributes: {
        friendly_name: attributs.friendly_name,
        message: montre.summary,
        description: montre.description,
        all_day: montre.all_day,
        start_time: montre.start.replace("T", " "),
        end_time: montre.end.replace("T", " "),
        events: liste,
      },
    };
  }

  /**
   * De quoi lire les entités à l'instant `quand` : seuls les agendas se
   * prévoient ; toute autre entité lève Inconnu. `etat(id)` : l'état actuel.
   */
  function lecteur(etat, quand) {
    const vus = new Map();
    return (id) => {
      if (!vus.has(id)) {
        const s = typeof id === "string" && id.startsWith("calendar.") ? etat(id) : null;
        vus.set(id, s ? etatAgenda(s.attributes, quand) : null);
      }
      return vus.get(id) ?? inconnu();
    };
  }

  // ---------------------------------------------------------- Les conditions

  const JOURS = { sun: 0, dim: 0, mon: 1, lun: 1, tue: 2, mar: 2, wed: 3, mer: 3, thu: 4, jeu: 4, fri: 5, ven: 5, sat: 6, sam: 6 };
  const unOuPlus = (v) => (estListe(v) ? v : v === undefined || v === null ? [] : [v]);

  /** « 06:30 » ou « 06:30:00 » → des secondes ; undefined si ce n'est pas une heure. */
  function secondes(t) {
    const m = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(typeof t === "string" ? t : "");
    if (!m) return undefined;
    const [h, min, s] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
    return h > 23 || min > 59 || s > 59 ? undefined : h * 3600 + min * 60 + s;
  }

  // Trois réponses : vrai, faux, null (on ne sait pas). « et » : un faux
  // suffit ; « ou » : un vrai suffit ; sinon, un doute fait un doute.
  const toutes = (reponses) => (reponses.includes(false) ? false : reponses.includes(null) ? null : true);
  const aucune = (reponses) => (reponses.includes(true) ? false : reponses.includes(null) ? null : true);
  const uneAuMoins = (reponses) => (reponses.includes(true) ? true : reponses.includes(null) ? null : false);

  /** La valeur surveillée d'une condition `state` : l'état, ou un attribut. */
  function surveille(s, attribut) {
    if (!s) return undefined;
    if (attribut === undefined || attribut === null) return typeof s.state === "string" ? s.state : undefined;
    const v = s.attributes?.[attribut];
    if (v === undefined || v === null) return undefined;
    return typeof v === "string" ? v : JSON.stringify(v);
  }

  function condition(c, env) {
    const sous = () => {
      const liste = unOuPlus(c.conditions);
      return liste.length === 0 ? null : liste.map((x) => condition(x, env));
    };
    try {
      switch (c?.condition) {
        case "and": {
          const r = sous();
          return r && toutes(r);
        }
        case "or": {
          const r = sous();
          return r && uneAuMoins(r);
        }
        // Comme dans Home Assistant : vrai si aucune n'est vraie.
        case "not": {
          const r = sous();
          return r && aucune(r);
        }
        case "template": {
          const f = modeleLu(c.value_template);
          return f === null ? null : estVrai(f(env));
        }
        case "state": {
          const ids = unOuPlus(c.entity_id);
          const attendus = unOuPlus(c.state).map(String);
          if (ids.length === 0 || attendus.length === 0) return null;
          return toutes(ids.map((id) => {
            try {
              const v = surveille(env.etat(id), c.attribute);
              return v !== undefined && attendus.includes(v);
            } catch (e) {
              if (e instanceof Inconnu) return null;
              throw e;
            }
          }));
        }
        case "time": {
          const apres = c.after === undefined ? null : secondes(c.after);
          const avant = c.before === undefined ? null : secondes(c.before);
          const jours = unOuPlus(c.weekday).map((j) => (typeof j === "string" && Object.hasOwn(JOURS, j) ? JOURS[j] : undefined));
          if (apres === undefined || avant === undefined || jours.includes(undefined)) return null;
          if (apres === null && avant === null && jours.length === 0) return null;
          const t = env.quand.getHours() * 3600 + env.quand.getMinutes() * 60 + env.quand.getSeconds();
          // Une plage qui passe minuit : « après 22 h ou avant 6 h ».
          const dansLesHeures = apres !== null && avant !== null && apres > avant
            ? t >= apres || t < avant
            : (apres === null || t >= apres) && (avant === null || t < avant);
          return dansLesHeures && (jours.length === 0 || jours.includes(env.quand.getDay()));
        }
        // Le soleil, un nombre, le déclencheur, une condition inconnue.
        default:
          return null;
      }
    } catch {
      return null;
    }
  }

  /**
   * Les conditions d'une automatisation passeront-elles à l'instant `quand` ?
   * true, false, ou null si on ne peut pas le dire. `etat(id)` rend l'état
   * actuel d'une entité (avec ses attributs), ou rien.
   */
  function conditions(liste, { quand, etat } = {}) {
    if (!estDate(quand) || typeof etat !== "function") return null;
    const env = { quand, etat: lecteur(etat, quand) };
    return toutes(unOuPlus(liste).map((c) => condition(c, env)));
  }

  /** Pour les essais : la valeur d'un modèle, avec des états donnés tels quels. */
  function rendre(source, { etat = () => undefined, quand = new Date() } = {}) {
    return modele(source)({ etat, quand });
  }

  return { conditions, etatAgenda, rendre, estVrai, Inconnu, Illisible };
})();
