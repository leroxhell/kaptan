use super::list::{summarize, Fetched};
use super::*;
use similar::TextDiff;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ChangeArgs {
    context: Option<String>,
    namespace: Option<String>,
    since_minutes: Option<u64>,
    #[serde(default, rename = "refresh")]
    _refresh: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CompareArgs {
    resource_ids: Vec<String>,
    #[serde(default, rename = "refresh")]
    _refresh: bool,
}

fn ts(v: &Value) -> Option<jiff::Timestamp> { v.as_str()?.parse().ok() }

fn last_write(v: &Value) -> Option<jiff::Timestamp> {
    v["metadata"]["managedFields"].as_array().into_iter().flatten().filter_map(|f| ts(&f["time"])).max()
}

fn images(spec: &Value) -> Vec<String> {
    spec["containers"].as_array().into_iter().flatten().filter_map(|c| c["image"].as_str().map(str::to_owned)).collect()
}

struct Change { at: jiff::Timestamp, ctx: String, kind: &'static str, meta: Value, change: String, detail: String }

fn comparable(mut v: Value) -> Value {
    if let Some(m) = v["metadata"].as_object_mut() {
        for k in ["uid", "resourceVersion", "creationTimestamp", "managedFields", "generation", "selfLink", "ownerReferences", "namespace"] { m.remove(k); }
        if let Some(a) = m.get_mut("annotations").and_then(Value::as_object_mut) {
            a.retain(|k, _| !k.starts_with("deployment.kubernetes.io/") && k != "kubectl.kubernetes.io/restartedAt");
        }
    }
    if let Some(o) = v.as_object_mut() { o.remove("status"); }
    v
}

impl Reader {
    pub(super) async fn recent_changes(&mut self, a: ChangeArgs) -> Result<Value> {
        ensure!(a.context.as_ref().is_none_or(|c| self.scope.contexts.contains(c)), "Context is outside the selected scope.");
        ensure!(a.namespace.as_deref().is_none_or(valid_name), "Invalid namespace.");
        ensure!(a.namespace.as_ref().is_none_or(|n| self.scope.namespaces.is_empty() || self.scope.namespaces.contains(n)), "Namespace is outside the selected scope.");
        let since_minutes = a.since_minutes.unwrap_or(60).clamp(5, 7 * 24 * 60);
        let since = jiff::Timestamp::now() - jiff::SignedDuration::from_mins(since_minutes as i64);
        let (ctx, ns) = (a.context.as_deref(), a.namespace.as_deref());
        let all = ListParams::default().limit(500);
        let event_gvp = Gvp { group: String::new(), version: "v1".into(), kind: "Event".into(), plural: "events".into(), namespaced: true, ns: None };
        let reader: &Reader = self;
        let (g_rs, g_deploy, g_pod, g_cm, g_secret, g_node) = (resource("ReplicaSet", None)?, resource("Deployment", None)?, resource("Pod", None)?, resource("ConfigMap", None)?, resource("Secret", None)?, resource("Node", None)?);
        let (rs, deploys, pods, cms, secrets, helm, nodes, scaling, workloads) = tokio::join!(
            reader.fetch(&g_rs, ctx, ns, all.clone(), false),
            reader.fetch(&g_deploy, ctx, ns, all.clone(), false),
            reader.fetch(&g_pod, ctx, ns, all.clone(), false),
            reader.fetch(&g_cm, ctx, ns, all.clone(), true),
            reader.fetch(&g_secret, ctx, ns, all.clone().fields("type!=helm.sh/release.v1"), true),
            reader.fetch(&g_secret, ctx, ns, all.clone().labels("owner=helm"), true),
            reader.fetch(&g_node, ctx, None, all.clone(), false),
            reader.fetch(&event_gvp, ctx, ns, all.clone().fields("reason=ScalingReplicaSet"), false),
            async { futures::future::join_all(["StatefulSet", "DaemonSet"].map(|k| async move { (k, reader.fetch(&resource(k, None).expect("allowed"), ctx, ns, ListParams::default().limit(500), false).await) })).await },
        );
        let mut changes: Vec<Change> = Vec::new();
        let mut errors = Vec::new(); let mut truncated = false;
        let mut take = |f: Fetched, label: &str| { truncated |= f.truncated; errors.extend(f.errors.into_iter().map(|mut e| { e["source"] = json!(label); e })); f.objects };

        let deploys = take(deploys, "Deployment");
        let sets = take(rs, "ReplicaSet");
        let revision = |r: &Value| r["metadata"]["annotations"]["deployment.kubernetes.io/revision"].as_str().and_then(|n| n.parse::<i64>().ok()).unwrap_or(0);
        for (c, r) in &sets {
            let Some(at) = ts(&r["metadata"]["creationTimestamp"]).filter(|t| *t >= since) else { continue };
            let Some(owner) = r["metadata"]["ownerReferences"].as_array().into_iter().flatten().find(|o| o["kind"] == "Deployment") else { continue };
            let previous = sets.iter().filter(|(c2, o)| c2 == c && o["metadata"]["namespace"] == r["metadata"]["namespace"] && revision(o) < revision(r)
                && o["metadata"]["ownerReferences"].as_array().into_iter().flatten().any(|x| x["uid"] == owner["uid"])).max_by_key(|(_, o)| revision(o));
            let new = images(&r["spec"]["template"]["spec"]);
            let detail = match previous {
                Some((_, p)) if images(&p["spec"]["template"]["spec"]) != new => format!("revision {}: {} → {}", revision(r), images(&p["spec"]["template"]["spec"]).join(","), new.join(",")),
                Some(_) => format!("revision {}: template changed (env, config or annotations), images unchanged", revision(r)),
                None => format!("revision {}: {}", revision(r), new.join(",")),
            };
            if let Some((_, d)) = deploys.iter().find(|(c2, d)| c2 == c && d["metadata"]["uid"] == owner["uid"]) {
                changes.push(Change { at, ctx: c.clone(), kind: "Deployment", meta: d["metadata"].clone(), change: "Rollout".into(), detail });
            }
        }
        for (kind, f) in workloads {
            for (c, w) in take(f, kind) {
                let s = &w["status"];
                if s["updateRevision"].is_string() && s["currentRevision"].is_string() && s["updateRevision"] != s["currentRevision"] {
                    changes.push(Change { at: last_write(&w).unwrap_or(jiff::Timestamp::now()), ctx: c, kind, meta: w["metadata"].clone(), change: "Rollout in progress".into(), detail: format!("{} → {}", s["currentRevision"].as_str().unwrap_or("?"), s["updateRevision"].as_str().unwrap_or("?")) });
                }
            }
        }
        for (c, e) in take(scaling, "Event") {
            let Some(at) = ts(&e["lastTimestamp"]).or_else(|| ts(&e["eventTime"])).or_else(|| ts(&e["metadata"]["creationTimestamp"])).filter(|t| *t >= since) else { continue };
            let obj = &e["involvedObject"];
            changes.push(Change { at, ctx: c, kind: "Deployment", meta: json!({"name":obj["name"],"namespace":obj["namespace"],"uid":obj["uid"]}), change: "Scaled".into(), detail: clip(&redact_text(e["message"].as_str().unwrap_or_default()), 200) });
        }
        for (kind, f) in [("ConfigMap", cms), ("Secret", secrets)] {
            for (c, v) in take(f, kind) {
                let Some(at) = last_write(&v).or_else(|| ts(&v["metadata"]["creationTimestamp"])).filter(|t| *t >= since) else { continue };
                let created = ts(&v["metadata"]["creationTimestamp"]).is_some_and(|t| t >= since);
                changes.push(Change { at, ctx: c, kind: if kind == "Secret" { "Secret" } else { "ConfigMap" }, meta: v["metadata"].clone(), change: if created { "Created".into() } else { "Updated".into() }, detail: String::new() });
            }
        }
        for (c, v) in take(helm, "Helm") {
            let Some(at) = ts(&v["metadata"]["creationTimestamp"]).filter(|t| *t >= since) else { continue };
            let labels = &v["metadata"]["labels"];
            changes.push(Change { at, ctx: c, kind: "Secret", meta: json!({"name":labels["name"],"namespace":v["metadata"]["namespace"]}), change: "Helm release".into(),
                detail: format!("{} revision {} · {}", labels["name"].as_str().unwrap_or("?"), labels["version"].as_str().unwrap_or("?"), labels["status"].as_str().unwrap_or("?")) });
        }
        let mut restarts: BTreeMap<(String, String, String), (jiff::Timestamp, usize, String)> = BTreeMap::new();
        for (c, p) in take(pods, "Pod") {
            for s in p["status"]["containerStatuses"].as_array().into_iter().flatten() {
                let t = &s["lastState"]["terminated"];
                if let Some(at) = ts(&t["finishedAt"]).filter(|t| *t >= since) {
                    let e = restarts.entry((c.clone(), p["metadata"]["namespace"].as_str().unwrap_or("").into(), p["metadata"]["name"].as_str().unwrap_or("").into()))
                        .or_insert((at, 0, String::new()));
                    e.0 = e.0.max(at); e.1 += 1; e.2 = format!("{} {} exit {}", s["name"].as_str().unwrap_or("?"), t["reason"].as_str().unwrap_or("Terminated"), t["exitCode"].as_i64().unwrap_or(0));
                }
            }
        }
        for ((c, ns, name), (at, _, detail)) in restarts {
            changes.push(Change { at, ctx: c, kind: "Pod", meta: json!({"name":name,"namespace":ns}), change: "Container restarted".into(), detail });
        }
        for (c, n) in take(nodes, "Node") {
            if let Some(at) = n["status"]["conditions"].as_array().into_iter().flatten().find(|x| x["type"] == "Ready").and_then(|x| ts(&x["lastTransitionTime"])).filter(|t| *t >= since) {
                changes.push(Change { at, ctx: c.clone(), kind: "Node", meta: n["metadata"].clone(), change: format!("Became {}", summarize("Node", &n).status), detail: String::new() });
            }
            if let Some(at) = ts(&n["metadata"]["creationTimestamp"]).filter(|t| *t >= since) {
                changes.push(Change { at, ctx: c, kind: "Node", meta: n["metadata"].clone(), change: "Joined".into(), detail: String::new() });
            }
        }

        changes.sort_by_key(|c| std::cmp::Reverse(c.at));
        let total = changes.len();
        let cap = self.limits.list_rows;
        let now = jiff::Timestamp::now();
        let multi_context = self.scope.contexts.len() > 1;
        let mut rows = Vec::new();
        for c in changes.into_iter().take(cap) {
            let minutes = (now.as_second() - c.at.as_second()).max(0) / 60;
            let mut row = json!({"when":format!("{minutes}m ago"),"at":c.at.to_string(),"kind":c.kind,"name":c.meta["name"],"change":c.change});
            if !c.detail.is_empty() { row["detail"] = json!(c.detail); }
            if let Some(ns) = c.meta["namespace"].as_str().filter(|s| !s.is_empty()) { row["namespace"] = json!(ns); }
            if multi_context { row["context"] = json!(c.ctx); }
            if c.meta["uid"].is_string() && c.change != "Helm release" {
                let meta: k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta = serde_json::from_value(c.meta.clone()).unwrap_or_default();
                if let Ok(s) = self.register(&c.ctx, c.kind, &meta) { row["resource_id"] = json!(s.id); }
            }
            rows.push(row);
        }
        let mut note = format!("Changes in the last {since_minutes} minutes, newest first, reconstructed from ReplicaSets, Helm release Secrets, managedFields write times, scaling events, container terminations and Node conditions. Kubernetes keeps no audit log here: who made a change is unknown, and older history may be gone.");
        if total > rows.len() { note.push_str(&format!(" {} more changes: narrow with namespace or since_minutes.", total - rows.len())); }
        Ok(json!({"changes":rows,"total":total,"since_minutes":since_minutes,"truncated":truncated,"errors":errors,"note":note,"collected_at":now.to_string()}))
    }

    pub(super) async fn compare(&mut self, a: CompareArgs) -> Result<Value> {
        ensure!(a.resource_ids.len() == 2 && a.resource_ids[0] != a.resource_ids[1], "Pass exactly two different resource_ids.");
        let left = self.source(&a.resource_ids[0])?;
        let right = self.source(&a.resource_ids[1])?;
        ensure!(left.kind == right.kind, "Compare resources of the same kind.");
        let (l, r) = tokio::join!(self.fetch_manifest(&left), self.fetch_manifest(&right));
        let (l, r) = (comparable(l?), comparable(r?));
        let (ly, ry) = (serde_yaml::to_string(&l)?, serde_yaml::to_string(&r)?);
        let label = |s: &Source| format!("{}{}/{}", if self.scope.contexts.len() > 1 { format!("{}:", s.ctx) } else { String::new() }, s.ns.as_deref().unwrap_or("-"), s.name);
        let diff = TextDiff::from_lines(&ly, &ry).unified_diff().context_radius(2).header(&label(&left), &label(&right)).to_string();
        let identical = diff.trim().is_empty();
        Ok(json!({"resource":left,"compared_with":right,"identical":identical,
            "snapshot":if identical { "No differences in spec, labels and annotations.".to_string() } else { clip(&diff, 14000) },
            "truncated":diff.len() > 14000,
            "note":"Unified diff of sanitized manifests without status and bookkeeping fields. Hidden values (env literals, ConfigMap data, Secrets) are equal placeholders on both sides and cannot be compared.",
            "collected_at":jiff::Timestamp::now().to_string()}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn comparable_drops_identity_and_status_but_keeps_spec() {
        let v = json!({"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"web","namespace":"prod","uid":"1","resourceVersion":"9","managedFields":[{}],
            "annotations":{"deployment.kubernetes.io/revision":"4","team":"pay"}},"spec":{"replicas":3},"status":{"readyReplicas":3}});
        let c = comparable(v);
        assert!(c.get("status").is_none());
        assert!(c["metadata"].get("uid").is_none() && c["metadata"].get("namespace").is_none());
        assert_eq!(c["metadata"]["annotations"], json!({"team":"pay"}));
        assert_eq!(c["spec"]["replicas"], 3);
    }

    #[test]
    fn last_write_is_the_newest_managed_field() {
        let v = json!({"metadata":{"managedFields":[{"time":"2026-01-01T00:00:00Z"},{"time":"2026-03-01T00:00:00Z"},{"manager":"x"}]}});
        assert_eq!(last_write(&v).unwrap().to_string(), "2026-03-01T00:00:00Z");
    }
}
