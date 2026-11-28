use std::collections::HashMap;
use std::time::{Duration, Instant};
use axum::{extract::{Path, State}, Json};
use k8s_openapi::api::core::v1::{Node, Pod};
use kube::{Api, api::{Patch, PatchParams}};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;
use crate::{error::ApiError, state::SharedState};
use super::rest::{plan_pod, pods_on_node, evict_with_uid, PodPlan};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DrainStatus {
    pub id: String,
    pub ctx: String,
    pub node: String,
    pub phase: String,
    pub total: usize,
    pub remaining: usize,
    pub evicted: usize,
    pub skipped: usize,
    pub message: String,
}
impl DrainStatus { fn active(&self) -> bool { self.phase == "running" } }
pub struct DrainEntry { status: DrainStatus, cancel: CancellationToken, updated: Instant }
pub type Drains = RwLock<HashMap<String, DrainEntry>>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DrainRequest {
    pub id: String,
    pub name: String,
    pub node_uid: String,
    pub approved_uids: Vec<String>,
}

pub async fn start(state: SharedState, ctx: String, body: DrainRequest) -> Result<Json<DrainStatus>, ApiError> {
    if body.id.is_empty() || body.id.len() > 128 || body.name.is_empty() || body.node_uid.is_empty() {
        return Err(ApiError::bad("Нужны ID операции Drain, имя ноды и UID ноды из предпросмотра"));
    }
    let mut operations = state.drains.write().await;
    if let Some(existing) = operations.get(&body.id) {
        if existing.status.ctx != ctx || existing.status.node != body.name {
            return Err(ApiError::conflict("ID операции Drain уже используется для другой цели"));
        }
        return Ok(Json(existing.status.clone()));
    }
    if operations.values().any(|entry| entry.status.active() && entry.status.ctx == ctx && entry.status.node == body.name) {
        return Err(ApiError::conflict("Drain для этой ноды в этом context уже выполняется"));
    }
    operations.retain(|_, entry| entry.status.active() || entry.updated.elapsed() < Duration::from_secs(3600));
    if operations.len() >= 128 { return Err(ApiError::bad("Слишком много недавних операций Drain; повторите позже")); }
    let status = DrainStatus { id: body.id.clone(), ctx: ctx.clone(), node: body.name.clone(), phase: "running".into(), total: body.approved_uids.len(), remaining: body.approved_uids.len(), evicted: 0, skipped: 0, message: "Проверка одобренного предпросмотра…".into() };
    let cancel = CancellationToken::new();
    operations.insert(body.id.clone(), DrainEntry { status: status.clone(), cancel: cancel.clone(), updated: Instant::now() });
    drop(operations);
    tokio::spawn(async move {
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(("cancelled", "Drain остановлен. Уже принятые Evict отменить нельзя; нода может остаться в состоянии cordon.".to_owned())),
            result = tokio::time::timeout(Duration::from_secs(600), run(&state, &ctx, &body)) => match result {
                Ok(Ok(())) => Ok(()),
                Ok(Err(error)) => Err(("failed", format!("Drain не выполнен: {}. Нода может остаться в состоянии cordon; проверьте её перед Uncordon.", error.message))),
                Err(_) => Err(("failed", "Drain не завершился за 10 минут. Нода остаётся в состоянии cordon; проверьте оставшиеся Pod и PDB.".into())),
            }
        };
        if let Some(entry) = state.drains.write().await.get_mut(&body.id) {
            let (phase, message) = match result {
                Ok(()) => ("complete", "Drain выполнен: все одобренные Pod завершены, Pod для Evict не осталось. Нода остаётся в состоянии cordon.".into()),
                Err(result) => result,
            };
            entry.status.phase = phase.into(); entry.status.message = message; entry.updated = Instant::now();
        }
    });
    Ok(Json(status))
}

fn verify_preview(pods: &[Pod], approved: &[String]) -> Result<(), ApiError> {
    for pod in pods {
        if matches!(plan_pod(pod), PodPlan::Skip(_)) { continue; }
        if !pod.metadata.uid.as_ref().is_some_and(|uid| approved.contains(uid)) {
            return Err(ApiError::conflict(format!("Pod {}/{} не было в одобренном предпросмотре. Обновите данные и заново проверьте Drain", pod.metadata.namespace.as_deref().unwrap_or(""), pod.metadata.name.as_deref().unwrap_or(""))));
        }
    }
    Ok(())
}

async fn run(state: &SharedState, ctx: &str, body: &DrainRequest) -> Result<(), ApiError> {
    let client = state.client(ctx).await?;
    let nodes: Api<Node> = Api::all(client.clone());
    let node = nodes.get(&body.name).await?;
    if node.metadata.uid.as_deref() != Some(&body.node_uid) { return Err(ApiError::conflict("Нода пересоздана после предпросмотра; обновите данные перед Drain")); }
    let initial = pods_on_node(state, ctx, &body.name).await?;
    verify_preview(&initial, &body.approved_uids)?;
    nodes.patch(&body.name, &PatchParams::default(), &Patch::Merge(json!({ "metadata": { "uid": body.node_uid }, "spec": { "unschedulable": true } }))).await?;
    let mut accepted = std::collections::HashSet::new();
    loop {
        let current = nodes.get(&body.name).await?;
        if current.metadata.uid.as_deref() != Some(&body.node_uid) || current.spec.as_ref().and_then(|spec| spec.unschedulable) != Some(true) {
            return Err(ApiError::conflict("Во время Drain нода была пересоздана или для неё выполнен Uncordon"));
        }
        let pods = pods_on_node(state, ctx, &body.name).await?;
        verify_preview(&pods, &body.approved_uids)?;
        let mut remaining = 0;
        let mut skipped = 0;
        let mut waiting = Vec::new();
        for pod in &pods {
            if matches!(plan_pod(pod), PodPlan::Skip(_)) { skipped += 1; continue; }
            remaining += 1;
            let uid = pod.metadata.uid.as_deref().ok_or_else(|| ApiError::bad("Отсутствует UID Pod"))?;
            if pod.metadata.deletion_timestamp.is_some() || accepted.contains(uid) { continue; }
            let ns = pod.metadata.namespace.as_deref().ok_or_else(|| ApiError::bad("Отсутствует namespace Pod"))?;
            let name = pod.metadata.name.as_deref().ok_or_else(|| ApiError::bad("Отсутствует имя Pod"))?;
            let api: Api<Pod> = Api::namespaced(state.client(ctx).await?, ns);
            match tokio::time::timeout(Duration::from_secs(15), evict_with_uid(&api, name, uid)).await {
                Ok(Ok(_)) => { accepted.insert(uid.to_owned()); },
                Ok(Err(kube::Error::Api(status))) if status.code == 404 => {},
                Ok(Err(kube::Error::Api(status))) if status.code == 429 || status.code >= 500 => waiting.push(format!("{ns}/{name}: {}", status.message)),
                Ok(Err(error)) => return Err(error.into()),
                Err(_) => waiting.push(format!("{ns}/{name}: ответ на Evict не получен вовремя; проверяется состояние Pod")),
            }
        }
        if let Some(entry) = state.drains.write().await.get_mut(&body.id) {
            entry.status.remaining = remaining; entry.status.skipped = skipped; entry.status.evicted = accepted.len();
            entry.status.message = if waiting.is_empty() { format!("Ожидание завершения Pod: {remaining}…") } else { waiting.into_iter().take(10).collect::<Vec<_>>().join("\n") };
            entry.updated = Instant::now();
        }
        if remaining == 0 { return Ok(()); }
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
}

pub async fn status(State(state): State<SharedState>, Path(id): Path<String>) -> Result<Json<DrainStatus>, ApiError> {
    state.drains.read().await.get(&id).map(|entry| Json(entry.status.clone())).ok_or_else(|| ApiError::not_found("Операция Drain не найдена"))
}
pub async fn cancel(State(state): State<SharedState>, Path(id): Path<String>) -> Result<Json<DrainStatus>, ApiError> {
    let operations = state.drains.read().await;
    let entry = operations.get(&id).ok_or_else(|| ApiError::not_found("Операция Drain не найдена"))?;
    entry.cancel.cancel();
    Ok(Json(entry.status.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::rest::uid_precondition;
    fn pod(uid: &str, phase: &str) -> Pod { serde_json::from_value(json!({ "metadata": {"name": "same-name", "namespace": "prod", "uid": uid}, "status": {"phase": phase} })).unwrap() }
    #[test] fn new_or_replaced_pod_requires_new_preview() {
        assert!(verify_preview(&[pod("new", "Running")], &["old".into()]).is_err());
        assert!(verify_preview(&[pod("old", "Running")], &["old".into()]).is_ok());
        assert!(verify_preview(&[pod("new", "Succeeded")], &[]).is_ok());
    }
    #[test] fn terminating_pod_still_counts_as_remaining() {
        let mut pod = pod("old", "Running");
        pod.metadata.deletion_timestamp = Some(serde_json::from_value(json!("2026-09-04T00:00:00Z")).unwrap());
        assert!(matches!(plan_pod(&pod), PodPlan::Evict { .. }));
    }
    #[test] fn uid_is_required_for_destructive_requests() {
        assert!(uid_precondition(None).is_err()); assert!(uid_precondition(Some("")).is_err());
        assert_eq!(uid_precondition(Some("expected")).unwrap().uid.as_deref(), Some("expected"));
    }
}
