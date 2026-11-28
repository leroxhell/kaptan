mod drain_preview;
pub(crate) mod helm_upgrade;
pub(crate) mod drain;
mod ai;
mod ai_context;
mod ai_stream;
pub(crate) mod ai_resume;
mod ai_tools;
mod pf;
mod rest;
mod streams;
pub mod terminal;
pub(crate) mod shell_integration;

use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{delete, get, post};
use axum::Router;
use tower_http::cors::{Any, CorsLayer};

use crate::state::SharedState;

#[cfg(not(debug_assertions))]
const ALLOWED_ORIGINS: &[&str] = &["tauri://localhost", "http://tauri.localhost"];
#[cfg(debug_assertions)]
const ALLOWED_ORIGINS: &[&str] = &[
    "tauri://localhost",
    "http://tauri.localhost",
    "http://localhost:1420",
    "http://127.0.0.1:1420",
];

fn host_ok(req: &Request) -> bool {
    let Some(host) = req.headers().get("host").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let name = if host.starts_with('[') {
        host.split_once(']').map(|(h, _)| &h[1..]).unwrap_or(host)
    } else {
        host.rsplit_once(':').map(|(h, _)| h).unwrap_or(host)
    };
    let ok = matches!(name.to_ascii_lowercase().as_str(), "127.0.0.1" | "localhost" | "::1");
    if !ok {
        tracing::warn!("rejected request for host {:?} to {}", host, req.uri().path());
    }
    ok
}

fn token_eq(given: &[u8], expected: &[u8]) -> bool {
    given.len() == expected.len()
        && given.iter().zip(expected).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

fn origin_ok(req: &Request) -> bool {
    match req.headers().get("origin").and_then(|v| v.to_str().ok()) {
        None => true,
        Some(o) if ALLOWED_ORIGINS.contains(&o) => true,
        Some(o) => {
            tracing::warn!("rejected request from origin {:?} to {}", o, req.uri().path());
            false
        }
    }
}

async fn auth(State(state): State<SharedState>, req: Request, next: Next) -> Result<Response, StatusCode> {
    if !host_ok(&req) || !origin_ok(&req) {
        return Err(StatusCode::FORBIDDEN);
    }
    let expected = state.token.as_bytes();
    let header_ok = req
        .headers()
        .get("x-kaptan-token")
        .map(|v| token_eq(v.as_bytes(), expected))
        .unwrap_or(false);
    let query_ok = req
        .uri()
        .query()
        .map(|q| {
            form_urlencoded::parse(q.as_bytes())
                .any(|(k, v)| k == "token" && token_eq(v.as_bytes(), expected))
        })
        .unwrap_or(false);
    if header_ok || query_ok {
        Ok(next.run(req).await)
    } else {
        Err(StatusCode::UNAUTHORIZED)
    }
}

pub fn router(state: SharedState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(
            ALLOWED_ORIGINS
                .iter()
                .map(|o| HeaderValue::from_static(o))
                .collect::<Vec<_>>(),
        )
        .allow_methods(Any)
        .allow_headers(Any);

    let api = Router::new()
        .route("/api/ai/chat", get(ai::chat_ws))
        .route("/api/ai/forget", post(ai::forget))
        .route("/api/contexts", get(rest::contexts))
        .route(
            "/api/app-kubeconfigs",
            post(rest::import_kubeconfig)
                .delete(rest::delete_app_context)
                .layer(DefaultBodyLimit::max(10 * 1024 * 1024)),
        )
        .route("/api/ctx/{ctx}/ping", get(rest::ping))
        .route("/api/ctx/{ctx}/discovery", get(rest::discovery))
        .route("/api/ctx/{ctx}/search-index", get(rest::search_index))
        .route("/api/ctx/{ctx}/list", get(rest::list))
        .route("/api/ctx/{ctx}/obj", get(rest::get_obj).delete(rest::delete_obj))
        .route("/api/ctx/{ctx}/apply", post(rest::apply))
        .route("/api/ctx/{ctx}/edit", post(rest::edit))
        .route("/api/ctx/{ctx}/scale", post(rest::scale))
        .route("/api/ctx/{ctx}/restart", post(rest::restart))
        .route("/api/ctx/{ctx}/pod/evict", post(rest::evict_pod))
        .route("/api/ctx/{ctx}/cronjob/{action}", post(rest::cronjob_action))
        .route("/api/ctx/{ctx}/job/{action}", post(rest::job_action))
        .route("/api/ctx/{ctx}/node/{action}", post(rest::node_action))
        .route("/api/ctx/{ctx}/events", get(rest::events_for))
        .route("/api/ctx/{ctx}/metrics/{which}", get(rest::metrics))
        .route("/api/ctx/{ctx}/helm/releases", get(rest::helm_releases))
        .route("/api/ctx/{ctx}/helm/release", get(rest::helm_release_detail))
        .route("/api/ctx/{ctx}/helm/release/history", get(rest::helm_release_history))
        .route("/api/ctx/{ctx}/helm/uninstall", post(rest::helm_uninstall))
        .route("/api/ctx/{ctx}/helm/rollback", post(rest::helm_rollback))
        .route("/api/helm/cli", get(rest::helm_cli))
        .route("/api/ctx/{ctx}/helm/values", get(helm_upgrade::values::get))
        .route("/api/ctx/{ctx}/helm/upgrade/preview", post(helm_upgrade::preview))
        .route("/api/ctx/{ctx}/helm/upgrade", post(helm_upgrade::start))
        .route("/api/helm/upgrades", get(helm_upgrade::list))
        .route("/api/helm/upgrades/{id}", get(helm_upgrade::status))
        .route("/api/ctx/{ctx}/portforward", post(pf::start_pf))
        .route("/api/drains/{id}", get(drain::status).delete(drain::cancel))
        .route("/api/portforwards", get(pf::list_pf))
        .route("/api/portforward/{id}", delete(pf::stop_pf))
        .route("/api/ctx/{ctx}/watch", get(streams::watch_ws))
        .route("/api/ctx/{ctx}/logs", get(streams::logs_ws))
        .route("/api/ctx/{ctx}/exec", get(streams::exec_ws))
        .route("/api/ctx/{ctx}/pod/files", get(rest::pod_files))
        .route("/api/ctx/{ctx}/pod/file", get(rest::pod_file_read))
        .route("/api/ctx/{ctx}/pod/file/download", get(rest::pod_file_download))
        .route("/api/ctx/{ctx}/terminal", get(terminal::terminal_ws))
        .layer(middleware::from_fn_with_state(state.clone(), auth));

    Router::new()
        .merge(api)
        .layer(cors)
        .with_state(state)
}

pub async fn bind(port: u16) -> anyhow::Result<(tokio::net::TcpListener, u16)> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let actual = listener.local_addr()?.port();
    Ok((listener, actual))
}

pub async fn serve(listener: tokio::net::TcpListener, state: SharedState) -> anyhow::Result<()> {
    let app = router(state);
    axum::serve(listener, app).await?;
    Ok(())
}

#[cfg(test)]
mod reliability_tests;
