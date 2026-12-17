//! Cloud Files calls back on downloads, renames and deletes, but not when a file is written or made: the layer
//! watches the sync root (ReadDirectoryChangesW) and hears of every path that changed. What to do with each is the
//! session's business (after the writer has finished).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use windows::core::HSTRING;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Storage::FileSystem::*;
use windows::Win32::System::IO::CancelSynchronousIo;

pub enum Event {
    /// Something at this full path was made, written, renamed into place or had its attributes changed (pinned…).
    Changed(String),
    /// Changes came faster than they could be read: the session looks over what it holds.
    Overflow,
}

pub struct Watcher { handle: isize, stopped: Arc<AtomicBool>, thread: Option<std::thread::JoinHandle<()>> }

impl Watcher {
    pub fn start(folder: &str, mut sink: impl FnMut(Event) + Send + 'static) -> windows::core::Result<Watcher> {
        let handle = unsafe {
            CreateFileW(&HSTRING::from(folder), FILE_LIST_DIRECTORY.0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, None,
                OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, None)?
        };
        let raw = handle.0 as isize;
        let stopped = Arc::new(AtomicBool::new(false));
        let stop = stopped.clone();
        let root = folder.trim_end_matches('\\').to_string();
        let thread = std::thread::spawn(move || {
            let handle = HANDLE(raw as *mut _);
            let mut buffer = vec![0u8; 1 << 20];
            let filter = FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME | FILE_NOTIFY_CHANGE_LAST_WRITE
                | FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_ATTRIBUTES;
            while !stop.load(Ordering::SeqCst) {
                let mut returned = 0u32;
                let read = unsafe { ReadDirectoryChangesW(handle, buffer.as_mut_ptr() as *mut _, buffer.len() as u32, true, filter, Some(&mut returned), None, None) };
                if stop.load(Ordering::SeqCst) || read.is_err() { break; }
                if returned == 0 { sink(Event::Overflow); continue; }
                let mut offset = 0usize;
                loop {
                    let info = unsafe { &*(buffer.as_ptr().add(offset) as *const FILE_NOTIFY_INFORMATION) };
                    let length = info.FileNameLength as usize / 2;
                    let name = unsafe { std::slice::from_raw_parts(info.FileName.as_ptr(), length) };
                    let relative = String::from_utf16_lossy(name);
                    // A rename's old name is the place something left: the delete or rename callback covers it.
                    if info.Action != FILE_ACTION_RENAMED_OLD_NAME && info.Action != FILE_ACTION_REMOVED {
                        sink(Event::Changed(format!("{root}\\{relative}")));
                    }
                    if info.NextEntryOffset == 0 { break; }
                    offset += info.NextEntryOffset as usize;
                }
            }
        });
        Ok(Watcher { handle: raw, stopped, thread: Some(thread) })
    }
}

impl Drop for Watcher {
    /// The watching thread waits inside a synchronous ReadDirectoryChangesW, which only CancelSynchronousIo on that thread
    /// ends (CancelIoEx does not): cancelled until it has gone (a cancel landing just before it enters the call misses,
    /// so it is repeated), then joined; one that never goes is let go rather than hanging whoever drops this.
    fn drop(&mut self) {
        use std::os::windows::io::AsRawHandle;
        self.stopped.store(true, Ordering::SeqCst);
        let handle = HANDLE(self.handle as *mut _);
        if let Some(thread) = self.thread.take() {
            let started = std::time::Instant::now();
            while !thread.is_finished() && started.elapsed() < std::time::Duration::from_secs(5) {
                unsafe { let _ = CancelSynchronousIo(HANDLE(thread.as_raw_handle())); }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            if thread.is_finished() { let _ = thread.join(); }
        }
        unsafe { let _ = CloseHandle(handle); }
    }
}
