//! `tavya-files`: tavya in File Explorer (Windows). Each command prints one JSON value; a refusal prints
//! `{"error": "…"}` and exits 2.
//!
//!   tavya-files run                            the provider (started by the app, and at sign-in; one per user)
//!   tavya-files                                at sign-in (the Store copy's startup task): the provider, and the app hidden if Open at login is on
//!   tavya-files add --project P --name N --server URL --device D [--expires MS] [--trash URL]   (token on stdin)
//!   tavya-files remove --project P             → {removed, revoked, kept?}: its token is revoked at tavya
//!   tavya-files uninstall                      every project out of File Explorer (the installer's uninstall)
//!   tavya-files status | signal | reload | quit | folder --project P | state <path> | registered
//!   tavya-files startup [--enable|--disable]  the Store copy's Open at login (through its startup task tavyaFiles)
//!   tavya-files bench [--files N] [--rows N] [--big-gib N] [--folder DIR]   the layer at size over an in-memory tavya
//!   tavya-files selftest [--folder DIR] [--report FILE]  a sync root end to end over an in-memory tavya (CI: unpackaged and in the MSIX)

use serde_json::{json, Value};

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|at| args.get(at + 1)).cloned()
}

#[cfg(windows)]
fn command(args: &[String]) -> Result<Value, String> {
    use tavya_cloud_files::win::service;
    let need = |name: &str| flag(args, name).ok_or_else(|| format!("missing {name}"));
    match args.first().map(String::as_str).unwrap_or("login") {
        "run" => std::process::exit(service::run()),
        // The Store copy's startup task at sign-in: the provider, and the app too when Open at login is on.
        "login" => { tavya_cloud_files::win::startup::open_app_at_login(); std::process::exit(service::run()) }
        "add" => {
            let mut token = String::new();
            std::io::Read::read_to_string(&mut std::io::stdin(), &mut token).map_err(|e| e.to_string())?;
            let token = token.trim();
            if token.is_empty() { return Err("no token on stdin".into()); }
            let expires = flag(args, "--expires").and_then(|e| e.parse().ok());
            service::add(&need("--project")?, &need("--name")?, &need("--server")?, &need("--device")?, token, expires, flag(args, "--trash").as_deref())
        }
        "remove" => service::remove(&need("--project")?),
        "status" => Ok(service::status()),
        "signal" => Ok(json!({ "signalled": service::tell("signal") })),
        "reload" => Ok(json!({ "reloaded": service::tell("reload") })),
        "quit" => Ok(json!({ "quit": service::tell("quit") })),
        "uninstall" => Ok(service::uninstall()),
        "folder" => service::folder(&need("--project")?),
        "state" => Ok(service::state(args.get(1).map(String::as_str).unwrap_or(""))),
        "registered" => Ok(service::registered()),
        "startup" => tavya_cloud_files::win::startup::startup(if args.iter().any(|a| a == "--enable") { Some(true) }
            else if args.iter().any(|a| a == "--disable") { Some(false) } else { None }),
        "fsop" => Ok(tavya_cloud_files::win::selftest::fsop(&args[1..])),
        "bench" => {
            let base = flag(args, "--folder").map(std::path::PathBuf::from).unwrap_or_else(tavya_cloud_files::win::selftest::default_base);
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let number = |name: &str, default: u64| flag(args, name).and_then(|v| v.parse().ok()).unwrap_or(default);
            tavya_cloud_files::win::selftest::bench(&base, &exe, number("--files", 100_000) as u32, number("--rows", 10_000) as u32, number("--big-gib", 5))
        }
        "selftest" => {
            let base = flag(args, "--folder").map(std::path::PathBuf::from).unwrap_or_else(tavya_cloud_files::win::selftest::default_base);
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let outcome = tavya_cloud_files::win::selftest::run_reporting(&base, &exe, flag(args, "--report").map(std::path::PathBuf::from));
            // Inside an MSIX (Invoke-CommandInDesktopPackage) nothing reads stdout: the report goes to a file too.
            if let Some(file) = flag(args, "--report") {
                let written = match &outcome { Ok(report) => json!({ "ok": true, "report": report }), Err((why, report)) => json!({ "ok": false, "error": why, "report": report }) };
                let _ = std::fs::write(file, serde_json::to_vec_pretty(&written).unwrap_or_default());
            }
            match outcome {
                Ok(report) => Ok(report),
                Err((why, report)) => { println!("{report}"); Err(why) }
            }
        }
        other => Err(format!("unknown command {other}")),
    }
}

#[cfg(not(windows))]
fn command(args: &[String]) -> Result<Value, String> {
    match args.first().map(String::as_str).unwrap_or("login") {
        "status" => Ok(json!({ "available": false, "reason": "File Explorer sync is for Windows.", "roots": [] })),
        _ => Err("tavya-files runs on Windows".into()),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match command(&args) {
        Ok(value) => println!("{value}"),
        Err(message) => { println!("{}", json!({ "error": message })); std::process::exit(2); }
    }
}
