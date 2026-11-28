use axum::Json;
use kube::api::Preconditions;
use serde::Deserialize;

use crate::error::ApiError;
use crate::kx::Gvp;

mod actions;
mod contexts;
mod events;
mod helm;
mod nodes;
mod objects;
mod pod_files;
mod search;

pub use actions::{cronjob_action, evict_pod, job_action, restart, scale};
pub use contexts::{contexts, delete_app_context, discovery, import_kubeconfig, ping};
pub use events::{events_for, metrics};
pub use helm::{helm_cli, helm_release_detail, helm_release_history, helm_releases, helm_rollback, helm_uninstall};
pub use nodes::node_action;
pub use objects::{apply, delete_obj, edit, get_obj, list};
pub use pod_files::{pod_file_download, pod_file_read, pod_files};
pub use search::search_index;

pub(super) use actions::evict_with_uid;
pub(super) use nodes::{plan_pod, pods_on_node, PodPlan};

type R<T> = Result<Json<T>, ApiError>;

fn gvp(group: &str, version: &str, plural: &str, kind: &str, namespaced: bool, ns: &Option<String>) -> Gvp {
    Gvp {
        group: group.to_owned(),
        version: version.to_owned(),
        plural: plural.to_owned(),
        kind: kind.to_owned(),
        namespaced,
        ns: ns.clone(),
    }
}

#[derive(Deserialize)]
pub struct ObjQuery {
    #[serde(default)]
    group: String,
    version: String,
    plural: String,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    namespaced: bool,
    ns: Option<String>,
    name: String,
    #[serde(default)]
    force: bool,
    uid: Option<String>,
    #[serde(default)]
    full: bool,
    #[serde(default)]
    metadata_only: bool,
}

impl ObjQuery {
    fn gvp(&self) -> Gvp {
        gvp(&self.group, &self.version, &self.plural, &self.kind, self.namespaced, &self.ns)
    }
}

pub(in crate::server) fn uid_precondition(uid: Option<&str>) -> Result<Preconditions, ApiError> {
    let uid = uid.filter(|value| !value.trim().is_empty()).ok_or_else(|| ApiError::bad("Нужен UID ресурса; обновите ресурс перед Delete"))?;
    Ok(Preconditions { uid: Some(uid.to_owned()), ..Default::default() })
}
