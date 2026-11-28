use portable_pty::CommandBuilder;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const ZSHENV: &str = r#"# Kaptan: load the user's own .zshenv, then come back for the rest.
ZDOTDIR="$KAPTAN_USER_ZDOTDIR"
[[ -f "$ZDOTDIR/.zshenv" ]] && builtin source "$ZDOTDIR/.zshenv"
KAPTAN_USER_ZDOTDIR="${ZDOTDIR:-$HOME}"
ZDOTDIR="$KAPTAN_ZDOTDIR"
"#;

const ZPROFILE: &str = r#"ZDOTDIR="$KAPTAN_USER_ZDOTDIR"
[[ -f "$ZDOTDIR/.zprofile" ]] && builtin source "$ZDOTDIR/.zprofile"
ZDOTDIR="$KAPTAN_ZDOTDIR"
"#;

const ZSHRC: &str = r#"ZDOTDIR="$KAPTAN_USER_ZDOTDIR"
[[ -f "$ZDOTDIR/.zshrc" ]] && builtin source "$ZDOTDIR/.zshrc"
# A prompt without any colour is the system default or close to it: colour
# it and name the cluster. Themed prompts are left exactly as they are.
if [[ "${KAPTAN_PROMPT:-auto}" == always || ( "${KAPTAN_PROMPT:-auto}" == auto && "$PS1" != *'%F'* && "$PS1" != *'%{'* && "$PS1" != *'%K'* && "$PS1" != *$'\e'* ) ]]; then
  # Raw escape sequences rather than %F{…}: zsh drops %F colours its
  # terminfo entry for $TERM does not list (a TERM=xterm from a dotfile is
  # enough), while xterm.js renders these whatever TERM says.
  _kaptan_c="${KAPTAN_CLUSTER_COLOR:-#60a5fa}"
  if [[ ${#_kaptan_c} == 7 && $_kaptan_c == '#'[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F] ]]; then
    _kaptan_fg=$'\e[38;2;'$(( 16#${_kaptan_c:1:2} ))';'$(( 16#${_kaptan_c:3:2} ))';'$(( 16#${_kaptan_c:5:2} ))'m'
  else
    _kaptan_fg=$'\e[34m'
  fi
  _kaptan_off=$'\e[0m'
  PROMPT="%{${_kaptan_fg}%}⎈ ${KAPTAN_CLUSTER}%{${_kaptan_off}%} %{"$'\e[38;5;141m'"%}%n@%m%{${_kaptan_off}%} %{"$'\e[38;5;110m'"%}%1~%{${_kaptan_off}%} %(?.%{"$'\e[38;5;76m'"%}.%{"$'\e[38;5;203m'"%})%#%{${_kaptan_off}%} "
  RPROMPT=""
  unset _kaptan_c _kaptan_fg _kaptan_off
fi
ZDOTDIR="$KAPTAN_ZDOTDIR"
"#;

const ZLOGIN: &str = r#"ZDOTDIR="$KAPTAN_USER_ZDOTDIR"
[[ -f "$ZDOTDIR/.zlogin" ]] && builtin source "$ZDOTDIR/.zlogin"
unset KAPTAN_ZDOTDIR KAPTAN_USER_ZDOTDIR
"#;

const BASHRC: &str = r#"# Kaptan: the login files bash -l would read, then the prompt.
[ -f /etc/profile ] && . /etc/profile
if [ -f "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile"
elif [ -f "$HOME/.bash_login" ]; then . "$HOME/.bash_login"
elif [ -f "$HOME/.profile" ]; then . "$HOME/.profile"
fi
case "${KAPTAN_PROMPT:-auto}" in
  off) ;;
  *)
    if [ "${KAPTAN_PROMPT:-auto}" = always ] || ! printf '%s' "$PS1" | grep -q -e '\\e\[' -e '\\033\[' -e '\\\[' -e "$(printf '\033')"; then
      _kaptan_rgb="$(printf '%s' "${KAPTAN_CLUSTER_COLOR:-#60a5fa}" | sed -n 's/^#\(..\)\(..\)\(..\)$/\1 \2 \3/p')"
      if [ -n "$_kaptan_rgb" ]; then set -- $_kaptan_rgb; _kaptan_fg="38;2;$((16#$1));$((16#$2));$((16#$3))"; else _kaptan_fg="34"; fi
      PS1="\[\e[${_kaptan_fg}m\]⎈ ${KAPTAN_CLUSTER}\[\e[0m\] \[\e[38;5;141m\]\u@\h\[\e[0m\] \[\e[38;5;110m\]\W\[\e[0m\] \[\e[38;5;76m\]\\\$\[\e[0m\] "
      unset _kaptan_rgb _kaptan_fg
      set --
    fi
    ;;
esac
"#;

struct Files { zsh: PathBuf, bashrc: PathBuf }

fn files() -> Option<&'static Files> {
    static FILES: OnceLock<Option<Files>> = OnceLock::new();
    FILES.get_or_init(|| match create(&crate::kubecfg::credential_dir()) {
        Ok(files) => Some(files),
        Err(e) => {
            tracing::warn!("shell integration unavailable, terminals use the plain prompt: {e}");
            None
        }
    }).as_ref()
}

fn create(base: &Path) -> std::io::Result<Files> {
    use std::io::Write;
    #[cfg(unix)]
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    let root = base.join(format!("kaptan-shell-{:016x}", rand::random::<u64>()));
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(&root)?;
    let zsh = root.join("zsh");
    builder.create(&zsh)?;
    let write = |path: PathBuf, body: &str| -> std::io::Result<()> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        options.open(path)?.write_all(body.as_bytes())
    };
    write(zsh.join(".zshenv"), ZSHENV)?;
    write(zsh.join(".zprofile"), ZPROFILE)?;
    write(zsh.join(".zshrc"), ZSHRC)?;
    write(zsh.join(".zlogin"), ZLOGIN)?;
    let bashrc = root.join("bashrc");
    write(bashrc.clone(), BASHRC)?;
    Ok(Files { zsh, bashrc })
}

pub fn sweep(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        if entry.file_name().to_str().is_some_and(|n| n.starts_with("kaptan-shell-")) && entry.file_type().is_ok_and(|t| t.is_dir()) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

fn prompt_label(cluster: &str) -> String {
    cluster.chars().take(64).map(|c| if c.is_alphanumeric() || "._:/@-".contains(c) { c } else { '_' }).collect()
}

fn valid_color(c: &str) -> bool {
    c.len() == 7 && c.starts_with('#') && c[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn command(shell: &str, cluster: &str, color: Option<&str>) -> CommandBuilder {
    let mut cmd = CommandBuilder::new(shell);
    let name = Path::new(shell).file_name().and_then(|n| n.to_str()).unwrap_or_default();
    let label = prompt_label(cluster);
    cmd.env("KAPTAN_CLUSTER", &label);
    if let Some(c) = color.filter(|c| valid_color(c)) { cmd.env("KAPTAN_CLUSTER_COLOR", c); }
    match (name, files()) {
        ("zsh", Some(f)) => {
            let user = std::env::var("ZDOTDIR").ok().filter(|d| !d.is_empty()).or_else(|| std::env::var("HOME").ok()).unwrap_or_default();
            cmd.arg("-l");
            cmd.env("ZDOTDIR", &f.zsh);
            cmd.env("KAPTAN_ZDOTDIR", &f.zsh);
            cmd.env("KAPTAN_USER_ZDOTDIR", user);
        }
        ("bash", Some(f)) => {
            cmd.arg("--rcfile");
            cmd.arg(&f.bashrc);
            cmd.arg("-i");
        }
        ("zsh" | "bash", None) => cmd.arg("-l"),
        _ => {}
    }
    cmd
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn prompt(shell: &str, home: &Path, rc: Option<(&str, &str)>) -> Option<String> {
        if !Path::new(shell).exists() { return None; }
        if let Some((file, body)) = rc { std::fs::write(home.join(file), body).unwrap(); }
        let builder = command(shell, "prod-east", Some("#60a5fa"));
        let argv: Vec<String> = builder.get_argv().iter().map(|a| a.to_string_lossy().into_owned()).collect();
        let mut c = Command::new(&argv[0]);
        c.args(&argv[1..]);
        if shell.ends_with("zsh") { c.arg("-i"); }
        c.arg("-c").arg(if shell.ends_with("zsh") { "print -rnP -- \"$PS1\"" } else { "printf '%s' \"$PS1\"" });
        c.env_clear().env("HOME", home).env("PATH", "/usr/bin:/bin").env("TERM", "xterm-256color");
        for (k, v) in builder.iter_full_env_as_str() { if k.starts_with("KAPTAN") || k == "ZDOTDIR" { c.env(k, v); } }
        c.env("KAPTAN_USER_ZDOTDIR", home);
        Some(String::from_utf8_lossy(&c.output().ok()?.stdout).trim().to_string())
    }

    #[test]
    fn plain_prompts_get_colour_and_themed_ones_are_left_alone() {
        let home = std::env::temp_dir().join(format!("kaptan-shell-test-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&home).unwrap();
        if let Some(plain) = prompt("/bin/zsh", &home, Some((".zshrc", "PROMPT='%n@%m %1~ %# '\nexport FROM_USER_RC=1\n"))) {
            assert!(plain.contains("\u{1b}[38;2;96;165;250m⎈ prod-east\u{1b}[0m"), "{plain:?}");
            assert!(plain.contains("\u{1b}[38;5;141m"), "{plain:?}");
        }
        if let Some(term) = prompt("/bin/zsh", &home, Some((".zshrc", "export TERM=xterm\nPROMPT='%n@%m %1~ %# '\n"))) {
            assert!(term.contains("\u{1b}[38;2;96;165;250m") && term.contains("\u{1b}[38;5;141m") && term.contains("\u{1b}[38;5;76m"), "{term:?}");
        }
        if let Some(themed) = prompt("/bin/zsh", &home, Some((".zshrc", "PROMPT='%F{red}mine%f %# '\n"))) {
            assert!(themed.contains("mine") && !themed.contains("⎈"), "a coloured prompt is the user's theme: {themed:?}");
        }
        if let Some(off) = prompt("/bin/zsh", &home, Some((".zshrc", "export KAPTAN_PROMPT=off\nPROMPT='plain %# '\n"))) {
            assert!(off.starts_with("plain ") && !off.contains("⎈"), "{off:?}");
        }
        if let Some(bash) = prompt("/bin/bash", &home, Some((".bash_profile", "PS1='\\h:\\W \\u\\$ '\n"))) {
            assert!(bash.contains("38;2;96;165;250") && bash.contains("prod-east"), "{bash}");
        }
        std::fs::remove_dir_all(&home).ok();
    }

    #[test]
    fn colors_and_labels_cannot_inject_into_the_prompt() {
        assert_eq!(prompt_label("prod-east.k8s"), "prod-east.k8s");
        assert_eq!(prompt_label("прод кластер"), "прод_кластер");
        let hostile = prompt_label("x$(rm -rf ~)`id`\\%{}'\" ");
        assert!(!hostile.chars().any(|c| "$`\\%{}()'\" ".contains(c)), "{hostile}");
        assert!(valid_color("#60a5fa"));
        assert!(!valid_color("red") && !valid_color("#60a5fa;rm") && !valid_color("#12345"));
    }
}
