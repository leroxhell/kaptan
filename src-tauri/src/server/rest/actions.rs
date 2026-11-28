use axum::extract::{Path, Query, State};
use axum::Json;
use k8s_openapi::api::core::v1::Pod;
use kube::api::{Patch, PatchParams, PostParams};
use kube::Api;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{uid_precondition, ObjQuery, R};
use crate::error::ApiError;
use crate::kx::Gvp;
use crate::state::SharedState;

#[derive(Deserialize)]
pub struct ScaleBody {
    replicas: i64,
}

pub async fn scale(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<ObjQuery>,
    Json(body): Json<ScaleBody>,
) -> R<Value> {
    let client = state.client(&ctx).await?;
    let api = q.gvp().api(client);
    let uid = uid_precondition(q.uid.as_deref())?.uid;
    if !(0..=i32::MAX as i64).contains(&body.replicas) { return Err(ApiError::bad("Число replica должно быть неотрицательным 32-битным целым")); }
    let patch = json!({ "metadata": { "uid": uid }, "spec": { "replicas": body.replicas } });
    api.patch_scale(&q.name, &PatchParams::default(), &Patch::Merge(&patch))
        .await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct RestartBody {
    at: String,
}

pub async fn restart(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<ObjQuery>,
    Json(body): Json<RestartBody>,
) -> R<Value> {
    let client = state.client(&ctx).await?;
    let api = q.gvp().api(client);
    let uid = uid_precondition(q.uid.as_deref())?.uid;
    let patch = json!({
        "metadata": { "uid": uid },
        "spec": { "template": { "metadata": { "annotations": {
            "kubectl.kubernetes.io/restartedAt": body.at
        } } } }
    });
    api.patch(&q.name, &PatchParams::default(), &Patch::Merge(&patch))
        .await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct CronBody {
    name: String,
    uid: String,
    ns: String,
    suspend: Option<bool>,
    suffix: Option<String>,
}

pub async fn cronjob_action(
    State(state): State<SharedState>,
    Path((ctx, action)): Path<(String, String)>,
    Json(body): Json<CronBody>,
) -> R<Value> {
    let client = state.client(&ctx).await?;
    let cron_gvp = Gvp {
        group: "batch".into(),
        version: "v1".into(),
        plural: "cronjobs".into(),
        kind: "CronJob".into(),
        namespaced: true,
        ns: Some(body.ns.clone()),
    };
    uid_precondition(Some(&body.uid))?;
    let cron_api = cron_gvp.api(client.clone());
    match action.as_str() {
        "trigger" => {
            let cron = cron_api.get(&body.name).await?;
            if cron.metadata.uid.as_ref() != Some(&body.uid) { return Err(ApiError::conflict("CronJob был пересоздан; обновите его перед Trigger")); }
            let cron_v = serde_json::to_value(&cron)?;
            let suffix = body.suffix.clone().unwrap_or_else(|| "manual".into());
            let job_name = format!("{}-{}", body.name, suffix);
            let job = json!({
                "apiVersion": "batch/v1",
                "kind": "Job",
                "metadata": {
                    "name": job_name,
                    "namespace": body.ns,
                    "annotations": { "cronjob.kubernetes.io/instantiate": "manual" },
                    "ownerReferences": [{
                        "apiVersion": "batch/v1",
                        "kind": "CronJob",
                        "name": body.name,
                        "uid": cron_v["metadata"]["uid"],
                        "controller": false,
                        "blockOwnerDeletion": false
                    }]
                },
                "spec": cron_v["spec"]["jobTemplate"]["spec"]
            });
            let job_gvp = Gvp {
                group: "batch".into(),
                version: "v1".into(),
                plural: "jobs".into(),
                kind: "Job".into(),
                namespaced: true,
                ns: Some(body.ns.clone()),
            };
            let job_api = job_gvp.api(client);
            let dyn_obj: kube::api::DynamicObject = serde_json::from_value(job)?;
            job_api.create(&PostParams::default(), &dyn_obj).await?;
            Ok(Json(json!({ "ok": true, "job": job_name })))
        }
        "suspend" => {
            let patch = json!({ "metadata": { "uid": body.uid }, "spec": { "suspend": body.suspend.unwrap_or(true) } });
            cron_api
                .patch(&body.name, &PatchParams::default(), &Patch::Merge(&patch))
                .await?;
            Ok(Json(json!({ "ok": true })))
        }
        other => Err(ApiError::bad(format!("Неизвестное действие для CronJob: {}", other))),
    }
}

const JOB_CONTROLLER_LABELS: &[&str] = &[
    "controller-uid",
    "batch.kubernetes.io/controller-uid",
    "job-name",
    "batch.kubernetes.io/job-name",
];

const JOB_NAME_MAX: usize = 63;

fn strip_job_labels(labels: Option<&mut Value>) {
    if let Some(map) = labels.and_then(Value::as_object_mut) {
        for key in JOB_CONTROLLER_LABELS {
            map.remove(*key);
        }
    }
}

fn rerun_job_manifest(original: &Value, suffix: &str) -> Result<(String, Value), ApiError> {
    if suffix.is_empty() || suffix.len() > 20 || !suffix.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') {
        return Err(ApiError::bad("Некорректный суффикс имени Job"));
    }
    let name = original["metadata"]["name"].as_str().unwrap_or_default();
    let ns = original["metadata"]["namespace"].clone();
    let keep = JOB_NAME_MAX - suffix.len() - 1;
    let base: String = name.chars().take(keep).collect();
    let job_name = format!("{}-{}", base.trim_end_matches('-'), suffix);

    let mut spec = original["spec"].clone();
    if let Some(map) = spec.as_object_mut() {
        map.remove("selector");
        map.remove("manualSelector");
    }
    strip_job_labels(spec.pointer_mut("/template/metadata/labels"));

    let mut labels = original["metadata"]["labels"].clone();
    strip_job_labels(Some(&mut labels));
    let owners: Vec<Value> = original["metadata"]["ownerReferences"]
        .as_array()
        .map(|refs| {
            refs.iter()
                .filter(|r| r["kind"] == "CronJob")
                .map(|r| json!({
                    "apiVersion": r["apiVersion"], "kind": "CronJob", "name": r["name"], "uid": r["uid"],
                    "controller": false, "blockOwnerDeletion": false
                }))
                .collect()
        })
        .unwrap_or_default();
    let mut metadata = json!({
        "name": job_name,
        "namespace": ns,
        "annotations": { "kaptan.dev/rerun-of": name },
    });
    if labels.as_object().is_some_and(|m| !m.is_empty()) {
        metadata["labels"] = labels;
    }
    if !owners.is_empty() {
        metadata["ownerReferences"] = Value::Array(owners);
    }
    Ok((job_name.clone(), json!({ "apiVersion": "batch/v1", "kind": "Job", "metadata": metadata, "spec": spec })))
}

#[derive(Deserialize)]
pub struct JobBody {
    name: String,
    uid: String,
    ns: String,
    suffix: String,
}

pub async fn job_action(
    State(state): State<SharedState>,
    Path((ctx, action)): Path<(String, String)>,
    Json(body): Json<JobBody>,
) -> R<Value> {
    if action != "rerun" {
        return Err(ApiError::bad(format!("Неизвестное действие для Job: {}", action)));
    }
    uid_precondition(Some(&body.uid))?;
    let client = state.client(&ctx).await?;
    let api = Gvp {
        group: "batch".into(),
        version: "v1".into(),
        plural: "jobs".into(),
        kind: "Job".into(),
        namespaced: true,
        ns: Some(body.ns.clone()),
    }
    .api(client);
    let job = api.get(&body.name).await?;
    if job.metadata.uid.as_ref() != Some(&body.uid) {
        return Err(ApiError::conflict("Job был пересоздан; обновите его перед повторным запуском"));
    }
    let (job_name, manifest) = rerun_job_manifest(&serde_json::to_value(&job)?, &body.suffix)?;
    let dyn_obj: kube::api::DynamicObject = serde_json::from_value(manifest)?;
    api.create(&PostParams::default(), &dyn_obj).await?;
    Ok(Json(json!({ "ok": true, "job": job_name })))
}

#[derive(Deserialize)]
pub struct PodActionBody {
    name: String,
    ns: String,
    uid: String,
}

pub(in crate::server) async fn evict_with_uid(pods: &Api<Pod>, name: &str, uid: &str) -> Result<(), kube::Error> {
    let eviction = json!({ "apiVersion": "policy/v1", "kind": "Eviction", "metadata": { "name": name },
        "deleteOptions": { "preconditions": { "uid": uid } } });
    let _: Value = pods.create_subresource("eviction", name, &PostParams::default(), &eviction).await?;
    Ok(())
}

pub async fn evict_pod(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Json(body): Json<PodActionBody>,
) -> R<Value> {
    if body.name.trim().is_empty() || body.ns.trim().is_empty() {
        return Err(ApiError::bad("Нужны имя Pod и namespace"));
    }

    let pods: Api<Pod> = Api::namespaced(state.client(&ctx).await?, &body.ns);
    uid_precondition(Some(&body.uid))?;
    evict_with_uid(&pods, &body.name, &body.uid).await?;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod rerun_tests {
    use super::*;

    fn job() -> Value {
        json!({
            "apiVersion": "batch/v1", "kind": "Job",
            "metadata": {
                "name": "backup-29384756", "namespace": "ops", "uid": "u1", "resourceVersion": "9",
                "labels": { "app": "backup", "controller-uid": "u1", "batch.kubernetes.io/job-name": "backup-29384756" },
                "ownerReferences": [{ "apiVersion": "batch/v1", "kind": "CronJob", "name": "backup", "uid": "c1", "controller": true }]
            },
            "spec": {
                "backoffLimit": 2,
                "selector": { "matchLabels": { "batch.kubernetes.io/controller-uid": "u1" } },
                "template": { "metadata": { "labels": { "app": "backup", "controller-uid": "u1", "job-name": "backup-29384756", "batch.kubernetes.io/controller-uid": "u1" } },
                              "spec": { "restartPolicy": "Never", "containers": [{ "name": "b", "image": "busybox" }] } }
            },
            "status": { "succeeded": 1 }
        })
    }

    #[test]
    fn rerun_drops_controller_selector_and_labels() {
        let (name, m) = rerun_job_manifest(&job(), "rerun-ab12c").unwrap();
        assert_eq!(name, "backup-29384756-rerun-ab12c");
        assert!(m["spec"].get("selector").is_none());
        assert_eq!(m["spec"]["backoffLimit"], 2);
        assert_eq!(m["spec"]["template"]["metadata"]["labels"], json!({ "app": "backup" }));
        assert_eq!(m["metadata"]["labels"], json!({ "app": "backup" }));
        assert!(m.get("status").is_none());
        assert!(m["metadata"].get("uid").is_none() && m["metadata"].get("resourceVersion").is_none());
        assert_eq!(m["metadata"]["ownerReferences"][0]["controller"], false);
        assert_eq!(m["metadata"]["annotations"]["kaptan.dev/rerun-of"], "backup-29384756");
    }

    #[test]
    fn rerun_name_fits_label_limit_and_rejects_unsafe_suffix() {
        let mut long = job();
        long["metadata"]["name"] = json!("a".repeat(63));
        let (name, _) = rerun_job_manifest(&long, "rerun-ab12c").unwrap();
        assert!(name.len() <= 63);
        assert!(rerun_job_manifest(&job(), "Bad Suffix").is_err());
        assert!(rerun_job_manifest(&job(), "").is_err());
    }
}
