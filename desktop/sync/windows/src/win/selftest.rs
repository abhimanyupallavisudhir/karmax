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

/// FNV-1a: what the child reports of bytes it read, compared with what was expected (no hashing crate needed).
pub fn fnv(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in bytes { hash = (hash ^ *byte as u64).wrapping_mul(0x100000001b3); }
    format!("{hash:016x}")
}

/// The files used from another process, as Explorer and apps use them: Cloud Files calls the provider back for other
/// processes' opens and listings, never for its own (the provider here is this process). `tavya-files fsop …`.
struct Fs { exe: PathBuf }

impl Fs {
    fn op(&self, args: &[&str]) -> Result<Value, String> {
        let out = std::process::Command::new(&self.exe).arg("fsop").args(args).output().map_err(|e| e.to_string())?;
        let text = String::from_utf8_lossy(&out.stdout);
        let value: Value = serde_json::from_str(text.trim().lines().last().unwrap_or("null")).map_err(|_| format!("fsop {args:?}: {text}"))?;
        match value.get("error").and_then(|e| e.as_str()) { Some(e) => Err(format!("fsop {}: {e}", args[0])), None => Ok(value) }
    }
    fn p(path: &Path) -> String { path.to_string_lossy().to_string() }
    fn list(&self, dir: &Path) -> Result<Vec<String>, String> {
        let v = self.op(&["list", &Self::p(dir)])?;
        Ok(v["names"].as_array().map(|a| a.iter().filter_map(|n| n.as_str().map(str::to_string)).collect()).unwrap_or_default())
    }
    /// (count, ms inside the child) of listing a folder.
    fn count(&self, dir: &Path) -> Result<(u64, f64), String> {
        let v = self.op(&["list", &Self::p(dir)])?;
        Ok((v["count"].as_u64().unwrap_or(0), v["ms"].as_f64().unwrap_or(0.0)))
    }
    /// ms inside the child of reading `length` bytes at `offset`.
    fn timed_read(&self, file: &Path, offset: u64, length: u64) -> Result<(u64, f64), String> {
        let v = self.op(&["read", &Self::p(file), &offset.to_string(), &length.to_string()])?;
        Ok((v["len"].as_u64().unwrap_or(0), v["ms"].as_f64().unwrap_or(0.0)))
    }
    /// (length, fnv) of what reading gives: the whole file, or `length` bytes at `offset`.
    fn read(&self, file: &Path, range: Option<(u64, u64)>) -> Result<(u64, String), String> {
        let (o, l) = range.map(|(o, l)| (o.to_string(), l.to_string())).unwrap_or_default();
        let v = if range.is_some() { self.op(&["read", &Self::p(file), &o, &l])? } else { self.op(&["read", &Self::p(file)])? };
        Ok((v["len"].as_u64().unwrap_or(0), v["fnv"].as_str().unwrap_or("").to_string()))
    }
    fn holds(&self, file: &Path, bytes: &[u8]) -> bool { self.read(file, None).ok() == Some((bytes.len() as u64, fnv(bytes))) }
    fn write(&self, file: &Path, text: &str) -> Result<(), String> { self.op(&["write", &Self::p(file), text]).map(|_| ()) }
    fn rename(&self, from: &Path, to: &Path) -> Result<(), String> { self.op(&["rename", &Self::p(from), &Self::p(to)]).map(|_| ()) }
    fn delete(&self, file: &Path) -> Result<(), String> { self.op(&["delete", &Self::p(file)]).map(|_| ()) }
    fn mkdir(&self, dir: &Path) -> Result<(), String> { self.op(&["mkdir", &Self::p(dir)]).map(|_| ()) }
    fn exists(&self, path: &Path) -> bool { self.op(&["exists", &Self::p(path)]).ok().and_then(|v| v["exists"].as_bool()).unwrap_or(false) }
}

/// One file-system call for `Fs`, run in its own process: `fsop list|read|write|rename|delete|mkdir|exists …`.
pub fn fsop(args: &[String]) -> Value {
    let started = Instant::now();
    let mut value = fsop_inner(args);
    if let Some(object) = value.as_object_mut() { object.insert("ms".into(), json!(started.elapsed().as_secs_f64() * 1000.0)); }
    value
}

fn fsop_inner(args: &[String]) -> Value {
    let arg = |n: usize| args.get(n).cloned().unwrap_or_default();
    let outcome: Result<Value, std::io::Error> = (|| Ok(match arg(0).as_str() {
        "list" => {
            let mut names: Vec<String> = std::fs::read_dir(arg(1))?.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
            names.sort();
            json!({ "count": names.len(), "names": if names.len() > 1000 { Vec::new() } else { names } })
        }
        "read" => {
            use std::io::{Read, Seek, SeekFrom};
            let mut file = std::fs::File::open(arg(1))?;
            let mut bytes = Vec::new();
            if let (Ok(offset), Ok(length)) = (arg(2).parse::<u64>(), arg(3).parse::<u64>()) {
                file.seek(SeekFrom::Start(offset))?;
                file.take(length).read_to_end(&mut bytes)?;
            } else {
                file.read_to_end(&mut bytes)?;
            }
            json!({ "len": bytes.len(), "fnv": fnv(&bytes) })
        }
        "write" => { std::fs::write(arg(1), arg(2))?; json!({}) }
        "rename" => { std::fs::rename(arg(1), arg(2))?; json!({}) }
        "delete" => { std::fs::remove_file(arg(1))?; json!({}) }
        "mkdir" => { std::fs::create_dir(arg(1))?; json!({}) }
        "exists" => json!({ "exists": Path::new(&arg(1)).exists() }),
        other => json!({ "error": format!("unknown fsop {other}") }),
    }))();
    outcome.unwrap_or_else(|e| json!({ "error": e.to_string() }))
}

fn state(path: &Path) -> Value { service::state(&path.to_string_lossy()) }
fn offline(path: &Path) -> bool { cf::attributes(&path.to_string_lossy()).is_some_and(|a| a.2) }
fn id_at(path: &Path) -> Option<String> { state(path).get("id").and_then(|v| v.as_str()).map(str::to_string) }

fn attrib(flags: &[&str], path: &Path) -> Result<(), String> {
    let status = std::process::Command::new("attrib").args(flags).arg(path).status().map_err(|e| e.to_string())?;
    if status.success() { Ok(()) } else { Err(format!("attrib {flags:?} failed")) }
}

/// Runs the scenario in a new folder under `base`; the report, or the step that failed (with the report so far).
/// `fs_exe`: a `tavya-files` that runs `fsop` (the file system used from another process).
pub fn run(base: &Path, fs_exe: &Path) -> Result<Value, (String, Value)> { run_reporting(base, fs_exe, None) }

/// As `run`, writing the report to `report` too if a step gets stuck.
pub fn run_reporting(base: &Path, fs_exe: &Path, report: Option<PathBuf>) -> Result<Value, (String, Value)> {
    watchdog(report);
    let mut run = Run { steps: Vec::new(), started: Instant::now() };
    let tag = format!("selftest-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0));
    let folder = base.join(&tag);
    let state_dir = base.join(format!("{tag}.state"));
    let remote = MemoryRemote::sample();
    let mut id = String::new();
    let mut session: Option<Arc<Session>> = None;
    let mut watcher: Option<watch::Watcher> = None;
    let fs = Fs { exe: fs_exe.to_path_buf() };
    let outcome = scenario(&mut run, &fs, &folder, &state_dir, &remote, &tag, &mut id, &mut session, &mut watcher);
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
fn scenario(run: &mut Run, fs: &Fs, folder: &Path, state_dir: &Path, remote: &MemoryRemote, tag: &str, id: &mut String,
    session_out: &mut Option<Arc<Session>>, watcher_out: &mut Option<watch::Watcher>) -> Result<(), String> {
    let long = Duration::from_secs(60);
    run.step("register a sync root", || {
        let sid = register::user_sid().map_err(|e| e.message())?;
        *id = register::sync_root_id(&sid, tag);
        let icon = std::env::current_exe().map(|p| format!("{},0", p.display())).unwrap_or_default();
        let calls = register::register(id, &folder.to_string_lossy(), "tavya self-test", &icon, None).map_err(|e| format!("Register: {}", e.message()))?;
        let known = register::known(id);
        if known.get("byId").is_none_or(|v| v.is_null()) && known.get("explorer") != Some(&json!(true)) {
            return Err(format!("registered, but Windows doesn't know it: {known}"));
        }
        Ok(json!({ "id": id.clone(), "known": known, "calls": calls }))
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
        let names = fs.list(folder)?;
        if names != ["notes.txt", "photos", "site"] { return Err(format!("listed {names:?}")); }
        if !offline(&at("notes.txt")) { return Err("a file was downloaded by listing it".into()); }
        Ok(json!({ "names": names, "notes": state(&at("notes.txt")) }))
    })?;
    run.step("list data mounted below a repository's folders (site/data)", || {
        let names = fs.list(&at("site"))?;
        if names != ["data"] { return Err(format!("site listed {names:?}")); }
        let names = fs.list(&at("site/data"))?;
        if names != ["report.pdf"] { return Err(format!("site/data listed {names:?}")); }
        if !fs.holds(&at("site/data/report.pdf"), b"%PDF-1.7") { return Err("report.pdf: wrong bytes".into()); }
        Ok(json!({}))
    })?;
    run.step("hydrate a file on open (FETCH_DATA)", || {
        if !fs.holds(&at("notes.txt"), b"notes") { return Err(format!("read {:?}", fs.read(&at("notes.txt"), None))); }
        Ok(json!({ "after": state(&at("notes.txt")) }))
    })?;
    let big: Vec<u8> = (0..(24u32 << 20)).map(|n| (n % 251) as u8).collect();
    run.step("read a range of a big file (partial hydration)", || {
        remote.put("big.bin", &big);
        session.poke();
        wait("big.bin appears", long, || fs.exists(&at("big.bin")))?;
        let downloads = remote.calls("download");
        let page = fs.read(&at("big.bin"), Some((16 << 20, 4096)))?;
        if page != (4096, fnv(&big[16 << 20..(16 << 20) + 4096])) { return Err("wrong bytes".into()); }
        if !offline(&at("big.bin")) { return Err("the whole file was downloaded for one page".into()); }
        Ok(json!({ "downloads": remote.calls("download") - downloads, "after": state(&at("big.bin")) }))
    })?;
    run.step("Always keep on this device (pin) downloads it", || {
        attrib(&["+P"], &at("big.bin"))?;
        wait("hydrated", long, || !offline(&at("big.bin")))?;
        if !fs.holds(&at("big.bin"), &big) { return Err("wrong bytes".into()); }
        Ok(json!({ "after": state(&at("big.bin")) }))
    })?;
    run.step("Free up space (unpin) frees it", || {
        attrib(&["-P", "+U"], &at("big.bin"))?;
        wait("dehydrated", long, || offline(&at("big.bin")))?;
        Ok(json!({ "after": state(&at("big.bin")) }))
    })?;
    run.step("an edit is uploaded with expect, logged via sync", || {
        let commits = remote.calls("commit");
        fs.write(&at("notes.txt"), "edited on Windows")?;
        wait("uploaded", long, || remote.bytes("notes.txt").as_deref() == Some(&b"edited on Windows"[..]))?;
        wait("in sync with tavya's version", long, || state(&at("notes.txt")).get("version").and_then(|v| v.as_str()) == remote.version("notes.txt").as_deref())?;
        Ok(json!({ "commits": remote.calls("commit") - commits, "after": state(&at("notes.txt")) }))
    })?;
    run.step("an app overwriting a pinned file (CREATE_ALWAYS) edits the same item", || {
        // Pinned and downloaded, then written as Node's writeFile and many apps write: a new file in its place, which
        // Windows no longer counts as a placeholder. It is the same item's new version, not a second file.
        attrib(&["+P"], &at("notes.txt"))?;
        wait("pinned and downloaded", long, || !offline(&at("notes.txt")))?;
        let id = id_at(&at("notes.txt")).ok_or("no id")?;
        let paths = remote.paths().len();
        fs.write(&at("notes.txt"), "overwritten on Windows")?;
        wait("uploaded", long, || remote.bytes("notes.txt").as_deref() == Some(&b"overwritten on Windows"[..]))?;
        wait("a placeholder again, in sync", long, || state(&at("notes.txt")).get("inSync").and_then(|v| v.as_bool()) == Some(true))?;
        if id_at(&at("notes.txt")).as_deref() != Some(id.as_str()) { return Err("the id changed".into()); }
        if remote.paths().len() != paths { return Err(format!("a second file was made on tavya: {:?}", remote.paths())); }
        attrib(&["-P"], &at("notes.txt"))?;
        Ok(json!({ "id": id, "after": state(&at("notes.txt")) }))
    })?;
    run.step("a rename keeps the item (NOTIFY_RENAME)", || {
        fs.list(&at("photos"))?;
        let before = id_at(&at("photos/trip.jpg")).ok_or("no id")?;
        let version = remote.version("photos/trip.jpg");
        fs.rename(&at("photos/trip.jpg"), &at("photos/beach.jpg"))?;
        if !remote.exists("photos/beach.jpg") || remote.exists("photos/trip.jpg") { return Err("not renamed on tavya".into()); }
        if remote.version("photos/beach.jpg") != version { return Err("renamed as a new file".into()); }
        if id_at(&at("photos/beach.jpg")).as_deref() != Some(before.as_str()) { return Err("the id changed".into()); }
        Ok(json!({ "id": before }))
    })?;
    run.step("a folder and a file made here are uploaded", || {
        fs.mkdir(&at("docs"))?;
        fs.write(&at("docs/new.txt"), "made on Windows")?;
        wait("uploaded", long, || remote.bytes("docs/new.txt").as_deref() == Some(&b"made on Windows"[..]))?;
        wait("a placeholder in sync", long, || state(&at("docs/new.txt")).get("inSync") == Some(&json!(true)))?;
        Ok(json!({ "after": state(&at("docs/new.txt")) }))
    })?;
    run.step("a delete goes to tavya's Trash (NOTIFY_DELETE)", || {
        fs.delete(&at("docs/new.txt"))?;
        wait("deleted on tavya", long, || !remote.exists("docs/new.txt"))?;
        Ok(json!({}))
    })?;
    run.step("an app's safe save stays an edit of the same item", || {
        fs.write(&at("report.docx"), "version 1")?;
        wait("uploaded", long, || remote.bytes("report.docx").as_deref() == Some(&b"version 1"[..]) && id_at(&at("report.docx")).is_some())?;
        let first = id_at(&at("report.docx")).ok_or("no id")?;
        // As Word saves: the document renamed away, the new one moved in, the old one deleted.
        fs.rename(&at("report.docx"), &at("~WRL0001.tmp"))?;
        fs.write(&at("~WRD0002.tmp"), "version 2")?;
        fs.rename(&at("~WRD0002.tmp"), &at("report.docx"))?;
        fs.delete(&at("~WRL0001.tmp"))?;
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
        wait("new contents", long, || fs.holds(&at("notes.txt"), b"from the web"))?;
        wait("renamed", long, || fs.exists(&at("photos/sea.jpg")) && !fs.exists(&at("photos/beach.jpg")))?;
        wait("added", long, || fs.exists(&at("photos/new.jpg")))?;
        remote.remove("photos/new.jpg");
        session.poke();
        wait("removed", long, || !fs.exists(&at("photos/new.jpg")))?;
        Ok(json!({}))
    })?;
    run.step("a conflict keeps both: name (conflict, <device>).ext", || {
        let _ = fs.read(&at("notes.txt"), None);
        remote.put("notes.txt", b"changed on tavya");
        fs.write(&at("notes.txt"), "changed here")?;
        let copy = at("notes (conflict, Test PC).txt");
        wait("the copy here", long, || fs.holds(&copy, b"changed here"))?;
        wait("the copy on tavya", long, || remote.bytes("notes (conflict, Test PC).txt").as_deref() == Some(&b"changed here"[..]))?;
        wait("tavya's version at the file", long, || fs.holds(&at("notes.txt"), b"changed on tavya"))?;
        Ok(json!({}))
    })?;
    run.step("a full storage is shown with its reason", || {
        remote.refuse_writes(Some(RemoteError::Quota("Your organization’s tavya storage is full.".into())));
        fs.write(&at("photos/full.jpg"), "x")?;
        wait("the reason", long, || session.problem().is_some_and(|p| p.contains("full")))?;
        let problem = session.problem();
        remote.refuse_writes(None);
        Ok(json!({ "problem": problem }))
    })?;
    run.step("lost write access is shown with its reason", || {
        remote.set_writable("top", false);
        session.poke();
        std::thread::sleep(Duration::from_secs(2));
        fs.write(&at("photos/late.jpg"), "x")?;
        wait("the reason", long, || session.problem().is_some_and(|p| p.contains("can")))?;
        let problem = session.problem();
        remote.set_writable("top", true);
        Ok(json!({ "problem": problem }))
    })?;
    Ok(())
}

/// The default folder for `tavya-files selftest`: in the user's profile, not under the hidden AppData (Windows refuses
/// to look a sync root there up by id: UNABLE_TO_MASK_PATH).
pub fn default_base() -> PathBuf {
    PathBuf::from(std::env::var("USERPROFILE").unwrap_or_else(|_| ".".into())).join("tavya-selftest")
}

/// The Cloud Files layer at size on this Windows (`tavya-files bench`): Explorer's view of it, timed inside another
/// process as an app would see it, over the engine's in-memory tavya (no network or server: what Windows and this layer
/// add; the server's own share is measured by benchmarks/files-sync-engine.ts). A folder of `files` files opened
/// (FETCH_PLACEHOLDERS: every page, placeholders in batches), `rows` new files tavya added to a folder open here (pull →
/// placeholders), and a file of `big_gib` GiB read by its first, last and a 64 MiB range (FETCH_DATA by range).
pub fn bench(base: &Path, fs_exe: &Path, files: u32, rows: u32, big_gib: u64) -> Result<Value, String> {
    let fs = Fs { exe: fs_exe.to_path_buf() };
    let tag = format!("bench-{}", std::process::id());
    let folder = base.join(&tag);
    let state_dir = base.join(format!("{tag}.state"));
    let remote = MemoryRemote::new();
    remote.add_place("top", "", "data", true);
    let t = Instant::now();
    for n in 0..files { remote.put(&format!("big/IMG_{n:06}.jpg"), format!("photo {n}").as_bytes()); }
    // Zeros, allocated lazily by the system: only the pages read are ever touched.
    remote.put_arc("video.mov", Arc::new(vec![0u8; (big_gib << 30) as usize]));
    let setup_ms = t.elapsed().as_millis() as u64;
    let sid = register::user_sid().map_err(|e| e.message())?;
    let id = register::sync_root_id(&sid, &tag);
    let icon = std::env::current_exe().map(|p| format!("{},0", p.display())).unwrap_or_default();
    register::register(&id, &folder.to_string_lossy(), "tavya bench", &icon, None).map_err(|e| e.message())?;
    let engine = SyncEngine::with_remote(Box::new(remote.clone()), &state_dir.to_string_lossy(), "Bench PC").map_err(|e| e.to_string())?;
    let root = Root { project_id: tag.clone(), name: "bench".into(), server: "memory".into(), device: "Bench PC".into(),
        folder: folder.to_string_lossy().into(), sync_root_id: id.clone() };
    let session = Session::new(root, engine, &state_dir)?;
    let outcome = (|| -> Result<Value, String> {
        session.connect().map_err(|e| e.message())?;
        let sink = session.clone();
        let _watcher = watch::Watcher::start(&session.folder, move |event| match event {
            watch::Event::Changed(path) => sink.changed(path),
            watch::Event::Overflow => sink.overflowed(),
        }).map_err(|e| e.message())?;
        let runner = session.clone();
        std::thread::spawn(move || runner.run());
        fs.list(&folder)?;
        // ── opening a folder of `files` files ──
        let (count, first_ms) = fs.count(&folder.join("big"))?;
        let (again, again_ms) = fs.count(&folder.join("big"))?;
        if count != files as u64 || again != count { return Err(format!("listed {count}, then {again}, of {files}")); }
        // ── `rows` files tavya added to a folder open here ──
        remote.put("burst/first.txt", b"first");
        session.poke();
        wait("the burst folder", Duration::from_secs(60), || fs.exists(&folder.join("burst").join("first.txt")))?;
        fs.list(&folder.join("burst"))?;
        for n in 0..rows { remote.put(&format!("burst/f{n:05}.txt"), format!("row {n}").as_bytes()); }
        let t = Instant::now();
        session.poke();
        wait("the new placeholders", Duration::from_secs(600), || fs.count(&folder.join("burst")).map(|c| c.0 == rows as u64 + 1).unwrap_or(false))?;
        let apply_ms = t.elapsed().as_secs_f64() * 1000.0;
        // ── a `big_gib` GiB file ──
        let video = folder.join("video.mov");
        let size = big_gib << 30;
        let (_, first_mib_ms) = fs.timed_read(&video, 0, 1 << 20)?;
        let (_, last_mib_ms) = fs.timed_read(&video, size - (1 << 20), 1 << 20)?;
        let (got, range_ms) = fs.timed_read(&video, 1 << 30, 64 << 20)?;
        if got != 64 << 20 { return Err(format!("read {got} of 64 MiB")); }
        let mib_per_s = 64.0 / (range_ms / 1000.0);
        let on_disk = cf::on_disk(&video.to_string_lossy()).unwrap_or(0);
        Ok(json!({
            "list": { "files": files, "firstOpenMs": first_ms, "againMs": again_ms },
            "apply": { "rows": rows, "signalToPlaceholdersMs": apply_ms },
            "open": { "sizeGiB": big_gib, "first1MiBMs": first_mib_ms, "last1MiBMs": last_mib_ms, "range64MiBMs": range_ms,
                "readMiBps": mib_per_s, "wholeFileEstimateS": (size as f64 / (1 << 20) as f64) / mib_per_s, "onDiskAfterMiB": on_disk as f64 / (1 << 20) as f64 },
        }))
    })();
    session.disconnect();
    let _ = register::unregister(&id);
    let _ = std::fs::remove_dir_all(&folder);
    let _ = std::fs::remove_dir_all(&state_dir);
    let result = outcome?;
    Ok(json!({ "at": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0),
        "windows": windows_version(), "cpus": std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0),
        "setupMs": setup_ms, "providerPeakMiB": peak_mib(), "remote": "in-memory tavya (tavya_sync::memory)", "results": result,
        // Where the first listing's time went (the provider's own log: engine vs placeholders made).
        "providerLog": std::fs::read_to_string(service::home().join("provider.log")).unwrap_or_default().lines()
            .filter(|l| (l.contains(&tag) && (l.contains("items from the engine") || l.contains("placeholders made"))) || l.contains(" fetch "))
            .map(str::to_string).collect::<Vec<_>>() }))
}

/// This process's peak working set (it is the provider here).
fn peak_mib() -> f64 {
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows::Win32::System::Threading::GetCurrentProcess;
    let mut counters = PROCESS_MEMORY_COUNTERS { cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32, ..Default::default() };
    unsafe { let _ = GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, counters.cb); }
    counters.PeakWorkingSetSize as f64 / (1 << 20) as f64
}
