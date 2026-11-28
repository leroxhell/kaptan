use super::*;
use futures::{stream, StreamExt};

const SECTION_TIMEOUT: Duration = Duration::from_secs(8);
async fn bounded<T>(future: impl std::future::Future<Output = Result<T>>) -> Result<T> {
    tokio::time::timeout(SECTION_TIMEOUT, future).await.unwrap_or_else(|_| Err(anyhow!("Read timed out; this part of the investigation is incomplete.")))
}
fn section(name: &str, result: Result<Value>) -> Value {
    json!({"name":name,"result":result.unwrap_or_else(|e| json!({"error":clip(&redact_text(&e.to_string()), 600)}))})
}

fn log_targets(v: &Value) -> Vec<(String, bool)> {
    let mut candidates = Vec::new();
    for (spec, status) in [("initContainers", "initContainerStatuses"), ("containers", "containerStatuses")] {
        for c in v["spec"][spec].as_array().into_iter().flatten() {
            let Some(name) = c["name"].as_str().filter(|n| valid_name(n)) else { continue; };
            let Some(s) = v["status"][status].as_array().into_iter().flatten().find(|s| s["name"] == name) else { continue; };
            let restarted = s["restartCount"].as_u64().unwrap_or(0) > 0;
            let failed = s.pointer("/state/terminated/exitCode").and_then(Value::as_i64).is_some_and(|c| c != 0);
            let waiting = s.pointer("/state/waiting").is_some();
            let rank = u8::from(waiting || failed) * 100 + u8::from(s["ready"] == false) * 20 + u8::from(restarted) * 10;
            let current = s.pointer("/state/running").is_some() || s.pointer("/state/terminated").is_some();
            candidates.push((rank, name.to_owned(), current, restarted));
        }
    }
    candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    candidates.into_iter().take(2).flat_map(|(_, name, current, previous)| {
        let mut targets = Vec::new();
        if previous { targets.push((name.clone(), true)); }
        if current { targets.push((name, false)); }
        targets
    }).collect()
}

impl Reader {
    pub(super) async fn inspect(&mut self, s: Source) -> Result<Value> {
        let (manifest, events) = tokio::join!(bounded(self.fetch_manifest(&s)), bounded(self.events(s.clone())));
        let mut sections = vec![section("YAML", manifest.as_ref().map_err(|e| anyhow!(e.to_string())).and_then(|v| Self::manifest_result(&s, v))), section("Events", events)];
        let mut notes = Vec::new();
        let facts_source = manifest.as_ref().ok().cloned();
        if let Ok(v) = manifest {
            if !v["status"].is_null() {
                sections.push(section("Status", Ok(json!({"resource":s,"snapshot":v["status"],"collected_at":jiff::Timestamp::now().to_string()}))));
            }
            match s.kind.as_str() {
                "Pod" => {
                    let targets = log_targets(&v);
                    if targets.is_empty() { notes.push("No started container was reported; logs were not requested. Inspect scheduling, image and container state first."); }
                    let results = stream::iter(targets.into_iter().map(|(container, previous)| {
                        let source = s.clone(); let reader = &*self;
                        async move {
                            let label = format!("{} logs · {container}", if previous { "Previous" } else { "Current" });
                            section(&label, bounded(reader.logs(source.clone(), LogArgs { resource_id: source.id, container, previous, _refresh: false })).await)
                        }
                    })).buffered(2).collect::<Vec<_>>().await;
                    sections.extend(results);
                    notes.push("Logs cover at most two containers, prioritizing failures and restarts. Other containers require get_logs. Snapshots are bounded, not a full health check.");
                }
                "Service" if v["spec"]["type"] == "ExternalName" => notes.push("ExternalName is a DNS alias. EndpointSlices are not expected and were not checked."),
                "Service" => sections.push(section("EndpointSlices", bounded(self.service_endpoints(&s)).await)),
                "PersistentVolumeClaim" => {
                    for (kind, field) in [("PersistentVolume", "volumeName"), ("StorageClass", "storageClassName")] {
                        if let Some(name) = v["spec"][field].as_str().filter(|n| !n.is_empty()) {
                            sections.push(section(kind, bounded(self.read_related(&s, kind, name)).await));
                        }
                    }
                    notes.push("PVC capacity is provisioned size, not used filesystem space. This inspection does not measure filesystem usage.");
                }
                _ => {},
            }
        }
        let partial = sections.iter().any(|s| incomplete(&s["result"]));
        let mut result = json!({"resource":s,"sections":sections,"partial":partial,"notes":notes});
        if let Some(v) = &facts_source { result["facts"] = super::related::facts(&s.kind, v, &[], &[]); }
        Ok(result)
    }

    async fn read_related(&mut self, parent: &Source, kind: &str, name: &str) -> Result<Value> {
        ensure!(valid_name(name), "Invalid related resource name.");
        ensure!(matches!(kind, "PersistentVolume" | "StorageClass"), "Unsupported related resource.");
        let client = self.state.client(&parent.ctx).await.map_err(|_| anyhow!("Could not connect to this context."))?;
        let metadata = resource(kind, None)?.api(client).get_metadata(name).await.map_err(kube_error)?.metadata;
        ensure!(metadata.name.as_deref() == Some(name), "API returned a different related resource.");
        let source = self.register(&parent.ctx, kind, &metadata)?;
        let value = self.fetch_manifest(&source).await?;
        let mut result = Self::manifest_result(&source, &value)?;
        if kind == "PersistentVolume" {
            let claim = &value["spec"]["claimRef"];
            if claim["uid"] != parent.uid || claim["name"] != parent.name || claim["namespace"].as_str() != parent.ns.as_deref() {
                result["partial"] = json!(true);
                result["warning"] = json!("PV claimRef does not match this PVC identity. Binding is not confirmed; do not treat this PV as its verified backing volume.");
            }
        }
        Ok(result)
    }

    async fn service_endpoints(&self, s: &Source) -> Result<Value> {
        let client = self.state.client(&s.ctx).await.map_err(|_| anyhow!("Could not connect to this context."))?;
        let api = resource("EndpointSlice", s.ns.clone())?.api(client.clone());
        let list = api.list(&ListParams::default().limit(100).labels(&format!("kubernetes.io/service-name={}", s.name))).await.map_err(kube_error)?;
        let mut truncated = list.metadata.continue_.is_some_and(|s| !s.is_empty());
        let mut slices = Vec::new();
        for item in list.items {
            if item.metadata.namespace != s.ns || item.metadata.labels.as_ref().and_then(|l| l.get("kubernetes.io/service-name")) != Some(&s.name) { continue; }
            if slices.len() == 20 { truncated = true; break; }
            let v = serde_json::to_value(item)?;
            let endpoints = v["endpoints"].as_array().cloned().unwrap_or_default();
            truncated |= endpoints.len() > 100;
            let owners: Vec<_> = v["metadata"]["ownerReferences"].as_array().into_iter().flatten().filter(|o| o["kind"] == "Service").collect();
            let owner_matches = (!owners.is_empty()).then(|| owners.iter().all(|o| o["uid"] == s.uid));
            slices.push(json!({"name":v["metadata"]["name"],"service_owner_matches":owner_matches,"addressType":v["addressType"],"ports":v["ports"],"endpoints":endpoints.into_iter().take(100).collect::<Vec<_>>()}));
        }
        let mut snapshot = json!({"slices":slices,"note":"EndpointSlice conditions are preserved: ready=null is unknown, not a failed endpoint. Check port mappings, terminating/serving and service_owner_matches. This is not a connectivity test."});
        sanitize_manifest(&mut snapshot);
        let after = resource("Service", s.ns.clone())?.api(client).get_metadata(&s.name).await.map_err(kube_error)?;
        ensure!(after.metadata.uid.as_deref() == Some(&s.uid), "Service was replaced during endpoint collection; search again.");
        let serialized = serde_json::to_string_pretty(&snapshot)?;
        Ok(json!({"resource":s,"snapshot":clip(&serialized, 16000),"truncated":truncated || serialized.len()>16000,"collected_at":jiff::Timestamp::now().to_string()}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn logs_prioritize_failed_init_and_restarted_containers_without_guessing_names() {
        let v = json!({"spec":{"initContainers":[{"name":"init"}],"containers":[{"name":"app"},{"name":"sidecar"}]},"status":{
            "initContainerStatuses":[{"name":"init","ready":false,"restartCount":3,"state":{"waiting":{"reason":"CrashLoopBackOff"}}}],
            "containerStatuses":[{"name":"app","ready":false,"restartCount":1,"state":{"running":{}}},{"name":"sidecar","ready":true,"restartCount":0,"state":{"running":{}}},{"name":"invented","restartCount":99,"state":{"running":{}}}]}});
        assert_eq!(log_targets(&v), vec![("init".into(), true), ("app".into(), true), ("app".into(), false)]);
        assert!(log_targets(&json!({"spec":{"containers":[{"name":"app"}]},"status":{"phase":"Pending"}})).is_empty());
    }
}
