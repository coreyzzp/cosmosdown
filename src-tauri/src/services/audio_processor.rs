use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::gen::swim_sync::{
    AudioProbeInfo, ChapterSegment, PlaylistTrack, SavePlaylistRequest, SplitAudioRequest,
    SplitAudioResponse, SyncItemOutcome, WorkspaceConfig,
};

use super::AppConfig;
use super::walkman_sync::WalkmanSyncService;

/// 音频处理器（FFmpeg / FFprobe 探测、智能章节解析、无损流复制极速切分与单声道播客压缩转码）
pub struct AudioProcessor;

impl AudioProcessor {
    pub fn find_ffmpeg() -> Option<String> {
        Self::find_binary("ffmpeg")
    }

    pub fn find_ffprobe() -> Option<String> {
        Self::find_binary("ffprobe")
    }

    fn find_binary(name: &str) -> Option<String> {
        let prefixes = ["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin"];
        for p in &prefixes {
            let candidate = format!("{p}/{name}");
            if Path::new(&candidate).exists() {
                return Some(candidate);
            }
        }
        if let Ok(output) = Command::new("which").arg(name).output() {
            if output.status.success() {
                let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !path.is_empty() {
                    return Some(path);
                }
            }
        }
        None
    }

    /// 使用 ffprobe 读取任意音频文件（如 1.67G M4A 或 3.3G MP3）的时长、编码、声道、比特率与元数据，
    /// 并从内嵌章节（chapters）或简介文本（comment / fallback_description）中自动识别时间戳切分点。
    pub fn probe_audio(
        source_path: &str,
        fallback_description: &str,
    ) -> Result<AudioProbeInfo, String> {
        let p = Path::new(source_path);
        if !p.is_file() {
            return Err(format!("音频文件不存在: {source_path}"));
        }
        let size_bytes = fs::metadata(p).map_err(|e| e.to_string())?.len();
        let file_name = p
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(source_path)
            .to_string();

        let ffprobe = Self::find_ffprobe()
            .ok_or_else(|| "未找到 ffprobe，请确认已安装 FFmpeg 工具集".to_string())?;

        let out = Command::new(&ffprobe)
            .args([
                "-v",
                "quiet",
                "-print_format",
                "json",
                "-show_format",
                "-show_streams",
                "-show_chapters",
                source_path,
            ])
            .output()
            .map_err(|e| format!("执行 ffprobe 失败: {e}"))?;

        if !out.status.success() {
            return Err("ffprobe 解析音频格式失败".to_string());
        }

        let json: serde_json::Value = serde_json::from_slice(&out.stdout)
            .map_err(|e| format!("解析 ffprobe JSON 失败: {e}"))?;

        let format_obj = json.get("format");
        let format_name = format_obj
            .and_then(|f| f.get("format_name"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let duration_sec = format_obj
            .and_then(|f| f.get("duration"))
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0);
        let bit_rate = format_obj
            .and_then(|f| f.get("bit_rate"))
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(0);

        let tags = format_obj.and_then(|f| f.get("tags"));
        let get_tag = |key: &str| -> String {
            tags.and_then(|t| {
                t.get(key)
                    .or_else(|| t.get(&key.to_uppercase()))
                    .and_then(|v| v.as_str())
            })
            .unwrap_or("")
            .to_string()
        };
        let title = get_tag("title");
        let artist = get_tag("artist");
        let album = get_tag("album");
        let mut comment = get_tag("comment");
        if comment.is_empty() {
            comment = get_tag("description");
        }
        if comment.is_empty() && !fallback_description.trim().is_empty() {
            comment = fallback_description.to_string();
        }

        let audio_stream = json
            .get("streams")
            .and_then(|s| s.as_array())
            .and_then(|arr| {
                arr.iter()
                    .find(|st| st.get("codec_type").and_then(|v| v.as_str()) == Some("audio"))
            });

        let codec_name = audio_stream
            .and_then(|s| s.get("codec_name"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let sample_rate = audio_stream
            .and_then(|s| s.get("sample_rate"))
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(0);
        let channels = audio_stream
            .and_then(|s| s.get("channels"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32;

        // 1. 优先读取容器内建 chapters
        let mut detected_chapters = Vec::new();
        if let Some(ch_arr) = json.get("chapters").and_then(|c| c.as_array()) {
            for (idx, ch) in ch_arr.iter().enumerate() {
                let start = ch
                    .get("start_time")
                    .and_then(|v| v.as_str())
                    .and_then(|s| s.parse::<f64>().ok())
                    .unwrap_or(0.0);
                let end = ch
                    .get("end_time")
                    .and_then(|v| v.as_str())
                    .and_then(|s| s.parse::<f64>().ok())
                    .unwrap_or(duration_sec);
                let ch_title = ch
                    .get("tags")
                    .and_then(|t| t.get("title"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("Chapter {:02}", idx + 1));
                if end > start {
                    detected_chapters.push(ChapterSegment {
                        index: idx as u32 + 1,
                        title: ch_title,
                        start_sec: start,
                        end_sec: end,
                        duration_sec: (end - start).max(0.0),
                        level: 1,
                    });
                }
            }
        }

        // 2. 若无内建章节，从 comment / 播客简介文本解析时间戳（兼容【第 1 集｜0:00:00】与普通 HH:MM:SS 行）
        if detected_chapters.is_empty() && !comment.is_empty() {
            detected_chapters = Self::parse_chapters_from_text(&comment, duration_sec);
        }

        Ok(AudioProbeInfo {
            source_path: source_path.to_string(),
            file_name,
            format_name,
            codec_name,
            size_bytes,
            duration_sec,
            bit_rate,
            sample_rate,
            channels,
            title,
            artist,
            album,
            comment,
            detected_chapters,
        })
    }

    /// 从播客 Show Notes 文本解析章节时间戳：
    /// - 识别一级大章（`level = 1`）：如 `【第 1 集｜0:00:00】标题`、`Part 1 00:00:00`
    /// - 识别二级普通时间戳（`level = 2`）：如 `0:01:16 小野田奉命战斗`、`12:38:02 标题`
    /// 当存在 ≥ 2 个一级大章时，优先按一级大章闭合区间计算 `end_sec`；否则按全部时间戳闭合区间。
    pub fn parse_chapters_from_text(text: &str, total_duration: f64) -> Vec<ChapterSegment> {
        struct RawMark {
            sec: f64,
            title: String,
            level: u32,
        }
        let mut marks: Vec<RawMark> = Vec::new();

        for raw_line in text.lines() {
            let line = raw_line.trim();
            if line.is_empty() {
                continue;
            }
            // 模式 A: 【第 1 集｜0:00:00】标题 或 [第1集 | 04:00:50] 标题
            if (line.starts_with('【') && line.contains('】'))
                || (line.starts_with('[') && line.contains(']'))
            {
                let close_char = if line.starts_with('【') { '】' } else { ']' };
                if let Some(close_idx) = line.find(close_char) {
                    let inside = &line[line.chars().next().unwrap().len_utf8()..close_idx];
                    let after = line[close_idx + close_char.len_utf8()..].trim();
                    if let Some((sec, _)) = Self::find_timestamp_in_str(inside) {
                        let prefix_label = inside
                            .split(['｜', '|'])
                            .next()
                            .unwrap_or("")
                            .replace(' ', "");
                        let full_title = if !after.is_empty() && !prefix_label.is_empty() {
                            format!("{prefix_label}_{after}")
                        } else if !after.is_empty() {
                            after.to_string()
                        } else {
                            inside.to_string()
                        };
                        marks.push(RawMark {
                            sec,
                            title: full_title,
                            level: 1,
                        });
                        continue;
                    }
                }
            }

            // 模式 B: 行首时间戳 `0:01:16 标题` 或 `- 01:23:45 标题`
            let trimmed = line.trim_start_matches(['-', '*', '•', ' ']);
            if let Some((sec, rest)) = Self::parse_leading_timestamp(trimmed) {
                let clean_title = rest
                    .trim_start_matches(['-', ':', '：', '|', '｜', ' '])
                    .trim();
                if !clean_title.is_empty() {
                    marks.push(RawMark {
                        sec,
                        title: clean_title.to_string(),
                        level: 2,
                    });
                }
            }
        }

        let major_count = marks.iter().filter(|m| m.level == 1).count();
        let chosen: Vec<RawMark> = if major_count >= 2 {
            marks.into_iter().filter(|m| m.level == 1).collect()
        } else {
            marks
        };

        if chosen.is_empty() {
            return Vec::new();
        }

        let mut deduped: Vec<RawMark> = Vec::new();
        for m in chosen {
            if total_duration > 0.0 && m.sec >= total_duration {
                continue;
            }
            if let Some(last) = deduped.last() {
                if (m.sec - last.sec).abs() < 1.0 {
                    continue;
                }
                if m.sec < last.sec {
                    continue;
                }
            }
            deduped.push(m);
        }

        let len = deduped.len();
        let mut out = Vec::with_capacity(len);
        for (i, m) in deduped.iter().enumerate() {
            let end = if i + 1 < len {
                deduped[i + 1].sec
            } else if total_duration > m.sec {
                total_duration
            } else {
                m.sec
            };
            out.push(ChapterSegment {
                index: i as u32 + 1,
                title: m.title.clone(),
                start_sec: m.sec,
                end_sec: end,
                duration_sec: (end - m.sec).max(0.0),
                level: m.level,
            });
        }
        out
    }

    fn parse_hms_token(token: &str) -> Option<f64> {
        let parts: Vec<&str> = token.split(':').collect();
        if parts.len() != 2 && parts.len() != 3 {
            return None;
        }
        if !parts.iter().all(|p| !p.is_empty() && p.len() <= 3 && p.chars().all(|c| c.is_ascii_digit())) {
            return None;
        }
        if parts.len() == 3 {
            let h: u64 = parts[0].parse().ok()?;
            let m: u64 = parts[1].parse().ok()?;
            let s: u64 = parts[2].parse().ok()?;
            if m >= 60 || s >= 60 {
                return None;
            }
            Some((h * 3600 + m * 60 + s) as f64)
        } else {
            let m: u64 = parts[0].parse().ok()?;
            let s: u64 = parts[1].parse().ok()?;
            if s >= 60 {
                return None;
            }
            Some((m * 60 + s) as f64)
        }
    }

    fn parse_leading_timestamp(s: &str) -> Option<(f64, &str)> {
        let end_idx = s
            .find(|c: char| !c.is_ascii_digit() && c != ':')
            .unwrap_or(s.len());
        if end_idx < 4 {
            return None;
        }
        let token = &s[..end_idx];
        let sec = Self::parse_hms_token(token)?;
        Some((sec, &s[end_idx..]))
    }

    fn find_timestamp_in_str(s: &str) -> Option<(f64, usize)> {
        for (byte_idx, _) in s.char_indices() {
            let sub = &s[byte_idx..];
            if let Some((sec, _)) = Self::parse_leading_timestamp(sub) {
                return Some((sec, byte_idx));
            }
        }
        None
    }

    /// 按分段列表切分大音频文件（如 1.67G 小宇宙 M4A 或 3.3G 超长 MP3）：
    /// - `mode == "copy"` 且源文件已经是 `.mp3`：使用 `-ss <start> -to <end> -i <src> -c copy -write_xing 1` 无损极速切分（几秒钟切完数 GB）；
    /// - 否则使用 FFmpeg 输入侧快速跳转 `-ss <start> -to <end> -i <src>` + `libmp3lame` 转码（播客推荐 96k/128k 单声道，体积减小一半、速度提升数倍）；
    /// - 可选自动在本地工作区生成配套 `.m3u` 顺序播放列表。
    pub fn split_audio<F>(
        ws: &WorkspaceConfig,
        req: &SplitAudioRequest,
        mut on_progress: F,
    ) -> Result<SplitAudioResponse, String>
    where
        F: FnMut(u32, u32, u8, &str),
    {
        let ffmpeg = Self::find_ffmpeg()
            .ok_or_else(|| "未找到 FFmpeg，请确认系统已安装 FFmpeg".to_string())?;
        let src = Path::new(&req.source_path);
        if !src.is_file() {
            return Err(format!("源音频不存在: {}", req.source_path));
        }
        if req.segments.is_empty() {
            return Err("至少需要选择一个切分片段".to_string());
        }

        let lib_root = Path::new(&ws.library_root);
        let subdir_clean = if req.output_subdir.trim().is_empty() {
            let stem = src
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("split_audio");
            Self::sanitize_filename(stem).chars().take(60).collect()
        } else {
            Self::sanitize_filename(req.output_subdir.trim())
        };
        let out_dir = lib_root.join(&subdir_clean);
        fs::create_dir_all(&out_dir)
            .map_err(|e| format!("创建切分输出目录失败 {}: {e}", out_dir.display()))?;

        let src_is_mp3 = src
            .extension()
            .and_then(|s| s.to_str())
            .map(|e| e.eq_ignore_ascii_case("mp3"))
            .unwrap_or(false);
        let use_stream_copy = req.mode == "copy" && src_is_mp3;
        let bitrate = match req.bitrate.as_str() {
            "64k" | "96k" | "128k" | "192k" | "320k" => req.bitrate.as_str(),
            _ => "96k",
        };

        let total = req.segments.len() as u32;
        let mut created_files = Vec::new();
        let mut playlist_tracks = Vec::new();
        let mut failed_segments = Vec::new();

        for (i, seg) in req.segments.iter().enumerate() {
            let current_num = i as u32 + 1;
            let seg_dur = (seg.end_sec - seg.start_sec).max(0.0);
            if seg_dur <= 0.2 {
                failed_segments.push(SyncItemOutcome {
                    action: "split".to_string(),
                    path: seg.title.clone(),
                    success: false,
                    error: "片段时长过短（<= 0.2s）".to_string(),
                });
                continue;
            }

            let idx_num = if seg.index > 0 { seg.index } else { current_num };
            let clean_title: String = Self::sanitize_filename(&seg.title)
                .chars()
                .take(80)
                .collect();
            let file_name = if clean_title.is_empty() {
                format!("{idx_num:02}_Part_{idx_num:02}.mp3")
            } else {
                format!("{idx_num:02}_{clean_title}.mp3")
            };
            let out_file: PathBuf = out_dir.join(&file_name);
            let rel_path = format!("{subdir_clean}/{file_name}");

            on_progress(current_num, total, 0, &file_name);

            let mut cmd = Command::new(&ffmpeg);
            cmd.arg("-y")
                .arg("-progress")
                .arg("pipe:1")
                .arg("-nostats")
                .arg("-loglevel")
                .arg("error")
                .arg("-ss")
                .arg(format!("{:.3}", seg.start_sec))
                .arg("-to")
                .arg(format!("{:.3}", seg.end_sec))
                .arg("-i")
                .arg(&req.source_path)
                .arg("-vn");

            if use_stream_copy {
                cmd.args(["-c:a", "copy", "-write_xing", "1"]);
            } else {
                cmd.args(["-c:a", "libmp3lame", "-b:a", bitrate]);
                if req.mono {
                    cmd.args(["-ac", "1"]);
                }
            }

            let track_title = if seg.title.trim().is_empty() {
                format!("Part {idx_num:02}")
            } else {
                seg.title.trim().to_string()
            };
            cmd.arg("-metadata")
                .arg(format!("title={track_title}"))
                .arg("-metadata")
                .arg(format!("track={idx_num}/{total}"))
                .arg("-metadata")
                .arg(format!("album={subdir_clean}"))
                .arg(&out_file)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());

            let run_res = Self::run_ffmpeg_with_progress(cmd, Some(seg_dur), |pct| {
                on_progress(current_num, total, pct, &file_name);
            });

            match run_res {
                Ok(()) => {
                    on_progress(current_num, total, 100, &file_name);
                    created_files.push(rel_path.clone());
                    playlist_tracks.push(PlaylistTrack {
                        path: rel_path,
                        title: track_title,
                        duration_sec: seg_dur.round() as i32,
                        exists_locally: true,
                        exists_on_device: false,
                    });
                }
                Err(err) => {
                    failed_segments.push(SyncItemOutcome {
                        action: "split".to_string(),
                        path: file_name,
                        success: false,
                        error: err,
                    });
                }
            }
        }

        let mut playlist_path = String::new();
        if req.generate_playlist && !playlist_tracks.is_empty() {
            let pl_name = if req.playlist_name.trim().is_empty() {
                subdir_clean.clone()
            } else {
                req.playlist_name.trim().to_string()
            };
            if let Ok(doc) = WalkmanSyncService::save_playlist(
                ws,
                &SavePlaylistRequest {
                    name: pl_name,
                    tracks: playlist_tracks,
                    sync_to_device: false,
                },
            ) {
                playlist_path = doc.relative_path;
            }
        }

        Ok(SplitAudioResponse {
            output_dir: out_dir.to_string_lossy().to_string(),
            created_files,
            playlist_path,
            failed_segments,
        })
    }

    /// 转换完整音频文件为 MP3（兼容原有小宇宙单集导出）
    pub fn convert_to_mp3(
        source_path: &str,
        output_path: &str,
        config: &AppConfig,
        metadata: Option<&AudioMetadata>,
        total_duration_secs: Option<f64>,
        on_progress: Option<&dyn Fn(u8)>,
    ) -> Result<(), String> {
        let ffmpeg_path = Self::find_ffmpeg()
            .ok_or_else(|| "未找到 FFmpeg，请确保系统中已安装 FFmpeg".to_string())?;

        if let Some(parent) = Path::new(output_path).parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建输出目录失败: {e}"))?;
        }

        let bitrate = match config.audio_quality.as_str() {
            "64k" => "64k",
            "96k" => "96k",
            "low" | "128k" => "128k",
            "high" | "320k" => "320k",
            _ => "192k",
        };

        let mut cmd = Command::new(&ffmpeg_path);
        cmd.arg("-y")
            .arg("-progress")
            .arg("pipe:1")
            .arg("-nostats")
            .arg("-loglevel")
            .arg("error")
            .arg("-i")
            .arg(source_path)
            .arg("-vn")
            .arg("-ab")
            .arg(bitrate)
            .arg("-acodec")
            .arg("libmp3lame")
            .arg("-f")
            .arg("mp3");

        if let Some(meta) = metadata {
            if let Some(ref title) = meta.title {
                cmd.arg("-metadata").arg(format!("title={title}"));
            }
            if let Some(ref artist) = meta.artist {
                cmd.arg("-metadata").arg(format!("artist={artist}"));
            }
            if let Some(ref album) = meta.album {
                cmd.arg("-metadata").arg(format!("album={album}"));
            }
            if let Some(ref comment) = meta.comment {
                cmd.arg("-metadata").arg(format!("comment={comment}"));
            }
        }

        cmd.arg(output_path)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        Self::run_ffmpeg_with_progress(cmd, total_duration_secs, |pct| {
            if let Some(cb) = on_progress {
                cb(pct);
            }
        })
    }

    fn run_ffmpeg_with_progress<F>(
        mut cmd: Command,
        total_duration_secs: Option<f64>,
        mut on_progress: F,
    ) -> Result<(), String>
    where
        F: FnMut(u8),
    {
        let mut child = cmd.spawn().map_err(|e| format!("执行 FFmpeg 失败: {e}"))?;

        let stderr_handle = child.stderr.take();
        let stderr_thread = std::thread::spawn(move || {
            let mut buf = String::new();
            if let Some(mut err) = stderr_handle {
                let _ = std::io::Read::read_to_string(&mut err, &mut buf);
            }
            buf
        });

        let mut last_percent: u8 = 0;
        if let Some(stdout) = child.stdout.take() {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let Some(us) = line.strip_prefix("out_time_us=") else {
                    continue;
                };
                let Ok(us) = us.trim().parse::<f64>() else {
                    continue;
                };
                let Some(total) = total_duration_secs else {
                    continue;
                };
                if total <= 0.0 {
                    continue;
                }
                let percent = ((us / 1_000_000.0) / total * 100.0).clamp(0.0, 99.0) as u8;
                if percent > last_percent {
                    last_percent = percent;
                    on_progress(percent);
                }
            }
        }

        let stderr = stderr_thread.join().unwrap_or_default();
        let status = child
            .wait()
            .map_err(|e| format!("等待 FFmpeg 失败: {e}"))?;

        if !status.success() {
            let stderr = stderr.trim();
            return Err(if stderr.is_empty() {
                "FFmpeg 执行失败（无错误输出）".to_string()
            } else {
                format!("FFmpeg 执行失败: {stderr}")
            });
        }
        Ok(())
    }

    /// 清理文件名，移除 FAT32 / Windows / macOS 不安全字符
    pub fn sanitize_filename(filename: &str) -> String {
        let sanitized: String = filename
            .chars()
            .filter(|c| !['<', '>', ':', '"', '/', '\\', '|', '?', '*', '\0'].contains(c) && !c.is_control())
            .collect();

        let sanitized = sanitized
            .split_whitespace()
            .collect::<Vec<&str>>()
            .join("_");

        sanitized
            .trim_matches(['.', ' '])
            .chars()
            .take(180)
            .collect()
    }
}

/// 音频元数据
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct AudioMetadata {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub comment: Option<String>,
    pub cover_url: Option<String>,
}
