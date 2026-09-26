import { escapeHtml, formatDuration, formatFileSize } from './format';

type Workspace = 'library' | 'sources' | 'cosmos';
type View = 'local' | 'folders' | 'playlists';
type Source = 'local' | 'qq' | 'cosmos';
interface AudioFile { path: string; size: number }
interface Listing { root: string; folders: string[]; files: AudioFile[] }
interface Device { root: string; music: Listing; playlists: Listing }

const sources: Record<Source, { name: string; path: string; description: string; action: string }> = {
  local: { name: '本地 MP3', path: '/Users/coreyzhu/Downloads/csomos', description: '统一工作目录；现存音频直接索引，不移动原件。', action: '查看本地 MP3' },
  qq: { name: 'QQ 音乐下载', path: '/Users/coreyzhu/Music/QQ音乐', description: 'OGG 转 MP3 尚未接入。', action: '格式转换待接入' },
  cosmos: { name: '小宇宙播客', path: '小宇宙 SQLite → 本地工作目录', description: '已有小宇宙导出工具；请将输出目录设为统一本地工作目录。', action: '打开已有导出工具' },
};
const byId = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const fileName = (path: string): string => path.split('/').pop() || path;
const read = async <T>(url: string): Promise<T> => { const response = await fetch(url, { cache: 'no-store' }); const data = await response.json(); if (!response.ok) throw new Error(data.error); return data as T; };

/** 管理本地库与设备：筛选、按需试听、变更预览及明确确认后的逐文件复制/移除；Lab：DEV /。 */
class WorkspaceController {
  private view: View = 'local';
  private source: Source = 'local';
  private local: Listing | null = null;
  private device: Device | null = null;
  private errors: Partial<Record<'local' | 'device', string>> = {};
  private selectedFolder: string | null = null;
  private selected: { area: 'local' | 'device'; file: AudioFile; playlist: boolean } | null = null;
  private additions = new Set<string>();
  private removals = new Set<string>();
  private start = 0;
  private busy = false;

  constructor() {
    document.querySelectorAll<HTMLButtonElement>('[data-workspace]').forEach((button) => button.addEventListener('click', () => this.show(button.dataset.workspace as Workspace)));
    document.querySelectorAll<HTMLButtonElement>('[data-library-view]').forEach((button) => button.addEventListener('click', () => this.setView(button.dataset.libraryView as View)));
    document.querySelectorAll<HTMLButtonElement>('[data-source]').forEach((button) => button.addEventListener('click', () => this.setSource(button.dataset.source as Source)));
    byId<HTMLInputElement>('sourceSearch').addEventListener('input', (event) => { const query = (event.target as HTMLInputElement).value.trim().toLocaleLowerCase(); document.querySelectorAll<HTMLButtonElement>('[data-source]').forEach((button) => { button.hidden = !button.textContent?.toLocaleLowerCase().includes(query); }); });
    byId<HTMLInputElement>('librarySearch').addEventListener('input', () => this.renderLibrary());
    byId('libraryTree').addEventListener('click', (event) => { const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-folder-index]'); if (!button) return; const folders = this.currentListing()?.folders; this.selectedFolder = button.dataset.folderIndex === 'all' ? null : folders?.[Number(button.dataset.folderIndex)] || null; this.renderLibrary(); });
    byId('libraryContents').addEventListener('click', (event) => { const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-file-index]'); if (!button) return; const file = this.currentFiles()[Number(button.dataset.fileIndex)]; if (!file) return; this.selectFile(file); if (event.detail >= 2 && this.view !== 'playlists') this.playSelected(); });
    byId('trackInspector').addEventListener('click', (event) => { const action = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-action]')?.dataset.action; if (!this.selected || !action) return; if (action === 'queue') { const set = this.selected.area === 'local' ? this.additions : this.removals; const key = `${this.selected.playlist ? 'playlists' : 'music'}:${this.selected.file.path}`; if (set.has(key)) set.delete(key); else set.add(key); this.renderInspector(); this.updateQueue(); } if (action === 'play') this.playSelected(); });
    byId('refreshWorkspace').addEventListener('click', () => void this.load());
    byId('syncPreviewButton').addEventListener('click', () => this.showSyncPreview());
    byId<HTMLButtonElement>('markStart').addEventListener('click', () => { this.start = byId<HTMLAudioElement>('audioPlayer').currentTime; byId('startHint').textContent = `预览起点 ${formatDuration(this.start)} · 尚未生成片段`; this.renderInspector(); });
    this.renderSource(); this.renderLibrary(); if (import.meta.env.DEV) void this.load();
  }

  private async load(): Promise<void> {
    await Promise.all([
      read<Listing>('/__dev/library').then((data) => { this.local = data; delete this.errors.local; byId('localCount').textContent = String(data.files.length); byId('localRootLabel').textContent = `本地工作区：${data.root}`; }).catch((error) => { this.local = null; this.errors.local = String(error); }),
      read<Device>('/__dev/walkman').then((data) => { this.device = data; delete this.errors.device; byId('deviceCount').textContent = String(data.music.files.length); byId('playlistCount').textContent = String(data.playlists.files.length); const real = data.root === '/Volumes/WALKMAN'; byId('deviceStatus').textContent = real ? 'Walkman 已连接' : '虚拟设备已连接'; byId('devicePath').textContent = data.root; byId('sidebarDeviceStatus').textContent = real ? 'Walkman 已连接' : '虚拟 Walkman 已连接'; byId('sidebarDeviceHint').textContent = data.root; document.querySelector('.sidebar-bottom .status-led')?.classList.add('connected'); }).catch((error) => { this.device = null; this.errors.device = String(error); byId('deviceStatus').textContent = '目标设备不可用'; byId('deviceCount').textContent = '—'; byId('playlistCount').textContent = '—'; byId('sidebarDeviceStatus').textContent = '设备未连接'; byId('sidebarDeviceHint').textContent = String(error); document.querySelector('.sidebar-bottom .status-led')?.classList.remove('connected'); }),
    ]);
    this.renderLibrary(); this.renderSource();
  }
  private show(workspace: Workspace): void { const names = { library: 'MP3 工作区', sources: '数据源工作区', cosmos: '小宇宙导出' }; byId('workspaceBreadcrumb').textContent = `工作区 / ${names[workspace]}`; (['library', 'sources', 'cosmos'] as const).forEach((key) => { byId(`${key}Workspace`).hidden = workspace !== key; }); document.querySelectorAll<HTMLButtonElement>('[data-workspace]').forEach((button) => { const active = button.dataset.workspace === workspace; button.classList.toggle('active', active); if (active) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current'); }); }
  private setView(view: View): void { this.view = view; this.selectedFolder = null; byId<HTMLInputElement>('librarySearch').value = ''; document.querySelectorAll<HTMLButtonElement>('[data-library-view]').forEach((button) => { const active = button.dataset.libraryView === view; button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active)); }); byId('treeLabel').textContent = view === 'playlists' ? '播放列表' : '文件夹'; this.renderLibrary(); }
  private currentListing(): Listing | null { return this.view === 'local' ? this.local : this.view === 'folders' ? this.device?.music || null : this.device?.playlists || null; }
  private currentFiles(): AudioFile[] { return this.currentListing()?.files || []; }
  private renderLibrary(): void {
    const listing = this.currentListing(); const folders = listing?.folders || [];
    byId('libraryTree').innerHTML = `<button class="tree-item ${this.selectedFolder === null ? 'active' : ''}" data-folder-index="all">${this.view === 'playlists' ? '全部列表' : '全部音频'}</button>${folders.map((folder, i) => `<button class="tree-item ${folder === this.selectedFolder ? 'active' : ''}" data-folder-index="${i}">▱ ${escapeHtml(folder)}</button>`).join('')}`;
    const container = byId('libraryContents'); const query = byId<HTMLInputElement>('librarySearch').value.trim().toLocaleLowerCase();
    if (!listing) { container.innerHTML = `<div class="list-empty"><div class="empty-symbol">♫</div><h3>${this.errors[this.view === 'local' ? 'local' : 'device'] ? '目录不可用' : '等待读取目录'}</h3><p>${escapeHtml(this.errors[this.view === 'local' ? 'local' : 'device'] || (import.meta.env.DEV ? '正在读取工作区…' : '桌面版设备管理尚未接入；请使用 DEV 模式。'))}</p></div>`; return; }
    const visible = this.currentFiles().map((file, index) => ({ file, index })).filter(({ file }) => (!this.selectedFolder || file.path.startsWith(`${this.selectedFolder}/`)) && file.path.toLocaleLowerCase().includes(query));
    const label = this.view === 'local' ? '本地 MP3' : `${this.device?.root} / ${this.view === 'folders' ? 'MUSIC' : 'Playlists'}`;
    container.innerHTML = `<div class="device-list-header"><strong>${escapeHtml(label)}</strong><span>${visible.length} 个文件</span></div>${visible.length ? `<div class="device-file-list">${visible.map(({ file, index }) => `<button class="device-file ${this.selected?.file.path === file.path && this.selected.area === (this.view === 'local' ? 'local' : 'device') ? 'selected' : ''}" data-file-index="${index}"><span class="device-file-icon">${this.view === 'playlists' ? '≡' : '♫'}</span><span class="file-description"><strong>${escapeHtml(fileName(file.path))}</strong><small>${escapeHtml(file.path)}</small></span><span class="device-file-size">${formatFileSize(file.size)}</span></button>`).join('')}</div>` : '<div class="list-empty"><h3>这里还没有匹配的内容</h3><p>可以清空筛选或切换文件夹。</p></div>'}`;
  }
  private selectFile(file: AudioFile): void {
    const area = this.view === 'local' ? 'local' : 'device'; const playlist = this.view === 'playlists'; this.selected = { area, file, playlist }; this.start = 0;
    const audio = byId<HTMLAudioElement>('audioPlayer'); audio.pause(); audio.removeAttribute('src');
    if (!playlist) { audio.src = `/__dev/audio?area=${area}&path=${encodeURIComponent(file.path)}`; audio.load(); } else audio.load();
    byId('playerTitle').textContent = playlist ? '选择音频以试听' : fileName(file.path); byId('playerHint').textContent = playlist ? '播放列表文件暂不支持试听' : `${area === 'local' ? '本地工作区' : 'Walkman'} · MP3 试听`;
    byId<HTMLButtonElement>('markStart').disabled = playlist; byId('startHint').textContent = '起点只用于本轮预览，不修改文件'; this.renderLibrary(); this.renderInspector();
  }
  private playSelected(): void {
    if (!this.selected || this.selected.playlist) return;
    void byId<HTMLAudioElement>('audioPlayer').play().catch(() => { byId('playerHint').textContent = '播放失败，请检查音频文件'; });
  }
  private renderInspector(): void {
    if (!this.selected) return; const { area, file, playlist } = this.selected;
    const queued = (area === 'local' ? this.additions : this.removals).has(playlist ? `playlists:${file.path}` : `music:${file.path}`);
    byId('trackInspector').innerHTML = `<span class="eyebrow">${playlist ? 'PLAYLIST' : area === 'local' ? 'LOCAL TRACK' : 'DEVICE TRACK'}</span><h3>${escapeHtml(fileName(file.path))}</h3><p class="inspector-path">${escapeHtml(file.path)}</p><p>${formatFileSize(file.size)} · ${area === 'local' ? '本地工作目录' : playlist ? '设备 Playlists' : '设备 MUSIC'}</p><div class="inspector-actions">${playlist ? '' : '<button class="btn btn-primary" data-action="play">▶ 试听</button>'}<button class="btn btn-ghost" data-action="queue">${queued ? `取消待${area === 'local' ? '同步' : '移除'}` : area === 'local' ? '加入待同步' : '标记待移除'}</button></div><div class="inspector-note">${this.start ? `已标记试听起点 ${formatDuration(this.start)}；` : ''}切段尚未接入。${area === 'device' ? '移除前会再次确认；不会删除本地来源。' : '同步到设备同名相对路径，不覆盖已有文件。'}</div>`;
  }
  private updateQueue(): void { byId('syncCount').textContent = String(this.additions.size + this.removals.size); }
  private setSource(source: Source): void { this.source = source; document.querySelectorAll<HTMLButtonElement>('[data-source]').forEach((button) => button.classList.toggle('active', button.dataset.source === source)); this.renderSource(); }
  private renderSource(): void { const item = sources[this.source]; const path = this.source === 'local' ? this.local?.root || item.path : item.path; byId('sourceDetail').innerHTML = `<span class="eyebrow">SOURCE DETAILS</span><div class="source-detail-icon">♫</div><h3>${escapeHtml(item.name)}</h3><p>${escapeHtml(item.description)}</p><div class="source-path"><span>来源路径</span><code>${escapeHtml(path)}</code></div><div class="source-detail-footer"><span>${this.source === 'local' ? `${this.local?.files.length || 0} 个 MP3` : '转换尚未接入'}</span>${this.source === 'qq' ? '<span class="pending-tag">格式转换待接入</span>' : `<button class="btn btn-primary" id="sourceAction">${escapeHtml(item.action)} →</button>`}</div>`; byId('sourceAction')?.addEventListener('click', () => { if (this.source === 'local') { this.setView('local'); this.show('library'); } if (this.source === 'cosmos') this.show('cosmos'); }); }
  private showSyncPreview(): void {
    const dialog = document.createElement('dialog'); dialog.className = 'sync-dialog';
    const items = [...this.additions].map((key) => `<li>复制至 MUSIC · ${escapeHtml(key.slice(6))}</li>`).concat([...this.removals].map((key) => `<li>从设备移除 · ${escapeHtml(key)}</li>`));
    dialog.innerHTML = `<div class="dialog-kicker">DEVICE FILE MANAGER</div><h2>${items.length ? '确认设备变更' : '目前没有待处理变更'}</h2><p>目标：${escapeHtml(this.device?.root || '设备不可用')} · 本地 ${this.local?.files.length ?? 0} 首 · 设备 ${this.device?.music.files.length ?? 0} 首</p>${items.length ? `<ul class="sync-items">${items.join('')}</ul>` : '<p>从本地库挑选 MP3 或从设备标记待移除文件。</p>'}<div class="dialog-info">${this.device?.root === '/Volumes/WALKMAN' ? '真实设备操作：复制不覆盖同名文件；移除会永久删除设备文件，本地原件不受影响。慢速 USB 将逐项执行。' : '虚拟设备操作：只修改测试目录，不访问真实设备。'}播放列表文件仅支持查看和移除，不自动修改列表引用。</div><p id="operationStatus" role="status"></p><div class="dialog-actions"><button class="btn btn-ghost" id="closeSyncPreview">关闭</button>${items.length && this.device ? '<button class="btn btn-primary" id="applyDeviceChanges">确认并执行</button>' : ''}</div>`;
    document.body.appendChild(dialog); dialog.querySelector<HTMLButtonElement>('#closeSyncPreview')!.addEventListener('click', () => dialog.close()); dialog.addEventListener('close', () => dialog.remove()); dialog.addEventListener('click', (event) => { if (event.target === dialog && !this.busy) dialog.close(); });
    dialog.querySelector<HTMLButtonElement>('#applyDeviceChanges')?.addEventListener('click', () => void this.applyChanges(dialog)); dialog.showModal();
  }
  private async applyChanges(dialog: HTMLDialogElement): Promise<void> {
    if (this.busy || !this.device) return;
    const isReal = this.device.root === '/Volumes/WALKMAN';
    if (isReal && !window.confirm(`将对真实设备 ${this.device.root} 执行 ${this.additions.size} 项复制、${this.removals.size} 项永久移除。确定继续吗？`)) return;
    this.busy = true; const button = dialog.querySelector<HTMLButtonElement>('#applyDeviceChanges')!; button.disabled = true; dialog.querySelector<HTMLButtonElement>('#closeSyncPreview')!.disabled = true;
    const status = dialog.querySelector<HTMLElement>('#operationStatus')!;
    const tasks = [...this.additions, ...this.removals].map((key) => ({ action: this.additions.has(key) ? 'copy' : 'remove', area: key.startsWith('playlists:') ? 'playlists' : 'music', path: key.slice(key.indexOf(':') + 1), key }));
    let success = 0; const failures: string[] = [];
    for (const [index, task] of tasks.entries()) {
      status.textContent = `正在处理 ${index + 1}/${tasks.length}：${task.path}`;
      try {
        const response = await fetch('/__dev/device-operation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(task) }); const result = await response.json(); if (!response.ok) throw new Error(result.error);
        if (task.action === 'copy') this.additions.delete(task.key); else this.removals.delete(task.key); success++;
      } catch (error) { failures.push(`${task.path}：${String(error)}`); }
    }
    this.busy = false; dialog.querySelector<HTMLButtonElement>('#closeSyncPreview')!.disabled = false; status.textContent = `完成 ${success} 项，失败 ${failures.length} 项${failures.length ? '：' + failures.join('；') : ''}`;
    this.updateQueue(); await this.load(); dialog.querySelector('#applyDeviceChanges')?.remove(); this.renderInspector();
  }
}
new WorkspaceController();
