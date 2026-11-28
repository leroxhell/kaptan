use axum::extract::{Path, State};
use axum::Json;
use k8s_openapi::api::core::v1::Pod;
use kube::api::{ListParams, Patch, PatchParams};
use kube::Api;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{uid_precondition, R};
use crate::error::ApiError;
use crate::kx::Gvp;
use crate::server::{drain, drain_preview};
use crate::state::SharedState;

#[derive(Deserialize)]
pub struct NodeBody {
    name: String,
    id: Option<String>,
    #[serde(rename = "nodeUid")]
    node_uid: Option<String>,
    #[serde(rename = "approvedUids")]
    approved_uids: Option<Vec<String>>,
}

pub(in crate::server) enum PodPlan {
    Skip(&'static str),
    Evict {
        unmanaged: bool,
        empty_dirs: Vec<String>,
    },
}

pub(in crate::server) fn plan_pod(pod: &Pod) -> PodPlan {
    let meta = &pod.metadata;
    let owners = meta.owner_references.as_deref().unwrap_or_default();
    if owners.iter().any(|r| r.kind == "DaemonSet" && r.controller == Some(true)) {
        return PodPlan::Skip("DaemonSet");
    }
    if meta
        .annotations
        .as_ref()
        .map(|a| a.contains_key("kubernetes.io/config.mirror"))
        .unwrap_or(false)
    {
        return PodPlan::Skip("mirror Pod");
    }
    let phase = pod.status.as_ref().and_then(|s| s.phase.as_deref()).unwrap_or("");
    if phase == "Succeeded" || phase == "Failed" {
        return PodPlan::Skip("уже завершён");
    }

    let unmanaged = !owners.iter().any(|r| r.controller.unwrap_or(false));
    let empty_dirs = pod
        .spec
        .as_ref()
        .and_then(|s| s.volumes.as_ref())
        .map(|vs| {
            vs.iter()
                .filter(|v| v.empty_dir.is_some())
                .map(|v| v.name.clone())
                .collect()
        })
        .unwrap_or_default();

    PodPlan::Evict { unmanaged, empty_dirs }
}

pub(in crate::server) async fn pods_on_node(
    state: &SharedState,
    ctx: &str,
    node: &str,
) -> Result<Vec<Pod>, ApiError> {
    let pods: Api<Pod> = Api::all(state.client(ctx).await?);
    let lp = ListParams::default().fields(&format!("spec.nodeName={}", node));
    Ok(pods.list(&lp).await?.items)
}

fn pod_id(pod: &Pod) -> (String, String) {
    (
        pod.metadata.namespace.clone().unwrap_or_default(),
        pod.metadata.name.clone().unwrap_or_default(),
    )
}

pub async fn node_action(
    State(state): State<SharedState>,
    Path((ctx, action)): Path<(String, String)>,
    Json(body): Json<NodeBody>,
) -> R<Value> {
    let client = state.client(&ctx).await?;
    let node_gvp = Gvp {
        group: "".into(),
        version: "v1".into(),
        plural: "nodes".into(),
        kind: "Node".into(),
        namespaced: false,
        ns: None,
    };
    let node_api = node_gvp.api(client.clone());
    match action.as_str() {
        "cordon" | "uncordon" => {
            let uid = uid_precondition(body.node_uid.as_deref())?.uid;
            let patch = json!({ "metadata": { "uid": uid }, "spec": { "unschedulable": action == "cordon" } });
            node_api
                .patch(&body.name, &PatchParams::default(), &Patch::Merge(&patch))
                .await?;
            Ok(Json(json!({ "ok": true })))
        }
        "drain" => {
            let request = drain::DrainRequest {
                id: body.id.ok_or_else(|| ApiError::bad("Нужен ID операции Drain"))?,
                name: body.name,
                node_uid: body.node_uid.ok_or_else(|| ApiError::bad("Нужен UID ноды из предпросмотра"))?,
                approved_uids: body.approved_uids.ok_or_else(|| ApiError::bad("Нужны UID одобренных Pod"))?,
            };
            let result = drain::start(state, ctx, request).await?;
            Ok(Json(serde_json::to_value(result.0)?))
        }
        "drain-preview" => {
            let mut evictable = 0;
            let mut skipped: Vec<Value> = Vec::new();
            let mut unmanaged: Vec<Value> = Vec::new();
            let mut empty_dir: Vec<Value> = Vec::new();
            let pods = pods_on_node(&state, &ctx, &body.name).await?;
            let total = pods.len();
            let node = node_api.get(&body.name).await?;
            if body.node_uid.as_ref().is_some_and(|uid| node.metadata.uid.as_ref() != Some(uid)) { return Err(ApiError::conflict("Идентичность ноды изменилась; откройте ноду заново")); }
            let inspection = drain_preview::inspect(client, &pods).await;
            let approved_uids: Vec<_> = pods.iter().filter(|pod| matches!(plan_pod(pod), PodPlan::Evict { .. })).filter_map(|pod| pod.metadata.uid.clone()).collect();
            for pod in &pods {
                let (ns, name) = pod_id(pod);
                match plan_pod(pod) {
                    PodPlan::Skip(reason) => skipped.push(json!({ "ns": ns, "name": name, "reason": reason })),
                    PodPlan::Evict { unmanaged: um, empty_dirs } => {
                        evictable += 1;
                        if um {
                            unmanaged.push(json!({ "ns": ns, "name": name }));
                        }
                        if !empty_dirs.is_empty() {
                            empty_dir.push(json!({ "ns": ns, "name": name, "volumes": empty_dirs }));
                        }
                    }
                }
            }
            Ok(Json(json!({
                "ok": true,
                "total": total,
                "evictable": evictable,
                "nodeUid": node.metadata.uid,
                "approvedUids": approved_uids,
                "skipped": skipped,
                "unmanaged": unmanaged,
                "emptyDir": empty_dir,
                "inspection": inspection
            })))
        }
        other => Err(ApiError::bad(format!("Неизвестное действие для Node: {}", other))),
    }
}

#[cfg(test)]
mod tests {
    use super::{plan_pod, PodPlan};
    use k8s_openapi::api::core::v1::Pod;
    use serde_json::json;

    fn pod(v: serde_json::Value) -> Pod {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn daemonset_mirror_and_finished_pods_are_left_alone() {
        let ds = pod(json!({
            "metadata": {"name": "node-exporter", "namespace": "mon",
                "ownerReferences": [{"apiVersion": "apps/v1", "kind": "DaemonSet", "name": "ne", "uid": "1", "controller": true}]},
            "status": {"phase": "Running"}
        }));
        let mirror = pod(json!({
            "metadata": {"name": "kube-apiserver-n1", "namespace": "kube-system",
                "annotations": {"kubernetes.io/config.mirror": "abc"}},
            "status": {"phase": "Running"}
        }));
        let done = pod(json!({
            "metadata": {"name": "backup-xyz", "namespace": "ops"},
            "status": {"phase": "Succeeded"}
        }));
        assert!(matches!(plan_pod(&ds), PodPlan::Skip("DaemonSet")));
        assert!(matches!(plan_pod(&mirror), PodPlan::Skip("mirror Pod")));
        assert!(matches!(plan_pod(&done), PodPlan::Skip("уже завершён")));
    }

    #[test]
    fn a_pod_is_unmanaged_unless_a_controller_owns_it() {
        let managed = pod(json!({
            "metadata": {"name": "web-1", "namespace": "prod",
                "ownerReferences": [{"apiVersion": "apps/v1", "kind": "ReplicaSet", "name": "web", "uid": "1", "controller": true}]},
            "status": {"phase": "Running"}
        }));
        let bare = pod(json!({
            "metadata": {"name": "debug", "namespace": "prod"},
            "status": {"phase": "Running"}
        }));
        let owned_not_controlled = pod(json!({
            "metadata": {"name": "adopted", "namespace": "prod",
                "ownerReferences": [{"apiVersion": "v1", "kind": "Pod", "name": "other", "uid": "2", "controller": false}]},
            "status": {"phase": "Running"}
        }));
        assert!(matches!(plan_pod(&managed), PodPlan::Evict { unmanaged: false, .. }));
        assert!(matches!(plan_pod(&bare), PodPlan::Evict { unmanaged: true, .. }));
        assert!(matches!(plan_pod(&owned_not_controlled), PodPlan::Evict { unmanaged: true, .. }));
    }

    #[test]
    fn only_emptydir_volumes_are_reported_as_data_loss() {
        let p = pod(json!({
            "metadata": {"name": "app", "namespace": "prod"},
            "spec": {"containers": [{"name": "app"}], "volumes": [
                {"name": "scratch", "emptyDir": {}},
                {"name": "ram-disk", "emptyDir": {"medium": "Memory"}},
                {"name": "data", "persistentVolumeClaim": {"claimName": "pvc-1"}},
                {"name": "cfg", "configMap": {"name": "app-cfg"}}
            ]},
            "status": {"phase": "Running"}
        }));
        match plan_pod(&p) {
            PodPlan::Evict { empty_dirs, .. } => assert_eq!(empty_dirs, vec!["scratch", "ram-disk"]),
            _ => panic!("should be evictable"),
        }
        let pvc_only = pod(json!({
            "metadata": {"name": "db", "namespace": "prod"},
            "spec": {"containers": [{"name": "db"}], "volumes": [{"name": "data", "persistentVolumeClaim": {"claimName": "pvc-1"}}]},
            "status": {"phase": "Running"}
        }));
        match plan_pod(&pvc_only) {
            PodPlan::Evict { empty_dirs, .. } => assert!(empty_dirs.is_empty()),
            _ => panic!("should be evictable"),
        }
    }

    #[test]
    fn a_skipped_pod_is_never_warned_about() {
        let ds = pod(json!({
            "metadata": {"name": "fluentd", "namespace": "logging",
                "ownerReferences": [{"apiVersion": "apps/v1", "kind": "DaemonSet", "name": "fd", "uid": "1", "controller": true}]},
            "spec": {"containers": [{"name": "fd"}], "volumes": [{"name": "buffer", "emptyDir": {}}]},
            "status": {"phase": "Running"}
        }));
        assert!(matches!(plan_pod(&ds), PodPlan::Skip(_)));
    }
}
