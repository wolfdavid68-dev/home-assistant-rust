# Le planning du chauffage, expliqué

## Le but

Chauffer chaque pièce comme tu l'as décidé, sans y repenser : confort le matin, réduit la nuit, éco
les jours d'absence, un coup de chaud quand tu rentres, une pause quand tu aères. Et si un ordre ne
passe pas, le savoir. C'est le chauffage « à la Velair » (le planning de [cgonfer/velair](https://github.com/cgonfer/velair),
licence MIT, réécrit en Rust dans le crate `ha-climat`) : un planning par semaine pour chaque
thermostat, des profils, des modes de la maison, un envoi fiable des ordres et le suivi de la
qualité de l'air.

Il ne remplace pas [le thermostat](thermostat.md) (qui allume un radiateur sur une prise d'après un
thermomètre) : il **pilote** des entités `climate.*` qui existent déjà (le thermostat du hub, les
têtes Somfy, un climatiseur…) en leur envoyant le bon mode, le bon préréglage ou la bonne consigne
à la bonne heure.

## Le principe en une image

```mermaid
flowchart LR
  P[Planning de la zone<br/>blocs par jour] --> R{Quel ordre ?}
  M[Mode de la maison<br/>profils] --> R
  F[Pause, coup de chaud,<br/>réglage manuel] --> R
  R --> E[Envoi fiable<br/>et contrôle]
  E --> T[climate.rdc, climate.etage…]
  T -- changement manuel --> R
  R --> O[Entités et événements<br/>pour les automatisations]
```

Tout se règle par des **services** `climat.*` : l'écran du chauffage, les automatisations et
Assist passent par le même chemin. Rien n'est écrit dans un fichier YAML.

## Les zones, et le mode « observation »

Une **zone** est un thermostat géré (`climate.rdc`, `climate.etage`, `climate.salon`…) ou un
**groupe de pièces** (plusieurs appareils qui reçoivent le même ordre). Tant qu'aucune zone n'est
ajoutée, le moteur ne fait rien.

```yaml
action: climat.add_zone
target:
  entity_id: climate.salon
data:
  name: Salon          # facultatif
```

**Une zone ajoutée est « en observation »** (c'est un ajout par rapport à Velair) : le moteur
calcule tout, affiche tout, publie les entités et dit *ce qu'il enverrait*
(`sensor.climat_salon_envoi`, attribut `would_send`), mais **aucun ordre ne part** et les
changements faits sur l'appareil ne sont pas suivis. C'est fait pour comparer avec tes
automatisations actuelles avant de leur confier le chauffage (voir la dernière section).

Passer en pilotage réel est un geste explicite :

```yaml
action: climat.set_zone_options
target:
  entity_id: climate.salon
data:
  observe_only: false
```

Les autres réglages de zone : `enabled` (une zone désactivée ne reçoit plus aucun bloc), `name`,
`day_layout` (`individual`, `weekdays_weekend` : lundi à vendredi puis samedi-dimanche, `all` :
les sept jours ensemble).

## Les blocs : le planning d'une journée

Une journée est une liste de **blocs** : une heure de début et ce que l'appareil doit faire.
Un bloc dure jusqu'au suivant, y compris au-delà de minuit (le dernier bloc d'hier se prolonge tant
qu'aucun bloc d'aujourd'hui ne commence). Quatre sortes de blocs :

| `action` | Ce qu'il fait | Exemple |
| --- | --- | --- |
| `set_temperature` | une consigne (`temperature`) ou une plage (`target_temp_low` + `target_temp_high`), avec éventuellement `hvac_mode` et des options | `{"start": "06:30", "temperature": 21}` |
| `set_hvac_mode` | un mode seul (`heat`, `cool`, `off`…) | `{"start": "23:00", "action": "set_hvac_mode", "hvac_mode": "off"}` |
| `set_climate_options` | un préréglage (`preset_mode`), la ventilation, l'oscillation… | `{"start": "06:15", "action": "set_climate_options", "preset_mode": "confort"}` |
| `turn_off` | arrêt | `{"start": "09:00", "action": "turn_off"}` |

Les têtes **Somfy** (`climate.rdc`, `climate.etage`) se pilotent par **préréglage** (`confort`,
`eco`…), pas par degrés : leurs blocs sont des `set_climate_options`. Le préréglage `programme`,
qui rend la main au programme interne du thermostat, n'est jamais utilisé : il n'est pas proposé,
un bloc qui le demande est refusé, et un thermostat qui y repasse de lui-même est remis sur le bloc
courant, quelle que soit la politique des changements faits sur l'appareil. Le moteur sait ce
que chaque appareil accepte (ses modes, ses préréglages, ses bornes, son pas) et refuse, à
l'enregistrement, un bloc qu'il ne comprendrait pas. Les consignes restent dans les bornes de la maison (5 à 35 °C par défaut, `climat.set_settings`).

Un bloc peut aussi **référencer un préréglage de bloc** nommé (`preset_key`, par exemple « Confort »
ou « Nuit ») : en changeant le préréglage, tous les blocs qui s'y réfèrent changent
(`climat.update_block_preset`).

```yaml
action: climat.set_daily_schedule
target:
  entity_id: climate.rdc
data:
  weekdays: [monday, tuesday, wednesday, thursday, friday, saturday, sunday]
  blocks:
    - {start: "06:15", action: set_climate_options, preset_mode: confort}
    - {start: "21:30", action: set_climate_options, preset_mode: eco}
```

Une semaine **vide** n'envoie rien : l'appareil garde son état. `climat.copy_day_schedule` copie une
journée vers d'autres jours ou d'autres zones, `climat.clear_schedule` vide un jour ou la semaine.

Aux **changements d'heure**, une heure qui n'existe pas (2 h 30 le jour du passage à l'heure d'été)
est appliquée à la première minute valide qui suit ; une heure qui se répète est appliquée la
première fois.

## Les modèles de journée

Un **modèle** est une journée type réutilisable. Six sont fournis : *Journée à la maison*,
*Journée de travail*, *Confort toute la journée*, *Réduit la nuit*, *Journée arrêtée* et *Journée
vide* (`climat.save_template` en crée d'autres). Une journée peut être **liée** à un modèle :

- lien **complet** (`full`) : la journée *est* le modèle ; modifie le modèle, toutes les journées
  liées suivent ;
- lien **par heures** (`hours`) : seules les heures viennent du modèle, chaque créneau garde son
  propre réglage ;
- **copie indépendante** (`unlink_template`) : la journée devient la sienne.

## Les profils

Un **profil** dit, zone par zone, ce qu'il faut faire pendant qu'il est actif : suivre le planning
par défaut de la zone (`normal`), appliquer **un autre planning** propre au profil (`schedule`), ou
**mettre la zone en pause** (`pause`, avec `none` : l'appareil garde son état, ou `turn_off` :
arrêt). Exemples : « Jour de travail », « Vacances » (pause avec arrêt, ou hors-gel), « Invités ».

```yaml
action: climat.save_profile
data:
  profile:
    key: jour
    name: Jour
    zones:
      climate.rdc:   {behavior: schedule, schedule: {tuesday: {blocks: ["…"]}, "…": {}}}
      climate.etage: {behavior: pause, action: none}
```

Un profil ne s'active pas tout seul : on l'active par un **mode** (ci-dessous) ou directement
(`climat.activate_profile`, `climat.activate_profiles` pour en cumuler plusieurs ; si deux profils
de la liste couvrent la même zone, c'est le **premier** qui décide).

## Les modes de la maison et les exceptions

Un **mode** est un nom (« Jour », « Vacances », « Invités ») qui active un ou plusieurs profils d'un
coup. Il se choisit avec `select.climat_mode` : *Défaut* (aucun profil : les plannings par défaut),
le nom d'un mode, ou *Manuel* (une sélection libre de profils). `switch.climat_planning` allume ou
éteint tout le planning.

```yaml
action: select.select_option
target:
  entity_id: select.climat_mode
data:
  option: Jour
```

Une **exception** applique un profil à **une seule pièce** par-dessus le mode (`climat.set_zone_profile`,
`climat.apply_profiles` ; `climat.clear_profile_overrides` les retire) : « le mode Jour partout,
sauf le bureau en Invités ». Un mode ne peut pas contenir deux profils qui se recouvrent sur la
même zone, et « Défaut » et « Manuel » sont des noms réservés.

## La pause

- **Pause globale** (`climat.pause`, `climat.resume`, ou `switch.climat_planning` éteint) : plus
  aucun ordre pour aucune zone, avec ou sans fin (`duration_minutes`). À la reprise, le bloc courant
  est renvoyé.
- **Pause d'une zone** (`climat.pause_zone`) : pour une durée, ou jusqu'au prochain bloc
  (`until_next_block: true`), avec `action: none` (l'appareil reste tel quel) ou `turn_off`. Elle
  garde une **raison** (`pause_id`) : plusieurs raisons peuvent se cumuler (la fenêtre ouverte et
  l'absence), la zone ne reprend que quand la dernière est levée (`climat.resume_zone`,
  `resume_all: true` pour toutes).

## Le coup de chaud

`climat.boost` impose une consigne (ou un préréglage, un mode…) à une zone pour une durée de 1
minute à 7 jours :

```yaml
action: climat.boost
target:
  entity_id: climate.salon
data:
  duration_minutes: 90
  temperature: 22
```

À la fin, la zone retrouve **le bloc courant du planning** (c'est un écart voulu avec Velair, qui
restaurait l'état d'avant : un coup de chaud pris à 21 h ne ramène pas l'état de l'après-midi). Sans
bloc courant (planning vide), c'est l'état d'avant qui revient. `climat.cancel_boost` l'arrête, une
pause de la zone aussi : poser une pause met fin au coup de chaud en cours, et un coup de chaud est
refusé tant que la zone est en pause.

## Le réglage manuel et les changements faits sur l'appareil

Quand quelqu'un change le thermostat à la main (sur l'appareil, dans l'appli du fabricant) ou qu'une
automatisation lui envoie un ordre, le moteur le voit et applique la **politique de la zone**
(`climat.set_external_change_policy`) :

| Politique | Effet |
| --- | --- |
| `keep_automatic` (défaut) | le planning reprend la main : le bloc courant est renvoyé |
| `until_next_block` | le réglage manuel dure jusqu'au prochain bloc |
| `for_duration` | pour `duration_minutes` (1 à 10080) |
| `until_resumed` | jusqu'à `climat.resume_automatic_control` |

`climat.enter_manual_adjustment` passe une zone en manuel soi-même. Le moteur reconnaît ses propres
ordres (pas de faux « changement manuel » quand l'appareil répond) ; pour un préréglage, il suit
aussi `preset_mode`, ce que Velair ne faisait pas, parce que les zones Somfy se pilotent ainsi. **En
observation, aucun changement manuel n'est détecté.**

Les ordres ponctuels `climat.set_temperature` et `climat.set_hvac_mode` envoient une fois, sans
rien enregistrer.

## L'envoi fiable et le contrôle

Chaque ordre part dans le même ordre : **mode, puis options (préréglage…), puis consigne**, et seulement ce
qui diffère de l'état de l'appareil (rien n'est renvoyé s'il y est déjà). Chaque heure de bloc
déclenche quand même un contrôle.

- Appareil classique : l'ordre est contrôlé ; s'il n'a pas pris, il est renvoyé après **2 s**, puis
  **10 s**, avec contrôle final à 5 s. L'intention est recalculée à chaque essai : un renvoi ne
  repart jamais avec un ordre périmé.
- Intégration qui répond avec retard (les têtes Somfy) : « accepté » vaut réussi tout de suite ; un
  seul contrôle d'écho à 60 s, un seul renvoi, puis « non confirmé » : jamais de boucle.
- Appareil indisponible : l'envoi reprend tout seul à son retour.

`sensor.climat_<z>_envoi` dit où en est la zone : `inactif`, `observation`, `envoi`, `réussi`, `nouvel
essai`, `rétabli`, `non confirmé`, `épuisé`, `échec`, `indisponible`, `annulé`, `intention invalide`
(l'appareil ne comprend pas ce qu'on lui demande).

Au **redémarrage**, le bloc courant n'est pas renvoyé (réglage `apply_on_startup` de
`climat.set_settings` pour le faire) ; les coups de chaud et pauses arrivés à échéance pendant
l'arrêt sont clos, avec leurs événements.

## Préchauffage, sonde de pièce, retour prévu

Trois fonctions optionnelles, **désactivées par défaut** (`enabled: false`), qui se règlent zone par
zone (préchauffage, sonde) ou pour la maison (retour prévu). Elles vivent dans le même document que
le planning et se lisent dans `GET /api/climat` (`extensions.preheat`, `extensions.room`,
`extensions.planned_return`).

### Le préchauffage adaptatif

**Le but** : que la pièce soit *déjà* à la consigne à l'heure du bloc, au lieu de commencer à
chauffer à ce moment-là. Le moteur envoie le bloc suivant **en avance**, juste ce qu'il faut.

- Seuls les blocs à **consigne en degrés** sont préchauffés, jamais un arrêt. Un bloc **préréglage**
  (`confort`, `eco`, zones Somfy) l'est aussi si tu donnes la température du préréglage dans
  `preset_temperatures` (écart avec Velair).
- L'avance est **apprise**, zone par zone et par direction (chauffer ou refroidir) : à chaque
  préchauffage réel, le moteur note combien de minutes il a fallu par degré.
- **Tant qu'il n'y a pas 5 échantillons complets**, il utilise le modèle initial
  `30 + 25 × écart` minutes (`25` = `fallback_minutes_per_degree`), arrondi aux **5 minutes
  supérieures** : 3 °C d'écart donnent 105 min. Ensuite, il prend un percentile (`comfort_percentile`,
  80 par défaut) des échantillons les plus semblables (écart, cible, température extérieure), les
  plus récents pesant plus. Les échecs récents (« partiels ») donnent un plancher.
  Le résultat est borné par `min_start_minutes` et `max_lead_minutes`.
- Le départ est l'heure du bloc moins l'avance, toujours **après le début du bloc précédent**. Le
  plan est recalculé quand la température bouge d'au moins 0,2 °C, et il est **verrouillé** une
  fois parti.
- Une session d'apprentissage s'ouvre quand l'appareil **accepte** l'ordre anticipé. Elle est
  « complète » dès que la cible est atteinte, « partielle » si elle ne l'est pas à l'heure du bloc,
  et abandonnée sans rien écrire si un coup de chaud, une pause, un changement de planning ou de
  source s'en mêle. Les sessions en cours vivent en mémoire (perdues au redémarrage) ; les
  échantillons appris sont gardés dans le document.
- Une zone « **dépendante** » (`master_entity_id`) attend que sa zone maîtresse soit partie ; pas de
  chaîne de maîtres.
- Pas de plan quand la zone est désactivée, en pause, en coup de chaud, que le planning n'est pas en
  `auto`, que l'écart est inférieur à `minimum_delta_temperature`, etc. : la vue donne la raison
  (`reason`).

| Réglage (`zones.<z>.preheat`) | Défaut | Rôle |
| --- | --- | --- |
| `enabled` | faux | active le préchauffage de la zone |
| `master_entity_id` | aucun | zone maîtresse (la zone attend son départ) |
| `max_lead_minutes` | 1440 | avance maximale (0 à 1440) |
| `min_start_minutes` | 10 | avance minimale ; en dessous, pas de préchauffage |
| `minimum_delta_temperature` | 0,3 | écart sous lequel on ne préchauffe pas (0 à 9) |
| `fallback_minutes_per_degree` | 25 | minutes par degré du modèle initial (1 à 120) |
| `learning_history_size` | 120 | échantillons gardés (10 à 500) |
| `similar_sample_count` | 25 | échantillons comparés (5 à 100) |
| `comfort_percentile` | 80 | prudence de la prédiction (50 à 95) |
| `adaptive_percentile_enabled` | vrai | d'après les 10 dernières observations : plus de 20 % d'échecs, percentile d'au moins 90 ; moins de 10 %, d'au plus 80 |
| `partial_expiry_days`, `recency_decay_days` | 30, 30 | âge à partir duquel un échec ou un échantillon compte moins (1 à 365) |
| `use_outdoor_temperature`, `outdoor_temperature_entity_id` | vrai, `sensor.temperature_exterieure` | tient compte de l'extérieur |
| `preset_temperatures` | vide | températures des préréglages (5 à 35 °C), ex. `{"confort": 19, "eco": 16}` |
| `target_range_reference` | aucun | `low` ou `high` : borne préchauffée pour un appareil à plage |

### La sonde de pièce

**Le but** : que ce soit **la pièce** qui atteigne la consigne, et non le capteur de l'appareil
(souvent posé près du radiateur). La consigne envoyée est corrigée :
`consigne envoyée = T_appareil + clamp(consigne − T_pièce, ± max_delta)`.

- En mode fixe `heat` ou `cool`, avec une **bande morte** (`deadband`) non nulle, une hystérésis :
  la correction vise un bord (`consigne ± bande morte`) et ne bascule qu'en atteignant l'autre.
- **Protection** : en chauffage, si la pièce dépasse la consigne, la valeur envoyée ne la dépasse
  jamais (symétrique en froid). Arrondi au pas de l'appareil, borné par ses `min_temp` / `max_temp`.
- La correction n'agit que sur le **bloc courant** : un coup de chaud, une pause, un réglage manuel
  ou la pause globale passent avant. Une zone pilotée par **préréglages** n'est jamais corrigée
  (`blocked`, `preset_only`, c'est le cas de `climate.rdc` et `climate.etage`).
- Un **anti-rebond** (`debounce_seconds`) évite de renvoyer un ordre à chaque dixième de degré.
- La sonde sert aussi de **température de référence** au préchauffage et au retour prévu dès qu'elle
  est configurée, même avec la correction désactivée, sans repli sur l'appareil si elle est
  indisponible.

| Réglage (`zones.<z>.room`) | Défaut | Rôle |
| --- | --- | --- |
| `room_temperature_entity_id` | aucune | la sonde (`sensor.*` en °C, pas un `climate.*`) |
| `enabled` | faux | active la correction (exige une sonde) |
| `deadband` | 0,3 | bande morte (0 à 9) |
| `max_delta` | 2 | correction maximale (0,1 à 18) |
| `debounce_seconds` | 20 | anti-rebond (0 à 300) |

### Absence et retour prévu

**Le but** : quand la maison se vide, passer sur un Mode d'absence, puis préparer le retour pour
que les pièces soient à la consigne d'arrivée à l'heure prévue.

- **Présence** : `person.*`, `device_tracker.*`, `binary_sensor.*`, `input_boolean.*`, `group.*` ou
  `zone.home`. Un seul présent suffit ; tous absents = absent ; sinon « inconnu », ce qui bloque la
  confirmation. Il faut une source au moins pour activer.
- **Départ automatique** : l'absence doit tenir `absence_delay_minutes` ; le moteur sélectionne alors
  le **Mode d'absence** (`away_mode_id`) et, si `weekly` donne l'heure du jour, prévoit le retour à
  cette heure.
- **Retour ponctuel** : `climat.start_planned_return` (date et heure d'arrivée futures) ; avec
  `apply_away_now`, l'absence démarre tout de suite, sinon à la confirmation du départ.
- **Préparation** : chaque zone reçoit en avance la consigne qu'elle aura à l'arrivée, avec l'avance
  du préchauffage (`adaptive`), ou seulement à l'arrivée (`arrival_only`). À l'arrivée, le **Mode de
  retour** (`destination_mode_id`) est sélectionné.
- Un épisode finit en `fulfilled`, `cancelled` ou `skipped`. Choisir à la main un Mode ou un profil,
  ou changer les réglages, l'annule (sans restauration pour le choix manuel).
- Au redémarrage, la confirmation d'absence en cours repart de zéro.

Réglages (`planned_return`) : `enabled` (faux), `occupancy_entity_ids`, `away_mode_id`
et `destination_mode_id` (`default` = le planning par défaut, ou la clé d'un Mode), `absence_delay_minutes`
(10, de 0 à 1440), `weekly` (`monday` à `sunday` : `"HH:MM"` ou `null`).

### Services, entités et événements de cette section

| Service | Genre | Données |
| --- | --- | --- |
| `set_preheat_settings` | édition | les champs `preheat` (fusion partielle) |
| `reset_preheat_settings` | édition | rien (défauts, `enabled` gardé) |
| `reset_preheat_learning` | édition | `direction?` (`heat` ou `cool` ; sinon tout) |
| `enable_room_sensor_assist`, `disable_room_sensor_assist` | édition | `room_temperature_entity_id?` |
| `set_room_sensor_settings` | édition | les champs `room` (fusion partielle) |
| `set_planned_return_settings` | édition | les champs `planned_return` ; annule l'épisode en cours |
| `start_planned_return` | quotidien | `return_date` `AAAA-MM-JJ`, `return_time` `HH:MM`, `apply_away_now?` |
| `cancel_planned_return` | quotidien | `skip?` (faux : annulé et sélection restaurée si absent ; vrai : ignoré, sans restauration) |

| Entité | Ce qu'elle dit |
| --- | --- |
| `sensor.climat_<z>_prechauffage` | l'heure du départ anticipé, `aucun` ou `désactivé` ; attributs : `status`, `reason`, `locked`, `accepted`, le plan, l'apprentissage |
| `sensor.climat_<z>_piece` | `indisponible`, `non configurée`, `désactivée`, `bloquée`, `inactive`, `maintien`, `correction`, `en attente` ; attributs : sonde, consigne, correction appliquée |
| `sensor.climat_retour` | `inactif`, `désactivé`, `confirmation de l'absence`, `en attente du départ`, `absents`, `préparation du retour`, `retour fait`, `annulé`, `ignoré`, `erreur` |

Événements (`climat_event`) : `preconditioning_plan_updated`, `preconditioning_plan_cancelled`,
`preconditioning_observation_started` / `_skipped` / `_interrupted` / `_recorded`,
`preconditioning_learning_reset`, `room_sensor_assist_state_changed`, `room_sensor_assist_updated`,
`room_sensor_assist_restored`, `planned_return_changed` (`event_data.transition` : `registered`,
`confirmation_started`, `departed`, `absence_confirmed`, `preparation_started`, `arrival_changed`,
`fulfilled`, `cancelled`, `skipped`, `error`). Les ordres anticipés partent avec la source
`preconditioning`, ceux de la préparation du retour avec `planned_return`.

### Exemple : préchauffer le salon et corriger par une sonde

```yaml
- action: climat.set_room_sensor_settings
  target:
    entity_id: climate.salon
  data:
    room_temperature_entity_id: sensor.salon_temperature
    deadband: 0.3
- action: climat.enable_room_sensor_assist
  target:
    entity_id: climate.salon
- action: climat.set_preheat_settings
  target:
    entity_id: climate.salon
  data:
    enabled: true
    max_lead_minutes: 180
```

Et pour prévenir quand un retour est préparé :

```yaml
triggers:
  - trigger: event
    event_type: climat_event
    event_data:
      event: planned_return_changed
      transition: preparation_started
```

Les premiers jours, le préchauffage utilise le modèle initial (105 min pour 3 °C d'écart) puis
s'affine : suis `sensor.climat_salon_prechauffage` et son attribut `learning` pour voir les
échantillons s'accumuler.

## Les services, les entités et les événements

### Services (domaine `climat`)

Gestes du quotidien (comme commander un appareil) : `apply_schedule`, `boost`, `cancel_boost`,
`pause`, `resume`, `pause_zone`, `resume_zone`, `enter_manual_adjustment`,
`resume_automatic_control`, `set_temperature`, `set_hvac_mode`, `set_mode`, `activate_profile`,
`deactivate_profile`, `activate_profiles`, `apply_profiles`, `set_zone_profile`,
`clear_profile_overrides`, `clear_diagnostic_history`.

Édition (réservée aux administrateurs, comme l'édition des automatisations) : `add_zone`,
`remove_zone`, `set_zone_options`, `set_external_change_policy`, `set_daily_schedule`,
`copy_day_schedule`, `clear_schedule`, `save_template`, `delete_template`, `update_block_preset`,
`delete_block_preset`, `save_profile`, `delete_profile`, `save_mode`, `delete_mode`,
`save_room_group`, `delete_room_group`, `set_settings`, `set_comfort`, `replace_document`.

Un service de zone vise le `climate.*` (ou le groupe) ; un service global vise `select.climat_mode`
(ou rien). Un champ `expected_revision` refuse l'écriture si la configuration a changé entre-temps.

### Entités

| Entité | Ce qu'elle dit |
| --- | --- |
| `select.climat_mode` | le mode de la maison (`Défaut`, un nom de mode, `Manuel`) |
| `switch.climat_planning` | le planning est actif (`on`) ou en pause globale (`off`) |
| `sensor.climat_prochain_evenement` | l'horodatage du prochain changement, avec `zone`, `intent`, `events` (les 10 suivants) |
| `sensor.climat_etat` | `planning`, `forçage`, `pause`, `inactif` |
| `sensor.climat_<z>_consigne` | ce que la zone doit avoir (une consigne, un préréglage, `arrêt`, `aucune`) |
| `sensor.climat_<z>_forcage` | `aucun`, `coup de chaud`, `pause`, `manuel`, `désactivée` |
| `sensor.climat_<z>_controle` | `automatique`, `manuel`, `observation` |
| `sensor.climat_<z>_envoi` | l'état de l'envoi (voir plus haut) |
| `sensor.climat_<z>_confort`, `_aeration`, `_air` | le confort (voir plus bas) |
| `sensor.climat_diagnostic` | `ok`, `avertissement`, `erreur` |

`<z>` est l'identifiant du thermostat sans son domaine (`rdc` pour `climate.rdc`, `groupe_salon` pour
`group.salon`). Les attributs désignent la zone par `zone` (jamais `entity_id`, qui désigne les
appareils d'un groupe).

### Événements

Tous sont émis sur `climat_event` avec `{event: <nom>, …}` : `climate_target_applied`,
`external_climate_change_detected`, `zone_control_changed`, `selection_changed`, `profile_changed`,
`scheduler_mode_changed`, `boost_started`, `boost_ended`, `zone_paused`, `zone_pause_added`,
`zone_pause_updated`, `zone_pause_removed`, `zone_resumed`, `comfort_assessment_changed`,
`configuration_changed` (une édition a monté la révision ; les écrans ouverts se relisent),
`diagnostic_issue_changed`. Utilise-les comme déclencheur d'une automatisation :

```yaml
triggers:
  - trigger: event
    event_type: climat_event
    event_data:
      event: diagnostic_issue_changed
      change: detected
      severity: error
```

### Exemple : choisir le Mode « Jour » d'après un agenda

Le calendrier ne fait pas partie du moteur : c'est une automatisation qui choisit le mode. Ici, un
agenda `calendar.famille` où un rendez-vous « Jour » (ou « J2 ») qui **commence aujourd'hui**
signale une journée au travail. Le mode « Jour » porte, pour chaque zone, un profil avec éco de 6 h à
18 h ; le planning par défaut porte le confort de 6 h 15 à 21 h 30.

```yaml
- id: chauffage_mode_jour
  alias: "Chauffage : mode Jour (Jour/J2 du jour, sauf lundi, sauf samedi Libre)"
  triggers:
  - trigger: time
    at: "00:05"
  - trigger: time
    at: "05:55"
  conditions:
  - condition: time
    weekday: [tue, wed, thu, fri, sat, sun]
  - condition: template
    value_template: |-
      {{ ' jour ' in (' ' ~ (state_attr('calendar.famille', 'message') | default('') | lower | replace('-', ' ')) ~ ' ')
         or ' j2 ' in (' ' ~ (state_attr('calendar.famille', 'message') | default('') | lower | replace('-', ' ')) ~ ' ') }}
  - condition: template
    value_template: |-
      {{ (now().year ~ '-' ~ ('0' ~ now().month if now().month < 10 else now().month) ~ '-' ~ ('0' ~ now().day if now().day < 10 else now().day))
         in (state_attr('calendar.famille', 'start_time') | default('')) }}
  - condition: not
    conditions:
    - condition: and
      conditions:
      - condition: time
        weekday: [sat]
      - condition: template
        value_template: "{{ 'libre' in (state_attr('calendar.famille', 'message') | default('') | lower) }}"
  actions:
  - action: select.select_option
    target:
      entity_id: select.climat_mode
    data:
      option: Jour
- id: chauffage_mode_defaut
  alias: "Chauffage : mode Défaut les autres jours"
  triggers:
  - trigger: time
    at: "00:05"
  - trigger: time
    at: "05:55"
  conditions:
  - condition: not
    conditions:
    - condition: and
      conditions:
      - condition: time
        weekday: [tue, wed, thu, fri, sat, sun]
      - condition: template
        value_template: |-
          {{ ' jour ' in (' ' ~ (state_attr('calendar.famille', 'message') | default('') | lower | replace('-', ' ')) ~ ' ')
             or ' j2 ' in (' ' ~ (state_attr('calendar.famille', 'message') | default('') | lower | replace('-', ' ')) ~ ' ') }}
      - condition: template
        value_template: |-
          {{ (now().year ~ '-' ~ ('0' ~ now().month if now().month < 10 else now().month) ~ '-' ~ ('0' ~ now().day if now().day < 10 else now().day))
             in (state_attr('calendar.famille', 'start_time') | default('')) }}
      - condition: not
        conditions:
        - condition: and
          conditions:
          - condition: time
            weekday: [sat]
          - condition: template
            value_template: "{{ 'libre' in (state_attr('calendar.famille', 'message') | default('') | lower) }}"
  actions:
  - action: select.select_option
    target:
      entity_id: select.climat_mode
    data:
      option: Défaut
```

Le mode est choisi dès 0 h 05, puis revu à 5 h 55, juste avant le premier bloc du matin. Le
préchauffage ne vise que le prochain bloc du planning en vigueur : si le mode n'était choisi qu'à
5 h 55, un départ anticipé pourrait partir dans la nuit pour un confort de 6 h 15 qui n'aura pas lieu.
Le passage de 5 h 55 rattrape un rendez-vous ajouté ou retiré pendant la nuit. Les règles de la maison sont dans
les conditions : un « Jour » ne compte que s'il **commence aujourd'hui** (l'agenda annonce le prochain
rendez-vous plusieurs jours à l'avance), jamais le **lundi**, et pas un samedi marqué « libre ».

## Le confort et la qualité d'air

Le confort **observe** : il mesure, classe, prévient et publie ; **il n'envoie jamais d'ordre au
chauffage**. Il est éteint par défaut, zone par zone :

```yaml
action: climat.set_comfort
target:
  entity_id: climate.salon
data:
  enabled: true
  temperature_entity: sensor.salon_temperature     # sinon current_temperature du thermostat
  humidity_entity: sensor.salon_humidite           # sinon current_humidity du thermostat
  co2_entity: sensor.salon_co2                     # en ppm ; sans elle, l'air n'est pas surveillé
  outdoor:
    enabled: true
    temperature_entity: sensor.dehors_temperature
    humidity_entity: sensor.dehors_humidite
```

`climat.set_comfort` fusionne ce qu'on lui donne avec les réglages actuels (un objet fusionne,
`null` efface une sonde) et refuse une valeur hors bornes avec un message clair.

### Les réglages

| Réglage | Défaut | Bornes |
| --- | --- | --- |
| `temperature_range` | 20 à 24 °C | 0 à 50 °C, minimum < maximum |
| `humidity_range` | 40 à 60 % | 0 à 100 % |
| `comfort_model` | `simple` | `simple`, `guided`, `temperature_aware` |
| `co2_attention` / `co2_poor` | 1000 / 1500 ppm | 400 à 10000, attention < mauvais |
| `stale_after_minutes` | 120 | 5 à 1440 |
| `ventilation.temperature_threshold` | 1 °C | 0,1 à 18 |
| `ventilation.humidity_threshold` | 5 points | 0,5 à 50 |
| `ventilation.absolute_humidity_threshold` | 1 g/m³ | 0,1 à 10 |
| `derived.dew_point`, `absolute_humidity`, `humidex` | éteintes | `enabled`, `source` (`computed` ou `entity` + `entity_id`) |

**La zone de confort** dit, à chaque température, quelle humidité est confortable :
- `simple` : une plage fixe (40 à 60 %) ;
- `temperature_aware` : deux plages, une à la température minimale et une à la maximale
  (`temperature_aware.at_temperature_min` / `at_temperature_max`, 45–65 % et 35–55 % par défaut),
  interpolées entre les deux ; hors de la plage de température, on garde celle de la borne ;
- `guided` : la quantité de vapeur d'eau reste celle du milieu de la plage de température : plus il fait
  chaud, plus la plage d'humidité relative baisse. Même bornage que `temperature_aware`.

### Ce qui est publié

- **`sensor.climat_<z>_confort`** : la condition, parmi 13 valeurs : `monitoring_off`, `no_readings`,
  `temperature_comfortable`, `humidity_comfortable`, `comfortable`, `cold`, `hot`, `dry`, `humid`,
  `cold_and_dry`, `cold_and_humid`, `hot_and_dry`, `hot_and_humid` (l'attribut `label` donne le
  texte français). Les bornes des plages sont incluses. `comfortable` demande la température **et**
  l'humidité ; si seule la température est exploitable, c'est `temperature_comfortable`.
  Attributs : `data_quality` (`complete`, `unverified`, `partial`, `stale`, `unavailable`),
  `data_issues`, `range_summary`, `comfort_zone`, `derived_metrics`, `outdoor`, `insights`.
- **`sensor.climat_<z>_air`** : `not_monitored`, `unavailable`, `good`, `elevated`, `poor` d'après les
  seuils de CO2.
- **`sensor.climat_<z>_aeration`** : l'**occasion d'aérer**, `not_monitored` (comparaison avec le dehors éteinte), `unknown` (donnée manquante ; jamais `unavailable`, réservé aux appareils qui ne répondent plus), `already_comfortable`,
  `no_opportunity`, `may_help`, `comfort_possible` (l'air du dehors est dans la zone de confort) ou
  `trade_off` (aérer refroidit mais assèche trop, par exemple ; `blocked_by` dit pourquoi).
  L'humidité du dehors est ramenée à la température du dedans avant de comparer (l'humidité relative
  ne se compare pas telle quelle) ; « plus sec » exige un écart d'humidité relative **et** d'humidité
  absolue.
- **`comfort_assessment_changed`** : un événement quand le *sens* du bilan change (un autre état, une
  mesure qui devient périmée, un conseil d'aération qui change), jamais pour une simple valeur qui
  bouge d'un dixième. La première évaluation d'une zone n'en émet pas.

### Les mesures et leur fraîcheur

La température vient de la sonde choisie ; si elle est **absente, périmée ou invalide**, le moteur lit
`current_temperature` du thermostat (la mesure est alors marquée « non vérifiée » : utilisable, mais
sans garantie). L'humidité de même. Le CO2 n'a pas de repli. Une sonde en °F est convertie ; un CO2
dont l'unité n'est pas le ppm est refusé. Les formules (en °C, résultats à 3 décimales, valides pour
−100 < T < 100 et 0 < HR ≤ 100) : point de rosée, humidité absolue et Humidex partagent **la même**
formule de Magnus (`6,1094·exp(17,625·T/(243,04+T))`).

## Le diagnostic

`sensor.climat_diagnostic` passe à `avertissement` ou `erreur` dès qu'un problème est détecté, avec
les compteurs (`error_count`, `warning_count`, `units_*`) et la liste des codes (`issue_codes`).

| Gravité | Code | Ce que ça veut dire |
| --- | --- | --- |
| erreur | `entity_missing` | l'appareil de la zone n'existe pas dans le hub |
| erreur | `delivery_exhausted` | l'ordre n'est pas passé après tous les essais |
| erreur | `delivery_invalid_intent` | l'appareil ne comprend pas l'ordre |
| erreur | `schedule_invalid` | le planning ne se résout pas |
| avertissement | `entity_unavailable`, `entity_unknown` | l'appareil est indisponible ou son état inconnu |
| avertissement | `hvac_modes_not_reported`, `temperature_range_not_reported` | l'appareil ne publie pas ses modes ou ses bornes |
| avertissement | `block_invalid_for_device` | un bloc du planning n'est pas accepté par l'appareil (jour et heure dans les détails) |
| avertissement | `delivery_failed`, `delivery_retrying`, `delivery_unconfirmed` | un envoi échoue, est repris, ou n'a jamais été confirmé |
| erreur | `planned_return_error` | le retour prévu est en erreur (signalé par le retour prévu) |
| avertissement | `schedule_empty` | le planning effectif d'une zone est vide |
| avertissement | `room_sensor_unavailable` | la sonde de pièce d'une zone ne donne pas de mesure : la consigne part sans correction |
| avertissement | `associated_sensor_unavailable` | une sonde du confort est absente, périmée ou invalide (`purpose` : `comfort_temperature`, `comfort_humidity`, `comfort_co2`, `comfort_outdoor_temperature`, `comfort_outdoor_humidity`, `comfort_dew_point`, `comfort_absolute_humidity`, `comfort_humidex`) |

L'état global est `erreur` s'il y a au moins une erreur, `avertissement` s'il n'y a que des
avertissements, `ok` sinon. L'**historique** garde les 100 derniers faits en mémoire (problèmes
apparus et résolus, changements d'état d'envoi, ordres acceptés), le plus récent en premier ; il est
vidé au redémarrage (`climat.clear_diagnostic_history` le vide aussi). L'événement
`diagnostic_issue_changed` (`change` : `detected` ou `resolved`, `severity`, `code`, `zone`,
`entity_id`, `purpose`) prévient quand un problème apparaît ou disparaît. **Les problèmes déjà
présents au démarrage ne sont pas annoncés** : pendant les deux premières minutes (le temps que les
appareils se déclarent), ils sont affichés mais pas annoncés.

## Les écrans

Une seule fenêtre, « Planning du chauffage », sert aux trois apparences et prend les couleurs de
chacune. Elle s'ouvre :

- en **v3**, par la rangée « Planning » de la section Chauffage (onglet « Autres ») ;
- en **v4**, par la rangée de la section Chauffage de l'accueil ; au téléphone, sous les zones de
  l'onglet Chauffage ;
- en **Cadran**, par le panneau « Le planning » de la page Chauffage (coup de chaud, pause et
  reprise à portée de main), puis « Tout le planning » ;
- dans le tableau complet, par le bouton de l'en-tête.

| Onglet | Ce qu'on y fait |
| --- | --- |
| Maintenant | le mode de la maison, la pause ; pour chaque zone : la consigne, d'où elle vient, la suite, la frise du jour, l'envoi (ou « serait envoyé » en observation) ; coup de chaud, pause, réglage manuel, reprise |
| Semaine | les sept jours d'une zone : ajouter, déplacer (au quart d'heure, à la saisie ou en glissant), supprimer une tranche, copier un jour, lier un jour à un modèle, voir l'aperçu avant d'enregistrer ; le planning par défaut ou celui d'un profil |
| Modes, Modèles, Pièces | les modes et leurs profils ; les modèles de journée ; pour chaque pièce : observation ou pilotage réel, réglage manuel, préréglages |
| Diagnostic, Retour prévu, Confort | les problèmes et leur historique, le préchauffage et la sonde de pièce ; l'absence et le retour ; le bilan de confort et de qualité d'air |

![L'onglet Maintenant](images/climat-maintenant.png)

![L'onglet Semaine](images/climat-semaine.png)

![L'onglet Diagnostic](images/climat-diagnostic.png)

Seuls les préréglages que l'appareil accepte sont proposés (jamais « programme »). Sur la carte d'un
thermostat, dans les trois apparences, le bouton « Programme » ne commande plus le programme interne de
l'appareil : il veut dire « suivre le planning ». Il n'apparaît que pour une zone que le planning pilote pour de vrai
(pas en observation), il est allumé tant que rien ne force la zone, et l'appuyer lève le coup de chaud,
la pause ou le réglage manuel pour remettre le bloc courant. Pour qu'un appui sur « Confort » ou « Éco »
tienne jusqu'au bloc suivant, la zone doit avoir la politique `until_next_block`
(`climat.set_external_change_policy`) ; avec `keep_automatic`, le planning le reprend aussitôt. Si le planning a
été modifié ailleurs pendant une édition, l'écran le dit au lieu d'écraser : chaque enregistrement
porte la révision qu'il a lue.

L'écran lit `GET /api/climat` (la même vue que les services : réglages, état de chaque
zone, semaine résolue, prochains changements, confort et diagnostic) et écrit par
`POST /api/climat/action` (`{service, entity_id, data, expected_revision}`). Il se relit
quand `climat_event` arrive.

## Les écarts avec Velair

| Sujet | Velair | Ici |
| --- | --- | --- |
| Zones | une liste de thermostats dans l'interface de l'intégration | `climat.add_zone` ; chaque zone démarre **en observation** |
| Thermostats Somfy | consignes | préréglages (`set_climate_options`), suivis aussi dans la détection manuelle |
| Fin d'un coup de chaud | état d'avant | **bloc courant** du planning |
| Ordres | tout est renvoyé | seulement ce qui diffère de l'appareil |
| Calendrier (Jour, J2, lundi…) | dans l'intégration | une automatisation qui choisit le mode |
| Préchauffage initial | la doc dit un chiffre, le code un autre | on suit le code : `30 + 25 × écart` minutes, arrondi aux 5 supérieurs |
| Confort : formules | deux constantes de vapeur selon le calcul | **une seule** formule de Magnus |
| Confort : `guided` | non borné | borné à la plage de température |
| Confort : `comfortable` sans humidité | `comfortable` | `temperature_comfortable` |
| Confort : repli de sonde | seulement sonde absente | absente, **périmée** ou invalide |
| Confort : CO2 | l'unité n'est pas vérifiée | le ppm est exigé |
| Réglages du confort hors bornes | valeurs par défaut, sans message | refus avec message |
| Édition | mot de passe | droit « édition des automatisations » (administrateurs) |

Non repris : l'exécution externe, la demande et la fourniture partagées, les °F et la migration
d'unité, les traductions, l'installation par HACS, la carte Lovelace. La « garde » qui remet
un thermostat sur « confort » quand il passe en « programme » reste une automatisation à part : le
moteur, lui, remet le bloc courant (et n'envoie rien pour une zone en observation ou en pause).

## Remplacer des automatisations de chauffage, pas à pas

Ne passe pas tout d'un coup : le planning et tes automatisations donneraient des ordres en même
temps et se contrarieraient.

1. **Ajoute les zones** (`climat.add_zone`) : elles sont en observation, rien ne change chez toi.
2. **Écris le planning** pour reproduire tes automatisations : les blocs par défaut (par exemple
   éco à 21 h 30, confort à 6 h 15), un profil et un mode pour les jours particuliers, l'automatisation
   de l'agenda de la section précédente.
3. **Compare** pendant quelques jours : `sensor.climat_<z>_consigne` dit ce que la zone devrait
   avoir, `sensor.climat_<z>_envoi` (`would_send`) ce qui serait envoyé, `sensor.climat_prochain_evenement`
   le prochain changement ; mets-les en regard de l'historique de tes automatisations et des changements
   réels du thermostat. Corrige le planning jusqu'à ce que les deux racontent la même chose.
4. **Bascule une zone à la fois** : désactive d'abord les automatisations qui la pilotent, puis
   `climat.set_zone_options` avec `observe_only: false` (le bloc courant est renvoyé aussitôt).
   Vérifie `sensor.climat_<z>_controle` (`automatique`) et le diagnostic.
5. **Surveille** `sensor.climat_diagnostic` et l'événement `diagnostic_issue_changed` (une notification
   suffit) pendant quelques jours avant de supprimer définitivement les anciennes automatisations.
6. **En cas de doute**, `observe_only: true` remet la zone en observation d'un geste, et
   `switch.climat_planning` éteint tout le planning.
