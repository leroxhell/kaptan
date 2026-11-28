use std::collections::HashMap;
use std::time::Duration;

use base64::Engine;
use serde::Deserialize;

use crate::error::ApiError;

const HTTP_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Deserialize)]
struct DiscoveryDoc {
    token_endpoint: String,
}

#[derive(Deserialize)]
pub(super) struct TokenResponse {
    pub(super) id_token: Option<String>,
    pub(super) refresh_token: Option<String>,
}

#[derive(Deserialize)]
struct OAuthError {
    error: Option<String>,
    error_description: Option<String>,
}

pub(super) async fn run_refresh(ctx: &str, cfg: &HashMap<String, String>) -> Result<TokenResponse, ApiError> {
    let issuer = cfg
        .get("idp-issuer-url")
        .map(|s| s.trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::internal(format!("OIDC ({}): не указан idp-issuer-url", ctx)))?;
    let refresh_token = cfg
        .get("refresh-token")
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ApiError::internal(format!(
                "OIDC ({}): срок id-token истёк, а refresh-token в kubeconfig нет — войдите заново",
                ctx
            ))
        })?;
    let client_id = cfg.get("client-id").cloned().unwrap_or_default();
    let client_secret = cfg.get("client-secret").cloned();

    let http = build_http(cfg)?;

    let discovery_url = format!("{}/.well-known/openid-configuration", issuer);
    let doc: DiscoveryDoc = http
        .get(&discovery_url)
        .send()
        .await
        .map_err(|e| ApiError::internal(format!("OIDC ({}): запрос discovery не выполнен: {}", ctx, e)))?
        .error_for_status()
        .map_err(|e| ApiError::internal(format!("OIDC ({}): discovery {} не выполнен: {}", ctx, discovery_url, e)))?
        .json()
        .await
        .map_err(|e| ApiError::internal(format!("OIDC ({}): некорректный discovery-документ: {}", ctx, e)))?;

    let mut form: Vec<(&str, &str)> = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token.as_str()),
        ("client_id", client_id.as_str()),
    ];
    if let Some(secret) = client_secret.as_deref() {
        form.push(("client_secret", secret));
    }

    let body = serde_urlencoded::to_string(&form)
        .map_err(|e| ApiError::internal(format!("OIDC ({}): не удалось сформировать запрос token: {}", ctx, e)))?;
    let resp = http
        .post(&doc.token_endpoint)
        .header("content-type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|e| ApiError::internal(format!("OIDC ({}): запрос token не выполнен: {}", ctx, e)))?;

    let status = resp.status();
    let body = resp.bytes().await.unwrap_or_default();
    if !status.is_success() {
        let oe: OAuthError = serde_json::from_slice(&body).unwrap_or(OAuthError {
            error: None,
            error_description: None,
        });
        let code = oe.error.unwrap_or_else(|| status.to_string());
        let detail = oe.error_description.unwrap_or_default();
        let hint = if code == "invalid_grant" || code == "invalid_request" {
            " — refresh token, вероятно, уже использован другим инструментом или отозван; войдите в кластер заново \
             (например, через `kubectl oidc-login` или ваш SSO), чтобы записать в kubeconfig новый token"
        } else {
            ""
        };
        return Err(ApiError::internal(format!(
            "OIDC ({}): обновление token отклонено: {} {}{}",
            ctx, code, detail, hint
        )));
    }

    let tr: TokenResponse = serde_json::from_slice(&body)
        .map_err(|e| ApiError::internal(format!("OIDC ({}): некорректный ответ на запрос token: {}", ctx, e)))?;
    tracing::info!(
        "OIDC ({}): refreshed id-token{}",
        ctx,
        if tr.refresh_token.is_some() { " (refresh token rotated)" } else { "" }
    );
    Ok(tr)
}

fn build_http(cfg: &HashMap<String, String>) -> Result<reqwest::Client, ApiError> {
    let mut b = reqwest::Client::builder().timeout(HTTP_TIMEOUT);
    let ca_pem: Option<Vec<u8>> = if let Some(data) = cfg.get("idp-certificate-authority-data") {
        Some(
            base64::engine::general_purpose::STANDARD
                .decode(data.trim())
                .map_err(|e| ApiError::internal(format!("OIDC: некорректный idp-certificate-authority-data: {}", e)))?,
        )
    } else if let Some(path) = cfg.get("idp-certificate-authority") {
        Some(std::fs::read(path).map_err(|e| ApiError::internal(format!("OIDC: не удалось прочитать CA провайдера: {}", e)))?)
    } else {
        None
    };
    if let Some(pem) = ca_pem {
        let cert = reqwest::Certificate::from_pem(&pem)
            .map_err(|e| ApiError::internal(format!("OIDC: некорректный сертификат CA провайдера: {}", e)))?;
        b = b.add_root_certificate(cert);
    }
    b.build()
        .map_err(|e| ApiError::internal(format!("OIDC: не удалось создать HTTP-клиент: {}", e)))
}
