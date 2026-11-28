use std::time::Duration;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct AiOptions {
    pub context_tokens: usize,
    pub thinking: Thinking,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tool_calls: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_limit_minutes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub knowledge: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Thinking { #[default] Server, QwenOff }

impl Default for AiOptions {
    fn default() -> Self { Self { context_tokens: 16384, thinking: Thinking::Server, max_tool_calls: None, time_limit_minutes: None, knowledge: None } }
}

pub const TOOL_CALLS_RANGE: std::ops::RangeInclusive<usize> = 8..=400;
pub const TIME_LIMIT_RANGE: std::ops::RangeInclusive<u64> = 2..=60;
pub const MAX_KNOWLEDGE_BYTES: usize = 16 * 1024;

impl AiOptions {
    pub fn validate(&self) -> Result<(), String> {
        if !(8192..=262144).contains(&self.context_tokens) {
            return Err("Context window должен быть от 8192 до 262144 tokens. Укажите размер, настроенный на сервере модели.".into());
        }
        if self.max_tool_calls.is_some_and(|n| !TOOL_CALLS_RANGE.contains(&n)) {
            return Err(format!("Лимит вызовов инструментов должен быть от {} до {}.", TOOL_CALLS_RANGE.start(), TOOL_CALLS_RANGE.end()));
        }
        if self.time_limit_minutes.is_some_and(|n| !TIME_LIMIT_RANGE.contains(&n)) {
            return Err(format!("Лимит времени должен быть от {} до {} минут.", TIME_LIMIT_RANGE.start(), TIME_LIMIT_RANGE.end()));
        }
        if self.knowledge.as_deref().is_some_and(|k| k.len() > MAX_KNOWLEDGE_BYTES || k.chars().any(|c| c.is_control() && c != '\n' && c != '\t' && c != '\r')) {
            return Err(format!("Знания команды: не больше {} KiB текста без управляющих символов.", MAX_KNOWLEDGE_BYTES / 1024));
        }
        Ok(())
    }

    pub fn budget(&self) -> Budget {
        let ctx = self.context_tokens.clamp(8192, 262144);
        let tool_calls = self.max_tool_calls.map(|n| n.clamp(*TOOL_CALLS_RANGE.start(), *TOOL_CALLS_RANGE.end())).unwrap_or((ctx / 2048).clamp(24, 120));
        let minutes = self.time_limit_minutes.map(|n| n.clamp(*TIME_LIMIT_RANGE.start(), *TIME_LIMIT_RANGE.end())).unwrap_or(match ctx {
            0..=32767 => 5,
            32768..=131071 => 10,
            _ => 20,
        });
        let large = ctx >= 65536;
        Budget {
            tool_calls,
            rounds: (tool_calls / 2).clamp(12, 80),
            tool_bytes: (ctx * 16).clamp(256 * 1024, 4 * 1024 * 1024),
            calls_per_step: (ctx / 8192).clamp(8, 16),
            result_bytes: (ctx * 3 / 4).clamp(12_000, 32_000),
            evidence_count: (ctx / 256).clamp(64, 512),
            evidence_bytes: (ctx * 32).clamp(512 * 1024, 8 * 1024 * 1024),
            answer_tokens: if large { 4096 } else { 2048 },
            answer_bytes: if large { 48_000 } else { 24_000 },
            search_matches: (ctx / 2048).clamp(30, 100),
            search_pages: if large { 4 } else { 2 },
            list_rows: (ctx / 1024).clamp(50, 250),
            resource_refs: (ctx / 256).clamp(120, 1024),
            time: Duration::from_secs(minutes * 60),
            model_timeout: Duration::from_secs((ctx as u64 / 1024).clamp(75, 300)),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Budget {
    pub tool_calls: usize,
    pub rounds: usize,
    pub tool_bytes: usize,
    pub calls_per_step: usize,
    pub result_bytes: usize,
    pub evidence_count: usize,
    pub evidence_bytes: usize,
    pub answer_tokens: usize,
    pub answer_bytes: usize,
    pub search_matches: usize,
    pub search_pages: usize,
    pub list_rows: usize,
    pub resource_refs: usize,
    pub time: Duration,
    pub model_timeout: Duration,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_windows_keep_the_tuned_limits_and_large_ones_scale() {
        let small = AiOptions::default().budget();
        assert_eq!((small.tool_calls, small.rounds, small.tool_bytes, small.calls_per_step), (24, 12, 256 * 1024, 8));
        assert_eq!((small.evidence_count, small.evidence_bytes, small.search_matches, small.answer_tokens), (64, 512 * 1024, 30, 2048));
        assert_eq!(small.time, Duration::from_secs(300));
        assert_eq!(small.model_timeout, Duration::from_secs(75));

        let large = AiOptions { context_tokens: 262144, ..Default::default() }.budget();
        assert_eq!(large.tool_calls, 120);
        assert_eq!(large.rounds, 60);
        assert_eq!(large.tool_bytes, 4 * 1024 * 1024);
        assert_eq!(large.calls_per_step, 16);
        assert_eq!(large.evidence_count, 512);
        assert_eq!(large.search_matches, 100);
        assert_eq!(large.time, Duration::from_secs(20 * 60));
        assert_eq!(large.model_timeout, Duration::from_secs(256));
    }

    #[test]
    fn explicit_overrides_win_and_are_validated() {
        let options = AiOptions { context_tokens: 32768, max_tool_calls: Some(200), time_limit_minutes: Some(30), ..Default::default() };
        assert!(options.validate().is_ok());
        let budget = options.budget();
        assert_eq!((budget.tool_calls, budget.rounds, budget.time), (200, 80, Duration::from_secs(1800)));
        assert!(AiOptions { max_tool_calls: Some(1000), ..Default::default() }.validate().is_err());
        assert!(AiOptions { time_limit_minutes: Some(0), ..Default::default() }.validate().is_err());
        assert!(AiOptions { knowledge: Some("DC = topology.kubernetes.io/zone\n\tprod = *-prod".into()), ..Default::default() }.validate().is_ok());
        assert!(AiOptions { knowledge: Some("x".repeat(MAX_KNOWLEDGE_BYTES + 1)), ..Default::default() }.validate().is_err());
        assert!(AiOptions { knowledge: Some("bell\u{7}".into()), ..Default::default() }.validate().is_err());
    }
}
