use std::io::Read;
use std::path::PathBuf;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use flate2::read::GzDecoder;
use futures::stream::{self, StreamExt};
use jiff::Timestamp;
use k8s_openapi::api::core::v1::Secret;
use kube::api::ListParams;
use kube::core::PartialObjectMeta;
use kube::{Api, Client};
use serde::Serialize;
use serde_json::Value;

use crate::error::ApiError;

const HELM_METADATA_CONCURRENCY: usize = 8;

#[derive(Debug, Clone, Serialize)]
pub struct HelmReleaseMeta {
    pub name: String,
    pub namespace: String,
    pub revision: i64,
    pub status: String,
    pub updated: String,
    pub storage_key: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct HelmRelease {
    pub name: String,
    pub namespace: String,
    pub revision: i64,
    pub status: String,
    pub chart: String,
    pub chart_version: String,
    pub app_version: String,
    pub updated: String,
    pub description: String,
}

fn decode_release_blob(raw: &[u8]) -> Result<Value, ApiError> {
    if raw.len() > 4 * 1024 * 1024 { return Err(ApiError::bad("Данные Helm release слишком большие")); }
    let b64_str = std::str::from_utf8(raw)
        .map_err(|e| ApiError::internal(format!("Не удалось декодировать Helm release (UTF-8): {}", e)))?;
    let gz = B64
        .decode(b64_str.trim())
        .map_err(|e| ApiError::internal(format!("Не удалось декодировать Helm release (base64): {}", e)))?;
    const MAX_RELEASE: u64 = 16 * 1024 * 1024;
    let mut decoder = GzDecoder::new(&gz[..]).take(MAX_RELEASE + 1);
    let mut out = String::new();
    decoder
        .read_to_string(&mut out)
        .map_err(|e| ApiError::internal(format!("Не удалось распаковать Helm release (gzip): {}", e)))?;
    if out.len() as u64 > MAX_RELEASE { return Err(ApiError::bad("Декодированный Helm release превышает 16 MiB")); }
    serde_json::from_str(&out).map_err(|e| ApiError::internal(format!("Не удалось разобрать Helm release (JSON): {}", e)))
}

fn release_summary(v: &Value, ns: &str) -> HelmRelease {
    let s = |p: &Value| p.as_str().unwrap_or("").to_string();
    HelmRelease {
        name: s(&v["name"]),
        namespace: ns.to_string(),
        revision: v["version"].as_i64().unwrap_or(0),
        status: s(&v["info"]["status"]),
        chart: s(&v["chart"]["metadata"]["name"]),
        chart_version: s(&v["chart"]["metadata"]["version"]),
        app_version: s(&v["chart"]["metadata"]["appVersion"]),
        updated: s(&v["info"]["last_deployed"]),
        description: s(&v["info"]["description"]),
    }
}

fn release_meta(meta: PartialObjectMeta<Secret>) -> Option<HelmReleaseMeta> {
    let metadata = meta.metadata;
    let labels = metadata.labels.as_ref()?;
    if labels.get("owner").map(String::as_str) != Some("helm") {
        return None;
    }

    let name = labels.get("name")?.trim().to_string();
    let namespace = metadata.namespace.as_deref()?.trim().to_string();
    let storage_key = metadata.name.as_deref()?.trim().to_string();
    let revision = labels.get("version")?.parse::<i64>().ok()?;
    if name.is_empty() || namespace.is_empty() || storage_key.is_empty() || revision < 1 {
        return None;
    }

    let updated = ["modifiedAt", "createdAt"]
        .iter()
        .find_map(|key| labels.get(*key))
        .and_then(|raw| raw.parse::<i64>().ok())
        .and_then(|seconds| Timestamp::from_second(seconds).ok())
        .map(|value| value.to_string())
        .or_else(|| metadata.creation_timestamp.as_ref().map(|value| value.0.to_string()))
        .unwrap_or_default();

    Some(HelmReleaseMeta {
        name,
        namespace,
        revision,
        status: labels
            .get("status")
            .filter(|value| !value.trim().is_empty())
            .cloned()
            .unwrap_or_else(|| "unknown".into()),
        updated,
        storage_key,
    })
}

fn latest_release_metas(metas: impl IntoIterator<Item = PartialObjectMeta<Secret>>) -> Vec<HelmReleaseMeta> {
    use std::collections::HashMap;

    let mut latest: HashMap<(String, String), HelmReleaseMeta> = HashMap::new();
    for summary in metas.into_iter().filter_map(release_meta) {
        let key = (summary.namespace.clone(), summary.name.clone());
        match latest.get(&key) {
            Some(current) if current.revision >= summary.revision => {}
            _ => {
                latest.insert(key, summary);
            }
        }
    }

    let mut out: Vec<_> = latest.into_values().collect();
    out.sort_by(|a, b| (&a.namespace, &a.name).cmp(&(&b.namespace, &b.name)));
    out
}

async fn list_release_metadata(
    client: Client,
    namespaces: &[String],
) -> Result<Vec<PartialObjectMeta<Secret>>, ApiError> {
    let lp = ListParams::default().labels("owner=helm");
    if namespaces.is_empty() {
        let api: Api<Secret> = Api::all(client);
        return Ok(api.list_metadata(&lp).await?.items);
    }

    let chunks: Vec<Result<Vec<PartialObjectMeta<Secret>>, kube::Error>> = stream::iter(namespaces.iter().cloned())
        .map(|namespace| {
            let client = client.clone();
            async move {
                let api: Api<Secret> = Api::namespaced(client, &namespace);
                api.list_metadata(&ListParams::default().labels("owner=helm"))
                    .await
                    .map(|list| list.items)
            }
        })
        .buffer_unordered(HELM_METADATA_CONCURRENCY)
        .collect()
        .await;

    let mut out = Vec::new();
    for chunk in chunks {
        out.extend(chunk?);
    }
    Ok(out)
}

pub async fn list_releases(client: Client, namespaces: &[String]) -> Result<Vec<HelmReleaseMeta>, ApiError> {
    let metas = list_release_metadata(client, namespaces).await?;
    Ok(latest_release_metas(metas))
}

#[derive(Debug, Serialize)]
pub struct HelmReleaseDetail {
    pub summary: HelmRelease,
    pub values: Value,
    pub chart_values: Value,
    pub manifest: String,
    pub notes: String,
    pub hooks: Vec<Value>,
}

pub async fn release_history(client: Client, ns: &str, name: &str) -> Result<Vec<HelmReleaseMeta>, ApiError> {
    let api: Api<Secret> = Api::namespaced(client, ns);
    let lp = ListParams::default().labels(&format!("owner=helm,name={}", name));
    let mut history: Vec<_> = api
        .list_metadata(&lp)
        .await?
        .items
        .into_iter()
        .filter_map(release_meta)
        .filter(|release| release.name == name && release.namespace == ns)
        .collect();
    history.sort_by_key(|release| release.revision);
    Ok(history)
}

pub(crate) async fn latest_release_meta(client: Client, ns: &str, name: &str) -> Result<HelmReleaseMeta, ApiError> {
    release_history(client, ns, name)
        .await?
        .into_iter()
        .max_by_key(|release| release.revision)
        .ok_or_else(|| ApiError::not_found(format!("Release {} не найден в namespace {}", name, ns)))
}

pub async fn release_detail(
    client: Client,
    ns: &str,
    name: &str,
    revision: Option<i64>,
    storage_key: Option<&str>,
) -> Result<HelmReleaseDetail, ApiError> {
    let (expected_revision, key) = match (revision, storage_key) {
        (Some(revision), Some(storage_key)) => {
            let storage_key = storage_key.trim();
            if revision < 1 || storage_key.is_empty() {
                return Err(ApiError::bad("Некорректная revision Helm release"));
            }
            (revision, storage_key.to_string())
        }
        (None, None) => {
            let latest = latest_release_meta(client.clone(), ns, name).await?;
            (latest.revision, latest.storage_key)
        }
        _ => {
            return Err(ApiError::bad(
                "revision и storage_key нужно передавать вместе",
            ));
        }
    };

    let (latest, _) = release_snapshot(client, ns, name, expected_revision, &key).await?;

    Ok(HelmReleaseDetail {
        summary: release_summary(&latest, ns),
        values: latest["config"].clone(),
        chart_values: latest["chart"]["values"].clone(),
        manifest: latest["manifest"].as_str().unwrap_or("").to_string(),
        notes: latest["info"]["notes"].as_str().unwrap_or("").to_string(),
        hooks: latest["hooks"].as_array().into_iter().flatten().map(|hook| serde_json::json!({
            "name": hook["name"], "manifest": hook["manifest"]
        })).collect(),
    })
}

pub(crate) async fn release_snapshot(
    client: Client, ns: &str, name: &str, expected_revision: i64, key: &str,
) -> Result<(Value, kube::core::ObjectMeta), ApiError> {
    let api: Api<Secret> = Api::namespaced(client, ns);
    let secret = api.get(key).await?;
    let labels = secret.metadata.labels.as_ref();
    let stored_name = labels.and_then(|value| value.get("name")).map(String::as_str);
    let stored_owner = labels.and_then(|value| value.get("owner")).map(String::as_str);
    let stored_revision = labels
        .and_then(|value| value.get("version"))
        .and_then(|value| value.parse::<i64>().ok());
    if stored_owner != Some("helm")
        || stored_name != Some(name)
        || stored_revision != Some(expected_revision)
    {
        return Err(ApiError::conflict("Helm release изменился; обновите список release"));
    }

    let data = secret
        .data
        .as_ref()
        .and_then(|value| value.get("release"))
        .ok_or_else(|| ApiError::internal(format!("Нет данных release в {}/{}", ns, key)))?;
    let latest = decode_release_blob(&data.0)?;
    if latest["name"].as_str() != Some(name)
        || latest["version"].as_i64() != Some(expected_revision)
    {
        return Err(ApiError::conflict("Декодированный Helm release не совпадает с выбранной revision"));
    }

    if latest["namespace"].as_str() != Some(ns) {
        return Err(ApiError::conflict("Namespace декодированного Helm release не совпадает"));
    }
    Ok((latest, secret.metadata))
}

pub fn find_helm() -> Option<PathBuf> {
    let candidates = [
        "/opt/homebrew/bin/helm",
        "/usr/local/bin/helm",
        "/usr/bin/helm",
        "/home/linuxbrew/.linuxbrew/bin/helm",
    ];
    for c in candidates {
        let p = PathBuf::from(c);
        if p.exists() {
            return Some(p);
        }
    }
    if let Ok(path) = std::env::var("PATH") {
        for dir in path.split(':') {
            let p = PathBuf::from(dir).join("helm");
            if p.exists() {
                return Some(p);
            }
        }
    }
    None
}

pub async fn run_helm(ctx: &str, args: &[&str]) -> Result<String, ApiError> {
    let helm = find_helm().ok_or_else(|| ApiError::not_found("Helm CLI не найден"))?;
    let scoped = crate::kubecfg::write_scoped_kubeconfig(ctx).await?;
    use tokio::io::AsyncReadExt;
    use std::process::Stdio;
    let mut child = tokio::process::Command::new(helm)
        .args(args).arg("--kube-context").arg(ctx)
        .env("KUBECONFIG", &scoped.kubeconfig)
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .kill_on_drop(true).spawn()?;
    async fn bounded_output(reader: impl tokio::io::AsyncRead + Unpin) -> std::io::Result<Vec<u8>> {
        const MAX: usize = 2 * 1024 * 1024;
        let mut output = Vec::new();
        reader.take((MAX + 1) as u64).read_to_end(&mut output).await?;
        if output.len() > MAX { return Err(std::io::Error::other("Вывод Helm превысил 2 MiB; проверьте статус release перед повтором")); }
        Ok(output)
    }
    let stdout = child.stdout.take().ok_or_else(|| ApiError::internal("stdout Helm недоступен"))?;
    let stderr = child.stderr.take().ok_or_else(|| ApiError::internal("stderr Helm недоступен"))?;
    let result = tokio::time::timeout(std::time::Duration::from_secs(300), async {
        tokio::try_join!(child.wait(), bounded_output(stdout), bounded_output(stderr))
    }).await;
    let (status, stdout, stderr) = match result {
        Ok(Ok(result)) => result,
        error => {
            crate::server::helm_upgrade::stop_gracefully(&mut child).await;
            return Err(ApiError::internal(match error {
                Ok(Err(error)) => error.to_string(),
                _ => "Helm не завершился за 5 минут. Проверьте статус release перед повтором: операция могла выполниться частично.".into(),
            }));
        }
    };
    scoped.cleanup();
    let stdout = String::from_utf8_lossy(&stdout).to_string();
    let stderr = String::from_utf8_lossy(&stderr).to_string();
    if status.success() { Ok(if stdout.is_empty() { stderr } else { stdout }) }
    else { Err(ApiError::internal(if stderr.is_empty() { stdout } else { stderr })) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn meta(name: &str, namespace: &str, revision: i64, status: &str, updated: i64) -> PartialObjectMeta<Secret> {
        PartialObjectMeta {
            metadata: kube::core::ObjectMeta {
                name: Some(format!("sh.helm.release.v1.{}.v{}", name, revision)),
                namespace: Some(namespace.into()),
                labels: Some(BTreeMap::from([
                    ("owner".into(), "helm".into()),
                    ("name".into(), name.into()),
                    ("version".into(), revision.to_string()),
                    ("status".into(), status.into()),
                    ("modifiedAt".into(), updated.to_string()),
                ])),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    #[test]
    fn metadata_list_keeps_only_the_latest_revision() {
        let releases = latest_release_metas([
            meta("api", "prod", 1, "superseded", 1_700_000_000),
            meta("worker", "prod", 2, "deployed", 1_700_000_050),
            meta("api", "prod", 3, "deployed", 1_700_000_100),
        ]);

        assert_eq!(releases.len(), 2);
        let api = releases.iter().find(|release| release.name == "api").unwrap();
        assert_eq!(api.revision, 3);
        assert_eq!(api.status, "deployed");
        assert_eq!(api.storage_key, "sh.helm.release.v1.api.v3");
    }

    #[test]
    fn metadata_timestamp_is_returned_as_a_browser_friendly_instant() {
        let release = release_meta(meta("api", "prod", 1, "deployed", 1_700_000_000)).unwrap();
        assert_eq!(release.updated, "2023-11-14T22:13:20Z");
    }
}
