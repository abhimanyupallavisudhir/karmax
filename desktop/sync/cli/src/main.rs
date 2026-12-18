//! `tavya-sync`: tavya's sync engine driven from a shell, by Files path — what the integration test
//! (tests/files-sync-engine.test.ts) and the benchmarks (benchmarks/files-sync-engine.ts) run
//! against a real server. Each command prints one JSON value; a refusal prints {"error", "message"}
//! and exits 2.
//!
//!   TAVYA_TOKEN=… tavya-sync --server URL --project ID --state DIR [--device NAME] <command>
//!
//! Commands: ls <path> | pull | anchor | changes <anchor> | get <path> <dest> | range <path> <offset> <length> <dest>
//!           | put <path> <source> | mkdir <path> | mv <from> <to> | rm <path> | bench-list <path> | bench-first <path> <bytes> [offset]

use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Instant;
use tavya_sync::{Credentials, EngineConfig, Item, ItemChanges, ItemKind, SyncEngine, SyncError};

struct EnvToken;
impl Credentials for EnvToken {
    fn token(&self) -> Option<String> { std::env::var("TAVYA_TOKEN").ok() }
}

fn item(i: &Item) -> Value {
    json!({ "id": i.id, "parent": i.parent_id, "name": i.name, "path": i.path, "kind": if i.kind == ItemKind::Folder { "folder" } else { "file" },
        "size": i.size, "version": i.content_version, "capabilities": {
            "read": i.capabilities.read, "write": i.capabilities.write_contents, "add": i.capabilities.add_children,
            "rename": i.capabilities.rename, "delete": i.capabilities.delete } })
}

fn error(e: &SyncError) -> Value {
    let kind = match e {
        SyncError::NotFound { .. } => "not-found", SyncError::NameTaken { .. } => "name-taken", SyncError::DeletionRejected { .. } => "deletion-rejected",
        SyncError::QuotaFull { .. } => "quota-full", SyncError::ReadOnly { .. } => "read-only", SyncError::NotAuthenticated => "not-authenticated",
        SyncError::Offline { .. } => "offline", SyncError::Cancelled => "cancelled", SyncError::AnchorExpired => "anchor-expired", SyncError::Failed { .. } => "failed",
    };
    json!({ "error": kind, "message": e.to_string() })
}

/// Every page of a folder; how many pages.
fn all(engine: &SyncEngine, id: &str) -> Result<(Vec<Item>, u32), SyncError> {
    all_timed(engine, id).map(|(items, pages, _)| (items, pages))
}

/// Every page of a folder, with the slowest page's time (ms): what Finder waits for at most between pages.
fn all_timed(engine: &SyncEngine, id: &str) -> Result<(Vec<Item>, u32, f64), SyncError> {
    let mut items = Vec::new();
    let mut page = None;
    let mut pages = 0;
    let mut slowest: f64 = 0.0;
    loop {
        let started = Instant::now();
        let got = engine.enumerate(id.to_string(), page)?;
        slowest = slowest.max(started.elapsed().as_secs_f64() * 1000.0);
        pages += 1;
        items.extend(got.items);
        match got.next_page { Some(next) => page = Some(next), None => return Ok((items, pages, slowest)) }
    }
}

/// The item at a Files path, enumerating the folders on the way (as Finder does when they are opened).
fn open(engine: &SyncEngine, path: &str) -> Result<Item, SyncError> {
    let mut current = engine.item("root".into())?;
    for segment in path.split('/').filter(|s| !s.is_empty()) {
        let (items, _) = all(engine, &current.id)?;
        current = items.into_iter().find(|i| i.name == segment).ok_or_else(|| SyncError::NotFound { message: format!("Nothing at {path}") })?;
    }
    Ok(current)
}

/// The process's peak memory (Linux), for benchmarks.
fn peak_rss_mb() -> Option<f64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find(|l| l.starts_with("VmHWM:"))?;
    line.split_whitespace().nth(1)?.parse::<f64>().ok().map(|kb| (kb / 1024.0 * 10.0).round() / 10.0)
}

fn split(path: &str) -> (&str, &str) { path.rsplit_once('/').unwrap_or(("", path)) }

fn run(engine: &SyncEngine, command: &[String]) -> Result<Value, SyncError> {
    let arg = |n: usize| command.get(n).cloned().unwrap_or_default();
    match command.first().map(String::as_str).unwrap_or("") {
        "ls" => { let folder = open(engine, &arg(1))?; let (items, _) = all(engine, &folder.id)?; Ok(json!(items.iter().map(item).collect::<Vec<_>>())) }
        "stat" => Ok(item(&open(engine, &arg(1))?)),
        "pull" => {
            let started = Instant::now();
            let r = engine.pull()?;
            Ok(json!({ "changed": r.changed, "applied": r.applied, "relisted": r.relisted, "ms": started.elapsed().as_secs_f64() * 1000.0 }))
        }
        "anchor" => Ok(json!(engine.current_anchor()?)),
        "changes" => {
            let page = engine.changes_since(arg(1), 10_000)?;
            Ok(json!({ "updated": page.updated.iter().map(item).collect::<Vec<_>>(), "deleted": page.deleted, "anchor": page.anchor, "more": page.more }))
        }
        "get" => { let file = open(engine, &arg(1))?; Ok(item(&engine.fetch(file.id, arg(2), None, None)?)) }
        "range" => {
            let file = open(engine, &arg(1))?;
            Ok(item(&engine.fetch_range(file.id, None, arg(2).parse().unwrap_or(0), arg(3).parse().unwrap_or(0), arg(4), None)?))
        }
        "put" => {
            let path = arg(1);
            match open(engine, &path) {
                Ok(existing) => {
                    let base = std::env::var("TAVYA_BASE_VERSION").ok().unwrap_or(existing.content_version.clone());
                    let done = engine.modify(existing.id, Some(base), ItemChanges { contents: Some(arg(2)), ..Default::default() }, None, None)?;
                    Ok(json!({ "item": item(&done.item), "conflictCopy": done.conflict_copy.as_ref().map(item) }))
                }
                Err(SyncError::NotFound { .. }) => {
                    let (folder, name) = split(&path);
                    let parent = open(engine, folder)?;
                    Ok(json!({ "item": item(&engine.create(parent.id, name.into(), ItemKind::File, Some(arg(2)), None, None)?) }))
                }
                Err(e) => Err(e),
            }
        }
        "mkdir" => { let target = arg(1); let (folder, name) = split(&target); let parent = open(engine, folder)?; Ok(item(&engine.create(parent.id, name.into(), ItemKind::Folder, None, None, None)?)) }
        "mv" => {
            let source = open(engine, &arg(1))?;
            let to = arg(2);
            let (folder, name) = split(to.as_str());
            let parent = open(engine, folder)?;
            Ok(item(&engine.modify(source.id, None, ItemChanges { name: Some(name.into()), parent_id: Some(parent.id), contents: None }, None, None)?.item))
        }
        "rm" => {
            // The version the person saw (an OS passes its own; TAVYA_BASE_VERSION stands in for it), else the one listed now.
            let target = open(engine, &arg(1))?;
            let base = std::env::var("TAVYA_BASE_VERSION").ok().unwrap_or(target.content_version);
            engine.delete(target.id, Some(base), true)?;
            Ok(json!({ "deleted": arg(1) }))
        }
        "bench-list" => {
            let folder = open(engine, &arg(1))?;
            let started = Instant::now();
            let (items, pages, slowest) = all_timed(engine, &folder.id)?;
            let cold = started.elapsed().as_secs_f64() * 1000.0;
            let started = Instant::now();
            let (_, _, slowest_again) = all_timed(engine, &folder.id)?;
            Ok(json!({ "items": items.len(), "pages": pages, "ms": cold, "slowestPageMs": slowest,
                "againMs": started.elapsed().as_secs_f64() * 1000.0, "slowestPageAgainMs": slowest_again }))
        }
        "bench-first" => {
            let file = open(engine, &arg(1))?;
            let bytes: u64 = arg(2).parse().unwrap_or(65_536);
            let offset: u64 = arg(3).parse().unwrap_or(0);
            let destination = std::env::temp_dir().join("tavya-sync-first-bytes");
            let started = Instant::now();
            let got = engine.fetch_range(file.id.clone(), None, offset, bytes, destination.to_string_lossy().into(), None)?;
            let ms = started.elapsed().as_secs_f64() * 1000.0;
            let _ = std::fs::remove_file(&destination);
            Ok(json!({ "size": got.size, "bytes": bytes, "offset": offset, "ms": ms }))
        }
        other => Err(SyncError::Failed { message: format!("unknown command {other:?}") }),
    }
}

fn main() {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let mut option = |name: &str| -> Option<String> {
        let at = args.iter().position(|a| a == name)?;
        let value = args.get(at + 1).cloned();
        args.drain(at..(at + 2).min(args.len()));
        value
    };
    let (Some(server), Some(project), Some(state)) = (option("--server"), option("--project"), option("--state")) else {
        eprintln!("usage: TAVYA_TOKEN=… tavya-sync --server URL --project ID --state DIR [--device NAME] <command> …");
        std::process::exit(64);
    };
    let device = option("--device").unwrap_or_else(|| "tavya-sync".into());
    let config = EngineConfig { server, project_id: project, device_name: device, state_dir: state };
    let result = SyncEngine::open(config, Arc::new(EnvToken)).and_then(|engine| run(&engine, &args));
    match result {
        Ok(mut value) => {
            // What a benchmark reads (benchmarks/files-sync-engine.ts): the process's peak memory.
            let measured = matches!(args.first().map(String::as_str), Some("pull" | "bench-list" | "bench-first"));
            if let (true, Some(object), Some(peak)) = (measured, value.as_object_mut(), peak_rss_mb()) { object.insert("peakRssMb".into(), json!(peak)); }
            println!("{value}")
        }
        Err(e) => { println!("{}", error(&e)); std::process::exit(2); }
    }
}
