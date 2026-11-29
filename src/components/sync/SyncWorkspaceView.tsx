/**
 * SyncWorkspaceView：本地 MP3 工作区与 Walkman 设备的拷贝工作台。
 *
 * 行为路径：
 * - 左栏用「本地库 / 设备」两个页签分开显示目录。本地可以有多层子目录，设备只有一层；两边只是拷贝关系，不按目录对齐；
 * - 中栏：虚拟滚动文件表（`ROW_H = 36` 与 CSS `--sa-row-h` 同源）。本地页签看待拷贝 / 已在两边 / 大小不同，设备页签看设备上已有的文件；
 * - 单击选中查看详情，双击直接试听；超大文件（> 250 MB）自动显示「送去切分」快捷按钮；
 * - 右栏：曲目检查器，提供试听、加入/取消拷贝清单、送入音频切分器、加入当前播放列表草稿；
 * - 设备页签可把整个文件夹加入删除清单。删除只作用于设备副本，不回看本地目录，也不删除本地文件；
 * - 检测到设备上存在 macOS `._*` AppleDouble 或 `.partial/.tmp` 垃圾文件时，提供一键加入清理队列。
 *
 * 副作用：监听虚拟滚动容器 scroll 与 ResizeObserver 容器高度变化。
 * Lab：`/dev` → SyncWorkspaceView
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DeviceSnapshot,
  LibrarySnapshot,
  SyncActionItem,
  SyncDiffItem,
} from '@/gen/swim_sync';
import type { CatalogSide, SyncFilterMode } from '@/prefs/storage';
import { InputFilter } from '@/components/common/InputFilter';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import {
  buildDeviceFolderRemoval,
  computeSyncDiff,
  folderMatches,
  rowOnCatalogSide,
} from '@/utils/syncModel';
import { formatFileSize } from '@/format';

/** 虚拟滚动行高常量（必须与 styles/app.css 中 `--sa-row-h: 36px` 严格同源） */
export const ROW_H = 36;
const LARGE_FILE_THRESHOLD = 250 * 1024 * 1024; // 250 MB 以上提示切分

export interface SyncWorkspaceViewProps {
  library: LibrarySnapshot | null;
  device: DeviceSnapshot | null;
  loading: boolean;
  error: string | null;
  filterMode: SyncFilterMode;
  onFilterModeChange: (mode: SyncFilterMode) => void;
  catalogSide: CatalogSide;
  onCatalogSideChange: (side: CatalogSide) => void;
  sidebarWidth: number;
  onSidebarWidthChange: (w: number) => void;
  inspectorOpen: boolean;
  queuedKeys: Set<string>;
  onToggleAction: (item: SyncActionItem) => void;
  onBatchQueueActions: (items: SyncActionItem[]) => void;
  onOpenSyncPreview: () => void;
  onPlayTrack: (area: 'local' | 'device', path: string, title: string) => void;
  onSendToSplitter: (absPath: string) => void;
  onAddToPlaylistDraft: (relPath: string, title: string) => void;
  onChangeLibraryRoot: () => void;
  onRefresh: () => void;
}

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  local_only: { label: '待拷贝', cls: 'sa-tag-blue' },
  synced: { label: '两边都有', cls: 'sa-tag-green' },
  modified: { label: '大小不同', cls: 'sa-tag-amber' },
  device_only: { label: '仅在设备', cls: 'sa-tag-neutral' },
};

export const SyncWorkspaceView: React.FC<SyncWorkspaceViewProps> = ({
  library,
  device,
  loading,
  error,
  filterMode,
  onFilterModeChange,
  catalogSide,
  onCatalogSideChange,
  sidebarWidth,
  onSidebarWidthChange,
  inspectorOpen,
  queuedKeys,
  onToggleAction,
  onBatchQueueActions,
  onOpenSyncPreview,
  onPlayTrack,
  onSendToSplitter,
  onAddToPlaylistDraft,
  onChangeLibraryRoot,
  onRefresh,
}) => {
  const [selectedBySide, setSelectedBySide] = useState<Record<CatalogSide, string | null>>({
    local: null,
    device: null,
  });
  const selectedFolder = selectedBySide[catalogSide];
  const setSelectedFolder = (folder: string | null) => {
    setSelectedBySide((prev) => ({ ...prev, [catalogSide]: folder }));
  };
  const switchCatalogSide = (side: CatalogSide) => {
    if (side === catalogSide) return;
    onCatalogSideChange(side);
    if (filterMode === 'local_only' || filterMode === 'device_only') {
      onFilterModeChange('all');
    }
  };
  const [folderFilter, setFolderFilter] = useState('');
  const [trackFilter, setTrackFilter] = useState('');
  const [selectedPath, setSelectedPath] = useState<string | null>(null);

  // 虚拟滚动状态
  const viewportRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(520);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height;
      if (h && h > 0) setViewportH(h);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const allDiff = useMemo(() => computeSyncDiff(library, device), [library, device]);

  const counts = useMemo(() => {
    const c = { all: allDiff.length, local_only: 0, synced: 0, modified: 0, device_only: 0 };
    for (const d of allDiff) {
      if (d.status in c) c[d.status as keyof typeof c]++;
    }
    return c;
  }, [allDiff]);

  const sideRows = useMemo(
    () => allDiff.filter((row) => rowOnCatalogSide(row.status, catalogSide)),
    [allDiff, catalogSide]
  );

  const sideFolders = useMemo(() => {
    const names = catalogSide === 'local' ? library?.folders ?? [] : device?.musicFolders ?? [];
    return [...names].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }, [catalogSide, library, device]);

  const visibleFolders = useMemo(() => {
    const q = folderFilter.trim().toLowerCase();
    return q ? sideFolders.filter((f) => f.toLowerCase().includes(q)) : sideFolders;
  }, [sideFolders, folderFilter]);

  const filteredRows = useMemo(() => {
    const q = trackFilter.trim().toLowerCase();
    return sideRows.filter((row) => {
      if (filterMode !== 'all' && row.status !== filterMode) return false;
      if (!folderMatches(row.folder, selectedFolder)) return false;
      if (q && !row.path.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [sideRows, filterMode, selectedFolder, trackFilter]);

  const selectedItem: SyncDiffItem | null = useMemo(
    () => allDiff.find((r) => r.path === selectedPath) ?? filteredRows[0] ?? null,
    [allDiff, filteredRows, selectedPath]
  );

  // 虚拟列表切片计算
  const totalHeight = filteredRows.length * ROW_H;
  const overscan = 8;
  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_H) - overscan);
  const endIdx = Math.min(
    filteredRows.length,
    Math.ceil((scrollTop + viewportH) / ROW_H) + overscan
  );
  const virtualSlice = filteredRows.slice(startIdx, endIdx);

  // 拖拽调整左侧文件夹栏宽度
  const startDragSidebar = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(380, Math.max(150, startW + (ev.clientX - startX)));
      onSidebarWidthChange(next);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const defaultActionForRow = (row: SyncDiffItem): SyncActionItem => {
    if (row.status === 'local_only') {
      return { action: 'copy_music', path: row.path, sizeDeltaBytes: row.localSize };
    }
    if (row.status === 'modified') {
      return {
        action: 'replace_music',
        path: row.path,
        sizeDeltaBytes: row.localSize - row.deviceSize,
      };
    }
    return { action: 'remove_music', path: row.path, sizeDeltaBytes: -row.deviceSize };
  };

  const junkFiles = device?.junkFiles ?? [];
  const selectedDeviceFolderBytes = useMemo(() => {
    if (catalogSide !== 'device' || !selectedFolder) return 0;
    return (device?.musicFiles ?? [])
      .filter((file) => folderMatches(file.folder, selectedFolder))
      .reduce((sum, file) => sum + file.size, 0);
  }, [catalogSide, selectedFolder, device]);
  const queueDeviceFolderRemoval = () => {
    if (!selectedFolder) return;
    onBatchQueueActions([
      buildDeviceFolderRemoval(selectedFolder, device?.musicFiles ?? []),
    ]);
    onOpenSyncPreview();
  };

  return (
    <div className="sa-body">
      {/* 左栏：文件夹树 */}
      <aside className="sa-pane-left" style={{ width: sidebarWidth }} aria-label="目录筛选">
        <div className="sa-tree-head">
          <div className="sa-side-tabs" role="tablist" aria-label="目录来源">
            <button
              type="button"
              role="tab"
              aria-selected={catalogSide === 'local'}
              className={catalogSide === 'local' ? 'active' : ''}
              onClick={() => switchCatalogSide('local')}
            >
              本地库
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={catalogSide === 'device'}
              className={catalogSide === 'device' ? 'active' : ''}
              onClick={() => switchCatalogSide('device')}
            >
              设备
            </button>
          </div>
          <span className="swim-num" style={{ fontSize: 11, color: 'var(--sa-text-3)' }}>
            {sideFolders.length}
          </span>
        </div>
        <div style={{ padding: '6px 8px', borderBottom: '1px solid var(--sa-border)' }}>
          <InputFilter
            value={folderFilter}
            onChange={setFolderFilter}
            placeholder={catalogSide === 'local' ? '过滤本地文件夹…' : '过滤设备文件夹…'}
            compact
            matchCount={visibleFolders.length}
            totalCount={sideFolders.length}
          />
        </div>
        <div className="sa-tree-scroll">
          <button
            type="button"
            className={`sa-tree-item${selectedFolder === null ? ' active' : ''}`}
            onClick={() => setSelectedFolder(null)}
          >
            <span className="sa-tree-label">
              {catalogSide === 'local' ? '全部本地目录' : '全部设备目录'}
            </span>
            <span className="swim-num">{sideRows.length}</span>
          </button>
          {visibleFolders.length === 0 ? (
            <div className="sa-tree-empty">
              {catalogSide === 'local' ? '本地库还没有子目录' : '设备上还没有文件夹'}
            </div>
          ) : (
            visibleFolders.map((folder) => (
              <button
                key={folder}
                type="button"
                className={`sa-tree-item${selectedFolder === folder ? ' active' : ''}`}
                title={folder}
                onClick={() => setSelectedFolder(folder)}
              >
                <span className="sa-tree-label">
                  {catalogSide === 'local' && folder.includes('/') ? '└ ' : '▸ '}
                  {folder}
                </span>
              </button>
            ))
          )}
        </div>
        {catalogSide === 'device' && selectedFolder && (
          <div className="sa-tree-foot">
            <button
              type="button"
              className="sa-btn sa-btn-danger sa-btn-sm"
              title="只删除设备上的这个文件夹，不影响本地库"
              onClick={queueDeviceFolderRemoval}
            >
              删除此文件夹
            </button>
            <span className="swim-num">
              {selectedDeviceFolderBytes > 0 ? formatFileSize(selectedDeviceFolderBytes) : '空'}
            </span>
          </div>
        )}
      </aside>

      <div
        className="sa-resizer"
        title="拖动调整目录栏宽度（双击恢复默认）"
        onMouseDown={startDragSidebar}
        onDoubleClick={() => onSidebarWidthChange(210)}
      />

      {/* 中栏：主表格区 */}
      <main className="sa-pane-main">
        <div className="sa-toolbar">
          <SegmentedControl
            ariaLabel="拷贝状态过滤"
            value={filterMode}
            onChange={onFilterModeChange}
            options={
              catalogSide === 'local'
                ? [
                    { value: 'all', label: '全部', count: counts.all - counts.device_only },
                    { value: 'local_only', label: '待拷贝', count: counts.local_only },
                    { value: 'synced', label: '两边都有', count: counts.synced },
                    { value: 'modified', label: '大小不同', count: counts.modified },
                  ]
                : [
                    { value: 'all', label: '全部', count: counts.all - counts.local_only },
                    { value: 'device_only', label: '仅在设备', count: counts.device_only },
                    { value: 'synced', label: '两边都有', count: counts.synced },
                    { value: 'modified', label: '大小不同', count: counts.modified },
                  ]
            }
          />

          <InputFilter
            value={trackFilter}
            onChange={setTrackFilter}
            placeholder="过滤曲目名称或路径…"
            matchCount={filteredRows.length}
            totalCount={allDiff.length}
          />

          <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="sa-btn sa-btn-sm"
              title={`当前本地工作区：${library?.rootPath ?? ''}`}
              onClick={onChangeLibraryRoot}
            >
              更换本地库
            </button>
            {catalogSide === 'local' ? (
              <button
                type="button"
                className="sa-btn sa-btn-sm"
                disabled={filteredRows.filter((r) => r.status === 'local_only').length === 0}
                title="把当前筛选里不超过 250MB 的本地文件加入拷贝清单"
                onClick={() => {
                  const candidates = filteredRows
                    .filter((r) => r.status === 'local_only' && r.localSize <= LARGE_FILE_THRESHOLD)
                    .map((r) => ({
                      action: 'copy_music',
                      path: r.path,
                      sizeDeltaBytes: r.localSize,
                    }));
                  onBatchQueueActions(candidates);
                }}
              >
                全选待拷贝
              </button>
            ) : (
              <button
                type="button"
                className="sa-btn sa-btn-sm"
                disabled={filteredRows.filter((r) => r.deviceSize > 0).length === 0}
                title="只把当前筛选里的设备文件加入删除清单，不删除本地文件"
                onClick={() => {
                  onBatchQueueActions(
                    filteredRows
                      .filter((r) => r.deviceSize > 0)
                      .map((r) => ({
                        action: 'remove_music',
                        path: r.path,
                        sizeDeltaBytes: -r.deviceSize,
                      }))
                  );
                }}
              >
                全选设备文件删除
              </button>
            )}
            {junkFiles.length > 0 && (
              <button
                type="button"
                className="sa-btn sa-btn-sm"
                title={`发现设备上存在 ${junkFiles.length} 个 macOS ._* 或 .tmp 残留文件，点击加入清理队列`}
                onClick={() =>
                  onBatchQueueActions(
                    junkFiles.map((j) => ({
                      action: 'clean_junk',
                      path: j.path,
                      sizeDeltaBytes: -j.size,
                    }))
                  )
                }
              >
                清理残留 ({junkFiles.length})
              </button>
            )}
            <button
              type="button"
              className="sa-btn sa-btn-primary sa-btn-sm"
              onClick={onOpenSyncPreview}
              title="预览并确认同步计划 (Ctrl/Cmd + Shift + S)"
            >
              预览写入 ({queuedKeys.size})
            </button>
          </div>
        </div>

        {error && (
          <div className="sa-alert sa-alert-error" role="alert">
            <span>读取失败：{error}</span>
            <button type="button" className="sa-btn sa-btn-sm" onClick={onRefresh}>
              重试
            </button>
          </div>
        )}

        <div className="sa-table-header sa-sync-cols">
          <span />
          <span>音频文件（双击试听）</span>
          <span>同步状态</span>
          <span style={{ textAlign: 'right' }}>本地大小</span>
          <span style={{ textAlign: 'right' }}>设备大小</span>
          <span style={{ textAlign: 'right' }}>快捷操作</span>
        </div>

        <div
          ref={viewportRef}
          className="sa-table-viewport"
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        >
          {loading && allDiff.length === 0 ? (
            <div className="sa-state-box">
              <h3>正在扫描本地工作区与 Walkman…</h3>
              <p>正在并发索引 MP3 目录与设备容量水位</p>
            </div>
          ) : allDiff.length === 0 ? (
            <div className="sa-state-box">
              <h3>{catalogSide === 'local' ? '本地库还没有 MP3' : '设备上还没有音频'}</h3>
              <p>
                {catalogSide === 'local'
                  ? '可前往「数据源导入」导入音频，或更换本地库目录。'
                  : '把本地库里的文件拷过去之后，会显示在这里。'}
              </p>
            </div>
          ) : filteredRows.length === 0 ? (
            <div className="sa-state-box">
              <h3>当前筛选条件下没有匹配曲目</h3>
              <p>
                已启用筛选（{catalogSide === 'local' ? '本地' : '设备'}目录：
                {selectedFolder ?? '全部'}，状态：{filterMode}）
              </p>
              <button
                type="button"
                className="sa-btn"
                onClick={() => {
                  setTrackFilter('');
                  setSelectedFolder(null);
                  onFilterModeChange('all');
                }}
              >
                清除全部筛选条件
              </button>
            </div>
          ) : (
            <div style={{ height: totalHeight, position: 'relative' }}>
              <div
                style={{
                  position: 'absolute',
                  top: startIdx * ROW_H,
                  left: 0,
                  right: 0,
                }}
              >
                {virtualSlice.map((row) => {
                  const act = defaultActionForRow(row);
                  const key = `${act.action}:${act.path}`;
                  const isQueued = queuedKeys.has(key);
                  const isSelected = selectedItem?.path === row.path;
                  const badge = STATUS_BADGE[row.status] ?? STATUS_BADGE.local_only;
                  const isHuge = row.localSize > LARGE_FILE_THRESHOLD;

                  return (
                    <div
                      key={row.path}
                      className={`sa-row sa-sync-cols${isSelected ? ' selected' : ''}`}
                      onClick={() => setSelectedPath(row.path)}
                      onDoubleClick={() => {
                        const area = row.localSize > 0 ? 'local' : 'device';
                        onPlayTrack(area, row.path, row.name);
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={isQueued}
                        aria-label={
                          act.action === 'remove_music'
                            ? `加入设备删除清单: ${row.name}`
                            : `加入拷贝清单: ${row.name}`
                        }
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => onToggleAction(act)}
                      />

                      <div className="sa-cell-ellipsis" title={row.path}>
                        <span style={{ fontWeight: 500 }}>{row.name}</span>
                        {row.folder && <span className="sa-cell-sub">{row.folder}</span>}
                      </div>

                      <div>
                        <span className={`sa-tag ${badge.cls}`}>{badge.label}</span>
                      </div>

                      <div className="swim-num" style={{ textAlign: 'right', fontSize: 12 }}>
                        {row.localSize > 0 ? formatFileSize(row.localSize) : '—'}
                      </div>

                      <div className="swim-num" style={{ textAlign: 'right', fontSize: 12 }}>
                        {row.deviceSize > 0 ? formatFileSize(row.deviceSize) : '—'}
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'flex-end',
                          gap: 4,
                        }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {isHuge && library ? (
                          <button
                            type="button"
                            className="sa-btn sa-btn-sm"
                            style={{ borderColor: '#f59e0b', color: 'var(--sa-amber)' }}
                            title="单文件超过 250MB，建议先切分为多段再同步到 Walkman"
                            onClick={() => onSendToSplitter(`${library.rootPath}/${row.path}`)}
                          >
                            切分大文件
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="sa-btn sa-btn-sm"
                            onClick={() => {
                              const area = row.localSize > 0 ? 'local' : 'device';
                              onPlayTrack(area, row.path, row.name);
                            }}
                          >
                            ▶ 试听
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </main>

      {/* 右栏：选中曲目详情与动作检查器 */}
      {inspectorOpen && (
        <aside className="sa-pane-right" style={{ width: 280 }} aria-label="音频详情检查器">
          <div className="sa-tree-head">
            <span>音频检查器</span>
          </div>
          {selectedItem ? (
            <div className="sa-inspector-body">
              <h3 className="sa-inspector-title">{selectedItem.name}</h3>
              <div>
                <span className={`sa-tag ${(STATUS_BADGE[selectedItem.status] ?? STATUS_BADGE.local_only).cls}`}>
                  {(STATUS_BADGE[selectedItem.status] ?? STATUS_BADGE.local_only).label}
                </span>
              </div>

              <div className="sa-kv-list">
                <span className="sa-kv-key">相对路径</span>
                <span className="sa-kv-val swim-mono">{selectedItem.path}</span>
                <span className="sa-kv-key">所属目录</span>
                <span className="sa-kv-val">{selectedItem.folder || '根目录'}</span>
                <span className="sa-kv-key">本地体积</span>
                <span className="sa-kv-val swim-num">
                  {selectedItem.localSize > 0 ? formatFileSize(selectedItem.localSize) : '不存在'}
                </span>
                <span className="sa-kv-key">设备体积</span>
                <span className="sa-kv-val swim-num">
                  {selectedItem.deviceSize > 0
                    ? formatFileSize(selectedItem.deviceSize)
                    : '未同步'}
                </span>
              </div>

              {selectedItem.localSize > LARGE_FILE_THRESHOLD && (
                <div className="sa-alert sa-alert-warn" style={{ margin: 0 }}>
                  <span>
                    该文件达 {formatFileSize(selectedItem.localSize)}，直接拷入运动耳机不便快进定位，建议拆分为章节 MP3。
                  </span>
                </div>
              )}

              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
                <button
                  type="button"
                  className="sa-btn sa-btn-primary"
                  onClick={() =>
                    onPlayTrack(
                      selectedItem.localSize > 0 ? 'local' : 'device',
                      selectedItem.path,
                      selectedItem.name
                    )
                  }
                >
                  ▶ 立即试听
                </button>

                <button
                  type="button"
                  className="sa-btn"
                  onClick={() => onToggleAction(defaultActionForRow(selectedItem))}
                >
                  {queuedKeys.has(
                    `${defaultActionForRow(selectedItem).action}:${selectedItem.path}`
                  )
                    ? '移出写入清单'
                    : selectedItem.status === 'local_only'
                      ? '+ 拷贝到设备'
                      : selectedItem.status === 'modified'
                        ? '↻ 用本地文件覆盖设备'
                        : '− 删除设备上的这个文件'}
                </button>

                {selectedItem.localSize > 0 && library && (
                  <button
                    type="button"
                    className="sa-btn"
                    onClick={() => onSendToSplitter(`${library.rootPath}/${selectedItem.path}`)}
                  >
                    ✂ 送入大文件切分器
                  </button>
                )}

                <button
                  type="button"
                  className="sa-btn"
                  onClick={() => onAddToPlaylistDraft(selectedItem.path, selectedItem.name)}
                >
                  ≡ 加入当前播放列表草稿
                </button>
              </div>
            </div>
          ) : (
            <div className="sa-state-box">
              <p>选择左侧一首音频查看详情或执行切分、加入列表操作</p>
            </div>
          )}
        </aside>
      )}
    </div>
  );
};
