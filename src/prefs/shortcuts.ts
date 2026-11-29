/** 全局与当前视图快捷键单一登记表（顶栏提示、Quick Open 与按钮 title 统一读取此表）。 */
export interface ShortcutSpec {
  id: string;
  keys: string;
  label: string;
  scope: '全局' | '当前窗格' | '播放列表';
}

export const SHORTCUT_SPECS: ShortcutSpec[] = [
  { id: 'quick-open', keys: 'Ctrl/Cmd + O', label: '快速打开音频、列表、设备或工作台', scope: '全局' },
  { id: 'refresh', keys: 'Ctrl/Cmd + R', label: '重新扫描本地工作区与已连接设备', scope: '全局' },
  { id: 'save-draft', keys: 'Ctrl/Cmd + S', label: '保存当前播放列表草稿', scope: '播放列表' },
  { id: 'sync-preview', keys: 'Ctrl/Cmd + Shift + S', label: '打开设备同步变更预览', scope: '当前窗格' },
  { id: 'mark-split', keys: 'Ctrl/Cmd + M', label: '将当前试听进度设为切分点', scope: '当前窗格' },
];

export function findShortcut(id: string): ShortcutSpec | undefined {
  return SHORTCUT_SPECS.find((s) => s.id === id);
}
