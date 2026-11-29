/**
 * SourcesImportView：多数据源汇聚导入工作台（小宇宙播客 SQLite、QQ 音乐 OGG、网易云 / 本地目录）。
 *
 * 行为路径：
 * - 左栏切换来源：
 *   1. 小宇宙播客（自动检测本机 macOS 容器 `cosmos.db`，读取已下载单集；小体积单集一键批量转入本地工作区，超大单集如 1.67G 41 小时合集直接带简介跳入「音频切分器」按章节转码）；
 *   2. QQ 音乐下载目录（扫描 `.ogg` / `.mp3` / `.flac`，自动比对标记是否已导入本地工作区，支持批量转码导入且保留原件）；
 *   3. 网易云音乐或自定义音频文件夹。
 *
 * 副作用：调用 `cosmosClient` 与 `swimClient.scanExternalSource` / `importExternalFiles`。
 * Lab：`/dev` → SourcesImportView
 */
import React, { useEffect, useMemo, useState } from 'react';
import type {
  EpisodeInfo,
  ExternalSourceFile,
  ProgressEvent,
  WorkspaceConfig,
} from '@/gen/swim_sync';
import { cosmosClient, dialogClient, isTauriRuntime, swimClient } from '@/api/client';
import { InputFilter } from '@/components/common/InputFilter';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import { formatDate, formatDuration, formatFileSize } from '@/format';

export interface SourcesImportViewProps {
  workspace: WorkspaceConfig | null;
  liveProgress: ProgressEvent | null;
  onUpdateWorkspace: (patch: Partial<WorkspaceConfig>) => Promise<void>;
  onImportFinished: () => Promise<void>;
  onSendEpisodeToSplitter: (localPath: string, description: string) => void;
  onPlayExternal: (absPath: string, title: string) => void;
}

type SourceKind = 'cosmos' | 'qq' | 'netease';

export const SourcesImportView: React.FC<SourcesImportViewProps> = ({
  workspace,
  liveProgress,
  onUpdateWorkspace,
  onImportFinished,
  onSendEpisodeToSplitter,
  onPlayExternal,
}) => {
  const [sourceKind, setSourceKind] = useState<SourceKind>('qq');

  // 外部目录扫描状态（QQ音乐 / 网易云）
  const [extFiles, setExtFiles] = useState<ExternalSourceFile[]>([]);
  const [extLoading, setExtLoading] = useState(false);
  const [extExists, setExtExists] = useState(true);
  const [extFilter, setExtFilter] = useState('');
  const [hideImported, setHideImported] = useState(false);
  const [selectedExtPaths, setSelectedExtPaths] = useState<Set<string>>(new Set());
  const [targetSubfolder, setTargetSubfolder] = useState('QQ音乐');
  const [importBitrate, setImportBitrate] = useState('192k');
  const [importing, setImporting] = useState(false);
  const [importReport, setImportReport] = useState<string | null>(null);

  // 小宇宙状态
  const [dbPath, setDbPath] = useState('');
  const [episodes, setEpisodes] = useState<EpisodeInfo[]>([]);
  const [cosmosLoading, setCosmosLoading] = useState(false);
  const [cosmosError, setCosmosError] = useState<string | null>(null);
  const [epFilter, setEpFilter] = useState('');
  const [onlyDownloaded, setOnlyDownloaded] = useState<'downloaded' | 'all'>('downloaded');
  const [selectedEpIds, setSelectedEpIds] = useState<Set<string>>(new Set());

  const currentExtRoot =
    sourceKind === 'qq'
      ? workspace?.qqMusicRoot ?? ''
      : workspace?.neteaseMusicRoot ?? '';

  const scanExternal = async (rootPath: string) => {
    if (!rootPath) return;
    setExtLoading(true);
    setImportReport(null);
    try {
      const res = await swimClient.scanExternalSource({ rootPath });
      setExtExists(res.exists);
      setExtFiles(res.files);
      setSelectedExtPaths(new Set());
    } catch (err) {
      setImportReport(`扫描失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExtLoading(false);
    }
  };

  useEffect(() => {
    if (sourceKind === 'qq') {
      setTargetSubfolder('QQ音乐');
      if (workspace?.qqMusicRoot) void scanExternal(workspace.qqMusicRoot);
    } else if (sourceKind === 'netease') {
      setTargetSubfolder('网易云');
      if (workspace?.neteaseMusicRoot) void scanExternal(workspace.neteaseMusicRoot);
    }
  }, [sourceKind, workspace?.qqMusicRoot, workspace?.neteaseMusicRoot]);

  const detectAndLoadCosmos = async () => {
    setCosmosLoading(true);
    setCosmosError(null);
    try {
      const info = await cosmosClient.autoDetect();
      if (info && info.users[0]) {
        setDbPath(info.users[0].dbPath);
        const list = await cosmosClient.getEpisodes();
        setEpisodes(list);
      } else if (!isTauriRuntime()) {
        setCosmosError('当前为纯浏览器模式；在 Tauri 桌面窗口中会自动直连本机小宇宙 SQLite 缓存。');
      } else {
        setCosmosError('未自动检测到本机小宇宙容器，可手动点击「选择 cosmos.db」加载。');
      }
    } catch (err) {
      setCosmosError(err instanceof Error ? err.message : String(err));
    } finally {
      setCosmosLoading(false);
    }
  };

  useEffect(() => {
    if (sourceKind === 'cosmos' && episodes.length === 0) {
      void detectAndLoadCosmos();
    }
  }, [sourceKind]);

  const filteredExt = useMemo(() => {
    const q = extFilter.trim().toLowerCase();
    return extFiles.filter((f) => {
      if (hideImported && f.alreadyImported) return false;
      if (q && !f.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [extFiles, extFilter, hideImported]);

  const filteredEpisodes = useMemo(() => {
    const q = epFilter.trim().toLowerCase();
    return episodes.filter((ep) => {
      if (onlyDownloaded === 'downloaded' && !ep.isDownloaded) return false;
      if (
        q &&
        !(ep.title || '').toLowerCase().includes(q) &&
        !(ep.podcastTitle || '').toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [episodes, epFilter, onlyDownloaded]);

  const runExtImport = async () => {
    if (selectedExtPaths.size === 0 || importing) return;
    setImporting(true);
    setImportReport(null);
    try {
      const res = await swimClient.importExternalFiles({
        sourcePaths: [...selectedExtPaths],
        targetSubfolder,
        bitrate: importBitrate,
      });
      await onImportFinished();
      await scanExternal(currentExtRoot);
      const failText = res.outcomes
        .filter((o) => !o.success)
        .map((o) => `${o.path}: ${o.error}`)
        .join('；');
      setImportReport(
        `导入完成：成功 ${res.succeeded} 首，失败 ${res.failed} 首${failText ? `（${failText}）` : ''}`
      );
    } catch (err) {
      setImportReport(`导入出错：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setImporting(false);
    }
  };

  const runCosmosExport = async () => {
    if (selectedEpIds.size === 0 || importing || !workspace) return;
    setImporting(true);
    setImportReport(null);
    try {
      const outDir = `${workspace.libraryRoot}/小宇宙播客`;
      const results = await cosmosClient.convertBatch([...selectedEpIds], outDir);
      const ok = results.filter((r) => r.success).length;
      const fail = results.length - ok;
      await onImportFinished();
      setImportReport(`已导出到本地工作区「小宇宙播客」目录：成功 ${ok} 集，失败 ${fail} 集`);
    } catch (err) {
      setImportReport(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="sa-body">
      {/* 左侧来源导航 */}
      <aside className="sa-pane-left" style={{ width: 210 }} aria-label="外部数据源选择">
        <div className="sa-tree-head">
          <span>外部音源接入</span>
        </div>
        <div className="sa-tree-scroll">
          <button
            type="button"
            className={`sa-tree-item${sourceKind === 'qq' ? ' active' : ''}`}
            onClick={() => setSourceKind('qq')}
          >
            <span className="sa-tree-label">♫ QQ 音乐 (OGG 转 MP3)</span>
          </button>
          <button
            type="button"
            className={`sa-tree-item${sourceKind === 'cosmos' ? ' active' : ''}`}
            onClick={() => setSourceKind('cosmos')}
          >
            <span className="sa-tree-label">◉ 小宇宙播客缓存</span>
          </button>
          <button
            type="button"
            className={`sa-tree-item${sourceKind === 'netease' ? ' active' : ''}`}
            onClick={() => setSourceKind('netease')}
          >
            <span className="sa-tree-label">♪ 网易云 / 其他目录</span>
          </button>
        </div>
      </aside>

      {/* 主内容区 */}
      <main className="sa-pane-main">
        {sourceKind !== 'cosmos' ? (
          <>
            <div className="sa-toolbar">
              <span className="sa-toolbar-title">
                {sourceKind === 'qq' ? 'QQ 音乐导入' : '外部音乐目录'}
              </span>
              <span className="sa-toolbar-sub" title={currentExtRoot}>
                {currentExtRoot}
              </span>
              <button
                type="button"
                className="sa-btn sa-btn-sm"
                onClick={async () => {
                  const picked = await dialogClient.pickFolder('选择音频来源目录');
                  if (picked) {
                    if (sourceKind === 'qq') {
                      await onUpdateWorkspace({ qqMusicRoot: picked });
                    } else {
                      await onUpdateWorkspace({ neteaseMusicRoot: picked });
                    }
                  }
                }}
              >
                更换目录…
              </button>

              <InputFilter
                value={extFilter}
                onChange={setExtFilter}
                placeholder="搜索歌曲名…"
                matchCount={filteredExt.length}
                totalCount={extFiles.length}
              />

              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={hideImported}
                  onChange={(e) => setHideImported(e.target.checked)}
                />
                隐藏已导入
              </label>

              <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: 11.5, color: 'var(--sa-text-3)' }}>导入到子目录:</span>
                <input
                  type="text"
                  className="sa-input"
                  style={{ width: 96, height: 28, fontSize: 12 }}
                  value={targetSubfolder}
                  onChange={(e) => setTargetSubfolder(e.target.value)}
                />
                <select
                  className="sa-select"
                  style={{ height: 28, fontSize: 12 }}
                  value={importBitrate}
                  onChange={(e) => setImportBitrate(e.target.value)}
                >
                  <option value="128k">128k</option>
                  <option value="192k">192k</option>
                  <option value="320k">320k</option>
                </select>
                <button
                  type="button"
                  className="sa-btn sa-btn-sm"
                  onClick={() => {
                    const selectable = filteredExt.filter((f) => f.supported && !f.alreadyImported);
                    setSelectedExtPaths(new Set(selectable.map((f) => f.sourcePath)));
                  }}
                >
                  全选未导入
                </button>
                <button
                  type="button"
                  className="sa-btn sa-btn-primary sa-btn-sm"
                  disabled={importing || selectedExtPaths.size === 0}
                  onClick={() => void runExtImport()}
                >
                  {importing
                    ? `转码中 ${
                        liveProgress?.eventType === 'import'
                          ? `${liveProgress.current}/${liveProgress.total}`
                          : '…'
                      }`
                    : `转入工作区 (${selectedExtPaths.size})`}
                </button>
              </div>
            </div>

            {importReport && (
              <div className="sa-alert sa-alert-info" role="status">
                <span>{importReport}</span>
              </div>
            )}

            <div
              className="sa-table-header"
              style={{ gridTemplateColumns: '26px minmax(220px, 1fr) 76px 96px 88px 80px' }}
            >
              <span />
              <span>源文件名（保留原件不删除）</span>
              <span>格式</span>
              <span>导入状态</span>
              <span style={{ textAlign: 'right' }}>大小</span>
              <span style={{ textAlign: 'right' }}>试听</span>
            </div>

            <div className="sa-table-viewport">
              {extLoading ? (
                <div className="sa-state-box">
                  <h3>正在扫描音频目录…</h3>
                </div>
              ) : !extExists ? (
                <div className="sa-state-box">
                  <h3>目录不存在：{currentExtRoot}</h3>
                  <p>点击上方「更换目录…」选择你的 QQ 音乐或本地下载文件夹。</p>
                </div>
              ) : filteredExt.length === 0 ? (
                <div className="sa-state-box">
                  <h3>没有待显示的音频文件</h3>
                  <p>当前目录下没有匹配的音频，或已全部导入本地工作区。</p>
                </div>
              ) : (
                filteredExt.map((f) => {
                  const checked = selectedExtPaths.has(f.sourcePath);
                  return (
                    <div
                      key={f.sourcePath}
                      className="sa-row"
                      style={{
                        gridTemplateColumns: '26px minmax(220px, 1fr) 76px 96px 88px 80px',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!f.supported || importing}
                        title={!f.supported ? '加密格式需先在原客户端解锁导出标准音频' : undefined}
                        onChange={(e) => {
                          const next = new Set(selectedExtPaths);
                          if (e.target.checked) next.add(f.sourcePath);
                          else next.delete(f.sourcePath);
                          setSelectedExtPaths(next);
                        }}
                      />
                      <div className="sa-cell-ellipsis" title={f.sourcePath}>
                        {f.name}
                      </div>
                      <div>
                        <span className="sa-tag sa-tag-neutral">{f.format}</span>
                      </div>
                      <div>
                        {!f.supported ? (
                          <span className="sa-tag sa-tag-red">私有加密</span>
                        ) : f.alreadyImported ? (
                          <span className="sa-tag sa-tag-green">已在本地库</span>
                        ) : (
                          <span className="sa-tag sa-tag-blue">可导入</span>
                        )}
                      </div>
                      <div className="swim-num" style={{ textAlign: 'right', fontSize: 12 }}>
                        {formatFileSize(f.size)}
                      </div>
                      <div style={{ textAlign: 'right' }}>
                        {f.supported && (
                          <button
                            type="button"
                            className="sa-btn sa-btn-sm"
                            onClick={() => onPlayExternal(f.sourcePath, f.name)}
                          >
                            ▶ 试听
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </>
        ) : (
          /* 小宇宙播客视图 */
          <>
            <div className="sa-toolbar">
              <span className="sa-toolbar-title">小宇宙 SQLite 直连</span>
              <span className="sa-toolbar-sub" title={dbPath}>
                {dbPath || '未连接'}
              </span>
              <button
                type="button"
                className="sa-btn sa-btn-sm"
                onClick={async () => {
                  const picked = await dialogClient.pickDatabase();
                  if (picked) {
                    setDbPath(picked);
                    await cosmosClient.openDatabase(picked);
                    setEpisodes(await cosmosClient.getEpisodes());
                  }
                }}
              >
                选择 cosmos.db…
              </button>

              <SegmentedControl
                ariaLabel="下载状态过滤"
                value={onlyDownloaded}
                onChange={setOnlyDownloaded}
                options={[
                  { value: 'downloaded', label: '已下载缓存' },
                  { value: 'all', label: '全部记录' },
                ]}
              />

              <InputFilter
                value={epFilter}
                onChange={setEpFilter}
                placeholder="搜索单集或播客名…"
                matchCount={filteredEpisodes.length}
                totalCount={episodes.length}
              />

              <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="sa-btn sa-btn-primary sa-btn-sm"
                  disabled={importing || selectedEpIds.size === 0}
                  onClick={() => void runCosmosExport()}
                >
                  {importing ? '正在转换…' : `整集转入本地库 (${selectedEpIds.size})`}
                </button>
              </div>
            </div>

            {cosmosError && (
              <div className="sa-alert sa-alert-warn">
                <span>{cosmosError}</span>
              </div>
            )}

            {importReport && (
              <div className="sa-alert sa-alert-info" role="status">
                <span>{importReport}</span>
              </div>
            )}

            <div
              className="sa-table-header"
              style={{ gridTemplateColumns: '26px minmax(240px, 1fr) 92px 86px 90px 124px' }}
            >
              <span />
              <span>播客单集</span>
              <span>发布日期</span>
              <span style={{ textAlign: 'right' }}>时长</span>
              <span style={{ textAlign: 'right' }}>缓存大小</span>
              <span style={{ textAlign: 'right' }}>操作</span>
            </div>

            <div className="sa-table-viewport">
              {cosmosLoading ? (
                <div className="sa-state-box">
                  <h3>正在自动探测小宇宙数据库与本地 M4A 缓存…</h3>
                </div>
              ) : filteredEpisodes.length === 0 ? (
                <div className="sa-state-box">
                  <h3>暂无匹配的小宇宙单集</h3>
                  <p>请确认已在 macOS 小宇宙客户端下载单集，或切换筛选条件。</p>
                </div>
              ) : (
                filteredEpisodes.map((ep) => {
                  const checked = selectedEpIds.has(ep.id);
                  const isHuge = ep.localFileSize > 200 * 1024 * 1024;
                  return (
                    <div
                      key={ep.id}
                      className="sa-row"
                      style={{
                        gridTemplateColumns: '26px minmax(240px, 1fr) 92px 86px 90px 124px',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!ep.isDownloaded || importing}
                        onChange={(e) => {
                          const next = new Set(selectedEpIds);
                          if (e.target.checked) next.add(ep.id);
                          else next.delete(ep.id);
                          setSelectedEpIds(next);
                        }}
                      />
                      <div className="sa-cell-ellipsis" title={ep.title}>
                        <span style={{ fontWeight: 500 }}>{ep.title || ep.id}</span>
                        <span className="sa-cell-sub">{ep.podcastTitle}</span>
                      </div>
                      <span className="swim-num" style={{ fontSize: 12, color: 'var(--sa-text-3)' }}>
                        {formatDate(ep.pubDate)}
                      </span>
                      <span className="swim-num" style={{ textAlign: 'right', fontSize: 12 }}>
                        {ep.duration > 0 ? formatDuration(ep.duration) : '—'}
                      </span>
                      <span className="swim-num" style={{ textAlign: 'right', fontSize: 12 }}>
                        {ep.isDownloaded ? formatFileSize(ep.localFileSize) : '未下载'}
                      </span>
                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 4 }}>
                        {ep.isDownloaded && ep.localPath && (
                          <button
                            type="button"
                            className="sa-btn sa-btn-sm"
                            style={
                              isHuge
                                ? { borderColor: '#f59e0b', color: 'var(--sa-amber)' }
                                : undefined
                            }
                            title="带单集 Show Notes 时间戳送入切分器，可按集或定长快速切分转码"
                            onClick={() =>
                              onSendEpisodeToSplitter(ep.localPath, ep.description || '')
                            }
                          >
                            {isHuge ? '✂ 章节切分' : '切分'}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </>
        )}
      </main>
    </div>
  );
};
