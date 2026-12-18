//! Names on Windows: which of tavya's names a folder on this PC can hold, which local files never go to tavya, which
//! names are an app's temporary files during a save, and Files paths ↔ paths under a sync root.

/// A name NTFS and Explorer take: no `<>:"/\|?*` or control characters, no trailing dot or space, not a device name
/// (`CON`, `NUL`, `COM1`…, with or without an extension). An item of tavya's that fails this stays on tavya only (it
/// can't be a file here); Files shows it.
pub fn valid_local(name: &str) -> bool {
    if name.is_empty() || name == "." || name == ".." || name.encode_utf16().count() > 255 { return false; }
    if name.chars().any(|c| (c as u32) < 32 || "<>:\"/\\|?*".contains(c)) { return false; }
    if name.ends_with('.') || name.ends_with(' ') { return false; }
    let stem = name.split('.').next().unwrap_or(name).trim_end().to_ascii_uppercase();
    let device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || ((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len() == 4
            && matches!(stem.chars().nth(3), Some('1'..='9' | '¹' | '²' | '³')));
    !device
}

/// Files Explorer and apps make beside real ones that never belong in tavya: kept on this PC only.
pub fn local_only(name: &str) -> bool {
    let lower = name.to_lowercase();
    matches!(lower.as_str(), "desktop.ini" | "thumbs.db" | "ehthumbs.db" | "ehthumbs_vista.db" | ".ds_store")
        || name.starts_with("~$")            // Office's owner file beside an open document
        || name.starts_with(".~lock.")        // LibreOffice's lock file
        || transient(name)
}

/// An app's temporary name during a save: Word renames the original to `~WRL0001.tmp`, Excel to eight hex digits
/// with no extension, many apps write `*.tmp` and rename it over the original. A placeholder renamed to one of these
/// is "parked", not renamed on tavya: the save puts a new file at the original name, which is then that same item's new
/// contents (`saves`).
pub fn transient(name: &str) -> bool {
    let lower = name.to_lowercase();
    lower.starts_with('~') || lower.ends_with(".tmp") || lower.ends_with(".temp")
        || (name.len() == 8 && name.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// A Files path (`a/b/c.txt`) as a path under the sync root (`a\b\c.txt`).
pub fn to_local(path: &str) -> String { path.replace('/', "\\") }

/// A path under the sync root as a Files path; None for one outside it (or the root itself: `Some("")`).
pub fn to_files(root: &str, full: &str) -> Option<String> {
    // Either separator, on either side: Windows takes both, and a path can carry a mix.
    let (root, full) = (root.replace('/', "\\"), full.replace('/', "\\"));
    let (root, full) = (root.as_str(), full.as_str());
    let root = root.trim_end_matches(['\\', '/']);
    let starts = full.len() >= root.len() && full[..root.len()].eq_ignore_ascii_case(root);
    if !starts { return None; }
    let rest = &full[root.len()..];
    if rest.is_empty() { return Some(String::new()); }
    if !rest.starts_with(['\\', '/']) { return None; }
    Some(rest.trim_start_matches(['\\', '/']).replace('\\', "/").trim_end_matches('/').to_string())
}

/// Windows compares names without case: the key for "the same name here".
pub fn fold(path: &str) -> String { path.to_lowercase() }

/// A project's name as a folder name on this PC (what Explorer shows under the sync root's name).
pub fn folder_name(project_name: &str) -> String {
    let cleaned: String = project_name.chars().map(|c| if (c as u32) < 32 || "<>:\"/\\|?*".contains(c) { ' ' } else { c }).collect();
    let trimmed = cleaned.trim().trim_end_matches(['.', ' ']).to_string();
    let name = if trimmed.is_empty() { "Project".to_string() } else { trimmed.chars().take(80).collect() };
    if valid_local(&name) { name } else { format!("{name} (tavya)") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_names() {
        for good in ["report.pdf", "Notes", "a b", ".gitignore", "naïve ✓.txt", "console.txt", "COM0", "LPT10"] { assert!(valid_local(good), "{good}"); }
        for bad in ["", ".", "..", "a:b", "what?", "x*", "dir\\x", "a/b", "trailing.", "trailing ", "CON", "con.txt", "Nul", "con.txt.bak", "COM1", "lpt9.log", "tab\t"] {
            assert!(!valid_local(bad), "{bad}");
        }
        assert!(!valid_local(&"x".repeat(256)));
    }

    #[test]
    fn what_stays_on_this_pc() {
        for name in ["desktop.ini", "Thumbs.db", "~$report.docx", ".~lock.sheet.ods#", "~WRL0003.tmp", "A1B2C3D4", "upload.tmp"] { assert!(local_only(name), "{name}"); }
        for name in ["report.docx", "notes.txt", "A1B2C3D45", "TEMPLATE"] { assert!(!local_only(name), "{name}"); }
        assert!(transient("~WRL0003.tmp") && transient("8F2A9C01") && !transient("report.docx"));
    }

    #[test]
    fn paths_under_the_root() {
        assert_eq!(to_local("site/data/raw/a.txt"), "site\\data\\raw\\a.txt");
        let root = "C:\\Users\\ana\\tavya\\Site";
        assert_eq!(to_files(root, "C:\\Users\\ana\\tavya\\Site\\site\\data\\a.txt").as_deref(), Some("site/data/a.txt"));
        assert_eq!(to_files(root, "c:\\users\\ANA\\tavya\\site\\x").as_deref(), Some("x"));
        assert_eq!(to_files(root, root).as_deref(), Some(""));
        assert_eq!(to_files(root, "C:\\Users\\ana\\tavya\\Site builder\\x"), None);
        assert_eq!(to_files(root, "C:\\$Recycle.Bin\\S-1\\x"), None);
        assert_eq!(fold("Report.PDF"), "report.pdf");
        // A root written with forward slashes still matches Windows' own paths.
        assert_eq!(to_files("C:\\Users\\ana/tavya/Site", "C:\\Users\\ana\\tavya\\Site\\a\\b.txt").as_deref(), Some("a/b.txt"));
    }

    #[test]
    fn project_folders() {
        assert_eq!(folder_name("Site Builder"), "Site Builder");
        assert_eq!(folder_name("Q3: plans?"), "Q3  plans");
        assert_eq!(folder_name("  "), "Project");
        assert_eq!(folder_name("CON"), "CON (tavya)");
    }
}
