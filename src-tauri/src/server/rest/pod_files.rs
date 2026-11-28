use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::Response;
use axum::Json;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use futures::{Stream, StreamExt};
use k8s_openapi::api::core::v1::Pod;
use k8s_openapi::apimachinery::pkg::apis::meta::v1::Status;
use kube::api::{AttachParams, AttachedProcess};
use kube::Api;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt};

use super::R;
use crate::error::ApiError;
use crate::state::SharedState;

const STEP_TIMEOUT: Duration = Duration::from_secs(20);
const STATUS_TIMEOUT: Duration = Duration::from_secs(5);
const LIST_LIMIT: usize = 2 * 1024 * 1024;
const PREVIEW_LIMIT: usize = 512 * 1024;
const STDERR_KEPT: usize = 64 * 1024;
const MAX_PATH: usize = 4096;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct PodFile {
    pub name: String,
    pub is_dir: bool,
    pub size: String,
    pub mode: String,
    pub owner: String,
    pub modified: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
}

#[derive(Deserialize)]
pub struct FileQuery {
    ns: String,
    pod: String,
    container: String,
    path: String,
    #[serde(default)]
    root: Option<String>,
    #[serde(default)]
    archive: bool,
}

impl FileQuery {
    fn checked(&self) -> Result<(String, Option<String>), ApiError> {
        for (what, value) in [("namespace", &self.ns), ("Pod", &self.pod), ("container", &self.container)] {
            if value.is_empty() || value.len() > 253 || value.chars().any(char::is_control) {
                return Err(ApiError::bad(format!("Некорректно указан {what}.")));
            }
        }
        let path = normalize(&self.path)
            .ok_or_else(|| ApiError::bad("Путь внутри container должен быть абсолютным — начинаться с /."))?;
        let root = match &self.root {
            None => None,
            Some(root) => {
                let root = normalize(root)
                    .ok_or_else(|| ApiError::bad("Путь монтирования тома должен быть абсолютным — начинаться с /."))?;
                if !within(&root, &path) {
                    return Err(ApiError::bad(format!("{path} находится вне примонтированного тома {root}.")));
                }
                Some(root)
            }
        };
        Ok((path, root))
    }
}

pub async fn pod_files(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<FileQuery>,
) -> R<Value> {
    let (path, _) = q.checked()?;
    let ran = run(&state, &ctx, &q, &["ls", "-lAh", "--full-time", "--", &path], LIST_LIMIT).await?;
    let ran = if failed(&ran) && unsupported_option(&ran.stderr) {
        run(&state, &ctx, &q, &["ls", "-lAh", "--", &path], LIST_LIMIT).await?
    } else {
        ran
    };
    if failed(&ran) {
        return Err(read_failed(&ran.stderr));
    }
    Ok(Json(json!({
        "path": path,
        "items": parse_ls(&String::from_utf8_lossy(&ran.stdout)),
        "truncated": ran.truncated,
    })))
}

pub async fn pod_file_read(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<FileQuery>,
) -> R<Value> {
    let (path, _) = q.checked()?;
    let ran = run(&state, &ctx, &q, &["cat", &path], PREVIEW_LIMIT).await?;
    if failed(&ran) {
        return Err(read_failed(&ran.stderr));
    }
    Ok(Json(json!({
        "data": B64.encode(&ran.stdout),
        "truncated": ran.truncated,
        "binary": ran.stdout.iter().take(8192).any(|&byte| byte == 0),
    })))
}

pub async fn pod_file_download(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<FileQuery>,
) -> Result<Response, ApiError> {
    let (path, _) = q.checked()?;
    let (command, file_name) = if q.archive {
        let (parent, base) = split_parent(&path);
        let base = if base.is_empty() { "." } else { base };
        let name = if base == "." { "root".to_owned() } else { base.to_owned() };
        (["tar", "cf", "-", "-C", parent, base].map(String::from).to_vec(), format!("{name}.tar"))
    } else {
        (vec!["cat".to_owned(), path.clone()], base_name(&path).to_owned())
    };
    let mut attached = start(&state, &ctx, &q, &command).await?;
    let mut stdout = attached.stdout().expect("stdout was asked for");
    let errors = tokio::spawn(drain(attached.stderr().expect("stderr was asked for"), STDERR_KEPT));
    let status = attached.take_status();
    let mut first = vec![0u8; 64 * 1024];
    let read = tokio::time::timeout(STEP_TIMEOUT, stdout.read(&mut first)).await;
    let Ok(read) = read else { return Err(timed_out()) };
    let count = read.map_err(|error| ApiError::internal(error.to_string()))?;
    if count == 0 && failed_code(finish(status).await) {
        drop(attached);
        return Err(read_failed(&errors.await.unwrap_or_default()));
    }
    let head = Bytes::copy_from_slice(&first[..count]);
    let stream = StoppedWithCommand {
        _process: attached,
        body: Pin::from(Box::new(futures::stream::once(async move { Ok::<_, std::io::Error>(head) }).chain(chunks(stdout)))),
    };
    let safe: String = file_name
        .chars()
        .map(|character| if character.is_ascii_alphanumeric() || "._- ".contains(character) { character } else { '_' })
        .collect();
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CONTENT_DISPOSITION, format!("attachment; filename=\"{safe}\""))
        .header(header::CACHE_CONTROL, "no-store")
        .header("x-content-type-options", "nosniff")
        .body(Body::from_stream(stream))
        .map_err(|error| ApiError::internal(error.to_string()))
}

struct Ran {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    truncated: bool,
    code: Option<i32>,
}

fn failed(ran: &Ran) -> bool {
    failed_code(ran.code)
}

fn failed_code(code: Option<i32>) -> bool {
    matches!(code, Some(code) if code != 0)
}

async fn run(state: &SharedState, ctx: &str, q: &FileQuery, command: &[&str], limit: usize) -> Result<Ran, ApiError> {
    let command: Vec<String> = command.iter().map(|part| (*part).to_owned()).collect();
    let mut attached = start(state, ctx, q, &command).await?;
    let mut stdout = attached.stdout().expect("stdout was asked for");
    let errors = tokio::spawn(drain(attached.stderr().expect("stderr was asked for"), STDERR_KEPT));
    let status = attached.take_status();
    let read = tokio::time::timeout(STEP_TIMEOUT, read_up_to(&mut stdout, limit)).await;
    let complete = matches!(&read, Ok(Ok((_, false))));
    let code = if complete { finish(status).await } else { None };
    drop(attached);
    let stderr = errors.await.unwrap_or_default();
    let read = read.map_err(|_| timed_out())?.map_err(|error| ApiError::internal(error.to_string()))?;
    Ok(Ran { stdout: read.0, stderr, truncated: read.1, code })
}

async fn start(state: &SharedState, ctx: &str, q: &FileQuery, command: &[String]) -> Result<AttachedProcess, ApiError> {
    let (client, generation) = state.client_with_gen(ctx).await?;
    let api: Api<Pod> = Api::namespaced(client, &q.ns);
    let params = AttachParams::default().container(q.container.as_str()).stdout(true).stderr(true);
    match api.exec(&q.pod, command.iter().cloned(), &params).await {
        Ok(attached) => Ok(attached),
        Err(error) => {
            let message = error.to_string();
            super::super::streams::evict_if_stale(state, ctx, generation, "exec", &message).await;
            Err(not_started(error, &message))
        }
    }
}

async fn finish(status: Option<impl Future<Output = Option<Status>>>) -> Option<i32> {
    let status = status?;
    exit_code(tokio::time::timeout(STATUS_TIMEOUT, status).await.ok().flatten())
}

const NO_PROGRAM: &str = "В образе container нет программ для просмотра файлов (ls, cat, tar). Образы без coreutils — например distroless — не поддерживаются.";

fn not_started(error: kube::Error, message: &str) -> ApiError {
    if message.contains("executable file not found") || message.contains("not found in $PATH") {
        return ApiError::bad(NO_PROGRAM);
    }
    error.into()
}

fn read_failed(stderr: &[u8]) -> ApiError {
    let stderr = String::from_utf8_lossy(stderr).trim().to_owned();
    let status = if stderr.contains("No such file or directory") {
        StatusCode::NOT_FOUND
    } else if stderr.contains("Permission denied") {
        StatusCode::FORBIDDEN
    } else {
        StatusCode::BAD_REQUEST
    };
    ApiError::new(status, stderr)
}

fn unsupported_option(stderr: &[u8]) -> bool {
    let stderr = String::from_utf8_lossy(stderr).to_ascii_lowercase();
    ["unrecognized option", "unknown option", "invalid option", "illegal option"]
        .iter()
        .any(|known| stderr.contains(known))
}

fn timed_out() -> ApiError {
    ApiError::new(StatusCode::GATEWAY_TIMEOUT, "Container не ответил за 20 секунд. Возможно, файл ждёт данные — устройство или FIFO.")
}

fn exit_code(status: Option<Status>) -> Option<i32> {
    let status = status?;
    if status.status.as_deref() == Some("Success") {
        return Some(0);
    }
    status
        .details
        .and_then(|details| details.causes)
        .and_then(|causes| causes.into_iter().find(|cause| cause.reason.as_deref() == Some("ExitCode")))
        .and_then(|cause| cause.message)
        .and_then(|message| message.parse().ok())
        .or(Some(1))
}

async fn read_up_to(reader: &mut (impl AsyncRead + Unpin), limit: usize) -> std::io::Result<(Vec<u8>, bool)> {
    let mut out = Vec::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = reader.read(&mut buffer).await?;
        if read == 0 {
            return Ok((out, false));
        }
        let room = limit.saturating_sub(out.len());
        out.extend_from_slice(&buffer[..read.min(room)]);
        if out.len() >= limit {
            return Ok((out, true));
        }
    }
}

async fn drain(mut reader: impl AsyncRead + Unpin, keep: usize) -> Vec<u8> {
    let (mut kept, mut more) = read_up_to(&mut reader, keep).await.unwrap_or_default();
    let mut buffer = vec![0u8; 16 * 1024];
    while more {
        match reader.read(&mut buffer).await {
            Ok(0) | Err(_) => more = false,
            Ok(_) => {}
        }
    }
    kept.truncate(keep);
    kept
}

fn chunks(reader: impl AsyncRead + Unpin) -> impl Stream<Item = Result<Bytes, std::io::Error>> {
    futures::stream::unfold(reader, |mut reader| async move {
        let mut buffer = vec![0u8; 64 * 1024];
        match reader.read(&mut buffer).await {
            Ok(0) | Err(_) => None,
            Ok(count) => {
                buffer.truncate(count);
                Some((Ok(Bytes::from(buffer)), reader))
            }
        }
    })
}

struct StoppedWithCommand<S> {
    _process: AttachedProcess,
    body: S,
}

impl<S: Stream + Unpin> Stream for StoppedWithCommand<S> {
    type Item = S::Item;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<S::Item>> {
        Pin::new(&mut self.body).poll_next(cx)
    }
}

pub(crate) fn normalize(path: &str) -> Option<String> {
    if path.len() > MAX_PATH || path.contains('\0') || !path.starts_with('/') {
        return None;
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            _ => parts.push(part),
        }
    }
    Some(format!("/{}", parts.join("/")))
}

pub(crate) fn within(root: &str, path: &str) -> bool {
    root == "/" || path == root || path.starts_with(&format!("{root}/"))
}

fn split_parent(path: &str) -> (&str, &str) {
    match path.rfind('/') {
        Some(0) => ("/", &path[1..]),
        Some(at) => (&path[..at], &path[at + 1..]),
        None => ("/", path),
    }
}

fn base_name(path: &str) -> &str {
    let (_, base) = split_parent(path);
    base
}

pub(crate) fn parse_ls(output: &str) -> Vec<PodFile> {
    let mut files = Vec::new();
    for line in output.lines() {
        let mut words = line.split_whitespace();
        let mode = match words.next() {
            Some(mode) if mode.starts_with(['-', 'd', 'l', 'b', 'c', 'p', 's']) => mode,
            _ => continue,
        };
        let fields: Vec<&str> = words.take(7).collect();
        if fields.len() < 7 {
            continue;
        }
        let offset = |field: &str| field.as_ptr() as usize - line.as_ptr() as usize;
        let name = line[offset(fields[6]) + fields[6].len()..].strip_prefix(' ').unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let (name, link) = match mode.starts_with('l') {
            true => name.split_once(" -> ").map_or((name, None), |(name, target)| (name, Some(target.to_owned()))),
            false => (name, None),
        };
        files.push(PodFile {
            name: name.to_owned(),
            is_dir: mode.starts_with('d'),
            size: fields[3].to_owned(),
            mode: mode.to_owned(),
            owner: format!("{}:{}", fields[1], fields[2]),
            modified: line[offset(fields[4])..offset(fields[6]) + fields[6].len()].trim().to_owned(),
            link,
        });
    }
    files.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    files
}

#[cfg(test)]
mod tests {
    use super::*;
    use k8s_openapi::apimachinery::pkg::apis::meta::v1::{StatusCause, StatusDetails};

    fn entry(name: &str, is_dir: bool, size: &str, mode: &str, owner: &str, modified: &str) -> PodFile {
        PodFile { name: name.into(), is_dir, size: size.into(), mode: mode.into(), owner: owner.into(), modified: modified.into(), link: None }
    }

    #[test]
    fn a_listing_from_gnu_ls_is_read_with_folders_first_and_names_ignoring_case() {
        let listing = "total 20\n\
            -rw-r--r-- 1 root root 2203 2026-11-24 10:11:39.123456789 +0000 app.conf\n\
            drwxr-xr-x 2 root root 4096 2026-11-24 10:11:39.123456789 +0000 data\n\
            -rw-r--r-- 1 app app 2203 2026-11-24 10:11:39.123456789 +0000 Zulip-log\n\
            drwxr-xr-x 2 root root 4096 2026-11-24 10:11:39.123456789 +0000 empty dir\n\
            lrwxrwxrwx 1 root root 11 2026-11-24 10:11:39.123456789 +0000 latest -> data\n";
        let time = "2026-11-24 10:11:39.123456789 +0000";
        assert_eq!(
            parse_ls(listing),
            vec![
                entry("data", true, "4096", "drwxr-xr-x", "root:root", time),
                entry("empty dir", true, "4096", "drwxr-xr-x", "root:root", time),
                entry("app.conf", false, "2203", "-rw-r--r--", "root:root", time),
                PodFile { link: Some("data".into()), ..entry("latest", false, "11", "lrwxrwxrwx", "root:root", time) },
                entry("Zulip-log", false, "2203", "-rw-r--r--", "app:app", time),
            ]
        );
    }

    #[test]
    fn busybox_columns_and_a_short_date_read_the_same_way() {
        let listing = "drwxr-xr-x    2 root     root      4.0K 2026-11-24 10:11:39.000000000 +0000 data\n\
            -rw-r--r--    1 1000     1000     2.2M Nov 24  2025 old.conf\n";
        assert_eq!(
            parse_ls(listing),
            vec![
                entry("data", true, "4.0K", "drwxr-xr-x", "root:root", "2026-11-24 10:11:39.000000000 +0000"),
                entry("old.conf", false, "2.2M", "-rw-r--r--", "1000:1000", "Nov 24  2025"),
            ]
        );
    }

    #[test]
    fn lines_that_are_not_entries_are_ignored() {
        assert!(parse_ls("total 12\n\nls: cannot open '/x': Permission denied\n-rw-r--r-- 1 root\n").is_empty());
    }

    #[test]
    fn a_path_is_normalized() {
        assert_eq!(normalize("/a/./b/../c/").as_deref(), Some("/a/c"));
        assert_eq!(normalize("/../../etc").as_deref(), Some("/etc"));
        assert_eq!(normalize("/").as_deref(), Some("/"));
        assert_eq!(normalize("a/b"), None, "a relative path is not a place in the container");
        assert_eq!(normalize("/a\0b"), None);
        assert_eq!(normalize(&format!("/{}", "a".repeat(MAX_PATH))), None);
    }

    #[test]
    fn a_volume_is_read_only_under_its_mount() {
        assert!(within("/mnt/data", "/mnt/data"));
        assert!(within("/mnt/data", "/mnt/data/logs/x.log"));
        assert!(!within("/mnt/data", "/mnt/database"));
        assert!(!within("/mnt/data", "/etc"));
        assert!(within("/", "/etc"));

        let query = |path: &str, root: Option<&str>| FileQuery {
            ns: "prod".into(),
            pod: "web".into(),
            container: "app".into(),
            path: path.into(),
            root: root.map(str::to_owned),
            archive: false,
        };
        let (path, root) = query("/mnt/data/./x/../y.log", Some("/mnt/data")).checked().unwrap();
        assert_eq!((path.as_str(), root.as_deref()), ("/mnt/data/y.log", Some("/mnt/data")));
        assert!(query("/etc/passwd", Some("/mnt/data")).checked().is_err());
        assert!(query("etc/passwd", None).checked().is_err());
        assert_eq!(query("/etc/passwd", None).checked().unwrap(), ("/etc/passwd".to_owned(), None));
    }

    #[test]
    fn an_archive_is_made_relative_to_its_folder() {
        assert_eq!(split_parent("/var/log/app"), ("/var/log", "app"));
        assert_eq!(split_parent("/a"), ("/", "a"));
        assert_eq!(split_parent("/"), ("/", ""));
    }

    #[test]
    fn the_exit_code_is_read_from_the_status() {
        assert_eq!(exit_code(None), None, "no status at all is a command that ended well");
        assert_eq!(exit_code(Some(Status { status: Some("Success".into()), ..Default::default() })), Some(0));

        let refused = Status {
            status: Some("Failure".into()),
            reason: Some("NonZeroExitCode".into()),
            details: Some(StatusDetails {
                causes: Some(vec![StatusCause { reason: Some("ExitCode".into()), message: Some("3".into()), ..Default::default() }]),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert_eq!(exit_code(Some(refused)), Some(3));

        assert_eq!(exit_code(Some(Status { status: Some("Failure".into()), ..Default::default() })), Some(1));
    }

    #[test]
    fn a_refused_read_is_named_by_what_the_container_said() {
        assert_eq!(read_failed(b"cat: /x: No such file or directory\n").status, StatusCode::NOT_FOUND);
        assert_eq!(read_failed(b"ls: /x: Permission denied\n").status, StatusCode::FORBIDDEN);
        assert_eq!(read_failed(b"tar: weird\n").status, StatusCode::BAD_REQUEST);
        assert!(unsupported_option(b"ls: unrecognized option: full-time\n"));
        assert!(!unsupported_option(b"ls: /x: Permission denied\n"));
    }
}
