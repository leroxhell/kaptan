use axum::extract::{Path, Query, State};
use axum::Json;
use kube::api::ListParams;
use serde::Deserialize;
use serde_json::{json, Value};

use super::R;
use crate::error::ApiError;
use crate::kx::Gvp;
use crate::state::SharedState;

#[derive(Deserialize)]
pub struct EventsQuery {
    ns: Option<String>,
    name: Option<String>,
    uid: Option<String>,
    event_type: Option<String>,
    limit: Option<u32>,
}

pub async fn events_for(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<EventsQuery>,
) -> R<Value> {
    let client = state.client(&ctx).await?;
    let gvp = Gvp {
        group: "".into(),
        version: "v1".into(),
        plural: "events".into(),
        kind: "Event".into(),
        namespaced: true,
        ns: q.ns.clone(),
    };
    let api = gvp.api(client);
    let mut selectors: Vec<String> = Vec::new();
    if let Some(n) = &q.name {
        selectors.push(format!("involvedObject.name={}", n));
    }
    if let Some(u) = &q.uid {
        selectors.push(format!("involvedObject.uid={}", u));
    }
    if let Some(event_type) = q.event_type.as_deref() {
        match event_type {
            "Normal" | "Warning" => selectors.push(format!("type={event_type}")),
            _ => return Err(ApiError::bad("event_type должен быть Normal или Warning")),
        }
    }
    let mut lp = ListParams::default();
    if !selectors.is_empty() {
        lp = lp.fields(&selectors.join(","));
    }
    let wanted = q.limit.unwrap_or(2_000).clamp(1, 2_000) as usize;
    lp = lp.limit(500);
    let mut items = Vec::new();
    let truncated;
    loop {
        let page = api.list(&lp).await?;
        let continuation = page.metadata.continue_.unwrap_or_default();
        items.extend(page.items);
        if continuation.is_empty() { truncated = false; break; }
        if items.len() >= 10_000 { truncated = true; break; }
        lp = lp.continue_token(&continuation);
    }
    let mut items: Vec<Value> = items.into_iter().map(serde_json::to_value).collect::<Result<_, _>>()?;
    items.sort_by_key(|event| std::cmp::Reverse(event_time(event)));
    items.truncate(wanted);
    Ok(Json(json!({ "items": items, "truncated": truncated })))
}

fn event_time(event: &Value) -> Option<jiff::Timestamp> {
    [event.pointer("/series/lastObservedTime"), event.get("lastTimestamp"), event.get("eventTime"), event.pointer("/metadata/creationTimestamp")]
        .into_iter().flatten().filter_map(Value::as_str).find_map(|value| value.parse().ok())
}

pub async fn metrics(
    State(state): State<SharedState>,
    Path((ctx, which)): Path<(String, String)>,
    Query(q): Query<EventsQuery>,
) -> R<Value> {
    let client = state.client(&ctx).await?;
    let (plural, kind, namespaced) = match which.as_str() {
        "nodes" => ("nodes", "NodeMetrics", false),
        "pods" => ("pods", "PodMetrics", true),
        _ => return Err(ApiError::bad("Тип Metrics должен быть nodes или pods")),
    };
    let gvp = Gvp {
        group: "metrics.k8s.io".into(),
        version: "v1beta1".into(),
        plural: plural.into(),
        kind: kind.into(),
        namespaced,
        ns: q.ns.clone(),
    };
    let api = gvp.api(client);
    let list = api.list(&ListParams::default()).await?;
    Ok(Json(json!({ "items": list.items })))
}
