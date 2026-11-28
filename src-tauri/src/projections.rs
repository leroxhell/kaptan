use serde_json::{json, Value};

fn array(value: &Value) -> impl Iterator<Item = &Value> { value.as_array().into_iter().flatten() }

fn identity(object: &Value) -> Value {
    json!({ "apiVersion": object["apiVersion"], "kind": object["kind"], "metadata": {
        "name": object["metadata"]["name"], "namespace": object["metadata"]["namespace"],
        "uid": object["metadata"]["uid"], "resourceVersion": object["metadata"]["resourceVersion"]
    } })
}

fn reference(out: &mut Vec<Value>, kind: &str, name: &Value, via: String) {
    if let Some(name) = name.as_str().filter(|name| !name.is_empty()) {
        out.push(json!({ "kind": kind, "name": name, "via": via }));
    }
}

pub fn references(kind: &str, object: Value) -> Value {
    let mut out = identity(&object);
    let mut refs = Vec::new();
    let spec = match kind {
        "Pod" => Some(&object["spec"]),
        "Deployment" | "StatefulSet" | "DaemonSet" | "ReplicaSet" | "ReplicationController" | "Job" => Some(&object["spec"]["template"]["spec"]),
        "CronJob" => Some(&object["spec"]["jobTemplate"]["spec"]["template"]["spec"]),
        _ => None,
    };
    if let Some(spec) = spec.filter(|spec| spec.is_object()) {
        let account = spec["serviceAccountName"].as_str().filter(|s| !s.is_empty())
            .or_else(|| spec["serviceAccount"].as_str().filter(|s| !s.is_empty())).unwrap_or("default");
        reference(&mut refs, "ServiceAccount", &json!(account), "serviceAccountName".into());
        for item in array(&spec["imagePullSecrets"]) {
            reference(&mut refs, "Secret", &item["name"], "imagePullSecrets".into());
        }
        for group in ["containers", "initContainers", "ephemeralContainers"] {
            for container in array(&spec[group]) {
                let label = container["name"].as_str().unwrap_or("?");
                for env in array(&container["env"]) {
                    for (field, target) in [("configMapKeyRef", "ConfigMap"), ("secretKeyRef", "Secret")] {
                        reference(&mut refs, target, &env["valueFrom"][field]["name"],
                            format!("{group}/{label} · env/{}", env["name"].as_str().unwrap_or("?")));
                    }
                }
                for env in array(&container["envFrom"]) {
                    for (field, target) in [("configMapRef", "ConfigMap"), ("secretRef", "Secret")] {
                        reference(&mut refs, target, &env[field]["name"], format!("{group}/{label} · envFrom"));
                    }
                }
            }
        }
        for volume in array(&spec["volumes"]) {
            let label = volume["name"].as_str().unwrap_or("?");
            for (field, key, target) in [("configMap", "name", "ConfigMap"), ("secret", "secretName", "Secret"), ("persistentVolumeClaim", "claimName", "PersistentVolumeClaim"), ("csi", "", "Secret")] {
                let name = if field == "csi" { &volume[field]["nodePublishSecretRef"]["name"] } else { &volume[field][key] };
                reference(&mut refs, target, name, format!("volume/{label} · {field}"));
            }
            for source in array(&volume["projected"]["sources"]) {
                for (field, target) in [("configMap", "ConfigMap"), ("secret", "Secret")] {
                    reference(&mut refs, target, &source[field]["name"], format!("volume/{label} · projected/{field}"));
                }
            }
        }
    }
    if kind == "ServiceAccount" {
        for field in ["imagePullSecrets", "secrets"] {
            for item in array(&object[field]) { reference(&mut refs, "Secret", &item["name"], field.into()); }
        }
    }
    if kind == "Ingress" {
        for tls in array(&object["spec"]["tls"]) { reference(&mut refs, "Secret", &tls["secretName"], "tls.secretName".into()); }
    }
    out["references"] = json!(refs);
    out
}

pub fn scheduling(object: Value) -> Value {
    let mut out = identity(&object);
    out["spec"] = json!({ "nodeName": object["spec"]["nodeName"],
        "resources": object["spec"]["resources"], "overhead": object["spec"]["overhead"] });
    for group in ["containers", "initContainers"] {
        out["spec"][group] = json!(array(&object["spec"][group]).map(|container| json!({
            "name": container["name"], "restartPolicy": container["restartPolicy"], "resources": container["resources"]
        })).collect::<Vec<_>>());
    }
    out["status"] = json!({ "phase": object["status"]["phase"], "resources": object["status"]["resources"],
        "allocatedResources": object["status"]["allocatedResources"] });
    for group in ["containerStatuses", "initContainerStatuses"] {
        out["status"][group] = json!(array(&object["status"][group]).map(|container| json!({
            "name": container["name"], "resources": container["resources"], "allocatedResources": container["allocatedResources"]
        })).collect::<Vec<_>>());
    }
    out
}

pub fn mounts(object: Value) -> Value {
    let mut out = identity(&object);
    out["metadata"]["deletionTimestamp"] = object["metadata"]["deletionTimestamp"].clone();
    let spec = &object["spec"];
    out["spec"] = json!({
        "nodeName": spec["nodeName"],
        "tolerations": spec["tolerations"],
        "volumes": array(&spec["volumes"])
            .filter(|volume| volume["persistentVolumeClaim"].is_object())
            .map(|volume| json!({ "name": volume["name"], "claim": volume["persistentVolumeClaim"]["claimName"], "readOnly": volume["persistentVolumeClaim"]["readOnly"] }))
            .collect::<Vec<_>>(),
    });
    for group in ["containers", "initContainers", "ephemeralContainers"] {
        out["spec"][group] = json!(array(&spec[group]).map(|container| json!({
            "name": container["name"],
            "mounts": array(&container["volumeMounts"]).map(|mount| json!({
                "volume": mount["name"], "path": mount["mountPath"], "subPath": mount["subPath"], "subPathExpr": mount["subPathExpr"], "readOnly": mount["readOnly"]
            })).collect::<Vec<_>>()
        })).collect::<Vec<_>>());
    }
    out["status"] = json!({ "phase": object["status"]["phase"] });
    for statuses in ["containerStatuses", "initContainerStatuses", "ephemeralContainerStatuses"] {
        out["status"][statuses] = json!(array(&object["status"][statuses]).map(|status| json!({
            "name": status["name"], "running": status["state"]["running"].is_object()
        })).collect::<Vec<_>>());
    }
    without_nulls(out)
}

fn without_nulls(value: Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.into_iter()
                .filter(|(_, value)| !value.is_null())
                .map(|(key, value)| (key, without_nulls(value)))
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.into_iter().map(without_nulls).collect()),
        _ => value,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn references_include_all_container_groups_and_projections_without_values() {
        let object = json!({ "metadata": { "name": "app", "namespace": "prod", "annotations": { "private": "SENSITIVE" } }, "spec": {
            "containers": [{"name":"app", "env":[{"name":"PASSWORD", "value":"SENSITIVE"}, {"name":"CONFIG", "valueFrom":{"configMapKeyRef":{"name":"settings","key":"SENSITIVE"}}}]}],
            "initContainers":[{"name":"init","envFrom":[{"secretRef":{"name":"credentials"}}]}],
            "ephemeralContainers":[{"name":"debug","envFrom":[{"configMapRef":{"name":"settings"}}]}],
            "volumes":[{"name":"projected", "projected":{"sources":[{"secret":{"name":"credentials"}}]}}, {"name":"disk","persistentVolumeClaim":{"claimName":"data"}}],
            "imagePullSecrets":[{"name":"registry"}]
        }});
        let result = references("Pod", object);
        assert!(!result.to_string().contains("SENSITIVE"));
        let refs = result["references"].as_array().unwrap();
        assert_eq!(refs.len(), 7);
        assert!(refs.iter().any(|r| r["kind"] == "ServiceAccount" && r["name"] == "default"));
        assert!(refs.iter().any(|r| r["name"] == "data"));
    }
    #[test]
    fn cronjob_templates_ingress_tls_and_serviceaccount_secrets_are_supported() {
        let cron = references("CronJob", json!({"spec":{"jobTemplate":{"spec":{"template":{"spec":{"serviceAccountName":"runner"}}}}}}));
        assert_eq!(cron["references"][0]["name"], "runner");
        assert_eq!(references("Ingress", json!({"spec":{"tls":[{"secretName":"tls"}]}}))["references"][0]["name"], "tls");
        assert_eq!(references("ServiceAccount", json!({"secrets":[{"name":"token"}]}))["references"][0]["name"], "token");
    }
    #[test]
    fn scheduling_keeps_resize_reservations_and_discards_environment() {
        let result = scheduling(json!({"spec":{"nodeName":"node","containers":[{"name":"app","env":[{"value":"SENSITIVE"}],"resources":{"requests":{"cpu":"1"}}}]},
            "status":{"containerStatuses":[{"name":"app","allocatedResources":{"cpu":"2"}}]}}));
        assert!(!result.to_string().contains("SENSITIVE"));
        assert_eq!(result["status"]["containerStatuses"][0]["allocatedResources"]["cpu"], "2");
    }
    #[test]
    fn mounts_name_the_claim_the_place_and_whether_the_container_runs_and_nothing_else() {
        let result = mounts(json!({
            "metadata": { "name": "web", "namespace": "prod", "uid": "u", "deletionTimestamp": "2026-11-24T10:00:00Z" },
            "spec": {
                "nodeName": "node-1", "tolerations": [{"key": "dedicated"}],
                "containers": [{"name": "app", "image": "img", "env": [{"name": "PASSWORD", "value": "SENSITIVE"}],
                    "volumeMounts": [{"name": "data", "mountPath": "/var/data", "subPath": "logs"}, {"name": "token", "mountPath": "/token"}]}],
                "ephemeralContainers": [{"name": "debug", "volumeMounts": [{"name": "data", "mountPath": "/mnt", "readOnly": true}]}],
                "volumes": [{"name": "data", "persistentVolumeClaim": {"claimName": "files", "readOnly": true}}, {"name": "token", "secret": {"secretName": "SENSITIVE"}}]
            },
            "status": { "phase": "Running",
                "containerStatuses": [{"name": "app", "state": {"running": {"startedAt": "x"}}}],
                "ephemeralContainerStatuses": [{"name": "debug", "state": {"waiting": {"reason": "PodInitializing"}}}] }
        }));
        assert_eq!(result["spec"]["volumes"], json!([{ "name": "data", "claim": "files", "readOnly": true }]));
        assert_eq!(result["spec"]["containers"][0]["mounts"], json!([{ "volume": "data", "path": "/var/data", "subPath": "logs" }, { "volume": "token", "path": "/token" }]));
        assert_eq!(result["spec"]["ephemeralContainers"][0]["mounts"], json!([{ "volume": "data", "path": "/mnt", "readOnly": true }]));
        assert_eq!(result["status"]["containerStatuses"][0]["running"], true);
        assert_eq!(result["status"]["ephemeralContainerStatuses"][0]["running"], false);
        assert_eq!(result["metadata"]["deletionTimestamp"], "2026-11-24T10:00:00Z");
        assert_eq!(result["spec"]["nodeName"], "node-1");
        assert_eq!(result["spec"]["tolerations"], json!([{ "key": "dedicated" }]));
        let text = result.to_string();
        assert!(!text.contains("SENSITIVE") && !text.contains("PASSWORD"), "{text}");
        assert!(result["spec"]["containers"][0].get("image").is_none());
    }
}
