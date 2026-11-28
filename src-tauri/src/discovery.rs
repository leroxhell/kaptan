use futures::{stream, StreamExt};
use kube::core::GroupVersion;
use kube::discovery::{self, ApiCapabilities, ApiResource, Discovery};
use kube::Client;

const CONCURRENCY: usize = 8;

pub struct Discovered {
    pub resources: Vec<(ApiResource, ApiCapabilities)>,
    pub skipped: Vec<String>,
}

pub async fn discover(client: &Client, all_versions: bool) -> Result<Discovered, kube::Error> {
    let extract = |group: &discovery::ApiGroup, out: &mut Vec<(ApiResource, ApiCapabilities)>| {
        if all_versions {
            for version in group.versions() {
                out.extend(group.versioned_resources(version));
            }
        } else {
            out.extend(group.recommended_resources());
        }
    };

    match Discovery::new(client.clone()).run_aggregated().await {
        Ok(found) if !found.has_group("") => {
            tracing::debug!("aggregated discovery not served, querying groups");
        }
        Ok(found) => {
            let mut resources = Vec::new();
            for group in found.groups() {
                extract(group, &mut resources);
            }
            return Ok(Discovered { resources, skipped: Vec::new() });
        }
        Err(error) => tracing::debug!("aggregated discovery unavailable, querying groups: {error}"),
    }

    let mut resources = Vec::new();
    extract(&discovery::group(client, "").await?, &mut resources);
    let mut targets = Vec::new();
    for group in client.list_api_groups().await?.groups {
        let preferred = group.preferred_version.as_ref().or(group.versions.first()).map(|v| v.version.clone());
        let versions: Vec<String> = if all_versions {
            group.versions.iter().map(|v| v.version.clone()).collect()
        } else {
            preferred.into_iter().collect()
        };
        targets.extend(versions.into_iter().map(|version| GroupVersion::gv(&group.name, &version)));
    }
    let mut skipped = Vec::new();
    let mut results = stream::iter(targets)
        .map(|gv| async move { (discovery::pinned_group(client, &gv).await, gv) })
        .buffer_unordered(CONCURRENCY);
    while let Some((result, gv)) = results.next().await {
        match result {
            Ok(group) => resources.extend(group.recommended_resources()),
            Err(error) => {
                tracing::warn!("discovery skipped {}/{}: {}", gv.group, gv.version, error);
                if !skipped.contains(&gv.group) {
                    skipped.push(gv.group);
                }
            }
        }
    }
    Ok(Discovered { resources, skipped })
}

#[cfg(test)]
mod tests {
    use axum::http::{Request, Response};
    use kube::client::Body;
    use serde_json::json;
    use std::convert::Infallible;

    fn cluster() -> kube::Client {
        let service = tower::service_fn(|request: Request<Body>| async move {
            let (status, body) = match request.uri().path() {
                "/api" => (200, json!({"kind":"APIVersions","versions":["v1"],"serverAddressByClientCIDRs":[]})),
                "/api/v1" => (200, json!({"kind":"APIResourceList","groupVersion":"v1","resources":[
                    {"name":"pods","singularName":"pod","namespaced":true,"kind":"Pod","verbs":["get","list","watch"]}]})),
                "/apis" => (200, json!({"kind":"APIGroupList","groups":[
                    {"name":"apps","versions":[{"groupVersion":"apps/v1","version":"v1"}],"preferredVersion":{"groupVersion":"apps/v1","version":"v1"}},
                    {"name":"metrics.k8s.io","versions":[{"groupVersion":"metrics.k8s.io/v1beta1","version":"v1beta1"}],"preferredVersion":{"groupVersion":"metrics.k8s.io/v1beta1","version":"v1beta1"}}]})),
                "/apis/apps/v1" => (200, json!({"kind":"APIResourceList","groupVersion":"apps/v1","resources":[
                    {"name":"deployments","singularName":"deployment","namespaced":true,"kind":"Deployment","verbs":["get","list","patch"]}]})),
                "/apis/metrics.k8s.io/v1beta1" => (503, json!({"kind":"Status","apiVersion":"v1","status":"Failure","code":503,"message":"service unavailable"})),
                other => panic!("unexpected discovery request {other}"),
            };
            Ok::<_, Infallible>(Response::builder().status(status).header("content-type", "application/json").body(Body::from(body.to_string().into_bytes())).unwrap())
        });
        kube::Client::new(service, "default")
    }

    #[tokio::test]
    async fn an_unavailable_api_group_is_skipped_instead_of_failing_discovery() {
        let found = super::discover(&cluster(), false).await.unwrap();
        let mut kinds: Vec<_> = found.resources.iter().map(|(ar, _)| ar.kind.as_str()).collect();
        kinds.sort();
        assert_eq!(kinds, ["Deployment", "Pod"]);
        assert_eq!(found.skipped, ["metrics.k8s.io"]);
    }
}
