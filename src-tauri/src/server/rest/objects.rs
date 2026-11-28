use axum::extract::{Path, Query, State};
use axum::Json;
use kube::api::{DeleteParams, ListParams, Patch, PatchParams, PostParams};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{uid_precondition, ObjQuery, R};
use crate::error::ApiError;
use crate::kx::{self, Gvp};
use crate::state::SharedState;

#[derive(Deserialize)]
pub struct ListQuery {
    #[serde(default)]
    group: String,
    version: String,
    plural: String,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    namespaced: bool,
    ns: Option<String>,
    labels: Option<String>,
    fields: Option<String>,
    limit: Option<u32>,
    #[serde(rename = "continue")]
    continue_token: Option<String>,
    view: Option<String>,
}

impl ListQuery {
    fn gvp(&self) -> Gvp {
        super::gvp(&self.group, &self.version, &self.plural, &self.kind, self.namespaced, &self.ns)
    }
}

pub async fn list(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<ListQuery>,
) -> R<Value> {
    let mut lp = ListParams::default();
    let gvp = q.gvp();
    let kind = gvp.trusted_kind();
    match q.view.as_deref() {
        None => {},
        Some("metadata") => return list_names(state, ctx, q).await,
        Some("references") if matches!(kind, "Pod" | "Deployment" | "StatefulSet" | "DaemonSet" | "ReplicaSet" | "ReplicationController" | "Job" | "CronJob" | "ServiceAccount" | "Ingress") => {},
        Some("scheduling") if kind == "Pod" => {},
        Some("mounts") if kind == "Pod" => {},
        _ => return Err(ApiError::bad("Неподдерживаемое представление списка")),
    }
    if let Some(l) = &q.labels {
        lp = lp.labels(l);
    }
    if let Some(f) = &q.fields {
        lp = lp.fields(f);
    }
    lp = lp.limit(q.limit.unwrap_or(500).clamp(1, 1000));
    if let Some(token) = &q.continue_token { lp = lp.continue_token(token); }

    let (client, generation) = state.client_with_gen(&ctx).await?;
    let list = match q.gvp().api(client).list(&lp).await {
        Ok(l) => l,
        Err(e) if crate::state::is_auth_error(&e.to_string()) => {
            tracing::warn!("list auth failure on '{}', retrying with fresh client", ctx);
            state.drop_client(&ctx, generation).await;
            let fresh = state.client(&ctx).await?;
            q.gvp().api(fresh).list(&lp).await?
        }
        Err(e) => return Err(e.into()),
    };
    let continuation = list.metadata.continue_.clone();
    let items: Vec<Value> = list
        .items
        .into_iter()
        .filter_map(|o| serde_json::to_value(o).ok())
        .map(|v| match q.view.as_deref() {
            Some("references") => crate::projections::references(kind, v),
            Some("scheduling") => crate::projections::scheduling(v),
            Some("mounts") => crate::projections::mounts(v),
            _ => crate::trim::trim_for_table(kind, v),
        })
        .collect();
    Ok(Json(json!({ "items": items, "continue": continuation, "view": q.view })))
}

async fn list_names(state: SharedState, ctx: String, q: ListQuery) -> R<Value> {
    let gvp = q.gvp();
    let kind = gvp.trusted_kind().to_owned();
    let mut lp = ListParams::default();
    if let Some(f) = &q.fields { lp = lp.fields(f); }
    if let Some(l) = &q.labels { lp = lp.labels(l); }
    lp = lp.limit(q.limit.unwrap_or(1000).clamp(1, 1000));
    if let Some(token) = &q.continue_token { lp = lp.continue_token(token); }
    let (client, generation) = state.client_with_gen(&ctx).await?;
    let listed = q.gvp().api(client).list_metadata(&lp).await;
    let list = match listed {
        Ok(list) => list,
        Err(e) if crate::state::is_auth_error(&e.to_string()) => {
            tracing::warn!("metadata list auth failure on '{}', retrying with fresh client", ctx);
            state.drop_client(&ctx, generation).await;
            let fresh = state.client(&ctx).await?;
            q.gvp().api(fresh).list_metadata(&lp).await?
        }
        Err(e) => return Err(e.into()),
    };
    let api_version = if q.group.is_empty() { q.version.clone() } else { format!("{}/{}", q.group, q.version) };
    let items: Vec<Value> = list
        .items
        .into_iter()
        .map(|object| json!({ "apiVersion": api_version, "kind": kind, "metadata": crate::trim::metadata_only(object.metadata) }))
        .collect();
    Ok(Json(json!({ "items": items, "continue": list.metadata.continue_, "view": "metadata" })))
}

pub async fn get_obj(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<ObjQuery>,
) -> R<Value> {
    let client = state.client(&ctx).await?;
    let api = q.gvp().api(client);
    if q.metadata_only {
        let mut meta = api.get_metadata(&q.name).await?.metadata;
        meta.managed_fields = None;
        return Ok(Json(json!({"apiVersion": if q.group.is_empty() { q.version.clone() } else { format!("{}/{}", q.group, q.version) }, "kind": q.kind, "metadata": meta})));
    }
    let mut obj = api.get(&q.name).await?;
    if !q.full {
        kx::strip_managed_fields(&mut obj);
    }
    Ok(Json(serde_json::to_value(obj)?))
}

pub async fn delete_obj(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<ObjQuery>,
) -> R<Value> {
    let client = state.client(&ctx).await?;
    let api = q.gvp().api(client);
    let mut dp = if q.force {
        DeleteParams {
            grace_period_seconds: Some(0),
            ..Default::default()
        }
    } else {
        DeleteParams::default()
    };
    dp.preconditions = Some(uid_precondition(q.uid.as_deref())?);
    api.delete(&q.name, &dp).await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct ApplyBody {
    objects: Vec<Value>,
    ns: Option<String>,
    #[serde(default)]
    dry_run: bool,
}

#[derive(Deserialize)]
pub struct EditBody {
    original: Value,
    object: Value,
    #[serde(default)]
    dry_run: bool,
}

#[derive(Debug, PartialEq)]
struct EditIdentity {
    api_version: String,
    kind: String,
    name: String,
    namespace: Option<String>,
    uid: Option<String>,
    resource_version: String,
}

fn split_api_version(api_version: &str) -> (String, String) {
    match api_version.split_once('/') {
        Some((g, v)) => (g.to_string(), v.to_string()),
        None => (String::new(), api_version.to_string()),
    }
}

fn object_string(obj: &Value, pointer: &str, label: &str) -> Result<String, ApiError> {
    obj.pointer(pointer)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| ApiError::bad(format!("В объекте отсутствует {label}")))
}

fn edit_identity(obj: &Value) -> Result<EditIdentity, ApiError> {
    Ok(EditIdentity {
        api_version: object_string(obj, "/apiVersion", "apiVersion")?,
        kind: object_string(obj, "/kind", "kind")?,
        name: object_string(obj, "/metadata/name", "metadata.name")?,
        namespace: obj
            .pointer("/metadata/namespace")
            .and_then(Value::as_str)
            .map(str::to_owned),
        uid: obj
            .pointer("/metadata/uid")
            .and_then(Value::as_str)
            .map(str::to_owned),
        resource_version: object_string(
            obj,
            "/metadata/resourceVersion",
            "metadata.resourceVersion",
        )?,
    })
}

fn validate_edit(original: &Value, object: &Value) -> Result<EditIdentity, ApiError> {
    let before = edit_identity(original)?;
    let after = edit_identity(object)?;
    uid_precondition(before.uid.as_deref())?;

    if before.api_version != after.api_version {
        return Err(ApiError::bad(
            "apiVersion нельзя изменить в редакторе YAML",
        ));
    }
    if before.kind != after.kind {
        return Err(ApiError::bad("kind нельзя изменить в редакторе YAML"));
    }
    if before.name != after.name {
        return Err(ApiError::bad("metadata.name нельзя изменить в редакторе YAML"));
    }
    if before.namespace != after.namespace {
        return Err(ApiError::bad(
            "metadata.namespace нельзя изменить в редакторе YAML",
        ));
    }
    if before.uid != after.uid {
        return Err(ApiError::bad(
            "metadata.uid управляется Kubernetes и не может быть изменён",
        ));
    }
    if before.resource_version != after.resource_version {
        return Err(ApiError::bad(
            "metadata.resourceVersion защищает от перезаписи более новых изменений и не может быть изменён",
        ));
    }
    if original.get("status") != object.get("status") {
        return Err(ApiError::bad(
            "status управляется controller Kubernetes и не может быть изменён в этом редакторе",
        ));
    }

    Ok(before)
}

fn edit_target(object: &Value) -> String {
    let field = |pointer: &str| object.pointer(pointer).and_then(Value::as_str).unwrap_or("?");
    match object.pointer("/metadata/namespace").and_then(Value::as_str) {
        Some(ns) => format!("{} {}/{}", field("/kind"), ns, field("/metadata/name")),
        None => format!("{} {}", field("/kind"), field("/metadata/name")),
    }
}

pub async fn edit(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Json(body): Json<EditBody>,
) -> R<Value> {
    let target = edit_target(&body.object);
    let dry_run = body.dry_run;
    let result = edit_object(state, &ctx, body).await;
    if let Err(e) = &result {
        tracing::warn!("yaml edit refused on '{}' ({}{}): {}", ctx, target, if dry_run { ", dry run" } else { "" }, e.message.chars().take(400).collect::<String>());
    }
    result
}

async fn edit_object(state: SharedState, ctx: &str, body: EditBody) -> R<Value> {
    let identity = validate_edit(&body.original, &body.object)?;
    let (group, version) = split_api_version(&identity.api_version);
    let info = state
        .find_by_gvk(ctx, &group, &version, &identity.kind)
        .await?;
    if info.namespaced && identity.namespace.is_none() {
        return Err(ApiError::bad("Для этого ресурса нужен metadata.namespace"));
    }

    let client = state.client(ctx).await?;
    let gvp = Gvp {
        group,
        version,
        plural: info.plural,
        kind: identity.kind.clone(),
        namespaced: info.namespaced,
        ns: identity.namespace.clone(),
    };
    let api = gvp.api(client);

    let current = api.get(&identity.name).await?;
    let current_value = serde_json::to_value(current)?;
    let current_rv = current_value
        .pointer("/metadata/resourceVersion")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if current_rv != identity.resource_version || current_value.pointer("/metadata/uid").and_then(Value::as_str) != identity.uid.as_deref() {
        return Err(ApiError::conflict(
            "Ресурс изменился в кластере после открытия. Загрузите его заново, проверьте новую версию и повторите правку.",
        ));
    }

    let mut patch = json_patch::diff(&body.original, &body.object);
    let changed = patch.0.len();
    if changed == 0 {
        return Ok(Json(json!({ "ok": true, "changed": 0 })));
    }
    let rv_test: json_patch::PatchOperation = serde_json::from_value(json!({
        "op": "test",
        "path": "/metadata/resourceVersion",
        "value": identity.resource_version,
    }))?;
    patch.0.insert(0, rv_test);
    patch.0.insert(0, serde_json::from_value(json!({ "op": "test", "path": "/metadata/uid", "value": identity.uid }))?);

    let patch_params = if body.dry_run {
        PatchParams::default().dry_run()
    } else {
        PatchParams::default()
    };
    match api
        .patch(&identity.name, &patch_params, &Patch::Json::<()>(patch))
        .await
    {
        Ok(_) => Ok(Json(json!({ "ok": true, "changed": changed, "dryRun": body.dry_run }))),
        Err(kube::Error::Api(ae))
            if ae.code == 409
                || (ae.code == 422 && ae.message.to_ascii_lowercase().contains("test")) =>
        {
            Err(ApiError::conflict(
                "Ресурс изменился во время редактирования. Загрузите его заново, проверьте новую версию и повторите.",
            ))
        }
        Err(e) => Err(e.into()),
    }
}

pub async fn apply(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Json(body): Json<ApplyBody>,
) -> R<Value> {
    let client = state.client(&ctx).await?;
    let mut results = Vec::new();
    for obj in body.objects {
        let api_version = obj["apiVersion"].as_str().unwrap_or("").to_string();
        let kind = obj["kind"].as_str().unwrap_or("").to_string();
        if api_version.is_empty() || kind.is_empty() {
            results.push(json!({ "ok": false, "error": "В объекте отсутствует apiVersion/kind" }));
            continue;
        }
        let (group, version) = split_api_version(&api_version);
        let info = match state.find_by_gvk(&ctx, &group, &version, &kind).await {
            Ok(i) => i,
            Err(e) => {
                results.push(json!({ "kind": kind, "ok": false, "error": e.message }));
                continue;
            }
        };
        let name = obj["metadata"]["name"].as_str().map(|s| s.to_string());
        let ns = obj["metadata"]["namespace"]
            .as_str()
            .map(|s| s.to_string())
            .or_else(|| body.ns.clone())
            .unwrap_or_else(|| "default".into());
        let gvp = Gvp {
            group: group.clone(),
            version: version.clone(),
            plural: info.plural.clone(),
            kind: kind.clone(),
            namespaced: info.namespaced,
            ns: Some(ns.clone()),
        };
        let api = gvp.api(client.clone());
        let outcome = match &name {
            Some(n) => {
                let mut pp = PatchParams::apply("kaptan").validation_strict();
                if body.dry_run {
                    pp = pp.dry_run();
                }
                api.patch(n, &pp, &Patch::Apply(&obj)).await.map(|_| ())
            }
            None => {
                match serde_json::from_value::<kube::api::DynamicObject>(obj.clone()) {
                    Ok(dyn_obj) => {
                        let pp = PostParams { dry_run: body.dry_run, field_manager: Some("kaptan".into()) };
                        api.create(&pp, &dyn_obj).await.map(|_| ())
                    }
                    Err(e) => Err(kube::Error::SerdeError(e)),
                }
            }
        };
        match outcome {
            Ok(_) => results.push(json!({ "kind": kind, "name": name, "namespace": ns, "ok": true })),
            Err(e) => {
                let msg = match &e {
                    kube::Error::Api(ae) => ae.message.clone(),
                    other => other.to_string(),
                };
                results.push(json!({ "kind": kind, "name": name, "namespace": ns, "ok": false, "error": msg }));
            }
        }
    }
    Ok(Json(json!({ "results": results, "dryRun": body.dry_run })))
}

#[cfg(test)]
mod tests {
    use super::{edit_target, validate_edit};
    use serde_json::json;

    fn editable_deployment() -> serde_json::Value {
        json!({
            "apiVersion": "apps/v1",
            "kind": "Deployment",
            "metadata": {
                "name": "web",
                "namespace": "prod",
                "uid": "uid-1",
                "resourceVersion": "42"
            },
            "spec": {"replicas": 2},
            "status": {"readyReplicas": 2}
        })
    }

    #[test]
    fn yaml_edit_accepts_an_ordinary_spec_change() {
        let original = editable_deployment();
        let mut edited = original.clone();
        edited["spec"]["replicas"] = json!(3);

        let identity = validate_edit(&original, &edited).unwrap();
        assert_eq!(identity.name, "web");
        assert_eq!(identity.resource_version, "42");

        let patch = json_patch::diff(&original, &edited);
        assert_eq!(patch.0.len(), 1);
        assert_eq!(patch.0[0].path().as_str(), "/spec/replicas");
    }

    #[test]
    fn yaml_edit_rejects_identity_concurrency_and_status_changes() {
        let original = editable_deployment();

        let mut renamed = original.clone();
        renamed["metadata"]["name"] = json!("other");
        assert!(validate_edit(&original, &renamed).is_err());

        let mut stale = original.clone();
        stale["metadata"]["resourceVersion"] = json!("43");
        assert!(validate_edit(&original, &stale).is_err());

        let mut status = original.clone();
        status["status"]["readyReplicas"] = json!(1);
        assert!(validate_edit(&original, &status).is_err());
    }

    #[test]
    fn a_refused_edit_names_its_object_for_the_journal() {
        assert_eq!(edit_target(&editable_deployment()), "Deployment prod/web");

        let mut cluster_scoped = editable_deployment();
        cluster_scoped["metadata"].as_object_mut().unwrap().remove("namespace");
        assert_eq!(edit_target(&cluster_scoped), "Deployment web");

        assert_eq!(edit_target(&json!({})), "? ?");
    }
}
