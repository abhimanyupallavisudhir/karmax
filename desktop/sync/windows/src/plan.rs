//! The engine's changes (`changes_since`: items updated, ids gone, in the log's order) as changes to this PC's
//! placeholders, one at a time against the layer's index (each applied before the next is planned, so a folder's move
//! carries what is inside it). Only the decision lives here; `win` carries it out.

use crate::index::Placed;
use crate::names;
use tavya_sync::{Item, ItemKind};

#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    /// A placeholder for it in its folder, if that folder is here and already listed (else listing it will).
    Create { item: Item },
    /// What is at `from` moves to the item's path (a rename or a move on tavya: nothing is downloaded again), and takes
    /// its new contents when `contents_changed`.
    Move { from: String, item: Item, contents_changed: bool },
    /// New contents on tavya: the placeholder takes the new version (freed; downloaded again when opened, at once when
    /// it is kept on this device).
    Update { item: Item },
    /// Gone from tavya, or no longer something this PC can hold (a name Windows refuses).
    Remove { path: String, id: String },
    Nothing,
}

/// Every segment of a Files path is a name Windows takes.
pub fn representable(path: &str) -> bool { path.split('/').all(names::valid_local) }

/// What an updated item means here, given what the layer placed for it.
pub fn for_update(item: &Item, placed: Option<&Placed>) -> Action {
    if item.id == "root" { return Action::Nothing; }
    if !representable(&item.path) {
        return match placed { Some(p) => Action::Remove { path: p.path.clone(), id: item.id.clone() }, None => Action::Nothing };
    }
    let Some(placed) = placed else { return Action::Create { item: item.clone() } };
    let contents_changed = item.kind == ItemKind::File && placed.version != item.content_version;
    if placed.path != item.path { return Action::Move { from: placed.path.clone(), item: item.clone(), contents_changed }; }
    if contents_changed { Action::Update { item: item.clone() } } else { Action::Nothing }
}

/// What a deleted id means here.
pub fn for_delete(id: &str, placed: Option<&Placed>) -> Action {
    match placed { Some(p) => Action::Remove { path: p.path.clone(), id: id.to_string() }, None => Action::Nothing }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tavya_sync::Capabilities;

    fn item(id: &str, path: &str, kind: ItemKind, version: &str) -> Item {
        Item { id: id.into(), parent_id: "root".into(), name: path.rsplit('/').next().unwrap().into(), kind, size: 1, modified_ms: 0,
            content_version: version.into(), metadata_version: "1".into(), capabilities: Capabilities::default(), path: path.into() }
    }
    fn placed(id: &str, path: &str, version: &str) -> Placed { Placed { id: id.into(), path: path.into(), folder: version.is_empty(), version: version.into() } }

    #[test]
    fn new_items_are_created_and_known_ones_follow_tavya() {
        let file = item("i2", "docs/a.txt", ItemKind::File, "v2");
        assert_eq!(for_update(&file, None), Action::Create { item: file.clone() });
        assert_eq!(for_update(&file, Some(&placed("i2", "docs/a.txt", "v2"))), Action::Nothing);
        assert_eq!(for_update(&file, Some(&placed("i2", "docs/a.txt", "v1"))), Action::Update { item: file.clone() });
        assert_eq!(for_update(&file, Some(&placed("i2", "old/a.txt", "v2"))), Action::Move { from: "old/a.txt".into(), item: file.clone(), contents_changed: false });
        assert_eq!(for_update(&file, Some(&placed("i2", "old/b.txt", "v1"))), Action::Move { from: "old/b.txt".into(), item: file.clone(), contents_changed: true });
        let folder = item("i1", "docs", ItemKind::Folder, "");
        assert_eq!(for_update(&folder, Some(&placed("i1", "docs", ""))), Action::Nothing);
        assert_eq!(for_update(&item("root", "", ItemKind::Folder, ""), None), Action::Nothing);
    }

    #[test]
    fn names_windows_refuses_stay_on_tavya() {
        let odd = item("i3", "docs/what?.txt", ItemKind::File, "v1");
        assert_eq!(for_update(&odd, None), Action::Nothing);
        // Renamed on tavya to a name Windows can't hold: it leaves this PC (it stays in Files).
        assert_eq!(for_update(&odd, Some(&placed("i3", "docs/what.txt", "v1"))), Action::Remove { path: "docs/what.txt".into(), id: "i3".into() });
        assert_eq!(for_update(&item("i4", "aux/x.txt", ItemKind::File, "v1"), None), Action::Nothing);
    }

    #[test]
    fn deletes_remove_what_was_placed() {
        assert_eq!(for_delete("i2", Some(&placed("i2", "a.txt", "v1"))), Action::Remove { path: "a.txt".into(), id: "i2".into() });
        assert_eq!(for_delete("i2", None), Action::Nothing);
    }
}
