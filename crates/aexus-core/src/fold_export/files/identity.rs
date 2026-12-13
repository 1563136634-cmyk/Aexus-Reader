use anyhow::Result;
use std::fs;
use std::path::Path;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::fold_export) enum Identity {
    #[cfg(unix)]
    Unix(u64, u64),
    #[cfg(windows)]
    Windows(u64, [u8; 16]),
}

#[cfg(unix)]
pub(super) fn read(_: &Path, metadata: &fs::Metadata) -> Result<(Identity, i128)> {
    use std::os::unix::fs::MetadataExt;
    Ok((Identity::Unix(metadata.dev(), metadata.ino()),
        i128::from(metadata.ctime()) * 1_000_000_000 + i128::from(metadata.ctime_nsec())))
}

#[cfg(windows)]
pub(super) fn read(path: &Path, metadata: &fs::Metadata) -> Result<(Identity, i128)> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{Foundation::HANDLE, Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FileBasicInfo, FileIdInfo, GetFileInformationByHandle,
        GetFileInformationByHandleEx, FILE_BASIC_INFO, FILE_ID_INFO,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE,
    }};
    let file = fs::OpenOptions::new().access_mode(FILE_READ_ATTRIBUTES.0)
        .share_mode(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0 | FILE_SHARE_DELETE.0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0).open(path)?;
    let handle = HANDLE(file.as_raw_handle());
    let mut id = FILE_ID_INFO::default();
    let mut basic = FILE_BASIC_INFO::default();
    let mut legacy = BY_HANDLE_FILE_INFORMATION::default();
    let legacy_ok = unsafe { GetFileInformationByHandle(handle, &mut legacy) }.is_ok();
    let identity = if unsafe {
        GetFileInformationByHandleEx(handle, FileIdInfo, std::ptr::from_mut(&mut id).cast(),
            std::mem::size_of::<FILE_ID_INFO>() as u32)
    }.is_ok() {
        Identity::Windows(id.VolumeSerialNumber, id.FileId.Identifier)
    } else if legacy_ok {
        let mut ident = [0u8; 16];
        ident[0..4].copy_from_slice(&legacy.nFileIndexLow.to_le_bytes());
        ident[4..8].copy_from_slice(&legacy.nFileIndexHigh.to_le_bytes());
        Identity::Windows(u64::from(legacy.dwVolumeSerialNumber), ident)
    } else {
        Identity::Windows(0, [0u8; 16])
    };
    let change_time = if unsafe {
        GetFileInformationByHandleEx(handle, FileBasicInfo, std::ptr::from_mut(&mut basic).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32)
    }.is_ok() {
        i128::from(basic.ChangeTime)
    } else if legacy_ok {
        i128::from((u64::from(legacy.ftLastWriteTime.dwHighDateTime) << 32)
            | u64::from(legacy.ftLastWriteTime.dwLowDateTime))
    } else {
        metadata.modified().ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos() as i128)
            .unwrap_or(0)
    };
    Ok((identity, change_time))
}
