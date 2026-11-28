use std::path::Path;

pub fn replace_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let nonce: u64 = rand::random();
    let tmp = path.with_extension(format!("tmp{:016x}", nonce));
    write_private(&tmp, bytes)?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

pub fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?;
        f.write_all(bytes)?;
        f.flush()
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::{replace_private, write_private};

    #[test]
    fn replace_private_overwrites_where_write_private_refuses() {
        let dir = std::env::temp_dir().join(format!("kaptan-test-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("session.token");

        write_private(&p, b"token-v1").unwrap();
        assert_eq!(
            write_private(&p, b"token-v2").unwrap_err().kind(),
            std::io::ErrorKind::AlreadyExists
        );
        assert_eq!(std::fs::read(&p).unwrap(), b"token-v1");

        replace_private(&p, b"token-v2").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"token-v2");
        replace_private(&p, b"token-v3").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"token-v3");

        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n != "session.token")
            .collect();
        assert!(leftovers.is_empty(), "left behind: {leftovers:?}");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
