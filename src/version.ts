/** 版本修订记录（开发阶段统一 0.1.x）。最新版本在数组最前。 */
export interface VersionInfo {
  ver: string;
  desc: string;
}

export const WEB_UI_VERSIONS: VersionInfo[] = [
  {
    ver: '0.1.3',
    desc: 'UX: 写入进度与分侧目录。拷贝大文件时按钮只显示「正在同步写入…」，目录栏又把本地多层目录和设备一层目录合成一列。写入按钮改为按已写入字节显示真实进度（删除等无字节任务按完成项数，未知总量不造百分比）。目录栏拆成「本地库 / 设备」两个页签，过滤只作用于当前侧；设备文件夹删除只删设备副本，不再按目录做同步对齐。配套 Rust 拷贝按约 1MB 上报字节进度。通过 Vitest 单测、tsc --noEmit 与 cargo check 验证。',
  },
  {
    ver: '0.1.2',
    desc: 'FEAT/UX: 升级 React 18 全栈同步、大文件智能切分与 M3U 播放列表工作台。旧版设备路径被启动期环境变量锁死、1.67G 播客转换慢且膨胀为 3.3G 单文件、无自动同步比对与播放列表编辑。顶栏新增真机 (/Volumes/WALKMAN) 与虚拟沙盒热切换及容量水位监控；支持小宇宙/本地音频章节时间戳自动识别与 MP3 无损秒切；支持 UTF-8 .m3u 播放列表草稿编辑、随机打乱与双目录同步；内置 Quick Open (Ctrl/Cmd+O) 与 /dev Component Lab。不删除用户本地原件，设备写操作均经预览确认并原子校验大小。配套 Rust Tauri 0.1.2 / swimsync.v1 proto。通过 Vitest 单测、tsc --noEmit、vite build 与 cargo check 验证。',
  },
  {
    ver: '0.1.1',
    desc: 'FEAT: 初始本地 MP3 工作区与小宇宙导出双视图。提供基础文件浏览、按需试听与小宇宙 SQLite 批量转码。无生产态设备切换与播放列表内容编辑。',
  },
];

export function currentWebUIVersion(): string {
  return WEB_UI_VERSIONS[0]?.ver ?? '0.0.0';
}
