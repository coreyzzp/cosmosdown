// 防止在 release 模式下弹出控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod gen;
mod services;

use std::path::PathBuf;
use std::sync::Arc;
use tauri::Manager;

fn resolve_virtual_device_path(app: &tauri::App) -> PathBuf {
    // 开发模式下若仓库 `.dev/walkman` 存在则优先复用；否则存放在用户应用数据目录
    if let Ok(cwd) = std::env::current_dir() {
        for candidate in [cwd.join(".dev").join("walkman"), cwd.join("../.dev/walkman")] {
            if candidate.exists() {
                if let Ok(canon) = std::fs::canonicalize(&candidate) {
                    return canon;
                }
            }
        }
    }
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| {
            dirs::home_dir()
                .unwrap_or_else(|| PathBuf::from("/tmp"))
                .join(".swim-audio")
        })
        .join("virtual-walkman")
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            let vdev = resolve_virtual_device_path(app);
            let state = Arc::new(services::AppState::new(vdev));

            // 启动本地 127.0.0.1 HTTP Range 音频试听流服务
            if let Ok(port) = services::audio_stream::AudioStreamServer::start(Arc::clone(&state)) {
                if let Ok(mut guard) = state.stream_port.lock() {
                    *guard = port;
                }
            }

            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_stream_base_url,
            commands::get_workspace_config,
            commands::update_workspace_config,
            commands::list_devices,
            commands::select_device,
            commands::scan_library,
            commands::scan_active_device,
            commands::execute_sync,
            commands::probe_audio,
            commands::split_audio,
            commands::get_playlist,
            commands::save_playlist,
            commands::delete_local_playlist,
            commands::scan_external_source,
            commands::import_external_files,
            commands::select_audio_file,
            commands::select_folder,
            commands::select_database,
            commands::open_database,
            commands::get_files,
            commands::start_conversion,
            commands::batch_conversion,
            commands::set_config,
            commands::detect_xiaoyuzhou,
        ])
        .run(tauri::generate_context!())
        .expect("启动 Tauri 应用失败");
}
