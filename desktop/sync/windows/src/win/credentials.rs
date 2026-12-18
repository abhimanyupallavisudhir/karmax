//! Each project's sign-in, in the Windows Credential Manager (a generic credential `tavya-files:<project>`, readable
//! by this user only): its Files-only personal token and when that ends. The engine reads it at every request, so a
//! token the app renewed or removed takes effect at once (as the Mac's shared keychain does).

use serde::{Deserialize, Serialize};
use windows::core::{HSTRING, PWSTR};
use windows::Win32::Security::Credentials::*;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SignIn { pub token: String, pub expires_at: Option<i64> }

fn target(project_id: &str) -> String { format!("tavya-files:{project_id}") }

pub fn write(project_id: &str, sign_in: &SignIn) -> windows::core::Result<()> {
    let mut blob = serde_json::to_vec(sign_in).unwrap_or_default();
    let mut name: Vec<u16> = target(project_id).encode_utf16().chain(std::iter::once(0)).collect();
    let mut user: Vec<u16> = "tavya".encode_utf16().chain(std::iter::once(0)).collect();
    let credential = CREDENTIALW {
        Type: CRED_TYPE_GENERIC, TargetName: PWSTR(name.as_mut_ptr()), UserName: PWSTR(user.as_mut_ptr()),
        CredentialBlobSize: blob.len() as u32, CredentialBlob: blob.as_mut_ptr(), Persist: CRED_PERSIST_LOCAL_MACHINE,
        ..Default::default()
    };
    unsafe { CredWriteW(&credential, 0) }
}

pub fn read(project_id: &str) -> Option<SignIn> {
    let mut found: *mut CREDENTIALW = std::ptr::null_mut();
    unsafe {
        CredReadW(&HSTRING::from(target(project_id)), CRED_TYPE_GENERIC, None, &mut found).ok()?;
        let credential = &*found;
        let bytes = std::slice::from_raw_parts(credential.CredentialBlob, credential.CredentialBlobSize as usize).to_vec();
        CredFree(found as *const _);
        serde_json::from_slice(&bytes).ok()
    }
}

pub fn delete(project_id: &str) {
    unsafe { let _ = CredDeleteW(&HSTRING::from(target(project_id)), CRED_TYPE_GENERIC, None); }
}

/// The engine's token source: the credential as it is now.
pub struct Stored(pub String);

impl tavya_sync::Credentials for Stored {
    fn token(&self) -> Option<String> { read(&self.0).map(|s| s.token) }
}
