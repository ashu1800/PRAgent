//! The cache is disposable. A row and all its chunks are committed together,
//! and the FTS table refers to chunk bodies instead of storing a second copy.
use std::collections::HashMap;
#[cfg(unix)]
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};
use serde_json::Value;

use super::MAX_SOURCE;

mod query;
#[cfg(test)]
mod tests;

#[derive(Debug, thiserror::Error)]
pub(crate) enum Error {
    #[error("The local result index is unavailable.")]
    Db(#[from] rusqlite::Error),
    #[error("The local result cache is unavailable.")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Invalid(&'static str),
}

type Result<T> = std::result::Result<T, Error>;
const UNAVAILABLE: Error =
    Error::Invalid("Result unavailable on this branch. It may have expired or been cleared.");
const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS results (
        seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, session TEXT NOT NULL,
        workspace TEXT NOT NULL, transcript TEXT NOT NULL, tool TEXT NOT NULL,
        created INTEGER NOT NULL, bytes INTEGER NOT NULL, lines INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS by_session ON results(session);
    CREATE INDEX IF NOT EXISTS by_age ON results(created);
    CREATE TABLE IF NOT EXISTS chunks (
        rowid INTEGER PRIMARY KEY, result INTEGER NOT NULL REFERENCES results(seq) ON DELETE CASCADE,
        first_line INTEGER NOT NULL, last_line INTEGER NOT NULL, body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS by_line ON chunks(result, last_line);
    CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(body, content='chunks', content_rowid='rowid', tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS chunk_insert AFTER INSERT ON chunks BEGIN
        INSERT INTO words(rowid,body) VALUES (new.rowid,new.body);
    END;
    CREATE TRIGGER IF NOT EXISTS chunk_delete AFTER DELETE ON chunks BEGIN
        INSERT INTO words(words,rowid,body) VALUES ('delete',old.rowid,old.body);
    END;
    PRAGMA user_version=1;";

#[derive(Clone, Debug)]
pub(crate) struct Store {
    root: PathBuf,
    session: String,
    workspace: String,
    transcript: String,
    max_bytes: i64,
    retention_secs: i64,
}

fn connection(root: &Path, create: bool) -> Result<Option<Connection>> {
    let dir = root.join("context");
    let file = dir.join("results.sqlite3");
    if !create && !file.try_exists()? {
        return Ok(None);
    }
    if create {
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        builder.mode(0o700);
        builder.recursive(true).create(&dir)?;
    }
    if dir.is_symlink() || file.is_symlink() {
        return Err(UNAVAILABLE);
    }
    let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE;
    if create {
        flags |= OpenFlags::SQLITE_OPEN_CREATE;
    }
    let mut db = Connection::open_with_flags(file, flags)?;
    db.busy_timeout(Duration::from_millis(1500))?;
    db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY;")?;
    let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if create && version == 0 {
        db.execute_batch("PRAGMA auto_vacuum=INCREMENTAL;")?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(SCHEMA)?;
        tx.commit()?;
    } else if version != 1 {
        return Err(UNAVAILABLE);
    }
    Ok(Some(db))
}

impl Store {
    pub(crate) fn new(
        root: &Path,
        session: &str,
        workspace: &str,
        transcript: &Path,
        max_mb: u32,
        days: u32,
    ) -> Self {
        Self {
            root: root.to_owned(),
            session: session.to_owned(),
            workspace: workspace.to_owned(),
            transcript: crate::workspace::format_display_path(transcript),
            max_bytes: i64::from(max_mb.clamp(16, 4096)) * 1024 * 1024,
            retention_secs: i64::from(days.clamp(1, 90)) * 86400,
        }
    }

    fn cutoff(&self) -> i64 {
        chrono::Utc::now().timestamp() - self.retention_secs
    }

    pub(crate) fn put(&self, id: &str, tool: &str, text: &str) -> Result<()> {
        if text.is_empty()
            || text.len() > MAX_SOURCE
            || text.len() as i64 > self.max_bytes
            || text.contains('\0')
        {
            return Err(Error::Invalid("Unsupported result size or text encoding."));
        }
        let mut db = connection(&self.root, true)?.ok_or(UNAVAILABLE)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO results(id,session,workspace,transcript,tool,created,bytes,lines)
                    VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            params![
                id,
                self.session,
                self.workspace,
                self.transcript,
                tool,
                chrono::Utc::now().timestamp(),
                text.len() as i64,
                text.lines().count() as i64
            ],
        )?;
        let row = tx.last_insert_rowid();
        {
            let mut add = tx
                .prepare("INSERT INTO chunks(result,first_line,last_line,body) VALUES (?,?,?,?)")?;
            // Split at line boundaries, even for CJK and single-line JSON. Long
            // lines are paged by character on retrieval, not silently folded.
            let mut start = 0;
            let mut first = 1i64;
            for (idx, (at, _)) in text.match_indices('\n').enumerate() {
                if at + 1 - start >= 4096 {
                    add.execute(params![row, first, idx as i64 + 1, &text[start..=at]])?;
                    start = at + 1;
                    first = idx as i64 + 2;
                }
            }
            if start < text.len() {
                add.execute(params![
                    row,
                    first,
                    first + text[start..].lines().count() as i64 - 1,
                    &text[start..]
                ])?;
            }
        }
        let deleted = self.prune(&tx)?;
        tx.commit()?;
        if deleted > 0 {
            let _ = db.execute_batch("PRAGMA incremental_vacuum(512);");
        }
        Ok(())
    }

    fn prune(&self, db: &Connection) -> Result<usize> {
        let expired = db.execute("DELETE FROM results WHERE created <= ?", [self.cutoff()])?;
        let overflow = db.execute(
            "DELETE FROM results WHERE seq IN (
            SELECT seq FROM (SELECT seq, sum(bytes) OVER (ORDER BY seq DESC) AS used FROM results)
            WHERE used > ?)",
            [self.max_bytes],
        )?;
        Ok(expired + overflow)
    }

    pub(crate) fn available(&self, ids: &[String]) -> Result<HashMap<String, String>> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let Some(mut db) = connection(&self.root, false)? else {
            return Ok(HashMap::new());
        };
        let stale: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM results WHERE created<=?)
             OR COALESCE((SELECT SUM(bytes) FROM results),0)>?",
            params![self.cutoff(), self.max_bytes],
            |r| r.get(0),
        )?;
        if stale {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            self.prune(&tx)?;
            tx.commit()?;
            let _ = db.execute_batch("PRAGMA incremental_vacuum(512);");
        }
        // If FTS support or a table is missing, send the original tool reply.
        db.prepare("SELECT rowid FROM words WHERE words MATCH ?")?;
        let mut stmt = db.prepare(
            "SELECT id,tool FROM results WHERE session=? AND workspace=? AND transcript=?
            AND created>? AND id IN (SELECT value FROM json_each(?))
            AND EXISTS (SELECT 1 FROM chunks WHERE result=results.seq AND last_line=results.lines)",
        )?;
        let rows = stmt.query_map(
            params![
                self.session,
                self.workspace,
                self.transcript,
                self.cutoff(),
                serde_json::json!(ids).to_string()
            ],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(crate) fn search(&self, allowed: &[String], args: &Value) -> Result<String> {
        let request = query::Request::parse(args)?;
        if allowed.is_empty() {
            return Err(UNAVAILABLE);
        }
        let mut db = connection(&self.root, false)?.ok_or(UNAVAILABLE)?;
        let tx = db.transaction()?;
        // Apply every scope before reading chunks or ranking search hits. The
        // allowlist comes from the active branch, never from model arguments.
        tx.execute_batch("CREATE TEMP TABLE visible(seq INTEGER PRIMARY KEY, id TEXT UNIQUE, tool TEXT, lines INTEGER);")?;
        let count = tx.execute(
            "INSERT INTO visible SELECT seq,id,tool,lines FROM results
            WHERE session=? AND workspace=? AND transcript=? AND created>?
            AND id IN (SELECT value FROM json_each(?)) AND (? IS NULL OR id=?)",
            params![
                self.session,
                self.workspace,
                self.transcript,
                self.cutoff(),
                serde_json::json!(allowed).to_string(),
                request.id,
                request.id
            ],
        )?;
        if count == 0 {
            return Err(UNAVAILABLE);
        }
        request.run(&tx)
    }

    pub(crate) fn clear(root: &Path) -> Result<usize> {
        let Some(db) = connection(root, false)? else {
            return Ok(0);
        };
        let count = db.execute("DELETE FROM results", [])?;
        // Concurrent writers must not lose their new entries. Rebuild the
        // external-content index from the current rows before reclaiming space.
        db.execute("INSERT INTO words(words) VALUES('rebuild')", [])?;
        let _ = db.execute_batch("VACUUM;");
        Ok(count)
    }

    pub(crate) fn remove_session(root: &Path, session: &str) -> Result<()> {
        if let Some(db) = connection(root, false)? {
            db.execute("DELETE FROM results WHERE session=?", [session])?;
            let _ = db.execute_batch("PRAGMA incremental_vacuum(512);");
        }
        Ok(())
    }
}
