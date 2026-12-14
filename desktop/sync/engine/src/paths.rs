//! Files paths ('' = the project's top level, segments joined by '/') and the
//! names the engine makes: conflict copies.

/// `parent/name` ('' parent = the top level).
pub fn join(parent: &str, name: &str) -> String {
    if parent.is_empty() { name.to_string() } else { format!("{parent}/{name}") }
}

/// The folder holding `path` ('' for a top-level item).
pub fn parent(path: &str) -> &str {
    path.rfind('/').map_or("", |at| &path[..at])
}

/// The last segment of `path`.
pub fn name(path: &str) -> &str {
    path.rfind('/').map_or(path, |at| &path[at + 1..])
}

/// `path` is `ancestor` or lies inside it ('' holds everything).
pub fn within(path: &str, ancestor: &str) -> bool {
    ancestor.is_empty() || path == ancestor || (path.len() > ancestor.len() && path.starts_with(ancestor) && path.as_bytes()[ancestor.len()] == b'/')
}

/// `path` lies strictly inside `ancestor`.
pub fn strictly_within(path: &str, ancestor: &str) -> bool {
    path != ancestor && within(path, ancestor)
}

/// The segment right below `folder` on the way to `descendant` (which lies strictly inside it).
pub fn next_segment<'a>(folder: &str, descendant: &'a str) -> &'a str {
    let rest = if folder.is_empty() { descendant } else { &descendant[folder.len() + 1..] };
    rest.split('/').next().unwrap_or(rest)
}

/// A name a person can't make in Finder or Explorer, or that would leave its folder.
pub fn valid_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains('/') && !name.contains('\0') && name.len() <= 255
}

/// The copy a conflicting local edit is kept as, beside the file: `name (conflict, <device>).ext`, then
/// `name (conflict, <device> 2).ext`… (wiki planned/files-drive P4-2: a conflict keeps both).
pub fn conflict_name(name: &str, device: &str, n: u32) -> String {
    let device = clean_device(device);
    let (stem, ext) = split_extension(name);
    let tag = if n <= 1 { format!("conflict, {device}") } else { format!("conflict, {device} {n}") };
    match ext {
        Some(ext) => format!("{stem} ({tag}).{ext}"),
        None => format!("{stem} ({tag})"),
    }
}

/// `report.final.pdf` → (`report.final`, `pdf`); `.bashrc` and `Makefile` have none.
fn split_extension(name: &str) -> (&str, Option<&str>) {
    match name.rfind('.') {
        Some(at) if at > 0 && at < name.len() - 1 => (&name[..at], Some(&name[at + 1..])),
        _ => (name, None),
    }
}

/// A device's name as it may stand in a file name: no slashes or control characters, not empty.
fn clean_device(device: &str) -> String {
    let cleaned: String = device.chars().map(|c| if c == '/' || c == ':' || c.is_control() { '-' } else { c }).collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() { "this device".to_string() } else { trimmed.chars().take(60).collect() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_and_splits() {
        assert_eq!(join("", "a"), "a");
        assert_eq!(join("a/b", "c"), "a/b/c");
        assert_eq!(parent("a/b/c"), "a/b");
        assert_eq!(parent("a"), "");
        assert_eq!(name("a/b/c"), "c");
        assert_eq!(name("a"), "a");
        assert!(within("a/b", "a"));
        assert!(within("a", "a"));
        assert!(within("anything", ""));
        assert!(!within("ab", "a"));
        assert!(strictly_within("a/b", "a"));
        assert!(!strictly_within("a", "a"));
        assert_eq!(next_segment("", "site/data/raw"), "site");
        assert_eq!(next_segment("site", "site/data/raw"), "data");
        assert!(!valid_name("a/b"));
        assert!(!valid_name(".."));
        assert!(valid_name("é ✓.txt"));
    }

    #[test]
    fn names_conflict_copies() {
        assert_eq!(conflict_name("report.pdf", "Ana’s MacBook", 1), "report (conflict, Ana’s MacBook).pdf");
        assert_eq!(conflict_name("report.pdf", "Ana’s MacBook", 2), "report (conflict, Ana’s MacBook 2).pdf");
        assert_eq!(conflict_name("archive.tar.gz", "mac", 1), "archive.tar (conflict, mac).gz");
        assert_eq!(conflict_name("Makefile", "mac", 1), "Makefile (conflict, mac)");
        assert_eq!(conflict_name(".bashrc", "mac", 1), ".bashrc (conflict, mac)");
        assert_eq!(conflict_name("trailing.", "mac", 1), "trailing. (conflict, mac)");
        assert_eq!(conflict_name("a.txt", "a/b:c\n", 1), "a (conflict, a-b-c-).txt");
        assert_eq!(conflict_name("a.txt", "  ", 1), "a (conflict, this device).txt");
    }
}
