use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::time::UNIX_EPOCH;

use crate::gen::swim_sync::{
    AudioEntry, DeviceSnapshot, DeviceTarget, ExternalSourceFile, GetPlaylistRequest,
    ImportExternalFilesRequest, ImportExternalFilesResponse, JunkEntry, LibrarySnapshot,
    ListDevicesResponse, PlaylistDocument, PlaylistSummary, PlaylistTrack, SavePlaylistRequest,
    ScanExternalSourceResponse, SyncActionItem, SyncExecuteResponse, SyncItemOutcome,
    WorkspaceConfig,
};

use super::AppConfig;
use super::audio_processor::AudioProcessor;

const MAX_SCAN_ENTRIES: usize = 6000;

/// Walkman 多设备发现、本地工作区索引、差异同步与 M3U 播放列表管理核心服务。
pub struct WalkmanSyncService;

impl WalkmanSyncService {
    /// 默认工作区配置（优先使用用户已有目录，不存在时回退至 ~/Music）
    pub fn default_workspace_config(virtual_device_path: &Path) -> WorkspaceConfig {
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("/Users/coreyzhu"));
        let default_lib = home.join("Downloads").join("csomos");
        let qq_dir = home.join("Music").join("QQ音乐");
        let netease_dir = home.join("Music").join("网易云音乐");

        // 若真机 /Volumes/WALKMAN 当前已挂载，默认优先选中真机，开箱即连！
        let real_walkman = Path::new("/Volumes/WALKMAN");
        let active_id = if Self::is_walkman_volume(real_walkman) {
            "real:/Volumes/WALKMAN".to_string()
        } else {
            format!("virtual:{}", virtual_device_path.to_string_lossy())
        };

        WorkspaceConfig {
            library_root: default_lib.to_string_lossy().to_string(),
            active_device_id: active_id,
            qq_music_root: qq_dir.to_string_lossy().to_string(),
            netease_music_root: netease_dir.to_string_lossy().to_string(),
            audio_quality: "medium".to_string(),
            max_concurrent_tasks: 3,
            playlist_write_mode: "both".to_string(),
        }
    }

    /// 枚举当前所有可用目标设备：
    /// 1. 扫描 `/Volumes/*` 自动发现所有已挂载的 Sony Walkman 或含 `MUSIC` 目录的移动音频设备；
    /// 2. 始终保留 `.dev/walkman` 虚拟沙盒设备，方便离线演练同步与播放列表；
    /// 3. 若当前 `active_device_id` 是自定义目录（`custom:...`），一并列出。
    pub fn list_devices(
        ws: &WorkspaceConfig,
        virtual_device_path: &Path,
    ) -> ListDevicesResponse {
        let mut devices: Vec<DeviceTarget> = Vec::new();

        // 1. 扫描 /Volumes 下已挂载外部卷
        let volumes = Path::new("/Volumes");
        if let Ok(entries) = fs::read_dir(volumes) {
            for entry in entries.flatten() {
                let path = entry.path();
                // 跳过系统主盘符号链接（如 Macintosh HD -> /）
                let Ok(meta) = fs::symlink_metadata(&path) else {
                    continue;
                };
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    continue;
                }
                if Self::is_walkman_volume(&path) || Self::has_music_dir(&path) {
                    if let Some(target) = Self::inspect_device_target(
                        &format!("real:{}", path.to_string_lossy()),
                        "real",
                        &path,
                    ) {
                        devices.push(target);
                    }
                }
            }
        }

        // 若 /Volumes/WALKMAN 未连接，也保留一个离线占位项提示可插入真机
        if !devices.iter().any(|d| d.root_path == "/Volumes/WALKMAN") {
            devices.push(DeviceTarget {
                id: "real:/Volumes/WALKMAN".to_string(),
                name: "Sony Walkman (未挂载)".to_string(),
                kind: "real".to_string(),
                root_path: "/Volumes/WALKMAN".to_string(),
                model: "NW-WS410 Series".to_string(),
                firmware: String::new(),
                connected: false,
                total_bytes: 0,
                used_bytes: 0,
                free_bytes: 0,
                max_full_percent: 90,
            });
        }

        // 2. 虚拟测试设备（如不存在则自动初始化基础目录）
        let _ = fs::create_dir_all(virtual_device_path.join("MUSIC"));
        let _ = fs::create_dir_all(virtual_device_path.join("Playlists"));
        if let Some(mut vdev) = Self::inspect_device_target(
            &format!("virtual:{}", virtual_device_path.to_string_lossy()),
            "virtual",
            virtual_device_path,
        ) {
            vdev.name = "虚拟 Walkman 沙盒 (.dev/walkman)".to_string();
            vdev.model = "Virtual Sandbox".to_string();
            devices.push(vdev);
        }

        // 3. 自定义路径设备
        if let Some(custom_path) = ws.active_device_id.strip_prefix("custom:") {
            let p = Path::new(custom_path);
            if !devices.iter().any(|d| d.id == ws.active_device_id) {
                if let Some(mut cdev) = Self::inspect_device_target(&ws.active_device_id, "custom", p) {
                    cdev.name = format!(
                        "自定义目录 ({})",
                        p.file_name().and_then(|s| s.to_str()).unwrap_or(custom_path)
                    );
                    devices.push(cdev);
                }
            }
        }

        // 确保真实已连接的 Walkman 排在第一位
        devices.sort_by_key(|d| match (d.kind.as_str(), d.connected) {
            ("real", true) => 0,
            ("custom", true) => 1,
            ("virtual", true) => 2,
            _ => 3,
        });

        ListDevicesResponse {
            devices,
            active_device_id: ws.active_device_id.clone(),
        }
    }

    pub fn is_walkman_volume(path: &Path) -> bool {
        path.join("default-capability.xml").is_file() || path.join("DEVICON.FIL").is_file()
    }

    fn has_music_dir(path: &Path) -> bool {
        path.join("MUSIC").is_dir() || path.join("Music").is_dir()
    }

    pub fn resolve_active_device_path(ws: &WorkspaceConfig) -> Result<PathBuf, String> {
        let raw = ws
            .active_device_id
            .split_once(':')
            .map(|(_, p)| p)
            .unwrap_or(&ws.active_device_id);
        if raw.is_empty() {
            return Err("尚未选择目标设备".to_string());
        }
        let path = PathBuf::from(raw);
        let meta = fs::symlink_metadata(&path)
            .map_err(|_| format!("设备目录未连接或不存在: {}", path.display()))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err("设备根目录无效或为符号链接".to_string());
        }
        fs::canonicalize(&path).map_err(|e| format!("解析设备路径失败: {e}"))
    }

    pub fn find_music_dir(device_root: &Path) -> Result<PathBuf, String> {
        for name in ["MUSIC", "Music"] {
            let candidate = device_root.join(name);
            if let Ok(meta) = fs::symlink_metadata(&candidate) {
                if meta.is_dir() && !meta.file_type().is_symlink() {
                    return Ok(candidate);
                }
            }
        }
        Err(format!("设备 {} 中缺少 MUSIC 目录", device_root.display()))
    }

    pub fn find_playlists_dir(device_root: &Path) -> Option<PathBuf> {
        for name in ["Playlists", "PLAYLIST", "PLAYLISTS"] {
            let candidate = device_root.join(name);
            if let Ok(meta) = fs::symlink_metadata(&candidate) {
                if meta.is_dir() && !meta.file_type().is_symlink() {
                    return Some(candidate);
                }
            }
        }
        None
    }

    fn inspect_device_target(id: &str, kind: &str, path: &Path) -> Option<DeviceTarget> {
        let Ok(meta) = fs::symlink_metadata(path) else {
            return None;
        };
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return None;
        }
        let connected = Self::has_music_dir(path);
        let (mut model, mut firmware, mut max_full) =
            (String::new(), String::new(), 90u32);

        // 解析 Sony default-capability.xml 提取型号、固件版本与最大建议水位
        let cap_file = path.join("default-capability.xml");
        if let Ok(xml) = fs::read_to_string(&cap_file) {
            if let Some(m) = Self::extract_xml_tag(&xml, "marketingname")
                .or_else(|| Self::extract_xml_tag(&xml, "model"))
            {
                model = m;
            }
            if let Some(fw) = Self::extract_xml_tag(&xml, "firmwareversion") {
                firmware = fw;
            }
            if let Some(mf) = Self::extract_xml_tag(&xml, "max-full")
                .and_then(|v| v.trim().parse::<u32>().ok())
            {
                max_full = mf;
            }
        }

        let (total_bytes, used_bytes, free_bytes) = if kind == "virtual" {
            // 虚拟设备模拟 4GB Walkman 容量，已用按实际文件总和计算
            let used = Self::dir_size_bytes(path);
            let total: u64 = 4 * 1024 * 1024 * 1024;
            (total, used, total.saturating_sub(used))
        } else {
            Self::stat_volume_space(path)
        };

        let vol_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("WALKMAN");
        let display_name = if !model.is_empty() {
            format!("{model} ({vol_name})")
        } else {
            vol_name.to_string()
        };

        Some(DeviceTarget {
            id: id.to_string(),
            name: display_name,
            kind: kind.to_string(),
            root_path: path.to_string_lossy().to_string(),
            model,
            firmware,
            connected,
            total_bytes,
            used_bytes,
            free_bytes,
            max_full_percent: max_full,
        })
    }

    fn extract_xml_tag(xml: &str, tag: &str) -> Option<String> {
        let open = format!("<{tag}>");
        let close = format!("</{tag}>");
        let start = xml.find(&open)? + open.len();
        let end = xml[start..].find(&close)? + start;
        Some(xml[start..end].trim().to_string())
    }

    fn dir_size_bytes(path: &Path) -> u64 {
        let mut total = 0u64;
        if let Ok(entries) = fs::read_dir(path) {
            for e in entries.flatten() {
                if let Ok(m) = e.metadata() {
                    if m.is_dir() {
                        total += Self::dir_size_bytes(&e.path());
                    } else {
                        total += m.len();
                    }
                }
            }
        }
        total
    }

    fn stat_volume_space(path: &Path) -> (u64, u64, u64) {
        let Ok(out) = Command::new("df").arg("-k").arg(path).output() else {
            return (0, 0, 0);
        };
        if !out.status.success() {
            return (0, 0, 0);
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let Some(line) = text.lines().nth(1) else {
            return (0, 0, 0);
        };
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 4 {
            return (0, 0, 0);
        }
        let total_kb = cols[1].parse::<u64>().unwrap_or(0);
        let used_kb = cols[2].parse::<u64>().unwrap_or(0);
        let avail_kb = cols[3].parse::<u64>().unwrap_or(0);
        (total_kb * 1024, used_kb * 1024, avail_kb * 1024)
    }

    /// 扫描本地 MP3 工作区（包含文件夹、MP3 列表与 `.playlists` 下的本地播放列表草稿）
    pub fn scan_library(library_root: &str) -> Result<LibrarySnapshot, String> {
        let root_path = Path::new(library_root);
        if !root_path.exists() {
            fs::create_dir_all(root_path)
                .map_err(|e| format!("无法创建本地工作区目录 {library_root}: {e}"))?;
        }
        let canonical = fs::canonicalize(root_path)
            .map_err(|e| format!("本地工作区路径无效 {library_root}: {e}"))?;
        if canonical.starts_with("/Volumes/") {
            return Err("安全限制：本地工作区不能指向 /Volumes 挂载卷".to_string());
        }

        let (folders, files, _) = Self::walk_media_tree(&canonical, &["mp3"], false)?;

        // 本地播放列表草稿统一存放在工作区 `.playlists/*.m3u`（或根目录 `*.m3u`）
        let mut playlists = Vec::new();
        let draft_dir = canonical.join(".playlists");
        if draft_dir.is_dir() {
            playlists.extend(Self::scan_playlists_in_dir(&draft_dir, "local")?);
        }
        playlists.extend(Self::scan_playlists_top_level(&canonical, "local")?);
        playlists.sort_by(|a, b| a.name.cmp(&b.name));
        playlists.dedup_by(|a, b| a.file_name == b.file_name);

        Ok(LibrarySnapshot {
            root_path: canonical.to_string_lossy().to_string(),
            folders,
            files,
            playlists,
        })
    }

    /// 扫描当前激活的 Walkman 设备（包含 MUSIC 音频、Playlists 与 MUSIC 根目录播放列表、残留垃圾文件）
    pub fn scan_device(ws: &WorkspaceConfig, virtual_device_path: &Path) -> Result<DeviceSnapshot, String> {
        let list = Self::list_devices(ws, virtual_device_path);
        let target = list
            .devices
            .into_iter()
            .find(|d| d.id == ws.active_device_id)
            .unwrap_or_else(|| DeviceTarget {
                id: ws.active_device_id.clone(),
                name: "未连接设备".to_string(),
                connected: false,
                ..Default::default()
            });

        if !target.connected {
            return Ok(DeviceSnapshot {
                target,
                music_folders: Vec::new(),
                music_files: Vec::new(),
                playlists: Vec::new(),
                junk_files: Vec::new(),
            });
        }

        let dev_root = PathBuf::from(&target.root_path);
        let music_dir = Self::find_music_dir(&dev_root)?;
        let (music_folders, music_files, mut junk_files) =
            Self::walk_media_tree(&music_dir, &["mp3", "m4a", "wav", "wma"], true)?;

        // 扫描根目录与 Playlists 下的残留 ._* 文件
        if let Ok(root_entries) = fs::read_dir(&dev_root) {
            for e in root_entries.flatten() {
                let fname = e.file_name().to_string_lossy().to_string();
                if fname.starts_with("._") {
                    if let Ok(m) = e.metadata() {
                        if m.is_file() {
                            junk_files.push(JunkEntry {
                                path: fname,
                                kind: "apple_double".to_string(),
                                size: m.len(),
                            });
                        }
                    }
                }
            }
        }

        let mut playlists = Self::scan_playlists_top_level(&music_dir, "device_music")?;
        if let Some(pl_dir) = Self::find_playlists_dir(&dev_root) {
            playlists.extend(Self::scan_playlists_in_dir(&pl_dir, "device_playlists")?);
        }
        playlists.sort_by(|a, b| a.name.cmp(&b.name));

        Ok(DeviceSnapshot {
            target,
            music_folders,
            music_files,
            playlists,
            junk_files,
        })
    }

    fn walk_media_tree(
        base: &Path,
        allowed_exts: &[&str],
        collect_junk: bool,
    ) -> Result<(Vec<String>, Vec<AudioEntry>, Vec<JunkEntry>), String> {
        let mut folders = BTreeSet::new();
        let mut files = Vec::new();
        let mut junk = Vec::new();
        let mut visited = 0usize;

        fn visit(
            base: &Path,
            current: &Path,
            rel_prefix: &str,
            depth: usize,
            allowed_exts: &[&str],
            collect_junk: bool,
            visited: &mut usize,
            folders: &mut BTreeSet<String>,
            files: &mut Vec<AudioEntry>,
            junk: &mut Vec<JunkEntry>,
        ) -> Result<(), String> {
            if depth > 8 {
                return Ok(());
            }
            let entries = fs::read_dir(current)
                .map_err(|e| format!("读取目录失败 {}: {e}", current.display()))?;
            for entry in entries.flatten() {
                *visited += 1;
                if *visited > MAX_SCAN_ENTRIES {
                    return Err("目录条目超过 6000 上限，已停止扫描".to_string());
                }
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                if ft.is_symlink() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                let rel = if rel_prefix.is_empty() {
                    name.clone()
                } else {
                    format!("{rel_prefix}/{name}")
                };

                if name.starts_with('.') {
                    if collect_junk && ft.is_file() && (name.starts_with("._") || name.ends_with(".partial")) {
                        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                        junk.push(JunkEntry {
                            path: format!("MUSIC/{rel}"),
                            kind: if name.starts_with("._") {
                                "apple_double".to_string()
                            } else {
                                "temp_partial".to_string()
                            },
                            size,
                        });
                    }
                    continue;
                }

                if ft.is_dir() {
                    folders.insert(rel.clone());
                    let _ = base;
                    visit(
                        base,
                        &entry.path(),
                        &rel,
                        depth + 1,
                        allowed_exts,
                        collect_junk,
                        visited,
                        folders,
                        files,
                        junk,
                    )?;
                } else if ft.is_file() {
                    if collect_junk && (name.ends_with(".tmp") || name.ends_with(".partial")) {
                        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                        junk.push(JunkEntry {
                            path: format!("MUSIC/{rel}"),
                            kind: "temp_partial".to_string(),
                            size,
                        });
                        continue;
                    }
                    let ext = entry
                        .path()
                        .extension()
                        .and_then(|s| s.to_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    if allowed_exts.contains(&ext.as_str()) {
                        let meta = entry.metadata().map_err(|e| e.to_string())?;
                        let modified_ms = meta
                            .modified()
                            .ok()
                            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                            .map(|d| d.as_millis() as i64)
                            .unwrap_or(0);
                        files.push(AudioEntry {
                            path: rel,
                            name,
                            folder: rel_prefix.to_string(),
                            size: meta.len(),
                            modified_ms,
                            duration_sec: 0.0,
                        });
                    }
                }
            }
            Ok(())
        }

        visit(
            base,
            base,
            "",
            0,
            allowed_exts,
            collect_junk,
            &mut visited,
            &mut folders,
            &mut files,
            &mut junk,
        )?;

        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok((folders.into_iter().collect(), files, junk))
    }

    fn scan_playlists_top_level(dir: &Path, location: &str) -> Result<Vec<PlaylistSummary>, String> {
        let mut list = Vec::new();
        let Ok(entries) = fs::read_dir(dir) else {
            return Ok(list);
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_file() || ft.is_symlink() {
                continue;
            }
            let file_name = entry.file_name().to_string_lossy().to_string();
            if file_name.starts_with('.') {
                continue;
            }
            let ext = Path::new(&file_name)
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if ext != "m3u" && ext != "m3u8" {
                continue;
            }
            let meta = entry.metadata().map_err(|e| e.to_string())?;
            let content = fs::read_to_string(entry.path()).unwrap_or_default();
            let track_count = Self::parse_m3u_entries(&content).len() as u32;
            let stem = Path::new(&file_name)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(&file_name)
                .to_string();
            list.push(PlaylistSummary {
                name: stem,
                file_name: file_name.clone(),
                location: location.to_string(),
                relative_path: file_name,
                track_count,
                size_bytes: meta.len(),
            });
        }
        Ok(list)
    }

    fn scan_playlists_in_dir(dir: &Path, location: &str) -> Result<Vec<PlaylistSummary>, String> {
        Self::scan_playlists_top_level(dir, location)
    }

    /// 解析 M3U / M3U8 文本为曲目数组（自动归一化反斜杠与 `../MUSIC/` 前缀）
    pub fn parse_m3u_entries(content: &str) -> Vec<(String, String, i32)> {
        let cleaned = content.trim_start_matches('\u{feff}');
        let mut result = Vec::new();
        let mut pending_info: Option<(i32, String)> = None;

        for raw in cleaned.lines() {
            let line = raw.trim();
            if line.is_empty() || line.eq_ignore_ascii_case("#EXTM3U") {
                continue;
            }
            if let Some(rest) = line.strip_prefix("#EXTINF:") {
                if let Some((dur_str, title)) = rest.split_once(',') {
                    let dur = dur_str.trim().parse::<i32>().unwrap_or(-1);
                    pending_info = Some((dur, title.trim().to_string()));
                }
                continue;
            }
            if line.starts_with('#') {
                continue;
            }
            let mut normalized = line.replace('\\', "/");
            while let Some(stripped) = normalized.strip_prefix("./") {
                normalized = stripped.to_string();
            }
            if let Some(stripped) = normalized
                .strip_prefix("../MUSIC/")
                .or_else(|| normalized.strip_prefix("../Music/"))
                .or_else(|| normalized.strip_prefix("MUSIC/"))
                .or_else(|| normalized.strip_prefix("Music/"))
            {
                normalized = stripped.to_string();
            }
            let fallback_title = Path::new(&normalized)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(&normalized)
                .to_string();
            let (dur, title) = pending_info.take().unwrap_or((-1, fallback_title));
            result.push((normalized, title, dur));
        }
        result
    }

    /// 序列化 M3U 播放列表（UTF-8 LF，Sony NW-WS410 实机兼容 `.m3u`）
    /// `for_playlists_folder = true` 时自动冠以 `../MUSIC/` 相对前缀；在 `MUSIC/` 根目录时直接使用相对路径。
    pub fn format_m3u(tracks: &[PlaylistTrack], for_playlists_folder: bool) -> String {
        let mut lines = vec!["#EXTM3U".to_string()];
        for t in tracks {
            let clean_path = t.path.replace('\\', "/").trim_start_matches('/').to_string();
            if clean_path.is_empty() {
                continue;
            }
            let title = if t.title.trim().is_empty() {
                Path::new(&clean_path)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&clean_path)
                    .to_string()
            } else {
                t.title.trim().to_string()
            };
            let dur = if t.duration_sec > 0 { t.duration_sec } else { -1 };
            lines.push(format!("#EXTINF:{dur},{title}"));
            if for_playlists_folder {
                lines.push(format!("../MUSIC/{clean_path}"));
            } else {
                lines.push(clean_path);
            }
        }
        lines.push(String::new());
        lines.join("\n")
    }

    /// 读取单个播放列表详情并校验每首曲目在本地工作区与当前设备上的存在性
    pub fn get_playlist(
        ws: &WorkspaceConfig,
        req: &GetPlaylistRequest,
    ) -> Result<PlaylistDocument, String> {
        Self::validate_relative_path(&req.relative_path)?;
        let lib_root = Path::new(&ws.library_root);
        let dev_music = Self::resolve_active_device_path(ws)
            .ok()
            .and_then(|r| Self::find_music_dir(&r).ok());

        let file_path = match req.location.as_str() {
            "local" => {
                let draft = lib_root.join(".playlists").join(&req.relative_path);
                if draft.is_file() {
                    draft
                } else {
                    lib_root.join(&req.relative_path)
                }
            }
            "device_music" => {
                let dev_root = Self::resolve_active_device_path(ws)?;
                Self::find_music_dir(&dev_root)?.join(&req.relative_path)
            }
            "device_playlists" => {
                let dev_root = Self::resolve_active_device_path(ws)?;
                Self::find_playlists_dir(&dev_root)
                    .ok_or_else(|| "设备上没有 Playlists 目录".to_string())?
                    .join(&req.relative_path)
            }
            _ => return Err("未知播放列表位置".to_string()),
        };

        let content = fs::read_to_string(&file_path)
            .map_err(|e| format!("读取播放列表失败 {}: {e}", file_path.display()))?;
        let raw_entries = Self::parse_m3u_entries(&content);
        let tracks = raw_entries
            .into_iter()
            .map(|(path, title, duration_sec)| {
                let exists_locally = Self::validate_relative_path(&path).is_ok()
                    && lib_root.join(&path).is_file();
                let exists_on_device = dev_music
                    .as_ref()
                    .map(|m| Self::validate_relative_path(&path).is_ok() && m.join(&path).is_file())
                    .unwrap_or(false);
                PlaylistTrack {
                    path,
                    title,
                    duration_sec,
                    exists_locally,
                    exists_on_device,
                }
            })
            .collect();

        let name = Path::new(&req.relative_path)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&req.relative_path)
            .to_string();

        Ok(PlaylistDocument {
            name,
            location: req.location.clone(),
            relative_path: req.relative_path.clone(),
            tracks,
        })
    }

    /// 保存播放列表到本地工作区 `.playlists/<name>.m3u`，并在 `sync_to_device=true` 时同步写入当前设备
    pub fn save_playlist(
        ws: &WorkspaceConfig,
        req: &SavePlaylistRequest,
    ) -> Result<PlaylistDocument, String> {
        let safe_stem = AudioProcessor::sanitize_filename(req.name.trim());
        if safe_stem.is_empty() {
            return Err("播放列表名称不能为空".to_string());
        }
        let file_name = format!("{safe_stem}.m3u");
        let lib_root = Path::new(&ws.library_root);
        let draft_dir = lib_root.join(".playlists");
        fs::create_dir_all(&draft_dir)
            .map_err(|e| format!("创建本地播放列表目录失败: {e}"))?;

        for t in &req.tracks {
            Self::validate_relative_path(&t.path)?;
        }

        let music_m3u = Self::format_m3u(&req.tracks, false);
        let local_file = draft_dir.join(&file_name);
        Self::atomic_write_text(&local_file, &music_m3u)?;

        if req.sync_to_device {
            let dev_root = Self::resolve_active_device_path(ws)?;
            let music_dir = Self::find_music_dir(&dev_root)?;
            let mode = ws.playlist_write_mode.as_str();
            if mode != "playlists_dir" {
                // 写入 MUSIC/<name>.m3u（NW-WS410 直接识别度最高）
                let dev_music_file = music_dir.join(&file_name);
                Self::atomic_write_text(&dev_music_file, &music_m3u)?;
                Self::cleanup_apple_double(&dev_music_file);
            }
            if mode == "both" || mode == "playlists_dir" {
                let pl_dir = Self::find_playlists_dir(&dev_root)
                    .unwrap_or_else(|| dev_root.join("Playlists"));
                fs::create_dir_all(&pl_dir).map_err(|e| e.to_string())?;
                let pl_m3u = Self::format_m3u(&req.tracks, true);
                let dev_pl_file = pl_dir.join(&file_name);
                Self::atomic_write_text(&dev_pl_file, &pl_m3u)?;
                Self::cleanup_apple_double(&dev_pl_file);
            }
        }

        Self::get_playlist(
            ws,
            &GetPlaylistRequest {
                location: "local".to_string(),
                relative_path: file_name,
            },
        )
    }

    pub fn delete_local_playlist(
        ws: &WorkspaceConfig,
        req: &GetPlaylistRequest,
    ) -> Result<SyncItemOutcome, String> {
        Self::validate_relative_path(&req.relative_path)?;
        let lib_root = Path::new(&ws.library_root);
        let draft = lib_root.join(".playlists").join(&req.relative_path);
        let target = if draft.is_file() {
            draft
        } else {
            lib_root.join(&req.relative_path)
        };
        if target.is_file() {
            fs::remove_file(&target).map_err(|e| format!("删除播放列表失败: {e}"))?;
        }
        Ok(SyncItemOutcome {
            action: "delete_local_playlist".to_string(),
            path: req.relative_path.clone(),
            success: true,
            error: String::new(),
        })
    }

    /// 执行批量拷贝计划（顺序写入，保护慢速 FAT32 USB 闪存，先写临时文件再校验字节数原子重命名）。
    /// 左右目录只是拷贝关系：复制不会改本地原件，删除只删设备上点名的那一个文件。
    pub fn execute_sync<F>(
        ws: &WorkspaceConfig,
        actions: &[SyncActionItem],
        mut on_progress: F,
    ) -> Result<SyncExecuteResponse, String>
    where
        F: FnMut(u32, u32, &str, &str, u64, u64),
    {
        let dev_root = Self::resolve_active_device_path(ws)?;
        let music_dir = Self::find_music_dir(&dev_root)?;
        let lib_root = fs::canonicalize(&ws.library_root)
            .map_err(|e| format!("本地工作区不可访问: {e}"))?;
        if lib_root.starts_with("/Volumes/") {
            return Err("本地工作区不能指向外部挂载卷".to_string());
        }

        let total = actions.len() as u32;
        // 进度只统计真正要写入的字节。替换动作的 size_delta 是净增减，不能拿来当进度分母。
        let planned_bytes: Vec<u64> = actions
            .iter()
            .map(|item| Self::planned_copy_bytes(&lib_root, item))
            .collect();
        let bytes_total: u64 = planned_bytes.iter().copied().sum();
        let mut bytes_done: u64 = 0;
        let mut succeeded = 0u32;
        let mut failed = 0u32;
        let mut outcomes = Vec::with_capacity(actions.len());

        for (idx, item) in actions.iter().enumerate() {
            let item_bytes = planned_bytes[idx];
            on_progress(
                idx as u32 + 1,
                total,
                &item.action,
                &item.path,
                bytes_done,
                bytes_total,
            );
            let current = idx as u32 + 1;
            let res = match item.action.as_str() {
                "copy_music" => Self::copy_track_to_device(
                    &lib_root,
                    &music_dir,
                    &item.path,
                    false,
                    &mut |written| {
                        on_progress(
                            current,
                            total,
                            &item.action,
                            &item.path,
                            bytes_done.saturating_add(written).min(bytes_total),
                            bytes_total,
                        );
                    },
                ),
                "replace_music" => Self::copy_track_to_device(
                    &lib_root,
                    &music_dir,
                    &item.path,
                    true,
                    &mut |written| {
                        on_progress(
                            current,
                            total,
                            &item.action,
                            &item.path,
                            bytes_done.saturating_add(written).min(bytes_total),
                            bytes_total,
                        );
                    },
                ),
                "remove_music" => Self::remove_file_in_dir(&music_dir, &item.path, &["mp3", "m4a", "wav", "wma"]),
                "remove_device_folder" => Self::remove_device_folder(&music_dir, &item.path),
                "remove_playlist" => Self::remove_device_playlist(&dev_root, &music_dir, &item.path),
                "sync_playlist" => {
                    let stem = Path::new(&item.path)
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or(&item.path);
                    let doc = Self::get_playlist(
                        ws,
                        &GetPlaylistRequest {
                            location: "local".to_string(),
                            relative_path: item.path.clone(),
                        },
                    )?;
                    Self::save_playlist(
                        ws,
                        &SavePlaylistRequest {
                            name: stem.to_string(),
                            tracks: doc.tracks,
                            sync_to_device: true,
                        },
                    )
                    .map(|_| ())
                }
                "clean_junk" => Self::remove_junk_file(&dev_root, &item.path),
                other => Err(format!("不支持的同步动作: {other}")),
            };

            match res {
                Ok(()) => {
                    succeeded += 1;
                    bytes_done = bytes_done.saturating_add(item_bytes);
                    outcomes.push(SyncItemOutcome {
                        action: item.action.clone(),
                        path: item.path.clone(),
                        success: true,
                        error: String::new(),
                    });
                }
                Err(err) => {
                    failed += 1;
                    // 失败项不再计入已完成字节，避免进度条在出错时假装写完。
                    outcomes.push(SyncItemOutcome {
                        action: item.action.clone(),
                        path: item.path.clone(),
                        success: false,
                        error: err,
                    });
                }
            }
        }

        on_progress(total, total, "done", "", bytes_done, bytes_total);

        Ok(SyncExecuteResponse {
            total,
            succeeded,
            failed,
            outcomes,
        })
    }

    fn copy_track_to_device<F>(
        lib_root: &Path,
        music_dir: &Path,
        rel_path: &str,
        allow_overwrite: bool,
        on_bytes: &mut F,
    ) -> Result<(), String>
    where
        F: FnMut(u64),
    {
        let src = Self::safe_join_existing_file(lib_root, rel_path, &["mp3"])?;
        let dst = Self::safe_join_target_file(music_dir, rel_path)?;
        if dst.exists() && !allow_overwrite {
            return Err("设备上已存在同名文件（未开启替换）".to_string());
        }
        let src_size = fs::metadata(&src).map_err(|e| e.to_string())?.len();
        // FAT32 单文件最大 4GiB - 1
        if src_size >= 4 * 1024 * 1024 * 1024 - 1 {
            return Err("文件超过 FAT32 4GB 单文件上限，请先使用音频切分器分段".to_string());
        }

        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建设备子目录失败: {e}"))?;
        }
        let file_name = dst
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("track.mp3");
        let tmp = dst.with_file_name(format!(".{file_name}.{}.partial", std::process::id()));

        let copy_res = (|| -> Result<(), String> {
            let mut reader = File::open(&src).map_err(|e| format!("打开本地音频失败: {e}"))?;
            let mut writer = File::create(&tmp).map_err(|e| format!("写入设备临时文件失败（可能空间不足）: {e}"))?;
            let mut buf = vec![0u8; 256 * 1024];
            let mut written: u64 = 0;
            let mut since_report: u64 = 0;
            loop {
                let n = reader.read(&mut buf).map_err(|e| format!("读取源文件失败: {e}"))?;
                if n == 0 {
                    break;
                }
                writer
                    .write_all(&buf[..n])
                    .map_err(|e| format!("写入设备失败: {e}"))?;
                written = written.saturating_add(n as u64);
                since_report = since_report.saturating_add(n as u64);
                // 大约每 1MB 报一次，避免慢速 U 盘拷贝时进度条长时间不动。
                if since_report >= 1024 * 1024 {
                    on_bytes(written);
                    since_report = 0;
                }
            }
            on_bytes(written);
            writer.sync_all().map_err(|e| format!("刷盘同步失败: {e}"))?;
            drop(writer);

            let written_size = fs::metadata(&tmp).map_err(|e| e.to_string())?.len();
            if written_size != src_size {
                return Err(format!("写入后大小校验不匹配 ({written_size} != {src_size})"));
            }
            fs::rename(&tmp, &dst).map_err(|e| format!("重命名目标文件失败: {e}"))?;
            Self::cleanup_apple_double(&dst);
            Ok(())
        })();

        if copy_res.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        copy_res
    }

    /// 拷贝/覆盖才有可测量的写入字节；删除不计入，避免进度条把瞬时删除伪装成大文件拷贝。
    fn planned_copy_bytes(lib_root: &Path, item: &SyncActionItem) -> u64 {
        match item.action.as_str() {
            "copy_music" | "replace_music" => Self::safe_join_existing_file(lib_root, &item.path, &["mp3"])
                .ok()
                .and_then(|path| fs::metadata(path).ok())
                .map(|meta| meta.len())
                .unwrap_or(0),
            _ => 0,
        }
    }

    fn is_deletable_device_name(name: &str) -> bool {
        let lower = name.to_ascii_lowercase();
        name.starts_with("._")
            || lower == ".ds_store"
            || lower == "thumbs.db"
            || lower == "desktop.ini"
            || lower.ends_with(".tmp")
            || lower.ends_with(".partial")
            || lower.ends_with(".mp3")
            || lower.ends_with(".m4a")
            || lower.ends_with(".wav")
            || lower.ends_with(".wma")
            || lower.ends_with(".m3u")
            || lower.ends_with(".m3u8")
    }

    /// 只删除设备音乐目录里的这一个文件夹。不读本地库，也不按相对路径去做目录对齐。
    fn remove_device_folder(music_dir: &Path, rel_folder: &str) -> Result<(), String> {
        Self::validate_relative_path(rel_folder)?;
        let music_canon = fs::canonicalize(music_dir).map_err(|e| format!("设备音乐目录不可用: {e}"))?;
        let joined = music_canon.join(rel_folder);
        let folder_canon = fs::canonicalize(&joined)
            .map_err(|_| format!("设备上没有这个文件夹: {rel_folder}"))?;
        if folder_canon == music_canon || !folder_canon.starts_with(&music_canon) {
            return Err("不能删除设备音乐根目录".to_string());
        }
        let meta = fs::symlink_metadata(&folder_canon).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err("目标不是普通文件夹".to_string());
        }

        let mut files = Vec::new();
        let mut dirs = Vec::new();
        let mut blocked = Vec::new();
        Self::collect_device_folder(&folder_canon, 0, &mut files, &mut dirs, &mut blocked)?;
        if !blocked.is_empty() {
            let sample = blocked.into_iter().take(3).collect::<Vec<_>>().join("、");
            return Err(format!("文件夹里有未识别的文件，已停止，没有删除任何内容：{sample}"));
        }

        for file in &files {
            fs::remove_file(file).map_err(|e| format!("删除失败 {}: {e}", file.display()))?;
            Self::cleanup_apple_double(file);
        }
        dirs.sort_by_key(|path| std::cmp::Reverse(path.components().count()));
        for dir in &dirs {
            let _ = fs::remove_dir(dir);
        }
        if folder_canon.exists() {
            return Err("文件已删除，但文件夹里仍有内容，没有移除文件夹本身".to_string());
        }
        Ok(())
    }

    fn collect_device_folder(
        dir: &Path,
        depth: usize,
        files: &mut Vec<PathBuf>,
        dirs: &mut Vec<PathBuf>,
        blocked: &mut Vec<String>,
    ) -> Result<(), String> {
        if depth > 8 {
            return Err("设备文件夹层级超过 8 层，已停止".to_string());
        }
        dirs.push(dir.to_path_buf());
        let entries = fs::read_dir(dir).map_err(|e| format!("读取文件夹失败 {}: {e}", dir.display()))?;
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
            if meta.file_type().is_symlink() {
                blocked.push(name);
                continue;
            }
            if meta.is_dir() {
                Self::collect_device_folder(&path, depth + 1, files, dirs, blocked)?;
            } else if meta.is_file() {
                if Self::is_deletable_device_name(&name) {
                    files.push(path);
                } else {
                    blocked.push(name);
                }
            }
        }
        Ok(())
    }

    fn remove_file_in_dir(base: &Path, rel_path: &str, exts: &[&str]) -> Result<(), String> {
        let target = Self::safe_join_existing_file(base, rel_path, exts)?;
        fs::remove_file(&target).map_err(|e| format!("删除设备文件失败: {e}"))?;
        Self::cleanup_apple_double(&target);
        Ok(())
    }

    fn remove_device_playlist(dev_root: &Path, music_dir: &Path, rel_path: &str) -> Result<(), String> {
        Self::validate_relative_path(rel_path)?;
        let mut removed = false;
        let p1 = music_dir.join(rel_path);
        if p1.is_file() {
            fs::remove_file(&p1).map_err(|e| e.to_string())?;
            Self::cleanup_apple_double(&p1);
            removed = true;
        }
        if let Some(pl_dir) = Self::find_playlists_dir(dev_root) {
            let p2 = pl_dir.join(rel_path);
            if p2.is_file() {
                fs::remove_file(&p2).map_err(|e| e.to_string())?;
                Self::cleanup_apple_double(&p2);
                removed = true;
            }
        }
        if !removed {
            return Err("设备上未找到该播放列表文件".to_string());
        }
        Ok(())
    }

    fn remove_junk_file(dev_root: &Path, junk_rel: &str) -> Result<(), String> {
        if junk_rel.contains("..") || junk_rel.starts_with('/') || junk_rel.contains('\\') {
            return Err("非法的清理路径".to_string());
        }
        let target = dev_root.join(junk_rel);
        let fname = target.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if !fname.starts_with("._") && !fname.ends_with(".tmp") && !fname.ends_with(".partial") {
            return Err("仅允许清理 ._* 资源分叉或 .tmp/.partial 临时残留文件".to_string());
        }
        let meta = fs::symlink_metadata(&target).map_err(|_| "残留文件已不存在".to_string())?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err("目标不是普通文件".to_string());
        }
        fs::remove_file(&target).map_err(|e| format!("清理失败: {e}"))
    }

    /// 清理 macOS 在 FAT32 上附带生成的 `._filename` 资源分叉文件
    fn cleanup_apple_double(file_path: &Path) {
        if let (Some(parent), Some(fname)) = (file_path.parent(), file_path.file_name().and_then(|s| s.to_str())) {
            let dot_underscore = parent.join(format!(".__{fname}").replacen(".__", "._", 1));
            if dot_underscore.is_file() {
                let _ = fs::remove_file(dot_underscore);
            }
        }
    }

    /// 扫描外部音频来源目录（如 QQ 音乐 `.ogg`、网易云 `.mp3/.flac`）并对比本地工作区是否已导入
    pub fn scan_external_source(
        root_path: &str,
        library_root: &str,
    ) -> Result<ScanExternalSourceResponse, String> {
        let dir = Path::new(root_path);
        if !dir.is_dir() {
            return Ok(ScanExternalSourceResponse {
                root_path: root_path.to_string(),
                exists: false,
                files: Vec::new(),
            });
        }

        // 收集本地工作区已存在的文件词干（stem），用于标识“已导入”
        let mut existing_stems = BTreeSet::new();
        if let Ok(lib) = Self::scan_library(library_root) {
            for f in lib.files {
                if let Some(stem) = Path::new(&f.name).file_stem().and_then(|s| s.to_str()) {
                    existing_stems.insert(stem.to_lowercase());
                }
            }
        }

        let mut files = Vec::new();
        let entries = fs::read_dir(dir).map_err(|e| format!("读取来源目录失败: {e}"))?;
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_file() || ft.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let ext = Path::new(&name)
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let supported = ["ogg", "mp3", "m4a", "flac", "wav", "aac"].contains(&ext.as_str());
            let unprotected = ["qmc0", "qmc3", "qmcflac", "mgg", "mflac", "ncm"].contains(&ext.as_str());
            if !supported && !unprotected {
                continue;
            }
            let meta = entry.metadata().map_err(|e| e.to_string())?;
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let stem = Path::new(&name)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(&name);
            let sanitized_stem = AudioProcessor::sanitize_filename(stem).to_lowercase();
            let already_imported = existing_stems.contains(&stem.to_lowercase())
                || existing_stems.contains(&sanitized_stem);

            files.push(ExternalSourceFile {
                source_path: entry.path().to_string_lossy().to_string(),
                name,
                format: ext.to_uppercase(),
                size: meta.len(),
                modified_ms,
                supported,
                already_imported,
            });
        }

        files.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms).then_with(|| a.name.cmp(&b.name)));
        Ok(ScanExternalSourceResponse {
            root_path: root_path.to_string(),
            exists: true,
            files,
        })
    }

    /// 批量导入外部音频（MP3 直接复制、OGG/M4A/FLAC/WAV 使用 FFmpeg 转为 MP3 放入本地工作区子目录）
    pub fn import_external_files<F>(
        ws: &WorkspaceConfig,
        req: &ImportExternalFilesRequest,
        mut on_progress: F,
    ) -> Result<ImportExternalFilesResponse, String>
    where
        F: FnMut(u32, u32, &str),
    {
        let lib_root = Path::new(&ws.library_root);
        let sub = if req.target_subfolder.trim().is_empty() {
            lib_root.to_path_buf()
        } else {
            let clean_sub = AudioProcessor::sanitize_filename(req.target_subfolder.trim());
            lib_root.join(clean_sub)
        };
        fs::create_dir_all(&sub).map_err(|e| format!("创建目标子目录失败: {e}"))?;

        let quality = match req.bitrate.as_str() {
            "128k" | "low" => "low",
            "320k" | "high" => "high",
            _ => "medium",
        };
        let cfg = AppConfig {
            audio_quality: quality.to_string(),
            max_concurrent_tasks: 2,
            output_directory: sub.to_string_lossy().to_string(),
        };

        let total = req.source_paths.len() as u32;
        let mut succeeded = 0u32;
        let mut failed = 0u32;
        let mut outcomes = Vec::with_capacity(req.source_paths.len());

        for (idx, src_str) in req.source_paths.iter().enumerate() {
            let src = Path::new(src_str);
            let fname = src
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(src_str);
            on_progress(idx as u32 + 1, total, fname);

            if !src.is_file() {
                failed += 1;
                outcomes.push(SyncItemOutcome {
                    action: "import".to_string(),
                    path: fname.to_string(),
                    success: false,
                    error: "源文件不存在".to_string(),
                });
                continue;
            }

            let ext = src
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let stem = src
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("audio");
            let safe_stem = AudioProcessor::sanitize_filename(stem);
            let out_path = sub.join(format!("{safe_stem}.mp3"));

            let res = if ext == "mp3" {
                fs::copy(src, &out_path)
                    .map(|_| ())
                    .map_err(|e| format!("复制 MP3 失败: {e}"))
            } else {
                AudioProcessor::convert_to_mp3(
                    src_str,
                    &out_path.to_string_lossy(),
                    &cfg,
                    None,
                    None,
                    None,
                )
            };

            match res {
                Ok(()) => {
                    succeeded += 1;
                    outcomes.push(SyncItemOutcome {
                        action: "import".to_string(),
                        path: out_path
                            .strip_prefix(lib_root)
                            .unwrap_or(&out_path)
                            .to_string_lossy()
                            .to_string(),
                        success: true,
                        error: String::new(),
                    });
                }
                Err(err) => {
                    failed += 1;
                    outcomes.push(SyncItemOutcome {
                        action: "import".to_string(),
                        path: fname.to_string(),
                        success: false,
                        error: err,
                    });
                }
            }
        }

        Ok(ImportExternalFilesResponse {
            total,
            succeeded,
            failed,
            outcomes,
        })
    }

    pub fn validate_relative_path(rel: &str) -> Result<(), String> {
        if rel.is_empty() || rel.contains('\0') || rel.contains('\\') {
            return Err(format!("无效的相对路径: {rel}"));
        }
        let path = Path::new(rel);
        if path.is_absolute() {
            return Err("禁止使用绝对路径".to_string());
        }
        for comp in path.components() {
            match comp {
                Component::Normal(os) => {
                    let s = os.to_string_lossy();
                    if s.is_empty() || s.starts_with('.') {
                        return Err(format!("路径包含隐藏或非法段: {rel}"));
                    }
                }
                _ => return Err(format!("路径不允许越界段: {rel}")),
            }
        }
        Ok(())
    }

    pub fn safe_join_existing_file(
        base: &Path,
        rel: &str,
        allowed_exts: &[&str],
    ) -> Result<PathBuf, String> {
        Self::validate_relative_path(rel)?;
        let base_canon = fs::canonicalize(base).map_err(|e| format!("根目录不可用: {e}"))?;
        let joined = base_canon.join(rel);
        let ext = joined
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !allowed_exts.contains(&ext.as_str()) {
            return Err(format!("不允许的文件扩展名: .{ext}"));
        }
        let target_canon = fs::canonicalize(&joined).map_err(|_| format!("文件不存在: {rel}"))?;
        if !target_canon.starts_with(&base_canon) || target_canon != joined {
            return Err("检测到越界或符号链接，拒绝访问".to_string());
        }
        let meta = fs::symlink_metadata(&target_canon).map_err(|e| e.to_string())?;
        if !meta.is_file() || meta.file_type().is_symlink() {
            return Err("目标不是普通文件".to_string());
        }
        Ok(target_canon)
    }

    fn safe_join_target_file(base: &Path, rel: &str) -> Result<PathBuf, String> {
        Self::validate_relative_path(rel)?;
        let base_canon = fs::canonicalize(base).map_err(|e| format!("目标根目录不可用: {e}"))?;
        let mut cursor = base_canon.clone();
        let parts: Vec<&str> = rel.split('/').collect();
        for dir_part in &parts[..parts.len().saturating_sub(1)] {
            cursor = cursor.join(dir_part);
            if let Ok(meta) = fs::symlink_metadata(&cursor) {
                if !meta.is_dir() || meta.file_type().is_symlink() {
                    return Err("目标父目录不是普通目录".to_string());
                }
            }
        }
        Ok(base_canon.join(rel))
    }

    fn atomic_write_text(target: &Path, text: &str) -> Result<(), String> {
        let fname = target
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("playlist.m3u");
        let tmp = target.with_file_name(format!(".{fname}.{}.partial", std::process::id()));
        {
            let mut f = File::create(&tmp).map_err(|e| format!("创建临时列表失败: {e}"))?;
            f.write_all(text.as_bytes())
                .map_err(|e| format!("写入列表内容失败: {e}"))?;
            f.sync_all().map_err(|e| format!("刷盘失败: {e}"))?;
        }
        fs::rename(&tmp, target).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("保存播放列表失败: {e}")
        })
    }
}
