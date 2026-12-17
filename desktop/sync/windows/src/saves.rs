//! An app's save is often not a write: Word renames the document away (`~WRL0001.tmp`) and moves a new file into its
//! place; others delete it and rename a temporary file over it. Cloud Files reports the first step as a rename or a
//! delete, and the new file as a plain file the layer never placed. Taken literally, tavya would see the document
//! renamed or deleted and a new file of the same name, losing its identity, history and shares.
//!
//! So a placeholder renamed to a temporary name, or deleted, is first held here as "displaced" at its path for a few
//! seconds. A new file appearing at that path in that time is the same item's new contents (uploaded with `expect` =
//! the version it had, so a change made on tavya meanwhile still becomes a conflict copy). A delete still held when
//! the time is up is sent to tavya's Trash then; one tavya refuses comes back as a placeholder.

use crate::names;
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// How long a displaced item waits for its replacement.
pub const HOLD: Duration = Duration::from_secs(4);

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Why {
    /// Deleted here: goes to tavya's Trash unless replaced.
    Deleted,
    /// Renamed to an app's temporary name: tavya keeps it as it is unless replaced.
    Parked { at: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Displaced { pub id: String, pub version: String, pub why: Why, pub since: Instant }

#[derive(Default)]
pub struct Saves { held: HashMap<String, Displaced> }

impl Saves {
    pub fn new() -> Saves { Saves::default() }

    /// The item that was at `path` (a Files path) left it this way.
    pub fn displace(&mut self, path: &str, id: &str, version: &str, why: Why, now: Instant) {
        self.held.insert(names::fold(path), Displaced { id: id.into(), version: version.into(), why, since: now });
    }

    /// A new file at `path`: the item it replaces, if one was displaced from there.
    pub fn replace(&mut self, path: &str) -> Option<Displaced> { self.held.remove(&names::fold(path)) }

    /// A held item whose placeholder was itself deleted (Word removing `~WRL0001.tmp` after its save): still held, so
    /// nothing reaches tavya; `true` when it was one of these.
    pub fn is_parked_at(&self, temporary: &str) -> bool {
        let folded = names::fold(temporary);
        self.held.values().any(|d| matches!(&d.why, Why::Parked { at } if names::fold(at) == folded))
    }

    /// Deletes no new file replaced in time: (path, item) to send to tavya's Trash now. Parked items that were not
    /// replaced are let go (tavya keeps them as they were).
    pub fn due(&mut self, now: Instant) -> Vec<(String, Displaced)> {
        let expired: Vec<String> = self.held.iter().filter(|(_, d)| now.duration_since(d.since) >= HOLD).map(|(p, _)| p.clone()).collect();
        let mut out = Vec::new();
        for path in expired {
            if let Some(d) = self.held.remove(&path) { if d.why == Why::Deleted { out.push((path, d)); } }
        }
        out
    }

    /// Deletes held under `folder` (its own delete takes them, as one).
    pub fn take_within(&mut self, folder: &str) -> Vec<Displaced> {
        let prefix = format!("{}/", names::fold(folder));
        let inside: Vec<String> = self.held.keys().filter(|p| p.starts_with(&prefix)).cloned().collect();
        inside.into_iter().filter_map(|p| self.held.remove(&p)).collect()
    }

    pub fn is_empty(&self) -> bool { self.held.is_empty() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_word_save_is_an_edit_of_the_same_item() {
        let mut saves = Saves::new();
        let t0 = Instant::now();
        // Word: report.docx → ~WRL0001.tmp (parked), then its new file moves to report.docx, then the temporary goes.
        saves.displace("Docs/report.docx", "i9", "v1", Why::Parked { at: "Docs/~WRL0001.tmp".into() }, t0);
        assert!(saves.is_parked_at("docs/~wrl0001.tmp"));
        let replaced = saves.replace("docs/Report.docx").unwrap();
        assert_eq!((replaced.id.as_str(), replaced.version.as_str()), ("i9", "v1"));
        assert!(saves.due(t0 + HOLD).is_empty());
    }

    #[test]
    fn a_delete_then_a_new_file_is_an_edit_and_a_delete_alone_goes_to_trash() {
        let mut saves = Saves::new();
        let t0 = Instant::now();
        saves.displace("a.txt", "i1", "v1", Why::Deleted, t0);
        saves.displace("b.txt", "i2", "v1", Why::Deleted, t0);
        assert_eq!(saves.replace("a.txt").unwrap().id, "i1");
        assert!(saves.due(t0 + Duration::from_secs(1)).is_empty(), "held a little while");
        let due = saves.due(t0 + HOLD);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].1.id, "i2");
        assert!(saves.is_empty());
    }

    #[test]
    fn a_parked_item_not_replaced_is_let_go_and_a_folder_delete_takes_what_is_inside() {
        let mut saves = Saves::new();
        let t0 = Instant::now();
        saves.displace("x.docx", "i3", "v1", Why::Parked { at: "~x.tmp".into() }, t0);
        saves.displace("dir/a.txt", "i4", "v1", Why::Deleted, t0);
        saves.displace("dir/sub/b.txt", "i5", "v1", Why::Deleted, t0);
        saves.displace("directory.txt", "i6", "v1", Why::Deleted, t0);
        assert_eq!(saves.take_within("DIR").len(), 2);
        let due = saves.due(t0 + HOLD);
        assert_eq!(due.iter().map(|(_, d)| d.id.as_str()).collect::<Vec<_>>(), vec!["i6"]);
    }
}
