use super::{
    cli::{command, file_digest, file_stamp, helm_major, upgrade_args, write_private, MAX_ARCHIVE},
    execute::same_values,
    plan,
    registry::{lock_target, prune, Entry},
    scope, values, Prepared, PreviewRequest, SecretPin, UpgradePreview, PREVIEW_TTL,
};
use crate::{error::ApiError, helm, state::SharedState};
use axum::{
    extract::{Path, State},
    Json,
};
use serde_json::Value;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

const MAX_ENTRIES: usize = 32;
const MAX_PREVIEWS: usize = 8;

pub async fn preview(
    State(state): State<SharedState>,
    Path(ctx): Path<String>,
    Json(body): Json<PreviewRequest>,
) -> Result<Json<UpgradePreview>, ApiError> {
    plan::validate_target(&body.ns, &body.name)?;
    plan::validate_source(&body.source)?;
    if body.expected_revision < 1 || !(60..=1800).contains(&body.timeout_seconds) {
        return Err(ApiError::bad(
            "Нужна актуальная revision; timeout должен быть от 60 до 1800 секунд",
        ));
    }
    let values = plan::parse_values(&body.values_yaml)?;
    let _slot = state
        .helm_upgrades
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            ApiError::conflict("Уже выполняются две операции Helm; повторите после их завершения")
        })?;
    let _target = lock_target(&state, &ctx, &body.ns, &body.name)?;
    {
        let mut entries = state.helm_upgrades.entries.write().await;
        prune(&mut entries);
        while entries.len() >= MAX_ENTRIES {
            let oldest = entries
                .iter()
                .filter(|(_, e)| {
                    e.prepared.is_none() && e.status.as_ref().is_some_and(|s| !s.active())
                })
                .min_by_key(|(_, e)| e.created)
                .map(|(id, _)| id.clone());
            if let Some(id) = oldest {
                entries.remove(&id);
            } else {
                break;
            }
        }
        entries.retain(|_, e| {
            !e.prepared.as_ref().is_some_and(|p| {
                e.status.is_none()
                    && p.public.ctx == ctx
                    && p.public.ns == body.ns
                    && p.public.name == body.name
            })
        });
        if entries.len() >= MAX_ENTRIES
            || entries.values().filter(|e| e.prepared.is_some()).count() >= MAX_PREVIEWS
        {
            return Err(ApiError::bad(
                "Слишком много недавних проверок Helm; повторите позже",
            ));
        }
    }
    let prepared = tokio::time::timeout(
        Duration::from_secs(180),
        prepare(&ctx, body, values, &_target.binding),
    )
    .await
    .map_err(|_| {
        ApiError::bad("Проверка Helm заняла больше 180 секунд. Изменения не применялись")
    })??;
    let public = prepared.public.clone();
    {
        let mut entries = state.helm_upgrades.entries.write().await;
        if entries.len() >= MAX_ENTRIES
            || entries.values().filter(|e| e.prepared.is_some()).count() >= MAX_PREVIEWS
        {
            return Err(ApiError::conflict(
                "Лимит проверок Helm занят другой операцией; повторите позже",
            ));
        }
        entries.insert(
            public.id.clone(),
            Entry {
                prepared: Some(Arc::new(prepared)),
                status: None,
                created: Instant::now(),
            },
        );
    }
    let weak = Arc::downgrade(&state);
    let id = public.id.clone();
    tokio::spawn(async move {
        tokio::time::sleep(PREVIEW_TTL).await;
        if let Some(state) = weak.upgrade() {
            let mut entries = state.helm_upgrades.entries.write().await;
            if entries.get(&id).is_some_and(|e| e.status.is_none()) {
                entries.remove(&id);
            }
        }
    });
    Ok(Json(public))
}

async fn prepare(
    ctx: &str,
    body: PreviewRequest,
    values: Value,
    binding: &[u8; 32],
) -> Result<Prepared, ApiError> {
    let scoped = scope::Scope::new(ctx, Some(binding)).await?;
    let binding = scoped.binding;
    let client = scoped.client(ctx).await?;
    let latest = helm::latest_release_meta(client.clone(), &body.ns, &body.name).await?;
    check_revision(body.expected_revision, latest.revision, &latest.status)?;
    let (release, meta) = helm::release_snapshot(
        client.clone(),
        &body.ns,
        &body.name,
        latest.revision,
        &latest.storage_key,
    )
    .await?;
    let mut baseline = None;
    let mut before_release = release.clone();
    if latest.status == "failed" {
        if let Some(deployed) = helm::release_history(client.clone(), &body.ns, &body.name)
            .await?
            .into_iter()
            .filter(|r| r.status == "deployed")
            .max_by_key(|r| r.revision)
        {
            let (old, meta) = helm::release_snapshot(
                client.clone(),
                &body.ns,
                &body.name,
                deployed.revision,
                &deployed.storage_key,
            )
            .await?;
            before_release = old;
            baseline = Some(SecretPin {
                revision: deployed.revision,
                key: deployed.storage_key,
                uid: meta
                    .uid
                    .ok_or_else(|| ApiError::bad("Отсутствует UID базовой revision"))?,
                resource_version: meta
                    .resource_version
                    .ok_or_else(|| ApiError::bad("Отсутствует resourceVersion базовой revision"))?,
            });
        }
    }
    let uid = meta
        .uid
        .filter(|v| !v.is_empty())
        .ok_or_else(|| ApiError::bad("Helm Secret UID отсутствует"))?;
    let resource_version = meta
        .resource_version
        .filter(|v| !v.is_empty())
        .ok_or_else(|| ApiError::bad("Helm Secret resourceVersion отсутствует"))?;
    let chart = release["chart"]["metadata"]["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad("В release отсутствует имя chart"))?
        .to_owned();
    let chart_version = release["chart"]["metadata"]["version"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() < 128)
        .ok_or_else(|| ApiError::bad("В release отсутствует версия chart"))?
        .to_owned();
    let helm_path = helm::find_helm()
        .ok_or_else(|| ApiError::not_found("Helm CLI не найден"))?
        .canonicalize()?;
    let helm_stamp = file_stamp(&helm_path)?;
    let version = command(
        &helm_path,
        &["version".into(), "--short".into()],
        None,
        Duration::from_secs(10),
        None,
    )
    .await?;
    let major = helm_major(&version)?;
    let old_values = values::user_values(&release)?;
    let directory = tempfile::Builder::new()
        .prefix("kaptan-helm-preview-")
        .tempdir()?;
    let values_path = directory.path().join("values.json");
    let values_bytes = serde_json::to_vec(&values)?;
    write_private(&values_path, &values_bytes)?;
    let mut pull = vec![
        "pull".into(),
        body.source.reference.clone(),
        "--version".into(),
        chart_version.clone(),
        "--destination".into(),
        directory.path().to_string_lossy().into_owned(),
    ];
    if let Some(repo) = &body.source.repository {
        pull.extend(["--repo".into(), repo.clone()]);
    }
    command(
        &helm_path,
        &pull,
        None,
        Duration::from_secs(60),
        Some(directory.path()),
    )
    .await?;
    let archives: Vec<_> = std::fs::read_dir(directory.path())?
        .filter_map(Result::ok)
        .filter(|e| {
            e.file_type().is_ok_and(|t| t.is_file())
                && e.path().extension().is_some_and(|e| e == "tgz")
        })
        .map(|e| e.path())
        .collect();
    if archives.len() != 1 {
        return Err(ApiError::bad(
            "Helm не скачал единственный архив chart; проверьте источник",
        ));
    }
    let chart_path = archives[0].clone();
    if std::fs::metadata(&chart_path)?.len() > MAX_ARCHIVE {
        return Err(ApiError::bad("Архив chart превышает 64 MiB"));
    }
    let chart_digest = file_digest(&chart_path, MAX_ARCHIVE)?;
    let chart_meta = command(
        &helm_path,
        &[
            "show".into(),
            "chart".into(),
            chart_path.to_string_lossy().into_owned(),
        ],
        None,
        Duration::from_secs(15),
        None,
    )
    .await?;
    let downloaded: Value = serde_yaml::from_slice(&chart_meta)
        .map_err(|_| ApiError::bad("Не удалось прочитать метаданные скачанного chart"))?;
    if downloaded["name"] != chart || downloaded["version"] != chart_version {
        return Err(ApiError::bad(
            "Источник вернул другой chart или версию. Изменения не применялись",
        ));
    }
    let args = upgrade_args(
        &body.name,
        &body.ns,
        &chart_path,
        &values_path,
        body.timeout_seconds,
        major,
        true,
    );
    let dry = command(
        &helm_path,
        &args,
        Some((&scoped, ctx)),
        Duration::from_secs(60),
        None,
    )
    .await?;
    let rendered_release = plan::release_json(&dry)?;
    verify_render_identity(
        &rendered_release,
        &body.name,
        &body.ns,
        latest.revision,
        &chart,
        &chart_version,
    )?;
    let discovery = scope::discovery(client).await?;
    let before = plan::objects(&before_release, &body.ns, &discovery)?;
    let rendered = plan::objects(&rendered_release, &body.ns, &discovery)?;
    let changes = plan::changes(&before, &rendered)?;
    let mut warnings = vec!["Сравнение показывает сохранённый манифест Helm и новый рендер. Изменения, внесённые напрямую в Kubernetes, могут отличаться. Проверка Helm не гарантирует прохождение всех admission-политик при применении.".into()];
    if let Some(baseline) = &baseline {
        warnings.push(format!("Последняя revision в статусе failed. Diff ресурсов рассчитан от deployed-revision {}, которую Helm использует как базу для Upgrade.",baseline.revision));
    }
    if rendered.values().any(|v| v.hook) {
        warnings.push("Upgrade запустит pre/post-upgrade hooks. Их побочные эффекты не отменяются автоматически.".into());
    }
    if before.values().any(|v| {
        v.value
            .pointer("/metadata/annotations/helm.sh~1resource-policy")
            .and_then(Value::as_str)
            == Some("keep")
    }) {
        warnings.push("У release есть ресурсы с helm.sh/resource-policy=keep: удаление из манифеста не означает удаление из кластера.".into());
    }
    if before.values().any(|v| {
        v.value
            .pointer("/metadata/labels/helm.toolkit.fluxcd.io~1name")
            .is_some()
            || v.value
                .pointer("/metadata/labels/argocd.argoproj.io~1instance")
                .is_some()
    }) {
        warnings.push("Обнаружены label GitOps. Controller может восстановить конфигурацию из Git; согласуйте изменение с источником release.".into());
    }
    if same_values(&old_values, &values) && changes.is_empty() {
        return Err(ApiError::bad("Values и ресурсы не изменились"));
    }
    let id = format!("{:032x}", rand::random::<u128>());
    let public = UpgradePreview {
        id,
        ctx: ctx.into(),
        ns: body.ns,
        name: body.name,
        revision: latest.revision,
        chart,
        chart_version,
        source: body.source,
        timeout_seconds: body.timeout_seconds,
        expires_at: (jiff::Timestamp::now()
            + jiff::SignedDuration::from_secs(PREVIEW_TTL.as_secs() as i64))
        .to_string(),
        values_before: plan::display_yaml(&old_values, Some(&values), "исходное значение")?,
        values_after: plan::display_yaml(&values, Some(&old_values), "новое значение")?,
        changes,
        warnings,
    };
    let values_digest = file_digest(&values_path, plan::MAX_MANIFEST as u64)?;
    let prepared = Prepared {
        public,
        _directory: directory,
        chart_path,
        values_path,
        chart_digest,
        values_digest,
        helm_path,
        helm_stamp,
        major,
        binding,
        baseline,
        resources: discovery,
        storage_key: latest.storage_key,
        uid,
        resource_version,
        rendered,
        values,
    };
    verify_current(&prepared).await?;
    Ok(prepared)
}

pub(super) fn check_revision(expected: i64, actual: i64, status: &str) -> Result<(), ApiError> {
    if expected != actual {
        return Err(ApiError::conflict(
            "Revision release изменилась. Обновите карточку и повторите проверку",
        ));
    }
    if !matches!(status, "deployed" | "failed") {
        return Err(ApiError::conflict(format!(
            "Release в статусе {status}; дождитесь завершения текущей операции Helm"
        )));
    }
    Ok(())
}

pub(super) async fn verify_current(p: &Prepared) -> Result<(), ApiError> {
    let scoped = scope::Scope::new(&p.public.ctx, Some(&p.binding)).await?;
    let client = scoped.client(&p.public.ctx).await?;
    let latest = helm::latest_release_meta(client.clone(), &p.public.ns, &p.public.name).await?;
    check_revision(p.public.revision, latest.revision, &latest.status)?;
    if latest.storage_key != p.storage_key {
        return Err(ApiError::conflict(
            "Хранилище Helm release изменилось; повторите проверку",
        ));
    }
    let (_, meta) = helm::release_snapshot(
        client.clone(),
        &p.public.ns,
        &p.public.name,
        latest.revision,
        &latest.storage_key,
    )
    .await?;
    if meta.uid.as_deref() != Some(&p.uid)
        || meta.resource_version.as_deref() != Some(&p.resource_version)
    {
        return Err(ApiError::conflict(
            "Release изменился после проверки. Просмотрите новый Diff",
        ));
    }
    if let Some(b) = &p.baseline {
        let (_, meta) =
            helm::release_snapshot(client, &p.public.ns, &p.public.name, b.revision, &b.key)
                .await?;
        if meta.uid.as_deref() != Some(&b.uid)
            || meta.resource_version.as_deref() != Some(&b.resource_version)
        {
            return Err(ApiError::conflict(
                "Базовая deployed-revision изменилась. Повторите проверку",
            ));
        }
    }
    scoped.verify(&p.public.ctx)?;
    Ok(())
}

pub(super) fn verify_render_identity(
    v: &Value,
    name: &str,
    ns: &str,
    revision: i64,
    chart: &str,
    version: &str,
) -> Result<(), ApiError> {
    if v["name"] != name
        || v["namespace"] != ns
        || v["version"].as_i64() != Some(revision + 1)
        || v["chart"]["metadata"]["name"] != chart
        || v["chart"]["metadata"]["version"] != version
    {
        return Err(ApiError::conflict(
            "Helm dry run вернул другой release, revision или chart",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stale_and_pending_revisions_cannot_mutate() {
        assert!(check_revision(4, 5, "deployed").is_err());
        assert!(check_revision(4, 4, "pending-upgrade").is_err());
        assert!(check_revision(4, 4, "failed").is_ok());
    }
    #[test]
    fn render_must_match_scope_chart_and_next_revision() {
        let v = json!({"name":"api","namespace":"stage","version":4,"chart":{"metadata":{"name":"app","version":"1.0.0"}}});
        assert!(verify_render_identity(&v, "api", "stage", 3, "app", "1.0.0").is_ok());
        assert!(verify_render_identity(&v, "api", "prod", 3, "app", "1.0.0").is_err());
    }
}
