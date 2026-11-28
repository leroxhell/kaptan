use std::path::Path;

pub fn ensure_utf8_locale() {
    let set = |name: &str| std::env::var_os(name).is_some_and(|v| !v.is_empty());
    if set("LC_ALL") || set("LC_CTYPE") || set("LANG") {
        return;
    }
    let lang = pick_locale(system_locale().as_deref(), |name| {
        Path::new("/usr/share/locale").join(name).exists() || Path::new("/usr/lib/locale").join(name).exists()
    });
    std::env::set_var("LANG", &lang);
}

fn system_locale() -> Option<String> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let out = std::process::Command::new("/usr/bin/defaults")
        .args(["read", "-g", "AppleLocale"])
        .output()
        .ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn pick_locale(system: Option<&str>, installed: impl Fn(&str) -> bool) -> String {
    let base = system.map(|s| s.split(['@', '.']).next().unwrap_or(""));
    let valid = |s: &&str| {
        let mut parts = s.split('_');
        let lang = parts.next().unwrap_or("");
        let region = parts.next();
        (2..=3).contains(&lang.len())
            && lang.chars().all(|c| c.is_ascii_lowercase())
            && region.is_some_and(|r| r.len() == 2 && r.chars().all(|c| c.is_ascii_uppercase()))
            && parts.next().is_none()
    };
    base.filter(valid)
        .map(|b| format!("{b}.UTF-8"))
        .into_iter()
        .chain(["en_US.UTF-8".to_owned()])
        .find(|name| installed(name))
        .unwrap_or_else(|| "C.UTF-8".to_owned())
}

#[cfg(test)]
mod tests {
    use super::pick_locale;

    #[test]
    fn picks_the_system_language_as_utf8_when_installed() {
        let all = |_: &str| true;
        assert_eq!(pick_locale(Some("ru_RU"), all), "ru_RU.UTF-8");
        assert_eq!(pick_locale(Some("en_GB@rg=ruzzzz"), all), "en_GB.UTF-8");
        assert_eq!(pick_locale(Some("ru"), all), "en_US.UTF-8");
        assert_eq!(pick_locale(Some("../../etc"), all), "en_US.UTF-8");
        assert_eq!(pick_locale(None, all), "en_US.UTF-8");
        assert_eq!(pick_locale(Some("xx_YY"), |n| n == "en_US.UTF-8"), "en_US.UTF-8");
        assert_eq!(pick_locale(Some("ru_RU"), |_| false), "C.UTF-8");
    }
}
