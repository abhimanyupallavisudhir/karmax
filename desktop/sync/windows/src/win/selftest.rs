//! The Cloud Files layer end to end on a real Windows: a real sync root registered with Windows, real placeholders,
//! downloads and callbacks, files changed through the file system as Explorer and apps change them — over the sync
//! engine with its in-memory tavya (`tavya_sync::memory`, which tests/files-sync.test.ts pins to the real server's
//! behaviour). `cargo test` runs it unpackaged (the direct download); `tavya-files selftest` runs the same inside the
//! installed MSIX (the Store build), so both ways of registering are checked (desktop.yml's windows job).
//!
//! Each step is timed and named in the report; the first that fails stops it.

use super::{cf, register, service, session::Session, watch};
use crate::roots::Root;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tavya_sync::memory::MemoryRemote;
use tavya_sync::remote::RemoteError;
use tavya_sync::SyncEngine;

struct Run { steps: Vec<Value>, started: Instant }

/// The step running now and since when, and the steps done: a watchdog reads them if one never returns.
static NOW: std::sync::Mutex<Option<(String, Instant, Vec<Value>, Option<PathBuf>)>> = std::sync::Mutex::new(None);
/// A step longer than this is stuck (a file-system call Windows never completed): the report so far is written and
/// the process exits, so CI says which step instead of hanging.
const STUCK: Duration = Duration::from_secs(180);

impl Run {
    fn step(&mut self, name: &str, work: impl FnOnce() -> Result<Value, String>) -> Result<(), String> {
        let at = Instant::now();
        eprintln!("selftest: {name}…");
        if let Ok(mut now) = NOW.lock() { if let Some(n) = now.as_mut() { n.0 = name.to_string(); n.1 = at; n.2 = self.steps.clone(); } }
        let outcome = work();
        let ms = at.elapsed().as_millis() as u64;
        eprintln!("selftest: {name}: {} in {ms} ms", if outcome.is_ok() { "ok" } else { "FAILED" });
        match outcome {
            Ok(detail) => { self.steps.push(json!({ "step": name, "ok": true, "ms": ms, "detail": detail })); Ok(()) }
            Err(why) => { self.steps.push(json!({ "step": name, "ok": false, "ms": ms, "error": why })); Err(format!("{name}: {why}")) }
        }
    }
}

fn watchdog(report: Option<PathBuf>) {
    *NOW.lock().unwrap_or_else(|p| p.into_inner()) = Some((String::new(), Instant::now(), Vec::new(), report));
    std::thread::spawn(|| loop {
        std::thread::sleep(Duration::from_secs(5));
        let now = NOW.lock().unwrap_or_else(|p| p.into_inner());
        let Some((step, since, steps, report)) = now.as_ref() else { return };
        if step.is_empty() || since.elapsed() < STUCK { continue; }
        let stuck = json!({ "ok": false, "error": format!("{step}: stuck for {}s", since.elapsed().as_secs()), "report": { "steps": steps } });
        eprintln!("{stuck}");
        if let Some(file) = report { let _ = std::fs::write(file, serde_json::to_vec_pretty(&stuck).unwrap_or_default()); }
        std::process::exit(3);
    });
}

fn wait(what: &str, limit: Duration, mut done: impl FnMut() -> bool) -> Result<Value, String> {
    let at = Instant::now();
    while at.elapsed() < limit {
        if done() { return Ok(json!({ "after_ms": at.elapsed().as_millis() as u64 })); }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(format!("{what}: not within {}s", limit.as_secs()))
}

fn state(path: &Path) -> Value { service::state(&path.to_string_lossy()) }
fn offline(path: &Path) -> bool { cf::attributes(&path.to_string_lossy()).is_some_and(|a| a.2) }
fn id_at(path: &Path) -> Option<String> { state(path).get("id").and_then(|v| v.as_str()).map(str::to_string) }

fn attrib(flags: &[&str], path: &Path) -> Result<(), String> {
    let status = std::process::Command::new("attrib").args(flags).arg(path).status().map_err(|e| e.to_string())?;
    if status.success() { Ok(()) } else { Err(format!("attrib {flags:?} failed")) }
}

/// Runs the scenario in a new folder under `base`; the report, or the step that failed (with the report so far).
pub fn run(base: &Path) -> Result<Value, (String, Value)> { run_reporting(base, None) }

/// As `run`, writing the report to `report` too if a step gets stuck.
pub fn run_reporting(base: &Path, report: Option<PathBuf>) -> Result<Value, (String, Value)> {
    watchdog(report);
    let mut run = Run { steps: Vec::new(), started: Instant::now() };
    let tag = format!("selftest-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0));
    let folder = base.join(&tag);
    let state_dir = base.join(format!("{tag}.state"));
    let remote = MemoryRemote::sample();
    let mut id = String::new();
    let mut session: Option<Arc<Session>> = None;
    let mut watcher: Option<watch::Watcher> = None;
    let outcome = scenario(&mut run, &folder, &state_dir, &remote, &tag, &mut id, &mut session, &mut watcher);
    // Always unregistered and removed, whatever happened.
    drop(watcher);
    if let Some(s) = &session { s.disconnect(); }
    if !id.is_empty() {
        let unregistered = register::unregister(&id).map_err(|e| e.message());
        let still = register::known(&id).get("byId").is_some_and(|v| !v.is_null());
        run.steps.push(json!({ "step": "unregister", "ok": unregistered.is_ok() && !still, "error": unregistered.err() }));
    }
    let _ = std::fs::remove_dir_all(&folder);
    let _ = std::fs::remove_dir_all(&state_dir);
    *NOW.lock().unwrap_or_else(|p| p.into_inner()) = None;
    let report = json!({ "packaged": service_packaged(), "windows": windows_version(), "ms": run.started.elapsed().as_millis() as u64, "steps": run.steps });
    match outcome { Ok(()) => Ok(report), Err(why) => Err((why, report)) }
}

fn service_packaged() -> bool {
    let mut length = 0u32;
    unsafe { windows::Win32::Storage::Packaging::Appx::GetCurrentPackageFullName(&mut length, None) != windows::Win32::Foundation::APPMODEL_ERROR_NO_PACKAGE }
}

fn windows_version() -> String {
    std::process::Command::new("cmd").args(["/c", "ver"]).output().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default()
}

#[allow(clippy::too_many_arguments)]
fn scenario(run: &mut Run, folder: &Path, state_dir: &Path, remote: &MemoryRemote, tag: &str, id: &mut String,
    session_out: &mut Option<Arc<Session>>, watcher_out: &mut Option<watch::Watcher>) -> Result<(), String> {
    let long = Duration::from_secs(60);
    run.step("register a sync root", || {
        let sid = register::user_sid().map_err(|e| e.message())?;
        *id = register::sync_root_id(&sid, tag);
        let icon = std::env::current_exe().map(|p| format!("{},0", p.display())).unwrap_or_default();
        register::register(id, &folder.to_string_lossy(), "tavya self-test", &icon, None).map_err(|e| format!("Register: {}", e.message()))?;
        let known = register::known(id);
        if known.get("byId").is_none_or(|v| v.is_null()) && known.get("explorer") != Some(&json!(true)) {
            return Err(format!("registered, but Windows doesn't know it: {known}"));
        }
        Ok(json!({ "id": id.clone(), "known": known }))
    })?;
    let session = {
        let engine = SyncEngine::with_remote(Box::new(remote.clone()), &state_dir.to_string_lossy(), "Test PC").map_err(|e| e.to_string())?;
        let root = Root { project_id: tag.into(), name: "self-test".into(), server: "memory".into(), device: "Test PC".into(),
            folder: folder.to_string_lossy().into(), sync_root_id: id.clone() };
        Session::new(root, engine, state_dir)?
    };
    *session_out = Some(session.clone());
    run.step("connect (CfConnectSyncRoot) and watch", || {
        session.connect().map_err(|e| e.message())?;
        let sink = session.clone();
        *watcher_out = Some(watch::Watcher::start(&session.folder, move |event| match event {
            watch::Event::Changed(path) => sink.changed(path),
            watch::Event::Overflow => sink.overflowed(),
        }).map_err(|e| e.message())?);
        let runner = session.clone();
        std::thread::spawn(move || runner.run());
        Ok(json!({}))
    })?;
    let at = |p: &str| folder.join(p.replace('/', "\\"));
    run.step("list the top level (FETCH_PLACEHOLDERS)", || {
        let mut names: Vec<String> = std::fs::read_dir(folder).map_err(|e| e.to_string())?.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
        names.sort();
        if names != ["notes.txt", "photos", "site"] { return Err(format!("listed {names:?}")); }
        if !offline(&at("notes.txt")) { return Err("a file was downloaded by listing it".into()); }
        Ok(json!({ "names": names, "notes": state(&at("notes.txt")) }))
    })?;
    run.step("hydrate a file on open (FETCH_DATA)", || {
        let bytes = std::fs::read(at("notes.txt")).map_err(|e| e.to_string())?;
        if bytes != b"notes" { return Err(format!("read {bytes:?}")); }
        Ok(json!({ "after": state(&at("notes.txt")) }))
    })?;
    let big: Vec<u8> = (0..(24u32 << 20)).map(|n| (n % 251) as u8).collect();
    run.step("read a range of a big file (partial hydration)", || {
        remote.put("big.bin", &big);
        session.poke();
        wait("big.bin appears", long, || at("big.bin").exists())?;
        let downloads = remote.calls("download");
        use std::io::{Read, Seek, SeekFrom};
        let mut file = std::fs::File::open(at("big.bin")).map_err(|e| e.to_string())?;
        file.seek(SeekFrom::Start(16 << 20)).map_err(|e| e.to_string())?;
        let mut page = vec![0u8; 4096];
        file.read_exact(&mut page).map_err(|e| e.to_string())?;
        drop(file);
        if page[..] != big[16 << 20..(16 << 20) + 4096] { return Err("wrong bytes".into()); }
        if !offline(&at("big.bin")) { return Err("the whole file was downloaded for one page".into()); }
        Ok(json!({ "downloads": remote.calls("download") - downloads, "after": state(&at("big.bin")) }))
    })?;
    run.step("Always keep on this device (pin) downloads it", || {
        attrib(&["+P"], &at("big.bin"))?;
        wait("hydrated", long, || !offline(&at("big.bin")))?;
        if std::fs::read(at("big.bin")).map_err(|e| e.to_string())? != big { return Err("wrong bytes".into()); }
        Ok(json!({ "after": state(&at("big.bin")) }))
    })?;
    run.step("Free up space (unpin) frees it", || {
        attrib(&["-P", "+U"], &at("big.bin"))?;
        wait("dehydrated", long, || offline(&at("big.bin")))?;
        Ok(json!({ "after": state(&at("big.bin")) }))
    })?;
    run.step("an edit is uploaded with expect, logged via sync", || {
        let commits = remote.calls("commit");
        std::fs::write(at("notes.txt"), b"edited on Windows").map_err(|e| e.to_string())?;
        wait("uploaded", long, || remote.bytes("notes.txt").as_deref() == Some(&b"edited on Windows"[..]))?;
        wait("in sync with tavya's version", long, || state(&at("notes.txt")).get("version").and_then(|v| v.as_str()) == remote.version("notes.txt").as_deref())?;
        Ok(json!({ "commits": remote.calls("commit") - commits, "after": state(&at("notes.txt")) }))
    })?;
    run.step("a rename keeps the item (NOTIFY_RENAME)", || {
        let _ = std::fs::read_dir(at("photos")).map_err(|e| e.to_string())?.count();
        let before = id_at(&at("photos/trip.jpg")).ok_or("no id")?;
        let version = remote.version("photos/trip.jpg");
        std::fs::rename(at("photos/trip.jpg"), at("photos/beach.jpg")).map_err(|e| e.to_string())?;
        if !remote.exists("photos/beach.jpg") || remote.exists("photos/trip.jpg") { return Err("not renamed on tavya".into()); }
        if remote.version("photos/beach.jpg") != version { return Err("renamed as a new file".into()); }
        if id_at(&at("photos/beach.jpg")).as_deref() != Some(before.as_str()) { return Err("the id changed".into()); }
        Ok(json!({ "id": before }))
    })?;
    run.step("a folder and a file made here are uploaded", || {
        std::fs::create_dir(at("docs")).map_err(|e| e.to_string())?;
        std::fs::write(at("docs/new.txt"), b"made on Windows").map_err(|e| e.to_string())?;
        wait("uploaded", long, || remote.bytes("docs/new.txt").as_deref() == Some(&b"made on Windows"[..]))?;
        wait("a placeholder in sync", long, || state(&at("docs/new.txt")).get("inSync") == Some(&json!(true)))?;
        Ok(json!({ "after": state(&at("docs/new.txt")) }))
    })?;
    run.step("a delete goes to tavya's Trash (NOTIFY_DELETE)", || {
        std::fs::remove_file(at("docs/new.txt")).map_err(|e| e.to_string())?;
        wait("deleted on tavya", long, || !remote.exists("docs/new.txt"))?;
        Ok(json!({}))
    })?;
    run.step("an app's safe save stays an edit of the same item", || {
        std::fs::write(at("report.docx"), b"version 1").map_err(|e| e.to_string())?;
        wait("uploaded", long, || remote.bytes("report.docx").as_deref() == Some(&b"version 1"[..]) && id_at(&at("report.docx")).is_some())?;
        let first = id_at(&at("report.docx")).ok_or("no id")?;
        // As Word saves: the document renamed away, the new one moved in, the old one deleted.
        std::fs::rename(at("report.docx"), at("~WRL0001.tmp")).map_err(|e| e.to_string())?;
        std::fs::write(at("~WRD0002.tmp"), b"version 2").map_err(|e| e.to_string())?;
        std::fs::rename(at("~WRD0002.tmp"), at("report.docx")).map_err(|e| e.to_string())?;
        std::fs::remove_file(at("~WRL0001.tmp")).map_err(|e| e.to_string())?;
        wait("the new contents on tavya", long, || remote.bytes("report.docx").as_deref() == Some(&b"version 2"[..]))?;
        wait("the same item", long, || id_at(&at("report.docx")).as_deref() == Some(first.as_str()))?;
        std::thread::sleep(crate::saves::HOLD + Duration::from_secs(1));
        if !remote.exists("report.docx") { return Err("deleted on tavya".into()); }
        if remote.exists("~WRL0001.tmp") || remote.exists("~WRD0002.tmp") { return Err("a temporary file reached tavya".into()); }
        Ok(json!({ "id": first }))
    })?;
    run.step("tavya's changes reach the placeholders (pull)", || {
        remote.put("notes.txt", b"from the web");
        remote.rename("photos/beach.jpg", "photos/sea.jpg");
        remote.put("photos/new.jpg", b"new");
        session.poke();
        wait("new contents", long, || std::fs::read(at("notes.txt")).ok().as_deref() == Some(&b"from the web"[..]))?;
        wait("renamed", long, || at("photos/sea.jpg").exists() && !at("photos/beach.jpg").exists())?;
        wait("added", long, || at("photos/new.jpg").exists())?;
        remote.remove("photos/new.jpg");
        session.poke();
        wait("removed", long, || !at("photos/new.jpg").exists())?;
        Ok(json!({}))
    })?;
    run.step("a conflict keeps both: name (conflict, <device>).ext", || {
        let _ = std::fs::read(at("notes.txt"));
        remote.put("notes.txt", b"changed on tavya");
        std::fs::write(at("notes.txt"), b"changed here").map_err(|e| e.to_string())?;
        let copy = at("notes (conflict, Test PC).txt");
        wait("the copy here", long, || std::fs::read(&copy).ok().as_deref() == Some(&b"changed here"[..]))?;
        wait("the copy on tavya", long, || remote.bytes("notes (conflict, Test PC).txt").as_deref() == Some(&b"changed here"[..]))?;
        wait("tavya's version at the file", long, || std::fs::read(at("notes.txt")).ok().as_deref() == Some(&b"changed on tavya"[..]))?;
        Ok(json!({}))
    })?;
    run.step("a full storage is shown with its reason", || {
        remote.refuse_writes(Some(RemoteError::Quota("Your organization’s tavya storage is full.".into())));
        std::fs::write(at("photos/full.jpg"), b"x").map_err(|e| e.to_string())?;
        wait("the reason", long, || session.problem().is_some_and(|p| p.contains("full")))?;
        let problem = session.problem();
        remote.refuse_writes(None);
        Ok(json!({ "problem": problem }))
    })?;
    run.step("lost write access is shown with its reason", || {
        remote.set_writable("top", false);
        session.poke();
        std::thread::sleep(Duration::from_secs(2));
        std::fs::write(at("photos/late.jpg"), b"x").map_err(|e| e.to_string())?;
        wait("the reason", long, || session.problem().is_some_and(|p| p.contains("can")))?;
        let problem = session.problem();
        remote.set_writable("top", true);
        Ok(json!({ "problem": problem }))
    })?;
    Ok(())
}

/// The default folder for `tavya-files selftest`.
pub fn default_base() -> PathBuf { std::env::temp_dir().join("tavya-files-selftest") }
