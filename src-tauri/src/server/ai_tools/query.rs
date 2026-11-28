use super::*;
use futures::stream;
use rusqlite::{hooks::{AuthAction, AuthContext, Authorization}, types::Value as Sql, Connection};
use std::sync::{atomic::{AtomicBool, Ordering}, Arc};
use std::time::Instant;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct QueryArgs {
    sql: String,
    #[serde(default, rename = "refresh")]
    _refresh: bool,
}

struct Table { name: &'static str, columns: &'static [(&'static str, &'static str, &'static str)], source: &'static [&'static str] }

const TABLES: &[Table] = &[
    Table { name: "nodes", source: &["Node", "Pod"], columns: &[
        ("context", "TEXT", ""), ("name", "TEXT", ""), ("ready", "INTEGER", "1 if Ready"), ("schedulable", "INTEGER", "0 if cordoned"),
        ("roles", "TEXT", "comma-separated"), ("zone", "TEXT", "topology.kubernetes.io/zone"), ("region", "TEXT", "topology.kubernetes.io/region"),
        ("instance_type", "TEXT", "node.kubernetes.io/instance-type"), ("kubelet_version", "TEXT", ""), ("os_image", "TEXT", ""),
        ("cpu_capacity_m", "INTEGER", "millicores"), ("cpu_allocatable_m", "INTEGER", "millicores"), ("memory_capacity_bytes", "INTEGER", ""),
        ("memory_allocatable_bytes", "INTEGER", ""), ("pods_allocatable", "INTEGER", ""), ("gpu_allocatable", "INTEGER", "nvidia.com/gpu"),
        ("pods", "INTEGER", "non-terminated Pods on the node"), ("cpu_requests_m", "INTEGER", "sum over non-terminated Pods"), ("memory_requests_bytes", "INTEGER", "sum over non-terminated Pods"),
        ("created", "TEXT", "RFC 3339")] },
    Table { name: "node_labels", source: &["Node"], columns: &[("context", "TEXT", ""), ("node", "TEXT", ""), ("key", "TEXT", ""), ("value", "TEXT", "")] },
    Table { name: "node_taints", source: &["Node"], columns: &[("context", "TEXT", ""), ("node", "TEXT", ""), ("key", "TEXT", ""), ("value", "TEXT", ""), ("effect", "TEXT", "")] },
    Table { name: "pods", source: &["Pod"], columns: &[
        ("context", "TEXT", ""), ("namespace", "TEXT", ""), ("name", "TEXT", ""), ("phase", "TEXT", ""), ("status", "TEXT", "kubectl STATUS"),
        ("ready", "INTEGER", "1 if all containers ready"), ("restarts", "INTEGER", ""), ("node", "TEXT", ""), ("owner_kind", "TEXT", "Deployment for ReplicaSet Pods"),
        ("owner_name", "TEXT", ""), ("qos", "TEXT", ""), ("priority_class", "TEXT", ""), ("cpu_requests_m", "INTEGER", ""), ("cpu_limits_m", "INTEGER", "NULL if any container has no limit"),
        ("memory_requests_bytes", "INTEGER", ""), ("memory_limits_bytes", "INTEGER", "NULL if any container has no limit"), ("last_restart_reason", "TEXT", ""),
        ("terminated", "INTEGER", "1 for Succeeded/Failed Pods (they hold no resources)"), ("created", "TEXT", "")] },
    Table { name: "pod_labels", source: &["Pod"], columns: &[("context", "TEXT", ""), ("namespace", "TEXT", ""), ("pod", "TEXT", ""), ("key", "TEXT", ""), ("value", "TEXT", "")] },
    Table { name: "containers", source: &["Pod"], columns: &[
        ("context", "TEXT", ""), ("namespace", "TEXT", ""), ("pod", "TEXT", ""), ("name", "TEXT", ""), ("image", "TEXT", ""), ("init", "INTEGER", "1 for init containers"),
        ("sidecar", "INTEGER", "native sidecar"), ("ready", "INTEGER", ""), ("restarts", "INTEGER", ""), ("state", "TEXT", "running/waiting/terminated"), ("reason", "TEXT", ""),
        ("cpu_requests_m", "INTEGER", ""), ("cpu_limits_m", "INTEGER", "NULL if unset"), ("memory_requests_bytes", "INTEGER", ""), ("memory_limits_bytes", "INTEGER", "NULL if unset")] },
    Table { name: "workloads", source: &["Deployment", "StatefulSet", "DaemonSet"], columns: &[
        ("context", "TEXT", ""), ("namespace", "TEXT", ""), ("kind", "TEXT", "Deployment/StatefulSet/DaemonSet"), ("name", "TEXT", ""), ("desired", "INTEGER", ""),
        ("ready", "INTEGER", ""), ("updated", "INTEGER", ""), ("status", "TEXT", ""), ("images", "TEXT", "comma-separated"), ("created", "TEXT", "")] },
    Table { name: "services", source: &["Service"], columns: &[("context", "TEXT", ""), ("namespace", "TEXT", ""), ("name", "TEXT", ""), ("type", "TEXT", ""), ("cluster_ip", "TEXT", ""), ("ports", "TEXT", ""), ("selector", "TEXT", "")] },
    Table { name: "pvcs", source: &["PersistentVolumeClaim"], columns: &[("context", "TEXT", ""), ("namespace", "TEXT", ""), ("name", "TEXT", ""), ("phase", "TEXT", ""), ("storage_class", "TEXT", ""), ("capacity_bytes", "INTEGER", ""), ("requested_bytes", "INTEGER", ""), ("volume", "TEXT", "")] },
    Table { name: "pvs", source: &["PersistentVolume"], columns: &[("context", "TEXT", ""), ("name", "TEXT", ""), ("phase", "TEXT", ""), ("storage_class", "TEXT", ""), ("capacity_bytes", "INTEGER", ""), ("claim_namespace", "TEXT", ""), ("claim_name", "TEXT", ""), ("reclaim_policy", "TEXT", "")] },
    Table { name: "namespaces", source: &["Namespace"], columns: &[("context", "TEXT", ""), ("name", "TEXT", ""), ("phase", "TEXT", ""), ("created", "TEXT", "")] },
    Table { name: "namespace_labels", source: &["Namespace"], columns: &[("context", "TEXT", ""), ("namespace", "TEXT", ""), ("key", "TEXT", ""), ("value", "TEXT", "")] },
    Table { name: "pod_usage", source: &["PodMetrics"], columns: &[("context", "TEXT", ""), ("namespace", "TEXT", ""), ("pod", "TEXT", ""), ("cpu_m", "INTEGER", "current usage, metrics-server"), ("memory_bytes", "INTEGER", "")] },
    Table { name: "node_usage", source: &["NodeMetrics"], columns: &[("context", "TEXT", ""), ("node", "TEXT", ""), ("cpu_m", "INTEGER", "current usage, metrics-server"), ("memory_bytes", "INTEGER", "")] },
];

pub(super) fn quantity(q: &Value) -> Option<f64> {
    if let Some(n) = q.as_f64() { return Some(n); }
    let s = q.as_str()?.trim();
    let split = s.find(|c: char| c.is_ascii_alphabetic() && c != 'e' && c != 'E').unwrap_or(s.len());
    let (number, suffix) = s.split_at(split);
    let n: f64 = number.parse().ok()?;
    let factor = match suffix {
        "" => 1.0, "n" => 1e-9, "u" => 1e-6, "m" => 1e-3, "k" => 1e3, "M" => 1e6, "G" => 1e9, "T" => 1e12, "P" => 1e15, "E" => 1e18,
        "Ki" => 1024.0, "Mi" => 1024f64.powi(2), "Gi" => 1024f64.powi(3), "Ti" => 1024f64.powi(4), "Pi" => 1024f64.powi(5), "Ei" => 1024f64.powi(6),
        _ => return None,
    };
    Some(n * factor)
}
fn milli(q: &Value) -> Sql { quantity(q).map_or(Sql::Null, |n| Sql::Integer((n * 1000.0).round() as i64)) }
fn whole(q: &Value) -> Sql { quantity(q).map_or(Sql::Null, |n| Sql::Integer(n.round() as i64)) }
fn text(v: &Value) -> Sql { v.as_str().map_or(Sql::Null, |s| Sql::Text(s.to_string())) }
fn int(v: i64) -> Sql { Sql::Integer(v) }
fn flag(b: bool) -> Sql { Sql::Integer(i64::from(b)) }

fn container_sum(containers: &[&Value], which: &str, resource: &str, strict: bool) -> Option<f64> {
    let mut total = 0.0;
    for c in containers {
        match quantity(&c["resources"][which][resource]) { Some(n) => total += n, None if strict => return None, None => {} }
    }
    Some(total)
}

type Rows = BTreeMap<&'static str, Vec<Vec<Sql>>>;

fn pod_rows(ctx: &str, v: &Value, rows: &mut Rows) {
    let m = &v["metadata"];
    let ns = m["namespace"].as_str().unwrap_or_default();
    let name = m["name"].as_str().unwrap_or_default();
    let row = super::list::pod_row(v);
    let phase = v["status"]["phase"].as_str().unwrap_or("Unknown");
    let running: Vec<&Value> = v["spec"]["containers"].as_array().into_iter().flatten()
        .chain(v["spec"]["initContainers"].as_array().into_iter().flatten().filter(|c| c["restartPolicy"] == "Always")).collect();
    let owner = podowner(v);
    let (cpu_req, mem_req) = (container_sum(&running, "requests", "cpu", false), container_sum(&running, "requests", "memory", false));
    let (cpu_lim, mem_lim) = (container_sum(&running, "limits", "cpu", true), container_sum(&running, "limits", "memory", true));
    let last = row.columns.get("last_restart").and_then(Value::as_str).and_then(|s| s.split(' ').next()).map(str::to_owned);
    rows.entry("pods").or_default().push(vec![
        text(&json!(ctx)), text(&json!(ns)), text(&json!(name)), text(&json!(phase)), text(&json!(row.status)), flag(row.healthy && row.status == "Running"),
        int(row.restarts), text(&v["spec"]["nodeName"]), owner.0.map_or(Sql::Null, Sql::Text), owner.1.map_or(Sql::Null, Sql::Text),
        text(&v["status"]["qosClass"]), text(&v["spec"]["priorityClassName"]),
        cpu_req.map_or(Sql::Null, |n| int((n * 1000.0).round() as i64)), cpu_lim.map_or(Sql::Null, |n| int((n * 1000.0).round() as i64)),
        mem_req.map_or(Sql::Null, |n| int(n.round() as i64)), mem_lim.map_or(Sql::Null, |n| int(n.round() as i64)),
        last.map_or(Sql::Null, Sql::Text), flag(matches!(phase, "Succeeded" | "Failed")), text(&m["creationTimestamp"])]);
    for (k, val) in m["labels"].as_object().into_iter().flatten() {
        rows.entry("pod_labels").or_default().push(vec![text(&json!(ctx)), text(&json!(ns)), text(&json!(name)), Sql::Text(k.clone()), text(val)]);
    }
    let statuses: Vec<&Value> = v["status"]["containerStatuses"].as_array().into_iter().flatten().chain(v["status"]["initContainerStatuses"].as_array().into_iter().flatten()).collect();
    for (init, list) in [(false, &v["spec"]["containers"]), (true, &v["spec"]["initContainers"])] {
        for c in list.as_array().into_iter().flatten() {
            let st = statuses.iter().find(|s| s["name"] == c["name"]).copied().unwrap_or(&Value::Null);
            let (state, reason) = st["state"].as_object().and_then(|o| o.iter().next()).map(|(k, s)| (Some(k.clone()), s["reason"].as_str().map(str::to_owned))).unwrap_or((None, None));
            rows.entry("containers").or_default().push(vec![
                text(&json!(ctx)), text(&json!(ns)), text(&json!(name)), text(&c["name"]), text(&c["image"]), flag(init), flag(init && c["restartPolicy"] == "Always"),
                flag(st["ready"] == true), int(st["restartCount"].as_i64().unwrap_or(0)), state.map_or(Sql::Null, Sql::Text), reason.map_or(Sql::Null, Sql::Text),
                milli(&c["resources"]["requests"]["cpu"]), milli(&c["resources"]["limits"]["cpu"]), whole(&c["resources"]["requests"]["memory"]), whole(&c["resources"]["limits"]["memory"])]);
        }
    }
}

fn podowner(v: &Value) -> (Option<String>, Option<String>) {
    let Some(o) = v["metadata"]["ownerReferences"].as_array().into_iter().flatten().find(|o| o["controller"] == true) else { return (None, None) };
    let (kind, name) = (o["kind"].as_str().unwrap_or_default(), o["name"].as_str().unwrap_or_default());
    if kind == "ReplicaSet" {
        if let Some(hash) = v["metadata"]["labels"]["pod-template-hash"].as_str() {
            if let Some(deploy) = name.strip_suffix(&format!("-{hash}")) { return (Some("Deployment".into()), Some(deploy.into())); }
        }
    }
    (Some(kind.into()), Some(name.into()))
}

fn other_rows(kind: &str, ctx: &str, v: &Value, rows: &mut Rows) {
    let m = &v["metadata"];
    let (c, ns, name) = (text(&json!(ctx)), text(&m["namespace"]), text(&m["name"]));
    let s = &v["status"];
    let spec = &v["spec"];
    match kind {
        "Node" => {
            let labels = &m["labels"];
            let row = super::list::summarize("Node", v);
            let roles: Vec<&str> = labels.as_object().into_iter().flatten().filter_map(|(k, _)| k.strip_prefix("node-role.kubernetes.io/")).collect();
            rows.entry("nodes").or_default().push(vec![c.clone(), name.clone(), flag(row.status.starts_with("Ready")), flag(spec["unschedulable"] != true), Sql::Text(roles.join(",")),
                text(&labels["topology.kubernetes.io/zone"]), text(&labels["topology.kubernetes.io/region"]), text(&labels["node.kubernetes.io/instance-type"]),
                text(&s["nodeInfo"]["kubeletVersion"]), text(&s["nodeInfo"]["osImage"]), milli(&s["capacity"]["cpu"]), milli(&s["allocatable"]["cpu"]),
                whole(&s["capacity"]["memory"]), whole(&s["allocatable"]["memory"]), whole(&s["allocatable"]["pods"]), whole(&s["allocatable"]["nvidia.com/gpu"]),
                int(0), int(0), int(0), text(&m["creationTimestamp"])]);
            for (k, val) in labels.as_object().into_iter().flatten() { rows.entry("node_labels").or_default().push(vec![c.clone(), name.clone(), Sql::Text(k.clone()), text(val)]); }
            for t in spec["taints"].as_array().into_iter().flatten() { rows.entry("node_taints").or_default().push(vec![c.clone(), name.clone(), text(&t["key"]), text(&t["value"]), text(&t["effect"])]); }
        }
        "Deployment" | "StatefulSet" | "DaemonSet" => {
            let row = super::list::summarize(kind, v);
            let (desired, ready, updated) = if kind == "DaemonSet" { (s["desiredNumberScheduled"].as_i64(), s["numberReady"].as_i64(), s["updatedNumberScheduled"].as_i64()) }
                else { (Some(spec["replicas"].as_i64().unwrap_or(1)), s["readyReplicas"].as_i64(), s["updatedReplicas"].as_i64()) };
            let images: Vec<&str> = spec["template"]["spec"]["containers"].as_array().into_iter().flatten().filter_map(|c| c["image"].as_str()).collect();
            rows.entry("workloads").or_default().push(vec![c, ns, Sql::Text(kind.into()), name, int(desired.unwrap_or(0)), int(ready.unwrap_or(0)), int(updated.unwrap_or(0)), Sql::Text(row.status), Sql::Text(images.join(",")), text(&m["creationTimestamp"])]);
        }
        "Service" => {
            let ports: Vec<String> = spec["ports"].as_array().into_iter().flatten().map(|p| format!("{}/{}", p["port"], p["protocol"].as_str().unwrap_or("TCP"))).collect();
            let selector: Vec<String> = spec["selector"].as_object().into_iter().flatten().map(|(k, v)| format!("{k}={}", v.as_str().unwrap_or_default())).collect();
            rows.entry("services").or_default().push(vec![c, ns, name, text(&spec["type"]), text(&spec["clusterIP"]), Sql::Text(ports.join(",")), Sql::Text(selector.join(","))]);
        }
        "PersistentVolumeClaim" => rows.entry("pvcs").or_default().push(vec![c, ns, name, text(&s["phase"]), text(&spec["storageClassName"]), whole(&s["capacity"]["storage"]), whole(&spec["resources"]["requests"]["storage"]), text(&spec["volumeName"])]),
        "PersistentVolume" => rows.entry("pvs").or_default().push(vec![c, name, text(&s["phase"]), text(&spec["storageClassName"]), whole(&spec["capacity"]["storage"]), text(&spec["claimRef"]["namespace"]), text(&spec["claimRef"]["name"]), text(&spec["persistentVolumeReclaimPolicy"])]),
        "Namespace" => {
            rows.entry("namespaces").or_default().push(vec![c.clone(), name.clone(), text(&s["phase"]), text(&m["creationTimestamp"])]);
            for (k, val) in m["labels"].as_object().into_iter().flatten() { rows.entry("namespace_labels").or_default().push(vec![c.clone(), name.clone(), Sql::Text(k.clone()), text(val)]); }
        }
        "PodMetrics" => {
            let containers: Vec<&Value> = v["containers"].as_array().into_iter().flatten().collect();
            let cpu: f64 = containers.iter().filter_map(|c| quantity(&c["usage"]["cpu"])).sum();
            let mem: f64 = containers.iter().filter_map(|c| quantity(&c["usage"]["memory"])).sum();
            rows.entry("pod_usage").or_default().push(vec![c, ns, name, int((cpu * 1000.0).round() as i64), int(mem.round() as i64)]);
        }
        "NodeMetrics" => rows.entry("node_usage").or_default().push(vec![c, name, milli(&v["usage"]["cpu"]), whole(&v["usage"]["memory"])]),
        _ => {}
    }
}

#[derive(Default)]
pub(super) struct Snapshot { at: Option<Instant>, built: BTreeMap<&'static str, (usize, bool)>, rows: Rows, errors: Vec<Value>, sources: std::collections::BTreeSet<&'static str> }

fn source_gvp(kind: &str) -> Gvp {
    match kind {
        "PodMetrics" => Gvp { group: "metrics.k8s.io".into(), version: "v1beta1".into(), kind: "PodMetrics".into(), plural: "pods".into(), namespaced: true, ns: None },
        "NodeMetrics" => Gvp { group: "metrics.k8s.io".into(), version: "v1beta1".into(), kind: "NodeMetrics".into(), plural: "nodes".into(), namespaced: false, ns: None },
        k => resource(k, None).expect("snapshot kinds are allowed"),
    }
}

fn tables_in(sql: &str) -> Vec<&'static Table> {
    let lower = sql.to_ascii_lowercase();
    let words: std::collections::BTreeSet<&str> = lower.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).collect();
    TABLES.iter().filter(|t| words.contains(t.name)).collect()
}

impl Reader {
    async fn snapshot_kind(&self, kind: &'static str) -> (Rows, usize, bool, Vec<Value>) {
        let g = source_gvp(kind);
        let contexts = self.scope.contexts.clone();
        let namespaces: Vec<Option<String>> = if !g.namespaced || self.scope.namespaces.is_empty() { vec![None] } else { self.scope.namespaces.iter().cloned().map(Some).collect() };
        let combinations: Vec<_> = contexts.into_iter().flat_map(|ctx| namespaces.iter().cloned().map(move |ns| (ctx.clone(), ns))).collect();
        let state = self.state.clone();
        let results = stream::iter(combinations.into_iter().map(|(ctx, ns)| {
            let state = state.clone(); let scoped = Gvp { ns: ns.clone(), ..g.clone() };
            async move {
                let result: Result<(Rows, usize, bool)> = tokio::time::timeout(Duration::from_secs(60), async {
                    let client = state.client(&ctx).await.map_err(|_| anyhow!("Could not authenticate or connect to this context."))?;
                    let api = scoped.api(client);
                    let mut rows = Rows::new(); let mut count = 0; let mut lp = ListParams::default().limit(500);
                    for _ in 0..60 {
                        let list = api.list(&lp).await.map_err(kube_error)?;
                        for item in list.items {
                            let v = serde_json::to_value(item)?;
                            if ns.is_some() && v["metadata"]["namespace"].as_str() != ns.as_deref() { continue; }
                            count += 1;
                            if kind == "Pod" { pod_rows(&ctx, &v, &mut rows) } else { other_rows(kind, &ctx, &v, &mut rows) }
                        }
                        let next = list.metadata.continue_.unwrap_or_default();
                        if next.is_empty() { return Ok((rows, count, true)); }
                        lp = lp.continue_token(&next);
                    }
                    Ok((rows, count, false))
                }).await.unwrap_or_else(|_| Err(anyhow!("Snapshot listing timed out.")));
                (ctx, ns, result)
            }
        })).buffer_unordered(4).collect::<Vec<_>>().await;
        let mut rows = Rows::new(); let mut count = 0; let mut complete = true; let mut errors = Vec::new();
        for (ctx, ns, result) in results {
            match result {
                Ok((r, n, done)) => { count += n; complete &= done; for (t, mut list) in r { rows.entry(t).or_default().append(&mut list); } }
                Err(e) => { complete = false; errors.push(json!({"kind":kind,"context":ctx,"namespace":ns,"error":e.to_string()})); }
            }
        }
        (rows, count, complete, errors)
    }

    async fn ensure_snapshot(&mut self, tables: &[&'static Table], refresh: bool) {
        if refresh || self.snapshot.at.is_none_or(|t| t.elapsed() > Duration::from_secs(60)) { self.snapshot = Snapshot::default(); }
        let missing: Vec<&'static str> = tables.iter().flat_map(|t| t.source.iter().copied()).filter(|k| !self.snapshot.sources.contains(k))
            .collect::<std::collections::BTreeSet<_>>().into_iter().collect();
        if missing.is_empty() { return; }
        let reader: &Reader = self;
        let fetched = futures::future::join_all(missing.iter().map(|k| async move { (*k, reader.snapshot_kind(k).await) })).await;
        for (kind, (rows, count, complete, errors)) in fetched {
            self.snapshot.errors.extend(errors);
            for (table, mut list) in rows { self.snapshot.rows.entry(table).or_default().append(&mut list); }
            self.snapshot.built.insert(kind, (count, complete));
            self.snapshot.sources.insert(kind);
        }
        self.snapshot.at.get_or_insert_with(Instant::now);
        if self.snapshot.sources.contains("Node") && self.snapshot.sources.contains("Pod") {
            let mut per_node: BTreeMap<(String, String), (i64, i64, i64)> = BTreeMap::new();
            for p in self.snapshot.rows.get("pods").into_iter().flatten() {
                if let (Sql::Text(ctx), Sql::Text(node), Sql::Integer(0)) = (&p[0], &p[7], &p[17]) {
                    let e = per_node.entry((ctx.clone(), node.clone())).or_default();
                    e.0 += 1;
                    if let Sql::Integer(c) = p[12] { e.1 += c; }
                    if let Sql::Integer(m) = p[14] { e.2 += m; }
                }
            }
            for n in self.snapshot.rows.get_mut("nodes").into_iter().flatten() {
                if let (Sql::Text(ctx), Sql::Text(name)) = (&n[0], &n[1]) {
                    let (pods, cpu, mem) = per_node.get(&(ctx.clone(), name.clone())).copied().unwrap_or_default();
                    n[16] = int(pods); n[17] = int(cpu); n[18] = int(mem);
                }
            }
        }
    }

    pub(super) async fn query(&mut self, a: QueryArgs, refresh: bool) -> Result<Value> {
        let sql = a.sql.trim().trim_end_matches(';').trim().to_string();
        ensure!(!sql.is_empty() && sql.len() <= 4000, "Pass one SELECT statement up to 4000 characters.");
        let head = sql.split_whitespace().next().unwrap_or_default().to_ascii_lowercase();
        ensure!(head == "select" || head == "with", "Only SELECT queries (optionally starting with WITH) are allowed.");
        ensure!(!sql.contains(';'), "One statement per query.");
        let tables = tables_in(&sql);
        ensure!(!tables.is_empty(), "The query names no snapshot table. Tables: {}.", TABLES.iter().map(|t| t.name).collect::<Vec<_>>().join(", "));
        self.ensure_snapshot(&tables, refresh).await;

        let conn = Connection::open_in_memory().map_err(|_| anyhow!("Could not open the query engine."))?;
        for t in &tables {
            let columns: Vec<String> = t.columns.iter().map(|(n, ty, _)| format!("{n} {ty}")).collect();
            conn.execute(&format!("CREATE TABLE {} ({})", t.name, columns.join(", ")), []).map_err(|e| anyhow!("Snapshot table failed: {e}"))?;
            let placeholders = vec!["?"; t.columns.len()].join(",");
            let mut insert = conn.prepare(&format!("INSERT INTO {} VALUES ({placeholders})", t.name)).map_err(|e| anyhow!("Snapshot table failed: {e}"))?;
            for row in self.snapshot.rows.get(t.name).into_iter().flatten() {
                insert.execute(rusqlite::params_from_iter(row.iter())).map_err(|e| anyhow!("Snapshot row failed: {e}"))?;
            }
        }
        conn.execute_batch("PRAGMA query_only = ON;").map_err(|_| anyhow!("Could not lock the query engine."))?;
        conn.authorizer(Some(|ctx: AuthContext<'_>| match ctx.action {
            AuthAction::Select | AuthAction::Read { .. } | AuthAction::Recursive => Authorization::Allow,
            AuthAction::Function { function_name } if !function_name.eq_ignore_ascii_case("load_extension") => Authorization::Allow,
            _ => Authorization::Deny,
        })).map_err(|_| anyhow!("Could not lock the query engine."))?;
        let started = Instant::now();
        let stop = Arc::new(AtomicBool::new(false));
        let flag_stop = stop.clone();
        conn.progress_handler(10_000, Some(move || { let over = started.elapsed() > Duration::from_secs(5); if over { flag_stop.store(true, Ordering::SeqCst); } over }))
            .map_err(|_| anyhow!("Could not lock the query engine."))?;

        let cap = self.limits.list_rows;
        let mut statement = conn.prepare(&sql).map_err(|e| anyhow!("SQL error: {e}. Check table and column names in the tool description."))?;
        let columns: Vec<String> = statement.column_names().into_iter().map(str::to_owned).collect();
        let mut rows = Vec::new(); let mut total = 0usize;
        let mut cursor = statement.query([]).map_err(|e| anyhow!("SQL error: {e}"))?;
        loop {
            let row = match cursor.next() {
                Ok(Some(row)) => row,
                Ok(None) => break,
                Err(_) if stop.load(Ordering::SeqCst) => bail!("Query took longer than 5 seconds; aggregate more or filter first."),
                Err(e) => bail!("SQL error: {e}"),
            };
            total += 1;
            if rows.len() >= cap { continue; }
            let values: Vec<Value> = (0..columns.len()).map(|i| match row.get_ref(i) {
                Ok(rusqlite::types::ValueRef::Integer(n)) => json!(n),
                Ok(rusqlite::types::ValueRef::Real(f)) => json!((f * 1000.0).round() / 1000.0),
                Ok(rusqlite::types::ValueRef::Text(t)) => json!(clip(&String::from_utf8_lossy(t), 300)),
                _ => Value::Null,
            }).collect();
            rows.push(values);
        }
        let id = format!("Q{}", self.data.queries + 1);
        self.data.queries += 1;
        let coverage: BTreeMap<&str, Value> = tables.iter().flat_map(|t| t.source.iter()).map(|k| {
            let (count, complete) = self.snapshot.built.get(k).copied().unwrap_or((0, false));
            (*k, json!({"objects":count,"complete":complete}))
        }).collect();
        let incomplete_sources = coverage.values().any(|c| c["complete"] == false);
        let mut note = format!("Cite numbers from this result as [{id}]. Snapshot of the selected scope, not live; refresh=true rebuilds it.");
        if total > rows.len() { note.push_str(&format!(" {} of {total} rows shown; aggregate or add LIMIT.", rows.len())); }
        if incomplete_sources { note.push_str(" Some sources are incomplete (see coverage and errors): totals may be too low; say so in the answer."); }
        Ok(json!({"query_id":id,"sql":sql,"columns":columns,"rows":rows,"row_count":total,"coverage":coverage,"errors":self.snapshot.errors,
            "partial":incomplete_sources,"note":note,"collected_at":jiff::Timestamp::now().to_string()}))
    }
}

pub(super) fn schema() -> String {
    TABLES.iter().map(|t| format!("{}({})", t.name, t.columns.iter().map(|(n, _, d)| if d.is_empty() { (*n).to_string() } else { format!("{n} [{d}]") }).collect::<Vec<_>>().join(", "))).collect::<Vec<_>>().join("; ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quantities_parse_to_base_units() {
        assert_eq!(quantity(&json!("500m")), Some(0.5));
        assert_eq!(quantity(&json!("2")), Some(2.0));
        assert_eq!(quantity(&json!("2Gi")), Some(2.0 * 1024f64.powi(3)));
        assert_eq!(quantity(&json!("128974848")), Some(128974848.0));
        assert_eq!(quantity(&json!("129M")), Some(129e6));
        assert_eq!(quantity(&json!("1.5k")), Some(1500.0));
        assert_eq!(quantity(&json!("1e3")), Some(1000.0));
        assert_eq!(quantity(&json!("100Ki")), Some(102400.0));
        assert!((quantity(&json!("250n")).unwrap() - 250e-9).abs() < 1e-15);
        assert_eq!(quantity(&json!("abc")), None);
        assert_eq!(quantity(&Value::Null), None);
    }

    #[test]
    fn only_named_tables_are_built_and_limits_stay_null_when_unset() {
        assert_eq!(tables_in("select count(*) from nodes n join node_labels l on 1").iter().map(|t| t.name).collect::<Vec<_>>(), ["nodes", "node_labels"]);
        assert!(tables_in("select 1").is_empty());
        let pod = json!({"metadata":{"name":"p","namespace":"ns","labels":{"app":"a","pod-template-hash":"abc"},"ownerReferences":[{"kind":"ReplicaSet","name":"web-abc","controller":true}]},
            "spec":{"nodeName":"n1","containers":[{"name":"a","resources":{"requests":{"cpu":"250m","memory":"256Mi"},"limits":{"cpu":"1"}}},{"name":"b","resources":{"requests":{"cpu":"100m"}}}]},
            "status":{"phase":"Running","containerStatuses":[{"name":"a","ready":true,"state":{"running":{}}},{"name":"b","ready":true,"state":{"running":{}}}]}});
        let mut rows = Rows::new();
        pod_rows("c", &pod, &mut rows);
        let p = &rows["pods"][0];
        assert_eq!(p[8], Sql::Text("Deployment".into()));
        assert_eq!(p[9], Sql::Text("web".into()));
        assert_eq!(p[12], Sql::Integer(350));
        assert_eq!(p[13], Sql::Null, "container b has no CPU limit, so the Pod is unbounded");
        assert_eq!(p[14], Sql::Integer(256 * 1024 * 1024));
        assert_eq!(rows["containers"].len(), 2);
        assert_eq!(rows["pod_labels"].len(), 2);
        assert!(TABLES.iter().all(|t| t.columns.len() == match t.name { "pods" => rows["pods"][0].len(), "containers" => rows["containers"][0].len(), _ => t.columns.len() }));
    }
}
