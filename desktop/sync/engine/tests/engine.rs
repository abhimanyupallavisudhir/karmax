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
