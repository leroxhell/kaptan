use super::{plan, scope, Prepared, UpgradeStatus, PREVIEW_TTL};
use crate::{error::ApiError, state::SharedState};
use axum::{
    extract::{Path, State},
    Json,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{RwLock, Semaphore};

pub struct HelmUpgrades {
    pub(super) entries: RwLock<HashMap<String, Entry>>,
    pub(super) slots: Arc<Semaphore>,
    pub(super) targets: Arc<std::sync::Mutex<std::collections::HashSet<(String, String, String)>>>,
}
impl Default for HelmUpgrades {
    fn default() -> Self {
        Self {
            entries: Default::default(),
            slots: Arc::new(Semaphore::new(2)),
            targets: Default::default(),
        }
    }
}

pub(super) struct Entry {
    pub(super) prepared: Option<Arc<Prepared>>,
    pub(super) status: Option<UpgradeStatus>,
    pub(super) created: Instant,
}

pub(in crate::server) struct TargetGuard {
    targets: Arc<std::sync::Mutex<std::collections::HashSet<(String, String, String)>>>,
    key: (String, String, String),
    pub(super) binding: [u8; 32],
}
impl Drop for TargetGuard {
    fn drop(&mut self) {
        self.targets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.key);
    }
}
pub(in crate::server) fn lock_target(
    state: &SharedState,
    ctx: &str,
    ns: &str,
    name: &str,
) -> Result<TargetGuard, ApiError> {
    plan::validate_target(ns, name)?;
    let kc = crate::kubecfg::load_kubeconfig()?;
    let binding = scope::binding_of(&kc, ctx)?;
    acquire_target(state, scope::cluster_key(&kc, ctx)?, ns, name, binding)
}
fn acquire_target(
    state: &SharedState,
    cluster: String,
    ns: &str,
    name: &str,
    binding: [u8; 32],
) -> Result<TargetGuard, ApiError> {
    let targets = state.helm_upgrades.targets.clone();
    let key = (cluster, ns.to_owned(), name.to_owned());
    if !targets
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key.clone())
    {
        return Err(ApiError::conflict(
            "Для этого release уже выполняется операция Helm",
        ));
    }
    Ok(TargetGuard {
        targets,
        key,
        binding,
    })
}

pub(super) fn prune(entries: &mut HashMap<String, Entry>) {
    entries.retain(|_, e| {
        e.status.as_ref().is_some_and(UpgradeStatus::active)
            || e.created.elapsed()
                < if e.status.is_some() {
                    Duration::from_secs(3600)
                } else {
                    PREVIEW_TTL
                }
    });
}

pub(super) async fn update(state: &SharedState, id: &str, phase: &str, message: String) {
    if let Some(status) = state
        .helm_upgrades
        .entries
        .write()
        .await
        .get_mut(id)
        .and_then(|e| e.status.as_mut())
    {
        status.phase = phase.into();
        status.message = message;
    }
}
pub(super) async fn finish(
    state: &SharedState,
    id: &str,
    phase: &str,
    message: String,
    observed: Option<(i64, String)>,
) {
    let mut entries = state.helm_upgrades.entries.write().await;
    if let Some(entry) = entries.get_mut(id) {
        if let Some(status) = &mut entry.status {
            status.phase = phase.into();
            status.message = message;
            status.finished_at = Some(jiff::Timestamp::now().to_string());
            if let Some((revision, release_status)) = observed {
                status.revision = Some(revision);
                status.release_status = Some(release_status);
            }
        }
        entry.prepared = None;
    }
}
pub async fn status(
    State(state): State<SharedState>,
    Path(id): Path<String>,
) -> Result<Json<UpgradeStatus>, ApiError> {
    state
        .helm_upgrades
        .entries
        .read()
        .await
        .get(&id)
        .and_then(|e| e.status.clone())
        .map(Json)
        .ok_or_else(|| ApiError::not_found("Операция Helm не найдена"))
}
pub async fn list(State(state): State<SharedState>) -> Json<Value> {
    let mut entries = state.helm_upgrades.entries.write().await;
    prune(&mut entries);
    let mut operations: Vec<_> = entries.values().filter_map(|e| e.status.clone()).collect();
    operations.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    Json(json!({"operations":operations}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_guard_is_scoped_and_releases_on_drop() {
        let state = Arc::new(crate::state::AppState::new("test".into()));
        let lock = acquire_target(
            &state,
            "https://cluster.invalid".into(),
            "ns",
            "api",
            [1; 32],
        )
        .unwrap();
        assert!(acquire_target(
            &state,
            "https://cluster.invalid".into(),
            "ns",
            "api",
            [2; 32]
        )
        .is_err());
        assert!(
            acquire_target(&state, "https://other.invalid".into(), "ns", "api", [1; 32]).is_ok()
        );
        drop(lock);
        assert!(acquire_target(
            &state,
            "https://cluster.invalid".into(),
            "ns",
            "api",
            [1; 32]
        )
        .is_ok());
    }
}
