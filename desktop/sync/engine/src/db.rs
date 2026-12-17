//! The engine's local state (one SQLite file per synced project): every item the OS was told
//! about, by a stable id mapped to its Files path; tombstones; the log cursor; the places.
//!
//! - An item's id never changes: a rename or move found in the log rewrites its path (and its
//!   descendants'), so the OS sees the same item in a new place and downloads nothing again.
//! - `rev` orders what changed for the OS: every change to an item takes the next rev; the OS's
//!   anchor is a point in that order (`epoch:rev:id`), and `epoch` is this file's own, so an anchor
//!   from another state file is never mistaken for one of this.
//! - Deleted items stay as tombstones (so a later "what changed" can say they went) until there
//!   are too many; anchors from before the oldest purge are expired.

use crate::model::ItemKind;
use rusqlite::{params, Connection, OptionalExtension};

pub const ROOT: i64 = 1;

#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub id: i64,
    pub path: String,
    pub parent: Option<i64>,
    pub name: String,
    pub kind: ItemKind,
    pub size: u64,
    pub modified: i64,
    pub version: String,
    pub rev: i64,
    pub deleted: bool,
    /// A folder the OS enumerated: changes inside it are reported.
    pub listed: bool,
    pub list_gen: i64,
    pub seen_gen: i64,
    /// The rev the OS was last handed it at (0: never).
    pub told: i64,
}

const SCHEMA: &str = "
  CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL,
    parent INTEGER,
    name TEXT NOT NULL,
    kind INTEGER NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    modified INTEGER NOT NULL DEFAULT 0,
    version TEXT NOT NULL DEFAULT '',
    rev INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    listed INTEGER NOT NULL DEFAULT 0,
    list_gen INTEGER NOT NULL DEFAULT 0,
    seen_gen INTEGER NOT NULL DEFAULT 0,
    told INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS items_path ON items(path) WHERE deleted = 0;
  CREATE INDEX IF NOT EXISTS items_parent ON items(parent, deleted);
  CREATE INDEX IF NOT EXISTS items_rev ON items(rev, id);
  CREATE TABLE IF NOT EXISTS places (
    place TEXT PRIMARY KEY, path TEXT NOT NULL, kind TEXT NOT NULL, writable INTEGER NOT NULL,
    version TEXT, relisted TEXT, shape TEXT
  );
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS own (place TEXT NOT NULL, version TEXT NOT NULL, path TEXT NOT NULL, at INTEGER NOT NULL,
    read INTEGER NOT NULL DEFAULT 0, op TEXT NOT NULL DEFAULT '', dest TEXT, seq INTEGER, PRIMARY KEY (place, version, path));
  -- Paths an item left (moved away, or gone) at a rev: a listing fetched before then must not bring it back there.
  CREATE TABLE IF NOT EXISTS vacated (path TEXT NOT NULL, rev INTEGER NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS vacated_path ON vacated(path, rev);
";

/// A change this engine made: the data version it made and the paths it named. Its rows in the log are this engine's
/// own, applied already.
/// `seq`: where its rows sit in the log (when the server says), so a row read later is known older or newer than it.
pub fn note_own(conn: &Connection, place: &str, version: &str, seq: Option<u64>, paths: &[OwnPath], at: i64) -> rusqlite::Result<()> {
    for own in paths {
        conn.execute("INSERT OR IGNORE INTO own (place, version, path, at, op, dest, seq) VALUES (?, ?, ?, ?, ?, ?, ?)",
            rusqlite::params![place, version, own.path, at, own.op, own.dest, seq.map(|n| n as i64)])?;
    }
    Ok(())
}

/// A path a change of ours named, and what the change did there: `write`, `delete`, `mkdir`, `move` (from here to
/// `dest`) or `moved` (the move's destination).
#[derive(Clone, Debug, PartialEq)]
pub struct OwnPath { pub path: String, pub op: &'static str, pub dest: Option<String> }

/// Whether a log row is one of this engine's own changes: of a version it made, at a path its change named (or a
/// folder made on the way to one). Another writer's rows in the same version (writes arriving together share one) are not.
pub fn is_own(conn: &Connection, place: &str, version: &str, path: &str, from: Option<&str>) -> rusqlite::Result<bool> {
    let mut statement = conn.prepare_cached("SELECT path FROM own WHERE place = ? AND version = ?")?;
    let named: Vec<String> = statement.query_map([place, version], |row| row.get(0))?.collect::<Result<_, _>>()?;
    let own = named.iter().any(|own| own == path || from == Some(own.as_str()) || crate::paths::strictly_within(own, path));
    // Read back: rows after it in the log are newer than our change.
    if own { conn.execute("UPDATE own SET read = 1 WHERE place = ? AND version = ?", [place, version])?; }
    Ok(own)
}

/// Changes of ours newer than a log row at `seq` in the log, oldest first: those it is older than. A change whose place
/// in the log the server did not say (an older server) counts while not yet read back (a row read before it is older).
pub fn pending_own(conn: &Connection, seq: Option<u64>) -> rusqlite::Result<Vec<OwnPath>> {
    let mut statement = conn.prepare_cached("SELECT path, op, dest FROM own WHERE op != ''
        AND ((seq IS NOT NULL AND ?1 IS NOT NULL AND seq > ?1) OR ((seq IS NULL OR ?1 IS NULL) AND read = 0)) ORDER BY at, rowid")?;
    let rows = statement.query_map([seq.map(|n| n as i64)], |row| {
        let op: String = row.get(1)?;
        let op: &'static str = match op.as_str() { "write" => "write", "delete" => "delete", "mkdir" => "mkdir", "move" => "move", _ => "moved" };
        Ok(OwnPath { path: row.get(0)?, op, dest: row.get(2)? })
    })?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Changes of ours made before `before` count as read back (their rows were long since in the log).
pub fn settle_own(conn: &Connection, before: i64) -> rusqlite::Result<()> {
    conn.execute("UPDATE own SET read = 1 WHERE read = 0 AND at < ?", [before]).map(|_| ())
}

/// Forgets own changes older than `before` (their rows were read long since).
pub fn forget_own(conn: &Connection, before: i64) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM own WHERE at < ?", [before]).map(|_| ())
}

pub fn open(path: &str) -> rusqlite::Result<Connection> {
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.busy_timeout(std::time::Duration::from_secs(10))?;
    conn.execute_batch(SCHEMA)?;
    // State files from before a column was added.
    for (table, column, kind) in [("items", "told", "INTEGER NOT NULL DEFAULT 0"), ("places", "shape", "TEXT"), ("own", "read", "INTEGER NOT NULL DEFAULT 0"),
        ("own", "op", "TEXT NOT NULL DEFAULT ''"), ("own", "dest", "TEXT"), ("own", "seq", "INTEGER")] {
        let has: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name = ?"), [column], |r| r.get(0))?;
        if has == 0 { conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {kind}"))?; }
    }
    if conn.query_row("SELECT COUNT(*) FROM items WHERE id = ?", [ROOT], |row| row.get::<_, i64>(0))? == 0 {
        conn.execute("INSERT INTO items (id, path, parent, name, kind, rev) VALUES (?, '', NULL, '', ?, 0)", params![ROOT, kind_code(ItemKind::Folder)])?;
    }
    if meta(&conn, "epoch")?.is_none() {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        set_meta(&conn, "epoch", &format!("{:x}{:x}", nanos, std::process::id()))?;
    }
    Ok(conn)
}

fn kind_code(kind: ItemKind) -> i64 { if kind == ItemKind::Folder { 1 } else { 0 } }

const COLUMNS: &str = "id, path, parent, name, kind, size, modified, version, rev, deleted, listed, list_gen, seen_gen, told";

fn row(r: &rusqlite::Row) -> rusqlite::Result<Row> {
    Ok(Row {
        id: r.get(0)?, path: r.get(1)?, parent: r.get(2)?, name: r.get(3)?,
        kind: if r.get::<_, i64>(4)? == 1 { ItemKind::Folder } else { ItemKind::File },
        size: r.get::<_, i64>(5)? as u64, modified: r.get(6)?, version: r.get(7)?, rev: r.get(8)?,
        deleted: r.get::<_, i64>(9)? != 0, listed: r.get::<_, i64>(10)? != 0, list_gen: r.get(11)?, seen_gen: r.get(12)?, told: r.get(13)?,
    })
}

pub fn meta(conn: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row("SELECT value FROM meta WHERE key = ?", [key], |r| r.get(0)).optional()
}

pub fn set_meta(conn: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    conn.execute("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", params![key, value])?;
    Ok(())
}

pub fn meta_i64(conn: &Connection, key: &str) -> rusqlite::Result<i64> {
    Ok(meta(conn, key)?.and_then(|v| v.parse().ok()).unwrap_or(0))
}

/// The next rev (every change an OS should hear of takes one).
pub fn next_rev(conn: &Connection) -> rusqlite::Result<i64> { next_counter(conn, "rev") }

/// The next value of a counter kept in `meta`.
pub fn next_counter(conn: &Connection, key: &str) -> rusqlite::Result<i64> {
    let value = meta_i64(conn, key)? + 1;
    set_meta(conn, key, &value.to_string())?;
    Ok(value)
}

pub fn by_id(conn: &Connection, id: i64) -> rusqlite::Result<Option<Row>> {
    conn.query_row(&format!("SELECT {COLUMNS} FROM items WHERE id = ?"), [id], row).optional()
}

/// The live item at a path.
pub fn by_path(conn: &Connection, path: &str) -> rusqlite::Result<Option<Row>> {
    conn.query_row(&format!("SELECT {COLUMNS} FROM items WHERE path = ? AND deleted = 0"), [path], row).optional()
}

pub fn children(conn: &Connection, parent: i64) -> rusqlite::Result<Vec<Row>> {
    let mut stmt = conn.prepare_cached(&format!("SELECT {COLUMNS} FROM items WHERE parent = ? AND deleted = 0"))?;
    let rows = stmt.query_map([parent], row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Live items inside `path` (not itself), deepest last.
pub fn descendants(conn: &Connection, path: &str) -> rusqlite::Result<Vec<Row>> {
    let (low, high) = subtree_bounds(path);
    let mut stmt = conn.prepare_cached(&format!("SELECT {COLUMNS} FROM items WHERE deleted = 0 AND path > ? AND path < ? AND id != ?"))?;
    let rows = stmt.query_map(params![low, high, ROOT], row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Every path inside `path` sorts strictly between these ('/' is 0x2F, '0' is 0x30).
fn subtree_bounds(path: &str) -> (String, String) {
    if path.is_empty() { (String::new(), "\u{10FFFF}".to_string()) } else { (format!("{path}/"), format!("{path}0")) }
}

/// What a listing or the log says an item is now.
#[derive(Clone, Debug)]
pub struct Facts { pub kind: ItemKind, pub size: u64, pub modified: i64, pub version: String }

/// Make or update the live item at `parent`/`name`; a new one gets a new id, a known one keeps
/// its id and takes a rev only if something changed. Returns it and whether it changed.
pub fn upsert(conn: &Connection, parent: &Row, name: &str, facts: &Facts, seen_gen: i64) -> rusqlite::Result<(Row, bool)> {
    let path = crate::paths::join(&parent.path, name);
    if let Some(existing) = by_path(conn, &path)? {
        if existing.kind != facts.kind {
            // A file became a folder (or back): a different item.
            tombstone(conn, &existing)?;
        } else {
            let changed = existing.size != facts.size || existing.version != facts.version
                || (facts.modified != 0 && existing.modified != facts.modified) || existing.parent != Some(parent.id);
            if changed {
                let rev = next_rev(conn)?;
                conn.execute("UPDATE items SET size = ?, modified = ?, version = ?, rev = ?, seen_gen = ?, parent = ? WHERE id = ?",
                    params![facts.size as i64, if facts.modified != 0 { facts.modified } else { existing.modified }, facts.version, rev, seen_gen, parent.id, existing.id])?;
            } else if existing.seen_gen != seen_gen {
                conn.execute("UPDATE items SET seen_gen = ? WHERE id = ?", params![seen_gen, existing.id])?;
            }
            return Ok((by_id(conn, existing.id)?.expect("just written"), changed));
        }
    }
    let rev = next_rev(conn)?;
    conn.execute("INSERT INTO items (path, parent, name, kind, size, modified, version, rev, seen_gen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![path, parent.id, name, kind_code(facts.kind), facts.size as i64, facts.modified, facts.version, rev, seen_gen])?;
    let id = conn.last_insert_rowid();
    Ok((by_id(conn, id)?.expect("just written"), true))
}

/// An item and everything inside it are gone. The item takes a rev (the OS hears it went;
/// what was inside goes with it).
pub fn tombstone(conn: &Connection, item: &Row) -> rusqlite::Result<()> {
    if item.id == ROOT { return Ok(()); }
    let (low, high) = subtree_bounds(&item.path);
    conn.execute("UPDATE items SET deleted = 1 WHERE deleted = 0 AND path > ? AND path < ?", params![low, high])?;
    let rev = next_rev(conn)?;
    conn.execute("UPDATE items SET deleted = 1, rev = ? WHERE id = ?", params![rev, item.id])?;
    vacate(conn, &item.path, rev)
}

fn vacate(conn: &Connection, path: &str, rev: i64) -> rusqlite::Result<()> {
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    conn.execute("INSERT INTO vacated (path, rev, at) VALUES (?, ?, ?)", params![path, rev, at])?;
    Ok(())
}

/// Whether an item left `path` (moved away or gone) after `rev`.
pub fn vacated_after(conn: &Connection, path: &str, rev: i64) -> rusqlite::Result<bool> {
    conn.query_row("SELECT EXISTS (SELECT 1 FROM vacated WHERE path = ? AND rev > ?)", params![path, rev], |r| r.get(0))
}

/// Forgets paths vacated before `before` (ms): no listing takes that long.
pub fn forget_vacated(conn: &Connection, before: i64) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM vacated WHERE at < ?", [before]).map(|_| ())
}

/// An item moved to `to` under `parent` (keeping its id); everything inside it follows.
pub fn relocate(conn: &Connection, item: &Row, parent: &Row, to: &str) -> rusqlite::Result<()> {
    if let Some(taken) = by_path(conn, to)? { if taken.id != item.id { tombstone(conn, &taken)?; } }
    let (low, high) = subtree_bounds(&item.path);
    let from_len = item.path.chars().count() as i64;
    conn.execute("UPDATE items SET path = ? || substr(path, ?) WHERE deleted = 0 AND path > ? AND path < ?",
        params![to, from_len + 1, low, high])?;
    let rev = next_rev(conn)?;
    conn.execute("UPDATE items SET path = ?, name = ?, parent = ?, rev = ? WHERE id = ?",
        params![to, crate::paths::name(to), parent.id, rev, item.id])?;
    vacate(conn, &item.path, rev)
}

/// A known item's facts changed (after a write of ours, or a log row).
pub fn update_facts(conn: &Connection, id: i64, size: u64, modified: i64, version: &str) -> rusqlite::Result<()> {
    let rev = next_rev(conn)?;
    conn.execute("UPDATE items SET size = ?, modified = ?, version = ?, rev = ? WHERE id = ?", params![size as i64, modified, version, rev, id])?;
    Ok(())
}

/// The OS should hear of these items again (their capabilities changed).
pub fn touch(conn: &Connection, ids: &[i64]) -> rusqlite::Result<()> {
    for id in ids {
        let rev = next_rev(conn)?;
        conn.execute("UPDATE items SET rev = ? WHERE id = ?", params![rev, id])?;
    }
    Ok(())
}

/// The OS was handed these items as they are now (an enumeration, a change, a write's answer).
pub fn told(conn: &Connection, rows: &[&Row]) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare_cached("UPDATE items SET told = rev WHERE id = ? AND told < rev")?;
    for row in rows { stmt.execute([row.id])?; }
    Ok(())
}

/// Live items inside `path` the OS would show (their folder listed) but has not been handed as they are now.
pub fn untold_within(conn: &Connection, path: &str) -> rusqlite::Result<Vec<Row>> {
    let (low, high) = subtree_bounds(path);
    let mut stmt = conn.prepare_cached(&format!("SELECT {} FROM items i WHERE i.deleted = 0 AND i.path > ? AND i.path < ? AND i.rev > i.told
        AND EXISTS (SELECT 1 FROM items p WHERE p.id = i.parent AND p.listed = 1 AND p.deleted = 0)", COLUMNS.split(", ").map(|c| format!("i.{c}")).collect::<Vec<_>>().join(", ")))?;
    let rows = stmt.query_map(params![low, high], row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn set_listed(conn: &Connection, id: i64, gen: i64) -> rusqlite::Result<()> {
    conn.execute("UPDATE items SET listed = 1, list_gen = ? WHERE id = ?", params![gen, id])?;
    Ok(())
}

pub fn listed_folders(conn: &Connection) -> rusqlite::Result<Vec<Row>> {
    let mut stmt = conn.prepare(&format!("SELECT {COLUMNS} FROM items WHERE deleted = 0 AND listed = 1 ORDER BY path"))?;
    let rows = stmt.query_map([], row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Items changed after (`rev`, `id`), in order: live ones and tombstones.
pub fn changed_after(conn: &Connection, rev: i64, id: i64, limit: u32) -> rusqlite::Result<Vec<Row>> {
    let mut stmt = conn.prepare_cached(&format!("SELECT {COLUMNS} FROM items WHERE (rev, id) > (?, ?) ORDER BY rev, id LIMIT ?"))?;
    let rows = stmt.query_map(params![rev, id, limit], row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Forget the oldest tombstones past `keep`; anchors from before them are expired.
pub fn purge_tombstones(conn: &Connection, keep: i64) -> rusqlite::Result<()> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM items WHERE deleted = 1", [], |r| r.get(0))?;
    if count <= keep { return Ok(()); }
    let cut: i64 = conn.query_row("SELECT rev FROM items WHERE deleted = 1 ORDER BY rev LIMIT 1 OFFSET ?", [count - keep / 2], |r| r.get(0))?;
    conn.execute("DELETE FROM items WHERE deleted = 1 AND rev <= ?", [cut])?;
    set_meta(conn, "purged_rev", &cut.to_string())?;
    Ok(())
}

#[derive(Clone, Debug, PartialEq)]
pub struct PlaceRow {
    pub place: String, pub path: String, pub kind: String, pub writable: bool, pub version: Option<String>, pub relisted: Option<String>,
    /// Data: `file` when the place is one file (at `path`).
    pub shape: Option<String>,
}

pub fn places(conn: &Connection) -> rusqlite::Result<Vec<PlaceRow>> {
    let mut stmt = conn.prepare_cached("SELECT place, path, kind, writable, version, relisted, shape FROM places")?;
    let rows = stmt.query_map([], |r| Ok(PlaceRow { place: r.get(0)?, path: r.get(1)?, kind: r.get(2)?, writable: r.get::<_, i64>(3)? != 0,
        version: r.get(4)?, relisted: r.get(5)?, shape: r.get(6)? }))?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn replace_places(conn: &Connection, rows: &[PlaceRow]) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM places", [])?;
    for p in rows {
        conn.execute("INSERT INTO places (place, path, kind, writable, version, relisted, shape) VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![p.place, p.path, p.kind, p.writable as i64, p.version, p.relisted, p.shape])?;
    }
    Ok(())
}
