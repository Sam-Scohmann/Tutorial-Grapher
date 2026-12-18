#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod media;
mod store;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            store::list_projects,
            store::load_project,
            store::save_project,
            store::delete_project,
            store::save_asset,
            media::scan_paths,
            media::generate_clips,
            media::ffmpeg_info,
            media::extract_still,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Tutorial Grapher");
}
