use std::{convert::Infallible, sync::{Arc, Mutex, atomic::{AtomicBool, AtomicUsize, Ordering}}, time::Duration};
use axum::{body::{Body, to_bytes}, http::{Request, Response, StatusCode}};
use serde_json::{json, Value};
use tower::ServiceExt;
use crate::state::{AppState, SharedState};
use super::drain::{self, DrainRequest};

#[derive(Default)]
struct MockCluster {
    calls: Mutex<Vec<(String, String, Value)>>,
    present: AtomicBool,
    cordoned: AtomicBool,
    allow_eviction: AtomicBool,
    evictions: AtomicUsize,
}
fn pod() -> Value { json!({"apiVersion":"v1","kind":"Pod","metadata":{"name":"app","namespace":"prod","uid":"pod-1","ownerReferences":[{"apiVersion":"apps/v1","kind":"ReplicaSet","name":"app-rs","uid":"rs-1","controller":true}]},"spec":{"nodeName":"node-1","containers":[{"name":"app","image":"test"}]},"status":{"phase":"Running"}}) }
async fn setup() -> (SharedState, Arc<MockCluster>) {
    let mock = Arc::new(MockCluster::default()); mock.present.store(true, Ordering::SeqCst);
    let cluster = mock.clone();
    let service = tower::service_fn(move |request: Request<kube::client::Body>| {
        let cluster = cluster.clone();
        async move {
            let path = request.uri().path().to_owned();
            let query = request.uri().query().unwrap_or_default().to_owned();
            let method = request.method().to_string();
            let bytes = to_bytes(Body::new(request.into_body()), 1024 * 1024).await.unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            cluster.calls.lock().unwrap().push((method.clone(), format!("{path}?{query}"), body.clone()));
            let mut code = 200;
            let response = if path == "/api/v1/nodes/node-1" {
                if method == "PATCH" {
                    assert_eq!(body["metadata"]["uid"], "node-uid");
                    cluster.cordoned.store(true, Ordering::SeqCst);
                }
                json!({"apiVersion":"v1","kind":"Node","metadata":{"name":"node-1","uid":"node-uid"},"spec":{"unschedulable":cluster.cordoned.load(Ordering::SeqCst)}})
            } else if path.ends_with("/eviction") {
                assert_eq!(body["apiVersion"], "policy/v1");
                assert_eq!(body["kind"], "Eviction");
                assert_eq!(body["deleteOptions"]["preconditions"]["uid"], "pod-1");
                assert!(body.get("delete_options").is_none());
                cluster.evictions.fetch_add(1, Ordering::SeqCst);
                if cluster.allow_eviction.load(Ordering::SeqCst) { json!({"kind":"Status","apiVersion":"v1","status":"Success","code":201}) }
                else { code = 429; json!({"kind":"Status","apiVersion":"v1","status":"Failure","message":"PDB prevents eviction","reason":"TooManyRequests","code":429}) }
            } else if method == "DELETE" {
                if body["preconditions"]["uid"] != "pod-1" { code = 409; json!({"kind":"Status","apiVersion":"v1","status":"Failure","message":"UID precondition failed","reason":"Conflict","code":409}) }
                else { json!({"kind":"Status","apiVersion":"v1","status":"Success","code":200}) }
            } else if path.ends_with("/events") {
                let second = query.contains("continue=next");
                json!({"kind":"EventList","apiVersion":"v1","metadata":{"continue":if second {""} else {"next"}},"items":[{"apiVersion":"v1","kind":"Event","metadata":{"name":if second {"latest"} else {"old"}},"lastTimestamp":null,"eventTime":if second {"2026-09-04T00:00:00Z"} else {"2026-01-01T00:00:00Z"}}]})
            } else if path.ends_with("/pods") {
                json!({"kind":"PodList","apiVersion":"v1","metadata":{"resourceVersion":"1"},"items":if cluster.present.load(Ordering::SeqCst) { vec![pod()] } else { vec![] }})
            } else { panic!("Unexpected mock request: {method} {path}"); };
            Ok::<_, Infallible>(Response::builder().status(code).header("content-type", "application/json").body(Body::from(response.to_string())).unwrap())
        }
    });
    (AppState::for_test("team/prod", kube::Client::new(service, "prod")).await, mock)
}
async fn request(state: SharedState, method: &str, path: &str, body: Value) -> (StatusCode, Value) {
    let response = super::router(state).oneshot(Request::builder().method(method).uri(path)
        .header("host", "127.0.0.1").header("x-kaptan-token", "test-token").header("content-type", "application/json")
        .body(Body::from(body.to_string())).unwrap()).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}
#[tokio::test]
async fn api_rejects_rebound_hosts_foreign_origins_and_wrong_tokens() {
    let (state, _mock) = setup().await;
    let send = |host: Option<&str>, origin: Option<&str>, uri: &str, token: Option<&str>| {
        let mut b = Request::builder().method("GET").uri(uri);
        if let Some(h) = host { b = b.header("host", h); }
        if let Some(o) = origin { b = b.header("origin", o); }
        if let Some(t) = token { b = b.header("x-kaptan-token", t); }
        let app = super::router(state.clone());
        async move { app.oneshot(b.body(Body::empty()).unwrap()).await.unwrap().status() }
    };
    let ok = "/api/portforwards";
    assert_eq!(send(Some("127.0.0.1:7311"), None, ok, Some("test-token")).await, StatusCode::OK);
    assert_eq!(send(Some("localhost:7311"), Some("tauri://localhost"), ok, Some("test-token")).await, StatusCode::OK);
    assert_eq!(send(Some("[::1]:7311"), None, ok, Some("test-token")).await, StatusCode::OK);
    assert_eq!(send(Some("evil.example:7311"), None, ok, Some("test-token")).await, StatusCode::FORBIDDEN);
    assert_eq!(send(None, None, ok, Some("test-token")).await, StatusCode::FORBIDDEN);
    assert_eq!(send(Some("127.0.0.1"), Some("https://evil.example"), ok, Some("test-token")).await, StatusCode::FORBIDDEN);
    assert_eq!(send(Some("127.0.0.1"), None, ok, Some("test-tokem")).await, StatusCode::UNAUTHORIZED);
    assert_eq!(send(Some("127.0.0.1"), None, ok, None).await, StatusCode::UNAUTHORIZED);
    assert_eq!(send(Some("127.0.0.1"), None, "/api/portforwards?token=test%2Dtoken", None).await, StatusCode::OK);
    assert_eq!(send(Some("127.0.0.1"), None, "/api/portforwards?token=test", None).await, StatusCode::UNAUTHORIZED);
}
fn drain_request(id: &str) -> DrainRequest { DrainRequest { id: id.into(), name: "node-1".into(), node_uid: "node-uid".into(), approved_uids: vec!["pod-1".into()] } }
async fn wait_for(mut condition: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(5), async { while !condition() { tokio::time::sleep(Duration::from_millis(10)).await; } }).await.unwrap();
}
async fn wait_phase(state: &SharedState, id: &str, phase: &str) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let result = drain::status(axum::extract::State(state.clone()), axum::extract::Path(id.to_owned())).await.unwrap();
            if result.0.phase == phase { break; }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
}

#[tokio::test]
async fn encoded_context_and_delete_uid_reach_the_api_server() {
    let (state, cluster) = setup().await;
    let url = "/api/ctx/team%2Fprod/obj?version=v1&plural=pods&kind=Pod&namespaced=true&ns=prod&name=app";
    assert_eq!(request(state.clone(), "DELETE", url, Value::Null).await.0, StatusCode::BAD_REQUEST);
    assert!(cluster.calls.lock().unwrap().is_empty());
    assert_eq!(request(state.clone(), "DELETE", &format!("{url}&uid=old-pod"), Value::Null).await.0, StatusCode::CONFLICT);
    assert_eq!(request(state, "DELETE", &format!("{url}&uid=pod-1"), Value::Null).await.0, StatusCode::OK);
    let calls = cluster.calls.lock().unwrap();
    assert_eq!(calls.last().unwrap().2["preconditions"]["uid"], "pod-1");
}

#[tokio::test]
async fn secret_metadata_get_never_requests_a_secret_payload() {
    let service=tower::service_fn(|request:Request<kube::client::Body>|async move {
        assert_eq!(request.method(),"GET");
        assert_eq!(request.uri().path(),"/api/v1/namespaces/apps/secrets/auth");
        assert!(request.headers().get("accept").unwrap().to_str().unwrap().contains("PartialObjectMetadata"));
        Ok::<_,Infallible>(Response::builder().header("content-type","application/json").body(Body::from(json!({"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadata","metadata":{"name":"auth","namespace":"apps","uid":"secret-uid"}}).to_string())).unwrap())
    });
    let state=AppState::for_test("stage",kube::Client::new(service,"apps")).await;
    let (status,body)=request(state,"GET","/api/ctx/stage/obj?version=v1&plural=secrets&kind=Secret&namespaced=true&ns=apps&name=auth&metadata_only=true",Value::Null).await;
    assert_eq!(status,StatusCode::OK);assert_eq!(body["kind"],"Secret");assert_eq!(body["metadata"]["uid"],"secret-uid");assert!(body.get("data").is_none());
}

#[tokio::test]
async fn eviction_uses_policy_v1_camel_case_uid_precondition() {
    let (state, cluster) = setup().await; cluster.allow_eviction.store(true, Ordering::SeqCst);
    assert_eq!(request(state, "POST", "/api/ctx/team%2Fprod/pod/evict", json!({"ns":"prod","name":"app","uid":"pod-1"})).await.0, StatusCode::OK);
    assert_eq!(cluster.evictions.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn recent_events_include_the_second_page_and_skip_null_timestamps() {
    let (state, cluster) = setup().await;
    let (status, result) = request(state, "GET", "/api/ctx/team%2Fprod/events?ns=prod&limit=1", Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(result["items"][0]["metadata"]["name"], "latest");
    assert_eq!(cluster.calls.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn watch_websocket_upgrades_and_delivers_snapshots_for_all_scopes() {
    use futures::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let calls = Arc::new(Mutex::new(Vec::new()));
    let observed = calls.clone();
    let service = tower::service_fn(move |request: Request<kube::client::Body>| {
        let observed = observed.clone();
        async move {
            assert_eq!(request.method(), "GET");
            let path = request.uri().path().to_owned();
            let query: std::collections::HashMap<String, String> = serde_urlencoded::from_str(request.uri().query().unwrap_or_default()).unwrap();
            observed.lock().unwrap().push((path.clone(), query.clone()));
            let body = if query.get("watch").is_some_and(|v| v == "true") {
                Body::from_stream(futures::stream::pending::<Result<String, Infallible>>())
            } else {
                let (kind, item) = if path == "/api/v1/nodes" {
                    ("NodeList", json!({"apiVersion":"v1","kind":"Node","metadata":{"name":"node-1","uid":"node-uid"}}))
                } else {
                    assert!(matches!(path.as_str(), "/api/v1/pods" | "/api/v1/namespaces/prod/pods"));
                    ("PodList", pod())
                };
                Body::from(json!({"apiVersion":"v1","kind":kind,"metadata":{"resourceVersion":"1"},"items":[item]}).to_string())
            };
            Ok::<_, Infallible>(Response::builder().header("content-type", "application/json").body(body).unwrap())
        }
    });
    let state = AppState::for_test("team/prod", kube::Client::new(service, "prod")).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    struct TestServer(tokio::task::JoinHandle<()>);
    impl Drop for TestServer { fn drop(&mut self) { self.0.abort(); } }
    let _server = TestServer(tokio::spawn(async move { axum::serve(listener, super::router(state)).await.unwrap(); }));

    tokio::time::timeout(Duration::from_secs(10), async {
        for (params, path, kind, selector) in [
            ("group=&version=v1&plural=pods&kind=Pod&namespaced=true", "/api/v1/pods", "Pod", None),
            ("group=&version=v1&plural=pods&kind=Pod&namespaced=true&ns=prod", "/api/v1/namespaces/prod/pods", "Pod", None),
            ("group=&version=v1&plural=nodes&kind=Node&namespaced=false", "/api/v1/nodes", "Node", None),
            ("group=&version=v1&plural=pods&kind=Pod&namespaced=true&fields=spec.nodeName%3Dnode-1", "/api/v1/pods", "Pod", Some("spec.nodeName=node-1")),
            ("group=&version=v1&plural=pods&kind=Pod&namespaced=true", "/api/v1/pods", "Pod", None),
        ] {
            let before = calls.lock().unwrap().len();
            let mut request = format!("ws://{addr}/api/ctx/team%2Fprod/watch?{params}&token=test-token").into_client_request().unwrap();
            request.headers_mut().insert("origin", "tauri://localhost".parse().unwrap());
            let (mut socket, response) = tokio_tungstenite::connect_async(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::SWITCHING_PROTOCOLS);
            let frame = socket.next().await.unwrap().unwrap();
            let snapshot: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            assert_eq!(snapshot["type"], "snapshot", "{snapshot}");
            assert_eq!(snapshot["objects"].as_array().unwrap().len(), 1);
            assert_eq!(snapshot["objects"][0]["kind"], kind);
            assert!(calls.lock().unwrap()[before..].iter().any(|(p, q)| p == path
                && q.get("watch").is_none()
                && q.get("fieldSelector").map(String::as_str) == selector));
            socket.close(None).await.unwrap();
        }
    }).await.unwrap();
}

async fn scripted_watch(watch_replies: Vec<&'static str>) -> (tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>, Arc<AtomicUsize>, impl Drop) {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let lists = Arc::new(AtomicUsize::new(0));
    let (list_count, watches) = (lists.clone(), Arc::new(AtomicUsize::new(0)));
    let service = tower::service_fn(move |request: Request<kube::client::Body>| {
        let (lists, watches, replies) = (list_count.clone(), watches.clone(), watch_replies.clone());
        async move {
            let is_watch = request.uri().query().unwrap_or_default().contains("watch=true");
            let (status, body) = if !is_watch {
                lists.fetch_add(1, Ordering::SeqCst);
                (200, Body::from(json!({"apiVersion":"v1","kind":"PodList","metadata":{"resourceVersion":"1"},"items":[pod()]}).to_string()))
            } else {
                match replies.get(watches.fetch_add(1, Ordering::SeqCst)).copied() {
                    Some("gone") => (200, Body::from(json!({"type":"ERROR","object":{"apiVersion":"v1","kind":"Status","status":"Failure","code":410,"reason":"Expired","message":"too old resource version"}}).to_string() + "\n")),
                    Some("unavailable") => (503, Body::from(json!({"apiVersion":"v1","kind":"Status","status":"Failure","code":503,"reason":"ServiceUnavailable","message":"apiserver is shutting down"}).to_string())),
                    _ => (200, Body::from_stream(futures::stream::pending::<Result<String, Infallible>>())),
                }
            };
            Ok::<_, Infallible>(Response::builder().status(status).header("content-type", "application/json").body(body).unwrap())
        }
    });
    let state = AppState::for_test("team/prod", kube::Client::new(service, "prod")).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    struct TestServer(tokio::task::JoinHandle<()>);
    impl Drop for TestServer { fn drop(&mut self) { self.0.abort(); } }
    let server = TestServer(tokio::spawn(async move { axum::serve(listener, super::router(state)).await.unwrap(); }));
    let mut request = format!("ws://{addr}/api/ctx/team%2Fprod/watch?group=&version=v1&plural=pods&kind=Pod&namespaced=true&token=test-token").into_client_request().unwrap();
    request.headers_mut().insert("origin", "tauri://localhost".parse().unwrap());
    let (socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    (socket, lists, server)
}

async fn next_message(socket: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>, wait: Duration) -> Option<Value> {
    use futures::StreamExt;
    match tokio::time::timeout(wait, socket.next()).await {
        Ok(Some(Ok(frame))) if frame.is_text() => Some(serde_json::from_str(frame.to_text().unwrap()).unwrap()),
        Ok(_) => Some(json!({"type": "closed"})),
        Err(_) => None,
    }
}

#[tokio::test]
async fn watch_rides_out_expiry_and_one_transient_failure_without_closing() {
    let (mut socket, lists, _server) = scripted_watch(vec!["gone", "unavailable"]).await;
    assert_eq!(next_message(&mut socket, Duration::from_secs(5)).await.unwrap()["type"], "snapshot");
    assert_eq!(next_message(&mut socket, Duration::from_secs(5)).await.unwrap()["type"], "snapshot");
    assert_eq!(lists.load(Ordering::SeqCst), 2);
    assert_eq!(next_message(&mut socket, Duration::from_secs(3)).await, None, "socket must stay open and quiet");
}

#[tokio::test]
async fn watch_hands_a_repeated_failure_to_the_browser() {
    let (mut socket, _lists, _server) = scripted_watch(vec!["unavailable", "unavailable"]).await;
    assert_eq!(next_message(&mut socket, Duration::from_secs(5)).await.unwrap()["type"], "snapshot");
    let error = next_message(&mut socket, Duration::from_secs(5)).await.unwrap();
    assert_eq!(error["type"], "error", "{error}");
    assert_eq!(error["retry"], true);
    assert_eq!(next_message(&mut socket, Duration::from_secs(5)).await.unwrap()["type"], "closed");
}

#[tokio::test]
async fn a_failed_ping_keeps_the_client_unless_credentials_were_rejected() {
    for (code, keeps_client) in [(503u16, true), (401, false)] {
        let service = tower::service_fn(move |_request: Request<kube::client::Body>| async move {
            let body = json!({"apiVersion":"v1","kind":"Status","status":"Failure","code":code,"message":if code == 401 { "Unauthorized" } else { "unavailable" }});
            Ok::<_, Infallible>(Response::builder().status(code).header("content-type", "application/json").body(Body::from(body.to_string())).unwrap())
        });
        let state = AppState::for_test("team/prod", kube::Client::new(service, "prod")).await;
        let (status, body) = request(state.clone(), "GET", "/api/ctx/team%2Fprod/ping", Value::Null).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
        assert_eq!(state.generation_is_current("team/prod", 1).await, keeps_client, "HTTP {code}");
    }
}

#[tokio::test]
async fn drain_waits_for_termination_and_start_is_idempotent() {
    let (state, cluster) = setup().await; cluster.allow_eviction.store(true, Ordering::SeqCst);
    let _ = drain::start(state.clone(), "team/prod".into(), drain_request("drain-1")).await.unwrap();
    wait_for(|| cluster.evictions.load(Ordering::SeqCst) > 0).await;
    let current = drain::start(state.clone(), "team/prod".into(), drain_request("drain-1")).await.unwrap().0;
    assert_eq!(current.phase, "running"); assert_eq!(current.remaining, 1);
    assert_eq!(cluster.evictions.load(Ordering::SeqCst), 1);
    cluster.present.store(false, Ordering::SeqCst);
    wait_phase(&state, "drain-1", "complete").await;
    assert!(cluster.cordoned.load(Ordering::SeqCst));
}

#[tokio::test]
async fn pdb_rejection_is_not_success_and_cancellation_stops_evictions() {
    let (state, cluster) = setup().await;
    let _ = drain::start(state.clone(), "team/prod".into(), drain_request("pdb")).await.unwrap();
    wait_for(|| cluster.evictions.load(Ordering::SeqCst) > 0).await;
    let _ = drain::cancel(axum::extract::State(state.clone()), axum::extract::Path("pdb".into())).await.unwrap();
    wait_phase(&state, "pdb", "cancelled").await;
    assert!(cluster.cordoned.load(Ordering::SeqCst));
    assert!(cluster.present.load(Ordering::SeqCst));
    assert_eq!(cluster.evictions.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn changed_preview_stops_before_cordon_or_eviction() {
    let (state, cluster) = setup().await;
    let mut request = drain_request("changed"); request.approved_uids = vec!["old-pod".into()];
    let _ = drain::start(state.clone(), "team/prod".into(), request).await.unwrap();
    wait_phase(&state, "changed", "failed").await;
    assert!(!cluster.cordoned.load(Ordering::SeqCst));
    assert_eq!(cluster.evictions.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn inspection_lists_use_compact_projections_and_preserve_namespace_and_fields() {
    let (state, cluster) = setup().await;
    let path = "/api/ctx/team%2Fprod/list?version=v1&plural=pods&kind=Pod&namespaced=true&ns=prod&view=references";
    let (code, body) = request(state.clone(), "GET", path, Value::Null).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(body["view"], "references");
    assert!(body["items"][0]["references"].is_array());
    assert!(body["items"][0].get("spec").is_none());
    assert!(cluster.calls.lock().unwrap()[0].1.starts_with("/api/v1/namespaces/prod/pods?"));
    let path = "/api/ctx/team%2Fprod/list?version=v1&plural=pods&kind=Pod&namespaced=true&view=scheduling&fields=spec.nodeName%21%3D";
    let (code, body) = request(state, "GET", path, Value::Null).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(body["view"], "scheduling");
    assert_eq!(body["items"][0]["spec"]["nodeName"], "node-1");
    let calls = cluster.calls.lock().unwrap();
    assert!(calls.last().unwrap().1.starts_with("/api/v1/pods?"));
    assert!(calls.last().unwrap().1.contains("fieldSelector=spec.nodeName"));
}

#[tokio::test]
async fn changed_node_uid_rejects_drain_preview_before_optional_inspection_or_mutation() {
    let (state, cluster) = setup().await;
    let (code, body) = request(state, "POST", "/api/ctx/team%2Fprod/node/drain-preview", json!({"name":"node-1","nodeUid":"old-node"})).await;
    assert_eq!(code, StatusCode::CONFLICT);
    assert!(body["error"].as_str().unwrap().contains("Идентичность ноды изменилась"));
    let calls = cluster.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert!(calls.iter().all(|(method, _, _)| method == "GET"));
    assert!(calls.iter().any(|(_, path, _)| path.contains("fieldSelector=spec.nodeName%3Dnode-1")));
}
