use std::path::{Path, PathBuf};

/// Join a slash-separated portable relative path onto `base` component-by-component.
/// On Windows verbatim paths (`\\?\...`), passing a string containing `/` to `Path::join`
/// bypasses path normalization and fails Win32 APIs with `ERROR_INVALID_NAME`.
pub fn join_portable(base: &Path, relative: &str) -> PathBuf {
    let mut out = base.to_path_buf();
    for segment in relative.split(['/', '\\']) {
        if !segment.is_empty() && segment != "." {
            out.push(segment);
        }
    }
    out
}

/// Strip Windows verbatim prefixes (`\\?\` and `\\?\UNC\`) from a path string
/// so persisted SQLite paths, Shell APIs, and cross-component joins stay compatible.
pub fn strip_windows_verbatim_str(raw: &str) -> String {
    if let Some(unc) = raw
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| raw.strip_prefix(r"\\?\unc\"))
    {
        return format!(r"\\{unc}");
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return rest.to_owned();
        }
    }
    raw.to_owned()
}

/// Strip Windows verbatim prefixes (`\\?\` / `\\?\UNC\`) from a `Path` when present.
pub fn strip_windows_verbatim(path: &Path) -> PathBuf {
    match path.to_str() {
        Some(raw) => {
            let stripped = strip_windows_verbatim_str(raw);
            if stripped == raw {
                path.to_path_buf()
            } else {
                PathBuf::from(stripped)
            }
        }
        None => path.to_path_buf(),
    }
}

/// Canonicalize `path` and strip Windows `\\?\` verbatim prefixes so downstream
/// SQLite records, Shell calls, and relative joins work reliably on Windows.
pub fn canonicalize_portable(path: &Path) -> std::io::Result<PathBuf> {
    let canonical = std::fs::canonicalize(path)?;
    #[cfg(windows)]
    {
        Ok(strip_windows_verbatim(&canonical))
    }
    #[cfg(not(windows))]
    {
        Ok(canonical)
    }
}

/// Persist a temporary file without clobbering an existing destination, falling back
/// to a checked rename on Unix filesystems (exFAT, FAT32, SMB) that reject `hard_link`.
pub fn persist_noclobber_portable(
    tmp: tempfile::NamedTempFile,
    dest: &Path,
) -> std::io::Result<std::fs::File> {
    match tmp.persist_noclobber(dest) {
        Ok(file) => Ok(file),
        Err(err) => {
            #[cfg(unix)]
            {
                let link_unsupported = err.error.kind() == std::io::ErrorKind::Unsupported
                    || err.error.kind() == std::io::ErrorKind::PermissionDenied
                    || {
                        #[cfg(target_os = "macos")]
                        {
                            matches!(err.error.raw_os_error(), Some(45 | 78 | 1))
                        }
                        #[cfg(not(target_os = "macos"))]
                        {
                            matches!(err.error.raw_os_error(), Some(95 | 38 | 1))
                        }
                    };
                if link_unsupported {
                    match std::fs::symlink_metadata(dest) {
                        Ok(_) => {
                            return Err(std::io::Error::new(
                                std::io::ErrorKind::AlreadyExists,
                                "destination already exists",
                            ));
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(e) => return Err(e),
                    }
                    return err.file.persist(dest).map_err(|e| e.error);
                }
            }
            Err(err.error)
        }
    }
}

/// Copy file permissions from `src` to `dst` on filesystems that support it,
/// ignoring `ENOTSUP`/`EPERM`/`EINVAL` on exFAT, FAT32, and SMB shares.
pub fn copy_permissions_best_effort(src: &Path, dst: &std::fs::File) -> std::io::Result<()> {
    if let Ok(existing) = std::fs::metadata(src) {
        if let Err(err) = dst.set_permissions(existing.permissions()) {
            let ignorable = err.kind() == std::io::ErrorKind::Unsupported
                || err.kind() == std::io::ErrorKind::PermissionDenied
                || matches!(err.raw_os_error(), Some(1 | 22 | 38 | 45 | 78 | 95));
            if !ignorable {
                return Err(err);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{join_portable, strip_windows_verbatim_str};
    use std::path::Path;

    #[test]
    fn strips_windows_verbatim_drive_and_unc_prefixes() {
        assert_eq!(
            strip_windows_verbatim_str(r"\\?\C:\Data\Library\reader.sqlite"),
            r"C:\Data\Library\reader.sqlite"
        );
        assert_eq!(
            strip_windows_verbatim_str(r"\\?\UNC\fileserver\share\Aexus\doc.pdf"),
            r"\\fileserver\share\Aexus\doc.pdf"
        );
        assert_eq!(
            strip_windows_verbatim_str("/var/lib/aexus/reader.sqlite"),
            "/var/lib/aexus/reader.sqlite"
        );
    }

    #[test]
    fn joins_portable_relative_segments_individually() {
        let joined = join_portable(Path::new("/tmp/aexus"), "ManagedDocuments/doc-1/file.pdf");
        let parts: Vec<_> = joined
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        assert!(parts.ends_with(&[
            "ManagedDocuments".to_owned(),
            "doc-1".to_owned(),
            "file.pdf".to_owned()
        ]));
    }
}
