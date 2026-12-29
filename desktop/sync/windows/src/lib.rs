//! tavya in File Explorer (wiki features/project-files § Desktop sync (Windows); design: planned/files-drive
//! § Phase 4 design, P4-2, "What a Windows layer does"). Windows' Cloud Files API keeps the placeholders, downloads a
//! file when it is opened, frees space, and offers *Always keep on this device* / *Free up space*; this crate only
//! answers its callbacks from tavya's sync engine (`tavya_sync::SyncEngine`, the same engine the Mac's File Provider
//! extension calls) and tells it what changed on this PC. It decides nothing about sync itself.
//!
//! The modules above `win` are plain Rust, tested on every platform: what a placeholder carries, which names Windows
//! takes, which byte range a download fetches, the layer's index of what it placed where, how the engine's changes
//! become changes to placeholders, and how an app's "safe save" (rename the original away, write a new file in its
//! place) is told apart from a delete. `win` is the Cloud Files glue, Windows only.

pub mod identity;
pub mod index;
pub mod names;
pub mod plan;
pub mod retry;
pub mod roots;
pub mod saves;
pub mod window;

#[cfg(windows)]
pub mod win;
