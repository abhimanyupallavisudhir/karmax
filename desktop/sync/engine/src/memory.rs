//! An in-memory tavya for tests and benchmarks: Files' tree, its places, the activity log with a
//! cursor, versions, and the failures a real server gives (a full quota, lost write access, a
//! dropped connection, a cursor its log no longer reaches). It answers as Files' API does
//! (tests/files-sync.test.ts pins the real one to the same behaviour).

use crate::paths;
use crate::remote::*;
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};

#[derive(Clone, Debug)]
enum Node {
    Folder,
    File { bytes: Arc<Vec<u8>>, version: String, modified: i64 },
}

#[derive(Default)]
struct State {
    nodes: BTreeMap<String, Node>,
    places: Vec<Place>,
    log: Vec<(u64, Change)>,
    seq: u64,
    versions: u64,
    /// Cursors below this are past the log (410).
    expired_below: u64,
    /// The next write fails so (once).
    fail_next_write: Option<RemoteError>,
    /// Every write is refused so.
    refuse_writes: Option<RemoteError>,
    /// The next download stops after this many bytes (once).
    drop_download_after: Option<u64>,
    /// The next download ends early after this many bytes, as if complete (once): a server or proxy that cut it short.
    short_download_after: Option<u64>,
    /// The next change is made, but its answer never arrives (once).
    lose_next_reply: bool,
    /// Each listing takes this long after it read the folder (its answer on the way back).
    list_delay: std::time::Duration,
    /// Someone writes this file just before the next change is made (once).
    put_before_next_commit: Option<(String, Vec<u8>)>,
    /// The next change's rows are not in the log this client reads (once); its answer still says where they sit.
    hide_next_commit_rows: bool,
    /// Calls made, by kind.
    calls: BTreeMap<&'static str, u64>,
    unauthorized: bool,
    /// Uploads not yet written (stage → commit).
    staged: BTreeMap<String, Arc<Vec<u8>>>,
    uploads: u64,
}

/// A tavya project held in memory. Clones share it: a test keeps one, the engine another.
#[derive(Clone, Default)]
pub struct MemoryRemote { state: Arc<Mutex<State>> }

impl MemoryRemote {
    pub fn new() -> MemoryRemote { MemoryRemote::default() }

    /// A small project: data at the top level (`notes.txt`, `photos/trip.jpg`), a repository `site` holding data at
    /// `site/data` (`report.pdf`), and the wiki.
    pub fn sample() -> MemoryRemote {
        let remote = MemoryRemote::new();
        remote.add_place("top", "", "data", true);
        remote.add_place("site", "site", "repository", true);
        remote.add_place("site-data", "site/data", "data", true);
        remote.add_place("wiki", "wiki", "wiki", true);
        remote.put("notes.txt", b"notes");
        remote.put("photos/trip.jpg", &[0xFF, 0xD8, 0xFF, 0xE0]);
        remote.put("site/data/report.pdf", b"%PDF-1.7");
        remote
    }

    fn with<T>(&self, f: impl FnOnce(&mut State) -> T) -> T { f(&mut self.state.lock().unwrap()) }

    /// A place of the project: `data` (with a folder at `path`), `repository` or `wiki`.
    pub fn add_place(&self, place: &str, path: &str, kind: &str, writable: bool) {
        self.with(|s| {
            let shape = (kind == "data").then(|| "directory".to_string());
            s.places.push(Place { place: place.into(), path: path.into(), kind: kind.into(), shape, version: None, logged: None, writable });
            if !path.is_empty() { make_folders(s, path); }
        });
    }

    /// A data place of one file (a file kept as data where it is, e.g. in a repository's folder).
    pub fn add_file_place(&self, place: &str, path: &str, bytes: &[u8], writable: bool) {
        self.with(|s| {
            s.places.push(Place { place: place.into(), path: path.into(), kind: "data".into(), shape: Some("file".into()), version: None, logged: None, writable });
            write_node(s, path, bytes, true);
        });
    }

    pub fn remove_place(&self, place: &str) { self.with(|s| s.places.retain(|p| p.place != place)); }

    pub fn set_writable(&self, place: &str, writable: bool) {
        self.with(|s| { for p in s.places.iter_mut().filter(|p| p.place == place) { p.writable = writable; } });
    }

    /// Someone else writes a file (logged, as Files and tasks are).
    pub fn put(&self, path: &str, bytes: &[u8]) -> String { self.with(|s| write_node(s, path, bytes, true)) }

    /// A file of these bytes, shared rather than copied (benchmarks: a 5 GiB file without a second 5 GiB).
    pub fn put_arc(&self, path: &str, bytes: Arc<Vec<u8>>) -> String {
        self.with(|s| {
            let existed = s.nodes.contains_key(path);
            make_folders(s, paths::parent(path));
            s.versions += 1;
            let version = format!("c{}", s.versions);
            let size = bytes.len() as u64;
            s.nodes.insert(path.into(), Node::File { bytes, version: version.clone(), modified: now() });
            log(s, path, if existed { "change" } else { "add" }, None, "file", Some(version.clone()), Some(size));
            version
        })
    }

    /// A version made without log rows (a save the log could not name).
    pub fn put_unlogged(&self, path: &str, bytes: &[u8]) -> String { self.with(|s| write_node(s, path, bytes, false)) }

    pub fn mkdir(&self, path: &str) { self.with(|s| { make_folders(s, path); }) }

    pub fn remove(&self, path: &str) { self.with(|s| remove_node(s, path)); }

    pub fn rename(&self, from: &str, to: &str) { self.with(|s| { let _ = move_node(s, from, to); }); }

    /// One folder row standing for many changes inside it (a version of >20,000 changes, folded).
    pub fn put_folded(&self, folder: &str, files: &[(&str, &[u8])]) {
        self.with(|s| {
            for (name, bytes) in files { write_node_quiet(s, &paths::join(folder, name), bytes); }
            log(s, folder, "change", None, "folder", None, None);
        });
    }

    /// Every cursor given so far is past the log (a server restored from a backup); the next head is a new one.
    pub fn expire_cursors(&self) { self.with(|s| { s.seq += 1; s.expired_below = s.seq; }); }
    pub fn fail_next_write(&self, error: RemoteError) { self.with(|s| s.fail_next_write = Some(error)); }
    pub fn refuse_writes(&self, error: Option<RemoteError>) { self.with(|s| s.refuse_writes = error); }
    pub fn drop_next_download_after(&self, bytes: u64) { self.with(|s| s.drop_download_after = Some(bytes)); }
    pub fn end_next_download_after(&self, bytes: u64) { self.with(|s| s.short_download_after = Some(bytes)); }
    pub fn lose_next_reply(&self) { self.with(|s| s.lose_next_reply = true); }
    pub fn slow_lists(&self, delay: std::time::Duration) { self.with(|s| s.list_delay = delay); }
    pub fn put_before_next_commit(&self, path: &str, bytes: &[u8]) { self.with(|s| s.put_before_next_commit = Some((path.into(), bytes.to_vec()))); }
    pub fn hide_next_commit_rows(&self) { self.with(|s| s.hide_next_commit_rows = true); }
    pub fn sign_out(&self) { self.with(|s| s.unauthorized = true); }
    pub fn calls(&self, kind: &str) -> u64 { self.with(|s| s.calls.get(kind).copied().unwrap_or(0)) }

    pub fn bytes(&self, path: &str) -> Option<Vec<u8>> {
        self.with(|s| match s.nodes.get(path) { Some(Node::File { bytes, .. }) => Some(bytes.to_vec()), _ => None })
    }
    pub fn version(&self, path: &str) -> Option<String> {
        self.with(|s| match s.nodes.get(path) { Some(Node::File { version, .. }) => Some(version.clone()), _ => None })
    }
    pub fn exists(&self, path: &str) -> bool { self.with(|s| s.nodes.contains_key(path)) }
    /// Every path it holds (files and folders), for a test to see nothing extra was made.
    pub fn paths(&self) -> Vec<String> { self.with(|s| s.nodes.keys().cloned().collect()) }

    fn count(&self, kind: &'static str) -> Result<(), RemoteError> {
        self.with(|s| { *s.calls.entry(kind).or_default() += 1; if s.unauthorized { Err(RemoteError::Unauthorized) } else { Ok(()) } })
    }
}

fn now() -> i64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0) }

fn data_place<'a>(s: &'a State, path: &str) -> Option<&'a Place> {
    s.places.iter().filter(|p| paths::within(path, &p.path)).max_by_key(|p| p.path.len()).filter(|p| p.kind == "data")
}

fn log(s: &mut State, path: &str, op: &str, from: Option<&str>, kind: &str, content: Option<String>, size: Option<u64>) {
    let Some(place) = data_place(s, path).map(|p| p.place.clone()) else { return };
    s.versions += 1;
    let version = format!("r{}", s.versions);
    for p in s.places.iter_mut().filter(|p| p.place == place) { p.version = Some(version.clone()); p.logged = Some(true); }
    s.seq += 1;
    let seq = s.seq;
    let change = Change { place, path: path.into(), op: op.into(), from_path: from.map(str::to_string), kind: kind.into(), version, content_id: content, size, at: now(),
        seq: Some(seq) };
    s.log.push((seq, change));
}

fn make_folders(s: &mut State, path: &str) {
    let mut at = String::new();
    for segment in path.split('/').filter(|x| !x.is_empty()) {
        at = paths::join(&at, segment);
        if !s.nodes.contains_key(&at) {
            s.nodes.insert(at.clone(), Node::Folder);
            if data_place(s, &at).is_some_and(|p| p.path != at) { log(s, &at, "add", None, "folder", None, None); }
        }
    }
}

fn write_node_quiet(s: &mut State, path: &str, bytes: &[u8]) -> String {
    make_folders(s, paths::parent(path));
    s.versions += 1;
    let version = format!("c{}", s.versions);
    s.nodes.insert(path.into(), Node::File { bytes: Arc::new(bytes.to_vec()), version: version.clone(), modified: now() });
    version
}

fn write_node(s: &mut State, path: &str, bytes: &[u8], logged: bool) -> String {
    let existed = s.nodes.contains_key(path);
    let version = write_node_quiet(s, path, bytes);
    if logged { log(s, path, if existed { "change" } else { "add" }, None, "file", Some(version.clone()), Some(bytes.len() as u64)); }
    else if let Some(place) = data_place(s, path).map(|p| p.place.clone()) {
        s.versions += 1;
        let revision = format!("r{}", s.versions);
        for p in s.places.iter_mut().filter(|p| p.place == place) { p.version = Some(revision.clone()); p.logged = Some(false); }
    }
    version
}

fn remove_node(s: &mut State, path: &str) {
    let kind = match s.nodes.get(path) { Some(Node::Folder) => "folder", Some(_) => "file", None => return };
    let inside: Vec<String> = s.nodes.keys().filter(|k| paths::within(k, path)).cloned().collect();
    for key in inside { s.nodes.remove(&key); }
    log(s, path, "delete", None, kind, None, None);
}

fn move_node(s: &mut State, from: &str, to: &str) -> Result<(), RemoteError> {
    if !s.nodes.contains_key(from) { return Err(RemoteError::NotFound(format!("Nothing at {from}"))); }
    if s.nodes.contains_key(to) { return Err(RemoteError::Conflict(format!("{} already exists.", paths::name(to)))); }
    make_folders(s, paths::parent(to));
    let moving: Vec<String> = s.nodes.keys().filter(|k| paths::within(k, from)).cloned().collect();
    let kind = if matches!(s.nodes.get(from), Some(Node::Folder)) { "folder" } else { "file" };
    let content = match s.nodes.get(from) { Some(Node::File { version, .. }) => Some(version.clone()), _ => None };
    for key in moving {
        let node = s.nodes.remove(&key).expect("listed");
        s.nodes.insert(format!("{to}{}", &key[from.len()..]), node);
    }
    log(s, to, "move", Some(from), kind, content, None);
    Ok(())
}

fn entry_of(s: &State, path: &str, node: &Node) -> RemoteEntry {
    let mount = s.places.iter().find(|p| p.path == path).map(|p| p.kind.clone());
    match node {
        Node::Folder => RemoteEntry { name: paths::name(path).into(), kind: EntryKind::Folder, size: 0, modified: 0, version: None, mount },
        Node::File { bytes, version, modified } => RemoteEntry { name: paths::name(path).into(), kind: EntryKind::File, size: bytes.len() as u64,
            modified: *modified, version: Some(version.clone()), mount },
    }
}

impl Remote for MemoryRemote {
    fn feed(&self, cursor: Option<&str>, limit: u32) -> Result<Feed, RemoteError> {
        self.count("feed")?;
        self.with(|s| {
            let places = s.places.clone();
            let Some(cursor) = cursor else { return Ok(Feed { cursor: s.seq.to_string(), more: false, places, changes: vec![] }) };
            let after: u64 = cursor.parse().map_err(|_| RemoteError::Refused(400, "cursor".into()))?;
            if after > s.seq || after < s.expired_below { return Err(RemoteError::CursorExpired); }
            let rows: Vec<&(u64, Change)> = s.log.iter().filter(|(seq, _)| *seq > after).take(limit as usize).collect();
            let more = s.log.iter().filter(|(seq, _)| *seq > after).count() > rows.len();
            let next = rows.last().map_or(s.seq.max(after), |(seq, _)| *seq);
            Ok(Feed { cursor: next.to_string(), more, places, changes: rows.into_iter().map(|(_, c)| c.clone()).collect() })
        })
    }

    fn list(&self, path: &str, after: Option<&str>, limit: u32) -> Result<Listing, RemoteError> {
        // Counted and read in one step (a test that sees the count knows the folder was read), answered after the delay.
        let (listing, delay) = self.with(|s| {
            *s.calls.entry("list").or_default() += 1;
            if s.unauthorized { return (Err(RemoteError::Unauthorized), s.list_delay); }
            if !path.is_empty() && !matches!(s.nodes.get(path), Some(Node::Folder)) { return (Err(RemoteError::NotFound(format!("Nothing at {path}"))), s.list_delay); }
            let mut entries: Vec<RemoteEntry> = s.nodes.iter()
                .filter(|(k, _)| !k.is_empty() && paths::parent(k) == path && after.is_none_or(|a| paths::name(k) > a))
                .map(|(k, n)| entry_of(s, k, n)).collect();
            entries.sort_by(|a, b| a.name.cmp(&b.name));
            let next = if entries.len() > limit as usize { entries.truncate(limit as usize); entries.last().map(|e| e.name.clone()) } else { None };
            (Ok(Listing { entries, next }), s.list_delay)
        });
        if !delay.is_zero() { std::thread::sleep(delay); }
        listing
    }

    fn stat(&self, path: &str) -> Result<Option<RemoteEntry>, RemoteError> {
        self.count("stat")?;
        Ok(self.with(|s| s.nodes.get(path).map(|n| entry_of(s, path, n))))
    }

    fn download(&self, path: &str, offset: u64, length: Option<u64>, expect: Option<&str>, out: &mut dyn Write, transfer: &mut dyn Transfer)
        -> Result<Downloaded, RemoteError> {
        self.count("download")?;
        let (bytes, version, cut, short) = self.with(|s| match s.nodes.get(path) {
            Some(Node::File { bytes, version, .. }) => Ok((bytes.clone(), version.clone(), s.drop_download_after.take(), s.short_download_after.take())),
            _ => Err(RemoteError::NotFound(format!("Nothing at {path}"))),
        })?;
        if expect.is_some_and(|e| e != version) { return Err(RemoteError::Conflict("It changed while downloading.".into())); }
        transfer.started(Some(&version));
        let size = bytes.len() as u64;
        let end = length.map_or(size, |n| (offset + n).min(size));
        let mut at = offset.min(size);
        while at < end {
            if transfer.cancelled() { return Err(RemoteError::Cancelled); }
            let step = (end - at).min(64 * 1024);
            if let Some(cut) = cut { if at + step > offset + cut { out.write_all(&bytes[at as usize..(offset + cut) as usize]).unwrap(); return Err(RemoteError::Unavailable("dropped".into())); } }
            if let Some(short) = short { if at + step > offset + short { out.write_all(&bytes[at as usize..(offset + short) as usize]).unwrap(); return Ok(Downloaded { version: Some(version), size }); } }
            out.write_all(&bytes[at as usize..(at + step) as usize]).map_err(|e| RemoteError::Refused(0, e.to_string()))?;
            at += step;
            transfer.progress(at, size);
        }
        Ok(Downloaded { version: Some(version), size })
    }

    fn stage(&self, _path: &str, source: &Path, transfer: &mut dyn Transfer) -> Result<Staged, RemoteError> {
        self.count("stage")?;
        let mut bytes = Vec::new();
        std::fs::File::open(source).and_then(|mut f| f.read_to_end(&mut bytes)).map_err(|e| RemoteError::Refused(0, e.to_string()))?;
        if transfer.cancelled() { return Err(RemoteError::Cancelled); }
        transfer.progress(bytes.len() as u64, bytes.len() as u64);
        Ok(self.with(|s| {
            s.uploads += 1;
            let id = format!("u{}", s.uploads);
            s.staged.insert(id.clone(), Arc::new(bytes));
            Staged { id, reusable: true }
        }))
    }

    fn commit(&self, op: Op) -> Result<Committed, RemoteError> {
        self.count("commit")?;
        self.with(|s| {
            if let Some((path, bytes)) = s.put_before_next_commit.take() { write_node(s, &path, &bytes, true); }
            let logged = s.log.len();
            let version = match op {
                Op::Write { path, staged, expect } => {
                    if let Some(error) = s.fail_next_write.take().or_else(|| s.refuse_writes.clone()) { return Err(error); }
                    if !data_place(s, &path).is_some_and(|p| p.writable) { return Err(RemoteError::Forbidden("Changing the project’s data needs project:settings:write.".into())); }
                    match (&expect, s.nodes.get(&path)) {
                        (Expect::Absent, Some(_)) => return Err(RemoteError::Conflict(format!("{} already exists.", paths::name(&path)))),
                        (Expect::Version(_), None) => return Err(RemoteError::Conflict(format!("{} was deleted since you opened it.", paths::name(&path)))),
                        (Expect::Version(v), Some(Node::File { version, .. })) if v != version => return Err(RemoteError::Conflict(format!("{} changed since you opened it.", paths::name(&path)))),
                        _ => {}
                    }
                    let bytes = s.staged.remove(&staged.id).ok_or_else(|| RemoteError::Refused(400, "No such upload".into()))?;
                    Some(write_node(s, &path, &bytes, true))
                }
                Op::Mkdir { path } => {
                    if !data_place(s, &path).is_some_and(|p| p.writable) { return Err(RemoteError::Forbidden("read-only".into())); }
                    if s.nodes.contains_key(&path) { return Err(RemoteError::Conflict("exists".into())); }
                    make_folders(s, &path);
                    None
                }
                Op::Delete { path, expect, seen } => {
                    if !data_place(s, &path).is_some_and(|p| p.writable) { return Err(RemoteError::Forbidden("read-only".into())); }
                    // As the server checks `seen`: anything of the place logged at or under the folder since (a folder row above
                    // it counts: its changes were folded into it).
                    if let Some(seen) = &seen {
                        let after: u64 = seen.parse().map_err(|_| RemoteError::Refused(400, "seen".into()))?;
                        let place = data_place(s, &path).map(|p| p.place.clone());
                        let changed = s.log.iter().filter(|(seq, c)| *seq > after && Some(&c.place) == place.as_ref())
                            .any(|(_, c)| paths::within(&c.path, &path) || (c.kind == "folder" && c.op != "delete" && paths::within(&path, &c.path)));
                        if changed { return Err(RemoteError::Conflict(format!("{} changed since you saw it.", paths::name(&path)))); }
                    }
                    match (s.nodes.get(&path), &expect) {
                        (None, _) => return Err(RemoteError::NotFound(format!("Nothing at {path}"))),
                        (Some(Node::File { version, .. }), Some(expect)) if version != expect => return Err(RemoteError::Conflict(format!("{} changed since you opened it.", paths::name(&path)))),
                        (Some(Node::Folder), Some(_)) => return Err(RemoteError::Conflict(format!("{} changed since you opened it.", paths::name(&path)))),
                        _ => {}
                    }
                    remove_node(s, &path);
                    None
                }
                Op::Move { from, to } => {
                    if !data_place(s, &from).is_some_and(|p| p.writable) { return Err(RemoteError::Forbidden("read-only".into())); }
                    move_node(s, &from, &to)?;
                    None
                }
            };
            // Each version this change made, as its log rows carry it.
            let mut revisions: Vec<(String, String)> = Vec::new();
            for (_, change) in &s.log[logged..] {
                let made = (change.place.clone(), change.version.clone());
                if !revisions.contains(&made) { revisions.push(made); }
            }
            let seqs: Vec<(String, u64)> = s.log[logged..].iter().map(|(seq, change)| (change.place.clone(), *seq)).fold(Vec::new(), |mut all, made| {
                if !all.iter().any(|(place, _)| *place == made.0) { all.push(made); }
                all
            });
            if std::mem::take(&mut s.hide_next_commit_rows) { s.log.truncate(logged); }
            if std::mem::take(&mut s.lose_next_reply) { return Err(RemoteError::Unavailable("The answer never came.".into())); }
            Ok(Committed { version, revisions, seqs })
        })
    }
}
