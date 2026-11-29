/**
 * 纯函数模型计算模块（无 DOM / RPC 依赖，100% 由 Vitest 单测覆盖）：
 * 1. 本地工作区与 Walkman 设备的双向差异对比（Sync Diff）与容量预算测算；
 * 2. 播客简介时间戳章节解析 + 超长章节再切分 + 固定时长均匀切分；
 * 3. Sony Walkman 兼容的 UTF-8 M3U 编解码与随机洗牌（解决 NW-WS410 列表模式无硬件 Shuffle 问题）。
 */
import type {
  AudioEntry,
  ChapterSegment,
  DeviceSnapshot,
  LibrarySnapshot,
  PlaylistTrack,
  SplitSegmentSpec,
  SyncActionItem,
  SyncDiffItem,
} from '@/gen/swim_sync';

export type DiffStatus = 'local_only' | 'synced' | 'modified' | 'device_only';

/** 比对本地 MP3 工作区与设备 MUSIC 目录，按相对路径生成完整差异表。 */
export function computeSyncDiff(
  library: LibrarySnapshot | null,
  device: DeviceSnapshot | null
): SyncDiffItem[] {
  const localMap = new Map<string, AudioEntry>();
  for (const f of library?.files ?? []) {
    localMap.set(f.path, f);
  }

  const deviceMap = new Map<string, AudioEntry>();
  for (const f of device?.musicFiles ?? []) {
    deviceMap.set(f.path, f);
  }

  const allPaths = new Set<string>([...localMap.keys(), ...deviceMap.keys()]);
  const rows: SyncDiffItem[] = [];

  for (const path of allPaths) {
    const loc = localMap.get(path);
    const dev = deviceMap.get(path);
    let status: DiffStatus;
    if (loc && !dev) {
      status = 'local_only';
    } else if (!loc && dev) {
      status = 'device_only';
    } else if (loc && dev && loc.size === dev.size) {
      status = 'synced';
    } else {
      status = 'modified';
    }
    const ref = loc ?? dev!;
    rows.push({
      path,
      name: ref.name,
      folder: ref.folder,
      status,
      localSize: loc?.size ?? 0,
      deviceSize: dev?.size ?? 0,
    });
  }

  const rank: Record<string, number> = {
    local_only: 0,
    modified: 1,
    device_only: 2,
    synced: 3,
  };
  rows.sort((a, b) => {
    const r = (rank[a.status] ?? 9) - (rank[b.status] ?? 9);
    return r !== 0 ? r : a.path.localeCompare(b.path, 'zh-CN');
  });
  return rows;
}

export type CatalogSide = 'local' | 'device';

/** 本地页签不混入「仅在设备」的文件，设备页签不混入「仅在本地」的文件。 */
export function rowOnCatalogSide(status: string, side: CatalogSide): boolean {
  if (side === 'local') return status !== 'device_only';
  return status !== 'local_only';
}

/** 选中文件夹时包含它自己和更深的子目录；未选中则不过滤。 */
export function folderMatches(folder: string, selected: string | null): boolean {
  if (!selected) return true;
  return folder === selected || folder.startsWith(`${selected}/`);
}

/**
 * 设备文件夹删除只覆盖这一层里的设备文件。
 * 不读取本地目录，也不因为「两边路径不一致」去改本地库。
 */
export function buildDeviceFolderRemoval(
  folder: string,
  files: ReadonlyArray<{ folder: string; size: number }>
): SyncActionItem {
  let bytes = 0;
  for (const file of files) {
    if (file.folder === folder || file.folder.startsWith(`${folder}/`)) {
      bytes += file.size;
    }
  }
  return {
    action: 'remove_device_folder',
    path: folder,
    sizeDeltaBytes: -bytes,
  };
}

export interface WriteProgressInput {
  current: number;
  total: number;
  bytesDone: number;
  bytesTotal: number;
  stage: string;
}

/**
 * 写入进度比例。有字节总量时用已写入字节；没有（例如只在删文件夹）时用已完成项数。
 * 无法得知总量时返回 null，调用方应显示不确定进度，而不是造一个百分比。
 */
export function writeProgressRatio(progress: WriteProgressInput | null): number | null {
  if (!progress) return null;
  if (progress.bytesTotal > 0) {
    const ratio = progress.bytesDone / progress.bytesTotal;
    return Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : null;
  }
  if (progress.total > 0) {
    const finished = progress.stage === 'done' ? progress.total : Math.max(0, progress.current - 1);
    const ratio = finished / progress.total;
    return Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : null;
  }
  return null;
}

/** 不足 10% 时保留一位小数，让大文件刚开始写时进度不是长时间停在 0%。 */
export function formatWritePercent(ratio: number): string {
  const pct = ratio * 100;
  if (pct > 0 && pct < 10) return `${pct.toFixed(1)}%`;
  return `${Math.floor(pct)}%`;
}

export interface SyncBudgetSummary {
  copyCount: number;
  removeCount: number;
  junkCount: number;
  playlistCount: number;
  netDeltaBytes: number;
  projectedUsedBytes: number;
  projectedPercent: number;
  exceedsCapacity: boolean;
  exceedsSafeWatermark: boolean;
}

/** 根据待执行同步清单计算对 Walkman 闪存空间的净增减与 90% 安全水位预警。 */
export function evaluateSyncBudget(
  actions: SyncActionItem[],
  totalBytes: number,
  usedBytes: number,
  maxFullPercent = 90
): SyncBudgetSummary {
  let copyCount = 0;
  let removeCount = 0;
  let junkCount = 0;
  let playlistCount = 0;
  let netDeltaBytes = 0;

  for (const item of actions) {
    netDeltaBytes += item.sizeDeltaBytes;
    if (item.action === 'copy_music' || item.action === 'replace_music') copyCount++;
    else if (
      item.action === 'remove_music' ||
      item.action === 'remove_playlist' ||
      item.action === 'remove_device_folder'
    ) {
      removeCount++;
    }
    else if (item.action === 'clean_junk') junkCount++;
    else if (item.action === 'sync_playlist') playlistCount++;
  }

  const projectedUsedBytes = Math.max(0, usedBytes + netDeltaBytes);
  const projectedPercent =
    totalBytes > 0 ? Math.round((projectedUsedBytes / totalBytes) * 1000) / 10 : 0;
  const exceedsCapacity = totalBytes > 0 && projectedUsedBytes > totalBytes;
  const exceedsSafeWatermark =
    totalBytes > 0 && projectedPercent > (maxFullPercent > 0 ? maxFullPercent : 90);

  return {
    copyCount,
    removeCount,
    junkCount,
    playlistCount,
    netDeltaBytes,
    projectedUsedBytes,
    projectedPercent,
    exceedsCapacity,
    exceedsSafeWatermark,
  };
}

/** 解析 HH:MM:SS 或 MM:SS 时间戳为秒数。非法格式返回 null。 */
export function parseTimestampSec(token: string): number | null {
  const parts = token.trim().split(':');
  if (parts.length !== 2 && parts.length !== 3) return null;
  if (!parts.every((p) => /^\d{1,3}$/.test(p))) return null;
  if (parts.length === 3) {
    const [h, m, s] = parts.map(Number);
    if (m >= 60 || s >= 60) return null;
    return h * 3600 + m * 60 + s;
  }
  const [m, s] = parts.map(Number);
  if (s >= 60) return null;
  return m * 60 + s;
}

/** 从播客简介或评论文本中智能提取章节切分点（优先识别【第 X 集｜0:00:00】一级章节）。 */
export function parseChaptersFromDescription(
  text: string,
  totalDurationSec: number
): ChapterSegment[] {
  interface RawMark {
    sec: number;
    title: string;
    level: number;
  }
  const marks: RawMark[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const bracket = /^[【\[]([^】\]]+)[】\]](.*)$/.exec(line);
    if (bracket) {
      const inside = bracket[1];
      const after = bracket[2].trim();
      const tsMatch = /(\d{1,3}:\d{2}(?::\d{2})?)/.exec(inside);
      if (tsMatch) {
        const sec = parseTimestampSec(tsMatch[1]);
        if (sec != null) {
          const prefix = (inside.split(/[｜|]/)[0] ?? '').replace(/\s+/g, '');
          const title = after && prefix ? `${prefix}_${after}` : after || inside;
          marks.push({ sec, title, level: 1 });
          continue;
        }
      }
    }

    const stripped = line.replace(/^[-*•\s]+/, '');
    const lead = /^(\d{1,3}:\d{2}(?::\d{2})?)\s*[-:：|｜]?\s*(.+)$/.exec(stripped);
    if (lead) {
      const sec = parseTimestampSec(lead[1]);
      const title = lead[2].trim();
      if (sec != null && title) {
        marks.push({ sec, title, level: 2 });
      }
    }
  }

  const majorCount = marks.filter((m) => m.level === 1).length;
  const chosen = majorCount >= 2 ? marks.filter((m) => m.level === 1) : marks;

  const deduped: RawMark[] = [];
  for (const m of chosen) {
    if (totalDurationSec > 0 && m.sec >= totalDurationSec) continue;
    const prev = deduped[deduped.length - 1];
    if (prev && (Math.abs(m.sec - prev.sec) < 1 || m.sec < prev.sec)) continue;
    deduped.push(m);
  }

  return deduped.map((m, idx) => {
    const endSec =
      idx + 1 < deduped.length
        ? deduped[idx + 1].sec
        : totalDurationSec > m.sec
          ? totalDurationSec
          : m.sec;
    return {
      index: idx + 1,
      title: m.title,
      startSec: m.sec,
      endSec,
      durationSec: Math.max(0, endSec - m.sec),
      level: m.level,
    };
  });
}

/** 按固定时长（如每 30 分钟 = 1800 秒）生成均匀切分方案。 */
export function buildFixedIntervalSegments(
  totalDurationSec: number,
  intervalMinutes: number,
  baseTitle = 'Part'
): SplitSegmentSpec[] {
  if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) return [];
  const step = Math.max(60, Math.round(intervalMinutes * 60));
  const segments: SplitSegmentSpec[] = [];
  let cursor = 0;
  let index = 1;
  while (cursor < totalDurationSec - 1) {
    const next = Math.min(totalDurationSec, cursor + step);
    // 若最后一段不足 45 秒且已有前序片段，并入上一段避免产生几秒的尾巴碎片
    if (totalDurationSec - next > 0 && totalDurationSec - next < 45) {
      segments.push({
        index,
        title: `${baseTitle} ${String(index).padStart(2, '0')}`,
        startSec: cursor,
        endSec: totalDurationSec,
      });
      break;
    }
    segments.push({
      index,
      title: `${baseTitle} ${String(index).padStart(2, '0')}`,
      startSec: cursor,
      endSec: next,
    });
    cursor = next;
    index++;
  }
  return segments;
}

/**
 * 将过长的章节（如单集 4 小时）二次按最大时长（如 45 分钟）细分，方便游泳单趟收听。
 */
export function subdivideLongChapters(
  chapters: ChapterSegment[],
  maxSegmentMinutes: number
): SplitSegmentSpec[] {
  const maxSec = Math.max(300, maxSegmentMinutes * 60);
  const out: SplitSegmentSpec[] = [];
  let globalIdx = 1;

  for (const ch of chapters) {
    const dur = ch.endSec - ch.startSec;
    if (dur <= maxSec * 1.15) {
      out.push({
        index: globalIdx++,
        title: ch.title,
        startSec: ch.startSec,
        endSec: ch.endSec,
      });
    } else {
      const parts = Math.ceil(dur / maxSec);
      const partDur = dur / parts;
      for (let p = 0; p < parts; p++) {
        const s = Math.round((ch.startSec + p * partDur) * 10) / 10;
        const e =
          p + 1 === parts ? ch.endSec : Math.round((ch.startSec + (p + 1) * partDur) * 10) / 10;
        out.push({
          index: globalIdx++,
          title: `${ch.title}_(${p + 1}-${parts})`,
          startSec: s,
          endSec: e,
        });
      }
    }
  }
  return out;
}

/** 序列化 M3U 预览文本（前端草稿查看用，与后端 Rust 输出格式严格一致）。 */
export function serializeM3uPreview(
  tracks: PlaylistTrack[],
  forPlaylistsFolder = false
): string {
  const lines = ['#EXTM3U'];
  for (const t of tracks) {
    const clean = t.path.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean) continue;
    const dur = t.durationSec > 0 ? Math.round(t.durationSec) : -1;
    const title = t.title.trim() || clean.split('/').pop()?.replace(/\.[^.]+$/, '') || clean;
    lines.push(`#EXTINF:${dur},${title}`);
    lines.push(forPlaylistsFolder ? `../MUSIC/${clean}` : clean);
  }
  lines.push('');
  return lines.join('\n');
}

/** Fisher-Yates 洗牌，返回新数组，不原地修改入参。 */
export function shuffleTracks<T>(items: readonly T[], rng: () => number = Math.random): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
