use super::{command, helm, lock_target, plan, scope, ApiError, FilePath, SharedState};
use axum::{
    extract::{Path, Query, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue},
    Json,
};
use k8s_openapi::api::core::v1::Secret;
use kube::Api;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ValuesQuery {
    ns: String,
    name: String,
    revision: i64,
}

#[derive(Serialize)]
pub struct FullValues {
    ctx: String,
    ns: String,
    name: String,
    revision: i64,
    values_yaml: String,
    computed_yaml: String,
}

pub(super) fn user_values(release: &Value) -> Result<Value, ApiError> {
    if release["config"].is_null() {
        return Ok(Value::Object(Default::default()));
    }
    plan::parse_values(&serde_json::to_string(&release["config"])?)
}

pub async fn get(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Query(query): Query<ValuesQuery>,
) -> Result<(HeaderMap, Json<FullValues>), ApiError> {
    plan::validate_target(&query.ns, &query.name)?;
    if query.revision < 1 {
        return Err(ApiError::bad("Укажите revision release"));
    }
    let _slot = state
        .helm_upgrades
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            ApiError::conflict("Уже выполняются две операции Helm; повторите после их завершения")
        })?;
    let target = lock_target(&state, &ctx, &query.ns, &query.name)?;
    let result = tokio::time::timeout(Duration::from_secs(45), async {
        let scoped = scope::Scope::new(&ctx, Some(&target.binding)).await?;
        let client = scoped.client(&ctx).await?;
        let latest = helm::latest_release_meta(client.clone(), &query.ns, &query.name).await?;
        super::check_revision(query.revision, latest.revision, &latest.status)?;
        let (release, before) = helm::release_snapshot(
            client.clone(),
            &query.ns,
            &query.name,
            query.revision,
            &latest.storage_key,
        )
        .await?;
        let helm_path = helm::find_helm()
            .ok_or_else(|| ApiError::not_found("Helm CLI не найден"))?
            .canonicalize()?;
        let computed = read(
            &helm_path,
            &scoped,
            &ctx,
            &query.ns,
            &query.name,
            query.revision,
            &release["config"],
        )
        .await?;
        let secrets: Api<Secret> = Api::namespaced(client.clone(), &query.ns);
        let after = secrets.get_metadata(&latest.storage_key).await?.metadata;
        if before.uid.is_none()
            || before.resource_version.is_none()
            || before.uid != after.uid
            || before.resource_version != after.resource_version
        {
            return Err(ApiError::conflict(
                "Release изменился при загрузке values. Обновите карточку",
            ));
        }
        let latest = helm::latest_release_meta(client, &query.ns, &query.name).await?;
        super::check_revision(query.revision, latest.revision, &latest.status)?;
        scoped.verify(&ctx)?;
        let values_yaml = editable_yaml(&user_values(&release)?)?;
        let computed_yaml = editable_yaml(&computed)?;
        Ok(FullValues {
            ctx,
            ns: query.ns,
            name: query.name,
            revision: query.revision,
            values_yaml,
            computed_yaml,
        })
    })
    .await
    .map_err(|_| ApiError::bad("Загрузка values заняла больше 45 секунд. Повторите попытку"))??;
    let mut headers = HeaderMap::new();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok((headers, Json(result)))
}

fn args(ns: &str, name: &str, revision: i64) -> Vec<String> {
    [
        "get",
        "values",
        name,
        "--namespace",
        ns,
        "--revision",
        &revision.to_string(),
        "--all",
        "--output",
        "json",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect()
}

pub(super) async fn read(
    helm_path: &FilePath,
    scoped: &scope::Scope,
    ctx: &str,
    ns: &str,
    name: &str,
    revision: i64,
    overrides: &Value,
) -> Result<Value, ApiError> {
    let bytes = command(
        helm_path,
        &args(ns, name, revision),
        Some((scoped, ctx)),
        Duration::from_secs(25),
        None,
    )
    .await?;
    let text = std::str::from_utf8(&bytes)
        .map_err(|_| ApiError::bad("Helm вернул некорректный JSON values"))?;
    let mut values = plan::parse_values(text)?;
    if overrides.is_object() {
        let overrides = plan::parse_values(&serde_json::to_string(overrides)?)?;
        restore_nulls(&mut values, &overrides);
    }
    editable_yaml(&values)?;
    Ok(values)
}

fn editable_yaml(values: &Value) -> Result<String, ApiError> {
    let yaml = serde_yaml::to_string(values)
        .map_err(|_| ApiError::bad("Не удалось подготовить YAML values"))?;
    plan::parse_values(&yaml)?;
    Ok(yaml)
}

fn restore_nulls(values: &mut Value, overrides: &Value) {
    let (Some(values), Some(overrides)) = (values.as_object_mut(), overrides.as_object()) else {
        return;
    };
    for (key, value) in overrides {
        if value.is_null() {
            values.entry(key.clone()).or_insert(Value::Null);
        } else if value.is_object() {
            if let Some(existing) = values.get_mut(key) {
                restore_nulls(existing, value);
            } else {
                let mut missing = serde_json::json!({});
                restore_nulls(&mut missing, value);
                if missing.as_object().is_some_and(|v| !v.is_empty()) {
                    values.insert(key.clone(), missing);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_editor_gets_only_user_supplied_values_with_their_nulls() {
        let release = json!({"config": {"replicas": 3, "ingress": {"enabled": null}}, "chart": {"values": {"replicas": 1, "image": "app:1"}}});
        assert_eq!(user_values(&release).unwrap(), json!({"replicas": 3, "ingress": {"enabled": null}}));
        assert_eq!(user_values(&json!({"config": null})).unwrap(), json!({}));
        assert_eq!(user_values(&json!({})).unwrap(), json!({}));
    }

    #[test]
    fn full_values_command_is_read_only_and_pins_namespace_and_revision() {
        assert_eq!(
            args("stage", "api", 7),
            [
                "get",
                "values",
                "api",
                "--namespace",
                "stage",
                "--revision",
                "7",
                "--all",
                "--output",
                "json"
            ]
        );
    }

    #[test]
    fn retaining_deletions_does_not_remerge_arrays_or_override_helm_global_values() {
        let mut full = json!({"replicas":2,"ports":[443],"probe":{"exec":{"command":["check"]}},"child":{"global":{"region":"parent"}},"extra":{"default":true}});
        let config = json!({"replicas":2,"ports":[443],"probe":{"httpGet":null},"child":{"global":{"region":null}},"removed":null,"extra":{"secret":null}});
        restore_nulls(&mut full, &config);
        assert_eq!(
            full,
            json!({"replicas":2,"ports":[443],"probe":{"exec":{"command":["check"]},"httpGet":null},"child":{"global":{"region":"parent"}},"removed":null,"extra":{"default":true,"secret":null}})
        );
        let once = full.clone();
        restore_nulls(&mut full, &config);
        assert_eq!(full, once);
        assert_eq!(
            plan::parse_values(&editable_yaml(&full).unwrap()).unwrap(),
            full
        );
    }

    #[test]
    fn omitted_subtrees_retain_only_null_deletions() {
        let mut full = json!({"conflict":"computed"});
        restore_nulls(
            &mut full,
            &json!({"missing":{"deep":{"deleted":null,"ignored":1}},"conflict":{"deleted":null},"no_nulls":{"ignored":1}}),
        );
        assert_eq!(
            full,
            json!({"conflict":"computed","missing":{"deep":{"deleted":null}}})
        );
    }

    #[test]
    fn full_editor_values_must_fit_the_same_limits_as_preview() {
        assert!(editable_yaml(&json!({"huge":"x".repeat(512 * 1024)})).is_err());
        assert!(editable_yaml(&json!([])).is_err());
        assert_eq!(editable_yaml(&json!({})).unwrap(), "{}\n");
    }
}
