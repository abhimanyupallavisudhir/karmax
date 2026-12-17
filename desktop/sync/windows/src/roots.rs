//! The projects added to File Explorer on this PC (`roots.json` in the layer's home, `%LOCALAPPDATA%\tavya\Files`):
//! for each, its sync root's id and folder and the server it syncs with. Each project's token is not here: it is in
//! the Windows Credential Manager (`win::credentials`), read at every request so a renewed or removed one takes effect
//! at once.

use crate::names;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Root {
    pub project_id: String,
    pub name: String,
    pub server: String,
    /// This PC's name, as conflict copies say it.
    pub device: String,
    /// The sync root's folder (what Explorer shows in its navigation pane).
    pub folder: String,
    /// Cloud Files' id for it: `tavya!<user SID>!<project id>`.
    pub sync_root_id: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Roots { pub roots: Vec<Root> }

impl Roots {
    pub fn file(home: &Path) -> PathBuf { home.join("roots.json") }

    pub fn load(home: &Path) -> Roots {
        std::fs::read(Self::file(home)).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
    }

    /// Written whole to a temporary file, then moved over the old one: never half-written.
    pub fn save(&self, home: &Path) -> std::io::Result<()> {
        std::fs::create_dir_all(home)?;
        let temporary = home.join("roots.json.new");
        std::fs::write(&temporary, serde_json::to_vec_pretty(self)?)?;
        std::fs::rename(temporary, Self::file(home))
    }

    pub fn get(&self, project_id: &str) -> Option<&Root> { self.roots.iter().find(|r| r.project_id == project_id) }

    pub fn put(&mut self, root: Root) {
        self.roots.retain(|r| r.project_id != root.project_id);
        self.roots.push(root);
    }

    pub fn remove(&mut self, project_id: &str) -> Option<Root> {
        let at = self.roots.iter().position(|r| r.project_id == project_id)?;
        Some(self.roots.remove(at))
    }

    /// A folder for a project under `base` (`%USERPROFILE%\tavya`): its name, or `name 2`, `name 3`… when another
    /// project here (or anything else) already has that one.
    pub fn folder_for(&self, base: &Path, project_name: &str) -> PathBuf {
        let name = names::folder_name(project_name);
        let taken = |candidate: &Path| candidate.exists() || self.roots.iter().any(|r| Path::new(&r.folder).eq(candidate));
        let first = base.join(&name);
        if !taken(&first) { return first; }
        (2..).map(|n| base.join(format!("{name} {n}"))).find(|candidate| !taken(candidate)).expect("a free folder name")
    }
}

/// The state directory of one project (the engine's `state.sqlite`, this layer's `explorer.sqlite`).
pub fn state_dir(home: &Path, project_id: &str) -> PathBuf { home.join("projects").join(project_id) }

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tavya-roots-{}-{:?}", std::process::id(), std::thread::current().id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn root(project: &str, folder: &Path) -> Root {
        Root { project_id: project.into(), name: "Site".into(), server: "https://tavya.io".into(), device: "Ana’s PC".into(),
            folder: folder.to_string_lossy().into(), sync_root_id: format!("tavya!S-1-5-21!{project}") }
    }

    #[test]
    fn saves_and_loads_and_replaces_by_project() {
        let home = temp();
        assert!(Roots::load(&home).roots.is_empty(), "none yet");
        let mut roots = Roots::default();
        roots.put(root("p1", &home.join("Site")));
        roots.put(root("p2", &home.join("Other")));
        roots.put(root("p1", &home.join("Site 2")));
        roots.save(&home).unwrap();
        let loaded = Roots::load(&home);
        assert_eq!(loaded.roots.len(), 2);
        assert_eq!(loaded.get("p1").unwrap().folder, home.join("Site 2").to_string_lossy());
        let mut loaded = loaded;
        assert_eq!(loaded.remove("p2").unwrap().project_id, "p2");
        assert!(loaded.remove("p2").is_none());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn folders_never_clash() {
        let base = temp();
        let mut roots = Roots::default();
        assert_eq!(roots.folder_for(&base, "Site: v2"), base.join("Site  v2"));
        roots.put(root("p1", &base.join("Site")));
        assert_eq!(roots.folder_for(&base, "Site"), base.join("Site 2"));
        std::fs::create_dir_all(base.join("Site 2")).unwrap();
        assert_eq!(roots.folder_for(&base, "Site"), base.join("Site 3"));
        std::fs::remove_dir_all(base).unwrap();
    }
}
