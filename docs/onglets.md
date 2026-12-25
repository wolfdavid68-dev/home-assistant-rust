# Étape 38 : les onglets du tableau de bord, expliqués

![L'onglet « Garage » : seulement le garage et la buanderie, ses boutons rapides sous le dessin](images/onglets-garage.png)

## Le but

Comme sur les tableaux de domo-blog (Maison, Piscine, Garage, Solaire…), plusieurs **onglets**,
chacun avec :

- son **nom** ;
- son **dessin** : fond de jour, fond de nuit, calques et valeurs ([étape 36](plan-architecte.md)) ;
- ses **boutons rapides** ([étape 37](maquette.md)) ;
- les **pièces** qu'il montre : un onglet « Garage » ne montre que le garage (ses tuiles, ses
  volets, ses appareils) ; sans pièce cochée, l'onglet montre toute la maison.

Les onglets apparaissent dans la mise en page « tableau » (thème Maquette et styles plan) : en
haut à gauche de la barre sur un grand écran, sur une ligne qu'on fait défiler sur téléphone.

## Régler les onglets

**Mon compte → Dessin de la maison… → Onglets** (administrateur) :

![La fenêtre de réglage : l'onglet à régler, son nom, ses pièces](images/onglets-reglage.png)

- **choisir l'onglet** à régler : tout le reste de la fenêtre (images, fonds, calques, valeurs,
  boutons) concerne cet onglet ; les images, elles, sont communes ;
- **+ Nouvel onglet**, le **renommer**, cocher ses **pièces** ;
- **Mettre en premier** : le premier onglet s'ouvre par défaut ;
- **Retirer cet onglet** (il en reste toujours un).

Rien n'est enregistré avant « Enregistrer ». Ton réglage d'avant les onglets devient l'onglet
« Maison », sans rien perdre.

## Un plan à part (étape 109)

Un onglet peut montrer **les mêmes pièces autrement** : l'intérieur d'un étage, vu d'en haut, avec ses
lampes. Coche **Plan à part** dans ses réglages (`"standalone": true`) : ses pièces se touchent et
s'éclairent comme ailleurs, mais l'accueil v4 ne le prend pas pour un étage. Les fenêtres des pièces,
leur chauffage et leur barre du haut restent donc ceux des autres onglets.

Dans **Cadran**, chaque plan à part a sa petite place à côté de la maison (deux au plus) et prend le
centre quand on le touche : une pièce s'y allume d'un toucher, s'ouvre d'un appui long. La valeur
affichée à côté de son nom est celle du premier thermostat (`climate.…`) posé sur l'onglet.

Une version du hub d'avant cette étape ne connaît pas ce réglage : elle affiche le dessin par défaut
tant qu'elle tourne, sans rien effacer.

## L'onglet retenu

Chaque écran retient son onglet (dans le navigateur) : la tablette du garage reste sur « Garage »,
la télé du salon sur « Maison ».

![Sur téléphone : les onglets sur une ligne, sous l'en-tête](images/onglets-telephone.png)

## Sécurité

- Les onglets sont vérifiés par le serveur : 1 à 8, des identifiants courts et uniques
  (`a-z 0-9 -`), des noms de 30 caractères au plus, et des pièces qui existent dans `areas.yaml`.
  Puis le dessin de chacun, comme avant.
- Un invité ne voit, dans chaque onglet, ni les calques, ni les valeurs, ni les boutons des
  appareils qui lui sont cachés.
- Une image ne peut pas être retirée tant qu'un onglet s'en sert.
- Le journal d'audit note la liste des onglets à chaque enregistrement.

## Comment c'est construit

- `ha-api/src/drawing.rs` : l'assemblage devient `{"pages": [...]}`. Chaque onglet (`Page`) a un
  `id`, un `name`, ses `areas`, et les champs du dessin. Ce qui était rangé avant (un seul dessin)
  est relu comme l'onglet « Maison » (`parse_stored`).
  Un contenu rangé illisible (par exemple après un retour à une version plus ancienne) affiche le
  dessin par défaut avec un avertissement dans le journal. S'il est ensuite remplacé depuis
  l'éditeur, l'ancien contenu est copié dans le journal et l'audit le signale.
- `house.js` : `selectPage` affiche un onglet et met les pièces dans `pageAreas`, que `app.js` lit
  pour le plan des pièces et les sections (`shownAreas`) ; l'onglet retenu est dans
  `localStorage` (`ha-page`).
- La fenêtre de réglage travaille sur une copie de tous les onglets (`drawingEdit.pages`) ; le
  formulaire règle celui qui est choisi (`drawingEdit.draft`).
