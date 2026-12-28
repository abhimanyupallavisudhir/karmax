//! tavya-screen for Windows: the person's screen for agents (wiki features/person-computer-use § Windows). The tavya
//! app starts it (desktop/src/screen/windows.cjs) and speaks JSON lines with it on stdin/stdout, as with the Mac's
//! helper (desktop/macos/Screen/main.swift): a frame's pixels follow its line as `bytes` raw bytes. It only does what
//! it is told, one request at a time: every rule (which window an agent may use, password fields, the person's pause
//! and Esc) is the app's (desktop/src/screen/controller.cjs).
//!
//!   pixels   the primary display at its size in pixels (per-monitor DPI aware), BGRA, from the screen's own DC;
//!   windows  EnumWindows (front to back here, sent bottom to top), each with its process's executable, its product
//!            name, whether it is the app's own and whether it runs above the person (as administrator);
//!   focus    the foreground window, and UI Automation's focused element (a password field says so);
//!   input    SendInput, every event marked (dwExtraInfo) so the hooks below know their own;
//!   person   low-level mouse and keyboard hooks on a thread of their own: any unmarked event is the person's
//!            (`input`), Esc `escape`; the hooks only send on a channel (they never wait on the pipe). `secure-on`/`-off`:
//!            a window running as administrator has the keyboard, so Windows hides the person's keys from the hooks.
//!
//! Nothing is written to disk. Windows asks no permission for any of it (unlike the Mac).
mod keys;
#[cfg(windows)]
mod win;

fn main() {
    #[cfg(windows)]
    win::run();
    #[cfg(not(windows))]
    {
        eprintln!("tavya-screen runs on Windows (the Mac's is desktop/macos/Screen, Linux needs none)");
        std::process::exit(2);
    }
}
