use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::response::Response;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use futures::{SinkExt, StreamExt};
use k8s_openapi::api::core::v1::Pod;
use kube::api::{AttachParams, LogParams, TerminalSize};
use kube::runtime::{watcher, WatchStreamExt};
use kube::Api;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::error::ApiError;
use crate::kx::Gvp;
use crate::state::SharedState;

fn text(v: serde_json::Value) -> Message {
    Message::Text(v.to_string().into())
}

#[derive(Deserialize)]
pub struct WatchOptions {
    fields: Option<String>,
}

pub async fn watch_ws(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(gvp): Query<Gvp>,
    Query(options): Query<WatchOptions>,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    match state.client_with_gen(&ctx).await {
        Ok((client, generation)) => {
            Ok(ws.on_upgrade(move |socket| watch_loop(socket, client, generation, gvp, options, state, ctx)))
        }
        Err(e) => {
            let retry = !matches!(e.status.as_u16(), 400 | 403 | 404 | 422);
            let msg = e.message;
            Ok(ws.on_upgrade(move |mut socket| async move {
                let _ = socket
                    .send(text(json!({"type": "error", "message": msg, "retry": retry})))
                    .await;
                let _ = socket.close().await;
            }))
        }
    }
}

async fn watch_loop(
    mut socket: WebSocket,
    client: kube::Client,
    generation: u64,
    gvp: Gvp,
    options: WatchOptions,
    state: SharedState,
    ctx: String,
) {
    let kind = gvp.trusted_kind().to_owned();
    let trim = |o: kube::api::DynamicObject| -> serde_json::Value {
        match serde_json::to_value(o) {
            Ok(v) => crate::trim::trim_for_table(&kind, v),
            Err(_) => Value::Null,
        }
    };

    let api = gvp.api(client);
    let mut cfg = watcher::Config::default();
    if let Some(fields) = options.fields { cfg = cfg.fields(&fields); }
    let stream = watcher(api, cfg).default_backoff();
    futures::pin_mut!(stream);
    let mut last_transient: Option<std::time::Instant> = None;

    let mut snapshot: Vec<Value> = Vec::new();
    let mut initializing = false;

    let mut credentials_tick = tokio::time::interval(std::time::Duration::from_secs(10));
    loop {
        tokio::select! {
            ev = stream.next() => {
                let Some(ev) = ev else { break };
                let msg = match ev {
                    Ok(watcher::Event::Init) => {
                        initializing = true;
                        snapshot.clear();
                        None
                    }
                    Ok(watcher::Event::InitApply(o)) => {
                        snapshot.push(trim(o));
                        None
                    }
                    Ok(watcher::Event::InitDone) => {
                        initializing = false;
                        let objs = std::mem::take(&mut snapshot);
                        Some(text(json!({"type": "snapshot", "objects": objs})))
                    }
                    Ok(watcher::Event::Apply(o)) => {
                        let v = trim(o);
                        if initializing {
                            snapshot.push(v);
                            None
                        } else {
                            Some(text(json!({"type": "apply", "object": v})))
                        }
                    }
                    Ok(watcher::Event::Delete(o)) => Some(text(json!({"type": "delete", "object": trim(o)}))),
                    Err(e) => {
                        let retry = watch_retryable(&e);
                        let msg = e.to_string();
                        if watch_expired(&e) {
                            tracing::debug!("watch on '{}' expired, relisting: {}", ctx, msg);
                            continue;
                        }
                        let isolated = last_transient.is_none_or(|t| t.elapsed() > std::time::Duration::from_secs(60));
                        if retry && isolated && !crate::state::is_auth_error(&msg) {
                            tracing::info!("watch on '{}' interrupted, retrying: {}", ctx, msg);
                            last_transient = Some(std::time::Instant::now());
                            continue;
                        }
                        if crate::state::is_auth_error(&msg) {
                            tracing::warn!("watch auth failure on '{}', evicting client: {}", ctx, msg);
                            state.drop_client(&ctx, generation).await;
                        }
                        let _ = socket
                            .send(text(json!({"type": "error", "message": msg, "retry": retry})))
                            .await;
                        break;
                    }
                };
                if let Some(m) = msg {
                    if socket.send(m).await.is_err() {
                        break;
                    }
                }
            }
            _ = credentials_tick.tick() => {
                if !state.generation_is_current(&ctx, generation).await {
                    let _ = socket.send(text(json!({"type":"error", "message":"Учётные данные или kubeconfig изменились — переподключение…", "retry":true}))).await;
                    break;
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    None | Some(Err(_)) => break,
                    Some(Ok(Message::Close(_))) => break,
                    _ => {}
                }
            }
        }
    }
}

#[derive(Deserialize)]
pub struct LogsQuery {
    ns: String,
    pod: String,
    container: Option<String>,
    #[serde(default)]
    follow: bool,
    tail: Option<i64>,
    #[serde(default)]
    previous: bool,
    #[serde(default)]
    timestamps: bool,
    since: Option<i64>,
    #[serde(rename = "sinceTime")]
    since_time: Option<String>,
    uid: Option<String>,
}

pub async fn logs_ws(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<LogsQuery>,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let (client, generation) = state.client_with_gen(&ctx).await?;
    Ok(ws.on_upgrade(move |socket| logs_loop(socket, client, generation, q, state, ctx)))
}

pub(super) async fn evict_if_stale(state: &SharedState, ctx: &str, generation: u64, what: &str, msg: &str) {
    if crate::state::is_auth_error(msg) {
        tracing::warn!("{} auth failure on '{}', evicting client: {}", what, ctx, msg);
        state.drop_client(ctx, generation).await;
    }
}

async fn logs_loop(
    mut socket: WebSocket,
    client: kube::Client,
    generation: u64,
    q: LogsQuery,
    state: SharedState,
    ctx: String,
) {
    let api: Api<Pod> = Api::namespaced(client, &q.ns);
    if let Some(expected) = &q.uid {
        match api.get(&q.pod).await {
            Ok(pod) if pod.metadata.uid.as_ref() == Some(expected) => {},
            Ok(_) => { let _ = socket.send(text(json!({"type": "error", "message": "Pod был пересоздан; обновите ресурс", "retry": false}))).await; return; },
            Err(error) => { let _ = socket.send(text(json!({"type": "error", "message": error.to_string(), "retry": !matches!(&error, kube::Error::Api(s) if matches!(s.code, 403 | 404))}))).await; return; }
        }
    }
    let since_time = match q.since_time.as_deref().map(str::parse).transpose() {
        Ok(value) => value,
        Err(_) => { let _ = socket.send(text(json!({"type": "error", "message": "Некорректная метка времени для продолжения Logs", "retry": false}))).await; return; }
    };
    let lp = LogParams {
        follow: q.follow,
        container: q.container.clone(),
        tail_lines: q.tail,
        previous: q.previous,
        timestamps: q.timestamps,
        since_seconds: q.since,
        since_time,
        ..Default::default()
    };
    let mut stream = match api.log_stream(&q.pod, &lp).await {
        Ok(s) => s,
        Err(e) => {
            let retry = !matches!(&e, kube::Error::Api(status) if matches!(status.code, 400 | 403 | 404 | 422));
            let msg = e.to_string();
            evict_if_stale(&state, &ctx, generation, "logs", &msg).await;
            let _ = socket
                .send(text(json!({"type": "error", "message": msg, "retry": retry})))
                .await;
            let _ = socket.close().await;
            return;
        }
    };
    let mut partial = Vec::new();
    let mut truncated = false;

    loop {
        tokio::select! {
            line = bounded_log_line(&mut stream, &mut partial, &mut truncated) => {
                match line {
                    Ok(Some(l)) => {
                        if socket.send(text(json!({"type": "line", "text": l}))).await.is_err() {
                            break;
                        }
                    }
                    Ok(None) => {
                        let _ = socket.send(text(json!({"type": "eof"}))).await;
                        break;
                    }
                    Err(e) => {
                        let _ = socket.send(text(json!({"type": "error", "message": e.to_string()}))).await;
                        break;
                    }
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    None | Some(Err(_)) => break,
                    Some(Ok(Message::Close(_))) => break,
                    _ => {}
                }
            }
        }
    }
}

#[derive(Deserialize)]
pub struct ExecQuery {
    ns: String,
    pod: String,
    container: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "t")]
enum ExecClientMsg {
    #[serde(rename = "start")]
    Start { cmd: Vec<String> },
    #[serde(rename = "i")]
    Stdin { d: String },
    #[serde(rename = "r")]
    Resize { cols: u16, rows: u16 },
    #[serde(rename = "close")]
    Close,
}

pub async fn exec_ws(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<ExecQuery>,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let (client, generation) = state.client_with_gen(&ctx).await?;
    Ok(ws.on_upgrade(move |socket| exec_loop(socket, client, generation, q, state, ctx)))
}

async fn exec_loop(
    socket: WebSocket,
    client: kube::Client,
    generation: u64,
    q: ExecQuery,
    state: SharedState,
    ctx: String,
) {
    let (mut tx, mut rx) = socket.split();

    let cmd: Vec<String> = loop {
        match rx.next().await {
            Some(Ok(Message::Text(t))) => {
                if let Ok(ExecClientMsg::Start { cmd }) = serde_json::from_str(t.as_str()) {
                    break cmd;
                }
            }
            Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return,
            _ => {}
        }
    };

    let api: Api<Pod> = Api::namespaced(client, &q.ns);
    let mut ap = AttachParams::interactive_tty();
    if let Some(c) = &q.container {
        ap = ap.container(c);
    }
    let mut attached = match api.exec(&q.pod, cmd, &ap).await {
        Ok(a) => a,
        Err(e) => {
            let msg = e.to_string();
            evict_if_stale(&state, &ctx, generation, "exec", &msg).await;
            let _ = tx
                .send(text(json!({"type": "error", "message": msg})))
                .await;
            let _ = tx.close().await;
            return;
        }
    };

    let mut stdout = attached.stdout().expect("stdout requested");
    let mut stdin = attached.stdin().expect("stdin requested");
    let mut size_tx = attached.terminal_size().expect("tty requested");

    let out_task = tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        let mut buf = vec![0u8; 8192];
        loop {
            match stdout.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let payload = B64.encode(&buf[..n]);
                    if tx.send(text(json!({"type": "o", "d": payload}))).await.is_err() {
                        break;
                    }
                }
            }
        }
        let _ = tx.send(text(json!({"type": "exit"}))).await;
        let _ = tx.close().await;
    });

    while let Some(msg) = rx.next().await {
        match msg {
            Ok(Message::Text(t)) => match serde_json::from_str::<ExecClientMsg>(t.as_str()) {
                Ok(ExecClientMsg::Stdin { d }) => {
                    if let Ok(bytes) = B64.decode(d) {
                        use tokio::io::AsyncWriteExt;
                        if stdin.write_all(&bytes).await.is_err() {
                            break;
                        }
                        let _ = stdin.flush().await;
                    }
                }
                Ok(ExecClientMsg::Resize { cols, rows }) => {
                    let _ = size_tx
                        .send(TerminalSize { width: cols, height: rows })
                        .await;
                }
                Ok(ExecClientMsg::Close) => break,
                _ => {}
            },
            Ok(Message::Close(_)) | Err(_) => break,
            _ => {}
        }
    }

    attached.abort();
    out_task.abort();
}

fn watch_expired(error: &watcher::Error) -> bool {
    match error {
        watcher::Error::WatchError(status) => status.code == 410,
        watcher::Error::WatchStartFailed(kube::Error::Api(status))
        | watcher::Error::WatchFailed(kube::Error::Api(status)) => status.code == 410,
        _ => false,
    }
}

fn watch_retryable(error: &watcher::Error) -> bool {
    let code = match error {
        watcher::Error::InitialListFailed(kube::Error::Api(status))
        | watcher::Error::WatchStartFailed(kube::Error::Api(status))
        | watcher::Error::WatchFailed(kube::Error::Api(status)) => Some(status.code),
        watcher::Error::WatchError(status) => Some(status.code),
        _ => None,
    };
    !matches!(code, Some(400 | 403 | 404 | 405 | 422))
}

async fn bounded_log_line<R: futures::AsyncBufRead + Unpin>(reader: &mut R, partial: &mut Vec<u8>, truncated: &mut bool) -> std::io::Result<Option<String>> {
    use futures::AsyncBufReadExt;
    const MAX: usize = 64 * 1024;
    loop {
        let bytes = reader.fill_buf().await?;
        let eof = bytes.is_empty();
        let newline = bytes.iter().position(|b| *b == b'\n');
        let count = newline.unwrap_or(bytes.len());
        let keep = count.min(MAX.saturating_sub(partial.len()));
        partial.extend_from_slice(&bytes[..keep]);
        *truncated |= keep < count;
        let consumed = count + usize::from(newline.is_some());
        reader.consume_unpin(consumed);
        if eof && partial.is_empty() && !*truncated { return Ok(None); }
        if eof || newline.is_some() {
            let mut line = String::from_utf8_lossy(partial).trim_end_matches('\r').to_owned();
            if *truncated { line.push_str(" … [строка обрезана]"); }
            partial.clear(); *truncated = false;
            return Ok(Some(line));
        }
    }
}

#[cfg(test)]
mod reliability_tests {
    use super::*;
    #[tokio::test] async fn long_log_lines_are_bounded_without_losing_next_line() {
        let mut bytes = vec![b'x'; 200_000]; bytes.extend_from_slice("\nПривет\n".as_bytes());
        let mut reader = futures::io::Cursor::new(bytes);
        let mut partial = Vec::new(); let mut truncated = false;
        let first = bounded_log_line(&mut reader, &mut partial, &mut truncated).await.unwrap().unwrap();
        assert!(first.len() < 66_000); assert!(first.ends_with("[строка обрезана]"));
        assert_eq!(bounded_log_line(&mut reader, &mut partial, &mut truncated).await.unwrap().as_deref(), Some("Привет"));
        assert!(bounded_log_line(&mut reader, &mut partial, &mut truncated).await.unwrap().is_none());
    }
    #[test] fn forbidden_watches_do_not_retry_forever() {
        let status: kube::core::Status = serde_json::from_value(json!({"code":403,"message":"forbidden","reason":"Forbidden","status":"Failure"})).unwrap();
        assert!(!watch_retryable(&watcher::Error::WatchError(Box::new(status))));
    }
}

#[cfg(test)]
mod watch_query_tests {
    use super::*;
    #[test]
    fn node_field_selector_is_separate_from_resource_identity() {
        let uri = "/api/ctx/team%2Fprod/watch?group=&version=v1&plural=pods&kind=Pod&namespaced=true&fields=spec.nodeName%3Dnode-a&token=test-token".parse().unwrap();
        let Query(gvp) = Query::<Gvp>::try_from_uri(&uri).unwrap();
        let Query(options) = Query::<WatchOptions>::try_from_uri(&uri).unwrap();
        assert_eq!(gvp.plural, "pods");
        assert!(gvp.namespaced);
        assert_eq!(watcher::Config::default().fields(options.fields.as_deref().unwrap()).field_selector.as_deref(), Some("spec.nodeName=node-a"));
        assert!(gvp.ns.is_none());
    }

    #[test]
    fn ordinary_watch_urls_keep_boolean_and_namespace_scope() {
        for (params, namespaced, ns) in [
            ("group=&version=v1&plural=pods&kind=Pod&namespaced=true", true, None),
            ("group=apps&version=v1&plural=deployments&kind=Deployment&namespaced=true&ns=kube-system", true, Some("kube-system")),
            ("group=&version=v1&plural=nodes&kind=Node&namespaced=false", false, None),
            ("version=v1&plural=nodes", false, None),
        ] {
            let uri = format!("/watch?{params}&token=test-token").parse().unwrap();
            let Query(gvp) = Query::<Gvp>::try_from_uri(&uri).unwrap();
            let Query(options) = Query::<WatchOptions>::try_from_uri(&uri).unwrap();
            assert_eq!(gvp.namespaced, namespaced);
            assert_eq!(gvp.ns.as_deref(), ns);
            assert!(options.fields.is_none());
        }
        let uri = "/watch?version=v1&plural=pods&namespaced=invalid".parse().unwrap();
        assert!(Query::<Gvp>::try_from_uri(&uri).is_err());
    }
}
