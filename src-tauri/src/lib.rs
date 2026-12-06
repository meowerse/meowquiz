mod storage;

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            storage::get_storage_info,
            storage::read_bytes,
            storage::write_bytes_atomic,
            storage::remove_entry,
            storage::rename_entry,
            storage::list_dir,
            storage::open_data_folder,
            storage::open_viewer_window,
            storage::set_viewer_fullscreen,
            storage::toggle_window_fullscreen,
        ])
        .run(tauri::generate_context!())
        .expect("error while running meowquiz");
}
