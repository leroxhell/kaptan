use crate::{error::ApiError, state::ResourceInfo};
use base64::Engine;
use kube::{
    config::{KubeConfigOptions, Kubeconfig},
    Client, Config,
};
use secrecy::SecretString;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use std::{io::Read, path::Path};

pub struct Scope {
    pub config: crate::kubecfg::ScopedConfig,
    pub binding: [u8; 32],
    oidc_identity: Option<Value>,
    exec_expires_at: Option<Instant>,
}

fn materialize(
    mut kc: Kubeconfig,
    ctx: &str,
    sidecar: Option<&Path>,
) -> Result<Kubeconfig, ApiError> {
    if !kc.contexts.iter().any(|c| c.name == ctx) {
        return Err(ApiError::not_found("Context для Helm не найден"));
    }
    crate::kubecfg::minify(&mut kc, ctx)?;
    fn file(path: &str) -> Result<Vec<u8>, ApiError> {
        let mut bytes = Vec::new();
        std::fs::File::open(path)?
            .take(4 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() > 4 * 1024 * 1024 {
            return Err(ApiError::bad("Файл учётных данных для Helm превышает 4 MiB"));
        }
        Ok(bytes)
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    for named in &mut kc.clusters {
        if let Some(c) = named.cluster.as_mut() {
            if let Some(path) = c.certificate_authority.take() {
                if c.certificate_authority_data.is_none() {
                    c.certificate_authority_data = Some(b64.encode(file(&path)?));
                }
            }
        }
    }
    for named in &mut kc.auth_infos {
        let Some(a) = named.auth_info.as_mut() else {
            continue;
        };
        if let Some(path) = a.client_certificate.take() {
            if a.client_certificate_data.is_none() {
                a.client_certificate_data = Some(b64.encode(file(&path)?));
            }
        }
        if let Some(path) = a.client_key.take() {
            if a.client_key_data.is_none() {
                a.client_key_data = Some(SecretString::from(b64.encode(file(&path)?)));
            }
        }
        if let Some(path) = a
            .token_file
            .as_ref()
            .filter(|p| Some(Path::new(p)) != sidecar)
        {
            let token = String::from_utf8(file(path)?)
                .map_err(|_| ApiError::bad("Некорректная кодировка файла token"))?;
            a.token = Some(SecretString::from(token.trim().to_owned()));
            a.token_file = None;
        }
        if let Some(provider) = a.auth_provider.as_mut() {
            if let Some(path) = provider.config.remove("idp-certificate-authority") {
                if !provider
                    .config
                    .contains_key("idp-certificate-authority-data")
                {
                    provider.config.insert(
                        "idp-certificate-authority-data".into(),
                        b64.encode(file(&path)?),
                    );
                }
            }
        }
    }
    Ok(kc)
}

fn oidc_identity(token: &str) -> Option<Value> {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(token.split('.').nth(1)?)
        .ok()?;
    let claims: Value = serde_json::from_slice(&bytes).ok()?;
    Some(
        json!({"iss": claims.get("iss")?.as_str()?, "sub": claims.get("sub")?.as_str()?, "aud": claims.get("aud")}),
    )
}

pub fn cluster_key(kc: &Kubeconfig, ctx: &str) -> Result<String, ApiError> {
    let target = target(kc, ctx)?;
    let server = target["cluster"]["server"]
        .as_str()
        .ok_or_else(|| ApiError::bad("Для кластера Helm не указан server"))?;
    let mut url =
        reqwest::Url::parse(server).map_err(|_| ApiError::bad("Некорректный адрес server кластера для Helm"))?;
    url.set_fragment(None);
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

fn target(kc: &Kubeconfig, ctx: &str) -> Result<Value, ApiError> {
    let context = kc
        .contexts
        .iter()
        .find(|c| c.name == ctx)
        .and_then(|c| c.context.as_ref())
        .ok_or_else(|| ApiError::not_found("Context для Helm не найден"))?;
    let cluster = kc
        .clusters
        .iter()
        .find(|c| c.name == context.cluster)
        .and_then(|c| c.cluster.as_ref())
        .ok_or_else(|| ApiError::not_found("Кластер для Helm не найден"))?;
    Ok(json!({"context":context,"cluster":cluster}))
}

pub(crate) fn binding_of(kc: &Kubeconfig, ctx: &str) -> Result<[u8; 32], ApiError> {
    let kc = materialize(kc.clone(), ctx, None)?;
    let mut binding = target(&kc, ctx)?;
    let context = kc
        .contexts
        .iter()
        .find(|c| c.name == ctx)
        .and_then(|c| c.context.as_ref())
        .unwrap();
    let mut auth = kc
        .auth_infos
        .iter()
        .find(|a| Some(&a.name) == context.user.as_ref())
        .and_then(|a| a.auth_info.clone());
    if let Some(provider) = auth.as_mut().and_then(|a| a.auth_provider.as_mut()) {
        binding["oidc_identity"] = provider
            .config
            .get("id-token")
            .and_then(|t| oidc_identity(t))
            .unwrap_or(Value::Null);
        for key in ["id-token", "refresh-token", "access-token", "expiry"] {
            provider.config.remove(key);
        }
    }
    binding["auth"] = serde_json::to_value(auth)?;
    Ok(Sha256::digest(serde_json::to_vec(&binding)?).into())
}

pub fn current_binding(ctx: &str) -> Result<[u8; 32], ApiError> {
    binding_of(&crate::kubecfg::load_kubeconfig()?, ctx)
}

impl Scope {
    pub async fn new(ctx: &str, expected: Option<&[u8; 32]>) -> Result<Self, ApiError> {
        let original = materialize(crate::kubecfg::load_kubeconfig()?, ctx, None)?;
        let binding = binding_of(&original, ctx)?;
        if expected.is_some_and(|e| *e != binding) {
            return Err(ApiError::conflict(
                "Context, кластер или пользователь изменились. Повторите проверку Helm",
            ));
        }
        let config = crate::kubecfg::write_scoped_kubeconfig(ctx).await?;
        let mut scoped = materialize(
            serde_json::from_slice(&std::fs::read(&config.kubeconfig)?)?,
            ctx,
            config.token_file.as_deref(),
        )?;
        if binding != current_binding(ctx)? || target(&scoped, ctx)? != target(&original, ctx)? {
            return Err(ApiError::conflict(
                "Kubeconfig изменился при подготовке Helm; повторите проверку",
            ));
        }
        let oidc_identity = config
            .token_file
            .as_ref()
            .map(std::fs::read_to_string)
            .transpose()?
            .and_then(|t| oidc_identity(t.trim()));
        let exec_expires_at = crate::exec_auth::prepare(&mut scoped, ctx).await?;
        if binding != current_binding(ctx)? {
            return Err(ApiError::conflict(
                "Kubeconfig изменился при подготовке Helm",
            ));
        }
        crate::kubecfg::replace_private(&config.kubeconfig, &serde_json::to_vec(&scoped)?)?;
        Ok(Self {
            config,
            binding,
            oidc_identity,
            exec_expires_at,
        })
    }
    pub fn ensure_execution_window(&self, duration: Duration) -> Result<(), ApiError> {
        check_execution_window(self.exec_expires_at, duration)
    }
    pub fn verify(&self, ctx: &str) -> Result<(), ApiError> {
        if self.binding != current_binding(ctx)? {
            return Err(ApiError::conflict(
                "Context изменился после предпросмотра Helm",
            ));
        }
        Ok(())
    }
    pub async fn client(&self, ctx: &str) -> Result<Client, ApiError> {
        let kc: Kubeconfig = serde_json::from_slice(&std::fs::read(&self.config.kubeconfig)?)?;
        let opts = KubeConfigOptions {
            context: Some(ctx.into()),
            ..Default::default()
        };
        let config = tokio::time::timeout(
            Duration::from_secs(15),
            Config::from_custom_kubeconfig(kc, &opts),
        )
        .await
        .map_err(|_| ApiError::bad("Инициализация клиента Helm не дождалась ответа"))?
        .map_err(|e| ApiError::bad(e.to_string()))?;
        Ok(Client::try_from(config)?)
    }
    pub async fn refresh(&self, ctx: &str) -> std::io::Result<()> {
        let (Some(path), Some(mut expiry)) = (&self.config.token_file, self.config.expires_at)
        else {
            return futures::future::pending().await;
        };
        loop {
            let delay = expiry
                .saturating_duration_since(Instant::now())
                .saturating_sub(Duration::from_secs(120))
                .max(Duration::from_secs(5));
            tokio::time::sleep(delay).await;
            self.verify(ctx)
                .map_err(|e| std::io::Error::other(e.message))?;
            match tokio::time::timeout(Duration::from_secs(30), crate::oidc::resolved_token(ctx))
                .await
            {
                Ok(Ok(Some((token, next)))) => {
                    self.verify(ctx)
                        .map_err(|e| std::io::Error::other(e.message))?;
                    if oidc_identity(&token) != self.oidc_identity {
                        return Err(std::io::Error::other(
                            "Учётная запись OIDC изменилась во время операции Helm",
                        ));
                    }
                    crate::kubecfg::replace_private(path, token.as_bytes())?;
                    expiry = next;
                }
                _ if Instant::now() < expiry => {
                    tokio::time::sleep(Duration::from_secs(10)).await;
                }
                _ => {
                    return Err(std::io::Error::other(
                        "Не удалось обновить учётные данные Helm до истечения token",
                    ))
                }
            }
        }
    }
}

fn check_execution_window(expiry: Option<Instant>, duration: Duration) -> Result<(), ApiError> {
    if expiry.is_some_and(|e| {
        e.saturating_duration_since(Instant::now()) <= duration + Duration::from_secs(15)
    }) {
        return Err(ApiError::conflict("Срок авторизации exec plugin короче времени операции Helm. Выполните вход заново или уменьшите timeout и повторите проверку; команда не запускалась"));
    }
    Ok(())
}

pub async fn discovery(client: Client) -> Result<Vec<ResourceInfo>, ApiError> {
    let found = crate::discovery::discover(&client, true).await?;
    let mut resources = Vec::new();
    for (ar, caps) in found.resources {
        if ar.plural.contains('/') {
            continue;
        }
        resources.push(ResourceInfo {
            group: ar.group,
            version: ar.version,
            kind: ar.kind,
            plural: ar.plural,
            namespaced: caps.scope == kube::discovery::Scope::Namespaced,
            verbs: vec![],
        });
    }
    Ok(resources)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn expiring_exec_credentials_cannot_start_a_long_running_command() {
        let expiry = Some(Instant::now() + Duration::from_secs(900));
        assert!(check_execution_window(expiry, Duration::from_secs(960)).is_err());
        assert!(check_execution_window(expiry, Duration::from_secs(780)).is_ok());
        assert!(check_execution_window(Some(Instant::now()), Duration::from_secs(1)).is_err());
        assert!(check_execution_window(None, Duration::from_secs(3600)).is_ok());
    }
    fn token(subject: &str, expiry: i64) -> String {
        format!(
            "header.{}.signature",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
                serde_json::to_vec(
                    &json!({"iss":"https://issuer.invalid","sub":subject,"aud":"k8s","exp":expiry})
                )
                .unwrap()
            )
        )
    }
    #[test]
    fn target_binding_ignores_oidc_rotation_but_detects_remaps() {
        let mut kc:Kubeconfig=serde_json::from_value(json!({"apiVersion":"v1","kind":"Config","contexts":[{"name":"prod","context":{"cluster":"a","user":"u"}}],"clusters":[{"name":"a","cluster":{"server":"https://example.invalid"}}],"users":[{"name":"u","user":{"auth-provider":{"name":"oidc","config":{"idp-issuer-url":"https://issuer.invalid","client-id":"k8s","id-token":"old","refresh-token":"old-refresh"}}}}]})).unwrap();
        kc.auth_infos[0]
            .auth_info
            .as_mut()
            .unwrap()
            .auth_provider
            .as_mut()
            .unwrap()
            .config
            .insert("id-token".into(), token("user-1", 100));
        let original = binding_of(&kc, "prod").unwrap();
        kc.auth_infos[0]
            .auth_info
            .as_mut()
            .unwrap()
            .auth_provider
            .as_mut()
            .unwrap()
            .config
            .insert("id-token".into(), token("user-1", 200));
        assert_eq!(original, binding_of(&kc, "prod").unwrap());
        kc.auth_infos[0]
            .auth_info
            .as_mut()
            .unwrap()
            .auth_provider
            .as_mut()
            .unwrap()
            .config
            .insert("id-token".into(), token("user-2", 200));
        assert_ne!(original, binding_of(&kc, "prod").unwrap());
        kc.auth_infos[0]
            .auth_info
            .as_mut()
            .unwrap()
            .auth_provider
            .as_mut()
            .unwrap()
            .config
            .insert("id-token".into(), token("user-1", 200));
        kc.clusters[0].cluster.as_mut().unwrap().server = Some("https://other.invalid".into());
        assert_ne!(original, binding_of(&kc, "prod").unwrap());
    }
    #[test]
    fn aliases_share_lock_identity_but_file_changes_invalidate_the_preview() {
        let dir = tempfile::tempdir().unwrap();
        let ca = dir.path().join("ca.pem");
        let token = dir.path().join("token");
        std::fs::write(&ca, b"fixture-ca").unwrap();
        std::fs::write(&token, b"fixture-token").unwrap();
        let kc:Kubeconfig=serde_json::from_value(json!({"apiVersion":"v1","kind":"Config","contexts":[{"name":"one","context":{"cluster":"a","user":"u"}},{"name":"two","context":{"cluster":"b","user":"v"}}],"clusters":[{"name":"a","cluster":{"server":"https://example.invalid:443/","certificate-authority":ca}},{"name":"b","cluster":{"server":"https://example.invalid"}}],"users":[{"name":"u","user":{"tokenFile":token,"client-certificate":ca,"client-key":ca}},{"name":"v","user":{"token":"other-user"}}]})).unwrap();
        assert_eq!(
            cluster_key(&kc, "one").unwrap(),
            cluster_key(&kc, "two").unwrap()
        );
        let original = binding_of(&kc, "one").unwrap();
        let frozen = materialize(kc.clone(), "one", None).unwrap();
        assert_eq!(frozen.contexts.len(), 1);
        assert_eq!(frozen.auth_infos.len(), 1);
        assert!(frozen.clusters[0]
            .cluster
            .as_ref()
            .unwrap()
            .certificate_authority
            .is_none());
        assert!(frozen.auth_infos[0]
            .auth_info
            .as_ref()
            .unwrap()
            .token_file
            .is_none());
        std::fs::write(&ca, b"different-ca").unwrap();
        assert_ne!(original, binding_of(&kc, "one").unwrap());
        assert_eq!(original, binding_of(&frozen, "one").unwrap());
        std::fs::write(&ca, b"fixture-ca").unwrap();
        std::fs::write(&token, b"other-user").unwrap();
        assert_ne!(original, binding_of(&kc, "one").unwrap());
    }
}
