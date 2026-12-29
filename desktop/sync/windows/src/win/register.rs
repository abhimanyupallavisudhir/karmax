//! Sync roots: one per project, registered with Windows' StorageProviderSyncRootManager, which puts the folder in
//! Explorer's navigation pane with tavya's name and icon and gives it the cloud states, *Always keep on this device*
//! and *Free up space*. It works from an unpackaged app (the direct download) and from the MSIX (the Store); the
//! Windows runner checks both (desktop.yml).

use std::time::Duration;
use windows::core::{HRESULT, HSTRING};
use windows::Foundation::Uri;
use windows::Storage::Provider::*;
use windows::Storage::StorageFolder;
use windows::Win32::Foundation::{HLOCAL, LocalFree};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

/// This user's SID (`S-1-5-21-…`): sync root ids are `provider!SID!account`.
pub fn user_sid() -> windows::core::Result<String> {
    unsafe {
        let mut token = Default::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)?;
        let mut needed = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
        let mut buffer = vec![0u8; needed as usize];
        GetTokenInformation(token, TokenUser, Some(buffer.as_mut_ptr() as *mut _), needed, &mut needed)?;
        let _ = windows::Win32::Foundation::CloseHandle(token);
        let user = &*(buffer.as_ptr() as *const TOKEN_USER);
        let mut text = windows::core::PWSTR::null();
        ConvertSidToStringSidW(user.User.Sid, &mut text)?;
        let sid = text.to_string().unwrap_or_default();
        let _ = LocalFree(Some(HLOCAL(text.0 as *mut _)));
        Ok(sid)
    }
}

pub fn sync_root_id(sid: &str, project_id: &str) -> String { format!("tavya!{sid}!{project_id}") }

/// Whether this Windows has sync roots (Windows 10 1809 and later).
pub fn supported() -> bool { StorageProviderSyncRootManager::IsSupported().unwrap_or(false) }

/// *Element not found* (ERROR_NOT_FOUND): what Register now and then answers the MSIX's first call on a fresh
/// Windows, and not the next (crate::retry). Tried again after these waits, 3.75 s in all.
const NOT_FOUND: HRESULT = HRESULT(0x8007_0490u32 as i32);
const REGISTER_WAITS: [Duration; 4] =
    [Duration::from_millis(250), Duration::from_millis(500), Duration::from_secs(1), Duration::from_secs(2)];

/// Registers `folder` (made if missing) as the sync root `id`, shown in Explorer as `display` with `icon`
/// (`C:\…\tavya-files.exe,0`). Gives back how many calls to Register it took.
pub fn register(id: &str, folder: &str, display: &str, icon: &str, trash: Option<&str>) -> windows::core::Result<u32> {
    // StorageFolder refuses a path with forward slashes (UNABLE_TO_MASK_PATH): Windows' own separators only.
    let folder = &folder.replace('/', "\\");
    std::fs::create_dir_all(folder).map_err(|e| windows::core::Error::new(windows::core::HRESULT(0x80004005u32 as i32), e.to_string()))?;
    let info = StorageProviderSyncRootInfo::new()?;
    info.SetId(&HSTRING::from(id))?;
    let path = StorageFolder::GetFolderFromPathAsync(&HSTRING::from(folder))?.join()?;
    info.SetPath(&path)?;
    info.SetDisplayNameResource(&HSTRING::from(display))?;
    info.SetIconResource(&HSTRING::from(icon))?;
    // Partial: a file is downloaded as far as it is read (a video's first seconds, a PDF's first pages), by range.
    info.SetHydrationPolicy(StorageProviderHydrationPolicy::Partial)?;
    info.SetHydrationPolicyModifier(StorageProviderHydrationPolicyModifier::StreamingAllowed)?;
    // Folders are listed when first opened.
    info.SetPopulationPolicy(StorageProviderPopulationPolicy::Full)?;
    info.SetInSyncPolicy(StorageProviderInSyncPolicy::PreserveInsyncForSyncEngine)?;
    info.SetHardlinkPolicy(StorageProviderHardlinkPolicy::None)?;
    info.SetShowSiblingsAsGroup(false)?;
    info.SetVersion(&HSTRING::from("1"))?;
    info.SetAllowPinning(true)?;
    if let Some(trash) = trash { info.SetRecycleBinUri(&Uri::CreateUri(&HSTRING::from(trash))?)?; }
    let ((), calls) = crate::retry::retry(&REGISTER_WAITS, |e: &windows::core::Error| e.code() == NOT_FOUND, std::thread::sleep,
        || StorageProviderSyncRootManager::Register(&info))?;
    Ok(calls)
}

pub fn unregister(id: &str) -> windows::core::Result<()> { StorageProviderSyncRootManager::Unregister(&HSTRING::from(id)) }

/// What Windows knows of sync root `id`: by its id (StorageProviderSyncRootManager), in the list of current roots, and
/// in Explorer's registration (`HKLM\…\Explorer\SyncRootManager\<id>`, which puts it in the navigation pane).
pub fn known(id: &str) -> serde_json::Value {
    let by_id = StorageProviderSyncRootManager::GetSyncRootInformationForId(&HSTRING::from(id))
        .and_then(|info| info.Path()).and_then(|folder| folder.Path()).map(|p| p.to_string_lossy());
    let listed = current().iter().any(|(i, _)| i == id);
    let in_explorer = {
        use windows::Win32::System::Registry::*;
        let mut key = HKEY::default();
        let path = format!("SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\{id}");
        let opened = unsafe { RegOpenKeyExW(HKEY_LOCAL_MACHINE, &HSTRING::from(path), None, KEY_READ, &mut key) };
        if opened.is_ok() { unsafe { let _ = RegCloseKey(key); } }
        opened.is_ok()
    };
    serde_json::json!({ "byId": by_id.as_ref().ok(), "byIdError": by_id.as_ref().err().map(|e| e.message()), "listed": listed, "explorer": in_explorer })
}

/// The sync roots Windows has for this user (id, folder).
pub fn current() -> Vec<(String, String)> {
    let Ok(roots) = StorageProviderSyncRootManager::GetCurrentSyncRoots() else { return Vec::new() };
    roots.into_iter().filter_map(|root| {
        let id = root.Id().ok()?.to_string_lossy();
        let path = root.Path().ok()?.Path().ok()?.to_string_lossy();
        Some((id, path))
    }).collect()
}
