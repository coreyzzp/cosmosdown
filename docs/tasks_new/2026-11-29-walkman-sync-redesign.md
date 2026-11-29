# Swim Audio / MiniUBrowser 架构评审与全栈重构方案

> 日期：2026-11-29
> 对齐规范：`web-fullstack`（协议先行、React 18 + Tauri Rust 适配层、三层紧凑 IDE 骨架、草稿模型、批量预览执行、版本可见性）

---

## 一、现状全面 Review：五大核心问题诊断

### 1. 无法切换真实设备（只能连虚拟设备 / 生产包失效）
- **启动期环境变量锁死**：`vite.config.ts` 中 `WALKMAN_DEV_ROOT` 在开发进程启动时静态绑定，未提供运行时扫描 `/Volumes/*` 挂载卷与 UI 动态切换设备的能力。
- **能力滞留在 Vite Dev 中间件**：本地库扫描（`/__dev/library`）、设备扫描（`/__dev/walkman`）、音频试听（`/__dev/audio`）、设备写入（`/__dev/device-operation`）全部写在 `scripts/*.mjs` 中，`src/workspace.ts` 仅在 `import.meta.env.DEV` 下调用，导致打包后的 `MiniUBrowser.app` 完全无法访问本地工作区或真机 `/Volumes/WALKMAN`。
- **真机 FAT32 垃圾文件污染**：实测扫描当前连接的 Sony `NW-WS410 Series`（`/Volumes/WALKMAN`，总容量 3.3 GiB，剩余 918 MiB），`MUSIC/` 下存在大量 macOS 生成的 `._*.mp3` AppleDouble 资源分叉文件及 `.mp3.tmp` 残留文件，容易干扰 Walkman 固件曲库索引。

### 2. 数据同步功能不完整（缺差异计算、容量保护与多源汇聚）
- **无自动 Diff 比对**：本地库与设备目录各自孤立列表，无法一眼区分 `待新增 (Local Only)`、`已同步 (Synced)`、`大小不一致 (Modified)`、`仅在设备 (Device Only)`。
- **无容量水位校验**：`default-capability.xml` 声明 `max-full=90%`，当前设备仅剩 `918 MiB`。缺少同步计划前容量测算，大文件直接复制会半途写满 FAT32 分区失败。
- **多数据源断层**：小宇宙导出（`main.ts`）与本地工作区（`workspace.ts`）双控制器割裂；本机 `/Users/coreyzhu/Music/QQ音乐`（90+ 首 `.ogg`）和网易云音乐目录尚未打通导入。

### 3. 超大文件（1.67G M4A / 3.3G MP3）转换慢、体积膨胀且无法切分阅读
- **实测根因复盘**：
  - 小宇宙缓存源文件 `6b092d4f...m4a` 为 **41 小时 11 分钟** 合集，原始规格 `AAC LC, 32kHz, 单声道, 96kbps`（`1.67 GiB`）。
  - 旧转换器默认强制 `192kbps` 全量重编码，不仅单线程耗时极长，还把文件膨胀至 **`3.31 GiB`**（`#843._丹·卡林硬核历史...mp3`），单文件超过 Walkman 剩余容量近 4 倍，且无屏幕运动耳机一旦误触切歌就回到起点，无法水下分段收听。
- **优化方案**：
  - **智能章节解析 + 固定时长双模切分**：自动提取小宇宙 `description` 或音频 `comment` 标签中的时间戳（如 `【第 1 集｜0:00:00】` 或 `0:01:16 小野田...`），支持按顶层剧集切分、超长章节二次切分，或按 `15 / 30 / 45 / 60 分钟` 固定时长切分。
  - **无损流复制切分（Stream Copy）**：对本地已有 MP3 切分默认启用 `ffmpeg -c copy`，3.3G 文件秒级切完不重编码；需要瘦身时可选 `64k / 96k 单声道` 压半体积。
  - **小宇宙 M4A 选段并行转码**：在小宇宙或切分工作台可直接勾选目标章节，采用输入侧 `-ss ... -to ...` 快速定位 + 多分片并发转码输出独立目录（`01_xxx.mp3`、`02_xxx.mp3`），并支持一键生成配套顺序播放列表。

### 4. 播放列表（Playlist）功能缺失与硬件格式兼容
- **Sony NW-WS410 实机规范**：
  - `default-capability.xml` 指定 `<format id="m3u8"><extension>m3u</extension></format>`，即 **UTF-8 编码、`.m3u` 扩展名**（旧测试样例 `.m3u8` 扩展名真机不识别）。
  - 真机直接拷贝场景下，`.m3u` 写入 `MUSIC/` 根目录（使用相对 `MUSIC/` 的路径）兼容性最佳，同时支持可选同步至 `Playlists/` 目录（使用 `../MUSIC/...` 相对路径）。
  - NW-WS410 在播放列表模式下不支持硬件机身 Shuffle，编辑器需提供**上下调序、一键随机重排（Shuffle）、失效曲目高亮校验、草稿显式保存（`Ctrl/Cmd + S`）**。

### 5. UI 与工程规范偏离 `web-fullstack`
- **空间浪费严重**：旧版顶部 247px 装饰横幅 + 110px 统计大卡占据首屏 55% 以上高度，违背「先空间，后装饰」原则。
- **双样式与松散 TS**：`styles.css` 与 `workspace.css` 混用；`tsconfig.json` 关闭了 `strictNullChecks` 与 `noImplicitAny`；缺少版本记录文件 `WEB_UI_VERSIONS`、快捷键契约与 `/dev` Component Lab。

---

## 二、目标架构设计

1. **协议先行（Protocol Buffer + Codegen）**
   - `proto/swim_sync.proto` 统一定义设备信息、音频条目、同步差异计划、切分章节与任务请求、播放列表草稿、数据源配置等全部数据结构与服务契约。
   - `scripts/codegen.mjs` 一键生成 `src/gen/swim_sync.ts` 与 `src-tauri/src/gen/swim_sync.rs`，禁止手改 `gen/`。
2. **双端同构传输层（`src/api/`）**
   - Tauri 桌面端走原生 `invoke` + `app-message` 事件流 + 本地流式 Range 音频服务（支持大文件任意拖动试听）。
   - 纯浏览器开发 / Component Lab 走 Vite Dev RPC 网关，业务组件只依赖 `src/api/client.ts`。
3. **三层紧凑 IDE 骨架（React 18 + Token CSS）**
   - **顶栏（40px 固定一层）**：应用标识、工作区切换（曲库与同步 / 音频切分器 / 播放列表 / 数据源导入 / Lab）、**设备选择器下拉（真机 `/Volumes/WALKMAN` · 虚拟设备 `.dev/walkman` · 自定义目录 · 热插拔刷新）**、Quick Open 入口（`Ctrl/Cmd + O`）、版本号徽章（`v0.1.x` 点击展开变更历史）。
   - **主区（可拖拽左树 + 中间紧凑高密度虚拟/过滤表格 + 可收起右侧详情/检查器）**：主表格吃掉全部剩余高度，所有列表标配 `InputFilter`（实时过滤、`Esc` 清空、命中计数 `match/total`）。
   - **底栏（状态栏 + 内嵌迷你试听条）**：一行紧凑展示当前试听进度、设为切分起点、设备容量水位条（已用 / 剩余 / 90% 警戒线）与待执行同步项计数。

---

## 三、任务时间线与进度追踪

- [x] **Step 1**：现场设备（`/Volumes/WALKMAN`）、本地库（`/Users/coreyzhu/Downloads/csomos`）、小宇宙 1.67G 源文件与 QQ 音乐目录勘察，完成架构评审文档。
- [x] **Step 2**：升级 `package.json`（React 18、Vitest、TypeScript strict），编写 `proto/swim_sync.proto` 与 `scripts/codegen.mjs`，生成前后端强类型协议代码。
- [x] **Step 3**：实现 Rust 后端核心模块（设备自动发现与切换、本地/设备扫描与 Diff 同步引擎、macOS `._*` 清理、FFmpeg 章节解析与极速切分/并行转码、OGG 批量导入、M3U 播放列表管理、Range 音频试听流服务）。
- [x] **Step 4**：同步升级 Vite Dev 中间件支持同等 RPC 接口，封装 `src/api/`、快捷键中心 `src/prefs/shortcuts.ts`、偏好持久化 `src/prefs/storage.ts` 与版本记录 `src/version.ts`。
- [x] **Step 5**：实现 React 18 核心工作台与 `/dev` Component Lab，完成样式 Token 收敛与响应式容器适配。
- [x] **Step 6**：编写并运行 Vitest 纯逻辑单测（章节解析、同步差异计算、M3U 编解码、格式化）、`tsc --noEmit`、`vite build` 与 `cargo check` 全链路校验。
