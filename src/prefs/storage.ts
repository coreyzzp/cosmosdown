/** 本地视图偏好持久化（面板宽度、活动工作区、筛选范围、上次选中设备等，带防抖合并）。 */

export type WorkspaceTab = 'sync' | 'splitter' | 'playlists' | 'sources' | 'lab';
export type SyncFilterMode = 'all' | 'local_only' | 'synced' | 'modified' | 'device_only';
export type CatalogSide = 'local' | 'device';

export interface UserPrefs {
  activeTab: WorkspaceTab;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  inspectorWidth: number;
  inspectorOpen: boolean;
  syncFilterMode: SyncFilterMode;
  catalogSide: CatalogSide;
  quickOpenLastScope: string;
  preferredDeviceId: string;
}

const PREFS_KEY = 'swim_audio_ui_prefs_v1';

const DEFAULT_PREFS: UserPrefs = {
  activeTab: 'sync',
  sidebarWidth: 210,
  sidebarCollapsed: false,
  inspectorWidth: 290,
  inspectorOpen: true,
  syncFilterMode: 'all',
  catalogSide: 'local',
  quickOpenLastScope: 'all',
  preferredDeviceId: '',
};

let cachedPrefs: UserPrefs | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

export function loadPrefs(): UserPrefs {
  if (cachedPrefs) return cachedPrefs;
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PREFS_KEY) : null;
    if (!raw) {
      cachedPrefs = { ...DEFAULT_PREFS };
      return cachedPrefs;
    }
    const parsed = JSON.parse(raw) as Partial<UserPrefs>;
    cachedPrefs = { ...DEFAULT_PREFS, ...parsed };
    return cachedPrefs;
  } catch {
    cachedPrefs = { ...DEFAULT_PREFS };
    return cachedPrefs;
  }
}

export function updatePrefs(patch: Partial<UserPrefs>): UserPrefs {
  const current = loadPrefs();
  const next: UserPrefs = { ...current, ...patch };
  if (JSON.stringify(current) === JSON.stringify(next)) {
    return current;
  }
  cachedPrefs = next;
  if (typeof localStorage !== 'undefined') {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(next));
      } catch {
        // ignore quota errors
      }
    }, 180);
  }
  return next;
}
