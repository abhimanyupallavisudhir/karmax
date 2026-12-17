//! tavya's portable sync engine (wiki planned/files-drive § Phase 4 design, P4-2, "Sync engine
//! boundary"). An OS layer — the macOS File Provider extension (desktop/macos) and Windows' Cloud
//! Files provider (desktop/sync/windows) — owns placeholders, downloads on open, eviction and "keep downloaded"; it calls
//! `SyncEngine` for items, contents and changes, and turns `SyncError`s into its own errors.
//!
//! Everything here is plain Rust (no Apple or Windows framework); it builds and is tested on
//! Linux, and is exported to Swift with UniFFI.

pub mod db;
pub mod engine;
pub mod http;
pub mod memory;
pub mod model;
pub mod paths;
pub mod remote;

uniffi::setup_scaffolding!();

pub use engine::{Cancel, Engine, TransferProgress};
pub use model::*;

use std::sync::Arc;

/// Where the engine reads its token (the OS keeps it: the shared keychain on a Mac).
#[uniffi::export(with_foreign)]
pub trait Credentials: Send + Sync {
    /// The bearer token for this project's Files (a Files-only personal token), or None when signed out.
    fn token(&self) -> Option<String>;
}

struct CredentialSource(Arc<dyn Credentials>);
impl http::TokenSource for CredentialSource {
    fn token(&self) -> Option<String> { self.0.token() }
}

#[derive(uniffi::Record, Clone, Debug)]
pub struct EngineConfig {
    /// tavya's address, e.g. https://tavya.io
    pub server: String,
    pub project_id: String,
    /// This computer's name, as conflict copies say it.
    pub device_name: String,
    /// A folder the engine keeps its state in (one per project).
    pub state_dir: String,
}

/// One synced project, as an OS layer sees it. Every call blocks (run it off the OS's callback thread) and may be made
/// from several threads at once.
#[derive(uniffi::Object)]
pub struct SyncEngine { inner: Engine }

#[uniffi::export]
impl SyncEngine {
    #[uniffi::constructor]
    pub fn open(config: EngineConfig, credentials: Arc<dyn Credentials>) -> Result<Arc<Self>, SyncError> {
        std::fs::create_dir_all(&config.state_dir)?;
        let remote = http::Http::new(&config.server, &config.project_id, Arc::new(CredentialSource(credentials)));
        let state = std::path::Path::new(&config.state_dir).join("state.sqlite");
        Ok(Arc::new(SyncEngine { inner: Engine::open(Box::new(remote), &state.to_string_lossy(), &config.device_name)? }))
    }

    /// An engine over an in-memory sample project (data at the top level with `notes.txt` and `photos/trip.jpg`; a
    /// repository `site` holding data at `site/data` with `report.pdf`; the wiki), for an OS layer's own tests.
    #[uniffi::constructor]
    pub fn open_sample(state_dir: String, device_name: String) -> Result<Arc<Self>, SyncError> {
        std::fs::create_dir_all(&state_dir)?;
        let remote = memory::MemoryRemote::sample();
        let state = std::path::Path::new(&state_dir).join("state.sqlite");
        Ok(Arc::new(SyncEngine { inner: Engine::open(Box::new(remote), &state.to_string_lossy(), &device_name)? }))
    }

    pub fn item(&self, id: String) -> Result<Item, SyncError> { self.inner.item(&id) }

    /// Where tavya's log stands: started before the first listing, so nothing changed in between is missed (an OS layer
    /// that keeps its own anchor — Windows' — takes it before anything is listed).
    pub fn start(&self) -> Result<(), SyncError> { self.inner.start() }

    /// The item named `name` in folder `parent`, if known.
    pub fn child_named(&self, parent: String, name: String) -> Result<Option<Item>, SyncError> { self.inner.child_named(&parent, &name) }

    /// One page of a folder (`page`: None first, then the page before's `next_page`).
    pub fn enumerate(&self, container: String, page: Option<String>) -> Result<ItemPage, SyncError> { self.inner.enumerate(&container, page.as_deref()) }

    /// Reads tavya's activity log from the cursor and applies it (call when told something changed, or on a timer).
    pub fn pull(&self) -> Result<PullResult, SyncError> { self.inner.pull() }

    pub fn current_anchor(&self) -> Result<String, SyncError> { self.inner.current_anchor() }

    pub fn changes_since(&self, anchor: String, limit: u32) -> Result<ChangePage, SyncError> { self.inner.changes_since(&anchor, limit) }

    pub fn fetch(&self, id: String, destination: String, progress: Option<Arc<dyn TransferProgress>>, cancel: Option<Arc<Cancel>>) -> Result<Item, SyncError> {
        self.inner.fetch(&id, &destination, progress.as_deref(), cancel.as_deref())
    }

    pub fn fetch_range(&self, id: String, version: Option<String>, offset: u64, length: u64, destination: String, cancel: Option<Arc<Cancel>>)
        -> Result<Item, SyncError> {
        self.inner.fetch_range(&id, version.as_deref(), offset, length, &destination, cancel.as_deref())
    }

    pub fn create(&self, parent: String, name: String, kind: ItemKind, contents: Option<String>, progress: Option<Arc<dyn TransferProgress>>,
        cancel: Option<Arc<Cancel>>) -> Result<Item, SyncError> {
        self.inner.create(&parent, &name, kind, contents.as_deref(), progress.as_deref(), cancel.as_deref())
    }

    pub fn modify(&self, id: String, base_version: Option<String>, changes: ItemChanges, progress: Option<Arc<dyn TransferProgress>>,
        cancel: Option<Arc<Cancel>>) -> Result<Modified, SyncError> {
        self.inner.modify(&id, base_version.as_deref(), &changes, progress.as_deref(), cancel.as_deref())
    }

    pub fn delete(&self, id: String, base_version: Option<String>, recursive: bool) -> Result<(), SyncError> {
        self.inner.delete(&id, base_version.as_deref(), recursive)
    }
}

impl SyncEngine {
    /// A range of a file streamed into `out` (Rust only: Windows' Cloud Files layer hands it to the system as it comes).
    pub fn read_range(&self, id: &str, version: Option<&str>, offset: u64, length: u64, out: &mut dyn std::io::Write, cancel: Option<&Cancel>)
        -> Result<Item, SyncError> {
        self.inner.read_range(id, version, offset, length, out, cancel)
    }

    /// An engine over any tavya (Rust only: an OS layer's own tests give it `memory::MemoryRemote`).
    pub fn with_remote(remote: Box<dyn remote::Remote>, state_dir: &str, device_name: &str) -> Result<Arc<Self>, SyncError> {
        std::fs::create_dir_all(state_dir)?;
        let state = std::path::Path::new(state_dir).join("state.sqlite");
        Ok(Arc::new(SyncEngine { inner: Engine::open(remote, &state.to_string_lossy(), device_name)? }))
    }
}

/// The engine's conflict-copy name for `name` (the OS layer and tests show it).
#[uniffi::export]
pub fn conflict_name(name: String, device: String) -> String { paths::conflict_name(&name, &device, 1) }
