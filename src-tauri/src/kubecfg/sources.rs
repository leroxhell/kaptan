use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use kube::config::Kubeconfig;

use super::app_store::app_source_files;
use crate::error::ApiError;

pub(super) const MAX_CONFIG_BYTES: u64 = 8 * 1024 * 1024;

pub(super) static APP_KUBE_DIR: OnceLock<PathBuf> = OnceLock::new();
pub(super) static APP_KUBE_LOCK: Mutex<()> = Mutex::new(());

pub fn with_app_kube_lock<T>(f: impl FnOnce() -> T) -> T {
    let _guard = APP_KUBE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    f()
}

pub fn set_app_kube_dir(path: PathBuf) {
    let _ = APP_KUBE_DIR.set(path);
}

pub(crate) fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

pub(super) fn is_candidate(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_CONFIG_BYTES {
        return false;
    }
    match path.file_name().and_then(|n| n.to_str()) {
        Some(name) => !name.starts_with('.'),
        None => false,
    }
}

fn looks_like_kubeconfig(kc: &Kubeconfig) -> bool {
    !kc.clusters.is_empty() || !kc.contexts.is_empty()
}

fn system_source_files() -> Vec<PathBuf> {
    if let Some(paths) = kubeconfig_env() {
        return std::env::split_paths(&paths).filter(|p| p.is_file()).collect();
    }
    match home_dir().map(|h| h.join(".kube")) {
        Some(dir) => kube_dir_files(&dir),
        None => Vec::new(),
    }
}

pub fn source_files() -> Vec<PathBuf> {
    let mut files = system_source_files();
    if let Ok(mut app) = app_source_files() {
        files.append(&mut app);
    }
    files
}

fn kube_dir_files(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| is_candidate(p))
        .collect();
    files.sort_by_key(|p| {
        let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
        (name != "config", name)
    });
    files
}

fn kubeconfig_env() -> Option<std::ffi::OsString> {
    std::env::var_os("KUBECONFIG").filter(|v| !v.is_empty())
}

pub(super) fn load_system_kubeconfig() -> Result<Kubeconfig, ApiError> {
    if kubeconfig_env().is_some() {
        let mut merged: Option<Kubeconfig> = None;
        for path in system_source_files() {
            let kc = Kubeconfig::read_from(&path)?;
            merged = Some(match merged {
                None => kc,
                Some(acc) => acc.merge(kc)?,
            });
        }
        return Ok(merged.unwrap_or_default());
    }

    let Some(dir) = home_dir().map(|h| h.join(".kube")) else {
        return Ok(Kubeconfig::read()?);
    };

    let mut merged: Option<Kubeconfig> = None;
    for path in kube_dir_files(&dir) {
        let Ok(kc) = Kubeconfig::read_from(&path) else {
            continue;
        };
        if !looks_like_kubeconfig(&kc) {
            continue;
        }
        merged = Some(match merged {
            None => kc,
            Some(acc) => match acc.clone().merge(kc) {
                Ok(m) => m,
                Err(e) => {
                    tracing::warn!("skipping kubeconfig {}: {}", path.display(), e);
                    acc
                }
            },
        });
    }

    Ok(merged.unwrap_or_default())
}

pub fn load_kubeconfig() -> Result<Kubeconfig, ApiError> {
    let _guard = APP_KUBE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut merged = load_system_kubeconfig()?;
    for path in app_source_files()? {
        let kc = match Kubeconfig::read_from(&path) {
            Ok(kc) => kc,
            Err(e) => {
                tracing::warn!("skipping unreadable imported kubeconfig {}: {}", path.display(), e);
                continue;
            }
        };
        merged = merged.merge(kc)?;
    }
    Ok(merged)
}
