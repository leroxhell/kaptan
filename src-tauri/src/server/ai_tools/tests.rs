use super::*;
use std::{convert::Infallible, sync::{Arc, Mutex, atomic::{AtomicBool, AtomicUsize, Ordering}}};
use axum::{body::Body, http::{Request, Response}};
use crate::state::AppState;

#[derive(Default)]
struct Cluster {
    calls: Mutex<Vec<String>>,
    replace: AtomicBool,
    metadata_reads: AtomicUsize,
    forbidden: AtomicBool,
    paginate: AtomicBool,
    large_manifest: AtomicBool,
    events_forbidden: AtomicBool,
    running_pod: AtomicBool,
}
fn scope() -> Scope { Scope { contexts: vec!["team/prod".into()], namespaces: vec!["payments".into()] } }
fn pod() -> Value { json!({"apiVersion":"v1","kind":"Pod","metadata":{"name":"api-0","namespace":"payments","uid":"pod-1","resourceVersion":"42","annotations":{"kubectl.kubernetes.io/last-applied-configuration":"hidden-annotation"}},"spec":{"containers":[{"name":"api","image":"registry/app:1","env":[{"name":"CUSTOM_VALUE","value":"hidden-env"},{"name":"DATABASE","valueFrom":{"secretKeyRef":{"name":"database","key":"password"}}}],"args":["hidden-command"]}],"nodeName":"worker-1"},"status":{"phase":"Pending","conditions":[{"type":"PodScheduled","status":"False","reason":"Unschedulable"}]}}) }
async fn setup() -> (Reader, Arc<Cluster>) {
    let mock = Arc::new(Cluster::default()); let cluster = mock.clone();
    let service = tower::service_fn(move |req: Request<kube::client::Body>| {
        let cluster = cluster.clone();
        async move {
            let path = req.uri().path(); let query = req.uri().query().unwrap_or_default();
            assert_eq!(req.method(), "GET", "AI must never write to Kubernetes");
            assert!(!["/exec", "/attach", "/proxy", "/portforward"].iter().any(|s| path.contains(s)));
            cluster.calls.lock().unwrap().push(req.uri().to_string());
            let metadata = req.headers().get("accept").and_then(|h| h.to_str().ok()).is_some_and(|h| h.contains("PartialObjectMetadata"));
            let mut status = 200;
            let value = if cluster.forbidden.load(Ordering::SeqCst) {
                status = 403; json!({"apiVersion":"v1","kind":"Status","status":"Failure","code":403,"reason":"Forbidden","message":"password=do-not-echo"})
            } else if path.ends_with("/pods") && !metadata {
                assert!(query.contains("limit=500"));
                if query.contains("labelSelector") { assert!(query.contains("labelSelector=app%3Dapi")); }
                let mut crash = pod();
                crash["metadata"] = json!({"name":"api-1","namespace":"payments","uid":"pod-2","creationTimestamp":"2026-01-01T00:00:00Z","labels":{"app":"api"}});
                crash["status"] = json!({"phase":"Running","containerStatuses":[{"name":"api","ready":false,"restartCount":7,"state":{"waiting":{"reason":"CrashLoopBackOff"}},"lastState":{"terminated":{"reason":"OOMKilled","exitCode":137,"finishedAt":jiff::Timestamp::now().to_string()}}}]});
                let mut healthy = pod();
                healthy["metadata"] = json!({"name":"api-2","namespace":"payments","uid":"pod-3","labels":{"app":"api"}});
                healthy["status"] = json!({"phase":"Running","conditions":[{"type":"Ready","status":"True"}],"containerStatuses":[{"name":"api","ready":true,"restartCount":0,"state":{"running":{}}}]});
                json!({"apiVersion":"v1","kind":"PodList","metadata":{"continue":""},"items":[pod(), crash, healthy]})
            } else if path.ends_with("/configmaps") {
                assert!(metadata, "ConfigMap values are never listed for change tracking");
                json!({"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadataList","metadata":{},"items":[{"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadata","metadata":{"name":"api-config","namespace":"payments","uid":"cm-1","creationTimestamp":"2020-01-01T00:00:00Z","managedFields":[{"manager":"kubectl","time":jiff::Timestamp::now().to_string()}]}}]})
            } else if path.ends_with("/pods/api-1") {
                json!({"apiVersion":"v1","kind":"Pod","metadata":{"name":"api-1","namespace":"payments","uid":"pod-2"},"spec":{"containers":[{"name":"api","image":"registry/app:2"}],"nodeName":"worker-2"},"status":{"phase":"Running"}})
            } else if path.ends_with("/pods") || path.ends_with("/secrets") {
                assert!(metadata, "Search must request metadata only");
                assert!(query.contains("limit=500"));
                let meta = if path.ends_with("/secrets") { json!({"name":"database","namespace":"payments","uid":"secret-1"}) } else { pod()["metadata"].clone() };
                json!({"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadataList","metadata":{"continue":if cluster.paginate.load(Ordering::SeqCst) {"next"} else {""}},"items":[{"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadata","metadata":meta}]})
            } else if path.ends_with("/secrets/database") {
                assert!(metadata, "AI must never request Secret values");
                json!({"apiVersion":"v1","kind":"Secret","metadata":{"name":"database","namespace":"payments","uid":"secret-1"},"data":{"password":"hidden-secret-body"}})
            } else if path.ends_with("/pods/api-0/log") {
                assert!(query.contains("limitBytes=16000") && query.contains("tailLines=150") && query.contains("sinceSeconds=3600"));
                assert!(!query.contains("follow=true"));
                return Ok::<_, Infallible>(Response::builder().header("content-type", "text/plain").body(Body::from("connection refused\nAuthorization: Bearer private-token\npassword=log-password\n")).unwrap());
            } else if path.ends_with("/pods/api-0") {
                let mut value = pod();
                if cluster.running_pod.load(Ordering::SeqCst) { value["status"]["containerStatuses"] = json!([{"name":"api","ready":false,"restartCount":2,"state":{"running":{}},"lastState":{"terminated":{"exitCode":1,"reason":"Error"}}}]); }
                if cluster.large_manifest.load(Ordering::SeqCst) {
                    value["status"]["conditions"][0]["message"] = json!("Insufficient cpu. ".repeat(380));
                }
                if metadata && cluster.metadata_reads.fetch_add(1, Ordering::SeqCst) > 0 && cluster.replace.load(Ordering::SeqCst) { value["metadata"]["uid"] = json!("replacement"); }
                if metadata { json!({"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadata","metadata":value["metadata"]}) } else { value }
            } else if path.ends_with("/events") && query.contains("reason%3DScalingReplicaSet") {
                json!({"apiVersion":"v1","kind":"EventList","metadata":{},"items":[{"apiVersion":"v1","kind":"Event","metadata":{"name":"scale","namespace":"payments"},"reason":"ScalingReplicaSet","lastTimestamp":jiff::Timestamp::now().to_string(),"message":"Scaled up replica set api-7d9f to 3","involvedObject":{"kind":"Deployment","name":"api","namespace":"payments","uid":"deploy-1"}}]})
            } else if path.ends_with("/events") && query.contains("type%3DWarning") {
                let now = jiff::Timestamp::now().to_string();
                let backoff = |name: &str, uid: &str, count: i64| json!({"apiVersion":"v1","kind":"Event","metadata":{"name":format!("{name}.1"),"namespace":"payments"},"type":"Warning","reason":"BackOff","count":count,"lastTimestamp":now,"message":"Back-off restarting failed container; token=private-event","involvedObject":{"kind":"Pod","name":name,"namespace":"payments","uid":uid}});
                json!({"apiVersion":"v1","kind":"EventList","metadata":{},"items":[
                    backoff("api-1", "pod-2", 40), backoff("api-1", "pod-2", 2),
                    {"apiVersion":"v1","kind":"Event","metadata":{"name":"old","namespace":"payments"},"type":"Warning","reason":"FailedMount","count":1,"lastTimestamp":"2020-01-01T00:00:00Z","message":"old","involvedObject":{"kind":"Pod","name":"api-0","namespace":"payments","uid":"pod-1"}},
                    {"apiVersion":"v1","kind":"Event","metadata":{"name":"sched","namespace":"payments"},"type":"Warning","reason":"FailedScheduling","count":3,"lastTimestamp":now,"message":"0/3 nodes are available","involvedObject":{"kind":"Pod","name":"api-0","namespace":"payments","uid":"pod-1"}}]})
            } else if path.ends_with("/deployments/api") {
                json!({"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"api","namespace":"payments","uid":"deploy-1","creationTimestamp":"2020-01-01T00:00:00Z"},"spec":{"replicas":3,"selector":{"matchLabels":{"app":"api"}},"template":{"metadata":{"labels":{"app":"api"}},"spec":{"containers":[{"name":"api","envFrom":[{"configMapRef":{"name":"api-config"}}]}]}}},"status":{"readyReplicas":1,"updatedReplicas":3}})
            } else if path.ends_with("/services") {
                json!({"apiVersion":"v1","kind":"ServiceList","metadata":{},"items":[
                    {"apiVersion":"v1","kind":"Service","metadata":{"name":"api-svc","namespace":"payments","uid":"svc-1"},"spec":{"type":"ClusterIP","selector":{"app":"api"},"ports":[{"port":80}]}},
                    {"apiVersion":"v1","kind":"Service","metadata":{"name":"other","namespace":"payments","uid":"svc-2"},"spec":{"selector":{"app":"other"}}}]})
            } else if path.ends_with("/ingresses") {
                json!({"apiVersion":"networking.k8s.io/v1","kind":"IngressList","metadata":{},"items":[{"apiVersion":"networking.k8s.io/v1","kind":"Ingress","metadata":{"name":"web","namespace":"payments","uid":"ing-1"},"spec":{"rules":[{"host":"pay.example","http":{"paths":[{"backend":{"service":{"name":"api-svc"}}}]}}]}}]})
            } else if path == "/api/v1/nodes/worker-1" {
                json!({"apiVersion":"v1","kind":"Node","metadata":{"name":"worker-1","uid":"node-1"},"spec":{},"status":{"conditions":[{"type":"Ready","status":"False"}]}})
            } else if ["/deployments", "/statefulsets", "/daemonsets", "/jobs", "/persistentvolumeclaims", "/replicasets"].iter().any(|p| path.ends_with(p)) {
                let items = if path.ends_with("/deployments") {
                    json!([{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"api","namespace":"payments","uid":"deploy-1","creationTimestamp":"2020-01-01T00:00:00Z"},"spec":{"replicas":3},"status":{"readyReplicas":1,"updatedReplicas":3}}])
                } else { json!([]) };
                json!({"apiVersion":"v1","kind":"List","metadata":{},"items":items})
            } else if path == "/api/v1/nodes" {
                json!({"apiVersion":"v1","kind":"NodeList","metadata":{},"items":[
                    {"apiVersion":"v1","kind":"Node","metadata":{"name":"worker-1","uid":"node-1","labels":{"topology.kubernetes.io/zone":"dc-a"}},"spec":{},"status":{"allocatable":{"cpu":"8","memory":"32Gi"},"conditions":[{"type":"Ready","status":"False"}]}},
                    {"apiVersion":"v1","kind":"Node","metadata":{"name":"worker-2","uid":"node-2","labels":{"topology.kubernetes.io/zone":"dc-a"}},"spec":{},"status":{"allocatable":{"cpu":"3500m","memory":"16Gi"},"conditions":[{"type":"Ready","status":"True"}]}},
                    {"apiVersion":"v1","kind":"Node","metadata":{"name":"worker-3","uid":"node-3","labels":{"topology.kubernetes.io/zone":"dc-b"}},"spec":{},"status":{"allocatable":{"cpu":"16","memory":"64Gi"},"conditions":[{"type":"Ready","status":"True"}]}}]})
            } else if path.ends_with("/events") {
                if cluster.events_forbidden.load(Ordering::SeqCst) {
                    return Ok(Response::builder().status(403).header("content-type", "application/json").body(Body::from(json!({"apiVersion":"v1","kind":"Status","status":"Failure","code":403,"reason":"Forbidden","message":"password=do-not-echo"}).to_string())).unwrap());
                }
                assert!(query.contains("involvedObject.uid%3Dpod-1"));
                json!({"apiVersion":"v1","kind":"EventList","metadata":{},"items":[{"apiVersion":"v1","kind":"Event","metadata":{"name":"event-1","namespace":"payments"},"involvedObject":{"uid":"pod-1"},"reason":"FailedScheduling","message":"Insufficient cpu; token=private-event"},{"apiVersion":"v1","kind":"Event","metadata":{"name":"event-other"},"involvedObject":{"uid":"wrong-uid"},"message":"wrong-object-event"}]})
            } else { panic!("Unexpected AI read: {path}"); };
            Ok(Response::builder().status(status).header("content-type", "application/json").body(Body::from(value.to_string())).unwrap())
        }
    });
    let state = AppState::for_test("team/prod", kube::Client::new(service, "payments")).await;
    (Reader::new(state, scope()), mock)
}
async fn search(reader: &mut Reader) -> Value { reader.execute("search_resources", r#"{"kind":"Pod","query":"api-0","exact":true}"#).await.unwrap() }

#[tokio::test]
async fn list_resources_returns_a_problem_first_table_without_manifest_values() {
    let (mut reader, cluster) = setup().await;
    let all = reader.execute("list_resources", r#"{"kind":"Pod","label_selector":"app=api"}"#).await.unwrap();
    let text = all.to_string();
    assert!(!text.contains("hidden-env") && !text.contains("hidden-command") && !text.contains("hidden-annotation"), "{text}");
    assert_eq!(all["total"], 3);
    assert_eq!(all["by_status"]["CrashLoopBackOff"], 1);
    assert_eq!(all["by_status"]["Running"], 1);
    let rows = all["rows"].as_array().unwrap();
    assert_eq!(rows[0]["name"], "api-1");
    assert_eq!(rows[0]["status"], "CrashLoopBackOff");
    assert_eq!(rows[0]["problem"], true);
    assert_eq!(rows[0]["restarts"], 7);
    assert!(rows[0]["last_restart"].as_str().unwrap().starts_with("OOMKilled"));
    assert_eq!(rows[2]["name"], "api-2");
    assert!(rows[2].get("problem").is_none());
    let id = rows[0]["resource_id"].as_str().unwrap();
    assert!(reader.public_sources().iter().any(|s| s["id"] == id && s["name"] == "api-1"));
    assert!(cluster.calls.lock().unwrap().iter().all(|c| c.starts_with("/api/v1/namespaces/payments/pods")));

    let problems = reader.execute("list_resources", r#"{"kind":"Pod","status":"problems","refresh":true}"#).await.unwrap();
    assert_eq!(problems["total"], 2);
    assert!(problems["rows"].as_array().unwrap().iter().all(|r| r["problem"] == true));
    let not_running = reader.execute("list_resources", r#"{"kind":"Pod","status":"!running","refresh":true}"#).await.unwrap();
    assert_eq!(not_running["total"], 2);

    for bad in [r#"{"kind":"Pod","label_selector":"app=api&watch=true"}"#, r#"{"kind":"Pod","namespace":"other"}"#, r#"{"kind":"Deployment","node":"worker-1"}"#, r#"{"kind":"Pod","sort_by":"cpu"}"#, r#"{"kind":"Pod","path":"/api"}"#] {
        assert!(reader.execute("list_resources", bad).await.is_err(), "{bad}");
    }
}

#[tokio::test]
async fn overview_tools_report_findings_and_grouped_warnings_with_references() {
    let (mut reader, _cluster) = setup().await;
    let problems = reader.execute("find_problems", "{}").await.unwrap();
    let rows = problems["problems"].as_array().unwrap();
    let text = problems.to_string();
    assert!(!text.contains("hidden-env") && !text.contains("hidden-command"));
    assert!(rows.iter().any(|r| r["kind"] == "Pod" && r["name"] == "api-1" && r["problem"] == "CrashLoopBackOff" && r["severity"] == "critical"));
    assert!(rows.iter().any(|r| r["kind"] == "Pod" && r["name"] == "api-1" && r["problem"] == "Frequent restarts"));
    assert!(rows.iter().any(|r| r["kind"] == "Deployment" && r["name"] == "api" && r["severity"] == "warning"));
    assert!(rows.iter().any(|r| r["kind"] == "Node" && r["problem"] == "Node NotReady"));
    assert!(!rows.iter().any(|r| r["name"] == "api-2"), "healthy Pods are not findings");
    assert_eq!(rows[0]["severity"], "critical");
    assert!(rows.iter().all(|r| r["resource_id"].is_string()));
    assert_eq!(problems["checked"]["Pod"], 3);

    let events = reader.execute("events_summary", r#"{"since_minutes":30}"#).await.unwrap();
    let groups = events["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 2, "old events drop out and repeats merge: {events}");
    assert_eq!(groups[0]["reason"], "BackOff");
    assert_eq!(groups[0]["count"], 42);
    assert_eq!(groups[0]["name"], "api-1");
    assert!(groups[0]["resource_id"].is_string());
    assert!(!events.to_string().contains("private-event"), "event messages are redacted");
    assert_eq!(events["by_reason"][0]["reason"], "BackOff");

    for bad in [r#"{"namespace":"other"}"#, r#"{"since_minutes":0,"reason":"a,b"}"#, r#"{"kind":"Pod,uid=1"}"#] {
        assert!(reader.execute("events_summary", bad).await.is_err(), "{bad}");
    }
    assert!(reader.execute("find_problems", r#"{"namespace":"other"}"#).await.is_err());
}

#[tokio::test]
async fn related_resources_trace_routes_and_inspect_many_returns_fact_cards() {
    let (mut reader, _cluster) = setup().await;
    let problems = reader.execute("find_problems", "{}").await.unwrap();
    let deploy = problems["problems"].as_array().unwrap().iter().find(|r| r["kind"] == "Deployment").unwrap()["resource_id"].as_str().unwrap().to_string();
    let related = reader.execute("related_resources", &json!({"resource_id":deploy}).to_string()).await.unwrap();
    let rows = related["related"].as_array().unwrap();
    assert!(rows.iter().any(|r| r["relation"] == "selected Pod" && r["name"] == "api-1" && r["problem"] == true), "{related}");
    assert!(rows.iter().any(|r| r["relation"] == "selected Pods summary" && r["total"] == 3));
    assert!(rows.iter().any(|r| r["kind"] == "Service" && r["name"] == "api-svc" && r["resource_id"].is_string()));
    assert!(!rows.iter().any(|r| r["name"] == "other"), "a Service selecting other Pods is not related");
    assert!(rows.iter().any(|r| r["kind"] == "Ingress" && r["name"] == "web"));
    assert_eq!(related["referenced_names"]["ConfigMap"][0], "api-config");

    let pod = reader.execute("search_resources", r#"{"kind":"Pod","query":"api-0","exact":true}"#).await.unwrap()["matches"][0]["id"].as_str().unwrap().to_string();
    let pod_related = reader.execute("related_resources", &json!({"resource_id":pod}).to_string()).await.unwrap();
    assert!(pod_related["related"].as_array().unwrap().iter().any(|r| r["kind"] == "Node" && r["name"] == "worker-1" && r["problem"] == true));
    assert_eq!(pod_related["referenced_names"]["Secret (names only)"][0], "database");
    assert!(!pod_related.to_string().contains("hidden-env"));

    let many = reader.execute("inspect_many", &json!({"resource_ids":[pod, deploy]}).to_string()).await.unwrap();
    let sections = many["sections"].as_array().unwrap();
    assert_eq!(sections.len(), 2);
    let pod_card = &sections[0]["result"];
    assert!(pod_card["snapshot"].as_str().unwrap().contains("PodScheduled=False Unschedulable"), "{many}");
    assert!(pod_card["facts"]["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap().starts_with("FailedScheduling")));
    assert!(pod_card["evidence_id"].is_string(), "fact cards are citable snapshots");
    assert!(!many.to_string().contains("hidden-env") && !many.to_string().contains("private-event"));
    assert!(reader.execute("inspect_many", r#"{"resource_ids":[]}"#).await.is_err());
    assert!(reader.execute("inspect_many", r#"{"resource_ids":["R999"]}"#).await.is_err());
}

#[tokio::test]
async fn query_cluster_computes_exact_totals_and_only_reads() {
    let (mut reader, _cluster) = setup().await;
    let cores = reader.execute("query_cluster", r#"{"sql":"SELECT l.value AS dc, count(*) AS nodes, sum(n.cpu_allocatable_m) / 1000.0 AS cores, sum(n.memory_allocatable_bytes) / 1073741824 AS gib FROM nodes n JOIN node_labels l ON l.context = n.context AND l.node = n.name AND l.key = 'topology.kubernetes.io/zone' GROUP BY 1 ORDER BY 1"}"#).await.unwrap();
    assert_eq!(cores["columns"], json!(["dc", "nodes", "cores", "gib"]));
    assert_eq!(cores["rows"], json!([["dc-a", 2, 11.5, 48], ["dc-b", 1, 16.0, 64]]), "{cores}");
    assert_eq!(cores["query_id"], "Q1");
    assert_eq!(cores["coverage"]["Node"]["complete"], true);

    let pods = reader.execute("query_cluster", r#"{"sql":"select n.name, n.pods, (select sum(restarts) from pods) as restarts from nodes n where n.name = 'worker-1'"}"#).await.unwrap();
    assert_eq!(pods["rows"], json!([["worker-1", 3, 7]]), "{pods}");
    assert_eq!(pods["query_id"], "Q2");
    assert!(!pods.to_string().contains("hidden-env"));

    for bad in [
        r#"{"sql":"DELETE FROM pods"}"#,
        r#"{"sql":"select * from pods; drop table pods"}"#,
        r#"{"sql":"PRAGMA table_info(pods)"}"#,
        r#"{"sql":"select 1"}"#,
        r#"{"sql":"select load_extension('/tmp/x') from pods"}"#,
        r#"{"sql":"with recursive r(n) as (select 1 union all select n + 1 from r) select count(*) from r, pods"}"#,
        r#"{"sql":"select * from nodes","path":"/x"}"#,
    ] {
        assert!(reader.execute("query_cluster", bad).await.is_err(), "{bad}");
    }
}

#[tokio::test]
async fn recent_changes_and_compare_explain_what_moved() {
    let (mut reader, _cluster) = setup().await;
    let changes = reader.execute("recent_changes", r#"{"since_minutes":30}"#).await.unwrap();
    let rows = changes["changes"].as_array().unwrap();
    assert!(rows.iter().any(|r| r["kind"] == "ConfigMap" && r["name"] == "api-config" && r["change"] == "Updated"), "{changes}");
    assert!(rows.iter().any(|r| r["change"] == "Scaled" && r["name"] == "api" && r["resource_id"].is_string()));
    assert!(rows.iter().any(|r| r["kind"] == "Pod" && r["name"] == "api-1" && r["detail"].as_str().unwrap().contains("OOMKilled exit 137")));
    assert!(!rows.iter().any(|r| r["name"] == "database"), "a Secret untouched for years is not a change");

    let list = reader.execute("list_resources", r#"{"kind":"Pod","sort_by":"name"}"#).await.unwrap();
    let ids: Vec<String> = list["rows"].as_array().unwrap().iter().filter(|r| r["name"] == "api-0" || r["name"] == "api-1").map(|r| r["resource_id"].as_str().unwrap().to_string()).collect();
    let diff = reader.execute("compare_resources", &json!({"resource_ids":ids}).to_string()).await.unwrap();
    let text = diff["snapshot"].as_str().unwrap();
    assert_eq!(diff["identical"], false);
    assert!(text.contains("-  - image: registry/app:1") || text.contains("registry/app:1"), "{text}");
    assert!(text.contains("+") && text.contains("registry/app:2"));
    assert!(!text.contains("hidden-env") && !text.contains("resourceVersion"));
    assert!(diff["evidence_id"].is_string());
    assert!(reader.execute("compare_resources", &json!({"resource_ids":[ids[0], ids[0]]}).to_string()).await.is_err());
}

#[tokio::test]
async fn forbidden_tools_arguments_and_scope_escape_make_zero_requests() {
    let (mut reader, mock) = setup().await;
    for (name, args) in [
        ("exec", r#"{"command":"kubectl delete pod api-0"}"#),
        ("apply", "{}"), ("http_request", r#"{"method":"GET","path":"/pods/api-0/exec"}"#),
        ("search_resources", r#"{"kind":"Pod","query":"api","context":"other-prod"}"#),
        ("search_resources", r#"{"kind":"Pod","query":"api","namespace":"other"}"#),
        ("search_resources", r#"{"kind":"pods/api-0/exec","query":""}"#),
        ("search_resources", r#"{"kind":"Pod","query":"api","namespace":"../payments"}"#),
        ("read_resource", r#"{"resource_id":"R1","ctx":"team/prod","name":"api-0"}"#),
        ("read_resource", r#"{"resource_id":"R1"}"#),
        ("get_logs", r#"{"resource_id":"R1","container":"api","follow":true}"#),
    ] { assert!(reader.execute(name, args).await.is_err(), "{name}: {args}"); }
    assert!(mock.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn reads_preserve_identity_status_and_references_while_removing_sensitive_values() {
    let (mut reader, mock) = setup().await;
    let result = search(&mut reader).await;
    assert_eq!(result["matches"][0]["ctx"], "team/prod");
    assert_eq!(result["matches"][0]["ns"], "payments");
    let result = reader.execute("read_resource", r#"{"resource_id":"R1"}"#).await.unwrap();
    let yaml = result["yaml"].as_str().unwrap();
    for retained in ["Unschedulable", "worker-1", "registry/app:1", "secretKeyRef", "database", "resourceVersion"] { assert!(yaml.contains(retained), "{retained}"); }
    for hidden in ["hidden-env", "hidden-command", "hidden-annotation"] { assert!(!yaml.contains(hidden), "{hidden}"); }
    assert!(mock.calls.lock().unwrap().iter().all(|p| p.starts_with("/api/v1/namespaces/payments/")));
}

#[tokio::test]
async fn secret_values_are_not_requested_or_forwarded_even_if_the_server_returns_them() {
    let (mut reader, _) = setup().await;
    reader.execute("search_resources", r#"{"kind":"Secret","query":"database"}"#).await.unwrap();
    let result = reader.execute("read_resource", r#"{"resource_id":"R1"}"#).await.unwrap().to_string();
    assert!(result.contains("database")); assert!(!result.contains("hidden-secret-body"));
}

#[tokio::test]
async fn events_are_uid_scoped_and_previous_logs_are_bounded_and_redacted() {
    let (mut reader, _) = setup().await; search(&mut reader).await;
    let events = reader.execute("get_events", r#"{"resource_id":"R1"}"#).await.unwrap().to_string();
    assert!(events.contains("FailedScheduling")); assert!(!events.contains("private-event") && !events.contains("wrong-object-event"));
    let logs = reader.execute("get_logs", r#"{"resource_id":"R1","container":"api","previous":true}"#).await.unwrap().to_string();
    assert!(logs.contains("connection refused")); assert!(!logs.contains("private-token") && !logs.contains("log-password"));
}

#[tokio::test]
async fn replaced_pod_logs_are_discarded() {
    let (mut reader, mock) = setup().await; search(&mut reader).await;
    mock.replace.store(true, Ordering::SeqCst);
    let error = reader.execute("get_logs", r#"{"resource_id":"R1","container":"api","previous":true}"#).await.unwrap_err();
    assert!(error.to_string().contains("Pod changed"));
}

#[tokio::test]
async fn inspection_keeps_available_evidence_when_events_are_forbidden_and_cites_exact_logs() {
    let (mut reader, mock) = setup().await;
    mock.running_pod.store(true, Ordering::SeqCst);
    mock.events_forbidden.store(true, Ordering::SeqCst);
    search(&mut reader).await;
    let bundle = reader.execute("inspect_resource", r#"{"resource_id":"R1"}"#).await.unwrap();
    assert_eq!(bundle["partial"], true);
    let text = bundle.to_string();
    assert!(text.contains("connection refused") && text.contains("403") && text.contains("Unschedulable"));
    for secret in ["do-not-echo", "hidden-env", "hidden-command", "log-password", "private-token"] { assert!(!text.contains(secret)); }
    assert_eq!(reader.evidence().len(), 4, "YAML, status and two logs must survive an Event failure");
    let logs = reader.evidence().iter().find(|e| e.title.starts_with("Previous")).unwrap();
    let id = logs.id.clone(); let original = logs.text.clone();
    let before = mock.calls.lock().unwrap().len();
    let value = reader.execute("read_evidence", &json!({"evidence_id":id,"start_line":1,"line_count":1}).to_string()).await.unwrap();
    assert!(value["text"].as_str().unwrap().starts_with("1 | connection refused"));
    assert!(original.contains("connection refused"));
    assert_eq!(mock.calls.lock().unwrap().len(), before, "Evidence retrieval must never read Kubernetes");
    for args in [json!({"evidence_id":"E999"}), json!({"evidence_id":id,"start_line":0}), json!({"evidence_id":id,"path":"/exec"})] {
        assert!(reader.execute("read_evidence", &args.to_string()).await.is_err());
    }
}

#[tokio::test]
async fn cache_reuses_snapshot_ids_but_explicit_refresh_rechecks_uid() {
    let (mut reader, mock) = setup().await; search(&mut reader).await;
    let first = reader.execute("read_resource", r#"{"resource_id":"R1"}"#).await.unwrap();
    let before = mock.calls.lock().unwrap().len();
    let second = reader.execute("read_resource", "{ \"resource_id\": \"R1\" }").await.unwrap();
    assert_eq!(second["cached"], true); assert_eq!(first["evidence_id"], second["evidence_id"]);
    assert_eq!(mock.calls.lock().unwrap().len(), before);
    let fresh = reader.execute("read_resource", r#"{"resource_id":"R1","refresh":true}"#).await.unwrap();
    assert_ne!(fresh["evidence_id"], first["evidence_id"]);
    assert_eq!(reader.evidence().len(), 2);
    assert_eq!(mock.calls.lock().unwrap().len(), before + 1);
    let cached_fresh = reader.execute("read_resource", r#"{"resource_id":"R1"}"#).await.unwrap();
    assert_eq!(cached_fresh["evidence_id"], fresh["evidence_id"], "A refresh replaces the cached snapshot");
    for args in [r#"{"resource_id":"R1","refresh":"yes"}"#, r#"{"resource_id":"R1","path":"/exec"}"#, r#"["R1",false]"#] {
        assert!(reader.execute("read_resource", args).await.is_err());
    }
}

#[tokio::test]
async fn scan_limits_and_rbac_errors_are_reported_not_treated_as_absence() {
    let (mut reader, mock) = setup().await;
    mock.paginate.store(true, Ordering::SeqCst);
    let result = search(&mut reader).await;
    assert_eq!(result["truncated"], true); assert_eq!(mock.calls.lock().unwrap().len(), 2);
    mock.forbidden.store(true, Ordering::SeqCst);
    let result = search(&mut reader).await;
    assert!(result["errors"][0]["error"].as_str().unwrap().contains("403"));
    assert!(!result.to_string().contains("do-not-echo"));
}

#[test]
fn redaction_covers_nested_manifest_values_headers_urls_and_multiline_keys() {
    let text = "ok Bearer abc.def Basic dXNlcjpwYXNz password=one api_key: 'two words' https://user:pass@host/db eyJabc.abcdefgh.signature\n-----BEGIN RSA PRIVATE KEY-----\nprivate material\n-----END RSA PRIVATE KEY-----";
    let clean = redact_text(text);
    assert!(!redact_text("prefix\n-----BEGIN PRIVATE KEY-----\npartial-key-without-end").contains("partial-key-without-end"));
    for secret in ["abc.def", "dXNlcjpwYXNz", "one", "two words", "user:pass", "eyJabc", "private material"] { assert!(!clean.contains(secret), "{clean}"); }
    let mut cm = json!({"data":{"config":"hidden"},"spec":{"auth":{"clientSecret":"hidden","passwordRef":"hidden"},"httpGet":{"httpHeaders":[{"name":"X-Custom","value":"hidden"}]}}});
    sanitize_manifest(&mut cm); assert!(!cm.to_string().contains("hidden")); assert!(cm["data"].get("config").is_some());
    assert_eq!(clip("ЯЯЯ", 3), "Я\n[truncated]");
}

#[test]
fn scope_and_resource_identity_are_bounded() {
    let mut s = scope(); s.validate().unwrap();
    s.contexts.clear(); assert!(s.validate().is_err());
    s.contexts = (0..9).map(|i| format!("c{i}")).collect(); assert!(s.validate().is_err());
    for n in ["..", ".", "a/b", "a?exec=true", "a,b", "a\n"] { assert!(!valid_name(n)); }
    assert!(scope().allows("team/prod", None)); assert!(!scope().allows("team/prod", Some("other")));
    assert_eq!(definitions().as_array().unwrap().len(), 14);
}

#[tokio::test]
async fn chat_runs_a_real_tool_loop_with_fake_provider_and_read_only_cluster() {
    use axum::{routing::post, Json, Router};
    use futures::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message as WireMessage;
    let (reader, cluster) = setup().await;
    let stage = Arc::new(AtomicUsize::new(0)); let count = stage.clone();
    let provider = Router::new().route("/v1/chat/completions", post(move |headers: axum::http::HeaderMap, Json(body): Json<Value>| {
        let step = count.fetch_add(1, Ordering::SeqCst);
        async move {
            assert_eq!(headers["authorization"], "Bearer session-key");
            assert_eq!(body["model"], "fixture-model");
            assert_eq!(body["max_tokens"], 2048, "Concise style must not lower the hard generation ceiling and cut off answers earlier");
            assert_eq!(body["tools"].as_array().unwrap().len(), 15);
            let text = body.to_string();
            for secret in ["hidden-env", "hidden-command", "hidden-annotation", "private-token", "private-event", "log-password", "session-key"] { assert!(!text.contains(secret), "Leaked {secret}"); }
            let tool = |id: &str, name: &str, args: &str| json!({"id":id,"type":"function","function":{"name":name,"arguments":args}});
            let calls = match step {
                0 => vec![tool("c0", "exec", r#"{"command":"kubectl delete pod api-0"}"#)],
                1 => { assert!(text.contains("Tool is not allowed")); vec![tool("c1", "search_resources", r#"{"kind":"Pod","query":"api-0","exact":true}"#)] },
                2 => { assert!(text.contains("pod-1")); vec![tool("c2", "read_resource", r#"{"resource_id":"R1"}"#)] },
                3 => { assert!(text.contains("Unschedulable")); vec![tool("c3", "get_events", r#"{"resource_id":"R1"}"#), tool("c4", "get_logs", r#"{"resource_id":"R1","container":"api","previous":true}"#)] },
                4 => { assert!(text.contains("FailedScheduling") && text.contains("connection refused")); vec![] },
                _ => panic!("Unexpected extra model request"),
            };
            Json(if calls.is_empty() { json!({"choices":[{"message":{"role":"assistant","content":"Pod api-0: insufficient CPU [R1]."},"finish_reason":"stop"}]}) }
                else { json!({"choices":[{"message":{"role":"assistant","content":null,"tool_calls":calls},"finish_reason":"tool_calls"}]}) })
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let provider_addr = listener.local_addr().unwrap();
    let model_task = tokio::spawn(async move { axum::serve(listener, provider).await.unwrap(); });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let app_addr = listener.local_addr().unwrap(); let app = super::super::router(reader.state);
    let app_task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    assert!(tokio_tungstenite::connect_async(format!("ws://{app_addr}/api/ai/chat")).await.is_err(), "Chat must require the local application token");
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{app_addr}/api/ai/chat?token=test-token")).await.unwrap();
    socket.send(WireMessage::Text(json!({"config":{"base_url":format!("http://{provider_addr}/v1"),"model":"fixture-model","api_key":"session-key"},"scope":scope(),"message":"Почему api-0 не работает?","history":[]}).to_string().into())).await.unwrap();
    let frames = tokio::time::timeout(Duration::from_secs(10), async {
        let mut frames = Vec::new();
        while let Some(Ok(WireMessage::Text(t))) = socket.next().await {
            let v: Value = serde_json::from_str(&t).unwrap();
            let done = v["type"] == "done";
            assert_ne!(v["type"], "error", "{v}"); frames.push(v); if done { break; }
        }
        frames
    }).await.unwrap();
    assert!(frames.iter().any(|f| f["type"] == "answer" && f["text"].as_str().unwrap().contains("[R1]")));
    assert_eq!(stage.load(Ordering::SeqCst), 5);
    assert!(frames.iter().any(|f| f["type"] == "tool" && f["name"] == "exec" && f["state"] == "error"));
    assert!(!cluster.calls.lock().unwrap().is_empty());
    socket.close(None).await.ok(); app_task.abort(); model_task.abort();
}

#[tokio::test]
async fn closing_chat_cancels_work_and_releases_capacity_without_kubernetes_reads() {
    use axum::{routing::post, Json, Router};
    use futures::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message as WireMessage;
    let (reader, cluster) = setup().await;
    let state = reader.state.clone();
    let started = Arc::new(tokio::sync::Notify::new()); let signal = started.clone();
    let provider = Router::new().route("/v1/chat/completions", post(move || {
        let signal = signal.clone();
        async move {
            signal.notify_one();
            tokio::time::sleep(Duration::from_secs(60)).await;
            Json(json!({"choices":[{"message":{"content":"Too late"}}]}))
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let provider_addr = listener.local_addr().unwrap();
    let model_task = tokio::spawn(async move { axum::serve(listener, provider).await.unwrap(); });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let app_addr = listener.local_addr().unwrap(); let app = super::super::router(reader.state);
    let app_task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let url = format!("ws://{app_addr}/api/ai/chat?token=test-token");
    let request = json!({"config":{"base_url":format!("http://{provider_addr}/v1"),"model":"fixture-model"},"scope":scope(),"message":"Read Pod api-0","history":[]}).to_string();
    let mut sockets = Vec::new();
    for _ in 0..2 {
        let (mut socket, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        socket.send(WireMessage::Text(request.clone().into())).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), started.notified()).await.unwrap();
        sockets.push(socket);
    }
    assert_eq!(state.ai_slots.available_permits(), 0);
    let (mut rejected, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
    rejected.send(WireMessage::Text(request.into())).await.unwrap();
    let error = tokio::time::timeout(Duration::from_secs(5), rejected.next()).await.unwrap().unwrap().unwrap();
    assert!(error.to_text().unwrap().contains("выполняются два запроса AI"));
    for socket in &mut sockets { socket.close(None).await.unwrap(); }
    tokio::time::timeout(Duration::from_secs(5), async {
        while state.ai_slots.available_permits() != 2 { tokio::time::sleep(Duration::from_millis(10)).await; }
    }).await.unwrap();
    assert!(cluster.calls.lock().unwrap().is_empty());
    app_task.abort(); model_task.abort();
}

#[tokio::test]
async fn streamed_answers_send_drafts_plans_and_skip_plan_steps_from_the_budget() {
    use axum::{http::header, routing::post, Json, Router};
    use futures::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message as WireMessage;

    let (reader, _cluster) = setup().await;
    let stage = Arc::new(AtomicUsize::new(0));
    let count = stage.clone();
    let sse = |events: Vec<Value>| {
        let mut body: String = events.iter().map(|e| format!("data: {e}\n\n")).collect();
        body.push_str("data: [DONE]\n\n");
        ([(header::CONTENT_TYPE, "text/event-stream")], body)
    };
    let provider = Router::new().route("/v1/chat/completions", post(move |Json(body): Json<Value>| {
        let step = count.fetch_add(1, Ordering::SeqCst);
        async move {
            assert_eq!(body["stream"], true);
            let system = body["messages"][0]["content"].as_str().unwrap();
            assert!(system.contains("<team_knowledge>") && system.contains("dc-a is Moscow") && !system.contains("hunter2"), "team knowledge reaches the model, redacted");
            assert!(body["tools"].as_array().unwrap().iter().any(|t| t["function"]["name"] == "update_plan"));
            match step {
                0 => sse(vec![
                    json!({"choices":[{"delta":{"content":"Let me check."}}]}),
                    json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"p1","function":{"name":"update_plan","arguments":"{\"steps\":[{\"step\":\"Найти проблемные Pod\",\"status\":\"in_progress\"},{\"step\":\"Объяснить причину\",\"status\":\"pending\"}]}"}}]}}]}),
                    json!({"choices":[{"delta":{"tool_calls":[{"index":1,"id":"l1","function":{"name":"list_resources","arguments":"{\"kind\":\"Pod\",\"status\":\"problems\"}"}}]},"finish_reason":"tool_calls"}]}),
                ]),
                _ => {
                    let text = "| Pod | Status |\n|---|---|\n| api-1 | CrashLoopBackOff [R1] |\n";
                    let chunks: Vec<Value> = text.as_bytes().chunks(12).map(|c| json!({"choices":[{"delta":{"content":String::from_utf8_lossy(c)}}]})).collect();
                    let mut events = chunks;
                    events.push(json!({"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":900,"completion_tokens":30}}));
                    sse(events)
                }
            }
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let provider_addr = listener.local_addr().unwrap();
    let model_task = tokio::spawn(async move { axum::serve(listener, provider).await.unwrap(); });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let app_addr = listener.local_addr().unwrap();
    let app = super::super::router(reader.state);
    let app_task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{app_addr}/api/ai/chat?token=test-token")).await.unwrap();
    socket.send(WireMessage::Text(json!({"config":{"base_url":format!("http://{provider_addr}/v1"),"model":"stream-model","options":{"context_tokens":16384,"thinking":"server","knowledge":"DC = topology.kubernetes.io/zone; dc-a is Moscow\npassword=hunter2"}},"scope":scope(),"message":"Что сломано в payments?"}).to_string().into())).await.unwrap();
    let frames = tokio::time::timeout(Duration::from_secs(15), async {
        let mut frames = Vec::new();
        while let Some(Ok(WireMessage::Text(text))) = socket.next().await {
            let frame: Value = serde_json::from_str(&text).unwrap();
            let done = frame["type"] == "done" || frame["type"] == "error";
            frames.push(frame);
            if done { break; }
        }
        frames
    }).await.unwrap();
    socket.close(None).await.ok(); app_task.abort(); model_task.abort();
    assert!(!frames.iter().any(|f| f["type"] == "error"), "{frames:?}");
    let budget = frames.iter().find(|f| f["type"] == "budget").unwrap();
    assert_eq!(budget["time_ms"], 300_000);
    let plan = frames.iter().find(|f| f["type"] == "plan").unwrap();
    assert_eq!(plan["steps"][0]["status"], "in_progress");
    assert_eq!(plan["steps"][1]["step"], "Объяснить причину");
    let steps: Vec<_> = frames.iter().filter(|f| f["type"] == "tool" && f["state"] != "running").collect();
    assert_eq!(steps.len(), 1);
    assert_eq!(steps[0]["name"], "list_resources");
    let drafts: Vec<&str> = frames.iter().filter(|f| f["type"] == "draft").map(|f| f["text"].as_str().unwrap()).collect();
    let answer = frames.iter().find(|f| f["type"] == "answer").unwrap();
    let streamed: Vec<&&str> = drafts.iter().filter(|d| !d.is_empty()).collect();
    assert!(!streamed.is_empty(), "{frames:?}");
    assert!(streamed.iter().all(|d| answer["text"].as_str().unwrap().starts_with(**d)), "drafts are prefixes of the answer: {drafts:?}");
    assert!(!drafts.iter().any(|d| d.contains("Let me check")) || drafts.contains(&""), "text before tool calls is withdrawn");
    assert!(answer["text"].as_str().unwrap().contains("CrashLoopBackOff [R1]"));
    let stats = frames.iter().rev().find(|f| f["type"] == "stats").unwrap();
    assert_eq!(stats["stats"]["usage_available"], true);
    assert_eq!(stats["stats"]["tool_calls"], 1);
}

#[derive(Clone, Copy)]
enum InvestigationLimit { Rounds, Calls, Repeated, LargeContextCalls }

async fn chat_finishes_with_strict_qwen_template(limit: InvestigationLimit) {
    use axum::{http::StatusCode, routing::post, Json, Router};
    use futures::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message as WireMessage;

    let (reader, cluster) = setup().await;
    cluster.large_manifest.store(false, Ordering::SeqCst);
    let stage = Arc::new(AtomicUsize::new(0));
    let count = stage.clone();
    let provider = Router::new().route("/v1/chat/completions", post(move |Json(body): Json<Value>| {
        let step = count.fetch_add(1, Ordering::SeqCst);
        async move {
            let messages = body["messages"].as_array().unwrap();
            if messages.iter().skip(1).any(|m| m["role"] == "system") {
                return (StatusCode::BAD_REQUEST, Json(json!({"error":{"message":"System message must be at the beginning.","type":"BadRequestError","code":400}})));
            }
            assert_eq!(messages[0]["role"], "system");
            assert!(messages[0]["content"].as_str().unwrap().contains("You cannot execute commands, change resources, or request arbitrary URLs."));
            assert!(messages[0]["content"].as_str().unwrap().contains("Fixed scope:"));
            assert!(messages[0]["content"].as_str().unwrap().contains("team/prod"));
            let mut pending = std::collections::HashSet::new();
            for message in messages {
                if let Some(calls) = message["tool_calls"].as_array() {
                    assert!(pending.is_empty());
                    for call in calls { assert!(pending.insert(call["id"].as_str().unwrap())); }
                } else if message["role"] == "tool" {
                    assert!(pending.remove(message["tool_call_id"].as_str().unwrap()));
                } else { assert!(pending.is_empty()); }
            }
            assert!(pending.is_empty());
            if body["tool_choice"] == "none" {
                assert!(messages[0]["content"].as_str().unwrap().contains("Investigation limit reached"));
                assert!(body.to_string().contains("Unschedulable"));
                return (StatusCode::OK, Json(json!({"choices":[{"message":{"role":"assistant","content":"Pod api-0: insufficient CPU [R1]. Investigation was limited."},"finish_reason":"stop"}]})));
            }
            assert!(step < 13, "Investigation must be bounded");
            let batch = if step == 0 { 1 } else { match limit {
                InvestigationLimit::Rounds => 1,
                InvestigationLimit::LargeContextCalls => 12,
                _ => 4,
            }};
            let calls: Vec<_> = (0..batch).map(|i| json!({"id":format!("call-{step}-{i}"),"type":"function","function":{
                "name":if step == 0 { "search_resources" } else { "read_resource" },
                "arguments":if step == 0 { r#"{"kind":"Pod","query":"api-0","exact":true}"# } else if matches!(limit, InvestigationLimit::Repeated) { r#"{"resource_id":"R1"}"# } else { r#"{"resource_id":"R1","refresh":true}"# },
            }})).collect();
            (StatusCode::OK, Json(json!({"choices":[{"message":{"role":"assistant","content":null,"tool_calls":calls},"finish_reason":"tool_calls"}]})))
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let provider_addr = listener.local_addr().unwrap();
    let model_task = tokio::spawn(async move { axum::serve(listener, provider).await.unwrap(); });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let app_addr = listener.local_addr().unwrap();
    let app = super::super::router(reader.state);
    let app_task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{app_addr}/api/ai/chat?token=test-token")).await.unwrap();
    let config = if matches!(limit, InvestigationLimit::LargeContextCalls) {
        json!({"base_url":format!("http://{provider_addr}/v1"),"model":"qwen-fixture","options":{"context_tokens":131072,"thinking":"server"}})
    } else { json!({"base_url":format!("http://{provider_addr}/v1"),"model":"qwen-fixture"}) };
    socket.send(WireMessage::Text(json!({"config":config,"scope":scope(),"message":"Проверь Pod api-0","history":[{"role":"user","content":"Почему Pod не работает?"},{"role":"assistant","content":"Проверим состояние."}]}).to_string().into())).await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(15), async {
        let mut frames = Vec::new();
        while let Some(Ok(WireMessage::Text(text))) = socket.next().await {
            let frame: Value = serde_json::from_str(&text).unwrap();
            let done = frame["type"] == "done" || frame["type"] == "error";
            frames.push(frame);
            if done { break; }
        }
        frames
    }).await;
    socket.close(None).await.ok(); app_task.abort(); model_task.abort();
    let frames = result.unwrap();
    assert!(!frames.iter().any(|f| f["type"] == "error"), "{frames:?}");
    assert!(frames.iter().any(|f| f["type"] == "answer" && f["limited"] == true && f["text"].as_str().unwrap().contains("[R1]")));
    assert_eq!(frames.last().unwrap()["type"], "done");
    let (requests, tools, reason) = match limit { InvestigationLimit::Rounds => (13, 12, "лимит раундов расследования (12)"), InvestigationLimit::Calls => (8, 25, "лимит вызовов инструментов (24)"), InvestigationLimit::Repeated => (5, 13, "Повторные чтения не дали новых данных"), InvestigationLimit::LargeContextCalls => (8, 73, "лимит вызовов инструментов (64)") };
    assert_eq!(stage.load(Ordering::SeqCst), requests);
    assert_eq!(frames.iter().filter(|f| f["type"] == "tool" && f["state"] != "running").count(), tools);
    assert!(frames.iter().any(|f| f["type"] == "answer" && f["limit_reason"].as_str().unwrap().contains(reason)));
    let reads = frames.iter().filter(|f| f["type"] == "tool" && f["state"] == "running").count();
    assert!(reads <= if matches!(limit, InvestigationLimit::LargeContextCalls) { 64 } else { 24 });
    assert!(!frames.iter().any(|f| f["type"] == "tool" && f["state"] == "error"));
    if matches!(limit, InvestigationLimit::LargeContextCalls) {
        assert_eq!(reads, 64, "A 128K window must read well past the 16K budget of 24");
    }
    if matches!(limit, InvestigationLimit::Calls | InvestigationLimit::LargeContextCalls) {
        assert!(reads > 12, "The enlarged budget must allow additional reads");
        assert!(frames.iter().any(|f| f["type"] == "tool" && f["state"] == "skipped" && f["reason"].as_str().unwrap().contains(reason)));
    }
    assert!(!cluster.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn qwen_finishes_after_round_limit() { chat_finishes_with_strict_qwen_template(InvestigationLimit::Rounds).await; }
#[tokio::test]
async fn qwen_finishes_after_tool_call_limit() { chat_finishes_with_strict_qwen_template(InvestigationLimit::Calls).await; }
#[tokio::test]
async fn qwen_stops_repeated_reads_without_polling_the_cluster_again() { chat_finishes_with_strict_qwen_template(InvestigationLimit::Repeated).await; }
#[tokio::test]
async fn large_context_window_raises_the_tool_budget() { chat_finishes_with_strict_qwen_template(InvestigationLimit::LargeContextCalls).await; }

#[tokio::test]
async fn failed_model_request_resumes_exact_evidence_without_repeating_cluster_reads() {
    use axum::{http::StatusCode, routing::post, Json, Router};
    use futures::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message as WireMessage;
    let (reader, cluster) = setup().await;
    let stage = Arc::new(AtomicUsize::new(0)); let count = stage.clone();
    let provider = Router::new().route("/v1/chat/completions", post(move |Json(body): Json<Value>| {
        let step = count.fetch_add(1, Ordering::SeqCst);
        async move {
            assert!(body["messages"].as_array().unwrap().iter().skip(1).all(|m| m["role"] != "system"));
            if step == 2 { return (StatusCode::BAD_REQUEST, Json(json!({"error":{"message":"Temporary fixture failure"}}))); }
            let call = match step {
                0 => Some(("search_resources", r#"{"kind":"Pod","query":"api-0","exact":true}"#)),
                1 => Some(("inspect_resource", r#"{"resource_id":"R1"}"#)),
                3 => { assert!(body.to_string().contains("FailedScheduling") && body.to_string().contains("E1")); None },
                _ => panic!("Unexpected repeated model request: {step}"),
            };
            let message = if let Some((name, arguments)) = call { json!({"content":null,"tool_calls":[{"id":format!("c{step}"),"type":"function","function":{"name":name,"arguments":arguments}}]}) }
                else { json!({"content":"Pod api-0: insufficient CPU [E1]."}) };
            (StatusCode::OK, Json(json!({"choices":[{"message":message,"finish_reason":"stop"}],"usage":{"prompt_tokens":400,"completion_tokens":50}})))
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap(); let provider_addr = listener.local_addr().unwrap();
    let model_task = tokio::spawn(async move { axum::serve(listener, provider).await.unwrap(); });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap(); let app_addr = listener.local_addr().unwrap();
    let app = super::super::router(reader.state);
    let app_task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let url = format!("ws://{app_addr}/api/ai/chat?token=test-token");
    let mut request = json!({"config":{"base_url":format!("http://{provider_addr}/v1"),"model":"qwen"},"scope":scope(),"message":"Почему api-0 не работает?"});
    async fn run(url: &str, request: &Value) -> Vec<Value> {
        let (mut socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
        socket.send(WireMessage::Text(request.to_string().into())).await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            let mut frames = Vec::new();
            while let Some(Ok(WireMessage::Text(text))) = socket.next().await {
                let frame: Value = serde_json::from_str(&text).unwrap(); let end = frame["type"] == "done" || frame["type"] == "error";
                frames.push(frame); if end { break; }
            }
            socket.close(None).await.ok(); frames
        }).await.unwrap()
    }
    let first = run(&url, &request).await;
    assert_eq!(first.last().unwrap()["type"], "error");
    let id = first.iter().find(|f| f["type"] == "checkpoint").unwrap()["id"].clone();
    let snapshots: Vec<_> = first.iter().filter(|f| f["type"] == "evidence").map(|f| f["evidence"].clone()).collect();
    assert_eq!(snapshots.len(), 3);
    let reads = cluster.calls.lock().unwrap().len();
    request["resume_id"] = id;
    let mut wrong_scope = request.clone(); wrong_scope["scope"]["contexts"] = json!(["other-prod"]);
    let denied = run(&url, &wrong_scope).await;
    assert!(denied.last().unwrap()["message"].as_str().unwrap().contains("другой области"));
    let resumed = run(&url, &request).await;
    assert_eq!(resumed.last().unwrap()["type"], "done", "{resumed:?}");
    assert_eq!(cluster.calls.lock().unwrap().len(), reads);
    let restored: Vec<_> = resumed.iter().filter(|f| f["type"] == "evidence").map(|f| f["evidence"].clone()).collect();
    assert_eq!(restored, snapshots);
    assert_eq!(stage.load(Ordering::SeqCst), 4);
    assert!(resumed.iter().any(|f| f["type"] == "stats" && f["stats"]["model_calls"] == 4));
    let expired = run(&url, &request).await;
    assert!(expired.last().unwrap()["message"].as_str().unwrap().contains("истекло"));
    app_task.abort(); model_task.abort();
}

#[tokio::test]
async fn service_and_pvc_bundles_preserve_endpoint_conditions_and_verify_volume_identity() {
    let calls = Arc::new(Mutex::new(Vec::new())); let recorded = calls.clone();
    let external = Arc::new(AtomicBool::new(false)); let dns = external.clone();
    let service_object = |external: bool| json!({"apiVersion":"v1","kind":"Service","metadata":{"name":"api","namespace":"payments","uid":"service-1"},"spec":{"type":if external {"ExternalName"} else {"ClusterIP"},"externalName":if external {"db.example"} else {""},"ports":[{"name":"http","port":80,"targetPort":8080}],"selector":{"app":"api"}}});
    let pvc_object = || json!({"apiVersion":"v1","kind":"PersistentVolumeClaim","metadata":{"name":"data","namespace":"payments","uid":"pvc-1"},"spec":{"volumeName":"pv-data","storageClassName":"fast"},"status":{"phase":"Bound","capacity":{"storage":"10Gi"}}});
    let service = tower::service_fn(move |req: Request<kube::client::Body>| {
        let recorded = recorded.clone(); let dns = dns.clone();
        async move {
            assert_eq!(req.method(), "GET"); recorded.lock().unwrap().push(req.uri().to_string());
            let path = req.uri().path();
            let metadata = req.headers().get("accept").and_then(|h| h.to_str().ok()).is_some_and(|h| h.contains("PartialObjectMetadata"));
            let value = match path {
                "/api/v1/namespaces/payments/services/api" => service_object(dns.load(Ordering::SeqCst)),
                "/api/v1/namespaces/payments/persistentvolumeclaims/data" => pvc_object(),
                "/api/v1/persistentvolumes/pv-data" => json!({"apiVersion":"v1","kind":"PersistentVolume","metadata":{"name":"pv-data","uid":"pv-1"},"spec":{"claimRef":{"name":"data","namespace":"payments","uid":"old-pvc"},"capacity":{"storage":"10Gi"}}}),
                "/apis/storage.k8s.io/v1/storageclasses/fast" => json!({"apiVersion":"storage.k8s.io/v1","kind":"StorageClass","metadata":{"name":"fast","uid":"sc-1"},"provisioner":"fixture.csi","parameters":{"accessKey":"do-not-send"}}),
                "/api/v1/namespaces/payments/events" => json!({"apiVersion":"v1","kind":"EventList","metadata":{},"items":[]}),
                "/apis/discovery.k8s.io/v1/namespaces/payments/endpointslices" => {
                    assert!(req.uri().query().unwrap().contains("kubernetes.io%2Fservice-name%3Dapi"));
                    json!({"apiVersion":"discovery.k8s.io/v1","kind":"EndpointSliceList","metadata":{},"items":[
                        {"apiVersion":"discovery.k8s.io/v1","kind":"EndpointSlice","metadata":{"name":"api-1","namespace":"payments","uid":"es-1","labels":{"kubernetes.io/service-name":"api"},"ownerReferences":[{"apiVersion":"v1","kind":"Service","name":"api","uid":"old-service"}]},"addressType":"IPv4","ports":[{"name":"http","port":8080}],"endpoints":[{"addresses":["10.0.0.1"],"conditions":{"ready":null,"serving":true,"terminating":true}}]},
                        {"apiVersion":"discovery.k8s.io/v1","kind":"EndpointSlice","metadata":{"name":"foreign","namespace":"another","uid":"es-2","labels":{"kubernetes.io/service-name":"api"}},"addressType":"IPv4","ports":[],"endpoints":[{"addresses":["DO-NOT-USE-FOREIGN"]}]}
                    ]})
                },
                _ => panic!("Unexpected bundle read: {path}"),
            };
            let value = if metadata { json!({"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadata","metadata":value["metadata"]}) } else { value };
            Ok::<_, Infallible>(Response::builder().header("content-type","application/json").body(Body::from(value.to_string())).unwrap())
        }
    });
    let state = AppState::for_test("team/prod", kube::Client::new(service, "payments")).await;
    let mut reader = Reader::new(state, scope());
    reader.register("team/prod", "Service", &serde_json::from_value(service_object(false)["metadata"].clone()).unwrap()).unwrap();
    reader.register("team/prod", "PersistentVolumeClaim", &serde_json::from_value(pvc_object()["metadata"].clone()).unwrap()).unwrap();
    let endpoints = reader.execute("inspect_resource", r#"{"resource_id":"R1"}"#).await.unwrap().to_string();
    assert!(endpoints.contains("ready") && endpoints.contains("terminating") && endpoints.contains("service_owner_matches"));
    assert!(!endpoints.contains("DO-NOT-USE-FOREIGN"));
    let evidence = reader.evidence().iter().find(|e| e.kind == "related").unwrap();
    assert!(evidence.text.contains("\"ready\": null") && evidence.text.contains("\"service_owner_matches\": false"));
    external.store(true, Ordering::SeqCst);
    let before = calls.lock().unwrap().iter().filter(|p| p.contains("endpointslices")).count();
    let result = reader.execute("inspect_resource", r#"{"resource_id":"R1","refresh":true}"#).await.unwrap();
    assert!(result.to_string().contains("DNS alias"));
    assert_eq!(calls.lock().unwrap().iter().filter(|p| p.contains("endpointslices")).count(), before);
    let storage = reader.execute("inspect_resource", r#"{"resource_id":"R2"}"#).await.unwrap();
    assert_eq!(storage["partial"], true);
    assert!(storage.to_string().contains("claimRef does not match") && storage.to_string().contains("provisioned size"));
    assert!(!storage.to_string().contains("do-not-send"));
    assert_eq!(reader.public_sources().len(), 4);
}

#[tokio::test]
async fn context_rejection_retries_a_smaller_valid_request_and_qwen_mode_is_explicit() {
    use axum::{http::StatusCode, routing::post, Json, Router};
    use futures::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message as WireMessage;
    let (reader, cluster) = setup().await;
    let lengths = Arc::new(Mutex::new(Vec::new())); let seen = lengths.clone();
    let provider = Router::new().route("/v1/chat/completions", post(move |Json(body): Json<Value>| {
        let seen = seen.clone();
        async move {
            assert_eq!(body["chat_template_kwargs"]["enable_thinking"], false);
            assert_eq!(body["max_tokens"], 2048);
            let messages = body["messages"].as_array().unwrap();
            assert_eq!(messages[0]["role"], "system");
            assert!(messages.iter().skip(1).all(|m| m["role"] != "system"));
            assert_eq!(messages.last().unwrap()["content"], "Explain this error briefly");
            let mut sizes = seen.lock().unwrap(); sizes.push(body.to_string().len());
            if sizes.len() == 1 { (StatusCode::BAD_REQUEST, Json(json!({"error":{"message":"maximum context length exceeded"}}))) }
            else { assert!(sizes.len() == 2); assert!(sizes[1] < sizes[0], "Context recovery must actually reduce the request"); (StatusCode::OK, Json(json!({"choices":[{"message":{"content":"Please specify the resource and error."},"finish_reason":"stop"}]}))) }
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap(); let provider_addr = listener.local_addr().unwrap();
    let model_task = tokio::spawn(async move { axum::serve(listener, provider).await.unwrap(); });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap(); let app_addr = listener.local_addr().unwrap();
    let app = super::super::router(reader.state); let app_task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{app_addr}/api/ai/chat?token=test-token")).await.unwrap();
    let request = json!({"config":{"base_url":format!("http://{provider_addr}/v1"),"model":"qwen","options":{"context_tokens":32768,"thinking":"qwen_off"}},"scope":scope(),"message":"Explain this error briefly","history":[{"role":"user","content":"Old question"},{"role":"assistant","content":"Earlier unrelated explanation. ".repeat(600)}]});
    socket.send(WireMessage::Text(request.to_string().into())).await.unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(Ok(WireMessage::Text(text))) = socket.next().await { let v: Value = serde_json::from_str(&text).unwrap(); assert_ne!(v["type"], "error", "{v}"); if v["type"] == "done" { break; } }
    }).await.unwrap();
    assert_eq!(lengths.lock().unwrap().len(), 2); assert!(cluster.calls.lock().unwrap().is_empty());
    socket.close(None).await.ok(); app_task.abort(); model_task.abort();
}

#[tokio::test]
async fn attached_resource_verifies_uid_before_registering_and_never_searches() {
    let (mut reader, mock) = setup().await;
    let target = ResourceTarget { ctx: "team/prod".into(), kind: "Pod".into(), name: "api-0".into(), ns: Some("payments".into()), uid: "pod-1".into() };
    let source = reader.attach(&target).await.unwrap();
    assert_eq!(source.id, "R1"); assert_eq!(source.uid, "pod-1");
    let replacement = k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta { name: Some(target.name.clone()), namespace: target.ns.clone(), uid: Some("replacement".into()), ..Default::default() };
    assert!(reader.register(&target.ctx, &target.kind, &replacement).is_err(), "Later model searches must not substitute a new UID for the attached identity");
    assert_eq!(mock.calls.lock().unwrap().as_slice(), &["/api/v1/namespaces/payments/pods/api-0"]);
    let inspected = reader.execute("inspect_resource", r#"{"resource_id":"R1","refresh":true}"#).await.unwrap();
    assert!(inspected.to_string().contains("Unschedulable"));
    assert!(!inspected.to_string().contains("hidden-env"));
    assert!(!mock.calls.lock().unwrap().iter().any(|path| path.contains("/pods?")));
}

#[tokio::test]
async fn invalid_or_replaced_attachments_cannot_redirect_reads() {
    let (mut reader, mock) = setup().await;
    let target = ResourceTarget { ctx: "team/prod".into(), kind: "Pod".into(), name: "api-0".into(), ns: Some("payments".into()), uid: "pod-1".into() };
    for invalid in [ResourceTarget { ctx: "other".into(), ..target.clone() }, ResourceTarget { ns: Some("other".into()), ..target.clone() }, ResourceTarget { name: "../api-0/exec".into(), ..target.clone() }, ResourceTarget { kind: "Unregistered".into(), ..target.clone() }, ResourceTarget { ns: None, ..target.clone() }] {
        assert!(reader.attach(&invalid).await.is_err());
    }
    assert!(mock.calls.lock().unwrap().is_empty());
    let error = reader.attach(&ResourceTarget { uid: "old-uid".into(), ..target.clone() }).await.err().unwrap().to_string();
    assert!(error.contains("пересоздан")); assert!(reader.public_sources().is_empty());
    assert!(serde_json::from_value::<ResourceTarget>(json!({"ctx":"team/prod","kind":"Pod","name":"api-0","ns":"payments","uid":"pod-1","path":"/exec"})).is_err());
    let secret = ResourceTarget { kind: "Secret".into(), name: "database".into(), uid: "secret-1".into(), ..target };
    let source = reader.attach(&secret).await.unwrap();
    assert_eq!(source.kind, "Secret");
}

#[tokio::test]
async fn attached_chat_sends_verified_fresh_evidence_in_the_first_provider_request() {
    use axum::{routing::post, Json, Router};
    use futures::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message as WireMessage;
    let (reader, cluster) = setup().await;
    let model_calls = Arc::new(AtomicUsize::new(0)); let counter = model_calls.clone();
    let provider = Router::new().route("/v1/chat/completions", post(move |Json(body): Json<Value>| {
        counter.fetch_add(1, Ordering::SeqCst);
        async move {
            let messages = body["messages"].as_array().unwrap();
            assert_eq!(messages.iter().filter(|m| m["role"] == "system").count(), 1);
            assert_eq!(messages[0]["role"], "system");
            assert_eq!(messages[2]["tool_calls"][0]["function"]["name"], "inspect_resource");
            assert_eq!(messages[3]["role"], "tool");
            assert_eq!(messages[3]["tool_call_id"], messages[2]["tool_calls"][0]["id"]);
            let text = messages[3]["content"].as_str().unwrap();
            assert!(text.contains("Unschedulable") && text.contains("pod-1") && text.contains("E1"));
            assert!(!text.contains("hidden-env"));
            Json(json!({"choices":[{"message":{"content":"Недостаточно CPU [E1]."},"finish_reason":"stop"}]}))
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap(); let addr = listener.local_addr().unwrap();
    let provider_task = tokio::spawn(async move { axum::serve(listener, provider).await.unwrap(); });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap(); let app_addr = listener.local_addr().unwrap();
    let app = super::super::router(reader.state);
    let app_task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let url = format!("ws://{app_addr}/api/ai/chat?token=test-token");
    for uid in ["pod-1", "pod-1", "old-uid"] {
        let (mut socket, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        let count_before = cluster.calls.lock().unwrap().len();
        let request = json!({"config":{"base_url":format!("http://{addr}/v1"),"model":"qwen"},"scope":scope(),"message":"Почему не работает?","resource":{"ctx":"team/prod","kind":"Pod","name":"api-0","ns":"payments","uid":uid}});
        socket.send(WireMessage::Text(request.to_string().into())).await.unwrap();
        let frames = tokio::time::timeout(Duration::from_secs(10), async {
            let mut frames = Vec::new();
            while let Some(Ok(WireMessage::Text(text))) = socket.next().await {
                let frame: Value = serde_json::from_str(&text).unwrap();
                let end = frame["type"] == "done" || frame["type"] == "error";
                frames.push(frame); if end { break; }
            }
            frames
        }).await.unwrap();
        assert_eq!(frames.last().unwrap()["type"], if uid == "pod-1" { "done" } else { "error" });
        assert!(cluster.calls.lock().unwrap().len() > count_before);
        socket.close(None).await.ok();
    }
    assert_eq!(model_calls.load(Ordering::SeqCst), 2);
    assert!(!cluster.calls.lock().unwrap().iter().any(|p| p.contains("/pods?")));
    app_task.abort(); provider_task.abort();
}
