use std::sync::Arc;
use serde_json::json;
use tauri::{AppHandle, Emitter, State};

use crate::gen::swim_sync::{
    AudioProbeInfo, DeviceSnapshot, GetPlaylistRequest, ImportExternalFilesRequest,
    ImportExternalFilesResponse, LibrarySnapshot, ListDevicesResponse, PlaylistDocument,
    ProbeAudioRequest, ProgressEvent, SavePlaylistRequest, ScanExternalSourceRequest,
    ScanExternalSourceResponse, SelectDeviceRequest, SplitAudioRequest, SplitAudioResponse,
    SyncExecuteRequest, SyncExecuteResponse, SyncItemOutcome, WorkspaceConfig,
};
use crate::services::audio_processor::{AudioMetadata, AudioProcessor};
use crate::services::cosmos_db::CosmosDbService;
use crate::services::walkman_sync::WalkmanSyncService;
use crate::services::xiaoyuzhou_detector::{XiaoyuzhouAppInfo, XiaoyuzhouDetector};
use crate::services::{AppState, DbStatistics, EpisodeInfo};

/// 批量转换单条结果
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchConversionResult {
    pub file_id: String,
    pub success: bool,
    pub output_path: Option<String>,
    pub error: Option<String>,
}

fn emit_message(app: &AppHandle, payload: serde_json::Value) {
    let _ = app.emit("app-message", payload);
}

fn emit_progress(app: &AppHandle, evt: ProgressEvent) {
    let _ = app.emit("swim-progress", evt);
}

fn snapshot_state(
    state: &AppState,
) -> Result<(Option<String>, Option<String>, crate::services::AppConfig), String> {
    let db_path = state.db_path.lock().map_err(|e| e.to_string())?.clone();
    let audio_file_path = state
        .audio_file_path
        .lock()
        .map_err(|e| e.to_string())?
        .clone();
    let config = state.config.lock().map_err(|e| e.to_string())?.clone();
    Ok((db_path, audio_file_path, config))
}

// ============================================================================
// SwimSyncService 协议命令（与 proto/swim_sync.proto 一一对应）
// ============================================================================

#[tauri::command]
pub async fn get_stream_base_url(state: State<'_, Arc<AppState>>) -> Result<String, String> {
    let port = *state.stream_port.lock().map_err(|e| e.to_string())?;
    if port == 0 {
        return Err("本地音频流服务器尚未就绪".to_string());
    }
    Ok(format!("http://127.0.0.1:{port}/stream"))
}

#[tauri::command]
pub async fn get_workspace_config(state: State<'_, Arc<AppState>>) -> Result<WorkspaceConfig, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?.clone();
    Ok(ws)
}

#[tauri::command]
pub async fn update_workspace_config(
    state: State<'_, Arc<AppState>>,
    request: WorkspaceConfig,
) -> Result<WorkspaceConfig, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    if !request.library_root.trim().is_empty() {
        ws.library_root = request.library_root.trim().to_string();
    }
    if !request.active_device_id.trim().is_empty() {
        ws.active_device_id = request.active_device_id.trim().to_string();
    }
    if !request.qq_music_root.trim().is_empty() {
        ws.qq_music_root = request.qq_music_root.trim().to_string();
    }
    if !request.netease_music_root.trim().is_empty() {
        ws.netease_music_root = request.netease_music_root.trim().to_string();
    }
    if !request.audio_quality.trim().is_empty() {
        ws.audio_quality = request.audio_quality.trim().to_string();
    }
    if request.max_concurrent_tasks > 0 {
        ws.max_concurrent_tasks = request.max_concurrent_tasks;
    }
    if !request.playlist_write_mode.trim().is_empty() {
        ws.playlist_write_mode = request.playlist_write_mode.trim().to_string();
    }
    Ok(ws.clone())
}

#[tauri::command]
pub async fn list_devices(state: State<'_, Arc<AppState>>) -> Result<ListDevicesResponse, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?.clone();
    Ok(WalkmanSyncService::list_devices(
        &ws,
        &state.virtual_device_path,
    ))
}

#[tauri::command]
pub async fn select_device(
    state: State<'_, Arc<AppState>>,
    request: SelectDeviceRequest,
) -> Result<DeviceSnapshot, String> {
    let updated_ws = {
        let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
        if !request.custom_path.trim().is_empty() {
            ws.active_device_id = format!("custom:{}", request.custom_path.trim());
        } else if !request.device_id.trim().is_empty() {
            ws.active_device_id = request.device_id.trim().to_string();
        }
        ws.clone()
    };
    WalkmanSyncService::scan_device(&updated_ws, &state.virtual_device_path)
}

#[tauri::command]
pub async fn scan_library(state: State<'_, Arc<AppState>>) -> Result<LibrarySnapshot, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?.clone();
    tokio::task::spawn_blocking(move || WalkmanSyncService::scan_library(&ws.library_root))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn scan_active_device(state: State<'_, Arc<AppState>>) -> Result<DeviceSnapshot, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?.clone();
    let vpath = state.virtual_device_path.clone();
    tokio::task::spawn_blocking(move || WalkmanSyncService::scan_device(&ws, &vpath))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn execute_sync(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    request: SyncExecuteRequest,
) -> Result<SyncExecuteResponse, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?.clone();
    if !request.device_root.trim().is_empty() && !ws.active_device_id.ends_with(&request.device_root) {
        // 保持当前选中设备与预览时确认的根目录一致
        if request.device_root == "/Volumes/WALKMAN" {
            ws.active_device_id = "real:/Volumes/WALKMAN".to_string();
        }
    }
    let actions = request.actions;
    tokio::task::spawn_blocking(move || {
        WalkmanSyncService::execute_sync(&ws, &actions, |cur, total, action, path, bytes_done, bytes_total| {
            let pct = if bytes_total > 0 {
                ((bytes_done.saturating_mul(100)) / bytes_total).min(100) as u32
            } else if total > 0 {
                (cur.saturating_mul(100)) / total
            } else {
                0
            };
            emit_progress(
                &app,
                ProgressEvent {
                    event_type: "sync".to_string(),
                    task_id: "sync".to_string(),
                    title: path.to_string(),
                    current: cur,
                    total,
                    percent: pct,
                    stage: action.to_string(),
                    output_path: String::new(),
                    error: String::new(),
                    bytes_done,
                    bytes_total,
                },
            );
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn probe_audio(request: ProbeAudioRequest) -> Result<AudioProbeInfo, String> {
    tokio::task::spawn_blocking(move || {
        AudioProcessor::probe_audio(&request.source_path, &request.fallback_description)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn split_audio(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    request: SplitAudioRequest,
) -> Result<SplitAudioResponse, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?.clone();
    tokio::task::spawn_blocking(move || {
        AudioProcessor::split_audio(&ws, &request, |cur, total, pct, seg_name| {
            emit_progress(
                &app,
                ProgressEvent {
                    event_type: "split".to_string(),
                    task_id: "split".to_string(),
                    title: seg_name.to_string(),
                    current: cur,
                    total,
                    percent: pct as u32,
                    stage: format!("片段 {cur}/{total}"),
                    output_path: String::new(),
                    error: String::new(),
                    bytes_done: 0,
                    bytes_total: 0,
                },
            );
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_playlist(
    state: State<'_, Arc<AppState>>,
    request: GetPlaylistRequest,
) -> Result<PlaylistDocument, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?.clone();
    tokio::task::spawn_blocking(move || WalkmanSyncService::get_playlist(&ws, &request))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_playlist(
    state: State<'_, Arc<AppState>>,
    request: SavePlaylistRequest,
) -> Result<PlaylistDocument, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?.clone();
    tokio::task::spawn_blocking(move || WalkmanSyncService::save_playlist(&ws, &request))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_local_playlist(
    state: State<'_, Arc<AppState>>,
    request: GetPlaylistRequest,
) -> Result<SyncItemOutcome, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?.clone();
    WalkmanSyncService::delete_local_playlist(&ws, &request)
}

#[tauri::command]
pub async fn scan_external_source(
    state: State<'_, Arc<AppState>>,
    request: ScanExternalSourceRequest,
) -> Result<ScanExternalSourceResponse, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?.clone();
    let root = request.root_path;
    tokio::task::spawn_blocking(move || {
        WalkmanSyncService::scan_external_source(&root, &ws.library_root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn import_external_files(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    request: ImportExternalFilesRequest,
) -> Result<ImportExternalFilesResponse, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?.clone();
    tokio::task::spawn_blocking(move || {
        WalkmanSyncService::import_external_files(&ws, &request, |cur, total, fname| {
            let pct = if total > 0 { (cur * 100) / total } else { 0 };
            emit_progress(
                &app,
                ProgressEvent {
                    event_type: "import".to_string(),
                    task_id: "import".to_string(),
                    title: fname.to_string(),
                    current: cur,
                    total,
                    percent: pct,
                    stage: format!("转码导入 {cur}/{total}"),
                    output_path: String::new(),
                    error: String::new(),
                    bytes_done: 0,
                    bytes_total: 0,
                },
            );
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

// ============================================================================
// 系统文件对话框与既有小宇宙数据库命令
// ============================================================================

#[tauri::command]
pub async fn select_audio_file(app: AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let path = app
        .dialog()
        .file()
        .add_filter("Audio Files", &["mp3", "m4a", "ogg", "flac", "wav", "aac"])
        .set_title("选择要切分或探测的音频文件")
        .blocking_pick_file();
    Ok(path.map(|p| p.to_string()))
}

#[tauri::command]
pub async fn select_folder(app: AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let path = app
        .dialog()
        .file()
        .set_title("选择目录")
        .blocking_pick_folder();
    Ok(path.map(|p| p.to_string()))
}

#[tauri::command]
pub async fn select_database(app: AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let path = app
        .dialog()
        .file()
        .add_filter("SQLite Database", &["db", "sqlite", "sqlite3"])
        .add_filter("All Files", &["*"])
        .set_title("选择 SQLite 数据库")
        .blocking_pick_file();
    Ok(path.map(|p| p.to_string()))
}

#[tauri::command]
pub async fn open_database(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    path: String,
    audio_file_path: Option<String>,
) -> Result<DbStatistics, String> {
    if !std::path::Path::new(&path).exists() {
        return Err(format!("数据库文件不存在: {path}"));
    }
    {
        let mut db_path = state.db_path.lock().map_err(|e| e.to_string())?;
        *db_path = Some(path.clone());
    }
    if let Some(afp) = audio_file_path {
        let mut audio_path = state.audio_file_path.lock().map_err(|e| e.to_string())?;
        *audio_path = Some(afp);
    }
    let stats = CosmosDbService::get_statistics(&path)?;
    emit_message(
        &app,
        json!({
            "type": "database-connected",
            "path": path,
            "autoConnected": false,
        }),
    );
    Ok(stats)
}

#[tauri::command]
pub async fn get_files(state: State<'_, Arc<AppState>>) -> Result<Vec<EpisodeInfo>, String> {
    let (db_path, audio_file_path, _) = snapshot_state(&state)?;
    let db_path = db_path.ok_or_else(|| "数据库未连接".to_string())?;
    tokio::task::spawn_blocking(move || {
        CosmosDbService::get_playlists_with_full_info(&db_path, audio_file_path.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn start_conversion(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    file_id: String,
    output_dir: String,
) -> Result<String, String> {
    let (db_path, audio_file_path, config) = snapshot_state(&state)?;
    let db_path = db_path.ok_or_else(|| "数据库未连接".to_string())?;

    tokio::task::spawn_blocking(move || {
        let files =
            CosmosDbService::get_playlists_with_full_info(&db_path, audio_file_path.as_deref())?;
        let file = files
            .into_iter()
            .find(|f| f.id == file_id)
            .ok_or_else(|| "找不到指定的文件".to_string())?;

        if !file.is_downloaded {
            return Err("文件尚未下载".to_string());
        }
        let local_path = file.local_path.clone().ok_or("本地文件路径为空".to_string())?;

        let title = file.title.clone().unwrap_or_else(|| file.id.clone());
        let safe_title = AudioProcessor::sanitize_filename(&title);
        let output_filename = format!("{safe_title}.mp3");
        let output_path = std::path::Path::new(&output_dir).join(&output_filename);
        let output_path_str = output_path.to_string_lossy().to_string();

        let metadata = AudioMetadata {
            title: file.title,
            artist: file
                .podcast_author
                .clone()
                .or_else(|| file.podcast_title.clone()),
            album: file.podcast_title,
            comment: file.description,
            cover_url: file.image.clone().or_else(|| file.podcast_image.clone()),
        };

        emit_message(
            &app,
            json!({ "type": "task-started", "taskId": file_id, "title": title }),
        );

        let on_progress = |percent: u8| {
            emit_message(
                &app,
                json!({ "type": "task-progress", "taskId": file_id, "percent": percent }),
            );
        };
        match AudioProcessor::convert_to_mp3(
            &local_path,
            &output_path_str,
            &config,
            Some(&metadata),
            file.duration,
            Some(&on_progress),
        ) {
            Ok(()) => {
                emit_message(
                    &app,
                    json!({ "type": "task-completed", "taskId": file_id, "outputPath": output_path_str }),
                );
                Ok(output_path_str)
            }
            Err(e) => {
                emit_message(
                    &app,
                    json!({ "type": "task-failed", "taskId": file_id, "error": e }),
                );
                Err(e)
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn batch_conversion(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    file_ids: Vec<String>,
    output_dir: String,
) -> Result<Vec<BatchConversionResult>, String> {
    let (db_path, audio_file_path, config) = snapshot_state(&state)?;
    let db_path = db_path.ok_or_else(|| "数据库未连接".to_string())?;

    tokio::task::spawn_blocking(move || {
        let files =
            CosmosDbService::get_playlists_with_full_info(&db_path, audio_file_path.as_deref())?;
        if files.is_empty() {
            return Err("数据库未连接或没有可转换的文件".to_string());
        }
        let total = file_ids.len();
        if total == 0 {
            return Err("没有可转换的文件".to_string());
        }

        emit_message(&app, json!({ "type": "batch-started", "total": total }));
        let mut results = Vec::with_capacity(total);

        for file_id in &file_ids {
            let Some(file) = files.iter().find(|f| &f.id == file_id) else {
                let error = "找不到指定的文件".to_string();
                emit_message(
                    &app,
                    json!({ "type": "task-failed", "taskId": file_id, "error": error }),
                );
                results.push(BatchConversionResult {
                    file_id: file_id.clone(),
                    success: false,
                    output_path: None,
                    error: Some(error),
                });
                continue;
            };

            if !file.is_downloaded || file.local_path.is_none() {
                let error = "文件尚未下载".to_string();
                emit_message(
                    &app,
                    json!({ "type": "task-failed", "taskId": file_id, "error": error }),
                );
                results.push(BatchConversionResult {
                    file_id: file_id.clone(),
                    success: false,
                    output_path: None,
                    error: Some(error),
                });
                continue;
            }

            let local_path = file.local_path.clone().unwrap();
            let title = file.title.clone().unwrap_or_else(|| file.id.clone());
            let safe_title = AudioProcessor::sanitize_filename(&title);
            let output_filename = format!("{safe_title}.mp3");
            let output_path = std::path::Path::new(&output_dir).join(&output_filename);
            let output_path_str = output_path.to_string_lossy().to_string();

            let metadata = AudioMetadata {
                title: file.title.clone(),
                artist: file
                    .podcast_author
                    .clone()
                    .or_else(|| file.podcast_title.clone()),
                album: file.podcast_title.clone(),
                comment: file.description.clone(),
                cover_url: file.image.clone().or_else(|| file.podcast_image.clone()),
            };

            emit_message(
                &app,
                json!({ "type": "task-started", "taskId": file.id, "title": title }),
            );

            let task_id = file.id.clone();
            let on_progress = |percent: u8| {
                emit_message(
                    &app,
                    json!({ "type": "task-progress", "taskId": task_id, "percent": percent }),
                );
            };
            match AudioProcessor::convert_to_mp3(
                &local_path,
                &output_path_str,
                &config,
                Some(&metadata),
                file.duration,
                Some(&on_progress),
            ) {
                Ok(()) => {
                    emit_message(
                        &app,
                        json!({ "type": "task-completed", "taskId": file.id, "outputPath": output_path_str }),
                    );
                    results.push(BatchConversionResult {
                        file_id: file.id.clone(),
                        success: true,
                        output_path: Some(output_path_str),
                        error: None,
                    });
                }
                Err(e) => {
                    emit_message(
                        &app,
                        json!({ "type": "task-failed", "taskId": file.id, "error": e }),
                    );
                    results.push(BatchConversionResult {
                        file_id: file.id.clone(),
                        success: false,
                        output_path: None,
                        error: Some(e),
                    });
                }
            }
        }

        Ok(results)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_config(
    state: State<'_, Arc<AppState>>,
    audio_quality: String,
    max_concurrent_tasks: u32,
) -> Result<(), String> {
    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    config.audio_quality = audio_quality;
    config.max_concurrent_tasks = max_concurrent_tasks;
    Ok(())
}

#[tauri::command]
pub async fn detect_xiaoyuzhou(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<Option<XiaoyuzhouAppInfo>, String> {
    let app_info = XiaoyuzhouDetector::detect();
    if let Some(ref info) = app_info {
        if let Some(user) = XiaoyuzhouDetector::get_recommended_user(info) {
            {
                let mut db_path = state.db_path.lock().map_err(|e| e.to_string())?;
                *db_path = Some(user.db_path.clone());
            }
            {
                let mut audio_path = state.audio_file_path.lock().map_err(|e| e.to_string())?;
                *audio_path = Some(user.audio_file_path.clone());
            }
            emit_message(
                &app,
                json!({
                    "type": "database-connected",
                    "path": user.db_path,
                    "autoConnected": true,
                }),
            );
        }
    }
    Ok(app_info)
}
