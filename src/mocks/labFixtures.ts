/** Component Lab 专用 Mock 数据集（供 `/dev` 在脱离硬件环境下测试空态、常规态、超限态与部分失败态）。 */
import type { DeviceSnapshot, LibrarySnapshot, SyncActionItem } from '@/gen/swim_sync';

export const MOCK_LIBRARY: LibrarySnapshot = {
  rootPath: '/Users/coreyzhu/Downloads/csomos',
  folders: ['三好私房课', '投资笔记', '硬核历史_切分'],
  files: [
    {
      path: '#843._丹·卡林硬核历史：日本侵华战争、奴隶贸易与维京时代.mp3',
      name: '#843._丹·卡林硬核历史：日本侵华战争、奴隶贸易与维京时代.mp3',
      folder: '',
      size: 3557960455,
      modifiedMs: 1764386820000,
      durationSec: 148247,
    },
    {
      path: '硬核历史_切分/01_第1集_日本为何从害怕被殖民走到侵略中国.mp3',
      name: '01_第1集_日本为何从害怕被殖民走到侵略中国.mp3',
      folder: '硬核历史_切分',
      size: 173200000,
      modifiedMs: 1764390000000,
      durationSec: 14450,
    },
    {
      path: '投资笔记/134._G2格局下的全球投资.mp3',
      name: '134._G2格局下的全球投资.mp3',
      folder: '投资笔记',
      size: 103809024,
      modifiedMs: 1764300000000,
      durationSec: 4320,
    },
  ],
  playlists: [
    {
      name: '晨泳播客',
      fileName: '晨泳播客.m3u',
      location: 'local',
      relativePath: '晨泳播客.m3u',
      trackCount: 2,
      sizeBytes: 245,
    },
  ],
};

export const MOCK_DEVICE: DeviceSnapshot = {
  target: {
    id: 'real:/Volumes/WALKMAN',
    name: 'WALKMAN NW-WS410 Series (WALKMAN)',
    kind: 'real',
    rootPath: '/Volumes/WALKMAN',
    model: 'NW-WS410 Series',
    firmware: '1.03',
    connected: true,
    totalBytes: 3580000000,
    usedBytes: 2610000000,
    freeBytes: 970000000,
    maxFullPercent: 90,
  },
  musicFolders: ['onepiece', 'podcast'],
  musicFiles: [
    {
      path: '投资笔记/134._G2格局下的全球投资.mp3',
      name: '134._G2格局下的全球投资.mp3',
      folder: '投资笔记',
      size: 103809024,
      modifiedMs: 1764300000000,
      durationSec: 4320,
    },
    {
      path: 'onepiece/Folder5 - Believe.mp3',
      name: 'Folder5 - Believe.mp3',
      folder: 'onepiece',
      size: 9820000,
      modifiedMs: 1760000000000,
      durationSec: 230,
    },
  ],
  playlists: [],
  junkFiles: [
    { path: 'MUSIC/onepiece/._Folder5 - Believe.mp3', kind: 'apple_double', size: 4096 },
    { path: 'MUSIC/podcast/._out.mp3', kind: 'apple_double', size: 4096 },
  ],
};

export const MOCK_SYNC_ACTIONS: SyncActionItem[] = [
  {
    action: 'copy_music',
    path: '硬核历史_切分/01_第1集_日本为何从害怕被殖民走到侵略中国.mp3',
    sizeDeltaBytes: 173200000,
  },
  {
    action: 'clean_junk',
    path: 'MUSIC/onepiece/._Folder5 - Believe.mp3',
    sizeDeltaBytes: -4096,
  },
  {
    action: 'sync_playlist',
    path: '晨泳播客.m3u',
    sizeDeltaBytes: 245,
  },
];
