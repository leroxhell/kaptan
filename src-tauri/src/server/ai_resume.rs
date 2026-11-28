use super::ai_tools::{ReaderData, Scope, ResourceTarget};
use crate::{ai_config::AiOptions, state::SharedState};
use anyhow::{anyhow, ensure, Result};
use serde::Serialize;
use serde_json::Value;
use std::{collections::BTreeMap, time::{Duration, Instant}};

const RETENTION: Duration = Duration::from_secs(300);

#[derive(Clone, Default, Serialize)]
pub(super) struct Stats {
    pub model_calls: usize, pub tool_calls: usize, pub cached_reads: usize, pub partial_reads: usize,
    pub input_tokens: u64, pub output_tokens: u64, pub usage_available: bool,
    pub estimated_tokens: usize, pub context_tokens: usize, pub compactions: usize,
    pub elapsed_ms: u64,
}

#[derive(Clone)]
pub(super) struct Checkpoint {
    pub scope: Scope, pub endpoint: String, pub model: String, pub options: AiOptions, pub question: String,
    pub resource: Option<ResourceTarget>,
    pub messages: Vec<Value>, pub reader: ReaderData, pub round: usize, pub next_step: usize,
    pub calls: usize, pub tool_bytes: usize, pub stats: Stats, pub calibration: f64,
    pub active_elapsed: Duration, pub unchanged_rounds: usize, pub input_limit: Option<usize>,
    pub plan: Option<Value>,
}
struct Entry { checkpoint: Checkpoint, updated: Instant, running: bool }
#[derive(Default)]
pub(crate) struct ResumeStore { entries: BTreeMap<String, Entry> }

impl ResumeStore {
    pub(super) fn discard(&mut self, ids: &[String]) {
        for id in ids { self.entries.remove(id); }
    }
    fn prune(&mut self) { self.entries.retain(|_, e| e.running || e.updated.elapsed() < RETENTION); }
    pub(super) fn start(&mut self, id: Option<&str>, initial: Checkpoint) -> Result<(String, Checkpoint)> {
        self.prune();
        if let Some(id) = id {
            let entry = self.entries.get_mut(id).ok_or_else(|| anyhow!("Сохранённое расследование истекло. Начните новый анализ, чтобы собрать свежие данные."))?;
            ensure!(!entry.running, "Это расследование уже выполняется.");
            let c = &entry.checkpoint;
            ensure!(c.scope == initial.scope && c.endpoint == initial.endpoint && c.model == initial.model && c.options == initial.options && c.question == initial.question && c.resource == initial.resource,
                "Расследование относится к другой области, провайдеру или вопросу. Начните новый анализ.");
            ensure!(c.active_elapsed < c.options.budget().time, "Время на расследование исчерпано. Задайте более узкий уточняющий вопрос.");
            entry.running = true; entry.updated = Instant::now();
            return Ok((id.into(), c.clone()));
        }
        if self.entries.len() >= 4 {
            let oldest = self.entries.iter().filter(|(_, e)| !e.running).min_by_key(|(_, e)| e.updated).map(|(id, _)| id.clone());
            if let Some(id) = oldest { self.entries.remove(&id); }
        }
        ensure!(self.entries.len() < 4, "Выполняется слишком много расследований.");
        let id = format!("{:032x}", rand::random::<u128>());
        self.entries.insert(id.clone(), Entry { checkpoint: initial.clone(), updated: Instant::now(), running: true });
        Ok((id, initial))
    }
}

pub(super) struct Lease { pub id: String, state: SharedState, started: Instant, previous: Duration, limit: Duration }
impl Lease {
    pub fn new(id: String, state: SharedState, previous: Duration, limit: Duration) -> Self { Self { id, state, started: Instant::now(), previous, limit } }
    pub fn elapsed(&self) -> Duration { self.previous + self.started.elapsed() }
    pub fn remaining(&self) -> Duration { self.limit.saturating_sub(self.elapsed()) }
    pub fn save(&self, mut checkpoint: Checkpoint) -> Result<()> {
        checkpoint.active_elapsed = self.elapsed();
        let mut store = self.state.ai_resume.lock().map_err(|_| anyhow!("Восстановление расследования недоступно."))?;
        if let Some(e) = store.entries.get_mut(&self.id) { e.checkpoint = checkpoint; e.updated = Instant::now(); }
        Ok(())
    }
    pub fn finish(&self) { if let Ok(mut store) = self.state.ai_resume.lock() { store.entries.remove(&self.id); } }
}
impl Drop for Lease {
    fn drop(&mut self) {
        if let Ok(mut store) = self.state.ai_resume.lock() {
            if let Some(e) = store.entries.get_mut(&self.id) {
                e.running = false; e.updated = Instant::now(); e.checkpoint.active_elapsed = self.elapsed();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Checkpoint {
        Checkpoint { scope: Scope { contexts: vec!["prod".into()], namespaces: vec!["team".into()] }, endpoint: "https://model/v1/chat/completions".into(), model: "qwen".into(), options: Default::default(), question: "Inspect api".into(),
            resource: None, messages: vec![], reader: Default::default(), round: 3, next_step: 5, calls: 5, tool_bytes: 10000, stats: Default::default(), calibration: 1.0, active_elapsed: Duration::from_secs(30), unchanged_rounds: 0, input_limit: None, plan: None }
    }
    #[test]
    fn recovery_is_bound_to_scope_provider_question_and_existing_budget() {
        let mut store = ResumeStore::default();
        let (id, _) = store.start(None, fixture()).unwrap();
        assert!(store.start(Some(&id), fixture()).is_err(), "Concurrent resume must fail");
        store.entries.get_mut(&id).unwrap().running = false;
        let mut changed = fixture(); changed.scope.contexts = vec!["other-prod".into()];
        assert!(store.start(Some(&id), changed).is_err());
        let mut changed = fixture(); changed.endpoint = "https://other-model".into();
        assert!(store.start(Some(&id), changed).is_err());
        let mut changed = fixture(); changed.resource = Some(ResourceTarget { ctx: "prod".into(), kind: "Pod".into(), name: "api".into(), ns: Some("team".into()), uid: "different".into() });
        assert!(store.start(Some(&id), changed).is_err());
        let mut changed = fixture(); changed.question = "Delete api".into();
        assert!(store.start(Some(&id), changed).is_err());
        let (_, restored) = store.start(Some(&id), fixture()).unwrap();
        assert_eq!(restored.calls, 5); assert_eq!(restored.round, 3); assert_eq!(restored.tool_bytes, 10000);
        assert_eq!(restored.active_elapsed, Duration::from_secs(30));
        store.discard(std::slice::from_ref(&id));
        assert!(store.start(Some(&id), fixture()).is_err(), "New chat must discard recovery data");
    }
    #[test]
    fn recovery_storage_is_bounded_and_expired_or_exhausted_runs_cannot_resume() {
        let mut store = ResumeStore::default(); let mut ids = Vec::new();
        for _ in 0..8 { let (id, _) = store.start(None, fixture()).unwrap(); store.entries.get_mut(&id).unwrap().running = false; ids.push(id); }
        assert_eq!(store.entries.len(), 4); assert!(store.start(Some(&ids[0]), fixture()).is_err());
        let id = ids.last().unwrap();
        store.entries.get_mut(id).unwrap().checkpoint.active_elapsed = AiOptions::default().budget().time;
        assert!(store.start(Some(id), fixture()).is_err());
        store.entries.get_mut(id).unwrap().updated = Instant::now() - RETENTION - Duration::from_secs(1);
        assert!(store.start(Some(id), fixture()).is_err());
    }
}
