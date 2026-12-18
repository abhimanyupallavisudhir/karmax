//! The sync engine: what an OS's on-demand sync asks, answered from tavya's Files.
//!
//! The OS keeps placeholders, downloads, eviction and "keep downloaded"; the engine supplies
//! items, contents and changes (wiki planned/files-drive § Phase 4 design, P4-2, "Sync engine
//! boundary"). One engine per synced project (one File Provider domain on a Mac):
//!
//! - **Items** come from Files' paged listings, each mapped to a stable local id.
//! - **Changes** come from the write-time activity log, read forward from a cursor (`pull`), never
//!   from re-listing; a move in the log moves the item (same id: nothing downloads again). Only
//!   when the log can't say (a version it has no rows for, a folder of >20,000 changes folded into
//!   one row, a cursor the server no longer reaches) are the folders the OS knows listed again.
//! - **Contents** are range reads; writes go through Files' uploads and changes with the version
//!   the edit started from, and a lost race keeps both: `name (conflict, <device>).ext`.
//! - **What maps**: a project's data (its top level and every data folder), read-write where the
//!   person may change data, else read-only. Repositories and the wiki are Git: not synced (only the
//!   folders on the way to data mounted inside one appear, read-only).

use crate::db::{self, Facts, PlaceRow, Row, ROOT};
use crate::model::*;
use crate::paths;
use crate::remote::{Change, Committed, EntryKind, Expect, Op, Remote, RemoteEntry, RemoteError, Staged, Transfer};
use rusqlite::Connection;
use std::collections::{BTreeSet, HashMap};
use std::fs::File;
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};

/// Entries per listing page (the server allows up to 10,000).
pub const PAGE: u32 = 2_000;
/// Log rows per feed request.
pub const FEED_PAGE: u32 = 1_000;
/// Tombstones kept for "what changed" before the oldest are forgotten.
pub const TOMBSTONES_KEPT: i64 = 100_000;
/// How long a change of ours is known as ours after a pull began: a pull reads the log to its end, but a row written
/// beside a slower transaction shows only once that one ends (the server's watermark), so not forgotten at once.
const OWN_KEPT_MS: i64 = 3_600_000;
/// A change of ours older than this when a pull began has had its rows read (or never will: they were not shown), so
/// rows at its paths are no longer taken for older than it.
const OWN_SETTLED_MS: i64 = 300_000;

pub struct Engine {
    remote: Box<dyn Remote>,
    db: Mutex<Connection>,
    /// One pull at a time (held across its reads of the log and listings; saves never wait for it).
    pulling: Mutex<()>,
    /// Applying log rows vs. making a change: a change's rows are known for ours before any pull applies them. Held
    /// only while rows are applied (local, short) and while a change is committed (short: its bytes are staged before).
    applying: Mutex<()>,
    device: String,
    page: u32,
}

/// The places as the engine sees them: which paths are data, which are only on the way to it.
struct Layout { places: Vec<PlaceRow> }

impl Layout {
    /// The deepest place holding `path`.
    fn owner(&self, path: &str) -> Option<&PlaceRow> {
        self.places.iter().filter(|p| paths::within(path, &p.path)).max_by_key(|p| p.path.len())
    }
    fn data_owner(&self, path: &str) -> Option<&PlaceRow> { self.owner(path).filter(|p| p.kind == "data") }
    /// A folder on the way to data (a repository's folder holding data mounted inside it, or the top level without data).
    fn leads_to_data(&self, path: &str) -> bool { self.places.iter().any(|p| p.kind == "data" && paths::strictly_within(&p.path, path)) }
    fn visible(&self, path: &str) -> bool { path.is_empty() || self.data_owner(path).is_some() || self.leads_to_data(path) }
    fn place(&self, id: &str) -> Option<&PlaceRow> { self.places.iter().find(|p| p.place == id) }

    fn capabilities(&self, row: &Row) -> Capabilities {
        let read = Capabilities { read: true, ..Default::default() };
        let Some(place) = self.data_owner(&row.path) else { return read };
        let write = place.writable;
        let fixed = row.path == place.path; // a data folder itself moves only in Settings
        match row.kind {
            ItemKind::Folder => Capabilities { read: true, write_contents: false, add_children: write, rename: write && !fixed, reparent: write && !fixed, delete: write && !fixed },
            ItemKind::File => Capabilities { read: true, write_contents: write, add_children: false, rename: write && !fixed, reparent: write && !fixed, delete: write && !fixed },
        }
    }
}

/// Reports progress, and stops when asked (an OS cancels a download or upload it no longer needs).
#[derive(uniffi::Object, Default)]
pub struct Cancel { stopped: std::sync::atomic::AtomicBool }

#[uniffi::export]
impl Cancel {
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> { Arc::new(Cancel::default()) }
    pub fn cancel(&self) { self.stopped.store(true, std::sync::atomic::Ordering::SeqCst); }
    pub fn is_cancelled(&self) -> bool { self.stopped.load(std::sync::atomic::Ordering::SeqCst) }
}

#[uniffi::export(with_foreign)]
pub trait TransferProgress: Send + Sync {
    fn update(&self, done: u64, total: u64);
}

struct Watch<'a> { progress: Option<&'a dyn TransferProgress>, cancel: Option<&'a Cancel>, version: Option<String> }

impl<'a> Watch<'a> {
    fn new(progress: Option<&'a dyn TransferProgress>, cancel: Option<&'a Cancel>) -> Self { Watch { progress, cancel, version: None } }
}

impl Transfer for Watch<'_> {
    fn progress(&mut self, done: u64, total: u64) { if let Some(p) = self.progress { p.update(done, total); } }
    fn cancelled(&self) -> bool { self.cancel.is_some_and(|c| c.is_cancelled()) }
    fn started(&mut self, version: Option<&str>) { if self.version.is_none() { self.version = version.map(str::to_string); } }
}

pub fn item_id(id: i64) -> String { if id == ROOT { "root".into() } else { format!("i{id}") } }

fn parse_id(id: &str) -> Result<i64, SyncError> {
    if id == "root" { return Ok(ROOT); }
    id.strip_prefix('i').and_then(|n| n.parse().ok()).ok_or_else(|| SyncError::NotFound { message: format!("No item {id}") })
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn facts_of(entry: &RemoteEntry) -> Option<Facts> {
    let kind = match entry.kind { EntryKind::File => ItemKind::File, EntryKind::Folder => ItemKind::Folder, EntryKind::Other => return None };
    Some(Facts { kind, size: if kind == ItemKind::File { entry.size } else { 0 }, modified: entry.modified, version: entry.version.clone().unwrap_or_default() })
}

fn folder_facts() -> Facts { Facts { kind: ItemKind::Folder, size: 0, modified: 0, version: String::new() } }

impl Engine {
    /// An engine over `remote`, keeping its state in `state` (a SQLite file; created when missing).
    pub fn open(remote: Box<dyn Remote>, state: &str, device: &str) -> Result<Engine, SyncError> {
        Ok(Engine { remote, db: Mutex::new(db::open(state)?), pulling: Mutex::new(()), applying: Mutex::new(()), device: device.to_string(), page: PAGE })
    }

    /// Smaller listing pages (tests).
    pub fn with_page(mut self, page: u32) -> Engine { self.page = page; self }

    fn db(&self) -> MutexGuard<'_, Connection> { self.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) }

    fn layout(&self, conn: &Connection) -> Result<Layout, SyncError> { Ok(Layout { places: db::places(conn)? }) }

    fn to_item(&self, layout: &Layout, row: &Row) -> Item {
        Item {
            id: item_id(row.id), parent_id: item_id(row.parent.unwrap_or(ROOT)), name: row.name.clone(), kind: row.kind, size: row.size,
            modified_ms: row.modified, content_version: row.version.clone(), metadata_version: row.rev.to_string(),
            capabilities: layout.capabilities(row), path: row.path.clone(),
        }
    }

    /// Rows handed to the OS: as items, each noted as told as it is now (what the person may have seen: `delete`).
    fn hand(&self, conn: &Connection, layout: &Layout, rows: &[&Row]) -> Result<Vec<Item>, SyncError> {
        let tx = conn.unchecked_transaction()?;
        db::told(&tx, rows)?;
        tx.commit()?;
        Ok(rows.iter().map(|row| self.to_item(layout, row)).collect())
    }

    fn hand_one(&self, conn: &Connection, row: &Row) -> Result<Item, SyncError> {
        let layout = self.layout(conn)?;
        Ok(self.hand(conn, &layout, &[row])?.remove(0))
    }

    fn live(conn: &Connection, id: &str) -> Result<Row, SyncError> {
        match db::by_id(conn, parse_id(id)?)? {
            Some(row) if !row.deleted => Ok(row),
            _ => Err(SyncError::NotFound { message: format!("No item {id}") }),
        }
    }

    /// Starts the engine's cursor (where the log stands, and the places) if it has none: before the first listing,
    /// so nothing changed in between is missed.
    pub fn start(&self) -> Result<(), SyncError> {
        let _pull = self.pulling.lock().unwrap_or_else(|p| p.into_inner());
        if db::meta(&self.db(), "cursor")?.is_some() { return Ok(()); }
        let feed = self.remote.feed(None, FEED_PAGE)?;
        let _apply = self.applying.lock().unwrap_or_else(|p| p.into_inner());
        let conn = self.db();
        let tx = conn.unchecked_transaction()?;
        self.apply_places(&tx, &feed.places)?;
        db::set_meta(&tx, "cursor", &feed.cursor)?;
        tx.commit()?;
        Ok(())
    }

    /// The item with this id.
    pub fn item(&self, id: &str) -> Result<Item, SyncError> {
        let conn = self.db();
        let row = Self::live(&conn, id)?;
        self.hand_one(&conn, &row)
    }

    /// The live item at a Files path (the CLI and tests find items by path).
    pub fn item_at(&self, path: &str) -> Result<Option<Item>, SyncError> {
        let conn = self.db();
        let layout = self.layout(&conn)?;
        Ok(db::by_path(&conn, path)?.map(|row| self.to_item(&layout, &row)))
    }

    /// The live item named `name` in folder `parent`, if the engine knows one (an OS re-importing what it already had).
    pub fn child_named(&self, parent: &str, name: &str) -> Result<Option<Item>, SyncError> {
        let conn = self.db();
        let folder = Self::live(&conn, parent)?;
        let layout = self.layout(&conn)?;
        Ok(db::by_path(&conn, &paths::join(&folder.path, name))?.map(|row| self.to_item(&layout, &row)))
    }

    // ── items ───────────────────────────────────────────────────────────────

    /// One page of a folder's items (`page`: None for the first, then what the last page said). A folder enumerated
    /// is "listed": the OS hears of changes inside it from then on.
    pub fn enumerate(&self, container: &str, page: Option<&str>) -> Result<ItemPage, SyncError> {
        self.start()?;
        let folder = Self::live(&self.db(), container)?;
        if folder.kind != ItemKind::Folder { return Err(SyncError::NotFound { message: format!("{} is not a folder", folder.path) }); }
        // A page names the listing's generation and the rev the state stood at when its first page was asked for.
        let unknown = || SyncError::Failed { message: "unknown page".into() };
        let (gen, since, after) = match page.and_then(|p| p.split_once(':')) {
            Some((head, after)) => {
                let (gen, since) = match head.split_once('.') {
                    Some((gen, since)) => (gen.parse().map_err(|_| unknown())?, since.parse().map_err(|_| unknown())?),
                    None => (head.parse().map_err(|_| unknown())?, i64::MAX), // a page from before `since` was kept
                };
                (gen, since, Some(after.to_string()))
            }
            None => { let conn = self.db(); (db::next_counter(&conn, "gen")?, db::meta_i64(&conn, "rev")?, None) }
        };
        let (rows, next) = self.list_page(&folder, gen, since, after.as_deref())?;
        let conn = self.db();
        let layout = self.layout(&conn)?;
        Ok(ItemPage { items: self.hand(&conn, &layout, &rows.iter().collect::<Vec<_>>())?, next_page: next.map(|n| format!("{gen}.{since}:{n}")) })
    }

    /// One page of `folder` into the state: from the server inside data, from the places on the way to data. `since`: the
    /// rev the state stood at before the listing's first page was asked for. What changed here after it (a change of
    /// ours, a log row applied) is newer than the listing and kept as it is: never written back to what the listing says,
    /// never brought back where it left, never taken for gone because the listing lacks it.
    fn list_page(&self, folder: &Row, gen: i64, since: i64, after: Option<&str>) -> Result<(Vec<Row>, Option<String>), SyncError> {
        let layout = self.layout(&self.db())?;
        if !layout.visible(&folder.path) { return Err(SyncError::NotFound { message: format!("{} is not synced", folder.path) }); }
        let (entries, next): (Vec<(String, Facts)>, Option<String>) = if layout.data_owner(&folder.path).is_some() {
            let listing = match self.remote.list(&folder.path, after, self.page) {
                Err(RemoteError::NotFound(message)) => {
                    let conn = self.db();
                    if let Some(row) = db::by_id(&conn, folder.id)? { if !row.deleted { db::tombstone(&conn, &row)?; } }
                    return Err(SyncError::NotFound { message });
                }
                other => other?,
            };
            let entries = listing.entries.iter().filter_map(|entry| {
                let path = paths::join(&folder.path, &entry.name);
                // Another place inside data (a repository at the top level) shows only if it leads to data.
                let other = matches!(entry.mount.as_deref(), Some("repository") | Some("wiki"));
                if !layout.visible(&path) || (other && !layout.leads_to_data(&path)) { return None; }
                let facts = if other { folder_facts() } else { facts_of(entry)? };
                Some((entry.name.clone(), facts))
            }).collect();
            (entries, listing.next)
        } else {
            // A folder on the way to data: what leads there, and data kept as one file here (as the server has it).
            let names: BTreeSet<String> = layout.places.iter().filter(|p| p.kind == "data" && paths::strictly_within(&p.path, &folder.path))
                .map(|p| paths::next_segment(&folder.path, &p.path).to_string()).collect();
            let mut entries = Vec::with_capacity(names.len());
            for name in names {
                let path = paths::join(&folder.path, &name);
                let file = layout.places.iter().any(|p| p.kind == "data" && p.path == path && p.shape.as_deref() == Some("file"));
                if !file { entries.push((name, folder_facts())); continue; }
                if let Some(facts) = self.remote.stat(&path)?.as_ref().and_then(facts_of) { entries.push((name, facts)); }
            }
            (entries, None)
        };
        // Applied as log rows and changes of ours are: one at a time (a change of ours is noted before this reads the state).
        let _apply = self.applying.lock().unwrap_or_else(|p| p.into_inner());
        let conn = self.db();
        let tx = conn.unchecked_transaction()?;
        let Some(folder) = db::by_id(&tx, folder.id)?.filter(|row| !row.deleted) else { return Err(SyncError::NotFound { message: "The folder went".into() }) };
        if after.is_none() { db::set_listed(&tx, folder.id, gen)?; }
        let mut rows = Vec::with_capacity(entries.len());
        for (name, facts) in &entries {
            if !paths::valid_name(name) { continue; }
            let path = paths::join(&folder.path, name);
            match db::by_path(&tx, &path)? {
                Some(row) if row.rev > since => { rows.push(row); continue; } // changed here since the listing was read
                None if db::vacated_after(&tx, &path, since)? => continue,     // moved away or gone since
                _ => {}
            }
            rows.push(db::upsert(&tx, &folder, name, facts, gen)?.0);
        }
        if next.is_none() {
            // The whole folder was read: what it no longer holds is gone (unless it came after the listing was read).
            for child in db::children(&tx, folder.id)? { if child.seen_gen != gen && child.rev <= since { db::tombstone(&tx, &child)?; } }
        }
        tx.commit()?;
        Ok((rows, next))
    }

    /// Lists a folder again, whole (when the log can't say what changed in it).
    fn relist(&self, folder: &Row) -> Result<(), SyncError> {
        let (gen, since) = { let conn = self.db(); (db::next_counter(&conn, "gen")?, db::meta_i64(&conn, "rev")?) };
        let mut after: Option<String> = None;
        loop {
            let (_, next) = match self.list_page(folder, gen, since, after.as_deref()) {
                Err(SyncError::NotFound { .. }) => return Ok(()), // it went (tombstoned)
                other => other?,
            };
            match next { Some(n) => after = Some(n), None => return Ok(()) }
        }
    }

    // ── changes ─────────────────────────────────────────────────────────────

    /// Reads the log from the cursor and applies it; returns whether the OS should ask what changed (also when a pull made
    /// inside a delete or a refused write changed something the OS has not been asked to read since).
    pub fn pull(&self) -> Result<PullResult, SyncError> {
        let mut result = self.pull_now()?;
        let conn = self.db();
        if db::meta_i64(&conn, "unsignalled")? != 0 { result.changed = true; db::set_meta(&conn, "unsignalled", "0")?; }
        Ok(result)
    }

    /// A pull made on the way to something else (a folder delete, a refused write): what it changed waits for the next
    /// `pull` to say so, which the OS layer runs and signals on.
    fn pull_inline(&self) -> Result<(), SyncError> {
        if self.pull_now()?.changed { db::set_meta(&self.db(), "unsignalled", "1")?; }
        Ok(())
    }

    fn pull_now(&self) -> Result<PullResult, SyncError> {
        self.start()?;
        let _pull = self.pulling.lock().unwrap_or_else(|p| p.into_inner());
        let began = now_ms();
        let mut result = PullResult::default();
        let before = db::meta_i64(&self.db(), "rev")?;
        let mut relist: Vec<String> = Vec::new();
        let mut folder_gone: Vec<String> = Vec::new();
        loop {
            let cursor = db::meta(&self.db(), "cursor")?;
            // Read without holding back saves; applied after any save in flight has noted its rows for ours.
            let feed = match self.remote.feed(cursor.as_deref(), FEED_PAGE) {
                Err(RemoteError::CursorExpired) => {
                    // The server's log no longer reaches the cursor (restored from a backup): start again from where it
                    // stands, and list again every folder the OS knows.
                    let head = self.remote.feed(None, FEED_PAGE)?;
                    let _apply = self.applying.lock().unwrap_or_else(|p| p.into_inner());
                    let conn = self.db();
                    let tx = conn.unchecked_transaction()?;
                    self.apply_places(&tx, &head.places)?;
                    db::set_meta(&tx, "cursor", &head.cursor)?;
                    relist.extend(db::listed_folders(&tx)?.into_iter().map(|row| row.path));
                    tx.commit()?;
                    break;
                }
                other => other?,
            };
            let _apply = self.applying.lock().unwrap_or_else(|p| p.into_inner());
            let conn = self.db();
            let tx = conn.unchecked_transaction()?;
            relist.extend(self.apply_places(&tx, &feed.places)?);
            let layout = self.layout(&tx)?;
            for change in &feed.changes {
                // Our own change, applied when it was made: read back after later ones, it would act on what is gone.
                if db::is_own(&tx, &change.place, &change.version, &change.path, change.from_path.as_deref())? { result.applied += 1; continue; }
                // Older than a change of ours not yet read back: as it stands after ours (or nothing, if ours replaced it).
                let Some(change) = rebase(change, &db::pending_own(&tx, change.seq)?) else { result.applied += 1; continue };
                let effect = self.apply_change(&tx, &layout, &change)?;
                result.applied += 1;
                match effect {
                    Effect::Relist(path) => relist.push(path),
                    Effect::FolderMaybeGone(path) => folder_gone.push(path),
                    Effect::Done => {}
                }
            }
            db::set_meta(&tx, "cursor", &feed.cursor)?;
            tx.commit()?;
            drop(conn);
            drop(_apply);
            if !feed.more { break; }
        }
        // A folder row that says "delete" may be the folder itself or (folded) only files in it: ask.
        for path in folder_gone {
            match self.remote.stat(&path)? {
                None => { let conn = self.db(); if let Some(row) = db::by_path(&conn, &path)? { db::tombstone(&conn, &row)?; } }
                Some(_) => relist.push(path),
            }
        }
        // Versions the log has no rows for: list again what the OS knows of that place (once per such version).
        let unlogged: Vec<PlaceRow> = db::places(&self.db())?.into_iter()
            .filter(|p| p.kind == "data" && p.version.is_some() && p.relisted != p.version).collect();
        for place in &unlogged {
            relist.extend(db::listed_folders(&self.db())?.into_iter().filter(|row| paths::within(&row.path, &place.path)).map(|row| row.path));
        }
        relist.sort();
        relist.dedup();
        for path in &relist {
            let row = db::by_path(&self.db(), path)?;
            if let Some(row) = row.filter(|row| row.listed) { self.relist(&row)?; result.relisted += 1; }
        }
        if !unlogged.is_empty() {
            let conn = self.db();
            for place in unlogged { conn.execute("UPDATE places SET relisted = version WHERE place = ?", [&place.place])?; }
        }
        let conn = self.db();
        db::purge_tombstones(&conn, TOMBSTONES_KEPT)?;
        db::settle_own(&conn, began - OWN_SETTLED_MS)?;
        db::forget_own(&conn, began - OWN_KEPT_MS)?;
        db::forget_vacated(&conn, began - OWN_KEPT_MS)?;
        result.changed = db::meta_i64(&conn, "rev")? != before;
        Ok(result)
    }

    /// The places as the server says now. A place whose write access changed is told to the OS again (its items'
    /// capabilities); a place added or gone changes what is visible. Returns folders to list again.
    fn apply_places(&self, conn: &Connection, places: &[crate::remote::Place]) -> Result<Vec<String>, SyncError> {
        let old = db::places(conn)?;
        let rows: Vec<PlaceRow> = places.iter().map(|p| {
            let known = old.iter().find(|o| o.place == p.place);
            // `relisted`: the data's version the state is known to hold (its rows applied, or its folders listed again). A
            // version the log has no rows for stays apart from it until pull lists that place again.
            let relisted = if p.logged == Some(false) { known.and_then(|k| k.relisted.clone()) } else { p.version.clone() };
            PlaceRow { place: p.place.clone(), path: p.path.clone(), kind: p.kind.clone(), writable: p.writable, version: p.version.clone(), relisted, shape: p.shape.clone() }
        }).collect();
        if rows == old { return Ok(Vec::new()); }
        db::replace_places(conn, &rows)?;
        let shape = |list: &[PlaceRow]| list.iter().map(|p| (p.place.clone(), p.path.clone(), p.kind.clone(), p.shape.clone())).collect::<BTreeSet<_>>();
        let mut relist = Vec::new();
        for place in &rows {
            if let Some(before) = old.iter().find(|o| o.place == place.place) {
                if before.writable != place.writable {
                    let mut ids: Vec<i64> = db::descendants(conn, &place.path)?.iter().map(|r| r.id).collect();
                    if let Some(own) = db::by_path(conn, &place.path)? { ids.push(own.id); }
                    db::touch(conn, &ids)?;
                }
            }
        }
        if old.is_empty() || shape(&old) == shape(&rows) { return Ok(relist); }
        // What is visible changed: items no longer on the way to data go; folders above a new data place show it.
        let layout = Layout { places: rows.clone() };
        for row in db::descendants(conn, "")? {
            if !layout.visible(&row.path) { if let Some(live) = db::by_id(conn, row.id)?.filter(|r| !r.deleted) { db::tombstone(conn, &live)?; } }
        }
        for place in rows.iter().filter(|p| p.kind == "data" && !old.iter().any(|o| o.place == p.place && o.path == p.path)) {
            for folder in db::listed_folders(conn)? { if paths::strictly_within(&place.path, &folder.path) { relist.push(folder.path); } }
        }
        Ok(relist)
    }

    /// One row of the log into the state.
    fn apply_change(&self, conn: &Connection, layout: &Layout, change: &Change) -> Result<Effect, SyncError> {
        if layout.place(&change.place).map(|p| p.kind.as_str()) != Some("data") || !layout.visible(&change.path) { return Ok(Effect::Done); }
        let path = change.path.as_str();
        let known_folder = |p: &str| -> Result<Option<Row>, SyncError> { Ok(db::by_path(conn, p)?.filter(|r| r.kind == ItemKind::Folder)) };
        let file_facts = Facts { kind: ItemKind::File, size: change.size.unwrap_or(0), modified: change.at, version: change.content_id.clone().unwrap_or_default() };
        match (change.op.as_str(), change.kind.as_str()) {
            ("delete", "folder") => {
                // Its own row, or the files inside it folded into one row: only the server can say.
                if db::by_path(conn, path)?.is_some() { return Ok(Effect::FolderMaybeGone(path.to_string())); }
            }
            ("delete", _) => { if let Some(row) = db::by_path(conn, path)? { db::tombstone(conn, &row)?; } }
            ("move", kind) => {
                let source = change.from_path.as_deref().map(|from| db::by_path(conn, from)).transpose()?.flatten();
                let target = known_folder(paths::parent(path))?;
                match (source, target) {
                    (Some(source), Some(parent)) => {
                        db::relocate(conn, &source, &parent, path)?;
                        if source.kind == ItemKind::File && change.content_id.as_deref().is_some_and(|v| v != source.version) {
                            db::update_facts(conn, source.id, file_facts.size, source.modified, &file_facts.version)?;
                        }
                    }
                    (Some(source), None) => db::tombstone(conn, &source)?, // moved out of what the OS knows
                    (None, Some(parent)) => {
                        let facts = if kind == "folder" { folder_facts() } else { file_facts.clone() };
                        db::upsert(conn, &parent, paths::name(path), &facts, parent.list_gen)?;
                    }
                    (None, None) => {}
                }
            }
            (_, "folder") => {
                // A folder added, or (folded) many files changed inside one: make it known, list it again if the OS has.
                if let Some(parent) = known_folder(paths::parent(path))? { db::upsert(conn, &parent, paths::name(path), &folder_facts(), parent.list_gen)?; }
                if db::by_path(conn, path)?.is_some_and(|row| row.listed) { return Ok(Effect::Relist(path.to_string())); }
            }
            (_, "file") => {
                if let Some(parent) = known_folder(paths::parent(path))? {
                    let existing = db::by_path(conn, path)?;
                    // What we hold already (a write of ours whose answer said this version) changes nothing.
                    if existing.as_ref().is_some_and(|row| row.version == file_facts.version && row.size == file_facts.size) { return Ok(Effect::Done); }
                    db::upsert(conn, &parent, paths::name(path), &file_facts, existing.map_or(parent.list_gen, |row| row.seen_gen))?;
                }
            }
            _ => {} // links: not synced
        }
        Ok(Effect::Done)
    }

    /// The anchor for "nothing changed after now".
    pub fn current_anchor(&self) -> Result<String, SyncError> {
        let conn = self.db();
        Ok(format!("{}:{}:{}", db::meta(&conn, "epoch")?.unwrap_or_default(), db::meta_i64(&conn, "rev")?, i64::MAX))
    }

    /// What changed after `anchor`, in order: items (only inside folders the OS listed) and ids that went.
    pub fn changes_since(&self, anchor: &str, limit: u32) -> Result<ChangePage, SyncError> {
        let conn = self.db();
        let epoch = db::meta(&conn, "epoch")?.unwrap_or_default();
        let mut parts = anchor.splitn(3, ':');
        let (Some(a_epoch), Some(rev), Some(id)) = (parts.next(), parts.next().and_then(|v| v.parse::<i64>().ok()), parts.next().and_then(|v| v.parse::<i64>().ok()))
            else { return Err(SyncError::AnchorExpired) };
        if a_epoch != epoch || rev < db::meta_i64(&conn, "purged_rev")? { return Err(SyncError::AnchorExpired); }
        let layout = self.layout(&conn)?;
        let rows = db::changed_after(&conn, rev, id, limit.max(1))?;
        let mut listed: HashMap<i64, bool> = HashMap::new();
        let mut page = ChangePage { updated: Vec::new(), deleted: Vec::new(), anchor: String::new(), more: rows.len() as u32 >= limit.max(1) };
        let mut shown_rows = Vec::new();
        for row in &rows {
            if row.deleted { page.deleted.push(item_id(row.id)); continue; }
            let parent = row.parent.unwrap_or(ROOT);
            let shown = row.id == ROOT || *listed.entry(parent).or_insert_with(|| db::by_id(&conn, parent).ok().flatten().is_some_and(|p| p.listed && !p.deleted));
            // In a folder the OS never opened (moved there, or added there): gone from what the OS shows, until it opens it.
            if shown { shown_rows.push(row); } else if row.told > 0 { page.deleted.push(item_id(row.id)); }
        }
        page.updated = self.hand(&conn, &layout, &shown_rows)?;
        page.anchor = match (page.more, rows.last()) {
            (true, Some(last)) => format!("{epoch}:{}:{}", last.rev, last.id),
            _ => format!("{epoch}:{}:{}", db::meta_i64(&conn, "rev")?, i64::MAX),
        };
        Ok(page)
    }

    // ── contents ────────────────────────────────────────────────────────────

    /// A file's contents into `destination` (created or truncated): resumed where a dropped connection stopped,
    /// of one version throughout. Returns the item as read.
    pub fn fetch(&self, id: &str, destination: &str, progress: Option<&dyn TransferProgress>, cancel: Option<&Cancel>) -> Result<Item, SyncError> {
        let row = Self::live(&self.db(), id)?;
        if row.kind != ItemKind::File { return Err(SyncError::NotFound { message: format!("{} is not a file", row.path) }); }
        let mut attempts = 0;
        let (version, size) = loop {
            let mut out = File::create(destination)?;
            // The first answer names the version; a resumed part asks for that one (If-Match), never splicing two.
            let mut watch = Watch::new(progress, cancel);
            let mut written = 0u64;
            let result = loop {
                let mut counter = Counting { inner: &mut out, count: 0 };
                let expect = watch.version.clone();
                match self.remote.download(&row.path, written, None, expect.as_deref(), &mut counter, &mut watch) {
                    // Whole only when every byte of the file came: an answer that ended early is resumed from where it ended.
                    Ok(done) if written + counter.count == done.size => { break Ok((done.version.or(watch.version.clone()), done.size)); }
                    Ok(done) if written + counter.count < done.size && attempts < 4 && watch.version.is_some() => { written += counter.count; attempts += 1; }
                    Ok(done) => break Err(RemoteError::Unavailable(format!("The download ended at byte {} of {}.", written + counter.count, done.size))),
                    Err(RemoteError::Unavailable(_)) if attempts < 4 && watch.version.is_some() => {
                        written += counter.count;
                        attempts += 1;
                        std::thread::sleep(std::time::Duration::from_millis(300 * attempts));
                    }
                    Err(error) => break Err(error),
                }
            };
            match result {
                Ok(done) => break done,
                // It changed meanwhile (or dropped before saying which version): start again.
                Err(RemoteError::Conflict(_)) | Err(RemoteError::Unavailable(_)) if attempts < 4 => { attempts += 1; continue; }
                Err(RemoteError::NotFound(message)) => {
                    let conn = self.db();
                    if let Some(row) = db::by_id(&conn, row.id)?.filter(|r| !r.deleted) { db::tombstone(&conn, &row)?; }
                    return Err(SyncError::NotFound { message });
                }
                Err(error) => return Err(error.into()),
            }
        };
        let conn = self.db();
        let current = db::by_id(&conn, row.id)?.unwrap_or(row);
        if let Some(version) = version.filter(|v| *v != current.version || size != current.size) {
            db::update_facts(&conn, current.id, size, current.modified, &version)?;
        }
        let row = db::by_id(&conn, current.id)?.expect("known");
        self.hand_one(&conn, &row)
    }

    /// Bytes `offset`..`offset + length` of a file into `destination`, at the same offset (an OS that hydrates part of a file).
    pub fn fetch_range(&self, id: &str, version: Option<&str>, offset: u64, length: u64, destination: &str, cancel: Option<&Cancel>)
        -> Result<Item, SyncError> {
        // The bytes sit where they are in the file (before them, a sparse hole): what macOS's partial hydration takes.
        let mut out = File::create(destination)?;
        std::io::Seek::seek(&mut out, std::io::SeekFrom::Start(offset))?;
        self.read_range(id, version, offset, length, &mut out, cancel)
    }

    /// Bytes `offset`..`offset + length` of a file, streamed into `out` as they arrive (Windows' Cloud Files layer hands
    /// them straight to the system: no file in between, so a range near the end of a 5 GB file never allocates the 5 GB
    /// before it, as a file written at that offset would on NTFS). Of `version` when given: if the file changed since,
    /// `Failed` and nothing more is written.
    pub fn read_range(&self, id: &str, version: Option<&str>, offset: u64, length: u64, out: &mut dyn Write, cancel: Option<&Cancel>)
        -> Result<Item, SyncError> {
        let row = Self::live(&self.db(), id)?;
        let mut watch = Watch::new(None, cancel);
        let done = self.remote.download(&row.path, offset, Some(length), version.filter(|v| !v.is_empty()), out, &mut watch)
            .map_err(|e| match e { RemoteError::Conflict(_) => SyncError::Failed { message: "That version is no longer the file’s.".into() }, other => other.into() })?;
        let conn = self.db();
        let layout = self.layout(&conn)?;
        let mut item = self.to_item(&layout, &row);
        if let Some(v) = done.version { item.content_version = v; }
        item.size = done.size;
        Ok(item)
    }

    // ── writes ──────────────────────────────────────────────────────────────

    fn writable_folder(&self, conn: &Connection, folder: &Row) -> Result<(), SyncError> {
        let layout = self.layout(conn)?;
        if folder.kind != ItemKind::Folder || !layout.capabilities(folder).add_children {
            return Err(SyncError::ReadOnly { message: format!("You can only read {}.", if folder.path.is_empty() { "this folder" } else { &folder.name }) });
        }
        Ok(())
    }

    /// A write tavya refused for lack of rights: the places are read again (their capabilities change for the OS).
    fn refresh_on<T>(&self, result: Result<T, RemoteError>) -> Result<T, SyncError> {
        if let Err(RemoteError::Forbidden(_)) = &result { let _ = self.pull_inline(); }
        result.map_err(SyncError::from)
    }

    /// One change to tavya, noted as this engine's own in the same step: a pull never sees its rows before they are
    /// known for ours (it waits for the commit, which is short: bytes are staged before).
    fn commit(&self, op: Op) -> Result<Committed, RemoteError> {
        let _apply = self.applying.lock().unwrap_or_else(|p| p.into_inner());
        let named = op.paths();
        let committed = self.remote.commit(op)?;
        let conn = self.db();
        for (place, version) in &committed.revisions {
            let seq = committed.seqs.iter().find(|(p, _)| p == place).map(|(_, seq)| *seq);
            if let Err(error) = db::note_own(&conn, place, version, seq, &named, now_ms()) { eprintln!("tavya sync: noting our own change: {error}"); }
        }
        Ok(committed)
    }

    /// Writes a file; its version now (asked of the server when the write's answer did not say). The bytes are staged
    /// once: a write refused for a conflict leaves a resumable upload in `staged` for the next try (a conflict copy).
    fn put(&self, path: &str, source: &str, expect: Expect, watch: &mut Watch, staged: &mut Option<Staged>) -> Result<String, RemoteError> {
        let upload = match staged.take() { Some(upload) => upload, None => self.remote.stage(path, Path::new(source), watch)? };
        if watch.cancelled() { return Err(RemoteError::Cancelled); }
        match self.commit(Op::Write { path: path.to_string(), staged: upload.clone(), expect }) {
            Ok(Committed { version: Some(version), .. }) => Ok(version),
            Ok(_) => Ok(self.remote.stat(path)?.and_then(|e| e.version).unwrap_or_default()),
            Err(error) => {
                if matches!(error, RemoteError::Conflict(_)) && upload.reusable { *staged = Some(upload); }
                Err(error)
            }
        }
    }

    /// Writes `source` as a conflict copy beside `path`; the copy's name and version.
    fn put_conflict_copy(&self, path: &str, source: &str, watch: &mut Watch, staged: &mut Option<Staged>) -> Result<(String, String), SyncError> {
        let folder = paths::parent(path);
        for n in 1..=50 {
            let copy = paths::join(folder, &paths::conflict_name(paths::name(path), &self.device, n));
            match self.put(&copy, source, Expect::Absent, watch, staged) {
                Ok(version) => return Ok((copy, version)),
                Err(RemoteError::Conflict(_)) => continue,
                Err(error) => return self.refresh_on(Err(error)),
            }
        }
        Err(SyncError::Failed { message: "Too many conflicting copies of this file.".into() })
    }

    /// Whether tavya's file at `path` (of `version` when known, `size` bytes) holds exactly the bytes of `local`: compared as
    /// it downloads, stopping at the first difference. A write whose answer was lost, or a file the OS hands back after
    /// rebuilding its domain, is then tavya's already, not a conflict.
    fn same_contents(&self, path: &str, version: Option<&str>, size: u64, local: &str) -> Result<bool, SyncError> {
        if std::fs::metadata(local)?.len() != size { return Ok(false); }
        let mut compare = Compare { local: std::io::BufReader::new(File::open(local)?), differs: false };
        let mut watch = Watch::new(None, None);
        match self.remote.download(path, 0, None, version, &mut compare, &mut watch) {
            Ok(done) => Ok(!compare.differs && done.size == size && compare.at_end()?),
            Err(_) if compare.differs => Ok(false),
            Err(RemoteError::Conflict(_)) | Err(RemoteError::NotFound(_)) => Ok(false),
            Err(error) => Err(error.into()),
        }
    }

    /// tavya's file at `path`, if it holds exactly `local`'s bytes: its facts.
    fn tavyas_if_same(&self, path: &str, local: &str) -> Result<Option<RemoteEntry>, SyncError> {
        match self.remote.stat(path)? {
            Some(server) if server.kind == EntryKind::File && self.same_contents(path, server.version.as_deref(), server.size, local)? => Ok(Some(server)),
            _ => Ok(None),
        }
    }

    fn record_file(&self, parent: &Row, path: &str, source: &str, version: &str) -> Result<Row, SyncError> {
        let size = std::fs::metadata(source)?.len();
        let conn = self.db();
        let parent = db::by_id(&conn, parent.id)?.filter(|r| !r.deleted).ok_or_else(|| SyncError::NotFound { message: "The folder went".into() })?;
        Ok(db::upsert(&conn, &parent, paths::name(path), &Facts { kind: ItemKind::File, size, modified: now_ms(), version: version.to_string() }, parent.list_gen)?.0)
    }

    /// A new file (from `contents`) or folder in `parent`. A name someone took meanwhile keeps both: the new file
    /// comes back under its conflict copy's name.
    pub fn create(&self, parent: &str, name: &str, kind: ItemKind, contents: Option<&str>, progress: Option<&dyn TransferProgress>, cancel: Option<&Cancel>)
        -> Result<Item, SyncError> {
        if !paths::valid_name(name) { return Err(SyncError::Failed { message: format!("“{name}” can’t be a name in tavya.") }); }
        let folder = Self::live(&self.db(), parent)?;
        self.writable_folder(&self.db(), &folder)?;
        let path = paths::join(&folder.path, name);
        let row = match kind {
            ItemKind::Folder => {
                match self.commit(Op::Mkdir { path: path.clone() }) { Ok(_) | Err(RemoteError::Conflict(_)) => {}, Err(error) => return self.refresh_on(Err(error)) }
                let conn = self.db();
                let folder = db::by_id(&conn, folder.id)?.filter(|r| !r.deleted).ok_or_else(|| SyncError::NotFound { message: "The folder went".into() })?;
                db::upsert(&conn, &folder, name, &folder_facts(), folder.list_gen)?.0
            }
            ItemKind::File => {
                let source = contents.ok_or_else(|| SyncError::Failed { message: "A new file needs its contents.".into() })?;
                // A file the engine knows here already (the OS re-importing what it had): the same bytes are that item, sent nowhere.
                let known = db::by_path(&self.db(), &path)?.filter(|r| r.kind == ItemKind::File);
                if let Some(known) = &known {
                    if self.same_contents(&path, Some(known.version.as_str()).filter(|v| !v.is_empty()), known.size, source)? {
                        let conn = self.db();
                        let row = db::by_id(&conn, known.id)?.filter(|r| !r.deleted).unwrap_or_else(|| known.clone());
                        return self.hand_one(&conn, &row);
                    }
                }
                let mut watch = Watch::new(progress, cancel);
                let mut staged = None;
                match self.put(&path, source, Expect::Absent, &mut watch, &mut staged) {
                    Ok(version) => self.record_file(&folder, &path, source, &version)?,
                    // The name is taken: by our own write whose answer was lost (the same bytes: ours), else by another file (keep both).
                    Err(RemoteError::Conflict(_)) => match self.tavyas_if_same(&path, source)? {
                        Some(server) => self.record_file(&folder, &path, source, &server.version.unwrap_or_default())?,
                        None => {
                            let (copy, version) = self.put_conflict_copy(&path, source, &mut watch, &mut staged)?;
                            // tavya's file keeps the name: the OS hears of it again (it may hold an older one, or none).
                            let conn = self.db();
                            if let Some(theirs) = db::by_path(&conn, &path)? { db::touch(&conn, &[theirs.id])?; }
                            drop(conn);
                            self.record_file(&folder, &copy, source, &version)?
                        }
                    },
                    Err(error) => return self.refresh_on(Err(error)),
                }
            }
        };
        self.hand_one(&self.db(), &row)
    }

    /// A rename or move and/or new contents. New contents are written over the version the edit started from
    /// (`base_version`); if tavya's changed meanwhile, both are kept: tavya's stays (the OS downloads it again) and the
    /// edit is kept beside it as a conflict copy. A file deleted on tavya meanwhile is written back.
    pub fn modify(&self, id: &str, base_version: Option<&str>, changes: &ItemChanges, progress: Option<&dyn TransferProgress>, cancel: Option<&Cancel>)
        -> Result<Modified, SyncError> {
        let mut row = Self::live(&self.db(), id)?;
        let capabilities = self.layout(&self.db())?.capabilities(&row);
        let mut conflict_copy = None;
        if changes.name.is_some() || changes.parent_id.is_some() {
            let name = changes.name.clone().unwrap_or_else(|| row.name.clone());
            if !paths::valid_name(&name) { return Err(SyncError::Failed { message: format!("“{name}” can’t be a name in tavya.") }); }
            let parent = match &changes.parent_id { Some(p) => Self::live(&self.db(), p)?, None => Self::live(&self.db(), &item_id(row.parent.unwrap_or(ROOT)))? };
            let to = paths::join(&parent.path, &name);
            if to != row.path {
                if !(capabilities.rename || capabilities.reparent) { return Err(SyncError::ReadOnly { message: format!("You can’t rename or move {}.", row.name) }); }
                self.writable_folder(&self.db(), &parent)?;
                if paths::within(&to, &row.path) { return Err(SyncError::Failed { message: "A folder can’t go inside itself.".into() }); }
                match self.commit(Op::Move { from: row.path.clone(), to: to.clone() }) {
                    Ok(_) => {}
                    Err(RemoteError::Conflict(message)) => return Err(SyncError::NameTaken { message }),
                    Err(error) => return self.refresh_on(Err(error)),
                }
                let conn = self.db();
                db::relocate(&conn, &row, &parent, &to)?;
                row = db::by_id(&conn, row.id)?.expect("known");
            }
        }
        if let Some(source) = &changes.contents {
            if !capabilities.write_contents { return Err(SyncError::ReadOnly { message: format!("You can only read {}.", row.name) }); }
            let mut watch = Watch::new(progress, cancel);
            let base = base_version.filter(|v| !v.is_empty()).map(str::to_string).or_else(|| Some(row.version.clone()).filter(|v| !v.is_empty()));
            let expect = base.map_or(Expect::Absent, Expect::Version);
            let size = std::fs::metadata(source)?.len();
            let mut staged = None;
            match self.put(&row.path, source, expect, &mut watch, &mut staged) {
                Ok(version) => { db::update_facts(&self.db(), row.id, size, now_ms(), &version)?; }
                Err(RemoteError::Conflict(_)) => match self.remote.stat(&row.path)? {
                    // Deleted on tavya meanwhile: the edit is written back where it was.
                    None => {
                        let version = match self.put(&row.path, source, Expect::Absent, &mut watch, &mut staged) {
                            Ok(version) => version,
                            Err(RemoteError::Conflict(_)) => { let (path, version) = self.put_conflict_copy(&row.path, source, &mut watch, &mut staged)?; conflict_copy = Some(path); version }
                            Err(error) => return self.refresh_on(Err(error)),
                        };
                        if conflict_copy.is_none() { db::update_facts(&self.db(), row.id, size, now_ms(), &version)?; }
                        else {
                            let parent = Self::live(&self.db(), &item_id(row.parent.unwrap_or(ROOT)))?;
                            let copy = self.record_file(&parent, conflict_copy.as_deref().expect("set"), source, &version)?;
                            conflict_copy = Some(copy.path);
                        }
                    }
                    // tavya holds exactly these bytes: our own write, whose answer was lost. Nothing to keep twice.
                    Some(server) if server.kind == EntryKind::File && self.same_contents(&row.path, server.version.as_deref(), server.size, source)? => {
                        db::update_facts(&self.db(), row.id, server.size, server.modified, &server.version.unwrap_or_default())?;
                    }
                    // Changed on tavya meanwhile: both are kept.
                    Some(server) => {
                        let (copy, version) = self.put_conflict_copy(&row.path, source, &mut watch, &mut staged)?;
                        let parent = Self::live(&self.db(), &item_id(row.parent.unwrap_or(ROOT)))?;
                        let copy = self.record_file(&parent, &copy, source, &version)?;
                        conflict_copy = Some(copy.path);
                        db::update_facts(&self.db(), row.id, server.size, server.modified, &server.version.unwrap_or_default())?;
                    }
                },
                Err(error) => return self.refresh_on(Err(error)),
            }
        }
        let conn = self.db();
        let item = self.hand_one(&conn, &db::by_id(&conn, row.id)?.expect("known"))?;
        let conflict_copy = match conflict_copy { Some(path) => db::by_path(&conn, &path)?.map(|r| self.hand_one(&conn, &r)).transpose()?, None => None };
        Ok(Modified { item, conflict_copy })
    }

    /// Into tavya's Trash, only as the person saw it. A file: only the version the OS had (`base_version`; tavya checks it
    /// as it deletes). A folder: the log is read first, and if anything inside changed that the OS has not been handed (a
    /// file added on tavya since, a change not yet shown), nothing is deleted: the OS brings the folder back with it.
    /// Folders inside it the OS never opened go whole, as the person saw them (closed).
    pub fn delete(&self, id: &str, base_version: Option<&str>, recursive: bool) -> Result<(), SyncError> {
        let row = match Self::live(&self.db(), id) { Ok(row) => row, Err(SyncError::NotFound { .. }) => return Ok(()), Err(e) => return Err(e) };
        if !self.layout(&self.db())?.capabilities(&row).delete { return Err(SyncError::ReadOnly { message: format!("You can’t delete {}.", row.name) }); }
        if row.kind == ItemKind::Folder && !recursive && !db::children(&self.db(), row.id)?.is_empty() {
            return Err(SyncError::Failed { message: format!("{} isn’t empty.", row.name) });
        }
        let rejected = |name: &str| SyncError::DeletionRejected { message: format!("{name} changed on tavya since; it was not deleted.") };
        let (row, expect, seen) = match row.kind {
            ItemKind::File => {
                let expect = base_version.filter(|v| !v.is_empty()).map(str::to_string).or_else(|| Some(row.version.clone()).filter(|v| !v.is_empty()));
                (row, expect, None)
            }
            ItemKind::Folder => {
                // What changed inside that the OS has not shown the person: refused here; what changes after the log was
                // read: refused by tavya (`seen`, checked under the data's lock). The OS reads the rest at its next signal.
                self.pull_inline()?;
                let row = match Self::live(&self.db(), id) { Ok(row) => row, Err(SyncError::NotFound { .. }) => return Ok(()), Err(e) => return Err(e) };
                if !db::untold_within(&self.db(), &row.path)?.is_empty() {
                    db::set_meta(&self.db(), "unsignalled", "1")?;
                    return Err(rejected(&row.name));
                }
                (row, None, db::meta(&self.db(), "cursor")?)
            }
        };
        match self.commit(Op::Delete { path: row.path.clone(), expect, seen }) {
            Ok(_) | Err(RemoteError::NotFound(_)) => {}
            Err(RemoteError::Conflict(_)) => { db::set_meta(&self.db(), "unsignalled", "1")?; return Err(rejected(&row.name)); }
            Err(error) => return self.refresh_on(Err(error)),
        }
        let conn = self.db();
        if let Some(row) = db::by_id(&conn, row.id)?.filter(|r| !r.deleted) { db::tombstone(&conn, &row)?; }
        Ok(())
    }
}

enum Effect { Done, Relist(String), FolderMaybeGone(String) }

/// Someone's change, read from the log before changes of ours made after it (`pending`, oldest first), as it applies to
/// the state those made: at a moved folder's new path; nothing where ours wrote over it or deleted it (the state already
/// holds what ours made, and the row would bring back what is gone).
fn rebase(change: &Change, pending: &[db::OwnPath]) -> Option<Change> {
    let mut change = change.clone();
    let moved = |path: &str, from: &str, to: &str| if paths::within(path, from) { Some(format!("{to}{}", &path[from.len()..])) } else { None };
    for own in pending {
        match own.op {
            "write" if change.path == own.path && change.from_path.is_none() => return None,
            "delete" if paths::within(&change.path, &own.path) => return None,
            // Moved out of what we deleted before we did: its source is gone already.
            "delete" if change.from_path.as_deref().is_some_and(|from| paths::within(from, &own.path)) => change.from_path = None,
            "move" => {
                let to = own.dest.as_deref().unwrap_or_default();
                if let Some(path) = moved(&change.path, &own.path, to) { change.path = path; }
                if let Some(from) = change.from_path.as_deref().and_then(|from| moved(from, &own.path, to)) { change.from_path = Some(from); }
            }
            _ => {}
        }
    }
    Some(change)
}

/// Compares what is written with a local file, failing at the first difference.
struct Compare { local: std::io::BufReader<File>, differs: bool }

impl Compare {
    fn at_end(&mut self) -> std::io::Result<bool> { Ok(std::io::Read::read(&mut self.local, &mut [0u8; 1])? == 0) }
}

impl Write for Compare {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let mut mine = vec![0u8; buf.len()];
        let same = std::io::Read::read_exact(&mut self.local, &mut mine).is_ok() && mine == buf;
        if !same { self.differs = true; return Err(std::io::Error::other("the contents differ")); }
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
}

struct Counting<'a> { inner: &'a mut File, count: u64 }

impl Write for Counting<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> { let n = self.inner.write(buf)?; self.count += n as u64; Ok(n) }
    fn flush(&mut self) -> std::io::Result<()> { self.inner.flush() }
}
