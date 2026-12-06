use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

#[derive(Serialize)]
pub struct StorageInfo {
    pub root: String,
    pub portable: bool,
    pub fallback: bool,
}

/// Reject anything that could escape the data root: absolute paths, parent
/// traversal, and separators that are not plain components.
fn safe_join(root: &Path, relative: &str) -> Result<PathBuf, String> {
    if relative.trim().is_empty() {
        return Err("пустой путь".to_string());
    }
    let candidate = Path::new(relative);
    let mut saw_normal = false;
    for component in candidate.components() {
        match component {
            Component::Normal(_) => saw_normal = true,
            _ => return Err(format!("недопустимый путь: {relative}")),
        }
    }
    if !saw_normal {
        return Err("пустой путь".to_string());
    }
    let joined = root.join(candidate);
    if joined.starts_with(root) {
        Ok(joined)
    } else {
        Err(format!("недопустимый путь: {relative}"))
    }
}

fn writable(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".write_test");
    match fs::write(&probe, b"ok") {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn data_root() -> (PathBuf, bool, bool) {
    if let Ok(override_root) = std::env::var("MEOWQUIZ_DATA_ROOT") {
        let path = PathBuf::from(override_root);
        let ok = writable(&path);
        return (path, true, !ok);
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let portable = dir.join("data");
            if writable(&portable) {
                return (portable, true, false);
            }
        }
    }

    let fallback = std::env::var("APPDATA")
        .map(|base| PathBuf::from(base).join("meowquiz").join("data"))
        .unwrap_or_else(|_| PathBuf::from("data"));
    let ok = writable(&fallback);
    (fallback, false, !ok)
}

#[tauri::command]
pub fn get_storage_info() -> StorageInfo {
    let (root, portable, fallback) = data_root();
    StorageInfo {
        root: root.to_string_lossy().to_string(),
        portable,
        fallback,
    }
}

#[tauri::command]
pub fn read_bytes(path: String) -> Result<Vec<u8>, String> {
    let (root, _, _) = data_root();
    let target = safe_join(&root, &path)?;
    fs::read(&target).map_err(|error| error.to_string())
}

/// Write to `<name>.tmp`, then swap into place. The previous file is moved to
/// `.bak` first so a failed swap never destroys the only copy.
#[tauri::command]
pub fn write_bytes_atomic(path: String, bytes: Vec<u8>) -> Result<(), String> {
    let (root, _, _) = data_root();
    let target = safe_join(&root, &path)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }

    let file_name = target
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "data".to_string());
    let tmp = target.with_file_name(format!("{file_name}.{}.tmp", std::process::id()));
    {
        let mut file = fs::File::create(&tmp).map_err(|error| error.to_string())?;
        file.write_all(&bytes).map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
    }

    if target.exists() {
        let backup = target.with_file_name(format!("{file_name}.bak"));
        let _ = fs::remove_file(&backup);
        // Copy, do not move: the live file must exist at every instant.
        fs::copy(&target, &backup).map_err(|error| error.to_string())?;
        match fs::rename(&tmp, &target) {
            Ok(_) => {
                let _ = fs::remove_file(&backup);
                Ok(())
            }
            Err(error) => {
                let _ = fs::copy(&backup, &target);
                let _ = fs::remove_file(&tmp);
                Err(error.to_string())
            }
        }
    } else {
        fs::rename(&tmp, &target).map_err(|error| error.to_string())
    }
}

#[tauri::command]
pub fn remove_entry(path: String) -> Result<(), String> {
    let (root, _, _) = data_root();
    let target = safe_join(&root, &path)?;
    if target.is_dir() {
        fs::remove_dir_all(&target).map_err(|error| error.to_string())
    } else if target.exists() {
        fs::remove_file(&target).map_err(|error| error.to_string())
    } else {
        Ok(())
    }
}

#[tauri::command]
pub fn rename_entry(from: String, to: String) -> Result<(), String> {
    let (root, _, _) = data_root();
    let source = safe_join(&root, &from)?;
    let target = safe_join(&root, &to)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    fs::rename(&source, &target).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn list_dir(path: String) -> Result<Vec<String>, String> {
    let (root, _, _) = data_root();
    let target = safe_join(&root, &path)?;
    if !target.exists() {
        return Ok(Vec::new());
    }
    let mut names = Vec::new();
    for entry in fs::read_dir(&target).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        names.push(entry.file_name().to_string_lossy().to_string());
    }
    names.sort();
    Ok(names)
}

#[tauri::command]
pub fn open_data_folder() -> Result<(), String> {
    let (root, _, _) = data_root();
    fs::create_dir_all(&root).map_err(|error| error.to_string())?;
    open_in_file_manager(&root).map_err(|error| error.to_string())
}

fn open_in_file_manager(path: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer").arg(path).spawn()?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(path).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open").arg(path).spawn()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::safe_join;

    #[test]
    fn rejects_traversal_and_absolute_paths() {
        let root = std::path::Path::new("data");
        assert!(safe_join(root, "../evil.json").is_err());
        assert!(safe_join(root, "C:/Windows/system.ini").is_err());
        assert!(safe_join(root, "/etc/passwd").is_err());
        assert!(safe_join(root, "quizzes/demo.json").is_ok());
        assert!(safe_join(root, "").is_err());
    }

    #[test]
    fn data_root_honours_the_environment_override() {
        std::env::set_var("MEOWQUIZ_DATA_ROOT", std::env::temp_dir().join("meowquiz-test"));
        let (root, portable, _) = super::data_root();
        assert!(portable);
        assert!(root.ends_with("meowquiz-test"));
    }
}
