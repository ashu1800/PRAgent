//! 可丢弃的声明缓存。路径隔离工作区，内容摘要和解析器版本共同决定是否复用。
use std::path::Path;
use std::time::Duration;

use rusqlite::{params, Connection, OpenFlags};
use sha2::{Digest, Sha256};

use super::Declaration;

pub(super) struct Index {
    db: Connection,
    workspace: String,
}

impl Index {
    pub(super) fn digest(text: &str) -> String {
        format!("{:x}", Sha256::digest(text.as_bytes()))
    }

    pub(super) fn open(dir: &Path, root: &Path, project: &Path, program: &Path) -> Option<Self> {
        let parent = dir.parent()?.canonicalize().ok()?;
        if parent.join(dir.file_name()?).starts_with(project) || dir.is_symlink() {
            return None;
        }
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.recursive(true).create(dir).ok()?;
        let file = dir.join("declarations.sqlite3");
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NOFOLLOW;
        let db = Connection::open_with_flags(file, flags).ok()?;
        db.busy_timeout(Duration::from_millis(80)).ok()?;
        db.execute_batch(
            "PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;
            PRAGMA max_page_count=4096;
            CREATE TABLE IF NOT EXISTS declarations (
                seq INTEGER PRIMARY KEY, workspace TEXT NOT NULL, path TEXT NOT NULL,
                digest TEXT NOT NULL, items TEXT NOT NULL, UNIQUE(workspace,path)
            );",
        )
        .ok()?;
        let meta = program.metadata().ok()?;
        let workspace = Self::digest(&format!(
            "v1:{root:?}:{program:?}:{}:{:?}",
            meta.len(),
            meta.modified().ok()?
        ));
        Some(Self { db, workspace })
    }

    pub(super) fn lookup(&self, path: &str, digest: &str) -> Option<Vec<Declaration>> {
        let raw: String = self
            .db
            .query_row(
                "SELECT items FROM declarations WHERE workspace=?1 AND path=?2 AND digest=?3",
                params![self.workspace, path, digest],
                |r| r.get(0),
            )
            .ok()?;
        serde_json::from_str(&raw).ok()
    }

    pub(super) fn store(&mut self, path: &str, digest: &str, items: &[Declaration]) {
        let Ok(tx) = self.db.transaction() else {
            return;
        };
        let Ok(items) = serde_json::to_string(items) else {
            return;
        };
        let inserted = tx.execute(
            "INSERT OR REPLACE INTO declarations(workspace,path,digest,items) VALUES(?1,?2,?3,?4)",
            params![self.workspace, path, digest, items],
        );
        if inserted.is_ok() && tx.execute(
            "DELETE FROM declarations WHERE seq <= (SELECT max(seq) - 2048 FROM declarations)", [],
        ).is_ok() {
            let _ = tx.commit();
        }
    }
}
