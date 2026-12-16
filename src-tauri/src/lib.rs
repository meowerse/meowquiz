mod storage;

use tauri::Manager;

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            storage::get_storage_info,
            storage::read_bytes,
            storage::write_bytes_atomic,
            storage::write_text_if_newer,
            storage::write_text_if_absent,
            storage::remove_entry,
            storage::remove_text_if_equal,
            storage::rename_entry,
            storage::list_dir,
            storage::list_root,
            storage::open_data_folder,
            storage::open_viewer_window,
            storage::close_viewer_window,
            storage::viewer_window_open,
            storage::viewer_is_fullscreen,
            storage::list_monitors,
            storage::measure_dir,
            storage::import_godot_user_data,
            storage::get_window_geometry,
            storage::set_window_geometry,
            storage::save_export,
            storage::window_is_fullscreen,
            storage::window_is_maximized,
            storage::window_is_minimized,
            storage::set_viewer_fullscreen,
            storage::toggle_window_fullscreen,
        ])
        .on_window_event(|window, event| {
            // Closing the operator means closing the show: never leave an
            // orphan fullscreen projector running after the host window is gone.
            if window.label() == "main"
                && matches!(event, tauri::WindowEvent::CloseRequested { .. })
            {
                window.app_handle().exit(0);
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running meowquiz");
}
