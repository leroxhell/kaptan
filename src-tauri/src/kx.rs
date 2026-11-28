use kube::api::{ApiResource, DynamicObject};
use kube::{Api, Client};
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
pub struct Gvp {
    #[serde(default)]
    pub group: String,
    pub version: String,
    pub plural: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub namespaced: bool,
    pub ns: Option<String>,
}

pub fn api_resource(group: &str, version: &str, kind: &str, plural: &str) -> ApiResource {
    let api_version = if group.is_empty() {
        version.to_string()
    } else {
        format!("{}/{}", group, version)
    };
    ApiResource {
        group: group.to_string(),
        version: version.to_string(),
        api_version,
        kind: kind.to_string(),
        plural: plural.to_string(),
    }
}

impl Gvp {
    pub fn trusted_kind(&self) -> &str {
        match (self.group.as_str(), self.plural.as_str()) {
            ("", "secrets") => "Secret",
            ("", "configmaps") => "ConfigMap",
            _ => &self.kind,
        }
    }

    pub fn api_resource(&self) -> ApiResource {
        api_resource(&self.group, &self.version, &self.kind, &self.plural)
    }

    pub fn api(&self, client: Client) -> Api<DynamicObject> {
        let ar = self.api_resource();
        match (self.namespaced, self.ns.as_deref()) {
            (true, Some(ns)) if !ns.is_empty() => Api::namespaced_with(client, ns, &ar),
            _ => Api::all_with(client, &ar),
        }
    }
}

pub fn strip_managed_fields(obj: &mut DynamicObject) {
    obj.metadata.managed_fields = None;
}

#[cfg(test)]
mod tests {
    use super::Gvp;

    fn gvp(group: &str, plural: &str, kind: &str) -> Gvp {
        Gvp { group: group.into(), version: "v1".into(), plural: plural.into(), kind: kind.into(), namespaced: true, ns: None }
    }

    #[test]
    fn secret_and_configmap_kinds_come_from_the_resource_not_the_client() {
        assert_eq!(gvp("", "secrets", "").trusted_kind(), "Secret");
        assert_eq!(gvp("", "secrets", "Pod").trusted_kind(), "Secret");
        assert_eq!(gvp("", "configmaps", "Whatever").trusted_kind(), "ConfigMap");
        assert_eq!(gvp("apps", "deployments", "Deployment").trusted_kind(), "Deployment");
        assert_eq!(gvp("example.com", "secrets", "Secret").trusted_kind(), "Secret");
        assert_eq!(gvp("example.com", "secrets", "Vault").trusted_kind(), "Vault");
    }
}
