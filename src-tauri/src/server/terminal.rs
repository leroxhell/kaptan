use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::response::Response;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use futures::{SinkExt, StreamExt};
use portable_pty::{native_pty_system, PtySize};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::error::ApiError;
use crate::kubecfg::{write_scoped_kubeconfig, ScopedConfig};
use crate::state::SharedState;

fn text(v: Value) -> Message {
    Message::Text(v.to_string().into())
}

#[derive(Deserialize)]
pub struct TermQuery {
    cols: Option<u16>,
    rows: Option<u16>,
    label: Option<String>,
    color: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "t")]
enum ClientMsg {
    #[serde(rename = "i")]
    Stdin { d: String },
    #[serde(rename = "r")]
    Resize { cols: u16, rows: u16 },
    #[serde(rename = "close")]
    Close,
}

type Gate = Arc<Mutex<bool>>;

struct Refresher {
    handle: tokio::task::JoinHandle<()>,
    gate: Gate,
}

impl Drop for Refresher {
    fn drop(&mut self) {
        *self.gate.lock().unwrap_or_else(|p| p.into_inner()) = false;
        self.handle.abort();
    }
}

const REFRESH_SKEW: std::time::Duration = std::time::Duration::from_secs(120);

fn spawn_token_refresher(
    ctx: String,
    token_file: PathBuf,
    first_expiry: std::time::Instant,
    out: tokio::sync::mpsc::WeakSender<Vec<u8>>,
) -> Refresher {
    let gate: Gate = Arc::new(Mutex::new(true));
    let task_gate = gate.clone();
    let handle = tokio::spawn(async move {
        let mut next = first_expiry.checked_sub(REFRESH_SKEW).unwrap_or(first_expiry);
        let mut fails: u32 = 0;
        loop {
            let wait = next.saturating_duration_since(std::time::Instant::now());
            tokio::time::sleep(wait.max(std::time::Duration::from_secs(5))).await;

            let outcome = match crate::oidc::resolved_token(&ctx).await {
                Ok(Some((token, exp))) => {
                    let live = task_gate.lock().unwrap_or_else(|p| p.into_inner());
                    if !*live {
                        break;
                    }
                    let w = crate::kubecfg::replace_private(&token_file, token.as_bytes());
                    drop(live);
                    w.map(|_| exp).map_err(|e| e.to_string())
                }
                Ok(None) => break,
                Err(e) => Err(e.message),
            };

            match outcome {
                Ok(exp) => {
                    fails = 0;
                    next = exp.checked_sub(REFRESH_SKEW).unwrap_or(exp);
                }
                Err(msg) => {
                    fails += 1;
                    tracing::warn!("terminal ({}): token refresh failed ({}x): {}", ctx, fails, msg);
                    if fails == 3 {
                        let Some(out) = out.upgrade() else { break };
                        let _ = out.send(
                            format!(
                                "\r\n\x1b[33m[kaptan] не удаётся обновить учётные данные кластера: {msg}\r\n\
                                 kubectl перестанет работать, когда истечёт текущий token, — \
                                 откройте терминал заново, чтобы пройти аутентификацию.\x1b[0m\r\n"
                            )
                            .into_bytes(),
                        ).await;
                    }
                    let backoff = std::time::Duration::from_secs(10u64 << fails.min(3));
                    next = std::time::Instant::now() + backoff.min(std::time::Duration::from_secs(60));
                }
            }
        }
    });
    Refresher { handle, gate }
}

pub async fn terminal_ws(
    State(_state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<TermQuery>,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let scoped = write_scoped_kubeconfig(&ctx).await?;
    let cols = q.cols.unwrap_or(80).max(2);
    let rows = q.rows.unwrap_or(24).max(2);
    let label = q.label.filter(|l| !l.trim().is_empty()).unwrap_or_else(|| ctx.clone());
    let color = q.color;
    Ok(ws.on_upgrade(move |socket| term_loop(socket, ctx, scoped, cols, rows, label, color)))
}

async fn term_loop(socket: WebSocket, ctx: String, scoped: ScopedConfig, cols: u16, rows: u16, label: String, color: Option<String>) {
    let (mut tx, mut rx) = socket.split();

    let pty_system = native_pty_system();
    let pair = match pty_system.openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }) {
        Ok(p) => p,
        Err(e) => {
            let _ = tx.send(text(json!({"type": "error", "message": e.to_string()}))).await;
            return;
        }
    };

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string());
    let mut cmd = super::shell_integration::command(&shell, &label, color.as_deref());
    cmd.env("KUBECONFIG", &scoped.kubeconfig);
    cmd.env("KAPTAN_CONTEXT", &ctx);
    cmd.env("TERM", "xterm-256color");
    if std::env::var_os("COLORTERM").is_none() {
        cmd.env("COLORTERM", "truecolor");
    }
    if let Ok(home) = std::env::var("HOME") {
        cmd.cwd(home);
    }

    let mut child = match pair.slave.spawn_command(cmd) {
        Ok(c) => c,
        Err(e) => {
            let _ = tx.send(text(json!({"type": "error", "message": format!("Не удалось запустить shell: {}", e)}))).await;
            return;
        }
    };
    drop(pair.slave);

    let mut reader = match pair.master.try_clone_reader() {
        Ok(r) => r,
        Err(e) => {
            let _ = tx.send(text(json!({"type": "error", "message": e.to_string()}))).await;
            let _ = child.kill();
            return;
        }
    };
    let mut writer = match pair.master.take_writer() {
        Ok(w) => w,
        Err(e) => {
            let _ = tx.send(text(json!({"type": "error", "message": e.to_string()}))).await;
            let _ = child.kill();
            return;
        }
    };
    let master = Arc::new(Mutex::new(pair.master));

    let (otx, mut orx) = tokio::sync::mpsc::channel::<Vec<u8>>(64);
    let _refresher = match (&scoped.token_file, scoped.expires_at) {
        (Some(tf), Some(exp)) => Some(spawn_token_refresher(ctx.clone(), tf.clone(), exp, otx.downgrade())),
        _ => None,
    };

    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if otx.blocking_send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });

    let (itx, mut irx) = tokio::sync::mpsc::channel::<Vec<u8>>(64);
    std::thread::spawn(move || {
        while let Some(data) = irx.blocking_recv() {
            if writer.write_all(&data).is_err() {
                break;
            }
            let _ = writer.flush();
        }
    });

    let _ = tx.send(text(json!({"type": "ready", "ctx": ctx}))).await;

    loop {
        tokio::select! {
            out = orx.recv() => {
                match out {
                    Some(bytes) => {
                        if tx.send(text(json!({"type": "o", "d": B64.encode(&bytes)}))).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
            msg = rx.next() => {
                match msg {
                    Some(Ok(Message::Text(t))) => {
                        if let Ok(m) = serde_json::from_str::<ClientMsg>(t.as_str()) {
                            match m {
                                ClientMsg::Stdin { d } => {
                                    if let Ok(bytes) = B64.decode(d) {
                                        if bytes.len() > 1024 * 1024 || !matches!(tokio::time::timeout(std::time::Duration::from_secs(10), itx.send(bytes)).await, Ok(Ok(()))) {
                                            break;
                                        }
                                    }
                                }
                                ClientMsg::Resize { cols, rows } => {
                                    if let Ok(m) = master.lock() {
                                        let _ = m.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
                                    }
                                }
                                ClientMsg::Close => break,
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }

    let _ = child.kill();
    let _ = tokio::task::spawn_blocking(move || child.wait()).await;
    let _ = tx.send(text(json!({"type": "exit"}))).await;
    let _ = tx.close().await;
}
