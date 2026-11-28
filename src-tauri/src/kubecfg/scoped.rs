use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use kube::config::Kubeconfig;

use super::fs::write_private;
use crate::error::ApiError;

static TERM_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn sweep_orphaned_kubeconfigs() {
    let mut dirs = vec![credential_dir()];
    let tmp = std::env::temp_dir();
    if !dirs.contains(&tmp) {
        dirs.push(tmp);
    }
    for dir in dirs {
        sweep_dir(&dir);
        crate::server::shell_integration::sweep(&dir);
    }
}

pub fn credential_dir() -> PathBuf {
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(d) = std::env::var_os("XDG_RUNTIME_DIR") {
            let p = PathBuf::from(d);
            if runtime_dir_is_private(&p) {
                return p;
            }
            tracing::warn!(
                "XDG_RUNTIME_DIR ({}) is not a private directory owned by this user; \
                 falling back to the shared temp dir for credential files",
                p.display()
            );
        }
    }
    std::env::temp_dir()
}

#[cfg(all(unix, not(target_os = "macos")))]
fn runtime_dir_is_private(p: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::fs::PermissionsExt;
    let Ok(md) = std::fs::metadata(p) else { return false };
    md.is_dir() && md.uid() == unsafe { libc::getuid() } && md.permissions().mode() & 0o077 == 0
}

fn sweep_dir(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
        if name.starts_with("kaptan-kubeconfig-") && (ext == "json" || ext == "token" || ext.starts_with("tmp")) {
            if owner_pid(name).is_some_and(pid_alive) {
                continue;
            }
            if std::fs::remove_file(entry.path()).is_ok() {
                tracing::info!("removed orphaned temp credential file: {}", name);
            }
        }
    }
}

fn owner_pid(name: &str) -> Option<u32> {
    let stem = name.rsplit_once('.').map(|(s, _)| s).unwrap_or(name);
    let mut parts = stem.rsplitn(4, '-');
    parts.next()?;
    parts.next()?;
    parts.next()?.parse().ok()
}

#[cfg(unix)]
fn pid_alive(pid: u32) -> bool {
    unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
}

#[cfg(not(unix))]
fn pid_alive(_pid: u32) -> bool {
    false
}

pub struct ScopedConfig {
    pub kubeconfig: PathBuf,
    pub token_file: Option<PathBuf>,
    pub expires_at: Option<std::time::Instant>,
}

impl ScopedConfig {
    pub fn cleanup(&self) {
        let _ = std::fs::remove_file(&self.kubeconfig);
        if let Some(t) = &self.token_file {
            let _ = std::fs::remove_file(t);
        }
    }
}

impl Drop for ScopedConfig {
    fn drop(&mut self) {
        self.cleanup();
    }
}

pub async fn write_scoped_kubeconfig(ctx: &str) -> Result<ScopedConfig, ApiError> {
    let mut kc = crate::kubecfg::load_kubeconfig()?;
    minify(&mut kc, ctx)?;

    let seq = TERM_SEQ.fetch_add(1, Ordering::SeqCst);
    let safe = ctx.replace(['/', ':', ' '], "_");
    let nonce: u64 = rand::random();
    let stem = credential_dir().join(format!(
        "kaptan-kubeconfig-{}-{}-{}-{:016x}",
        safe,
        std::process::id(),
        seq,
        nonce
    ));
    let mut scoped = ScopedConfig {
        kubeconfig: stem.with_extension("json"),
        token_file: None,
        expires_at: None,
    };

    if let Some((token, exp)) = crate::oidc::resolved_token(ctx).await? {
        let tf = stem.with_extension("token");
        scoped.token_file = Some(tf.clone());
        write_private(&tf, token.as_bytes())?;
        if let Some(auth) = kc.auth_infos.iter_mut().find_map(|a| a.auth_info.as_mut()) {
            auth.auth_provider = None;
            auth.token = None;
            auth.token_file = Some(tf.to_string_lossy().into_owned());
        }
        scoped.expires_at = Some(exp);
    }

    let bytes = serde_json::to_vec_pretty(&kc)?;
    write_private(&scoped.kubeconfig, &bytes)?;
    Ok(scoped)
}

pub fn minify(kc: &mut Kubeconfig, ctx: &str) -> Result<(), ApiError> {
    let selected = kc
        .contexts
        .iter()
        .find(|c| c.name == ctx)
        .and_then(|c| c.context.clone())
        .ok_or_else(|| ApiError::bad(format!("Неизвестный context '{}'", ctx)))?;
    kc.contexts.retain(|c| c.name == ctx);
    kc.clusters.retain(|c| c.name == selected.cluster);
    kc.auth_infos.retain(|a| Some(&a.name) == selected.user.as_ref());
    kc.current_context = Some(ctx.to_string());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::minify;
    use crate::kubecfg::EXEC_CONFIG;

    #[test]
    fn minify_keeps_only_the_selected_context_and_its_credentials() {
        let mut kc: kube::config::Kubeconfig = serde_yaml::from_str(EXEC_CONFIG).unwrap();
        minify(&mut kc, "temporary-aks").unwrap();
        assert_eq!(kc.current_context.as_deref(), Some("temporary-aks"));
        let names = |v: Vec<&String>| v.into_iter().cloned().collect::<Vec<_>>();
        assert_eq!(names(kc.contexts.iter().map(|c| &c.name).collect()), ["temporary-aks"]);
        assert_eq!(names(kc.clusters.iter().map(|c| &c.name).collect()), ["cluster-a"]);
        assert_eq!(names(kc.auth_infos.iter().map(|a| &a.name).collect()), ["kubelogin-user"]);
        assert!(!serde_json::to_string(&kc).unwrap().contains("raw-secret"));
        assert!(minify(&mut kc, "missing").is_err());
    }
    #[test]
    fn credential_dir_is_private_to_this_user() {
        let dir = super::credential_dir();
        assert!(dir.is_dir(), "{} is not a directory", dir.display());
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            use std::os::unix::fs::MetadataExt;
            use std::os::unix::fs::PermissionsExt;
            let md = std::fs::metadata(&dir).unwrap();
            let private = md.uid() == unsafe { libc::getuid() } && md.permissions().mode() & 0o077 == 0;
            assert!(
                private || dir == std::env::temp_dir(),
                "{} is neither private nor the documented fallback",
                dir.display()
            );
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    #[test]
    fn a_world_writable_runtime_dir_is_rejected() {
        assert!(!super::runtime_dir_is_private(std::path::Path::new("/tmp")));
        assert!(!super::runtime_dir_is_private(std::path::Path::new("/nonexistent-kaptan")));
    }
}
