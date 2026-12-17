//! What each placeholder carries as its file identity (Cloud Files keeps it with the file and hands it back in every
//! callback): the engine's item id, and for a file the content version it holds. An edit is uploaded with `expect` =
//! that version, so a change made on tavya meanwhile becomes a conflict copy, never a silent overwrite.

/// A placeholder's identity. Kept small (Cloud Files allows 4 KiB) and readable in diagnostics: `i42\n<version>`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Identity {
    /// The engine's id: `root` or `i<n>`, the same across renames and moves.
    pub id: String,
    /// The content version this placeholder holds (files); empty for folders.
    pub version: String,
}

impl Identity {
    pub fn new(id: &str, version: &str) -> Identity { Identity { id: id.to_string(), version: version.to_string() } }

    pub fn encode(&self) -> Vec<u8> {
        if self.version.is_empty() { self.id.as_bytes().to_vec() } else { format!("{}\n{}", self.id, self.version).into_bytes() }
    }

    /// None for bytes no tavya layer wrote (another provider's, or none).
    pub fn decode(bytes: &[u8]) -> Option<Identity> {
        let text = std::str::from_utf8(bytes).ok()?;
        let (id, version) = text.split_once('\n').unwrap_or((text, ""));
        let valid = id == "root" || id.strip_prefix('i').is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
        valid.then(|| Identity::new(id, version))
    }

    /// The version an edit started from, as the engine takes it (none for folders and files not known yet).
    pub fn base_version(&self) -> Option<String> { (!self.version.is_empty()).then(|| self.version.clone()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_files_and_folders() {
        let file = Identity::new("i42", "sha256:abc");
        assert_eq!(file.encode(), b"i42\nsha256:abc");
        assert_eq!(Identity::decode(&file.encode()), Some(file.clone()));
        assert_eq!(file.base_version(), Some("sha256:abc".into()));
        let folder = Identity::new("i7", "");
        assert_eq!(folder.encode(), b"i7");
        assert_eq!(Identity::decode(b"i7"), Some(folder.clone()));
        assert_eq!(folder.base_version(), None);
        assert_eq!(Identity::decode(b"root"), Some(Identity::new("root", "")));
    }

    #[test]
    fn refuses_what_it_did_not_write() {
        for bytes in [&b""[..], b"x1", b"i", b"ix", b"\xff\xfe", b"42\nv"] { assert_eq!(Identity::decode(bytes), None, "{bytes:?}"); }
    }
}
