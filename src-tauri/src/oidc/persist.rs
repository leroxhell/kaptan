use std::path::Path;
use std::sync::{Mutex as StdMutex, OnceLock};

pub(super) fn persist(user_name: &str, id_token: &str, new_refresh: Option<&str>) -> bool {
    static WRITING: OnceLock<StdMutex<()>> = OnceLock::new();
    let _w = WRITING
        .get_or_init(|| StdMutex::new(()))
        .lock()
        .unwrap_or_else(|p| p.into_inner());

    for path in crate::kubecfg::source_files() {
        match crate::kubecfg::with_app_kube_lock(|| persist_into(&path, user_name, id_token, new_refresh)) {
            Ok(true) => {
                tracing::info!("OIDC: persisted refreshed tokens for user '{}' into {}", user_name, path.display());
                return true;
            }
            Ok(false) => continue,
            Err(e) => {
                tracing::warn!("OIDC: could not persist tokens into {}: {}", path.display(), e);
                continue;
            }
        }
    }
    tracing::warn!("OIDC: no writable kubeconfig defines user '{}'", user_name);
    false
}

fn yaml_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

fn unquote(s: &str) -> &str {
    let s = s.trim();
    s.strip_prefix('"')
        .and_then(|r| r.strip_suffix('"'))
        .or_else(|| s.strip_prefix('\'').and_then(|r| r.strip_suffix('\'')))
        .unwrap_or(s)
}

fn splice_tokens(
    raw: &str,
    user: &str,
    id_token: &str,
    new_refresh: Option<&str>,
    expected: &serde_yaml::Value,
) -> Option<String> {
    let mut lines: Vec<String> = raw.lines().map(str::to_string).collect();

    let users_idx = lines
        .iter()
        .position(|l| l.trim_end() == "users:" && !l.starts_with([' ', '\t']))?;

    let mut starts: Vec<usize> = Vec::new();
    let mut users_end = lines.len();
    let mut item_indent: Option<usize> = None;
    for (i, line) in lines.iter().enumerate().skip(users_idx + 1) {
        let t = line.trim_start();
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        let indent = line.len() - t.len();
        let is_item = t == "-" || t.starts_with("- ");
        if indent == 0 && !is_item {
            users_end = i;
            break;
        }
        if is_item {
            match item_indent {
                None => {
                    item_indent = Some(indent);
                    starts.push(i);
                }
                Some(ii) if ii == indent => starts.push(i),
                _ => {}
            }
        }
    }

    let (start, end) = starts.iter().enumerate().find_map(|(n, &s)| {
        let e = starts.get(n + 1).copied().unwrap_or(users_end);
        let declares = lines[s..e].iter().any(|l| {
            let t = l.trim_start().trim_start_matches("- ").trim_start();
            t.strip_prefix("name:").map(|v| unquote(v) == user).unwrap_or(false)
        });
        declares.then_some((s, e))
    })?;

    let set = |lines: &mut Vec<String>, key: &str, val: &str| {
        for i in start..end.min(lines.len()) {
            let t = lines[i].trim_start();
            if t.strip_prefix(key).map(|r| r.starts_with(':')).unwrap_or(false) {
                let indent = lines[i].len() - t.len();
                lines[i] = format!("{}{}: {}", " ".repeat(indent), key, yaml_quote(val));
                return true;
            }
        }
        for i in start..end.min(lines.len()) {
            let t = lines[i].trim_start();
            if t == "config:" {
                let indent = lines[i].len() - t.len();
                lines.insert(i + 1, format!("{}{}: {}", " ".repeat(indent + 2), key, yaml_quote(val)));
                return true;
            }
        }
        false
    };

    if !set(&mut lines, "id-token", id_token) {
        return None;
    }
    if let Some(rt) = new_refresh {
        if !set(&mut lines, "refresh-token", rt) {
            return None;
        }
    }

    let mut edited = lines.join("\n");
    if raw.ends_with('\n') {
        edited.push('\n');
    }
    let reparsed: serde_yaml::Value = serde_yaml::from_str(&edited).ok()?;
    (reparsed == *expected).then_some(edited)
}

fn persist_into(
    path: &Path,
    user_name: &str,
    id_token: &str,
    new_refresh: Option<&str>,
) -> Result<bool, String> {
    let path = &std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());

    let Ok(raw) = std::fs::read_to_string(path) else {
        return Ok(false);
    };
    let Ok(mut doc) = serde_yaml::from_str::<serde_yaml::Value>(&raw) else {
        return Ok(false);
    };

    let Some(users) = doc.get_mut("users").and_then(|u| u.as_sequence_mut()) else {
        return Ok(false);
    };
    let mut touched = false;
    for entry in users.iter_mut() {
        let is_target = entry.get("name").and_then(|n| n.as_str()) == Some(user_name);
        if !is_target {
            continue;
        }
        let Some(cfg) = entry
            .get_mut("user")
            .and_then(|u| u.get_mut("auth-provider"))
            .filter(|ap| ap.get("name").and_then(|n| n.as_str()) == Some("oidc"))
            .and_then(|ap| ap.get_mut("config"))
            .and_then(|c| c.as_mapping_mut())
        else {
            continue;
        };
        cfg.insert("id-token".into(), id_token.into());
        if let Some(rt) = new_refresh {
            cfg.insert("refresh-token".into(), rt.into());
        }
        touched = true;
    }
    if !touched {
        return Ok(false);
    }

    let out = match splice_tokens(&raw, user_name, id_token, new_refresh, &doc) {
        Some(spliced) => spliced,
        None => {
            tracing::warn!(
                "OIDC: {} has an unusual layout — rewriting it wholesale, comments and formatting will not be preserved",
                path.display()
            );
            serde_yaml::to_string(&doc).map_err(|e| e.to_string())?
        }
    };

    let tmp = {
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("kubeconfig");
        path.with_file_name(format!(".{}.kaptan-tmp-{:016x}", name, rand::random::<u64>()))
    };
    let staged = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut f = open_private(&tmp)?;
        f.write_all(out.as_bytes())?;
        f.sync_all()?;
        #[cfg(unix)]
        if let Ok(meta) = std::fs::metadata(path) {
            use std::os::unix::fs::PermissionsExt;
            f.set_permissions(std::fs::Permissions::from_mode(meta.permissions().mode()))?;
        }
        if !path.exists() {
            return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "kubeconfig was removed"));
        }
        std::fs::rename(&tmp, path)?;
        if let Some(dir) = path.parent() {
            let _ = std::fs::File::open(dir).and_then(|d| d.sync_all());
        }
        Ok(())
    })();
    if let Err(e) = staged {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(true)
}

fn open_private(path: &Path) -> std::io::Result<std::fs::File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
    }
    #[cfg(not(unix))]
    {
        std::fs::OpenOptions::new().write(true).create_new(true).open(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persist_preserves_comments_formatting_and_quoting() {
        let dir = std::env::temp_dir().join(format!("kaptan-oidc-splice-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config");
        let original = r#"# work clusters -- do not commit
apiVersion: v1
kind: Config
current-context: prod

clusters:
  # production, eu-central
  - name: prod
    cluster:
      server: https://prod.example.com:6443

contexts:
  - name: prod
    context: {cluster: prod, user: sso}

users:
  - name: other
    user:
      token: untouched
  - name: sso
    user:
      auth-provider:
        name: oidc
        config:
          idp-issuer-url: https://idp.example/realms/x/
          client-id: k8s
          # refreshed automatically
          id-token: OLD_ID
          refresh-token: OLD_REFRESH
          looks-boolish: "yes"
          looks-numeric: "0755"
"#;
        std::fs::write(&path, original).unwrap();

        assert!(persist_into(&path, "sso", "NEW_ID", Some("NEW_REFRESH")).unwrap());
        let after = std::fs::read_to_string(&path).unwrap();

        assert!(after.contains("NEW_ID") && after.contains("NEW_REFRESH"));
        assert!(!after.contains("OLD_ID") && !after.contains("OLD_REFRESH"));
        assert!(after.contains("# work clusters -- do not commit"));
        assert!(after.contains("# production, eu-central"));
        assert!(after.contains("# refreshed automatically"));
        assert!(after.contains(r#"looks-boolish: "yes""#));
        assert!(after.contains(r#"looks-numeric: "0755""#));
        assert!(after.contains("token: untouched"));
        assert!(after.contains("context: {cluster: prod, user: sso}"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn persist_handles_kubectl_style_zero_indent_lists() {
        let dir = std::env::temp_dir().join(format!("kaptan-oidc-flat-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config");
        std::fs::write(
            &path,
            r#"apiVersion: v1
kind: Config
users:
- name: sso
  user:
    auth-provider:
      name: oidc
      config:
        # keep me
        id-token: OLD
        refresh-token: R1
- name: other
  user:
    token: keep-this
contexts:
- name: prod
  context:
    cluster: c
    user: sso
"#,
        )
        .unwrap();

        assert!(persist_into(&path, "sso", "NEW", Some("R2")).unwrap());
        let after = std::fs::read_to_string(&path).unwrap();
        assert!(after.contains("NEW") && after.contains("R2"));
        assert!(after.contains("# keep me"), "comment lost -> splicer fell back");
        assert!(after.contains("token: keep-this"));
        assert!(after.contains("- name: prod"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn persist_follows_a_symlinked_kubeconfig() {
        let dir = std::env::temp_dir().join(format!("kaptan-oidc-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("real")).unwrap();
        let real = dir.join("real/config");
        std::fs::write(
            &real,
            "apiVersion: v1\nkind: Config\nusers:\n  - name: sso\n    user:\n      auth-provider:\n        name: oidc\n        config:\n          id-token: OLD\n          refresh-token: R1\n",
        )
        .unwrap();
        let link = dir.join("config");
        #[cfg(unix)]
        std::os::unix::fs::symlink("real/config", &link).unwrap();

        assert!(persist_into(&link, "sso", "NEW", Some("R2")).unwrap());

        #[cfg(unix)]
        {
            assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink(), "symlink was replaced");
            let target = std::fs::read_to_string(&real).unwrap();
            assert!(target.contains("NEW") && target.contains("R2"), "real target not updated");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn persist_updates_only_the_target_user() {
        let dir = std::env::temp_dir().join(format!("kaptan-oidc-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config");
        std::fs::write(
            &path,
            r#"
apiVersion: v1
kind: Config
users:
- name: other
  user:
    token: static-token
- name: oidc-user
  user:
    auth-provider:
      name: oidc
      config:
        idp-issuer-url: https://idp.example/realms/x/
        client-id: k8s
        id-token: OLD
        refresh-token: R1
"#,
        )
        .unwrap();

        let updated = persist_into(&path, "oidc-user", "NEW_ID", Some("R2")).unwrap();
        assert!(updated);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("NEW_ID"));
        assert!(text.contains("R2"));
        assert!(!text.contains("id-token: OLD"));
        assert!(text.contains("static-token"));

        let other = dir.join("unrelated");
        std::fs::write(&other, "apiVersion: v1\nkind: Config\nclusters: []\n").unwrap();
        assert!(!persist_into(&other, "oidc-user", "X", None).unwrap());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
