use axum::extract::{Path, Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use super::R;
use crate::helm;
use crate::state::SharedState;

#[derive(Default, Deserialize)]
pub struct HelmReleasesQuery {
    namespaces: Option<String>,
}

pub async fn helm_releases(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<HelmReleasesQuery>,
) -> R<Value> {
    let client = state.client(&ctx).await?;
    let mut namespaces: Vec<String> = q
        .namespaces
        .as_deref()
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .collect();
    namespaces.sort();
    namespaces.dedup();
    let releases = helm::list_releases(client, &namespaces).await?;
    Ok(Json(json!({ "releases": releases })))
}

#[derive(Deserialize)]
pub struct HelmDetailQuery {
    ns: String,
    name: String,
    revision: Option<i64>,
    storage_key: Option<String>,
}

pub async fn helm_release_detail(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<HelmDetailQuery>,
) -> R<Value> {
    let client = state.client(&ctx).await?;
    let detail = helm::release_detail(client, &q.ns, &q.name, q.revision, q.storage_key.as_deref()).await?;
    Ok(Json(serde_json::to_value(detail)?))
}

pub async fn helm_release_history(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<HelmDetailQuery>,
) -> R<Value> {
    let client = state.client(&ctx).await?;
    let history = helm::release_history(client, &q.ns, &q.name).await?;
    Ok(Json(json!({ "history": history })))
}

pub async fn helm_cli() -> R<Value> {
    match helm::find_helm() {
        Some(p) => Ok(Json(json!({ "available": true, "path": p.to_string_lossy() }))),
        None => Ok(Json(json!({ "available": false }))),
    }
}

#[derive(Deserialize)]
pub struct HelmActionBody {
    ns: String,
    name: String,
    revision: Option<i64>,
}

pub async fn helm_uninstall(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Json(body): Json<HelmActionBody>,
) -> R<Value> {
    let _guard = crate::server::helm_upgrade::lock_target(&state, &ctx, &body.ns, &body.name)?;
    let out = helm::run_helm(&ctx, &["uninstall", &body.name, "-n", &body.ns]).await?;
    Ok(Json(json!({ "ok": true, "output": out })))
}

pub async fn helm_rollback(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Json(body): Json<HelmActionBody>,
) -> R<Value> {
    let _guard = crate::server::helm_upgrade::lock_target(&state, &ctx, &body.ns, &body.name)?;
    let rev = body.revision.unwrap_or(0).to_string();
    let out = helm::run_helm(&ctx, &["rollback", &body.name, &rev, "-n", &body.ns]).await?;
    Ok(Json(json!({ "ok": true, "output": out })))
}
