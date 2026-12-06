use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

/// Serializes native viewer creation so a double click cannot build two
/// windows with the same label and orphan the first one.
static VIEWER_OPENING: AtomicBool = AtomicBool::new(false);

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

fn choose_root(override_root: Option<String>, exe_dir: Option<PathBuf>) -> (PathBuf, bool, bool) {
    if let Some(value) = override_root {
        let path = PathBuf::from(value);
        let ok = writable(&path);
        return (path, true, !ok);
    }

    if let Some(dir) = exe_dir {
        let portable = dir.join("data");
        if writable(&portable) {
            return (portable, true, false);
        }
    }

    let fallback = std::env::var("APPDATA")
        .map(|base| PathBuf::from(base).join("meowquiz").join("data"))
        .or_else(|_| {
            std::env::var("XDG_DATA_HOME").map(|base| PathBuf::from(base).join("meowquiz"))
        })
        .unwrap_or_else(|_| PathBuf::from("data"));
    let ok = writable(&fallback);
    (fallback, false, !ok)
}

/// Resolved once per process, so reads never write a probe file again.
fn data_root() -> &'static (PathBuf, bool, bool) {
    static ROOT: OnceLock<(PathBuf, bool, bool)> = OnceLock::new();
    ROOT.get_or_init(|| {
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(Path::to_path_buf));
        choose_root(std::env::var("MEOWQUIZ_DATA_ROOT").ok(), exe_dir)
    })
}

#[tauri::command]
pub fn get_storage_info() -> StorageInfo {
    let (root, portable, fallback) = data_root();
    StorageInfo {
        root: root.to_string_lossy().to_string(),
        portable: *portable,
        fallback: *fallback,
    }
}

#[tauri::command]
pub fn read_bytes(path: String) -> Result<Option<Vec<u8>>, String> {
    let (root, _, _) = data_root();
    let target = safe_join(root, &path)?;
    if target.is_dir() {
        return Ok(None);
    }
    match fs::read(&target) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

/// Write to `<name>.<pid>.tmp`, fsync, then swap into place. The previous file
/// is copied to `.bak` first so a failed swap never destroys the only copy.
/// Every error path removes the temp file.
#[tauri::command]
pub fn write_bytes_atomic(path: String, bytes: Vec<u8>) -> Result<(), String> {
    let (root, _, _) = data_root();
    let target = safe_join(root, &path)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }

    let file_name = target
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "data".to_string());
    let tmp = target.with_file_name(format!("{file_name}.{}.tmp", std::process::id()));

    let write_result = (|| -> Result<(), String> {
        let mut file = fs::File::create(&tmp).map_err(|error| error.to_string())?;
        file.write_all(&bytes).map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }

    if target.exists() {
        let backup = target.with_file_name(format!("{file_name}.bak"));
        let _ = fs::remove_file(&backup);
        if let Err(error) = fs::copy(&target, &backup) {
            let _ = fs::remove_file(&tmp);
            return Err(error.to_string());
        }
        match fs::rename(&tmp, &target) {
            Ok(_) => {
                let _ = fs::remove_file(&backup);
                Ok(())
            }
            Err(error) => {
                let _ = fs::copy(&backup, &target);
                let _ = fs::remove_file(&backup);
                let _ = fs::remove_file(&tmp);
                Err(error.to_string())
            }
        }
    } else {
        fs::rename(&tmp, &target).map_err(|error| {
            let _ = fs::remove_file(&tmp);
            error.to_string()
        })
    }
}

#[tauri::command]
pub fn remove_entry(path: String) -> Result<(), String> {
    let (root, _, _) = data_root();
    let target = safe_join(root, &path)?;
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
    let source = safe_join(root, &from)?;
    let target = safe_join(root, &to)?;
    if source == target {
        return Ok(());
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    if target.exists() {
        let same = fs::canonicalize(&source)
            .ok()
            .zip(fs::canonicalize(&target).ok())
            .map(|(left, right)| left == right)
            .unwrap_or(false);
        if !same {
            return Err("цель уже существует".to_string());
        }
    }
    fs::rename(&source, &target).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn list_dir(path: String) -> Result<Vec<String>, String> {
    let (root, _, _) = data_root();
    let target = safe_join(root, &path)?;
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
    fs::create_dir_all(root).map_err(|error| error.to_string())?;
    open_in_file_manager(root).map_err(|error| error.to_string())
}

/// Must be `async`: on Windows a synchronous command that builds a webview
/// deadlocks WebView2 and leaves a blank projector window.
#[tauri::command]
pub async fn open_viewer_window(app: tauri::AppHandle, fullscreen: bool) -> Result<(), String> {
    use tauri::Manager;

    if let Some(window) = app.get_webview_window("viewer") {
        let _ = window.set_focus();
        return Ok(());
    }
    if VIEWER_OPENING.swap(true, Ordering::SeqCst) {
        return Err("Экран зрителей уже открывается".to_string());
    }

    // Reuse the known-good index asset; the init script runs before React and
    // selects the read-only viewer, so the projector never boots the operator UI.
    let result = tauri::WebviewWindowBuilder::new(
        &app,
        "viewer",
        tauri::WebviewUrl::App("index.html".into()),
    )
    .initialization_script("window.__MEOWQUIZ_VIEWER__ = true;")
    .title("MeowQuiz — экран зрителей")
    .inner_size(1280.0, 720.0)
    .min_inner_size(960.0, 540.0)
    .fullscreen(fullscreen)
    .build()
    .map_err(|error| format!("Не удалось открыть экран зрителей: {error}"));
    VIEWER_OPENING.store(false, Ordering::SeqCst);
    result.map(|_| ())
}

#[tauri::command]
pub fn toggle_window_fullscreen(app: tauri::AppHandle, label: String) -> Result<bool, String> {
    use tauri::Manager;

    let window = app
        .get_webview_window(&label)
        .ok_or_else(|| format!("окно не найдено: {label}"))?;
    let next = !window.is_fullscreen().map_err(|error| error.to_string())?;
    window
        .set_fullscreen(next)
        .map_err(|error| error.to_string())?;
    Ok(next)
}

#[tauri::command]
pub fn set_viewer_fullscreen(app: tauri::AppHandle, fullscreen: bool) -> Result<(), String> {
    use tauri::Manager;

    if let Some(window) = app.get_webview_window("viewer") {
        window
            .set_fullscreen(fullscreen)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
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
    use super::{choose_root, safe_join};
    use std::fs;

    #[test]
    fn rejects_traversal_and_absolute_paths() {
        let root = std::path::Path::new("data");
        assert!(safe_join(root, "../evil.json").is_err());
        assert!(safe_join(root, "/etc/passwd").is_err());
        assert!(safe_join(root, "quizzes/demo.json").is_ok());
        assert!(safe_join(root, "").is_err());
        assert!(safe_join(root, "quizzes/../demo.json").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn rejects_windows_absolute_paths() {
        let root = std::path::Path::new("data");
        assert!(safe_join(root, "C:/Windows/system.ini").is_err());
        assert!(safe_join(root, "C:\\Windows\\system.ini").is_err());
    }

    #[test]
    fn override_root_is_honoured_and_ported() {
        let dir = std::env::temp_dir().join(format!("meowquiz-root-{}", std::process::id()));
        let (root, portable, fallback) = choose_root(Some(dir.to_string_lossy().to_string()), None);
        assert!(portable);
        assert!(!fallback);
        assert!(root.ends_with(format!("meowquiz-root-{}", std::process::id())));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn commands_round_trip_inside_the_override_root() {
        let dir = std::env::temp_dir().join(format!("meowquiz-store-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        std::env::set_var("MEOWQUIZ_DATA_ROOT", &dir);

        let info = super::get_storage_info();
        assert!(info.portable);
        assert!(!info.fallback);
        let expected = format!("meowquiz-store-{}", std::process::id());
        assert!(info.root.ends_with(&expected));

        let path = "quizzes/demo.json".to_string();
        super::write_bytes_atomic(path.clone(), b"one".to_vec()).unwrap();
        assert_eq!(
            super::read_bytes(path.clone()).unwrap(),
            Some(b"one".to_vec())
        );

        super::write_bytes_atomic(path.clone(), b"two".to_vec()).unwrap();
        assert_eq!(
            super::read_bytes(path.clone()).unwrap(),
            Some(b"two".to_vec())
        );
        assert_eq!(
            super::list_dir("quizzes".to_string()).unwrap(),
            vec!["demo.json".to_string()]
        );

        super::rename_entry(path.clone(), "quizzes/renamed.json".to_string()).unwrap();
        assert_eq!(super::read_bytes(path).unwrap(), None);
        assert_eq!(
            super::read_bytes("quizzes/renamed.json".to_string()).unwrap(),
            Some(b"two".to_vec())
        );

        super::remove_entry("quizzes".to_string()).unwrap();
        assert_eq!(
            super::list_dir("quizzes".to_string()).unwrap(),
            Vec::<String>::new()
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
