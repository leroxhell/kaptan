use crate::{error::ApiError, state::ResourceInfo};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub const MAX_MANIFEST: usize = 8 * 1024 * 1024;
pub const MAX_OBJECTS: usize = 1000;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ChartSource {
    pub reference: String,
    pub repository: Option<String>,
}

pub fn validate_target(ns: &str, name: &str) -> Result<(), ApiError> {
    fn valid(s: &str, max: usize, dot: bool) -> bool {
        !s.is_empty()
            && s.len() <= max
            && s.as_bytes()[0].is_ascii_alphanumeric()
            && s.as_bytes()[s.len() - 1].is_ascii_alphanumeric()
            && s.bytes().all(|b| {
                b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || (dot && b == b'.')
            })
    }
    if !valid(ns, 63, false) || !valid(name, 53, true) {
        return Err(ApiError::bad("Некорректное имя или namespace Helm release"));
    }
    Ok(())
}

pub fn validate_source(source: &ChartSource) -> Result<(), ApiError> {
    let r = source.reference.as_str();
    if r.is_empty()
        || r.len() > 2048
        || r.starts_with('-')
        || r.chars().any(char::is_whitespace)
        || r.contains('\\')
    {
        return Err(ApiError::bad(
            "Укажите repo/chart или oci://registry/path/chart",
        ));
    }
    fn valid_url(raw: &str, schemes: &[&str]) -> bool {
        reqwest::Url::parse(raw).is_ok_and(|u| {
            schemes.contains(&u.scheme())
                && u.host_str().is_some()
                && u.username().is_empty()
                && u.password().is_none()
                && u.query().is_none()
                && u.fragment().is_none()
        })
    }
    if let Some(repo) = &source.repository {
        if repo.len() > 2048 || !valid_url(repo, &["https", "http"]) || !chart_segment(r) {
            return Err(ApiError::bad("Для URL репозитория укажите только имя chart. URL не должен содержать пароль или параметры запроса"));
        }
    } else if r.starts_with("oci://") {
        if !valid_url(r, &["oci"])
            || reqwest::Url::parse(r)
                .unwrap()
                .path()
                .split('/')
                .skip(1)
                .any(|s| !chart_segment(s))
        {
            return Err(ApiError::bad(
                "Некорректный OCI chart reference; версию указывать не нужно",
            ));
        }
    } else {
        let parts: Vec<_> = r.split('/').collect();
        if parts.len() != 2 || !parts.iter().all(|s| chart_segment(s)) {
            return Err(ApiError::bad(
                "Укажите настроенный repo/chart или полный oci:// reference",
            ));
        }
    }
    Ok(())
}

fn chart_segment(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && !s.starts_with('-')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

pub fn parse_values(text: &str) -> Result<Value, ApiError> {
    if text.len() > 512 * 1024 {
        return Err(ApiError::bad("Values превышают 512 KiB"));
    }
    let mut documents = serde_yaml::Deserializer::from_str(text);
    let doc = documents
        .next()
        .ok_or_else(|| ApiError::bad("Values должны содержать один YAML-объект"))?;
    let value = super::yaml::document(doc, &mut Default::default())
        .map_err(|e| ApiError::bad(format!("Некорректный YAML values: {e}")))?;
    if documents.next().is_some() {
        return Err(ApiError::bad("Values должны содержать один YAML-документ"));
    }
    let mut yaml: serde_yaml::Value =
        serde_yaml::to_value(value).map_err(|_| ApiError::bad("Некорректный YAML values"))?;
    yaml.apply_merge()
        .map_err(|_| ApiError::bad("Некорректное слияние YAML anchors в values"))?;
    if !yaml.is_mapping() {
        return Err(ApiError::bad(
            "Values должны содержать один YAML-объект; для сброса используйте {}",
        ));
    }
    let value = serde_json::to_value(yaml).map_err(|_| {
        ApiError::bad("Values должны содержать строковые ключи и JSON-совместимые значения")
    })?;
    check_size(&value)?;
    Ok(value)
}

fn check_size(value: &Value) -> Result<(), ApiError> {
    fn visit(v: &Value, depth: usize, count: &mut usize) -> bool {
        *count += 1;
        if depth > 64 || *count > 100_000 {
            return false;
        }
        match v {
            Value::Object(o) => o.values().all(|v| visit(v, depth + 1, count)),
            Value::Array(a) => a.iter().all(|v| visit(v, depth + 1, count)),
            _ => true,
        }
    }
    if !visit(value, 0, &mut 0) || serde_json::to_vec(value)?.len() > MAX_MANIFEST {
        return Err(ApiError::bad("Слишком большой или глубоко вложенный YAML"));
    }
    Ok(())
}

pub fn release_json(stdout: &[u8]) -> Result<Value, ApiError> {
    for (offset, _) in stdout
        .iter()
        .enumerate()
        .filter(|(i, b)| **b == b'{' && (*i == 0 || stdout[*i - 1] == b'\n'))
    {
        let mut values =
            serde_json::Deserializer::from_slice(&stdout[offset..]).into_iter::<Value>();
        if let Some(Ok(value)) = values.next() {
            if value.get("manifest").is_some_and(Value::is_string)
                && value.get("name").is_some_and(Value::is_string)
            {
                check_size(&value)?;
                return Ok(value);
            }
        }
    }
    Err(ApiError::bad(
        "Helm не вернул корректный JSON релиза. Проверьте совместимость CLI и плагины",
    ))
}

#[derive(Clone, PartialEq)]
pub struct ManifestObject {
    pub value: Value,
    pub hook: bool,
}
pub type Objects = BTreeMap<(String, String, String, String), ManifestObject>;

pub fn objects(release: &Value, ns: &str, discovery: &[ResourceInfo]) -> Result<Objects, ApiError> {
    let mut out = BTreeMap::new();
    parse_manifest(
        release["manifest"].as_str().unwrap_or(""),
        ns,
        discovery,
        false,
        &mut out,
    )?;
    for hook in release["hooks"].as_array().into_iter().flatten() {
        if hook["events"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|e| matches!(e.as_str(), Some("pre-upgrade" | "post-upgrade")))
        {
            parse_manifest(
                hook["manifest"].as_str().unwrap_or(""),
                ns,
                discovery,
                true,
                &mut out,
            )?;
        }
    }
    Ok(out)
}

fn parse_manifest(
    text: &str,
    ns: &str,
    discovery: &[ResourceInfo],
    hook: bool,
    out: &mut Objects,
) -> Result<(), ApiError> {
    if text.len() > MAX_MANIFEST {
        return Err(ApiError::bad("Манифест Helm превышает 8 MiB"));
    }
    let mut budget = super::yaml::Budget::default();
    for (index, document) in serde_yaml::Deserializer::from_str(text).enumerate() {
        if index >= MAX_OBJECTS {
            return Err(ApiError::bad("В манифесте больше 1000 документов"));
        }
        let value = super::yaml::document(document, &mut budget).map_err(|_| {
            ApiError::bad("Манифест Helm содержит некорректный или слишком большой YAML")
        })?;
        let mut yaml = serde_yaml::to_value(value)
            .map_err(|_| ApiError::bad("Некорректные значения манифеста"))?;
        yaml.apply_merge()
            .map_err(|_| ApiError::bad("Некорректные YAML merge keys в манифесте"))?;
        let value = serde_json::to_value(yaml)?;
        check_size(&value)?;
        insert_object(value, ns, discovery, hook, out, 0)?;
    }
    Ok(())
}

fn insert_object(
    mut v: Value,
    ns: &str,
    discovery: &[ResourceInfo],
    hook: bool,
    out: &mut Objects,
    depth: usize,
) -> Result<(), ApiError> {
    if v.is_null() {
        return Ok(());
    }
    if depth > 8 || out.len() >= MAX_OBJECTS {
        return Err(ApiError::bad("Слишком большой список ресурсов Helm"));
    }
    if v["kind"] == "List" {
        let items = v["items"]
            .as_array()
            .ok_or_else(|| ApiError::bad("Некорректный Kubernetes List"))?;
        for item in items {
            insert_object(item.clone(), ns, discovery, hook, out, depth + 1)?;
        }
        return Ok(());
    }
    let api = v["apiVersion"]
        .as_str()
        .ok_or_else(|| ApiError::bad("В манифесте отсутствует apiVersion"))?
        .to_owned();
    let kind = v["kind"]
        .as_str()
        .ok_or_else(|| ApiError::bad("В манифесте отсутствует kind"))?
        .to_owned();
    let name = v["metadata"]["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad("Предпросмотр требует metadata.name для каждого ресурса"))?
        .to_owned();
    let (group, version) = api.split_once('/').unwrap_or(("", &api));
    let resource = discovery
        .iter()
        .find(|r| r.group == group && r.version == version && r.kind == kind)
        .ok_or_else(|| {
            ApiError::bad(format!(
                "Не удалось определить scope ресурса {api} {kind}; обновите discovery"
            ))
        })?;
    let namespace = if resource.namespaced {
        v["metadata"]["namespace"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(ns)
            .to_owned()
    } else {
        String::new()
    };
    if resource.namespaced {
        v["metadata"]["namespace"] = Value::String(namespace.clone());
    }
    let key = (group.into(), kind, namespace, name);
    if out.insert(key, ManifestObject { value: v, hook }).is_some() {
        return Err(ApiError::bad(
            "Манифест содержит повторяющуюся идентичность ресурса",
        ));
    }
    Ok(())
}

#[derive(Clone, Serialize)]
pub struct Change {
    pub api_version: String,
    pub kind: String,
    pub namespace: String,
    pub name: String,
    pub action: String,
    pub before: String,
    pub after: String,
    pub pod_template_changed: bool,
    pub hook: bool,
}

pub fn changes(before: &Objects, after: &Objects) -> Result<Vec<Change>, ApiError> {
    let keys: std::collections::BTreeSet<_> = before.keys().chain(after.keys()).collect();
    let mut changes = Vec::new();
    for key in keys {
        let a = before.get(key);
        let b = after.get(key);
        let object = b.or(a).unwrap();
        let hook = object.hook;
        if (hook && b.is_none()) || (!hook && a == b) {
            continue;
        }
        let template_changed = a.zip(b).is_some_and(|(a, b)| {
            a.value.pointer("/spec/template") != b.value.pointer("/spec/template")
        });
        changes.push(Change {
            api_version: object.value["apiVersion"].as_str().unwrap_or("").into(),
            kind: key.1.clone(),
            namespace: key.2.clone(),
            name: key.3.clone(),
            action: if a.is_none() {
                "create"
            } else if b.is_none() {
                "delete"
            } else {
                "update"
            }
            .into(),
            before: a
                .map(|v| display_yaml(&v.value, b.map(|b| &b.value), "исходное значение"))
                .transpose()?
                .unwrap_or_default(),
            after: b
                .map(|v| display_yaml(&v.value, a.map(|a| &a.value), "новое значение"))
                .transpose()?
                .unwrap_or_default(),
            pod_template_changed: template_changed,
            hook,
        });
    }
    Ok(changes)
}

fn mask(value: &Value, other: Option<&Value>, side: &str) -> Value {
    Value::String(if other == Some(value) {
        "[скрыто]".into()
    } else {
        format!("[скрыто: {side}]")
    })
}

pub fn display_yaml(
    value: &Value,
    other: Option<&Value>,
    hidden_label: &str,
) -> Result<String, ApiError> {
    let mut v = value.clone();
    if v["kind"] == "Secret" {
        let keep = ["apiVersion", "kind", "metadata", "type", "immutable"];
        if let Some(o) = v.as_object_mut() {
            for (key, value) in o {
                if !keep.contains(&key.as_str()) {
                    *value = mask(value, other.and_then(|o| o.get(key)), hidden_label);
                }
            }
        }
        if let Some(meta) = v.get_mut("metadata").and_then(Value::as_object_mut) {
            if let Some(annotations) = meta.get_mut("annotations") {
                *annotations = mask(
                    annotations,
                    other.and_then(|o| o.pointer("/metadata/annotations")),
                    hidden_label,
                );
            }
            meta.remove("managedFields");
        }
    }
    redact_values(&mut v, other, hidden_label);
    let yaml = serde_yaml::to_string(&v)
        .map_err(|_| ApiError::internal("Не удалось сериализовать предпросмотр Helm"))?;
    Ok(yaml)
}

fn redact_values(value: &mut Value, other: Option<&Value>, hidden_label: &str) {
    match value {
        Value::Object(map) => {
            let sensitive_env = map
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(sensitive_key)
                || other
                    .and_then(|o| o.get("name"))
                    .and_then(Value::as_str)
                    .is_some_and(sensitive_key);
            for (key, v) in map {
                if sensitive_key(key) || (sensitive_env && key == "value") {
                    *v = mask(v, other.and_then(|o| o.get(key)), hidden_label);
                } else {
                    redact_values(v, other.and_then(|o| o.get(key)), hidden_label);
                }
            }
        }
        Value::Array(array) => {
            for (i, v) in array.iter_mut().enumerate() {
                redact_values(v, other.and_then(|o| o.get(i)), hidden_label);
            }
        }
        Value::String(text) if super::super::ai_tools::redact_text(text) != *text => {
            *value = mask(value, other, hidden_label);
        }
        _ => {}
    }
}

fn sensitive_key(key: &str) -> bool {
    let key = key.to_ascii_lowercase().replace(['_', '-'], "");
    key == "secret"
        || [
            "password",
            "passwd",
            "token",
            "privatekey",
            "apikey",
            "clientsecret",
            "secretkey",
            "authorization",
            "credential",
        ]
        .iter()
        .any(|part| key.contains(part))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn discovery() -> Vec<ResourceInfo> {
        vec![
            ResourceInfo {
                group: "".into(),
                version: "v1".into(),
                kind: "Secret".into(),
                plural: "secrets".into(),
                namespaced: true,
                verbs: vec![],
            },
            ResourceInfo {
                group: "".into(),
                version: "v1".into(),
                kind: "Namespace".into(),
                plural: "namespaces".into(),
                namespaced: false,
                verbs: vec![],
            },
        ]
    }
    #[test]
    fn source_rejects_flags_paths_and_embedded_credentials() {
        for r in [
            "--help",
            "../chart",
            "https://host/chart.tgz",
            "oci://u:p@host/chart",
            "oci://host/chart:latest",
            "a/b c",
        ] {
            assert!(
                validate_source(&ChartSource {
                    reference: r.into(),
                    repository: None
                })
                .is_err(),
                "{r}"
            );
        }
        for r in ["team/my-chart", "oci://host:5000/team/chart"] {
            assert!(validate_source(&ChartSource {
                reference: r.into(),
                repository: None
            })
            .is_ok());
        }
    }
    #[test]
    fn values_delete_is_not_silently_reused_and_yaml_is_validated() {
        assert_eq!(parse_values("{}").unwrap(), json!({}));
        for v in ["[]", "a: 1\na: 2", "a: 1\n---\nb: 2", "null"] {
            assert!(parse_values(v).is_err());
        }
        assert_eq!(
            parse_values("x: &x {a: 1}\ny: {<<: *x, b: 2}").unwrap()["y"],
            json!({"a":1,"b":2})
        );
    }
    #[test]
    fn scopes_and_hidden_secret_changes_are_preserved() {
        let make = |data: &str| json!({"manifest": format!("apiVersion: v1\nkind: Secret\nmetadata: {{name: credentials}}\ndata: {{password: {data}}}\n---\napiVersion: v1\nkind: Namespace\nmetadata: {{name: other}}")});
        let a = objects(&make("OLD_BASE64"), "prod", &discovery()).unwrap();
        let b = objects(&make("NEW_BASE64"), "prod", &discovery()).unwrap();
        assert!(a.keys().any(|k| k.1 == "Namespace" && k.2.is_empty()));
        let d = changes(&a, &b).unwrap();
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].namespace, "prod");
        assert!(!d[0].before.contains("OLD_BASE64"));
        assert!(!d[0].after.contains("NEW_BASE64"));
        assert_ne!(d[0].before, d[0].after);
    }
    #[test]
    fn unknown_scope_and_duplicate_identity_fail_closed() {
        assert!(objects(
            &json!({"manifest":"apiVersion: missing/v1\nkind: Unknown\nmetadata: {name: x}"}),
            "ns",
            &discovery()
        )
        .is_err());
        let one = "apiVersion: v1\nkind: Secret\nmetadata: {name: x}";
        assert!(objects(
            &json!({"manifest":format!("{one}\n---\n{one}")}),
            "ns",
            &discovery()
        )
        .is_err());
    }
    #[test]
    fn noisy_json_is_supported_but_arbitrary_output_is_not() {
        assert_eq!(
            release_json(b"WARNING: plugin\n{\"name\":\"demo\",\"manifest\":\"\"}\n").unwrap()
                ["name"],
            "demo"
        );
        assert!(release_json(b"not a release {}").is_err());
    }
    #[test]
    fn unchanged_credentials_do_not_become_fake_changes() {
        let old = json!({"replicas":1,"password":"fixture-unchanged","env":[{"name":"PASSWORD","value":"hidden"}]});
        let new = json!({"replicas":2,"password":"fixture-unchanged","env":[{"name":"PUBLIC","value":"hidden"}]});
        let a = display_yaml(&old, Some(&new), "before").unwrap();
        let b = display_yaml(&new, Some(&old), "after").unwrap();
        assert!(!a.contains("fixture-unchanged") && !b.contains("fixture-unchanged"));
        assert!(!a.contains("hidden") && !b.contains("hidden"));
        let a: Value = serde_yaml::from_str(&a).unwrap();
        let b: Value = serde_yaml::from_str(&b).unwrap();
        assert_eq!(a["password"], b["password"]);
        assert_eq!(a["env"][0]["value"], b["env"][0]["value"]);
        let different = json!({"password":"changed"});
        assert_ne!(
            display_yaml(&old, Some(&different), "before").unwrap(),
            display_yaml(&different, Some(&old), "after").unwrap()
        );
    }
    #[test]
    fn data_cannot_spoof_an_internal_hook_marker() {
        let a=objects(&json!({"manifest":"apiVersion: v1\nkind: Secret\nmetadata: {name: actual}\n__kaptan_hook: true"}),"ns",&discovery()).unwrap();
        let d = changes(&a, &Objects::new()).unwrap();
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].action, "delete");
        assert!(!d[0].hook);
    }
    #[test]
    fn merge_keys_are_applied_before_resource_identity() {
        let a = objects(
            &json!({"manifest":"apiVersion: v1\nkind: Secret\nmetadata:\n  <<: {name: actual}"}),
            "ns",
            &discovery(),
        )
        .unwrap();
        assert_eq!(a.keys().next().unwrap().3, "actual");
    }
}
