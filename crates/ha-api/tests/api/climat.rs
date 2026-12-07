//! Le planning du chauffage : lecture, gestes du quotidien, édition, droits,
//! révision.

use std::sync::Arc;

use axum::http::StatusCode;
use serde_json::json;

use crate::common::TestApp;

async fn with_climat() -> (TestApp, ha_climat::Climat) {
    let app = TestApp::new().await;
    let climat = ha_climat::Climat::start(
        Arc::clone(&app.state.core),
        app.state.store.clone(),
        ha_climat::Config::new(jiff::tz::TimeZone::UTC),
    )
    .await
    .unwrap();
    app.state.set_climat(climat.handle());
    (app, climat)
}

#[tokio::test]
async fn the_heating_schedule_is_read_edited_and_previewed() {
    let (app, climat) = with_climat().await;
    let admin = app.login().await;
    let family = app.login_as("famille", ha_auth::Role::Family).await;
    let guest = app.login_as("visiteur", ha_auth::Role::Guest).await;

    let (status, body) = app.request("GET", "/api/climat", Some(&admin), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let revision = body["revision"].as_i64().unwrap();
    assert_eq!(body["document"]["zones"], json!({}));
    for key in [
        "preheat",
        "room",
        "planned_return",
        "comfort",
        "diagnostics",
    ] {
        assert!(body["extensions"].get(key).is_some(), "{key}");
    }

    // Édition : un administrateur ajoute une zone et son planning.
    let add = json!({"service": "add_zone", "entity_id": "climate.salon", "data": {},
                     "expected_revision": revision});
    let (status, body) = app
        .request(
            "POST",
            "/api/climat/action",
            Some(&admin),
            Some(add.clone()),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let revision = body["revision"].as_i64().unwrap();
    // La même demande, sur l'ancienne révision : 409.
    let (status, _) = app
        .request("POST", "/api/climat/action", Some(&admin), Some(add))
        .await;
    assert_eq!(status, StatusCode::CONFLICT);

    let schedule = json!({"service": "set_daily_schedule", "entity_id": "climate.salon",
        "data": {"weekday": "monday", "blocks": [{"start": "07:00", "temperature": 20}]},
        "expected_revision": revision});
    let (status, body) = app
        .request(
            "POST",
            "/api/climat/preview",
            Some(&family),
            Some(schedule.clone()),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["weeks"]["climate.salon"]["monday"][0]["start"],
        "07:00"
    );
    // Un membre de la famille n'édite pas le planning.
    let (status, _) = app
        .request(
            "POST",
            "/api/climat/action",
            Some(&family),
            Some(schedule.clone()),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = app
        .request("POST", "/api/climat/action", Some(&admin), Some(schedule))
        .await;
    assert_eq!(status, StatusCode::OK);

    // Geste du quotidien : la famille met la maison en pause.
    let pause = json!({"service": "pause", "data": {"duration_minutes": 60}});
    let (status, body) = app
        .request(
            "POST",
            "/api/climat/action",
            Some(&family),
            Some(pause.clone()),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, body) = app.request("GET", "/api/climat", Some(&family), None).await;
    assert_eq!(body["state"]["global"]["mode"], "paused");
    assert_eq!(
        body["state"]["zones"]["climate.salon"]["observe_only"],
        true
    );

    // Un invité ne voit ni ne commande rien.
    let (status, _) = app.request("GET", "/api/climat", Some(&guest), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = app
        .request("POST", "/api/climat/action", Some(&guest), Some(pause))
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Validation et service inconnu : 400.
    for bad in [
        json!({"service": "boost", "entity_id": "climate.salon", "data": {"temperature": 99, "duration_minutes": 10}}),
        json!({"service": "rien", "data": {}}),
        json!({"service": "pause", "data": {"duration_minutes": 0}}),
    ] {
        let (status, body) = app
            .request(
                "POST",
                "/api/climat/action",
                Some(&admin),
                Some(bad.clone()),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad} → {body}");
    }

    // Chaque écriture est au journal d'audit.
    let (_, body) = app.request("GET", "/api/audit", Some(&admin), None).await;
    let writes = body["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["action"] == "climat")
        .count();
    assert_eq!(writes, 3);
    climat.stop().await;
}

#[tokio::test]
async fn without_the_engine_the_routes_answer_503() {
    let app = TestApp::new().await;
    let admin = app.login().await;
    let (status, _) = app.request("GET", "/api/climat", Some(&admin), None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
}
