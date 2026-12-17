//! What the engine asks of tavya: Files' own HTTP API (wiki features/project-files), never a
//! second path to the bytes. `Http` (http.rs) speaks it; `memory::MemoryRemote` is a stand-in
//! for tests. Paths are Files paths.

use std::io::Write;
use std::path::Path;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntryKind { File, Folder, Other }

/// One entry of a folder (`GET …/files?path=&versions=1&limit=&after=`).
#[derive(Clone, Debug, PartialEq)]
pub struct RemoteEntry {
    pub name: String,
    pub kind: EntryKind,
    pub size: u64,
    /// Epoch ms, when known.
    pub modified: i64,
    /// A file's version (its content identity).
    pub version: Option<String>,
    /// What mounts here: `repository`, `wiki`, `data`.
    pub mount: Option<String>,
}

/// One page of a folder, by name in code-point order; `next` while more remain.
#[derive(Clone, Debug, Default)]
pub struct Listing { pub entries: Vec<RemoteEntry>, pub next: Option<String> }

/// A place of the project (`GET …/files/sync`).
#[derive(Clone, Debug, PartialEq)]
pub struct Place {
    pub place: String,
    /// Its Files path.
    pub path: String,
    /// `data`, `repository` or `wiki`.
    pub kind: String,
    /// Data: `directory` (a folder of files) or `file` (one file, at `path`).
    pub shape: Option<String>,
    pub version: Option<String>,
    /// Data: whether the log holds its current version's rows (false: re-list it).
    pub logged: Option<bool>,
    pub writable: bool,
}

/// One row of the activity log, by Files path.
#[derive(Clone, Debug, PartialEq)]
pub struct Change {
    pub place: String,
    pub path: String,
    /// `add`, `change`, `delete`, `move`.
    pub op: String,
    pub from_path: Option<String>,
    /// `file`, `folder`, `link`.
    pub kind: String,
    pub version: String,
    pub content_id: Option<String>,
    pub size: Option<u64>,
    pub at: i64,
    /// Its place in the log's order (a change's answer says its own: `Committed::seqs`); None from a server before it.
    pub seq: Option<u64>,
}

#[derive(Clone, Debug, Default)]
pub struct Feed { pub cursor: String, pub more: bool, pub places: Vec<Place>, pub changes: Vec<Change> }

/// What a write expects to find at its path.
#[derive(Clone, Debug, PartialEq)]
pub enum Expect {
    /// Nothing there yet (a new file).
    Absent,
    /// This version (the one the edit started from).
    Version(String),
}

/// A finished download: the version read (files/raw's ETag) and the file's whole size.
#[derive(Clone, Debug)]
pub struct Downloaded { pub version: Option<String>, pub size: u64 }

#[derive(Clone, Debug, PartialEq)]
pub enum RemoteError {
    /// 401: the token is gone or revoked.
    Unauthorized,
    /// 403: no right to do this (write access lost).
    Forbidden(String),
    /// 404: nothing there (or nothing this token may see).
    NotFound(String),
    /// 409: changed since, or the name is taken.
    Conflict(String),
    /// 507: the organization's storage is full.
    Quota(String),
    /// 410: the server's log does not reach the cursor.
    CursorExpired,
    /// No answer (offline, timeout, 5xx).
    Unavailable(String),
    /// Any other refusal.
    Refused(u16, String),
    Cancelled,
}

impl std::fmt::Display for RemoteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RemoteError::Unauthorized => write!(f, "Signed out of tavya"),
            RemoteError::Forbidden(m) | RemoteError::NotFound(m) | RemoteError::Conflict(m) | RemoteError::Quota(m)
            | RemoteError::Unavailable(m) => write!(f, "{m}"),
            RemoteError::CursorExpired => write!(f, "The server's log no longer reaches this cursor"),
            RemoteError::Refused(status, m) => write!(f, "{m} ({status})"),
            RemoteError::Cancelled => write!(f, "Cancelled"),
        }
    }
}

/// Reports bytes done; says whether to stop.
pub trait Transfer {
    fn progress(&mut self, done: u64, total: u64);
    fn cancelled(&self) -> bool;
    /// A download's answer arrived: the version it is of (so a resumed download asks for that one).
    fn started(&mut self, _version: Option<&str>) {}
}

pub trait Remote: Send + Sync {
    /// The log after `cursor` (none: where it stands now), and the project's places.
    fn feed(&self, cursor: Option<&str>, limit: u32) -> Result<Feed, RemoteError>;
    /// One page of a folder.
    fn list(&self, path: &str, after: Option<&str>, limit: u32) -> Result<Listing, RemoteError>;
    /// A file or folder's facts; None when nothing is there.
    fn stat(&self, path: &str) -> Result<Option<RemoteEntry>, RemoteError>;
    /// Bytes `offset`.. (`length` of them, or to the end) into `out`; of version `expect` when given (else Conflict).
    fn download(&self, path: &str, offset: u64, length: Option<u64>, expect: Option<&str>, out: &mut dyn Write, transfer: &mut dyn Transfer)
        -> Result<Downloaded, RemoteError>;
    /// A file's new content from `source`, uploaded (resumably when big) but not yet written anywhere: `commit` writes it.
    fn stage(&self, path: &str, source: &Path, transfer: &mut dyn Transfer) -> Result<Staged, RemoteError>;
    /// One change, logged as a sync client's (`via: sync`). Short: the bytes were staged before.
    fn commit(&self, op: Op) -> Result<Committed, RemoteError>;
}

/// Bytes staged on tavya for a write: an upload's handle, and whether a refused write leaves it for another try (a
/// resumable upload does; a one-request upload is gone after any answer).
#[derive(Clone, Debug, PartialEq)]
pub struct Staged { pub id: String, pub reusable: bool }

/// One change to tavya's Files.
#[derive(Clone, Debug, PartialEq)]
pub enum Op {
    Write { path: String, staged: Staged, expect: Expect },
    Mkdir { path: String },
    /// Into tavya's Trash; a file only if it is still version `expect` (what the person saw), a folder only if nothing at
    /// or under it was logged after the cursor `seen` (the log the engine read before deciding); else Conflict.
    Delete { path: String, expect: Option<String>, seen: Option<String> },
    Move { from: String, to: String },
}

impl Op {
    /// The paths the change names (whose log rows are the change's own), and what it did at each.
    pub fn paths(&self) -> Vec<crate::db::OwnPath> {
        use crate::db::OwnPath;
        let one = |path: &String, op| vec![OwnPath { path: path.clone(), op, dest: None }];
        match self {
            Op::Write { path, .. } => one(path, "write"),
            Op::Mkdir { path } => one(path, "mkdir"),
            Op::Delete { path, .. } => one(path, "delete"),
            Op::Move { from, to } => vec![OwnPath { path: from.clone(), op: "move", dest: Some(to.clone()) }, OwnPath { path: to.clone(), op: "moved", dest: None }],
        }
    }
}

/// What a change made: a written file's version (when the server says), each data place's version it made (place
/// id → version), which the log's rows of this change carry, and where those rows sit in the log (place id → seq).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Committed { pub version: Option<String>, pub revisions: Vec<(String, String)>, pub seqs: Vec<(String, u64)> }
