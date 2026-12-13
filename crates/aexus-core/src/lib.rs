pub mod backup;
pub mod db;
pub mod document_folds;
pub mod document_ops;
pub mod epub_engine;
pub mod excerpt;
pub mod exporters;
pub mod fold_export;
pub mod anki_import;
pub mod import;
mod media_paths;
pub mod models;
pub mod ocr;
pub mod pdf_engine;
pub mod portable_path;
pub mod preferences;
pub mod presentation;
pub mod process_memory;
pub mod reader;
pub mod search;
pub mod showcase;
pub mod toc;
pub mod tokens;
pub mod versions;

/// Lowercase SHA-256 of the supplied bytes without re-encoding them.
pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(bytes))
}

pub use db::AexusDatabase;
pub use models::*;
pub use preferences::PreferenceCatalog;
pub use tokens::{highlight_palette, theme_palette, HighlightSwatch, ThemePalette};
