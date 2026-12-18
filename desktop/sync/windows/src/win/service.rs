//! `tavya-files`: the process that keeps the projects added to File Explorer in sync, and the commands the desktop app
//! (src/plugins/explorer.cjs) runs to add, remove and inspect them.
//!
//! Cloud Files only reaches a provider that is running, so `run` starts at sign-in (the Run key; in the Store's MSIX,
//! its startup task) and with the app, one per user (a named mutex), and connects every project's sync root. The app
//! tells it to look again (`reload`, after an add or remove), to read tavya's log now (`signal`) or to stop (`quit`)
//! through named events.

use super::{cf, credentials, register, session::Session, watch};
use crate::names;
use crate::roots::{state_dir, Root, Roots};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tavya_sync::{EngineConfig, SyncEngine};
use windows::core::HSTRING;
use windows::Win32::Foundation::*;
use windows::Win32::System::Registry::*;
use windows::Win32::System::Threading::*;

/// The layer's home: `%LOCALAPPDATA%\tavya\Files` (`TAVYA_FILES_HOME` for tests).
pub fn home() -> PathBuf {
    if let Ok(dir) = std::env::var("TAVYA_FILES_HOME") { return PathBuf::from(dir); }
    PathBuf::from(std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into())).join("tavya").join("Files")
}

/// Where projects' folders go: `%USERPROFILE%\tavya` (`TAVYA_FILES_FOLDERS` for tests).
pub fn base() -> PathBuf {
    if let Ok(dir) = std::env::var("TAVYA_FILES_FOLDERS") { return PathBuf::from(dir); }
    PathBuf::from(std::env::var("USERPROFILE").unwrap_or_else(|_| ".".into())).join("tavya")
}

/// Where a removed project's edits not yet in tavya are kept.
fn kept_base() -> PathBuf { base().with_file_name(format!("{} (kept edits)", base().file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "tavya".into()))) }

/// Names of this home's mutex and events (a hash of the home, so a test's provider never answers the person's).
fn object(kind: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in home().to_string_lossy().to_lowercase().bytes() { hash = (hash ^ byte as u64).wrapping_mul(0x100000001b3); }
    format!("Local\\tavya-files-{hash:016x}-{kind}")
}

fn event(kind: &str) -> windows::core::Result<HANDLE> {
    unsafe { CreateEventW(None, false, false, &HSTRING::from(object(kind))) }
}

/// Tells a running provider; false when none runs.
pub fn tell(kind: &str) -> bool {
    unsafe {
        match OpenEventW(EVENT_MODIFY_STATE, false, &HSTRING::from(object(kind))) {
            Ok(handle) => { let done = SetEvent(handle).is_ok(); let _ = CloseHandle(handle); done }
            Err(_) => false,
        }
    }
}

fn running() -> bool {
    unsafe {
        match OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, false, &HSTRING::from(object("run"))) {
            Ok(handle) => { let _ = CloseHandle(handle); true }
            Err(_) => false,
        }
    }
}

/// Starts the provider in the background if it isn't running. Our own standard handles are made non-inheritable
/// first: Windows hands a child every inheritable handle, so the provider would otherwise hold the pipe whoever ran
/// this command reads (the app, a test), which would then never see its output end.
pub fn ensure_running() {
    if running() { return; }
    unsafe {
        use windows::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
        for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            if let Ok(handle) = GetStdHandle(which) { let _ = SetHandleInformation(handle, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0)); }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = std::process::Command::new(exe).arg("run").creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW)
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn();
    }
}

/// Whether this process runs from an MSIX package (the Store build): then its startup task starts it at sign-in, not
/// the Run key (which the package's registry would hide anyway).
fn packaged() -> bool {
    let mut length = 0u32;
    let code = unsafe { windows::Win32::Storage::Packaging::Appx::GetCurrentPackageFullName(&mut length, None) };
    code != APPMODEL_ERROR_NO_PACKAGE
}

const RUN_KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE: &str = "tavya Files";

/// Starts at sign-in while a project is in File Explorer (files there open only while it runs).
fn set_startup(on: bool) {
    if packaged() || std::env::var("TAVYA_FILES_HOME").is_ok() { return; }
    unsafe {
        let mut key = HKEY::default();
        if RegCreateKeyExW(HKEY_CURRENT_USER, &HSTRING::from(RUN_KEY), None, None, REG_OPTION_NON_VOLATILE, KEY_SET_VALUE, None, &mut key, None).is_err() { return; }
        if on {
            if let Ok(exe) = std::env::current_exe() {
                let value: Vec<u16> = format!("\"{}\" run", exe.display()).encode_utf16().chain(std::iter::once(0)).collect();
                let bytes = std::slice::from_raw_parts(value.as_ptr() as *const u8, value.len() * 2);
                let _ = RegSetValueExW(key, &HSTRING::from(RUN_VALUE), None, REG_SZ, Some(bytes));
            }
        } else {
            let _ = RegDeleteValueW(key, &HSTRING::from(RUN_VALUE));
        }
        let _ = RegCloseKey(key);
    }
}

pub fn available() -> Result<(), String> {
    if register::supported() { Ok(()) } else { Err("Needs Windows 10 (version 1809) or later.".into()) }
}

// ── the provider ───────────────────────────────────────────────────────────

struct Running { session: Arc<Session>, _watcher: Option<watch::Watcher> }

fn open(root: &Root) -> Result<Running, String> {
    let dir = state_dir(&home(), &root.project_id);
    let engine = SyncEngine::open(EngineConfig { server: root.server.clone(), project_id: root.project_id.clone(), device_name: root.device.clone(),
        state_dir: dir.to_string_lossy().to_string() }, Arc::new(credentials::Stored(root.project_id.clone()))).map_err(|e| e.to_string())?;
    let session = Session::new(root.clone(), engine, &dir)?;
    session.connect().map_err(|e| format!("connecting {}: {}", root.folder, e.message()))?;
    let sink = session.clone();
    let watcher = watch::Watcher::start(&session.folder, move |event| match event {
        watch::Event::Changed(path) => sink.changed(path),
        watch::Event::Overflow => sink.overflowed(),
    }).ok();
    let runner = session.clone();
    std::thread::spawn(move || runner.run());
    std::fs::write(dir.join("connected"), b"").ok();
    log(&format!("{}: connected {}", root.project_id, root.folder));
    Ok(Running { session, _watcher: watcher })
}

fn close(running: Running) {
    running.session.disconnect();
    let _ = std::fs::remove_file(state_dir(&home(), &running.session.root.project_id).join("connected"));
}

/// The provider's own log (`provider.log` in the layer's home): why a project could not be connected. Kept short.
pub fn log(line: &str) {
    let file = home().join("provider.log");
    let _ = std::fs::create_dir_all(home());
    if std::fs::metadata(&file).is_ok_and(|m| m.len() > 1 << 20) { let _ = std::fs::remove_file(&file); }
    use std::io::Write;
    if let Ok(mut out) = std::fs::OpenOptions::new().create(true).append(true).open(&file) {
        let _ = writeln!(out, "{} {line}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0));
    }
}

pub fn run() -> i32 {
    let _single = unsafe { CreateMutexW(None, true, &HSTRING::from(object("run"))) };
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS { return 0; }
    // Started at sign-in by the startup task: with no project in File Explorer there is nothing to serve, so nothing
    // stays running (the app starts the provider again when a project is added).
    if Roots::load(&home()).roots.is_empty() { log("no project in File Explorer: not running"); return 0; }
    let (Ok(signal), Ok(reload), Ok(quit)) = (event("signal"), event("reload"), event("quit")) else { log("events: not made"); return 1 };
    log("provider started");
    // A provider that died left its marks: only what this one connects is connected.
    for root in Roots::load(&home()).roots { let _ = std::fs::remove_file(state_dir(&home(), &root.project_id).join("connected")); }
    let mut sessions: HashMap<String, Running> = HashMap::new();
    let load = |sessions: &mut HashMap<String, Running>| {
        let roots = Roots::load(&home());
        let wanted: Vec<String> = roots.roots.iter().map(|r| r.project_id.clone()).collect();
        let gone: Vec<String> = sessions.keys().filter(|p| !wanted.contains(p)).cloned().collect();
        for project in gone { if let Some(r) = sessions.remove(&project) { close(r); } }
        for root in roots.roots {
            if sessions.contains_key(&root.project_id) { continue; }
            match open(&root) { Ok(r) => { sessions.insert(root.project_id.clone(), r); } Err(e) => log(&format!("{}: {e}", root.project_id)) }
        }
    };
    load(&mut sessions);
    loop {
        let which = unsafe { WaitForMultipleObjects(&[signal, reload, quit], false, 60_000) };
        match which.0 {
            0 => for r in sessions.values() { r.session.poke(); },
            1 => load(&mut sessions),
            2 => break,
            _ => {}
        }
    }
    for (_, r) in sessions.drain() { close(r); }
    0
}

// ── commands ───────────────────────────────────────────────────────────────

/// Adds a project (or renews its token): its sync root, folder and sign-in; the provider connects it.
pub fn add(project_id: &str, name: &str, server: &str, device: &str, token: &str, expires_at: Option<i64>, trash: Option<&str>) -> Result<Value, String> {
    available()?;
    credentials::write(project_id, &credentials::SignIn { token: token.into(), expires_at }).map_err(|e| e.message())?;
    let mut roots = Roots::load(&home());
    if let Some(existing) = roots.get(project_id).cloned() {
        ensure_running();
        tell("signal");
        return Ok(json!({ "added": project_id, "folder": existing.folder, "renewed": true }));
    }
    let folder = roots.folder_for(&base(), name);
    let sid = register::user_sid().map_err(|e| e.message())?;
    let id = register::sync_root_id(&sid, project_id);
    let icon = std::env::current_exe().map(|p| format!("{},0", p.display())).unwrap_or_default();
    register::register(&id, &folder.to_string_lossy(), &format!("{name} · tavya"), &icon, trash).map_err(|e| format!("Couldn’t add it to File Explorer: {}", e.message()))?;
    roots.put(Root { project_id: project_id.into(), name: name.into(), server: server.into(), device: device.into(),
        folder: folder.to_string_lossy().into(), sync_root_id: id });
    roots.save(&home()).map_err(|e| e.to_string())?;
    set_startup(true);
    if !tell("reload") { ensure_running(); }
    Ok(json!({ "added": project_id, "folder": folder }))
}

/// Revokes a token at tavya (RFC 7009), so no copy of it stays usable once it is forgotten here.
fn revoke(server: &str, token: &str) -> bool {
    ureq::post(&format!("{}/oauth/revoke", server.trim_end_matches('/'))).send_form([("token", token)]).is_ok()
}

/// Takes a project out of File Explorer and revokes its token. Edits not yet in tavya are never lost: they move to
/// `%USERPROFILE%\tavya (kept edits)\<project>` first (`kept`).
pub fn remove(project_id: &str) -> Result<Value, String> {
    let mut roots = Roots::load(&home());
    let Some(root) = roots.remove(project_id) else {
        credentials::delete(project_id);
        return Ok(json!({ "removed": project_id }));
    };
    roots.save(&home()).map_err(|e| e.to_string())?;
    // The provider lets go of it first (a connected sync root can't be unregistered).
    let marker = state_dir(&home(), project_id).join("connected");
    if tell("reload") { for _ in 0..100 { if !marker.exists() { break; } std::thread::sleep(Duration::from_millis(50)); } }
    let kept = keep_edits(&root);
    let _ = register::unregister(&root.sync_root_id);
    let _ = std::fs::remove_dir_all(&root.folder);
    let revoked = credentials::read(project_id).is_some_and(|s| revoke(&root.server, &s.token));
    credentials::delete(project_id);
    let _ = std::fs::remove_dir_all(state_dir(&home(), project_id));
    if roots.roots.is_empty() { set_startup(false); }
    Ok(json!({ "removed": project_id, "revoked": revoked, "kept": kept }))
}

/// The app is uninstalled: the provider stops, and every project leaves File Explorer (edits kept, tokens revoked).
pub fn uninstall() -> Value {
    if tell("quit") { for _ in 0..100 { if !running() { break; } std::thread::sleep(Duration::from_millis(50)); } }
    let removed: Vec<Value> = Roots::load(&home()).roots.iter().filter_map(|r| remove(&r.project_id).ok()).collect();
    set_startup(false);
    json!({ "removed": removed })
}

/// Files edited or made here and not in tavya yet, moved out of the folder before it goes; the folder they went to.
fn keep_edits(root: &Root) -> Option<String> {
    let target = kept_base().join(names::folder_name(&root.name));
    let mut kept = false;
    let mut stack = vec![PathBuf::from(&root.folder)];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let full = path.to_string_lossy().to_string();
            let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
            if meta.is_dir() { if !cf::partial(&full) { stack.push(path); } continue; }
            let unsynced = match cf::state_at(&full) { Ok(Some(state)) => !state.in_sync, Ok(None) => true, Err(_) => false };
            let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            if !unsynced || names::local_only(&name) { continue; }
            let Ok(relative) = path.strip_prefix(&root.folder) else { continue };
            let destination = target.join(relative);
            if let Some(parent) = destination.parent() { let _ = std::fs::create_dir_all(parent); }
            if std::fs::copy(&path, &destination).is_ok() { kept = true; }
        }
    }
    kept.then(|| target.to_string_lossy().to_string())
}

pub fn status() -> Value {
    let roots = Roots::load(&home());
    let listed: Vec<Value> = roots.roots.iter().map(|root| {
        let sign_in = credentials::read(&root.project_id);
        let problem = std::fs::read(state_dir(&home(), &root.project_id).join("problem.json")).ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|v| v.get("message").cloned());
        let connected = state_dir(&home(), &root.project_id).join("connected").exists();
        json!({ "projectId": root.project_id, "name": root.name, "folder": root.folder, "expiresAt": sign_in.and_then(|s| s.expires_at), "problem": problem,
            "connected": connected })
    }).collect();
    match available() {
        Ok(()) => json!({ "available": true, "running": running(), "roots": listed }),
        Err(reason) => json!({ "available": false, "reason": reason, "roots": listed }),
    }
}

pub fn folder(project_id: &str) -> Result<Value, String> {
    Roots::load(&home()).get(project_id).map(|r| json!({ "folder": r.folder })).ok_or_else(|| "Not in File Explorer.".to_string())
}

/// What Windows knows of a path under a sync root (diagnostics, and the tests' oracle).
pub fn state(path: &str) -> Value {
    let attributes = cf::attributes(path);
    let placeholder = cf::state_at(path).ok().flatten();
    json!({
        "exists": Path::new(path).exists(),
        "placeholder": placeholder.is_some(),
        "inSync": placeholder.as_ref().map(|s| s.in_sync),
        "pinned": attributes.map(|a| a.0), "unpinned": attributes.map(|a| a.1), "offline": attributes.map(|a| a.2),
        "id": placeholder.as_ref().and_then(|s| s.identity.as_ref().map(|i| i.id.clone())),
        "version": placeholder.as_ref().and_then(|s| s.identity.as_ref().map(|i| i.version.clone())),
        "partial": Path::new(path).is_dir().then(|| cf::partial(path)),
        "onDisk": cf::on_disk(path),
    })
}

/// The sync roots Windows has registered for this user (the tests check registration with and without a package).
pub fn registered() -> Value {
    json!(register::current().into_iter().map(|(id, folder)| json!({ "id": id, "folder": folder })).collect::<Vec<_>>())
}
