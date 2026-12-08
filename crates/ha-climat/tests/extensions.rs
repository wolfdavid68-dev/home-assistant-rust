//! Les points d'extension vus du moteur : un service d'édition monte la
//! révision, et un problème signalé par une extension arrive au diagnostic.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]

use std::sync::Arc;
use std::time::Duration;

use ha_climat::diagnostics::Diagnostics;
use ha_climat::engine::Clock;
use ha_climat::extension::{
    Ctx, Extension, Extensions, ObserveCtx, Problem, ServiceKind, ServiceSpec,
};
use ha_climat::model::Document;
use ha_climat::{Climat, Config, Storage};
use ha_core::{Attributes, Core, EntityId, Origin};
use jiff::tz::TimeZone;
use serde_json::{Value, json};

const PROBE: &str = "sensor.sonde_salon";

/// Une extension d'essai : suit une sonde, la signale quand elle est
/// muette, et offre un service de réglage et un geste du quotidien.
struct Probe;

impl Extension for Probe {
    fn name(&self) -> &'static str {
        "probe"
    }

    fn watched(&self, _document: &Document) -> Vec<String> {
        vec![PROBE.to_owned()]
    }

    fn problems(&self, ctx: &Ctx<'_>) -> Vec<Problem> {
        let mute = ctx
            .states
            .state(PROBE)
            .is_none_or(|s| s.state() == "unavailable");
        if !mute {
            return Vec::new();
        }
        vec![Problem {
            code: "probe_unavailable".into(),
            error: false,
            category: "availability",
            zone: ctx.document.zones.keys().next().cloned(),
            entity_id: Some(PROBE.into()),
            message: "La sonde du salon ne répond plus.".into(),
        }]
    }

    fn services(&self) -> &'static [ServiceSpec] {
        &[
            ServiceSpec {
                name: "probe_setting",
                kind: ServiceKind::Edit,
            },
            ServiceSpec {
                name: "probe_gesture",
                kind: ServiceKind::Daily,
            },
        ]
    }

    fn service(
        &mut self,
        ctx: &mut ObserveCtx<'_>,
        _name: &str,
        zone: Option<&str>,
        _data: &Attributes,
    ) -> Result<(), String> {
        let zone = zone.ok_or("zone attendue")?;
        let z = ctx.document.zones.get_mut(zone).ok_or("zone inconnue")?;
        z.observe_only = !z.observe_only;
        ctx.changed();
        Ok(())
    }
}

fn attributes(value: Value) -> Attributes {
    let Value::Object(map) = value else {
        panic!("objet attendu")
    };
    map
}

fn set(core: &Core, entity: &str, state: &str, attrs: Value) {
    core.states
        .set(EntityId::new(entity).unwrap(), state, attributes(attrs))
        .unwrap();
}

/// La sonde est-elle signalée au diagnostic ?
fn reported(view: &Value) -> bool {
    view["extensions"]["diagnostics"]["issues"]
        .as_array()
        .unwrap()
        .iter()
        .any(|issue| issue["code"] == "probe_unavailable" && issue["entity_id"] == PROBE)
}

async fn call(climat: &Climat, service: &str) -> Value {
    let handle = climat.handle();
    handle
        .call(
            Origin::User("test".into()),
            service,
            Some("climate.rdc".to_owned()),
            Attributes::new(),
            None,
        )
        .await
        .unwrap();
    handle.view().await.unwrap()
}

#[tokio::test(start_paused = true)]
async fn an_edit_service_bumps_the_revision_and_a_reported_problem_reaches_the_diagnostics() {
    let core = Arc::new(Core::new());
    set(
        &core,
        "climate.rdc",
        "heat",
        json!({"preset_mode": "confort", "hvac_modes": ["off", "heat"],
               "preset_modes": ["confort", "eco"]}),
    );
    set(&core, PROBE, "20.5", json!({}));
    let extensions: Extensions = vec![Box::new(Probe), Box::new(Diagnostics::default())];
    let config = Config {
        tz: TimeZone::get("Europe/Paris").unwrap(),
        clock: Clock::virtual_at("2026-12-08T11:00:00Z".parse().unwrap()),
        extensions,
    };
    let climat = Climat::start(Arc::clone(&core), Storage::memory(), config)
        .await
        .unwrap();

    let added = call(&climat, "add_zone").await;
    let revision = added["revision"].as_i64().unwrap();
    assert!(!reported(&added));

    // Un réglage d'extension : la révision monte. Un geste : non.
    let edited = call(&climat, "probe_setting").await;
    assert_eq!(edited["revision"].as_i64().unwrap(), revision + 1);
    let gesture = call(&climat, "probe_gesture").await;
    assert_eq!(gesture["revision"].as_i64().unwrap(), revision + 1);

    // La sonde se tait : le diagnostic l'apprend de l'extension.
    set(&core, PROBE, "unavailable", json!({}));
    tokio::time::sleep(Duration::from_secs(5)).await;
    let view = climat.handle().view().await.unwrap();
    assert!(reported(&view), "{}", view["extensions"]["diagnostics"]);
    assert_eq!(view["extensions"]["diagnostics"]["status"], "warning");

    // Elle revient : le problème s'efface.
    set(&core, PROBE, "20.0", json!({}));
    tokio::time::sleep(Duration::from_secs(5)).await;
    let view = climat.handle().view().await.unwrap();
    assert!(!reported(&view));
    climat.stop().await;
}
