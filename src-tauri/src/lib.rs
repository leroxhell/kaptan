mod discovery;
mod locale;
mod error;
mod exec_auth;
mod helm;
mod island;
mod kubecfg;
mod kx;
mod oidc;
mod server;
mod state;
mod trim;
mod projections;
mod ai_credentials;
mod ai_config;
mod preferences;

use std::sync::Arc;

use rand::distr::Alphanumeric;
use rand::RngExt;
use tauri::Manager;

use state::AppState;

#[derive(Clone, serde::Serialize)]
struct ServerInfo {
    port: u16,
    token: String,
}

#[tauri::command]
fn server_info(info: tauri::State<'_, ServerInfo>) -> ServerInfo {
    info.inner().clone()
}

fn pipe_clipboard_command(program: &str, args: &[&str], text: &str) -> Result<(), String> {
    use std::io::Write as _;
    use std::process::{Command, Stdio};

    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    #[cfg(target_os = "macos")]
    if program == "/usr/bin/pbcopy" {
        command
            .env("LANG", "en_US.UTF-8")
            .env("LC_ALL", "en_US.UTF-8");
    }

    let mut child = command
        .spawn()
        .map_err(|error| format!("Не удалось запустить {}: {}", program, error))?;

    child
        .stdin
        .take()
        .ok_or_else(|| format!("{} не открыл stdin", program))?
        .write_all(text.as_bytes())
        .map_err(|error| format!("Не удалось передать данные в {}: {}", program, error))?;

    let output = child
        .wait_with_output()
        .map_err(|error| format!("{} не завершился: {}", program, error))?;
    if output.status.success() {
        Ok(())
    } else {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(if detail.is_empty() {
            format!("{} завершился с ошибкой ({})", program, output.status)
        } else {
            detail
        })
    }
}

#[tauri::command]
fn write_clipboard_text(text: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        return pipe_clipboard_command("/usr/bin/pbcopy", &[], &text);
    }

    #[cfg(target_os = "windows")]
    {
        return pipe_clipboard_command(
            "powershell.exe",
            &[
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Set-Clipboard -Value ([Console]::In.ReadToEnd())",
            ],
            &text,
        );
    }

    #[cfg(target_os = "linux")]
    {
        let candidates: &[(&str, &[&str])] = &[
            ("wl-copy", &[]),
            ("xclip", &["-selection", "clipboard"]),
            ("xsel", &["--clipboard", "--input"]),
        ];
        let mut errors = Vec::new();
        for (program, args) in candidates {
            match pipe_clipboard_command(program, args, &text) {
                Ok(()) => return Ok(()),
                Err(error) => errors.push(error),
            }
        }
        return Err(errors.join("; "));
    }

    #[allow(unreachable_code)]
    Err("Системный буфер обмена недоступен на этой платформе".into())
}

#[tauri::command]
fn frontend_report(level: String, title: String, detail: Option<String>) {
    let title: String = title.chars().take(300).collect();
    let detail: String = detail.unwrap_or_default().chars().take(8000).collect();
    if level == "crash" {
        tracing::error!(target: "kaptan_frontend", "{title}: {detail}");
    } else {
        tracing::warn!(target: "kaptan_frontend", "{title}: {detail}");
    }
}

fn gen_token() -> String {
    rand::rng()
        .sample_iter(&Alphanumeric)
        .take(32)
        .map(char::from)
        .collect()
}

const LOG_MAX_BYTES: u64 = 5_000_000;

struct RotatingLog {
    path: std::path::PathBuf,
    file: std::fs::File,
    written: u64,
}

impl RotatingLog {
    fn open(path: std::path::PathBuf) -> Option<Self> {
        let written = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let file = std::fs::OpenOptions::new().create(true).append(true).open(&path).ok()?;
        Some(Self { path, file, written })
    }

    fn rotate_if_needed(&mut self) {
        if self.written <= LOG_MAX_BYTES {
            return;
        }
        let prev = self.path.with_extension("log.1");
        if std::fs::rename(&self.path, &prev).is_ok() {
            if let Ok(f) = std::fs::OpenOptions::new().create(true).append(true).open(&self.path) {
                self.file = f;
                self.written = 0;
            }
        } else {
            self.written = 0;
            let _ = self.file.set_len(0);
        }
    }
}

impl std::io::Write for RotatingLog {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.rotate_if_needed();
        let n = self.file.write(buf)?;
        self.written += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}

fn log_file() -> Option<RotatingLog> {
    let dir = std::env::var_os("HOME").map(std::path::PathBuf::from)?;
    #[cfg(target_os = "macos")]
    let dir = dir.join("Library/Logs/Kaptan");
    #[cfg(not(target_os = "macos"))]
    let dir = dir.join(".local/state/kaptan");
    std::fs::create_dir_all(&dir).ok()?;
    RotatingLog::open(dir.join("kaptan.log"))
}

fn default_log_filter() -> &'static str {
    "info,kube=warn,hyper=warn,kube_client::client::builder=off,kube_client::client=error"
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    exec_auth::ensure_gui_path();
    locale::ensure_utf8_locale();
    let filter = || {
        tracing_subscriber::EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| default_log_filter().into())
    };
    match log_file() {
        Some(file) => {
            use tracing_subscriber::layer::SubscriberExt;
            use tracing_subscriber::util::SubscriberInitExt;
            tracing_subscriber::registry()
                .with(filter())
                .with(tracing_subscriber::fmt::layer())
                .with(tracing_subscriber::fmt::layer().with_ansi(false).with_writer(std::sync::Mutex::new(file)))
                .init();
        }
        None => {
            tracing_subscriber::fmt().with_env_filter(filter()).init();
        }
    }

    kubecfg::sweep_orphaned_kubeconfigs();

    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_deep_link::init());
    let builder = builder.plugin(tauri_plugin_opener::init());

    builder
        .setup(|app| {
            kubecfg::set_app_kube_dir(app.path().app_data_dir()?.join("kubeconfigs"));
            app.manage(preferences::PreferencesStore::new(app.path().app_data_dir()?.join("preferences")));
            app.manage(ai_credentials::ConnectionStore::new(app.path().app_data_dir()?.join("preferences")));
            let token = gen_token();
            let shared = Arc::new(AppState::new(token.clone()));
            let (listener, port) = tauri::async_runtime::block_on(server::bind(0))
                .expect("failed to bind local API port");
            app.manage(ServerInfo { port, token });
            app.manage(island::IslandState::default());
            tauri::async_runtime::spawn(async move {
                if let Err(e) = server::serve(listener, shared).await {
                    tracing::error!("api server stopped: {}", e);
                }
            });
            tracing::info!("kaptan api on 127.0.0.1:{}", port);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                island::shutdown(window.app_handle());
            }
        })
        .invoke_handler(tauri::generate_handler![server_info, write_clipboard_text, ai_credentials::load_ai_connection, ai_credentials::save_ai_connection, preferences::load_preferences_backup, preferences::save_preferences_backup, island::island_status, island::island_configure, island::island_snapshot, island::island_clusters, island::island_panel_height, island::island_pick, frontend_report])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

pub fn run_headless() {
    exec_auth::ensure_gui_path();
    locale::ensure_utf8_locale();
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| default_log_filter().into()),
        )
        .init();

    kubecfg::sweep_orphaned_kubeconfigs();

    let port: u16 = std::env::var("KAPTAN_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(7311);
    #[cfg(debug_assertions)]
    let token = std::env::var("KAPTAN_TOKEN").unwrap_or_else(|_| "dev".into());
    #[cfg(not(debug_assertions))]
    let token = std::env::var("KAPTAN_TOKEN").unwrap_or_else(|_| {
        eprintln!("KAPTAN_HEADLESS requires KAPTAN_TOKEN to be set explicitly in a release build");
        std::process::exit(1);
    });
    let shared = Arc::new(AppState::new(token));

    let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
    rt.block_on(async move {
        let (listener, actual) = server::bind(port).await.expect("bind failed");
        tracing::info!("kaptan headless api on 127.0.0.1:{}", actual);
        server::serve(listener, shared).await.expect("serve failed");
    });
}
