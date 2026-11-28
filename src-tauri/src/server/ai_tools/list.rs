use super::*;
use futures::stream;
use serde_json::Map;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ListArgs {
    kind: String,
    context: Option<String>,
    namespace: Option<String>,
    label_selector: Option<String>,
    node: Option<String>,
    status: Option<String>,
    sort_by: Option<String>,
    limit: Option<usize>,
    #[serde(default, rename = "refresh")]
    _refresh: bool,
}

pub(super) struct Row { pub status: String, pub healthy: bool, pub restarts: i64, pub columns: Map<String, Value> }

fn valid_selector(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= 512 && s.chars().all(|c| c.is_ascii_alphanumeric() || " -_./=!,()".contains(c))
}

fn age(ts: Option<&str>) -> String {
    let Some(ts) = ts.and_then(|t| t.parse::<jiff::Timestamp>().ok()) else { return "—".into() };
    let secs = (jiff::Timestamp::now().as_second() - ts.as_second()).max(0);
    match secs {
        0..=119 => format!("{secs}s"),
        120..=7199 => format!("{}m", secs / 60),
        7200..=172_799 => format!("{}h", secs / 3600),
        _ => format!("{}d", secs / 86400),
    }
}

fn int(v: &Value) -> i64 { v.as_i64().unwrap_or(0) }

pub(super) fn pod_row(v: &Value) -> Row {
    let status = &v["status"];
    let phase = status["phase"].as_str().unwrap_or("Unknown");
    let deleting = !v["metadata"]["deletionTimestamp"].is_null();
    let sidecars: Vec<&str> = v["spec"]["initContainers"].as_array().into_iter().flatten()
        .filter(|c| c["restartPolicy"] == "Always").filter_map(|c| c["name"].as_str()).collect();
    let containers = v["spec"]["containers"].as_array().map_or(0, Vec::len);
    let statuses = status["containerStatuses"].as_array().cloned().unwrap_or_default();
    let inits = status["initContainerStatuses"].as_array().cloned().unwrap_or_default();
    let ready = statuses.iter().filter(|c| c["ready"] == true).count()
        + inits.iter().filter(|c| c["ready"] == true && c["name"].as_str().is_some_and(|n| sidecars.contains(&n))).count();
    let total = containers.max(statuses.len()) + sidecars.len();
    let restarts: i64 = statuses.iter().chain(inits.iter()).map(|c| int(&c["restartCount"])).sum();

    let mut text = status["reason"].as_str().unwrap_or(phase).to_string();
    let mut initializing = false;
    for (i, c) in inits.iter().enumerate() {
        let sidecar = c["name"].as_str().is_some_and(|n| sidecars.contains(&n));
        if if sidecar { c["started"] == true } else { c["state"]["terminated"]["exitCode"] == 0 } { continue; }
        let terminated = &c["state"]["terminated"];
        text = if !terminated.is_null() {
            terminated["reason"].as_str().map(|r| format!("Init:{r}")).unwrap_or_else(|| format!("Init:ExitCode:{}", int(&terminated["exitCode"])))
        } else if let Some(reason) = c["state"]["waiting"]["reason"].as_str().filter(|r| *r != "PodInitializing") {
            format!("Init:{reason}")
        } else { format!("Init:{i}/{}", inits.len()) };
        initializing = true;
        break;
    }
    if !initializing {
        for c in statuses.iter().rev() {
            if let Some(reason) = c["state"]["waiting"]["reason"].as_str() { text = reason.into(); }
            else if let Some(reason) = c["state"]["terminated"]["reason"].as_str().filter(|_| phase != "Succeeded") { text = reason.into(); }
            else if !c["state"]["terminated"].is_null() && phase != "Succeeded" { text = format!("ExitCode:{}", int(&c["state"]["terminated"]["exitCode"])); }
        }
        if text == "Completed" && statuses.iter().any(|c| !c["state"]["running"].is_null()) {
            let ready_condition = status["conditions"].as_array().into_iter().flatten().any(|c| c["type"] == "Ready" && c["status"] == "True");
            text = if ready_condition { "Running".into() } else { "NotReady".into() };
        }
    }
    if deleting && status["reason"] == "NodeLost" { text = "Unknown".into(); }
    else if deleting && phase != "Succeeded" && phase != "Failed" { text = "Terminating".into(); }

    let healthy = matches!(text.as_str(), "Completed" | "Succeeded") || (text == "Running" && ready == total);
    let last = statuses.iter().chain(inits.iter())
        .filter_map(|c| { let t = &c["lastState"]["terminated"]; t["finishedAt"].as_str().map(|at| (at.to_string(), t["reason"].as_str().unwrap_or("Terminated").to_string())) })
        .max_by(|a, b| a.0.cmp(&b.0));
    let mut columns = Map::new();
    columns.insert("ready".into(), json!(format!("{ready}/{total}")));
    columns.insert("restarts".into(), json!(restarts));
    if let Some((at, reason)) = last { columns.insert("last_restart".into(), json!(format!("{reason} {} ago", age(Some(&at))))); }
    columns.insert("node".into(), v["spec"]["nodeName"].clone());
    Row { status: text, healthy, restarts, columns }
}

fn condition<'a>(v: &'a Value, kind: &str) -> Option<&'a Value> {
    v["status"]["conditions"].as_array()?.iter().find(|c| c["type"] == kind)
}

pub(super) fn summarize(kind: &str, v: &Value) -> Row {
    let s = &v["status"];
    let spec = &v["spec"];
    let mut columns = Map::new();
    let mut put = |k: &str, value: Value| { if !value.is_null() { columns.insert(k.into(), value); } };
    let (status, healthy): (String, bool) = match kind {
        "Pod" => return pod_row(v),
        "Deployment" | "StatefulSet" | "ReplicaSet" => {
            let desired = spec["replicas"].as_i64().unwrap_or(1);
            let ready = int(&s["readyReplicas"]);
            let updated = int(&s["updatedReplicas"]);
            put("ready", json!(format!("{ready}/{desired}")));
            if kind != "ReplicaSet" { put("up_to_date", json!(updated)); }
            if kind == "Deployment" { put("available", json!(int(&s["availableReplicas"]))); }
            let stalled = condition(v, "Progressing").is_some_and(|c| c["reason"] == "ProgressDeadlineExceeded");
            if spec["paused"] == true { ("Paused".into(), true) }
            else if desired == 0 { ("ScaledDown".into(), true) }
            else if stalled { ("ProgressDeadlineExceeded".into(), false) }
            else if ready >= desired && (kind == "ReplicaSet" || updated >= desired) { ("Ready".into(), true) }
            else if ready == 0 { ("Unavailable".into(), false) }
            else { ("Progressing".into(), false) }
        }
        "DaemonSet" => {
            let desired = int(&s["desiredNumberScheduled"]);
            let ready = int(&s["numberReady"]);
            put("ready", json!(format!("{ready}/{desired}")));
            put("up_to_date", json!(int(&s["updatedNumberScheduled"])));
            if ready >= desired { ("Ready".into(), true) } else { ("Progressing".into(), false) }
        }
        "Job" => {
            put("succeeded", json!(format!("{}/{}", int(&s["succeeded"]), spec["completions"].as_i64().unwrap_or(1))));
            if int(&s["failed"]) > 0 { put("failed", json!(int(&s["failed"]))); }
            if condition(v, "Failed").is_some_and(|c| c["status"] == "True") { ("Failed".into(), false) }
            else if condition(v, "Complete").is_some_and(|c| c["status"] == "True") { ("Complete".into(), true) }
            else if spec["suspend"] == true { ("Suspended".into(), true) }
            else { ("Running".into(), true) }
        }
        "CronJob" => {
            put("schedule", spec["schedule"].clone());
            put("active", json!(s["active"].as_array().map_or(0, Vec::len)));
            put("last_schedule", json!(age(s["lastScheduleTime"].as_str())));
            if spec["suspend"] == true { ("Suspended".into(), true) } else { ("Active".into(), true) }
        }
        "Service" => {
            put("type", spec["type"].clone());
            put("cluster_ip", spec["clusterIP"].clone());
            let ports: Vec<String> = spec["ports"].as_array().into_iter().flatten().map(|p| format!("{}/{}", p["port"], p["protocol"].as_str().unwrap_or("TCP"))).collect();
            put("ports", json!(ports.join(",")));
            ("Active".into(), true)
        }
        "Ingress" => {
            put("class", spec["ingressClassName"].clone());
            let hosts: Vec<&str> = spec["rules"].as_array().into_iter().flatten().filter_map(|r| r["host"].as_str()).collect();
            put("hosts", json!(hosts.join(",")));
            ("Active".into(), true)
        }
        "PersistentVolumeClaim" => {
            put("capacity", s["capacity"]["storage"].clone());
            put("storage_class", spec["storageClassName"].clone());
            put("volume", spec["volumeName"].clone());
            let phase = s["phase"].as_str().unwrap_or("Unknown");
            (phase.into(), phase == "Bound")
        }
        "PersistentVolume" => {
            put("capacity", spec["capacity"]["storage"].clone());
            put("storage_class", spec["storageClassName"].clone());
            if let Some(claim) = spec["claimRef"]["name"].as_str() { put("claim", json!(format!("{}/{claim}", spec["claimRef"]["namespace"].as_str().unwrap_or("")))); }
            let phase = s["phase"].as_str().unwrap_or("Unknown");
            (phase.into(), matches!(phase, "Bound" | "Available"))
        }
        "Node" => {
            let ready = condition(v, "Ready").is_some_and(|c| c["status"] == "True");
            let roles: Vec<&str> = v["metadata"]["labels"].as_object().into_iter().flatten()
                .filter_map(|(k, _)| k.strip_prefix("node-role.kubernetes.io/")).collect();
            put("roles", json!(roles.join(",")));
            put("version", s["nodeInfo"]["kubeletVersion"].clone());
            put("cpu_allocatable", s["allocatable"]["cpu"].clone());
            put("memory_allocatable", s["allocatable"]["memory"].clone());
            let taints = spec["taints"].as_array().map_or(0, Vec::len);
            if taints > 0 { put("taints", json!(taints)); }
            let pressure: Vec<&str> = s["conditions"].as_array().into_iter().flatten()
                .filter(|c| c["type"] != "Ready" && c["status"] == "True").filter_map(|c| c["type"].as_str()).collect();
            if !pressure.is_empty() { put("conditions", json!(pressure.join(","))); }
            let mut text = if ready { "Ready".to_string() } else { "NotReady".to_string() };
            if spec["unschedulable"] == true { text.push_str(",SchedulingDisabled"); }
            (text, ready && pressure.is_empty())
        }
        "Namespace" => { let phase = s["phase"].as_str().unwrap_or("Active"); (phase.into(), phase == "Active") }
        "EndpointSlice" => {
            let endpoints = v["endpoints"].as_array().cloned().unwrap_or_default();
            let ready = endpoints.iter().filter(|e| e["conditions"]["ready"] != false).count();
            put("ready_endpoints", json!(format!("{ready}/{}", endpoints.len())));
            put("service", v["metadata"]["labels"]["kubernetes.io/service-name"].clone());
            if endpoints.is_empty() || ready > 0 { ("Active".into(), !endpoints.is_empty()) } else { ("NoReadyEndpoints".into(), false) }
        }
        "PodDisruptionBudget" => {
            put("allowed_disruptions", s["disruptionsAllowed"].clone());
            put("healthy", json!(format!("{}/{}", int(&s["currentHealthy"]), int(&s["desiredHealthy"]))));
            let blocked = int(&s["disruptionsAllowed"]) == 0;
            (if blocked { "Blocking".into() } else { "Allowing".into() }, true)
        }
        "StorageClass" => { put("provisioner", v["provisioner"].clone()); ("Active".into(), true) }
        "VolumeAttachment" => {
            put("node", spec["nodeName"].clone());
            let attached = s["attached"] == true;
            (if attached { "Attached".into() } else { "Detached".into() }, attached)
        }
        _ => ("—".into(), true),
    };
    Row { status, healthy, restarts: 0, columns }
}

pub(super) struct Fetched { pub objects: Vec<(String, Value)>, pub errors: Vec<Value>, pub truncated: bool }

impl Reader {
    pub(super) async fn fetch(&self, g: &Gvp, context: Option<&str>, namespace: Option<&str>, lp: ListParams, metadata_only: bool) -> Fetched {
        let contexts = context.map(|c| vec![c.to_string()]).unwrap_or_else(|| self.scope.contexts.clone());
        let namespaces: Vec<Option<String>> = if !g.namespaced { vec![None] } else if let Some(n) = namespace { vec![Some(n.to_string())] } else if self.scope.namespaces.is_empty() { vec![None] } else { self.scope.namespaces.iter().cloned().map(Some).collect() };
        let combinations: Vec<_> = contexts.into_iter().flat_map(|ctx| namespaces.iter().cloned().map(move |ns| (ctx.clone(), ns))).collect();
        let total_scopes = combinations.len();
        let pages = self.limits.search_pages;
        let state = self.state.clone();
        let mut pending = stream::iter(combinations.into_iter().map(|(ctx, ns)| {
            let state = state.clone(); let lp = lp.clone();
            let scoped = Gvp { ns: ns.clone(), ..g.clone() };
            async move {
                let result: Result<(Vec<Value>, bool)> = tokio::time::timeout(Duration::from_secs(15), async {
                    let client = state.client(&ctx).await.map_err(|_| anyhow!("Could not authenticate or connect to this context."))?;
                    let api = scoped.api(client);
                    let mut items = Vec::new();
                    let mut lp = lp;
                    for page in 0..pages {
                        let next = if metadata_only {
                            let list = api.list_metadata(&lp).await.map_err(kube_error)?;
                            items.extend(list.items.into_iter().map(|i| json!({"metadata":i.metadata})));
                            list.metadata.continue_
                        } else {
                            let list = api.list(&lp).await.map_err(kube_error)?;
                            for item in list.items { items.push(serde_json::to_value(item)?); }
                            list.metadata.continue_
                        };
                        let next = next.unwrap_or_default();
                        if next.is_empty() { return Ok((items, false)); }
                        if page + 1 == pages { return Ok((items, true)); }
                        lp = lp.continue_token(&next);
                    }
                    Ok((items, false))
                }).await.unwrap_or_else(|_| Err(anyhow!("Listing timed out; this scope is incomplete.")));
                (ctx, ns, result)
            }
        })).buffer_unordered(4);

        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        let mut objects = Vec::new(); let mut errors = Vec::new(); let mut truncated = false; let mut completed = 0;
        while let Ok(Some((ctx, ns, result))) = tokio::time::timeout_at(deadline, pending.next()).await {
            completed += 1;
            match result {
                Ok((items, more)) => {
                    truncated |= more;
                    for item in items {
                        if ns.is_some() && item["metadata"]["namespace"].as_str() != ns.as_deref() { continue; }
                        objects.push((ctx.clone(), item));
                    }
                }
                Err(e) => errors.push(json!({"context":ctx,"namespace":ns,"error":e.to_string()})),
            }
        }
        if completed < total_scopes { truncated = true; errors.push(json!({"error":"List time budget reached; some contexts/namespaces were not listed."})); }
        Fetched { objects, errors, truncated }
    }

    pub(super) async fn list(&mut self, a: ListArgs) -> Result<Value> {
        let g = resource(&a.kind, None)?;
        ensure!(a.context.as_ref().is_none_or(|c| self.scope.contexts.contains(c)), "Context is outside the selected scope.");
        ensure!(a.namespace.as_deref().is_none_or(valid_name), "Invalid namespace.");
        ensure!(a.namespace.as_ref().is_none_or(|n| self.scope.namespaces.is_empty() || self.scope.namespaces.contains(n)), "Namespace is outside the selected scope.");
        ensure!(g.namespaced || a.namespace.is_none(), "This kind is cluster-scoped; omit namespace.");
        ensure!(a.label_selector.as_deref().is_none_or(valid_selector), "Invalid label_selector. Use Kubernetes selector syntax, e.g. app=web,tier!=cache.");
        ensure!(a.node.is_none() || a.kind == "Pod", "node filters Pods only.");
        ensure!(a.node.as_deref().is_none_or(valid_name), "Invalid node name.");
        ensure!(a.status.as_ref().is_none_or(|s| !s.is_empty() && s.len() <= 64 && !s.chars().any(char::is_control)), "Invalid status filter.");
        let sort = a.sort_by.as_deref().unwrap_or("status");
        ensure!(["name", "age", "restarts", "status"].contains(&sort), "sort_by must be name, age, restarts or status.");
        let cap = self.limits.list_rows;
        let limit = a.limit.unwrap_or(cap.min(50)).clamp(1, cap);

        let metadata_only = matches!(a.kind.as_str(), "Secret" | "ConfigMap");
        let mut lp = ListParams::default().limit(500);
        if let Some(sel) = &a.label_selector { lp = lp.labels(sel); }
        if let Some(node) = &a.node { lp = lp.fields(&format!("spec.nodeName={node}")); }
        let Fetched { objects, errors, truncated } = self.fetch(&g, a.context.as_deref(), a.namespace.as_deref(), lp, metadata_only).await;
        let scanned = objects.len();

        let filter = a.status.as_deref().map(str::to_ascii_lowercase);
        let mut rows: Vec<(String, Value, Row)> = objects.into_iter().map(|(ctx, v)| { let row = summarize(&a.kind, &v); (ctx, v, row) })
            .filter(|(_, _, row)| match filter.as_deref() {
                None => true,
                Some("problems") => !row.healthy,
                Some(f) => match f.strip_prefix('!') { Some(not) => !row.status.to_ascii_lowercase().contains(not), None => row.status.to_ascii_lowercase().contains(f) },
            })
            .collect();
        let mut by_status: BTreeMap<String, usize> = BTreeMap::new();
        for (_, _, row) in &rows { *by_status.entry(row.status.clone()).or_default() += 1; }
        let total = rows.len();
        let created = |v: &Value| v["metadata"]["creationTimestamp"].as_str().unwrap_or("").to_string();
        let name = |ctx: &str, v: &Value| (ctx.to_string(), v["metadata"]["namespace"].as_str().unwrap_or("").to_string(), v["metadata"]["name"].as_str().unwrap_or("").to_string());
        match sort {
            "name" => rows.sort_by_key(|r| name(&r.0, &r.1)),
            "age" => rows.sort_by_key(|r| created(&r.1)),
            "restarts" => rows.sort_by(|a, b| b.2.restarts.cmp(&a.2.restarts).then_with(|| name(&a.0, &a.1).cmp(&name(&b.0, &b.1)))),
            _ => rows.sort_by(|a, b| a.2.healthy.cmp(&b.2.healthy).then_with(|| b.2.restarts.cmp(&a.2.restarts)).then_with(|| name(&a.0, &a.1).cmp(&name(&b.0, &b.1)))),
        }

        let multi_context = self.scope.contexts.len() > 1;
        let mut out = Vec::new(); let mut unreferenced = 0;
        for (ctx, v, row) in rows.into_iter().take(limit) {
            let meta: k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta = serde_json::from_value(v["metadata"].clone()).unwrap_or_default();
            let mut item = Map::new();
            match self.register(&ctx, &a.kind, &meta) {
                Ok(source) => { item.insert("resource_id".into(), json!(source.id)); }
                Err(_) => unreferenced += 1,
            }
            if multi_context { item.insert("context".into(), json!(ctx)); }
            if let Some(ns) = &meta.namespace { item.insert("namespace".into(), json!(ns)); }
            item.insert("name".into(), json!(meta.name));
            item.insert("status".into(), json!(row.status));
            if !row.healthy { item.insert("problem".into(), json!(true)); }
            item.extend(row.columns);
            item.insert("age".into(), json!(age(meta.creation_timestamp.as_ref().map(|t| t.0.to_string()).as_deref())));
            out.push(Value::Object(item));
        }
        let mut note = format!("Compact table, not manifests. Rows sorted by {sort}; problem rows have problem=true. Use inspect_resource with a resource_id for details.");
        if total > out.len() { note.push_str(&format!(" {} more rows match: narrow with namespace, label_selector or status, or raise limit (max {cap}).", total - out.len())); }
        if unreferenced > 0 { note.push_str(&format!(" {unreferenced} rows have no resource_id: the reference limit for this investigation is reached.")); }
        if metadata_only { note.push_str(" Secret and ConfigMap contents are never read."); }
        Ok(json!({"kind":a.kind,"rows":out,"total":total,"returned":out.len().min(total),"by_status":by_status,"scanned":scanned,
            "truncated":truncated,"errors":errors,"note":note,"collected_at":jiff::Timestamp::now().to_string()}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pod_status_matches_kubectl_for_common_failures() {
        let crash = json!({"metadata":{},"spec":{"containers":[{"name":"app"},{"name":"proxy"}]},"status":{"phase":"Running","containerStatuses":[
            {"name":"app","ready":false,"restartCount":5,"state":{"waiting":{"reason":"CrashLoopBackOff"}},"lastState":{"terminated":{"reason":"OOMKilled","finishedAt":"2026-01-01T00:00:00Z"}}},
            {"name":"proxy","ready":true,"restartCount":0,"state":{"running":{}}}]}});
        let row = pod_row(&crash);
        assert_eq!((row.status.as_str(), row.healthy, row.restarts), ("CrashLoopBackOff", false, 5));
        assert_eq!(row.columns["ready"], "1/2");
        assert!(row.columns["last_restart"].as_str().unwrap().starts_with("OOMKilled"));

        let init = json!({"metadata":{},"spec":{"initContainers":[{"name":"migrate"},{"name":"mesh","restartPolicy":"Always"}],"containers":[{"name":"app"}]},
            "status":{"phase":"Pending","initContainerStatuses":[{"name":"migrate","state":{"waiting":{"reason":"ImagePullBackOff"}}},{"name":"mesh","started":false}]}});
        assert_eq!(pod_row(&init).status, "Init:ImagePullBackOff");

        let sidecar = json!({"metadata":{},"spec":{"initContainers":[{"name":"mesh","restartPolicy":"Always"}],"containers":[{"name":"app"}]},
            "status":{"phase":"Running","conditions":[{"type":"Ready","status":"True"}],"initContainerStatuses":[{"name":"mesh","started":true,"ready":true}],"containerStatuses":[{"name":"app","ready":true,"state":{"running":{}}}]}});
        let row = pod_row(&sidecar);
        assert_eq!((row.status.as_str(), row.healthy), ("Running", true));
        assert_eq!(row.columns["ready"], "2/2");

        let deleting = json!({"metadata":{"deletionTimestamp":"2026-01-01T00:00:00Z"},"spec":{"containers":[{"name":"app"}]},"status":{"phase":"Running"}});
        assert_eq!(pod_row(&deleting).status, "Terminating");
        let done = json!({"metadata":{},"spec":{"containers":[{"name":"job"}]},"status":{"phase":"Succeeded","containerStatuses":[{"name":"job","state":{"terminated":{"reason":"Completed","exitCode":0}}}]}});
        assert!(pod_row(&done).healthy);
    }

    #[test]
    fn workload_and_node_rows_flag_what_needs_attention() {
        let rollout = json!({"spec":{"replicas":3},"status":{"readyReplicas":1,"updatedReplicas":3,"availableReplicas":1}});
        let row = summarize("Deployment", &rollout);
        assert_eq!((row.status.as_str(), row.healthy), ("Progressing", false));
        assert_eq!(row.columns["ready"], "1/3");
        let stalled = json!({"spec":{"replicas":2},"status":{"readyReplicas":1,"updatedReplicas":1,"conditions":[{"type":"Progressing","status":"False","reason":"ProgressDeadlineExceeded"}]}});
        assert_eq!(summarize("Deployment", &stalled).status, "ProgressDeadlineExceeded");
        let node = json!({"metadata":{"labels":{"node-role.kubernetes.io/worker":""}},"spec":{"unschedulable":true},"status":{"allocatable":{"cpu":"8","memory":"32Gi"},
            "conditions":[{"type":"Ready","status":"True"},{"type":"MemoryPressure","status":"True"}]}});
        let row = summarize("Node", &node);
        assert_eq!(row.status, "Ready,SchedulingDisabled");
        assert!(!row.healthy);
        assert_eq!(row.columns["conditions"], "MemoryPressure");
        assert_eq!(row.columns["roles"], "worker");
        let pvc = json!({"spec":{"storageClassName":"fast"},"status":{"phase":"Pending"}});
        assert!(!summarize("PersistentVolumeClaim", &pvc).healthy);
        let failed = json!({"spec":{"completions":1},"status":{"failed":3,"conditions":[{"type":"Failed","status":"True"}]}});
        assert_eq!(summarize("Job", &failed).status, "Failed");
    }

    #[test]
    fn selectors_are_restricted_to_kubernetes_syntax() {
        assert!(valid_selector("app=web,tier!=cache"));
        assert!(valid_selector("env in (prod,stage)"));
        assert!(!valid_selector(""));
        assert!(!valid_selector("app=web&watch=true"));
        assert!(!valid_selector("app=web\nx"));
    }
}
