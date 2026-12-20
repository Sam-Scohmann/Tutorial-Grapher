#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod export;
mod library;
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
            store::make_shelf_thumbs,
            store::get_settings,
            store::set_settings,
            media::scan_paths,
            media::generate_clips,
            media::ffmpeg_info,
            media::extract_still,
            media::find_subtitles,
            media::read_subtitle,
            media::make_proxy,
            media::proxies_info,
            media::clear_proxies,
            media::capture_region,
            export::export_video,
            export::cancel_export,
            export::copy_file,
            export::write_file,
            export::compose_image,
            export::free_path,
            library::get_layout,
            library::set_layout,
            library::set_library_dir,
            library::export_shelf,
            library::import_shelf,
            library::list_all_docs,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Tutorial Grapher")
        .run(|_, event| {
            // don't leave ffmpeg jobs running after the window closes
            if let tauri::RunEvent::Exit = event {
                media::kill_children();
            }
        });
}
