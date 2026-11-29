/**
 * AudioSplitterView：超长播客 / 大文件（如 1.67G M4A 或 3.3G 合集 MP3）智能章节与定长极速切分工作台。
 *
 * 行为路径：
 * - 支持从「曲库与同步」或「小宇宙数据源」一键带入路径，也可直接浏览选择任意 `.mp3` / `.m4a` / `.ogg`；
 * - 调用 `probeAudio` 自动解析编码、声道、比特率与内嵌/简介章节时间戳（如 `【第 1 集｜0:00:00】`）；
 * - 提供双切分模式：
 *   1. 智能章节模式（支持对超长单章二次按 30/45/60 分钟细分）；
 *   2. 固定时长均匀切分模式（15 / 30 / 45 / 60 分钟）；
 * - 源文件已是 `.mp3` 时默认勾选「无损极速流复制 (-c copy)」，秒级切完数 GB 文件且零音质损耗；
 *   源文件为 `.m4a` 时默认推荐 `96kbps 单声道`，避免 1.67G 盲目膨胀为 3.3G；
 * - 支持逐段勾选想听的片段、重命名章节标题、点击任意片段跳到对应时间点试听；
 * - 切分完成后可自动生成 `.m3u` 顺序播放列表并一键把切出的新片段加入设备同步清单。
 *
 * 副作用：调用 `swimClient.probeAudio` / `swimClient.splitAudio`。
 * Lab：`/dev` → AudioSplitterView
 */
import React, { useEffect, useMemo, useState } from 'react';
import type {
  AudioProbeInfo,
  LibrarySnapshot,
  ProgressEvent,
  SplitAudioResponse,
  SplitSegmentSpec,
  SyncActionItem,
} from '@/gen/swim_sync';
import { swimClient, dialogClient } from '@/api/client';
import { InputFilter } from '@/components/common/InputFilter';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import {
  buildFixedIntervalSegments,
  parseChaptersFromDescription,
  subdivideLongChapters,
} from '@/utils/syncModel';
import { formatDuration, formatFileSize } from '@/format';

export interface AudioSplitterViewProps {
  /** 外部送入的初始待切分音频绝对路径 */
  initialSourcePath: string;
  /** 外部附带的播客简介文本（用于补充小宇宙未写入标签的 M4A 缓存） */
  initialDescription?: string;
  /** 本地工作区快照（供快捷挑选大文件） */
  library: LibrarySnapshot | null;
  /** 实时进度 */
  liveProgress: ProgressEvent | null;
  /** 切分完成后通知刷新本地库 */
  onSplitCompleted: () => Promise<void>;
  /** 将切分产物批量加入待同步清单 */
  onQueueSplitOutputs: (items: SyncActionItem[]) => void;
  /** 在底栏播放器跳到指定秒数试听 */
  onPreviewAtTime: (absOrRelPath: string, area: 'local' | 'external', startSec: number, title: string) => void;
}

type SplitStrategy = 'chapters' | 'fixed';

export const AudioSplitterView: React.FC<AudioSplitterViewProps> = ({
  initialSourcePath,
  initialDescription = '',
  library,
  liveProgress,
  onSplitCompleted,
  onQueueSplitOutputs,
  onPreviewAtTime,
}) => {
  const [sourcePath, setSourcePath] = useState(initialSourcePath);
  const [probe, setProbe] = useState<AudioProbeInfo | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);

  const [strategy, setStrategy] = useState<SplitStrategy>('chapters');
  const [intervalMin, setIntervalMin] = useState<number>(30);
  const [subdivideMaxMin, setSubdivideMaxMin] = useState<number>(0); // 0 表示不二次细分
  const [customNotes, setCustomNotes] = useState('');

  const [mode, setMode] = useState<'copy' | 'transcode'>('copy');
  const [bitrate, setBitrate] = useState<'64k' | '96k' | '128k' | '192k'>('96k');
  const [mono, setMono] = useState(true);
  const [outputSubdir, setOutputSubdir] = useState('');
  const [generatePlaylist, setGeneratePlaylist] = useState(true);

  const [segments, setSegments] = useState<SplitSegmentSpec[]>([]);
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(new Set());
  const [segFilter, setSegFilter] = useState('');

  const [splitting, setSplitting] = useState(false);
  const [splitResult, setSplitResult] = useState<SplitAudioResponse | null>(null);
  const [splitError, setSplitError] = useState<string | null>(null);

  // 本地库中大于 80 MB 的大音频快捷候选
  const largeLocalFiles = useMemo(() => {
    return (library?.files ?? [])
      .filter((f) => f.size >= 80 * 1024 * 1024)
      .sort((a, b) => b.size - a.size)
      .slice(0, 8);
  }, [library]);

  const loadProbe = async (targetPath: string, fallbackDesc = '') => {
    if (!targetPath.trim()) return;
    setProbing(true);
    setProbeError(null);
    setSplitResult(null);
    setSplitError(null);
    try {
      const info = await swimClient.probeAudio({
        sourcePath: targetPath.trim(),
        fallbackDescription: fallbackDesc,
      });
      setProbe(info);
      const isMp3 = info.fileName.toLowerCase().endsWith('.mp3');
      setMode(isMp3 ? 'copy' : 'transcode');
      setMono(info.channels <= 1);
      const defaultFolder = (info.title || info.fileName.replace(/\.[^.]+$/, ''))
        .replace(/[<>:"/\\|?*#]/g, '')
        .trim()
        .slice(0, 40);
      setOutputSubdir(defaultFolder);
      setCustomNotes(info.comment || fallbackDesc);

      if (info.detectedChapters.length >= 2) {
        setStrategy('chapters');
      } else {
        setStrategy('fixed');
      }
    } catch (err) {
      setProbe(null);
      setProbeError(err instanceof Error ? err.message : String(err));
    } finally {
      setProbing(false);
    }
  };

  useEffect(() => {
    if (initialSourcePath) {
      setSourcePath(initialSourcePath);
      void loadProbe(initialSourcePath, initialDescription);
    }
  }, [initialSourcePath, initialDescription]);

  // 根据切分策略重新生成候选分段
  useEffect(() => {
    if (!probe) {
      setSegments([]);
      setSelectedIndices(new Set());
      return;
    }
    let next: SplitSegmentSpec[] = [];
    if (strategy === 'chapters') {
      const chapters =
        customNotes.trim() && customNotes !== probe.comment
          ? parseChaptersFromDescription(customNotes, probe.durationSec)
          : probe.detectedChapters;
      if (chapters.length > 0) {
        next =
          subdivideMaxMin > 0
            ? subdivideLongChapters(chapters, subdivideMaxMin)
            : chapters.map((c) => ({
                index: c.index,
                title: c.title,
                startSec: c.startSec,
                endSec: c.endSec,
              }));
      }
    }
    if (strategy === 'fixed' || next.length === 0) {
      const base = probe.title || probe.fileName.replace(/\.[^.]+$/, '');
      next = buildFixedIntervalSegments(probe.durationSec, intervalMin, base.slice(0, 24));
    }
    setSegments(next);
    setSelectedIndices(new Set(next.map((s) => s.index)));
  }, [probe, strategy, intervalMin, subdivideMaxMin, customNotes]);

  const visibleSegments = useMemo(() => {
    const q = segFilter.trim().toLowerCase();
    return q ? segments.filter((s) => s.title.toLowerCase().includes(q)) : segments;
  }, [segments, segFilter]);

  const chosenSegments = useMemo(
    () => segments.filter((s) => selectedIndices.has(s.index)),
    [segments, selectedIndices]
  );

  // 估算切分后的单段平均体积与总体积
  const estimatedTotalBytes = useMemo(() => {
    if (!probe || chosenSegments.length === 0) return 0;
    const chosenDur = chosenSegments.reduce((acc, s) => acc + (s.endSec - s.startSec), 0);
    if (mode === 'copy' && probe.fileName.toLowerCase().endsWith('.mp3')) {
      const ratio = probe.durationSec > 0 ? chosenDur / probe.durationSec : 1;
      return Math.round(probe.sizeBytes * ratio);
    }
    const kbps = Number.parseInt(bitrate, 10) || 96;
    return Math.round((kbps * 1000 * chosenDur) / 8);
  }, [probe, chosenSegments, mode, bitrate]);

  const handleRunSplit = async () => {
    if (!probe || chosenSegments.length === 0 || splitting) return;
    setSplitting(true);
    setSplitError(null);
    setSplitResult(null);
    try {
      const res = await swimClient.splitAudio({
        sourcePath: probe.sourcePath,
        outputSubdir,
        mode,
        bitrate,
        mono,
        segments: chosenSegments,
        generatePlaylist,
        playlistName: outputSubdir,
      });
      setSplitResult(res);
      await onSplitCompleted();
    } catch (err) {
      setSplitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSplitting(false);
    }
  };

  const isSourceMp3 = probe?.fileName.toLowerCase().endsWith('.mp3') ?? false;

  return (
    <div className="sa-pane-main">
      <div className="sa-toolbar">
        <span className="sa-toolbar-title">大文件音频切分器</span>
        <input
          type="text"
          className="sa-input"
          style={{ flex: 1, minWidth: 220, height: 30, fontSize: 12 }}
          placeholder="选择或粘贴超大音频文件路径（支持 .mp3 / 小宇宙 .m4a / .ogg）…"
          value={sourcePath}
          onChange={(e) => setSourcePath(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void loadProbe(sourcePath);
          }}
        />
        <button
          type="button"
          className="sa-btn sa-btn-sm"
          onClick={async () => {
            const picked = await dialogClient.pickAudioFile();
            if (picked) {
              setSourcePath(picked);
              void loadProbe(picked);
            }
          }}
        >
          浏览音频…
        </button>
        <button
          type="button"
          className="sa-btn sa-btn-primary sa-btn-sm"
          disabled={!sourcePath.trim() || probing}
          onClick={() => void loadProbe(sourcePath)}
        >
          {probing ? '解析中…' : '读取音频与章节'}
        </button>
      </div>

      {/* 本地库大文件一键快捷入口 */}
      {!probe && largeLocalFiles.length > 0 && (
        <div
          style={{
            padding: '8px 12px',
            borderBottom: '1px solid var(--sa-border)',
            background: 'var(--sa-surface-subtle)',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            flexWrap: 'wrap',
          }}
        >
          <span style={{ fontSize: 11, color: 'var(--sa-text-2)', fontWeight: 600 }}>
            检测到的本地大文件：
          </span>
          {largeLocalFiles.map((f) => (
            <button
              key={f.path}
              type="button"
              className="sa-btn sa-btn-sm"
              onClick={() => {
                const full = `${library!.rootPath}/${f.path}`;
                setSourcePath(full);
                void loadProbe(full);
              }}
            >
              {f.name.slice(0, 28)} ({formatFileSize(f.size)})
            </button>
          ))}
        </div>
      )}

      {probeError && (
        <div className="sa-alert sa-alert-error" role="alert">
          <span>音频探测失败：{probeError}</span>
        </div>
      )}

      {!probe ? (
        <div className="sa-state-box" style={{ flex: 1 }}>
          <h3>选择一个超长播客或有声书开始切分</h3>
          <p>
            支持自动解析 Show Notes 章节时间戳（如 41 小时合集的 9 集分界点），也支持每 30/45 分钟定长切分；已有 MP3 采用流复制秒级无损切完，1.67G 小宇宙 M4A 支持按需勾选集数并以 96k 单声道高速输出。
          </p>
        </div>
      ) : (
        <div className="sa-split-layout">
          {/* 左侧：切分参数与编码设置 */}
          <aside className="sa-split-config">
            <div
              style={{
                padding: '10px',
                borderRadius: 6,
                background: 'var(--sa-surface)',
                border: '1px solid var(--sa-border)',
              }}
            >
              <div style={{ fontWeight: 600, fontSize: 12.5, wordBreak: 'break-all' }}>
                {probe.title || probe.fileName}
              </div>
              <div
                className="swim-num"
                style={{ fontSize: 11.5, color: 'var(--sa-text-2)', marginTop: 4 }}
              >
                {formatFileSize(probe.sizeBytes)} · 总长 {formatDuration(probe.durationSec)} ·{' '}
                {probe.codecName.toUpperCase()} {Math.round(probe.bitRate / 1000)}kbps ·{' '}
                {probe.channels === 1 ? '单声道' : `${probe.channels}声道`}
              </div>
            </div>

            <div className="sa-form-group">
              <span className="sa-form-label">1. 切分方式</span>
              <SegmentedControl
                ariaLabel="切分策略"
                value={strategy}
                onChange={setStrategy}
                options={[
                  {
                    value: 'chapters',
                    label: '智能章节识别',
                    count: probe.detectedChapters.length,
                  },
                  { value: 'fixed', label: '固定时长均匀切分' },
                ]}
              />
            </div>

            {strategy === 'fixed' ? (
              <div className="sa-form-group">
                <label className="sa-form-label" htmlFor="splitIntervalSelect">
                  每段时长（适合游泳趟数）
                </label>
                <select
                  id="splitIntervalSelect"
                  className="sa-select"
                  value={intervalMin}
                  onChange={(e) => setIntervalMin(Number(e.target.value))}
                >
                  <option value={15}>每 15 分钟一段</option>
                  <option value={30}>每 30 分钟一段（推荐）</option>
                  <option value={45}>每 45 分钟一段</option>
                  <option value={60}>每 60 分钟一段</option>
                  <option value={90}>每 90 分钟一段</option>
                </select>
              </div>
            ) : (
              <div className="sa-form-group">
                <label className="sa-form-label" htmlFor="subdivideSelect">
                  超长章节二次细分（可选）
                </label>
                <select
                  id="subdivideSelect"
                  className="sa-select"
                  value={subdivideMaxMin}
                  onChange={(e) => setSubdivideMaxMin(Number(e.target.value))}
                >
                  <option value={0}>保持原章节完整不细分</option>
                  <option value={30}>单章超过 30 分钟时自动拆小段</option>
                  <option value={45}>单章超过 45 分钟时自动拆小段</option>
                  <option value={60}>单章超过 60 分钟时自动拆小段</option>
                </select>
                <span className="sa-form-hint">
                  例如单集长达 4 小时，开启后会自动切成 45 分钟小节方便水下切换。
                </span>
              </div>
            )}

            <div className="sa-form-group">
              <label className="sa-form-label" htmlFor="encodeModeSelect">
                2. 输出编码与速度
              </label>
              <select
                id="encodeModeSelect"
                className="sa-select"
                value={isSourceMp3 ? mode : 'transcode'}
                disabled={!isSourceMp3}
                onChange={(e) => setMode(e.target.value as 'copy' | 'transcode')}
              >
                {isSourceMp3 && (
                  <option value="copy">⚡ 无损流复制 (-c copy，几秒切完不重编码)</option>
                )}
                <option value="transcode">压缩转码为 MP3（可降码率省一半空间）</option>
              </select>
              {!isSourceMp3 && (
                <span className="sa-form-hint">
                  源文件为 {probe.codecName.toUpperCase()}，将使用输入侧 -ss 快速跳段转码为 Walkman 兼容 MP3。
                </span>
              )}
            </div>

            {(!isSourceMp3 || mode === 'transcode') && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <div className="sa-form-group">
                  <label className="sa-form-label" htmlFor="splitBitrateSelect">
                    比特率
                  </label>
                  <select
                    id="splitBitrateSelect"
                    className="sa-select"
                    value={bitrate}
                    onChange={(e) =>
                      setBitrate(e.target.value as '64k' | '96k' | '128k' | '192k')
                    }
                  >
                    <option value="64k">64 kbps (极省空间)</option>
                    <option value="96k">96 kbps (人声推荐)</option>
                    <option value="128k">128 kbps (标准)</option>
                    <option value="192k">192 kbps (音乐级)</option>
                  </select>
                </div>
                <div className="sa-form-group">
                  <span className="sa-form-label">声道</span>
                  <label
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      height: 32,
                      fontSize: 12,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={mono}
                      onChange={(e) => setMono(e.target.checked)}
                    />
                    单声道合并
                  </label>
                </div>
              </div>
            )}

            <div className="sa-form-group">
              <label className="sa-form-label" htmlFor="outputSubdirInput">
                3. 保存到本地库子目录
              </label>
              <input
                id="outputSubdirInput"
                type="text"
                className="sa-input"
                value={outputSubdir}
                onChange={(e) => setOutputSubdir(e.target.value)}
              />
            </div>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={generatePlaylist}
                onChange={(e) => setGeneratePlaylist(e.target.checked)}
              />
              同时生成配套 `.m3u` 顺序播放列表
            </label>

            <div
              style={{
                padding: '8px 10px',
                borderRadius: 6,
                background: 'var(--sa-accent-soft)',
                fontSize: 12,
                color: 'var(--sa-accent)',
              }}
            >
              已选 <strong className="swim-num">{chosenSegments.length}</strong> 段 · 预计总大小{' '}
              <strong className="swim-num">{formatFileSize(estimatedTotalBytes)}</strong>
            </div>

            <button
              type="button"
              className="sa-btn sa-btn-primary"
              style={{ height: 36 }}
              disabled={splitting || chosenSegments.length === 0}
              onClick={() => void handleRunSplit()}
            >
              {splitting
                ? `正在切分 ${
                    liveProgress && liveProgress.eventType === 'split'
                      ? `${liveProgress.current}/${liveProgress.total} (${liveProgress.percent}%)`
                      : '…'
                  }`
                : `开始切分已选 ${chosenSegments.length} 段`}
            </button>
          </aside>

          {/* 右侧：分段预览表与结果操作 */}
          <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' }}>
            <div className="sa-toolbar">
              <span style={{ fontSize: 12, fontWeight: 600 }}>
                切分片段预览（可取消不需要的集数，直接修改标题）
              </span>
              <InputFilter
                value={segFilter}
                onChange={setSegFilter}
                placeholder="过滤章节标题…"
                compact
                matchCount={visibleSegments.length}
                totalCount={segments.length}
              />
              <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="sa-btn sa-btn-sm"
                  disabled={splitting}
                  onClick={() => setSelectedIndices(new Set(segments.map((s) => s.index)))}
                >
                  全选
                </button>
                <button
                  type="button"
                  className="sa-btn sa-btn-sm"
                  disabled={splitting}
                  onClick={() => setSelectedIndices(new Set())}
                >
                  清空勾选
                </button>
              </div>
            </div>

            {splitError && (
              <div className="sa-alert sa-alert-error" role="alert">
                <span>切分失败：{splitError}</span>
              </div>
            )}

            {splitResult && (
              <div className="sa-alert sa-alert-info" role="status">
                <div>
                  <strong>
                    已完成切分：生成 {splitResult.createdFiles.length} 个 MP3 文件
                    {splitResult.playlistPath ? ` 与播放列表 ${splitResult.playlistPath}` : ''}
                  </strong>
                  {splitResult.failedSegments.length > 0 && (
                    <div style={{ color: 'var(--sa-red)', marginTop: 2 }}>
                      失败 {splitResult.failedSegments.length} 段：
                      {splitResult.failedSegments.map((f) => `${f.path} (${f.error})`).join('；')}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="sa-btn sa-btn-primary sa-btn-sm"
                  onClick={() => {
                    const actions: SyncActionItem[] = splitResult.createdFiles.map((rel) => ({
                      action: 'copy_music',
                      path: rel,
                      sizeDeltaBytes: Math.round(
                        estimatedTotalBytes / Math.max(1, splitResult.createdFiles.length)
                      ),
                    }));
                    if (splitResult.playlistPath) {
                      actions.push({
                        action: 'sync_playlist',
                        path: splitResult.playlistPath,
                        sizeDeltaBytes: 1024,
                      });
                    }
                    onQueueSplitOutputs(actions);
                  }}
                >
                  全部加入 Walkman 待同步清单 →
                </button>
              </div>
            )}

            <div
              className="sa-table-header"
              style={{ gridTemplateColumns: '26px 46px minmax(200px, 1fr) 128px 82px 72px' }}
            >
              <span />
              <span>序号</span>
              <span>输出片段标题</span>
              <span>起止时间</span>
              <span style={{ textAlign: 'right' }}>片段时长</span>
              <span style={{ textAlign: 'right' }}>定点试听</span>
            </div>

            <div className="sa-table-viewport">
              {visibleSegments.map((seg) => {
                const checked = selectedIndices.has(seg.index);
                const dur = Math.max(0, seg.endSec - seg.startSec);
                return (
                  <div
                    key={seg.index}
                    className={`sa-row${checked ? '' : ''}`}
                    style={{ gridTemplateColumns: '26px 46px minmax(200px, 1fr) 128px 82px 72px' }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={splitting}
                      onChange={(e) => {
                        const next = new Set(selectedIndices);
                        if (e.target.checked) next.add(seg.index);
                        else next.delete(seg.index);
                        setSelectedIndices(next);
                      }}
                    />
                    <span className="swim-num" style={{ color: 'var(--sa-text-3)', fontSize: 12 }}>
                      #{String(seg.index).padStart(2, '0')}
                    </span>
                    <input
                      type="text"
                      className="sa-input"
                      style={{ height: 26, fontSize: 12, padding: '0 6px' }}
                      value={seg.title}
                      disabled={splitting}
                      onChange={(e) => {
                        const val = e.target.value;
                        setSegments((prev) =>
                          prev.map((item) =>
                            item.index === seg.index ? { ...item, title: val } : item
                          )
                        );
                      }}
                    />
                    <span className="swim-num swim-mono" style={{ color: 'var(--sa-text-2)' }}>
                      {formatDuration(seg.startSec)}–{formatDuration(seg.endSec)}
                    </span>
                    <span
                      className="swim-num"
                      style={{ textAlign: 'right', fontSize: 12, color: 'var(--sa-text-2)' }}
                    >
                      {formatDuration(dur)}
                    </span>
                    <div style={{ textAlign: 'right' }}>
                      <button
                        type="button"
                        className="sa-btn sa-btn-sm"
                        title={`从 ${formatDuration(seg.startSec)} 处试听`}
                        onClick={() => {
                          if (library && probe.sourcePath.startsWith(library.rootPath)) {
                            const rel = probe.sourcePath.slice(library.rootPath.length + 1);
                            onPreviewAtTime(rel, 'local', seg.startSec, seg.title);
                          } else {
                            onPreviewAtTime(probe.sourcePath, 'external', seg.startSec, seg.title);
                          }
                        }}
                      >
                        ▶ 听起点
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
