/**
 * AppShell：Swim Audio 应用一级容器（编排设备连接、本地库快照、同步队列、全局播放器、快捷键与路由工作区）。
 *
 * 行为路径：
 * - 顶栏常驻「工作区导航」「真机 / 虚拟沙盒 / 自定义目录设备切换器」「Quick Open (Ctrl/Cmd + O)」「版本记录入口 (v0.1.x)」；
 * - 启动时自动发现 `/Volumes/WALKMAN` 真机并默认选中（未插入时回退虚拟沙盒 `.dev/walkman`），无需重启开发服务或改环境变量；
 * - 底栏常驻一行状态栏：左侧内嵌支持 Byte-Range 拖动的迷你试听器，右侧显示设备剩余空间水位条与待同步项数。
 *
 * 副作用：
 * - 调用 `swimClient`（`getWorkspaceConfig` / `listDevices` / `selectDevice` / `scanLibrary` / `scanActiveDevice` / `executeSync`）；
 * - 订阅后端实时进度事件 `onSwimProgress`；
 * - 监听窗口级快捷键（`Ctrl/Cmd + O` 快速打开、`Ctrl/Cmd + R` 刷新曲库、`Ctrl/Cmd + Shift + S` 打开同步预览，输入框内不劫持常规编辑键）。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type {
  DeviceSnapshot,
  DeviceTarget,
  LibrarySnapshot,
  ProgressEvent,
  SyncActionItem,
  WorkspaceConfig,
} from '@/gen/swim_sync';
import { buildAudioStreamUrl, dialogClient, onSwimProgress, swimClient } from '@/api/client';
import { QuickOpenModal, type QuickCandidate, type QuickScope } from '@/components/common/QuickOpenModal';
import { VersionPopover } from '@/components/common/VersionPopover';
import { SyncPreviewModal, actionKey } from '@/components/sync/SyncPreviewModal';
import { SyncWorkspaceView } from '@/components/sync/SyncWorkspaceView';
import { AudioSplitterView } from '@/components/splitter/AudioSplitterView';
import { PlaylistManagerView } from '@/components/playlist/PlaylistManagerView';
import { SourcesImportView } from '@/components/sources/SourcesImportView';
import { ComponentLabView } from '@/dev/ComponentLabView';
import { loadPrefs, updatePrefs, type WorkspaceTab } from '@/prefs/storage';
import { findShortcut } from '@/prefs/shortcuts';
import { formatFileSize } from '@/format';

export const AppShell: React.FC = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const initialPrefs = useMemo(() => loadPrefs(), []);

  const [activeTab, setActiveTab] = useState<WorkspaceTab>(() =>
    location.pathname === '/dev' ? 'lab' : initialPrefs.activeTab
  );
  const [prefs, setPrefs] = useState(initialPrefs);

  const [workspace, setWorkspace] = useState<WorkspaceConfig | null>(null);
  const [devices, setDevices] = useState<DeviceTarget[]>([]);
  const [library, setLibrary] = useState<LibrarySnapshot | null>(null);
  const [deviceSnap, setDeviceSnap] = useState<DeviceSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // 待执行设备同步动作队列
  const [syncQueue, setSyncQueue] = useState<Map<string, SyncActionItem>>(new Map());
  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [liveProgress, setLiveProgress] = useState<ProgressEvent | null>(null);

  // 跨页签传递状态（送入切分器 / 追加到播放列表草稿）
  const [splitterTarget, setSplitterTarget] = useState<{ path: string; desc: string }>({
    path: '',
    desc: '',
  });
  const [pendingPlaylistTrack, setPendingPlaylistTrack] = useState<{
    path: string;
    title: string;
  } | null>(null);

  // 底栏播放器状态
  const audioRef = useRef<HTMLAudioElement>(null);
  const [nowPlaying, setNowPlaying] = useState<{
    title: string;
    url: string;
    startSec: number;
  } | null>(null);

  const switchTab = useCallback(
    (tab: WorkspaceTab) => {
      setActiveTab(tab);
      if (tab === 'lab') {
        navigate('/dev');
      } else {
        if (location.pathname === '/dev') navigate('/');
        setPrefs(updatePrefs({ activeTab: tab }));
      }
    },
    [location.pathname, navigate]
  );

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ws, devList] = await Promise.all([
        swimClient.getWorkspaceConfig({ deviceId: '', customPath: '' }),
        swimClient.listDevices({ deviceId: '', customPath: '' }),
      ]);
      setWorkspace(ws);
      setDevices(devList.devices);

      const [lib, dev] = await Promise.all([
        swimClient.scanLibrary({ deviceId: '', customPath: '' }),
        swimClient.scanActiveDevice({ deviceId: '', customPath: '' }),
      ]);
      setLibrary(lib);
      setDeviceSnap(dev);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void onSwimProgress((evt) => {
      setLiveProgress(evt);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  // 全局键盘契约（不劫持可编辑输入框内的常规按键）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const key = e.key.toLowerCase();

      if (key === 'o' && !e.shiftKey) {
        e.preventDefault();
        setQuickOpen(true);
        return;
      }
      if (key === 'r' && !e.shiftKey) {
        e.preventDefault();
        void refreshAll();
        return;
      }
      if (key === 's' && e.shiftKey) {
        e.preventDefault();
        setSyncModalOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [refreshAll]);

  const handleSelectDevice = async (deviceId: string) => {
    if (deviceId === '__pick_custom__') {
      const customPath = await dialogClient.pickFolder('选择包含 MUSIC 子目录的设备或测试文件夹');
      if (!customPath) return;
      const snap = await swimClient.selectDevice({ deviceId: '', customPath });
      setDeviceSnap(snap);
      const devList = await swimClient.listDevices({ deviceId: '', customPath: '' });
      setDevices(devList.devices);
      setWorkspace((prev) => (prev ? { ...prev, activeDeviceId: devList.activeDeviceId } : prev));
      return;
    }
    const snap = await swimClient.selectDevice({ deviceId, customPath: '' });
    setDeviceSnap(snap);
    setWorkspace((prev) => (prev ? { ...prev, activeDeviceId: deviceId } : prev));
    updatePrefs({ preferredDeviceId: deviceId });
  };

  const playTrack = useCallback(
    async (
      area: 'local' | 'device' | 'external',
      path: string,
      title: string,
      startSec = 0
    ) => {
      try {
        const url = await buildAudioStreamUrl(area, path);
        setNowPlaying({ title, url, startSec });
        requestAnimationFrame(() => {
          const el = audioRef.current;
          if (!el) return;
          el.src = url;
          el.onloadedmetadata = () => {
            if (startSec > 0 && startSec < el.duration) {
              el.currentTime = startSec;
            }
            void el.play().catch(() => {});
          };
        });
      } catch (err) {
        setError(`试听打开失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    []
  );

  const queuedKeys = useMemo(() => new Set(syncQueue.keys()), [syncQueue]);
  const queuedList = useMemo(() => [...syncQueue.values()], [syncQueue]);

  const toggleSyncAction = useCallback((item: SyncActionItem) => {
    setSyncQueue((prev) => {
      const next = new Map(prev);
      const k = actionKey(item);
      if (next.has(k)) next.delete(k);
      else next.set(k, item);
      return next;
    });
  }, []);

  const batchQueueActions = useCallback((items: SyncActionItem[]) => {
    setSyncQueue((prev) => {
      const next = new Map(prev);
      for (const item of items) {
        next.set(actionKey(item), item);
      }
      return next;
    });
  }, []);

  // Quick Open 候选项构造
  const quickCandidates: QuickCandidate[] = useMemo(() => {
    const list: QuickCandidate[] = [
      {
        id: 'cmd:sync',
        scope: 'commands',
        title: '切换到：曲库与设备同步',
        subtitle: '#工作台',
        badge: '命令',
        onSelect: () => switchTab('sync'),
      },
      {
        id: 'cmd:splitter',
        scope: 'commands',
        title: '切换到：大文件音频切分器',
        subtitle: '#工作台 · 章节识别 / 定长秒切',
        badge: '命令',
        onSelect: () => switchTab('splitter'),
      },
      {
        id: 'cmd:playlists',
        scope: 'commands',
        title: '切换到：播放列表编辑器 (.m3u)',
        subtitle: '#工作台 · 顺序编排与随机重排',
        badge: '命令',
        onSelect: () => switchTab('playlists'),
      },
      {
        id: 'cmd:sources',
        scope: 'commands',
        title: '切换到：外部音源导入 (QQ音乐 / 小宇宙)',
        subtitle: '#工作台',
        badge: '命令',
        onSelect: () => switchTab('sources'),
      },
      {
        id: 'cmd:preview-sync',
        scope: 'commands',
        title: `打开写入确认弹窗（当前待写入 ${syncQueue.size} 项）`,
        subtitle: 'Ctrl/Cmd + Shift + S',
        badge: '同步',
        onSelect: () => setSyncModalOpen(true),
      },
    ];

    for (const d of devices) {
      list.push({
        id: `cmd:dev:${d.id}`,
        scope: 'commands',
        title: `切换目标设备：${d.name}`,
        subtitle: d.rootPath,
        badge: d.connected ? '在线' : '未挂载',
        onSelect: () => void handleSelectDevice(d.id),
      });
    }

    for (const f of library?.files ?? []) {
      list.push({
        id: `local:${f.path}`,
        scope: 'local',
        title: f.name,
        subtitle: `本地库 · ${f.folder || '根目录'}`,
        sizeBytes: f.size,
        badge: '本地 MP3',
        onSelect: (altMode) => {
          if (altMode && library) {
            setSplitterTarget({ path: `${library.rootPath}/${f.path}`, desc: '' });
            switchTab('splitter');
          } else {
            void playTrack('local', f.path, f.name);
          }
        },
      });
    }

    for (const f of deviceSnap?.musicFiles ?? []) {
      list.push({
        id: `dev:${f.path}`,
        scope: 'device',
        title: f.name,
        subtitle: `设备 MUSIC/${f.folder}`,
        sizeBytes: f.size,
        badge: 'Walkman',
        onSelect: () => void playTrack('device', f.path, f.name),
      });
    }

    for (const pl of [...(library?.playlists ?? []), ...(deviceSnap?.playlists ?? [])]) {
      list.push({
        id: `pl:${pl.location}:${pl.relativePath}`,
        scope: 'playlists',
        title: pl.name,
        subtitle: `${pl.location === 'local' ? '本地草稿' : '设备列表'} · ${pl.trackCount} 首`,
        badge: '.m3u',
        onSelect: () => switchTab('playlists'),
      });
    }

    return list;
  }, [devices, library, deviceSnap, syncQueue.size, switchTab, playTrack]);

  const activeTarget = deviceSnap?.target ?? null;
  const usedPercent =
    activeTarget && activeTarget.totalBytes > 0
      ? Math.min(100, Math.round((activeTarget.usedBytes / activeTarget.totalBytes) * 100))
      : 0;

  return (
    <div className="swim-app">
      {/* 一层固定顶栏 */}
      <header className="sa-topbar">
        <div className="sa-brand">
          <span className="sa-brand-badge">SA</span>
          <span>Swim Audio</span>
        </div>

        <nav className="sa-topnav" aria-label="主工作台切换">
          <button
            type="button"
            className={`sa-topnav-btn${activeTab === 'sync' ? ' active' : ''}`}
            onClick={() => switchTab('sync')}
          >
            曲库与同步
          </button>
          <button
            type="button"
            className={`sa-topnav-btn${activeTab === 'splitter' ? ' active' : ''}`}
            onClick={() => switchTab('splitter')}
          >
            音频切分器
          </button>
          <button
            type="button"
            className={`sa-topnav-btn${activeTab === 'playlists' ? ' active' : ''}`}
            onClick={() => switchTab('playlists')}
          >
            播放列表 (.m3u)
          </button>
          <button
            type="button"
            className={`sa-topnav-btn${activeTab === 'sources' ? ' active' : ''}`}
            onClick={() => switchTab('sources')}
          >
            数据源导入
          </button>
          {(import.meta.env.DEV || activeTab === 'lab') && (
            <button
              type="button"
              className={`sa-topnav-btn${activeTab === 'lab' ? ' active' : ''}`}
              onClick={() => switchTab('lab')}
            >
              Lab (/dev)
            </button>
          )}
        </nav>

        <div className="sa-topbar-spacer" />

        {/* 核心痛点 1：真机 / 虚拟设备实时切换与重新探测 */}
        <div className="sa-device-switcher">
          <span
            className={`sa-led ${
              !activeTarget?.connected
                ? 'offline'
                : activeTarget.kind === 'real'
                  ? 'real'
                  : 'virtual'
            }`}
            title={activeTarget?.connected ? '设备已连接就绪' : '当前目标未挂载'}
          />
          <select
            className="sa-select"
            style={{ height: 28, fontSize: 12, maxWidth: 260 }}
            aria-label="切换同步目标设备"
            value={workspace?.activeDeviceId ?? ''}
            onChange={(e) => void handleSelectDevice(e.target.value)}
          >
            {devices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.kind === 'real' ? '● 真机: ' : d.kind === 'virtual' ? '◐ 沙盒: ' : '◈ 目录: '}
                {d.name}
                {d.connected && d.freeBytes > 0 ? ` (剩 ${formatFileSize(d.freeBytes)})` : ''}
              </option>
            ))}
            <option value="__pick_custom__">＋ 选择其他挂载目录…</option>
          </select>
          <button
            type="button"
            className="sa-icon-btn"
            title={`刷新本地库与设备挂载状态 (${findShortcut('refresh')?.keys ?? 'Ctrl/Cmd + R'})`}
            onClick={() => void refreshAll()}
          >
            ↻
          </button>
        </div>

        <button
          type="button"
          className="sa-btn sa-btn-sm"
          title={`全局快速打开 (${findShortcut('quick-open')?.keys ?? 'Ctrl/Cmd + O'})`}
          onClick={() => setQuickOpen(true)}
        >
          ⌕ 快速打开 <span style={{ opacity: 0.6, fontSize: 11 }}>⌘O</span>
        </button>

        <VersionPopover />
      </header>

      {/* 主体路由工作台（吃满全部剩余高度） */}
      {activeTab === 'sync' && (
        <SyncWorkspaceView
          library={library}
          device={deviceSnap}
          loading={loading}
          error={error}
          filterMode={prefs.syncFilterMode}
          onFilterModeChange={(mode) => setPrefs(updatePrefs({ syncFilterMode: mode }))}
          catalogSide={prefs.catalogSide}
          onCatalogSideChange={(side) => setPrefs(updatePrefs({ catalogSide: side }))}
          sidebarWidth={prefs.sidebarWidth}
          onSidebarWidthChange={(w) => setPrefs(updatePrefs({ sidebarWidth: w }))}
          inspectorOpen={prefs.inspectorOpen}
          queuedKeys={queuedKeys}
          onToggleAction={toggleSyncAction}
          onBatchQueueActions={batchQueueActions}
          onOpenSyncPreview={() => setSyncModalOpen(true)}
          onPlayTrack={(area, path, title) => void playTrack(area, path, title)}
          onSendToSplitter={(absPath) => {
            setSplitterTarget({ path: absPath, desc: '' });
            switchTab('splitter');
          }}
          onAddToPlaylistDraft={(relPath, title) => {
            setPendingPlaylistTrack({ path: relPath, title });
            switchTab('playlists');
          }}
          onChangeLibraryRoot={async () => {
            const picked = await dialogClient.pickFolder('选择本地 MP3 整理工作区根目录');
            if (picked && workspace) {
              await swimClient.updateWorkspaceConfig({ ...workspace, libraryRoot: picked });
              await refreshAll();
            }
          }}
          onRefresh={() => void refreshAll()}
        />
      )}

      {activeTab === 'splitter' && (
        <AudioSplitterView
          initialSourcePath={splitterTarget.path}
          initialDescription={splitterTarget.desc}
          library={library}
          liveProgress={liveProgress}
          onSplitCompleted={refreshAll}
          onQueueSplitOutputs={(items) => {
            batchQueueActions(items);
            setSyncModalOpen(true);
          }}
          onPreviewAtTime={(path, area, startSec, title) =>
            void playTrack(area, path, title, startSec)
          }
        />
      )}

      {activeTab === 'playlists' && (
        <PlaylistManagerView
          library={library}
          device={deviceSnap}
          pendingAppendTrack={pendingPlaylistTrack}
          onConsumePendingTrack={() => setPendingPlaylistTrack(null)}
          onPlaylistsChanged={refreshAll}
          onQueueActions={batchQueueActions}
          onPlayTrack={(area, path, title) => void playTrack(area, path, title)}
        />
      )}

      {activeTab === 'sources' && (
        <SourcesImportView
          workspace={workspace}
          liveProgress={liveProgress}
          onUpdateWorkspace={async (patch) => {
            if (!workspace) return;
            const next = await swimClient.updateWorkspaceConfig({ ...workspace, ...patch });
            setWorkspace(next);
          }}
          onImportFinished={refreshAll}
          onSendEpisodeToSplitter={(localPath, desc) => {
            setSplitterTarget({ path: localPath, desc });
            switchTab('splitter');
          }}
          onPlayExternal={(absPath, title) => void playTrack('external', absPath, title)}
        />
      )}

      {activeTab === 'lab' && <ComponentLabView />}

      {/* 一层固定底部状态栏（含迷你试听器 + 设备容量水位条 + 同步入口） */}
      <footer className="sa-statusbar">
        <div className="sa-player-bar">
          <span className="sa-player-title" title={nowPlaying?.title}>
            {nowPlaying ? `♪ ${nowPlaying.title}` : '未在试听（双击任意曲目播放）'}
          </span>
          <audio ref={audioRef} className="sa-audio-el" controls preload="none" />
        </div>

        <div className="sa-status-right">
          <span>
            本地库 <strong className="swim-num">{library?.files.length ?? 0}</strong> 首
          </span>
          <span>
            设备音频 <strong className="swim-num">{deviceSnap?.musicFiles.length ?? 0}</strong> 首
          </span>
          {activeTarget && activeTarget.connected && activeTarget.totalBytes > 0 && (
            <div
              className="sa-meter"
              title={`${activeTarget.rootPath}：已用 ${formatFileSize(
                activeTarget.usedBytes
              )} / 总计 ${formatFileSize(activeTarget.totalBytes)}`}
            >
              <div className="sa-meter-track">
                <div
                  className={`sa-meter-fill${
                    usedPercent >= 95 ? ' danger' : usedPercent >= 85 ? ' warn' : ''
                  }`}
                  style={{ width: `${usedPercent}%` }}
                />
              </div>
              <span className="swim-num">
                剩 {formatFileSize(activeTarget.freeBytes)} ({usedPercent}%)
              </span>
            </div>
          )}
          <button
            type="button"
            className={`sa-btn sa-btn-sm${syncQueue.size > 0 ? ' sa-btn-primary' : ''}`}
            onClick={() => setSyncModalOpen(true)}
          >
            待写入 <span className="swim-num">{syncQueue.size}</span>
          </button>
        </div>
      </footer>

      {/* 同步确认与执行模态框 */}
      <SyncPreviewModal
        open={syncModalOpen}
        onClose={() => setSyncModalOpen(false)}
        device={activeTarget}
        actions={queuedList}
        liveProgress={liveProgress}
        onClearSucceeded={(okKeys) => {
          setSyncQueue((prev) => {
            const next = new Map(prev);
            for (const k of okKeys) next.delete(k);
            return next;
          });
        }}
        onExecute={async (selected) => {
          const res = await swimClient.executeSync({
            deviceRoot: activeTarget?.rootPath ?? '',
            actions: selected,
          });
          await refreshAll();
          return res.outcomes;
        }}
      />

      {/* Quick Open 全局面板 */}
      <QuickOpenModal
        open={quickOpen}
        onClose={() => setQuickOpen(false)}
        candidates={quickCandidates}
        initialScope={(prefs.quickOpenLastScope as QuickScope) || 'all'}
        onScopeChange={(s) => setPrefs(updatePrefs({ quickOpenLastScope: s }))}
      />
    </div>
  );
};
