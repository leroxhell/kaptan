use super::list::{summarize, Fetched};
use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ProblemArgs {
    context: Option<String>,
    namespace: Option<String>,
    #[serde(default, rename = "refresh")]
    _refresh: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct EventArgs {
    context: Option<String>,
    namespace: Option<String>,
    kind: Option<String>,
    reason: Option<String>,
    since_minutes: Option<u64>,
    #[serde(default, rename = "refresh")]
    _refresh: bool,
}

const CHECKED: &[&str] = &["Pod", "Deployment", "StatefulSet", "DaemonSet", "Job", "PersistentVolumeClaim", "Node"];
const BAD_POD: &[&str] = &["crashloop", "imagepull", "errimage", "failed", "error", "oomkill", "backoff", "evicted", "invalid", "unschedulable", "exitcode", "createcontainer"];

type GroupKey = (String, String, String, String, String);
type Group = (i64, String, String, Value);

pub(super) struct Finding { pub severity: &'static str, pub title: String, pub detail: String }

fn minutes_since(ts: Option<&str>) -> Option<i64> {
    let ts = ts?.parse::<jiff::Timestamp>().ok()?;
    Some((jiff::Timestamp::now().as_second() - ts.as_second()) / 60)
}

pub(super) fn findings(kind: &str, v: &Value) -> Vec<Finding> {
    let row = summarize(kind, v);
    let age = minutes_since(v["metadata"]["creationTimestamp"].as_str()).unwrap_or(i64::MAX);
    let mut out = Vec::new();
    let mut add = |severity: &'static str, title: String, detail: String| out.push(Finding { severity, title, detail });
    match kind {
        "Pod" => {
            if v["status"]["phase"] == "Succeeded" || !v["metadata"]["deletionTimestamp"].is_null() { return out; }
            let status = row.status.to_ascii_lowercase();
            let ready = row.columns.get("ready").and_then(Value::as_str).unwrap_or("?").to_string();
            if BAD_POD.iter().any(|p| status.contains(p)) {
                add("critical", row.status.clone(), format!("Ready {ready}, restarts {}", row.restarts));
            } else if !row.healthy && age >= 5 {
                let stuck = v["status"]["conditions"].as_array().into_iter().flatten()
                    .find(|c| c["type"] == "Ready" && c["status"] != "True")
                    .and_then(|c| minutes_since(c["lastTransitionTime"].as_str())).is_none_or(|m| m >= 5);
                if stuck { add("warning", format!("{} (not Ready)", row.status), format!("Ready {ready} for over 5 minutes")); }
            }
            if row.restarts >= 5 {
                let last = row.columns.get("last_restart").and_then(Value::as_str).map(|s| format!(", last: {s}")).unwrap_or_default();
                add("warning", "Frequent restarts".into(), format!("{} restarts{last}", row.restarts));
            }
        }
        "Deployment" | "StatefulSet" | "DaemonSet" => {
            if !row.healthy && age >= 5 {
                let ready = row.columns.get("ready").and_then(Value::as_str).unwrap_or("?");
                let severity = if matches!(row.status.as_str(), "Unavailable" | "ProgressDeadlineExceeded") { "critical" } else { "warning" };
                add(severity, row.status.clone(), format!("Ready {ready}"));
            }
        }
        "Job" => {
            if row.status == "Failed" {
                let reason = v["status"]["conditions"].as_array().into_iter().flatten().find(|c| c["type"] == "Failed")
                    .and_then(|c| c["reason"].as_str()).unwrap_or("Failed");
                add("critical", "Job Failed".into(), format!("{reason}, failed attempts {}", v["status"]["failed"].as_i64().unwrap_or(0)));
            }
        }
        "PersistentVolumeClaim" => {
            let phase = row.status.as_str();
            if phase == "Lost" { add("critical", "PVC Lost".into(), "The bound PersistentVolume is gone".into()); }
            else if phase == "Pending" && age >= 5 { add("warning", "PVC Pending".into(), "Not bound after 5 minutes; check StorageClass and Events (WaitForFirstConsumer waits for a Pod)".into()); }
        }
        "Node" => {
            if row.status.starts_with("NotReady") { add("critical", "Node NotReady".into(), "kubelet does not report Ready".into()); }
            if let Some(pressure) = row.columns.get("conditions").and_then(Value::as_str) { add("critical", pressure.to_string(), "Node reports resource pressure".into()); }
            if row.status.contains("SchedulingDisabled") { add("warning", "SchedulingDisabled".into(), "Node is cordoned".into()); }
        }
        _ => {}
    }
    out
}

impl Reader {
    fn check_scope(&self, context: Option<&String>, namespace: Option<&String>) -> Result<()> {
        ensure!(context.is_none_or(|c| self.scope.contexts.contains(c)), "Context is outside the selected scope.");
        ensure!(namespace.is_none_or(|n| valid_name(n)), "Invalid namespace.");
        ensure!(namespace.is_none_or(|n| self.scope.namespaces.is_empty() || self.scope.namespaces.contains(n)), "Namespace is outside the selected scope.");
        Ok(())
    }

    pub(super) async fn find_problems(&mut self, a: ProblemArgs) -> Result<Value> {
        self.check_scope(a.context.as_ref(), a.namespace.as_ref())?;
        let lp = ListParams::default().limit(500);
        let reader: &Reader = self;
        let fetches = futures::future::join_all(CHECKED.iter().map(|kind| {
            let g = resource(kind, None).expect("checked kinds are allowed");
            let lp = lp.clone();
            let (context, namespace) = (a.context.clone(), a.namespace.clone());
            async move { (*kind, reader.fetch(&g, context.as_deref(), namespace.as_deref(), lp, false).await) }
        })).await;

        let mut found = Vec::new(); let mut checked = BTreeMap::new(); let mut errors = Vec::new(); let mut truncated = false;
        for (kind, Fetched { objects, errors: e, truncated: t }) in fetches {
            checked.insert(kind, objects.len());
            truncated |= t;
            errors.extend(e.into_iter().map(|mut err| { err["kind"] = json!(kind); err }));
            for (ctx, v) in objects {
                for f in findings(kind, &v) { found.push((ctx.clone(), kind, v["metadata"].clone(), f)); }
            }
        }
        found.sort_by(|a, b| (a.3.severity != "critical").cmp(&(b.3.severity != "critical"))
            .then_with(|| CHECKED.iter().position(|k| *k == a.1).cmp(&CHECKED.iter().position(|k| *k == b.1))));
        let critical = found.iter().filter(|f| f.3.severity == "critical").count();
        let total = found.len();
        let cap = self.limits.list_rows;
        let multi_context = self.scope.contexts.len() > 1;
        let mut rows = Vec::new();
        for (ctx, kind, meta, f) in found.into_iter().take(cap) {
            let meta: k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta = serde_json::from_value(meta).unwrap_or_default();
            let mut row = json!({"severity":f.severity,"kind":kind,"name":meta.name,"problem":f.title,"detail":f.detail});
            if let Some(ns) = &meta.namespace { row["namespace"] = json!(ns); }
            if multi_context { row["context"] = json!(ctx); }
            if let Ok(source) = self.register(&ctx, kind, &meta) { row["resource_id"] = json!(source.id); }
            rows.push(row);
        }
        let mut note = String::from("Deterministic checks over Pods, workloads, Jobs, PVCs and Nodes, critical first. Inspect the rows that matter with inspect_resource; events_summary shows recent Warning events.");
        if total > rows.len() { note.push_str(&format!(" {} more findings: narrow with namespace.", total - rows.len())); }
        if total == 0 && errors.is_empty() && !truncated { note.push_str(" No problems found by these checks; this does not prove applications behave correctly."); }
        Ok(json!({"problems":rows,"total":total,"critical":critical,"warning":total - critical,"checked":checked,
            "truncated":truncated,"errors":errors,"note":note,"collected_at":jiff::Timestamp::now().to_string()}))
    }

    pub(super) async fn events_summary(&mut self, a: EventArgs) -> Result<Value> {
        self.check_scope(a.context.as_ref(), a.namespace.as_ref())?;
        ensure!(a.kind.as_deref().is_none_or(|k| valid_name(k) && k.len() <= 64), "Invalid kind.");
        ensure!(a.reason.as_deref().is_none_or(|r| valid_name(r) && r.len() <= 128), "Invalid reason.");
        let since = a.since_minutes.unwrap_or(60).clamp(1, 1440);
        let g = Gvp { group: String::new(), version: "v1".into(), kind: "Event".into(), plural: "events".into(), namespaced: true, ns: None };
        let mut fields = vec!["type=Warning".to_string()];
        if let Some(kind) = &a.kind { fields.push(format!("involvedObject.kind={kind}")); }
        if let Some(reason) = &a.reason { fields.push(format!("reason={reason}")); }
        let lp = ListParams::default().limit(500).fields(&fields.join(","));
        let Fetched { objects, errors, truncated } = self.fetch(&g, a.context.as_deref(), a.namespace.as_deref(), lp, false).await;

        let mut groups: BTreeMap<GroupKey, Group> = BTreeMap::new();
        let mut by_reason: BTreeMap<String, i64> = BTreeMap::new();
        let mut considered = 0;
        for (ctx, e) in objects {
            let last = e["series"]["lastObservedTime"].as_str().or(e["lastTimestamp"].as_str()).or(e["eventTime"].as_str()).or(e["metadata"]["creationTimestamp"].as_str()).unwrap_or("").to_string();
            if minutes_since(Some(&last)).is_none_or(|m| m > since as i64) { continue; }
            considered += 1;
            let count = e["series"]["count"].as_i64().or(e["count"].as_i64()).unwrap_or(1).max(1);
            let reason = e["reason"].as_str().unwrap_or("Warning").to_string();
            let obj = &e["involvedObject"];
            let key = (ctx, obj["namespace"].as_str().unwrap_or("").to_string(), obj["kind"].as_str().unwrap_or("").to_string(), obj["name"].as_str().unwrap_or("").to_string(), reason.clone());
            *by_reason.entry(reason).or_default() += count;
            let message = clip(&redact_text(e["message"].as_str().unwrap_or_default()), 300);
            let entry = groups.entry(key).or_insert((0, String::new(), String::new(), obj.clone()));
            entry.0 += count;
            if last > entry.1 { entry.1 = last; entry.2 = message; }
        }
        let mut sorted: Vec<_> = groups.into_iter().collect();
        sorted.sort_by(|a, b| b.1.0.cmp(&a.1.0).then_with(|| b.1.1.cmp(&a.1.1)));
        let total = sorted.len();
        let cap = self.limits.list_rows;
        let multi_context = self.scope.contexts.len() > 1;
        let mut rows = Vec::new();
        for ((ctx, ns, kind, name, reason), (count, last, message, obj)) in sorted.into_iter().take(cap) {
            let mut row = json!({"reason":reason,"kind":kind,"name":name,"count":count,"last_seen":format!("{}m ago", minutes_since(Some(&last)).unwrap_or(0)),"message":message});
            if !ns.is_empty() { row["namespace"] = json!(ns); }
            if multi_context { row["context"] = json!(ctx); }
            if resource(&kind, None).is_ok() {
                let meta = k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta {
                    name: Some(name.clone()), uid: obj["uid"].as_str().map(str::to_owned),
                    namespace: if resource(&kind, None).is_ok_and(|g| g.namespaced) { Some(ns.clone()) } else { None }, ..Default::default() };
                if let Ok(source) = self.register(&ctx, &kind, &meta) { row["resource_id"] = json!(source.id); }
            }
            rows.push(row);
        }
        let mut by_reason: Vec<_> = by_reason.into_iter().collect();
        by_reason.sort_by_key(|r| std::cmp::Reverse(r.1));
        let mut note = format!("Warning events from the last {since} minutes, grouped by object and reason, most frequent first. Events expire (usually after 1 hour), so absence does not prove nothing happened.");
        if total > rows.len() { note.push_str(&format!(" {} more groups: filter by namespace, kind or reason.", total - rows.len())); }
        Ok(json!({"groups":rows,"total_groups":total,"events":considered,"by_reason":by_reason.into_iter().take(15).map(|(r, c)| json!({"reason":r,"count":c})).collect::<Vec<_>>(),
            "truncated":truncated,"errors":errors,"note":note,"collected_at":jiff::Timestamp::now().to_string()}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn findings_skip_young_transient_objects_and_flag_real_failures() {
        let old = "2020-01-01T00:00:00Z";
        let crash = json!({"metadata":{"creationTimestamp":old},"spec":{"containers":[{"name":"a"}]},"status":{"phase":"Running","containerStatuses":[{"name":"a","restartCount":9,"state":{"waiting":{"reason":"CrashLoopBackOff"}}}]}});
        let f = findings("Pod", &crash);
        assert_eq!(f[0].severity, "critical");
        assert_eq!(f[0].title, "CrashLoopBackOff");
        assert!(f.iter().any(|f| f.title == "Frequent restarts"));

        let young = json!({"metadata":{"creationTimestamp":jiff::Timestamp::now().to_string()},"spec":{"containers":[{"name":"a"}]},"status":{"phase":"Pending","containerStatuses":[{"name":"a","state":{"waiting":{"reason":"ContainerCreating"}}}]}});
        assert!(findings("Pod", &young).is_empty(), "a Pod starting for seconds is not a problem");
        let stuck = json!({"metadata":{"creationTimestamp":old},"spec":{"containers":[{"name":"a"}]},"status":{"phase":"Pending","containerStatuses":[{"name":"a","state":{"waiting":{"reason":"ContainerCreating"}}}]}});
        assert_eq!(findings("Pod", &stuck)[0].severity, "warning");
        let done = json!({"metadata":{"creationTimestamp":old},"status":{"phase":"Succeeded"}});
        assert!(findings("Pod", &done).is_empty());

        let deploy = json!({"metadata":{"creationTimestamp":old},"spec":{"replicas":3},"status":{"readyReplicas":0}});
        assert_eq!(findings("Deployment", &deploy)[0].severity, "critical");
        let node = json!({"metadata":{},"spec":{},"status":{"conditions":[{"type":"Ready","status":"False"},{"type":"DiskPressure","status":"True"}]}});
        let f = findings("Node", &node);
        assert!(f.iter().any(|f| f.title == "Node NotReady") && f.iter().any(|f| f.title == "DiskPressure"));
        let pvc = json!({"metadata":{"creationTimestamp":old},"spec":{},"status":{"phase":"Pending"}});
        assert_eq!(findings("PersistentVolumeClaim", &pvc)[0].title, "PVC Pending");
    }
}
