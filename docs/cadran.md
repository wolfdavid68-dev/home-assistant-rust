# Étape 106 : l'apparence « Cadran », expliquée

![L'apparence Cadran : la maison au centre d'un anneau de 24 heures, l'heure en grand au-dessus, le chauffage à droite, une fenêtre par pièce en bas](images/cadran.png)

## Le but

Les apparences v3 et v4 montrent la maison **maintenant**. « Cadran » montre aussi **la journée** :
la maison est posée au centre d'un anneau de 24 heures couché au sol, minuit devant, midi derrière.
Le soleil (ou la lune) est une poignée : on la tourne, et tout l'écran passe à l'heure regardée, le
ciel, la lumière sur la maison, le chauffage prévu, les rendez-vous. On relâche, on touche
**En direct**, et on revient au présent.

C'est une troisième apparence, à côté de v3 et de v4 : rien n'est retiré.

## Ce qu'elle montre

- **L'anneau** : le ciel du jour (nuit, aube, jour, crépuscule, aux heures du soleil), le
  **chauffage** prévu (confort, éco) et les rendez-vous de l'**agenda**. Le passé est estompé.
- **La phrase** en haut à gauche dit l'essentiel : « Bonsoir Camille. Il gèle dehors, 23 lampes sont
  allumées et 5 volets sont encore ouverts. » Un événement (le lave-linge a fini) s'y annonce, avec
  **C'est vu**.
- **Le pilote** sous l'anneau : ▶ fait défiler la journée, **‹ 1 h** et **1 h ›** avancent d'une
  heure, **En direct** ramène au présent. Les jours suivants se choisissent dessous.
- **La rue** en bas : une fenêtre par pièce, éclairée si une lampe y est allumée, le volet à sa
  hauteur. Toucher la fenêtre allume ou éteint la pièce ; sa feuille s'ouvre sur une **scène** vue de
  l'intérieur, où chaque ampoule se touche et se dose, et où le volet se tire par sa barre.
- **Le chauffage** : les consignes en haut à droite, et une page à part avec un thermomètre par zone,
  le schéma de la pompe à chaleur et la **semaine en spirale** (un tour par jour).
- **L'agenda et la musique** s'ouvrent en feuille sur le côté, sans cacher la maison ; **Tout
  l'agenda** et **Toute la musique** mènent aux pages complètes.
- **La sonnette** : quand on sonne, la photo prend la place de la maison, jusqu'à **C'est vu** ou la
  fin du délai.
- **Toute la maison** (la grille, dans le rail ou en haut sur un téléphone) ouvre le tableau de bord
  complet ; le bouton **Cadran** de son en-tête en revient. Sur une tablette murale, le retour se fait
  aussi tout seul, après deux minutes sans contact.

Sans [dessin de la maison](images-ia.md), une petite maison dessinée prend sa place : ses fenêtres
s'éclairent avec les lampes.

## La régler

Dans **Réglages**, **Apparence** : choisis **Cadran**. Comme v3 et v4, c'est un réglage **de cet
appareil seulement**. Le choix « jour et nuit » vaut aussi ici : en **Automatique**, l'écran suit
l'heure regardée sur l'anneau (sombre la nuit, clair le jour) ; **Clair** et **Sombre** le fixent.

## Ce que le hub ne sait pas, Cadran ne l'invente pas

- **Le programme du chauffage** vient des [automatisations](etape-5-automatisations.md) à heure fixe qui
  règlent un préréglage (`climate.set_preset_mode`, confort ou éco). Une automatisation soumise à une
  autre condition que le jour de la semaine (l'agenda, une présence) compte si elle a agi à son
  dernier passage : l'anneau montre donc le jour habituel, pas l'exception d'un jour particulier. Une
  automatisation déclenchée par un état n'est pas une heure du programme. Si rien n'est lisible
  sûrement, l'anneau du chauffage et la spirale ne s'affichent pas. Seul un compte qui peut lire les
  automatisations les voit.
- **La sonnette** n'a ni vidéo ni réponse : c'est la dernière photo.
- Une prévision absente, un thermostat sans mesure, une enceinte muette : l'élément est retiré.

Pas encore dans cette apparence : la page Énergie (le bouton ouvre la fenêtre Énergie du tableau de
bord), une veille à elle (l'[écran de veille](veille.md) habituel reste), le réglage des heures du
chauffage depuis l'anneau.

## Sécurité

Rien de nouveau côté serveur : Cadran affiche ce que le tableau de bord a déjà reçu, avec les droits
du compte, et chaque geste passe par les mêmes services (une pièce protégée demande toujours sa
validation). La politique de sécurité du contenu ne change pas : ses deux motifs et ses polices sont
des fichiers du hub, aucun style n'est écrit dans le HTML.

Son écran est construit par des gabarits (`h` pour le HTML, `sg` pour les dessins) qui créent les
éléments un à un : ce qui vient du hub (noms des pièces, titres des rendez-vous, morceaux) n'est
posé que comme texte ou comme valeur d'attribut, jamais interprété comme du balisage. Le test qui
interdit `innerHTML` dans les scripts couvre ces fichiers comme les autres.

## Comment c'est construit

| Fichier | Rôle |
| ------- | ---- |
| [web/cadran.js](../crates/ha-api/web/cadran.js) | Le moteur : l'anneau, la maison, les feuilles, les gestes. Un seul nom global, `cadranMoteur` (`monter`, `demonter`, `rafraichir`, `aller`). Il ne connaît pas le hub : il lit ses données et envoie ses ordres par l'hôte qu'on lui donne |
| [web/cadran-donnees.js](../crates/ha-api/web/cadran-donnees.js) | L'hôte : l'état du hub mis en forme (`cadranDonnees`), les ordres (`cadranOrdres`), l'image de la maison et son masque (`cadranImage`), la sonnette (`cadranSonne`), et quand monter l'écran (`cadranShouldShow`, `updateCadran`) |
| [web/cadran-icones.js](../crates/ha-api/web/cadran-icones.js) | Les icônes (Tabler, licence MIT), en données |
| [web/cadran.css](../crates/ha-api/web/cadran.css) | La feuille, tout sous `#cadran` : rien ne change tant que l'apparence n'est pas choisie, et rien de la feuille du tableau de bord ne s'y applique |
| [web/hub-v3.js](../crates/ha-api/web/hub-v3.js), [web/app.js](../crates/ha-api/web/app.js) | Le choix enregistré (`hubV3Style`), l'attribut `data-accueil="cadran"` |
| [web/hub.js](../crates/ha-api/web/hub.js), [web/tiles.js](../crates/ha-api/web/tiles.js) | `updateHub` monte et rafraîchit aussi Cadran ; sous lui, le tableau ne se redessine pas |
| [web/sonnette.js](../crates/ha-api/web/sonnette.js) | Un coup de sonnette va à Cadran quand il est à l'écran |
| [src/web.rs](../crates/ha-api/src/web.rs) | Les fichiers servis (scripts, feuille, motifs, polices) |

Polices : Bricolage Grotesque (avec son axe de largeur, pour l'heure) et Atkinson Hyperlegible Next,
licence OFL (`web/fonts/OFL-*.txt`).

Essayé dans le navigateur avec la politique de sécurité du hub, sur un ordinateur (1440 × 900), une
tablette (1280 × 800) et un téléphone, en sombre et en clair : l'accueil, l'heure qu'on promène, une
pièce, le chauffage, l'agenda, la musique, la sonnette, l'écran de veille et le réveil, les réglages,
« Toute la maison » et le retour, le passage de Cadran à v4 puis v3 et retour. Aucune erreur
JavaScript, aucun refus de la politique de sécurité.
