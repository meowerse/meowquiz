use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::sync::OnceLock;

/// Serializes native viewer creation so a double click cannot build two
/// windows with the same label and orphan the first one.
static VIEWER_OPENING: AtomicBool = AtomicBool::new(false);

/// Every atomic write takes this lock: two settings writes (or a backup restore
/// overlapping a settings write) must never race on the same target.
static WRITE_LOCK: Mutex<()> = Mutex::new(());
static WRITE_SEQ: AtomicU64 = AtomicU64::new(0);

/// Cross-process lock file inside the active data root. The OS releases the
/// lock when the handle closes or the process crashes; the file is never
/// removed, so two processes cannot lock different inodes.
const WRITE_LOCK_FILE: &str = ".meowquiz.lock";

/// Mirrors the TypeScript `readStamp` callbacks so native comparison can run
/// inside the locked critical section without calling back into JavaScript.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WriteGuard {
    SavedAt,
    Session {
        generation: f64,
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "quizId")]
        quiz_id: String,
    },
    Exact {
        expected: String,
    },
}

#[derive(Serialize)]
pub struct StorageInfo {
    pub root: String,
    pub portable: bool,
    pub fallback: bool,
}

#[derive(Serialize)]
pub struct MonitorInfo {
    pub index: usize,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub primary: bool,
}

#[derive(Serialize, Default)]
pub struct GodotImport {
    pub projects: u32,
    pub quizzes: u32,
    pub media: u32,
    pub backgrounds: u32,
    pub settings: bool,
}

const MAX_IMPORT_DEPTH: u32 = 24;

fn copy_file_if_missing(source: &Path, target: &Path) -> std::io::Result<bool> {
    if target.exists() {
        return Ok(false);
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    // Write beside the target and rename, so a crash never leaves a truncated
    // quiz that `exists()` would then preserve forever.
    let name = target
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| "import".to_string());
    let tmp = target.with_file_name(format!("{name}.{}.import.tmp", std::process::id()));
    let result = fs::copy(source, &tmp).and_then(|_| fs::rename(&tmp, target));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result.map(|_| true)
}

fn copy_tree_if_missing(source: &Path, target: &Path, depth: u32) -> u32 {
    if depth > MAX_IMPORT_DEPTH || !source.is_dir() {
        return 0;
    }
    let Ok(entries) = fs::read_dir(source) else {
        return 0;
    };
    let mut copied = 0;
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let from = entry.path();
        let to = target.join(entry.file_name());
        if file_type.is_dir() {
            copied += copy_tree_if_missing(&from, &to, depth + 1);
        } else if copy_file_if_missing(&from, &to).unwrap_or(false) {
            copied += 1;
        }
    }
    copied
}

/// Import a Godot `user://` project directory without ever overwriting newer
/// data. Quizzes land where the normal migration already looks, so canonical
/// rewriting and `_legacy_backup` behave exactly as for a copied `data/` tree.
fn import_project(source: &Path, root: &Path, summary: &mut GodotImport) {
    if let Ok(entries) = fs::read_dir(source) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                continue;
            }
            if entry
                .file_type()
                .map(|kind| kind.is_symlink())
                .unwrap_or(true)
            {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let lower = name.to_lowercase();
            if !lower.ends_with(".json") || lower == "settings.json" || lower == "session.json" {
                continue;
            }
            // Flat quizzes are counted by the TypeScript migration.
            let _ = copy_file_if_missing(&path, &root.join(&name));
        }
    }
    if let Ok(entries) = fs::read_dir(source.join("quizzes")) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.to_lowercase().ends_with(".json") || name.to_lowercase() == "settings.json" {
                continue;
            }
            if entry
                .file_type()
                .map(|kind| kind.is_symlink())
                .unwrap_or(true)
            {
                continue;
            }
            if copy_file_if_missing(&entry.path(), &root.join("quizzes").join(&name))
                .unwrap_or(false)
            {
                summary.quizzes += 1;
            }
        }
    }
    let settings_target = root.join("settings.json");
    if !settings_target.exists() {
        for name in ["settings.json", "settings"] {
            let from = source.join(name);
            if !from.is_file() {
                continue;
            }
            let target = if name == "settings.json" {
                settings_target.clone()
            } else {
                root.join("settings")
            };
            if copy_file_if_missing(&from, &target).unwrap_or(false) {
                summary.settings = true;
            }
            break;
        }
    }
    summary.media += copy_tree_if_missing(&source.join("media"), &root.join("media"), 0);
    summary.backgrounds +=
        copy_tree_if_missing(&source.join("backgrounds"), &root.join("backgrounds"), 0);
}

fn godot_user_roots() -> Vec<PathBuf> {
    if let Ok(value) = std::env::var("MEOWQUIZ_GODOT_USER_ROOT") {
        return vec![PathBuf::from(value)];
    }
    let mut roots = Vec::new();
    if let Ok(appdata) = std::env::var("APPDATA") {
        roots.push(PathBuf::from(&appdata).join("Godot").join("app_userdata"));
        roots.push(PathBuf::from(&appdata).join("godot").join("app_userdata"));
    }
    if let Ok(home) = std::env::var("HOME") {
        let base = PathBuf::from(home);
        roots.push(
            base.join("Library")
                .join("Application Support")
                .join("Godot")
                .join("app_userdata"),
        );
        roots.push(base.join(".local/share/godot/app_userdata"));
        roots.push(base.join(".local/share/Godot/app_userdata"));
    }
    roots
}

/// Finds `justgame` projects in Godot's `user://` locations. Returns zero work
/// on a machine that never ran the Godot build.
#[tauri::command]
pub fn import_godot_user_data() -> Result<GodotImport, String> {
    let (root, _, _) = data_root();
    let marker = root.join(".godot-user-imported");
    if marker.exists() {
        return Ok(GodotImport::default());
    }
    let mut summary = GodotImport::default();
    for base in godot_user_roots() {
        let Ok(entries) = fs::read_dir(&base) else {
            continue;
        };
        for entry in entries.flatten() {
            if !entry.path().is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.eq_ignore_ascii_case("justgame") {
                continue;
            }
            summary.projects += 1;
            import_project(&entry.path(), root, &mut summary);
            // Godot's read-only fallback writes into `user://justgame_data`.
            let nested = entry.path().join("justgame_data");
            if nested.is_dir() {
                import_project(&nested, root, &mut summary);
            }
        }
    }
    if summary.projects > 0 {
        // Deleted quizzes must not be resurrected from Godot's old tree.
        let _ = fs::write(&marker, b"1");
    }
    Ok(summary)
}

#[derive(Serialize)]
pub struct WindowGeometry {
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
}

#[derive(Serialize)]
pub struct DirMeasure {
    pub files: u64,
    pub bytes: u64,
}

fn measure_tree(target: &Path, files: &mut u64, bytes: &mut u64) -> std::io::Result<()> {
    for entry in fs::read_dir(target)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        let metadata = entry.metadata()?;
        if metadata.is_dir() {
            measure_tree(&entry.path(), files, bytes)?;
        } else {
            *files += 1;
            *bytes += metadata.len();
        }
    }
    Ok(())
}

#[tauri::command]
pub fn measure_dir(path: String) -> Result<DirMeasure, String> {
    let (root, _, _) = data_root();
    let target = safe_join(root, &path)?;
    let mut files = 0;
    let mut bytes = 0;
    if target.exists() {
        measure_tree(&target, &mut files, &mut bytes).map_err(|error| error.to_string())?;
    }
    Ok(DirMeasure { files, bytes })
}

fn clamp_geometry(width: i64, height: i64, x: i64, y: i64) -> (u32, u32, i32, i32) {
    (
        width.clamp(960, 7680) as u32,
        height.clamp(540, 4320) as u32,
        x.clamp(-16384, 16384) as i32,
        y.clamp(-16384, 16384) as i32,
    )
}

#[tauri::command]
pub fn get_window_geometry(app: tauri::AppHandle, label: String) -> Result<WindowGeometry, String> {
    use tauri::Manager;

    let window = app
        .get_webview_window(&label)
        .ok_or_else(|| format!("окно не найдено: {label}"))?;
    let size = window.inner_size().map_err(|error| error.to_string())?;
    let position = window.outer_position().map_err(|error| error.to_string())?;
    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
    Ok(WindowGeometry {
        width: ((size.width as f64) / scale).round() as u32,
        height: ((size.height as f64) / scale).round() as u32,
        x: position.x,
        y: position.y,
    })
}

fn geometry_needs_center(x: i32, y: i32, visible: bool) -> bool {
    // Only the exact (-1, -1) sentinel is "unset"; monitors left of or above
    // the primary have legitimate negative coordinates.
    (x == -1 && y == -1) || !visible
}

#[tauri::command]
pub fn set_window_geometry(
    app: tauri::AppHandle,
    label: String,
    width: i64,
    height: i64,
    x: i64,
    y: i64,
) -> Result<(), String> {
    use tauri::Manager;

    let window = app
        .get_webview_window(&label)
        .ok_or_else(|| format!("окно не найдено: {label}"))?;
    let (width, height, x, y) = clamp_geometry(width, height, x, y);
    window
        .set_size(tauri::LogicalSize::new(width, height))
        .map_err(|error| error.to_string())?;
    // A portable save can place the window on a monitor that no longer exists.
    let visible = window
        .available_monitors()
        .map(|monitors| {
            monitors.iter().any(|monitor| {
                let position = monitor.position();
                let size = monitor.size();
                x >= position.x - 8
                    && x < position.x + size.width as i32 - 64
                    && y >= position.y - 8
                    && y < position.y + size.height as i32 - 64
            })
        })
        .unwrap_or(false);
    if geometry_needs_center(x, y, visible) {
        window.center().map_err(|error| error.to_string())
    } else {
        window
            .set_position(tauri::PhysicalPosition::new(x, y))
            .map_err(|error| error.to_string())
    }
}

fn export_extension_ok(filename: &str) -> bool {
    let lower = filename.to_lowercase();
    lower.ends_with(".mquiz") || lower.ends_with(".justquiz")
}

#[tauri::command]
pub fn save_export(filename: String, bytes: Vec<u8>) -> Result<String, String> {
    let (root, _, _) = data_root();
    if !export_extension_ok(&filename) {
        return Err("недопустимое расширение экспорта".to_string());
    }
    let relative = format!("exports/{filename}");
    let target = safe_join(root, &relative)?;
    write_bytes_atomic(relative, bytes)?;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
pub fn window_is_fullscreen(app: tauri::AppHandle, label: String) -> bool {
    use tauri::Manager;
    app.get_webview_window(&label)
        .and_then(|window| window.is_fullscreen().ok())
        .unwrap_or(false)
}

#[tauri::command]
pub fn window_is_maximized(app: tauri::AppHandle, label: String) -> bool {
    use tauri::Manager;
    app.get_webview_window(&label)
        .and_then(|window| window.is_maximized().ok())
        .unwrap_or(false)
}

#[tauri::command]
pub fn window_is_minimized(app: tauri::AppHandle, label: String) -> bool {
    use tauri::Manager;
    app.get_webview_window(&label)
        .and_then(|window| window.is_minimized().ok())
        .unwrap_or(false)
}

/// `requested` is -1 for "pick automatically". The automatic choice is the
/// first secondary monitor (the projector), falling back to the primary one on
/// a single-screen laptop where a fullscreen window would hide the operator.
fn pick_monitor(total: usize, requested: i32, primary: usize, operator: usize) -> usize {
    if total == 0 {
        return 0;
    }
    if requested >= 0 && (requested as usize) < total {
        return requested as usize;
    }
    // Prefer a screen that is neither the primary display nor the one the
    // operator window is currently using, so the projector never covers it.
    if let Some(index) = (0..total).find(|index| *index != primary && *index != operator) {
        return index;
    }
    if let Some(index) = (0..total).find(|index| *index != operator) {
        return index;
    }
    primary.min(total - 1)
}

/// Reject anything that could escape the data root: absolute paths, parent
/// traversal, and separators that are not plain components.
fn safe_join(root: &Path, relative: &str) -> Result<PathBuf, String> {
    if relative.trim().is_empty() {
        return Err("пустой путь".to_string());
    }
    if relative.eq_ignore_ascii_case(WRITE_LOCK_FILE) {
        return Err(format!("недопустимый путь: {relative}"));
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

/// Write to `<name>.<pid>.<seq>.tmp`, fsync, then swap into place. The previous
/// file is copied to a per-write `.bak` first so a failed swap never destroys
/// the only copy. Every error path removes the temp file. Callers hold both
/// the process mutex and the cross-process root lock.
fn write_bytes_locked(target: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let file_name = target
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "data".to_string());
    let stamp = format!(
        "{}.{}",
        std::process::id(),
        WRITE_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    let tmp = target.with_file_name(format!("{file_name}.{stamp}.tmp"));

    let write_result = (|| -> Result<(), String> {
        let mut file = fs::File::create(&tmp).map_err(|error| error.to_string())?;
        file.write_all(bytes).map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }

    if target.exists() {
        let backup = target.with_file_name(format!("{file_name}.{stamp}.bak"));
        let _ = fs::remove_file(&backup);
        if let Err(error) = fs::copy(target, &backup) {
            let _ = fs::remove_file(&tmp);
            return Err(error.to_string());
        }
        match fs::rename(&tmp, target) {
            Ok(_) => {
                let _ = fs::remove_file(&backup);
                Ok(())
            }
            Err(error) => {
                let _ = fs::copy(&backup, target);
                let _ = fs::remove_file(&backup);
                let _ = fs::remove_file(&tmp);
                Err(error.to_string())
            }
        }
    } else {
        fs::rename(&tmp, target).map_err(|error| {
            let _ = fs::remove_file(&tmp);
            error.to_string()
        })
    }
}

fn lock_root(root: &Path) -> Result<File, String> {
    fs::create_dir_all(root).map_err(|error| error.to_string())?;
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(root.join(WRITE_LOCK_FILE))
        .map_err(|error| error.to_string())?;
    file.lock().map_err(|error| error.to_string())?;
    Ok(file)
}

#[tauri::command]
pub fn write_bytes_atomic(path: String, bytes: Vec<u8>) -> Result<(), String> {
    let (root, _, _) = data_root();
    let target = safe_join(root, &path)?;
    // One writer at a time across threads and processes; concurrent restores
    // and debounced settings saves must not observe each other's temp file.
    let _guard = WRITE_LOCK
        .lock()
        .map_err(|_| "ошибка блокировки записи".to_string())?;
    let _root_lock = lock_root(root)?;
    write_bytes_locked(&target, &bytes)
}

fn parse_json_text(text: Option<&str>) -> Option<Value> {
    text.and_then(|raw| serde_json::from_str(raw).ok())
}

fn finite_number(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(Value::Number(number)) => number.as_f64().filter(|value| value.is_finite()),
        _ => None,
    }
}

fn stamp_of_text(text: Option<&str>) -> f64 {
    parse_json_text(text)
        .as_ref()
        .and_then(Value::as_object)
        .and_then(|object| finite_number(object.get("savedAt")))
        .unwrap_or(0.0)
}

fn js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(number)) => number.as_f64().map(|value| value != 0.0).unwrap_or(true),
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn stored_session_identity(raw: Option<&Value>) -> Option<(String, String)> {
    let object = raw?.as_object()?;
    if object.get("deleted") == Some(&Value::Bool(true)) {
        return None;
    }
    if finite_number(object.get("schema")) != Some(1.0) {
        return None;
    }
    let source = match object.get("checkpoint") {
        Some(Value::Object(checkpoint)) => checkpoint,
        _ => object,
    };
    let session_id = match source.get("sessionId") {
        Some(Value::String(value)) => value.clone(),
        _ => return None,
    };
    let quiz_id = match source.get("quizId") {
        Some(Value::String(value)) => value.clone(),
        _ => return None,
    };
    Some((session_id, quiz_id))
}

fn guard_allows(guard: &WriteGuard, current: Option<&str>, stamp: f64) -> bool {
    let read = match guard {
        WriteGuard::Exact { expected } => {
            if current == Some(expected.as_str()) {
                0.0
            } else {
                f64::INFINITY
            }
        }
        WriteGuard::Session {
            generation,
            session_id,
            quiz_id,
        } => {
            let parsed = parse_json_text(current);
            let deleted = parsed
                .as_ref()
                .and_then(Value::as_object)
                .and_then(|object| object.get("deleted"));
            let floor = if js_truthy(deleted) {
                stamp_of_text(current)
            } else {
                parsed
                    .as_ref()
                    .and_then(Value::as_object)
                    .and_then(|object| finite_number(object.get("sessionGeneration")))
                    .unwrap_or(0.0)
            };
            if floor > *generation {
                return false;
            }
            if let Some((current_session, current_quiz)) = stored_session_identity(parsed.as_ref())
            {
                if current_session == *session_id && current_quiz != *quiz_id {
                    return false;
                }
            }
            stamp_of_text(current)
        }
        WriteGuard::SavedAt => stamp_of_text(current),
    };
    !(read >= stamp)
}

fn write_text_if_newer_in(
    root: &Path,
    relative: &str,
    contents: &str,
    stamp: f64,
    guard: &WriteGuard,
) -> Result<bool, String> {
    let target = safe_join(root, relative)?;
    let _guard = WRITE_LOCK
        .lock()
        .map_err(|_| "ошибка блокировки записи".to_string())?;
    let _root_lock = lock_root(root)?;
    let current = match fs::read(&target) {
        Ok(bytes) => Some(String::from_utf8_lossy(&bytes).into_owned()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.to_string()),
    };
    if !guard_allows(guard, current.as_deref(), stamp) {
        return Ok(false);
    }
    write_bytes_locked(&target, contents.as_bytes())?;
    Ok(true)
}

#[tauri::command]
pub fn write_text_if_newer(
    path: String,
    contents: String,
    stamp: f64,
    guard: WriteGuard,
) -> Result<bool, String> {
    let (root, _, _) = data_root();
    write_text_if_newer_in(root, &path, &contents, stamp, &guard)
}

#[tauri::command]
pub fn remove_entry(path: String) -> Result<(), String> {
    let (root, _, _) = data_root();
    let target = safe_join(root, &path)?;
    let _guard = WRITE_LOCK
        .lock()
        .map_err(|_| "ошибка блокировки записи".to_string())?;
    let _root_lock = lock_root(root)?;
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
    let _guard = WRITE_LOCK
        .lock()
        .map_err(|_| "ошибка блокировки записи".to_string())?;
    let _root_lock = lock_root(root)?;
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
    read_names(&target)
}

/// Top-level names only; used by the one-time legacy import. The root itself is
/// resolved by Rust, so no relative path ever comes from the caller.
#[tauri::command]
pub fn list_root() -> Result<Vec<String>, String> {
    let (root, _, _) = data_root();
    read_names(root)
}

fn read_names(target: &Path) -> Result<Vec<String>, String> {
    if !target.exists() {
        return Ok(Vec::new());
    }
    let mut names = Vec::new();
    for entry in fs::read_dir(target).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().to_string();
        if name == WRITE_LOCK_FILE {
            continue;
        }
        names.push(name);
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

fn available_monitors(app: &tauri::AppHandle) -> Result<(Vec<tauri::Monitor>, usize), String> {
    use tauri::Manager;

    let window = app
        .get_webview_window("main")
        .or_else(|| app.webview_windows().into_values().next())
        .ok_or_else(|| "окно оператора не найдено".to_string())?;
    let monitors = window
        .available_monitors()
        .map_err(|error| error.to_string())?;
    let primary = window.primary_monitor().ok().flatten();
    let mut primary_index = primary
        .and_then(|candidate| {
            monitors
                .iter()
                .position(|monitor| monitor.position() == candidate.position())
        })
        .unwrap_or(usize::MAX);
    if primary_index == usize::MAX {
        // Windows reports the primary display at (0, 0); using index 0 blindly
        // could fullscreen the projector over the operator.
        primary_index = monitors
            .iter()
            .position(|monitor| monitor.position().x == 0 && monitor.position().y == 0)
            .unwrap_or(0);
    }
    Ok((monitors, primary_index))
}

#[tauri::command]
pub fn list_monitors(app: tauri::AppHandle) -> Result<Vec<MonitorInfo>, String> {
    let (monitors, primary_index) = available_monitors(&app)?;
    Ok(monitors
        .iter()
        .enumerate()
        .map(|(index, monitor)| MonitorInfo {
            index,
            name: monitor.name().cloned().unwrap_or_default(),
            width: monitor.size().width,
            height: monitor.size().height,
            x: monitor.position().x,
            y: monitor.position().y,
            primary: index == primary_index,
        })
        .collect())
}

/// Must be `async`: on Windows a synchronous command that builds a webview
/// deadlocks WebView2 and leaves a blank projector window.
#[tauri::command]
pub async fn open_viewer_window(
    app: tauri::AppHandle,
    fullscreen: bool,
    monitor: i32,
) -> Result<(), String> {
    use tauri::Manager;

    let (monitors, primary_index) = available_monitors(&app)?;
    let operator_index = app
        .get_webview_window("main")
        .and_then(|window| window.current_monitor().ok().flatten())
        .and_then(|monitor| {
            monitors
                .iter()
                .position(|candidate| candidate.position() == monitor.position())
        })
        .unwrap_or(primary_index);
    let target = monitors.get(pick_monitor(
        monitors.len(),
        monitor,
        primary_index,
        operator_index,
    ));
    let monitor_position = target.map(|monitor| *monitor.position());
    let single_screen = monitors.len() <= 1;

    if let Some(window) = app.get_webview_window("viewer") {
        // Windows ignores set_position on a fullscreen window; leave fullscreen
        // first, move to the requested monitor, then restore the mode.
        let _ = window.set_fullscreen(false);
        if let Some(position) = monitor_position {
            let _ = window.set_position(tauri::PhysicalPosition::new(position.x, position.y));
        }
        // Never trap a single-screen laptop in a fullscreen window with no
        // second display to host the operator UI.
        let _ = window.set_fullscreen(fullscreen && !single_screen);
        // The host keeps typing on the operator window; do not steal focus.
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.set_focus();
        }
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
    .title("MeowQuiz")
    .inner_size(1280.0, 720.0)
    .min_inner_size(960.0, 540.0)
    .build()
    .map_err(|error| format!("Не удалось открыть экран зрителей: {error}"));
    VIEWER_OPENING.store(false, Ordering::SeqCst);
    result.map(|window| {
        if let Some(position) = monitor_position {
            let _ = window.set_position(tauri::PhysicalPosition::new(position.x, position.y));
        }
        let _ = window.set_fullscreen(fullscreen && !single_screen);
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.set_focus();
        }
    })
}

#[tauri::command]
pub fn close_viewer_window(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;

    if let Some(window) = app.get_webview_window("viewer") {
        window.close().map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn viewer_window_open(app: tauri::AppHandle) -> bool {
    use tauri::Manager;
    app.get_webview_window("viewer").is_some()
}

#[tauri::command]
pub fn viewer_is_fullscreen(app: tauri::AppHandle) -> bool {
    use tauri::Manager;
    app.get_webview_window("viewer")
        .and_then(|window| window.is_fullscreen().ok())
        .unwrap_or(false)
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
        // A single-screen laptop must never trap the operator behind a
        // fullscreen projector window.
        if fullscreen {
            let (monitors, _) = available_monitors(&app)?;
            if monitors.len() <= 1 {
                return Ok(());
            }
        }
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
    use super::{choose_root, pick_monitor, safe_join};
    use std::fs;

    #[test]
    fn auto_monitor_prefers_a_secondary_screen() {
        assert_eq!(pick_monitor(0, -1, 0, 0), 0);
        assert_eq!(pick_monitor(1, -1, 0, 0), 0);
        assert_eq!(pick_monitor(2, -1, 0, 0), 1);
        assert_eq!(pick_monitor(3, -1, 1, 1), 0);
        assert_eq!(pick_monitor(2, 0, 1, 0), 0);
        assert_eq!(pick_monitor(2, 1, 0, 0), 1);
        // A stale saved index falls back to the same automatic choice.
        assert_eq!(pick_monitor(2, 9, 0, 0), 1);
        // If the operator moved to the secondary, use the free screen instead.
        assert_eq!(pick_monitor(2, -1, 0, 1), 0);
        assert_eq!(pick_monitor(3, -1, 0, 1), 2);
    }

    #[test]
    fn godot_user_project_is_copied_without_overwriting() {
        let base = std::env::temp_dir().join(format!("meowquiz-godot-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let project = base.join("justgame");
        let root = base.join("root");
        fs::create_dir_all(project.join("quizzes")).unwrap();
        fs::create_dir_all(project.join("media").join("demo")).unwrap();
        fs::create_dir_all(project.join("backgrounds")).unwrap();
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(root.join("quizzes")).unwrap();
        fs::write(project.join("quizzes").join("demo.json"), b"{}").unwrap();
        fs::write(project.join("media").join("demo").join("pic.webp"), b"img").unwrap();
        fs::write(project.join("backgrounds").join("bg.webp"), b"bg").unwrap();
        fs::write(project.join("settings.json"), b"{}").unwrap();
        fs::write(project.join("legacy.json"), b"[]").unwrap();
        fs::write(root.join("quizzes").join("demo.json"), b"newer").unwrap();

        let mut summary = super::GodotImport::default();
        super::import_project(&project, &root, &mut summary);
        assert_eq!(summary.media, 1);
        assert_eq!(summary.backgrounds, 1);
        // Flat quizzes are converted by the TypeScript migration, not counted here.
        assert_eq!(summary.quizzes, 0);
        assert!(summary.settings);
        // An existing newer quiz is never overwritten.
        assert_eq!(
            fs::read(root.join("quizzes").join("demo.json")).unwrap(),
            b"newer".to_vec()
        );
        assert!(root.join("legacy.json").exists());
        assert_eq!(
            fs::read(root.join("media").join("demo").join("pic.webp")).unwrap(),
            b"img".to_vec()
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn window_geometry_is_clamped() {
        let (w, h, x, y) = super::clamp_geometry(100, 100, -99_999, 99_999);
        assert_eq!((w, h), (960, 540));
        assert_eq!((x, y), (-16384, 16384));
        let (w, h, x, y) = super::clamp_geometry(90_000, 90_000, 100, -100);
        assert_eq!((w, h), (7680, 4320));
        assert_eq!((x, y), (100, -100));
    }

    #[test]
    fn negative_monitor_coordinates_are_not_the_center_sentinel() {
        assert!(super::geometry_needs_center(-1, -1, true));
        assert!(!super::geometry_needs_center(-1920, 0, true));
        assert!(!super::geometry_needs_center(0, -1080, true));
        assert!(super::geometry_needs_center(100, 100, false));
        // A half-sentinel is a real coordinate, not an unset pair.
        assert!(!super::geometry_needs_center(-1, 300, true));
    }

    #[test]
    fn export_names_are_restricted() {
        assert!(super::export_extension_ok(
            "meowquiz-backup-2026-12-07.mquiz"
        ));
        assert!(super::export_extension_ok("Набор.justquiz"));
        assert!(!super::export_extension_ok("settings.json"));
        assert!(!super::export_extension_ok("backup.mquiz.exe"));
    }

    #[test]
    fn rejects_traversal_and_absolute_paths() {
        let root = std::path::Path::new("data");
        assert!(safe_join(root, "../evil.json").is_err());
        assert!(safe_join(root, "/etc/passwd").is_err());
        assert!(safe_join(root, "quizzes/demo.json").is_ok());
        assert!(safe_join(root, "").is_err());
        assert!(safe_join(root, "quizzes/../demo.json").is_err());
        assert!(safe_join(root, super::WRITE_LOCK_FILE).is_err());
    }

    fn temp_root(name: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("meowquiz-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn conditional_write_orders_stamps_and_keeps_equal_first() {
        let root = temp_root("cas-stamps");
        let path = "settings.json";
        let guard = super::WriteGuard::SavedAt;
        assert!(super::write_text_if_newer_in(
            &root,
            path,
            r#"{"savedAt":10,"value":"first"}"#,
            10.0,
            &guard
        )
        .unwrap());
        assert!(!super::write_text_if_newer_in(
            &root,
            path,
            r#"{"savedAt":10,"value":"equal-loses"}"#,
            10.0,
            &guard
        )
        .unwrap());
        assert!(!super::write_text_if_newer_in(
            &root,
            path,
            r#"{"savedAt":9,"value":"older-loses"}"#,
            9.0,
            &guard
        )
        .unwrap());
        assert_eq!(
            fs::read_to_string(root.join(path)).unwrap(),
            r#"{"savedAt":10,"value":"first"}"#
        );
        assert!(super::write_text_if_newer_in(
            &root,
            path,
            r#"{"savedAt":11,"value":"newer"}"#,
            11.0,
            &guard
        )
        .unwrap());
        assert_eq!(
            fs::read_to_string(root.join(path)).unwrap(),
            r#"{"savedAt":11,"value":"newer"}"#
        );
        assert!(!super::write_text_if_newer_in(&root, path, "{}", 0.0, &guard).unwrap());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn conditional_write_session_guard_protects_tombstones_and_renames() {
        let root = temp_root("cas-session");
        let path = "session.json";
        fs::write(root.join(path), r#"{"savedAt":200,"deleted":true}"#).unwrap();
        let stale_against_tombstone = super::WriteGuard::Session {
            generation: 100.0,
            session_id: "s1".to_string(),
            quiz_id: "q1".to_string(),
        };
        assert!(!super::write_text_if_newer_in(
            &root,
            path,
            r#"{"savedAt":300,"sessionGeneration":100}"#,
            300.0,
            &stale_against_tombstone
        )
        .unwrap());

        let current = r#"{"schema":1,"checkpoint":{"sessionId":"s1","quizId":"old"},"sessionGeneration":80,"savedAt":100}"#;
        fs::write(root.join(path), current).unwrap();
        let stale_generation = super::WriteGuard::Session {
            generation: 50.0,
            session_id: "s1".to_string(),
            quiz_id: "old".to_string(),
        };
        assert!(!super::write_text_if_newer_in(
            &root,
            path,
            r#"{"savedAt":400,"sessionGeneration":50}"#,
            400.0,
            &stale_generation
        )
        .unwrap());
        let renamed_identity = super::WriteGuard::Session {
            generation: 80.0,
            session_id: "s1".to_string(),
            quiz_id: "new".to_string(),
        };
        assert!(!super::write_text_if_newer_in(
            &root,
            path,
            r#"{"savedAt":500,"sessionGeneration":80}"#,
            500.0,
            &renamed_identity
        )
        .unwrap());
        assert_eq!(fs::read_to_string(root.join(path)).unwrap(), current);

        let matching = super::WriteGuard::Session {
            generation: 80.0,
            session_id: "s1".to_string(),
            quiz_id: "old".to_string(),
        };
        assert!(super::write_text_if_newer_in(
            &root,
            path,
            r#"{"savedAt":600,"sessionGeneration":80}"#,
            600.0,
            &matching
        )
        .unwrap());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn conditional_write_exact_guard_requires_unchanged_text() {
        let root = temp_root("cas-exact");
        let path = "session.json";
        fs::write(root.join(path), b"before").unwrap();
        let guard = super::WriteGuard::Exact {
            expected: "before".to_string(),
        };
        assert!(super::write_text_if_newer_in(&root, path, "after", 5.0, &guard).unwrap());
        assert_eq!(fs::read_to_string(root.join(path)).unwrap(), "after");
        assert!(!super::write_text_if_newer_in(&root, path, "again", 6.0, &guard).unwrap());
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        assert!(!super::write_text_if_newer_in(&root, path, "created", 7.0, &guard).unwrap());
        assert!(!root.join(path).exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn conditional_write_reports_io_errors() {
        let root = temp_root("cas-errors");
        let not_a_root = root.join("root-is-a-file");
        fs::write(&not_a_root, b"x").unwrap();
        let error = super::write_text_if_newer_in(
            &not_a_root,
            "settings.json",
            "{}",
            5.0,
            &super::WriteGuard::SavedAt,
        );
        assert!(error.is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn equal_stamps_keep_first_concurrent_writer() {
        let root = temp_root("cas-equal");
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let winners = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut threads = Vec::new();
        for index in 0..8 {
            let root = root.clone();
            let barrier = barrier.clone();
            let winners = winners.clone();
            threads.push(std::thread::spawn(move || {
                barrier.wait();
                let contents = format!(r#"{{"savedAt":50,"writer":{index}}}"#);
                let wrote = super::write_text_if_newer_in(
                    &root,
                    "settings.json",
                    &contents,
                    50.0,
                    &super::WriteGuard::SavedAt,
                )
                .unwrap();
                if wrote {
                    winners.lock().unwrap().push(index);
                }
            }));
        }
        for thread in threads {
            thread.join().unwrap();
        }
        let winners = winners.lock().unwrap();
        assert_eq!(winners.len(), 1);
        let value: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(root.join("settings.json")).unwrap()).unwrap();
        assert_eq!(value["writer"].as_u64(), Some(winners[0] as u64));
        assert_eq!(value["savedAt"].as_f64(), Some(50.0));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn concurrent_writers_never_leave_a_torn_file() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, Barrier};

        let root = temp_root("cas-concurrent");
        assert!(super::write_text_if_newer_in(
            &root,
            "settings.json",
            r#"{"savedAt":1,"seed":true}"#,
            1.0,
            &super::WriteGuard::SavedAt
        )
        .unwrap());
        let barrier = Arc::new(Barrier::new(9));
        let done = Arc::new(AtomicBool::new(false));
        let reader_root = root.clone();
        let reader_done = done.clone();
        let reader = std::thread::spawn(move || {
            let mut reads = 0_u32;
            while !reader_done.load(Ordering::Relaxed) || reads < 20 {
                let bytes = fs::read(reader_root.join("settings.json")).unwrap();
                let value: serde_json::Value =
                    serde_json::from_slice(&bytes).expect("torn settings JSON");
                assert!(value.get("savedAt").and_then(|v| v.as_f64()).is_some());
                reads += 1;
            }
        });
        let mut threads = Vec::new();
        for writer in 0..8_u64 {
            let root = root.clone();
            let barrier = barrier.clone();
            threads.push(std::thread::spawn(move || {
                barrier.wait();
                for step in 0..6_u64 {
                    let stamp = ((writer + 1) * 100) as f64 + step as f64;
                    let contents =
                        format!(r#"{{"savedAt":{stamp},"writer":{writer},"step":{step}}}"#);
                    let _ = super::write_text_if_newer_in(
                        &root,
                        "settings.json",
                        &contents,
                        stamp,
                        &super::WriteGuard::SavedAt,
                    )
                    .unwrap();
                }
            }));
        }
        barrier.wait();
        let mut max_stamp = 0_u64;
        for (writer, thread) in threads.into_iter().enumerate() {
            thread.join().unwrap();
            for step in 0..6_u64 {
                max_stamp = max_stamp.max(((writer as u64 + 1) * 100) + step);
            }
        }
        done.store(true, Ordering::Relaxed);
        reader.join().unwrap();
        let value: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(root.join("settings.json")).unwrap()).unwrap();
        assert_eq!(value["savedAt"].as_u64(), Some(max_stamp));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn root_file_lock_is_exclusive_and_releases_on_drop() {
        let root = temp_root("cas-lock");
        let held = super::lock_root(&root).unwrap();
        let path = root.join(super::WRITE_LOCK_FILE);
        let other = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .open(&path)
            .unwrap();
        assert!(other.try_lock().is_err());
        drop(held);
        other.try_lock().unwrap();
        other.unlock().unwrap();
        let _ = fs::remove_dir_all(&root);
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
        assert!(super::list_root().unwrap().contains(&"quizzes".to_string()));
        let measured = super::measure_dir("quizzes".to_string()).unwrap();
        assert_eq!(measured.files, 1);
        assert_eq!(measured.bytes, 3);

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
