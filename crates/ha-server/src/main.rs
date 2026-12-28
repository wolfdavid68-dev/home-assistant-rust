//! Le serveur domotique : noyau, stockage SQLite, API HTTP/WebSocket et
//! appareils MQTT, Philips Hue et Somfy TaHoma. Sans MQTT configuré, quelques appareils simulés servent
//! de démonstration.
//!
//! Utilisation :
//!
//! ```text
//! ha-server                       démarre le serveur (Ctrl+C pour arrêter)
//! ha-server user add <nom> [rôle] crée un compte (admin, famille ou invité ;
//!                                 le mot de passe est demandé)
//! ha-server user role <nom> <rôle> change le rôle d'un compte
//! ha-server user passwd <nom>     change un mot de passe (déconnecte partout)
//! ha-server user delete <nom>     supprime un compte
//! ha-server user list             liste les comptes
//! ha-server user totp <nom>       active la double authentification
//! ha-server user totp-off <nom>   la désactive
//! ha-server hue pair <adresse>    associe le pont Philips Hue
//! ha-server hue status            affiche le pont associé
//! ha-server hue forget            oublie le pont
//! ha-server somfy pair <adresse>  associe la box Somfy TaHoma
//! ha-server somfy devices         liste les appareils de la box
//! ha-server freebox pair          associe la Freebox (lecture seule)
//! ha-server freebox devices       liste les appareils du réseau
//! ha-server freebox track <MAC> <nom>  suit la présence d'un appareil
//! ha-server timetree pair         associe le compte TimeTree de la maison
//! ha-server iglou pair            relie la liste de courses de l'appli Iglou
//! ha-server smartthings pair      associe la maison SmartThings de Samsung
//! ha-server colis pair            associe la boîte Gmail des colis Amazon
//! ha-server sonos                 liste les enceintes Sonos trouvées
//! ha-server voix "<phrase>"       essaie la voix des annonces (essai-voix.wav)
//! ha-server ecoute <fichier.wav>  essaie l'écoute de la tablette (Whisper, étape 84)
//! ha-server automations check     vérifie automatisations, scripts et scènes
//! ha-server automations list      liste les automatisations (fichier et éditeur)
//! ha-server automations delete <id>  supprime une automatisation de l'éditeur
//! ha-server areas check           vérifie le fichier des pièces
//! ha-server guard check           vérifie la garde (pièces protégées, heures calmes)
//! ha-server alexa check           vérifie le fichier des appareils pour Alexa
//! ha-server thermostats check     vérifie le fichier des thermostats
//! ha-server persons check         vérifie le fichier des personnes
//! ha-server inputs check          vérifie le fichier des entrées
//! ha-server derived check         vérifie le fichier des assistants calculés
//! ha-server energy check          vérifie le fichier du bilan énergétique
//! ha-server vigilance test        vérifie la clé de la vigilance Météo-France
//! ha-server audit [nombre]        affiche le journal d'audit
//! ha-server audit verify          vérifie que le journal n'a pas été modifié
//! ha-server backup now          sauvegarde la base (même serveur en marche)
//! ha-server backup list          liste les sauvegardes
//! ha-server backup restore <f>   restaure une sauvegarde (serveur arrêté)
//! ha-server healthcheck           vérifie qu'un serveur répond (pour Docker)
//! ```
//!
//! Variables d'environnement :
//! - `HA_DB_PATH` : fichier de la base (par défaut `ha.db`) ;
//! - `HA_KEY_PATH` : fichier de la clé qui chiffre les secrets de la base
//!   (par défaut, à côté de la base : `ha.key`) ;
//! - `HA_BIND` : adresse d'écoute de l'API (par défaut `127.0.0.1:8123`) ;
//! - `HA_HISTORY_DAYS` : nombre de jours d'historique conservés (par défaut 10) ;
//! - `HA_AUDIT_DAYS` : nombre de jours de journal d'audit conservés (par défaut 365) ;
//! - `HA_MQTT_HOST` : adresse du broker MQTT (sans elle : appareils simulés) ;
//! - `HA_MQTT_PORT` : port du broker (par défaut 1883) ;
//! - `HA_MQTT_USER` et `HA_MQTT_PASSWORD_FILE` (fichier contenant le mot de
//!   passe, conseillé) ou `HA_MQTT_PASSWORD` : identifiants du broker ;
//! - `HA_MQTT_DISCOVERY_PREFIX` : préfixe de découverte (par défaut `homeassistant`) ;
//! - `HA_LATITUDE` et `HA_LONGITUDE` : position de la maison, pour le soleil
//!   (deux décimales suffisent, par exemple 48.85 et 2.35) ;
//! - `HA_PERSONS_PATH` : fichier des personnes (par défaut `persons.yaml`) ;
//! - `HA_INPUTS_PATH` : fichier des entrées (par défaut `inputs.yaml`) ;
//! - `HA_DERIVED_PATH` : fichier des assistants calculés (groupes, plages
//!   horaires, moyennes, seuils, consommation ; par défaut `derived.yaml`) ;
//! - `HA_TELEINFO` : compteur Linky, `/dev/ttyUSB0` (module USB) ou
//!   `tcp://192.168.1.50:3333` (module réseau) ; `HA_TELEINFO_MODE` :
//!   `auto` (par défaut), `historique` ou `standard` ;
//! - `HA_ENERGY_PATH` : compteurs et prix du bilan énergétique (par défaut
//!   `energy.yaml`) ;
//! - `HA_THERMOSTATS_PATH` : fichier des thermostats (par défaut `thermostats.yaml`) ;
//! - `HA_BACKUP_DIR`, `HA_BACKUP_TIME` (03:30), `HA_BACKUP_KEEP` (7) :
//!   sauvegardes automatiques chaque nuit ;
//! - `HA_METEO` : `on` pour la météo locale avec Open-Meteo (il faut la
//!   position de la maison) ; `HA_METEO_URL` pour un serveur auto-hébergé ;
//! - `HA_VIGILANCE_DEPARTEMENT` (par exemple `67`) et `HA_VIGILANCE_KEY_FILE`
//!   (fichier contenant la clé de l'API Météo-France, ou `HA_VIGILANCE_KEY`) :
//!   vigilance météo (orages, canicule…) ;
//! - `HA_JOURS_FERIES` : `france` ou `alsace-moselle` (par défaut, d'après
//!   `HA_VIGILANCE_DEPARTEMENT`) ; `HA_JOURS_OUVRES` : `lun,mar,mer,jeu,ven`
//!   (par défaut) ;
//! - `HA_SCRIPTS_PATH` et `HA_SCENES_PATH` : scripts et scènes (par défaut
//!   `scripts.yaml` et `scenes.yaml`) ;
//! - `HA_NTFY_URL`, `HA_NTFY_TOPIC`, `HA_NTFY_TOKEN_FILE` : notifications sur
//!   le téléphone avec ntfy (entité `notify.telephone`) ;
//! - `HA_PUSH` : `off` pour couper les notifications du navigateur (Web Push,
//!   actives par défaut) ; `HA_PUSH_CONTACT` : contact donné aux services de
//!   notifications (`mailto:toi@exemple.fr`) ;
//! - `HA_AREAS_PATH` : fichier des pièces (par défaut `areas.yaml`) ;
//! - `HA_CALENDARS_PATH` : agendas en ligne, fichiers ICS (par défaut
//!   `calendriers.yaml`) ;
//! - `HA_DELESTAGE_PATH` : délestage (par défaut `delestage.yaml`) ;
//! - `HA_TEMPLATES_PATH` : capteurs modèles (par défaut `modeles.yaml`) ;
//! - `HA_RAPPELS_PATH` : rappels insistants (par défaut `rappels.yaml`) ;
//! - `HA_PROTECTION_SOLAIRE_PATH` : protection solaire des volets (par défaut
//!   `protection-solaire.yaml`) ;
//! - `HA_SIMULATION_PATH` : simulation de présence (par défaut
//!   `simulation.yaml`) ;
//! - `HA_AUTOMATIONS_PATH` : fichier d'automatisations (par défaut `automations.yaml`) ;
//! - `HA_ALEXA_IP` : adresse de cette machine sur le réseau local, pour
//!   piloter les appareils de `alexa.yaml` à la voix (`HA_ALEXA_PATH`,
//!   `HA_ALEXA_PORT` (80), `HA_ALEXA_ALLOWED` : adresses des Echo) ;
//! - `HA_SONOS` : `auto` (les chercher) ou l'adresse d'une enceinte Sonos ;
//!   `HA_SONOS_AUDIO` : adresse de ce PC vue par les enceintes (devinée par
//!   défaut, port 8124) ; `HA_PIPER` : la voix des annonces, programme
//!   `piper` ou service `tcp://hôte:10200` ; `HA_PIPER_VOIX` : la voix ;
//! - `HA_SOMFY_EMAIL` et `HA_SOMFY_PASSWORD_FILE` (fichier contenant le mot
//!   de passe, ou `HA_SOMFY_PASSWORD`) : compte Somfy de l'appli TaHoma, pour
//!   le chauffage Atlantic (voir docs/somfy.md) ;
//! - `HA_TLS` : `on` pour le tableau de bord en HTTPS sur le réseau de la
//!   maison (étape 79) ; `HA_TLS_NOMS` : noms ou adresses en plus dans le
//!   certificat (`.local` ou adresses privées) ; `HA_TLS_DIR` : dossier de
//!   l'autorité (par défaut, celui de la clé) ;
//! - `HA_AUTOMATION_EDITOR` : `on` (par défaut) ou `off` pour un éditeur
//!   d'automatisations en lecture seule dans le tableau de bord ;
//! - `RUST_LOG` : niveau de détail des logs (par défaut `info`).

mod backup;
mod cli;
mod health;
mod https;
mod settings;

use std::error::Error;
use std::io::IsTerminal;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use ha_api::ApiState;
use ha_auth::Auth;
use ha_automation::Engine;
use ha_core::{Attributes, Core, EntityId, Event};
use ha_freebox::Freebox;
use ha_hue::Hue;
use ha_mqtt::Mqtt;
use ha_somfy::{HeatingCloud, Somfy};
use ha_storage::{Recorder, Store};
use ha_sun::SunTracker;
use serde_json::json;
use tokio::sync::broadcast::error::RecvError;
use tracing::{debug, info, warn};
use tracing_subscriber::EnvFilter;

// Concept Rust : `pub(crate) use` remet ces fonctions à la racine du
// programme : `crate::location()` (dans le module `cli`) marche comme avant.
pub(crate) use settings::{
    alexa_path, alexa_settings, automation_editor, bind_address, cerveau_morning, cerveau_per_day,
    cerveau_settings, colis_mailbox, days_from_env, derived_path, energy_path, history_days,
    iglou_endpoints, inputs_path, location, mqtt_config, ntfy_config, parse_bind, persons_path,
    relay_key, relay_settings, smartthings_endpoint, somfy_account, sonos_config, sonos_hosts,
    stt_config, teleinfo_config, thermostats_path, timetree_api, tts_config, vigilance_config,
    weather_config, workday_settings,
};

const DEFAULT_DB_PATH: &str = "ha.db";
const DEFAULT_AUDIT_DAYS: u32 = 365;
const DEFAULT_AUTOMATIONS_PATH: &str = "automations.yaml";
const DEFAULT_AREAS_PATH: &str = "areas.yaml";
const DEFAULT_CALENDARS_PATH: &str = "calendriers.yaml";
const DEFAULT_SIMULATION_PATH: &str = "simulation.yaml";
const DEFAULT_SHEDDING_PATH: &str = "delestage.yaml";
const DEFAULT_TEMPLATES_PATH: &str = "modeles.yaml";
const DEFAULT_ALERTS_PATH: &str = "rappels.yaml";
const DEFAULT_SHADE_PATH: &str = "protection-solaire.yaml";
const DEFAULT_GUARD_PATH: &str = "guard.yaml";

/// Concept Rust : `#[tokio::main]` démarre le moteur asynchrone de tokio.
/// Une fonction `async` peut attendre (`.await`) sans bloquer le fil
/// d'exécution : pendant qu'une tâche attend, les autres avancent.
#[tokio::main]
async fn main() -> ExitCode {
    // Logs : niveau `info` par défaut, modifiable avec la variable RUST_LOG.
    // Couleurs seulement dans un vrai terminal : dans les logs de Docker,
    // elles deviendraient des codes illisibles.
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .with_ansi(std::io::stdout().is_terminal())
        .init();

    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match args.as_slice() {
        [] => run_server().await,
        ["user", rest @ ..] => cli::user_command(rest).await,
        ["hue", rest @ ..] => cli::hue_command(rest).await,
        ["somfy", rest @ ..] => cli::somfy_command(rest).await,
        ["freebox", rest @ ..] => cli::freebox_command(rest).await,
        ["timetree", rest @ ..] => cli::timetree_command(rest).await,
        ["iglou", rest @ ..] => cli::iglou_command(rest).await,
        ["smartthings", rest @ ..] => cli::smartthings_command(rest).await,
        ["colis", rest @ ..] => cli::colis_command(rest).await,
        ["sonos"] => match sonos_hosts() {
            Ok(hosts) => cli::list_sonos(&hosts).await,
            Err(error) => Err(error.into()),
        },
        ["voix", phrase] => match tts_config() {
            Ok(Some(tts)) => cli::test_voice(&tts, phrase).await,
            Ok(None) => Err("indique la voix avec HA_PIPER : voir docs/sonos.md".into()),
            Err(error) => Err(error.into()),
        },
        ["ecoute", file] => match stt_config() {
            Ok(Some(stt)) => cli::test_listening(&stt, file).await,
            Ok(None) => {
                Err("indique le dossier de l'écoute avec HA_ECOUTE : voir docs/voix.md".into())
            }
            Err(error) => Err(error.into()),
        },
        ["automations", rest @ ..] => cli::automations_command(rest).await,
        ["areas", "check"] => cli::check_areas(&areas_path()),
        ["calendriers", "check"] => cli::check_calendars(&calendars_path()),
        ["simulation", "check"] => cli::check_simulation(&simulation_path()),
        ["delestage", "check"] => cli::check_shedding(&shedding_path()),
        ["modeles", "check"] => cli::check_templates(&templates_path()),
        ["rappels", "check"] => cli::check_alerts(&alerts_path()),
        ["protection-solaire", "check"] => cli::check_shade(&shade_path()),
        ["guard", "check"] => cli::check_guard(&areas_path(), &guard_path()),
        ["alexa", "check"] => cli::check_alexa(&alexa_path()),
        ["alexa", "relay", rest @ ..] => match relay_settings(rest) {
            Ok(settings) => cli::run_alexa_relay(settings, shutdown_signal()).await,
            Err(error) => Err(error.into()),
        },
        ["thermostats", "check"] => cli::check_thermostats(&thermostats_path()),
        ["persons", "check"] => cli::check_persons(&persons_path()),
        ["inputs", "check"] => cli::check_inputs(&inputs_path()),
        ["derived", "check"] => cli::check_derived(&derived_path()),
        ["energy", "check"] => cli::check_energy(&energy_path()),
        ["vigilance", "test"] => match vigilance_config() {
            Ok(Some(config)) => cli::test_vigilance(&config).await,
            Ok(None) => Err(
                "indique HA_VIGILANCE_DEPARTEMENT (par exemple 67) et la clé \
                             (HA_VIGILANCE_KEY_FILE) : voir docs/vigilance.md"
                    .into(),
            ),
            Err(error) => Err(error.into()),
        },
        ["audit", rest @ ..] => cli::audit_command(rest).await,
        ["backup", rest @ ..] => backup::command(rest).await,
        ["https"] => https::command(),
        ["healthcheck"] => match parse_bind() {
            Ok(bind) => health::check(bind).await,
            Err(error) => Err(error.into()),
        },
        ["--help" | "-h" | "aide"] => {
            println!("{}", cli::USAGE);
            Ok(())
        }
        ["--version" | "-V" | "version"] => {
            println!("ha-server {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        _ => Err(cli::USAGE.into()),
    };
    // On affiche le message lisible de l'erreur (`Display`), pas sa forme
    // technique (`Debug`) qu'afficherait un `main` qui renvoie `Result`.
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("erreur : {error}");
            ExitCode::FAILURE
        }
    }
}

pub(crate) fn scripts_path() -> std::path::PathBuf {
    std::env::var("HA_SCRIPTS_PATH")
        .unwrap_or_else(|_| "scripts.yaml".to_owned())
        .into()
}

pub(crate) fn scenes_path() -> std::path::PathBuf {
    std::env::var("HA_SCENES_PATH")
        .unwrap_or_else(|_| "scenes.yaml".to_owned())
        .into()
}

/// Lit un fichier de scripts ou de scènes ; l'erreur indique le fichier.
fn load_named<T>(
    path: &std::path::Path,
    parse: impl Fn(&str) -> Result<Vec<T>, ha_automation::AutomationError>,
) -> Result<Vec<T>, String> {
    ha_automation::scripts::load_file(path, parse)
        .map_err(|error| format!("{} : {error}", path.display()))
}

pub(crate) fn automations_path() -> std::path::PathBuf {
    std::env::var("HA_AUTOMATIONS_PATH")
        .unwrap_or_else(|_| DEFAULT_AUTOMATIONS_PATH.to_owned())
        .into()
}

/// Ouvre la base, avec la clé qui chiffre les secrets (jetons Hue, Somfy).
async fn open_store() -> Result<Store, ha_storage::StorageError> {
    let db_path = std::path::PathBuf::from(db_path());
    let key_path = std::env::var_os("HA_KEY_PATH")
        .map_or_else(|| db_path.with_extension("key"), std::path::PathBuf::from);
    Store::open_with_key(&db_path, &key_path).await
}

fn areas_path() -> std::path::PathBuf {
    std::env::var("HA_AREAS_PATH")
        .unwrap_or_else(|_| DEFAULT_AREAS_PATH.to_owned())
        .into()
}

fn calendars_path() -> std::path::PathBuf {
    std::env::var("HA_CALENDARS_PATH")
        .unwrap_or_else(|_| DEFAULT_CALENDARS_PATH.to_owned())
        .into()
}

fn templates_path() -> std::path::PathBuf {
    std::env::var("HA_TEMPLATES_PATH")
        .unwrap_or_else(|_| DEFAULT_TEMPLATES_PATH.to_owned())
        .into()
}

fn shade_path() -> std::path::PathBuf {
    std::env::var("HA_PROTECTION_SOLAIRE_PATH")
        .unwrap_or_else(|_| DEFAULT_SHADE_PATH.to_owned())
        .into()
}

fn alerts_path() -> std::path::PathBuf {
    std::env::var("HA_RAPPELS_PATH")
        .unwrap_or_else(|_| DEFAULT_ALERTS_PATH.to_owned())
        .into()
}

fn shedding_path() -> std::path::PathBuf {
    std::env::var("HA_DELESTAGE_PATH")
        .unwrap_or_else(|_| DEFAULT_SHEDDING_PATH.to_owned())
        .into()
}

fn simulation_path() -> std::path::PathBuf {
    std::env::var("HA_SIMULATION_PATH")
        .unwrap_or_else(|_| DEFAULT_SIMULATION_PATH.to_owned())
        .into()
}

fn guard_path() -> std::path::PathBuf {
    std::env::var("HA_GUARD_PATH")
        .unwrap_or_else(|_| DEFAULT_GUARD_PATH.to_owned())
        .into()
}

/// La minute de la journée, en heure locale, pour les heures calmes.
fn local_minute() -> u16 {
    let now = jiff::ZonedDateTime::now();
    u16::try_from(i32::from(now.hour()) * 60 + i32::from(now.minute())).unwrap_or(0)
}

pub(crate) fn db_path() -> String {
    std::env::var("HA_DB_PATH").unwrap_or_else(|_| DEFAULT_DB_PATH.to_owned())
}

async fn run_server() -> Result<(), Box<dyn Error>> {
    info!("ha-server {} (Ctrl+C pour arrêter)", ha_core::VERSION);

    let db_path = db_path();
    let history_days = history_days()?;
    let audit_days = days_from_env("HA_AUDIT_DAYS", DEFAULT_AUDIT_DAYS)?;
    let bind = bind_address()?;
    let tls = https::enabled()?;
    let mqtt_config = mqtt_config()?;
    // Un fichier d'automatisations invalide empêche le démarrage, avec un
    // message clair : mieux vaut corriger que de tourner à moitié.
    let file_automations = ha_automation::load_configs(&automations_path())?;
    let automations = ha_automation::check_all(&file_automations)?;
    let editable = automation_editor()?;
    let scripts = load_named(&scripts_path(), ha_automation::parse_scripts)?;
    let scenes = load_named(&scenes_path(), ha_automation::parse_scenes)?;
    let areas = ha_areas::load(&areas_path())
        .map_err(|error| format!("{} : {error}", areas_path().display()))?;
    info!("{} pièce(s) chargée(s)", areas.len());
    let guard = ha_areas::guard::load(&guard_path(), &areas)
        .map_err(|error| format!("{} : {error}", guard_path().display()))?;
    let location = location()?;
    let ntfy = ntfy_config()?;
    let alexa_settings = alexa_settings()?;
    let backup_settings = backup::settings()?;
    let weather_config = weather_config(location)?;
    let vigilance_config = vigilance_config()?;
    let person_configs = ha_person::load(&persons_path())
        .map_err(|error| format!("{} : {error}", persons_path().display()))?;
    let input_config = ha_input::load(&inputs_path())
        .map_err(|error| format!("{} : {error}", inputs_path().display()))?;
    let derived_config = ha_derived::load(&derived_path())
        .map_err(|error| format!("{} : {error}", derived_path().display()))?;
    let energy_config = ha_energy::load(&energy_path())
        .map_err(|error| format!("{} : {error}", energy_path().display()))?;
    let teleinfo_config = teleinfo_config()?;
    let sonos_config = sonos_config()?;
    let somfy_account = somfy_account()?;
    let thermostat_configs = ha_thermostat::load(&thermostats_path())
        .map_err(|error| format!("{} : {error}", thermostats_path().display()))?;
    if location.is_none() && ha_automation::uses_sun(&automations) {
        return Err(
            "des automatisations utilisent le soleil : indique la position de la maison \
                    avec HA_LATITUDE et HA_LONGITUDE"
                .into(),
        );
    }
    let store = open_store().await?;
    info!("base de données : {db_path}");

    // On oublie l'historique et le journal d'audit trop anciens : maintenant,
    // puis chaque jour (la tâche `purge`, plus bas).
    let retention = ha_storage::Retention {
        history_days,
        audit_days,
    };
    let purged = store.purge_expired(retention, SystemTime::now()).await?;
    info!(
        "historique conservé : {history_days} jours ({} lignes anciennes supprimées)",
        purged.history
    );
    info!(
        "journal d'audit conservé : {audit_days} jours ({} lignes anciennes supprimées)",
        purged.audit
    );
    // Le journal a-t-il été modifié pendant que le serveur était arrêté ?
    match store.verify_audit().await? {
        ha_storage::AuditCheck::Intact { entries } => {
            info!("journal d'audit vérifié : {entries} lignes intactes");
        }
        ha_storage::AuditCheck::Broken { id, reason } => {
            warn!("journal d'audit MODIFIÉ à la ligne {id} : {reason}");
            warn!("quelqu'un a peut-être touché à la base : vérifie avec « ha-server audit »");
        }
    }
    cli::audit_local(&store, "serveur", "server_start", None).await;

    let auth = Arc::new(Auth::new(&store).await?);
    auth.purge_expired_tokens().await?;
    if auth.list_users().await?.is_empty() {
        warn!("aucun compte : l'API refusera toutes les connexions.");
        warn!("crée un compte avec : ha-server user add <nom>");
    }

    // On recharge les états d'avant l'arrêt, AVANT de démarrer quoi que ce soit.
    let core = Arc::new(Core::new());
    if !guard.is_off() {
        info!(
            "garde : {} appareil(s) protégé(s){}",
            guard.protected.len(),
            guard
                .quiet_hours
                .map(|hours| format!(", heures calmes {}", hours.describe()))
                .unwrap_or_default()
        );
    }
    core.guard.configure(guard, local_minute);
    let restored = store.restore_into(&core.states).await?;
    info!("{restored} états restaurés depuis la base");
    // Le détail, seulement en mode debug (`RUST_LOG=debug`) : des centaines
    // de lignes sinon, à chaque démarrage.
    for state in core.states.all() {
        debug!("  {} = {} (restauré)", state.entity_id(), state.state());
    }

    let recorder = Recorder::start(store.clone(), Arc::clone(&core));
    // Les statistiques long terme : un résumé par heure, gardé des années.
    let statistics = ha_storage::Statistics::start(store.clone(), history_days);
    // La purge quotidienne : même allumé des mois, le serveur garde une
    // base de taille stable.
    let purge = ha_storage::Purge::start(store.clone(), retention);
    // Le journal de bord, avant tout ce qui peut agir sur la maison.
    let logbook = ha_logbook::Logbook::start(store.clone(), Arc::clone(&core));
    if let Err(error) = store
        .add_logbook(ha_storage::NewLogbookEntry {
            entity_id: None,
            name: "Serveur",
            message: "a démarré",
            cause: None,
        })
        .await
    {
        warn!("journal de bord : écriture impossible ({error})");
    }

    // API HTTP / WebSocket.
    let listener = tokio::net::TcpListener::bind(bind).await?;
    let https = if tls {
        let setup = https::prepare(bind)?;
        setup.announce(bind);
        setup.spawn_renewal(bind);
        Some(setup.https)
    } else {
        info!("API sur http://{bind}/api/");
        None
    };
    // L'éditeur d'automatisations : celles du fichier, plus celles créées
    // depuis le tableau de bord. Chaque modification recharge le moteur.
    let (reloader, reloads) = ha_automation::reload_channel();
    let editor = Arc::new(
        ha_automation::Editor::new(store.clone(), file_automations, location.is_some())
            .with_reloader(reloader),
    );
    let automations = editor.active().await?;
    // L'historique des exécutions, partagé entre le moteur et l'API.
    let traces = ha_automation::Traces::new();
    if !editable {
        info!("éditeur d'automatisations en lecture seule (HA_AUTOMATION_EDITOR=off)");
    }
    let api_state = ApiState::new(
        Arc::clone(&core),
        store.clone(),
        auth,
        areas,
        Some(ha_api::AutomationEditor {
            editor,
            editable,
            traces: traces.clone(),
        }),
        energy_config,
    );
    // Parler à la maison depuis la tablette (étape 84) : une écoute ou une
    // voix mal installée n'empêche pas le reste, le journal dit pourquoi.
    let listening = stt_config().unwrap_or_else(|error| {
        warn!("écoute de la tablette : {error}");
        None
    });
    if let Some(stt) = &listening {
        info!("écoute de la tablette : {}", stt.describe());
    }
    // Le mot d'appel des tablettes (étape 97), « Maison » si rien n'est dit.
    if let Some(word) = std::env::var("HA_MOT_APPEL")
        .ok()
        .filter(|word| !word.trim().is_empty())
        && let Err(error) = api_state.set_wake_word(&word)
    {
        warn!("mot d'appel : {error}");
    }
    let speaking = tts_config().unwrap_or_else(|error| {
        warn!("voix de la tablette : {error}");
        None
    });
    // Piper charge sa voix maintenant : la première réponse n'attend pas.
    if let Some(tts) = speaking.clone() {
        tokio::spawn(async move { tts.warm_up().await });
    }
    api_state.set_voice(listening, speaking);
    // Les notifications du téléphone (étape 103) : sans clé, pas de relais.
    match relay_key() {
        Ok(Some(key)) => match api_state.set_relay_key(&key) {
            Ok(()) => info!("relais des notifications du téléphone : ouvert"),
            Err(error) => warn!("relais des notifications du téléphone : {error}"),
        },
        Ok(None) => {}
        Err(error) => warn!("relais des notifications du téléphone : {error}"),
    }
    // Le cerveau (docs/cerveau.md) : sans lui, Assist répond seul.
    let mut morning = None;
    match cerveau_settings() {
        Ok(Some((address, key))) => {
            let per_day = cerveau_per_day().unwrap_or_else(|error| {
                warn!("cerveau : {error}");
                ha_api::CERVEAU_PER_DAY
            });
            match api_state.set_cerveau(&address, &key, per_day) {
                Ok(()) => info!(
                    "cerveau : branché (les phrases non comprises lui sont passées,                      {per_day} questions par jour au plus)"
                ),
                Err(error) => warn!("cerveau : {error}"),
            }
            match cerveau_morning() {
                Ok(Some(at)) => {
                    morning = Some(tokio::spawn(ha_api::morning_summary(
                        Arc::clone(&api_state),
                        at,
                    )));
                }
                Ok(None) => {}
                Err(error) => warn!("cerveau : {error}"),
            }
        }
        Ok(None) => {}
        Err(error) => warn!("cerveau : {error}"),
    }
    let mut api = tokio::spawn({
        let state = Arc::clone(&api_state);
        async move {
            match https {
                Some(https) => ha_api::serve_https(listener, state, https).await,
                None => ha_api::serve(listener, state).await,
            }
        }
    });

    // On s'abonne AVANT de créer les entités, pour ne rater aucun événement.
    let logger = tokio::spawn(log_state_changes(core.bus.subscribe()));

    // Les notifications du tableau de bord et les alertes de réparation,
    // avant les automatisations (qui peuvent en créer).
    let notices = ha_notices::Notices::start(Arc::clone(&core));
    // Les notifications du navigateur (Web Push), juste après : un ordre
    // retenu par la garde doit arriver sur le téléphone.
    let push = if std::env::var("HA_PUSH").is_ok_and(|value| value == "off") {
        info!("notifications du navigateur désactivées (HA_PUSH=off)");
        None
    } else {
        let contact = std::env::var("HA_PUSH_CONTACT")
            .unwrap_or_else(|_| ha_push::DEFAULT_CONTACT.to_owned());
        let tickets = api_state.push_tickets.clone();
        match ha_push::Push::start(store.clone(), Arc::clone(&core), contact, tickets).await {
            Ok(push) => Some(push),
            Err(error) => {
                warn!("notifications du navigateur : démarrage impossible ({error})");
                None
            }
        }
    };

    // Les entrées sont créées AVANT les automatisations (leur création n'est
    // pas un changement qui déclenche), et démarrées APRÈS (un minuteur qui a
    // sonné pendant l'arrêt doit atteindre les automatisations).
    let inputs = (!input_config.is_empty()).then(|| ha_input::Inputs::prepare(input_config, &core));
    // La liste de courses d'Iglou (étape 81), si un compte est associé : elle
    // remplace alors la liste de courses locale.
    let iglou = start_iglou(&store, &core).await;
    // Les listes (courses, tâches) et l'agenda : publiés avant les
    // automatisations, pour que leur création ne déclenche rien.
    let without: &[&str] = if iglou.is_some() {
        &[ha_iglou::ENTITY]
    } else {
        &[]
    };
    let agenda = ha_agenda::Agenda::start_without(store.clone(), Arc::clone(&core), without).await;
    // Les assistants calculés (groupes, moyennes…), avant les automatisations
    // aussi : leur création ne déclenche rien.
    // Les statistiques d'historique (étape 59) lisent la base : leur tâche.
    let history_stats =
        ha_derived::history::HistoryStats::start(&derived_config, store.clone(), Arc::clone(&core));
    let assistants = (!derived_config.is_empty())
        .then(|| ha_derived::Assistants::start(derived_config, Arc::clone(&core)));

    // Vrais appareils (MQTT) ou, à défaut, appareils simulés.
    let mqtt = mqtt_config.map(|config| Mqtt::start(config, Arc::clone(&core)));
    // Le compteur Linky, s'il est branché.
    let teleinfo =
        teleinfo_config.map(|config| ha_teleinfo::Teleinfo::start(config, Arc::clone(&core)));
    let engine = Engine::start_with(
        ha_automation::Setup {
            automations,
            scripts,
            scenes,
            location,
            reloads: Some(reloads),
            traces,
        },
        Arc::clone(&core),
    );
    let sun = location.map(|location| SunTracker::start(location, Arc::clone(&core)));
    // Le compte TimeTree de la maison (étape 74), pour ses agendas : un
    // compte illisible n'empêche pas le reste.
    let timetree_account = match store.timetree_account().await {
        Ok(account) => account,
        Err(error) => {
            warn!("TimeTree : compte illisible ({error}). Refais « ha-server timetree pair ».");
            None
        }
    };
    // Agendas en ligne (étape 57) : collecte des déchets, vacances…
    let calendars = match ha_ics::load(&calendars_path()) {
        Ok(list) if list.is_empty() => None,
        Ok(list) => match ha_ics::Calendars::start_with(
            list,
            timetree_account,
            &timetree_api(),
            Arc::clone(&core),
        ) {
            Ok(calendars) => Some(calendars),
            Err(error) => {
                warn!("agendas en ligne : démarrage impossible ({error})");
                None
            }
        },
        Err(error) => {
            warn!("agendas en ligne : {error}");
            None
        }
    };
    // Jours ouvrés et fériés (étape 56) : toujours là, calculés sur place.
    let workday = match workday_settings() {
        Ok((regime, week)) => Some(ha_workday::Workday::start(regime, week, Arc::clone(&core))),
        Err(error) => {
            warn!("jours ouvrés : {error}");
            None
        }
    };
    let inputs = inputs.map(|inputs| inputs.start(Arc::clone(&core)));
    // Après la restauration des états : chaque thermostat reprend sa
    // consigne et son mode d'avant l'arrêt.
    let persons = (!person_configs.is_empty())
        .then(|| ha_person::Persons::start(person_configs, Arc::clone(&core)));
    // Simulation de présence (étape 58) : après la restauration des états,
    // pour qu'elle reste armée après un redémarrage.
    let presence_simulation = match ha_simulation::load(&simulation_path()) {
        Ok(Some(config)) => Some(ha_simulation::Simulation::start(
            config,
            store.clone(),
            Arc::clone(&core),
        )),
        Ok(None) => None,
        Err(error) => {
            warn!("simulation de présence : {error}");
            None
        }
    };
    // Capteurs modèles (étape 64) : recalculés dès ce qu'ils lisent change.
    let template_entities = match ha_automation::load_template_entities(&templates_path()) {
        Ok(entities) if !entities.is_empty() => Some(ha_automation::TemplateEntities::start(
            entities,
            Arc::clone(&core),
        )),
        Ok(_) => None,
        Err(error) => {
            warn!("capteurs modèles : {error}");
            None
        }
    };
    // Rappels insistants (étape 69) : après la restauration des états, pour
    // reprendre un rappel en cours (ou « compris ») sans le redire aussitôt.
    let alerts = match ha_alert::load(&alerts_path()) {
        Ok(alerts) if !alerts.is_empty() => {
            Some(ha_alert::Alerts::start(alerts, Arc::clone(&core)))
        }
        Ok(_) => None,
        Err(error) => {
            warn!("rappels : {error}");
            None
        }
    };
    // Protection solaire (étape 70) : il lui faut la position de la maison,
    // pour savoir où est le soleil.
    let shades = match (ha_shade::load(&shade_path()), location) {
        (Ok(Some(config)), Some(location)) => Some(ha_shade::Shades::start(
            config,
            ha_shade::real_sun(location),
            Arc::clone(&core),
        )),
        (Ok(Some(_)), None) => {
            warn!(
                "protection solaire : HA_LATITUDE et HA_LONGITUDE sont nécessaires pour savoir \
                 où est le soleil"
            );
            None
        }
        (Ok(None), _) => None,
        (Err(error), _) => {
            warn!("protection solaire : {error}");
            None
        }
    };
    // Délestage (étape 62) : lui aussi après la restauration des états, pour
    // rester armé et reprendre ses coupures en cours.
    let shedding = match ha_shedding::load(&shedding_path()) {
        Ok(Some(config)) => Some(ha_shedding::Shedding::start(config, Arc::clone(&core))),
        Ok(None) => None,
        Err(error) => {
            warn!("délestage : {error}");
            None
        }
    };
    let thermostats = (!thermostat_configs.is_empty())
        .then(|| ha_thermostat::Thermostats::start(thermostat_configs, Arc::clone(&core)));
    // Le planning du chauffage (crate ha-climat) : après la restauration des
    // états, pour lire les thermostats. Sans zone, il ne fait rien ; une zone
    // ajoutée reste en observation tant qu'on ne la passe pas en pilotage.
    let climat = match ha_climat::Climat::start(
        Arc::clone(&core),
        store.clone(),
        ha_climat::Config::new(jiff::tz::TimeZone::system()),
    )
    .await
    {
        Ok(climat) => {
            api_state.set_climat(climat.handle());
            Some(climat)
        }
        Err(error) => {
            warn!("planning du chauffage : {error}");
            None
        }
    };
    let backups = if let Some(settings) = backup_settings {
        Some(backup::Scheduler::start(
            settings,
            store.clone(),
            Arc::clone(&core),
        ))
    } else {
        info!("sauvegardes automatiques désactivées (indique HA_BACKUP_DIR pour les activer)");
        None
    };
    // Comme les autres services : un échec au démarrage (client HTTPS
    // impossible à créer) se signale, et le reste de la maison démarre.
    // Un `?` ici quitterait sans arrêter ce qui tourne déjà.
    let weather = weather_config.and_then(|config| {
        ha_weather::Weather::start(config, Arc::clone(&core))
            .inspect_err(|error| warn!("météo : {error}"))
            .ok()
    });
    let vigilance = vigilance_config.and_then(|config| {
        ha_weather::vigilance::Vigilance::start(config, Arc::clone(&core))
            .inspect_err(|error| warn!("vigilance météo : {error}"))
            .ok()
    });
    let notifier = ntfy.and_then(|config| {
        for warning in config.warnings() {
            warn!("notifications : {warning}");
        }
        ha_notify::Notifier::start(config, Arc::clone(&core))
            .inspect_err(|error| warn!("notifications : {error}"))
            .ok()
    });
    // Une association illisible (clé de chiffrement perdue, par exemple)
    // ne doit pas empêcher le reste de la maison de fonctionner.
    let hue = match ha_hue::pairing::load(&store).await {
        Ok(pairing) => pairing.map(|pairing| Hue::start(pairing, Arc::clone(&core))),
        Err(error) => {
            warn!("Hue : association illisible ({error}). Refais « ha-server hue pair ».");
            None
        }
    };
    let somfy = match ha_somfy::pairing::load(&store).await {
        Ok(pairing) => pairing.map(|pairing| Somfy::start(pairing, Arc::clone(&core))),
        Err(error) => {
            warn!("Somfy : association illisible ({error}). Refais « ha-server somfy pair ».");
            None
        }
    };
    // Le chauffage Atlantic, par le serveur Somfy (la box ne le montre pas).
    let heating = somfy_account.map(|account| HeatingCloud::start(account, Arc::clone(&core)));
    // SmartThings de Samsung (étape 86).
    let smartthings = match store.smartthings_account().await {
        Ok(Some(_)) => Some(ha_smartthings::SmartThings::start(
            store.clone(),
            smartthings_endpoint(),
            Arc::clone(&core),
        )),
        Ok(None) => None,
        Err(error) => {
            warn!(
                "SmartThings : association illisible ({error}). Refais « ha-server smartthings pair »."
            );
            None
        }
    };
    // Les colis Amazon, lus dans les e-mails (étape 87).
    let colis = match store.mail_account().await {
        Ok(Some(_)) => Some(ha_colis::Colis::start(
            store.clone(),
            colis_mailbox(),
            Arc::clone(&core),
        )),
        Ok(None) => None,
        Err(error) => {
            warn!("colis : boîte illisible ({error}). Refais « ha-server colis pair ».");
            None
        }
    };
    let freebox = match ha_freebox::pairing::load(&store).await {
        Ok(pairing) => {
            pairing.map(|pairing| Freebox::start(pairing, store.clone(), Arc::clone(&core)))
        }
        Err(error) => {
            warn!("Freebox : association illisible ({error}). Refais « ha-server freebox pair ».");
            None
        }
    };
    // Sonos (étape 73) : les enceintes et les annonces vocales.
    let sonos = sonos_config.and_then(|config| {
        ha_sonos::Sonos::start(config, Arc::clone(&core))
            .inspect_err(|error| warn!("Sonos désactivé : {error}"))
            .ok()
    });
    // Alexa : un souci (port 80 déjà pris, droits insuffisants) ne doit pas
    // empêcher le reste de la maison de fonctionner.
    let alexa = match alexa_settings {
        Some(settings) => {
            if settings.devices.is_empty() {
                warn!(
                    "Alexa : aucun appareil dans {} : rien à piloter",
                    alexa_path().display()
                );
            }
            match ha_alexa::Alexa::start(settings, store.clone(), Arc::clone(&core)).await {
                Ok(alexa) => Some(alexa),
                Err(error) => {
                    warn!("Alexa désactivée : {error}");
                    warn!("voir docs/alexa.md (port 80, découverte sur le port 1900)");
                    None
                }
            }
        }
        None => None,
    };
    let mut simulation = if mqtt.is_none()
        && hue.is_none()
        && somfy.is_none()
        && heating.is_none()
        && smartthings.is_none()
        && freebox.is_none()
        && teleinfo.is_none()
        && sonos.is_none()
    {
        info!(
            "aucun appareil configuré (MQTT, Hue, Somfy, SmartThings, Freebox, Sonos) : appareils simulés"
        );
        Some(tokio::spawn(simulate_devices(Arc::clone(&core))))
    } else {
        None
    };

    // Concept Rust : `select!` attend la première de plusieurs opérations.
    // Sans simulation, la deuxième branche attend indéfiniment
    // (`std::future::pending`) : seul Ctrl+C peut alors arrêter le serveur.
    // La troisième : l'API qui s'arrête seule (port pris, certificat
    // illisible, panique). Plutôt qu'une maison sans tableau de bord, on
    // arrête tout proprement, et le gestionnaire de services relance.
    let mut api_ended = None;
    tokio::select! {
        result = shutdown_signal() => result?,
        result = async {
            match &mut simulation {
                Some(task) => task.await,
                None => std::future::pending().await,
            }
        } => result??,
        result = &mut api => {
            tracing::error!("l'API s'est arrêtée toute seule : arrêt du serveur");
            api_ended = Some(result);
        }
    }
    // Plus aucun changement d'état après ce point.
    if let Some(simulation) = simulation {
        simulation.abort();
    }
    if let Some(morning) = morning {
        morning.abort();
    }
    if let Some(alexa) = alexa {
        alexa.stop().await;
    }
    if let Some(backups) = backups {
        backups.stop().await;
    }
    if let Some(climat) = climat {
        climat.stop().await;
    }
    if let Some(thermostats) = thermostats {
        thermostats.stop().await;
    }
    if let Some(persons) = persons {
        persons.stop().await;
    }
    if let Some(inputs) = inputs {
        inputs.stop().await;
    }
    agenda.stop().await;
    if let Some(iglou) = iglou {
        iglou.stop().await;
    }
    if let Some(assistants) = assistants {
        assistants.stop().await;
    }
    if let Some(history_stats) = history_stats {
        history_stats.stop().await;
    }
    engine.stop().await;
    notices.stop().await;
    if let Some(push) = push {
        push.stop().await;
    }
    logbook.stop().await;
    statistics.stop().await;
    purge.stop().await;
    if let Some(teleinfo) = teleinfo {
        teleinfo.stop().await;
    }
    if let Some(notifier) = notifier {
        notifier.stop().await;
    }
    if let Some(workday) = workday {
        workday.stop().await;
    }
    if let Some(calendars) = calendars {
        calendars.stop().await;
    }
    if let Some(alerts) = alerts {
        alerts.stop().await;
    }
    if let Some(shades) = shades {
        shades.stop().await;
    }
    if let Some(shedding) = shedding {
        shedding.stop().await;
    }
    if let Some(template_entities) = template_entities {
        template_entities.stop().await;
    }
    if let Some(presence_simulation) = presence_simulation {
        presence_simulation.stop().await;
    }
    if let Some(sun) = sun {
        sun.stop().await;
    }
    if let Some(weather) = weather {
        weather.stop().await;
    }
    if let Some(vigilance) = vigilance {
        vigilance.stop().await;
    }
    if let Some(freebox) = freebox {
        freebox.stop().await;
    }
    if let Some(sonos) = sonos {
        sonos.stop().await;
    }
    if let Some(somfy) = somfy {
        somfy.stop().await;
    }
    if let Some(heating) = heating {
        heating.stop().await;
    }
    if let Some(smartthings) = smartthings {
        smartthings.stop().await;
    }
    if let Some(colis) = colis {
        colis.stop().await;
    }
    if let Some(hue) = hue {
        hue.stop().await;
    }
    if let Some(mqtt) = mqtt {
        mqtt.stop().await;
    }
    api_state.shutdown();
    // Concept Rust : une tâche déjà attendue (dans `select!`) ne peut pas
    // l'être une deuxième fois ; on garde donc son résultat.
    let api_failed = api_ended.is_some();
    let api_result = match api_ended {
        Some(result) => result,
        None => api.await,
    };
    match api_result {
        Ok(Ok(())) => {}
        Ok(Err(error)) => tracing::error!("API : {error}"),
        Err(error) => tracing::error!("API : la tâche a échoué ({error})"),
    }

    info!("arrêt — états finaux :");
    for state in core.states.all() {
        info!("  {} = {}", state.entity_id(), state.state());
    }
    logger.abort();
    // L'enregistreur écrit les derniers changements avant de fermer la base.
    recorder.stop().await;
    cli::audit_local(&store, "serveur", "server_stop", None).await;
    store.close().await;
    if api_failed {
        // Un code de sortie non nul : systemd ou Docker relancent le serveur.
        return Err("l'API s'est arrêtée".into());
    }
    Ok(())
}

/// Le client Iglou du compte : en HTTPS, sauf le faux Firebase des essais.
pub(crate) fn iglou_client(
    account: &ha_storage::IglouAccount,
) -> Result<ha_iglou::Client, Box<dyn std::error::Error>> {
    let endpoints = iglou_endpoints();
    let http = if endpoints.auth.starts_with("http://127.0.0.1:") {
        ha_tls::web_client(false)?
    } else {
        ha_tls::public_client()?
    };
    Ok(ha_iglou::Client::from_account(http, endpoints, account)?)
}

/// Démarre Iglou si un compte est associé. Un compte illisible n'empêche
/// pas le reste (la liste de courses locale reprend).
async fn start_iglou(store: &Store, core: &Arc<Core>) -> Option<ha_iglou::Iglou> {
    let account = match store.iglou_account().await {
        Ok(Some(account)) => account,
        Ok(None) => return None,
        Err(error) => {
            warn!("Iglou : compte illisible ({error}). Refais « ha-server iglou pair ».");
            return None;
        }
    };
    match iglou_client(&account) {
        Ok(client) => {
            info!(
                "Iglou : la liste de courses est celle de l'appli ({})",
                account.email
            );
            Some(ha_iglou::Iglou::start(
                client,
                account.maison_id,
                Arc::clone(core),
            ))
        }
        Err(error) => {
            warn!("Iglou : démarrage impossible ({error})");
            None
        }
    }
}

/// Attend une demande d'arrêt : Ctrl+C, ou (Linux, macOS) le signal
/// `SIGTERM` que Docker et systemd envoient pour arrêter un programme.
///
/// Dans un conteneur, le programme est le « processus n° 1 », que le noyau
/// ne tue pas d'office : sans ce code, `SIGTERM` serait ignoré et Docker
/// finirait par le tuer brutalement (`SIGKILL`), sans enregistrer les
/// derniers états.
///
/// Concept Rust : `#[cfg(unix)]` ne compile un bloc que sur les systèmes
/// Unix. Windows n'a pas de `SIGTERM` : seul Ctrl+C y est attendu.
async fn shutdown_signal() -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut terminate = signal(SignalKind::terminate())?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result,
            _ = terminate.recv() => {
                info!("signal d'arrêt reçu (SIGTERM)");
                Ok(())
            }
        }
    }
    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c().await
    }
}

/// Affiche chaque changement d'état publié sur le bus.
async fn log_state_changes(mut rx: tokio::sync::broadcast::Receiver<Arc<Event>>) {
    loop {
        match rx.recv().await {
            Ok(event) => match event.as_ref() {
                Event::StateChanged {
                    entity_id,
                    old_state,
                    new_state,
                } => {
                    let old = old_state.as_ref().map_or("(nouveau)", |s| s.state());
                    let new = new_state.as_ref().map_or("(supprimé)", |s| s.state());
                    if let (true, Some(state)) = (old == new, new_state) {
                        // Seuls les attributs ont changé.
                        let attributes = serde_json::Value::Object(state.attributes().clone());
                        info!("{entity_id}: {new}, attributs {attributes}");
                    } else {
                        info!("{entity_id}: {old} -> {new}");
                    }
                }
                Event::CallService {
                    domain,
                    service,
                    entity_id,
                    ..
                } => info!("service {domain}.{service} appelé pour {entity_id}"),
                Event::Fired { event_type, .. } => info!("événement {event_type}"),
            },
            Err(RecvError::Lagged(missed)) => {
                warn!("{missed} événements manqués (abonné trop lent)");
            }
            Err(RecvError::Closed) => break,
        }
    }
}

/// Simule quelques appareils. Dans les prochaines étapes, ils seront remplacés
/// par de vrais appareils (MQTT…).
async fn simulate_devices(core: Arc<Core>) -> Result<(), ha_core::CoreError> {
    let light: EntityId = "light.salon".parse()?;
    let temperature: EntityId = "sensor.temperature_salon".parse()?;
    let door: EntityId = "binary_sensor.porte_entree".parse()?;
    let plug: EntityId = "switch.prise_cafe".parse()?;

    core.states.set(plug.clone(), "off", Attributes::new())?;

    let mut ticker = tokio::time::interval(Duration::from_secs(1));
    for tick in 0u32.. {
        ticker.tick().await;

        // Température qui oscille doucement autour de 21 °C.
        let celsius = 21.0 + 1.5 * (f64::from(tick) * 0.4).sin();
        core.states.set(
            temperature.clone(),
            format!("{celsius:.1}"),
            attributes(json!({"unit_of_measurement": "°C", "device_class": "temperature"})),
        )?;

        // La lumière s'allume et s'éteint toutes les 4 secondes ;
        // allumée, sa luminosité change à chaque seconde (attribut seul).
        let on = (tick / 4) % 2 == 0;
        let light_attributes = if on {
            attributes(json!({"brightness": 100 + (tick % 4) * 50}))
        } else {
            Attributes::new()
        };
        core.states.set(
            light.clone(),
            if on { "on" } else { "off" },
            light_attributes,
        )?;

        // La porte s'ouvre une seconde toutes les 6 secondes.
        let open = tick % 6 == 5;
        core.states.set(
            door.clone(),
            if open { "on" } else { "off" },
            attributes(json!({"device_class": "door"})),
        )?;
    }
    Ok(())
}

fn attributes(value: serde_json::Value) -> Attributes {
    match value {
        serde_json::Value::Object(map) => map,
        _ => Attributes::new(),
    }
}
