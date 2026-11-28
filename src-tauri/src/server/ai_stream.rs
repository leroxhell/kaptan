use anyhow::{anyhow, bail, ensure, Result};
use serde_json::{json, Value};

const MAX_CONTENT_BYTES: usize = 512 * 1024;
const MAX_TOOL_CALLS: usize = 64;
const MAX_ARGUMENT_BYTES: usize = 16 * 1024;

#[derive(Default)]
pub(super) struct StreamAccumulator {
    pending: String,
    pub content: String,
    calls: Vec<(String, String, String)>,
    finish_reason: Option<Value>,
    usage: Option<Value>,
    done: bool,
}

impl StreamAccumulator {
    pub fn push(&mut self, chunk: &[u8]) -> Result<()> {
        self.pending.push_str(&String::from_utf8_lossy(chunk));
        while let Some(end) = self.pending.find('\n') {
            let line: String = self.pending.drain(..=end).collect();
            self.line(line.trim_end_matches(['\r', '\n']))?;
        }
        ensure!(self.pending.len() <= 1024 * 1024, "Ответ AI содержит слишком длинную строку потока.");
        Ok(())
    }

    fn line(&mut self, line: &str) -> Result<()> {
        let Some(data) = line.strip_prefix("data:") else { return Ok(()) };
        let data = data.trim();
        if data == "[DONE]" { self.done = true; return Ok(()); }
        if data.is_empty() { return Ok(()); }
        let v: Value = serde_json::from_str(data).map_err(|_| anyhow!("AI-провайдер вернул некорректный фрагмент потока."))?;
        if let Some(message) = v["error"]["message"].as_str().or(v["error"].as_str()) { bail!("AI-провайдер вернул ошибку в потоке: {}", super::ai_tools::clip(message, 600)); }
        if !v["usage"].is_null() { self.usage = Some(v["usage"].clone()); }
        let Some(choice) = v["choices"].as_array().and_then(|c| c.first()) else { return Ok(()) };
        if !choice["finish_reason"].is_null() { self.finish_reason = Some(choice["finish_reason"].clone()); }
        let delta = &choice["delta"];
        if let Some(text) = delta["content"].as_str() {
            ensure!(self.content.len() + text.len() <= MAX_CONTENT_BYTES, "Ответ AI превысил {} KiB.", MAX_CONTENT_BYTES / 1024);
            self.content.push_str(text);
        }
        for call in delta["tool_calls"].as_array().into_iter().flatten() {
            let index = call["index"].as_u64().unwrap_or(self.calls.len().saturating_sub(1) as u64) as usize;
            ensure!(index < MAX_TOOL_CALLS, "Модель запросила слишком много инструментов за один шаг.");
            while self.calls.len() <= index { self.calls.push(Default::default()); }
            let entry = &mut self.calls[index];
            if let Some(id) = call["id"].as_str() { entry.0.push_str(id); }
            if let Some(name) = call["function"]["name"].as_str() { entry.1.push_str(name); }
            if let Some(args) = call["function"]["arguments"].as_str() {
                ensure!(entry.2.len() + args.len() <= MAX_ARGUMENT_BYTES, "Аргументы инструмента от провайдера превысили лимит размера.");
                entry.2.push_str(args);
            }
        }
        Ok(())
    }

    pub fn has_tool_calls(&self) -> bool { !self.calls.is_empty() }
    pub fn is_done(&self) -> bool { self.done }

    pub fn finish(mut self) -> Result<Value> {
        if !self.pending.trim().is_empty() { let rest = std::mem::take(&mut self.pending); self.line(rest.trim())?; }
        let calls: Vec<Value> = self.calls.into_iter().map(|(id, name, args)| json!({"id":id,"type":"function","function":{"name":name,"arguments":if args.is_empty() { "{}".into() } else { args }}})).collect();
        let mut message = json!({"role":"assistant","content":if self.content.is_empty() { Value::Null } else { json!(self.content) }});
        if !calls.is_empty() { message["tool_calls"] = json!(calls); }
        let mut out = json!({"choices":[{"message":message,"finish_reason":self.finish_reason.unwrap_or(Value::Null)}]});
        if let Some(usage) = self.usage { out["usage"] = usage; }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_and_split_tool_calls_are_reassembled() {
        let mut s = StreamAccumulator::default();
        let stream = concat!(
            "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"Pod \"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"api-0 fails\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"list_resources\",\"arguments\":\"{\\\"kind\\\":\"}}]}}]}\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"Pod\\\"}\"}},{\"index\":1,\"id\":\"c2\",\"function\":{\"name\":\"find_problems\",\"arguments\":\"\"}}]}}]}\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n",
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":1200,\"completion_tokens\":40}}\n",
            "data: [DONE]\n",
        );
        for chunk in stream.as_bytes().chunks(17) { s.push(chunk).unwrap(); }
        assert!(s.is_done() && s.has_tool_calls());
        let v = s.finish().unwrap();
        let message = &v["choices"][0]["message"];
        assert_eq!(message["content"], "Pod api-0 fails");
        assert_eq!(message["tool_calls"][0]["function"]["name"], "list_resources");
        assert_eq!(message["tool_calls"][0]["function"]["arguments"], "{\"kind\":\"Pod\"}");
        assert_eq!(message["tool_calls"][1]["id"], "c2");
        assert_eq!(message["tool_calls"][1]["function"]["arguments"], "{}");
        assert_eq!(v["choices"][0]["finish_reason"], "tool_calls");
        assert_eq!(v["usage"]["prompt_tokens"], 1200);
    }

    #[test]
    fn stream_errors_and_oversized_fragments_fail_closed() {
        let mut s = StreamAccumulator::default();
        assert!(s.push(b"data: {\"error\":{\"message\":\"context length exceeded\"}}\n").is_err());
        let mut s = StreamAccumulator::default();
        let big = format!("data: {{\"choices\":[{{\"delta\":{{\"tool_calls\":[{{\"index\":0,\"function\":{{\"arguments\":\"{}\"}}}}]}}}}]}}\n", "x".repeat(MAX_ARGUMENT_BYTES + 1));
        assert!(s.push(big.as_bytes()).is_err());
        let mut s = StreamAccumulator::default();
        assert!(s.push(b"data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":500}]}}]}\n").is_err());
    }
}
