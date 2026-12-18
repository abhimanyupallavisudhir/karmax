//! What the engine hands an OS layer (exported to Swift through UniFFI; Windows' layer later).

use crate::remote::RemoteError;

#[derive(uniffi::Enum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum ItemKind { File, Folder }

/// What may be done to an item (the OS shows and enforces it: Finder greys out what isn't allowed).
#[derive(uniffi::Record, Clone, Debug, PartialEq, Eq, Default)]
pub struct Capabilities {
    pub read: bool,
    pub write_contents: bool,
    pub add_children: bool,
    pub rename: bool,
    pub reparent: bool,
    pub delete: bool,
}

/// A file or folder of the project's Files, by the engine's stable id.
#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct Item {
    /// `root`, or `i<n>`: kept across renames and moves.
    pub id: String,
    /// The folder holding it (`root` for the top level; `root` for root itself).
    pub parent_id: String,
    pub name: String,
    pub kind: ItemKind,
    pub size: u64,
    /// Epoch ms.
    pub modified_ms: i64,
    /// Its content's version (tavya's content identity); empty for folders and for files not known yet.
    pub content_version: String,
    /// Changes whenever its name, folder or capabilities do.
    pub metadata_version: String,
    pub capabilities: Capabilities,
    /// Its Files path (for display and diagnostics; the id is what identifies it).
    pub path: String,
}

/// One page of a folder's items; `next_page` while more remain.
#[derive(uniffi::Record, Clone, Debug)]
pub struct ItemPage { pub items: Vec<Item>, pub next_page: Option<String> }

/// What changed since an anchor (the OS's sync anchor), in order.
#[derive(uniffi::Record, Clone, Debug)]
pub struct ChangePage {
    pub updated: Vec<Item>,
    pub deleted: Vec<String>,
    pub anchor: String,
    pub more: bool,
}

/// After a pull: whether anything an OS knows about changed (then it should ask for changes).
#[derive(uniffi::Record, Clone, Debug, Default)]
pub struct PullResult {
    pub changed: bool,
    /// Rows of the log applied.
    pub applied: u64,
    /// Folders listed again (a version the log has no rows for, a folded change, an expired cursor).
    pub relisted: u64,
}

/// A change to an item the OS made (Finder: a rename, a move, new contents).
#[derive(uniffi::Record, Clone, Debug, Default)]
pub struct ItemChanges {
    pub name: Option<String>,
    pub parent_id: Option<String>,
    /// A local file holding the new contents.
    pub contents: Option<String>,
}

#[derive(uniffi::Record, Clone, Debug)]
pub struct Modified {
    pub item: Item,
    /// The edit lost a race: tavya's version stays at the item, the edit was kept beside it as this copy.
    pub conflict_copy: Option<Item>,
}

/// Why the engine stopped: each one an OS layer turns into its own error, with the message for a person.
#[derive(uniffi::Error, thiserror::Error, Clone, Debug, PartialEq)]
pub enum SyncError {
    #[error("{message}")]
    NotFound { message: String },
    /// A name already taken (a rename or move onto an existing item).
    #[error("{message}")]
    NameTaken { message: String },
    /// A delete that would lose a change made elsewhere since.
    #[error("{message}")]
    DeletionRejected { message: String },
    #[error("{message}")]
    QuotaFull { message: String },
    /// No right to change this any more (or never had).
    #[error("{message}")]
    ReadOnly { message: String },
    #[error("Sign in to tavya again to keep this folder in sync.")]
    NotAuthenticated,
    #[error("{message}")]
    Offline { message: String },
    #[error("Cancelled")]
    Cancelled,
    /// The OS's anchor is from before what the engine still knows: enumerate again.
    #[error("Out of date: enumerate again")]
    AnchorExpired,
    #[error("{message}")]
    Failed { message: String },
}

impl From<RemoteError> for SyncError {
    fn from(error: RemoteError) -> Self {
        match error {
            RemoteError::Unauthorized => SyncError::NotAuthenticated,
            RemoteError::Forbidden(m) => SyncError::ReadOnly { message: if m.is_empty() { "You can’t change files here any more.".into() } else { m } },
            RemoteError::NotFound(m) => SyncError::NotFound { message: m },
            RemoteError::Conflict(m) => SyncError::NameTaken { message: m },
            RemoteError::Quota(m) => SyncError::QuotaFull { message: if m.is_empty() { "Your organization’s tavya storage is full.".into() } else { m } },
            RemoteError::CursorExpired => SyncError::AnchorExpired,
            RemoteError::Unavailable(m) => SyncError::Offline { message: m },
            RemoteError::Refused(status, m) => SyncError::Failed { message: format!("{m} ({status})") },
            RemoteError::Cancelled => SyncError::Cancelled,
        }
    }
}

impl From<rusqlite::Error> for SyncError {
    fn from(error: rusqlite::Error) -> Self { SyncError::Failed { message: format!("sync state: {error}") } }
}

impl From<std::io::Error> for SyncError {
    fn from(error: std::io::Error) -> Self { SyncError::Failed { message: format!("local file: {error}") } }
}
