use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, io::Write, path::{Path, PathBuf}, sync::{Arc, Mutex}};

const MAX_BYTES: usize = 8 * 1024 * 1024;
const FILE_NAME: &str = "preferences-v1.json";

#[derive(Clone, Serialize, Deserialize)]
pub struct Snapshot { schema: u32, values: BTreeMap<String, String> }

fn validate(snapshot: &Snapshot) -> Result<(), String> {
    if snapshot.schema != 1 { return Err("Неподдерживаемая версия резервной копии настроек. Существующая копия сохранена.".into()); }
    let keys: Vec<String> = serde_json::from_str(include_str!("../../src/data/preferenceKeys.json")).expect("bundled preference keys");
    for (key, raw) in &snapshot.values {
        if !keys.contains(key) { return Err("В резервной копии есть неизвестная настройка.".into()); }
        let value: serde_json::Value = serde_json::from_str(raw).map_err(|_| "Некорректное значение настройки.")?;
        if key == "kaptan.helm.sources.v1" { crate::server::helm_upgrade::validate_source_preferences(&value)?; }
        if key == "kaptan.ai.provider.v1" {
            let object = value.as_object().ok_or("Некорректная настройка AI.")?;
            if object.keys().any(|k| !["base_url", "model", "options"].contains(&k.as_str())) || !object.get("base_url").is_some_and(|v| v.is_string()) || !object.get("model").is_some_and(|v| v.is_string()) {
                return Err("Учётные данные AI нельзя включать в резервную копию настроек.".into());
            }
            if let Some(options) = object.get("options") {
                let options: crate::ai_config::AiOptions = serde_json::from_value(options.clone()).map_err(|_| "Некорректные параметры AI-модели в настройках.")?;
                options.validate()?;
            }
            let url = reqwest::Url::parse(object["base_url"].as_str().unwrap()).map_err(|_| "Некорректный URL AI API в настройках.")?;
            if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
                return Err("Учётные данные AI нельзя включать в резервную копию настроек.".into());
            }
        }
    }
    Ok(())
}

#[derive(Clone)]
pub struct PreferencesStore { directory: PathBuf, access: Arc<Mutex<()>> }
impl PreferencesStore {
    pub fn new(directory: PathBuf) -> Self { Self { directory, access: Arc::new(Mutex::new(())) } }
    fn read_unlocked(&self) -> Result<Option<Snapshot>, String> {
        let path = self.directory.join(FILE_NAME);
        let metadata = match std::fs::metadata(&path) {
            Ok(value) => value,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("Не удалось прочитать резервную копию настроек.".into()),
        };
        if metadata.len() > MAX_BYTES as u64 { return Err("Резервная копия настроек слишком большая.".into()); }
        let data = std::fs::read(path).map_err(|_| "Не удалось прочитать резервную копию настроек.")?;
        let snapshot = serde_json::from_slice(&data).map_err(|_| "Резервная копия настроек повреждена; исходный файл сохранён.")?;
        validate(&snapshot)?;
        Ok(Some(snapshot))
    }
    fn read(&self) -> Result<Option<Snapshot>, String> {
        let _guard = self.access.lock().map_err(|_| "Хранилище настроек недоступно.")?;
        self.read_unlocked()
    }
    fn write(&self, snapshot: Snapshot) -> Result<(), String> {
        validate(&snapshot)?;
        let data = serde_json::to_vec(&snapshot).map_err(|_| "Не удалось подготовить резервную копию настроек.")?;
        if data.len() > MAX_BYTES { return Err("Резервная копия настроек слишком большая.".into()); }
        let _guard = self.access.lock().map_err(|_| "Хранилище настроек недоступно.")?;
        self.read_unlocked()?;
        write_atomic(&self.directory, &data).map_err(|_| "Не удалось сохранить резервную копию настроек. Проверьте свободное место на диске и права доступа.".into())
    }
}

fn write_atomic(directory: &Path, data: &[u8]) -> std::io::Result<()> {
    std::fs::create_dir_all(directory)?;
    #[cfg(unix)] {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700))?;
    }
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    file.write_all(data)?;
    file.as_file().sync_all()?;
    file.persist(directory.join(FILE_NAME)).map_err(|e| e.error)?;
    #[cfg(unix)] std::fs::File::open(directory)?.sync_all()?;
    Ok(())
}

#[tauri::command]
pub async fn load_preferences_backup(store: tauri::State<'_, PreferencesStore>) -> Result<Option<Snapshot>, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || store.read()).await.map_err(|_| "Не удалось загрузить резервную копию настроек.")?
}

#[tauri::command]
pub async fn save_preferences_backup(store: tauri::State<'_, PreferencesStore>, snapshot: Snapshot) -> Result<(), String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || store.write(snapshot)).await.map_err(|_| "Не удалось сохранить резервную копию настроек.")?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Snapshot { Snapshot { schema: 1, values: BTreeMap::from([("kaptan.favorites".into(), "[\"pvcs\"]".into()), ("kaptan.theme".into(), "\"light\"".into())]) } }
    #[test]
    fn preferences_survive_reopening_and_failed_writes() {
        let dir = tempfile::tempdir().unwrap();
        let store = PreferencesStore::new(dir.path().join("preferences"));
        assert!(store.read().unwrap().is_none());
        store.write(fixture()).unwrap();
        let reopened = PreferencesStore::new(dir.path().join("preferences"));
        assert!(reopened.read().unwrap().unwrap().values == fixture().values);
        let mut bad = fixture(); bad.values.insert("api_key".into(), "\"fake-secret\"".into());
        assert!(store.write(bad).is_err());
        assert!(reopened.read().unwrap().unwrap().values == fixture().values);
        #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; assert_eq!(std::fs::metadata(store.directory.join(FILE_NAME)).unwrap().permissions().mode() & 0o777, 0o600); }
    }
    #[test]
    fn backup_excludes_ai_secrets_and_preserves_unknown_versions() {
        let mut snapshot = fixture();
        snapshot.values.insert("kaptan.ai.provider.v1".into(), r#"{"base_url":"https://llm/v1","model":"qwen","api_key":"fake-secret"}"#.into());
        assert!(validate(&snapshot).is_err());
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(FILE_NAME), r#"{"schema":2,"values":{}}"#).unwrap();
        let store = PreferencesStore::new(dir.path().into());
        assert!(store.write(fixture()).is_err());
        assert_eq!(std::fs::read_to_string(dir.path().join(FILE_NAME)).unwrap(), r#"{"schema":2,"values":{}}"#);
    }
}
