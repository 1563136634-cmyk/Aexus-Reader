use super::{target_width, PdfPngTile};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

// Share immutable PNGs with blocking callers. Native handles stay on the PDFium thread.
const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_ENTRIES: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
pub(crate) struct SourceStamp {
    path: PathBuf,
    length: u64,
    modified: SystemTime,
    created: Option<SystemTime>,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
    #[cfg(windows)]
    identity: (u64, [u8; 16], i64),
}

impl SourceStamp {
    pub(crate) fn read(path: &Path) -> Option<Self> {
        let path = path.canonicalize().ok()?;
        #[cfg(windows)]
        let file = std::fs::File::open(&path).ok()?;
        #[cfg(windows)]
        let metadata = file.metadata().ok()?;
        #[cfg(not(windows))]
        let metadata = path.metadata().ok()?;
        if !metadata.is_file() {
            return None;
        }
        Some(Self {
            path,
            length: metadata.len(),
            modified: metadata.modified().ok()?,
            created: metadata.created().ok(),
            #[cfg(windows)]
            identity: windows_identity(&file),
            #[cfg(unix)]
            identity: {
                use std::os::unix::fs::MetadataExt;
                (metadata.dev(), metadata.ino(), metadata.ctime(), metadata.ctime_nsec())
            },
        })
    }
}

#[cfg(windows)]
fn windows_identity(file: &std::fs::File) -> (u64, [u8; 16], i64) {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{Foundation::HANDLE, Storage::FileSystem::{
        FileBasicInfo, FileIdInfo, GetFileInformationByHandleEx, FILE_BASIC_INFO, FILE_ID_INFO,
    }};
    let handle = HANDLE(file.as_raw_handle());
    let mut id = FILE_ID_INFO::default();
    let mut basic = FILE_BASIC_INFO::default();
    // Query FileIdInfo and FileBasicInfo independently so non-NTFS volumes (exFAT, FAT32, SMB)
    // that omit 128-bit file IDs still retain caching via length + timestamps.
    let (vol, file_id) = unsafe {
        if GetFileInformationByHandleEx(
            handle,
            FileIdInfo,
            std::ptr::from_mut(&mut id).cast(),
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        )
        .is_ok()
        {
            (id.VolumeSerialNumber, id.FileId.Identifier)
        } else {
            (0, [0u8; 16])
        }
    };
    let change_time = unsafe {
        if GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            std::ptr::from_mut(&mut basic).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        )
        .is_ok()
        {
            basic.ChangeTime
        } else {
            0
        }
    };
    (vol, file_id, change_time)
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) struct Style {
    pub(super) dark: bool,
    pub(super) paper: [u8; 3],
    pub(super) preserve: bool,
}

impl Style {
    pub(super) fn new(dark: bool, paper: Option<[u8; 3]>, preserve: bool) -> Self {
        Self { dark, paper: paper.unwrap_or(if dark { [34, 34, 36] } else { [255; 3] }), preserve: dark && preserve }
    }
}

struct Entry {
    source: SourceStamp,
    target_width: i32,
    style: Style,
    tile: Arc<PdfPngTile>,
    speculative: bool,
}

impl Entry {
    fn bytes(&self) -> usize {
        self.tile.png.capacity()
            .saturating_add(self.source.path.capacity())
            .saturating_add(std::mem::size_of::<Self>() + std::mem::size_of::<PdfPngTile>() + 2 * std::mem::size_of::<usize>())
    }
}

#[derive(Default)]
struct RenderCache {
    entries: VecDeque<Entry>,
    bytes: usize,
    last_access: Option<Instant>,
}

impl RenderCache {
    fn get(&mut self, source: &SourceStamp, page_index: i32, scale: f32, style: Style, foreground: bool) -> Option<Arc<PdfPngTile>> {
        let index = self.entries.iter().position(|entry| {
            entry.tile.page_index == page_index
                && entry.style == style
                && entry.source == *source
                && Some(entry.target_width) == target_width(scale, entry.tile.page_width_pt, entry.tile.page_height_pt)
        })?;
        self.last_access = Some(Instant::now());
        let mut entry = self.entries.remove(index)?;
        entry.speculative &= !foreground;
        let tile = Arc::clone(&entry.tile);
        self.entries.push_back(entry);
        Some(tile)
    }

    fn evict(&mut self) {
        // Discard unused prefetches before evicting pages that made it to the viewport.
        let index = self.entries.iter().position(|entry| entry.speculative).unwrap_or(0);
        if let Some(oldest) = self.entries.remove(index) {
            self.bytes -= oldest.bytes();
        }
    }

    fn insert(&mut self, entry: Entry) -> bool {
        let bytes = entry.bytes();
        if bytes > MAX_BYTES {
            return false;
        }
        // Reject a stale off-thread insert if a newer stamp for the same path already landed.
        if self.entries.iter().any(|old| {
            old.source.path == entry.source.path
                && old.source != entry.source
                && old.source.modified > entry.source.modified
        }) {
            return false;
        }
        let was_empty = self.entries.is_empty();
        // Drop obsolete stamps for the same path and deduplicate matching keys.
        self.entries.retain(|old| {
            if old.source.path == entry.source.path && old.source != entry.source {
                return false;
            }
            !(old.source == entry.source
                && old.tile.page_index == entry.tile.page_index
                && old.target_width == entry.target_width
                && old.style == entry.style)
        });
        self.bytes = self.entries.iter().map(Entry::bytes).sum();
        while self.bytes.saturating_add(bytes) > MAX_BYTES || self.entries.len() >= MAX_ENTRIES {
            if self.entries.is_empty() { break; }
            self.evict();
        }
        self.bytes += bytes;
        self.entries.push_back(entry);
        self.last_access = Some(Instant::now());
        was_empty
    }

    // Match the native 30s / 60s idle tiers. Sleep indefinitely on an empty cache.
    fn idle_wait(&mut self, now: Instant) -> Option<Duration> {
        const TRIM: Duration = Duration::from_secs(30);
        const PURGE: Duration = Duration::from_secs(60);
        const WARM_BYTES: usize = 16 * 1024 * 1024;
        let idle = now.saturating_duration_since(self.last_access?);
        if idle >= PURGE {
            *self = Self::default();
            return None;
        }
        if idle >= TRIM {
            while self.bytes > WARM_BYTES { self.evict(); }
            if self.entries.is_empty() {
                self.last_access = None;
                return None;
            }
        }
        let next = if self.bytes > WARM_BYTES { TRIM } else { PURGE };
        Some(next.saturating_sub(idle))
    }
}

static CACHE: Mutex<RenderCache> = Mutex::new(RenderCache {
    entries: VecDeque::new(), bytes: 0, last_access: None,
});

pub(super) fn get(source: &SourceStamp, page_index: i32, scale: f32, style: Style, foreground: bool) -> Option<Arc<PdfPngTile>> {
    CACHE.lock().unwrap_or_else(|e| e.into_inner()).get(source, page_index, scale, style, foreground)
}

pub(super) fn insert(source: SourceStamp, target_width: i32, style: Style, tile: &Arc<PdfPngTile>, foreground: bool) {
    let became_non_empty = CACHE.lock().unwrap_or_else(|e| e.into_inner()).insert(Entry {
        source, target_width, style, tile: Arc::clone(tile), speculative: !foreground,
    });
    if became_non_empty {
        super::worker::wake_idle();
    }
}

pub(super) fn idle_wait() -> Option<Duration> {
    CACHE.lock().unwrap_or_else(|e| e.into_inner()).idle_wait(Instant::now())
}

#[cfg(test)]
mod tests;
