use std::collections::{HashMap, HashSet};
use std::sync::atomic::AtomicU64;
use std::sync::Arc;
use std::time::Instant;

use kube::config::KubeConfigOptions;
use kube::discovery::{verbs, Scope};
use kube::{Client, Config};
use serde::Serialize;
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;

use crate::error::ApiError;

pub fn is_auth_error(msg: &str) -> bool {
    let full = msg.to_lowercase();
    let unquoted = strip_quoted(&full);
    unquoted.contains("oidc")
        || unquoted.contains("unauthorized")
        || contains_code(&full, "401")
        || full.contains("token expired")
        || full.contains("refreshing failed")
        || unquoted.contains("credential")
        || full.contains("certificate has expired")
        || full.contains("invalidbearertoken")
}

fn strip_quoted(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut inside = false;
    for c in s.chars() {
        if c == '"' {
            inside = !inside;
            out.push(' ');
        } else {
            out.push(if inside { ' ' } else { c });
        }
    }
    out
}

fn contains_code(s: &str, code: &str) -> bool {
    let b = s.as_bytes();
    let mut from = 0;
    while let Some(pos) = s[from..].find(code) {
        let i = from + pos;
        let before_digit = i > 0 && b[i - 1].is_ascii_digit();
        let after_digit = i + code.len() < b.len() && b[i + code.len()].is_ascii_digit();
        if !before_digit && !after_digit {
            return true;
        }
        from = i + 1;
    }
    false
}

#[derive(Debug, Clone, Serialize)]
pub struct ResourceInfo {
    pub group: String,
    pub version: String,
    pub kind: String,
    pub plural: String,
    pub namespaced: bool,
    pub verbs: Vec<String>,
}

pub struct DiscoveryCache {
    pub fetched_at: Instant,
    pub resources: Arc<Vec<ResourceInfo>>,
    pub partial: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct PfMeta {
    pub id: u64,
    pub ctx: String,
    pub ns: String,
    pub kind: String,
    pub name: String,
    pub pod: String,
    pub requested_port: u16,
    pub remote_port: u16,
    pub local_port: u16,
    pub last_error: Option<String>,
}

pub struct PfEntry {
    pub meta: PfMeta,
    pub cancel: CancellationToken,
}

struct CachedClient {
    generation: u64,
    client: Client,
    expires_at: Option<Instant>,
}

impl CachedClient {
    fn expired(&self) -> bool {
        self.expires_at.is_some_and(|t| Instant::now() >= t)
    }
}

pub struct AppState {
    pub token: String,
    clients: RwLock<HashMap<String, CachedClient>>,
    pub discovery: RwLock<HashMap<String, DiscoveryCache>>,
    pub portforwards: RwLock<HashMap<u64, PfEntry>>,
    pub pf_counter: AtomicU64,
    pub drains: crate::server::drain::Drains,
    pub helm_upgrades: crate::server::helm_upgrade::HelmUpgrades,
    pub ai_slots: Arc<tokio::sync::Semaphore>,
    pub ai_resume: std::sync::Mutex<crate::server::ai_resume::ResumeStore>,
    client_gen: AtomicU64,
    config_epoch: AtomicU64,
    context_epochs: std::sync::Mutex<HashMap<String, u64>>,
    config_watch: tokio::sync::Mutex<ConfigWatch>,
    #[cfg(test)]
    mock_client: bool,
    build_locks: std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

pub type SharedState = Arc<AppState>;

#[derive(Default)]
struct ConfigWatch {
    checked: Option<Instant>,
    revision: Option<u64>,
    bindings: Option<HashMap<String, Option<[u8; 32]>>>,
}

fn changed_contexts(
    old: &HashMap<String, Option<[u8; 32]>>,
    new: &HashMap<String, Option<[u8; 32]>>,
) -> Vec<String> {
    let mut changed: Vec<String> = old
        .keys()
        .chain(new.keys())
        .filter(|ctx| old.get(*ctx) != new.get(*ctx))
        .cloned()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    changed.sort();
    changed
}

fn context_bindings() -> Option<HashMap<String, Option<[u8; 32]>>> {
    let kc = crate::kubecfg::load_kubeconfig().ok()?;
    Some(
        kc.contexts
            .iter()
            .map(|c| (c.name.clone(), crate::server::helm_upgrade::scope::binding_of(&kc, &c.name).ok()))
            .collect(),
    )
}

impl AppState {
    pub fn new(token: String) -> Self {
        Self {
            token,
            drains: RwLock::new(HashMap::new()),
            helm_upgrades: Default::default(),
            ai_slots: Arc::new(tokio::sync::Semaphore::new(2)),
            ai_resume: std::sync::Mutex::new(Default::default()),
            clients: RwLock::new(HashMap::new()),
            discovery: RwLock::new(HashMap::new()),
            portforwards: RwLock::new(HashMap::new()),
            pf_counter: AtomicU64::new(1),
            client_gen: AtomicU64::new(1),
            config_epoch: AtomicU64::new(1),
            context_epochs: std::sync::Mutex::new(HashMap::new()),
            config_watch: tokio::sync::Mutex::new(ConfigWatch::default()),
            #[cfg(test)]
            mock_client: false,
            build_locks: std::sync::Mutex::new(HashMap::new()),
        }
    }

    async fn check_config_changes(&self) -> Result<(), ApiError> {
        #[cfg(test)]
        if self.mock_client { return Ok(()); }
        let mut check = self.config_watch.lock().await;
        if check.checked.is_some_and(|time| time.elapsed().as_secs() < 1) { return Ok(()); }
        let revision = tokio::task::spawn_blocking(|| {
            use std::hash::{Hash, Hasher};
            let mut hash = std::collections::hash_map::DefaultHasher::new();
            let mut files = crate::kubecfg::source_files(); files.sort();
            for file in files {
                file.hash(&mut hash);
                if let Ok(meta) = std::fs::metadata(file) { meta.len().hash(&mut hash); meta.modified().ok().hash(&mut hash); }
            }
            hash.finish()
        }).await.map_err(|error| ApiError::internal(error.to_string()))?;
        if check.revision != Some(revision) {
            let bindings = tokio::task::spawn_blocking(context_bindings)
                .await
                .map_err(|error| ApiError::internal(error.to_string()))?;
            match (check.revision.is_some(), check.bindings.as_ref(), bindings.as_ref()) {
                (false, _, _) => {}
                (true, Some(old), Some(new)) => {
                    let changed = changed_contexts(old, new);
                    if !changed.is_empty() {
                        tracing::info!("kubeconfig changed for {} context(s); reconnecting them", changed.len());
                        self.invalidate_contexts(&changed).await;
                    }
                }
                _ => {
                    self.config_epoch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    self.clients.write().await.clear();
                    self.discovery.write().await.clear();
                }
            }
            check.bindings = bindings;
        }
        check.checked = Some(Instant::now());
        check.revision = Some(revision);
        Ok(())
    }

    async fn invalidate_contexts(&self, contexts: &[String]) {
        {
            let mut epochs = self.context_epochs.lock().unwrap_or_else(|p| p.into_inner());
            for ctx in contexts {
                *epochs.entry(ctx.clone()).or_default() += 1;
            }
        }
        let mut clients = self.clients.write().await;
        let mut discovery = self.discovery.write().await;
        for ctx in contexts {
            clients.remove(ctx);
            discovery.remove(ctx);
        }
    }

    fn epoch_of(&self, ctx: &str) -> (u64, u64) {
        let context = self.context_epochs.lock().unwrap_or_else(|p| p.into_inner()).get(ctx).copied().unwrap_or(0);
        (self.config_epoch.load(std::sync::atomic::Ordering::SeqCst), context)
    }

    pub async fn generation_is_current(&self, ctx: &str, generation: u64) -> bool {
        self.clients.read().await.get(ctx).is_some_and(|client| client.generation == generation && !client.expired())
    }

    #[cfg(test)]
    pub async fn for_test(ctx: &str, client: Client) -> SharedState {
        let mut state = Self::new("test-token".into()); state.mock_client = true;
        state.clients.write().await.insert(ctx.into(), CachedClient { generation: 1, client, expires_at: None });
        Arc::new(state)
    }

    pub async fn client(&self, ctx: &str) -> Result<Client, ApiError> {
        Ok(self.client_with_gen(ctx).await?.0)
    }

    pub async fn client_with_gen(&self, ctx: &str) -> Result<(Client, u64), ApiError> {
        self.check_config_changes().await?;
        if let Some(c) = self.clients.read().await.get(ctx) {
            if !c.expired() {
                return Ok((c.client.clone(), c.generation));
            }
        }

        let gate = {
            let mut locks = self
                .build_locks
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            locks.entry(ctx.to_string()).or_default().clone()
        };
        let _building = gate.lock().await;
        if let Some(c) = self.clients.read().await.get(ctx) {
            if !c.expired() {
                return Ok((c.client.clone(), c.generation));
            }
        }

        let epoch = self.epoch_of(ctx);
        let mut kubeconfig = crate::kubecfg::load_kubeconfig()?;
        let oidc_expires_at = crate::oidc::prepare(&mut kubeconfig, ctx).await?;
        let exec_expires_at = crate::exec_auth::prepare(&mut kubeconfig, ctx).await?;
        let expires_at = crate::exec_auth::earliest_expiry(oidc_expires_at, exec_expires_at);
        let opts = KubeConfigOptions {
            context: Some(ctx.to_string()),
            ..Default::default()
        };
        let config = tokio::time::timeout(
            std::time::Duration::from_secs(15),
            Config::from_custom_kubeconfig(kubeconfig, &opts),
        )
        .await
        .map_err(|_| ApiError::internal(format!("Не удалось загрузить конфигурацию context '{}': нет ответа за 15 с", ctx)))?
        .map_err(|e| ApiError::internal(format!("Не удалось загрузить конфигурацию context '{}': {}", ctx, e)))?;
        let client = Client::try_from(config)
            .map_err(|e| ApiError::internal(format!("Не удалось создать клиент для context '{}': {}", ctx, e)))?;
        let generation = self.client_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        tracing::info!("built client for context '{}' (gen {})", ctx, generation);
        let mut clients = self.clients.write().await;
        if self.epoch_of(ctx) != epoch {
            return Err(ApiError::conflict("kubeconfig изменился во время подключения; повторите с текущей конфигурацией"));
        }
        clients.insert(
            ctx.to_string(),
            CachedClient { generation, client: client.clone(), expires_at },
        );
        Ok((client, generation))
    }

    pub async fn drop_client(&self, ctx: &str, generation: u64) {
        {
            let mut clients = self.clients.write().await;
            match clients.get(ctx) {
                Some(c) if c.generation == generation => {
                    clients.remove(ctx);
                }
                _ => return,
            }
        }
        self.discovery.write().await.remove(ctx);
    }

    pub async fn forget_context(&self, ctx: &str) {
        self.clients.write().await.remove(ctx);
        let gate = self
            .build_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(ctx);
        if let Some(gate) = gate {
            let _building = gate.lock().await;
            self.clients.write().await.remove(ctx);
        }
        self.discovery.write().await.remove(ctx);

        let mut forwards = self.portforwards.write().await;
        forwards.retain(|_, entry| {
            if entry.meta.ctx == ctx {
                entry.cancel.cancel();
                false
            } else {
                true
            }
        });
    }

    pub async fn discovery(&self, ctx: &str, refresh: bool) -> Result<Arc<Vec<ResourceInfo>>, ApiError> {
        self.check_config_changes().await?;
        if !refresh {
            if let Some(cache) = self.discovery.read().await.get(ctx) {
                if cache.fetched_at.elapsed().as_secs() < if cache.partial { 30 } else { 300 } {
                    return Ok(cache.resources.clone());
                }
            }
        }
        let (client, generation) = self.client_with_gen(ctx).await?;
        let found = match crate::discovery::discover(&client, false).await {
            Ok(found) => found,
            Err(e) => {
                let msg = e.to_string();
                if is_auth_error(&msg) {
                    tracing::warn!("discovery auth failure on '{}', evicting client: {}", ctx, msg);
                    self.drop_client(ctx, generation).await;
                }
                return Err(ApiError::internal(format!("Ошибка discovery API: {}", msg)));
            }
        };

        if !found.skipped.is_empty() {
            tracing::warn!("discovery on '{}' is partial; unavailable API groups: {}", ctx, found.skipped.join(", "));
        }
        let partial = !found.skipped.is_empty();
        let mut resources: Vec<ResourceInfo> = Vec::new();
        for (ar, caps) in found.resources {
            let mut verbs_list: Vec<String> = Vec::new();
            for v in [
                verbs::LIST,
                verbs::GET,
                verbs::WATCH,
                verbs::CREATE,
                verbs::DELETE,
                verbs::PATCH,
                verbs::UPDATE,
            ] {
                if caps.supports_operation(v) {
                    verbs_list.push(v.to_string());
                }
            }
            resources.push(ResourceInfo {
                group: ar.group,
                version: ar.version,
                kind: ar.kind,
                plural: ar.plural,
                namespaced: caps.scope == Scope::Namespaced,
                verbs: verbs_list,
            });
        }
        resources.sort_by(|a, b| (&a.group, &a.plural).cmp(&(&b.group, &b.plural)));
        let arc = Arc::new(resources);
        self.discovery.write().await.insert(
            ctx.to_string(),
            DiscoveryCache { fetched_at: Instant::now(), resources: arc.clone(), partial },
        );
        Ok(arc)
    }

    pub async fn find_by_gvk(
        &self,
        ctx: &str,
        group: &str,
        version: &str,
        kind: &str,
    ) -> Result<ResourceInfo, ApiError> {
        let resources = self.discovery(ctx, false).await?;
        resources
            .iter()
            .find(|r| r.group == group && r.version == version && r.kind == kind)
            .or_else(|| resources.iter().find(|r| r.group == group && r.kind == kind))
            .cloned()
            .ok_or_else(|| ApiError::bad(format!("Неизвестный тип ресурса {}/{} {}", group, version, kind)))
    }
}

#[cfg(test)]
mod tests {
    use super::is_auth_error;

    #[test]
    fn only_contexts_whose_resolution_changed_are_reconnected() {
        let map = |entries: &[(&str, Option<u8>)]| entries.iter().map(|(k, v)| (k.to_string(), v.map(|b| [b; 32]))).collect();
        let old = map(&[("prod", Some(1)), ("stage", Some(2)), ("gone", Some(3)), ("broken", None)]);
        let new = map(&[("prod", Some(1)), ("stage", Some(9)), ("added", Some(4)), ("broken", None)]);
        assert_eq!(super::changed_contexts(&old, &new), ["added", "gone", "stage"]);
        assert!(super::changed_contexts(&old, &old).is_empty());
    }

    #[test]
    fn detects_expired_oidc_token() {
        assert!(is_auth_error(
            "failed to perform initial object list: ServiceError: failed OIDC: ID token expired \
             and refreshing failed: request failed with status code: 404 Not Found"
        ));
    }

    #[test]
    fn detects_other_stale_credential_errors() {
        assert!(is_auth_error("Unauthorized"));
        assert!(is_auth_error("api error: 401 Unauthorized"));
        assert!(is_auth_error("exec plugin: credential expired"));
        assert!(is_auth_error("certificate has expired or is not yet valid"));
    }

    #[test]
    fn ignores_ordinary_failures() {
        assert!(!is_auth_error("pods \"nginx\" not found: 404 Not Found"));
        assert!(!is_auth_error("connection refused"));
        assert!(!is_auth_error("deployments.apps is forbidden: cannot list resource"));
        assert!(!is_auth_error("the server could not find the requested resource"));
    }

    #[test]
    fn resource_versions_containing_401_are_not_auth_errors() {
        assert!(!is_auth_error(
            "failed to perform initial object list: ApiError: Expired: too old resource version: 84013 (84999)"
        ));
        assert!(!is_auth_error("watch error: resourceVersion 12401567 expired"));
        assert!(!is_auth_error("request took 4013ms"));
        assert!(is_auth_error("request failed with status code: 401"));
        assert!(is_auth_error("api error 401: authentication required"));
        assert!(is_auth_error("(401) something"));
    }

    #[test]
    fn resource_names_containing_keywords_are_not_auth_errors() {
        assert!(!is_auth_error("secrets \"aws-credential-rotator\" not found"));
        assert!(!is_auth_error("pods \"oidc-proxy-6d8f9\" not found"));
        assert!(!is_auth_error(
            "deployments.apps \"unauthorized-access-alerts\" not found: 404 Not Found"
        ));
        assert!(is_auth_error(
            "ApiError: Unauthorized: Unauthorized (Status { status: Some(Failure), code: 401, \
             message: \"Unauthorized\", reason: \"Unauthorized\", details: None })"
        ));
        assert!(is_auth_error(
            "failed to perform initial object list: ServiceError: failed OIDC: ID token expired \
             and refreshing failed: request failed with status code: 404 Not Found"
        ));
    }
}
