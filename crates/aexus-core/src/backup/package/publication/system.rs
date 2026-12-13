use anyhow::Result;
#[cfg(windows)] use anyhow::ensure;
use std::fs;
#[cfg(unix)] use std::fs::File;
use std::path::Path;
use std::io;

#[cfg(unix)]
pub(super) fn stamp(_: &Path,meta:&fs::Metadata)->Result<([u64;2],i128)>{
    use std::os::unix::fs::MetadataExt;
    Ok(([meta.dev(),meta.ino()],i128::from(meta.ctime()) * 1_000_000_000 + i128::from(meta.ctime_nsec())))
}
#[cfg(windows)]
pub(super) fn stamp(path:&Path,_:&fs::Metadata)->Result<([u64;2],i128)>{
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use std::ffi::c_void;
    #[repr(C)]
    struct Info{attrs:u32,create:[u32;2],access:[u32;2],write:[u32;2],volume:u32,size_hi:u32,size_lo:u32,links:u32,index_hi:u32,index_lo:u32}
    #[repr(C)]
    struct BasicInfo { created:i64, accessed:i64, written:i64, changed:i64, attributes:u32 }
    #[link(name="kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandle(file:*mut c_void,info:*mut Info)->i32;
        fn GetFileInformationByHandleEx(file:*mut c_void,class:i32,data:*mut c_void,length:u32)->i32;
    }
    let file=fs::OpenOptions::new().access_mode(0x80).share_mode(7).custom_flags(0x02200000).open(path)?;
    let mut info=std::mem::MaybeUninit::<Info>::uninit();
    if unsafe{GetFileInformationByHandle(file.as_raw_handle(),info.as_mut_ptr())}==0{return Err(io::Error::last_os_error().into());}
    let info=unsafe{info.assume_init()};
    ensure!(info.attrs&0x400==0,"备份路径含重解析点");
    let mut times=std::mem::MaybeUninit::<BasicInfo>::uninit();
    let changed = if unsafe { GetFileInformationByHandleEx(file.as_raw_handle(),0,times.as_mut_ptr().cast(),std::mem::size_of::<BasicInfo>() as u32) } != 0 {
        i128::from(unsafe { times.assume_init() }.changed)
    } else {
        // FAT32 / exFAT / older SMB shares may reject FileBasicInfo; fall back to ftLastWriteTime.
        i128::from((u64::from(info.write[1]) << 32) | u64::from(info.write[0]))
    };
    let id=[u64::from(info.volume),u64::from(info.index_hi)<<32|u64::from(info.index_lo)];
    Ok((id,changed))
}
pub(super) fn identity(path:&Path,meta:&fs::Metadata)->Result<[u64;2]> {
    Ok(stamp(path,meta)?.0)
}
pub(super) fn directory_sync(path:&Path)->Result<()>{
    #[cfg(unix)]
    if let Err(err) = File::open(path)?.sync_all() {
        let ignorable = err.kind() == io::ErrorKind::Unsupported
            || matches!(err.raw_os_error(), Some(22 | 45 | 78 | 95));
        if !ignorable {
            return Err(err.into());
        }
    }
    // Every Windows directory move below is issued with MOVEFILE_WRITE_THROUGH.
    #[cfg(windows)] let _=path;
    Ok(())
}

#[cfg(any(target_os="macos",target_os="linux"))]
fn is_rename_flag_unsupported(err: &io::Error) -> bool {
    if err.kind() == io::ErrorKind::Unsupported {
        return true;
    }
    #[cfg(target_os = "macos")]
    {
        matches!(err.raw_os_error(), Some(45 | 78 | 22))
    }
    #[cfg(target_os = "linux")]
    {
        matches!(err.raw_os_error(), Some(95 | 38 | 22))
    }
}

#[cfg(any(target_os="macos",target_os="linux"))]
fn rename_raw(src:&Path,dest:&Path,swap:bool)->std::result::Result<(), io::Error>{
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let from=CString::new(src.as_os_str().as_bytes()).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "NUL in path"))?;
    let to=CString::new(dest.as_os_str().as_bytes()).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "NUL in path"))?;
    #[cfg(target_os="macos")]
    let result={
        unsafe extern "C"{fn renamex_np(from:*const std::ffi::c_char,to:*const std::ffi::c_char,flag:u32)->i32;}
        unsafe{renamex_np(from.as_ptr(),to.as_ptr(),if swap{2}else{4})}
    };
    #[cfg(target_os="linux")]
    let result={
        unsafe extern "C"{fn renameat2(from_fd:i32,from:*const std::ffi::c_char,to_fd:i32,to:*const std::ffi::c_char,flag:u32)->i32;}
        unsafe{renameat2(-100,from.as_ptr(),-100,to.as_ptr(),if swap{2}else{1})}
    };
    if result!=0{return Err(io::Error::last_os_error());}
    Ok(())
}
#[cfg(any(target_os="macos",target_os="linux"))]
pub(super) fn try_exchange(src:&Path,dest:&Path)->Result<bool>{
    match rename_raw(src, dest, true) {
        Ok(()) => Ok(true),
        Err(err) if is_rename_flag_unsupported(&err) => Ok(false),
        Err(err) => Err(err.into()),
    }
}
#[cfg(any(target_os="macos",target_os="linux"))]
pub(super) fn move_new(src:&Path,dest:&Path)->Result<()>{
    match rename_raw(src, dest, false) {
        Ok(()) => Ok(()),
        Err(err) if is_rename_flag_unsupported(&err) => {
            match fs::symlink_metadata(dest) {
                Ok(_) => Err(io::Error::new(io::ErrorKind::AlreadyExists, "destination already exists").into()),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(fs::rename(src, dest)?),
                Err(e) => Err(e.into()),
            }
        }
        Err(err) => Err(err.into()),
    }
}
#[cfg(windows)]
pub(super) fn move_new(src:&Path,dest:&Path)->Result<()>{
    use std::os::windows::ffi::OsStrExt;
    #[link(name="kernel32")]
    unsafe extern "system"{fn MoveFileExW(from:*const u16,to:*const u16,flags:u32)->i32;}
    fn wide(p:&Path)->Result<Vec<u16>>{let mut u:Vec<_>=p.as_os_str().encode_wide().collect();ensure!(!u.contains(&0),"NUL in path");u.push(0);Ok(u)}
    let from=wide(src)?;let to=wide(dest)?;
    // No MOVEFILE_REPLACE_EXISTING and no cross-volume copy fallback.
    if unsafe{MoveFileExW(from.as_ptr(),to.as_ptr(),0x8)}==0{return Err(io::Error::last_os_error().into());}Ok(())
}
