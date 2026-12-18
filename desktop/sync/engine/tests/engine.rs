//! The sync engine against an in-memory tavya (tavya_sync::memory): stable ids through renames
//! and moves, the log applied from a cursor, paging, what maps and what doesn't, contents, writes,
//! conflicts and the stop reasons an OS layer shows. tests/files-sync.test.ts (repository root)
//! pins the real server to what the in-memory one does; tests/files-sync-engine.test.ts runs this
//! engine against a real one.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tavya_sync::memory::MemoryRemote;
use tavya_sync::remote::RemoteError;
use tavya_sync::*;

struct Fixture { remote: MemoryRemote, engine: Engine, dir: std::path::PathBuf }

static N: AtomicU64 = AtomicU64::new(0);

fn temp_dir() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("tavya-sync-test-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// A project as tests/helpers/project-files-fixture.ts lays one out: data at the top level, a repository `site`
/// holding data at `site/data/raw`, and the wiki.
fn fixture() -> Fixture { fixture_with(2_000) }

fn fixture_with(page: u32) -> Fixture {
    let remote = MemoryRemote::new();
    remote.add_place("top", "", "data", true);
    remote.add_place("site", "site", "repository", true);
    remote.add_place("raw", "site/data/raw", "data", true);
    remote.add_place("wiki", "wiki", "wiki", true);
    remote.put("notes.txt", b"top-level notes");
    remote.put("site/data/raw/pages/a.txt", b"alpha");
    remote.put("site/data/raw/big.bin", &vec![7u8; 300_000]);
    let dir = temp_dir();
    let engine = Engine::open(Box::new(remote.clone()), &dir.join("state.sqlite").to_string_lossy(), "Ana’s Mac").unwrap().with_page(page);
    Fixture { remote, engine, dir }
}

impl Fixture {
    fn names(&self, id: &str) -> Vec<String> {
        let mut names = Vec::new();
        let mut page = None;
        loop {
            let got = self.engine.enumerate(id, page.as_deref()).unwrap();
            names.extend(got.items.into_iter().map(|i| i.name));
            match got.next_page { Some(next) => page = Some(next), None => break }
        }
        names.sort();
        names
    }
    fn at(&self, path: &str) -> Item { self.engine.item_at(path).unwrap().unwrap_or_else(|| panic!("no item at {path}")) }
    /// Enumerates every folder on the way to `path` (as Finder does when a person opens them).
    fn open(&self, path: &str) -> Item {
        let mut at = String::new();
        self.names("root");
        for segment in path.split('/').filter(|s| !s.is_empty()) {
            at = if at.is_empty() { segment.to_string() } else { format!("{at}/{segment}") };
            let item = self.at(&at);
            if item.kind == ItemKind::Folder { self.names(&item.id); }
        }
        self.at(path)
    }
    fn file(&self, name: &str, bytes: &[u8]) -> String {
        let path = self.dir.join(name);
        std::fs::write(&path, bytes).unwrap();
        path.to_string_lossy().into_owned()
    }
    fn all_changes(&self, anchor: &str) -> ChangePage {
        let mut page = self.engine.changes_since(anchor, 1_000).unwrap();
        while page.more {
            let next = self.engine.changes_since(&page.anchor, 1_000).unwrap();
            page.updated.extend(next.updated);
            page.deleted.extend(next.deleted);
            page.anchor = next.anchor;
            page.more = next.more;
        }
        page
    }
}

#[test]
fn shows_data_only_with_repositories_on_the_way_read_only() {
    let f = fixture();
    // The top level: its data's files, and `site` only because data is mounted inside it; the wiki is Git: not synced.
    assert_eq!(f.names("root"), vec!["notes.txt", "site"]);
    let site = f.at("site");
    assert_eq!(site.capabilities, Capabilities { read: true, ..Default::default() });
    assert_eq!(f.names(&site.id), vec!["data"]);
    let data = f.at("site/data");
    assert_eq!(f.names(&data.id), vec!["raw"]);
    let raw = f.at("site/data/raw");
    // A data folder itself takes files but is moved only in Settings.
    assert_eq!(raw.capabilities, Capabilities { read: true, add_children: true, ..Default::default() });
    assert_eq!(f.names(&raw.id), vec!["big.bin", "pages"]);
    let big = f.at("site/data/raw/big.bin");
    assert_eq!(big.capabilities, Capabilities { read: true, write_contents: true, rename: true, reparent: true, delete: true, ..Default::default() });
    assert_eq!(big.size, 300_000);
    assert_eq!(big.content_version, f.remote.version("site/data/raw/big.bin").unwrap());
    assert_eq!(big.parent_id, raw.id);
    // The top level takes new files (its data is writable).
    assert!(f.engine.item("root").unwrap().capabilities.add_children);
}

#[test]
fn read_only_data_gives_items_without_write_capabilities() {
    let f = fixture();
    f.remote.set_writable("raw", false);
    f.remote.set_writable("top", false);
    f.engine.pull().unwrap();
    let a = f.open("site/data/raw/pages/a.txt");
    assert_eq!(a.capabilities, Capabilities { read: true, ..Default::default() });
    assert!(!f.engine.item("root").unwrap().capabilities.add_children);
    let error = f.engine.create(&f.at("site/data/raw/pages").id, "new.txt", ItemKind::File, Some(&f.file("n", b"n")), None, None).unwrap_err();
    assert!(matches!(error, SyncError::ReadOnly { .. }), "{error:?}");
    assert_eq!(f.remote.calls("commit"), 0);
}

#[test]
fn pages_a_big_folder_and_keeps_ids_across_enumerations() {
    let f = fixture_with(1_000);
    for n in 0..2_500 { f.remote.put(&format!("site/data/raw/many/{n:05}.jpg"), b"x"); }
    let many = f.open("site/data/raw/many");
    let mut seen = Vec::new();
    let mut page = None;
    let mut pages = 0;
    loop {
        let got = f.engine.enumerate(&many.id, page.as_deref()).unwrap();
        assert!(got.items.len() <= 1_000);
        pages += 1;
        seen.extend(got.items.into_iter().map(|i| (i.name, i.id)));
        match got.next_page { Some(next) => page = Some(next), None => break }
    }
    assert_eq!(pages, 3);
    assert_eq!(seen.len(), 2_500);
    let first: std::collections::HashMap<String, String> = seen.into_iter().collect();
    assert_eq!(first.values().collect::<std::collections::HashSet<_>>().len(), 2_500);
    // Again: the same ids.
    f.names(&many.id);
    assert_eq!(f.at("site/data/raw/many/01234.jpg").id, first["01234.jpg"]);
}

#[test]
fn a_rename_or_move_in_the_log_keeps_the_item_and_everything_inside() {
    let f = fixture();
    let a = f.open("site/data/raw/pages/a.txt");
    let pages = f.at("site/data/raw/pages");
    let anchor = f.engine.current_anchor().unwrap();
    f.remote.rename("site/data/raw/pages/a.txt", "site/data/raw/pages/alpha.txt");
    f.remote.rename("site/data/raw/pages", "site/data/raw/archive");
    let pulled = f.engine.pull().unwrap();
    assert!(pulled.changed);
    assert_eq!(pulled.relisted, 0, "the log said it all: nothing listed again");
    let moved = f.at("site/data/raw/archive/alpha.txt");
    assert_eq!(moved.id, a.id);
    assert_eq!(moved.content_version, a.content_version, "same content: nothing to download again");
    assert_eq!(f.at("site/data/raw/archive").id, pages.id);
    assert!(f.engine.item_at("site/data/raw/pages").unwrap().is_none());
    let changes = f.all_changes(&anchor);
    assert!(changes.updated.iter().any(|i| i.id == a.id && i.name == "alpha.txt"));
    assert!(changes.updated.iter().any(|i| i.id == pages.id && i.name == "archive"));
    assert!(changes.deleted.is_empty());
}

#[test]
fn applies_adds_changes_and_deletes_and_reports_only_what_the_os_listed() {
    let f = fixture();
    f.open("site/data/raw/pages");
    let big = f.at("site/data/raw/big.bin");
    let anchor = f.engine.current_anchor().unwrap();
    f.remote.put("site/data/raw/pages/b.txt", b"beta");
    f.remote.put("site/data/raw/pages/a.txt", b"alpha 2");
    f.remote.remove("site/data/raw/big.bin");
    f.remote.put("site/data/raw/elsewhere/deep/c.txt", b"not listed");
    f.engine.pull().unwrap();
    let changes = f.all_changes(&anchor);
    let names: Vec<&str> = changes.updated.iter().map(|i| i.name.as_str()).collect();
    assert!(names.contains(&"b.txt") && names.contains(&"a.txt"), "{names:?}");
    // `elsewhere` is new in a listed folder (raw): reported; what is inside it waits until Finder opens it.
    assert!(names.contains(&"elsewhere"));
    assert!(!names.contains(&"deep") && !names.contains(&"c.txt"));
    assert_eq!(changes.deleted, vec![big.id.clone()]);
    assert_eq!(f.at("site/data/raw/pages/a.txt").content_version, f.remote.version("site/data/raw/pages/a.txt").unwrap());
    assert_eq!(f.names(&f.at("site/data/raw/elsewhere").id), vec!["deep"]);
    // Nothing new: nothing to report.
    let quiet = f.engine.changes_since(&changes.anchor, 100).unwrap();
    assert!(quiet.updated.is_empty() && quiet.deleted.is_empty());
    // A pull reads the log only: no listing.
    let lists = f.remote.calls("list");
    f.remote.put("site/data/raw/pages/d.txt", b"delta");
    f.engine.pull().unwrap();
    assert_eq!(f.remote.calls("list"), lists);
}

#[test]
fn lists_again_only_when_the_log_cannot_say() {
    let f = fixture();
    f.open("site/data/raw/pages");
    f.engine.pull().unwrap();
    // A version the log has no rows for (a save it could not name): the folders the OS knows there are listed again, once.
    f.remote.put_unlogged("site/data/raw/pages/a.txt", b"changed quietly");
    let pulled = f.engine.pull().unwrap();
    assert!(pulled.relisted >= 1, "{pulled:?}");
    assert_eq!(f.at("site/data/raw/pages/a.txt").size, 15);
    assert_eq!(f.engine.pull().unwrap().relisted, 0);
    // A folded folder row (>20,000 changes in one version): that folder, if listed.
    f.remote.put_folded("site/data/raw/pages", &[("x.txt", b"x"), ("y.txt", b"y")]);
    let pulled = f.engine.pull().unwrap();
    assert_eq!(pulled.relisted, 1);
    assert!(f.engine.item_at("site/data/raw/pages/x.txt").unwrap().is_some());
    // A cursor the server no longer reaches: start again, list again what the OS knows.
    f.remote.expire_cursors();
    f.remote.put("site/data/raw/pages/z.txt", b"z");
    let pulled = f.engine.pull().unwrap();
    assert!(pulled.relisted >= 2, "{pulled:?}");
    assert!(f.engine.item_at("site/data/raw/pages/z.txt").unwrap().is_some());
}

#[test]
fn a_folder_row_saying_delete_is_checked_before_the_folder_goes() {
    let f = fixture();
    let pages = f.open("site/data/raw/pages");
    f.remote.remove("site/data/raw/pages");
    f.engine.pull().unwrap();
    assert!(f.engine.item(&pages.id).is_err());
}

#[test]
fn places_added_removed_or_made_read_only_reach_the_os() {
    let f = fixture();
    f.open("site/data/raw/pages/a.txt");
    let a = f.at("site/data/raw/pages/a.txt");
    let anchor = f.engine.current_anchor().unwrap();
    f.remote.set_writable("raw", false);
    f.engine.pull().unwrap();
    let changes = f.all_changes(&anchor);
    let updated = changes.updated.iter().find(|i| i.id == a.id).expect("told again");
    assert!(!updated.capabilities.write_contents);
    // New data inside the repository: shows up in the folders listed above it.
    f.remote.add_place("assets", "site/assets", "data", true);
    f.remote.put("site/assets/logo.png", b"png");
    f.engine.pull().unwrap();
    assert_eq!(f.names(&f.at("site").id), vec!["assets", "data"]);
    // Data removed: its items go.
    f.remote.remove_place("raw");
    f.engine.pull().unwrap();
    assert!(f.engine.item(&a.id).is_err());
    assert_eq!(f.names(&f.at("site").id), vec!["assets"]);
}

struct Seen(Mutex<Vec<(u64, u64)>>);
impl TransferProgress for Seen { fn update(&self, done: u64, total: u64) { self.0.lock().unwrap().push((done, total)); } }

#[test]
fn fetches_contents_with_progress_resuming_a_dropped_connection_on_the_same_version() {
    let f = fixture();
    let big = f.open("site/data/raw/big.bin");
    let out = f.dir.join("big.out");
    let seen = Seen(Mutex::new(vec![]));
    f.remote.drop_next_download_after(100_000);
    let item = f.engine.fetch(&big.id, &out.to_string_lossy(), Some(&seen), None).unwrap();
    assert_eq!(std::fs::read(&out).unwrap(), f.remote.bytes("site/data/raw/big.bin").unwrap());
    assert_eq!(item.content_version, big.content_version);
    assert_eq!(seen.0.lock().unwrap().last(), Some(&(300_000, 300_000)));
    assert_eq!(f.remote.calls("download"), 2, "resumed, not started again");
    // A range: only those bytes.
    let part = f.dir.join("part.out");
    f.engine.fetch_range(&big.id, Some(&big.content_version), 10, 20, &part.to_string_lossy(), None).unwrap();
    let got = std::fs::read(&part).unwrap();
    assert_eq!(got.len(), 30, "the range at its own offset");
    assert_eq!(&got[10..], &f.remote.bytes("site/data/raw/big.bin").unwrap()[10..30]);
    // Of another version than asked: refused (the OS asks again).
    assert!(f.engine.fetch_range(&big.id, Some("old"), 0, 10, &part.to_string_lossy(), None).is_err());
    // Cancelled: stops.
    let cancel = Cancel::default();
    cancel.cancel();
    assert_eq!(f.engine.fetch(&big.id, &out.to_string_lossy(), None, Some(&cancel)).unwrap_err(), SyncError::Cancelled);
    // Gone on tavya: NotFound, and the item goes.
    f.remote.remove("site/data/raw/big.bin");
    assert!(matches!(f.engine.fetch(&big.id, &out.to_string_lossy(), None, None).unwrap_err(), SyncError::NotFound { .. }));
    assert!(f.engine.item(&big.id).is_err());
}

/// Windows' layer streams a range straight to the system: only those bytes, nothing written before them, of the
/// version asked or nothing at all.
#[test]
fn streams_a_range_into_a_writer() {
    let f = fixture();
    let raw = f.open("site/data/raw");
    let big = f.engine.enumerate(&raw.id, None).unwrap().items.into_iter().find(|i| i.name == "big.bin").unwrap();
    f.remote.put("site/data/raw/big.bin", &(0..300_000u32).map(|n| (n % 251) as u8).collect::<Vec<_>>());
    f.engine.pull().unwrap();
    let big = f.engine.item(&big.id).unwrap();
    let mut out = Vec::new();
    let item = f.engine.read_range(&big.id, Some(&big.content_version), 299_000, 4096, &mut out, None).unwrap();
    assert_eq!(out.len(), 1000, "to the end of the file, not past it");
    assert_eq!(&out[..], &f.remote.bytes("site/data/raw/big.bin").unwrap()[299_000..]);
    assert_eq!((item.size, item.content_version.as_str()), (300_000, big.content_version.as_str()));
    // Changed on tavya since the placeholder was made: refused, and nothing of the new version is handed over.
    f.remote.put("site/data/raw/big.bin", b"new");
    let mut out = Vec::new();
    assert!(matches!(f.engine.read_range(&big.id, Some(&big.content_version), 0, 10, &mut out, None), Err(SyncError::Failed { .. })));
    assert!(out.is_empty());
    // Cancelled: stops.
    let cancel = Cancel::default();
    cancel.cancel();
    let mut out = Vec::new();
    assert_eq!(f.engine.read_range(&big.id, None, 0, 10, &mut out, Some(&cancel)).unwrap_err(), SyncError::Cancelled);
}

#[test]
fn creates_files_and_folders_and_keeps_both_when_the_name_was_taken() {
    let f = fixture();
    let pages = f.open("site/data/raw/pages");
    let made = f.engine.create(&pages.id, "new.txt", ItemKind::File, Some(&f.file("new", b"from the Mac")), None, None).unwrap();
    assert_eq!(made.path, "site/data/raw/pages/new.txt");
    assert_eq!(made.content_version, f.remote.version("site/data/raw/pages/new.txt").unwrap());
    assert_eq!(f.remote.bytes("site/data/raw/pages/new.txt").unwrap(), b"from the Mac");
    let folder = f.engine.create(&pages.id, "Trip", ItemKind::Folder, None, None, None).unwrap();
    assert_eq!(folder.kind, ItemKind::Folder);
    assert!(f.remote.exists("site/data/raw/pages/Trip"));
    // Someone made the same name meanwhile: the new file is kept as a conflict copy, theirs untouched.
    f.remote.put("site/data/raw/pages/race.txt", b"theirs");
    let ours = f.engine.create(&pages.id, "race.txt", ItemKind::File, Some(&f.file("race", b"ours")), None, None).unwrap();
    assert_eq!(ours.name, "race (conflict, Ana’s Mac).txt");
    assert_eq!(f.remote.bytes("site/data/raw/pages/race.txt").unwrap(), b"theirs");
    assert_eq!(f.remote.bytes("site/data/raw/pages/race (conflict, Ana’s Mac).txt").unwrap(), b"ours");
    // Our own writes come back through the log as what we already hold: nothing changes again.
    let anchor = f.engine.current_anchor().unwrap();
    f.engine.pull().unwrap();
    let changes = f.all_changes(&anchor);
    assert!(!changes.updated.iter().any(|i| i.id == made.id), "{:?}", changes.updated);
}

#[test]
fn modifies_from_the_version_the_edit_started_from_and_keeps_both_on_a_conflict() {
    let f = fixture();
    let a = f.open("site/data/raw/pages/a.txt");
    let edited = f.engine.modify(&a.id, Some(&a.content_version), &ItemChanges { contents: Some(f.file("a1", b"alpha, edited")), ..Default::default() }, None, None).unwrap();
    assert!(edited.conflict_copy.is_none());
    assert_eq!(edited.item.content_version, f.remote.version("site/data/raw/pages/a.txt").unwrap());
    // Someone else changes it; our edit (from the old version) loses the race: both kept.
    f.remote.put("site/data/raw/pages/a.txt", b"theirs");
    let raced = f.engine.modify(&a.id, Some(&edited.item.content_version), &ItemChanges { contents: Some(f.file("a2", b"ours")), ..Default::default() }, None, None).unwrap();
    assert_eq!(raced.item.id, a.id);
    assert_eq!(raced.item.content_version, f.remote.version("site/data/raw/pages/a.txt").unwrap(), "the OS downloads tavya's again");
    let copy = raced.conflict_copy.expect("kept beside it");
    assert_eq!(copy.name, "a (conflict, Ana’s Mac).txt");
    assert_eq!(f.remote.bytes("site/data/raw/pages/a.txt").unwrap(), b"theirs");
    assert_eq!(f.remote.bytes("site/data/raw/pages/a (conflict, Ana’s Mac).txt").unwrap(), b"ours");
    // A second conflict gets the next name.
    f.remote.put("site/data/raw/pages/a.txt", b"theirs again");
    let again = f.engine.modify(&a.id, Some(&raced.item.content_version), &ItemChanges { contents: Some(f.file("a3", b"ours again")), ..Default::default() }, None, None).unwrap();
    assert_eq!(again.conflict_copy.unwrap().name, "a (conflict, Ana’s Mac 2).txt");
    // Deleted on tavya meanwhile: the edit is written back where it was.
    f.remote.remove("site/data/raw/pages/a.txt");
    let back = f.engine.modify(&a.id, Some(&again.item.content_version), &ItemChanges { contents: Some(f.file("a4", b"keep me")), ..Default::default() }, None, None).unwrap();
    assert!(back.conflict_copy.is_none());
    assert_eq!(f.remote.bytes("site/data/raw/pages/a.txt").unwrap(), b"keep me");
}

#[test]
fn renames_and_moves_keep_the_id_and_a_taken_name_is_refused() {
    let f = fixture();
    let a = f.open("site/data/raw/pages/a.txt");
    let raw = f.at("site/data/raw");
    let moved = f.engine.modify(&a.id, None, &ItemChanges { name: Some("A.txt".into()), parent_id: Some(raw.id.clone()), ..Default::default() }, None, None).unwrap();
    assert_eq!((moved.item.id.as_str(), moved.item.path.as_str()), (a.id.as_str(), "site/data/raw/A.txt"));
    assert!(f.remote.exists("site/data/raw/A.txt"));
    f.remote.put("site/data/raw/taken.txt", b"t");
    f.engine.pull().unwrap();
    let error = f.engine.modify(&a.id, None, &ItemChanges { name: Some("taken.txt".into()), ..Default::default() }, None, None).unwrap_err();
    assert!(matches!(error, SyncError::NameTaken { .. }), "{error:?}");
    // A data folder itself can't be renamed (only in Settings).
    let error = f.engine.modify(&raw.id, None, &ItemChanges { name: Some("cooked".into()), ..Default::default() }, None, None).unwrap_err();
    assert!(matches!(error, SyncError::ReadOnly { .. }));
}

#[test]
fn its_own_changes_read_back_from_the_log_change_nothing() {
    // The log names every write, ours too, in order. Read back after later changes of ours, a row of ours would act on
    // what is no longer there: a file made then renamed would appear again at its first name, a rename would look like a
    // new item (downloaded again), a delete would take a new file of the same name. The engine knows its own rows.
    let f = fixture();
    let pages = f.open("site/data/raw/pages");
    let anchor = f.engine.current_anchor().unwrap();
    let made = f.engine.create(&pages.id, "new.txt", ItemKind::File, Some(&f.file("n", b"from the Mac")), None, None).unwrap();
    let renamed = f.engine.modify(&made.id, None, &ItemChanges { name: Some("renamed.txt".into()), ..Default::default() }, None, None).unwrap().item;
    assert_eq!(renamed.id, made.id);
    let gone = f.engine.create(&pages.id, "gone.txt", ItemKind::File, Some(&f.file("g", b"brief")), None, None).unwrap();
    f.engine.delete(&gone.id, None, false).unwrap();
    let again = f.engine.create(&pages.id, "gone.txt", ItemKind::File, Some(&f.file("g2", b"back")), None, None).unwrap();
    let folder = f.engine.create(&pages.id, "Trip", ItemKind::Folder, None, None, None).unwrap();
    let moved = f.engine.modify(&folder.id, None, &ItemChanges { name: Some("Trip 2026".into()), ..Default::default() }, None, None).unwrap().item;
    let before = f.all_changes(&anchor);
    f.engine.pull().unwrap();
    let after = f.all_changes(&anchor);
    // The same items, at the same places: nothing new, nothing gone that was not.
    assert_eq!(f.names(&pages.id), vec!["Trip 2026", "a.txt", "gone.txt", "renamed.txt"]);
    assert_eq!(f.at("site/data/raw/pages/renamed.txt").id, made.id);
    assert_eq!(f.at("site/data/raw/pages/gone.txt").id, again.id);
    assert_eq!(f.at("site/data/raw/pages/Trip 2026").id, moved.id);
    let ids = |page: &ChangePage| { let mut ids: Vec<String> = page.updated.iter().map(|i| i.id.clone()).collect(); ids.sort(); ids };
    assert_eq!(ids(&after), ids(&before), "pulling our own rows reports nothing new");
    assert_eq!(after.deleted, before.deleted);
    // Someone else's change in between still arrives.
    f.remote.put("site/data/raw/pages/theirs.txt", b"t");
    f.engine.pull().unwrap();
    assert!(f.names(&pages.id).contains(&"theirs.txt".to_string()));
}

#[test]
fn deletes_into_trash_unless_tavya_changed_it_since() {
    let f = fixture();
    let a = f.open("site/data/raw/pages/a.txt");
    f.remote.put("site/data/raw/pages/a.txt", b"changed elsewhere");
    let error = f.engine.delete(&a.id, Some(&a.content_version), false).unwrap_err();
    assert!(matches!(error, SyncError::DeletionRejected { .. }));
    assert!(f.remote.exists("site/data/raw/pages/a.txt"));
    let current = f.remote.version("site/data/raw/pages/a.txt").unwrap();
    f.engine.delete(&a.id, Some(&current), false).unwrap();
    assert!(!f.remote.exists("site/data/raw/pages/a.txt"));
    assert!(f.engine.item(&a.id).is_err());
    // A folder goes whole.
    let pages = f.at("site/data/raw/pages");
    f.engine.delete(&pages.id, None, true).unwrap();
    assert!(!f.remote.exists("site/data/raw/pages"));
    // Already gone: fine.
    f.engine.delete(&pages.id, None, true).unwrap();
}

#[test]
fn stop_reasons_are_clear_and_never_retried_in_a_loop() {
    let f = fixture();
    let a = f.open("site/data/raw/pages/a.txt");
    f.remote.fail_next_write(RemoteError::Quota("Not enough storage: the organization’s storage quota is used up.".into()));
    let error = f.engine.modify(&a.id, Some(&a.content_version), &ItemChanges { contents: Some(f.file("q", b"big")), ..Default::default() }, None, None).unwrap_err();
    assert_eq!(error, SyncError::QuotaFull { message: "Not enough storage: the organization’s storage quota is used up.".into() });
    assert_eq!((f.remote.calls("stage"), f.remote.calls("commit")), (1, 1), "one attempt: the OS decides when to try again");
    // Write access lost on tavya: a clear refusal, and the place is read again so the OS shows it read-only.
    f.remote.set_writable("raw", false);
    let error = f.engine.modify(&a.id, Some(&a.content_version), &ItemChanges { contents: Some(f.file("r", b"x")), ..Default::default() }, None, None).unwrap_err();
    assert!(matches!(error, SyncError::ReadOnly { .. }), "{error:?}");
    assert!(!f.at("site/data/raw/pages/a.txt").capabilities.write_contents);
    // Signed out (the token revoked): NotAuthenticated.
    f.remote.sign_out();
    assert_eq!(f.engine.pull().unwrap_err(), SyncError::NotAuthenticated);
}

#[test]
fn an_anchor_from_elsewhere_or_from_before_a_purge_is_expired() {
    let f = fixture();
    f.open("site/data/raw/pages");
    assert_eq!(f.engine.changes_since("other-epoch:0:0", 10).unwrap_err(), SyncError::AnchorExpired);
    assert_eq!(f.engine.changes_since("garbage", 10).unwrap_err(), SyncError::AnchorExpired);
    let anchor = f.engine.current_anchor().unwrap();
    assert!(f.engine.changes_since(&anchor, 10).is_ok());
    // The state survives a restart (a new process): same ids, same anchor epoch.
    let a = f.at("site/data/raw/pages/a.txt");
    let again = Engine::open(Box::new(f.remote.clone()), &f.dir.join("state.sqlite").to_string_lossy(), "Ana’s Mac").unwrap();
    assert_eq!(again.item_at("site/data/raw/pages/a.txt").unwrap().unwrap().id, a.id);
    assert!(again.changes_since(&anchor, 10).is_ok());
}

#[test]
fn applies_ten_thousand_log_rows_quickly() {
    let f = fixture();
    f.open("site/data/raw/pages");
    for n in 0..10_000 { f.remote.put(&format!("site/data/raw/pages/f{n:05}.txt"), b"x"); }
    let started = std::time::Instant::now();
    let pulled = f.engine.pull().unwrap();
    let took = started.elapsed();
    assert_eq!(pulled.applied, 10_000);
    eprintln!("applied 10,000 log rows in {took:?}");
    assert!(took.as_secs() < 30, "{took:?}");
}

// ── review of 2026-12-17: answers lost, downloads cut short, re-imports, deletes of what wasn't seen ─────────────

#[test]
fn a_write_whose_answer_was_lost_is_adopted_on_the_next_try_not_copied() {
    // The change was made but its answer never came: the OS tries again from the same version, tavya answers 409 (it
    // holds our bytes now). Same contents: ours, no "(conflict, …)" copy.
    let f = fixture();
    let a = f.open("site/data/raw/pages/a.txt");
    let edit = f.file("lost", b"alpha, saved once");
    f.remote.lose_next_reply();
    let lost = f.engine.modify(&a.id, Some(&a.content_version), &ItemChanges { contents: Some(edit.clone()), ..Default::default() }, None, None).unwrap_err();
    assert!(matches!(lost, SyncError::Offline { .. }), "{lost:?}");
    let again = f.engine.modify(&a.id, Some(&a.content_version), &ItemChanges { contents: Some(edit), ..Default::default() }, None, None).unwrap();
    assert!(again.conflict_copy.is_none(), "{:?}", again.conflict_copy);
    assert_eq!(again.item.content_version, f.remote.version("site/data/raw/pages/a.txt").unwrap());
    assert_eq!(f.remote.bytes("site/data/raw/pages/a.txt").unwrap(), b"alpha, saved once");
    assert!(!f.remote.exists("site/data/raw/pages/a (conflict, Ana’s Mac).txt"));
    // A new file the same way.
    let pages = f.at("site/data/raw/pages");
    let new = f.file("new", b"brand new");
    f.remote.lose_next_reply();
    assert!(f.engine.create(&pages.id, "new.txt", ItemKind::File, Some(&new), None, None).is_err());
    let made = f.engine.create(&pages.id, "new.txt", ItemKind::File, Some(&new), None, None).unwrap();
    assert_eq!(made.name, "new.txt");
    assert!(!f.remote.exists("site/data/raw/pages/new (conflict, Ana’s Mac).txt"));
    // A real conflict of the same size still keeps both.
    let current = f.at("site/data/raw/pages/a.txt");
    f.remote.put("site/data/raw/pages/a.txt", b"ALPHA, SAVED ONCE");
    let raced = f.engine.modify(&a.id, Some(&current.content_version), &ItemChanges { contents: Some(f.file("same-size-2", b"alpha, saved ONCE")), ..Default::default() }, None, None).unwrap();
    assert!(raced.conflict_copy.is_some());
    assert_eq!(f.remote.bytes("site/data/raw/pages/a.txt").unwrap(), b"ALPHA, SAVED ONCE");
}

#[test]
fn reimporting_adopts_tavyas_file_only_when_the_contents_are_the_same() {
    // After the system rebuilt its domain it hands back the files it had. One unchanged: the same item, nothing sent.
    // One edited here and never uploaded (even of the same size): both kept, tavya's untouched.
    let f = fixture();
    let a = f.open("site/data/raw/pages/a.txt");
    let pages = f.at("site/data/raw/pages");
    let stages = f.remote.calls("stage");
    let same = f.engine.create(&pages.id, "a.txt", ItemKind::File, Some(&f.file("same", b"alpha")), None, None).unwrap();
    assert_eq!((same.id.as_str(), same.content_version.as_str()), (a.id.as_str(), a.content_version.as_str()));
    assert_eq!(f.remote.calls("stage"), stages, "unchanged: nothing uploaded");
    let edited = f.engine.create(&pages.id, "a.txt", ItemKind::File, Some(&f.file("edited", b"ALPHA")), None, None).unwrap();
    assert_eq!(edited.name, "a (conflict, Ana’s Mac).txt");
    assert_eq!(f.remote.bytes("site/data/raw/pages/a.txt").unwrap(), b"alpha");
    assert_eq!(f.remote.bytes("site/data/raw/pages/a (conflict, Ana’s Mac).txt").unwrap(), b"ALPHA");
    // A folder: the same folder.
    let folder = f.engine.create(&f.at("site/data/raw").id, "pages", ItemKind::Folder, None, None, None).unwrap();
    assert_eq!(folder.id, pages.id);
}

#[test]
fn a_download_cut_short_is_never_taken_for_the_whole_file() {
    let f = fixture();
    let big = f.open("site/data/raw/big.bin");
    let out = f.dir.join("short.out");
    f.remote.end_next_download_after(1_000);
    f.engine.fetch(&big.id, &out.to_string_lossy(), None, None).unwrap();
    assert_eq!(std::fs::read(&out).unwrap(), f.remote.bytes("site/data/raw/big.bin").unwrap(), "resumed to its end");
}

#[test]
fn deleting_a_folder_keeps_what_the_person_had_not_seen() {
    let f = fixture();
    let pages = f.open("site/data/raw/pages");
    let anchor = f.engine.current_anchor().unwrap();
    // Added on tavya after Finder last heard: the delete is refused (the OS brings the folder back with it).
    f.remote.put("site/data/raw/pages/added.txt", b"added since");
    let error = f.engine.delete(&pages.id, None, true).unwrap_err();
    assert!(matches!(error, SyncError::DeletionRejected { .. }), "{error:?}");
    assert!(f.remote.exists("site/data/raw/pages/added.txt"));
    // The engine has it now, but the OS has not been told: still refused.
    assert!(matches!(f.engine.delete(&pages.id, None, true).unwrap_err(), SyncError::DeletionRejected { .. }));
    // Once the OS heard of it, the person's delete takes the folder (into tavya's Trash).
    f.all_changes(&anchor);
    f.engine.delete(&pages.id, None, true).unwrap();
    assert!(!f.remote.exists("site/data/raw/pages"));
    // A folder Finder never opened goes whole: the person deleted it as they saw it.
    f.remote.put("site/data/raw/closed/inside.txt", b"never listed");
    f.engine.pull().unwrap();
    let raw = f.at("site/data/raw");
    f.names(&raw.id);
    f.engine.delete(&f.at("site/data/raw/closed").id, None, true).unwrap();
    assert!(!f.remote.exists("site/data/raw/closed"));
    // A file changed since the version the OS deletes: refused by tavya itself (no check-then-delete gap).
    let big = f.at("site/data/raw/big.bin");
    f.remote.put("site/data/raw/big.bin", b"changed");
    let stats = f.remote.calls("stat");
    assert!(matches!(f.engine.delete(&big.id, Some(&big.content_version), false).unwrap_err(), SyncError::DeletionRejected { .. }));
    assert_eq!(f.remote.calls("stat"), stats, "tavya checked the version itself");
    assert!(f.remote.exists("site/data/raw/big.bin"));
}

#[test]
fn a_move_into_a_folder_the_os_never_opened_takes_the_item_out_of_view() {
    let f = fixture();
    let a = f.open("site/data/raw/pages/a.txt");
    f.remote.mkdir("site/data/raw/closed");
    f.engine.pull().unwrap();
    let anchor = f.engine.current_anchor().unwrap();
    f.remote.rename("site/data/raw/pages/a.txt", "site/data/raw/closed/a.txt");
    f.engine.pull().unwrap();
    let changes = f.all_changes(&anchor);
    assert!(changes.deleted.contains(&a.id), "gone from pages for the OS: {changes:?}");
    assert!(!changes.updated.iter().any(|i| i.id == a.id));
    // Opened later: there, with its id.
    assert_eq!(f.names(&f.at("site/data/raw/closed").id), vec!["a.txt"]);
}

#[test]
fn a_file_kept_as_data_on_its_own_shows_as_a_file() {
    let f = fixture();
    f.remote.add_file_place("model", "site/model.bin", b"weights", true);
    f.engine.pull().unwrap();
    assert_eq!(f.names(&f.open("site").id), vec!["data", "model.bin"]);
    let model = f.at("site/model.bin");
    assert_eq!((model.kind, model.size), (ItemKind::File, 7));
    assert_eq!(model.content_version, f.remote.version("site/model.bin").unwrap());
    assert!(model.capabilities.write_contents && !model.capabilities.rename && !model.capabilities.delete);
    let out = f.dir.join("model.out");
    f.engine.fetch(&model.id, &out.to_string_lossy(), None, None).unwrap();
    assert_eq!(std::fs::read(&out).unwrap(), b"weights");
}

#[test]
fn saves_go_on_while_a_pull_lists_folders_again() {
    // Listing a big folder again can take seconds; a save must not wait for it, and the listing (read before the save)
    // must not undo it here: neither write the file back to what the listing said nor take a new file for gone.
    let f = fixture();
    let a = f.open("site/data/raw/pages/a.txt");
    let pages = f.at("site/data/raw/pages");
    f.open("site/data/raw");
    f.remote.expire_cursors();
    f.remote.slow_lists(std::time::Duration::from_millis(400));
    let lists = f.remote.calls("list");
    std::thread::scope(|scope| {
        let pulling = scope.spawn(|| f.engine.pull().unwrap());
        // The relist reads the top level, site/data/raw, then pages: the third listing has read pages when it is counted.
        while f.remote.calls("list") < lists + 3 { std::thread::yield_now(); }
        let started = std::time::Instant::now();
        f.engine.modify(&a.id, Some(&a.content_version), &ItemChanges { contents: Some(f.file("during", b"saved during a relist")), ..Default::default() }, None, None).unwrap();
        f.engine.create(&pages.id, "new.txt", ItemKind::File, Some(&f.file("new", b"made during a relist")), None, None).unwrap();
        assert!(started.elapsed() < std::time::Duration::from_millis(300), "the saves waited {:?}", started.elapsed());
        assert!(!pulling.is_finished(), "still listing");
        pulling.join().unwrap();
    });
    f.remote.slow_lists(std::time::Duration::ZERO);
    assert_eq!(f.remote.bytes("site/data/raw/pages/a.txt").unwrap(), b"saved during a relist");
    // Here too: the version saved, and the new file, as tavya has them.
    assert_eq!(f.at("site/data/raw/pages/a.txt").content_version, f.remote.version("site/data/raw/pages/a.txt").unwrap());
    let new = f.engine.item_at("site/data/raw/pages/new.txt").unwrap().expect("not taken for gone");
    assert_eq!(new.content_version, f.remote.version("site/data/raw/pages/new.txt").unwrap());
    // And nothing undone reaches the OS on the next read of the log.
    let anchor = f.engine.current_anchor().unwrap();
    assert_eq!(f.engine.pull().unwrap().relisted, 0);
    let changes = f.all_changes(&anchor);
    assert!(changes.deleted.is_empty() && changes.updated.is_empty(), "{changes:?}");
    assert_eq!(f.names(&pages.id), vec!["a.txt", "new.txt"]);
}

#[test]
fn a_listing_read_before_a_move_or_delete_here_does_not_bring_it_back() {
    let f = fixture();
    let a = f.open("site/data/raw/pages/a.txt");
    let pages = f.at("site/data/raw/pages");
    f.remote.put("site/data/raw/pages/b.txt", b"bee");
    f.engine.pull().unwrap();
    let b = f.at("site/data/raw/pages/b.txt");
    f.remote.slow_lists(std::time::Duration::from_millis(300));
    let lists = f.remote.calls("list");
    std::thread::scope(|scope| {
        // Finder lists pages again (its listing read before the changes below), while the person renames one file and deletes another.
        let listing = scope.spawn(|| f.engine.enumerate(&pages.id, None).unwrap());
        while f.remote.calls("list") == lists { std::thread::yield_now(); }
        f.engine.modify(&a.id, None, &ItemChanges { name: Some("renamed.txt".into()), ..Default::default() }, None, None).unwrap();
        f.engine.delete(&b.id, Some(&b.content_version), false).unwrap();
        listing.join().unwrap();
    });
    f.remote.slow_lists(std::time::Duration::ZERO);
    assert!(f.engine.item_at("site/data/raw/pages/a.txt").unwrap().is_none(), "the old name is not back");
    assert!(f.engine.item_at("site/data/raw/pages/b.txt").unwrap().is_none(), "the deleted file is not back");
    assert_eq!(f.at("site/data/raw/pages/renamed.txt").id, a.id);
}

#[test]
fn a_folder_delete_is_refused_by_tavya_when_something_lands_inside_after_the_log_was_read() {
    let f = fixture();
    let pages = f.open("site/data/raw/pages");
    // Someone adds a file between the engine's read of the log and its delete: tavya refuses (nothing goes to Trash unseen).
    f.remote.put_before_next_commit("site/data/raw/pages/late.txt", b"late");
    assert!(matches!(f.engine.delete(&pages.id, None, true).unwrap_err(), SyncError::DeletionRejected { .. }));
    assert!(f.remote.exists("site/data/raw/pages/late.txt") && f.remote.exists("site/data/raw/pages/a.txt"));
    // The OS is told to read what changed, so it brings the folder back with the new file.
    let anchor = f.engine.current_anchor().unwrap();
    assert!(f.engine.pull().unwrap().changed);
    let changes = f.all_changes(&anchor);
    assert!(changes.updated.iter().any(|item| item.path == "site/data/raw/pages/late.txt"), "{changes:?}");
    // Changes elsewhere don't hold it back.
    f.remote.put_before_next_commit("notes.txt", b"elsewhere");
    f.engine.delete(&pages.id, None, true).unwrap();
    assert!(!f.remote.exists("site/data/raw/pages"));
}

#[test]
fn a_refused_folder_delete_has_the_os_read_what_it_had_not_shown() {
    let f = fixture();
    let pages = f.open("site/data/raw/pages");
    assert!(!f.engine.pull().unwrap().changed);
    f.remote.put("site/data/raw/pages/added.txt", b"added since");
    // The delete reads the log itself (and finds the new file): refused. Nothing new is left to read, yet the next pull
    // says "changed", so the OS layer signals and Finder brings the folder back with the file (even with the app closed).
    assert!(matches!(f.engine.delete(&pages.id, None, true).unwrap_err(), SyncError::DeletionRejected { .. }));
    assert!(f.engine.pull().unwrap().changed);
    assert!(!f.engine.pull().unwrap().changed, "said once");
}

#[test]
fn someones_newer_change_is_applied_even_before_ours_is_read_back() {
    let f = fixture();
    let a = f.open("site/data/raw/pages/a.txt");
    // Our save, whose rows this client is not (yet) shown; someone's save after it, in the log after ours.
    f.remote.hide_next_commit_rows();
    f.engine.modify(&a.id, Some(&a.content_version), &ItemChanges { contents: Some(f.file("ours", b"ours")), ..Default::default() }, None, None).unwrap();
    let theirs = f.remote.put("site/data/raw/pages/a.txt", b"theirs, later");
    f.engine.pull().unwrap();
    // Theirs is newer than ours (the log says where each sits): here it is theirs, not ours kept until a relist.
    assert_eq!(f.at("site/data/raw/pages/a.txt").content_version, theirs);
}

#[test]
fn someones_change_read_after_a_later_change_of_ours_lands_where_ours_left_it() {
    let f = fixture();
    let a = f.open("site/data/raw/pages/a.txt");
    let pages = f.at("site/data/raw/pages");
    // Changed on tavya, then deleted here (as the version tavya had) before the log was read: it stays deleted.
    f.remote.put("site/data/raw/pages/a.txt", b"theirs");
    f.engine.delete(&a.id, Some(&f.remote.version("site/data/raw/pages/a.txt").unwrap()), false).unwrap();
    f.engine.pull().unwrap();
    assert!(f.engine.item_at("site/data/raw/pages/a.txt").unwrap().is_none(), "no phantom");
    // Added inside a folder on tavya, then the folder moved here before the log was read: it is inside the moved folder.
    f.remote.put("site/data/raw/pages/added.txt", b"added");
    let moved = f.engine.modify(&pages.id, None, &ItemChanges { name: Some("archive".into()), ..Default::default() }, None, None).unwrap().item;
    f.engine.pull().unwrap();
    assert_eq!(moved.id, pages.id);
    assert!(f.engine.item_at("site/data/raw/pages/added.txt").unwrap().is_none());
    assert_eq!(f.at("site/data/raw/archive/added.txt").path, "site/data/raw/archive/added.txt");
    assert_eq!(f.names(&pages.id), vec!["added.txt"]);
    // Rows after ours are newer: applied as they come.
    f.remote.put("site/data/raw/archive/later.txt", b"later");
    f.engine.pull().unwrap();
    assert!(f.engine.item_at("site/data/raw/archive/later.txt").unwrap().is_some());
}
