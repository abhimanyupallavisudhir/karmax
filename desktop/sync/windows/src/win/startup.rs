//! Open at login for the Store's copy (the MSIX). A packaged app's registry writes go to its own private hive, so the
//! Run key Electron's `setLoginItemSettings` writes is never read by Windows there. The Store copy has one startup task
//! instead (`tavyaFiles`, desktop/build/appx-extensions.xml), which Windows lists under Settings → Apps → Startup: it
//! starts `tavya-files.exe` with no arguments at sign-in, and that also opens the app hidden in the tray when the
//! person turned Open at login on (a file in the layer's home, [`wanted`]). The app runs this command as its child, so
//! it has the package's identity; outside a package there is no task and it answers an error.

use serde_json::{json, Value};
use std::path::PathBuf;
use windows::core::HSTRING;
use windows::ApplicationModel::{StartupTask, StartupTaskState};

/// The package's startup task (desktop/build/appx-extensions.xml).
pub const TASK: &str = "tavyaFiles";

/// Present while the person wants the app opened at sign-in.
pub fn wanted() -> PathBuf { super::service::home().join("open-at-login") }

fn named(state: StartupTaskState) -> &'static str {
    if state == StartupTaskState::Enabled { "enabled" }
    else if state == StartupTaskState::EnabledByPolicy { "enabledByPolicy" }
    else if state == StartupTaskState::DisabledByUser { "disabledByUser" }
    else if state == StartupTaskState::DisabledByPolicy { "disabledByPolicy" }
    else { "disabled" }
}

/// Open at login, after turning it on (`Some(true)`) or off (`Some(false)`): on while the person wants it and the task
/// may run. Turning on asks Windows to enable the task, which it refuses without a prompt when the person turned it
/// off in Settings or Task Manager (`disabledByUser`): only they can turn it back on there. Turning off never disables
/// the task, which File Explorer's folders need.
pub fn startup(change: Option<bool>) -> Result<Value, String> {
    let task = StartupTask::GetAsync(&HSTRING::from(TASK)).and_then(|operation| operation.join())
        .map_err(|error| format!("Open at login isn't available in this copy of tavya ({error})."))?;
    let mut state = task.State().map_err(|error| format!("Windows refused: {error}"))?;
    match change {
        Some(true) => {
            if let Some(dir) = wanted().parent() { std::fs::create_dir_all(dir).map_err(|e| e.to_string())?; }
            std::fs::write(wanted(), b"").map_err(|e| e.to_string())?;
            if state == StartupTaskState::Disabled {
                state = task.RequestEnableAsync().and_then(|operation| operation.join()).map_err(|error| format!("Windows refused: {error}"))?;
            }
        }
        Some(false) => { let _ = std::fs::remove_file(wanted()); }
        None => {}
    }
    let runs = state == StartupTaskState::Enabled || state == StartupTaskState::EnabledByPolicy;
    Ok(json!({ "task": TASK, "state": named(state), "enabled": runs && wanted().exists() }))
}

/// At sign-in (the startup task, no arguments): opens the app hidden in the tray when the person wants it. The app is
/// `tavya.exe` beside the `resources` folder this executable is in.
pub fn open_app_at_login() {
    if !wanted().exists() { return; }
    let Some(app) = std::env::current_exe().ok().and_then(|exe| exe.parent()?.parent().map(|dir| dir.join("tavya.exe"))) else { return };
    if !app.exists() { super::service::log(&format!("open at login: no app at {}", app.display())); return; }
    use std::os::windows::process::CommandExt;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    let started = std::process::Command::new(&app).arg("--hidden").creation_flags(DETACHED_PROCESS)
        .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn();
    super::service::log(&format!("open at login: {}", if started.is_ok() { "app started" } else { "app did not start" }));
}
