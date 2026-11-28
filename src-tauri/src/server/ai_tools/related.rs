use super::list::{summarize, Fetched};
use super::*;
use futures::stream;
use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;
use serde_json::Map;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RelatedArgs {
    resource_id: String,
    #[serde(default, rename = "refresh")]
    _refresh: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ManyArgs {
    resource_ids: Vec<String>,
    #[serde(default, rename = "refresh")]
    _refresh: bool,
}

const ROWS_PER_RELATION: usize = 30;
const ERROR_LINE: &[&str] = &["error", "exception", "fatal", "panic", "failed", "refused", "denied", "timeout", "killed", "oom", "traceback"];

fn selector_string(labels: &Value) -> Option<String> {
    let map = labels.as_object().filter(|m| !m.is_empty())?;
    let parts: Vec<String> = map.iter().filter_map(|(k, v)| v.as_str().map(|v| format!("{k}={v}"))).collect();
    (parts.len() == map.len()).then(|| parts.join(","))
}

fn selects(selector: &Value, labels: &Value) -> bool {
    selector.as_object().is_some_and(|sel| !sel.is_empty() && sel.iter().all(|(k, v)| labels.get(k) == Some(v)))
}

fn spec_refs(spec: &Value) -> (Vec<String>, Vec<String>, Vec<String>) {
    let (mut cms, mut secrets, mut pvcs) = (Vec::new(), Vec::new(), Vec::new());
    let push = |list: &mut Vec<String>, name: Option<&str>| { if let Some(n) = name.filter(|n| valid_name(n)) { if !list.iter().any(|x| x == n) { list.push(n.to_string()); } } };
    for vol in spec["volumes"].as_array().into_iter().flatten() {
        push(&mut cms, vol["configMap"]["name"].as_str());
        push(&mut secrets, vol["secret"]["secretName"].as_str());
        push(&mut pvcs, vol["persistentVolumeClaim"]["claimName"].as_str());
        for src in vol["projected"]["sources"].as_array().into_iter().flatten() {
            push(&mut cms, src["configMap"]["name"].as_str());
            push(&mut secrets, src["secret"]["name"].as_str());
        }
    }
    for c in spec["containers"].as_array().into_iter().flatten().chain(spec["initContainers"].as_array().into_iter().flatten()) {
        for from in c["envFrom"].as_array().into_iter().flatten() {
            push(&mut cms, from["configMapRef"]["name"].as_str());
            push(&mut secrets, from["secretRef"]["name"].as_str());
        }
        for env in c["env"].as_array().into_iter().flatten() {
            push(&mut cms, env["valueFrom"]["configMapKeyRef"]["name"].as_str());
            push(&mut secrets, env["valueFrom"]["secretKeyRef"]["name"].as_str());
        }
    }
    for s in spec["imagePullSecrets"].as_array().into_iter().flatten() { push(&mut secrets, s["name"].as_str()); }
    (cms, secrets, pvcs)
}

fn ingress_services(ing: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(n) = ing["spec"]["defaultBackend"]["service"]["name"].as_str() { out.push(n.to_string()); }
    for rule in ing["spec"]["rules"].as_array().into_iter().flatten() {
        for path in rule["http"]["paths"].as_array().into_iter().flatten() {
            if let Some(n) = path["backend"]["service"]["name"].as_str() { if !out.iter().any(|x| x == n) { out.push(n.to_string()); } }
        }
    }
    out
}

fn owned_by(v: &Value, uid: &str) -> bool {
    v["metadata"]["ownerReferences"].as_array().into_iter().flatten().any(|o| o["uid"] == uid)
}

pub(super) fn facts(kind: &str, v: &Value, warnings: &[Value], log_lines: &[String]) -> Value {
    let row = summarize(kind, v);
    let mut f = Map::new();
    f.insert("status".into(), json!(row.status));
    f.insert("healthy".into(), json!(row.healthy));
    for (k, val) in row.columns { f.insert(k, val); }
    let failing: Vec<Value> = v["status"]["conditions"].as_array().into_iter().flatten()
        .filter(|c| c["status"] != "True" && !(kind == "Node" && c["type"] != "Ready" && c["status"] == "False"))
        .map(|c| json!(format!("{}={}{}", c["type"].as_str().unwrap_or("?"), c["status"].as_str().unwrap_or("?"),
            [c["reason"].as_str(), c["message"].as_str()].into_iter().flatten().map(|s| format!(" {}", clip(&redact_text(s), 200))).collect::<String>())))
        .collect();
    if !failing.is_empty() { f.insert("conditions".into(), json!(failing)); }
    if kind == "Pod" {
        let containers: Vec<Value> = v["status"]["initContainerStatuses"].as_array().into_iter().flatten()
            .chain(v["status"]["containerStatuses"].as_array().into_iter().flatten())
            .filter(|c| c["ready"] != true || c["restartCount"].as_i64().unwrap_or(0) > 0)
            .map(|c| {
                let state = c["state"].as_object().and_then(|m| m.iter().next()).map(|(k, s)| format!("{k}{}", s["reason"].as_str().map(|r| format!(" {r}")).unwrap_or_default())).unwrap_or_default();
                let last = &c["lastState"]["terminated"];
                let mut text = format!("{}: {state}, restarts {}", c["name"].as_str().unwrap_or("?"), c["restartCount"].as_i64().unwrap_or(0));
                if !last.is_null() { text.push_str(&format!(", last terminated {} exit {}", last["reason"].as_str().unwrap_or("?"), last["exitCode"].as_i64().unwrap_or(0))); }
                if let Some(msg) = c["state"]["waiting"]["message"].as_str() { text.push_str(&format!(" — {}", clip(&redact_text(msg), 200))); }
                json!(text)
            }).collect();
        if !containers.is_empty() { f.insert("containers".into(), json!(containers)); }
    }
    if !warnings.is_empty() { f.insert("warnings".into(), json!(warnings)); }
    if !log_lines.is_empty() { f.insert("log_errors".into(), json!(log_lines)); }
    Value::Object(f)
}

pub(super) fn facts_text(f: &Value) -> String {
    f.as_object().into_iter().flatten().map(|(k, v)| match v {
        Value::Array(items) => format!("{k}:\n{}", items.iter().map(|i| format!("  - {}", i.as_str().map(str::to_owned).unwrap_or_else(|| i.to_string()))).collect::<Vec<_>>().join("\n")),
        Value::String(s) => format!("{k}: {s}"),
        other => format!("{k}: {other}"),
    }).collect::<Vec<_>>().join("\n")
}

impl Reader {
    pub(super) async fn warnings(&self, s: &Source) -> Result<Vec<Value>> {
        let client = self.state.client(&s.ctx).await.map_err(|_| anyhow!("Could not connect to this context."))?;
        let namespaces = match &s.ns { Some(ns) => vec![Some(ns.clone())], None if self.scope.namespaces.is_empty() => vec![None], None => self.scope.namespaces.iter().cloned().map(Some).collect() };
        let mut merged: BTreeMap<String, (i64, String, String)> = BTreeMap::new();
        for ns in namespaces {
            let g = Gvp { group: String::new(), version: "v1".into(), kind: "Event".into(), plural: "events".into(), namespaced: true, ns };
            let lp = ListParams::default().limit(100).fields(&format!("involvedObject.uid={},type=Warning", s.uid));
            for e in g.api(client.clone()).list(&lp).await.map_err(kube_error)?.items {
                let e = serde_json::to_value(e)?;
                if e["involvedObject"]["uid"].as_str() != Some(&s.uid) { continue; }
                let last = e["series"]["lastObservedTime"].as_str().or(e["lastTimestamp"].as_str()).or(e["eventTime"].as_str()).unwrap_or("").to_string();
                let entry = merged.entry(e["reason"].as_str().unwrap_or("Warning").to_string()).or_default();
                entry.0 += e["series"]["count"].as_i64().or(e["count"].as_i64()).unwrap_or(1).max(1);
                if last >= entry.1 { entry.1 = last; entry.2 = clip(&redact_text(e["message"].as_str().unwrap_or_default()), 240); }
            }
        }
        let mut out: Vec<_> = merged.into_iter().collect();
        out.sort_by(|a, b| b.1.1.cmp(&a.1.1));
        Ok(out.into_iter().take(5).map(|(reason, (count, _, message))| json!(format!("{reason} ×{count}: {message}"))).collect())
    }

    async fn log_errors(&self, s: &Source, v: &Value) -> Vec<String> {
        let Some(c) = v["status"]["containerStatuses"].as_array().into_iter().flatten()
            .chain(v["status"]["initContainerStatuses"].as_array().into_iter().flatten())
            .find(|c| c["ready"] != true && (c["restartCount"].as_i64().unwrap_or(0) > 0 || !c["state"]["terminated"].is_null())) else { return Vec::new() };
        let Some(name) = c["name"].as_str().filter(|n| valid_name(n)) else { return Vec::new() };
        let previous = c["restartCount"].as_i64().unwrap_or(0) > 0;
        let Ok(Ok(result)) = tokio::time::timeout(Duration::from_secs(8), self.logs(s.clone(), LogArgs { resource_id: s.id.clone(), container: name.into(), previous, _refresh: false })).await else { return Vec::new() };
        let lines: Vec<&str> = result["logs"].as_str().unwrap_or_default().lines().collect();
        let mut picked: Vec<String> = lines.iter().filter(|l| { let l = l.to_ascii_lowercase(); ERROR_LINE.iter().any(|p| l.contains(p)) }).map(|l| clip(l, 240)).collect();
        if picked.is_empty() { picked = lines.iter().rev().take(3).rev().map(|l| clip(l, 240)).collect(); }
        let skip = picked.len().saturating_sub(6);
        picked.into_iter().skip(skip).map(|l| format!("{name}{}: {l}", if previous { " (previous)" } else { "" })).collect()
    }

    pub(super) async fn inspect_many(&mut self, a: ManyArgs) -> Result<Value> {
        let cap = self.limits.list_rows.min(40);
        ensure!(!a.resource_ids.is_empty() && a.resource_ids.len() <= cap, "Pass 1–{cap} resource_ids.");
        let sources: Vec<Source> = a.resource_ids.iter().map(|id| self.source(id)).collect::<Result<_>>()?;
        let reader: &Reader = self;
        let sections = stream::iter(sources.into_iter().map(|s| async move {
            let result: Result<Value> = tokio::time::timeout(Duration::from_secs(20), async {
                let v = reader.fetch_manifest(&s).await?;
                let warnings = reader.warnings(&s).await.unwrap_or_default();
                let logs = if s.kind == "Pod" { reader.log_errors(&s, &v).await } else { Vec::new() };
                let f = facts(&s.kind, &v, &warnings, &logs);
                Ok(json!({"resource":s,"facts":f,"snapshot":facts_text(&f),"collected_at":jiff::Timestamp::now().to_string()}))
            }).await.unwrap_or_else(|_| Err(anyhow!("Inspection timed out.")));
            json!({"name":format!("{} {}", s.kind, s.name),"result":result.unwrap_or_else(|e| json!({"resource":s,"error":clip(&redact_text(&e.to_string()), 400)}))})
        })).buffered(4).collect::<Vec<_>>().await;
        let partial = sections.iter().any(|s| incomplete(&s["result"]));
        Ok(json!({"sections":sections,"partial":partial,"note":"Fact cards: computed status, failing conditions, container states, recent Warning events and error log lines. Use inspect_resource for the full YAML, events and logs of one resource."}))
    }

    fn related_row(&mut self, relation: &str, ctx: &str, kind: &str, v: &Value) -> Value {
        let row = summarize(kind, v);
        let meta: ObjectMeta = serde_json::from_value(v["metadata"].clone()).unwrap_or_default();
        let mut out = json!({"relation":relation,"kind":kind,"name":meta.name,"status":row.status});
        if !row.healthy { out["problem"] = json!(true); }
        if let Some(ns) = &meta.namespace { out["namespace"] = json!(ns); }
        for (k, val) in row.columns { out[k] = val; }
        if let Ok(s) = self.register(ctx, kind, &meta) { out["resource_id"] = json!(s.id); }
        out
    }

    async fn get_object(&self, ctx: &str, kind: &str, ns: Option<&str>, name: &str) -> Result<Value> {
        ensure!(valid_name(name), "Invalid related resource name.");
        let client = self.state.client(ctx).await.map_err(|_| anyhow!("Could not connect to this context."))?;
        let g = resource(kind, ns.map(str::to_owned))?;
        ensure!(self.scope.allows(ctx, ns), "Related resource is outside the selected scope.");
        Ok(if kind == "Secret" || kind == "ConfigMap" {
            json!({"metadata":g.api(client).get_metadata(name).await.map_err(kube_error)?.metadata})
        } else { serde_json::to_value(g.api(client).get(name).await.map_err(kube_error)?)? })
    }

    async fn list_in(&self, ctx: &str, kind: &str, ns: Option<&str>, lp: ListParams) -> (Vec<Value>, Vec<Value>) {
        let g = resource(kind, None).expect("fixed related kinds are allowed");
        let Fetched { objects, errors, .. } = self.fetch(&g, Some(ctx), ns, lp, false).await;
        (objects.into_iter().map(|(_, v)| v).collect(), errors)
    }

    pub(super) async fn related(&mut self, a: RelatedArgs) -> Result<Value> {
        let s = self.source(&a.resource_id)?;
        let ns = s.ns.clone();
        let ctx = s.ctx.clone();
        let v = self.get_object(&ctx, &s.kind, ns.as_deref(), &s.name).await?;
        ensure!(v["metadata"]["uid"].as_str() == Some(&s.uid), "Resource was replaced; search again.");
        let mut rows: Vec<Value> = Vec::new();
        let mut names: BTreeMap<&str, Vec<String>> = BTreeMap::new();
        let mut errors: Vec<Value> = Vec::new();
        let mut notes: Vec<String> = Vec::new();
        let all = ListParams::default().limit(500);

        let mut current = v.clone();
        for _ in 0..2 {
            let Some(owner) = current["metadata"]["ownerReferences"].as_array().into_iter().flatten().find(|o| o["controller"] == true).cloned() else { break };
            let (Some(kind), Some(name)) = (owner["kind"].as_str(), owner["name"].as_str()) else { break };
            if resource(kind, None).is_err() { rows.push(json!({"relation":"owner","kind":kind,"name":name,"note":"kind not readable by the assistant"})); break; }
            let owner_ns = if resource(kind, None)?.namespaced { ns.as_deref() } else { None };
            match self.get_object(&ctx, kind, owner_ns, name).await {
                Ok(o) if o["metadata"]["uid"] == owner["uid"] => { rows.push(self.related_row("owner", &ctx, kind, &o)); current = o; }
                Ok(_) => { notes.push(format!("Owner {kind}/{name} was replaced; its UID no longer matches.")); break; }
                Err(e) => { errors.push(json!({"relation":"owner","error":e.to_string()})); break; }
            }
        }

        let pod_template = match s.kind.as_str() { "Pod" => Some(v["spec"].clone()), "CronJob" => Some(v["spec"]["jobTemplate"]["spec"]["template"]["spec"].clone()), _ => v["spec"]["template"]["spec"].as_object().map(|_| v["spec"]["template"]["spec"].clone()) };
        let pod_labels = match s.kind.as_str() { "Pod" => v["metadata"]["labels"].clone(), _ => v["spec"]["template"]["metadata"]["labels"].clone() };

        let selector = match s.kind.as_str() {
            "Deployment" | "StatefulSet" | "DaemonSet" | "ReplicaSet" | "Job" => {
                if v["spec"]["selector"]["matchExpressions"].as_array().is_some_and(|e| !e.is_empty()) { notes.push("Selector matchExpressions are not applied; Pods are matched by matchLabels and ownership.".into()); }
                selector_string(&v["spec"]["selector"]["matchLabels"])
            }
            "Service" => selector_string(&v["spec"]["selector"]),
            _ => None,
        };
        if let Some(sel) = &selector {
            let (pods, e) = self.list_in(&ctx, "Pod", ns.as_deref(), all.clone().labels(sel)).await;
            errors.extend(e);
            let mut by_status: BTreeMap<String, usize> = BTreeMap::new();
            let mut pods: Vec<Value> = pods.into_iter().filter(|p| s.kind == "Service" || s.kind == "Deployment" || owned_by(p, &s.uid)).collect();
            for p in &pods { *by_status.entry(summarize("Pod", p).status).or_default() += 1; }
            pods.sort_by_key(|p| summarize("Pod", p).healthy);
            let total = pods.len();
            for p in pods.iter().take(ROWS_PER_RELATION) { rows.push(self.related_row("selected Pod", &ctx, "Pod", p)); }
            rows.push(json!({"relation":"selected Pods summary","total":total,"by_status":by_status}));
            if total > ROWS_PER_RELATION { notes.push(format!("{} more selected Pods not listed; use list_resources with label_selector {sel}.", total - ROWS_PER_RELATION)); }
        } else if s.kind == "Service" && v["spec"]["type"] != "ExternalName" {
            notes.push("Service has no selector; its endpoints are managed manually.".into());
        }

        if s.kind == "Deployment" {
            if let Some(sel) = &selector {
                let (sets, e) = self.list_in(&ctx, "ReplicaSet", ns.as_deref(), all.clone().labels(sel)).await;
                errors.extend(e);
                let mut sets: Vec<Value> = sets.into_iter().filter(|r| owned_by(r, &s.uid)).collect();
                sets.sort_by_key(|r| std::cmp::Reverse(r["metadata"]["annotations"]["deployment.kubernetes.io/revision"].as_str().and_then(|n| n.parse::<i64>().ok()).unwrap_or(0)));
                for r in sets.iter().take(5) {
                    let mut row = self.related_row("ReplicaSet (rollout revision)", &ctx, "ReplicaSet", r);
                    row["revision"] = r["metadata"]["annotations"]["deployment.kubernetes.io/revision"].clone();
                    row["images"] = json!(r["spec"]["template"]["spec"]["containers"].as_array().into_iter().flatten().filter_map(|c| c["image"].as_str()).collect::<Vec<_>>().join(","));
                    row["created"] = r["metadata"]["creationTimestamp"].clone();
                    rows.push(row);
                }
            }
        }
        if s.kind == "CronJob" {
            let (jobs, e) = self.list_in(&ctx, "Job", ns.as_deref(), all.clone()).await;
            errors.extend(e);
            let mut jobs: Vec<Value> = jobs.into_iter().filter(|j| owned_by(j, &s.uid)).collect();
            jobs.sort_by_key(|j| std::cmp::Reverse(j["metadata"]["creationTimestamp"].as_str().unwrap_or("").to_string()));
            for j in jobs.iter().take(10) { rows.push(self.related_row("Job", &ctx, "Job", j)); }
        }

        let mut services: Vec<String> = Vec::new();
        if s.kind == "Service" { services.push(s.name.clone()); }
        if pod_labels.as_object().is_some_and(|l| !l.is_empty()) && ns.is_some() {
            let (svcs, e) = self.list_in(&ctx, "Service", ns.as_deref(), all.clone()).await;
            errors.extend(e);
            for svc in svcs.iter().filter(|svc| selects(&svc["spec"]["selector"], &pod_labels)) {
                if let Some(n) = svc["metadata"]["name"].as_str() { services.push(n.to_string()); }
                rows.push(self.related_row("Service selecting these Pods", &ctx, "Service", svc));
            }
        }
        if s.kind == "Service" {
            let (slices, e) = self.list_in(&ctx, "EndpointSlice", ns.as_deref(), all.clone().labels(&format!("kubernetes.io/service-name={}", s.name))).await;
            errors.extend(e);
            for slice in slices.iter().take(5) { rows.push(self.related_row("EndpointSlice", &ctx, "EndpointSlice", slice)); }
        }
        if s.kind == "Ingress" {
            for name in ingress_services(&v) {
                match self.get_object(&ctx, "Service", ns.as_deref(), &name).await {
                    Ok(svc) => rows.push(self.related_row("backend Service", &ctx, "Service", &svc)),
                    Err(_) => rows.push(json!({"relation":"backend Service","kind":"Service","name":name,"problem":true,"status":"Missing or unreadable"})),
                }
            }
        } else if !services.is_empty() {
            let (ings, e) = self.list_in(&ctx, "Ingress", ns.as_deref(), all.clone()).await;
            errors.extend(e);
            for ing in ings.iter().filter(|i| ingress_services(i).iter().any(|n| services.contains(n))) {
                rows.push(self.related_row("Ingress routing to these Services", &ctx, "Ingress", ing));
            }
        }

        if let Some(spec) = pod_template.as_ref().filter(|s| s.is_object()) {
            let (cms, secrets, pvcs) = spec_refs(spec);
            for claim in pvcs.iter().take(10) {
                match self.get_object(&ctx, "PersistentVolumeClaim", ns.as_deref(), claim).await {
                    Ok(pvc) => rows.push(self.related_row("PVC mounted", &ctx, "PersistentVolumeClaim", &pvc)),
                    Err(_) => rows.push(json!({"relation":"PVC mounted","kind":"PersistentVolumeClaim","name":claim,"problem":true,"status":"Missing or unreadable"})),
                }
            }
            if s.kind == "StatefulSet" {
                let templates: Vec<String> = v["spec"]["volumeClaimTemplates"].as_array().into_iter().flatten().filter_map(|t| t["metadata"]["name"].as_str().map(str::to_owned)).collect();
                if !templates.is_empty() { names.insert("PVC templates (claims are <template>-<statefulset>-<ordinal>)", templates); }
            }
            if !cms.is_empty() { names.insert("ConfigMap", cms); }
            if !secrets.is_empty() { names.insert("Secret (names only)", secrets); }
            if let Some(sa) = spec["serviceAccountName"].as_str() { names.insert("ServiceAccount", vec![sa.to_string()]); }
            if let Some(node) = spec["nodeName"].as_str().filter(|n| valid_name(n)) {
                match self.get_object(&ctx, "Node", None, node).await {
                    Ok(n) => rows.push(self.related_row("Node", &ctx, "Node", &n)),
                    Err(e) => errors.push(json!({"relation":"Node","error":e.to_string()})),
                }
            }
        }

        match s.kind.as_str() {
            "PersistentVolumeClaim" | "ConfigMap" | "Secret" => {
                let (pods, e) = self.list_in(&ctx, "Pod", ns.as_deref(), all.clone()).await;
                errors.extend(e);
                let users: Vec<&Value> = pods.iter().filter(|p| {
                    let (cms, secrets, pvcs) = spec_refs(&p["spec"]);
                    match s.kind.as_str() { "PersistentVolumeClaim" => pvcs.contains(&s.name), "ConfigMap" => cms.contains(&s.name), _ => secrets.contains(&s.name) }
                }).collect();
                for p in users.iter().take(ROWS_PER_RELATION) { rows.push(self.related_row("Pod using it", &ctx, "Pod", p)); }
                if s.kind == "PersistentVolumeClaim" {
                    if let Some(pv) = v["spec"]["volumeName"].as_str().filter(|n| !n.is_empty()) {
                        match self.get_object(&ctx, "PersistentVolume", None, pv).await {
                            Ok(p) => rows.push(self.related_row("bound PV", &ctx, "PersistentVolume", &p)),
                            Err(e) => errors.push(json!({"relation":"PV","error":e.to_string()})),
                        }
                    }
                }
            }
            "PersistentVolume" => {
                if let (Some(claim), Some(claim_ns)) = (v["spec"]["claimRef"]["name"].as_str(), v["spec"]["claimRef"]["namespace"].as_str()) {
                    if self.scope.allows(&ctx, Some(claim_ns)) {
                        if let Ok(pvc) = self.get_object(&ctx, "PersistentVolumeClaim", Some(claim_ns), claim).await { rows.push(self.related_row("claimed by", &ctx, "PersistentVolumeClaim", &pvc)); }
                    }
                }
            }
            "Node" => {
                let (pods, e) = self.list_in(&ctx, "Pod", None, all.clone().fields(&format!("spec.nodeName={}", s.name))).await;
                errors.extend(e);
                let mut by_status: BTreeMap<String, usize> = BTreeMap::new();
                for p in &pods { *by_status.entry(summarize("Pod", p).status).or_default() += 1; }
                let mut problems: Vec<&Value> = pods.iter().filter(|p| !summarize("Pod", p).healthy).collect();
                problems.truncate(ROWS_PER_RELATION);
                for p in problems { rows.push(self.related_row("unhealthy Pod on this Node", &ctx, "Pod", p)); }
                rows.push(json!({"relation":"Pods on this Node","total":pods.len(),"by_status":by_status}));
            }
            _ => {}
        }
        if rows.is_empty() && names.is_empty() { notes.push("No related resources found through owners, selectors, routes, volumes or references.".into()); }
        Ok(json!({"resource":s,"related":rows,"referenced_names":names,"errors":errors,"notes":notes,
            "note":"Relationships found through ownerReferences, label selectors, Ingress backends, volumes and env references. Rows with resource_id can be inspected.","collected_at":jiff::Timestamp::now().to_string()}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spec_references_and_routes_are_found() {
        let spec = json!({"volumes":[{"configMap":{"name":"app-config"}},{"secret":{"secretName":"tls"}},{"persistentVolumeClaim":{"claimName":"data"}},{"projected":{"sources":[{"configMap":{"name":"extra"}}]}}],
            "containers":[{"envFrom":[{"secretRef":{"name":"db"}}],"env":[{"valueFrom":{"configMapKeyRef":{"name":"app-config"}}}]}],"imagePullSecrets":[{"name":"registry"}]});
        let (cms, secrets, pvcs) = spec_refs(&spec);
        assert_eq!(cms, ["app-config", "extra"]);
        assert_eq!(secrets, ["tls", "db", "registry"]);
        assert_eq!(pvcs, ["data"]);
        let ing = json!({"spec":{"defaultBackend":{"service":{"name":"web"}},"rules":[{"http":{"paths":[{"backend":{"service":{"name":"api"}}},{"backend":{"service":{"name":"web"}}}]}}]}});
        assert_eq!(ingress_services(&ing), ["web", "api"]);
        assert!(selects(&json!({"app":"web"}), &json!({"app":"web","tier":"fe"})));
        assert!(!selects(&json!({}), &json!({"app":"web"})), "an empty selector selects nothing here");
        assert_eq!(selector_string(&json!({"app":"web","tier":"fe"})).as_deref(), Some("app=web,tier=fe"));
    }

    #[test]
    fn facts_capture_why_without_manifest_values() {
        let pod = json!({"metadata":{},"spec":{"containers":[{"name":"api","env":[{"name":"PASSWORD","value":"hunter2"}]}]},
            "status":{"phase":"Running","conditions":[{"type":"Ready","status":"False","reason":"ContainersNotReady"}],
            "containerStatuses":[{"name":"api","ready":false,"restartCount":4,"state":{"waiting":{"reason":"CrashLoopBackOff","message":"back-off 5m0s"}},"lastState":{"terminated":{"reason":"OOMKilled","exitCode":137}}}]}});
        let f = facts("Pod", &pod, &[json!("BackOff ×12: Back-off restarting")], &["api (previous): java.lang.OutOfMemoryError".into()]);
        let text = facts_text(&f);
        assert!(text.contains("status: CrashLoopBackOff"));
        assert!(text.contains("last terminated OOMKilled exit 137"));
        assert!(text.contains("Ready=False ContainersNotReady"));
        assert!(text.contains("BackOff ×12"));
        assert!(text.contains("OutOfMemoryError"));
        assert!(!text.contains("hunter2"));
    }
}
