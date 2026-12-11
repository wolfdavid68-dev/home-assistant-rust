# Étape 108 : la fenêtre d'un volet, expliqué

## Le but

Jusqu'ici, un volet se commandait par ▲ ■ ▼ et, selon l'écran, un curseur, un bouton
« Mi-hauteur » ou une petite fenêtre propre à la v4. Pour le mettre au tiers, il fallait viser un
curseur étroit, et chaque apparence le faisait à sa façon.

Home Assistant 2026.12 a refait la fenêtre de ses volets : un dessin du volet qu'on touche, les
trois boutons dessous, la position demandée montrée pendant le mouvement, des positions favorites.
Le hub reprend cette idée, avec son propre code, dans **une seule fenêtre** partagée par les trois
apparences (v3, v4, Cadran).

## Ce qu'on y fait

- **Le dessin** : la fenêtre, son coffre, et le volet à lames qui descend. Il montre la position
  réelle (« 40 % ouvert » à côté, en grand).
  - **Toucher** le dessin met le volet à cet endroit : le bas du volet vient sous le doigt (en
    haut : ouvert, en bas : fermé ; près des bords, le bord).
  - **Glisser** part de la position actuelle (ou de celle déjà demandée) : on ne saute pas là où le
    doigt s'est posé. Descendre ferme, monter ouvre. L'ordre part quand on lâche.
  - **Au clavier**, le dessin est un curseur (`role="slider"`, vertical) : ↑ / → ouvrent de 5 %,
    ↓ / ← ferment de 5 %, Page ↑ / Page ↓ de 20 %, Début = fermé, Fin = ouvert. Un seul ordre
    part, un instant après la dernière touche. Le lecteur d'écran lit « Ouvert à 40 %, demandé
    70 % ».
- **Ouvrir / Stop / Fermer**, sous le dessin. « Ouvrir » est grisé sur un volet déjà grand ouvert,
  « Fermer » sur un volet fermé.
- **Le repère fantôme** : pendant le mouvement, la position demandée est un voile léger avec une
  lame en pointillé, et « En route vers 70 % » s'affiche. Le volet dessiné, lui, reste la position
  que donne le hub : on voit l'écart. Le repère s'efface quand le volet y est (à 1 % près), après
  Stop, ou au bout de 90 s. Les volets Somfy ne disent pas « en mouvement » (seulement ouvert ou
  fermé et leur position) : c'est la demande, gardée par la page, qui fait le repère.
- **Les positions favorites** : une touche chacune (« Mi-hauteur », « 30 % »). « Modifier » montre
  une croix sur chacune pour la retirer, et « Garder 30 % » pour ajouter la position du dessin
  (celle demandée, sinon la réelle). Jusqu'à 8 par volet, ni 0 ni 100 (ils ont leurs boutons).
  Sans choix, un volet réglable a « Mi-hauteur ».
- Un volet **sans position** (moteur RTS) n'a que les trois boutons ; un compte **en lecture seule**
  voit la fenêtre sans pouvoir rien envoyer.

## Où elle s'ouvre

| Apparence | Depuis |
| --- | --- |
| v3 | le nom d'un volet, dans les lignes « Volets » sous le dessin, et le nom d'une tuile de volet (onglets, fenêtre d'une pièce) |
| v4 | la touche au dessin de volet devant Ouvrir / Mi-hauteur / Fermer (page d'une pièce), un volet touché sur le dessin, et la ligne « Volet » d'une pièce qui n'en a qu'un ; elle remplace l'ancienne incrustation du volet |
| Cadran | « Position et favoris » (ou une touche par volet) sous la télécommande, dans la feuille d'une pièce |

Un volet ouvert, même un peu, se distingue : son icône à la couleur d'accent dans les lignes et les
tuiles de la v3 (déjà le cas), sa touche teintée du bleu des volets dans la v4.

## Où sont gardés les favoris

Sur **l'appareil** (`localStorage`, clé `ha-volet-favoris`, `{"cover.salon": [50, 30]}`), comme les
scènes de la vue hub. Raisons :

- le hub n'a pas de réglage par appareil côté serveur ouvert à tous : l'assemblage du dessin
  (`/api/home/drawing`) ne s'écrit qu'en administrateur, et ajouter un favori ne doit pas demander
  ce droit ;
- en créer un voulait une nouvelle route, son stockage, ses droits et ses tests, pour une liste de
  quelques nombres ;
- un favori ne commande rien de lui-même : il ne fait que préremplir un ordre.

La limite : la tablette murale et le téléphone ont chacun leurs favoris. Si l'on veut un jour les
partager, il faudra une route `/api/…` pour les préférences d'affichage par appareil.

## L'habillage de chaque apparence

La fenêtre est un `<dialog>` créé par `volet.js` avec les classes des fenêtres
(`FENETRE.petite`, `fenetres.js`) et les jetons du thème (`bg-card`, `stroke-accent`…) :

- **v3** : les couleurs du thème choisi ; le dessin a un fond plein, pour ne pas laisser voir à
  travers les cartes en verre ;
- **v4** : `dialog.history-dialog` reçoit l'indigo ou la crème de la v4 et son titre en Instrument
  Serif (`hub-v3.css`), comme Réglages ou le journal ;
- **Cadran** : `:root[data-accueil="cadran"] dialog` donne la pierre, les touches satinées et
  l'encre ; `cadran.css` y ajoute le dessin dans un puits, la vitre au bleu du jour, la position
  choisie en encre.

## Comment c'est construit

- `volet.js` : la fenêtre (une seule, refaite à chaque changement du volet ouvert), le dessin en
  SVG construit nœud par nœud (pas d'`innerHTML`, pas d'attribut `style` : la hauteur du volet est
  un `transform` posé par le CSSOM), les gestes (Pointer Events, `setPointerCapture`), le clavier,
  les favoris. Les calculs sans écran (position du doigt, glissé, favoris, repère) sont testés dans
  `tests/volet.test.mjs`.
- `app.js` prévient la fenêtre à chaque changement d'état (`voletEtatChange`).
- Les ordres passent par `serviceStatus` (`cover.set_cover_position`, `open_cover`, `stop_cover`,
  `close_cover`) : un refus s'écrit dans la fenêtre, un ordre en attente de validation aussi.
- Cadran : le moteur (`cadran.js`) ne lit rien du hub ; il dessine les touches
  `data-fenetre-volet` et envoie l'ordre `fenetreVolet`, que l'hôte (`cadran-donnees.js`)
  transmet à `ouvrirVolet`.

## Vérifié

Sur un banc qui sert le front de la branche avec les vraies données du hub en lecture seule
(toute écriture refusée et notée : aucun volet n'a bougé), en v3, v4 et Cadran, sur téléphone et
écran large : toucher (ordre à 30 %), glisser (de 30 à 50 %), clavier (deux flèches, un seul
ordre ; Début = fermé), Stop, Fermer, un favori, ajouter et retirer des favoris, Échap, le focus
rendu, aucune erreur ni violation de la CSP.
