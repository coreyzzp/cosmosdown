/**
 * 统一 RPC 客户端封装层（Transport Adapter）
 *
 * 分层边界：
 * - 在 Tauri 原生桌面窗口下，调用 Rust `invoke` + `listen('swim-progress')` + 本地流式端口；
 * - 在浏览器 Dev / Component Lab 下，自动回退至 Vite `/__rpc/<method>` 与 `/__stream`；
 * - 页面与组件只面对类型化的 `swimClient` 与辅助方法，不感知底层通信差异。
 */
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  SWIM_SYNC_SERVICE_METHODS,
  type AudioProbeInfo,
  type BatchConversionResult,
  type DbStatistics,
  type DeviceSnapshot,
  type EpisodeInfo,
  type GetPlaylistRequest,
  type ImportExternalFilesRequest,
  type ImportExternalFilesResponse,
  type LibrarySnapshot,
  type ListDevicesResponse,
  type PlaylistDocument,
  type ProbeAudioRequest,
  type ProgressEvent,
  type SavePlaylistRequest,
  type ScanExternalSourceRequest,
  type ScanExternalSourceResponse,
  type SelectDeviceRequest,
  type SplitAudioRequest,
  type SplitAudioResponse,
  type SwimSyncServiceClient,
  type SyncExecuteRequest,
  type SyncExecuteResponse,
  type SyncItemOutcome,
  type WorkspaceConfig,
  type XiaoyuzhouAppInfo,
} from '@/gen/swim_sync';

export function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
  );
}

let cachedStreamBaseUrl: string | null = null;

async function callService<TReq, TRes>(methodName: string, request: TReq): Promise<TRes> {
  if (isTauriRuntime()) {
    return invoke<TRes>(methodName, { request });
  }
  const resp = await fetch(`/__rpc/${methodName}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request ?? {}),
  });
  const data = (await resp.json()) as TRes & { error?: string };
  if (!resp.ok) {
    throw new Error(data.error || `RPC ${methodName} failed (${resp.status})`);
  }
  return data;
}

export const swimClient: SwimSyncServiceClient = {
  getWorkspaceConfig(request: SelectDeviceRequest): Promise<WorkspaceConfig> {
    return callService(SWIM_SYNC_SERVICE_METHODS.getWorkspaceConfig, request);
  },
  updateWorkspaceConfig(request: WorkspaceConfig): Promise<WorkspaceConfig> {
    return callService(SWIM_SYNC_SERVICE_METHODS.updateWorkspaceConfig, request);
  },
  listDevices(request: SelectDeviceRequest): Promise<ListDevicesResponse> {
    return callService(SWIM_SYNC_SERVICE_METHODS.listDevices, request);
  },
  selectDevice(request: SelectDeviceRequest): Promise<DeviceSnapshot> {
    return callService(SWIM_SYNC_SERVICE_METHODS.selectDevice, request);
  },
  scanLibrary(request: SelectDeviceRequest): Promise<LibrarySnapshot> {
    return callService(SWIM_SYNC_SERVICE_METHODS.scanLibrary, request);
  },
  scanActiveDevice(request: SelectDeviceRequest): Promise<DeviceSnapshot> {
    return callService(SWIM_SYNC_SERVICE_METHODS.scanActiveDevice, request);
  },
  executeSync(request: SyncExecuteRequest): Promise<SyncExecuteResponse> {
    return callService(SWIM_SYNC_SERVICE_METHODS.executeSync, request);
  },
  probeAudio(request: ProbeAudioRequest): Promise<AudioProbeInfo> {
    return callService(SWIM_SYNC_SERVICE_METHODS.probeAudio, request);
  },
  splitAudio(request: SplitAudioRequest): Promise<SplitAudioResponse> {
    return callService(SWIM_SYNC_SERVICE_METHODS.splitAudio, request);
  },
  getPlaylist(request: GetPlaylistRequest): Promise<PlaylistDocument> {
    return callService(SWIM_SYNC_SERVICE_METHODS.getPlaylist, request);
  },
  savePlaylist(request: SavePlaylistRequest): Promise<PlaylistDocument> {
    return callService(SWIM_SYNC_SERVICE_METHODS.savePlaylist, request);
  },
  deleteLocalPlaylist(request: GetPlaylistRequest): Promise<SyncItemOutcome> {
    return callService(SWIM_SYNC_SERVICE_METHODS.deleteLocalPlaylist, request);
  },
  scanExternalSource(request: ScanExternalSourceRequest): Promise<ScanExternalSourceResponse> {
    return callService(SWIM_SYNC_SERVICE_METHODS.scanExternalSource, request);
  },
  importExternalFiles(request: ImportExternalFilesRequest): Promise<ImportExternalFilesResponse> {
    return callService(SWIM_SYNC_SERVICE_METHODS.importExternalFiles, request);
  },
};

/** 获取可支持 Byte-Range 拖动的音频试听 URL。 */
export async function buildAudioStreamUrl(
  area: 'local' | 'device' | 'external',
  path: string
): Promise<string> {
  if (isTauriRuntime()) {
    if (!cachedStreamBaseUrl) {
      cachedStreamBaseUrl = await invoke<string>('get_stream_base_url');
    }
    return `${cachedStreamBaseUrl}?area=${encodeURIComponent(area)}&path=${encodeURIComponent(path)}`;
  }
  return `/__stream?area=${encodeURIComponent(area)}&path=${encodeURIComponent(path)}`;
}

/** 订阅实时后端任务进度（同步、切分、导入）。 */
export async function onSwimProgress(
  handler: (evt: ProgressEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<ProgressEvent>('swim-progress', (event) => {
    handler(event.payload);
  });
}

/** 原生文件/目录选择器封装（纯浏览器模式下回退至 prompt 输入路径）。 */
export const dialogClient = {
  async pickFolder(fallbackPromptTitle = '输入目录绝对路径'): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>('select_folder');
    }
    const val = window.prompt(fallbackPromptTitle);
    return val ? val.trim() : null;
  },
  async pickAudioFile(): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>('select_audio_file');
    }
    const val = window.prompt('输入音频文件绝对路径（.mp3 / .m4a / .ogg）');
    return val ? val.trim() : null;
  },
  async pickDatabase(): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>('select_database');
    }
    const val = window.prompt('输入小宇宙 cosmos.db 绝对路径');
    return val ? val.trim() : null;
  },
};

/** 小宇宙 SQLite 专用接口适配 */
export const cosmosClient = {
  async autoDetect(): Promise<XiaoyuzhouAppInfo | null> {
    if (!isTauriRuntime()) return null;
    return invoke<XiaoyuzhouAppInfo | null>('detect_xiaoyuzhou');
  },
  async openDatabase(path: string, audioFilePath?: string): Promise<DbStatistics> {
    if (!isTauriRuntime()) {
      throw new Error('小宇宙 SQLite 直连需在 Tauri 桌面端运行');
    }
    return invoke<DbStatistics>('open_database', { path, audioFilePath });
  },
  async getEpisodes(): Promise<EpisodeInfo[]> {
    if (!isTauriRuntime()) return [];
    return invoke<EpisodeInfo[]>('get_files');
  },
  async convertBatch(fileIds: string[], outputDir: string): Promise<BatchConversionResult[]> {
    if (!isTauriRuntime()) {
      throw new Error('小宇宙批量转换需在 Tauri 桌面端运行');
    }
    return invoke<BatchConversionResult[]>('batch_conversion', { fileIds, outputDir });
  },
};
