/**
 * PlaylistManagerView：Walkman `.m3u` 播放列表草稿模型编辑器。
 *
 * 行为路径：
 * - 左栏：展示本地工作区草稿播放列表（`.playlists/*.m3u`）与当前连接设备上的已有列表（`MUSIC/*.m3u` / `Playlists/*.m3u`）；
 * - 中栏：当前播放列表草稿曲目表，支持：
 *   - 上移 / 下移调整水下播放顺序；
 *   - 一键随机重排（解决 Sony NW-WS410 机身在 Playlist Mode 下无法开启 Shuffle 的硬件限制）；
 *   - 逐行展示曲目在「本地库」与「当前设备」的存在状态，若有曲目尚未同步到设备，提供「一键补齐缺失曲目到同步队列」；
 *   - 显式保存草稿到本地（`Ctrl/Cmd + S`），与「同步写入 Walkman」两步清晰分离，或一键保存并写入设备；
 * - 右栏：候选曲库快速挑选面板（带文件夹与 InputFilter），点击 `+` 即追加进当前播放列表草稿，底部支持展开查看生成的原始 UTF-8 `.m3u` 文本。
 *
 * 副作用：监听窗口 `Ctrl/Cmd + S` 保存当前草稿（输入框不劫持常规编辑键）；调用 `swimClient.getPlaylist` / `savePlaylist` / `deleteLocalPlaylist`。
 * Lab：`/dev` → PlaylistManagerView
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  DeviceSnapshot,
  LibrarySnapshot,
  PlaylistSummary,
  PlaylistTrack,
  SyncActionItem,
} from '@/gen/swim_sync';
import { swimClient } from '@/api/client';
import { InputFilter } from '@/components/common/InputFilter';
import { serializeM3uPreview, shuffleTracks } from '@/utils/syncModel';
import { formatFileSize } from '@/format';

export interface PlaylistManagerViewProps {
  library: LibrarySnapshot | null;
  device: DeviceSnapshot | null;
  /** 从其他视图（如曲库检查器）追加过来的曲目 */
  pendingAppendTrack: { path: string; title: string } | null;
  onConsumePendingTrack: () => void;
  onPlaylistsChanged: () => Promise<void>;
  onQueueActions: (items: SyncActionItem[]) => void;
  onPlayTrack: (area: 'local' | 'device', path: string, title: string) => void;
}

export const PlaylistManagerView: React.FC<PlaylistManagerViewProps> = ({
  library,
  device,
  pendingAppendTrack,
  onConsumePendingTrack,
  onPlaylistsChanged,
  onQueueActions,
  onPlayTrack,
}) => {
  const [playlistName, setPlaylistName] = useState('晨泳精选');
  const [loadedKey, setLoadedKey] = useState<string>('new');
  const [tracks, setTracks] = useState<PlaylistTrack[]>([]);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);

  const [pickerFilter, setPickerFilter] = useState('');
  const [showRawM3u, setShowRawM3u] = useState(false);

  // 构建本地与设备文件快速查找集合，实时刷新存在状态
  const localPathMap = useMemo(() => {
    const m = new Map<string, number>();
    for (const f of library?.files ?? []) m.set(f.path, f.size);
    return m;
  }, [library]);

  const devicePathSet = useMemo(
    () => new Set((device?.musicFiles ?? []).map((f) => f.path)),
    [device]
  );

  // 消费跨工作台追加过来的单曲
  useEffect(() => {
    if (!pendingAppendTrack) return;
    setTracks((prev) => {
      if (prev.some((t) => t.path === pendingAppendTrack.path)) return prev;
      return [
        ...prev,
        {
          path: pendingAppendTrack.path,
          title: pendingAppendTrack.title.replace(/\.[^.]+$/, ''),
          durationSec: -1,
          existsLocally: localPathMap.has(pendingAppendTrack.path),
          existsOnDevice: devicePathSet.has(pendingAppendTrack.path),
        },
      ];
    });
    setDirty(true);
    setStatusMsg({
      kind: 'info',
      text: `已加入草稿：${pendingAppendTrack.title}（按 Ctrl/Cmd+S 保存）`,
    });
    onConsumePendingTrack();
  }, [pendingAppendTrack, localPathMap, devicePathSet, onConsumePendingTrack]);

  const loadExisting = async (summary: PlaylistSummary) => {
    if (dirty && !window.confirm('当前播放列表草稿有未保存修改，确定放弃修改并切换列表吗？')) {
      return;
    }
    setStatusMsg(null);
    try {
      const doc = await swimClient.getPlaylist({
        location: summary.location,
        relativePath: summary.relativePath,
      });
      setPlaylistName(doc.name);
      setTracks(doc.tracks);
      setLoadedKey(`${summary.location}:${summary.relativePath}`);
      setDirty(false);
    } catch (err) {
      setStatusMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleSave = useCallback(
    async (syncToDevice: boolean) => {
      if (!playlistName.trim()) {
        setStatusMsg({ kind: 'error', text: '请输入播放列表名称' });
        return;
      }
      setSaving(true);
      setStatusMsg(null);
      try {
        const doc = await swimClient.savePlaylist({
          name: playlistName.trim(),
          tracks,
          syncToDevice,
        });
        setPlaylistName(doc.name);
        setTracks(doc.tracks);
        setLoadedKey(`local:${doc.relativePath}`);
        setDirty(false);
        await onPlaylistsChanged();
        setStatusMsg({
          kind: 'info',
          text: syncToDevice
            ? `已保存本地草稿并写入设备 (${doc.relativePath})`
            : `已保存到本地工作区草稿 (${doc.relativePath})`,
        });
      } catch (err) {
        setStatusMsg({
          kind: 'error',
          text: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setSaving(false);
      }
    },
    [playlistName, tracks, onPlaylistsChanged]
  );

  // 绑定 Ctrl/Cmd + S 保存本地草稿
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSave(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSave]);

  const enrichedTracks = useMemo(
    () =>
      tracks.map((t) => ({
        ...t,
        existsLocally: localPathMap.has(t.path),
        existsOnDevice: devicePathSet.has(t.path),
      })),
    [tracks, localPathMap, devicePathSet]
  );

  const missingOnDevice = useMemo(
    () => enrichedTracks.filter((t) => t.existsLocally && !t.existsOnDevice),
    [enrichedTracks]
  );

  // 右侧曲库候选池（合并本地库与设备音频）
  const pickerPool = useMemo(() => {
    const map = new Map<string, { path: string; name: string; size: number }>();
    for (const f of library?.files ?? []) {
      map.set(f.path, { path: f.path, name: f.name, size: f.size });
    }
    for (const f of device?.musicFiles ?? []) {
      if (!map.has(f.path)) {
        map.set(f.path, { path: f.path, name: f.name, size: f.size });
      }
    }
    return [...map.values()].sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
  }, [library, device]);

  const filteredPicker = useMemo(() => {
    const q = pickerFilter.trim().toLowerCase();
    return q ? pickerPool.filter((f) => f.path.toLowerCase().includes(q)) : pickerPool;
  }, [pickerPool, pickerFilter]);

  const moveTrack = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= tracks.length) return;
    const next = [...tracks];
    [next[idx], next[target]] = [next[target], next[idx]];
    setTracks(next);
    setDirty(true);
  };

  return (
    <div className="sa-body">
      {/* 左栏：播放列表清单 */}
      <aside className="sa-pane-left" style={{ width: 220 }} aria-label="播放列表导航">
        <div className="sa-tree-head">
          <span>播放列表</span>
          <button
            type="button"
            className="sa-btn sa-btn-sm"
            onClick={() => {
              if (dirty && !window.confirm('放弃当前未保存修改并新建列表？')) return;
              setPlaylistName('新建游泳歌单');
              setTracks([]);
              setLoadedKey('new');
              setDirty(false);
              setStatusMsg(null);
            }}
          >
            + 新建
          </button>
        </div>

        <div className="sa-tree-scroll">
          <div style={{ padding: '4px 8px', fontSize: 11, color: 'var(--sa-text-3)', fontWeight: 600 }}>
            本地草稿 (.m3u)
          </div>
          {(library?.playlists ?? []).length === 0 ? (
            <div style={{ padding: '4px 8px 10px', fontSize: 11.5, color: 'var(--sa-text-3)' }}>
              暂无本地列表
            </div>
          ) : (
            (library?.playlists ?? []).map((pl) => {
              const key = `${pl.location}:${pl.relativePath}`;
              return (
                <button
                  key={key}
                  type="button"
                  className={`sa-tree-item${loadedKey === key ? ' active' : ''}`}
                  onClick={() => void loadExisting(pl)}
                >
                  <span className="sa-tree-label">≡ {pl.name}</span>
                  <span className="swim-num">{pl.trackCount}</span>
                </button>
              );
            })
          )}

          <div
            style={{
              padding: '10px 8px 4px',
              fontSize: 11,
              color: 'var(--sa-text-3)',
              fontWeight: 600,
              borderTop: '1px solid var(--sa-border)',
              marginTop: 6,
            }}
          >
            当前设备上的列表
          </div>
          {(device?.playlists ?? []).length === 0 ? (
            <div style={{ padding: '4px 8px', fontSize: 11.5, color: 'var(--sa-text-3)' }}>
              设备上暂无 .m3u 列表
            </div>
          ) : (
            (device?.playlists ?? []).map((pl) => {
              const key = `${pl.location}:${pl.relativePath}`;
              return (
                <button
                  key={key}
                  type="button"
                  className={`sa-tree-item${loadedKey === key ? ' active' : ''}`}
                  title={`位置：${pl.location === 'device_music' ? 'MUSIC/' : 'Playlists/'}${pl.fileName}`}
                  onClick={() => void loadExisting(pl)}
                >
                  <span className="sa-tree-label">
                    {pl.name}{' '}
                    <small style={{ opacity: 0.65 }}>
                      ({pl.location === 'device_music' ? 'MUSIC' : 'Playlists'})
                    </small>
                  </span>
                  <span className="swim-num">{pl.trackCount}</span>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* 中栏：草稿曲目排序与保存 */}
      <main className="sa-pane-main">
        <div className="sa-toolbar">
          <input
            type="text"
            className="sa-input"
            style={{ width: 190, height: 30, fontWeight: 600 }}
            value={playlistName}
            aria-label="播放列表名称"
            onChange={(e) => {
              setPlaylistName(e.target.value);
              setDirty(true);
            }}
          />
          <span className="swim-mono" style={{ fontSize: 11, color: 'var(--sa-text-3)' }}>
            .m3u (UTF-8)
          </span>
          {dirty && <span className="sa-tag sa-tag-amber">未保存草稿</span>}

          <div style={{ marginLeft: 'auto', display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="sa-btn sa-btn-sm"
              disabled={tracks.length < 2}
              title="NW-WS410 在播放列表模式下不支持机身随机播放，可在此一键随机打乱顺序"
              onClick={() => {
                setTracks((prev) => shuffleTracks(prev));
                setDirty(true);
              }}
            >
              ⇄ 随机重排
            </button>
            <button
              type="button"
              className="sa-btn sa-btn-sm"
              onClick={() => setShowRawM3u((v) => !v)}
            >
              {showRawM3u ? '隐藏源码' : '预览 M3U'}
            </button>
            {loadedKey.startsWith('local:') && (
              <button
                type="button"
                className="sa-btn sa-btn-danger sa-btn-sm"
                onClick={async () => {
                  if (!window.confirm(`确定删除本地播放列表草稿「${playlistName}.m3u」吗？（不会删除任何 MP3 音频）`)) {
                    return;
                  }
                  const rel = loadedKey.slice('local:'.length);
                  await swimClient.deleteLocalPlaylist({ location: 'local', relativePath: rel });
                  setLoadedKey('new');
                  setTracks([]);
                  setDirty(false);
                  await onPlaylistsChanged();
                }}
              >
                删除草稿
              </button>
            )}
            <button
              type="button"
              className="sa-btn sa-btn-sm"
              disabled={saving}
              title="保存草稿到本地工作区 (Ctrl/Cmd + S)"
              onClick={() => void handleSave(false)}
            >
              保存草稿
            </button>
            <button
              type="button"
              className="sa-btn sa-btn-primary sa-btn-sm"
              disabled={saving || !device?.target.connected}
              title={
                !device?.target.connected
                  ? '当前设备未连接，请先保存本地草稿或切换设备'
                  : '保存草稿并写入 Walkman 的 MUSIC/ 与 Playlists/ 目录'
              }
              onClick={() => void handleSave(true)}
            >
              保存并写入设备
            </button>
          </div>
        </div>

        {statusMsg && (
          <div
            className={`sa-alert ${statusMsg.kind === 'error' ? 'sa-alert-error' : 'sa-alert-info'}`}
            role={statusMsg.kind === 'error' ? 'alert' : 'status'}
          >
            <span>{statusMsg.text}</span>
          </div>
        )}

        {missingOnDevice.length > 0 && device?.target.connected && (
          <div className="sa-alert sa-alert-warn">
            <span>
              列表中有 <strong>{missingOnDevice.length}</strong> 首曲目尚未同步到当前设备，直接写入列表会导致设备跳过缺失曲目。
            </span>
            <button
              type="button"
              className="sa-btn sa-btn-sm"
              onClick={() => {
                onQueueActions(
                  missingOnDevice.map((t) => ({
                    action: 'copy_music',
                    path: t.path,
                    sizeDeltaBytes: localPathMap.get(t.path) ?? 0,
                  }))
                );
                setStatusMsg({
                  kind: 'info',
                  text: `已将 ${missingOnDevice.length} 首缺失曲目加入待同步清单，点击顶栏或曲库「预览同步」即可写入。`,
                });
              }}
            >
              一键将缺失曲目加入同步清单
            </button>
          </div>
        )}

        {showRawM3u && (
          <pre
            className="swim-mono"
            style={{
              margin: '0 12px 8px',
              padding: '8px 10px',
              maxHeight: 130,
              overflow: 'auto',
              background: 'var(--sa-surface-subtle)',
              border: '1px solid var(--sa-border)',
              borderRadius: 6,
            }}
          >
            {serializeM3uPreview(enrichedTracks, false)}
          </pre>
        )}

        <div
          className="sa-table-header"
          style={{ gridTemplateColumns: '42px minmax(180px, 1fr) 120px 134px' }}
        >
          <span>顺序</span>
          <span>曲目与相对路径</span>
          <span>存在状态</span>
          <span style={{ textAlign: 'right' }}>调序 / 操作</span>
        </div>

        <div className="sa-table-viewport">
          {enrichedTracks.length === 0 ? (
            <div className="sa-state-box">
              <h3>播放列表当前为空</h3>
              <p>从右侧「曲库快速添加」面板点击 + 号，即可按游泳节奏编排曲目顺序。</p>
            </div>
          ) : (
            enrichedTracks.map((track, idx) => (
              <div
                key={`${track.path}-${idx}`}
                className="sa-row"
                style={{ gridTemplateColumns: '42px minmax(180px, 1fr) 120px 134px' }}
                onDoubleClick={() =>
                  onPlayTrack(
                    track.existsLocally ? 'local' : 'device',
                    track.path,
                    track.title
                  )
                }
              >
                <span className="swim-num" style={{ color: 'var(--sa-text-3)', fontSize: 12 }}>
                  {idx + 1}
                </span>
                <div className="sa-cell-ellipsis" title={track.path}>
                  <span style={{ fontWeight: 500 }}>{track.title}</span>
                  <span className="sa-cell-sub">{track.path}</span>
                </div>
                <div style={{ display: 'flex', gap: 4 }}>
                  {track.existsOnDevice ? (
                    <span className="sa-tag sa-tag-green">设备已存</span>
                  ) : track.existsLocally ? (
                    <span className="sa-tag sa-tag-blue">仅在本地</span>
                  ) : (
                    <span className="sa-tag sa-tag-red">路径失效</span>
                  )}
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 4 }}>
                  <button
                    type="button"
                    className="sa-icon-btn"
                    style={{ width: 24, height: 24 }}
                    disabled={idx === 0}
                    title="上移"
                    onClick={() => moveTrack(idx, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="sa-icon-btn"
                    style={{ width: 24, height: 24 }}
                    disabled={idx === enrichedTracks.length - 1}
                    title="下移"
                    onClick={() => moveTrack(idx, 1)}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="sa-icon-btn"
                    style={{ width: 24, height: 24 }}
                    title="试听"
                    onClick={() =>
                      onPlayTrack(
                        track.existsLocally ? 'local' : 'device',
                        track.path,
                        track.title
                      )
                    }
                  >
                    ▶
                  </button>
                  <button
                    type="button"
                    className="sa-icon-btn"
                    style={{ width: 24, height: 24, color: 'var(--sa-red)' }}
                    title="从播放列表移除（不删除原文件）"
                    onClick={() => {
                      setTracks((prev) => prev.filter((_, i) => i !== idx));
                      setDirty(true);
                    }}
                  >
                    ✕
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </main>

      {/* 右栏：曲库快速挑选面板 */}
      <aside className="sa-pane-right" style={{ width: 310 }} aria-label="曲库快速添加">
        <div className="sa-tree-head">
          <span>曲库快速添加</span>
          <button
            type="button"
            className="sa-btn sa-btn-sm"
            disabled={filteredPicker.length === 0}
            title="将当前筛选出的全部曲目追加进列表"
            onClick={() => {
              const existing = new Set(tracks.map((t) => t.path));
              const added: PlaylistTrack[] = filteredPicker
                .filter((f) => !existing.has(f.path))
                .map((f) => ({
                  path: f.path,
                  title: f.name.replace(/\.[^.]+$/, ''),
                  durationSec: -1,
                  existsLocally: localPathMap.has(f.path),
                  existsOnDevice: devicePathSet.has(f.path),
                }));
              if (added.length > 0) {
                setTracks((prev) => [...prev, ...added]);
                setDirty(true);
              }
            }}
          >
            全部加入 ({filteredPicker.length})
          </button>
        </div>

        <div style={{ padding: '6px 8px', borderBottom: '1px solid var(--sa-border)' }}>
          <InputFilter
            value={pickerFilter}
            onChange={setPickerFilter}
            placeholder="搜索可添加曲目或切分目录…"
            compact
            matchCount={filteredPicker.length}
            totalCount={pickerPool.length}
          />
        </div>

        <div style={{ flex: 1, overflowY: 'auto' }}>
          {filteredPicker.slice(0, 300).map((f) => {
            const alreadyIn = tracks.some((t) => t.path === f.path);
            return (
              <div
                key={f.path}
                className="sa-row"
                style={{ gridTemplateColumns: 'minmax(0, 1fr) auto', padding: '0 10px' }}
              >
                <div className="sa-cell-ellipsis" title={`${f.path} (${formatFileSize(f.size)})`}>
                  <span style={{ fontSize: 12 }}>{f.name}</span>
                </div>
                <button
                  type="button"
                  className="sa-btn sa-btn-sm"
                  disabled={alreadyIn}
                  onClick={() => {
                    setTracks((prev) => [
                      ...prev,
                      {
                        path: f.path,
                        title: f.name.replace(/\.[^.]+$/, ''),
                        durationSec: -1,
                        existsLocally: localPathMap.has(f.path),
                        existsOnDevice: devicePathSet.has(f.path),
                      },
                    ]);
                    setDirty(true);
                  }}
                >
                  {alreadyIn ? '已添加' : '+ 添加'}
                </button>
              </div>
            );
          })}
        </div>
      </aside>
    </div>
  );
};
