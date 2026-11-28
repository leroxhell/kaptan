mod cli;
mod execute;
mod plan;
mod preview;
mod registry;
pub(crate) mod scope;
pub(super) mod values;
mod yaml;

pub use execute::start;
pub use preview::preview;
pub use registry::{list, status, HelmUpgrades};
pub(crate) use cli::stop_gracefully;
pub(super) use registry::lock_target;
use cli::command;
use preview::check_revision;

use crate::{error::ApiError, helm, state::SharedState};
use plan::{Change, ChartSource, Objects};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    path::{Path as FilePath, PathBuf},
    time::{Duration, SystemTime},
};
use tempfile::TempDir;

const PREVIEW_TTL: Duration = Duration::from_secs(600);

struct Prepared {
    public: UpgradePreview,
    _directory: TempDir,
    chart_path: PathBuf,
    values_path: PathBuf,
    chart_digest: [u8; 32],
    values_digest: [u8; 32],
    helm_path: PathBuf,
    helm_stamp: (u64, SystemTime),
    major: u32,
    binding: [u8; 32],
    baseline: Option<SecretPin>,
    resources: Vec<crate::state::ResourceInfo>,
    storage_key: String,
    uid: String,
    resource_version: String,
    rendered: Objects,
    values: Value,
}
struct SecretPin {
    revision: i64,
    key: String,
    uid: String,
    resource_version: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PreviewRequest {
    ns: String,
    name: String,
    expected_revision: i64,
    values_yaml: String,
    source: ChartSource,
    timeout_seconds: u64,
}

#[derive(Clone, Serialize)]
pub struct UpgradePreview {
    id: String,
    ctx: String,
    ns: String,
    name: String,
    revision: i64,
    chart: String,
    chart_version: String,
    source: ChartSource,
    timeout_seconds: u64,
    expires_at: String,
    values_before: String,
    values_after: String,
    changes: Vec<Change>,
    warnings: Vec<String>,
}

#[derive(Clone, Serialize)]
pub struct UpgradeStatus {
    id: String,
    ctx: String,
    ns: String,
    name: String,
    phase: String,
    message: String,
    revision: Option<i64>,
    release_status: Option<String>,
    started_at: String,
    finished_at: Option<String>,
    resource_manifest: String,
    hooks: Vec<Value>,
}
impl UpgradeStatus {
    fn active(&self) -> bool {
        matches!(self.phase.as_str(), "checking" | "running")
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StartRequest {
    preview_id: String,
}

pub(crate) fn validate_source_preferences(value: &Value) -> Result<(), String> {
    let sources = value
        .as_object()
        .filter(|o| o.len() <= 100)
        .ok_or("Некорректные настройки источников Helm")?;
    for (key, source) in sources {
        let target: Vec<String> =
            serde_json::from_str(key).map_err(|_| "Некорректная цель источника Helm")?;
        if target.len() != 3 || target.iter().any(|s| s.is_empty() || s.len() > 1024) {
            return Err("Некорректная цель источника Helm".into());
        }
        let source: ChartSource = serde_json::from_value(source.clone())
            .map_err(|_| "Настройки Helm могут содержать только источники chart")?;
        plan::validate_source(&source).map_err(|_| "Источник Helm некорректен или содержит учётные данные")?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn saved_chart_sources_cannot_hide_credentials_or_values() {
        let key = serde_json::to_string(&["stage", "apps", "api"]).unwrap();
        assert!(validate_source_preferences(
            &json!({&key:{"reference":"oci://registry.example/team/chart"}})
        )
        .is_ok());
        assert!(validate_source_preferences(
            &json!({&key:{"reference":"team/chart","password":"dont-store"}})
        )
        .is_err());
        assert!(validate_source_preferences(
            &json!({&key:{"reference":"chart","repository":"https://u:p@example.test"}})
        )
        .is_err());
    }
}
