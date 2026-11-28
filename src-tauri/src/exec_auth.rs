use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use jiff::Timestamp;
use kube::config::{ExecAuthCluster, ExecConfig, Kubeconfig};
use secrecy::SecretString;
use serde::{Deserialize, Serialize};
use tokio::process::Command;

use crate::error::ApiError;
use crate::kubecfg::home_dir;

const EXEC_TIMEOUT: Duration = Duration::from_secs(180);
const EXPIRY_SKEW_SECS: i64 = 10;

fn tool_search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|value| {
            std::env::split_paths(&value)
                .filter(|path| !path.as_os_str().is_empty())
                .collect()
        })
        .unwrap_or_default();

    if let Some(home) = home_dir() {
        dirs.push(home.join(".local/bin"));
        dirs.push(home.join(".krew/bin"));
        dirs.push(home.join("bin"));
    }

    #[cfg(target_os = "macos")]
    dirs.extend(
        [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/opt/local/bin",
            "/usr/bin",
            "/bin",
        ]
        .into_iter()
        .map(PathBuf::from),
    );

    #[cfg(all(unix, not(target_os = "macos")))]
    dirs.extend(
        [
            "/home/linuxbrew/.linuxbrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/snap/bin",
        ]
        .into_iter()
        .map(PathBuf::from),
    );

    let mut seen = HashSet::new();
    dirs.retain(|path| seen.insert(path.clone()));
    dirs
}

pub fn ensure_gui_path() {
    let dirs = tool_search_dirs();
    match std::env::join_paths(&dirs) {
        Ok(path) => std::env::set_var("PATH", path),
        Err(error) => tracing::warn!("could not extend PATH for external tools: {}", error),
    }
}

fn command_is_path(command: &str) -> bool {
    let path = Path::new(command);
    path.is_absolute() || command.contains('/') || command.contains('\\')
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .map(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable(path: &Path) -> bool {
    path.is_file()
}

fn command_candidates(dir: &Path, command: &str) -> Vec<PathBuf> {
    let exact = dir.join(command);
    #[cfg(windows)]
    {
        if Path::new(command).extension().is_some() {
            return vec![exact];
        }
        let mut candidates = vec![exact];
        let extensions = std::env::var("PATHEXT").unwrap_or_else(|_| ".EXE;.CMD;.BAT".into());
        candidates.extend(
            extensions
                .split(';')
                .filter(|extension| !extension.is_empty())
                .map(|extension| dir.join(format!("{}{}", command, extension.to_ascii_lowercase()))),
        );
        candidates
    }
    #[cfg(not(windows))]
    {
        vec![exact]
    }
}

fn resolve_in(command: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    if command_is_path(command) {
        let path = PathBuf::from(command);
        return is_executable(&path).then_some(path);
    }
    dirs.iter()
        .flat_map(|dir| command_candidates(dir, command))
        .find(|path| is_executable(path))
}

fn missing_plugin_error(ctx: &str, exec: &ExecConfig, command: &str) -> ApiError {
    let searched = tool_search_dirs()
        .into_iter()
        .map(|path| path.display().to_string())
        .collect::<Vec<_>>()
        .join(", ");
    let hint = exec
        .install_hint
        .as_deref()
        .filter(|hint| !hint.trim().is_empty())
        .map(|hint| format!(" Подсказка по установке из kubeconfig: {}", hint.trim()))
        .unwrap_or_default();
    ApiError::internal(format!(
        "Exec plugin '{}' для context '{}' не найден или не является исполняемым. Установите его и перезапустите Kaptan или укажите абсолютный путь в users[].user.exec.command.{} Проверенные каталоги: {}",
        command, ctx, hint, searched
    ))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExecCredentialRequest<'a> {
    api_version: &'a str,
    kind: &'static str,
    spec: ExecCredentialRequestSpec,
}

#[derive(Serialize)]
struct ExecCredentialRequestSpec {
    interactive: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    cluster: Option<ExecAuthCluster>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecCredentialResponse {
    api_version: Option<String>,
    status: Option<ExecCredentialStatus>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecCredentialStatus {
    expiration_timestamp: Option<String>,
    token: Option<String>,
    client_certificate_data: Option<String>,
    client_key_data: Option<String>,
}

fn exec_env(exec: &ExecConfig) -> impl Iterator<Item = (&str, &str)> {
    exec.env
        .iter()
        .flatten()
        .filter_map(|entry: &HashMap<String, String>| {
            Some((entry.get("name")?.as_str(), entry.get("value")?.as_str()))
        })
}

fn stderr_message(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let trimmed = text.trim();
    const LIMIT: usize = 4_000;
    if trimmed.chars().count() <= LIMIT {
        return trimmed.to_string();
    }
    format!("{}…", trimmed.chars().take(LIMIT).collect::<String>())
}

async fn run_plugin(
    ctx: &str,
    exec: &ExecConfig,
    command: &Path,
    cluster: Option<ExecAuthCluster>,
) -> Result<ExecCredentialResponse, ApiError> {
    let api_version = exec
        .api_version
        .as_deref()
        .unwrap_or("client.authentication.k8s.io/v1beta1");
    let request = serde_json::to_string(&ExecCredentialRequest {
        api_version,
        kind: "ExecCredential",
        spec: ExecCredentialRequestSpec {
            interactive: false,
            cluster,
        },
    })
    .map_err(|error| {
        ApiError::internal(format!(
            "Exec plugin для context '{}': не удалось сформировать запрос: {}",
            ctx, error
        ))
    })?;

    let mut child = Command::new(command);
    child
        .args(exec.args.as_deref().unwrap_or_default())
        .envs(exec_env(exec))
        .env("KUBERNETES_EXEC_INFO", request)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    if let Some(names) = &exec.drop_env {
        for name in names {
            child.env_remove(name);
        }
    }

    let output = tokio::time::timeout(EXEC_TIMEOUT, child.output())
        .await
        .map_err(|_| {
            ApiError::internal(format!(
                "Exec plugin '{}' для context '{}' не ответил за {} с. Завершите вход в браузере или по device code и повторите.",
                command.display(),
                ctx,
                EXEC_TIMEOUT.as_secs()
            ))
        })?
        .map_err(|error| {
            ApiError::internal(format!(
                "Не удалось запустить exec plugin '{}' для context '{}': {}",
                command.display(),
                ctx,
                error
            ))
        })?;

    if !output.status.success() {
        let detail = stderr_message(&output.stderr);
        return Err(ApiError::internal(format!(
            "Exec plugin '{}' для context '{}' завершился с ошибкой ({}){}",
            command.display(),
            ctx,
            output.status,
            if detail.is_empty() {
                String::new()
            } else {
                format!(": {}", detail)
            }
        )));
    }

    let response: ExecCredentialResponse = serde_yaml::from_slice(&output.stdout).map_err(|error| {
        ApiError::internal(format!(
            "Exec plugin '{}' для context '{}' вернул некорректные данные ExecCredential: {}",
            command.display(),
            ctx,
            error
        ))
    })?;
    if response.api_version.as_deref().is_some_and(|actual| actual != api_version) {
        return Err(ApiError::internal(format!(
            "Exec plugin '{}' вернул apiVersion '{}', а в kubeconfig указан '{}'",
            command.display(),
            response.api_version.as_deref().unwrap_or_default(),
            api_version
        )));
    }
    Ok(response)
}

fn expiry_instant(value: Option<&str>, ctx: &str) -> Result<Option<Instant>, ApiError> {
    let Some(value) = value else {
        return Ok(None);
    };
    let expiry: Timestamp = value.parse().map_err(|error| {
        ApiError::internal(format!(
            "Exec plugin для context '{}' вернул некорректный expirationTimestamp '{}': {}",
            ctx, value, error
        ))
    })?;
    let remaining = expiry.as_second() - Timestamp::now().as_second() - EXPIRY_SKEW_SECS;
    Ok(Some(Instant::now() + Duration::from_secs(remaining.max(1) as u64)))
}

fn cluster_info(kubeconfig: &Kubeconfig, ctx: &str) -> Result<Option<ExecAuthCluster>, ApiError> {
    let cluster_name = kubeconfig
        .contexts
        .iter()
        .find(|named| named.name == ctx)
        .and_then(|named| named.context.as_ref())
        .map(|context| context.cluster.as_str())
        .ok_or_else(|| ApiError::internal(format!("Context '{}' отсутствует в kubeconfig", ctx)))?;
    let cluster = kubeconfig
        .clusters
        .iter()
        .find(|named| named.name == cluster_name)
        .and_then(|named| named.cluster.as_ref())
        .ok_or_else(|| {
            ApiError::internal(format!(
                "Кластер '{}' для context '{}' отсутствует в kubeconfig",
                cluster_name, ctx
            ))
        })?;
    ExecAuthCluster::try_from(cluster)
        .map(Some)
        .map_err(|error| ApiError::internal(format!("Не удалось подготовить данные кластера для exec plugin в context '{}': {}", ctx, error)))
}

pub async fn prepare(kubeconfig: &mut Kubeconfig, ctx: &str) -> Result<Option<Instant>, ApiError> {
    let Some(user_name) = crate::kubecfg::context_user(kubeconfig, ctx) else {
        return Ok(None);
    };

    let auth = kubeconfig
        .auth_infos
        .iter()
        .find(|named| named.name == user_name)
        .and_then(|named| named.auth_info.as_ref());
    let Some(auth) = auth else {
        return Ok(None);
    };

    let Some(exec) = auth.exec.clone() else {
        if auth
            .auth_provider
            .as_ref()
            .is_some_and(|provider| provider.name.eq_ignore_ascii_case("azure"))
        {
            return Err(ApiError::internal(format!(
                "Context '{}' использует устаревший формат auth-provider: azure. Один раз сконвертируйте его через kubelogin, чтобы у пользователя появилась секция exec (например: kubelogin convert-kubeconfig -l azurecli), затем перезапустите Kaptan.",
                ctx
            )));
        }
        return Ok(None);
    };
    let command_name = exec
        .command
        .as_deref()
        .filter(|command| !command.trim().is_empty())
        .ok_or_else(|| {
            ApiError::internal(format!(
                "В настройке exec plugin для context '{}' не указана команда",
                ctx
            ))
        })?;
    let dirs = tool_search_dirs();
    let command = resolve_in(command_name, &dirs)
        .ok_or_else(|| missing_plugin_error(ctx, &exec, command_name))?;
    let cluster = if exec.provide_cluster_info {
        cluster_info(kubeconfig, ctx)?
    } else {
        None
    };
    let response = run_plugin(ctx, &exec, &command, cluster).await?;
    let status = response.status.ok_or_else(|| {
        ApiError::internal(format!(
            "Exec plugin '{}' для context '{}' не вернул status",
            command.display(), ctx
        ))
    })?;
    let expires_at = expiry_instant(status.expiration_timestamp.as_deref(), ctx)?;

    let target = kubeconfig
        .auth_infos
        .iter_mut()
        .find(|named| named.name == user_name)
        .and_then(|named| named.auth_info.as_mut())
        .ok_or_else(|| {
            ApiError::internal(format!(
                "Пользователь '{}' исчез из kubeconfig во время подготовки context '{}'",
                user_name, ctx
            ))
        })?;

    target.auth_provider = None;
    target.username = None;
    target.password = None;
    target.token_file = None;
    target.exec = None;

    match (status.client_certificate_data, status.client_key_data, status.token) {
        (Some(certificate), Some(key), _) => {
            target.token = None;
            target.client_certificate = None;
            target.client_key = None;
            target.client_certificate_data = Some(B64.encode(certificate.as_bytes()));
            target.client_key_data = Some(SecretString::from(B64.encode(key.as_bytes())));
        }
        (None, None, Some(token)) if !token.is_empty() => {
            target.client_certificate = None;
            target.client_key = None;
            target.client_certificate_data = None;
            target.client_key_data = None;
            target.token = Some(SecretString::from(token));
        }
        (Some(_), None, _) | (None, Some(_), _) => {
            return Err(ApiError::internal(format!(
                "Exec plugin '{}' для context '{}' должен вернуть и clientCertificateData, и clientKeyData",
                command.display(), ctx
            )));
        }
        _ => {
            return Err(ApiError::internal(format!(
                "Exec plugin '{}' для context '{}' не вернул ни token, ни клиентский сертификат",
                command.display(), ctx
            )));
        }
    }

    tracing::info!(
        "prepared exec credentials for context '{}' with '{}'",
        ctx,
        command.display()
    );
    Ok(expires_at)
}

pub fn earliest_expiry(a: Option<Instant>, b: Option<Instant>) -> Option<Instant> {
    match (a, b) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(value), None) | (None, Some(value)) => Some(value),
        (None, None) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn resolves_plugin_from_an_added_gui_directory() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "kaptan-exec-path-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let plugin = dir.join("kubelogin");
        std::fs::write(&plugin, b"#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&plugin, std::fs::Permissions::from_mode(0o700)).unwrap();

        assert_eq!(
            resolve_in("kubelogin", std::slice::from_ref(&dir)),
            Some(plugin.clone())
        );

        std::fs::remove_file(plugin).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn parses_kubelogin_exec_credential_json() {
        let response: ExecCredentialResponse = serde_yaml::from_slice(
            br#"{"apiVersion":"client.authentication.k8s.io/v1beta1","kind":"ExecCredential","status":{"expirationTimestamp":"2030-01-01T00:00:00Z","token":"secret"}}"#,
        )
        .unwrap();
        let status = response.status.unwrap();
        assert_eq!(
            response.api_version.as_deref(),
            Some("client.authentication.k8s.io/v1beta1")
        );
        assert_eq!(status.token.as_deref(), Some("secret"));
        assert_eq!(status.expiration_timestamp.as_deref(), Some("2030-01-01T00:00:00Z"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn prepares_a_client_go_exec_user_as_a_static_token() {
        use secrecy::ExposeSecret;
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "kaptan-exec-run-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let plugin = dir.join("kubelogin");
        std::fs::write(
            &plugin,
            b"#!/bin/sh\nprintf '%s' '{\"apiVersion\":\"client.authentication.k8s.io/v1beta1\",\"kind\":\"ExecCredential\",\"status\":{\"token\":\"from-kubelogin\"}}'\n",
        )
        .unwrap();
        std::fs::set_permissions(&plugin, std::fs::Permissions::from_mode(0o700)).unwrap();

        let yaml = format!(
            r#"
apiVersion: v1
kind: Config
clusters:
  - name: demo-cluster
    cluster:
      server: https://127.0.0.1:6443
contexts:
  - name: demo
    context:
      cluster: demo-cluster
      user: demo-user
users:
  - name: demo-user
    user:
      exec:
        apiVersion: client.authentication.k8s.io/v1beta1
        command: '{}'
        interactiveMode: Never
"#,
            plugin.display()
        );
        let mut kubeconfig: Kubeconfig = serde_yaml::from_str(&yaml).unwrap();

        assert_eq!(prepare(&mut kubeconfig, "demo").await.unwrap(), None);
        let auth = kubeconfig.auth_infos[0].auth_info.as_ref().unwrap();
        assert!(auth.exec.is_none());
        assert_eq!(
            auth.token
                .as_ref()
                .map(|token| token.expose_secret()),
            Some("from-kubelogin")
        );

        std::fs::remove_file(plugin).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn earliest_expiry_keeps_the_shorter_credential_lifetime() {
        let now = Instant::now();
        let short = now + Duration::from_secs(30);
        let long = now + Duration::from_secs(60);
        assert_eq!(earliest_expiry(Some(long), Some(short)), Some(short));
        assert_eq!(earliest_expiry(None, Some(long)), Some(long));
    }
}
