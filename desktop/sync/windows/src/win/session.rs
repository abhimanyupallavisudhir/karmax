//! One project in File Explorer: its sync root's Cloud Files callbacks answered from the engine, tavya's changes
//! applied to its placeholders, and this PC's changes (edits, new files and folders, pins) told to the engine.
//! Wiki planned/files-drive § Phase 4 design, P4-2, "What a Windows layer does".
//!
//! | Windows | engine |
//! |---|---|
//! | FETCH_PLACEHOLDERS (a folder opened) | `enumerate`, every page |
//! | FETCH_DATA (bytes read), by range | `read_range` at that offset, streamed to Cloud Files |
//! | CANCEL_FETCH_DATA | `Cancel` |
//! | NOTIFY_RENAME inside the root | `modify{name, parent_id}` |
//! | NOTIFY_RENAME out of it (the Recycle Bin), NOTIFY_DELETE | `delete` (to tavya's Trash) |
//! | a file written and closed (watched) | `modify{contents}`, `expect` = the version in its placeholder |
//! | a file or folder made here (watched) | `create` |
//! | *Always keep on this device* / *Free up space* | Windows' pin states: the layer downloads / frees |
//! | tavya's changes (a timer, or the app's signal) | `pull` + `changes_since(anchor)` → placeholders made, moved, updated, removed |

use super::cf::{self, NewPlaceholder, Request};
use crate::identity::Identity;
use crate::index::{Index, Placed};
use crate::names;
use crate::plan::{self, Action};
use crate::roots::Root;
use crate::saves::{Saves, Why};
use crate::window;
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tavya_sync::{Cancel, Item, ItemChanges, ItemKind, SyncEngine, SyncError};
use windows::core::HSTRING;
use windows::Win32::Foundation::*;
use windows::Win32::Storage::CloudFilters::*;

/// How often tavya's log is read while nothing else asks (the app also signals when the console hears of a change).
pub const PULL_EVERY: Duration = Duration::from_secs(60);
/// A file written here is uploaded once it has been quiet this long and no app holds it open.
pub const QUIET: Duration = Duration::from_millis(1500);
const BATCH: usize = 1000;
/// How often a change tavya refused (full storage, no write access) is tried again when nothing else changed.
const BLOCKED_RETRY: Duration = Duration::from_secs(600);

pub struct Session {
    pub root: Root,
    pub folder: String,
    pub engine: Arc<SyncEngine>,
    index: Index,
    state_dir: PathBuf,
    saves: Mutex<Saves>,
    /// Renames and deletes the layer makes itself (tavya changed it): their callbacks are answered as they are.
    ours: Mutex<HashSet<String>>,
    cancels: Mutex<HashMap<i64, Vec<Arc<Cancel>>>>,
    /// Full paths written or made here, and since when they have been quiet.
    pending: Mutex<HashMap<String, Instant>>,
    wake: (Mutex<bool>, Condvar),
    stopped: AtomicBool,
    connection: AtomicI64,
    /// The last problem a person should see (shown on the sync root, and by the app).
    problem: Mutex<Option<String>>,
    /// Paths tavya refused for a reason retrying can't fix at once (a full storage, no write access): tried again
    /// when tavya's log says something changed, or every ten minutes — never in a loop.
    blocked: Mutex<HashSet<String>>,
    /// Downloads in flight, per item: `(start, end, ticket)`, so one's read-ahead stops where another's begins.
    downloading: Mutex<HashMap<String, Vec<(u64, u64, u64)>>>,
    tickets: AtomicU64,
}

impl Session {
    pub fn new(root: Root, engine: Arc<SyncEngine>, state_dir: &Path) -> Result<Arc<Session>, String> {
        std::fs::create_dir_all(state_dir).map_err(|e| e.to_string())?;
        let index = Index::open(&state_dir.join("explorer.sqlite").to_string_lossy()).map_err(|e| e.to_string())?;
        let folder = root.folder.trim_end_matches('\\').to_string();
        Ok(Arc::new(Session { root, folder, engine, index, state_dir: state_dir.to_path_buf(), saves: Mutex::new(Saves::new()),
            ours: Mutex::new(HashSet::new()), cancels: Mutex::new(HashMap::new()), pending: Mutex::new(HashMap::new()),
            wake: (Mutex::new(false), Condvar::new()), stopped: AtomicBool::new(false), connection: AtomicI64::new(0), problem: Mutex::new(None),
            blocked: Mutex::new(HashSet::new()), downloading: Mutex::new(HashMap::new()), tickets: AtomicU64::new(0) }))
    }

    fn full(&self, path: &str) -> String { if path.is_empty() { self.folder.clone() } else { format!("{}\\{}", self.folder, names::to_local(path)) } }

    fn files_path(&self, full: &str) -> Option<String> { names::to_files(&self.folder, full) }

    // ── connection ─────────────────────────────────────────────────────────

    /// Starts answering the sync root's callbacks. The anchor is taken before anything is listed, so nothing tavya
    /// changes in between is missed.
    pub fn connect(self: &Arc<Self>) -> windows::core::Result<()> {
        if self.index.meta("anchor").ok().flatten().is_none() {
            if self.engine.start().is_ok() {
                if let Ok(anchor) = self.engine.current_anchor() { let _ = self.index.set_meta("anchor", &anchor); }
            }
        }
        let table = [
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_FETCH_PLACEHOLDERS, Callback: Some(on_fetch_placeholders) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_FETCH_DATA, Callback: Some(on_fetch_data) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_CANCEL_FETCH_DATA, Callback: Some(on_cancel_fetch_data) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_NOTIFY_DELETE, Callback: Some(on_notify_delete) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_NOTIFY_RENAME, Callback: Some(on_notify_rename) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_NONE, Callback: None },
        ];
        let context = Arc::into_raw(self.clone()) as *const c_void;
        let flags = CF_CONNECT_FLAG_REQUIRE_FULL_FILE_PATH | CF_CONNECT_FLAG_REQUIRE_PROCESS_INFO | CF_CONNECT_FLAG_BLOCK_SELF_IMPLICIT_HYDRATION;
        match unsafe { CfConnectSyncRoot(&HSTRING::from(self.folder.as_str()), table.as_ptr(), Some(context), flags) } {
            Ok(key) => { self.connection.store(key.0, Ordering::SeqCst); Ok(()) }
            Err(error) => { unsafe { drop(Arc::from_raw(context as *const Session)); } Err(error) }
        }
    }

    pub fn disconnect(self: &Arc<Self>) {
        self.stopped.store(true, Ordering::SeqCst);
        self.poke();
        let key = self.connection.swap(0, Ordering::SeqCst);
        if key != 0 {
            unsafe {
                let _ = CfDisconnectSyncRoot(CF_CONNECTION_KEY(key));
                drop(Arc::from_raw(Arc::as_ptr(self)));
            }
        }
    }

    /// Reads tavya's log now (the app's signal, or a refused change that needs tavya's version).
    pub fn poke(&self) {
        let (lock, signal) = &self.wake;
        *lock.lock().unwrap_or_else(|p| p.into_inner()) = true;
        signal.notify_all();
    }

    /// The session's own loop until it is disconnected: pulls on a timer or when poked, uploads what was written
    /// here once quiet, and sends held deletes to tavya's Trash when their time is up.
    pub fn run(self: Arc<Self>) {
        let mut next_pull = Instant::now();
        let mut next_retry = Instant::now() + BLOCKED_RETRY;
        while !self.stopped.load(Ordering::SeqCst) {
            let poked = {
                let (lock, signal) = &self.wake;
                let guard = lock.lock().unwrap_or_else(|p| p.into_inner());
                let (mut guard, _) = signal.wait_timeout(guard, Duration::from_millis(500)).unwrap_or_else(|p| p.into_inner());
                std::mem::replace(&mut *guard, false)
            };
            if self.stopped.load(Ordering::SeqCst) { break; }
            if poked || Instant::now() >= next_pull {
                let changed = self.pull_and_apply();
                next_pull = Instant::now() + PULL_EVERY;
                if changed || Instant::now() >= next_retry {
                    next_retry = Instant::now() + BLOCKED_RETRY;
                    let blocked: Vec<String> = self.blocked.lock().unwrap_or_else(|p| p.into_inner()).drain().collect();
                    for full in blocked { self.changed(full); }
                }
            }
            self.settle_pending();
            self.send_due_deletes();
        }
    }

    // ── problems a person should see ───────────────────────────────────────

    fn set_problem(&self, error: Option<&SyncError>) {
        let message = error.and_then(|e| match e {
            SyncError::QuotaFull { .. } | SyncError::ReadOnly { .. } | SyncError::NotAuthenticated | SyncError::Failed { .. } => Some(e.to_string()),
            _ => None,
        });
        let mut problem = self.problem.lock().unwrap_or_else(|p| p.into_inner());
        if *problem == message { return; }
        *problem = message.clone();
        let _ = cf::report_status(&self.folder, message.as_deref());
        let file = self.state_dir.join("problem.json");
        match &message {
            Some(text) => { let _ = std::fs::write(&file, serde_json::json!({ "message": text, "at": now_ms() }).to_string()); }
            None => { let _ = std::fs::remove_file(&file); }
        }
    }

    // ── callbacks ──────────────────────────────────────────────────────────

    /// A folder opened for the first time: every item tavya has in it, in pages, as placeholders.
    fn fetch_placeholders(&self, request: Request, full: String, identity: Option<Identity>) {
        let started = Instant::now();
        let id = self.id_for(&full, identity.as_ref());
        super::service::log(&format!("list {full} (id {id:?})"));
        let Some(id) = id else {
            let _ = cf::transfer_placeholders(&request, status_for(&SyncError::NotFound { message: "Not a tavya folder".into() }), &[], 0, true);
            return;
        };
        // Page by page as the engine reads them, so Windows makes the first placeholders while the rest are read
        // (making them is most of a big folder's first listing: ~0.5–0.8 ms each on the Windows runner).
        // Names Windows can't hold, and a second name differing only in case, stay on tavya (Files shows them).
        let mut seen = HashSet::new();
        let (mut placed_count, mut engine_time, mut indexing) = (0usize, Duration::ZERO, Duration::ZERO);
        let mut page = None;
        loop {
            let t = Instant::now();
            let got = self.engine.enumerate(id.clone(), page.take());
            engine_time += t.elapsed();
            let got = match got {
                Ok(got) => got,
                Err(error) => {
                    super::service::log(&format!("list {full}: {error:?}"));
                    let _ = cf::transfer_placeholders(&request, status_for(&error), &[], placed_count, true);
                    return;
                }
            };
            let shown: Vec<&Item> = got.items.iter().filter(|item| names::valid_local(&item.name) && seen.insert(names::fold(&item.name))).collect();
            let more = got.next_page.is_some();
            let chunks: Vec<&[&Item]> = shown.chunks(BATCH).collect();
            if chunks.is_empty() && !more {
                if let Err(e) = cf::transfer_placeholders(&request, cf::ok(), &[], placed_count, true) { super::service::log(&format!("list {full}: transfer: {}", e.message())); }
            }
            for (n, chunk) in chunks.iter().enumerate() {
                let batch: Vec<NewPlaceholder> = chunk.iter().map(|item| placeholder(item)).collect();
                placed_count += batch.len();
                let last = !more && n + 1 == chunks.len();
                if let Err(e) = cf::transfer_placeholders(&request, cf::ok(), &batch, placed_count, last) {
                    super::service::log(&format!("list {full}: transfer: {}", e.message()));
                    return;
                }
                let t = Instant::now();
                let _ = self.index.put_many(&chunk.iter().map(|item| placed(item)).collect::<Vec<_>>());
                indexing += t.elapsed();
            }
            match got.next_page { Some(next) => page = Some(next), None => break }
        }
        super::service::log(&format!("list {full}: {placed_count} placeholders in {} ms ({} ms of it the engine, {} ms the index)",
            started.elapsed().as_millis(), engine_time.as_millis(), indexing.as_millis()));
    }

    fn list_all(&self, id: &str) -> Result<Vec<Item>, SyncError> {
        let mut items = Vec::new();
        let mut page = None;
        loop {
            let got = self.engine.enumerate(id.to_string(), page)?;
            items.extend(got.items);
            match got.next_page { Some(next) => page = Some(next), None => return Ok(items) }
        }
    }

    /// Bytes an app is waiting for: the required range (plus read-ahead), read by range from tavya and handed to Cloud
    /// Files as they arrive, of the version the placeholder holds.
    #[allow(clippy::too_many_arguments)]
    fn fetch_data(&self, request: Request, identity: Option<Identity>, size: u64, required: (u64, u64), optional: (u64, u64)) {
        let Some(identity) = identity else {
            let _ = cf::transfer_data(&request, STATUS_CLOUD_FILE_INVALID_REQUEST, required.0 as i64, &[]);
            return;
        };
        let (offset, length) = window::fetch_window(required.0, required.1, optional.0, optional.1, size);
        let ticket = self.tickets.fetch_add(1, Ordering::Relaxed);
        let length = {
            let mut downloading = self.downloading.lock().unwrap_or_else(|p| p.into_inner());
            let mine = downloading.entry(identity.id.clone()).or_default();
            let others: Vec<(u64, u64)> = mine.iter().map(|d| (d.0, d.1)).collect();
            let end = window::clip_ahead(offset, required.0.saturating_add(required.1).min(size), offset + length, size, &others);
            mine.push((offset, end, ticket));
            end - offset
        };
        let cancel = Arc::new(Cancel::default());
        self.cancels.lock().unwrap_or_else(|p| p.into_inner()).entry(request.transfer).or_default().push(cancel.clone());
        let mut out = Handover { request, at: offset, buffer: Vec::with_capacity(window::TRANSFER as usize), handing: Default::default() };
        let started = Instant::now();
        let result = self.engine.read_range(&identity.id, identity.base_version().as_deref(), offset, length, &mut out, Some(&cancel))
            .and_then(|item| { out.flush().map_err(|e| SyncError::Failed { message: e.to_string() })?; Ok(item) });
        super::service::log(&format!("fetch {}: {offset}+{length} in {} ms ({} ms handing over)", identity.id, started.elapsed().as_millis(), out.handing.as_millis()));
        self.cancels.lock().unwrap_or_else(|p| p.into_inner()).remove(&request.transfer);
        {
            let mut downloading = self.downloading.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(mine) = downloading.get_mut(&identity.id) { mine.retain(|d| d.2 != ticket); if mine.is_empty() { downloading.remove(&identity.id); } }
        }
        match result {
            Ok(_) => self.set_problem(None),
            Err(error) => {
                // Not that version any more: tavya's change reaches this placeholder at the next pull (now).
                if matches!(error, SyncError::Failed { .. }) { self.poke(); }
                if !matches!(error, SyncError::Cancelled) { self.set_problem(Some(&error)); }
                let _ = cf::transfer_data(&request, status_for(&error), out.at as i64, &[]);
            }
        }
    }

    fn cancel_fetch(&self, transfer: i64) {
        if let Some(cancels) = self.cancels.lock().unwrap_or_else(|p| p.into_inner()).get(&transfer) { for c in cancels { c.cancel(); } }
    }

    /// Deleted here. A file is held a moment (an app's save may put a new file in its place: then it is an edit),
    /// then goes to tavya's Trash; a folder goes at once, whole, as the person saw it.
    fn notify_delete(&self, request: Request, full: String, identity: Option<Identity>, folder: bool) {
        let Some(path) = self.files_path(&full) else { let _ = cf::ack_delete(&request, cf::ok()); return };
        if self.is_ours(&path) { let _ = cf::ack_delete(&request, cf::ok()); return; }
        // An app's temporary copy of a document it is saving (Word's ~WRL0001.tmp): nothing to tell tavya.
        if self.saves.lock().unwrap_or_else(|p| p.into_inner()).is_parked_at(&path) { let _ = cf::ack_delete(&request, cf::ok()); return; }
        let Some(identity) = identity.or_else(|| self.index.by_path(&path).ok().flatten().map(|p| Identity::new(&p.id, &p.version))) else {
            let _ = cf::ack_delete(&request, cf::ok());
            return;
        };
        if !folder {
            self.saves.lock().unwrap_or_else(|p| p.into_inner()).displace(&path, &identity.id, &identity.version, Why::Deleted, Instant::now());
            let _ = cf::ack_delete(&request, cf::ok());
            return;
        }
        // What was deleted inside it a moment ago goes with it, as one delete.
        self.saves.lock().unwrap_or_else(|p| p.into_inner()).take_within(&path);
        match self.engine.delete(identity.id.clone(), None, true) {
            Ok(()) | Err(SyncError::NotFound { .. }) => { let _ = self.index.remove_tree(&path); self.set_problem(None); let _ = cf::ack_delete(&request, cf::ok()); }
            Err(error) => {
                // Refused (something inside changed on tavya that this PC was not shown): it stays, and is listed again
                // when opened, with what it holds now.
                let _ = cf::ack_delete(&request, status_for(&error));
                let _ = cf::relist(&full);
                if !matches!(error, SyncError::DeletionRejected { .. }) { self.set_problem(Some(&error)); }
                self.poke();
            }
        }
    }

    /// Renamed or moved here: the same item renamed or moved on tavya (its id, history and shares go with it). Out of
    /// the sync root (the Recycle Bin) it is a delete; to an app's temporary name during a save, it is held.
    fn notify_rename(&self, request: Request, full: String, target: String, identity: Option<Identity>, folder: bool, inside: bool) {
        let Some(from) = self.files_path(&full) else { let _ = cf::ack_rename(&request, cf::ok()); return };
        if self.is_ours(&from) { let _ = cf::ack_rename(&request, cf::ok()); return; }
        let Some(identity) = identity.or_else(|| self.index.by_path(&from).ok().flatten().map(|p| Identity::new(&p.id, &p.version))) else {
            let _ = cf::ack_rename(&request, cf::ok());
            return;
        };
        let to = if inside { self.files_path(&target) } else { None };
        let Some(to) = to else {
            // Out of the sync root: to tavya's Trash (a file as this PC had it).
            let base = if folder { None } else { identity.base_version() };
            let result = self.engine.delete(identity.id.clone(), base, folder);
            if result.is_ok() || matches!(result, Err(SyncError::NotFound { .. })) { let _ = self.index.remove_tree(&from); }
            let status = match &result { Ok(()) | Err(SyncError::NotFound { .. }) => cf::ok(), Err(e) => status_for(e) };
            let _ = cf::ack_rename(&request, status);
            if let Err(error) = &result { if !matches!(error, SyncError::NotFound { .. }) { self.poke(); } }
            return;
        };
        let name = tavya_sync::paths::name(&to).to_string();
        let mut saves = self.saves.lock().unwrap_or_else(|p| p.into_inner());
        // A parked document renamed back to its own name: nothing happened on tavya.
        if saves.is_parked_at(&from) { if let Some(d) = saves.replace(&to) { if d.id == identity.id { drop(saves); let _ = cf::ack_rename(&request, cf::ok()); return; } } }
        if !folder && (names::transient(&name) || names::local_only(&name)) {
            saves.displace(&from, &identity.id, &identity.version, Why::Parked { at: to.clone() }, Instant::now());
            drop(saves);
            let _ = cf::ack_rename(&request, cf::ok());
            return;
        }
        drop(saves);
        let parent = tavya_sync::paths::parent(&to);
        let parent_id = if parent.is_empty() { Some("root".to_string()) } else { self.index.by_path(parent).ok().flatten().map(|p| p.id) };
        let Some(parent_id) = parent_id else {
            let _ = cf::ack_rename(&request, STATUS_CLOUD_FILE_INVALID_REQUEST);
            return;
        };
        let same_parent = tavya_sync::paths::parent(&from).eq_ignore_ascii_case(parent);
        let changes = ItemChanges {
            name: (tavya_sync::paths::name(&from) != name).then(|| name.clone()),
            parent_id: (!same_parent).then_some(parent_id),
            contents: None,
        };
        match self.engine.modify(identity.id.clone(), None, changes, None, None) {
            Ok(done) => {
                let _ = self.index.move_tree(&from, &done.item.path);
                self.set_problem(None);
                let _ = cf::ack_rename(&request, cf::ok());
            }
            Err(error) => {
                if !matches!(error, SyncError::NameTaken { .. }) { self.set_problem(Some(&error)); }
                let _ = cf::ack_rename(&request, status_for(&error));
            }
        }
    }

    // ── tavya's changes ────────────────────────────────────────────────────

    /// Reads tavya's log and applies what it changed to the placeholders here.
    pub fn pull_and_apply(&self) -> bool {
        let changed = match self.engine.pull() {
            Ok(result) => result.changed,
            Err(SyncError::Offline { .. }) => return false,
            Err(error) => { self.set_problem(Some(&error)); return false; }
        };
        let mut anchor = match self.index.meta("anchor").ok().flatten() { Some(a) => a, None => match self.engine.current_anchor() { Ok(a) => a, Err(_) => return changed } };
        loop {
            let page = match self.engine.changes_since(anchor.clone(), 500) {
                Ok(page) => page,
                Err(SyncError::AnchorExpired) => { self.reconcile(); return true; }
                Err(error) => { self.set_problem(Some(&error)); return changed; }
            };
            // New items are made folder by folder in batches (10,000 files added at once are a few calls, not 10,000);
            // anything else is applied as it comes, after the new items before it.
            let mut new_items: Vec<Item> = Vec::new();
            for item in &page.updated {
                match plan::for_update(item, self.index.by_id(&item.id).ok().flatten().as_ref()) {
                    Action::Create { item } => new_items.push(item),
                    other => { self.create_all(std::mem::take(&mut new_items)); self.apply(other); }
                }
            }
            self.create_all(new_items);
            for id in &page.deleted { self.apply(plan::for_delete(id, self.index.by_id(id).ok().flatten().as_ref())); }
            anchor = page.anchor;
            let _ = self.index.set_meta("anchor", &anchor);
            if !page.more { break; }
        }
        changed
    }

    /// The engine's anchor expired (tavya's log was restored from a backup): every folder shown here is compared with
    /// tavya's listing of it, once.
    fn reconcile(&self) {
        let mut folders: Vec<Placed> = vec![Placed { id: "root".into(), path: String::new(), folder: true, version: String::new() }];
        folders.extend(self.index.folders().unwrap_or_default());
        for folder in folders {
            let full = self.full(&folder.path);
            if !Path::new(&full).is_dir() || cf::partial(&full) { continue; }
            let Ok(items) = self.list_all(&folder.id) else { continue };
            let ids: HashSet<&str> = items.iter().map(|i| i.id.as_str()).collect();
            if let Ok(entries) = std::fs::read_dir(&full) {
                for entry in entries.flatten() {
                    let path = entry.path().to_string_lossy().to_string();
                    if let Ok(Some(state)) = cf::state_at(&path) {
                        if let Some(identity) = state.identity { if !ids.contains(identity.id.as_str()) {
                            if let Some(rel) = self.files_path(&path) { self.apply(Action::Remove { path: rel, id: identity.id }); }
                        } }
                    }
                }
            }
            for item in &items { self.apply(plan::for_update(item, self.index.by_id(&item.id).ok().flatten().as_ref())); }
        }
        if let Ok(anchor) = self.engine.current_anchor() { let _ = self.index.set_meta("anchor", &anchor); }
    }

    /// Whether the layer itself is changing this path (or a folder holding it).
    fn is_ours(&self, path: &str) -> bool {
        let ours = self.ours.lock().unwrap_or_else(|p| p.into_inner());
        if ours.is_empty() { return false; }
        let folded = names::fold(path);
        let mut at = folded.as_str();
        loop {
            if ours.contains(at) { return true; }
            match at.rfind('/') { Some(cut) => at = &at[..cut], None => return false }
        }
    }

    fn mine<T>(&self, path: &str, work: impl FnOnce() -> T) -> T {
        let key = names::fold(path);
        self.ours.lock().unwrap_or_else(|p| p.into_inner()).insert(key.clone());
        let out = work();
        self.ours.lock().unwrap_or_else(|p| p.into_inner()).remove(&key);
        out
    }

    /// Placeholders for new items, a batch per folder: only in folders here that were already listed (else listing
    /// them brings these).
    fn create_all(&self, items: Vec<Item>) { self.make(items, false) }

    /// `filling`: the folder is being filled by the layer itself (it is still waiting to be listed).
    fn make(&self, items: Vec<Item>, filling: bool) {
        if items.is_empty() { return; }
        let mut by_folder: Vec<(String, Vec<Item>)> = Vec::new();
        for item in items {
            let parent = tavya_sync::paths::parent(&item.path).to_string();
            match by_folder.iter_mut().find(|(p, _)| *p == parent) { Some((_, list)) => list.push(item), None => by_folder.push((parent, vec![item])) }
        }
        for (parent, items) in by_folder {
            let full = self.full(&parent);
            if !Path::new(&full).is_dir() || (!filling && cf::partial(&full)) { continue; }
            let mut seen = HashSet::new();
            let fresh: Vec<Item> = items.into_iter().filter(|i| names::valid_local(&i.name) && seen.insert(names::fold(&i.name))
                && !Path::new(&self.full(&i.path)).exists()).collect();
            for chunk in fresh.chunks(BATCH) {
                let made: Vec<NewPlaceholder> = chunk.iter().map(placeholder).collect();
                let Ok(results) = cf::create_placeholders(&full, &made) else { continue };
                let done: Vec<Placed> = chunk.iter().zip(results).filter(|(_, r)| r.is_ok()).map(|(i, _)| placed(i)).collect();
                let _ = self.index.put_many(&done);
            }
        }
    }

    fn apply(&self, action: Action) {
        match action {
            Action::Nothing => {}
            // Not shown here yet, or not listed yet: opening it lists it, with this item.
            Action::Create { item } => self.create_all(vec![item]),
            Action::Move { from, item, contents_changed } => {
                let target_parent = self.full(tavya_sync::paths::parent(&item.path));
                let (source, target) = (self.full(&from), self.full(&item.path));
                if !Path::new(&target_parent).is_dir() || cf::partial(&target_parent) {
                    // Moved into a folder not opened here: it leaves this view, and appears there when that folder is opened.
                    return self.apply(Action::Remove { path: from, id: item.id });
                }
                let moved = self.mine(&from, || std::fs::rename(&source, &target));
                if moved.is_ok() {
                    let _ = self.index.move_tree(&from, &item.path);
                    if contents_changed { self.apply(Action::Update { item }); }
                }
            }
            Action::Update { item } => {
                let full = self.full(&item.path);
                let Ok(Some(state)) = cf::state_at(&full) else { return };
                // Edited here and not uploaded yet: that upload meets tavya's version and keeps both.
                if !state.in_sync { return; }
                let identity = Identity::new(&item.id, &item.content_version);
                if cf::update(&full, &identity, item.size, item.modified_ms, false, true).is_ok() {
                    let _ = self.index.set_version(&item.id, &item.content_version);
                    if state.pinned { spawn_hydrate(full); }
                }
            }
            Action::Remove { path, id: _ } => {
                let full = self.full(&path);
                let target = Path::new(&full);
                if target.is_file() {
                    if let Ok(Some(state)) = cf::state_at(&full) {
                        // Edited here, deleted on tavya: the edit stays here as a plain file and goes back to tavya.
                        if !state.in_sync { let _ = cf::revert(&full); let _ = self.index.remove_tree(&path); self.pending_add(&full); return; }
                    }
                    let _ = self.mine(&path, || std::fs::remove_file(target));
                } else if target.is_dir() {
                    let _ = self.mine(&path, || remove_tree(target, self));
                }
                let _ = self.index.remove_tree(&path);
            }
        }
    }

    // ── this PC's changes ──────────────────────────────────────────────────

    /// The watcher heard of a change at this full path.
    pub fn changed(&self, full: String) {
        self.pending.lock().unwrap_or_else(|p| p.into_inner()).insert(full, Instant::now());
    }

    fn pending_add(&self, full: &str) { self.changed(full.to_string()); }

    /// Changes too many to have been heard one by one: every file not in sync, and every pin, is looked at again.
    pub fn overflowed(&self) {
        let mut stack = vec![PathBuf::from(&self.folder)];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for entry in entries.flatten() {
                let path = entry.path();
                let Ok(meta) = entry.metadata() else { continue };
                if meta.is_dir() && !cf::partial(&path.to_string_lossy()) { stack.push(path.clone()); }
                self.changed(path.to_string_lossy().to_string());
            }
        }
    }

    fn settle_pending(&self) {
        let now = Instant::now();
        let ready: Vec<String> = {
            let pending = self.pending.lock().unwrap_or_else(|p| p.into_inner());
            let mut ready: Vec<String> = pending.iter().filter(|(_, at)| now.duration_since(**at) >= QUIET).map(|(p, _)| p.clone()).collect();
            // Folders before what is in them.
            ready.sort_by_key(|p| p.matches('\\').count());
            ready
        };
        for full in ready {
            self.pending.lock().unwrap_or_else(|p| p.into_inner()).remove(&full);
            match self.settle(&full) {
                Settled::Done => {}
                Settled::Later => { self.pending.lock().unwrap_or_else(|p| p.into_inner()).insert(full, Instant::now()); }
            }
        }
    }

    /// One path written, made, pinned or freed here, told to tavya (or to Windows).
    fn settle(&self, full: &str) -> Settled {
        let Some(path) = self.files_path(full) else { return Settled::Done };
        if path.is_empty() || path.split('/').any(names::local_only) { return Settled::Done; }
        let Ok(meta) = std::fs::symlink_metadata(full) else { return Settled::Done };
        if meta.file_type().is_symlink() { return Settled::Done; }
        let state = match cf::state_at(full) {
            Ok(state) => state,
            Err(error) => { super::service::log(&format!("change {path}: its state: {}", error.message())); return Settled::Later }
        };
        match state {
            Some(state) => {
                if meta.is_dir() {
                    if state.pinned { self.keep_tree(full); }
                    return Settled::Done;
                }
                if !state.in_sync { return self.upload_edit(full, &path, state.identity); }
                let (pinned, unpinned, offline) = cf::attributes(full).unwrap_or((false, false, false));
                if pinned && offline { spawn_hydrate(full.to_string()); }
                else if unpinned && !offline { let _ = cf::dehydrate(full); }
                Settled::Done
            }
            None => self.upload_new(full, &path, meta.is_dir()),
        }
    }

    /// *Always keep on this device* on a folder: everything in it, also in folders never opened here, is listed and
    /// downloaded. The provider lists them through the engine (Windows never calls it back for its own listings).
    fn keep_tree(&self, full: &str) {
        let mut files = Vec::new();
        let mut stack = vec![full.to_string()];
        while let Some(dir) = stack.pop() {
            if cf::partial(&dir) {
                let id = self.files_path(&dir).and_then(|rel| if rel.is_empty() { Some("root".to_string()) } else { self.index.by_path(&rel).ok().flatten().map(|p| p.id) });
                if let Some(Ok(items)) = id.map(|id| self.list_all(&id)) {
                    self.make(items, true);
                    let _ = cf::mark_populated(&dir);
                }
            }
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for entry in entries.flatten() {
                let path = entry.path().to_string_lossy().to_string();
                if entry.file_type().is_ok_and(|t| t.is_dir()) { stack.push(path); } else { files.push(path); }
            }
        }
        std::thread::spawn(move || { for file in files { let _ = cf::hydrate(&file); } });
    }

    /// The folder's id for a new item in it (None: the folder itself is not on tavya yet).
    fn parent_id(&self, path: &str) -> Option<String> {
        let parent = tavya_sync::paths::parent(path);
        if parent.is_empty() { return Some("root".into()); }
        self.index.by_path(parent).ok().flatten().filter(|p| p.folder).map(|p| p.id)
    }

    fn upload_edit(&self, full: &str, path: &str, identity: Option<Identity>) -> Settled {
        let Some(identity) = identity.or_else(|| self.index.by_path(path).ok().flatten().map(|p| Identity::new(&p.id, &p.version))) else { return Settled::Done };
        // An app still writing it: later.
        if in_use(full) { return Settled::Later; }
        let changes = ItemChanges { contents: Some(full.to_string()), ..Default::default() };
        let result = self.engine.modify(identity.id.clone(), identity.base_version(), changes, None, None);
        super::service::log(&format!("edit {path} ({}): {}", identity.id, match &result {
            Ok(done) => format!("now {}{}", done.item.content_version, if done.conflict_copy.is_some() { ", a conflict copy" } else { "" }),
            Err(error) => format!("{error:?}"),
        }));
        match result {
            Ok(done) => {
                self.set_problem(None);
                match done.conflict_copy {
                    None => {
                        let _ = cf::mark_synced(full, &Identity::new(&done.item.id, &done.item.content_version));
                        let _ = self.index.put(&placed(&done.item));
                    }
                    Some(copy) => self.keep_conflict(full, &done.item, &copy),
                }
                Settled::Done
            }
            Err(SyncError::NotFound { .. }) => {
                // Deleted on tavya meanwhile: the edit is written back as a new file.
                let _ = cf::revert(full);
                let _ = self.index.remove_tree(path);
                Settled::Later
            }
            Err(SyncError::Offline { .. }) => Settled::Later,
            Err(error) => { self.block(full, &error); Settled::Done }
        }
    }

    fn block(&self, full: &str, error: &SyncError) {
        self.set_problem(Some(error));
        self.blocked.lock().unwrap_or_else(|p| p.into_inner()).insert(full.to_string());
    }

    /// Lost a race: tavya's version stays at the file (downloaded again when opened), and this PC's edit is the
    /// conflict copy beside it, `name (conflict, <PC>).ext`, already on tavya.
    fn keep_conflict(&self, full: &str, item: &Item, copy: &Item) {
        let copy_full = self.full(&copy.path);
        if std::fs::copy(full, &copy_full).is_ok() {
            if cf::convert(&copy_full, &Identity::new(&copy.id, &copy.content_version), false, false).is_ok() { let _ = self.index.put(&placed(copy)); }
        }
        let pinned = cf::state_at(full).ok().flatten().is_some_and(|s| s.pinned);
        if cf::update(full, &Identity::new(&item.id, &item.content_version), item.size, item.modified_ms, false, true).is_ok() {
            let _ = self.index.put(&placed(item));
            if pinned { spawn_hydrate(full.to_string()); }
        }
    }

    fn upload_new(&self, full: &str, path: &str, folder: bool) -> Settled {
        let Some(parent) = self.parent_id(path) else { return Settled::Later };
        let name = tavya_sync::paths::name(path).to_string();
        if !folder && in_use(full) { return Settled::Later; }
        // A save that put a new file where the document was (deleted or parked a moment ago), or an app that overwrote
        // it in place (CREATE_ALWAYS: Windows no longer counts the file as a placeholder): the same item's new contents.
        let displaced = if folder { None } else {
            self.saves.lock().unwrap_or_else(|p| p.into_inner()).replace(path).map(|d| (d.id, d.version))
                .or_else(|| self.index.by_path(path).ok().flatten().filter(|p| !p.folder).map(|p| (p.id, p.version)))
        };
        let result = match displaced {
            Some((id, version)) => self.engine.modify(id, (!version.is_empty()).then_some(version),
                ItemChanges { contents: Some(full.to_string()), ..Default::default() }, None, None)
                .map(|done| (done.item, done.conflict_copy))
                .or_else(|error| match error {
                    // It went from tavya meanwhile: a new file after all.
                    SyncError::NotFound { .. } => self.engine.create(parent.clone(), name.clone(), ItemKind::File, Some(full.to_string()), None, None).map(|i| (i, None)),
                    other => Err(other),
                }),
            None => self.engine.create(parent, name.clone(), if folder { ItemKind::Folder } else { ItemKind::File },
                (!folder).then(|| full.to_string()), None, None).map(|i| (i, None)),
        };
        super::service::log(&format!("new {path}: {}", match &result { Ok((item, _)) => format!("{} {}", item.id, item.content_version), Err(error) => format!("{error:?}") }));
        match result {
            Ok((item, conflict)) => {
                self.set_problem(None);
                if let Some(copy) = conflict {
                    // The save lost a race with a change on tavya: the new file becomes the conflict copy's placeholder,
                    // and tavya's version comes back at the document's name.
                    let copy_full = self.full(&copy.path);
                    if std::fs::rename(full, &copy_full).is_ok() { let _ = cf::convert(&copy_full, &Identity::new(&copy.id, &copy.content_version), false, false); let _ = self.index.put(&placed(&copy)); }
                    self.apply(Action::Create { item });
                    return Settled::Done;
                }
                // A name taken on tavya meanwhile: this file is kept as its conflict copy, under that name here too.
                let mut at = full.to_string();
                if item.name != name {
                    let renamed = self.full(&item.path);
                    if std::fs::rename(full, &renamed).is_ok() { at = renamed; }
                }
                if cf::convert(&at, &Identity::new(&item.id, &item.content_version), folder, !folder).is_ok() { let _ = self.index.put(&placed(&item)); }
                if folder {
                    // What was put inside it before it reached tavya.
                    if let Ok(entries) = std::fs::read_dir(&at) { for entry in entries.flatten() { self.pending_add(&entry.path().to_string_lossy()); } }
                }
                Settled::Done
            }
            Err(SyncError::Offline { .. }) => Settled::Later,
            Err(error) => { self.block(full, &error); Settled::Done }
        }
    }

    /// Deletes no new file replaced in time go to tavya's Trash; one tavya refuses (it changed there, unseen here) comes back.
    fn send_due_deletes(&self) {
        let due = self.saves.lock().unwrap_or_else(|p| p.into_inner()).due(Instant::now());
        for (folded, held) in due {
            let path = self.index.by_id(&held.id).ok().flatten().map(|p| p.path).unwrap_or(folded);
            match self.engine.delete(held.id.clone(), (!held.version.is_empty()).then(|| held.version.clone()), false) {
                Ok(()) | Err(SyncError::NotFound { .. }) => { let _ = self.index.remove_tree(&path); self.set_problem(None); }
                Err(SyncError::Offline { .. }) => {
                    self.saves.lock().unwrap_or_else(|p| p.into_inner()).displace(&path, &held.id, &held.version, Why::Deleted, Instant::now());
                }
                Err(error) => {
                    if !matches!(error, SyncError::DeletionRejected { .. } | SyncError::NameTaken { .. }) { self.set_problem(Some(&error)); }
                    let _ = self.index.remove_tree(&path);
                    if let Ok(item) = self.engine.item(held.id.clone()) { self.apply(Action::Create { item }); }
                }
            }
        }
    }

    /// An item's engine id from its callback identity, or (the sync root itself) `root`.
    fn id_for(&self, full: &str, identity: Option<&Identity>) -> Option<String> {
        if let Some(identity) = identity { return Some(identity.id.clone()); }
        let path = self.files_path(full)?;
        if path.is_empty() { return Some("root".into()); }
        self.index.by_path(&path).ok().flatten().map(|p| p.id)
    }

    pub fn problem(&self) -> Option<String> { self.problem.lock().unwrap_or_else(|p| p.into_inner()).clone() }
}

enum Settled { Done, Later }

fn placeholder(item: &Item) -> NewPlaceholder {
    let folder = item.kind == ItemKind::Folder;
    let identity = Identity::new(&item.id, if folder { "" } else { &item.content_version });
    NewPlaceholder::new(&item.name, &identity, folder, item.size, item.modified_ms, !folder && !item.capabilities.write_contents)
}

fn placed(item: &Item) -> Placed {
    let folder = item.kind == ItemKind::Folder;
    Placed { id: item.id.clone(), path: item.path.clone(), folder, version: if folder { String::new() } else { item.content_version.clone() } }
}

/// A folder tavya removed, removed here: what was edited here and not uploaded is kept (reverted to a plain file and
/// uploaded again), everything else goes.
fn remove_tree(dir: &Path, session: &Session) -> std::io::Result<()> {
    let mut kept = false;
    for entry in std::fs::read_dir(dir)?.flatten() {
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            remove_tree(&path, session)?;
            if path.exists() { kept = true; }
        } else {
            let full = path.to_string_lossy().to_string();
            if cf::state_at(&full).ok().flatten().is_some_and(|s| !s.in_sync) { let _ = cf::revert(&full); session.pending_add(&full); kept = true; }
            else { std::fs::remove_file(&path)?; }
        }
    }
    if !kept { std::fs::remove_dir(dir)?; }
    Ok(())
}

/// An app has the file open (still writing it): opening it with no sharing fails.
fn in_use(full: &str) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    match std::fs::OpenOptions::new().read(true).share_mode(0).open(full) {
        Ok(_) => false,
        Err(error) => error.raw_os_error() == Some(ERROR_SHARING_VIOLATION.0 as i32) || error.raw_os_error() == Some(ERROR_LOCK_VIOLATION.0 as i32),
    }
}

fn spawn_hydrate(full: String) { std::thread::spawn(move || { let _ = cf::hydrate(&full); }); }


/// Bytes streamed from the engine to Cloud Files: 1 MiB, 4 KiB-aligned transfers (the last one may end the file).
struct Handover { request: Request, at: u64, buffer: Vec<u8>, handing: std::time::Duration }

impl Handover {
    fn send(&mut self, length: usize) -> std::io::Result<()> {
        if length == 0 { return Ok(()); }
        let t = Instant::now();
        cf::transfer_data(&self.request, cf::ok(), self.at as i64, &self.buffer[..length]).map_err(|e| std::io::Error::other(e.message()))?;
        self.handing += t.elapsed();
        self.buffer.drain(..length);
        self.at += length as u64;
        Ok(())
    }
}

impl Write for Handover {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.buffer.extend_from_slice(bytes);
        while self.buffer.len() as u64 >= window::TRANSFER { self.send(window::TRANSFER as usize)?; }
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> { let n = self.buffer.len(); self.send(n) }
}

/// An engine stop as the status Cloud Files reports to the app (and Explorer shows).
pub fn status_for(error: &SyncError) -> NTSTATUS {
    match error {
        SyncError::NotAuthenticated => STATUS_CLOUD_FILE_AUTHENTICATION_FAILED,
        SyncError::Offline { .. } => STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE,
        SyncError::ReadOnly { .. } | SyncError::DeletionRejected { .. } => STATUS_CLOUD_FILE_ACCESS_DENIED,
        SyncError::QuotaFull { .. } => STATUS_DISK_FULL,
        SyncError::NameTaken { .. } => STATUS_OBJECT_NAME_COLLISION,
        SyncError::Cancelled => STATUS_CLOUD_FILE_REQUEST_CANCELED,
        SyncError::Failed { .. } => STATUS_CLOUD_FILE_NOT_IN_SYNC,
        SyncError::NotFound { .. } | SyncError::AnchorExpired => STATUS_CLOUD_FILE_UNSUCCESSFUL,
    }
}

fn now_ms() -> i64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0) }

// ── the callbacks Cloud Files calls (on its threads): each hands its work to a thread of its own ──

/// # Safety
/// `info` is a callback's, whose context is a `Session` this layer connected.
unsafe fn session_of(info: &CF_CALLBACK_INFO) -> Arc<Session> {
    let pointer = info.CallbackContext as *const Session;
    Arc::increment_strong_count(pointer);
    Arc::from_raw(pointer)
}

unsafe fn identity_of(info: &CF_CALLBACK_INFO) -> Option<Identity> {
    if info.FileIdentity.is_null() || info.FileIdentityLength == 0 { return None; }
    Identity::decode(std::slice::from_raw_parts(info.FileIdentity as *const u8, info.FileIdentityLength as usize))
}

unsafe extern "system" fn on_fetch_placeholders(info: *const CF_CALLBACK_INFO, _params: *const CF_CALLBACK_PARAMETERS) {
    let info = &*info;
    let (session, request, identity) = (session_of(info), Request::of(info), identity_of(info));
    let full = cf::full_path(info.VolumeDosName, info.NormalizedPath);
    std::thread::spawn(move || session.fetch_placeholders(request, full, identity));
}

unsafe extern "system" fn on_fetch_data(info: *const CF_CALLBACK_INFO, params: *const CF_CALLBACK_PARAMETERS) {
    let info = &*info;
    let fetch = (*params).Anonymous.FetchData;
    let (session, request, identity, size) = (session_of(info), Request::of(info), identity_of(info), info.FileSize.max(0) as u64);
    let required = (fetch.RequiredFileOffset.max(0) as u64, fetch.RequiredLength.max(0) as u64);
    let optional = (fetch.OptionalFileOffset.max(0) as u64, fetch.OptionalLength.max(0) as u64);
    std::thread::spawn(move || session.fetch_data(request, identity, size, required, optional));
}

unsafe extern "system" fn on_cancel_fetch_data(info: *const CF_CALLBACK_INFO, _params: *const CF_CALLBACK_PARAMETERS) {
    let info = &*info;
    session_of(info).cancel_fetch(info.TransferKey);
}

unsafe extern "system" fn on_notify_delete(info: *const CF_CALLBACK_INFO, params: *const CF_CALLBACK_PARAMETERS) {
    let info = &*info;
    let delete = (*params).Anonymous.Delete;
    let (session, request, identity) = (session_of(info), Request::of(info), identity_of(info));
    let full = cf::full_path(info.VolumeDosName, info.NormalizedPath);
    let folder = delete.Flags.0 & CF_CALLBACK_DELETE_FLAG_IS_DIRECTORY.0 != 0;
    std::thread::spawn(move || session.notify_delete(request, full, identity, folder));
}

unsafe extern "system" fn on_notify_rename(info: *const CF_CALLBACK_INFO, params: *const CF_CALLBACK_PARAMETERS) {
    let info = &*info;
    let rename = (*params).Anonymous.Rename;
    let (session, request, identity) = (session_of(info), Request::of(info), identity_of(info));
    let full = cf::full_path(info.VolumeDosName, info.NormalizedPath);
    let target = cf::full_path(info.VolumeDosName, rename.TargetPath);
    let folder = rename.Flags.0 & CF_CALLBACK_RENAME_FLAG_IS_DIRECTORY.0 != 0;
    let inside = rename.Flags.0 & CF_CALLBACK_RENAME_FLAG_TARGET_IN_SCOPE.0 != 0;
    std::thread::spawn(move || session.notify_rename(request, full, target, identity, folder, inside));
}
