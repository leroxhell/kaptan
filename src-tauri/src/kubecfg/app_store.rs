use std::collections::HashSet;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use kube::config::Kubeconfig;
use secrecy::SecretString;

use super::fs::write_private;
use super::sources::{home_dir, is_candidate, load_system_kubeconfig, APP_KUBE_DIR, APP_KUBE_LOCK, MAX_CONFIG_BYTES};
use crate::error::ApiError;

fn fallback_app_kube_dir() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("KAPTAN_APP_KUBECONFIG_DIR") {
        return Some(PathBuf::from(path));
    }
    #[cfg(target_os = "macos")]
    {
        return home_dir().map(|home| home.join("Library/Application Support/dev.kaptan.app/kubeconfigs"));
    }
    #[cfg(target_os = "windows")]
    {
        return std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .map(|dir| dir.join("dev.kaptan.app/kubeconfigs"));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        return std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|| home_dir().map(|home| home.join(".local/share")))
            .map(|dir| dir.join("dev.kaptan.app/kubeconfigs"));
    }
    #[allow(unreachable_code)]
    None
}

fn app_kube_dir() -> Result<PathBuf, ApiError> {
    APP_KUBE_DIR
        .get()
        .cloned()
        .or_else(fallback_app_kube_dir)
        .ok_or_else(|| ApiError::internal("Не удалось определить личный каталог данных Kaptan"))
}

fn app_source_files_in(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("context-") && name.ends_with(".yaml"))
                && is_candidate(path)
        })
        .collect();
    files.sort();
    files
}

pub(super) fn app_source_files() -> Result<Vec<PathBuf>, ApiError> {
    Ok(app_source_files_in(&app_kube_dir()?))
}

fn ensure_private_dir(dir: &Path) -> Result<(), ApiError> {
    std::fs::create_dir_all(dir)
        .map_err(|error| ApiError::internal(format!("Не удалось создать каталог kubeconfig приложения: {error}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|error| ApiError::internal(format!("Не удалось ограничить доступ к каталогу kubeconfig приложения: {error}")))?;
    }
    Ok(())
}

fn app_context_names_in(dir: &Path) -> Result<HashSet<String>, ApiError> {
    let mut names = HashSet::new();
    for path in app_source_files_in(dir) {
        let kc = Kubeconfig::read_from(&path)?;
        names.extend(kc.contexts.into_iter().map(|context| context.name));
    }
    Ok(names)
}

pub fn app_context_names() -> Result<HashSet<String>, ApiError> {
    let _guard = APP_KUBE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    app_context_names_in(&app_kube_dir()?)
}

const MAX_REFERENCED_FILE_BYTES: u64 = 1024 * 1024;

fn read_referenced_file(context: &str, what: &str, path: &str) -> Result<Vec<u8>, ApiError> {
    use std::io::Read;
    if Path::new(path).is_relative() {
        return Err(ApiError::bad(format!(
            "Context '{context}' использует относительный путь {what} '{path}'. Перед импортом встройте данные в kubeconfig или укажите абсолютный путь"
        )));
    }
    let unreadable = |error: String| ApiError::bad(format!("Context '{context}': не удалось прочитать {what} '{path}': {error}"));
    let file = std::fs::File::open(path).map_err(|e| unreadable(e.to_string()))?;
    if !file.metadata().map_err(|e| unreadable(e.to_string()))?.is_file() {
        return Err(unreadable("это не обычный файл".into()));
    }
    let mut bytes = Vec::new();
    file.take(MAX_REFERENCED_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| unreadable(e.to_string()))?;
    if bytes.len() as u64 > MAX_REFERENCED_FILE_BYTES {
        return Err(unreadable(format!("размер больше {} KiB", MAX_REFERENCED_FILE_BYTES / 1024)));
    }
    Ok(bytes)
}

fn inline_file_references(kc: &mut Kubeconfig, context: &str) -> Result<(), ApiError> {
    let b64 = base64::engine::general_purpose::STANDARD;
    for named in &mut kc.clusters {
        let Some(cluster) = named.cluster.as_mut() else { continue };
        if cluster.certificate_authority_data.is_none() {
            if let Some(path) = cluster.certificate_authority.take() {
                let bytes = read_referenced_file(context, "certificate-authority", &path)?;
                cluster.certificate_authority_data = Some(b64.encode(bytes));
            }
        }
    }

    for named in &mut kc.auth_infos {
        let Some(auth) = named.auth_info.as_mut() else { continue };
        if auth.token.is_none() {
            if let Some(path) = auth.token_file.take() {
                let token = String::from_utf8(read_referenced_file(context, "tokenFile", &path)?)
                    .map_err(|_| ApiError::bad(format!("Context '{context}': tokenFile '{path}' не является текстом UTF-8")))?;
                auth.token = Some(SecretString::from(token.trim().to_string()));
            }
        }
        if auth.client_certificate_data.is_none() {
            if let Some(path) = auth.client_certificate.take() {
                let bytes = read_referenced_file(context, "client-certificate", &path)?;
                auth.client_certificate_data = Some(b64.encode(bytes));
            }
        }
        if auth.client_key_data.is_none() {
            if let Some(path) = auth.client_key.take() {
                let bytes = read_referenced_file(context, "client-key", &path)?;
                auth.client_key_data = Some(SecretString::from(b64.encode(bytes)));
            }
        }
        if let Some(provider) = auth.auth_provider.as_mut() {
            if !provider.config.contains_key("idp-certificate-authority-data") {
                if let Some(path) = provider.config.remove("idp-certificate-authority") {
                    let bytes = read_referenced_file(context, "idp-certificate-authority", &path)?;
                    provider
                        .config
                        .insert("idp-certificate-authority-data".into(), b64.encode(bytes));
                }
            }
        }
        if let Some(command) = auth.exec.as_ref().and_then(|exec| exec.command.as_deref()) {
            let has_separator = command.contains('/') || command.contains('\\');
            if has_separator && Path::new(command).is_relative() {
                return Err(ApiError::bad(format!(
                    "Context '{context}' использует относительный путь к команде exec plugin '{command}'. Укажите команду из PATH (например, 'kubelogin') или абсолютный путь"
                )));
            }
        }
    }
    Ok(())
}

fn context_filename(name: &str, nonce: u64) -> String {
    let safe: String = name
        .chars()
        .take(72)
        .map(|ch| if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') { ch } else { '_' })
        .collect();
    format!("context-{}-{:016x}.yaml", if safe.is_empty() { "cluster" } else { &safe }, nonce)
}

fn isolated_context(source: &Kubeconfig, name: &str, nonce: u64) -> Result<Kubeconfig, ApiError> {
    let mut context = source
        .contexts
        .iter()
        .find(|context| context.name == name)
        .cloned()
        .ok_or_else(|| ApiError::bad(format!("Context '{name}' не найден")))?;
    let value = context
        .context
        .as_mut()
        .ok_or_else(|| ApiError::bad(format!("У context '{name}' нет описания")))?;
    let source_cluster = value.cluster.clone();
    let mut cluster = source
        .clusters
        .iter()
        .find(|cluster| cluster.name == source_cluster)
        .cloned()
        .ok_or_else(|| ApiError::bad(format!("Context '{name}' ссылается на отсутствующий кластер '{source_cluster}'")))?;
    let prefix = format!("kaptan-{nonce:016x}");
    cluster.name = format!("{prefix}-cluster");
    value.cluster = cluster.name.clone();

    let mut auth_infos = Vec::new();
    if let Some(source_user) = value.user.clone() {
        let mut auth = source
            .auth_infos
            .iter()
            .find(|auth| auth.name == source_user)
            .cloned()
            .ok_or_else(|| ApiError::bad(format!("Context '{name}' ссылается на отсутствующего пользователя '{source_user}'")))?;
        auth.name = format!("{prefix}-user");
        value.user = Some(auth.name.clone());
        auth_infos.push(auth);
    }

    let mut isolated = Kubeconfig {
        preferences: source.preferences.clone(),
        clusters: vec![cluster],
        auth_infos,
        contexts: vec![context],
        current_context: Some(name.to_string()),
        extensions: source.extensions.clone(),
        kind: source.kind.clone().or_else(|| Some("Config".into())),
        api_version: source.api_version.clone().or_else(|| Some("v1".into())),
        other: source.other.clone(),
    };
    inline_file_references(&mut isolated, name)?;
    Ok(isolated)
}

fn import_kubeconfig_into(dir: &Path, content: &str, existing: &HashSet<String>) -> Result<Vec<String>, ApiError> {
    if content.trim().is_empty() {
        return Err(ApiError::bad("Файл kubeconfig пуст"));
    }
    if content.len() as u64 > MAX_CONFIG_BYTES {
        return Err(ApiError::bad("Файл kubeconfig больше 8 MB"));
    }
    let source = Kubeconfig::from_yaml(content)
        .map_err(|error| ApiError::bad(format!("Некорректный kubeconfig: {error}")))?;
    if source.contexts.is_empty() {
        return Err(ApiError::bad("В файле нет ни одного context Kubernetes"));
    }

    let mut names = Vec::new();
    let mut seen = HashSet::new();
    for context in &source.contexts {
        if !seen.insert(context.name.clone()) {
            return Err(ApiError::bad(format!("Context '{}' повторяется в импортируемом kubeconfig", context.name)));
        }
        if existing.contains(&context.name) {
            return Err(ApiError::conflict(format!(
                "Context '{}' уже существует. Переименуйте его в kubeconfig перед импортом",
                context.name
            )));
        }
        names.push(context.name.clone());
    }

    ensure_private_dir(dir)?;
    let mut prepared = Vec::new();
    for name in &names {
        let nonce: u64 = rand::random();
        let path = dir.join(context_filename(name, nonce));
        let isolated = isolated_context(&source, name, nonce)?;
        let yaml = serde_yaml::to_string(&isolated)
            .map_err(|error| ApiError::internal(format!("Не удалось сериализовать импортированный context '{name}': {error}")))?;
        prepared.push((path, yaml));
    }

    let mut written: Vec<PathBuf> = Vec::new();
    for (path, yaml) in prepared {
        let pending = path.with_extension(format!("pending-{:016x}", rand::random::<u64>()));
        if let Err(error) = write_private(&pending, yaml.as_bytes()).and_then(|_| std::fs::rename(&pending, &path)) {
            let _ = std::fs::remove_file(&pending);
            for previous in &written {
                let _ = std::fs::remove_file(previous);
            }
            return Err(ApiError::internal(format!("Не удалось сохранить импортированный kubeconfig: {error}")));
        }
        written.push(path);
    }
    Ok(names)
}

pub fn import_kubeconfig(content: &str) -> Result<Vec<String>, ApiError> {
    let _guard = APP_KUBE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = app_kube_dir()?;
    let mut existing: HashSet<String> = load_system_kubeconfig()?
        .contexts
        .into_iter()
        .map(|context| context.name)
        .collect();
    existing.extend(app_context_names_in(&dir)?);
    import_kubeconfig_into(&dir, content, &existing)
}

fn remove_app_context_from(dir: &Path, context: &str) -> Result<bool, ApiError> {
    for path in app_source_files_in(dir) {
        let Ok(kc) = Kubeconfig::read_from(&path) else { continue };
        if kc.contexts.iter().any(|entry| entry.name == context) {
            std::fs::remove_file(&path)
                .map_err(|error| ApiError::internal(format!("Не удалось удалить context '{context}', добавленный в Kaptan: {error}")))?;
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn remove_app_context(context: &str) -> Result<bool, ApiError> {
    let _guard = APP_KUBE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    remove_app_context_from(&app_kube_dir()?, context)
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::{app_context_names_in, app_source_files_in, import_kubeconfig_into, remove_app_context_from};
    use crate::kubecfg::EXEC_CONFIG;

    fn test_dir(label: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("kaptan-{label}-{}", rand::random::<u64>()))
    }

    #[test]
    fn app_import_splits_contexts_and_preserves_exec_auth() {
        let dir = test_dir("import");
        let names = import_kubeconfig_into(&dir, EXEC_CONFIG, &HashSet::new()).unwrap();
        assert_eq!(names, ["temporary-aks", "temporary-raw"]);
        assert_eq!(app_context_names_in(&dir).unwrap(), HashSet::from([
            "temporary-aks".to_string(),
            "temporary-raw".to_string(),
        ]));

        let files = app_source_files_in(&dir);
        assert_eq!(files.len(), 2);
        let configs: Vec<_> = files
            .iter()
            .map(|path| kube::config::Kubeconfig::read_from(path).unwrap())
            .collect();
        assert!(configs.iter().all(|config| config.contexts.len() == 1));
        let exec_command = configs
            .iter()
            .flat_map(|config| &config.auth_infos)
            .filter_map(|named| named.auth_info.as_ref())
            .filter_map(|auth| auth.exec.as_ref())
            .find_map(|exec| exec.command.as_deref());
        assert_eq!(exec_command, Some("kubelogin"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
            for path in &files {
                assert_eq!(std::fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o600);
            }
        }

        assert!(remove_app_context_from(&dir, "temporary-aks").unwrap());
        assert!(!remove_app_context_from(&dir, "temporary-aks").unwrap());
        assert_eq!(app_context_names_in(&dir).unwrap(), HashSet::from(["temporary-raw".to_string()]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn app_import_rejects_collisions_without_writing_partial_files() {
        let dir = test_dir("collision");
        let existing = HashSet::from(["temporary-raw".to_string()]);
        let error = import_kubeconfig_into(&dir, EXEC_CONFIG, &existing).unwrap_err();
        assert_eq!(error.status, axum::http::StatusCode::CONFLICT);
        assert!(!dir.exists() || app_source_files_in(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn app_import_rejects_relative_credential_paths() {
        let dir = test_dir("relative");
        let yaml = r#"
apiVersion: v1
kind: Config
clusters:
  - name: cluster
    cluster:
      server: https://cluster.invalid
      certificate-authority: certs/ca.crt
contexts:
  - name: relative
    context:
      cluster: cluster
current-context: relative
"#;
        let error = import_kubeconfig_into(&dir, yaml, &HashSet::new()).unwrap_err();
        assert_eq!(error.status, axum::http::StatusCode::BAD_REQUEST);
        assert!(error.message.contains("относительный путь certificate-authority"));
        assert!(app_source_files_in(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_damaged_imported_file_does_not_block_removing_other_contexts() {
        let dir = test_dir("damaged-import");
        std::fs::create_dir_all(&dir).unwrap();
        let yaml = "apiVersion: v1\nkind: Config\nclusters:\n  - name: c\n    cluster:\n      server: https://c.invalid\nusers:\n  - name: u\n    user:\n      token: t\ncontexts:\n  - name: keep\n    context:\n      cluster: c\n      user: u\n";
        import_kubeconfig_into(&dir, yaml, &HashSet::new()).unwrap();
        std::fs::write(dir.join("context-0-damaged.yaml"), "contexts: [this is: not: yaml").unwrap();
        assert!(remove_app_context_from(&dir, "keep").unwrap());
        assert!(!remove_app_context_from(&dir, "keep").unwrap());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn app_import_refuses_device_and_oversized_credential_files() {
        let dir = test_dir("import-bounded");
        std::fs::create_dir_all(&dir).unwrap();
        let big = dir.join("huge.token");
        std::fs::write(&big, vec![b'a'; 1024 * 1024 + 1]).unwrap();
        for (path, reason) in [("/dev/zero", "это не обычный файл"), (big.to_str().unwrap(), "размер больше")] {
            let yaml = format!(
                "apiVersion: v1\nkind: Config\nclusters:\n  - name: c\n    cluster:\n      server: https://c.invalid\nusers:\n  - name: u\n    user:\n      tokenFile: {path}\ncontexts:\n  - name: bounded\n    context:\n      cluster: c\n      user: u\n"
            );
            let error = import_kubeconfig_into(&dir, &yaml, &HashSet::new()).unwrap_err();
            assert_eq!(error.status, axum::http::StatusCode::BAD_REQUEST);
            assert!(error.message.contains(reason), "{}", error.message);
        }
        assert!(app_source_files_in(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn app_import_embeds_absolute_ca_and_token_files() {
        use secrecy::ExposeSecret as _;

        let source_dir = test_dir("source-files");
        let app_dir = test_dir("embedded");
        std::fs::create_dir_all(&source_dir).unwrap();
        let ca = source_dir.join("ca.crt");
        let token = source_dir.join("token");
        std::fs::write(&ca, b"test-ca-bytes").unwrap();
        std::fs::write(&token, b"file-token\n").unwrap();
        let yaml = format!(
            r#"
apiVersion: v1
kind: Config
clusters:
  - name: cluster
    cluster:
      server: https://cluster.invalid
      certificate-authority: {}
users:
  - name: user
    user:
      tokenFile: {}
contexts:
  - name: embedded
    context:
      cluster: cluster
      user: user
current-context: embedded
"#,
            ca.display(),
            token.display(),
        );

        import_kubeconfig_into(&app_dir, &yaml, &HashSet::new()).unwrap();
        let config = kube::config::Kubeconfig::read_from(&app_source_files_in(&app_dir)[0]).unwrap();
        let cluster = config.clusters[0].cluster.as_ref().unwrap();
        assert_eq!(
            cluster.certificate_authority_data.as_deref(),
            Some("dGVzdC1jYS1ieXRlcw==")
        );
        assert!(cluster.certificate_authority.is_none());
        let auth = config.auth_infos[0].auth_info.as_ref().unwrap();
        assert_eq!(auth.token.as_ref().map(|value| value.expose_secret()), Some("file-token"));
        assert!(auth.token_file.is_none());

        std::fs::remove_dir_all(&source_dir).unwrap();
        let reread = kube::config::Kubeconfig::read_from(&app_source_files_in(&app_dir)[0]).unwrap();
        assert_eq!(
            reread.clusters[0]
                .cluster
                .as_ref()
                .and_then(|cluster| cluster.certificate_authority_data.as_deref()),
            Some("dGVzdC1jYS1ieXRlcw==")
        );
        let _ = std::fs::remove_dir_all(&app_dir);
    }
}
