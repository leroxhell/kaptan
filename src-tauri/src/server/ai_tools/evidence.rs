use super::*;
use std::time::Instant;


#[derive(Clone, Serialize)]
pub(in crate::server) struct Evidence {
    pub id: String,
    pub resource_id: String,
    pub kind: String,
    pub title: String,
    pub collected_at: String,
    pub text: String,
    pub truncated: bool,
}

#[derive(Clone)]
pub(super) struct CachedRead { pub at: Instant, pub value: Value }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct EvidenceArgs {
    evidence_id: String,
    #[serde(default = "first_line")] start_line: usize,
    #[serde(default = "line_count")] line_count: usize,
}
fn first_line() -> usize { 1 }
fn line_count() -> usize { 60 }

pub(super) fn numbered(text: &str, start: usize, count: usize) -> String {
    text.lines().enumerate().skip(start.saturating_sub(1)).take(count)
        .map(|(i, line)| format!("{} | {line}", i + 1)).collect::<Vec<_>>().join("\n")
}

pub(in crate::server) fn incomplete(value: &Value) -> bool {
    value.get("error").is_some_and(|e| !e.is_null()) || value["partial"] == true || value["truncated"] == true
        || value["errors"].as_array().is_some_and(|e| !e.is_empty())
        || value["sections"].as_array().is_some_and(|items| items.iter().any(|s| incomplete(&s["result"])))
}

impl Reader {
    pub fn evidence(&self) -> &[Evidence] { &self.data.evidence }
    pub fn evidence_bytes(&self) -> usize { self.data.evidence.iter().map(|e| e.text.len()).sum() }

    pub(super) fn read_evidence(&self, a: EvidenceArgs) -> Result<Value> {
        ensure!((1..=120).contains(&a.line_count) && a.start_line > 0, "Use a positive start_line and 1–120 lines.");
        let e = self.data.evidence.iter().find(|e| e.id == a.evidence_id).ok_or_else(|| anyhow!("Unknown evidence_id. Only collected snapshots can be read."))?;
        self.source(&e.resource_id)?;
        let total = e.text.lines().count();
        ensure!(a.start_line <= total.max(1), "start_line exceeds this snapshot.");
        Ok(json!({"evidence_id":e.id,"resource_id":e.resource_id,"collected_at":e.collected_at,
            "start_line":a.start_line,"total_lines":total,"text":numbered(&e.text, a.start_line, a.line_count),
            "note":"Stored sanitized snapshot, not a new Kubernetes read. Cite [E#:line] or [E#:start-end]."}))
    }

    pub(super) fn record_evidence(&mut self, value: &mut Value) {
        if let Some(sections) = value.get_mut("sections").and_then(Value::as_array_mut) {
            for section in sections { self.record_evidence(&mut section["result"]); }
            return;
        }
        let Some(resource_id) = value["resource"]["id"].as_str().map(str::to_owned) else { return; };
        let Ok(source) = self.source(&resource_id) else { return; };
        let Some((field, kind)) = [("yaml", "yaml"), ("events", "events"), ("logs", "logs"), ("snapshot", "related")].into_iter().find(|(k, _)| value.get(k).is_some()) else { return; };
        let text = value[field].as_str().map(str::to_owned).unwrap_or_else(|| serde_json::to_string_pretty(&value[field]).unwrap_or_default());
        let text = clip(&text, 18000);
        if self.data.evidence.len() >= self.limits.evidence_count || self.evidence_bytes() + text.len() > self.limits.evidence_bytes {
            value["partial"] = json!(true);
            value["evidence_note"] = json!("Snapshot storage limit reached; do not claim this result is retained.");
            return;
        }
        let title = if kind == "logs" { format!("{} logs · {}", if value["previous"] == true { "Previous" } else { "Current" }, value["container"].as_str().unwrap_or("container")) }
            else { format!("{} · {}", source.kind, kind) };
        let evidence = Evidence {
            id: format!("E{}", self.data.evidence.len() + 1), resource_id, kind: kind.into(), title,
            collected_at: value["collected_at"].as_str().unwrap_or_default().into(),
            truncated: value["truncated"] == true || value["limited"] == true || text.ends_with("[truncated]"), text,
        };
        value["evidence_id"] = json!(evidence.id);
        value[field] = json!(numbered(&evidence.text, 1, usize::MAX));
        value["citation"] = json!(format!("[{}] or [{}:line]; numbered lines refer to this snapshot", evidence.id, evidence.id));
        self.data.evidence.push(evidence);
    }
}
