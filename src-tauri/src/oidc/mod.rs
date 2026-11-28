mod persist;
mod refresh;

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use kube::config::Kubeconfig;
use secrecy::{ExposeSecret, SecretString};

use crate::error::ApiError;
use crate::kubecfg::context_user;
use persist::persist;
use refresh::run_refresh;

const SKEW_SECS: i64 = 60;

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn jwt_expiry_unix(token: &str) -> Option<i64> {
    let payload = token.split('.').nth(1)?;
    let bytes = URL_SAFE_NO_PAD.decode(payload).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    v.get("exp")?.as_i64()
}

pub async fn prepare(kubeconfig: &mut Kubeconfig, ctx: &str) -> Result<Option<Instant>, ApiError> {
    let Some(user_name) = context_user(kubeconfig, ctx) else {
        return Ok(None);
    };
    let Some(cfg) = oidc_config_of(kubeconfig, &user_name) else {
        return Ok(None);
    };

    let (token, exp) = match usable(&cfg) {
        Some(hit) => hit,
        None => refresh_serialized(ctx, &user_name, cfg).await?,
    };

    set_static_token(kubeconfig, &user_name, token);

    let ttl = (exp - SKEW_SECS - now_unix()).max(30) as u64;
    Ok(Some(Instant::now() + Duration::from_secs(ttl)))
}

fn oidc_config_of(kubeconfig: &Kubeconfig, user: &str) -> Option<HashMap<String, String>> {
    let provider = kubeconfig
        .auth_infos
        .iter()
        .find(|u| u.name == user)
        .and_then(|u| u.auth_info.as_ref())
        .and_then(|a| a.auth_provider.as_ref())?;
    (provider.name == "oidc").then(|| provider.config.clone())
}

fn set_static_token(kubeconfig: &mut Kubeconfig, user: &str, token: String) {
    if let Some(auth) = kubeconfig
        .auth_infos
        .iter_mut()
        .find(|u| u.name == user)
        .and_then(|u| u.auth_info.as_mut())
    {
        auth.token = Some(SecretString::from(token));
        auth.auth_provider = None;
    }
}

fn usable(cfg: &HashMap<String, String>) -> Option<(String, i64)> {
    let t = cfg.get("id-token")?;
    let exp = jwt_expiry_unix(t)?;
    (exp - SKEW_SECS > now_unix()).then(|| (t.clone(), exp))
}

fn refresh_gate(user: &str) -> Arc<tokio::sync::Mutex<()>> {
    static GATES: OnceLock<StdMutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    let mut gates = GATES
        .get_or_init(|| StdMutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    gates.entry(user.to_string()).or_default().clone()
}

struct Rotated {
    id_token: String,
    refresh_token: Option<String>,
    exp: i64,
    persisted: bool,
}

fn token_memory() -> &'static StdMutex<HashMap<String, Rotated>> {
    static MEM: OnceLock<StdMutex<HashMap<String, Rotated>>> = OnceLock::new();
    MEM.get_or_init(|| StdMutex::new(HashMap::new()))
}

fn apply_remembered(user: &str, cfg: &mut HashMap<String, String>) {
    let mem = token_memory().lock().unwrap_or_else(|p| p.into_inner());
    let Some(r) = mem.get(user) else { return };
    let on_disk = cfg.get("id-token").and_then(|t| jwt_expiry_unix(t)).unwrap_or(0);
    if r.exp > on_disk {
        cfg.insert("id-token".into(), r.id_token.clone());
        if let Some(rt) = &r.refresh_token {
            cfg.insert("refresh-token".into(), rt.clone());
        }
    }
}

async fn refresh_serialized(
    ctx: &str,
    user: &str,
    cfg: HashMap<String, String>,
) -> Result<(String, i64), ApiError> {
    let gate = refresh_gate(user);
    let _guard = gate.lock().await;

    let mut cfg = reread_oidc_config(user).unwrap_or(cfg);
    apply_remembered(user, &mut cfg);
    if let Some(hit) = usable(&cfg) {
        tracing::info!("OIDC ({}): token already refreshed by another context, reusing", ctx);
        return Ok(hit);
    }

    let tr = run_refresh(ctx, &cfg).await?;
    let id = tr
        .id_token
        .ok_or_else(|| ApiError::internal(format!("OIDC ({}): провайдер не вернул id_token", ctx)))?;
    let exp = jwt_expiry_unix(&id).unwrap_or_else(|| now_unix() + 300);

    let persisted = persist(user, &id, tr.refresh_token.as_deref());
    token_memory().lock().unwrap_or_else(|p| p.into_inner()).insert(
        user.to_string(),
        Rotated { id_token: id.clone(), refresh_token: tr.refresh_token.clone(), exp, persisted },
    );
    if !persisted {
        tracing::error!(
            "OIDC ({}): refreshed token could NOT be written to any kubeconfig — this session keeps \
             working, but other tools still hold the spent token and a restart will need a fresh login",
            ctx
        );
    }
    Ok((id, exp))
}

pub fn has_unpersisted_rotation() -> bool {
    token_memory()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .values()
        .any(|r| !r.persisted)
}

fn reread_oidc_config(user: &str) -> Option<HashMap<String, String>> {
    let kc = crate::kubecfg::load_kubeconfig().ok()?;
    oidc_config_of(&kc, user)
}

pub async fn resolved_token(ctx: &str) -> Result<Option<(String, Instant)>, ApiError> {
    let mut kc = crate::kubecfg::load_kubeconfig()?;
    let Some(expires_at) = prepare(&mut kc, ctx).await? else {
        return Ok(None);
    };
    let token = context_user(&kc, ctx)
        .and_then(|u| kc.auth_infos.iter().find(|a| a.name == u).cloned())
        .and_then(|a| a.auth_info)
        .and_then(|a| a.token)
        .map(|t| t.expose_secret().to_string());
    Ok(token.map(|t| (t, expires_at)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_jwt(exp: i64) -> String {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256"}"#);
        let payload = URL_SAFE_NO_PAD.encode(serde_json::json!({ "exp": exp, "sub": "u" }).to_string());
        format!("{}.{}.sig", header, payload)
    }

    #[test]
    fn jwt_expiry_parses_exp() {
        assert_eq!(jwt_expiry_unix(&fake_jwt(1_800_000_000)), Some(1_800_000_000));
        assert_eq!(jwt_expiry_unix("not-a-jwt"), None);
        assert_eq!(jwt_expiry_unix(""), None);
    }
}
