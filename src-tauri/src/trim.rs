use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;
use serde_json::{json, Map, Value};

pub fn trim_for_table(kind: &str, mut v: Value) -> Value {
    strip_noise(&mut v);
    match kind {
        "Pod" => trim_pod(v),
        "ConfigMap" => trim_data_keys(v, &["data", "binaryData"]),
        "Secret" => trim_data_keys(v, &["data"]),
        "Deployment" | "StatefulSet" | "DaemonSet" | "ReplicaSet" => trim_template(v),
        "Node" => trim_node(v),
        _ => v,
    }
}

fn trim_node(mut v: Value) -> Value {
    if let Some(status) = v.get_mut("status").and_then(Value::as_object_mut) {
        status.remove("images");
        status.remove("volumesAttached");
        status.remove("volumesInUse");
    }
    v
}

fn strip_noise(v: &mut Value) {
    if let Some(meta) = v.get_mut("metadata").and_then(Value::as_object_mut) {
        meta.remove("managedFields");
        if let Some(ann) = meta.get_mut("annotations").and_then(Value::as_object_mut) {
            ann.remove("kubectl.kubernetes.io/last-applied-configuration");
            if ann.is_empty() {
                meta.remove("annotations");
            }
        }
    }
}

pub(crate) fn meta_projection(v: &Value) -> Value {
    let m = v.get("metadata").cloned().unwrap_or_else(|| json!({}));
    let get = |k: &str| m.get(k).cloned().unwrap_or(Value::Null);
    let mut out = Map::new();
    for k in [
        "name",
        "namespace",
        "uid",
        "resourceVersion",
        "creationTimestamp",
        "deletionTimestamp",
        "labels",
        "ownerReferences",
    ] {
        let val = get(k);
        if !val.is_null() {
            out.insert(k.to_string(), val);
        }
    }
    Value::Object(out)
}

pub fn metadata_only(meta: ObjectMeta) -> Value {
    let mut v = json!({ "metadata": meta });
    strip_noise(&mut v);
    meta_projection(&v)
}

fn trim_pod(v: Value) -> Value {
    let spec = v.get("spec");
    let status = v.get("status");

    let containers = spec
        .and_then(|s| s.get("containers"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|c| json!({
                    "name": c.get("name"),
                    "image": c.get("image"),
                    "ports": c.get("ports"),
                    "resources": c.get("resources"),
                }))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let init_containers = spec
        .and_then(|s| s.get("initContainers"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|c| json!({
                    "name": c.get("name"),
                    "image": c.get("image"),
                    "ports": c.get("ports"),
                    "resources": c.get("resources"),
                    "restartPolicy": c.get("restartPolicy"),
                }))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let volumes = spec
        .and_then(|s| s.get("volumes"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| {
                    if let Some(c) = v.get("persistentVolumeClaim") {
                        Some(json!({ "name": v.get("name"), "persistentVolumeClaim": { "claimName": c.get("claimName") } }))
                    } else if let Some(c) = v.get("configMap") {
                        Some(json!({ "name": v.get("name"), "configMap": { "name": c.get("name") } }))
                    } else {
                        v.get("secret").map(|c| json!({ "name": v.get("name"), "secret": { "secretName": c.get("secretName") } }))
                    }
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let trim_cstatus = |arr: Option<&Value>| -> Value {
        arr.and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .map(|cs| {
                        json!({
                            "name": cs.get("name"),
                            "ready": cs.get("ready"),
                            "started": cs.get("started"),
                            "restartCount": cs.get("restartCount"),
                            "state": cs.get("state"),
                            "lastState": cs.get("lastState"),
                            "resources": cs.get("resources"),
                            "allocatedResources": cs.get("allocatedResources"),
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .map(Value::Array)
            .unwrap_or(Value::Null)
    };

    let conditions = status
        .and_then(|s| s.get("conditions"))
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(|c| json!({ "type": c.get("type"), "status": c.get("status"), "lastTransitionTime": c.get("lastTransitionTime"), "reason": c.get("reason") }))
                .collect::<Vec<_>>()
        })
        .map(Value::Array)
        .unwrap_or(Value::Null);

    let out = json!({
        "apiVersion": v.get("apiVersion"),
        "kind": v.get("kind"),
        "metadata": meta_projection(&v),
        "spec": {
            "nodeName": spec.and_then(|s| s.get("nodeName")),
            "containers": containers,
            "initContainers": init_containers,
            "serviceAccountName": spec.and_then(|s| s.get("serviceAccountName")),
            "priority": spec.and_then(|s| s.get("priority")),
            "volumes": volumes,
            "resources": spec.and_then(|s| s.get("resources")),
            "overhead": spec.and_then(|s| s.get("overhead")),
        },
        "status": {
            "phase": status.and_then(|s| s.get("phase")),
            "resources": status.and_then(|s| s.get("resources")),
            "allocatedResources": status.and_then(|s| s.get("allocatedResources")),
            "reason": status.and_then(|s| s.get("reason")),
            "podIP": status.and_then(|s| s.get("podIP")),
            "qosClass": status.and_then(|s| s.get("qosClass")),
            "startTime": status.and_then(|s| s.get("startTime")),
            "initContainerStatuses": trim_cstatus(status.and_then(|s| s.get("initContainerStatuses"))),
            "containerStatuses": trim_cstatus(status.and_then(|s| s.get("containerStatuses"))),
            "conditions": conditions,
        },
    });
    prune_nulls(out)
}

fn prune_nulls(v: Value) -> Value {
    match v {
        Value::Object(map) => Value::Object(
            map.into_iter()
                .filter(|(_, val)| !val.is_null())
                .map(|(k, val)| (k, prune_nulls(val)))
                .collect(),
        ),
        Value::Array(arr) => Value::Array(arr.into_iter().map(prune_nulls).collect()),
        other => other,
    }
}

fn trim_data_keys(mut v: Value, fields: &[&str]) -> Value {
    for f in fields {
        if let Some(obj) = v.get_mut(f).and_then(Value::as_object_mut) {
            for (_k, val) in obj.iter_mut() {
                *val = Value::String(String::new());
            }
        }
    }
    v
}

fn trim_template(mut v: Value) -> Value {
    if let Some(spec) = v.get_mut("spec").and_then(Value::as_object_mut) {
        if let Some(tmpl) = spec.get_mut("template").and_then(Value::as_object_mut) {
            let project = |key: &str| {
                tmpl.get("spec")
                    .and_then(|s| s.get(key))
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .map(|c| json!({ "name": c.get("name"), "image": c.get("image"), "ports": c.get("ports") }))
                            .collect::<Vec<_>>()
                    })
            };
            let containers = project("containers");
            let init = project("initContainers");
            match (containers, init) {
                (None, None) => {
                    tmpl.remove("spec");
                }
                (c, i) => {
                    let mut spec = Map::new();
                    if let Some(c) = c {
                        spec.insert("containers".into(), Value::Array(c));
                    }
                    if let Some(i) = i {
                        spec.insert("initContainers".into(), Value::Array(i));
                    }
                    tmpl.insert("spec".into(), Value::Object(spec));
                }
            }
        }
    }
    v
}

#[cfg(test)]
mod tests {
    use super::{metadata_only, trim_for_table};
    use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;
    use serde_json::{json, Value};

    #[test]
    fn metadata_only_keeps_identity_and_nothing_else() {
        let meta: ObjectMeta = serde_json::from_value(json!({
            "name": "web-64b7c-abcde", "namespace": "prod", "uid": "u1", "resourceVersion": "12",
            "creationTimestamp": "2026-11-20T08:00:00Z", "deletionTimestamp": "2026-11-25T09:00:00Z",
            "labels": {"app": "web"},
            "annotations": {"kubectl.kubernetes.io/last-applied-configuration": "{big}", "note": "x"},
            "managedFields": [{"manager": "kubectl-client-side-apply", "fieldsV1": {"f:spec": {}}}],
            "ownerReferences": [{"kind": "ReplicaSet", "name": "web-64b7c", "uid": "rs1", "controller": true}],
        }))
        .unwrap();
        let out = metadata_only(meta);
        assert_eq!(out["name"], "web-64b7c-abcde");
        assert_eq!(out["namespace"], "prod");
        assert_eq!(out["uid"], "u1");
        assert_eq!(out["creationTimestamp"], "2026-11-20T08:00:00Z");
        assert_eq!(out["deletionTimestamp"], "2026-11-25T09:00:00Z");
        assert_eq!(out["labels"]["app"], "web");
        assert_eq!(out["ownerReferences"][0]["uid"], "rs1");
        assert!(out.get("annotations").is_none(), "annotations can be large and a name search never reads them");
        assert!(out.get("managedFields").is_none());
        assert_eq!(out.as_object().unwrap().len(), 8);
    }

    #[test]
    fn pod_resize_reservations_survive_watch_projection_without_env_data() {
        let out = trim_for_table("Pod", json!({
            "metadata": {"name":"api","namespace":"prod"},
            "spec": {"nodeName":"node-a","containers":[{"name":"app","resources":{"requests":{"cpu":"1"}},"env":[{"name":"PASSWORD","value":"secret"}]}]},
            "status": {"allocatedResources":{"cpu":"4"},"resources":{"requests":{"cpu":"3"}},"containerStatuses":[{"name":"app","allocatedResources":{"cpu":"2"},"resources":{"requests":{"cpu":"3"}}}],"initContainerStatuses":[{"name":"sidecar","allocatedResources":{"cpu":"1"}}]}
        }));
        assert_eq!(out["status"]["allocatedResources"]["cpu"], "4");
        assert_eq!(out["status"]["resources"]["requests"]["cpu"], "3");
        assert_eq!(out["status"]["containerStatuses"][0]["allocatedResources"]["cpu"], "2");
        assert_eq!(out["status"]["containerStatuses"][0]["resources"]["requests"]["cpu"], "3");
        assert_eq!(out["status"]["initContainerStatuses"][0]["allocatedResources"]["cpu"], "1");
        assert!(out["spec"]["containers"][0].get("env").is_none());
    }

    #[test]
    fn secret_values_are_blanked_but_keys_survive() {
        let out = trim_for_table(
            "Secret",
            json!({
                "metadata": {"name": "db-creds", "namespace": "prod"},
                "type": "Opaque",
                "data": {"password": "aHVudGVyMg==", "token": "c2VjcmV0"}
            }),
        );
        assert_eq!(out["data"]["password"], "");
        assert_eq!(out["data"]["token"], "");
        assert!(out["data"].as_object().unwrap().contains_key("password"));
        assert_eq!(out["type"], "Opaque");
    }

    #[test]
    fn configmap_values_are_blanked() {
        let out = trim_for_table(
            "ConfigMap",
            json!({
                "metadata": {"name": "app-config"},
                "data": {"config.yaml": "a: 1\nb: 2"},
                "binaryData": {"blob": "AAAA"}
            }),
        );
        assert_eq!(out["data"]["config.yaml"], "");
        assert_eq!(out["binaryData"]["blob"], "");
    }

    #[test]
    fn node_image_inventory_is_dropped_but_table_fields_survive() {
        let out = trim_for_table(
            "Node",
            json!({
                "metadata": {"name": "worker-1", "labels": {"node-role.kubernetes.io/worker": ""}},
                "spec": {"unschedulable": false},
                "status": {
                    "conditions": [{"type": "Ready", "status": "True"}],
                    "allocatable": {"cpu": "8", "memory": "32Gi"},
                    "nodeInfo": {"kubeletVersion": "v1.34.6"},
                    "images": [{"names": ["big/image:1"], "sizeBytes": 123456}],
                    "volumesAttached": [{"name": "pv-1"}],
                    "volumesInUse": ["pv-1"]
                }
            }),
        );
        assert!(out["status"].get("images").is_none());
        assert!(out["status"].get("volumesAttached").is_none());
        assert!(out["status"].get("volumesInUse").is_none());
        assert_eq!(out["status"]["conditions"][0]["type"], "Ready");
        assert_eq!(out["status"]["nodeInfo"]["kubeletVersion"], "v1.34.6");
        assert_eq!(out["status"]["allocatable"]["cpu"], "8");
    }

    #[test]
    fn workload_template_keeps_image_and_ports_for_search() {
        let out = trim_for_table(
            "Deployment",
            json!({
                "metadata": {"name": "web"},
                "spec": {
                    "replicas": 3,
                    "selector": {"matchLabels": {"app": "web"}},
                    "template": {
                        "metadata": {"labels": {"app": "web"}},
                        "spec": {
                            "containers": [{
                                "name": "app",
                                "image": "nginx:1.27.3-alpine",
                                "ports": [{"containerPort": 8080}],
                                "env": [{"name": "BIG", "value": "blob"}],
                                "resources": {"limits": {"memory": "1Gi"}}
                            }],
                            "volumes": [{"name": "cfg", "configMap": {"name": "c"}}],
                            "tolerations": [{"key": "x"}]
                        }
                    }
                }
            }),
        );
        let c = &out["spec"]["template"]["spec"]["containers"][0];
        assert_eq!(c["image"], "nginx:1.27.3-alpine");
        assert_eq!(c["ports"][0]["containerPort"], 8080);
        assert_eq!(c["name"], "app");
        assert!(c.get("env").is_none());
        assert!(c.get("resources").is_none());
        assert!(out["spec"]["template"]["spec"].get("volumes").is_none());
        assert!(out["spec"]["template"]["spec"].get("tolerations").is_none());
        assert_eq!(out["spec"]["replicas"], 3);
        assert_eq!(out["spec"]["template"]["metadata"]["labels"]["app"], "web");
    }

    #[test]
    fn pod_projection_keeps_graph_and_table_fields() {
        let out = trim_for_table(
            "Pod",
            json!({
                "metadata": {
                    "name": "web-1", "namespace": "d", "uid": "u1",
                    "labels": {"app": "web"},
                    "ownerReferences": [{"kind": "ReplicaSet", "name": "web", "uid": "rs1"}],
                    "managedFields": [{"huge": "blob"}]
                },
                "spec": {
                    "nodeName": "worker-1",
                    "containers": [{
                        "name": "app", "image": "img",
                        "ports": [{"containerPort": 8080}],
                        "env": [{"name": "X", "value": "1"}]
                    }],
                    "volumes": [
                        {"name": "cfg", "configMap": {"name": "app-cfg"}},
                        {"name": "tmp", "emptyDir": {}}
                    ]
                },
                "status": {"phase": "Running"}
            }),
        );
        assert_eq!(out["metadata"]["ownerReferences"][0]["uid"], "rs1");
        assert_eq!(out["spec"]["volumes"][0]["configMap"]["name"], "app-cfg");
        assert_eq!(out["spec"]["volumes"].as_array().unwrap().len(), 1);
        assert_eq!(out["spec"]["containers"][0]["ports"][0]["containerPort"], 8080);
        assert!(out["metadata"].get("managedFields").is_none());
        assert!(out["spec"]["containers"][0].get("env").is_none());
    }

    #[test]
    fn the_pod_projection_never_fabricates_nulls() {
        let out = trim_for_table(
            "Pod",
            json!({
                "metadata": {"name": "migrate-xk29d", "namespace": "batch"},
                "spec": {"containers": [{"name": "app", "image": "busybox"}]},
                "status": {"phase": "Pending"}
            }),
        );
        assert!(out["spec"].get("nodeName").is_none());
        assert!(out["status"].get("podIP").is_none());
        assert!(out["status"].get("conditions").is_none());
        assert!(out["spec"]["containers"][0].get("ports").is_none());
        fn no_nulls(v: &Value) -> bool {
            match v {
                Value::Null => false,
                Value::Object(m) => m.values().all(no_nulls),
                Value::Array(a) => a.iter().all(no_nulls),
                _ => true,
            }
        }
        assert!(no_nulls(&out), "projection still contains a null: {out}");
        assert_eq!(out["spec"]["containers"][0]["image"], "busybox");
        assert_eq!(out["status"]["phase"], "Pending");
    }

    #[test]
    fn sidecar_images_and_ports_stay_searchable() {
        let out = trim_for_table(
            "Pod",
            json!({
                "metadata": {"name": "web-1", "namespace": "prod"},
                "spec": {
                    "containers": [{"name": "app", "image": "web:1"}],
                    "initContainers": [{
                        "name": "istio-proxy", "restartPolicy": "Always",
                        "image": "istio/proxyv2:1.24", "ports": [{"containerPort": 15090}],
                        "env": [{"name": "BIG", "value": "blob"}]
                    }]
                },
                "status": {"phase": "Running"}
            }),
        );
        assert_eq!(out["spec"]["initContainers"][0]["image"], "istio/proxyv2:1.24");
        assert_eq!(out["spec"]["initContainers"][0]["ports"][0]["containerPort"], 15090);
        assert_eq!(out["spec"]["initContainers"][0]["restartPolicy"], "Always");
        assert!(out["spec"]["initContainers"][0].get("env").is_none());
    }

    #[test]
    fn workload_templates_keep_init_containers_for_search() {
        let out = trim_for_table(
            "Deployment",
            json!({
                "metadata": {"name": "web"},
                "spec": {"replicas": 3, "template": {"spec": {
                    "containers": [{"name": "app", "image": "web:1"}],
                    "initContainers": [{"name": "migrate", "image": "myco/migrate:7", "env": [{"name": "X"}]}],
                    "volumes": [{"name": "big"}]
                }}}
            }),
        );
        let init = &out["spec"]["template"]["spec"]["initContainers"];
        assert_eq!(init[0]["image"], "myco/migrate:7");
        assert!(init[0].get("env").is_none());
        assert_eq!(out["spec"]["template"]["spec"]["containers"][0]["image"], "web:1");
        assert!(out["spec"]["template"]["spec"].get("volumes").is_none());
    }

    #[test]
    fn pod_projection_keeps_resource_requests() {
        let out = trim_for_table(
            "Pod",
            json!({
                "metadata": {"name": "web-1", "namespace": "d"},
                "spec": {
                    "containers": [{
                        "name": "app",
                        "resources": {
                            "requests": {"cpu": "250m", "memory": "512Mi"},
                            "limits": {"cpu": "1", "memory": "1Gi"}
                        }
                    }],
                    "initContainers": [
                        {"name": "migrate", "resources": {"requests": {"cpu": "500m"}}},
                        {"name": "proxy", "restartPolicy": "Always",
                         "resources": {"requests": {"cpu": "100m", "memory": "128Mi"}}}
                    ]
                },
                "status": {"phase": "Running"}
            }),
        );
        assert_eq!(out["spec"]["containers"][0]["resources"]["requests"]["cpu"], "250m");
        assert_eq!(out["spec"]["containers"][0]["resources"]["limits"]["memory"], "1Gi");
        assert_eq!(out["spec"]["initContainers"][0]["resources"]["requests"]["cpu"], "500m");
        assert_eq!(out["spec"]["initContainers"][1]["restartPolicy"], "Always");
        assert!(out["spec"]["initContainers"][0]["restartPolicy"].is_null());
    }
}
