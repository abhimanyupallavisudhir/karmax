//! The Cloud Files layer on a real Windows (desktop.yml's windows job): a sync root registered by an unpackaged
//! process — the direct download — listed, hydrated whole and by range, pinned and unpinned, edited, renamed, deleted,
//! saved as Word saves, changed on tavya, in conflict, refused for a full storage and for lost write access.
//! `tavya-files selftest` runs the same scenario inside the installed MSIX. Linux and macOS: nothing to run.

#[cfg(windows)]
#[test]
fn a_sync_root_end_to_end() {
    // In the user's profile (as real sync roots are), not the hidden AppData; files used from another process, as
    // Explorer uses them (the provider is this test process).
    let base = std::path::PathBuf::from(std::env::var("USERPROFILE").unwrap()).join(format!("tavya-explorer-test-{}", std::process::id()));
    match tavya_cloud_files::win::selftest::run(&base, std::path::Path::new(env!("CARGO_BIN_EXE_tavya-files"))) {
        Ok(report) => println!("{}", serde_json::to_string_pretty(&report).unwrap()),
        Err((why, report)) => panic!("{why}\n{}", serde_json::to_string_pretty(&report).unwrap()),
    }
}
