use std::sync::atomic::Ordering;

use axum::extract::{Path, State};
use axum::Json;
use k8s_openapi::api::core::v1::{Pod, Service, ServicePort};
use k8s_openapi::apimachinery::pkg::util::intstr::IntOrString;
use kube::api::ListParams;
use kube::{Api, Client};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::error::ApiError;
use crate::state::{PfEntry, PfMeta, SharedState};

#[derive(Deserialize)]
pub struct PfRequest {
    kind: String,
    name: String,
    ns: String,
    remote_port: u16,
    local_port: Option<u16>,
}

async fn resolve_service(client: Client, ns: &str, name: &str, port: u16) -> Result<(String, u16), ApiError> {
    let svc_api: Api<Service> = Api::namespaced(client.clone(), ns);
    let svc = svc_api.get(name).await?;
    let spec = svc.spec.ok_or_else(|| ApiError::internal("У Service нет spec"))?;
    if spec.type_.as_deref() == Some("ExternalName") { return Err(ApiError::bad("Для Service типа ExternalName port-forward невозможен")); }
    let selector = spec
        .selector
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad("У Service нет selector — port-forward невозможен"))?;

    let target = service_tcp_target(&spec.ports.unwrap_or_default(), port)?;

    let label_sel = selector
        .iter()
        .map(|(k, v)| format!("{}={}", k, v))
        .collect::<Vec<_>>()
        .join(",");
    let pod_api: Api<Pod> = Api::namespaced(client, ns);
    let pods = pod_api.list(&ListParams::default().labels(&label_sel)).await?;
    select_service_pod(&pods.items, &target)
        .ok_or_else(|| ApiError::not_found("За Service нет Pod в статусе Running и Ready с запрошенным целевым TCP-портом"))
}

fn service_tcp_target(ports: &[ServicePort], port: u16) -> Result<IntOrString, ApiError> {
    let declared = ports.iter().find(|p| p.port == i32::from(port) && p.protocol.as_deref().unwrap_or("TCP") == "TCP")
        .ok_or_else(|| ApiError::bad("Запрошенный TCP-порт не объявлен в Service (port-forward поддерживает только TCP)"))?;
    Ok(declared.target_port.clone().unwrap_or(IntOrString::Int(declared.port)))
}

fn pod_target_port(pod: &Pod, target: &IntOrString) -> Option<u16> {
    let valid = |port: i32| u16::try_from(port).ok().filter(|p| *p > 0);
    match target {
        IntOrString::Int(port) => valid(*port),
        IntOrString::String(name) => {
            let spec = pod.spec.as_ref()?;
            spec.containers.iter().chain(spec.init_containers.iter().flatten()
                .filter(|c| c.restart_policy.as_deref() == Some("Always")))
                .flat_map(|c| c.ports.iter().flatten())
                .filter(|p| p.name.as_deref() == Some(name.as_str()) && p.protocol.as_deref().unwrap_or("TCP") == "TCP")
                .find_map(|p| valid(p.container_port))
        }
    }
}

fn select_service_pod(pods: &[Pod], target: &IntOrString) -> Option<(String, u16)> {
    pods.iter().filter(|p| ready_target(p)).find_map(|pod| {
        Some((pod.metadata.name.as_ref().filter(|n| !n.is_empty())?.clone(), pod_target_port(pod, target)?))
    })
}

pub async fn start_pf(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Json(req): Json<PfRequest>,
) -> Result<Json<Value>, ApiError> {
    if req.remote_port == 0 || req.name.is_empty() || req.ns.is_empty() { return Err(ApiError::bad("Нужны ресурс, namespace и ненулевой TCP-порт")); }
    let client = state.client(&ctx).await?;

    let (pod_name, remote_port) = match req.kind.as_str() {
        "service" => resolve_service(client.clone(), &req.ns, &req.name, req.remote_port).await?,
        "pod" => (req.name.clone(), req.remote_port),
        _ => return Err(ApiError::bad("Целью port-forward должен быть Pod или Service")),
    };

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", req.local_port.unwrap_or(0)))
        .await
        .map_err(|e| ApiError::internal(format!("Не удалось занять локальный порт: {}", e)))?;
    let local_port = listener.local_addr()?.port();

    let id = state.pf_counter.fetch_add(1, Ordering::SeqCst);
    let cancel = CancellationToken::new();
    let meta = PfMeta {
        id,
        ctx: ctx.clone(),
        ns: req.ns.clone(),
        kind: req.kind.clone(),
        name: req.name.clone(),
        pod: pod_name.clone(),
        requested_port: req.remote_port,
        remote_port,
        local_port,
        last_error: None,
    };

    state.portforwards.write().await.insert(id, PfEntry { meta: meta.clone(), cancel: cancel.clone() });
    let child_cancel = cancel.clone();
    let resource_kind = req.kind.clone();
    let resource_name = req.name.clone();
    let namespace = req.ns.clone();
    let requested_port = req.remote_port;
    let task_state = state.clone();
    tokio::spawn(async move {
        let permits = std::sync::Arc::new(tokio::sync::Semaphore::new(64));
        loop {
            let permit = tokio::select! {
                _ = child_cancel.cancelled() => break,
                permit = permits.clone().acquire_owned() => match permit { Ok(p) => p, Err(_) => break },
            };
            let accepted = tokio::select! {
                _ = child_cancel.cancelled() => break,
                result = listener.accept() => result,
            };
            let Ok((mut tcp, _)) = accepted else { break };
            let state = task_state.clone();
            let ctx = ctx.clone();
            let resource_kind = resource_kind.clone();
            let resource_name = resource_name.clone();
            let namespace = namespace.clone();
            let conn_cancel = child_cancel.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let setup = async {
                    let (client, generation) = state.client_with_gen(&ctx).await?;
                    let target = if resource_kind == "service" {
                        resolve_service(client.clone(), &namespace, &resource_name, requested_port).await
                    } else { Ok((resource_name, requested_port)) };
                    let (pod, port) = match target {
                        Ok(value) => value,
                        Err(error) => {
                            if error.status.as_u16() == 401 { state.drop_client(&ctx, generation).await; }
                            return Err(error);
                        }
                    };
                    let pods: Api<Pod> = Api::namespaced(client, &namespace);
                    match pods.portforward(&pod, &[port]).await {
                        Ok(forward) => Ok((forward, pod, port)),
                        Err(error) => {
                            if crate::state::is_auth_error(&error.to_string()) { state.drop_client(&ctx, generation).await; }
                            Err(ApiError::from(error))
                        }
                    }
                };
                let result = tokio::select! {
                    _ = conn_cancel.cancelled() => return,
                    result = tokio::time::timeout(std::time::Duration::from_secs(30), setup) => result.unwrap_or_else(|_| Err(ApiError::internal("Подключение port-forward не дождалось ответа"))),
                };
                match result {
                    Ok((mut forward, pod, port)) => {
                        if let Some(entry) = state.portforwards.write().await.get_mut(&id) {
                            entry.meta.pod = pod; entry.meta.remote_port = port; entry.meta.last_error = None;
                        }
                        if let Some(mut upstream) = forward.take_stream(port) {
                            tokio::select! {
                                _ = conn_cancel.cancelled() => {},
                                result = tokio::io::copy_bidirectional(&mut tcp, &mut upstream) => {
                                    if let Err(error) = result {
                                        if let Some(entry) = state.portforwards.write().await.get_mut(&id) { entry.meta.last_error = Some(error.to_string()); }
                                    }
                                }
                            }
                        }
                        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), forward.join()).await;
                    }
                    Err(error) => {
                        if let Some(entry) = state.portforwards.write().await.get_mut(&id) { entry.meta.last_error = Some(error.message); }
                    }
                }
            });
        }
        child_cancel.cancel();
        task_state.portforwards.write().await.remove(&id);
    });

    Ok(Json(serde_json::to_value(meta)?))
}

pub async fn list_pf(State(state): State<SharedState>) -> Result<Json<Value>, ApiError> {
    let guard = state.portforwards.read().await;
    let list: Vec<&PfMeta> = guard.values().map(|e| &e.meta).collect();
    Ok(Json(json!({ "portforwards": list })))
}

pub async fn stop_pf(
    State(state): State<SharedState>,
    Path(id): Path<u64>,
) -> Result<Json<Value>, ApiError> {
    let mut guard = state.portforwards.write().await;
    if let Some(entry) = guard.remove(&id) {
        entry.cancel.cancel();
        Ok(Json(json!({ "ok": true })))
    } else {
        Err(ApiError::not_found("Port-forward не найден"))
    }
}

fn ready_target(pod: &Pod) -> bool {
    pod.metadata.deletion_timestamp.is_none() && pod.status.as_ref().is_some_and(|status|
        status.phase.as_deref() == Some("Running") && status.conditions.as_ref().is_some_and(|conditions|
            conditions.iter().any(|c| c.type_ == "Ready" && c.status == "True")))
}

#[cfg(test)] mod tests {
    use super::*;
    #[test]
    fn mixed_protocol_service_selects_tcp_regardless_of_order() {
        let udp: ServicePort = serde_json::from_value(json!({"name":"dns-udp","port":53,"protocol":"UDP","targetPort":5353})).unwrap();
        let tcp: ServicePort = serde_json::from_value(json!({"name":"dns-tcp","port":53,"protocol":"TCP","targetPort":"dns"})).unwrap();
        for ports in [vec![udp.clone(), tcp.clone()], vec![tcp, udp.clone()]] {
            assert_eq!(service_tcp_target(&ports, 53).unwrap(), IntOrString::String("dns".into()));
        }
        assert!(service_tcp_target(&[udp], 53).is_err());
    }

    #[test]
    fn named_target_uses_a_ready_pod_that_actually_declares_the_tcp_port() {
        let first: Pod = serde_json::from_value(json!({"metadata":{"name":"first"},"spec":{"containers":[{"name":"app","ports":[{"name":"http","containerPort":8080,"protocol":"UDP"}]}]},"status":{"phase":"Running","conditions":[{"type":"Ready","status":"True"}]}})).unwrap();
        let mut second = first.clone();
        second.metadata.name = Some("second".into());
        second.spec.as_mut().unwrap().containers[0].ports.as_mut().unwrap()[0].protocol = Some("TCP".into());
        let target = IntOrString::String("http".into());
        assert_eq!(select_service_pod(&[first.clone(), second.clone()], &target), Some(("second".into(), 8080)));
        second.status.as_mut().unwrap().conditions.as_mut().unwrap()[0].status = "False".into();
        assert_eq!(select_service_pod(&[first, second], &target), None);
    }

    #[test]
    fn named_targets_include_only_restartable_init_containers_and_valid_ports() {
        let mut pod: Pod = serde_json::from_value(json!({"metadata":{"name":"sidecar"},"spec":{"containers":[{"name":"app"}],"initContainers":[{"name":"proxy","restartPolicy":"Always","ports":[{"name":"http","containerPort":8080}]}]}})).unwrap();
        let target = IntOrString::String("http".into());
        assert_eq!(pod_target_port(&pod, &target), Some(8080));
        pod.spec.as_mut().unwrap().init_containers.as_mut().unwrap()[0].restart_policy = None;
        assert_eq!(pod_target_port(&pod, &target), None);
        for invalid in [0, -1, 65536] { assert_eq!(pod_target_port(&pod, &IntOrString::Int(invalid)), None); }
    }
    #[test] fn service_targets_must_be_ready_and_not_terminating() {
        let mut pod: Pod = serde_json::from_value(json!({"metadata":{"name":"app"},"status":{"phase":"Running","conditions":[{"type":"Ready","status":"False"}]}})).unwrap();
        assert!(!ready_target(&pod));
        pod.status.as_mut().unwrap().conditions.as_mut().unwrap()[0].status = "True".into();
        assert!(ready_target(&pod));
        pod.metadata.deletion_timestamp = Some(serde_json::from_value(json!("2026-09-04T00:00:00Z")).unwrap());
        assert!(!ready_target(&pod));
    }
}
