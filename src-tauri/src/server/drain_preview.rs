use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;
use futures::{stream, StreamExt};
use k8s_openapi::api::core::v1::Pod;
use kube::{api::ListParams, Client};
use serde_json::{json, Value};
use tokio::time::{timeout_at, Instant};
use crate::kx::Gvp;
use super::rest::{plan_pod, PodPlan};

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Read { kind: String, ns: String, name: String }
impl Read {
    fn new(kind: &str, ns: &str, name: &str) -> Self { Self { kind: kind.into(), ns: ns.into(), name: name.into() } }
    fn gvp(&self) -> Option<Gvp> {
        let (group, plural) = match self.kind.as_str() {
            "PodDisruptionBudget" => ("policy", "poddisruptionbudgets"),
            "Deployment" => ("apps", "deployments"), "ReplicaSet" => ("apps", "replicasets"),
            "StatefulSet" => ("apps", "statefulsets"), "DaemonSet" => ("apps", "daemonsets"),
            "ReplicationController" => ("", "replicationcontrollers"), "Job" => ("batch", "jobs"),
            "PersistentVolumeClaim" => ("", "persistentvolumeclaims"), "PersistentVolume" => ("", "persistentvolumes"),
            _ => return None,
        };
        Some(Gvp { group: group.into(), version: "v1".into(), plural: plural.into(), kind: self.kind.clone(), namespaced: self.kind != "PersistentVolume", ns: Some(self.ns.clone()) })
    }
    fn label(&self) -> String { format!("{} {}/{}", self.kind, self.ns, self.name) }
}
struct Reader { client: Client, deadline: Instant, data: BTreeMap<Read, Result<Value, String>> }
impl Reader {
    async fn fetch(&mut self, reads: BTreeSet<Read>) {
        let needed: Vec<_> = reads.into_iter().filter(|r| !self.data.contains_key(r)).collect();
        let room = 256usize.saturating_sub(self.data.len());
        for read in needed.iter().skip(room) { self.data.insert(read.clone(), Err("Достигнут лимит чтений при проверке".into())); }
        let deadline = self.deadline;
        let responses: Vec<_> = stream::iter(needed.into_iter().take(room)).map(|read| {
            let client = self.client.clone();
            async move {
                let result = timeout_at(deadline.min(Instant::now() + Duration::from_secs(5)), async {
                    let gvp = read.gvp().ok_or_else(|| "Тип controller не проверялся".to_string())?;
                    let api = gvp.api(client);
                    if read.kind == "PodDisruptionBudget" {
                        let mut items = Vec::new(); let mut token = None;
                        for _ in 0..10 {
                            let mut lp = ListParams::default().limit(500); lp.continue_token = token;
                            let list = api.list(&lp).await.map_err(|e| e.to_string())?;
                            items.extend(list.items.into_iter().map(|o| serde_json::to_value(o).unwrap_or(Value::Null)));
                            token = list.metadata.continue_.filter(|t| !t.is_empty());
                            if token.is_none() { return Ok(Value::Array(items)); }
                        }
                        Err("Список PDB неполный (достигнут лимит страниц)".into())
                    } else { api.get(&read.name).await.map(|o| serde_json::to_value(o).unwrap_or(Value::Null)).map_err(|e| e.to_string()) }
                }).await.unwrap_or_else(|_| Err("Проверка не дождалась ответа".into()));
                (read, result)
            }
        }).buffer_unordered(6).collect().await;
        self.data.extend(responses);
    }
    fn get(&self, read: &Read) -> Result<&Value, String> {
        self.data.get(read).ok_or_else(|| "Не проверялось".to_string())?.as_ref().map_err(Clone::clone)
    }
}
fn string<'a>(v: &'a Value, path: &str) -> &'a str { v.pointer(path).and_then(Value::as_str).unwrap_or("") }
fn owner(v: &Value) -> Option<&Value> {
    v.pointer("/metadata/ownerReferences")?.as_array()?.iter().find(|o| o["controller"] == true)
}
fn owner_read(v: &Value, ns: &str) -> Read { Read::new(string(v, "/kind"), ns, string(v, "/name")) }
fn owner_matches(reference: &Value, object: &Value) -> bool {
    !string(reference, "/uid").is_empty() && string(reference, "/uid") == string(object, "/metadata/uid") && string(reference, "/apiVersion") == string(object, "/apiVersion")
}
fn selector_matches(selector: &Value, labels: &Value) -> bool {
    if !selector.is_object() { return false; }
    if let Some(matches) = selector["matchLabels"].as_object() {
        if matches.iter().any(|(key, value)| labels.get(key) != Some(value)) { return false; }
    }
    selector["matchExpressions"].as_array().map(|terms| terms.iter().all(|term| {
        let value = labels.get(string(term, "/key"));
        let has = term["values"].as_array().map(|vs| value.map(|v| vs.contains(v)).unwrap_or(false)).unwrap_or(false);
        match string(term, "/operator") { "In" => has, "NotIn" => !has, "Exists" => value.is_some(), "DoesNotExist" => value.is_none(), _ => false }
    })).unwrap_or(true)
}
fn pdb_summary(pdb: &Value) -> Value {
    let current = pdb.pointer("/metadata/generation").and_then(Value::as_i64).zip(pdb.pointer("/status/observedGeneration").and_then(Value::as_i64)).map(|(generation, observed)| observed >= generation).unwrap_or(false);
    json!({ "name": pdb["metadata"]["name"], "disruptionsAllowed": if current { pdb["status"]["disruptionsAllowed"].clone() } else { Value::Null }, "currentHealthy": pdb["status"]["currentHealthy"], "desiredHealthy": pdb["status"]["desiredHealthy"], "unhealthyPodEvictionPolicy": pdb["spec"]["unhealthyPodEvictionPolicy"], "statusCurrent": current })
}

pub(super) async fn inspect(client: Client, pods: &[Pod]) -> Value {
    let mut reader = Reader { client, deadline: Instant::now() + Duration::from_secs(20), data: BTreeMap::new() };
    let objects: Vec<Value> = pods.iter().map(|p| serde_json::to_value(p).unwrap_or(Value::Null)).collect();
    let mut reads = BTreeSet::new();
    for (pod, value) in pods.iter().zip(&objects) {
        if !matches!(plan_pod(pod), PodPlan::Evict { .. }) { continue; }
        let ns = string(value, "/metadata/namespace");
        reads.insert(Read::new("PodDisruptionBudget", ns, ""));
        if let Some(o) = owner(value) { reads.insert(owner_read(o, ns)); }
        for volume in value.pointer("/spec/volumes").and_then(Value::as_array).into_iter().flatten() {
            let claim = string(volume, "/persistentVolumeClaim/claimName");
            if !claim.is_empty() { reads.insert(Read::new("PersistentVolumeClaim", ns, claim)); }
            if volume.get("ephemeral").is_some() { reads.insert(Read::new("PersistentVolumeClaim", ns, &format!("{}-{}", string(value, "/metadata/name"), string(volume, "/name")))); }
        }
    }
    reader.fetch(reads).await;
    let mut related = BTreeSet::new();
    for (read, result) in &reader.data {
        if let Ok(value) = result {
            if read.kind == "ReplicaSet" {
                if let Some(o) = owner(value) { related.insert(owner_read(o, &read.ns)); }
            }
            if read.kind == "PersistentVolumeClaim" {
                let pv = string(value, "/spec/volumeName");
                if !pv.is_empty() { related.insert(Read::new("PersistentVolume", "", pv)); }
            }
        }
    }
    reader.fetch(related).await;
    let mut rows = Vec::new();
    for (pod, value) in pods.iter().zip(&objects) {
        let ns = string(value, "/metadata/namespace"); let name = string(value, "/metadata/name");
        let mut warnings = Vec::new(); let mut unknown = Vec::new(); let mut controller = Value::Null;
        let skip = match plan_pod(pod) { PodPlan::Skip(reason) => Some(reason), PodPlan::Evict { unmanaged, empty_dirs } => {
            if unmanaged { warnings.push("Нет controller: этот Pod не будет пересоздан автоматически".to_string()); }
            if !empty_dirs.is_empty() { warnings.push(format!("Данные emptyDir будут потеряны: {}", empty_dirs.join(", "))); }
            None
        }};
        if let Some(reference) = owner(value) {
            controller = json!({ "kind": reference["kind"], "name": reference["name"], "replicas": null });
            if skip.is_none() {
                let mut resolved = reader.get(&owner_read(reference, ns));
                if let Ok(object) = resolved {
                    if !owner_matches(reference, object) { resolved = Err("Идентичность controller изменилась".into()); }
                    else if string(object, "/kind") == "ReplicaSet" {
                        if let Some(parent) = owner(object) {
                            resolved = reader.get(&owner_read(parent, ns));
                            if let Ok(parent_object) = resolved {
                                if !owner_matches(parent, parent_object) { resolved = Err("Идентичность родительского controller изменилась".into()); }
                            }
                        }
                    }
                }
                match resolved {
                    Ok(object) => {
                        controller = json!({ "kind": object["kind"], "name": object["metadata"]["name"], "replicas": object["spec"]["replicas"], "readyReplicas": object["status"]["readyReplicas"] });
                        if object.pointer("/spec/replicas").and_then(Value::as_i64) == Some(1) { warnings.push("Одна replica: Evict может прервать работу сервиса".into()); }
                    }
                    Err(e) => unknown.push(format!("Controller: {e}")),
                }
            }
        }
        let mut pdbs = Vec::new(); let mut storage = Vec::new();
        if skip.is_none() {
            match reader.get(&Read::new("PodDisruptionBudget", ns, "")) {
                Ok(list) => for pdb in list.as_array().into_iter().flatten().filter(|p| selector_matches(&p["spec"]["selector"], &value["metadata"]["labels"])) { pdbs.push(pdb_summary(pdb)); },
                Err(e) => unknown.push(format!("PDBs: {e}")),
            }
            if pdbs.len() > 1 { warnings.push("Подходит несколько PDB: Evict может быть отклонён".into()); }
            for volume in value.pointer("/spec/volumes").and_then(Value::as_array).into_iter().flatten() {
                let volume_name = string(volume, "/name");
                if volume.get("hostPath").is_some() { warnings.push(format!("hostPath {volume_name}: данные остаются на этой ноде ({})", string(volume, "/hostPath/path"))); }
                if volume.get("csi").is_some() { unknown.push(format!("Встроенный CSI volume {volume_name}: размещение драйвера и жизненный цикл данных не проверялись")); }
                let ephemeral = volume.get("ephemeral").is_some();
                let claim = if ephemeral { format!("{name}-{volume_name}") } else { string(volume, "/persistentVolumeClaim/claimName").to_string() };
                if claim.is_empty() { continue; }
                if ephemeral { warnings.push(format!("Ephemeral PVC {claim}: жизненный цикл хранилища привязан к этому Pod")); }
                match reader.get(&Read::new("PersistentVolumeClaim", ns, &claim)) {
                    Ok(pvc) => {
                        let pv_name = string(pvc, "/spec/volumeName");
                        if pv_name.is_empty() { unknown.push(format!("PVC {claim}: нет привязанного PV")); continue; }
                        match reader.get(&Read::new("PersistentVolume", "", pv_name)) {
                            Ok(pv) => {
                                let claim_uid = string(pvc, "/metadata/uid");
                                if claim_uid.is_empty() || string(pv, "/spec/claimRef/uid") != claim_uid { unknown.push(format!("PVC {claim}/PV {pv_name}: привязка не подтверждена")); }
                                let local = pv.pointer("/spec/local").is_some() || pv.pointer("/spec/hostPath").is_some();
                                let affinity = pv.pointer("/spec/nodeAffinity/required").is_some();
                                if local { warnings.push(format!("PV {pv_name}: локальное хранилище ноды не переедет вместе с Pod")); }
                                if affinity { warnings.push(format!("PV {pv_name}: node affinity ограничивает, куда можно перенести Pod")); }
                                storage.push(json!({ "claim": claim, "pv": pv_name, "local": local, "nodeAffinity": affinity }));
                            }
                            Err(e) => unknown.push(format!("PV {pv_name}: {e}")),
                        }
                    }
                    Err(e) => unknown.push(format!("PVC {claim}: {e}")),
                }
            }
        }
        rows.push(json!({ "ns": ns, "name": name, "uid": value["metadata"]["uid"], "skip": skip, "terminating": value["metadata"].get("deletionTimestamp").is_some(), "controller": controller, "pdbs": pdbs, "storage": storage, "warnings": warnings, "unknown": unknown }));
    }
    let errors: Vec<_> = reader.data.iter().filter_map(|(read, value)| value.as_ref().err().map(|error| format!("{}: {}", read.label(), error))).collect();
    json!({ "pods": rows, "errors": errors, "collectedAt": k8s_openapi::jiff::Timestamp::now().to_string() })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn policy_v1_selector_semantics() {
        let labels = json!({"app": "api", "tier": "backend"});
        assert!(!selector_matches(&Value::Null, &labels));
        assert!(selector_matches(&json!({}), &labels));
        assert!(selector_matches(&json!({"matchLabels": {"app": "api"}, "matchExpressions": [{"key":"tier","operator":"In","values":["backend"]},{"key":"absent","operator":"NotIn","values":["x"]}]}), &labels));
        assert!(!selector_matches(&json!({"matchLabels":{"app":"other"}}), &labels));
        assert!(!selector_matches(&json!({"matchExpressions":[{"key":"absent","operator":"Exists"}]}), &labels));
        assert!(selector_matches(&json!({"matchExpressions":[{"key":"absent","operator":"DoesNotExist"}]}), &labels));
    }
    #[test]
    fn stale_pdb_status_never_claims_disruptions_available() {
        let mut pdb = json!({"metadata":{"generation":3},"status":{"observedGeneration":2,"disruptionsAllowed":4}});
        assert!(pdb_summary(&pdb)["disruptionsAllowed"].is_null());
        pdb["status"]["observedGeneration"] = json!(3);
        assert_eq!(pdb_summary(&pdb)["disruptionsAllowed"], 4);
    }
    #[tokio::test]
    async fn preview_reads_are_deduplicated_read_only_and_surface_storage_rbac() {
        use std::{convert::Infallible, sync::{Arc, Mutex}};
        use axum::{body::Body, http::{Request, Response}};
        let calls = Arc::new(Mutex::new(Vec::new()));
        let recorded = calls.clone();
        let service = tower::service_fn(move |req: Request<kube::client::Body>| {
            let calls = recorded.clone();
            async move {
                assert_eq!(req.method(), "GET");
                let path = req.uri().path().to_string(); calls.lock().unwrap().push(path.clone());
                let mut code = 200;
                let body = if path.ends_with("/poddisruptionbudgets") {
                    assert!(path.contains("/namespaces/prod/"));
                    json!({"apiVersion":"policy/v1","kind":"PodDisruptionBudgetList","metadata":{},"items":[
                        {"apiVersion":"policy/v1","kind":"PodDisruptionBudget","metadata":{"name":"all","generation":1},"spec":{"selector":{}},"status":{"observedGeneration":1,"disruptionsAllowed":0}},
                        {"apiVersion":"policy/v1","kind":"PodDisruptionBudget","metadata":{"name":"other"},"spec":{"selector":{"matchLabels":{"app":"other"}}}}
                    ]})
                } else if path.ends_with("/replicasets/api-rs") {
                    json!({"apiVersion":"apps/v1","kind":"ReplicaSet","metadata":{"name":"api-rs","uid":"rs-1","ownerReferences":[{"apiVersion":"apps/v1","kind":"Deployment","name":"api","uid":"deploy-1","controller":true}]},"spec":{"replicas":2}})
                } else if path.ends_with("/deployments/api") {
                    json!({"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"api","uid":"deploy-1"},"spec":{"replicas":1},"status":{"readyReplicas":1}})
                } else if path.ends_with("/persistentvolumeclaims/data") {
                    json!({"apiVersion":"v1","kind":"PersistentVolumeClaim","metadata":{"name":"data","uid":"claim-1"},"spec":{"volumeName":"local-data"}})
                } else if path.ends_with("/persistentvolumeclaims/denied") {
                    json!({"apiVersion":"v1","kind":"PersistentVolumeClaim","metadata":{"name":"denied","uid":"claim-2"},"spec":{"volumeName":"private"}})
                } else if path.ends_with("/persistentvolumes/local-data") {
                    json!({"apiVersion":"v1","kind":"PersistentVolume","metadata":{"name":"local-data"},"spec":{"claimRef":{"uid":"claim-1"},"local":{"path":"/data"},"nodeAffinity":{"required":{"nodeSelectorTerms":[]}}}})
                } else if path.ends_with("/persistentvolumes/private") {
                    code = 403; json!({"apiVersion":"v1","kind":"Status","status":"Failure","reason":"Forbidden","message":"PV access denied","code":403})
                } else { panic!("unexpected read {path}") };
                Ok::<_, Infallible>(Response::builder().status(code).header("content-type", "application/json").body(Body::from(body.to_string())).unwrap())
            }
        });
        let first: Pod = serde_json::from_value(json!({"apiVersion":"v1","kind":"Pod","metadata":{"name":"api-0","namespace":"prod","uid":"pod-1","labels":{"app":"api"},"ownerReferences":[{"apiVersion":"apps/v1","kind":"ReplicaSet","name":"api-rs","uid":"rs-1","controller":true}]},"spec":{"nodeName":"node-a","containers":[{"name":"app"}],"volumes":[{"name":"cache","emptyDir":{}},{"name":"host","hostPath":{"path":"/host"}},{"name":"data","persistentVolumeClaim":{"claimName":"data"}},{"name":"denied","persistentVolumeClaim":{"claimName":"denied"}}]},"status":{"phase":"Running"}})).unwrap();
        let mut second = first.clone(); second.metadata.name = Some("api-1".into()); second.metadata.uid = Some("pod-2".into());
        let mut skipped = first.clone(); skipped.metadata.name = Some("finished".into()); skipped.metadata.uid = Some("pod-3".into()); skipped.status.as_mut().unwrap().phase = Some("Succeeded".into());
        let out = inspect(Client::new(service, "prod"), &[first, second, skipped]).await;
        let row = &out["pods"][0];
        assert_eq!(row["controller"]["kind"], "Deployment"); assert_eq!(row["controller"]["replicas"], 1);
        assert_eq!(row["pdbs"].as_array().unwrap().len(), 1); assert_eq!(row["pdbs"][0]["disruptionsAllowed"], 0);
        let warnings = row["warnings"].to_string();
        for expected in ["Одна replica", "emptyDir", "hostPath", "локальное хранилище ноды", "node affinity"] { assert!(warnings.contains(expected), "{warnings}"); }
        assert!(row["unknown"].to_string().contains("PV access denied"));
        assert!(out["errors"].to_string().contains("PV access denied"));
        assert_eq!(out["pods"][2]["skip"], "уже завершён");
        assert!(out["pods"][2]["pdbs"].as_array().unwrap().is_empty());
        let recorded = calls.lock().unwrap(); assert_eq!(recorded.len(), 7);
        assert!(!out.to_string().contains("containers"));
    }

    #[test]
    fn changed_controller_uid_is_not_mistaken_for_the_owner() {
        let reference = json!({"uid":"old","apiVersion":"apps/v1"});
        assert!(!owner_matches(&reference, &json!({"metadata":{"uid":"new"},"apiVersion":"apps/v1"})));
        assert!(owner_matches(&reference, &json!({"metadata":{"uid":"old"},"apiVersion":"apps/v1"})));
    }

}
