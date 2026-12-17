//! Thin wrappers over the Cloud Files API (cfapi.h): the operations the layer answers callbacks with, and the
//! placeholder calls it makes itself. Nothing here decides anything.

use crate::identity::Identity;
use std::ffi::c_void;
use std::mem::{offset_of, size_of};
use windows::core::{HSTRING, PCWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, NTSTATUS, STATUS_SUCCESS};
use windows::Win32::Storage::CloudFilters::*;
use windows::Win32::Storage::FileSystem::*;

pub type Result<T> = windows::core::Result<T>;

/// What a callback hands over to a later answer (its pointers live only during the callback).
#[derive(Clone, Copy, Debug)]
pub struct Request { pub connection: i64, pub transfer: i64, pub request: i64 }

impl Request {
    /// # Safety
    /// `info` must be the callback's own.
    pub unsafe fn of(info: &CF_CALLBACK_INFO) -> Request {
        Request { connection: info.ConnectionKey.0, transfer: info.TransferKey, request: info.RequestKey }
    }

    fn operation(&self, kind: CF_OPERATION_TYPE) -> CF_OPERATION_INFO {
        CF_OPERATION_INFO {
            StructSize: size_of::<CF_OPERATION_INFO>() as u32, Type: kind, ConnectionKey: CF_CONNECTION_KEY(self.connection),
            TransferKey: self.transfer, CorrelationVector: std::ptr::null(), SyncStatus: std::ptr::null(), RequestKey: self.request,
        }
    }
}

macro_rules! param_size {
    ($field:ty) => { (offset_of!(CF_OPERATION_PARAMETERS, Anonymous) + size_of::<$field>()) as u32 };
}

/// Hands Cloud Files `data` for bytes `offset..` of the file being downloaded (or a failure, with no data).
pub fn transfer_data(request: &Request, status: NTSTATUS, offset: i64, data: &[u8]) -> Result<()> {
    let info = request.operation(CF_OPERATION_TYPE_TRANSFER_DATA);
    let mut params = CF_OPERATION_PARAMETERS {
        ParamSize: param_size!(CF_OPERATION_PARAMETERS_0_0),
        Anonymous: CF_OPERATION_PARAMETERS_0 { TransferData: CF_OPERATION_PARAMETERS_0_0 {
            Flags: CF_OPERATION_TRANSFER_DATA_FLAG_NONE, CompletionStatus: status,
            Buffer: if data.is_empty() { std::ptr::null() } else { data.as_ptr() as *const c_void }, Offset: offset, Length: data.len() as i64,
        } },
    };
    unsafe { CfExecute(&info, &mut params) }
}

/// A placeholder to create, with the memory its pointers need.
pub struct NewPlaceholder { pub name: Vec<u16>, pub identity: Vec<u8>, pub metadata: CF_FS_METADATA, pub flags: CF_PLACEHOLDER_CREATE_FLAGS }

impl NewPlaceholder {
    pub fn new(name: &str, identity: &Identity, folder: bool, size: u64, modified_ms: i64, read_only: bool) -> NewPlaceholder {
        let time = filetime(modified_ms);
        let mut attributes = if folder { FILE_ATTRIBUTE_DIRECTORY.0 } else { FILE_ATTRIBUTE_NORMAL.0 };
        if read_only && !folder { attributes = FILE_ATTRIBUTE_READONLY.0; }
        NewPlaceholder {
            name: wide(name), identity: identity.encode(),
            metadata: CF_FS_METADATA {
                BasicInfo: FILE_BASIC_INFO { CreationTime: time, LastAccessTime: time, LastWriteTime: time, ChangeTime: time, FileAttributes: attributes },
                FileSize: if folder { 0 } else { size as i64 },
            },
            // Folders are listed when first opened (on-demand population); everything is in sync as made.
            flags: CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC,
        }
    }

    fn info(&self) -> CF_PLACEHOLDER_CREATE_INFO {
        CF_PLACEHOLDER_CREATE_INFO {
            RelativeFileName: PCWSTR(self.name.as_ptr()), FsMetadata: self.metadata,
            FileIdentity: self.identity.as_ptr() as *const c_void, FileIdentityLength: self.identity.len() as u32,
            Flags: self.flags, Result: windows::core::HRESULT(0), CreateUsn: 0,
        }
    }
}

/// Answers FETCH_PLACEHOLDERS with a batch of a folder's items; `last` closes the listing (Windows then stops asking).
pub fn transfer_placeholders(request: &Request, status: NTSTATUS, batch: &[NewPlaceholder], total: usize, last: bool) -> Result<()> {
    let mut infos: Vec<CF_PLACEHOLDER_CREATE_INFO> = batch.iter().map(NewPlaceholder::info).collect();
    let info = request.operation(CF_OPERATION_TYPE_TRANSFER_PLACEHOLDERS);
    let mut params = CF_OPERATION_PARAMETERS {
        ParamSize: param_size!(CF_OPERATION_PARAMETERS_0_4),
        Anonymous: CF_OPERATION_PARAMETERS_0 { TransferPlaceholders: CF_OPERATION_PARAMETERS_0_4 {
            Flags: if last { CF_OPERATION_TRANSFER_PLACEHOLDERS_FLAG_DISABLE_ON_DEMAND_POPULATION } else { CF_OPERATION_TRANSFER_PLACEHOLDERS_FLAG_NONE },
            CompletionStatus: status, PlaceholderTotalCount: total as i64,
            PlaceholderArray: if infos.is_empty() { std::ptr::null_mut() } else { infos.as_mut_ptr() },
            PlaceholderCount: infos.len() as u32, EntriesProcessed: 0,
        } },
    };
    unsafe { CfExecute(&info, &mut params) }
}

pub fn ack_delete(request: &Request, status: NTSTATUS) -> Result<()> {
    let info = request.operation(CF_OPERATION_TYPE_ACK_DELETE);
    let mut params = CF_OPERATION_PARAMETERS {
        ParamSize: param_size!(CF_OPERATION_PARAMETERS_0_7),
        Anonymous: CF_OPERATION_PARAMETERS_0 { AckDelete: CF_OPERATION_PARAMETERS_0_7 { Flags: CF_OPERATION_ACK_DELETE_FLAG_NONE, CompletionStatus: status } },
    };
    unsafe { CfExecute(&info, &mut params) }
}

pub fn ack_rename(request: &Request, status: NTSTATUS) -> Result<()> {
    let info = request.operation(CF_OPERATION_TYPE_ACK_RENAME);
    let mut params = CF_OPERATION_PARAMETERS {
        ParamSize: param_size!(CF_OPERATION_PARAMETERS_0_6),
        Anonymous: CF_OPERATION_PARAMETERS_0 { AckRename: CF_OPERATION_PARAMETERS_0_6 { Flags: CF_OPERATION_ACK_RENAME_FLAG_NONE, CompletionStatus: status } },
    };
    unsafe { CfExecute(&info, &mut params) }
}

/// Placeholders in `folder` (a full path), made by the layer itself (tavya added these items).
pub fn create_placeholders(folder: &str, items: &[NewPlaceholder]) -> Result<Vec<windows::core::HRESULT>> {
    let mut infos: Vec<CF_PLACEHOLDER_CREATE_INFO> = items.iter().map(NewPlaceholder::info).collect();
    if infos.is_empty() { return Ok(Vec::new()); }
    let mut done = 0u32;
    let outcome = unsafe { CfCreatePlaceholders(&HSTRING::from(folder), &mut infos, CF_CREATE_FLAG_NONE, Some(&mut done)) };
    let results = infos.iter().map(|i| i.Result).collect();
    // A partial failure (one name already taken here) is reported per item; the call's own error is only for all.
    match outcome { Ok(()) => Ok(results), Err(_) if done > 0 => Ok(results), Err(e) => Err(e) }
}

/// What Windows knows of a placeholder: its pin state, whether it is in sync, its identity.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct State { pub pinned: bool, pub unpinned: bool, pub in_sync: bool, pub identity: Option<Identity> }

/// None: not a placeholder (a file made on this PC and not yet uploaded).
pub fn state(handle: HANDLE) -> Result<Option<State>> {
    let mut buffer = vec![0u8; size_of::<CF_PLACEHOLDER_BASIC_INFO>() + 4096];
    let mut returned = 0u32;
    let outcome = unsafe {
        CfGetPlaceholderInfo(handle, CF_PLACEHOLDER_INFO_BASIC, buffer.as_mut_ptr() as *mut c_void, buffer.len() as u32, Some(&mut returned))
    };
    if let Err(error) = outcome {
        if error.code() == windows::Win32::Foundation::ERROR_NOT_A_CLOUD_FILE.to_hresult() { return Ok(None); }
        return Err(error);
    }
    let info = unsafe { &*(buffer.as_ptr() as *const CF_PLACEHOLDER_BASIC_INFO) };
    let start = offset_of!(CF_PLACEHOLDER_BASIC_INFO, FileIdentity);
    let length = (info.FileIdentityLength as usize).min(buffer.len() - start);
    let identity = Identity::decode(&buffer[start..start + length]);
    Ok(Some(State { pinned: info.PinState == CF_PIN_STATE_PINNED, unpinned: info.PinState == CF_PIN_STATE_UNPINNED,
        in_sync: info.InSyncState == CF_IN_SYNC_STATE_IN_SYNC, identity }))
}

/// A handle that only reads attributes (opening it never downloads anything).
pub struct Handle(pub HANDLE, bool);

impl Handle {
    pub fn attributes(path: &str) -> Result<Handle> {
        let handle = unsafe {
            CreateFileW(&HSTRING::from(path), FILE_READ_ATTRIBUTES.0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, None,
                OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, None)?
        };
        Ok(Handle(handle, false))
    }

    /// A handle for changing a placeholder (Cloud Files' own open: an oplock that breaks if an app opens the file).
    /// `exclusive`: fails while anything else has the file open (a save still being written).
    pub fn writable(path: &str, exclusive: bool) -> Result<Handle> {
        let flags = if exclusive { CF_OPEN_FILE_FLAG_EXCLUSIVE | CF_OPEN_FILE_FLAG_WRITE_ACCESS } else { CF_OPEN_FILE_FLAG_WRITE_ACCESS };
        let handle = unsafe { CfOpenFileWithOplock(&HSTRING::from(path), flags)? };
        Ok(Handle(handle, true))
    }

    /// The Win32 handle under a protected one.
    pub fn raw(&self) -> HANDLE { if self.1 { unsafe { CfGetWin32HandleFromProtectedHandle(self.0) } } else { self.0 } }
}

impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { if self.1 { CfCloseHandle(self.0) } else { let _ = CloseHandle(self.0); } }
    }
}

pub fn state_at(path: &str) -> Result<Option<State>> { state(Handle::attributes(path)?.raw()) }

/// A placeholder takes tavya's facts and identity; `dehydrate` frees its bytes (they changed on tavya).
pub fn update(path: &str, identity: &Identity, size: u64, modified_ms: i64, folder: bool, dehydrate: bool) -> Result<()> {
    let handle = Handle::writable(path, false)?;
    let time = filetime(modified_ms);
    let metadata = CF_FS_METADATA {
        BasicInfo: FILE_BASIC_INFO { CreationTime: 0, LastAccessTime: 0, LastWriteTime: time, ChangeTime: time, FileAttributes: 0 },
        FileSize: if folder { 0 } else { size as i64 },
    };
    let bytes = identity.encode();
    let mut flags = CF_UPDATE_FLAG_MARK_IN_SYNC;
    if dehydrate { flags |= CF_UPDATE_FLAG_DEHYDRATE; }
    unsafe { CfUpdatePlaceholder(handle.raw(), Some(&metadata), Some(bytes.as_ptr() as *const c_void), bytes.len() as u32, None, flags, None, None) }
}

/// Only the identity changes (an edit uploaded: the placeholder now holds that version), and it is in sync.
pub fn mark_synced(path: &str, identity: &Identity) -> Result<()> {
    let handle = Handle::writable(path, false)?;
    let bytes = identity.encode();
    unsafe { CfUpdatePlaceholder(handle.raw(), None, Some(bytes.as_ptr() as *const c_void), bytes.len() as u32, None, CF_UPDATE_FLAG_MARK_IN_SYNC, None, None) }
}

/// A folder the layer filled itself (the provider's own listings never call it back): Windows stops asking for it.
pub fn mark_populated(path: &str) -> Result<()> {
    let handle = Handle::writable(path, false)?;
    unsafe { CfUpdatePlaceholder(handle.raw(), None, None, 0, None, CF_UPDATE_FLAG_DISABLE_ON_DEMAND_POPULATION, None, None) }
}

/// A folder is listed again the next time it is opened (after the engine's anchor expired).
pub fn relist(path: &str) -> Result<()> {
    let handle = Handle::writable(path, false)?;
    unsafe { CfUpdatePlaceholder(handle.raw(), None, None, 0, None, CF_UPDATE_FLAG_ENABLE_ON_DEMAND_POPULATION, None, None) }
}

/// A file or folder made on this PC becomes a placeholder of the item tavya now has for it. `exclusive`: refused while an
/// app still has it open.
pub fn convert(path: &str, identity: &Identity, folder: bool, exclusive: bool) -> Result<()> {
    let handle = Handle::writable(path, exclusive)?;
    let bytes = identity.encode();
    let mut flags = CF_CONVERT_FLAG_MARK_IN_SYNC;
    // A folder made here holds everything it has; one listed by tavya later is listed when opened.
    if folder { flags |= CF_CONVERT_FLAG_ALWAYS_FULL; }
    unsafe { CfConvertToPlaceholder(handle.raw(), Some(bytes.as_ptr() as *const c_void), bytes.len() as u32, flags, None, None) }
}

/// A placeholder back to a plain file (kept by this PC alone: an edit tavya deleted meanwhile).
pub fn revert(path: &str) -> Result<()> {
    let handle = Handle::writable(path, false)?;
    unsafe { CfRevertPlaceholder(handle.raw(), CF_REVERT_FLAG_NONE, None) }
}

/// Downloads a whole file (it was pinned: *Always keep on this device*). Blocks until done.
pub fn hydrate(path: &str) -> Result<()> {
    let handle = Handle::writable(path, false)?;
    unsafe { CfHydratePlaceholder(handle.raw(), 0, -1, CF_HYDRATE_FLAG_NONE, None) }
}

/// Frees a file's bytes (*Free up space*): it stays here as a placeholder.
pub fn dehydrate(path: &str) -> Result<()> {
    let handle = Handle::writable(path, false)?;
    unsafe { CfDehydratePlaceholder(handle.raw(), 0, -1, CF_DEHYDRATE_FLAG_NONE, None) }
}

/// Windows' attributes of a path: (pinned, unpinned, offline: not every byte here).
pub fn attributes(path: &str) -> Option<(bool, bool, bool)> {
    let a = unsafe { GetFileAttributesW(&HSTRING::from(path)) };
    if a == INVALID_FILE_ATTRIBUTES { return None; }
    Some((a & FILE_ATTRIBUTE_PINNED.0 != 0, a & FILE_ATTRIBUTE_UNPINNED.0 != 0,
        a & (FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS.0 | FILE_ATTRIBUTE_OFFLINE.0) != 0))
}

/// Epoch ms as Windows' 100 ns ticks since 1601.
pub fn filetime(ms: i64) -> i64 { if ms <= 0 { 0 } else { (ms + 11_644_473_600_000) * 10_000 } }

pub fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(std::iter::once(0)).collect() }

/// A callback's path: the volume's drive (`C:`) and the path on it.
///
/// # Safety
/// The pointers must be the callback's own (or null).
pub unsafe fn full_path(volume: PCWSTR, path: PCWSTR) -> String {
    let volume = if volume.is_null() { String::new() } else { volume.to_string().unwrap_or_default() };
    let path = if path.is_null() { String::new() } else { path.to_string().unwrap_or_default() };
    if path.len() > 1 && path.as_bytes()[1] == b':' { path } else { format!("{}{}", volume.trim_end_matches('\\'), path) }
}

pub fn ok() -> NTSTATUS { STATUS_SUCCESS }

/// Whether a folder still waits to be listed (Cloud Files lists it when it is first opened): nothing to add to it
/// before that, the listing will bring it.
pub fn partial(path: &str) -> bool {
    let Ok(handle) = Handle::attributes(path) else { return true };
    let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
    let read = unsafe { GetFileInformationByHandleEx(handle.raw(), FileAttributeTagInfo, &mut info as *mut _ as *mut c_void, size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32) };
    if read.is_err() { return true; }
    let state = unsafe { CfGetPlaceholderStateFromFileInfo(&info as *const _ as *const c_void, FileAttributeTagInfo) };
    state.0 & CF_PLACEHOLDER_STATE_PARTIAL.0 != 0
}

/// What Explorer shows on the sync root: a problem in words (a full storage, lost write access, signed out), or none.
pub fn report_status(folder: &str, problem: Option<&str>) -> Result<()> {
    let Some(problem) = problem else { return unsafe { CfReportSyncStatus(&HSTRING::from(folder), None) } };
    let text = wide(problem);
    let head = size_of::<CF_SYNC_STATUS>();
    let mut buffer = vec![0u8; head + text.len() * 2];
    let status = CF_SYNC_STATUS { StructSize: buffer.len() as u32, Code: 1, DescriptionOffset: head as u32, DescriptionLength: (text.len() * 2) as u32,
        DeviceIdOffset: 0, DeviceIdLength: 0 };
    unsafe {
        std::ptr::copy_nonoverlapping(&status as *const _ as *const u8, buffer.as_mut_ptr(), head);
        std::ptr::copy_nonoverlapping(text.as_ptr() as *const u8, buffer.as_mut_ptr().add(head), text.len() * 2);
        CfReportSyncStatus(&HSTRING::from(folder), Some(buffer.as_ptr() as *const CF_SYNC_STATUS))
    }
}

/// Bytes of a file actually on this disk (a placeholder holds only what was downloaded).
pub fn on_disk(path: &str) -> Option<u64> {
    let mut high = 0u32;
    let low = unsafe { GetCompressedFileSizeW(&HSTRING::from(path), Some(&mut high)) };
    if low == INVALID_FILE_SIZE && high == 0 { return None; }
    Some(((high as u64) << 32) | low as u64)
}
