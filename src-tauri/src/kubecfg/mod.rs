mod app_store;
mod fs;
mod scoped;
mod sources;

use kube::config::Kubeconfig;

pub use app_store::{app_context_names, import_kubeconfig, remove_app_context};
pub use fs::replace_private;
pub use scoped::{credential_dir, minify, sweep_orphaned_kubeconfigs, write_scoped_kubeconfig, ScopedConfig};
pub use sources::{load_kubeconfig, set_app_kube_dir, source_files, with_app_kube_lock};
pub(crate) use sources::home_dir;

pub(crate) fn context_user(kubeconfig: &Kubeconfig, ctx: &str) -> Option<String> {
    kubeconfig
        .contexts
        .iter()
        .find(|c| c.name == ctx)
        .and_then(|c| c.context.as_ref())
        .and_then(|c| c.user.clone())
}

#[cfg(test)]
const EXEC_CONFIG: &str = r#"
apiVersion: v1
kind: Config
clusters:
  - name: cluster-a
    cluster:
      server: https://cluster-a.invalid
      certificate-authority-data: ZHVtbXk=
  - name: cluster-b
    cluster:
      server: https://cluster-b.invalid
users:
  - name: kubelogin-user
    user:
      exec:
        apiVersion: client.authentication.k8s.io/v1beta1
        command: kubelogin
        args: [get-token, --login, devicecode]
  - name: raw-user
    user:
      token: raw-secret
contexts:
  - name: temporary-aks
    context:
      cluster: cluster-a
      user: kubelogin-user
      namespace: staging
  - name: temporary-raw
    context:
      cluster: cluster-b
      user: raw-user
current-context: temporary-aks
"#;
