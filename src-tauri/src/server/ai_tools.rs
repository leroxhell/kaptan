use std::{collections::BTreeMap, sync::OnceLock, time::Duration};
use anyhow::{anyhow, bail, ensure, Result};
use futures::{AsyncReadExt, StreamExt};
use k8s_openapi::api::core::v1::Pod;
use kube::{api::{ListParams, LogParams}, Api};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use crate::{kx::Gvp, state::SharedState};
mod evidence;
mod inspect;
mod list;
mod problems;
mod related;
mod query;
mod changes;
pub(super) use evidence::incomplete;

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Scope {
    pub contexts: Vec<String>,
    pub namespaces: Vec<String>,
}
impl Scope {
    pub fn validate(&mut self) -> Result<()> {
        self.contexts.sort(); self.contexts.dedup();
        self.namespaces.sort(); self.namespaces.dedup();
        ensure!(!self.contexts.is_empty() && self.contexts.len() <= 8, "Выберите от 1 до 8 context для AI-чата.");
        ensure!(self.contexts.iter().all(|c| !c.is_empty() && c.len() <= 512 && !c.chars().any(char::is_control)), "Некорректный context.");
        ensure!(self.namespaces.len() <= 8 && self.namespaces.iter().all(|n| valid_name(n)), "Выберите до 8 namespace (или все namespace).");
        ensure!(self.contexts.len() * self.namespaces.len().max(1) <= 32, "Выберите меньше context или namespace (не больше 32 сочетаний).");
        Ok(())
    }
    fn allows(&self, ctx: &str, ns: Option<&str>) -> bool {
        self.contexts.iter().any(|c| c == ctx) && (self.namespaces.is_empty() || ns.is_none() || self.namespaces.iter().any(|n| Some(n.as_str()) == ns))
    }
}

fn valid_name(s: &str) -> bool {
    !s.is_empty() && s.len() <= 253 && s != "." && s != ".." && s.bytes().all(|c| c.is_ascii_alphanumeric() || b"-._".contains(&c))
}

const KINDS: &[(&str, &str, &str, &str, bool)] = &[
    ("Pod", "", "v1", "pods", true), ("Deployment", "apps", "v1", "deployments", true),
    ("ReplicaSet", "apps", "v1", "replicasets", true), ("StatefulSet", "apps", "v1", "statefulsets", true),
    ("DaemonSet", "apps", "v1", "daemonsets", true), ("Job", "batch", "v1", "jobs", true),
    ("CronJob", "batch", "v1", "cronjobs", true), ("Service", "", "v1", "services", true),
    ("Ingress", "networking.k8s.io", "v1", "ingresses", true),
    ("NetworkPolicy", "networking.k8s.io", "v1", "networkpolicies", true),
    ("EndpointSlice", "discovery.k8s.io", "v1", "endpointslices", true),
    ("ConfigMap", "", "v1", "configmaps", true), ("Secret", "", "v1", "secrets", true),
    ("PersistentVolumeClaim", "", "v1", "persistentvolumeclaims", true),
    ("PersistentVolume", "", "v1", "persistentvolumes", false),
    ("StorageClass", "storage.k8s.io", "v1", "storageclasses", false),
    ("VolumeAttachment", "storage.k8s.io", "v1", "volumeattachments", false),
    ("Node", "", "v1", "nodes", false), ("Namespace", "", "v1", "namespaces", false),
    ("PodDisruptionBudget", "policy", "v1", "poddisruptionbudgets", true),
];
fn resource(kind: &str, ns: Option<String>) -> Result<Gvp> {
    let (kind, group, version, plural, namespaced) = KINDS.iter().find(|r| r.0 == kind).ok_or_else(|| anyhow!("Resource kind is not allowed."))?;
    Ok(Gvp { group: (*group).into(), version: (*version).into(), kind: (*kind).into(), plural: (*plural).into(), namespaced: *namespaced, ns })
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct ResourceTarget {
    pub ctx: String, pub kind: String, pub name: String, pub ns: Option<String>, pub uid: String,
}
impl ResourceTarget {
    pub fn validate(&self, scope: &Scope) -> Result<()> {
        ensure!(valid_name(&self.name) && valid_name(&self.uid) && self.ns.as_deref().is_none_or(valid_name), "Некорректная идентичность прикреплённого ресурса.");
        ensure!(resource(&self.kind, self.ns.clone())?.namespaced == self.ns.is_some(), "Namespace прикреплённого ресурса не соответствует его типу.");
        ensure!(scope.allows(&self.ctx, self.ns.as_deref()), "Прикреплённый ресурс вне выбранной области.");
        Ok(())
    }
}

#[derive(Clone, Serialize)]
pub(super) struct Source {
    pub id: String, pub ctx: String, pub kind: String, pub name: String, pub ns: Option<String>, pub uid: String,
}
impl Source {
    pub fn public(&self) -> Value {
        let g = resource(&self.kind, self.ns.clone()).expect("registered kind");
        json!({"id":self.id,"ctx":self.ctx,"name":self.name,"ns":self.ns,"uid":self.uid,
            "gvp":{"kind":g.kind,"group":g.group,"version":g.version,"plural":g.plural,"namespaced":g.namespaced}})
    }
}

pub(super) struct Reader {
    state: SharedState,
    pub scope: Scope,
    data: ReaderData,
    limits: ReadLimits,
    snapshot: query::Snapshot,
}

#[derive(Clone, Copy)]
pub(super) struct ReadLimits { pub search_matches: usize, pub search_pages: usize, pub evidence_count: usize, pub evidence_bytes: usize, pub list_rows: usize, pub resource_refs: usize }
impl From<&crate::ai_config::Budget> for ReadLimits {
    fn from(b: &crate::ai_config::Budget) -> Self {
        Self { search_matches: b.search_matches, search_pages: b.search_pages, evidence_count: b.evidence_count, evidence_bytes: b.evidence_bytes, list_rows: b.list_rows, resource_refs: b.resource_refs }
    }
}
#[derive(Clone, Default)]
pub(super) struct ReaderData {
    target: Option<ResourceTarget>,
    sources: BTreeMap<String, Source>,
    evidence: Vec<evidence::Evidence>,
    cache: BTreeMap<String, evidence::CachedRead>,
    observations: std::collections::BTreeSet<String>,
    queries: usize,
}
impl Reader {
    #[cfg(test)]
    pub fn new(state: SharedState, scope: Scope) -> Self { Self { state, scope, data: ReaderData::default(), limits: (&crate::ai_config::AiOptions::default().budget()).into(), snapshot: Default::default() } }
    pub fn restore(state: SharedState, scope: Scope, data: ReaderData, budget: &crate::ai_config::Budget) -> Self { Self { state, scope, data, limits: budget.into(), snapshot: Default::default() } }
    pub fn checkpoint(&self) -> ReaderData { self.data.clone() }
    pub fn progress(&self) -> (usize, usize, usize) { (self.data.evidence.len(), self.data.sources.len(), self.data.observations.len()) }
    pub fn public_sources(&self) -> Vec<Value> { self.data.sources.values().map(Source::public).collect() }
    pub async fn attach(&mut self, target: &ResourceTarget) -> Result<Source> {
        target.validate(&self.scope)?;
        let client = self.state.client(&target.ctx).await.map_err(|_| anyhow!("Не удалось подключиться к context прикреплённого ресурса."))?;
        let meta = resource(&target.kind, target.ns.clone())?.api(client).get_metadata(&target.name).await.map_err(kube_error)?.metadata;
        ensure!(meta.name.as_deref() == Some(target.name.as_str()) && meta.namespace == target.ns && meta.uid.as_deref() == Some(target.uid.as_str()),
            "Прикреплённый ресурс пересоздан или его идентичность изменилась. Откройте его карточку заново и прикрепите текущий ресурс; Kaptan не меняет цель автоматически.");
        self.data.target = Some(target.clone());
        self.register(&target.ctx, &target.kind, &meta)
    }
    fn register(&mut self, ctx: &str, kind: &str, meta: &k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta) -> Result<Source> {
        let name = meta.name.as_deref().unwrap_or_default();
        let uid = meta.uid.as_deref().unwrap_or_default();
        let ns = meta.namespace.clone();
        ensure!(valid_name(name) && valid_name(uid) && ns.as_deref().is_none_or(valid_name), "Resource has invalid identity.");
        ensure!(resource(kind, ns.clone())?.namespaced == ns.is_some(), "Resource namespace does not match its kind.");
        ensure!(self.scope.allows(ctx, ns.as_deref()), "Resource is outside the selected scope.");
        if let Some(target) = &self.data.target {
            if target.ctx == ctx && target.kind == kind && target.name == name && target.ns == ns {
                ensure!(target.uid == uid, "Attached resource was replaced. Reopen its card to analyze the new UID; this investigation cannot substitute it.");
            }
        }
        if let Some(s) = self.data.sources.values().find(|s| s.ctx == ctx && s.kind == kind && s.ns == ns && s.name == name && s.uid == uid) { return Ok(s.clone()); }
        ensure!(self.data.sources.len() < self.limits.resource_refs, "Resource reference limit reached; narrow the search.");
        let s = Source { id: format!("R{}", self.data.sources.len() + 1), ctx: ctx.into(), kind: kind.into(), name: name.into(), ns, uid: uid.into() };
        self.data.sources.insert(s.id.clone(), s.clone()); Ok(s)
    }
    fn source(&self, id: &str) -> Result<Source> {
        self.data.sources.get(id).filter(|s| self.scope.allows(&s.ctx, s.ns.as_deref())).cloned().ok_or_else(|| anyhow!("Unknown resource_id. Search for the resource first."))
    }
    pub async fn execute(&mut self, name: &str, args: &str) -> Result<Value> {
        ensure!(args.len() <= 4096, "Tool arguments are too large.");
        let mut parsed: Value = serde_json::from_str(args).map_err(|_| anyhow!("Tool arguments must be JSON."))?;
        ensure!(parsed.is_object(), "Tool arguments must be a JSON object.");
        let valid = match name {
            "search_resources" => serde_json::from_value::<SearchArgs>(parsed.clone()).is_ok(),
            "list_resources" => serde_json::from_value::<list::ListArgs>(parsed.clone()).is_ok(),
            "find_problems" => serde_json::from_value::<problems::ProblemArgs>(parsed.clone()).is_ok(),
            "related_resources" => serde_json::from_value::<related::RelatedArgs>(parsed.clone()).is_ok(),
            "query_cluster" => serde_json::from_value::<query::QueryArgs>(parsed.clone()).is_ok(),
            "recent_changes" => serde_json::from_value::<changes::ChangeArgs>(parsed.clone()).is_ok(),
            "compare_resources" => serde_json::from_value::<changes::CompareArgs>(parsed.clone()).is_ok(),
            "inspect_many" => serde_json::from_value::<related::ManyArgs>(parsed.clone()).is_ok(),
            "events_summary" => serde_json::from_value::<problems::EventArgs>(parsed.clone()).is_ok(),
            "read_resource" | "get_events" | "inspect_resource" => serde_json::from_value::<RefArgs>(parsed.clone()).is_ok(),
            "get_logs" => serde_json::from_value::<LogArgs>(parsed.clone()).is_ok(),
            "read_evidence" => serde_json::from_value::<evidence::EvidenceArgs>(parsed.clone()).is_ok(),
            _ => bail!("Tool is not allowed. Only registered Kubernetes reads and collected evidence are available."),
        };
        ensure!(valid, "Invalid tool arguments. Use only the registered schema.");
        let refresh = parsed["refresh"] == true;
        parsed.as_object_mut().unwrap().remove("refresh");
        if name == "get_logs" && parsed.get("previous").is_none() { parsed["previous"] = json!(false); }
        let key = format!("{name}:{}", serde_json::to_string(&parsed)?);
        if refresh { self.data.cache.clear(); }
        else {
            if let Some(cached) = self.data.cache.get(&key).filter(|c| c.at.elapsed() < Duration::from_secs(30)) {
                let mut value = cached.value.clone(); value["cached"] = json!(true); return Ok(value);
            }
        }
        let mut result = self.execute_uncached(name, args).await?;
        self.record_evidence(&mut result);
        self.data.observations.insert(key.clone());
        if !incomplete(&result) && name != "read_evidence" && self.data.cache.len() < 24 && result.to_string().len() <= 64000 {
            self.data.cache.insert(key, evidence::CachedRead { at: std::time::Instant::now(), value: result.clone() });
        }
        Ok(result)
    }
    async fn execute_uncached(&mut self, name: &str, args: &str) -> Result<Value> {
        match name {
            "search_resources" => self.search(serde_json::from_str(args).map_err(|_| anyhow!("Invalid search arguments."))?).await,
            "list_resources" => self.list(serde_json::from_str(args).map_err(|_| anyhow!("Invalid list arguments."))?).await,
            "query_cluster" => { let refresh = serde_json::from_str::<Value>(args).is_ok_and(|v| v["refresh"] == true); self.query(serde_json::from_str(args).map_err(|_| anyhow!("Invalid query_cluster arguments."))?, refresh).await },
            "recent_changes" => self.recent_changes(serde_json::from_str(args).map_err(|_| anyhow!("Invalid recent_changes arguments."))?).await,
            "compare_resources" => self.compare(serde_json::from_str(args).map_err(|_| anyhow!("Invalid compare_resources arguments."))?).await,
            "related_resources" => self.related(serde_json::from_str(args).map_err(|_| anyhow!("Invalid related_resources arguments."))?).await,
            "inspect_many" => self.inspect_many(serde_json::from_str(args).map_err(|_| anyhow!("Invalid inspect_many arguments."))?).await,
            "find_problems" => self.find_problems(serde_json::from_str(args).map_err(|_| anyhow!("Invalid find_problems arguments."))?).await,
            "events_summary" => self.events_summary(serde_json::from_str(args).map_err(|_| anyhow!("Invalid events_summary arguments."))?).await,
            "read_resource" => { let a: RefArgs = serde_json::from_str(args).map_err(|_| anyhow!("Invalid resource arguments."))?; self.read(self.source(&a.resource_id)?).await },
            "get_events" => { let a: RefArgs = serde_json::from_str(args).map_err(|_| anyhow!("Invalid event arguments."))?; self.events(self.source(&a.resource_id)?).await },
            "get_logs" => { let a: LogArgs = serde_json::from_str(args).map_err(|_| anyhow!("Invalid log arguments."))?; self.logs(self.source(&a.resource_id)?, a).await },
            "inspect_resource" => { let a: RefArgs = serde_json::from_str(args).map_err(|_| anyhow!("Invalid inspection arguments."))?; self.inspect(self.source(&a.resource_id)?).await },
            "read_evidence" => self.read_evidence(serde_json::from_str(args).map_err(|_| anyhow!("Invalid evidence arguments."))?),
            _ => bail!("Tool is not allowed. Only registered Kubernetes reads and collected evidence are available."),
        }
    }
    async fn search(&mut self, a: SearchArgs) -> Result<Value> {
        let g = resource(&a.kind, None)?;
        ensure!(a.query.len() <= 253, "Search is too long.");
        ensure!(!a.exact || valid_name(&a.query), "Invalid exact resource name.");
        ensure!(a.context.as_ref().is_none_or(|c| self.scope.contexts.contains(c)), "Context is outside the selected scope.");
        ensure!(a.namespace.as_deref().is_none_or(valid_name), "Invalid namespace.");
        ensure!(a.namespace.as_ref().is_none_or(|n| self.scope.namespaces.is_empty() || self.scope.namespaces.contains(n)), "Namespace is outside the selected scope.");
        ensure!(g.namespaced || a.namespace.is_none(), "This kind is cluster-scoped; omit namespace.");
        let contexts = a.context.map(|c| vec![c]).unwrap_or_else(|| self.scope.contexts.clone());
        let namespaces: Vec<Option<String>> = if !g.namespaced { vec![None] } else if let Some(n) = a.namespace { vec![Some(n)] } else if self.scope.namespaces.is_empty() { vec![None] } else { self.scope.namespaces.iter().cloned().map(Some).collect() };
        let combinations: Vec<_> = contexts.into_iter().flat_map(|ctx| namespaces.iter().cloned().map(move |ns| (ctx.clone(), ns))).collect();
        let total = combinations.len();
        let state = self.state.clone();
        let query = a.query.to_lowercase();
        let kind = a.kind.clone();
        let full_name = a.query.clone(); let exact = a.exact;
        let ReadLimits { search_matches: cap, search_pages: pages, .. } = self.limits;
        let mut pending = futures::stream::iter(combinations.into_iter().map(|(ctx, ns)| {
            let state = state.clone(); let query = query.clone(); let kind = kind.clone(); let full_name = full_name.clone();
            async move {
                let result: Result<_> = tokio::time::timeout(Duration::from_secs(8), async {
                    let client = state.client(&ctx).await.map_err(|_| anyhow!("Could not authenticate or connect to this context."))?;
                    let api = resource(&kind, ns.clone())?.api(client);
                    let mut lp = ListParams::default().limit(500);
                    if exact { lp = lp.fields(&format!("metadata.name={full_name}")); }
                    let mut matches = Vec::new(); let mut truncated = false;
                    for page in 0..pages {
                        let list = api.list_metadata(&lp).await.map_err(kube_error)?;
                        for item in list.items {
                            ensure!(ns.is_none() || item.metadata.namespace == ns, "API returned a resource outside the requested namespace.");
                            let name = item.metadata.name.as_deref().unwrap_or_default();
                            if if exact { name == full_name } else { name.to_lowercase().contains(&query) } {
                                if matches.len() >= cap { truncated = true; break; }
                                matches.push(item.metadata);
                            }
                        }
                        let next = list.metadata.continue_.unwrap_or_default();
                        if next.is_empty() { break; }
                        if page + 1 == pages || matches.len() >= cap { truncated = true; break; }
                        lp = lp.continue_token(&next);
                    }
                    Ok((matches, truncated))
                }).await.unwrap_or_else(|_| Err(anyhow!("Context search timed out; this scope is incomplete.")));
                (ctx, ns, result)
            }
        })).buffer_unordered(4);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(25);
        let mut found = Vec::new(); let mut errors = Vec::new(); let mut truncated = false; let mut completed = 0;
        while let Ok(Some((ctx, ns, result))) = tokio::time::timeout_at(deadline, pending.next()).await {
            completed += 1;
            match result {
                Ok((items, more)) => { truncated |= more; for meta in items { found.push((ctx.clone(), meta)); } }
                Err(e) => errors.push(json!({"context":ctx,"namespace":ns,"error":e.to_string()})),
            }
        }
        if completed < total { truncated = true; errors.push(json!({"error":"Search time budget reached; some contexts/namespaces were not fully searched."})); }
        found.sort_by(|(a, am), (b, bm)| (a, &am.namespace, &am.name).cmp(&(b, &bm.namespace, &bm.name)));
        truncated |= found.len() > cap;
        let mut matches = Vec::new();
        for (ctx, meta) in found.into_iter().take(cap) {
            let source = self.register(&ctx, &a.kind, &meta)?;
            if !matches.iter().any(|s: &Source| s.id == source.id) { matches.push(source); }
        }
        Ok(json!({"matches":matches,"truncated":truncated,"errors":errors,"note":format!("At most {} objects per context/namespace scanned, {cap} matches; at most four concurrent context searches.", pages * 500) + " Use exact=true with a full name. Multiple matches require context/namespace/name clarification."}))
    }

    async fn fetch_manifest(&self, s: &Source) -> Result<Value> {
        let client = self.state.client(&s.ctx).await.map_err(|_| anyhow!("Could not connect to this context."))?;
        let api = resource(&s.kind, s.ns.clone())?.api(client);
        let mut v = if s.kind == "Secret" {
            let m = api.get_metadata(&s.name).await.map_err(kube_error)?;
            json!({"apiVersion":"v1","kind":"Secret","metadata":m.metadata})
        } else { serde_json::to_value(api.get(&s.name).await.map_err(kube_error)?)? };
        ensure!(v.pointer("/metadata/uid").and_then(Value::as_str) == Some(&s.uid), "Resource was replaced; search again.");
        sanitize_manifest(&mut v);
        Ok(v)
    }
    fn manifest_result(s: &Source, v: &Value) -> Result<Value> {
        let yaml = serde_yaml::to_string(v)?;
        Ok(json!({"resource":s,"collected_at":jiff::Timestamp::now().to_string(),"yaml":clip(&yaml, 14000),"truncated":yaml.len()>14000,
            "redaction":"Secret metadata only. ConfigMap values, annotations, literal env values, commands/args and known credential fields hidden. Arbitrary text may still contain sensitive data."}))
    }
    async fn read(&self, s: Source) -> Result<Value> { Self::manifest_result(&s, &self.fetch_manifest(&s).await?) }
    async fn events(&self, s: Source) -> Result<Value> {
        let client = self.state.client(&s.ctx).await.map_err(|_| anyhow!("Could not connect to this context."))?;
        let namespaces = match &s.ns { Some(ns) => vec![Some(ns.clone())], None if self.scope.namespaces.is_empty() => vec![None], None => self.scope.namespaces.iter().cloned().map(Some).collect() };
        let mut events = Vec::new(); let mut truncated = false;
        for ns in namespaces {
            let g = Gvp { group: String::new(), version: "v1".into(), kind: "Event".into(), plural: "events".into(), namespaced: true, ns };
            let lp = ListParams::default().limit(100).fields(&format!("involvedObject.uid={}", s.uid));
            let result = g.api(client.clone()).list(&lp).await.map_err(kube_error)?;
            truncated |= result.metadata.continue_.is_some_and(|c| !c.is_empty());
            for e in result.items {
                let v = serde_json::to_value(e)?;
                if v.pointer("/involvedObject/uid").and_then(Value::as_str) != Some(&s.uid) { continue; }
                events.push(json!({"type":v["type"],"reason":v["reason"],"message":redact_text(v["message"].as_str().unwrap_or_default()),"count":v["count"],"firstTimestamp":v["firstTimestamp"],"lastTimestamp":v["lastTimestamp"],"eventTime":v["eventTime"],"series":v["series"]}));
            }
        }
        let serialized = serde_json::to_string(&events)?;
        Ok(json!({"resource":s,"events":clip(&serialized, 12000),"truncated":truncated || serialized.len()>12000,"note":"Bounded event snapshot; absence does not prove there were no earlier events.","collected_at":jiff::Timestamp::now().to_string()}))
    }
    async fn logs(&self, s: Source, a: LogArgs) -> Result<Value> {
        ensure!(s.kind == "Pod", "Logs are only available for Pods.");
        ensure!(valid_name(&a.container), "Specify a valid container name from the Pod manifest.");
        let client = self.state.client(&s.ctx).await.map_err(|_| anyhow!("Could not connect to this context."))?;
        let api: Api<Pod> = Api::namespaced(client, s.ns.as_deref().ok_or_else(|| anyhow!("Pod namespace missing."))?);
        let before = api.get_metadata(&s.name).await.map_err(kube_error)?;
        ensure!(before.metadata.uid.as_deref() == Some(&s.uid), "Pod was replaced; search again.");
        let lp = LogParams { container: Some(a.container.clone()), follow: false, previous: a.previous, timestamps: true, tail_lines: Some(150), limit_bytes: Some(16000), since_seconds: Some(3600), ..Default::default() };
        let mut stream = api.log_stream(&s.name, &lp).await.map_err(kube_error)?.take(16000);
        let mut bytes = Vec::new(); stream.read_to_end(&mut bytes).await.map_err(|_| anyhow!("Could not read log stream."))?;
        let after = api.get_metadata(&s.name).await.map_err(kube_error)?;
        ensure!(after.metadata.uid == before.metadata.uid, "Pod changed during log collection; discard this snapshot and search again.");
        Ok(json!({"resource":s,"container":a.container,"previous":a.previous,"logs":redact_text(&String::from_utf8_lossy(&bytes)),"limited":true,"window":"Last hour, at most 150 lines / 16000 bytes; follow disabled.","collected_at":jiff::Timestamp::now().to_string()}))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchArgs { kind: String, query: String, context: Option<String>, namespace: Option<String>, #[serde(default)] exact: bool }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RefArgs { resource_id: String, #[serde(default, rename = "refresh")] _refresh: bool }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LogArgs { resource_id: String, container: String, #[serde(default)] previous: bool, #[serde(default, rename = "refresh")] _refresh: bool }

fn kube_error(e: kube::Error) -> anyhow::Error {
    match e { kube::Error::Api(s) => anyhow!("Kubernetes API returned HTTP {} (check access, resource existence and connection).", s.code), _ => anyhow!("Kubernetes request failed (connection or authentication).") }
}
pub(super) const TOOL_TIMEOUT: Duration = Duration::from_secs(35);
pub(super) fn definitions() -> Value {
    let kinds: Vec<&str> = KINDS.iter().map(|k| k.0).collect();
    let reference = json!({"type":"object","properties":{"resource_id":{"type":"string"},"refresh":{"type":"boolean","description":"Bypass the 30-second snapshot cache."}},"required":["resource_id"],"additionalProperties":false});
    json!([
        {"type":"function","function":{"name":"search_resources","description":"Find a named resource in the selected scope. query is a case-insensitive name substring; exact=true uses a full name. Returns identities only. For questions about a group of resources, use list_resources instead. Empty query returns a bounded sample, never a complete inventory.","parameters":{"type":"object","properties":{"kind":{"type":"string","enum":kinds},"query":{"type":"string"},"context":{"type":"string"},"namespace":{"type":"string"},"exact":{"type":"boolean"}},"required":["kind","query"],"additionalProperties":false}}},
        {"type":"function","function":{"name":"list_resources","description":"Compact table of many resources of one kind with computed status (like kubectl get -o wide), for broad questions: what is failing in a namespace, which Pods restart, which Deployments are not ready, which nodes are NotReady, inventories. Filter with label_selector, status and, for Pods, node. Returns status counts for all matches and rows sorted problems-first, each with a resource_id for inspect_resource. Prefer this over search_resources whenever the question is about a group rather than one named resource.","parameters":{"type":"object","properties":{"kind":{"type":"string","enum":kinds},"context":{"type":"string"},"namespace":{"type":"string"},"label_selector":{"type":"string","description":"Kubernetes label selector, e.g. app=web,tier!=cache or env in (prod,stage)."},"node":{"type":"string","description":"Pods only: Pods on this node."},"status":{"type":"string","description":"Keep rows whose status contains this text (CrashLoopBackOff, Pending, NotReady), exclude with a leading ! (!Running), or problems for every row that looks unhealthy."},"sort_by":{"type":"string","enum":["status","restarts","age","name"],"description":"status (default) puts problems first."},"limit":{"type":"integer","minimum":1},"refresh":{"type":"boolean"}},"required":["kind"],"additionalProperties":false}}},
        {"type":"function","function":{"name":"find_problems","description":"Health overview of the selected scope in one call: deterministic checks over Pods (failing states, stuck not-Ready, frequent restarts), Deployments, StatefulSets, DaemonSets, failed Jobs, Pending/Lost PVCs and Nodes (NotReady, pressure, cordoned). Returns findings critical-first with resource_id. Start here for questions like what is broken, is the cluster/namespace healthy, why is prod unstable.","parameters":{"type":"object","properties":{"context":{"type":"string"},"namespace":{"type":"string"},"refresh":{"type":"boolean"}},"additionalProperties":false}}},
        {"type":"function","function":{"name":"events_summary","description":"Recent Warning events across the scope, grouped by object and reason with counts, most frequent first, plus totals by reason. Use for what happened recently, noisy failures, scheduling or image problems across many resources. Filter by namespace, involved kind or reason; since_minutes defaults to 60 (max 1440, but events usually expire after an hour).","parameters":{"type":"object","properties":{"context":{"type":"string"},"namespace":{"type":"string"},"kind":{"type":"string"},"reason":{"type":"string"},"since_minutes":{"type":"integer","minimum":1,"maximum":1440},"refresh":{"type":"boolean"}},"additionalProperties":false}}},
        {"type":"function","function":{"name":"inspect_resource","description":"Preferred first diagnostic read after search. Collects sanitized YAML, status and Events together. Pods: logs of up to two relevant containers, including previous logs after restarts. Services: EndpointSlices. PVCs: named PV and StorageClass. Failures remain explicit; collection is bounded.","parameters":reference}},
        {"type":"function","function":{"name":"query_cluster","description":format!("Read-only SQLite SELECT over a snapshot of the selected scope, for exact counts, sums, top-N and grouping: how many CPU cores or how much memory nodes in a zone/DC have, requests vs allocatable, Pods without limits, top memory consumers, images in use, restarts per namespace. Never add numbers yourself: let SQL compute them and cite the result as [Q#]. CPU is in millicores (divide by 1000 for cores), memory in bytes (divide by 1073741824 for GiB). Labels are rows in *_labels tables: find which label means a datacenter or team with SELECT key, value, count(*) FROM node_labels GROUP BY 1,2. Join on context and name. Only the tables named are built (pods may take a while on big clusters); results are capped, so aggregate. Tables: {}.", query::schema()),"parameters":{"type":"object","properties":{"sql":{"type":"string","description":"One SELECT (or WITH … SELECT) statement."},"refresh":{"type":"boolean","description":"Rebuild the snapshot instead of reusing the last minute's."}},"required":["sql"],"additionalProperties":false}}},
        {"type":"function","function":{"name":"recent_changes","description":"Timeline of what changed in the scope, newest first: Deployment rollouts with the image change, StatefulSet/DaemonSet rollouts in progress, scaling, ConfigMap and Secret edits (names only), Helm release revisions, container restarts with reasons, Nodes that became NotReady or joined. Use for: what changed, what happened after a time, did a deploy break it. since_minutes defaults to 60 (5 to 10080). Who made a change is not recorded.","parameters":{"type":"object","properties":{"context":{"type":"string"},"namespace":{"type":"string"},"since_minutes":{"type":"integer","minimum":5,"maximum":10080},"refresh":{"type":"boolean"}},"additionalProperties":false}}},
        {"type":"function","function":{"name":"compare_resources","description":"Unified diff of two resources of the same kind (two known resource_ids): the same Deployment in staging and prod, two ReplicaSet revisions, two similar Services. Status and bookkeeping fields are ignored; hidden values cannot be compared.","parameters":{"type":"object","properties":{"resource_ids":{"type":"array","items":{"type":"string"},"minItems":2,"maxItems":2},"refresh":{"type":"boolean"}},"required":["resource_ids"],"additionalProperties":false}}},
        {"type":"function","function":{"name":"related_resources","description":"Follow the links of one known resource_id: owners (Pod → ReplicaSet → Deployment, Job → CronJob), Pods selected by a controller or Service with status counts, a Deployment's recent ReplicaSets (rollout revisions with images), Services and Ingresses in front of Pods, an Ingress's backend Services, EndpointSlices, mounted PVCs and bound PV, the Node, ConfigMap/Secret/ServiceAccount names, and for a PVC, ConfigMap, Secret or Node the Pods using it. Use to trace a request path or a dependency chain instead of searching each link.","parameters":{"type":"object","properties":{"resource_id":{"type":"string"},"refresh":{"type":"boolean"}},"required":["resource_id"],"additionalProperties":false}}},
        {"type":"function","function":{"name":"inspect_many","description":"Fact cards for several known resource_ids in one call: computed status, failing conditions with reasons, container states and last termination reasons, recent Warning events and error lines from a failing container's log. Use after list_resources, find_problems or related_resources to check many resources at once; use inspect_resource for the full evidence of one.","parameters":{"type":"object","properties":{"resource_ids":{"type":"array","items":{"type":"string"},"minItems":1,"maxItems":40},"refresh":{"type":"boolean"}},"required":["resource_ids"],"additionalProperties":false}}},
        {"type":"function","function":{"name":"read_resource","description":"Read sanitized YAML of a known resource_id. Secret metadata only. Use for a focused follow-up; inspect_resource collects the initial diagnostic bundle.","parameters":reference}},
        {"type":"function","function":{"name":"get_events","description":"Read bounded Events for a known resource_id and its exact UID.","parameters":reference}},
        {"type":"function","function":{"name":"get_logs","description":"Read a Pod log snapshot for a declared container. previous=true reads the previous terminated container. Last hour, 150 lines, no follow/exec.","parameters":{"type":"object","properties":{"resource_id":{"type":"string"},"container":{"type":"string"},"previous":{"type":"boolean"},"refresh":{"type":"boolean"}},"required":["resource_id","container"],"additionalProperties":false}}},
        {"type":"function","function":{"name":"read_evidence","description":"Retrieve numbered lines from a collected sanitized snapshot after context shortening. Does not query Kubernetes. Cite [E1:12-15].", "parameters":{"type":"object","properties":{"evidence_id":{"type":"string"},"start_line":{"type":"integer","minimum":1},"line_count":{"type":"integer","minimum":1,"maximum":120}},"required":["evidence_id"],"additionalProperties":false}}}
    ])
}

pub(super) fn clip(s: &str, max: usize) -> String {
    if s.len() <= max { return s.to_owned(); }
    let mut end = max; while !s.is_char_boundary(end) { end -= 1; }
    format!("{}\n[truncated]", &s[..end])
}
pub(super) fn redact_text(s: &str) -> String {
    static RULES: OnceLock<Vec<Regex>> = OnceLock::new();
    let rules = RULES.get_or_init(|| [
        r"(?is)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)",
        r"(?i)\b(?:Bearer|Basic)\s+[A-Za-z0-9_+./=\-]+",
        r"\beyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+",
        r#"(?i)(?:password|passwd|token|api[_-]?key|client[_-]?secret|authorization|credential|access[_-]?key|secret[_-]?key)[\w-]*\s*["']?\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)"#,
        r"(?i)[a-z][a-z0-9+.-]*://[^\s/@:]+:[^\s/@]+@",
    ].iter().map(|p| Regex::new(p).expect("fixed redaction expression")).collect());
    let mut text = s.to_owned();
    for rule in rules { text = rule.replace_all(&text, "[REDACTED]").into_owned(); }
    text
}
fn sanitize_manifest(v: &mut Value) {
    fn walk(v: &mut Value) {
        match v {
            Value::Object(m) => {
                m.remove("managedFields"); m.remove("annotations");
                let env_literal = m.contains_key("name") && m.contains_key("value");
                for (k, value) in m.iter_mut() {
                    let key = k.to_ascii_lowercase().replace(['_', '-'], "");
                    let reference = value.is_object() && (key.ends_with("ref") || key.ends_with("reference"));
                    let credential = !reference && (key.contains("password") || key.contains("token") || key.contains("credential") || key.contains("privatekey") || key.contains("apikey") || key.contains("accesskey") || key.contains("secretkey") || key == "authorization" || key == "clientsecret");
                    if (env_literal && k == "value") || matches!(key.as_str(), "data" | "binarydata" | "stringdata" | "command" | "args" | "httpheaders" | "cadata" | "clientkeydata" | "clientcertificatedata") || credential {
                        *value = if value.is_object() { Value::Object(value.as_object().unwrap().keys().map(|k| (k.clone(), json!("[REDACTED]"))).collect()) } else { json!("[REDACTED]") };
                    } else { walk(value); }
                }
            },
            Value::Array(a) => a.iter_mut().for_each(walk),
            Value::String(s) => *s = redact_text(s),
            _ => {},
        }
    }
    walk(v);
}

#[cfg(test)]
mod tests;
