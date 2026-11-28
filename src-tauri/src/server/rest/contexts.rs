use axum::extract::{Path, Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use super::R;
use crate::error::ApiError;
use crate::state::SharedState;

pub async fn contexts() -> R<Value> {
    let kc = crate::kubecfg::load_kubeconfig()?;
    let app_contexts = crate::kubecfg::app_context_names()?;
    let current = kc.current_context.clone().unwrap_or_default();
    let clusters: std::collections::HashMap<String, String> = kc
        .clusters
        .iter()
        .map(|c| {
            let server = c
                .cluster
                .as_ref()
                .and_then(|cl| cl.server.clone())
                .unwrap_or_default();
            (c.name.clone(), server)
        })
        .collect();
    let list: Vec<Value> = kc
        .contexts
        .iter()
        .map(|c| {
            let (cluster, user, ns) = c
                .context
                .as_ref()
                .map(|cx| (cx.cluster.clone(), cx.user.clone().unwrap_or_default(), cx.namespace.clone()))
                .unwrap_or_default();
            json!({
                "name": c.name,
                "cluster": cluster,
                "server": clusters.get(&cluster).cloned().unwrap_or_default(),
                "user": user,
                "namespace": ns,
                "current": c.name == current,
                "source": if app_contexts.contains(&c.name) { "app" } else { "system" },
                "removable": app_contexts.contains(&c.name),
            })
        })
        .collect();
    Ok(Json(json!({ "contexts": list })))
}

#[derive(Deserialize)]
pub struct ImportKubeconfigBody {
    content: String,
}

pub async fn import_kubeconfig(Json(body): Json<ImportKubeconfigBody>) -> R<Value> {
    let contexts = crate::kubecfg::import_kubeconfig(&body.content)?;
    Ok(Json(json!({ "ok": true, "contexts": contexts })))
}

#[derive(Deserialize)]
pub struct AppContextQuery {
    context: String,
}

pub async fn delete_app_context(
    State(state): State<SharedState>,
    Query(q): Query<AppContextQuery>,
) -> R<Value> {
    if !crate::kubecfg::remove_app_context(&q.context)? {
        return Err(ApiError::not_found(format!("Context '{}', добавленный в Kaptan, не найден", q.context)));
    }
    state.forget_context(&q.context).await;
    Ok(Json(json!({ "ok": true })))
}

const PING_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

pub async fn ping(State(state): State<SharedState>, Path(ctx): Path<String>) -> R<Value> {
    let (client, generation) = state.client_with_gen(&ctx).await?;
    let version = match tokio::time::timeout(PING_TIMEOUT, client.apiserver_version()).await {
        Ok(result) => result,
        Err(_) => {
            tracing::warn!("ping '{}': no answer within {}s", ctx, PING_TIMEOUT.as_secs());
            return Err(ApiError::new(axum::http::StatusCode::GATEWAY_TIMEOUT, format!("Кластер недоступен: нет ответа за {} с", PING_TIMEOUT.as_secs())));
        }
    };
    match version {
        Ok(info) => Ok(Json(json!({
            "ok": true,
            "version": info.git_version,
            "platform": info.platform,
            "credentialWarning": crate::oidc::has_unpersisted_rotation(),
        }))),
        Err(e) => {
            let message = e.to_string();
            tracing::warn!("ping '{}' failed: {}", ctx, message);
            if crate::state::is_auth_error(&message) {
                state.drop_client(&ctx, generation).await;
                return Err(ApiError::new(axum::http::StatusCode::BAD_GATEWAY, format!("Кластер отклонил учётные данные: {}", message)));
            }
            Err(ApiError::new(axum::http::StatusCode::BAD_GATEWAY, format!("Кластер недоступен: {}", message)))
        }
    }
}

#[derive(Deserialize)]
pub struct DiscoveryQuery {
    #[serde(default)]
    refresh: bool,
}

pub async fn discovery(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(q): Query<DiscoveryQuery>,
) -> R<Value> {
    let resources = state.discovery(&ctx, q.refresh).await?;
    Ok(Json(json!({ "resources": &*resources })))
}
