use super::{read_setting, AexusDatabase};
use anyhow::Result;

// Native migration and schema ordering are part of the persisted-library contract.
impl AexusDatabase {
    pub(super) fn prepare_native_library(&self) -> Result<()> {
        self.with_transaction(|conn| {
            let native: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='margin_fts')", [], |r| r.get(0)
            )?;
            if !native || read_setting(conn, "migration.swift-v3-index-v1")?.is_some() { return Ok(()); }
            // Native SQL sort keys are seconds. Both versions' JSON timestamps use milliseconds.
            conn.execute_batch("
                UPDATE documents SET updated_at = json_extract(payload_json,'$.updatedAt') WHERE json_type(payload_json,'$.updatedAt') IN ('integer','real');
                UPDATE study_sets SET updated_at = json_extract(payload_json,'$.updatedAt') WHERE json_type(payload_json,'$.updatedAt') IN ('integer','real');
                UPDATE flashcards SET due_at = json_extract(payload_json,'$.dueAt') WHERE json_type(payload_json,'$.dueAt') IN ('integer','real');
                UPDATE review_logs SET reviewed_at = json_extract(payload_json,'$.reviewedAt') WHERE json_type(payload_json,'$.reviewedAt') IN ('integer','real');
                UPDATE excerpts SET created_at = json_extract(payload_json,'$.createdAt') WHERE json_type(payload_json,'$.createdAt') IN ('integer','real');
                INSERT INTO aexus_fts(entity_kind,entity_id,study_set_id,document_id,page_index,title,body,tags)
                  SELECT entity_kind,entity_id,coalesce(study_set_id,''),coalesce(document_id,''),page_index,coalesce(title,''),coalesce(body,''),coalesce(tags,'')
                  FROM margin_fts m WHERE NOT EXISTS (SELECT 1 FROM aexus_fts a WHERE a.entity_kind=m.entity_kind AND a.entity_id=m.entity_id);
                INSERT OR IGNORE INTO native_geometry SELECT 'excerpts', e.id FROM excerpts e JOIN documents d ON d.id=e.document_id WHERE d.format='pdf' AND json_array_length(e.payload_json,'$.rects')>0;
                INSERT OR IGNORE INTO native_geometry SELECT 'page_annotations', a.id FROM page_annotations a JOIN documents d ON d.id=a.document_id WHERE d.format='pdf' AND json_type(a.payload_json,'$.rect')='object';
                INSERT OR IGNORE INTO native_geometry SELECT 'mindmap_nodes', n.id FROM mindmap_nodes n JOIN documents d ON d.id=json_extract(n.payload_json,'$.documentID') WHERE d.format='pdf' AND json_type(n.payload_json,'$.highlightRect')='object';
                INSERT OR IGNORE INTO native_geometry SELECT 'flashcards', f.id FROM flashcards f JOIN documents d ON d.id=json_extract(f.payload_json,'$.documentID') WHERE d.format='pdf' AND json_type(f.payload_json,'$.highlightRect')='object';
            ")?;
            conn.execute("INSERT INTO app_kv(key,value) VALUES('migration.swift-v3-index-v1','1')", [])?;
            Ok(())
        })
    }

    pub(super) fn init_schema(&self) -> Result<()> {
        self.with_conn(|conn| {
            conn.execute_batch(
                "
                PRAGMA journal_mode = WAL;
                PRAGMA synchronous = NORMAL;
                PRAGMA temp_store = MEMORY;
                PRAGMA mmap_size = 67108864;
                PRAGMA cache_size = -16384;
                PRAGMA foreign_keys = ON;

                CREATE TABLE IF NOT EXISTS folders (
                    id TEXT PRIMARY KEY,
                    parent_id TEXT,
                    name TEXT NOT NULL,
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    payload_json TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS documents (
                    id TEXT PRIMARY KEY,
                    folder_id TEXT,
                    title TEXT NOT NULL,
                    file_path TEXT NOT NULL,
                    format TEXT NOT NULL,
                    is_trashed INTEGER NOT NULL DEFAULT 0,
                    updated_at REAL NOT NULL,
                    payload_json TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_documents_trashed_updated ON documents(is_trashed, updated_at DESC);

                CREATE TABLE IF NOT EXISTS document_pages (
                    document_id TEXT NOT NULL,
                    page_index INTEGER NOT NULL,
                    raw_text TEXT NOT NULL DEFAULT '',
                    ocr_text TEXT NOT NULL DEFAULT '',
                    PRIMARY KEY (document_id, page_index)
                );

                CREATE TABLE IF NOT EXISTS study_sets (
                    id TEXT PRIMARY KEY,
                    folder_id TEXT,
                    title TEXT NOT NULL,
                    is_trashed INTEGER NOT NULL DEFAULT 0,
                    updated_at REAL NOT NULL,
                    payload_json TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_studysets_trashed_updated ON study_sets(is_trashed, updated_at DESC);

                CREATE TABLE IF NOT EXISTS study_mind_maps (
                    study_set_id TEXT PRIMARY KEY,
                    revision INTEGER NOT NULL,
                    payload_json TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS excerpts (
                    id TEXT PRIMARY KEY,
                    study_set_id TEXT NOT NULL,
                    document_id TEXT NOT NULL,
                    page_index INTEGER NOT NULL,
                    color_index INTEGER NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL,
                    payload_json TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_excerpts_studyset ON excerpts(study_set_id);
                CREATE INDEX IF NOT EXISTS idx_excerpts_doc_page ON excerpts(document_id, page_index);
                CREATE INDEX IF NOT EXISTS idx_excerpts_document_owned
                    ON excerpts(document_id, page_index, created_at, id) WHERE study_set_id = '';

                CREATE TABLE IF NOT EXISTS virtual_excerpt_pages (
                    study_set_id TEXT NOT NULL,
                    source_doc TEXT NOT NULL,
                    source_page INTEGER NOT NULL,
                    destination_doc TEXT NOT NULL,
                    destination_page INTEGER NOT NULL,
                    occurrence_id TEXT NOT NULL,
                    filters_json TEXT NOT NULL,
                    PRIMARY KEY(study_set_id, destination_doc, occurrence_id)
                );

                CREATE TABLE IF NOT EXISTS virtual_excerpt_members (
                    excerpt_id TEXT PRIMARY KEY,
                    group_id TEXT NOT NULL,
                    study_set_id TEXT NOT NULL,
                    document_id TEXT NOT NULL,
                    page_index INTEGER NOT NULL,
                    is_origin INTEGER NOT NULL,
                    linked_node_id TEXT NOT NULL DEFAULT ''
                );
                CREATE INDEX IF NOT EXISTS idx_virtual_excerpt_members_study ON virtual_excerpt_members(study_set_id);
                CREATE INDEX IF NOT EXISTS idx_virtual_excerpt_members_group ON virtual_excerpt_members(group_id);
                CREATE INDEX IF NOT EXISTS idx_virtual_excerpt_members_doc ON virtual_excerpt_members(document_id);

                CREATE TABLE IF NOT EXISTS page_annotations (
                    id TEXT PRIMARY KEY,
                    study_set_id TEXT NOT NULL,
                    document_id TEXT NOT NULL,
                    page_index INTEGER NOT NULL,
                    created_at REAL NOT NULL,
                    payload_json TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_annotations_doc_page ON page_annotations(study_set_id, document_id, page_index);

                CREATE TABLE IF NOT EXISTS pdf_extended_notes (
                    id TEXT PRIMARY KEY,
                    document_id TEXT NOT NULL,
                    study_set_id TEXT NOT NULL,
                    page_index INTEGER NOT NULL,
                    revision INTEGER NOT NULL,
                    payload_json TEXT
                );
                CREATE INDEX IF NOT EXISTS pdf_extended_notes_owner ON pdf_extended_notes(study_set_id, document_id, page_index);

                CREATE TABLE IF NOT EXISTS mindmap_nodes (
                    id TEXT PRIMARY KEY,
                    study_set_id TEXT NOT NULL,
                    parent_id TEXT,
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    x REAL NOT NULL DEFAULT 0,
                    y REAL NOT NULL DEFAULT 0,
                    width REAL NOT NULL DEFAULT 236,
                    height REAL NOT NULL DEFAULT 92,
                    updated_at REAL NOT NULL,
                    payload_json TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_nodes_studyset ON mindmap_nodes(study_set_id, sort_order);

                CREATE TABLE IF NOT EXISTS mindmap_frames (
                    id TEXT PRIMARY KEY,
                    study_set_id TEXT NOT NULL,
                    payload_json TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_mindmap_frames_studyset ON mindmap_frames(study_set_id);

                CREATE TABLE IF NOT EXISTS cross_links (
                    id TEXT PRIMARY KEY,
                    study_set_id TEXT NOT NULL,
                    source_node_id TEXT NOT NULL,
                    target_node_id TEXT NOT NULL,
                    payload_json TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_cross_links_studyset ON cross_links(study_set_id);

                CREATE TABLE IF NOT EXISTS flashcards (
                    id TEXT PRIMARY KEY,
                    study_set_id TEXT NOT NULL,
                    deck_name TEXT NOT NULL,
                    due_at REAL NOT NULL,
                    state INTEGER NOT NULL DEFAULT 0,
                    payload_json TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_flashcards_due ON flashcards(study_set_id, due_at);
                CREATE INDEX IF NOT EXISTS idx_flashcards_study_deck ON flashcards(study_set_id, deck_name);

                CREATE TABLE IF NOT EXISTS native_geometry (
                    table_name TEXT NOT NULL, row_id TEXT NOT NULL, PRIMARY KEY(table_name,row_id)
                );

                CREATE TABLE IF NOT EXISTS card_link_origins (
                    card_id TEXT PRIMARY KEY, study_set_id TEXT NOT NULL, original_node_id TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_card_link_origins_study ON card_link_origins(study_set_id);

                CREATE TABLE IF NOT EXISTS review_undo (
                    log_id TEXT PRIMARY KEY,
                    card_id TEXT NOT NULL,
                    before_json TEXT NOT NULL,
                    after_json TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_review_undo_card ON review_undo(card_id);

                CREATE TABLE IF NOT EXISTS review_logs (
                    id TEXT PRIMARY KEY,
                    card_id TEXT NOT NULL,
                    study_set_id TEXT NOT NULL,
                    reviewed_at REAL NOT NULL,
                    payload_json TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_review_logs_date ON review_logs(reviewed_at);
                CREATE INDEX IF NOT EXISTS idx_review_logs_card ON review_logs(card_id);
                CREATE INDEX IF NOT EXISTS idx_review_logs_study_date ON review_logs(study_set_id, reviewed_at);

                CREATE TABLE IF NOT EXISTS app_kv (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS notebook_versions (
                    id TEXT PRIMARY KEY,
                    owner_kind TEXT NOT NULL,
                    owner_id TEXT NOT NULL,
                    created_at_us INTEGER NOT NULL,
                    info_json TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_notebook_versions_owner
                    ON notebook_versions(owner_kind, owner_id, created_at_us DESC);

                CREATE TABLE IF NOT EXISTS notebook_version_objects (
                    hash TEXT PRIMARY KEY,
                    bytes BLOB NOT NULL
                );

                CREATE TABLE IF NOT EXISTS notebook_version_refs (
                    version_id TEXT NOT NULL REFERENCES notebook_versions(id) ON DELETE CASCADE,
                    role TEXT NOT NULL,
                    name TEXT NOT NULL,
                    hash TEXT NOT NULL REFERENCES notebook_version_objects(hash),
                    extension TEXT NOT NULL DEFAULT '',
                    PRIMARY KEY(version_id, role, name)
                );
                CREATE INDEX IF NOT EXISTS idx_notebook_version_refs_hash
                    ON notebook_version_refs(hash);

                CREATE TABLE IF NOT EXISTS notebook_version_file_cache (
                    path TEXT PRIMARY KEY,
                    stamp TEXT NOT NULL,
                    hash TEXT NOT NULL REFERENCES notebook_version_objects(hash) ON DELETE CASCADE
                );
                CREATE INDEX IF NOT EXISTS idx_notebook_version_file_cache_hash
                    ON notebook_version_file_cache(hash);

                CREATE VIRTUAL TABLE IF NOT EXISTS aexus_fts USING fts5(
                    entity_kind,
                    entity_id,
                    study_set_id,
                    document_id,
                    page_index UNINDEXED,
                    title,
                    body,
                    tags,
                    tokenize='unicode61'
                );
                ",
            )?;
            Ok(())
        })
    }
}
