use super::scope;
use crate::error::ApiError;
use std::{
    path::Path as FilePath,
    process::Stdio,
    time::{Duration, SystemTime},
};
use tokio::io::AsyncReadExt;

const MAX_OUTPUT: usize = 32 * 1024 * 1024;
pub(super) const MAX_ARCHIVE: u64 = 64 * 1024 * 1024;

pub(super) fn upgrade_args(
    name: &str,
    ns: &str,
    chart: &FilePath,
    values: &FilePath,
    timeout: u64,
    major: u32,
    dry: bool,
) -> Vec<String> {
    let mut args = vec![
        "upgrade".into(),
        name.into(),
        chart.to_string_lossy().into_owned(),
        "--namespace".into(),
        ns.into(),
        "--values".into(),
        values.to_string_lossy().into_owned(),
        "--reset-values".into(),
        "--timeout".into(),
        format!("{timeout}s"),
        "--output".into(),
        "json".into(),
    ];
    if dry {
        args.push("--dry-run=server".into());
    } else {
        args.push(
            if major >= 4 {
                "--wait=legacy"
            } else {
                "--wait"
            }
            .into(),
        );
        args.push("--wait-for-jobs".into());
    }
    args
}
pub(super) fn helm_major(bytes: &[u8]) -> Result<u32, ApiError> {
    let version = String::from_utf8_lossy(bytes);
    let token = version
        .split_whitespace()
        .find(|s| s.starts_with('v'))
        .unwrap_or("")
        .trim_start_matches('v');
    let parts: Vec<_> = token.split('.').collect();
    let major = parts
        .first()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    let minor = parts
        .get(1)
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    if (major == 3 && minor >= 13) || major == 4 {
        Ok(major)
    } else {
        Err(ApiError::bad(
            "Для предпросмотра нужен Helm 3.13+ или Helm 4",
        ))
    }
}
pub(super) fn file_stamp(path: &FilePath) -> Result<(u64, SystemTime), ApiError> {
    let meta = std::fs::metadata(path)?;
    Ok((meta.len(), meta.modified()?))
}
pub(super) fn file_digest(path: &FilePath, max: u64) -> Result<[u8; 32], ApiError> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    if file.metadata()?.len() > max {
        return Err(ApiError::bad("Файл Helm превышает допустимый размер"));
    }
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 8192];
    let mut total = 0;
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > max {
            return Err(ApiError::bad("Файл Helm превышает допустимый размер"));
        }
        hash.update(&buffer[..n]);
    }
    Ok(hash.finalize().into())
}
pub(super) fn write_private(path: &FilePath, bytes: &[u8]) -> Result<(), ApiError> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

pub(super) async fn command(
    binary: &FilePath,
    args: &[String],
    scoped: Option<(&scope::Scope, &str)>,
    timeout: Duration,
    download_dir: Option<&FilePath>,
) -> Result<Vec<u8>, ApiError> {
    let mut cmd = tokio::process::Command::new(binary);
    cmd.args(args)
        .env("HELM_DRIVER", "secret")
        .env("HELM_DEBUG", "false");
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("HELM_KUBE") {
            cmd.env_remove(key);
        }
    }
    if let Some((scoped, ctx)) = scoped {
        scoped.verify(ctx)?;
        scoped.ensure_execution_window(timeout)?;
        cmd.arg("--kubeconfig")
            .arg(&scoped.config.kubeconfig)
            .arg("--kube-context")
            .arg(ctx)
            .env("KUBECONFIG", &scoped.config.kubeconfig);
    } else {
        cmd.env("KUBECONFIG", "/dev/null");
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    async fn read(reader: impl tokio::io::AsyncRead + Unpin) -> std::io::Result<Vec<u8>> {
        let mut out = Vec::new();
        reader
            .take((MAX_OUTPUT + 1) as u64)
            .read_to_end(&mut out)
            .await?;
        if out.len() > MAX_OUTPUT {
            return Err(std::io::Error::other("Вывод Helm превышает 32 MiB"));
        }
        Ok(out)
    }
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| ApiError::internal("stdout Helm недоступен"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| ApiError::internal("stderr Helm недоступен"))?;
    let result = tokio::time::timeout(timeout, async {
        let execution = async { tokio::try_join!(child.wait(), read(stdout), read(stderr)) };
        let disk_limit = async {
            loop {
                if let Some(dir) = download_dir {
                    let size: u64 = std::fs::read_dir(dir)?
                        .filter_map(Result::ok)
                        .filter_map(|e| e.metadata().ok())
                        .map(|m| m.len())
                        .sum();
                    if size > MAX_ARCHIVE + 1024 * 1024 {
                        return Err(std::io::Error::other("Загрузка chart превышает 64 MiB"));
                    }
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        };
        let refresh = async {
            if let Some((scope, ctx)) = scoped {
                match scope.refresh(ctx).await {
                    Err(e) => {
                        tracing::warn!("Helm credential refresh stopped: {e}; letting Helm finish")
                    }
                    Ok(()) => {
                        tracing::warn!("Helm credential watcher stopped; letting Helm finish")
                    }
                }
            }
            futures::future::pending::<std::io::Result<_>>().await
        };
        tokio::select! {
            result = execution => result,
            result = disk_limit => result,
            result = refresh => result,
        }
    })
    .await;
    let (status, stdout, stderr) = match result {
        Ok(Ok(out)) => out,
        error => {
            stop_gracefully(&mut child).await;
            return Err(ApiError::internal(match error {
                Ok(Err(e)) => e.to_string(),
                _ => format!(
                    "Helm превысил время ожидания ({} секунд)",
                    timeout.as_secs()
                ),
            }));
        }
    };
    if !status.success() {
        let text = String::from_utf8_lossy(if stderr.is_empty() { &stdout } else { &stderr });
        let message = if text.trim_start().starts_with('{') {
            "Helm завершился с ошибкой; проверьте состояние release".into()
        } else {
            crate::server::ai_tools::clip(&crate::server::ai_tools::redact_text(&text), 3000)
        };
        return Err(ApiError::bad(message));
    }
    Ok(stdout)
}

const HELM_STOP_GRACE: Duration = Duration::from_secs(60);

pub(crate) async fn stop_gracefully(child: &mut tokio::process::Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        if unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) } == 0
            && tokio::time::timeout(HELM_STOP_GRACE, child.wait())
                .await
                .is_ok()
        {
            return;
        }
    }
    let _ = child.kill().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[cfg(unix)]
    #[tokio::test]
    async fn stopping_helm_sends_sigterm_before_killing() {
        let marker =
            std::env::temp_dir().join(format!("kaptan-helm-term-{}", rand::random::<u64>()));
        let script = format!(
            "trap 'echo failed > {}; exit 1' TERM; sleep 30 & wait",
            marker.display()
        );
        let mut child = tokio::process::Command::new("sh")
            .arg("-c")
            .arg(script)
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        let started = Instant::now();
        stop_gracefully(&mut child).await;
        assert!(started.elapsed() < Duration::from_secs(10));
        assert_eq!(std::fs::read_to_string(&marker).unwrap().trim(), "failed");
        let _ = std::fs::remove_file(marker);
    }
    #[test]
    fn supported_versions_and_wait_flags_are_explicit() {
        assert_eq!(helm_major(b"v3.13.1+gabc").unwrap(), 3);
        assert_eq!(helm_major(b"v4.2.3+gabc").unwrap(), 4);
        assert!(helm_major(b"v3.12.0").is_err());
        assert!(helm_major(b"v5.0.0").is_err());
        let args = upgrade_args(
            "api",
            "prod",
            FilePath::new("/tmp/chart.tgz"),
            FilePath::new("/tmp/values.json"),
            300,
            4,
            false,
        );
        assert!(args.contains(&"--reset-values".into()));
        assert!(args.contains(&"--wait=legacy".into()));
        assert!(!args
            .iter()
            .any(|a| a == "--install" || a == "--reuse-values" || a.starts_with("--force")));
        let dry = upgrade_args(
            "api",
            "prod",
            FilePath::new("/tmp/chart.tgz"),
            FilePath::new("/tmp/values.json"),
            300,
            3,
            true,
        );
        assert!(dry.contains(&"--dry-run=server".into()));
        assert!(!dry.contains(&"--wait".into()));
    }
}
