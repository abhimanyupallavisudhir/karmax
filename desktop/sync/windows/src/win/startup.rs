//! Open at login for the Store's copy (the MSIX). A packaged app's registry writes go to its own private hive, so the
//! Run key Electron's `setLoginItemSettings` writes is never read by Windows there: a Store copy turns itself on at
//! sign-in through the startup task its manifest declares instead (`tavyaApp`: `app\tavya.exe --hidden`,
//! desktop/build/appx-extensions.xml), which Windows lists under Settings → Apps → Startup. The app runs this command
//! as its child, so it has the package's identity; outside a package there is no task and it answers an error.

use serde_json::{json, Value};
use windows::core::HSTRING;
use windows::ApplicationModel::{StartupTask, StartupTaskState};

/// The app's startup task (desktop/build/appx-extensions.xml).
pub const APP_TASK: &str = "tavyaApp";

fn named(state: StartupTaskState) -> &'static str {
    if state == StartupTaskState::Enabled { "enabled" }
    else if state == StartupTaskState::EnabledByPolicy { "enabledByPolicy" }
    else if state == StartupTaskState::DisabledByUser { "disabledByUser" }
    else if state == StartupTaskState::DisabledByPolicy { "disabledByPolicy" }
    else { "disabled" }
}

/// The task's state, after turning it on (`Some(true)`) or off (`Some(false)`). Turning on asks Windows, which
/// refuses without a prompt when the person turned it off in Settings or Task Manager (`disabledByUser`): only they
/// can turn it back on there.
pub fn startup(change: Option<bool>) -> Result<Value, String> {
    let task = StartupTask::GetAsync(&HSTRING::from(APP_TASK)).and_then(|operation| operation.join())
        .map_err(|error| format!("Open at login isn't available in this copy of tavya ({error})."))?;
    let state = match change {
        Some(true) => task.RequestEnableAsync().and_then(|operation| operation.join()),
        Some(false) => task.Disable().and_then(|()| task.State()),
        None => task.State(),
    }.map_err(|error| format!("Windows refused: {error}"))?;
    Ok(json!({ "task": APP_TASK, "state": named(state),
        "enabled": state == StartupTaskState::Enabled || state == StartupTaskState::EnabledByPolicy }))
}
