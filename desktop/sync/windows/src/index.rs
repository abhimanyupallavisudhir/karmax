//! What this layer placed where. Windows finds a placeholder by its path, never by its identity, so to move or remove
//! an item tavya changed, the layer keeps its own small index (SQLite, beside the engine's state): each engine id it
//! made a placeholder for, at which path under the sync root, and the content version that placeholder holds. It also
//! keeps the anchor up to which the engine's changes were applied here.
//!
//! Paths are Files paths (`a/b.txt`), compared without case as Windows does.

use rusqlite::{params, Connection, OptionalExtension};
use std::sync::Mutex;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Placed {
    pub id: String,
    pub path: String,
    pub folder: bool,
    /// The content version the placeholder holds (files).
    pub version: String,
}

pub struct Index { conn: Mutex<Connection> }

impl Index {
    pub fn open(file: &str) -> rusqlite::Result<Index> {
        let conn = Connection::open(file)?;
        conn.busy_timeout(std::time::Duration::from_secs(10))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
             CREATE TABLE IF NOT EXISTS placed (id TEXT PRIMARY KEY, path TEXT NOT NULL COLLATE NOCASE UNIQUE, folder INTEGER NOT NULL, version TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
        )?;
        Ok(Index { conn: Mutex::new(conn) })
    }

    pub fn memory() -> Index { Index::open(":memory:").expect("an in-memory index") }

    fn conn(&self) -> std::sync::MutexGuard<'_, Connection> { self.conn.lock().unwrap_or_else(|p| p.into_inner()) }

    fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Placed> {
        Ok(Placed { id: r.get(0)?, path: r.get(1)?, folder: r.get::<_, i64>(2)? != 0, version: r.get(3)? })
    }

    pub fn by_id(&self, id: &str) -> rusqlite::Result<Option<Placed>> {
        self.conn().query_row("SELECT id, path, folder, version FROM placed WHERE id = ?1", [id], Self::row).optional()
    }

    pub fn by_path(&self, path: &str) -> rusqlite::Result<Option<Placed>> {
        self.conn().query_row("SELECT id, path, folder, version FROM placed WHERE path = ?1", [path], Self::row).optional()
    }

    /// Notes a placeholder: replaces whatever was noted for this id or at this path.
    pub fn put(&self, placed: &Placed) -> rusqlite::Result<()> {
        let conn = self.conn();
        conn.execute("DELETE FROM placed WHERE path = ?1 AND id <> ?2", params![placed.path, placed.id])?;
        conn.execute("INSERT INTO placed (id, path, folder, version) VALUES (?1, ?2, ?3, ?4)
                      ON CONFLICT(id) DO UPDATE SET path = excluded.path, folder = excluded.folder, version = excluded.version",
            params![placed.id, placed.path, placed.folder as i64, placed.version])?;
        Ok(())
    }

    /// Notes many placeholders in one transaction (a folder listed, a burst of tavya's changes).
    pub fn put_many(&self, placed: &[Placed]) -> rusqlite::Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        {
            let mut clear = tx.prepare_cached("DELETE FROM placed WHERE path = ?1 AND id <> ?2")?;
            let mut insert = tx.prepare_cached("INSERT INTO placed (id, path, folder, version) VALUES (?1, ?2, ?3, ?4)
                ON CONFLICT(id) DO UPDATE SET path = excluded.path, folder = excluded.folder, version = excluded.version")?;
            for p in placed {
                clear.execute(params![p.path, p.id])?;
                insert.execute(params![p.id, p.path, p.folder as i64, p.version])?;
            }
        }
        tx.commit()
    }

    pub fn set_version(&self, id: &str, version: &str) -> rusqlite::Result<()> {
        self.conn().execute("UPDATE placed SET version = ?2 WHERE id = ?1", params![id, version]).map(|_| ())
    }

    /// Forgets what is at `path` and everything inside it.
    pub fn remove_tree(&self, path: &str) -> rusqlite::Result<usize> {
        self.conn().execute("DELETE FROM placed WHERE path = ?1 OR (length(path) > length(?1) AND substr(path, 1, length(?1) + 1) = (?1 || '/') COLLATE NOCASE)", [path])
    }

    /// `from` and everything inside it now sit at `to` (a rename or move).
    pub fn move_tree(&self, from: &str, to: &str) -> rusqlite::Result<()> {
        if from == to { return Ok(()); }
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        // Whatever this layer had at the destination (and inside it) is gone: the move replaced it.
        tx.execute("DELETE FROM placed WHERE (path = ?1 OR substr(path, 1, length(?1) + 1) = (?1 || '/') COLLATE NOCASE)
                      AND NOT (path = ?2 OR substr(path, 1, length(?2) + 1) = ?2 || '/')", params![to, from])?;
        tx.execute("UPDATE placed SET path = ?2 || substr(path, length(?1) + 1)
                    WHERE path = ?1 OR substr(path, 1, length(?1) + 1) = (?1 || '/') COLLATE NOCASE", params![from, to])?;
        tx.commit()
    }

    pub fn meta(&self, key: &str) -> rusqlite::Result<Option<String>> {
        self.conn().query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0)).optional()
    }

    pub fn set_meta(&self, key: &str, value: &str) -> rusqlite::Result<()> {
        self.conn().execute("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value", params![key, value]).map(|_| ())
    }

    pub fn count(&self) -> rusqlite::Result<u64> {
        self.conn().query_row("SELECT count(*) FROM placed", [], |r| r.get::<_, i64>(0)).map(|n| n as u64)
    }

    /// Every folder noted (to list them again when the engine's anchor expired).
    pub fn folders(&self) -> rusqlite::Result<Vec<Placed>> {
        let conn = self.conn();
        let mut statement = conn.prepare("SELECT id, path, folder, version FROM placed WHERE folder = 1 ORDER BY length(path)")?;
        let rows = statement.query_map([], Self::row)?.collect();
        rows
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn placed(id: &str, path: &str, folder: bool) -> Placed { Placed { id: id.into(), path: path.into(), folder, version: if folder { String::new() } else { "v1".into() } } }

    #[test]
    fn finds_by_id_and_by_path_without_case() {
        let index = Index::memory();
        index.put(&placed("i1", "Docs", true)).unwrap();
        index.put(&placed("i2", "Docs/Report.pdf", false)).unwrap();
        assert_eq!(index.by_id("i2").unwrap().unwrap().path, "Docs/Report.pdf");
        assert_eq!(index.by_path("docs/report.PDF").unwrap().unwrap().id, "i2");
        index.set_version("i2", "v2").unwrap();
        assert_eq!(index.by_id("i2").unwrap().unwrap().version, "v2");
        // Another item at the same path (case aside) replaces it.
        index.put(&placed("i3", "docs/report.pdf", false)).unwrap();
        assert_eq!(index.by_id("i2").unwrap(), None);
        assert_eq!(index.count().unwrap(), 2);
    }

    #[test]
    fn moves_and_removes_whole_trees() {
        let index = Index::memory();
        for (id, path, folder) in [("i1", "a", true), ("i2", "a/b", true), ("i3", "a/b/c.txt", false), ("i4", "ab.txt", false), ("i5", "z", true), ("i6", "z/old.txt", false)] {
            index.put(&placed(id, path, folder)).unwrap();
        }
        index.move_tree("a", "z").unwrap();
        assert_eq!(index.by_id("i3").unwrap().unwrap().path, "z/b/c.txt");
        assert_eq!(index.by_id("i4").unwrap().unwrap().path, "ab.txt", "a sibling sharing a prefix stays");
        assert_eq!(index.by_id("i6").unwrap(), None, "what the move replaced is gone");
        assert_eq!(index.by_id("i5").unwrap(), None);
        assert_eq!(index.remove_tree("z/b").unwrap(), 2);
        assert_eq!(index.by_id("i3").unwrap(), None);
        assert_eq!(index.folders().unwrap().iter().map(|p| p.path.as_str()).collect::<Vec<_>>(), vec!["z"]);
    }

    #[test]
    fn notes_many_at_once() {
        let index = Index::memory();
        index.put(&placed("i1", "big/a.txt", false)).unwrap();
        let many: Vec<Placed> = (0..10_000).map(|n| placed(&format!("i{}", n + 10), &format!("big/f{n}.txt"), false)).collect();
        index.put_many(&many).unwrap();
        assert_eq!(index.count().unwrap(), 10_001);
        assert_eq!(index.by_path("BIG/F9999.TXT").unwrap().unwrap().id, "i10009");
        // The same rule as one at a time: another item at a path replaces it.
        index.put_many(&[placed("i2", "big/a.txt", false)]).unwrap();
        assert_eq!(index.by_id("i1").unwrap(), None);
    }

    #[test]
    fn keeps_its_anchor() {
        let index = Index::memory();
        assert_eq!(index.meta("anchor").unwrap(), None);
        index.set_meta("anchor", "1:2:3").unwrap();
        index.set_meta("anchor", "1:2:4").unwrap();
        assert_eq!(index.meta("anchor").unwrap().as_deref(), Some("1:2:4"));
    }
}
