# syntax=docker/dockerfile:1
#
# Image Docker de ha-server, en deux étapes :
# 1. « builder » : une image Rust complète compile le programme ;
# 2. l'image finale ne contient que le programme et le strict nécessaire
#    (bibliothèque C, certificats, fuseaux horaires) : ni shell, ni
#    gestionnaire de paquets, ni compilateur. Moins il y a d'outils dans
#    l'image, moins un attaquant a de prise.
#
# Les images de base sont épinglées par leur empreinte (sha256) : une image
# modifiée en douce sur le registre ne serait pas utilisée. Dependabot
# propose les mises à jour.
#
# Construire : docker build -t ha-server .
# (Le plus simple est de passer par compose.yaml : docker compose up -d --build)
#
# L'image de test « main » (workflow image-main.yml) donne un programme
# déjà compilé, en gardant les dépendances d'une fois sur l'autre :
# docker build --build-arg SOURCE=fourni -f Dockerfile <dossier avec ha-server et vide/>

# D'où vient le programme : « builder » (compilé ici) ou « fourni ».
ARG SOURCE=builder

FROM rust:1.101-slim-bookworm@sha256:caa025454039d15b7ee1b7b546feda744fd691614fb9a9299c92b33459e0d7de AS builder

WORKDIR /src
COPY . .
# On compile avec le Rust de l'image (la même 1.99 que rust-toolchain.toml).
# Ce fichier ferait télécharger à rustup une seconde copie de la 1.99, avec
# rustfmt et clippy, inutiles ici.
RUN rm rust-toolchain.toml

# Les caches (« --mount=type=cache ») évitent de tout retélécharger et
# recompiler à chaque construction. `--locked` : exactement les versions
# de Cargo.lock, celles vérifiées par cargo deny.
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked -p ha-server \
    && cp target/release/ha-server /usr/local/bin/ha-server \
    && mkdir /data-empty

# Le programme déjà compilé (image de test « main ») : dans le dossier de
# construction, `ha-server` et un dossier vide `vide/`.
FROM scratch AS fourni
COPY ha-server /usr/local/bin/ha-server
COPY vide/ /data-empty/

# Seule l'étape choisie est construite (BuildKit saute les autres).
FROM ${SOURCE} AS binaire

FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f

COPY --from=binaire /usr/local/bin/ha-server /usr/local/bin/ha-server
# Le dossier des données appartient à l'utilisateur sans privilège
# « nonroot » (n° 65532) sous lequel tourne le programme.
COPY --from=binaire --chown=65532:65532 /data-empty /data
# La clé qui chiffre les secrets de la base est rangée à part : une
# sauvegarde de /data seule ne suffit pas à lire les jetons des appareils.
COPY --from=binaire --chown=65532:65532 /data-empty /cle
# Les sauvegardes automatiques de chaque nuit, dans leur propre volume.
COPY --from=binaire --chown=65532:65532 /data-empty /sauvegardes

ENV HA_DB_PATH=/data/ha.db \
    HA_KEY_PATH=/cle/ha.key \
    HA_AUTOMATIONS_PATH=/config/automations.yaml \
    HA_AREAS_PATH=/config/areas.yaml \
    HA_GUARD_PATH=/config/guard.yaml \
    HA_SCRIPTS_PATH=/config/scripts.yaml \
    HA_SCENES_PATH=/config/scenes.yaml \
    HA_ALEXA_PATH=/config/alexa.yaml \
    HA_THERMOSTATS_PATH=/config/thermostats.yaml \
    HA_PERSONS_PATH=/config/persons.yaml \
    HA_INPUTS_PATH=/config/inputs.yaml \
    HA_DERIVED_PATH=/config/derived.yaml \
    HA_ENERGY_PATH=/config/energy.yaml \
    HA_CALENDARS_PATH=/config/calendriers.yaml \
    HA_SIMULATION_PATH=/config/simulation.yaml \
    HA_DELESTAGE_PATH=/config/delestage.yaml \
    HA_TEMPLATES_PATH=/config/modeles.yaml \
    HA_RAPPELS_PATH=/config/rappels.yaml \
    HA_PROTECTION_SOLAIRE_PATH=/config/protection-solaire.yaml \
    HA_BACKUP_DIR=/sauvegardes \
    HA_BIND=0.0.0.0:8123 \
    TZ=Europe/Paris

USER nonroot
WORKDIR /data
VOLUME ["/data", "/cle", "/sauvegardes"]
EXPOSE 8123

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["/usr/local/bin/ha-server", "healthcheck"]

ENTRYPOINT ["/usr/local/bin/ha-server"]
