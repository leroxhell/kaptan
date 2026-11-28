use serde::{Deserialize, Serialize};
use std::{io::{Read, Write}, path::PathBuf, sync::{Arc, Mutex}};

const FILE_NAME: &str = "ai-connection-v1.json";
const MAX_BYTES: usize = 64 * 1024;

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Connection {
    base_url: String,
    model: String,
    api_key: String,
    #[serde(default)]
    options: crate::ai_config::AiOptions,
}

impl Connection {
    fn validate(&self) -> Result<(), String> {
        self.options.validate()?;
        let url = reqwest::Url::parse(&self.base_url).map_err(|_| "Некорректный URL AI API.")?;
        if self.base_url.len() > 2048 || !matches!(url.scheme(), "http" | "https") || url.host_str().is_none()
            || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some()
            || url.path().trim_end_matches('/').ends_with("/chat/completions") {
            return Err("Некорректный URL AI API.".into());
        }
        if self.model.trim().is_empty() || self.model.len() > 200 || self.model.chars().any(char::is_control) {
            return Err("Некорректное имя AI-модели.".into());
        }
        if self.api_key.len() > 8192 || self.api_key.chars().any(char::is_control) {
            return Err("Некорректный API key.".into());
        }
        self.options.validate()
    }
}

#[derive(Deserialize, Serialize)]
struct SavedConnection { schema: u32, connection: Connection }

fn decode(raw: &str) -> Result<Connection, String> {
    let saved: SavedConnection = serde_json::from_str(raw).map_err(|_| "Не удалось прочитать сохранённые настройки AI.")?;
    if saved.schema != 1 { return Err("Неподдерживаемая версия сохранённых настроек AI.".into()); }
    saved.connection.validate()?;
    Ok(saved.connection)
}

#[derive(Clone)]
pub struct ConnectionStore { directory: PathBuf, access: Arc<Mutex<()>> }

impl ConnectionStore {
    pub fn new(directory: PathBuf) -> Self {
        Self { directory, access: Arc::new(Mutex::new(())) }
    }

    fn read_unlocked(&self) -> Result<Option<Connection>, String> {
        let file = match std::fs::File::open(self.directory.join(FILE_NAME)) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("Не удалось прочитать локальные настройки AI. Проверьте права доступа к файлу.".into()),
        };
        let mut data = Vec::new();
        file.take((MAX_BYTES + 1) as u64).read_to_end(&mut data)
            .map_err(|_| "Не удалось прочитать локальные настройки AI.")?;
        if data.len() > MAX_BYTES { return Err("Файл сохранённых настроек AI слишком большой.".into()); }
        let raw = std::str::from_utf8(&data).map_err(|_| "Не удалось прочитать сохранённые настройки AI.")?;
        decode(raw).map(Some)
    }

    fn read(&self) -> Result<Option<Connection>, String> {
        let _guard = self.access.lock().map_err(|_| "Локальные настройки AI недоступны.")?;
        self.read_unlocked()
    }

    fn write(&self, connection: Connection) -> Result<(), String> {
        connection.validate()?;
        let data = serde_json::to_vec(&SavedConnection { schema: 1, connection })
            .map_err(|_| "Не удалось подготовить настройки AI.")?;
        if data.len() > MAX_BYTES { return Err("Настройки AI слишком большие.".into()); }
        let _guard = self.access.lock().map_err(|_| "Локальные настройки AI недоступны.")?;
        self.read_unlocked()?;
        self.write_atomic(&data).map_err(|_| "Не удалось сохранить локальные настройки AI. Проверьте свободное место на диске и права доступа к файлу.".into())
    }

    fn write_atomic(&self, data: &[u8]) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.directory)?;
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.directory, std::fs::Permissions::from_mode(0o700))?;
        }
        let mut file = tempfile::NamedTempFile::new_in(&self.directory)?;
        file.write_all(data)?;
        file.as_file().sync_all()?;
        file.persist(self.directory.join(FILE_NAME)).map_err(|error| error.error)?;
        #[cfg(unix)] std::fs::File::open(&self.directory)?.sync_all()?;
        Ok(())
    }
}

#[tauri::command]
pub async fn load_ai_connection(store: tauri::State<'_, ConnectionStore>) -> Result<Option<Connection>, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || store.read()).await.map_err(|_| "Не удалось загрузить локальные настройки AI.")?
}

#[tauri::command]
pub async fn save_ai_connection(store: tauri::State<'_, ConnectionStore>, connection: Connection) -> Result<(), String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || store.write(connection)).await.map_err(|_| "Не удалось сохранить локальные настройки AI.")?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Connection { Connection { base_url: "https://llm.example/v1".into(), model: "qwen".into(), api_key: "fake-test-key".into(), options: Default::default() } }

    #[test]
    fn versioned_credentials_keep_endpoint_and_key_together() {
        let connection = fixture();
        let raw = serde_json::to_string(&SavedConnection { schema: 1, connection: connection.clone() }).unwrap();
        assert!(decode(&raw).unwrap() == connection);
        assert!(decode(&raw.replace("\"schema\":1", "\"schema\":2")).is_err());
        assert!(!decode("fake-test-key").err().unwrap().contains("fake-test-key"));
    }

    #[test]
    fn old_connections_migrate_and_model_options_survive_storage() {
        let old = r#"{"schema":1,"connection":{"base_url":"https://llm/v1","model":"qwen","api_key":"test-key"}}"#;
        assert_eq!(decode(old).unwrap().options.context_tokens, 16384);
        let mut connection = fixture(); connection.options.context_tokens = 32768;
        connection.options.thinking = crate::ai_config::Thinking::QwenOff;
        let raw = serde_json::to_string(&SavedConnection { schema: 1, connection: connection.clone() }).unwrap();
        assert!(decode(&raw).unwrap() == connection);
        assert!(decode(&raw.replace("32768", "128")).is_err());
    }

    #[test]
    fn credentials_reject_invalid_urls_and_keys_without_echoing_secrets() {
        for url in ["file:///tmp", "https://user:fake-test-key@llm/v1", "https://llm/v1?key=fake-test-key", "https://llm/v1/chat/completions"] {
            let mut c = fixture(); c.base_url = url.into();
            assert!(!c.validate().err().unwrap().contains("fake-test-key"));
        }
        let mut c = fixture(); c.api_key = "x".repeat(8193); assert!(c.validate().is_err());
        c.api_key = "bad\nheader".into(); assert!(c.validate().is_err());
        c.api_key.clear(); assert!(c.validate().is_ok());
    }

    #[test]
    fn local_connection_survives_restart_updates_and_clearing_the_key() {
        let dir = tempfile::tempdir().unwrap();
        let directory = dir.path().join("preferences");
        let store = ConnectionStore::new(directory.clone());
        assert!(store.read().unwrap().is_none());
        let mut connection = fixture();
        connection.options.context_tokens = 32768;
        connection.options.thinking = crate::ai_config::Thinking::QwenOff;
        store.write(connection.clone()).unwrap();
        drop(store);
        let reopened = ConnectionStore::new(directory.clone());
        assert!(reopened.read().unwrap().unwrap() == connection);
        let mut cleared = fixture(); cleared.api_key.clear();
        reopened.write(cleared.clone()).unwrap();
        assert!(ConnectionStore::new(directory.clone()).read().unwrap().unwrap() == cleared);
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(directory.join(FILE_NAME)).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(std::fs::metadata(&directory).unwrap().permissions().mode() & 0o777, 0o700);
        }
    }

    #[test]
    fn failed_save_and_incomplete_temporary_files_preserve_the_previous_connection() {
        let dir = tempfile::tempdir().unwrap();
        let store = ConnectionStore::new(dir.path().into());
        store.write(fixture()).unwrap();
        let original = std::fs::read(dir.path().join(FILE_NAME)).unwrap();
        let mut invalid = fixture(); invalid.api_key = "fake-test-key\n".into();
        let error = store.write(invalid).err().unwrap();
        assert!(!error.contains("fake-test-key"));
        let mut partial = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
        partial.write_all(b"{\"schema\":1,\"connection\":").unwrap();
        assert!(store.read().unwrap().unwrap() == fixture());
        assert_eq!(std::fs::read(dir.path().join(FILE_NAME)).unwrap(), original);
        let mut changed = fixture(); changed.base_url = "https://other.example/v1".into(); changed.api_key = "new-test-key".into();
        store.write(changed.clone()).unwrap();
        assert!(store.read().unwrap().unwrap() == changed);
    }

    #[test]
    fn damaged_future_and_oversized_files_are_not_silently_reset_or_echoed() {
        let dir = tempfile::tempdir().unwrap();
        let store = ConnectionStore::new(dir.path().into());
        for data in [b"fake-test-key".to_vec(), br#"{"schema":2,"connection":{"base_url":"https://llm/v1","model":"qwen","api_key":"fake-test-key"}}"#.to_vec(), vec![b'x'; MAX_BYTES + 1], vec![0xff]] {
            std::fs::write(dir.path().join(FILE_NAME), &data).unwrap();
            assert!(!store.read().err().unwrap().contains("fake-test-key"));
            assert!(!store.write(fixture()).err().unwrap().contains("fake-test-key"));
            assert_eq!(std::fs::read(dir.path().join(FILE_NAME)).unwrap(), data);
        }
    }
}
