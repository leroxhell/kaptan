use anyhow::{ensure, Result};
use serde_json::{json, Value};

pub(super) struct Projection { pub messages: Vec<Value>, pub estimated_tokens: usize, pub compacted: bool }

pub(super) fn estimate(text: &str) -> usize {
    let ascii = text.bytes().filter(u8::is_ascii).count();
    ascii.div_ceil(3) + (text.len() - ascii).div_ceil(2) + 16
}
pub(super) fn request_estimate(messages: &[Value], tools: &Value) -> usize {
    estimate(&json!({"messages":messages,"tools":tools}).to_string()) + messages.len() * 12
}

fn excerpt(text: &str, budget: usize) -> String {
    if text.len() <= budget { return text.into(); }
    let lines: Vec<&str> = text.lines().collect();
    let mut selected = std::collections::BTreeSet::new();
    let mut used = 80;
    let important = |s: &str| ["error", "failed", "backoff", "unschedulable", "oomkilled", "exitcode", "false", "denied", "refused", "timeout"].iter().any(|p| s.to_ascii_lowercase().contains(p));
    for i in (0..lines.len()).filter(|&i| important(lines[i])).chain(0..lines.len().min(6)).chain(lines.len().saturating_sub(6)..lines.len()) {
        if selected.contains(&i) { continue; }
        if used + lines[i].len() < budget { used += lines[i].len() + 1; selected.insert(i); }
    }
    if selected.is_empty() {
        let mut end = budget.saturating_sub(80).min(text.len());
        while !text.is_char_boundary(end) { end -= 1; }
        return format!("{}\n[Excerpt shortened; use read_evidence for complete lines.]", &text[..end]);
    }
    let mut out = String::new(); let mut previous = None;
    for i in selected {
        if previous.is_none_or(|p| p + 1 != i) && i > 0 { out.push_str("[…]\n"); }
        out.push_str(lines[i]); out.push('\n'); previous = Some(i);
    }
    out.push_str("[Excerpt shortened; use read_evidence for omitted lines.]"); out
}

pub(super) fn compact_result(value: &Value, text_budget: usize) -> Value {
    let mut result = value.clone();
    if let Some(sections) = result.get_mut("sections").and_then(Value::as_array_mut) {
        let per_section = (text_budget / sections.len().max(1)).max(160);
        for s in sections { s["result"] = compact_result(&s["result"], per_section); }
    }
    if let Some(rows) = result.get("rows").and_then(Value::as_array).cloned() {
        let mut keep = rows.len();
        while keep > 1 && Value::Array(rows[..keep].to_vec()).to_string().len() > text_budget { keep = keep.div_ceil(2); }
        if keep < rows.len() {
            result["rows"] = Value::Array(rows[..keep].to_vec());
            result["context_shortened"] = json!(true);
            result["rows_note"] = json!(format!("Only the first {keep} of {} rows are kept in context. Call list_resources again with narrower filters for the rest.", rows.len()));
        }
    }
    for field in ["yaml", "logs", "events", "snapshot", "text"] {
        if let Some(text) = result[field].as_str().filter(|s| s.len() > text_budget) {
            let clipped = excerpt(text, text_budget);
            result[field] = json!(clipped); result["context_shortened"] = json!(true);
        }
    }
    result
}

fn fact_card(value: &Value) -> Option<Value> {
    let evidence: Vec<Value> = value["sections"].as_array().into_iter().flatten()
        .filter_map(|s| s["result"]["evidence_id"].as_str().map(|id| json!(format!("{id} {}", s["name"].as_str().unwrap_or_default())))).collect();
    if value["facts"].is_object() {
        return Some(json!({"resource":value["resource"],"facts":value["facts"],"evidence":evidence,"partial":value["partial"],
            "context_note":"Earlier inspection reduced to its fact card. Full YAML, events and logs are stored: use read_evidence with these IDs."}));
    }
    let cards: Vec<Value> = value["sections"].as_array()?.iter().filter(|s| s["result"]["facts"].is_object())
        .map(|s| json!({"resource":s["result"]["resource"],"facts":s["result"]["facts"],"evidence_id":s["result"]["evidence_id"]})).collect();
    (!cards.is_empty()).then(|| json!({"cards":cards,"context_note":"Earlier fact cards; snapshots are stored for read_evidence."}))
}

pub(super) fn fit(original: &[Value], tools: &Value, context_tokens: usize, output_tokens: usize, calibration: f64, catalog: &Value, input_limit: Option<usize>) -> Result<Projection> {
    let limit = context_tokens.saturating_sub(output_tokens + (context_tokens / 10).max(1024));
    let limit = input_limit.map_or(limit, |cap| cap.min(limit));
    let measure = |m: &[Value]| (request_estimate(m, tools) as f64 * calibration.max(1.0)).ceil() as usize;
    let mut messages = original.to_vec();
    let mut compacted = false;
    while measure(&messages) > limit && messages.iter().rposition(|m| m["role"] == "user").unwrap_or(1) > 1 {
        messages.drain(1..3); compacted = true;
    }
    if measure(&messages) > limit {
        let exchanges: Vec<usize> = messages.iter().enumerate().filter(|(_, m)| m["tool_calls"].is_array()).map(|(i, _)| i).collect();
        if let Some(&keep_from) = exchanges.iter().rev().nth(1) {
            for m in &mut messages[..keep_from] {
                if m["role"] != "tool" { continue; }
                let Some(value) = m["content"].as_str().and_then(|s| serde_json::from_str::<Value>(s).ok()) else { continue };
                if let Some(card) = fact_card(&value) { m["content"] = json!(card.to_string()); compacted = true; }
            }
        }
    }
    for budget in [6000, 3000, 1500, 700, 320] {
        if measure(&messages) <= limit { break; }
        for m in &mut messages {
            if m["role"] == "tool" {
                if let Some(value) = m["content"].as_str().and_then(|s| serde_json::from_str::<Value>(s).ok()) {
                    m["content"] = json!(compact_result(&value, budget).to_string());
                }
            }
        }
        compacted = true;
    }
    let mut archived = false;
    while measure(&messages) > limit {
        let starts: Vec<_> = messages.iter().enumerate().filter(|(_, m)| m["tool_calls"].is_array()).map(|(i, _)| i).collect();
        if starts.len() <= 1 { break; }
        let first = starts[0]; let mut end = first + 1;
        while end < messages.len() && messages[end]["role"] == "tool" { end += 1; }
        messages.drain(first..end); compacted = true;
        if !archived {
            if let Some(last) = messages.iter_mut().rfind(|m| m["role"] == "tool") {
                let mut data: Value = serde_json::from_str(last["content"].as_str().unwrap_or("{}")).unwrap_or_else(|_| json!({}));
                data["stored_evidence"] = catalog.clone();
                data["context_note"] = json!("Earlier exchanges were omitted to fit the context. These are stored snapshots, not current cluster state. Use read_evidence for exact lines or refresh a resource for current data.");
                last["content"] = json!(data.to_string()); archived = true;
            }
        }
    }
    let estimated_tokens = measure(&messages);
    ensure!(estimated_tokens <= limit, "Вопрос и собранные данные не помещаются в настроенный context window. Сократите вопрос или укажите в настройках AI размер контекста, который действительно поддерживает сервер.");
    Ok(Projection { messages, estimated_tokens, compacted })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn projection_preserves_scope_current_question_pairs_and_valid_tool_json() {
        let mut messages = vec![json!({"role":"system","content":"READ ONLY. Fixed scope: prod/payments"}), json!({"role":"user","content":"old".repeat(3000)}), json!({"role":"assistant","content":"old answer"}), json!({"role":"user","content":"Why is api-0 failing?"})];
        for i in 0..12 {
            messages.push(json!({"role":"assistant","content":null,"tool_calls":[{"id":format!("call-{i}"),"type":"function","function":{"name":"read_resource","arguments":"{\"resource_id\":\"R1\"}"}}]}));
            messages.push(json!({"role":"tool","tool_call_id":format!("call-{i}"),"content":json!({"evidence_id":format!("E{i}"),"yaml":format!("1 | status: Failed\n{}\n900 | error: connection refused", "42 | noisy line\n".repeat(1000))}).to_string()}));
        }
        let result = fit(&messages, &json!([]), 8192, 2048, 1.0, &json!([]), None).unwrap();
        assert!(result.compacted && result.estimated_tokens < 8192 - 2048);
        assert_eq!(result.messages[0], messages[0]);
        assert_eq!(result.messages[1]["content"], "Why is api-0 failing?");
        for pair in result.messages[2..].chunks(2) {
            assert_eq!(pair[0]["tool_calls"][0]["id"], pair[1]["tool_call_id"]);
            let value: Value = serde_json::from_str(pair[1]["content"].as_str().unwrap()).unwrap();
            assert!(value.to_string().contains("connection refused"));
        }
        assert_eq!(messages.len(), 28, "Projection must not overwrite retained history");
    }
    #[test]
    fn older_inspections_become_fact_cards_before_text_is_cut() {
        let inspection = |i: usize| json!({"resource":{"id":format!("R{i}"),"name":format!("pod-{i}")},"facts":{"status":"CrashLoopBackOff","containers":[format!("app: waiting CrashLoopBackOff, restarts {i}")]},
            "sections":[{"name":"YAML","result":{"evidence_id":format!("E{i}"),"yaml":"spec: noisy\n".repeat(800)}}]});
        let mut messages = vec![json!({"role":"system","content":"READ ONLY"}), json!({"role":"user","content":"What is failing?"})];
        for i in 0..8 {
            messages.push(json!({"role":"assistant","content":null,"tool_calls":[{"id":format!("c{i}"),"type":"function","function":{"name":"inspect_resource","arguments":"{}"}}]}));
            messages.push(json!({"role":"tool","tool_call_id":format!("c{i}"),"content":inspection(i).to_string()}));
        }
        let result = fit(&messages, &json!([]), 16384, 2048, 1.0, &json!([]), None).unwrap();
        assert!(result.compacted);
        let tools: Vec<Value> = result.messages.iter().filter(|m| m["role"] == "tool").map(|m| serde_json::from_str(m["content"].as_str().unwrap()).unwrap()).collect();
        assert_eq!(tools.len(), 8, "every exchange survives as a card");
        assert!(tools[0]["facts"]["status"] == "CrashLoopBackOff" && tools[0]["evidence"][0].as_str().unwrap().starts_with("E0"));
        assert!(tools[0].get("sections").is_none());
        assert!(tools[7]["sections"].is_array(), "the latest inspection keeps its evidence");
    }
    #[test]
    fn tables_shrink_from_the_end_and_say_so() {
        let rows: Vec<Value> = (0..200).map(|i| json!({"resource_id":format!("R{i}"),"name":format!("pod-{i}"),"status":if i < 3 {"CrashLoopBackOff"} else {"Running"}})).collect();
        let compact = compact_result(&json!({"kind":"Pod","rows":rows,"total":200}), 2000);
        let kept = compact["rows"].as_array().unwrap();
        assert!(kept.len() < 200 && kept.len() >= 3);
        assert_eq!(kept[0]["status"], "CrashLoopBackOff");
        assert_eq!(compact["total"], 200);
        assert!(compact["rows_note"].as_str().unwrap().contains("of 200 rows"));
    }
    #[test]
    fn unicode_projection_is_bounded_and_does_not_hide_partial_reads() {
        let v = json!({"partial":true,"error":"Forbidden","evidence_id":"E1","yaml":"Ошибка подключения\n".repeat(1000)});
        let compact = compact_result(&v, 300);
        assert_eq!(compact["partial"], true); assert_eq!(compact["error"], "Forbidden");
        assert_eq!(compact["evidence_id"], "E1");
        assert!(compact["yaml"].as_str().unwrap().len() < 500);
    }
}
