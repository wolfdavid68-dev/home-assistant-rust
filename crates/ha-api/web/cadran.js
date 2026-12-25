// Apparence « Cadran » : la maison au centre de sa journée.
// Un anneau de 24 heures posé au sol autour de la maison ; la lumière de tout l'écran suit l'heure regardée.
// Le moteur ne connaît que D (l'état du hub mis en forme par cadran-donnees.js) et passe toute action
// par hote.ordres. Le DOM se construit avec un petit constructeur de gabarits étiquetés (h`…`) :
// les parties fixes sont analysées une fois, les valeurs ne deviennent jamais du balisage
// (nœud de texte, setAttribute, style par le CSSOM). Seul nom global : cadranMoteur.
const cadranMoteur = (() => {
  "use strict";

  // ---------- le constructeur de gabarits ----------
  const NS = "http://www.w3.org/2000/svg";
  const VIDES = new Set(["area", "br", "col", "hr", "img", "input", "link", "meta", "source", "wbr"]);
  const MARQUE = "\u0001"; // la place d'une valeur dans le gabarit assemblé
  const plans = new WeakMap();

  // Les parties fixes d'un gabarit → un plan : { kids } ; élément { tag, svg, attrs: [{ nom, parts }], sprd, kids },
  // texte = chaîne, valeur = numéro du trou. Gabarits bien formés seulement (ce fichier les écrit tous).
  function analyser(strings, svg = false) {
    const src = strings.join(MARQUE), racine = { kids: [], svg }, pile = [racine];
    let i = 0, trou = 0;
    const decoupe = (s) => { const out = []; s.split(MARQUE).forEach((x, k) => { if (k) out.push(trou++); if (x) out.push(x); }); return out; };
    const espace = (c) => c === " " || c === "\n" || c === "\t" || c === "\r";
    while (i < src.length) {
      if (src[i] === "<") {
        if (src[i + 1] === "/") {
          const f = src.indexOf(">", i), nom = src.slice(i + 2, f).trim(), n = pile.pop();
          if (!n || n.tag !== nom) throw new Error(`gabarit : </${nom}> ferme <${n && n.tag}>`);
          i = f + 1; continue;
        }
        let j = i + 1;
        while (j < src.length && /[\w-]/.test(src[j])) j++;
        const tag = src.slice(i + 1, j), parent = pile[pile.length - 1];
        if (!tag) throw new Error("gabarit : balise sans nom");
        const el = { tag, svg: tag === "svg" || !!parent.svg, attrs: [], sprd: [], kids: [] };
        i = j;
        let ferme = false;
        for (;;) {
          while (espace(src[i])) i++;
          if (i >= src.length) throw new Error(`gabarit : <${tag} non fermée`);
          if (src[i] === ">") { i++; break; }
          if (src[i] === "/" && src[i + 1] === ">") { i += 2; ferme = true; break; }
          if (src[i] === MARQUE) { el.sprd.push(trou++); i++; continue; }
          let k = i;
          while (k < src.length && !espace(src[k]) && src[k] !== "=" && src[k] !== ">" && src[k] !== "/") k++;
          const nom = src.slice(i, k);
          i = k;
          let parts = [];
          if (src[i] === "=") {
            i++;
            const q = src[i];
            if (q === '"' || q === "'") { const f = src.indexOf(q, i + 1); parts = decoupe(src.slice(i + 1, f)); i = f + 1; }
            else if (src[i] === MARQUE) { parts = [trou++]; i++; }
            else throw new Error(`gabarit : valeur de ${nom} sans guillemets`);
          }
          el.attrs.push({ nom, parts });
        }
        parent.kids.push(el);
        if (!ferme && !VIDES.has(tag)) pile.push(el);
        continue;
      }
      let f = src.indexOf("<", i);
      if (f < 0) f = src.length;
      // l'indentation du gabarit (un blanc avec un retour à la ligne) devient une espace, comme à l'écran
      const brut = src.slice(i, f).replace(/\s*\n\s*/g, " ");
      i = f;
      pile[pile.length - 1].kids.push(...decoupe(brut));
    }
    if (pile.length > 1) throw new Error(`gabarit : <${pile[pile.length - 1].tag}> non fermée`);
    // les blancs du bord du gabarit ne comptent pas
    const k = racine.kids;
    while (typeof k[0] === "string" && !k[0].trim()) k.shift();
    while (typeof k[k.length - 1] === "string" && !k[k.length - 1].trim()) k.pop();
    return racine;
  }

  function inserer(parent, v) {
    if (v == null || v === false || v === true || v === "") return;
    if (Array.isArray(v)) { for (const x of v) inserer(parent, x); return; }
    if (typeof v === "object" && typeof v.nodeType === "number") { parent.appendChild(v); return; }
    parent.appendChild(document.createTextNode(String(v)));
  }
  function poserAttr(e, nom, v) {
    if (nom === "style") e.style.cssText = v; // la politique de sécurité ignore un attribut style posé par setAttribute
    else e.setAttribute(nom, v);
  }
  function batir(n, vals, parent) {
    if (typeof n === "string") { parent.appendChild(document.createTextNode(n)); return; }
    if (typeof n === "number") { inserer(parent, vals[n]); return; }
    const e = n.svg ? document.createElementNS(NS, n.tag) : document.createElement(n.tag);
    for (const { nom, parts } of n.attrs) {
      if (!parts.length) { poserAttr(e, nom, ""); continue; }
      if (parts.length === 1 && typeof parts[0] === "number") {
        const v = vals[parts[0]];
        if (v != null) poserAttr(e, nom, String(v)); // null ou undefined : pas d'attribut ; false s'écrit « false » (aria-pressed)
        continue;
      }
      poserAttr(e, nom, parts.map((x) => (typeof x === "number" ? (vals[x] == null || vals[x] === false ? "" : String(vals[x])) : x)).join(""));
    }
    // ${{ disabled: !actif, hidden: … }} : true = présent, false ou null = absent
    for (const s of n.sprd) {
      const o = vals[s];
      if (!o) continue;
      for (const [nom, v] of Object.entries(o)) {
        if (v == null || v === false) continue;
        poserAttr(e, nom, v === true ? "" : String(v));
      }
    }
    for (const k of n.kids) batir(k, vals, e);
    parent.appendChild(e);
  }
  // Un seul élément racine → cet élément ; sinon un fragment.
  function gabarit_(strings, vals, svg) {
    let plan = plans.get(strings);
    if (!plan) { plan = analyser(strings, svg); plans.set(strings, plan); }
    const f = document.createDocumentFragment();
    for (const k of plan.kids) batir(k, vals, f);
    return f.childNodes.length === 1 ? f.firstChild : f;
  }
  const h = (strings, ...vals) => gabarit_(strings, vals, false);
  // Un morceau de dessin, destiné à l'intérieur d'un <svg> : tout y est créé dans l'espace de noms SVG.
  const sg = (strings, ...vals) => gabarit_(strings, vals, true);
  const traces = (n) => {
    const liste = (typeof CADRAN_ICONES === "object" && CADRAN_ICONES[n]) || [];
    return liste.map((d) => { const p = document.createElementNS(NS, "path"); p.setAttribute("d", d); return p; });
  };
  const ic = (n) => h`<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${traces(n)}</svg>`;

  // ---------- petits outils ----------
  const nb = (x, d = 1) => (Math.round(x * 10 ** d) / 10 ** d).toString().replace(".", ",").replace("-", "−");
  const deg = (x) => `${nb(x)}°`;
  const pc = (t) => `${(t / 24 * 100).toFixed(3)}%`;
  const hm = (t) => { const m = Math.round(t * 60); return [Math.floor(m / 60) % 24, m % 60]; };
  const horloge = (t) => { const [a, b] = hm(t); return `${a}:${String(b).padStart(2, "0")}`; };
  const heure = (t) => { const [a, b] = hm(t); return a === 0 && b === 0 ? "minuit" : `${a} h${b ? " " + String(b).padStart(2, "0") : ""}`; };
  const duree = (t) => { const [a, b] = hm(t); return `${a} h${b ? " " + String(b).padStart(2, "0") : ""}`; };
  const pluriel = (n, mot) => `${n} ${mot}${n > 1 ? "s" : ""}`;
  const borne = (x, a, b) => Math.min(b, Math.max(a, x));
  const majuscule = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const liste = (mots) => (mots.length < 2 ? mots.join("") : `${mots.slice(0, -1).join(", ")} et ${mots[mots.length - 1]}`);
  const sansUrl = (u) => String(u).replace(/["\\\n\r]/g, "");
  const lisse = (a, b, x) => { x = borne((x - a) / (b - a), 0, 1); return x * x * (3 - 2 * x); };

  // ---------- l'état ----------
  let D = null; // la copie locale de l'état du hub (les ordres la modifient tout de suite)
  const S = { ecran: "accueil", vue: null, jour: 0, apercu: null, piece: null, inc: null, spi: 0, vient: null, railDe: null, railVers: null, vus: new Set(), sonnette: null };

  // ---------- les extensions ----------
  // Les autres fichiers cadran-*.js (page Énergie, veille, incrustations…) s'ajoutent au moteur par
  // cadranMoteur.etendre(nom, fabrique) : la fabrique reçoit les outils du moteur et rend ses crochets,
  // tous facultatifs :
  //   ecrans: { id: () => contenu }      une page entière (S.ecran === id), comme pageChauffage()
  //   incs: { id: () => feuille | null } une incrustation (S.inc === id) ; null = rien à montrer, elle se referme
  //   normaliser(out, brut)              complète D (ce qui est inconnu reste null ou vide)
  //   clic(d, b, ev)                     vrai = pris, le moteur redessine ; "fait" = pris, sans redessiner
  //   changement(nom, args)              (d) => … : l'effet immédiat d'un de ses ordres sur D
  //   curseurs: { genre: { regler(c, v), ordre(genre, v), glisse(ev, c), vertical } }  pour [data-c="genre"] ou "genre:…"
  //   clavier(ev)                        vrai = pris
  //   entrees(ou) → nœud | null ; lien(ou, x) → attributs | null (voir plus bas) ; ou = "chauffage" : sur la page Chauffage
  //   evenements(avant), apresRendu(), maj(), monter(), demonter()
  const EXT = [];
  const chez = (quoi, id) => { for (const e of EXT) { if (e[quoi] && typeof e[quoi][id] === "function") return e[quoi][id]; } return null; };
  const ecranPlus = (id) => chez("ecrans", id);
  const incPlus = (id) => chez("incs", id);
  const curseurPlus = (genre) => { const g = String(genre).split(":")[0]; for (const e of EXT) { if (e.curseurs && e.curseurs[g]) return e.curseurs[g]; } return null; };
  const partout = (crochet, ...args) => { for (const e of EXT) { if (typeof e[crochet] === "function") { try { e[crochet](...args); } catch (err) { console.error("cadran : extension", e.nom, err); } } } };
  // Les entrées d'une extension à une place de l'accueil (ou = "hg", "bd", "legende" : dans le menu ; "rail"),
  // et ce qui rend touchable un élément qui dit déjà la chose (lien(ou, x) → attributs du bouton, ou null).
  const entrees = (ou) => EXT.map((e) => { if (typeof e.entrees !== "function") return null; try { return e.entrees(ou); } catch (err) { console.error("cadran : extension", e.nom, err); return null; } });
  const lien = (ou, x) => premier("lien", ou, x);
  const premier = (crochet, ...args) => { for (const e of EXT) { if (typeof e[crochet] === "function") { try { const r = e[crochet](...args); if (r) return r; } catch (err) { console.error("cadran : extension", e.nom, err); } } } return null; };

  // D tel que le moteur le lit : rien ne manque, ce qui est inconnu est vide.
  function normaliser(d) {
    d = d && typeof d === "object" ? d : {};
    const tab = (x) => (Array.isArray(x) ? x : []);
    const jours = tab(d.jours).filter(Boolean).map((j) => ({ court: "", plein: "", long: "", date: "", ic: "cloud", min: null, max: null, temps: "", gris: false, soleil: null, chauffage: null, poste: false, ...j, rdv: tab(j.rdv) }));
    if (!jours.length) jours.push({ court: "Aujourd'hui", plein: d.date || "", long: "aujourd'hui", date: "", ic: "cloud", min: null, max: null, temps: "", gris: false, soleil: null, chauffage: null, poste: false, rdv: [] });
    const out = {
      maintenant: Number.isFinite(d.maintenant) ? d.maintenant : 12,
      date: d.date || "", prenom: d.prenom || "", dehors: d.dehors || null, jours,
      plusTard: tab(d.plusTard),
      pieces: tab(d.pieces).map((p) => ({ genre: "fenetre", temp: null, note: "", ...p, lampes: tab(p.lampes), volets: tab(p.volets) })),
      zones: tab(d.zones), eau: d.eau || null, pac: d.pac || null, musique: d.musique || null,
      service: tab(d.service).slice(0, 5), avis: d.avis || null, notices: d.notices || 0,
      mot: d.mot || null, sonnette: d.sonnette || null, peut: d.peut || {},
    };
    for (const e of EXT) { if (e.normaliser) { try { e.normaliser(out, d); } catch (err) { console.error("cadran : extension", e.nom, err); } } }
    return out;
  }
  // L'heure et la position du morceau changent sans cesse : elles ne comptent pas, leur affichage suit à part.
  const signature = (d) => JSON.stringify({ ...d, maintenant: 0, musique: d.musique && { ...d.musique, fait: 0 } });

  const allumees = (p) => p.lampes.filter((l) => l.niveau > 0).length;
  const totalAllumees = () => D.pieces.reduce((s, p) => s + allumees(p), 0);
  const niveauDe = (p) => { const on = p.lampes.filter((l) => l.niveau > 0); return on.length ? Math.round(on.reduce((a, l) => a + l.niveau, 0) / on.length) : 0; };
  // La hauteur des volets d'une pièce (moyenne de ceux qu'on connaît) ; null sans volet ou si aucun n'est connu.
  const voletDe = (p) => { const k = p.volets.filter((v) => v.pos != null); return k.length ? Math.round(k.reduce((a, v) => a + v.pos, 0) / k.length) : null; };
  const voletsOuverts = () => D.pieces.reduce((s, p) => s + p.volets.filter((v) => v.pos > 0).length, 0);
  // Ce qu'il reste à ouvrir : tout volet qui n'est pas grand ouvert (un volet dont on ignore la hauteur ne compte pas).
  const voletsAOuvrir = () => D.pieces.reduce((s, p) => s + p.volets.filter((v) => v.pos != null && v.pos < 100).length, 0);
  const voletsFermes = () => D.pieces.reduce((s, p) => s + p.volets.filter((v) => v.pos === 0).length, 0);
  // Tous les volets de la maison, d'un coup d'œil : ce qu'on en dit, et ce qu'il reste à faire dans chaque sens.
  // Un volet dont on ignore la hauteur laisse les deux touches actives : on ne sait pas ce qui est déjà fait.
  const tousVolets = () => {
    const tous = D.pieces.flatMap((p) => p.volets), t = tous.length, connus = tous.filter((x) => x.pos != null).length;
    const v = voletsOuverts(), o = voletsAOuvrir(), su = connus === t;
    const dit = !connus ? "" : su && o === 0 ? (t > 1 ? "tous ouverts" : "ouvert") : su && v === 0 ? (t > 1 ? "tous fermés" : "fermé")
      : v === connus && o > 0 ? `${o} à demi` : `${v} sur ${t} ${v > 1 ? "ouverts" : "ouvert"}`;
    return { dit, ouvrir: t > 0 && !(su && o === 0), fermer: t > 0 && !(su && v === 0) };
  };
  const aDesVolets = () => D.pieces.some((p) => p.volets.length);
  const reglable = (p) => p.volets.some((v) => v.reglable);
  const variable = (p) => p.lampes.some((l) => l.variable);
  const jour = () => D.jours[S.jour] || D.jours[0];
  const instant = () => (S.apercu != null ? S.apercu : S.jour === 0 ? D.maintenant : 13);
  const enDirect = () => S.jour === 0 && S.apercu == null;
  const SOLEIL = [7, 7.6, 17.4, 18]; // seulement pour les calculs quand le hub ne connaît pas le soleil du jour
  const soleil = (j) => j.soleil || SOLEIL;
  function moment(j, t) {
    const [aube, lever, coucher, crep] = soleil(j);
    if (t < aube || t > crep) return "nuit";
    if (t < lever + 0.6 || t > coucher - 0.6) return "crepuscule";
    return "jour";
  }
  const segA = (l, t) => l.find(([a, b]) => t >= a && t < b) || l[l.length - 1];
  const nomChauffe = (k) => ({ "f-eco": "éco", "f-confort": "confort" }[k] || String(k).replace(/^f-/, ""));
  const confortDe = (j) => (j.chauffage || []).reduce((t, [a, b, k]) => t + (k === "f-confort" ? b - a : 0), 0);
  const rdvHoraires = (j) => j.rdv.filter((r) => !r[3]);
  const motActif = () => !!(D.mot && D.mot.cle != null && !S.vus.has(D.mot.cle));
  // Le ciel d'un jour, pour la feuille de style : pluie, brouillard ou givre.
  function ambiance(j) {
    const t = j.temps || "";
    if (/pluie|averses|orage|grele/.test(t)) return "pluie";
    if (t === "brouillard") return "brouillard";
    if (t === "neige" || (j.min != null && j.min <= 0)) return "givre";
    return "";
  }

  // ---------- la fenêtre d'une pièce : un châssis en relief, une vitre que la lampe éclaire, un volet à lames ----------
  function fen(p) {
    const on = allumees(p) > 0, op = `opacity:${on ? (0.5 + niveauDe(p) / 200).toFixed(2) : 0}`;
    let dedans;
    if (p.genre === "porte") dedans = sg`<rect class="cadre" x="5" y="1.5" width="30" height="44" rx="6"/><rect class="battant" x="8.5" y="5" width="23" height="40.5" rx="2.5"/>
      <rect class="verre" x="12" y="8.5" width="16" height="17" rx="2.5"/><rect class="lueur" style="${op}" x="12" y="8.5" width="16" height="17" rx="2.5"/>
      <path class="reflet" d="M12 19 20 8.5h5L12 25.5Z"/><path class="croisee" d="M20 8.5v17"/>
      <rect class="moulure" x="12" y="30" width="16" height="11" rx="2"/><circle class="poignee" cx="28.2" cy="27.8" r="1.5"/><rect class="appui" x="1.5" y="43.5" width="37" height="3.75" rx="1.85"/>`;
    else if (p.genre === "hublot") dedans = sg`<circle class="cadre" cx="20" cy="24" r="18.5"/><circle class="verre" cx="20" cy="24" r="14"/><circle class="lueur" style="${op}" cx="20" cy="24" r="14"/>
      <path class="reflet" d="M7 21a14 14 0 0 1 12.5-11L8 30a14 14 0 0 1-1-9Z"/><path class="croisee" d="M20 10v28M6 24h28"/>`;
    else if (p.genre === "lucarne") dedans = sg`<path class="cadre" stroke-linejoin="round" d="M20 2.2 38 19v21.5a5 5 0 0 1-5 5H7a5 5 0 0 1-5-5V19Z"/>
      <path class="verre" stroke-linejoin="round" d="M20 8.6 33.5 21v18a2 2 0 0 1-2 2h-23a2 2 0 0 1-2-2V21Z"/><path class="lueur" style="${op}" stroke-linejoin="round" d="M20 8.6 33.5 21v18a2 2 0 0 1-2 2h-23a2 2 0 0 1-2-2V21Z"/>
      <path class="reflet" d="M6.5 27 20 8.6l5 4.6L6.5 37Z"/><path class="croisee" d="M20 9v32"/>`;
    else if (p.genre === "machine") dedans = sg`<rect class="cadre" x="4" y="3" width="32" height="42" rx="6"/><path class="croisee fine" d="M4 12.5h32"/><circle class="poignee" cx="9.5" cy="7.8" r="1.3"/><circle class="poignee" cx="14" cy="7.8" r="1.3"/>
      <circle class="verre" cx="20" cy="28.5" r="10"/><path class="reflet" d="M11 26a9.5 9.5 0 0 1 8-7l-7.5 12a9.5 9.5 0 0 1-.5-5Z"/>`;
    else {
      const v = voletDe(p), haut = +(35 * (100 - (v ?? 100)) / 100).toFixed(1), bas = (5.5 + haut).toFixed(1);
      const volet = haut > 3 ? sg`<rect class="volet" x="6" y="5.5" width="28" height="${haut}" rx="${haut > 33 ? 3 : 1.5}"/>${on ? sg`<rect class="fentes" x="6" y="5.5" width="28" height="${haut}"/>` : null}<rect class="barre" x="6" y="${(5.5 + haut - 2.6).toFixed(1)}" width="28" height="2.6" rx="1.3"/>${haut < 33 ? sg`<path class="portee" d="${`M6 ${bas}h28v2.4H6Z`}"/>` : null}` : null;
      dedans = sg`<rect class="cadre" x="2" y="1.5" width="36" height="43" rx="7"/><rect class="verre" x="6" y="5.5" width="28" height="35" rx="3"/><rect class="lueur" style="${op}" x="6" y="5.5" width="28" height="35" rx="3"/>
        <path class="reflet" d="M6 25 21 5.5h7L6 34Z"/><path class="croisee" d="M20 5.5v35M6 23h28"/>${volet}<rect class="appui" x="0.75" y="43" width="38.5" height="4.25" rx="2.1"/>`;
    }
    return h`<svg class="${`fen${on ? " on" : ""}${p.genre && p.genre !== "fenetre" ? " " + p.genre : ""}`}" viewBox="0 0 40 48" aria-hidden="true">${dedans}</svg>`;
  }
  function etatPiece(p, long) {
    const n = allumees(p), t = p.lampes.length, niveau = niveauDe(p), v = voletDe(p), plusieurs = p.volets.length > 1;
    let s = t === 0 ? "" : n === 0 ? "éteint" : n === t ? (long ? `${pluriel(n, "lampe")} à ${niveau} %` : pluriel(n, "lampe")) : `${n} sur ${t} ${long ? `à ${niveau} %` : "allumées"}`;
    if (long && v != null) s += `${s ? ", " : ""}${plusieurs ? "volets" : "volet"} ${v === 0 ? `fermé${plusieurs ? "s" : ""}` : v === 100 ? `ouvert${plusieurs ? "s" : ""}` : `à ${v} %`}`;
    if (p.note && (long || t === 0)) s += (s ? ", " : "") + p.note;
    return majuscule(s);
  }
  function vitre(p) {
    const on = allumees(p) > 0;
    return h`<button class="${`fenetre-vitre${S.vient === p.id ? " vient" : ""}`}" style="${`--n:${(niveauDe(p) / 100).toFixed(2)}`}" data-bascule="${p.id}" aria-pressed="${on}" aria-label="${`${p.nom} : ${on ? "éteindre" : "allumer"} les lampes`}" ${{ disabled: !p.lampes.length }}>${fen(p)}</button>`;
  }
  function fenetre(p) {
    const on = allumees(p) > 0, signale = motActif() && D.mot.piece === p.id;
    if (signale) return h`<div class="fenetre signale">${vitre(p)}<button class="fenetre-mots" data-ouvrir="${p.id}" aria-label="${`${p.nom}. ${D.mot.titre || ""}`}"><span class="fenetre-nom">${p.nom}</span><span class="fenetre-etat n">${String(D.mot.titre || "").replace(/\.$/, "")}</span></button></div>`;
    return h`<div class="${`fenetre${on ? " allumee" : ""}`}">${vitre(p)}<button class="fenetre-mots" data-ouvrir="${p.id}" aria-label="${`${p.nom}. ${etatPiece(p, true)}. Ouvrir la pièce.`}"><span class="fenetre-nom">${p.nom}</span><span class="fenetre-etat n">${etatPiece(p)}</span></button></div>`;
  }

  // ---------- les phrases ----------
  function phrase() {
    const t = D.maintenant, n = totalAllumees(), v = voletsOuverts(), lampes = D.pieces.some((p) => p.lampes.length);
    const salut = t < 5 ? "Bonne nuit" : t < 18 ? "Bonjour" : "Bonsoir";
    const parts = [];
    if (lampes) parts.push(n === 0 ? "tout est éteint" : `${pluriel(n, "lampe")} ${n > 1 ? "sont allumées" : "est allumée"}`);
    if (aDesVolets() && D.pieces.some((p) => voletDe(p) != null)) parts.push(v === 0 ? "les volets sont fermés" : `${pluriel(v, "volet")} ${v > 1 ? "sont" : "est"} encore ${v > 1 ? "ouverts" : "ouvert"}`);
    const debut = D.dehors && D.dehors.gel ? "Il gèle dehors" : "Tout est calme";
    return `${salut}${D.prenom ? " " + D.prenom : ""}. ${debut}${parts.length ? ", " + liste(parts) : ""}.`;
  }
  const enCours = (j, t) => rdvHoraires(j).filter(([a, b]) => t >= a && t < b);
  function recit() {
    const j = jour(), t = instant();
    if (S.inc === "sonnette" && D.sonnette) {
      const reste = Math.max(0, Math.round(restantSonnette()));
      return { sur: "à l'instant", neuf: true, titre: "On sonne à la porte.", sous: `Sans réponse, la maison revient dans ${reste > 90 ? pluriel(Math.round(reste / 60), "minute") : pluriel(reste, "seconde")}.` };
    }
    if (motActif() && enDirect()) return { sur: "à l'instant", neuf: true, titre: D.mot.titre || "", sous: D.mot.sous || "", vu: true };
    if (enDirect()) {
      const suite = j.chauffage && j.chauffage.find(([a]) => a > t), rdv = enCours(j, t), entiers = j.rdv.filter((r) => r[3]).map((r) => r[2]);
      const sous = [
        rdv.length ? `En ce moment : ${rdv.map((r) => `${r[2]} jusqu'à ${heure(r[1])}`).join(", ")}.` : "",
        entiers.length ? `Aujourd'hui : ${entiers.join(", ")}.` : "",
        suite ? `Ensuite, chauffage en ${nomChauffe(suite[2])} à ${heure(suite[0])}.` : "",
      ].filter(Boolean).join(" ");
      return { sur: D.date, titre: phrase(), sous };
    }
    const c = j.chauffage && segA(j.chauffage, t), rdv = enCours(j, t);
    const quoi = rdv.length ? rdv.map((r) => `${r[2]} jusqu'à ${heure(r[1])}`).join(", ") + ". " : "";
    const titre = `${quoi}${c ? `Chauffage en ${nomChauffe(c[2])}.` : ""}`.trim() || "Rien de prévu à cette heure-là.";
    return {
      sur: `Aperçu, ${j.plein || j.court}`, titre,
      sous: j.min != null && j.max != null ? `Il fera entre ${nb(j.min, 0)}° et ${nb(j.max, 0)}° ce jour-là.` : "",
    };
  }
  const sousDe = (r) => [r.sous, r.vu ? h`<button class="btn mot-vu" data-mot-vu>${ic("check")}C'est vu</button>` : null];

  // ---------- chauffage ----------
  const ECH = [14, 24];
  const pasDe = (z) => z.pas || 0.5;
  const bornesDe = (z) => [z.min ?? 7, z.max ?? 30];
  const surRegle = (x) => `${borne((x - ECH[0]) / (ECH[1] - ECH[0]) * 100, 0, 100)}%`;
  const pas = (z) => h`<div class="pas"><button class="btn" data-pas="${`${z.id}:-1`}" aria-label="${`${z.nom} : baisser la consigne`}">${ic("minus")}</button><output class="n" aria-label="Consigne">${deg(z.consigne)}</output><button class="btn" data-pas="${`${z.id}:1`}" aria-label="${`${z.nom} : monter la consigne`}">${ic("plus")}</button></div>`;
  const enChauffe = () => !!(D.pac && D.pac.etat === "chauffage");

  // ---------- en-tête, rail ----------
  const PAGES = [["accueil", "Maison", "home"], ["chauffage", "Chauffage", "flame"], ["agenda", "Agenda", "calendar"], ["musique", "Musique", "music"], ["energie", "Énergie", "bolt"], ["tout", "Toute la maison", "layout-grid"]];
  const versPage = (id) => (id === "tout" || (id === "energie" && !ecranPlus(id)) ? { "data-ouvre": id } : { "data-aller": id });
  const cloche = (cls) => h`<button class="${cls}" data-ouvre="avis" aria-label="${D.notices ? pluriel(D.notices, "notification") : "Notifications"}" title="Notifications">${ic("bell")}${D.notices ? h`<b>${D.notices}</b>` : null}</button>`;
  function tete(titre) {
    return h`<header class="tete">
      <div class="horloge" aria-label="${`Il est ${heure(D.maintenant)}`}">${horloge(D.maintenant)}</div>
      <div class="tete-mots"><div class="tete-date">${D.date}</div><h1 class="page-titre">${titre}</h1></div>
      ${outils()}
    </header>`;
  }
  const outils = () => h`<div class="tete-outils">
      ${D.peut.voix ? h`<button class="btn btn-rond" data-ouvre="voix" aria-label="Parler à la maison">${ic("microphone")}</button>` : null}
      ${cloche("btn btn-rond compte")}
      <button class="btn btn-rond" data-inc="menu" aria-label="Le menu" aria-expanded="${S.inc === "menu"}">${ic("layout-grid")}</button></div>`;
  function rail(courant) {
    const i = PAGES.findIndex((p) => p[0] === courant), de = S.railDe == null || S.railDe < 0 ? i : S.railDe;
    S.railVers = i;
    return h`<nav class="rail" aria-label="Pages">
      ${i < 0 ? null : h`<i class="rail-ici" style="${`--i:${i};--de:${de}`}"></i>`}
      ${PAGES.map(([id, nom, icone]) => h`<button ${versPage(id)} aria-label="${nom}" title="${nom}" aria-current="${id === courant ? "page" : null}">${ic(icone)}</button>`)}
      <span class="rail-trait"></span>
      ${cloche("compte")}
      <button data-ouvre="reglages" aria-label="Réglages" title="Réglages">${ic("settings")}</button>
      ${entrees("rail")}
      ${D.peut.voix ? h`<button class="rail-voix" data-ouvre="voix" aria-label="Parler à la maison" title="Parler à la maison">${ic("microphone")}</button>` : null}
    </nav>`;
  }
  const bas = (courant) => h`<nav class="bas" aria-label="Pages">${PAGES.slice(0, 5).map(([id, nom, icone]) => h`<button ${versPage(id)} aria-current="${id === courant ? "page" : null}">${ic(icone)}${nom}</button>`)}</nav>`;

  // ---------- la lumière de l'heure ----------
  // Le fond de toute l'interface suit le soleil : nuit, crépuscule (côté sombre), aube claire, plein jour.
  // On ne s'arrête jamais sur un gris moyen : sous 0,5 l'interface est sombre, au-dessus elle est claire.
  const LUM = {
    nuit: { a: [0.155, 0.022, 262], b: [0.2, 0.03, 268], h: [0.275, 0.045, 262] },
    soir: { a: [0.26, 0.07, 295], b: [0.33, 0.09, 35], h: [0.385, 0.1, 50] },
    aube: { a: [0.84, 0.045, 250], b: [0.9, 0.05, 70], h: [0.95, 0.04, 85] },
    jour: { a: [0.895, 0.022, 240], b: [0.93, 0.008, 95], h: [0.975, 0.008, 95] },
    gris: { a: [0.86, 0.008, 250], b: [0.9, 0.005, 250], h: [0.94, 0.004, 250] },
  };
  function clarte(j, t) {
    if (!j.soleil) return 1;
    // la bascule sombre → clair tombe au moment où le dessin de la maison passe au jour (voir moment())
    const [aube, lever, coucher, crep] = j.soleil, m = lever + 0.6, s = coucher - 0.6;
    if (t < m) return 0.5 * lisse(aube - 0.5, m, t);
    if (t > s) return 0.5 * (1 - lisse(s, crep + 0.5, t));
    return 0.5 + 0.5 * Math.min(lisse(m, m + 1, t), 1 - lisse(s - 1, s, t));
  }
  // Mélange en coordonnées a/b (oklab) : pas de détour par le rose entre un ton chaud et un gris bleuté.
  const melange = (p, q, x) => { const ab = ([l, c, t]) => [l, c * Math.cos(t * Math.PI / 180), c * Math.sin(t * Math.PI / 180)], A = ab(p), B = ab(q); return `oklab(${A.map((v, i) => (v + (B[i] - v) * x).toFixed(4)).join(" ")})`; };
  const themeVoulu = () => { try { const t = hote.theme && hote.theme(); return t === "clair" || t === "sombre" ? t : "auto"; } catch { return "auto"; } };
  const regardeLHeure = () => S.ecran === "accueil" || S.ecran === "piece";
  function eclairer() {
    const j = jour(), t = regardeLHeure() ? instant() : D.maintenant, theme = themeVoulu();
    const k = theme === "clair" ? 1 : theme === "sombre" ? 0 : clarte(regardeLHeure() ? j : D.jours[0], t);
    const sombre = k < 0.5, de = sombre ? LUM.nuit : LUM.aube, vers = sombre ? LUM.soir : j.gris ? LUM.gris : LUM.jour, x = sombre ? k / 0.5 : (k - 0.5) / 0.5;
    racine.dataset.theme = sombre ? "sombre" : "clair";
    racine.style.setProperty("--fond-a", melange(de.a, vers.a, x));
    racine.style.setProperty("--fond-b", melange(de.b, vers.b, x));
    racine.style.setProperty("--halo", melange(de.h, vers.h, x));
    const jc = regardeLHeure() ? j : D.jours[0];
    if (ciel) {
      ciel.dataset.temps = ambiance(jc);
      ciel.style.setProperty("--nuit", jc.gris ? 0 : borne(1 - k / 0.42, 0, 1).toFixed(2));
    }
  }

  // ---------- le cadran ----------
  // Un anneau de 24 heures posé au sol autour de la maison : minuit devant, midi derrière, le soleil passe de gauche à droite.
  const K = 0.52, R_CIEL = 469, R_CHAUFFE = 434, R_AGENDA = 401;
  const pos = (t, r) => { const a = t / 24 * 2 * Math.PI; return [-r * Math.sin(a), K * r * Math.cos(a)]; };
  const xy = (t, r) => pos(t, r).map((v) => v.toFixed(1));
  const JEU = 0.07;
  // Les morceaux d'arcs d'une liste [début, fin, genre] : aujourd'hui, ce qui est déjà passé s'efface.
  function morceaux(l, n, i0 = 0) {
    return l.flatMap(([a, b, k], i) => (a < n && b > n
      ? [{ a, b: n, k, passe: true, i: i + i0, g1: JEU, g2: 0 }, { a: n, b, k, passe: false, i: i + i0, g1: 0, g2: JEU }]
      : [{ a, b, k, passe: b <= n, i: i + i0, g1: JEU, g2: JEU }]));
  }
  const arc = ({ a, b, passe, i, g1, g2 }, r, cls) => {
    const len = Math.max(0.05, b - a - g1 - g2);
    return sg`<circle class="${`arc ${cls}${passe ? " passe" : ""}`}" r="${r}" pathLength="24" style="${`stroke-dasharray:${len.toFixed(3)} ${(24 - len).toFixed(3)};stroke-dashoffset:${(-(a + g1)).toFixed(3)};animation-delay:${i * 70}ms`}"/>`;
  };
  const arcs = (l, r, cls, i0 = 0) => morceaux(l, S.jour === 0 ? D.maintenant : 0, i0).map((m) => arc(m, r, typeof cls === "function" ? cls(m.k) : cls));
  const arcsChauffe = () => (jour().chauffage ? arcs(jour().chauffage, R_CHAUFFE, (k) => (k === "f-confort" ? "a-confort" : "a-eco")) : []);
  function cielConique(j) {
    const [aube, lever, coucher, crep] = soleil(j), J = j.gris ? "var(--ciel-gris)" : "var(--ciel-jour)", d = (t) => `${(t * 15).toFixed(1)}deg`;
    return `conic-gradient(from 180deg in oklab, var(--ciel-nuit) 0deg, var(--ciel-nuit) ${d(aube - 0.4)}, var(--ciel-aube) ${d(lever)}, ${J} ${d(lever + 1.2)}, ${J} ${d(coucher - 1.2)}, var(--ciel-aube) ${d(coucher)}, var(--ciel-nuit) ${d(crep + 0.4)}, var(--ciel-nuit) 360deg)`;
  }
  function hauteurSoleil(j, t) { const [, lever, coucher] = soleil(j); return t > lever && t < coucher ? Math.sin(Math.PI * (t - lever) / (coucher - lever)) : -1; }
  function repere(t, r, texte, cls = "", dy = 0) {
    const [x, y] = pos(t, r), ancre = x < -60 ? "end" : x > 60 ? "start" : "middle";
    return sg`<text class="${`rep ${cls}`}" x="${x.toFixed(1)}" y="${(y + dy).toFixed(1)}" text-anchor="${ancre}" dominant-baseline="middle">${texte}</text>`;
  }
  function astreSvg(t, r, nom, texte) {
    const [x, y] = pos(t, r), gauche = x < 0;
    return sg`<svg class="rep-ic" x="${(gauche ? x - 112 : x + 2).toFixed(1)}" y="${(y - 15).toFixed(1)}" width="28" height="28" viewBox="0 0 24 24">${traces(nom)}</svg>
      <text class="rep" x="${(gauche ? x : x + 36).toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${gauche ? "end" : "start"}" dominant-baseline="middle">${texte}</text>`;
  }
  // L'ombre de la maison tombe à l'opposé du soleil, longue quand il est bas : la maison est le style du cadran.
  function ombre(j, t) {
    const hs = hauteurSoleil(j, t), a = t * 15 - 90;
    if (hs <= 0) return `--o:0;transform:rotate(${a.toFixed(1)}deg)`;
    return `--o:${(lisse(0, 0.22, hs) * (j.gris ? 0.45 : 1)).toFixed(2)};transform:rotate(${a.toFixed(1)}deg) translateX(${(26 + 22 * (1 - hs)).toFixed(1)}%) scaleX(${(1 + 0.25 * (1 - hs)).toFixed(2)})`;
  }
  // La nuit, les fenêtres éclairées font une lueur au sol.
  const lueur = (j, t) => (hauteurSoleil(j, t) < 0 ? Math.min(1, totalAllumees() / 12).toFixed(2) : "0");

  // La maison : le dessin que donne l'hôte (trois moments, fondu de l'un à l'autre), sinon une maison dessinée ici.
  const MOMENTS = ["jour", "crepuscule", "nuit"];
  function images(j) {
    if (!hote.image) return null;
    const l = MOMENTS.map((m) => { try { return hote.image(j.temps || "", m); } catch { return null; } });
    return l.some((x) => x && x.url) ? l : null;
  }
  // Ce que l'hôte donne pour le jour regardé : l'image peut arriver après les données (le moteur est alors rafraîchi).
  const cleImages = () => JSON.stringify([images(jour()), calques(), plans3d()]);
  // Les calques vivants du dessin (une fenêtre éclairée, un volet descendu, la saison) : l'hôte dit lesquels
  // existent, D dit leur état (une lampe qu'on vient d'allumer éclaire sa fenêtre sans attendre le hub).
  const calques = () => { try { const l = hote.calques && hote.calques(); return Array.isArray(l) ? l.filter((c) => c && c.url) : []; } catch { return []; } };
  const posVolet = (c) => { for (const p of D.pieces) { const v = p.volets.find((x) => x.id === c.volet); if (v) return v.pos; } return c.pos; };
  // Ce qu'un calque montre : null (rien), ou la découpe du volet ("" = l'image entière).
  function calqueVu(c) {
    if (c.volet) {
      const pos = posVolet(c), f = c.forme;
      if (pos == null || pos >= 98) return null;
      if (pos <= 2 || !f) return "";
      // le haut de l'image, coupé par une ligne qui suit la pente de la fenêtre
      const k = 1 - pos / 100, yl = f.tl + (f.bl - f.tl) * k, yr = f.tr + (f.br - f.tr) * k, pente = f.xr > f.xl ? (yr - yl) / (f.xr - f.xl) : 0;
      return `polygon(0% 0%, 100% 0%, 100% ${((yl + pente * (1 - f.xl)) * 100).toFixed(2)}%, 0% ${((yl - pente * f.xl) * 100).toFixed(2)}%)`;
    }
    const p = c.piece && D.pieces.find((x) => x.id === c.piece);
    return (p ? allumees(p) > 0 : !!c.vu) ? "" : null;
  }
  const calqueDuMoment = (quand, j, t) => (quand !== "day" && quand !== "night" ? true : (quand === "night") === (hauteurSoleil(j, t) <= 0));
  // Ce qui se touche au centre, sans bouton à l'écran. La maison : une pièce ouvre sa feuille, le reste passe à la vue
  // suivante du dessin. Un plan : une pièce s'allume ou s'éteint, un appui long l'ouvre (auPoser).
  const zoneDe = (z, attrs, nom) => h`<button ${attrs} aria-label="${nom}" style="${`left:${z.x}%;top:${z.y}%;width:${z.w}%;height:${z.h}%`}"></button>`;
  function aToucher() {
    const p = planVu();
    if (p) {
      return h`<div class="a-toucher"><div class="t-pieces t-plan">${p.zones.map((z) => {
        const x = D.pieces.find((y) => y.id === z.piece);
        if (!x) return null;
        const lampes = x.lampes.length > 0;
        return zoneDe(z, { "data-appui": x.id, [lampes ? "data-bascule" : "data-ouvrir"]: x.id, "aria-pressed": lampes ? String(allumees(x) > 0) : null },
          `${x.nom} : ${lampes ? `${allumees(x) ? "éteindre" : "allumer"} les lampes (appui long ou touche O : ouvrir la pièce)` : "ouvrir la pièce"}`);
      })}</div></div>`;
    }
    let v = null;
    try { v = hote.vues ? hote.vues() : null; } catch { /* pas de dessin : rien à toucher */ }
    if (!v) return null;
    const zones = (v.zones || []).filter((z) => D.pieces.some((x) => x.id === z.piece));
    if (!v.suivante && !zones.length) return null;
    return h`<div class="a-toucher">${v.suivante ? h`<button class="t-vue" data-vue="${v.suivante.id}" aria-label="${`Voir : ${v.suivante.nom}`}"></button>` : null}
      <div class="t-pieces">${zones.map((z) => zoneDe(z, { "data-ouvrir": z.piece }, `Ouvrir : ${z.nom}`))}</div></div>`;
  }

  // ---------- les plans : l'intérieur de chaque étage, vu d'en haut ----------
  // L'hôte les donne ({ id, nom, fonds, calques, zones, mesure }) ; chacun a une petite place à côté de la maison
  // et prend le centre quand on le touche. Leurs images restent d'un rendu à l'autre : une lampe s'y allume en fondu.
  const plans3d = () => { try { const l = hote && hote.plans && hote.plans(jour().temps || ""); return Array.isArray(l) ? l.filter((p) => p && p.id && Array.isArray(p.fonds) && p.fonds.some((x) => x && x.url)) : []; } catch { return []; } };
  const planVu = () => (S.vue && !S.inc && S.ecran !== "veille" ? plans3d().find((p) => p.id === S.vue) || null : null);
  const scenes = new Map(); // id du plan → { cle, noeud }
  function masquer(img, masque) {
    const u = `url("${sansUrl(masque)}")`;
    for (const p of ["mask-image", "-webkit-mask-image"]) img.style.setProperty(p, u);
    for (const [p, v] of [["mask-size", "100% 100%"], ["mask-repeat", "no-repeat"], ["-webkit-mask-size", "100% 100%"], ["-webkit-mask-repeat", "no-repeat"]]) img.style.setProperty(p, v);
  }
  function scenePlan(p) {
    const cle = JSON.stringify([p.fonds, p.calques.map((c) => c.url)]), deja = scenes.get(p.id);
    if (deja && deja.cle === cle) return deja.noeud;
    const noeud = h`<div class="plan3d" data-scene="${p.id}">${p.fonds.map((x, i) => {
      if (!x || !x.url) return null;
      const img = h`<img alt="" data-moment="${MOMENTS[i]}">`;
      img.src = x.url;
      if (x.masque) masquer(img, x.masque);
      return img;
    })}${p.calques.map((c, i) => { const img = h`<img alt="" class="calque" data-calque="${i}">`; img.src = c.url; return img; })}</div>`;
    scenes.set(p.id, { cle, noeud });
    return noeud;
  }
  // L'état des plans à l'écran : le fond du moment, et les lampes allumées par-dessus.
  function majPlans() {
    if (!scenes.size) return;
    const j = jour(), t = instant(), m = moment(j, t);
    for (const p of plans3d()) {
      const s = scenes.get(p.id);
      if (!s || !s.noeud.isConnected) continue;
      const fond = s.noeud.querySelector(`img[data-moment="${m}"]`) ? m : "jour";
      for (const img of s.noeud.querySelectorAll("img[data-moment]")) img.classList.toggle("vue", img.dataset.moment === fond);
      for (const img of s.noeud.querySelectorAll("img.calque")) {
        const c = p.calques[+img.dataset.calque], clip = calqueVu(c);
        img.classList.toggle("vue", clip != null && calqueDuMoment(c.quand, j, t));
        img.style.setProperty("clip-path", clip || "none");
      }
    }
  }
  // La température d'un plan : la zone de chauffage que son onglet affiche.
  const mesurePlan = (p) => { const z = p.mesure && D.zones.find((x) => x.id === p.mesure); return z && z.fait != null ? deg(z.fait) : ""; };
  // Les petites places : tout ce qui n'est pas au centre. La maison revient à la place du plan qu'on regarde.
  function cotes(j, m) {
    if (S.inc) return null;
    const l = plans3d(), vu = planVu();
    return l.map((p, i) => {
      const cls = `cote cote-${i % 2 ? "d" : "g"}`;
      return vu && p.id === vu.id
        ? h`<button class="${cls}" data-plan="" aria-label="Revenir à la maison"><span class="cote-scene">${maison(j, m)}</span><span class="cote-nom">Maison</span></button>`
        : h`<button class="${cls}" data-plan="${p.id}" aria-label="${`Voir l'intérieur : ${p.nom}${mesurePlan(p) ? `, ${mesurePlan(p)}` : ""}`}"><span class="cote-scene">${scenePlan(p)}</span><span class="cote-nom">${p.nom}${mesurePlan(p) ? h`<b class="n">${mesurePlan(p)}</b>` : null}</span></button>`;
    }).slice(0, 2);
  }
  function maison(j, m) {
    const l = images(j);
    if (!l) return h`<div class="maison dessinee" id="cd-scene" data-scene="maison">${maisonDessinee()}</div>`;
    const t = instant(), dessus = calques().map((c) => {
      const clip = calqueVu(c);
      if (clip == null) return null;
      const img = h`<img alt="" data-quand="${c.quand || "always"}" class="${`calque${calqueDuMoment(c.quand, j, t) ? " vue" : ""}`}">`;
      img.src = c.url;
      if (clip) img.style.setProperty("clip-path", clip);
      return img;
    });
    return h`<div class="maison" id="cd-scene" data-scene="maison">${dessus}${l.map((x, i) => {
      if (!x || !x.url) return null;
      const img = h`<img alt="" data-moment="${MOMENTS[i]}" class="${MOMENTS[i] === m ? "vue" : null}">`;
      img.src = x.url;
      if (x.masque) masquer(img, x.masque);
      return img;
    })}</div>`;
  }
  // Une maison simple en perspective cavalière, sur le même socle que les dessins : murs de pierre, toit d'ardoise,
  // fenêtres éclairées si une lampe l'est. C'est ce que montre un hub qui n'a pas encore son dessin.
  function maisonDessinee() {
    const S3 = 74, C30 = Math.cos(Math.PI / 6);
    const P = (x, y, z) => [700 + (x - y) * C30 * S3, 300 + (x + y) * 0.5 * S3 - z * S3];
    const poly = (pts) => pts.map((p) => P(...p).map((v) => v.toFixed(1)).join(" ")).join(" ");
    const on = totalAllumees() > 0;
    const vitre = on ? "fill:var(--lampe)" : "fill:var(--creux)";
    const fenetreX = (x0, x1, z0, z1, y) => sg`<polygon style="${vitre}" points="${poly([[x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1]])}"/>`;
    const fenetreY = (y0, y1, z0, z1, x) => sg`<polygon style="${vitre}" points="${poly([[x, y0, z0], [x, y1, z0], [x, y1, z1], [x, y0, z1]])}"/>`;
    const [X0, X1, Y0, Y1, Z] = [2.5, 7.5, 2.4, 6, 2.6], YM = (Y0 + Y1) / 2, FAITE = 4.6;
    return h`<svg viewBox="0 0 1400 909" style="position:absolute;inset:0;width:100%;height:100%;overflow:visible" aria-hidden="true">
      <polygon style="fill:var(--creux)" points="${poly([[0, 8.2, 0], [10, 8.2, 0], [10, 8.2, -0.45], [0, 8.2, -0.45]])}"/>
      <polygon style="fill:color-mix(in oklab, var(--creux) 80%, #000)" points="${poly([[10, 0, 0], [10, 8.2, 0], [10, 8.2, -0.45], [10, 0, -0.45]])}"/>
      <polygon style="fill:var(--surface);stroke:var(--trait);stroke-width:2" points="${poly([[0, 0, 0], [10, 0, 0], [10, 8.2, 0], [0, 8.2, 0]])}"/>
      <polygon style="fill:color-mix(in oklab, var(--surface-2) 82%, var(--encre))" points="${poly([[X1, Y0, 0], [X1, Y1, 0], [X1, Y1, Z], [X1, YM, FAITE], [X1, Y0, Z]])}"/>
      <polygon style="fill:var(--surface-2)" points="${poly([[X0, Y1, 0], [X1, Y1, 0], [X1, Y1, Z], [X0, Y1, Z]])}"/>
      ${fenetreX(3.1, 3.9, 0.9, 1.9, Y1)}${fenetreX(5.6, 6.4, 0.9, 1.9, Y1)}
      <polygon style="fill:var(--encre-2)" points="${poly([[4.5, Y1, 0], [5.15, Y1, 0], [5.15, Y1, 1.75], [4.5, Y1, 1.75]])}"/>
      ${fenetreY(3, 3.8, 0.9, 1.9, X1)}${fenetreY(4.6, 5.4, 0.9, 1.9, X1)}${fenetreY(4, 4.4, 3, 3.5, X1)}
      <polygon style="fill:color-mix(in oklab, var(--encre-2) 70%, var(--fond))" points="${poly([[X0 - 0.25, Y1 + 0.3, Z - 0.15], [X1 + 0.25, Y1 + 0.3, Z - 0.15], [X1 + 0.25, YM, FAITE], [X0 - 0.25, YM, FAITE]])}"/>
      <polygon style="fill:color-mix(in oklab, var(--encre-2) 50%, var(--fond))" points="${poly([[X1 + 0.25, Y1 + 0.3, Z - 0.15], [X1 + 0.25, YM, FAITE], [X1 + 0.25, YM - 0.1, FAITE - 0.05]])}"/>
      <polygon style="fill:var(--encre-2)" points="${poly([[3.3, 5.3, 3.3], [3.9, 5.3, 3.3], [3.9, 5.3, 4.5], [3.3, 5.3, 4.5]])}"/>
      <polygon style="fill:color-mix(in oklab, var(--encre-2) 70%, #000)" points="${poly([[3.9, 5.3, 3.3], [3.9, 4.8, 3.6], [3.9, 4.8, 4.5], [3.9, 5.3, 4.5]])}"/>
      <polygon style="fill:color-mix(in oklab, var(--encre-2) 60%, var(--fond))" points="${poly([[3.3, 4.8, 4.5], [3.9, 4.8, 4.5], [3.9, 5.3, 4.5], [3.3, 5.3, 4.5]])}"/>
    </svg>`;
  }

  // L'anneau ne se détaille (heures, chauffage, rendez-vous) que lorsqu'il sert : une autre heure, ou l'agenda.
  const detaille = () => !enDirect() || S.inc === "agenda";
  function cadran() {
    const j = jour(), t = instant(), m = moment(j, t), [px, py] = xy(t, R_CIEL), nuit = hauteurSoleil(j, t) < 0;
    const crans = [];
    for (let k = 0; k < 24; k++) { const [x1, y1] = xy(k, 490), [x2, y2] = xy(k, k % 6 ? 498 : 508); crans.push(sg`<line class="${k % 6 ? "cran" : "cran fort"}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`); }
    // un rendez-vous pris dans un autre se dessine en filet clair, par-dessus
    const r = rdvHoraires(j), dans = (x, i) => r.some((y, k) => k < i && x[0] < y[1] && x[1] > y[0]);
    const rdv = [arcs(r.filter((x, i) => !dans(x, i)), R_AGENDA, "a-rdv", 3), arcs(r.filter((x, i) => dans(x, i)), R_AGENDA, "a-rdv dedans", 4)];
    const [nx1, ny1] = xy(D.maintenant, 384), [nx2, ny2] = xy(D.maintenant, 486);
    const vu = planVu();
    return h`<section class="${`cadran${S.inc ? " sujet-" + S.inc : ""}${detaille() ? " detaille" : ""}${vu ? " interieur" : ""}`}" id="cd-cadran" aria-label="La journée de la maison, heure par heure">
      <div class="plan-sol"><div class="ciel-anneau" style="${`background:${cielConique(j)}`}"></div></div>
      <svg class="anneaux" viewBox="-590 -310 1180 620" aria-hidden="true">
        <ellipse class="fil" rx="${R_CIEL}" ry="${R_CIEL * K}"/>
        <g class="detail"><g transform="${`scale(1 ${K})`}">
          ${j.chauffage ? sg`<circle class="piste-a" r="${R_CHAUFFE}"/>` : null}<circle class="piste-a" r="${R_AGENDA}"/>
          <g id="cd-a-chauffe">${arcsChauffe()}</g>${rdv}
        </g>
        ${crans}
        ${repere(0, 516, "minuit", "fort minuit", 22)}${repere(6, 518, "6 h", "fort")}${repere(18, 518, "18 h", "fort")}
        ${j.soleil ? [astreSvg(j.soleil[1], 512, "sunrise", heure(j.soleil[1])), astreSvg(j.soleil[2], 512, "sunset", heure(j.soleil[2]))] : null}</g>
      </svg>
      <div class="plan-sol"><div class="assise"></div><div class="lueur" id="cd-lueur" style="${`--l:${lueur(j, t)}`}"></div><div class="ombre" id="cd-ombre" style="${ombre(j, t)}"></div></div>
      ${S.inc === "musique" && D.musique && D.musique.joue ? h`<div class="plan-sol ondes-voix ondes-son" aria-hidden="true"><i></i><i></i><i></i></div>` : null}
      ${vu ? scenePlan(vu) : maison(j, m)}
      <svg class="dessus" viewBox="-590 -310 1180 620">
        <defs><mask id="cd-croissant" maskUnits="userSpaceOnUse" x="-60" y="-60" width="120" height="120"><rect x="-60" y="-60" width="120" height="120" fill="#fff"/><circle cx="9" cy="-8" r="17" fill="#000"/></mask></defs>
        ${S.jour === 0 ? sg`<line class="top" id="cd-top" x1="${nx1}" y1="${ny1}" x2="${nx2}" y2="${ny2}" ${{ hidden: enDirect() }}/>` : null}
        <g class="${`poignee${nuit ? " lune" : ""}`}" id="cd-poignee" transform="${`translate(${px} ${py})`}" role="slider" tabindex="0" aria-label="L'heure regardée sur le cadran" aria-valuemin="0" aria-valuemax="1425" aria-valuenow="${Math.round(t * 60)}" aria-valuetext="${heure(t)}">
          <circle class="cible" r="40"/><g class="poignee-corps"><circle class="halo-p" r="29"/><circle class="disque" r="20"/></g>
        </g>
      </svg>
      ${S.inc ? null : aToucher()}
    </section>`;
  }

  // ---------- l'accueil ----------
  // Les prochains rendez-vous des jours que le cadran sait montrer.
  function prochains() {
    const l = [];
    D.jours.forEach((j, i) => rdvHoraires(j).forEach(([a, b, nom]) => { if (i > 0 || a > D.maintenant) l.push({ i, j, a, b, nom }); }));
    return l.sort((x, y) => x.i - y.i || x.a - y.a);
  }
  const talon = (date) => { const [a, ...b] = String(date || "").split(" "); return h`<span class="talon"><small>${a}</small><b class="n">${b.join(" ")}</b></span>`; };
  // Ce qui demande un regard, et seulement cela : une porte ouverte, une pile faible, un détecteur, un avis.
  const alertes = () => {
    const l = D.service.filter((s) => s.ton === "alerte");
    if (!l.length && !D.avis) return null;
    return h`<div class="alertes">${l.map((s) => { const a = lien("service", s), dedans = [ic("alert-triangle"), s.texte]; return a ? h`<button class="alerte-mot" ${a}>${dedans}</button>` : h`<span class="alerte-mot">${dedans}</span>`; })}
      ${D.avis ? h`<button class="alerte-mot" data-ouvre="avis">${ic("alert-triangle")}${D.avis.texte}</button>` : null}</div>`;
  };
  // Les trois réponses du bas : la lumière, les volets, le prochain rendez-vous. Chacune s'ouvre.
  function lesReponses() {
    const l = [], n = totalAllumees(), tv = tousVolets(), r = prochains()[0];
    if (D.pieces.some((p) => p.lampes.length)) l.push(["pieces", n ? String(n) : "Éteintes", n === 1 ? "lampe allumée" : n ? "lampes allumées" : "lampes", "Les lampes, pièce par pièce"]);
    if (aDesVolets()) l.push(["volets", majuscule(tv.dit.replace(/^tous /, "").replace(/ (ouverts?)$/, (x) => (/\d/.test(tv.dit) ? "" : x))) || "Volets", /\d.* ouverts?$/.test(tv.dit) ? "volets ouverts" : "volets", "Les volets"]);
    if (r) l.push(["agenda", r.i ? r.j.date || r.j.court : horloge(r.a), r.i ? `${r.nom}, ${horloge(r.a)}` : r.nom, "L'agenda"]);
    return l;
  }
  function reponses() {
    const l = lesReponses();
    return l.length ? h`<div class="reponses" style="${`--nb:${l.length}`}">${l.map(([id, gros, petit, quoi]) => h`<button data-inc="${id}" aria-label="${`${gros} ${petit}. Ouvrir : ${quoi}`}"><b class="n">${gros}</b><span>${petit}</span></button>`)}</div>` : null;
  }

  // ---------- les incrustations ----------
  // Trois tailles. Le mot : la phrase le dit, rien ne s'ouvre. La feuille : ce qu'on ouvre exprès ; elle se range sur le côté,
  // la maison se pousse et reste visible, et le cadran montre le même sujet dans le temps. La scène : ce qui interrompt ;
  // elle prend la place de la maison. Toutes les feuilles ont le même gabarit : l'objet et une phrase, les réglages, un lien.
  const minSec = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  const gabarit = (id, nom, objet, etat, dedans, plus, ouvre) => h`<aside class="${`feuille inc inc-${id}`}" data-inc="${id}" role="dialog" aria-label="${nom}">
      <header class="feuille-tete"><span class="inc-objet" aria-hidden="true">${objet}</span><div><h1>${nom}</h1><p id="cd-inc-etat">${etat}</p></div>
        <button class="btn btn-rond" data-fermer aria-label="Fermer">${ic("x")}</button></header>
      ${dedans}
      ${plus ? h`<button class="inc-plus" ${typeof ouvre === "string" ? { "data-ouvre": ouvre } : ouvre}>${plus}${ic("chevron-right")}</button>` : null}
    </aside>`;
  const morceau = () => { const m = D.musique; return m && m.titre ? m : null; };
  /** L'avancée du morceau sur la feuille ouverte, sans rendu complet. */
  function majMusique() {
    const x = morceau(), arc = racine.querySelector(".td-avance .fait"), mots = racine.querySelector(".td-temps");
    if (!x || !(x.total > 0) || x.fait == null) return;
    if (arc) arc.style.strokeDasharray = `${(borne(x.fait / x.total, 0, 1) * 100).toFixed(1)} 100`;
    if (mots) mots.textContent = `${minSec(x.fait)} sur ${minSec(x.total)}`;
  }
  function tourneDisque() {
    const m = D.musique, x = morceau(), av = x && x.total > 0 && x.fait != null ? borne(x.fait / x.total, 0, 1) : 0;
    return h`<div class="${`tourne-disque${m.joue ? " joue" : ""}`}">
        <div class="td-socle">
          <svg class="td-avance" viewBox="0 0 100 100" aria-hidden="true"><circle class="piste" cx="50" cy="50" r="47" pathLength="100"/><circle class="fait" cx="50" cy="50" r="47" pathLength="100" style="${`stroke-dasharray:${(av * 100).toFixed(1)} 100`}"/></svg>
          <i class="td-disque"><i class="td-etiquette"></i></i>
          <svg class="td-bras" viewBox="0 0 80 200" aria-hidden="true"><circle class="pivot" cx="56" cy="30" r="15"/><path class="tige" d="M56 30V128L30 170"/><rect class="tete" x="17" y="160" width="20" height="30" rx="5" transform="rotate(32 27 175)"/><circle class="axe" cx="56" cy="30" r="5"/></svg>
        </div>
        <div class="td-mots">${x ? [h`<b>${x.titre}</b>`, x.artiste ? h`<span>${x.artiste}</span>` : null, x.total > 0 && x.fait != null ? h`<span class="n td-temps">${minSec(x.fait)} sur ${minSec(x.total)}</span>` : null] : h`<b>Rien en lecture</b>`}</div>
      </div>`;
  }
  const etatMusique = () => `${D.musique.nom || "Musique"}, ${D.musique.joue ? "en lecture" : "à l'arrêt"}`;
  function incMusique() {
    const m = D.musique;
    return gabarit("musique", "Musique", ic("music"), etatMusique(), [
      tourneDisque(),
      h`<div class="transport" role="group" aria-label="Lecture">
        <button class="btn btn-rond" data-transport="precedent" aria-label="Morceau précédent">${ic("player-skip-back")}</button>
        <button class="btn btn-rond btn-fort jouer-grand" data-lecture aria-pressed="${!!m.joue}" aria-label="${m.joue ? "Mettre en pause" : "Lancer la musique"}">${ic(m.joue ? "player-pause" : "player-play")}</button>
        <button class="btn btn-rond" data-transport="suivant" aria-label="Morceau suivant">${ic("player-skip-forward")}</button>
      </div>`,
      m.volume != null ? h`<section class="${`sec musique${m.joue ? " joue" : ""}`}"><h2>Volume<b class="n dit" id="cd-volume-dit">${m.volume} %</b></h2>${curseur(m.volume)}</section>` : null,
    ], "Toute la musique", "musique");
  }
  function incAgenda() {
    const tous = D.jours.flatMap((j, i) => j.rdv.map(([a, b, nom, entier]) => ({ i, j, a, b, nom, entier }))), pr = prochains()[0];
    const t = instant();
    const billet = ({ i, j, a, b, nom, entier }) => {
      const lie = !entier, ici = lie && i === S.jour && t >= a && t < b;
      const quand = entier ? "toute la journée" : `${heure(a)} à ${heure(b)}`;
      const corps = h`<span class="corps"><b>${nom}</b><span class="n">${quand}</span>${j.poste ? h`<em>${ic("flame")}programme particulier ce jour-là</em>` : null}</span>`;
      return lie
        ? h`<button data-rdv="${`${i}:${a}`}" aria-pressed="${ici}" class="${`billet grand${ici ? " ici" : ""}`}" aria-label="${`${j.plein || j.court} : ${nom}, de ${heure(a)} à ${heure(b)}. Voir sur le cadran.`}">${talon(j.date)}${corps}</button>`
        : h`<div class="billet grand">${talon(j.date)}${corps}</div>`;
    };
    const loin = D.plusTard.map((x) => h`<div class="billet grand">${talon(x.date)}<span class="corps"><b>${x.nom}</b><span class="n">${x.a != null && x.b != null ? `${heure(x.a)} à ${heure(x.b)}` : "toute la journée"}</span></span></div>`);
    const n = tous.length + D.plusTard.length;
    const etat = n ? `${n} rendez-vous à venir.${pr ? ` Prochain : ${pr.j.long || pr.j.court} à ${heure(pr.a)}.` : ""}` : "Rien de prévu ces jours-ci.";
    const ej = jour();
    return gabarit("agenda", "Agenda", ej.date ? h`<span class="ephemeride"><small>${String(ej.date).split(" ")[0]}</small><b class="n">${String(ej.date).split(" ").slice(1).join(" ")}</b></span>` : ic("calendar"), etat, [
      tous.length ? h`<section class="sec"><h2>Ces jours-ci</h2><p class="mot inc-aide">${ic("hand-finger")}Touche un billet : le cadran y va.</p><div class="pile-billets">${tous.map(billet)}</div></section>` : null,
      loin.length ? h`<section class="sec"><h2>Plus tard</h2><div class="pile-billets">${loin}</div></section>` : null,
      h`<button class="billet grand vierge" data-ouvre="agenda-nouveau"><span class="talon">${ic("plus")}</span><span class="corps"><b>Nouveau rendez-vous</b><span>un billet vierge à remplir</span></span></button>`,
    ], "Tout l'agenda", "agenda");
  }
  // Les pièces : une fenêtre par pièce, éclairée si une lampe l'est, le volet à sa hauteur.
  function incPieces() {
    const n = totalAllumees();
    return gabarit("pieces", "Lampes", ic("bulb"), n ? `${pluriel(n, "lampe")} ${n > 1 ? "allumées" : "allumée"}.` : "Tout est éteint.", [
      h`<button class="btn grande" data-geste="eteindre" ${{ disabled: !n }}>${ic(n ? "bulb-off" : "check")}${n ? "Tout éteindre" : "Tout est éteint"}</button>`,
      h`<div class="rue" role="group" aria-label="Les pièces">${D.pieces.map(fenetre)}</div>`,
    ]);
  }
  // Les volets : toute la maison d'un geste, puis chaque pièce.
  function incVolets() {
    const tv = tousVolets(), l = D.pieces.filter((p) => p.volets.length);
    if (!l.length) return null;
    const touche = (p, v, icone, mot) => h`<button class="btn btn-rond" data-volets="${`${p.id}:${v}`}" aria-label="${`${mot} : ${p.nom}`}" ${{ disabled: voletDe(p) === v }}>${ic(icone)}</button>`;
    return gabarit("volets", "Volets", ic("volet-mi"), tv.dit ? `${majuscule(tv.dit)}.` : "", [
      h`<div class="deux" role="group" aria-label="Tous les volets"><button class="btn grande" data-geste="ouvrir" ${{ disabled: !tv.ouvrir }}>${ic("volet-haut")}Tout ouvrir</button><button class="btn grande" data-geste="fermer" ${{ disabled: !tv.fermer }}>${ic("volet-bas")}Tout fermer</button></div>`,
      h`<ul class="rangs">${l.map((p) => h`<li><button class="rang-mots" data-ouvrir="${p.id}" aria-label="${`Ouvrir : ${p.nom}`}"><b>${p.nom}</b><span class="n">${ditVolet(voletDe(p))}</span></button>${touche(p, 100, "arrow-up", "Ouvrir")}${touche(p, 0, "arrow-down", "Fermer")}</li>`)}</ul>`,
    ]);
  }
  // Le menu : tout ce que l'accueil ne montre pas, à un geste.
  function incMenu() {
    const m = D.musique, c = D.zones.filter((z) => z.fait != null).map((z) => deg(z.fait)).join(", ");
    const l = [
      [{ "data-aller": "chauffage" }, "flame", "Chauffage", c],
      D.musique ? [{ "data-inc": "musique" }, "music", "Musique", m.joue ? (morceau() ? morceau().titre : "en lecture") : ""] : null,
      [{ "data-inc": "agenda" }, "calendar", "Agenda", ""],
      [versPage("energie"), "bolt", "Énergie", ""],
      [{ "data-ouvre": "tout" }, "layout-grid", "Tableau complet", ""],
      [{ "data-ouvre": "reglages" }, "settings", "Réglages", ""],
    ].filter(Boolean);
    const plus = ["hg", "legende", "bd"].flatMap(entrees).filter(Boolean);
    return gabarit("menu", "Maison", ic("home"), D.date, [
      h`<div class="menu-grille">${l.map(([a, icone, nom, mot]) => h`<button ${a}>${ic(icone)}<b>${nom}</b>${mot ? h`<span class="n">${mot}</span>` : null}</button>`)}</div>`,
      plus.length ? h`<div class="menu-plus">${plus}</div>` : null,
    ]);
  }
  const INCS = { musique: () => (D.musique ? incMusique() : null), agenda: incAgenda, pieces: incPieces, volets: incVolets, menu: incMenu };
  const incrustation = () => { const f = Object.hasOwn(INCS, S.inc) ? INCS[S.inc] : incPlus(S.inc); return f ? f() : null; };

  // La scène de la sonnette : à la place de la maison, ce que voit la sonnette. L'anneau se vide jusqu'à la fermeture.
  const judasDessin = () => h`<svg class="judas" viewBox="0 0 200 200" role="img" aria-label="Quelqu'un à la porte (dessin, en attendant l'image de la caméra)">
      <defs><clipPath id="cd-jd-rond"><circle cx="100" cy="100" r="88"/></clipPath>
        <radialGradient id="cd-jd-nuit" cx="0.5" cy="0.42" r="0.75"><stop offset="0" stop-color="oklch(0.36 0.05 262)"/><stop offset="1" stop-color="oklch(0.14 0.03 265)"/></radialGradient>
        <radialGradient id="cd-jd-lampe" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="oklch(0.95 0.1 92)" stop-opacity="0.95"/><stop offset="0.35" stop-color="oklch(0.83 0.14 88)" stop-opacity="0.4"/><stop offset="1" stop-color="oklch(0.83 0.14 88)" stop-opacity="0"/></radialGradient>
        <linearGradient id="cd-jd-corps" x1="0" y1="0" x2="1" y2="0.3"><stop offset="0" stop-color="oklch(0.8 0.11 80)"/><stop offset="0.22" stop-color="oklch(0.56 0.07 70)"/><stop offset="0.5" stop-color="oklch(0.36 0.045 262)"/><stop offset="1" stop-color="oklch(0.25 0.04 264)"/></linearGradient>
        <linearGradient id="cd-jd-colis" x1="0" y1="0" x2="1" y2="0.2"><stop offset="0" stop-color="oklch(0.8 0.09 78)"/><stop offset="0.6" stop-color="oklch(0.56 0.06 68)"/><stop offset="1" stop-color="oklch(0.42 0.045 60)"/></linearGradient>
        <radialGradient id="cd-jd-bord" cx="0.5" cy="0.5" r="0.5"><stop offset="0.62" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.6"/></radialGradient></defs>
      <g clip-path="url(#cd-jd-rond)">
        <rect width="200" height="200" fill="url(#cd-jd-nuit)"/>
        <path d="M0 118h200v10H0Z" fill="oklch(0.17 0.03 264)"/><path d="M0 110c18-7 34-7 52 0s34 7 52 0 34-7 52 0 30 6 44 1v12H0Z" fill="oklch(0.2 0.035 262)"/>
        <path d="M0 124h200v76H0Z" fill="oklch(0.25 0.03 262)"/><path d="M84 124h34l52 76H30Z" fill="oklch(0.34 0.025 258)"/>
        <path d="M0 0h26v200H0Z" fill="oklch(0.21 0.03 264)"/>
        <ellipse cx="78" cy="186" rx="86" ry="22" fill="oklch(0.83 0.14 88)" opacity="0.2"/>
        <path class="jd-cone" d="M38 46 4 200h150Z" fill="oklch(0.83 0.14 88)" opacity="0.1"/>
        <circle cx="36" cy="44" r="44" fill="url(#cd-jd-lampe)"/><rect x="26" y="32" width="14" height="20" rx="4" fill="oklch(0.97 0.07 95)"/>
        <g class="jd-quelquun"><path d="M52 204c0-42 24-62 56-62s56 20 56 62Z" fill="url(#cd-jd-corps)"/><circle cx="108" cy="100" r="27" fill="url(#cd-jd-corps)"/><path d="M82 96a27 27 0 0 1 52-4c-9-7-18-9-27-9s-18 5-25 13Z" fill="oklch(0.2 0.03 264)" opacity="0.7"/>
          <rect x="80" y="152" width="50" height="36" rx="3" fill="url(#cd-jd-colis)"/><path d="M103 152h6v36h-6Z" fill="oklch(0.9 0.05 85)" opacity="0.45"/></g>
        <rect width="200" height="200" fill="url(#cd-jd-bord)"/>
      </g>
      <circle class="jd-cadre" cx="100" cy="100" r="92"/><circle class="jd-filet" cx="100" cy="100" r="87.5"/><path class="jd-reflet" d="M30 74a76 76 0 0 1 34-40"/>
    </svg>`;
  const judasPhoto = (url) => {
    const s = h`<svg class="judas" viewBox="0 0 200 200" role="img" aria-label="La vue de la sonnette">
        <defs><clipPath id="cd-jd-rond"><circle cx="100" cy="100" r="88"/></clipPath></defs>
        <g clip-path="url(#cd-jd-rond)"><rect width="200" height="200" fill="oklch(0.2 0.03 262)"/><image x="0" y="0" width="200" height="200" preserveAspectRatio="xMidYMid slice"/></g>
        <circle class="jd-cadre" cx="100" cy="100" r="92"/><circle class="jd-filet" cx="100" cy="100" r="87.5"/><path class="jd-reflet" d="M30 74a76 76 0 0 1 34-40"/>
      </svg>`;
    s.querySelector("image").setAttribute("href", url);
    return s;
  };
  const restantSonnette = () => (D.sonnette ? (D.sonnette.duree || 180) - (Date.now() - D.sonnette.depuis) / 1000 : 0);
  function sceneSonnette() {
    const total = D.sonnette.duree || 180, passe = borne(total - restantSonnette(), 0, total);
    return [h`<section class="cadran sonne" id="cd-cadran" aria-label="Quelqu'un sonne à la porte">
        <svg class="anneaux" viewBox="-590 -310 1180 620" aria-hidden="true"><g transform="${`scale(1 ${K})`}"><circle class="piste-a compte-piste" r="${R_CIEL}"/><circle class="arc a-compte" r="${R_CIEL}" pathLength="24" style="${`stroke-dasharray:24 24;animation-duration:${total}s;animation-delay:-${passe.toFixed(1)}s`}"/></g></svg>
        <div class="plan-sol"><div class="assise ronde"></div></div>
        <div class="plan-sol ondes-voix ondes-porte" aria-hidden="true"><i></i><i></i><i></i></div>
        <figure class="judas-cadre">${S.photo && S.photo.depuis === D.sonnette.depuis && S.photo.url ? judasPhoto(S.photo.url) : judasDessin()}<figcaption><i class="voyant"></i>${S.photo && S.photo.depuis === D.sonnette.depuis && S.photo.url ? "Sonnette, la photo à l'instant" : "Sonnette"}</figcaption></figure>
      </section>`,
      h`<div class="scene-touches" role="group" aria-label="À la porte">
        <button class="btn btn-fort grande" data-sonnette-vue>${ic("check")}C'est vu</button>
      </div>`];
  }

  // ---------- les réglages : chaque curseur est l'objet qu'il règle ----------
  const prise_ = (genre, marge) => ({ "data-c": genre, "data-marge": marge, tabindex: 0 });
  // Le volume : une onde qui grossit.
  const curseur = (v) => h`<div class="onde" ${prise_("volume", 12)} style="${`--v:${v}`}" role="slider" aria-label="Volume" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${v}">${Array.from({ length: 14 }, (_, k) => h`<i style="${`--s:${(k * 100 / 14).toFixed(1)};--h:${Math.round((24 + 76 * (k + 1) / 14) * (0.82 + 0.18 * Math.sin(k * 2.1 + 1)))}%`}"></i>`)}</div>`;
  // Toutes les lampes : l'aube. On lève le soleil de la pièce le long de sa course ; à zéro c'est la lune.
  const COURBE = Array.from({ length: 31 }, (_, i) => [(i / 30 * 100).toFixed(1), (100 - Math.pow(i / 30, 1.7) * 100).toFixed(1)]);
  const DEBORD = `clip-path:polygon(0% 100%, ${COURBE.map(([x, y]) => `${x}% ${y}%`).join(", ")}, 100% 100%)`, TRAJET = `M${COURBE.map(([x, y]) => `${x} ${y}`).join("L")}`;
  const maitre = (v) => h`<div class="aube" ${prise_("maitre", 0)} style="${`--v:${v}`}" role="slider" aria-label="Toutes les lampes" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${v}"><div class="aube-zone" data-zone>
    <i class="aube-lueur" style="${DEBORD}"><i></i></i>
    <svg class="aube-trajet" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d="${TRAJET}"/></svg>
    ${[30, 80, 100].map((x) => h`<i class="aube-cran" style="${`--x:${x}`}"></i>`)}<b><i class="aube-lune"></i><i class="aube-soleil"></i></b></div></div>`;
  // La consigne du chauffage : un thermomètre de 14 à 24°. Le mercure dit ce qu'il fait, la braise ce qu'on veut.
  const surThermo = (x) => Math.round((borne(x, ECH[0], ECH[1]) - ECH[0]) * 10);
  const thermo = (z) => h`<div class="${`thermo${z.consigne > z.fait ? " monte" : ""}`}" ${prise_("consigne:" + z.id, 0)} style="${`--v:${surThermo(z.consigne)};--f:${z.fait != null ? ((borne(z.fait, ECH[0], ECH[1]) - ECH[0]) * 10).toFixed(1) : 0}`}" role="slider" aria-label="${`Consigne, ${z.nom}`}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${surThermo(z.consigne)}" aria-valuetext="${deg(z.consigne)}"><div class="thermo-zone" data-zone>
    ${Array.from({ length: 21 }, (_, k) => [h`<i class="${k % 2 ? "g" : "g g1"}" style="${`--x:${k * 5}`}"></i>`, k % 4 ? null : h`<span class="gn" style="${`--x:${k * 5}`}">${nb(14 + k / 2)}°</span>`])}
    <i class="thermo-tube"></i><i class="thermo-fait"></i><i class="thermo-ecart"></i><i class="thermo-ici"></i><b>${ic("flame")}</b></div></div>`;
  const ditVolet = (v) => (v == null ? "Inconnu" : v === 0 ? "Fermé" : v === 100 ? "Ouvert" : `Ouvert à ${v} %`);
  const telecommande = (p) => {
    const v = voletDe(p), touches = [[100, "arrow-up", "Ouvrir"], reglable(p) ? [50, "volet-mi", "Mi-hauteur"] : null, [0, "arrow-down", "Fermer"]].filter(Boolean);
    return h`<div class="telecommande" role="group" aria-label="Volet">${touches.map(([x, icone, nom]) => h`<button class="btn" data-volet="${x}" aria-pressed="${v === x}">${ic(icone)}${nom}</button>`)}</div>`;
  };
  // La fenêtre de chaque volet (volet.js, partagée avec v3 et v4) : le dessin, la position au doigt, les favoris.
  const voletsFins = (p) => (hote && hote.ordres && typeof hote.ordres.fenetreVolet === "function" ? h`<div class="volets-fins">${p.volets.map((x, i) => {
    const nom = x.nom || (p.volets.length > 1 ? `Volet ${i + 1}` : p.nom);
    return h`<button class="btn" data-fenetre-volet="${x.id}" aria-haspopup="dialog" aria-label="${`Régler ${nom}`}">${ic("adjustments-horizontal")}${p.volets.length > 1 ? nom : "Position et favoris"}</button>`;
  })}</div>` : null);

  // ---------- la scène d'une pièce : on y entre ----------
  // Vue de l'intérieur : les suspensions éclairent le mur et le sol selon leur niveau, la fenêtre montre le ciel de l'heure,
  // le volet laisse entrer plus ou moins de jour. Tout suit les curseurs pendant le geste.
  const CIEL = { nuit: [[0.19, 0.05, 268], [0.31, 0.07, 262]], entre: [[0.44, 0.1, 290], [0.76, 0.13, 55]], jour: [[0.68, 0.11, 243], [0.9, 0.045, 225]], gris: [[0.74, 0.02, 250], [0.88, 0.01, 250]] };
  function dehors() {
    const j = jour(), t = instant(), theme = themeVoulu(), k = theme === "clair" ? 1 : theme === "sombre" ? 0 : clarte(j, t);
    const [de, vers, x] = k < 0.5 ? [CIEL.nuit, CIEL.entre, k / 0.5] : [CIEL.entre, j.gris ? CIEL.gris : CIEL.jour, (k - 0.5) / 0.5];
    return { k: +lisse(0.3, 0.8, k).toFixed(3), nuit: k < 0.2, haut: melange(de[0], vers[0], x), bas: melange(de[1], vers[1], x) };
  }
  // Les meubles, en données : [forme, attributs] ; le meuble se devine au nom de la pièce.
  const R = (x, y, w, hh, rx) => ["rect", { x, y, width: w, height: hh, rx }];
  const MEUBLE = {
    table: [R(50, 44, 140, 7, 3.5), R(62, 50, 5, 40, 2), R(173, 50, 5, 40, 2), R(24, 24, 6, 66, 3), R(24, 58, 30, 6, 3), R(49, 62, 5, 28, 2), R(210, 24, 6, 66, 3), R(186, 58, 30, 6, 3), R(186, 62, 5, 28, 2), ["path", { d: "M111 44c-4-7-3-14 9-14s13 7 9 14Z" }]],
    canape: [R(42, 30, 156, 44, 13), R(24, 48, 26, 38, 11), R(190, 48, 26, 38, 11), R(36, 58, 168, 26, 9), R(46, 83, 6, 7, 2), R(188, 83, 6, 7, 2)],
    lit: [R(30, 22, 12, 68, 5), R(38, 54, 176, 24, 9), R(48, 42, 46, 16, 8), R(42, 76, 168, 8, 3), R(46, 83, 5, 7, 2), R(200, 83, 5, 7, 2), R(206, 50, 9, 40, 4), R(0, 60, 24, 30, 4), R(10, 48, 4, 12, 0), ["path", { d: "M3 48l4-13h10l4 13Z" }]],
    couchette: [R(44, 34, 10, 56, 4.5), R(50, 60, 120, 18, 8), R(58, 50, 34, 13, 6.5), R(54, 76, 112, 9, 3), R(162, 56, 8, 34, 4), R(180, 14, 54, 5, 2.5), R(186, 1, 7, 13, 1.5), R(195, 4, 6, 10, 1.5), R(203, 2, 8, 12, 1.5), R(190, 62, 30, 28, 5)],
    bureau: [R(56, 46, 150, 6, 3), R(64, 51, 5, 39, 2), R(166, 51, 36, 28, 4), R(194, 51, 5, 39, 2), R(100, 14, 56, 27, 4), R(125, 40, 6, 7, 0), R(16, 28, 7, 36, 3.5), R(16, 58, 32, 6, 3), R(30, 63, 4, 22, 0), R(18, 84, 28, 5, 2.5)],
    cuisine: [R(14, 44, 212, 6, 3), R(20, 49, 200, 41, 4), ["path", { d: "M96 0h34l12 16H84Z" }], R(170, 30, 5, 14, 2), R(160, 28, 14, 5, 2.5), R(36, 32, 20, 12, 4)],
    console: [R(66, 52, 108, 6, 3), R(74, 57, 5, 33, 2), R(161, 57, 5, 33, 2), ["rect", { x: 96, y: 6, width: 48, height: 32, rx: 4, fill: "none", "stroke-width": 4 }], R(142, 38, 14, 14, 4), ["path", { d: "M149 38c-9-4-11-12-8-18 6 2 9 9 8 18Zm0 0c8-3 12-10 10-17-6 2-10 8-10 17Z" }]],
    cartons: [R(56, 56, 50, 34, 4), R(110, 42, 62, 48, 4), R(70, 34, 32, 22, 4), R(178, 64, 36, 26, 4)],
  };
  const QUEL_MEUBLE = [[/manger|séjour|sejour/i, "table"], [/salon/i, "canape"], [/enfant|bébé|bebe/i, "couchette"], [/chambre/i, "lit"], [/bureau/i, "bureau"], [/cuisine/i, "cuisine"], [/entrée|entree|couloir|palier|hall/i, "console"], [/grenier|comble|cave|garage|cellier/i, "cartons"]];
  const meuble = (p) => {
    const q = QUEL_MEUBLE.find(([re]) => re.test(p.nom || ""));
    return (q ? MEUBLE[q[1]] : []).map(([forme, a]) => { const e = document.createElementNS(NS, forme); for (const [k, v] of Object.entries(a)) e.setAttribute(k, String(v)); return e; });
  };
  const moyenne = (p) => (p.lampes.length ? p.lampes.reduce((a, l) => a + l.niveau, 0) / (100 * p.lampes.length) : 0).toFixed(2);
  function scene(p) {
    const d = dehors(), n = p.lampes.length, v = voletDe(p);
    const lampe = (l, i) => h`<button class="${`sc-lampe${l.niveau > 0 ? " on" : ""}`}" data-lampe="${i}" data-c="${`lampe:${i}`}" data-marge="3" style="${`--v:${l.niveau};--fil:${n < 3 ? 24 : [12, 38][i % 2]}px`}" role="slider" aria-orientation="vertical" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${l.niveau}" aria-label="${l.nom || `Lampe ${i + 1}`}">
      <i class="cone"></i><i class="flaque"></i><i class="fil"></i><i class="culot"></i>
      <svg class="ampoule" data-zone viewBox="0 0 60 78" aria-hidden="true"><path class="am-verre" d="M21 0h18v9c0 9 19 15 19 39a28 28 0 0 1-56 0c0-24 19-30 19-39Z"/><g clip-path="url(#cd-amp)"><g class="am-niveau"><rect class="am-plein" x="-2" y="0" width="64" height="84"/><path class="am-surface" d="M-2 0h64"/></g></g>
        <path class="am-filament" d="M26 1v15l-4 8 5 4-3 6 6 3 6-3-3-6 5-4-4-8V1"/><path class="am-reflet" d="M10 38c2-9 8-14 13-17-6 6-9 12-9 20 0 5-5 3-4-3Z"/><path class="am-bord" d="M21 0h18v9c0 9 19 15 19 39a28 28 0 0 1-56 0c0-24 19-30 19-39Z"/></svg>
      <output class="n">${l.niveau ? l.niveau + " %" : "éteinte"}</output></button>`;
    return h`<div class="salle" style="${`--k:${d.k};--volet:${v ?? 90};--moy:${moyenne(p)};--ciel-h:${d.haut};--ciel-b:${d.bas}`}">
      <i class="sc-mur"></i><i class="sc-sol"></i><i class="sc-chaud"></i>
      ${p.volets.length ? h`<div class="sc-fenetre"><i class="sc-rai"></i>${reglable(p)
        ? h`<div class="${`volet-grand dedans${d.nuit ? " nuit" : ""}`}" ${prise_("volet", 16)} style="${`--v:${v ?? 100}`}" role="slider" aria-orientation="vertical" aria-label="Hauteur du volet" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${v ?? 100}"><i><b></b></i></div>`
        : h`<div class="${`volet-grand dedans${d.nuit ? " nuit" : ""}`}" style="${`--v:${v ?? 100}`}" aria-hidden="true"><i><b></b></i></div>`}</div>` : null}
      <div class="sc-lampes"><svg class="sc-meuble" viewBox="0 0 240 90" aria-hidden="true">${meuble(p)}</svg>${p.lampes.map(lampe)}</div>
    </div>`;
  }

  // ---------- la feuille d'une pièce ----------
  function feuille(p) {
    const n = allumees(p), niveau = niveauDe(p), t = p.lampes.length, dosable = variable(p);
    const lampes = t ? h`<section class="sec"><div class="sec-t"><h2>Lampes${dosable ? h`<b class="n dit" id="cd-maitre-dit">${niveau} %</b>` : null}</h2>
        ${dosable ? h`<div class="seg" role="group" aria-label="Niveaux">${[[1, "Veilleuse"], [30, "Tamisé"], [80, "Normal"], [100, "Plein"]].map(([v, nom]) => h`<button data-niveau="${v}" aria-pressed="${n > 0 && niveau === v}">${nom}</button>`)}</div>` : null}</div>
      <div class="maitre-rang"><button class="btn btn-rond inter" data-bascule="${p.id}" aria-pressed="${n > 0}" aria-label="${`${n ? "Éteindre" : "Allumer"} toutes les lampes`}">${ic("power")}</button>${dosable ? maitre(niveau) : null}</div>
    </section>` : null;
    const volet = p.volets.length ? h`<section class="sec sec-volet"><h2>${p.volets.length > 1 ? "Volets" : "Volet"}<b class="n dit" id="cd-volet-dit">${ditVolet(voletDe(p))}</b></h2>${telecommande(p)}${voletsFins(p)}</section>` : null;
    const aide = [t ? (dosable ? "Touche une ampoule, ou glisse dessus pour doser sa lumière" : "Touche une ampoule pour l'allumer ou l'éteindre") : "", reglable(p) ? "Le volet se tire par sa barre" : ""].filter(Boolean).join(". ");
    return [h`<div class="voile" data-fermer></div>`,
      h`<aside class="feuille" data-piece="${p.id}" role="dialog" aria-modal="true" aria-label="${p.nom}">
      <header class="feuille-tete">${vitre(p)}<div><h1>${p.nom}</h1><p id="cd-feuille-etat">${etatPiece(p, true)}${p.temp != null ? `, ${deg(p.temp)}` : ""}</p></div>
        <button class="btn btn-rond" data-fermer aria-label="Fermer">${ic("x")}</button></header>
      ${aide ? h`<div class="sec salle-bloc">${scene(p)}<p class="mot salle-aide">${ic("hand-finger")}${aide}.</p></div>` : null}
      ${lampes}${volet}
    </aside>`];
  }

  // ---------- le synoptique : la pompe, ses tuyaux, le ballon et les radiateurs ----------
  // Ce qui marche bouge : l'hélice tourne, la chaleur avance dans les tuyaux, l'eau du ballon bulle, le radiateur rayonne.
  const pac = () => h`<svg viewBox="0 0 96 82" aria-hidden="true"><rect class="o-pied" x="12" y="71" width="12" height="8" rx="2"/><rect class="o-pied" x="72" y="71" width="12" height="8" rx="2"/><rect class="o-corps" x="2" y="5" width="92" height="67" rx="11"/><circle class="o-grille" cx="37" cy="38.5" r="26"/>
      <g class="o-helice"><path d="M37 38.5c-4-9-1-18 5-22 5 7 3 16-5 22Zm0 0c10 1 16 7 17 14-8 2-15-4-17-14Zm0 0c-6 8-14 10-21 7 2-8 11-11 21-7Z"/></g><circle class="o-moyeu" cx="37" cy="38.5" r="4.5"/><path class="o-ouies" d="M72 21h14M72 29h14M72 37h14M72 45h14M72 53h14"/><circle class="o-voyant" cx="79" cy="63" r="2.2"/></svg>`;
  const ballon = () => h`<svg class="o-ballon" viewBox="0 0 44 66" aria-hidden="true"><rect class="o-pied" x="10" y="58" width="6" height="7" rx="2"/><rect class="o-pied" x="28" y="58" width="6" height="7" rx="2"/><rect class="o-eau" x="5" y="2" width="34" height="58" rx="15"/><circle class="o-bulle" cx="15" cy="46" r="2.4"/><circle class="o-bulle b2" cx="24" cy="50" r="1.8"/><circle class="o-bulle b3" cx="30" cy="44" r="2.1"/><path class="o-reflet" d="M11 18c0-6 3-10 7-12-2 4-3 8-3 14v22c0 3-4 3-4 0Z"/><rect class="o-cuve" x="5" y="2" width="34" height="58" rx="15"/></svg>`;
  const radiateur = () => h`<svg class="o-radiateur" viewBox="0 0 66 60" aria-hidden="true"><path class="o-onde o1" d="M14 14c-3-3 3-5 0-8"/><path class="o-onde o2" d="M33 14c-3-3 3-5 0-8"/><path class="o-onde o3" d="M52 14c-3-3 3-5 0-8"/>${[0, 1, 2, 3, 4, 5].map((k) => sg`<rect class="o-corps" x="${4 + k * 10}" y="20" width="8" height="32" rx="4"/>`)}<path class="o-ouies" d="M4 27h58M4 45h58"/><rect class="o-pied" x="9" y="52" width="5" height="7" rx="2"/><rect class="o-pied" x="52" y="52" width="5" height="7" rx="2"/></svg>`;
  const NOM_MODE = { confort: "Confort", eco: "Éco", programme: "Programme", absent: "Absent", boost: "Boost", hors_gel: "Hors-gel", arret: "Arrêt", auto: "Auto" };
  const nomMode = (m) => NOM_MODE[m] || majuscule(String(m).replace(/_/g, " "));
  function synoptique() {
    const marche = enChauffe(), eau = D.eau;
    return h`<div class="${`syno${marche ? " marche" : ""}`}">
      <figure class="syno-pac">${pac()}
        <figcaption><b>Pompe à chaleur</b><span><i class="${marche ? "pastille chauffe" : "pastille"}"></i> ${marche ? "elle chauffe" : D.pac.etat === "arret" ? "à l'arrêt" : String(D.pac.etat || "")}</span></figcaption></figure>
      <svg class="syno-tuyaux" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path class="t-lit" d="M0 50H46V24H100M46 50V76H100"/><path class="t-flux" d="M0 50H46V24H100"/><path class="t-flux" d="M46 50V76H100"/></svg>
      <div class="syno-sorties">
        ${eau ? (() => { const a = lien("synoptique", eau), mots = h`<div><b>Eau chaude</b><span class="n">${[eau.consigne != null ? `${nb(eau.consigne, 0)}°` : "", eau.mode ? nomMode(eau.mode).toLowerCase() : ""].filter(Boolean).join(", ")}</span></div>`;
          return a ? h`<button class="syno-sortie touche-eau" ${a}>${ballon()}${mots}</button>` : h`<div class="syno-sortie">${ballon()}${mots}</div>`; })() : null}
        <div class="syno-sortie">${radiateur()}<div><b>Chauffage</b><span class="n">${D.zones.filter((z) => z.fait != null).map((z) => `${z.nom} ${deg(z.fait)}`).join(", ")}</span></div></div>
      </div></div>`;
  }

  // ---------- la semaine en spirale (lecture seule) ----------
  // Un tour, c'est un jour : minuit en bas, midi en haut, comme sur le cadran. Aujourd'hui est le tour du dehors,
  // la semaine s'enroule vers le centre. Ce qui se répète s'aligne, ce qui sort de l'ordinaire saute aux yeux.
  const SPI_R = 285, SPI_P = 24;
  const spiXY = (T, dr = 0) => { const r = SPI_R - SPI_P * T / 24 + dr, a = (T % 24) / 12 * Math.PI; return [-r * Math.sin(a), r * Math.cos(a)]; };
  const spiChemin = (a, b, dr = 0) => { const n = Math.max(1, Math.ceil((b - a) * 4)); return `M${Array.from({ length: n + 1 }, (_, i) => spiXY(a + (b - a) * i / n, dr).map((v) => v.toFixed(1)).join(" ")).join("L")}`; };
  const spiTrait = (a, b, cls, dr = 0, plus = null) => sg`<path class="${cls}" ${plus} d="${spiChemin(a, b, dr)}"/>`;
  const spiJeu = (T) => 10.5 / (2 * Math.PI * (SPI_R - SPI_P * T / 24) / 24);
  const spiraleConnue = () => D.jours.length > 1 && D.jours.every((j) => Array.isArray(j.chauffage) && j.chauffage.length);
  // La semaine d'un seul fil : deux segments qui se suivent d'un jour à l'autre n'en font qu'un.
  function fil(jours) {
    const suite = [];
    jours.forEach((j, d) => j.chauffage.forEach(([a, b, k]) => { const der = suite[suite.length - 1], A = d * 24 + a; if (der && der[2] === k && Math.abs(der[1] - A) < 1e-6) der[1] = d * 24 + b; else suite.push([A, d * 24 + b, k]); }));
    return suite;
  }
  function spiDedans() {
    const n = D.maintenant, d0 = S.spi;
    const traits = fil(D.jours).flatMap(([a, b, k]) => { const a2 = a + spiJeu(a), b2 = b - spiJeu(b); if (b2 <= a2) return []; return a2 < n && b2 > n ? [spiTrait(a2, n, `spi-t ${k} passe`), spiTrait(n, b2, `spi-t ${k}`)] : [spiTrait(a2, b2, `spi-t ${k}${b2 <= n ? " passe" : ""}`)]; });
    const rdv = D.jours.flatMap((j, d) => rdvHoraires(j).map(([a, b]) => spiTrait(d * 24 + a, d * 24 + b, "spi-rdv", -12)));
    const bord = (t, r) => `${(-r * Math.sin(t / 12 * Math.PI)).toFixed(1)} ${(r * Math.cos(t / 12 * Math.PI)).toFixed(1)}`;
    const [, lever, coucher] = soleil(D.jours[0]);
    const crans = [];
    for (let k = 0; k < 24; k++) crans.push(sg`<path class="${k % 6 ? "spi-cran" : "spi-cran fort"}" d="${`M${bord(k, 297)}L${bord(k, k % 6 ? 303 : 308)}`}"/>`);
    const [ix, iy] = spiXY(n);
    return [
      sg`<path class="spi-jour" d="${`M0 0L${Array.from({ length: 19 }, (_, i) => bord(lever + (coucher - lever) * i / 18, 300)).join("L")}Z`}"/>`,
      crans,
      sg`<text class="spi-rep" x="0" y="323" text-anchor="middle">minuit</text><text class="spi-rep" x="0" y="-314" text-anchor="middle">midi</text><text class="spi-rep" x="-314" y="5" text-anchor="end">6 h</text><text class="spi-rep" x="314" y="5" text-anchor="start">18 h</text>`,
      spiTrait(0, D.jours.length * 24, "spi-fond"), spiTrait(d0 * 24, d0 * 24 + 24, "spi-choix"), traits, rdv,
      sg`<circle class="spi-ici" cx="${ix.toFixed(1)}" cy="${iy.toFixed(1)}" r="6.5"/>`,
      D.jours.map((_, d) => spiTrait(d * 24, d * 24 + 24, "spi-touche", 0, { "data-spi": d })),
    ];
  }
  const spiCentre = () => { const j = D.jours[S.spi] || D.jours[0]; return [h`<small>${S.spi ? j.date : "aujourd'hui"}</small>`, h`<b class="n">${duree(confortDe(j))}</b>`, h`<small>de confort</small>`]; };
  // « éco de 21 h 30 à 6 h 15 » : la nuit d'aujourd'hui, si elle a cette forme.
  function spiMot(j) {
    const c = j && j.chauffage;
    if (!c || !c.length) return "";
    const fin = c[c.length - 1], debut = c[0];
    return fin[1] === 24 && debut[0] === 0 && fin[2] === "f-eco" && debut[2] === "f-eco" && c.length > 1 ? `éco de ${heure(fin[0])} à ${heure(debut[1])}` : "";
  }
  const spiListe = () => D.jours.map((j, d) => h`<button data-spi="${d}" aria-pressed="${d === S.spi}"><span class="sl-j"><b>${d ? j.date : "Aujourd'hui"}</b><span class="n">${duree(confortDe(j))}</span></span>${j.poste ? h`<small class="sl-poste">${ic("flame")}Programme particulier</small>` : null}${j.rdv.length ? h`<small>${ic("calendar")}${j.rdv.map((r) => r[2]).join(", ")}</small>` : null}</button>`);
  const spirale = () => h`<div class="spirale"><div class="spi-cadre"><svg id="cd-spi" viewBox="-345 -332 690 664" role="group" aria-label="La semaine du chauffage : un tour par jour, minuit en bas">${spiDedans()}</svg><div class="spi-centre" id="cd-spi-centre">${spiCentre()}</div></div>
      <div class="spi-liste" id="cd-spi-liste" role="group" aria-label="Les jours, et leurs heures de confort">${spiListe()}</div></div>`;

  // ---------- la page Chauffage ----------
  function pageChauffage() {
    const zone = (z) => h`<div class="grande-zone"><h2>${z.nom}</h2>${z.fait != null ? h`<div class="fait">${deg(z.fait)}</div>` : null}<p class="mot n zone-mot">${motZone(z)}</p>
      ${thermo(z)}
      <div class="zone-bas">${z.modes && z.modes.length ? h`<div class="seg" role="group" aria-label="Mode">${z.modes.map((m) => h`<button data-mode="${`${z.id}:${m}`}" aria-pressed="${z.mode === m}">${nomMode(m)}</button>`)}</div>` : null}${pas(z)}</div></div>`;
    // Sans programme connu, pas de semaine : le schéma prend sa place à droite.
    const semaine = spiraleConnue();
    return [h`<main class="page p-chauffage">${tete("Chauffage")}
      <div class="col">
        ${D.zones.map((z) => h`<section class="panneau">${zone(z)}</section>`)}
        ${D.pac && (semaine || !D.zones.length) ? h`<section class="panneau">${synoptique()}</section>` : null}
        ${D.zones.length || D.pac ? null : h`<section class="panneau"><p class="mot">Le hub ne connaît pas encore de chauffage.</p></section>`}
        ${entrees("chauffage")}
      </div>
      ${!semaine && D.pac && D.zones.length ? h`<div class="col"><section class="panneau">${synoptique()}</section></div>` : null}
      ${semaine ? h`<div class="col"><section class="panneau">
        <div class="sec-t"><h2>La semaine du chauffage</h2><span class="mot n" id="cd-spi-mot">${spiMot(D.jours[0])}</span></div>
        ${spirale()}
        <p class="mot spi-aide">${ic("hand-finger")}Un tour, c'est un jour : minuit en bas, midi en haut. Touche un jour pour le suivre.</p>
      </section></div>` : null}
    </main>`, rail("chauffage"), bas("chauffage")];
  }
  const motZone = (z) => `consigne ${deg(z.consigne)}${z.fait != null ? `, ${z.consigne > z.fait ? "la pompe chauffe" : "la maison garde sa chaleur"}` : ""}`;

  function accueil() {
    const p = S.piece && D.pieces.find((x) => x.id === S.piece);
    const inc = !p && S.inc && S.inc !== "sonnette" ? incrustation() : null;
    if (S.inc && S.inc !== "sonnette" && !inc) fermerInc(); // rien à montrer : elle se referme
    const r = recit(), scene = S.inc === "sonnette" && !!D.sonnette, j = jour(), vu = scene ? null : planVu();
    const dehors_ = D.dehors && D.dehors.t != null ? `${deg(D.dehors.t)} dehors` : "", versMeteo = dehors_ && lien("service", { genre: "dehors", texte: dehors_ });
    const main = h`<main class="${`cad${scene ? " en-scene" : S.inc ? " avec-inc" : ""}`}">
      <div class="sol"></div>
      <div class="${`heure-geante${enDirect() ? "" : " essai"}`}" id="cd-geante" aria-label="${heure(instant())}">${horloge(instant())}</div>
      <section class="${`coin hg${parle(r) ? " parle" : ""}`}" aria-live="off">
        <div class="hg-date"><span class="${`tete-date${enDirect() ? "" : " essai"}${r.neuf ? " neuf" : ""}`}" id="cd-sur">${r.sur}</span>${versMeteo ? h`<button class="hg-dehors n" ${versMeteo}>${dehors_}</button>` : dehors_ ? h`<span class="hg-dehors n">${dehors_}</span>` : null}</div>
        <h1 class="phrase" id="cd-phrase">${r.titre}</h1>
        <p class="sous" id="cd-sous">${sousDe(r)}</p>
        <button class="btn maintenant" data-maintenant id="cd-maintenant" ${{ hidden: enDirect() }}>${ic("history")}Maintenant</button>
        ${alertes()}
      </section>
      ${scene ? sceneSonnette() : cadran()}
      ${vu ? h`<div class="plan-titre"><button data-aller="chauffage" aria-label="${`${vu.nom}${mesurePlan(vu) ? `, ${mesurePlan(vu)}` : ""}. Ouvrir le chauffage.`}">${vu.nom}${mesurePlan(vu) ? h`<b class="n">${mesurePlan(vu)}</b>` : null}</button>${appuiConnu() ? null : h`<p>Touche une pièce pour l'allumer, reste appuyé pour l'ouvrir.</p>`}</div>` : null}
      ${scene ? null : cotes(j, moment(j, instant()))}
      ${scene ? null : reponses()}
      ${outils()}
    </main>`;
    return [main, p ? feuille(p) : inc];
  }
  // La phrase se tait au repos : elle ne vient que pour un événement, un aperçu, la sonnette (et en veille).
  const parle = (r) => !!r.neuf || !enDirect();
  // L'aide des plans disparaît dès qu'on a ouvert une pièce d'un appui long.
  const CLE_APPUI = "ha-cadran-appui";
  const appuiConnu = () => { try { return localStorage.getItem(CLE_APPUI) === "1"; } catch { return false; } };

  // ---------- le rendu ----------
  let racine = null, hote = null, app = null, ciel = null, estMonte = false;
  let dernierTrace = "", derniereCle = "", dernierQuart = -1, brasVient = false;
  const $ = (s) => racine.querySelector(s);
  const $$ = (s) => racine.querySelectorAll(s);

  // Ce que l'on garde d'un rendu à l'autre : le focus du clavier (par ce qui identifie la touche) et les défilements.
  const CLES = ["id", "data-c", "data-bascule", "data-ouvrir", "data-vue", "data-plan", "data-volets", "data-pas", "data-mode", "data-niveau", "data-volet", "data-fenetre-volet", "data-lampe", "data-jour", "data-rdv", "data-aller", "data-ouvre", "data-inc", "data-geste", "data-heure", "data-spi", "data-transport", "data-ix"];
  const DEFILENT = ["#cd-app", ".feuille", ".rue", ".p-chauffage .col", ".spi-liste"];
  function memoriser() {
    const garde = { defile: DEFILENT.map((s) => [...$$(s)].map((e) => [e.scrollTop, e.scrollLeft])) };
    const a = document.activeElement;
    if (a && racine.contains(a) && a !== racine) {
      const zone = a.closest(".feuille") ? ".feuille " : a.closest(".rail") ? ".rail " : a.closest(".bas") ? ".bas " : "";
      for (const k of CLES) {
        const v = a.getAttribute(k);
        if (v == null) continue;
        garde.focus = k === "id" ? `#${CSS.escape(v)}` : `${zone}[${k}="${CSS.escape(v)}"]`;
        break;
      }
      if (!garde.focus) { for (const k of ["data-lecture", "data-fermer", "data-maintenant"]) if (a.hasAttribute(k)) { garde.focus = `${zone}[${k}]`; break; } }
    }
    return garde;
  }
  // N'écrire un défilement que s'il le faut : chaque écriture force une mise en page.
  function restaurer(garde) {
    DEFILENT.forEach((s, i) => [...$$(s)].forEach((e, k) => { const x = garde.defile[i][k]; if (x && (x[0] || x[1])) { e.scrollTop = x[0]; e.scrollLeft = x[1]; } }));
    if (garde.focus) { const e = $(garde.focus); if (e && document.activeElement !== e) e.focus({ preventScroll: true }); }
  }

  // La maison et les plans changent de place en glissant : chacun part d'où il était.
  let vueRendue = null;
  const placesDe = () => (vueRendue === S.vue || S.inc || calme() ? null : new Map([...$$("[data-scene]")].map((e) => [e.dataset.scene, e.getBoundingClientRect()])));
  function glisserPlaces(places) {
    vueRendue = S.vue;
    if (!places) return;
    for (const e of $$("[data-scene]")) {
      const de = places.get(e.dataset.scene), a = e.getBoundingClientRect();
      if (!de || !de.width || !a.width || typeof e.animate !== "function") continue;
      const dx = de.left + de.width / 2 - a.left - a.width / 2, dy = de.top + de.height / 2 - a.top - a.height / 2;
      if (Math.abs(dx) + Math.abs(dy) < 2) continue;
      e.animate([{ translate: `${dx}px ${dy}px`, scale: String(de.width / a.width) }, { translate: "0 0", scale: "1" }], { duration: 420, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    }
  }

  function rendre() {
    if (!estMonte) return;
    if (S.piece && !D.pieces.some((p) => p.id === S.piece)) { S.piece = null; if (S.ecran === "piece") S.ecran = "accueil"; }
    if (S.ecran === "piece" && !S.piece) S.ecran = "accueil";
    if (S.jour >= D.jours.length) { S.jour = 0; S.apercu = null; }
    if (S.spi >= D.jours.length) S.spi = 0;
    if (S.inc === "musique" && !D.musique) S.inc = null;
    if (S.inc === "sonnette" && !D.sonnette) S.inc = null;
    eclairer();
    if (S.ecran !== "accueil" && S.ecran !== "piece" && S.ecran !== "chauffage" && !ecranPlus(S.ecran)) S.ecran = "accueil";
    const cle = `${S.ecran === "piece" ? "accueil" : S.ecran}/${S.jour}`;
    app.classList.toggle("trace", cle !== dernierTrace); dernierTrace = cle; // les anneaux ne se tracent qu'en arrivant ou en changeant de jour
    // une feuille déjà ouverte reste posée : ni nouvelle entrée, ni retour en haut quand on vient de régler quelque chose
    const ouverte = $(".feuille"), meme = !!ouverte && (S.piece ? ouverte.dataset.piece === S.piece : !!S.inc && ouverte.dataset.inc === S.inc);
    const deja = app.dataset.inc || "", garde = memoriser();
    const page = ecranPlus(S.ecran), contenu = page ? page() : S.ecran === "chauffage" ? pageChauffage() : accueil();
    const f = document.createDocumentFragment();
    inserer(f, contenu);
    const places = placesDe();
    app.replaceChildren(f);
    if (scenes.size) { void app.offsetWidth; majPlans(); } // posées puis réglées : une lampe s'allume en fondu
    glisserPlaces(places);
    if (meme) { const fe = $(".feuille"), v = $(".voile"); if (fe) fe.classList.add("posee"); if (v) v.classList.add("posee"); }
    // une incrustation déjà là ne rejoue pas son entrée ; en arrivant, on remonte en haut (téléphone)
    app.dataset.inc = S.inc || "";
    app.classList.toggle("inc-posee", !!S.inc && deja === S.inc);
    restaurer(garde);
    if (S.inc && deja !== S.inc) app.scrollTop = 0;
    if (brasVient) { brasVient = false; const t = $(".tourne-disque"); if (t) { t.classList.toggle("joue"); void t.offsetWidth; t.classList.toggle("joue"); } } // le bras se pose ou se relève sous les yeux
    S.railDe = S.railVers; // la lumière du rail part de la page d'où l'on vient
    dernierQuart = Math.floor(D.maintenant * 4);
    partout("apresRendu");
  }
  // Pendant qu'on tourne le soleil (ou à chaque minute) : on ne redessine rien, on déplace.
  function majApercu() {
    if (!estMonte) return;
    eclairer();
    const hz = $(".horloge");
    if (hz) { hz.textContent = horloge(D.maintenant); hz.setAttribute("aria-label", `Il est ${heure(D.maintenant)}`); }
    const p = $("#cd-poignee");
    if (!p) return;
    const j = jour(), t = instant(), m = moment(j, t), r = recit();
    majPlans();
    $("#cd-cadran").classList.toggle("detaille", detaille());
    $$("#cd-scene img[data-moment]").forEach((i) => i.classList.toggle("vue", i.dataset.moment === m));
    $$("#cd-scene img.calque").forEach((i) => i.classList.toggle("vue", calqueDuMoment(i.dataset.quand, j, t)));
    p.setAttribute("transform", `translate(${xy(t, R_CIEL).join(" ")})`);
    p.classList.toggle("lune", hauteurSoleil(j, t) < 0);
    $("#cd-ombre").style.cssText = ombre(j, t);
    $("#cd-lueur").style.setProperty("--l", lueur(j, t));
    p.setAttribute("aria-valuenow", Math.round(t * 60)); p.setAttribute("aria-valuetext", `${heure(t)}. ${r.titre}`);
    const g = $("#cd-geante"); g.textContent = horloge(t); g.classList.toggle("essai", !enDirect()); g.setAttribute("aria-label", heure(t));
    const sur = $("#cd-sur"); sur.textContent = r.sur; sur.classList.toggle("essai", !enDirect()); sur.classList.toggle("neuf", !!r.neuf);
    $("#cd-phrase").textContent = r.titre;
    const sous = $("#cd-sous"), garde = memoriser();
    sous.replaceChildren(); inserer(sous, sousDe(r));
    if (garde.focus) restaurer({ defile: DEFILENT.map(() => []), focus: garde.focus });
    $("#cd-maintenant").hidden = enDirect();
    $(".hg").classList.toggle("parle", parle(r));
    const top = $("#cd-top");
    if (top) { top.toggleAttribute("hidden", enDirect()); const [x1, y1] = xy(D.maintenant, 384), [x2, y2] = xy(D.maintenant, 486); top.setAttribute("x1", x1); top.setAttribute("y1", y1); top.setAttribute("x2", x2); top.setAttribute("y2", y2); }
  }

  // ---------- les ordres ----------
  // Ce qu'un ordre change dans D, tout de suite (et de nouveau sur chaque D reçu pendant 1,5 s, le temps que le hub suive).
  function changement(nom, args) {
    const ids = (x) => new Set(Array.isArray(x) ? x : [x]);
    switch (nom) {
      case "lampes": { const l = ids(args[0]), v = args[1]; return (d) => d.pieces.forEach((p) => p.lampes.forEach((x) => { if (l.has(x.id)) x.niveau = v; })); }
      case "volets": {
        const l = ids(args[0]), o = args[1], v = o === "ouvrir" ? 100 : o === "fermer" ? 0 : typeof o === "number" ? o : null;
        return v == null ? null : (d) => d.pieces.forEach((p) => p.volets.forEach((x) => { if (l.has(x.id)) x.pos = v; }));
      }
      case "consigne": return (d) => d.zones.forEach((z) => { if (z.id === args[0]) z.consigne = args[1]; });
      case "mode": return (d) => d.zones.forEach((z) => { if (z.id === args[0]) z.mode = args[1]; });
      case "musique": {
        const [, o, v] = args;
        if (o === "lecture" || o === "pause") return (d) => { if (d.musique) d.musique.joue = o === "lecture"; };
        if (o === "volume") return (d) => { if (d.musique) d.musique.volume = v; };
        return null;
      }
      default: return premier("changement", nom, args);
    }
  }
  const GEL = 1500;
  let attentes = []; // [{ fin, changer }]
  function ordre(nom, ...args) {
    const changer = changement(nom, args);
    if (changer) { changer(D); attentes.push({ fin: Date.now() + GEL, changer }); derniereCle = ""; }
    const o = hote && hote.ordres && hote.ordres[nom];
    if (typeof o === "function") { try { o(...args); } catch (e) { console.error("cadran : ordre", nom, e); } }
  }
  const differes = new Map();
  const differer = (cle, fn, ms = 350) => { clearTimeout(differes.get(cle)); differes.set(cle, setTimeout(() => { differes.delete(cle); fn(); }, ms)); };
  const piece = () => D.pieces.find((x) => x.id === S.piece);
  const idsLampes = (p) => p.lampes.map((l) => l.id);
  const idsVolets = (p) => p.volets.map((v) => v.id);
  // L'ordre qui suit un curseur réglé (au relâchement, ou au clavier un instant après la dernière touche).
  function ordreCurseur(genre, v) {
    const p = piece(), plus = curseurPlus(genre);
    if (plus) { if (plus.ordre) plus.ordre(genre, v); }
    else if (genre === "volume" && D.musique) ordre("musique", D.musique.id, "volume", v);
    else if (genre.startsWith("consigne:")) { const z = D.zones.find((y) => y.id === genre.slice(9)); if (z) ordre("consigne", z.id, z.consigne); }
    else if (!p) return;
    else if (genre === "volet") ordre("volets", p.volets.filter((x) => x.reglable).map((x) => x.id), v, p.nom);
    else if (genre === "maitre") ordre("lampes", idsLampes(p), v, p.nom);
    else if (genre.startsWith("lampe:")) { const l = p.lampes[+genre.slice(6)]; if (l) ordre("lampes", [l.id], l.niveau, l.nom || p.nom); }
  }

  // ---------- la sonnette, le mot ----------
  let minuteSonnette = 0;
  function evenements(avant) {
    const s = D.sonnette;
    if (s && s.depuis !== S.sonnette && restantSonnette() > 0) {
      S.sonnette = s.depuis;
      ouvrirInc("sonnette");
      S.photo = null;
    }
    // la photo : demandée à l'ouverture, et de nouveau quand le hub en a une plus récente (s.image)
    const clePhoto = s && s.camera ? `${s.depuis}:${s.image ?? ""}` : null;
    if (clePhoto && S.inc === "sonnette" && clePhoto !== S.clePhoto && hote.photo) {
      S.clePhoto = clePhoto;
      const depuis = s.depuis;
      Promise.resolve().then(() => hote.photo(s.camera)).then((url) => {
        if (!url || !estMonte || !D.sonnette || D.sonnette.depuis !== depuis) return;
        S.photo = { depuis, url };
        const j = $(".judas"); if (j) j.replaceWith(judasPhoto(url));
      }).catch(() => {});
    }
    if (!s && avant && avant.sonnette && S.inc === "sonnette") S.inc = null;
    clearTimeout(minuteSonnette); minuteSonnette = 0;
    partout("evenements", avant);
    if (S.inc === "sonnette" && D.sonnette) minuteSonnette = setTimeout(() => { if (S.inc === "sonnette") { S.inc = null; rendre(); } }, Math.max(0, restantSonnette() * 1000));
  }

  const calme = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Une incrustation : une seule à la fois, la nouvelle remplace l'ancienne. L'agenda emmène le cadran au prochain rendez-vous.
  function fermerInc() { if (S.inc === "agenda") { S.jour = 0; S.apercu = null; } S.inc = null; }
  function ouvrirInc(id) {
    if (S.inc === id) { fermerInc(); return; }
    fermerInc(); S.ecran = "accueil"; S.piece = null; S.jour = 0; S.apercu = null; S.inc = id;
    if (id === "agenda") { const p = prochains()[0]; if (p) { S.jour = p.i; S.apercu = p.a; } }
  }

  // ---------- les gestes ----------
  function auClic(ev) {
    if (avale) { avale = false; return; }
    if (S.inc && S.inc !== "sonnette" && ev.target.matches && ev.target.matches("main.cad")) { fermerInc(); rendre(); return; } // toucher à côté ferme l'incrustation
    const b = ev.target.closest && ev.target.closest("button, [data-fermer], [data-spi]");
    if (!b || b.disabled || !racine.contains(b)) return;
    if (b.closest(".a-toucher") && Date.now() - finAnneau < 400) return; // au doigt, un geste sur l'anneau finit aussi en clic
    const d = b.dataset, p = piece();
    const pris = premier("clic", d, b, ev);
    if (pris) { if (pris !== "fait") { rendre(); S.vient = null; } return; }
    if (d.plan != null) {
      S.vue = d.plan || null; S.jour = 0; S.apercu = null; rendre();
      const e = $(d.plan ? '[data-plan=""]' : ".cote"); if (e) e.focus({ preventScroll: true }); // la touche a changé de place
      return;
    }
    if (d.vue) { ordre("vue", d.vue, jour().temps || ""); return; } // la page change quand ses images sont prêtes
    if (d.ouvre) { ordre("ouvrir", d.ouvre); return; }
    if (d.fenetreVolet) { ordre("fenetreVolet", d.fenetreVolet); return; }
    if (d.inc || d.aller === "musique" || d.aller === "agenda") ouvrirInc(d.inc || d.aller);
    else if ("motVu" in d) { if (D.mot) { S.vus.add(D.mot.cle); ordre("motVu", D.mot.cle); } }
    else if ("sonnetteVue" in d) { S.inc = null; ordre("sonnetteVue"); }
    else if (d.rdv) { const [i, t] = d.rdv.split(":"); S.jour = +i; S.apercu = +t; }
    else if (d.spi) S.spi = +d.spi;
    else if (d.aller) { S.ecran = d.aller === "chauffage" || ecranPlus(d.aller) ? d.aller : "accueil"; S.piece = null; S.apercu = null; S.jour = 0; S.inc = null; }
    else if (d.bascule) {
      const x = D.pieces.find((y) => y.id === d.bascule);
      if (!x || !x.lampes.length) return;
      const on = allumees(x) > 0;
      // Allumer sans niveau : chaque lampe reprend le sien (et les automatisations de la maison gardent la main).
      ordre("lampes", idsLampes(x), on ? 0 : 100, x.nom, !on);
      S.vient = x.id;
    }
    else if ("fermer" in d) { if (S.inc) fermerInc(); S.piece = null; if (S.ecran === "piece") S.ecran = "accueil"; }
    else if (d.ouvrir) { fermerInc(); S.piece = d.ouvrir; }
    else if (d.geste === "eteindre") ordre("lampes", D.pieces.flatMap((x) => x.lampes.filter((l) => l.niveau > 0).map((l) => l.id)), 0, "Tout éteindre");
    else if (d.geste === "ouvrir") ordre("volets", D.pieces.flatMap(idsVolets), "ouvrir", "Ouvrir les volets");
    else if (d.geste === "fermer") ordre("volets", D.pieces.flatMap(idsVolets), "fermer", "Fermer les volets");
    else if (d.volets) {
      const k = d.volets.lastIndexOf(":"), x = D.pieces.find((y) => y.id === d.volets.slice(0, k));
      if (x) ordre("volets", idsVolets(x), +d.volets.slice(k + 1) ? "ouvrir" : "fermer", x.nom);
    }
    else if (d.pas) {
      const [id, sens] = d.pas.split(":"), z = D.zones.find((y) => y.id === id);
      if (!z) return;
      const [mi, ma] = bornesDe(z), pz = pasDe(z);
      ordre("consigne", z.id, borne(Math.round((z.consigne + sens * pz) / pz) * pz, mi, ma));
    }
    else if (d.mode) { const k = d.mode.indexOf(":"); ordre("mode", d.mode.slice(0, k), d.mode.slice(k + 1)); }
    else if ("maintenant" in d) { S.jour = 0; S.apercu = null; }
    else if (d.niveau && p) ordre("lampes", idsLampes(p), +d.niveau, p.nom);
    else if ("lecture" in d) { if (!D.musique) return; ordre("musique", D.musique.id, D.musique.joue ? "pause" : "lecture"); brasVient = true; }
    else if (d.transport) { if (D.musique) ordre("musique", D.musique.id, d.transport); return; }
    else if (d.lampe && p) {
      if (Date.now() - finGlisse < 400) return;
      const l = p.lampes[+d.lampe];
      if (!l) return;
      ordre("lampes", [l.id], l.niveau > 0 ? 0 : 100, l.nom || p.nom, !(l.niveau > 0));
    }
    else if (d.volet && p) { const v = +d.volet; ordre("volets", v === 50 ? p.volets.filter((x) => x.reglable).map((x) => x.id) : idsVolets(p), v === 100 ? "ouvrir" : v === 0 ? "fermer" : v, p.nom); }
    else return;
    rendre(); S.vient = null;
  }
  // L'heure sous le doigt : on défait l'écrasement de l'anneau, puis on lit l'angle (minuit en bas, sens des aiguilles).
  function heureSous(ev) {
    const r = $("#cd-cadran").getBoundingClientRect(), e = 1180 / r.width;
    const ux = (ev.clientX - r.left - r.width / 2) * e, uy = (ev.clientY - r.top - r.height / 2) * e / K;
    let t = Math.atan2(-ux, uy) / (2 * Math.PI) * 24;
    if (t < 0) t += 24;
    return [t, Math.hypot(ux, uy)];
  }
  const sansMenu = (ev) => { if (ev.target.closest && ev.target.closest("[data-appui]")) ev.preventDefault(); };
  let prise = null, depart = null, enGeste = false, finGlisse = 0, finAnneau = 0, aRefaire = false;
  // L'appui long sur une pièce d'un plan l'ouvre ; le clic qui finit le geste ne compte pas.
  let appui = 0, appuiDe = null, avale = false;
  const lacherAppui = () => { clearTimeout(appui); appui = 0; };
  function ouvrirParAppui(id) {
    lacherAppui();
    avale = true;
    try { localStorage.setItem(CLE_APPUI, "1"); } catch { /* mémoire fermée : l'aide reste */ }
    S.piece = id;
    rendre();
  }
  function auPoser(ev) {
    avale = false;
    lacherAppui();
    const z = ev.target.closest("[data-appui]");
    if (z) { appuiDe = [ev.clientX, ev.clientY]; appui = setTimeout(() => ouvrirParAppui(z.dataset.appui), 480); return; }
    if (S.vue && planVu()) return; // un plan au centre : l'anneau ne se tourne pas
    const cad = ev.target.closest("#cd-cadran");
    if (cad && S.inc === "sonnette") return;
    if (cad) {
      const [, rho] = heureSous(ev);
      if (rho < 362 || rho > 548) return;
      prise = cad; enGeste = true; cad.setPointerCapture(ev.pointerId); cad.classList.add("tenu"); glisse(ev); ev.preventDefault(); return;
    }
    const c = ev.target.closest("[data-c]");
    if (!c) return;
    prise = c; c.setPointerCapture(ev.pointerId); depart = [ev.clientX, ev.clientY];
    enGeste = !c.dataset.lampe; // une ampoule attend de voir si on la touche ou si on glisse
    if (enGeste) glisse(ev);
  }
  function auBouger(ev) {
    if (appui && Math.hypot(ev.clientX - appuiDe[0], ev.clientY - appuiDe[1]) > 10) lacherAppui();
    if (!prise) return;
    if (!enGeste) { if (Math.hypot(ev.clientX - depart[0], ev.clientY - depart[1]) < 6) return; enGeste = true; }
    glisse(ev);
  }
  function auLacher() {
    lacherAppui();
    if (!prise) return;
    const c = prise;
    prise = null;
    if (c.id === "cd-cadran") { c.classList.remove("tenu"); finAnneau = Date.now(); }
    else if (enGeste) {
      if (c.dataset.lampe) finGlisse = Date.now();
      ordreCurseur(c.dataset.c, +c.getAttribute("aria-valuenow"));
      rendre();
    }
    enGeste = false;
    if (aRefaire) { aRefaire = false; rafraichir(); }
  }
  function glisse(ev) {
    if (prise.id === "cd-cadran") { const [t] = heureSous(ev); S.apercu = (Math.round(t * 4) / 4) % 24; majApercu(); return; }
    // le curseur a une épaisseur : sa course s'arrête à une demi-prise de chaque bord
    const plus = curseurPlus(prise.dataset.c);
    if (plus && plus.glisse) { plus.glisse(ev, prise); return; }
    const r = (prise.querySelector("[data-zone]") || prise).getBoundingClientRect(), genre = prise.dataset.c, m = +prise.dataset.marge || 0, vertical = plus ? !!plus.vertical : genre.startsWith("lampe") || genre === "volet";
    const v = vertical ? (r.bottom - m - ev.clientY) / (r.height - 2 * m) : (ev.clientX - r.left - m) / (r.width - 2 * m);
    regler(prise, Math.round(borne(v, 0, 1) * 100));
  }
  // Pendant le geste on ne redessine rien : on pousse la valeur dans les pièces déjà à l'écran.
  function regler(c, v) {
    const genre = c.dataset.c, p = piece(), sc = $(".feuille .salle");
    const poser = (e, x) => { e.style.setProperty("--v", x); e.setAttribute("aria-valuenow", x); };
    const dire = (e, x) => { e.classList.toggle("on", x > 0); e.querySelector("output").textContent = x ? `${x} %` : "éteinte"; };
    const bain = () => { if (sc) sc.style.setProperty("--moy", moyenne(p)); };
    const plus = curseurPlus(genre);
    if (plus) { const x = plus.regler ? plus.regler(c, v) : v; poser(c, x == null ? v : x); return; }
    if (genre === "volume") { if (!D.musique) return; D.musique.volume = v; const dv = $("#cd-volume-dit"); if (dv) dv.textContent = `${v} %`; }
    else if (genre.startsWith("consigne:")) { // au pas de la zone
      const z = D.zones.find((y) => y.id === genre.slice(9));
      if (!z) return;
      const [mi, ma] = bornesDe(z), pz = pasDe(z);
      z.consigne = borne(Math.round((ECH[0] + v / 10) / pz) * pz, Math.max(mi, ECH[0]), Math.min(ma, ECH[1]));
      v = surThermo(z.consigne);
      c.classList.toggle("monte", z.fait != null && z.consigne > z.fait); c.setAttribute("aria-valuetext", deg(z.consigne));
      const g = c.closest(".grande-zone");
      if (g) { g.querySelector(".pas output").textContent = deg(z.consigne); g.querySelector(".zone-mot").textContent = motZone(z); }
    }
    else if (!p) return;
    else if (genre === "volet") { p.volets.forEach((x) => { if (x.reglable) x.pos = v; }); const vd = $("#cd-volet-dit"); if (vd) vd.textContent = ditVolet(v); if (sc) sc.style.setProperty("--volet", v); }
    else if (genre === "maitre") { p.lampes.forEach((l) => { l.niveau = l.variable || v === 0 ? v : 100; }); const md = $("#cd-maitre-dit"); if (md) md.textContent = `${v} %`; $$('.feuille [data-c^="lampe:"]').forEach((e, i) => { const x = p.lampes[i] ? p.lampes[i].niveau : v; poser(e, x); dire(e, x); }); bain(); }
    else {
      const l = p.lampes[+genre.slice(6)];
      if (!l) return;
      if (!l.variable && v > 0) v = 100;
      l.niveau = v; dire(c, v);
      const mt = $('.feuille [data-c="maitre"]');
      if (mt) { poser(mt, niveauDe(p)); const md = $("#cd-maitre-dit"); if (md) md.textContent = `${niveauDe(p)} %`; }
      bain();
    }
    poser(c, v);
  }
  function auClavier(ev) {
    if (!estMonte) return;
    // Une fenêtre du hub ouverte par-dessus (réglages, notifications…) garde le clavier.
    if (document.querySelector("dialog[open]")) return;
    if (premier("clavier", ev)) return;
    if (ev.key === "Escape" && S.inc && S.inc !== "sonnette") { fermerInc(); rendre(); return; }
    if (ev.key === "Escape" && S.vue && !S.piece) { S.vue = null; rendre(); return; }
    if (ev.key === "Escape" && S.piece) { S.piece = null; if (S.ecran === "piece") S.ecran = "accueil"; rendre(); return; }
    const cible = ev.target;
    if (!cible || !cible.closest || !racine.contains(cible)) return;
    const z = cible.closest("[data-appui]");
    if (z && (ev.key === "o" || ev.key === "O")) { S.piece = z.dataset.appui; rendre(); ev.preventDefault(); return; }
    const c = cible.closest("[data-c]");
    if (c) { // les curseurs se règlent aussi au clavier
      const d = { ArrowRight: 5, ArrowUp: 5, ArrowLeft: -5, ArrowDown: -5, PageUp: 20, PageDown: -20 }[ev.key], bout = { Home: 0, End: 100 }[ev.key];
      if (d == null && bout == null) return;
      const genre = c.dataset.c;
      regler(c, bout ?? borne(+c.getAttribute("aria-valuenow") + d, 0, 100));
      const v = +c.getAttribute("aria-valuenow");
      rendre();
      differer(genre, () => ordreCurseur(genre, v));
      const e = $(`.feuille [data-c="${genre}"]`) || $(`[data-c="${genre}"]`);
      if (e) e.focus();
      ev.preventDefault(); return;
    }
    if (cible.id !== "cd-poignee") return;
    const pasH = { ArrowRight: 0.25, ArrowUp: 0.25, ArrowLeft: -0.25, ArrowDown: -0.25, PageUp: 1, PageDown: -1 }[ev.key];
    if (pasH) { S.apercu = (instant() + pasH + 24) % 24; majApercu(); ev.preventDefault(); }
    else if (ev.key === "Home") { S.apercu = null; S.jour = 0; rendre(); const p = $("#cd-poignee"); if (p) p.focus(); ev.preventDefault(); }
  }

  // ---------- le ciel, les dégradés partagés ----------
  function cielDerriere() {
    let g = 7;
    const alea = () => (g = (g * 16807) % 2147483647) / 2147483647;
    const semis = (n, max) => Array.from({ length: n }, () => `${(alea() * 100).toFixed(1)}vw ${(alea() * max).toFixed(1)}vh 0 ${(alea() * 0.7).toFixed(2)}px oklch(0.97 0.02 ${alea() < 0.3 ? 80 : 250} / ${(0.45 + alea() * 0.55).toFixed(2)})`).join(",");
    return h`<div id="cd-ciel" aria-hidden="true"><i class="etoiles" style="${`box-shadow:${semis(46, 62)}`}"></i><i class="etoiles e2" style="${`box-shadow:${semis(34, 54)}`}"></i><i class="etoiles e3" style="${`box-shadow:${semis(22, 46)}`}"></i><div class="pluie"><i></i><i class="p2"></i></div><div class="brume"><i></i><i class="b2"></i><i class="b3"></i></div></div>`;
  }
  const defs = () => h`<svg class="defs" width="0" height="0" style="width:0;height:0" aria-hidden="true" focusable="false"><defs>
    <radialGradient id="cd-fen-lampe" cx="0.5" cy="0.68" r="0.85"><stop offset="0" style="stop-color:var(--lampe-coeur)"/><stop offset="0.48" style="stop-color:var(--lampe)"/><stop offset="1" style="stop-color:var(--lampe-fond)"/></radialGradient>
    <linearGradient id="cd-fen-verre" x1="0" y1="0" x2="0.4" y2="1"><stop offset="0" style="stop-color:var(--verre-a)"/><stop offset="1" style="stop-color:var(--verre-b)"/></linearGradient>
    <pattern id="cd-fen-lames" x="0" y="5.5" width="40" height="3.5" patternUnits="userSpaceOnUse"><rect width="40" height="3.5" style="fill:var(--lame)"/><rect width="40" height="0.7" style="fill:var(--lame-clair)"/><rect y="2.7" width="40" height="0.8" style="fill:var(--lame-ombre)"/></pattern>
    <clipPath id="cd-amp"><path d="M21 0h18v9c0 9 19 15 19 39a28 28 0 0 1-56 0c0-24 19-30 19-39Z"/></clipPath>
    <linearGradient id="cd-amp-lumiere" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:var(--lampe-coeur)"/><stop offset="0.3" style="stop-color:var(--lampe)"/><stop offset="1" style="stop-color:var(--lampe-fond)"/></linearGradient>
    <linearGradient id="cd-eau-chaude" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:var(--chauffe)"/><stop offset="0.55" style="stop-color:color-mix(in oklab, var(--chauffe) 45%, var(--air))"/><stop offset="1" style="stop-color:var(--air)"/></linearGradient>
    <pattern id="cd-fen-fentes" x="0" y="5.5" width="40" height="3.5" patternUnits="userSpaceOnUse"><rect y="2.7" width="40" height="0.8" style="fill:var(--lampe)"/></pattern>
  </defs></svg>`;

  // ---------- l'API ----------
  let minute = 0;
  function lire() {
    let d;
    try { d = normaliser(hote.donnees()); } catch (e) { console.error("cadran : données", e); return null; }
    const maintenant = Date.now();
    attentes = attentes.filter((a) => a.fin > maintenant);
    for (const a of attentes) { try { a.changer(d); } catch { /* une pièce disparue : rien à garder */ } }
    return d;
  }
  function monter(el, h0) {
    if (estMonte) demonter();
    racine = el; hote = h0 || {};
    D = lire();
    if (!D) D = normaliser({});
    estMonte = true;
    ciel = cielDerriere();
    app = document.createElement("div");
    app.id = "cd-app";
    racine.replaceChildren(ciel, defs(), app);
    racine.addEventListener("click", auClic);
    racine.addEventListener("pointerdown", auPoser);
    racine.addEventListener("pointermove", auBouger);
    racine.addEventListener("pointerup", auLacher);
    racine.addEventListener("pointercancel", auLacher);
    racine.addEventListener("contextmenu", sansMenu);
    document.addEventListener("keydown", auClavier);
    derniereCle = signature(D) + cleImages();
    partout("monter");
    evenements(null);
    rendre();
    // il avance seul à chaque minute
    const top = () => { minute = setTimeout(() => { rafraichir(); top(); }, 60000 - (Date.now() % 60000) + 50); };
    top();
  }
  function demonter() {
    if (!estMonte) return;
    partout("demonter");
    estMonte = false;
    clearTimeout(minute); clearTimeout(minuteSonnette); minute = minuteSonnette = 0;
    for (const t of differes.values()) clearTimeout(t);
    differes.clear();
    racine.removeEventListener("click", auClic);
    racine.removeEventListener("pointerdown", auPoser);
    racine.removeEventListener("pointermove", auBouger);
    racine.removeEventListener("pointerup", auLacher);
    racine.removeEventListener("pointercancel", auLacher);
    racine.removeEventListener("contextmenu", sansMenu);
    lacherAppui(); scenes.clear();
    document.removeEventListener("keydown", auClavier);
    racine.replaceChildren();
    racine.removeAttribute("data-theme");
    for (const p of ["--fond-a", "--fond-b", "--halo"]) racine.style.removeProperty(p);
    racine = app = ciel = null; hote = null; D = null;
    attentes = []; prise = null; enGeste = false; aRefaire = false;
    Object.assign(S, { ecran: "accueil", vue: null, jour: 0, apercu: null, piece: null, inc: null, spi: 0, vient: null, railDe: null, railVers: null, sonnette: null, photo: null, clePhoto: null });
    dernierTrace = derniereCle = ""; dernierQuart = -1;
  }
  function rafraichir() {
    if (!estMonte) return;
    if (prise) { aRefaire = true; return; } // pendant un geste : on attend le relâchement
    const d = lire();
    if (!d) return;
    const avant = D;
    D = d;
    const cle = signature(d) + cleImages();
    evenements(avant);
    if (cle === derniereCle && Math.floor(D.maintenant * 4) === dernierQuart) { majApercu(); majMusique(); partout("maj"); return; }
    derniereCle = cle;
    rendre();
  }
  // Point d'entrée d'essai (banc, captures) : poser l'écran comme on veut.
  function aller(o = {}) {
    if (!estMonte) return;
    if (o.ecran) S.ecran = o.ecran === "chauffage" || o.ecran === "piece" || ecranPlus(o.ecran) ? o.ecran : "accueil";
    if (o.vue !== undefined) S.vue = o.vue || null;
    if (o.piece !== undefined) S.piece = o.piece || null;
    if (S.ecran === "piece" && !S.piece && D.pieces[0]) S.piece = D.pieces[0].id;
    if (S.ecran !== "piece" && o.ecran) S.piece = null;
    if (o.jour !== undefined) S.jour = borne(+o.jour || 0, 0, D.jours.length - 1);
    if (o.apercu !== undefined) S.apercu = o.apercu == null ? null : +o.apercu;
    if (o.inc !== undefined) {
      if (!o.inc) S.inc = null;
      else if (o.inc === "agenda" && o.jour === undefined) { S.inc = null; ouvrirInc("agenda"); }
      else S.inc = o.inc;
    }
    rendre();
  }

  // Les outils du moteur, donnés une fois à chaque extension. `d()`, `hote()`, `racine()` se lisent au moment
  // de s'en servir (ils changent) ; `S` est l'état de l'écran, une extension y range le sien sous son nom.
  let boite = null;
  const outilsExt = () => boite || (boite = Object.freeze({
    h, sg, ic, traces, nb, deg, pc, hm, horloge, heure, duree, pluriel, borne, majuscule, liste, lisse, melange, sansUrl, minSec,
    S, d: () => D, hote: () => hote, racine: () => racine, monte: () => estMonte, $: (s) => (racine ? racine.querySelector(s) : null), $$: (s) => (racine ? [...racine.querySelectorAll(s)] : []),
    normaliser, ordre, rendre, rafraichir, differer, calme, ouvrirInc, fermerInc,
    jour, instant, enDirect, moment, soleil, clarte, themeVoulu, hauteurSoleil, ambiance, segA, nomChauffe, enChauffe,
    allumees, totalAllumees, niveauDe, voletDe, voletsOuverts,
    accueil, tete, outils, rail, bas, cloche, gabarit, talon, prise: prise_, thermo, curseur, pas, nomMode, maison, maisonDessinee, images, defs, cielDerriere, dehors,
    pos, xy, arc, arcs, morceaux, K,
    fen, pac, ballon, radiateur, // lot 2 : la page Énergie dessine ces objets dans sa maison en coupe
    inserer, recit, arcsChauffe, spiXY, spiDedans, spiCentre, spiListe, spiMot,
  }));
  function etendre(nom, fabrique) {
    if (typeof nom !== "string" || typeof fabrique !== "function" || EXT.some((e) => e.nom === nom)) return;
    const e = fabrique(outilsExt()) || {};
    EXT.push({ ...e, nom });
    if (estMonte) { derniereCle = ""; rafraichir(); }
  }

  return Object.freeze({
    monter, demonter, rafraichir, aller, etendre,
    monte: () => estMonte,
    // Les fonctions sans écran, pour les essais (node --test).
    essai: Object.freeze({
      h, sg, analyser, nb, deg, heure, horloge, duree, pluriel, liste, melange, clarte, moment, pos, morceaux, ambiance, normaliser, signature, changement, spiMot, fil, confortDe, calqueVu, calqueDuMoment,
      // Poser D et l'état de l'écran sans rien dessiner, puis lire ce que la maison dirait.
      poser: (d, s = {}) => { D = normaliser(d); Object.assign(S, { jour: 0, apercu: null, inc: null, piece: null, ...s }); },
      recit: () => recit(), phrase: () => phrase(), etatPiece: (id, long) => etatPiece(D.pieces.find((p) => p.id === id), long),
      prochains: () => prochains().map(({ i, a, b, nom }) => ({ i, a, b, nom })), voletDe: (id) => voletDe(D.pieces.find((p) => p.id === id)),
      reponses: () => lesReponses().map((x) => x.slice(0, 3)), totalAllumees: () => totalAllumees(), voletsOuverts: () => voletsOuverts(), voletsAOuvrir: () => voletsAOuvrir(), voletsFermes: () => voletsFermes(), tousVolets: () => tousVolets(),
    }),
  });
})();
