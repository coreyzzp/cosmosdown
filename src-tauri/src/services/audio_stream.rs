use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::AppState;
use super::walkman_sync::WalkmanSyncService;

/// 本地回环 Range 音频流服务器（仅绑定 127.0.0.1 随机空闲端口）。
///
/// 职责：为 Tauri 桌面端提供带 HTTP 206 Byte-Range 支持的本地库 / Walkman 设备音频流，
/// 确保 1.67G / 3.3G 超长播客也能瞬时拖动进度条试听并标记切分起点。
pub struct AudioStreamServer;

impl AudioStreamServer {
    pub fn start(state: Arc<AppState>) -> Result<u16, String> {
        let std_listener = std::net::TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("绑定本地音频流端口失败: {e}"))?;
        std_listener
            .set_nonblocking(true)
            .map_err(|e| format!("设置非阻塞监听失败: {e}"))?;
        let port = std_listener
            .local_addr()
            .map_err(|e| format!("读取音频服务端口失败: {e}"))?
            .port();

        tauri::async_runtime::spawn(async move {
            let Ok(listener) = TcpListener::from_std(std_listener) else {
                return;
            };
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    continue;
                };
                let state_clone = Arc::clone(&state);
                tokio::spawn(async move {
                    let _ = Self::handle_connection(&mut socket, &state_clone).await;
                });
            }
        });

        Ok(port)
    }

    async fn handle_connection(
        socket: &mut tokio::net::TcpStream,
        state: &AppState,
    ) -> Result<(), String> {
        let mut req_buf = [0u8; 8192];
        let n = socket
            .read(&mut req_buf)
            .await
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok(());
        }
        let req_text = String::from_utf8_lossy(&req_buf[..n]);
        let mut lines = req_text.lines();
        let first_line = lines.next().unwrap_or("");
        let mut parts = first_line.split_whitespace();
        let method = parts.next().unwrap_or("GET");
        let target = parts.next().unwrap_or("/");

        if method == "OPTIONS" {
            let resp = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Range\r\n\r\n";
            let _ = socket.write_all(resp.as_bytes()).await;
            return Ok(());
        }
        if method != "GET" && method != "HEAD" {
            let _ = socket
                .write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n")
                .await;
            return Ok(());
        }

        let mut range_header: Option<String> = None;
        for line in lines {
            if line.is_empty() {
                break;
            }
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case("range") {
                    range_header = Some(v.trim().to_string());
                }
            }
        }

        let (area, rel_or_abs) = Self::parse_query(target);
        let resolved = match Self::resolve_audio_path(state, &area, &rel_or_abs) {
            Ok(p) => p,
            Err(err) => {
                let body = err.into_bytes();
                let header = format!(
                    "HTTP/1.1 404 Not Found\r\nAccess-Control-Allow-Origin: *\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(header.as_bytes()).await;
                let _ = socket.write_all(&body).await;
                return Ok(());
            }
        };

        let meta = fs::metadata(&resolved).map_err(|e| e.to_string())?;
        let total_size = meta.len();
        if total_size == 0 {
            let _ = socket
                .write_all(b"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Length: 0\r\n\r\n")
                .await;
            return Ok(());
        }

        let content_type = match resolved
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("mp3")
            .to_ascii_lowercase()
            .as_str()
        {
            "m4a" | "mp4" | "aac" => "audio/mp4",
            "ogg" => "audio/ogg",
            "wav" => "audio/wav",
            _ => "audio/mpeg",
        };

        let (is_partial, start, mut end) = if let Some(ref r) = range_header {
            Self::parse_range(r, total_size).unwrap_or((false, 0, total_size - 1))
        } else {
            (false, 0, total_size - 1)
        };

        if start >= total_size || start > end {
            let hdr = format!(
                "HTTP/1.1 416 Range Not Satisfiable\r\nAccess-Control-Allow-Origin: *\r\nContent-Range: bytes */{}\r\nContent-Length: 0\r\n\r\n",
                total_size
            );
            let _ = socket.write_all(hdr.as_bytes()).await;
            return Ok(());
        }

        // 单次分块最多返回 4 MiB，避免慢速 USB 一次性阻塞过久
        let max_chunk: u64 = 4 * 1024 * 1024;
        if is_partial && end - start + 1 > max_chunk {
            end = (start + max_chunk - 1).min(total_size - 1);
        }

        let length = end - start + 1;
        let status_line = if is_partial {
            "HTTP/1.1 206 Partial Content"
        } else {
            "HTTP/1.1 200 OK"
        };
        let range_line = if is_partial {
            format!("Content-Range: bytes {start}-{end}/{total_size}\r\n")
        } else {
            String::new()
        };
        let header = format!(
            "{status_line}\r\nAccess-Control-Allow-Origin: *\r\nContent-Type: {content_type}\r\nAccept-Ranges: bytes\r\nContent-Length: {length}\r\nCache-Control: no-store\r\n{range_line}\r\n"
        );
        socket
            .write_all(header.as_bytes())
            .await
            .map_err(|e| e.to_string())?;

        if method == "HEAD" {
            return Ok(());
        }

        let mut file = File::open(&resolved).map_err(|e| e.to_string())?;
        file.seek(SeekFrom::Start(start))
            .map_err(|e| e.to_string())?;
        let mut remaining = length as usize;
        let mut buf = vec![0u8; 64 * 1024];
        while remaining > 0 {
            let to_read = remaining.min(buf.len());
            let read_bytes = file.read(&mut buf[..to_read]).map_err(|e| e.to_string())?;
            if read_bytes == 0 {
                break;
            }
            if socket.write_all(&buf[..read_bytes]).await.is_err() {
                break;
            }
            remaining -= read_bytes;
        }
        Ok(())
    }

    fn parse_query(target: &str) -> (String, String) {
        let query = target.split_once('?').map(|(_, q)| q).unwrap_or("");
        let mut area = "local".to_string();
        let mut path = String::new();
        for pair in query.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                let decoded = Self::percent_decode(v);
                if k == "area" {
                    area = decoded;
                } else if k == "path" {
                    path = decoded;
                }
            }
        }
        (area, path)
    }

    fn percent_decode(input: &str) -> String {
        let mut bytes = Vec::with_capacity(input.len());
        let raw = input.as_bytes();
        let mut i = 0;
        while i < raw.len() {
            if raw[i] == b'%' && i + 2 < raw.len() {
                if let Ok(hex) = std::str::from_utf8(&raw[i + 1..i + 3]) {
                    if let Ok(val) = u8::from_str_radix(hex, 16) {
                        bytes.push(val);
                        i += 3;
                        continue;
                    }
                }
            } else if raw[i] == b'+' {
                bytes.push(b' ');
                i += 1;
                continue;
            }
            bytes.push(raw[i]);
            i += 1;
        }
        String::from_utf8_lossy(&bytes).to_string()
    }

    fn parse_range(header: &str, total: u64) -> Option<(bool, u64, u64)> {
        let spec = header.strip_prefix("bytes=")?;
        let (left, right) = spec.split_once('-')?;
        if left.is_empty() {
            let suffix: u64 = right.parse().ok()?;
            let start = total.saturating_sub(suffix);
            Some((true, start, total.saturating_sub(1)))
        } else {
            let start: u64 = left.parse().ok()?;
            let end: u64 = if right.is_empty() {
                total.saturating_sub(1)
            } else {
                right.parse::<u64>().ok()?.min(total.saturating_sub(1))
            };
            Some((true, start, end))
        }
    }

    fn resolve_audio_path(state: &AppState, area: &str, requested: &str) -> Result<PathBuf, String> {
        if requested.is_empty() {
            return Err("缺少音频路径".to_string());
        }
        let ws = state.workspace.lock().map_err(|e| e.to_string())?.clone();
        match area {
            "local" => {
                let root = Path::new(&ws.library_root);
                WalkmanSyncService::safe_join_existing_file(root, requested, &["mp3", "m4a", "ogg", "wav"])
            }
            "device" => {
                let dev_root = WalkmanSyncService::resolve_active_device_path(&ws)?;
                let music_dir = WalkmanSyncService::find_music_dir(&dev_root)?;
                WalkmanSyncService::safe_join_existing_file(&music_dir, requested, &["mp3", "m4a", "wav", "wma"])
            }
            "external" => {
                let candidate = PathBuf::from(requested);
                let canonical = fs::canonicalize(&candidate).map_err(|_| "源文件不存在".to_string())?;
                let ext = canonical
                    .extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if !["mp3", "m4a", "ogg", "wav", "aac"].contains(&ext.as_str()) {
                    return Err("不支持试听此格式".to_string());
                }
                // 仅允许配置中的本地目录或小宇宙缓存目录
                let allowed_roots: Vec<PathBuf> = [
                    Some(PathBuf::from(&ws.library_root)),
                    Some(PathBuf::from(&ws.qq_music_root)),
                    Some(PathBuf::from(&ws.netease_music_root)),
                    state
                        .audio_file_path
                        .lock()
                        .ok()
                        .and_then(|g| g.clone())
                        .map(PathBuf::from),
                ]
                .into_iter()
                .flatten()
                .filter_map(|p| fs::canonicalize(p).ok())
                .collect();

                if !allowed_roots.iter().any(|r| canonical.starts_with(r)) {
                    return Err("音频不在受信任的数据源目录内".to_string());
                }
                Ok(canonical)
            }
            _ => Err("未知试听区域".to_string()),
        }
    }
}
