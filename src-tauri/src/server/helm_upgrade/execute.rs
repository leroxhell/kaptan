use super::{
    cli::{command, file_digest, file_stamp, upgrade_args, MAX_ARCHIVE},
    plan::{self, Objects},
    preview::{verify_current, verify_render_identity},
    registry::{finish, lock_target, update, TargetGuard},
    scope, Prepared, StartRequest, UpgradeStatus, PREVIEW_TTL,
};
use crate::{error::ApiError, helm, state::SharedState};
use axum::{
    extract::{Path, State},
    Json,
};
use futures::FutureExt;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use tokio::sync::OwnedSemaphorePermit;

pub async fn start(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Json(body): Json<StartRequest>,
) -> Result<Json<UpgradeStatus>, ApiError> {
    let mut entries = state.helm_upgrades.entries.write().await;
    let entry = entries.get_mut(&body.preview_id).ok_or_else(|| {
        ApiError::not_found("Предпросмотр истёк или приложение перезапущено. Повторите проверку")
    })?;
    if let Some(status) = &entry.status {
        if status.ctx != ctx {
            return Err(ApiError::conflict(
                "Предпросмотр принадлежит другому контексту",
            ));
        }
        return Ok(Json(status.clone()));
    }
    let prepared = entry
        .prepared
        .as_ref()
        .ok_or_else(|| ApiError::not_found("Предпросмотр недоступен"))?
        .clone();
    if prepared.public.ctx != ctx {
        return Err(ApiError::conflict(
            "Предпросмотр принадлежит другому контексту",
        ));
    }
    if entry.created.elapsed() >= PREVIEW_TTL {
        return Err(ApiError::conflict("Предпросмотр истёк. Повторите проверку"));
    }
    let target = lock_target(&state, &ctx, &prepared.public.ns, &prepared.public.name)?;
    let slot = state
        .helm_upgrades
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| ApiError::conflict("Уже выполняются две операции Helm; повторите позже"))?;
    let (resource_manifest, hooks) = resource_identities(&prepared.rendered)?;
    let status = UpgradeStatus {
        id: body.preview_id.clone(),
        ctx,
        ns: prepared.public.ns.clone(),
        name: prepared.public.name.clone(),
        phase: "checking".into(),
        message: "Повторная проверка ревизии, chart и итогового рендера…".into(),
        revision: None,
        release_status: None,
        started_at: jiff::Timestamp::now().to_string(),
        finished_at: None,
        resource_manifest,
        hooks,
    };
    entry.status = Some(status.clone());
    drop(entries);
    let id = body.preview_id;
    tokio::spawn(async move {
        let timeout = Duration::from_secs(prepared.public.timeout_seconds * 3 + 360);
        let outcome = std::panic::AssertUnwindSafe(tokio::time::timeout(
            timeout,
            run_tracked(state.clone(), prepared, target, slot),
        ))
        .catch_unwind()
        .await;
        if !matches!(outcome, Ok(Ok(()))) {
            finish(
                &state,
                &id,
                "uncertain",
                "Наблюдение за Helm прервано. Проверьте состояние release и ресурсов перед повторным действием.".into(),
                None,
            )
            .await;
        }
    });
    Ok(Json(status))
}

async fn run_tracked(
    state: SharedState,
    p: Arc<Prepared>,
    _target: TargetGuard,
    _slot: OwnedSemaphorePermit,
) {
    let preflight = tokio::time::timeout(Duration::from_secs(120), async {
        verify_current(&p).await?;
        if file_stamp(&p.helm_path)? != p.helm_stamp
            || file_digest(&p.chart_path, MAX_ARCHIVE)? != p.chart_digest
            || file_digest(&p.values_path, plan::MAX_MANIFEST as u64)? != p.values_digest
        {
            return Err(ApiError::conflict(
                "CLI, chart или values изменились после проверки; создайте новый предпросмотр",
            ));
        }
        let scoped = scope::Scope::new(&p.public.ctx, Some(&p.binding)).await?;
        let args = upgrade_args(
            &p.public.name,
            &p.public.ns,
            &p.chart_path,
            &p.values_path,
            p.public.timeout_seconds,
            p.major,
            true,
        );
        let dry = command(
            &p.helm_path,
            &args,
            Some((&scoped, &p.public.ctx)),
            Duration::from_secs(60),
            None,
        )
        .await?;
        let release = plan::release_json(&dry)?;
        verify_render_identity(
            &release,
            &p.public.name,
            &p.public.ns,
            p.public.revision,
            &p.public.chart,
            &p.public.chart_version,
        )?;
        if plan::objects(&release, &p.public.ns, &p.resources)? != p.rendered {
            return Err(ApiError::conflict("Chart сгенерировал другой манифест (например, lookup или случайные значения). Применение остановлено; повторите проверку"));
        }
        verify_current(&p).await?;
        scoped.ensure_execution_window(Duration::from_secs(p.public.timeout_seconds * 3 + 60))?;
        Ok::<_, ApiError>(scoped)
    })
    .await;
    let scoped = match preflight
        .unwrap_or_else(|_| Err(ApiError::bad("Повторная проверка заняла больше 120 секунд")))
    {
        Ok(scoped) => scoped,
        Err(error) => {
            finish(
                &state,
                &p.public.id,
                "failed",
                format!("{}. Применение не запускалось.", error.message),
                None,
            )
            .await;
            return;
        }
    };
    update(
        &state,
        &p.public.id,
        "running",
        "Upgrade запущен: Helm обновляет release и ожидает готовности ресурсов и Job. Состояние ресурсов доступно во вкладке «Ресурсы».".into(),
    )
    .await;
    let result = async {
        let args = upgrade_args(
            &p.public.name,
            &p.public.ns,
            &p.chart_path,
            &p.values_path,
            p.public.timeout_seconds,
            p.major,
            false,
        );
        command(
            &p.helm_path,
            &args,
            Some((&scoped, &p.public.ctx)),
            Duration::from_secs(p.public.timeout_seconds * 3 + 60),
            None,
        )
        .await
    }
    .await;
    let observed = tokio::time::timeout(Duration::from_secs(25), async {
        let observed_scope = scope::Scope::new(&p.public.ctx, Some(&p.binding)).await?;
        let client = observed_scope.client(&p.public.ctx).await?;
        let latest =
            helm::latest_release_meta(client.clone(), &p.public.ns, &p.public.name).await?;
        let (release, _) = helm::release_snapshot(
            client,
            &p.public.ns,
            &p.public.name,
            latest.revision,
            &latest.storage_key,
        )
        .await?;
        Ok::<_, ApiError>((latest, release))
    })
    .await;
    match observed {
        Ok(Ok((meta, release))) => {
            let stored_values = if release["config"].is_null() {
                json!({})
            } else {
                release["config"].clone()
            };
            let expected_values = same_values(&stored_values, &p.values);
            let ours = meta.revision == p.public.revision + 1
                && expected_values
                && release["chart"]["metadata"]["name"] == p.public.chart
                && release["chart"]["metadata"]["version"] == p.public.chart_version;
            let render_matches = plan::objects(&release, &p.public.ns, &p.resources)
                .is_ok_and(|objects| objects == p.rendered);
            let observed = Some((meta.revision, meta.status.clone()));
            if result.is_ok() && ours && render_matches && meta.status == "deployed" {
                finish(
                    &state,
                    &p.public.id,
                    "complete",
                    "Upgrade выполнен: Helm завершил проверку готовности. Новая revision подтверждена в кластере.".into(),
                    observed,
                )
                .await;
            } else if ours && meta.status == "failed" {
                let detail = result
                    .err()
                    .map(|e| e.message)
                    .unwrap_or_else(|| "Helm сообщил статус failed".into());
                finish(
                    &state,
                    &p.public.id,
                    "failed",
                    format!("Upgrade не выполнен: {detail}. Часть ресурсов могла измениться; проверьте ресурсы и историю release."),
                    observed,
                )
                .await;
            } else {
                let detail = result.err().map(|e| e.message).unwrap_or_else(|| {
                    if !render_matches {
                        "Фактический манифест отличается от предпросмотра".into()
                    } else {
                        "Результат CLI не совпал с текущей revision".into()
                    }
                });
                finish(
                    &state,
                    &p.public.id,
                    "uncertain",
                    format!("{detail}. Итог Upgrade не подтверждён. Проверьте статус и ресурсы; автоматический повтор не выполняется."),
                    observed,
                )
                .await;
            }
        }
        _ => {
            finish(
                &state,
                &p.public.id,
                "uncertain",
                "Не удалось подтвердить результат в Kubernetes. Upgrade мог примениться; проверьте подключение, ресурсы и историю перед следующей операцией.".into(),
                None,
            )
            .await;
        }
    }
}

pub(super) fn same_values(stored: &Value, submitted: &Value) -> bool {
    match (stored, submitted) {
        (Value::Number(a), Value::Number(b)) => {
            match (a.as_i64(), b.as_i64(), a.as_u64(), b.as_u64()) {
                (Some(x), Some(y), _, _) => x == y,
                (_, _, Some(x), Some(y)) => x == y,
                _ => a.as_f64().zip(b.as_f64()).is_some_and(|(x, y)| x == y),
            }
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(x, y)| same_values(x, y))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, x)| b.get(key).is_some_and(|y| same_values(x, y)))
        }
        _ => stored == submitted,
    }
}

fn resource_identities(objects: &Objects) -> Result<(String, Vec<Value>), ApiError> {
    let mut manifest = Vec::new();
    let mut hooks = Vec::new();
    for object in objects.values() {
        let hook = object.hook;
        let object = &object.value;
        let mut identity = json!({"apiVersion":object["apiVersion"],"kind":object["kind"],"metadata":{"name":object["metadata"]["name"]}});
        if let Some(ns) = object.pointer("/metadata/namespace") {
            identity["metadata"]["namespace"] = ns.clone();
        }
        let yaml = serde_yaml::to_string(&identity)
            .map_err(|_| ApiError::internal("Не удалось сериализовать идентичность ресурса"))?;
        if hook {
            hooks.push(json!({"name":object["metadata"]["name"],"manifest":yaml}));
        } else {
            manifest.push(yaml);
        }
    }
    Ok((manifest.join("---\n"), hooks))
}

#[cfg(test)]
mod tests {
    use super::super::registry::Entry;
    use super::*;
    use std::time::Instant;

    #[test]
    fn stored_values_match_when_helm_rewrites_whole_floats_as_integers() {
        let submitted =
            json!({"ratio": 1.0, "replicas": 3, "nested": {"weights": [0.5, 2.0]}, "name": "api"});
        let stored =
            json!({"ratio": 1, "replicas": 3, "nested": {"weights": [0.5, 2]}, "name": "api"});
        assert!(same_values(&stored, &submitted));
        assert!(!same_values(&json!({"ratio": 1.5}), &json!({"ratio": 1})));
        assert!(!same_values(&json!({"a": 1}), &json!({"a": 1, "b": 2})));
        assert!(!same_values(&json!({"a": "1"}), &json!({"a": 1})));
        assert!(same_values(&json!(u64::MAX), &json!(u64::MAX)));
    }
    #[tokio::test]
    async fn completed_id_retries_return_the_same_operation_and_reject_other_contexts() {
        let state = Arc::new(crate::state::AppState::new("test".into()));
        let status = UpgradeStatus {
            id: "used-once".into(),
            ctx: "stage".into(),
            ns: "apps".into(),
            name: "api".into(),
            phase: "complete".into(),
            message: "complete".into(),
            revision: Some(4),
            release_status: Some("deployed".into()),
            started_at: "2026-09-14T10:00:00Z".into(),
            finished_at: Some("2026-09-14T10:01:00Z".into()),
            resource_manifest: String::new(),
            hooks: vec![],
        };
        state.helm_upgrades.entries.write().await.insert(
            status.id.clone(),
            Entry {
                prepared: None,
                status: Some(status),
                created: Instant::now(),
            },
        );
        for _ in 0..2 {
            let result = start(
                State(state.clone()),
                Path("stage".into()),
                Json(StartRequest {
                    preview_id: "used-once".into(),
                }),
            )
            .await
            .unwrap();
            assert_eq!(result.0.phase, "complete");
            assert_eq!(result.0.revision, Some(4));
        }
        assert!(start(
            State(state.clone()),
            Path("prod".into()),
            Json(StartRequest {
                preview_id: "used-once".into()
            })
        )
        .await
        .is_err());
        assert!(start(
            State(state.clone()),
            Path("stage".into()),
            Json(StartRequest {
                preview_id: "unknown".into()
            })
        )
        .await
        .is_err());
        assert!(state.helm_upgrades.targets.lock().unwrap().is_empty());
    }
    #[test]
    fn operation_resource_identities_never_include_secret_values() {
        let mut objects = Objects::new();
        objects.insert(("".into(),"Secret".into(),"prod".into(),"auth".into()),plan::ManifestObject{value:json!({"apiVersion":"v1","kind":"Secret","metadata":{"name":"auth","namespace":"prod","annotations":{"sensitive":"dont-show"}},"data":{"password":"fixture-sensitive"}}),hook:false});
        let (manifest, hooks) = resource_identities(&objects).unwrap();
        assert!(hooks.is_empty());
        assert!(!manifest.contains("fixture-sensitive"));
        assert!(!manifest.contains("dont-show"));
        assert!(manifest.contains("auth"));
    }
}
