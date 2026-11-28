use axum::extract::{Path, Query, State};
use axum::Json;
use futures::{stream, StreamExt};
use kube::api::ListParams;
use serde::Deserialize;
use serde_json::{json, Value};

use super::R;
use crate::error::ApiError;
use crate::kx::Gvp;
use crate::state::SharedState;

#[derive(Deserialize)]
pub struct SearchQuery { namespaces: Option<String> }

pub async fn search_index(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<SearchQuery>,
) -> R<Value> {
    let client = state.client(&ctx).await?;
    let specs = [
        ("", "v1", "pods", "Pod", true),
        ("", "v1", "services", "Service", true),
        ("", "v1", "configmaps", "ConfigMap", true),
        ("", "v1", "secrets", "Secret", true),
        ("", "v1", "persistentvolumeclaims", "PersistentVolumeClaim", true),
        ("", "v1", "persistentvolumes", "PersistentVolume", false),
        ("", "v1", "namespaces", "Namespace", false),
        ("", "v1", "nodes", "Node", false),
        ("apps", "v1", "deployments", "Deployment", true),
        ("apps", "v1", "statefulsets", "StatefulSet", true),
        ("apps", "v1", "daemonsets", "DaemonSet", true),
        ("batch", "v1", "jobs", "Job", true),
        ("batch", "v1", "cronjobs", "CronJob", true),
        ("networking.k8s.io", "v1", "ingresses", "Ingress", true),
    ]
    .into_iter()
    .map(|(group, version, plural, kind, namespaced)| {
        (
            group.to_string(),
            version.to_string(),
            plural.to_string(),
            kind.to_string(),
            namespaced,
        )
    })
    .collect::<Vec<_>>();

    let namespaces: Vec<String> = q.namespaces.unwrap_or_default().split(',').filter(|ns| !ns.is_empty()).map(str::to_owned).collect();
    if namespaces.len() > 50 { return Err(ApiError::bad("За один поиск можно выбрать не больше 50 namespace")); }
    let scopes = specs.into_iter().flat_map(|spec| {
        let selected = if spec.4 && !namespaces.is_empty() { namespaces.iter().cloned().map(Some).collect() } else { vec![None] };
        selected.into_iter().map(move |ns| (spec.clone(), ns))
    }).collect::<Vec<_>>();
    let mut results = stream::iter(scopes).map(|((group, version, plural, kind, namespaced), ns)| {
        let client = client.clone();
        async move {
            let gvp = Gvp { group: group.clone(), version: version.clone(), plural: plural.clone(), kind: kind.clone(), namespaced, ns };
            let api = gvp.api(client);
            let mut lp = ListParams::default().limit(500);
            let mut items = Vec::new();
            loop {
                let page = tokio::time::timeout(std::time::Duration::from_secs(8), async {
                    if matches!(kind.as_str(), "PersistentVolumeClaim" | "PersistentVolume") {
                        let list = api.list(&lp).await?;
                        let next = list.metadata.continue_.unwrap_or_default();
                        let rows = list.items.into_iter().filter_map(|obj| search_item(&gvp, &obj.metadata, Some(&obj.data))).collect::<Vec<_>>();
                        Ok::<_, kube::Error>((rows, next))
                    } else {
                        let list = api.list_metadata(&lp).await?;
                        let next = list.metadata.continue_.unwrap_or_default();
                        let rows = list.items.into_iter().filter_map(|obj| search_item(&gvp, &obj.metadata, None)).collect::<Vec<_>>();
                        Ok((rows, next))
                    }
                }).await;
                let (rows, continuation) = match page { Ok(Ok(page)) => page, _ => return (items, true, false) };
                items.extend(rows);
                if continuation.is_empty() { return (items, false, false); }
                if items.len() >= 2_000 { return (items, false, true); }
                lp = lp.continue_token(&continuation);
            }
        }
    }).buffer_unordered(4);
    let mut items = Vec::new();
    let mut unavailable = 0;
    let mut truncated = false;
    while let Some((page, failed, partial)) = results.next().await {
        unavailable += usize::from(failed);
        truncated |= partial;
        items.extend(page);
        if items.len() >= 25_000 { truncated = true; break; }
    }

    items.sort_by(|a, b| {
        let ak = a.get("kind").and_then(Value::as_str).unwrap_or_default();
        let bk = b.get("kind").and_then(Value::as_str).unwrap_or_default();
        let an = a.get("name").and_then(Value::as_str).unwrap_or_default();
        let bn = b.get("name").and_then(Value::as_str).unwrap_or_default();
        (ak, an).cmp(&(bk, bn))
    });
    const MAX_SEARCH_ITEMS: usize = 25_000;
    truncated |= items.len() > MAX_SEARCH_ITEMS;
    items.truncate(MAX_SEARCH_ITEMS);

    Ok(Json(json!({
        "items": items,
        "unavailable": unavailable,
        "truncated": truncated,
    })))
}

fn search_item(g: &Gvp, meta: &k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta, data: Option<&Value>) -> Option<Value> {
    if g.ns.is_some() && meta.namespace != g.ns { return None; }
    if g.namespaced != meta.namespace.is_some() { return None; }
    let mut item = json!({"name": meta.name.as_ref()?, "namespace": meta.namespace,
        "group":g.group,"version":g.version,"plural":g.plural,"kind":g.kind,"namespaced":g.namespaced});
    if let Some(data) = data {
        if g.kind == "PersistentVolumeClaim" { item["pv"] = data.pointer("/spec/volumeName").and_then(Value::as_str).map(|v| json!(v)).unwrap_or(Value::Null); }
        if g.kind == "PersistentVolume" {
            if let Some(name) = data.pointer("/spec/claimRef/name").and_then(Value::as_str) {
                let ns = data.pointer("/spec/claimRef/namespace").and_then(Value::as_str).unwrap_or_default();
                item["claim"] = json!(if ns.is_empty() { name.to_string() } else { format!("{ns}/{name}") });
            }
        }
    }
    Some(item)
}

#[cfg(test)]
mod search_projection_tests {
    use super::*;
    #[test]
    fn storage_index_exposes_only_named_relationships_in_the_requested_scope() {
        let mut g = Gvp { group: "".into(), version: "v1".into(), plural: "persistentvolumeclaims".into(), kind: "PersistentVolumeClaim".into(), namespaced: true, ns: Some("payments".into()) };
        let mut meta = k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta { name: Some("data-0".into()), namespace: Some("payments".into()), ..Default::default() };
        let data = json!({"spec":{"volumeName":"disk-crocs-0","claimRef":{"name":"data-crocs-0","namespace":"payments"},"secret":"do-not-index"},"data":{"password":"hidden"}});
        let item = search_item(&g, &meta, Some(&data)).unwrap();
        assert_eq!(item["pv"], "disk-crocs-0"); assert!(item.get("spec").is_none());
        assert!(!item.to_string().contains("hidden") && !item.to_string().contains("do-not-index"));
        meta.namespace = Some("other".into()); assert!(search_item(&g, &meta, Some(&data)).is_none());
        meta.namespace = None; g.namespaced = false; g.ns = None; g.kind = "PersistentVolume".into(); g.plural = "persistentvolumes".into();
        assert_eq!(search_item(&g, &meta, Some(&data)).unwrap()["claim"], "payments/data-crocs-0");
        g.kind = "Secret".into(); g.namespaced = true; meta.namespace = Some("payments".into());
        let secret = search_item(&g, &meta, Some(&data)).unwrap();
        assert!(secret.get("pv").is_none() && secret.get("claim").is_none() && secret.get("data").is_none());
    }
}
