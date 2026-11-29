import { describe, expect, it } from 'vitest';
import {
  buildFixedIntervalSegments,
  computeSyncDiff,
  evaluateSyncBudget,
  parseChaptersFromDescription,
  parseTimestampSec,
  serializeM3uPreview,
  shuffleTracks,
  subdivideLongChapters,
} from '@/utils/syncModel';
import { formatDuration, formatFileSize } from '@/format';
import { currentWebUIVersion, WEB_UI_VERSIONS } from '@/version';
import { MOCK_DEVICE, MOCK_LIBRARY } from '@/mocks/labFixtures';

describe('syncModel: computeSyncDiff & evaluateSyncBudget', () => {
  it('accurately classifies local_only, synced, and device_only tracks', () => {
    const diff = computeSyncDiff(MOCK_LIBRARY, MOCK_DEVICE);
    const byPath = new Map(diff.map((d) => [d.path, d]));

    expect(byPath.get('投资笔记/134._G2格局下的全球投资.mp3')?.status).toBe('synced');
    expect(byPath.get('onepiece/Folder5 - Believe.mp3')?.status).toBe('device_only');
    expect(
      byPath.get('硬核历史_切分/01_第1集_日本为何从害怕被殖民走到侵略中国.mp3')?.status
    ).toBe('local_only');
  });

  it('detects capacity overflow when syncing multi-GB file to 4GB Walkman', () => {
    const budget = evaluateSyncBudget(
      [
        {
          action: 'copy_music',
          path: '#843._丹·卡林硬核历史.mp3',
          sizeDeltaBytes: 3557960455,
        },
      ],
      3580000000,
      2610000000,
      90
    );
    expect(budget.exceedsCapacity).toBe(true);
    expect(budget.exceedsSafeWatermark).toBe(true);
  });

  it('triggers 90% watermark warning before physical overflow', () => {
    const budget = evaluateSyncBudget(
      [{ action: 'copy_music', path: 'medium.mp3', sizeDeltaBytes: 700_000_000 }],
      3580000000,
      2610000000,
      90
    );
    expect(budget.exceedsCapacity).toBe(false);
    expect(budget.exceedsSafeWatermark).toBe(true);
  });
});

describe('syncModel: chapter detection & fixed/subdivided splitting', () => {
  it('parses HH:MM:SS and MM:SS timestamps including 40+ hour podcasts', () => {
    expect(parseTimestampSec('0:01:16')).toBe(76);
    expect(parseTimestampSec('40:34:47')).toBe(40 * 3600 + 34 * 60 + 47);
    expect(parseTimestampSec('99:99')).toBeNull();
  });

  it('prioritizes major episode markers 【第 X 集｜0:00:00】 over sub-timestamps', () => {
    const sampleNotes = `
⏱️ 时间戳
【第 1 集｜0:00:00】日本为何从害怕被殖民，走到侵略中国？
0:01:16 小野田奉命战斗
0:25:29 岛国与德川秩序
【第 2 集｜4:00:50】工业实力只有美国的1/20
4:35:10 拉贝日记
【第 3 集｜7:45:20】新加坡失守
`;
    const chapters = parseChaptersFromDescription(sampleNotes, 36000);
    expect(chapters).toHaveLength(3);
    expect(chapters[0].startSec).toBe(0);
    expect(chapters[0].endSec).toBe(4 * 3600 + 50);
    expect(chapters[0].title).toBe('第1集_日本为何从害怕被殖民，走到侵略中国？');
    expect(chapters[2].endSec).toBe(36000);
  });

  it('subdivides 4-hour chapters into manageable swim-length sub-segments', () => {
    const subdivided = subdivideLongChapters(
      [
        {
          index: 1,
          title: '第1集',
          startSec: 0,
          endSec: 7200, // 120 min
          durationSec: 7200,
          level: 1,
        },
      ],
      45
    );
    expect(subdivided).toHaveLength(3);
    expect(subdivided[0].title).toBe('第1集_(1-3)');
    expect(subdivided[2].endSec).toBe(7200);
  });

  it('builds fixed-interval segments without tiny trailing slivers', () => {
    const segs = buildFixedIntervalSegments(3620, 30, 'Swim');
    expect(segs).toHaveLength(2);
    expect(segs[0]).toEqual({ index: 1, title: 'Swim 01', startSec: 0, endSec: 1800 });
    expect(segs[1]).toEqual({ index: 2, title: 'Swim 02', startSec: 1800, endSec: 3620 });
  });
});

describe('syncModel: Sony Walkman M3U serialization & shuffle', () => {
  it('serializes UTF-8 relative M3U for both MUSIC/ and Playlists/ locations', () => {
    const tracks = [
      {
        path: 'podcast/01_intro.mp3',
        title: '01 Intro',
        durationSec: 180,
        existsLocally: true,
        existsOnDevice: true,
      },
    ];
    const musicM3u = serializeM3uPreview(tracks, false);
    expect(musicM3u).toContain('#EXTM3U\n#EXTINF:180,01 Intro\npodcast/01_intro.mp3\n');

    const playlistFolderM3u = serializeM3uPreview(tracks, true);
    expect(playlistFolderM3u).toContain('../MUSIC/podcast/01_intro.mp3\n');
  });

  it('shuffles tracks deterministically without mutating input array', () => {
    const orig = [1, 2, 3, 4];
    const out = shuffleTracks(orig, () => 0);
    expect(orig).toEqual([1, 2, 3, 4]);
    expect(out).toHaveLength(4);
  });
});

describe('version & format contracts', () => {
  it('exposes descending three-segment 0.1.x version history', () => {
    expect(currentWebUIVersion()).toMatch(/^0\.1\.\d+$/);
    expect(WEB_UI_VERSIONS[0].ver).toBe(currentWebUIVersion());
  });

  it('formats multi-hour durations and GB sizes cleanly', () => {
    expect(formatDuration(148247)).toBe('41:10:47');
    expect(formatFileSize(1024 * 1024 * 1024)).toBe('1 GB');
  });
});
