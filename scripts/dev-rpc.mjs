import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function sanitizeFilename(raw) {
  return String(raw || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 180);
}

function parseM3uEntries(content) {
  const cleaned = String(content || '').replace(/^\uFEFF/, '');
  const result = [];
  let pending = null;
  for (const raw of cleaned.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.toUpperCase() === '#EXTM3U') continue;
    if (line.startsWith('#EXTINF:')) {
      const rest = line.slice(8);
      const comma = rest.indexOf(',');
      if (comma >= 0) {
        const dur = Number.parseInt(rest.slice(0, comma).trim(), 10);
        pending = {
          durationSec: Number.isFinite(dur) ? dur : -1,
          title: rest.slice(comma + 1).trim(),
        };
      }
      continue;
    }
    if (line.startsWith('#')) continue;
    let normalized = line
      .replace(/\\/g, '/')
      .replace(/^(\.\/)+/, '')
      .replace(/^(\.\.\/)?(MUSIC|Music)\//, '');
    const fallbackTitle = basename(normalized, extname(normalized));
    const info = pending || { durationSec: -1, title: fallbackTitle };
    pending = null;
    result.push({ path: normalized, title: info.title || fallbackTitle, durationSec: info.durationSec });
  }
  return result;
}

function formatM3u(tracks, forPlaylistsFolder) {
  const lines = ['#EXTM3U'];
  for (const t of tracks || []) {
    const cleanPath = String(t.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanPath) continue;
    const title = String(t.title || '').trim() || basename(cleanPath, extname(cleanPath));
    const dur = Number.isFinite(t.durationSec) && t.durationSec > 0 ? Math.round(t.durationSec) : -1;
    lines.push(`#EXTINF:${dur},${title}`);
    lines.push(forPlaylistsFolder ? `../MUSIC/${cleanPath}` : cleanPath);
  }
  lines.push('');
  return lines.join('\n');
}

function parseHmsToken(token) {
  const parts = token.split(':');
  if (parts.length !== 2 && parts.length !== 3) return null;
  if (!parts.every((p) => /^\d{1,3}$/.test(p))) return null;
  if (parts.length === 3) {
    const [h, m, s] = parts.map(Number);
    if (m >= 60 || s >= 60) return null;
    return h * 3600 + m * 60 + s;
  }
  const [m, s] = parts.map(Number);
  if (s >= 60) return null;
  return m * 60 + s;
}

function parseChaptersFromText(text, totalDuration = 0) {
  const marks = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const bracket = /^([【\[])([^】\]]+)[】\]](.*)$/.exec(line);
    if (bracket) {
      const inside = bracket[2];
      const after = bracket[3].trim();
      const tsMatch = /(\d{1,3}:\d{2}(?::\d{2})?)/.exec(inside);
      if (tsMatch) {
        const sec = parseHmsToken(tsMatch[1]);
        if (sec != null) {
          const prefix = inside.split(/[｜|]/)[0].replace(/\s+/g, '');
          const fullTitle = after && prefix ? `${prefix}_${after}` : after || inside;
          marks.push({ sec, title: fullTitle, level: 1 });
          continue;
        }
      }
    }
    const stripped = line.replace(/^[-*•\s]+/, '');
    const lead = /^(\d{1,3}:\d{2}(?::\d{2})?)\s*[-:：|｜]?\s*(.+)$/.exec(stripped);
    if (lead) {
      const sec = parseHmsToken(lead[1]);
      const title = lead[2].trim();
      if (sec != null && title) {
        marks.push({ sec, title, level: 2 });
      }
    }
  }

  const majorCount = marks.filter((m) => m.level === 1).length;
  const chosen = majorCount >= 2 ? marks.filter((m) => m.level === 1) : marks;
  const deduped = [];
  for (const m of chosen) {
    if (totalDuration > 0 && m.sec >= totalDuration) continue;
    const prev = deduped[deduped.length - 1];
    if (prev && (Math.abs(m.sec - prev.sec) < 1 || m.sec < prev.sec)) continue;
    deduped.push(m);
  }
  return deduped.map((m, idx) => {
    const endSec =
      idx + 1 < deduped.length
        ? deduped[idx + 1].sec
        : totalDuration > m.sec
          ? totalDuration
          : m.sec;
    return {
      index: idx + 1,
      title: m.title,
      startSec: m.sec,
      endSec,
      durationSec: Math.max(0, endSec - m.sec),
      level: m.level,
    };
  });
}

async function statVolumeSpace(targetPath) {
  try {
    const { stdout } = await execFileAsync('df', ['-k', targetPath]);
    const line = stdout.trim().split(/\r?\n/)[1];
    if (!line) return { totalBytes: 0, usedBytes: 0, freeBytes: 0 };
    const cols = line.trim().split(/\s+/);
    return {
      totalBytes: (Number(cols[1]) || 0) * 1024,
      usedBytes: (Number(cols[2]) || 0) * 1024,
      freeBytes: (Number(cols[3]) || 0) * 1024,
    };
  } catch {
    return { totalBytes: 0, usedBytes: 0, freeBytes: 0 };
  }
}

async function walkMediaTree(base, allowedExts, collectJunk = false) {
  const folders = new Set();
  const files = [];
  const junkFiles = [];

  async function visit(current, prefix, depth) {
    if (depth > 8) return;
    let entries = [];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const name = entry.name;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (name.startsWith('.')) {
        if (collectJunk && entry.isFile() && (name.startsWith('._') || name.endsWith('.partial'))) {
          const info = await stat(join(current, name)).catch(() => ({ size: 0 }));
          junkFiles.push({
            path: `MUSIC/${rel}`,
            kind: name.startsWith('._') ? 'apple_double' : 'temp_partial',
            size: info.size,
          });
        }
        continue;
      }
      if (entry.isDirectory()) {
        folders.add(rel);
        await visit(join(current, name), rel, depth + 1);
      } else if (entry.isFile()) {
        if (collectJunk && (name.endsWith('.tmp') || name.endsWith('.partial'))) {
          const info = await stat(join(current, name)).catch(() => ({ size: 0 }));
          junkFiles.push({ path: `MUSIC/${rel}`, kind: 'temp_partial', size: info.size });
          continue;
        }
        const ext = extname(name).slice(1).toLowerCase();
        if (allowedExts.includes(ext)) {
          const info = await stat(join(current, name));
          files.push({
            path: rel,
            name,
            folder: prefix,
            size: info.size,
            modifiedMs: Math.round(info.mtimeMs),
            durationSec: 0,
          });
        }
      }
    }
  }

  await visit(base, '', 0);
  files.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
  return { folders: [...folders].sort(), files, junkFiles };
}

async function scanPlaylistsTop(dir, location) {
  const list = [];
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return list;
  }
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
    const ext = extname(entry.name).toLowerCase();
    if (ext !== '.m3u' && ext !== '.m3u8') continue;
    const full = join(dir, entry.name);
    const info = await stat(full);
    const text = await readFile(full, 'utf8').catch(() => '');
    list.push({
      name: basename(entry.name, ext),
      fileName: entry.name,
      location,
      relativePath: entry.name,
      trackCount: parseM3uEntries(text).length,
      sizeBytes: info.size,
    });
  }
  return list;
}

export function createSwimDevRpcState(repoRoot) {
  const home = homedir();
  const virtualPath = resolve(repoRoot, '.dev/walkman');
  const realConnected = async () => {
    try {
      const info = await stat('/Volumes/WALKMAN/default-capability.xml');
      return info.isFile();
    } catch {
      return false;
    }
  };

  const state = {
    initialized: false,
    virtualPath,
    workspace: {
      libraryRoot: process.env.MP3_WORKSPACE_ROOT || join(home, 'Downloads/csomos'),
      activeDeviceId: process.env.WALKMAN_DEV_ROOT
        ? process.env.WALKMAN_DEV_ROOT === '/Volumes/WALKMAN'
          ? 'real:/Volumes/WALKMAN'
          : `custom:${resolve(process.env.WALKMAN_DEV_ROOT)}`
        : '',
      qqMusicRoot: join(home, 'Music/QQ音乐'),
      neteaseMusicRoot: join(home, 'Music/网易云音乐'),
      audioQuality: 'medium',
      maxConcurrentTasks: 3,
      playlistWriteMode: 'both',
    },
  };

  async function ensureInit() {
    if (state.initialized) return;
    state.initialized = true;
    await mkdir(join(virtualPath, 'MUSIC'), { recursive: true });
    await mkdir(join(virtualPath, 'Playlists'), { recursive: true });
    if (!state.workspace.activeDeviceId) {
      state.workspace.activeDeviceId = (await realConnected())
        ? 'real:/Volumes/WALKMAN'
        : `virtual:${virtualPath}`;
    }
  }

  async function inspectTarget(id, kind, rootPath) {
    try {
      const st = await lstat(rootPath);
      if (!st.isDirectory() || st.isSymbolicLink()) return null;
    } catch {
      return null;
    }
    const musicExists = await stat(join(rootPath, 'MUSIC'))
      .then((s) => s.isDirectory())
      .catch(() => false);
    let model = '';
    let firmware = '';
    let maxFullPercent = 90;
    try {
      const xml = await readFile(join(rootPath, 'default-capability.xml'), 'utf8');
      model = /<marketingname>([^<]+)<\/marketingname>/.exec(xml)?.[1]?.trim() || '';
      firmware = /<firmwareversion>([^<]+)<\/firmwareversion>/.exec(xml)?.[1]?.trim() || '';
      maxFullPercent = Number(/<max-full>([^<]+)<\/max-full>/.exec(xml)?.[1] || 90);
    } catch {
      // ignore
    }

    let space = { totalBytes: 4 * 1024 * 1024 * 1024, usedBytes: 0, freeBytes: 4 * 1024 * 1024 * 1024 };
    if (kind !== 'virtual') {
      space = await statVolumeSpace(rootPath);
    } else {
      const tree = await walkMediaTree(join(rootPath, 'MUSIC'), ['mp3'], false);
      const used = tree.files.reduce((acc, f) => acc + f.size, 0);
      space = { totalBytes: 4 * 1024 ** 3, usedBytes: used, freeBytes: 4 * 1024 ** 3 - used };
    }

    const volName = basename(rootPath) || 'WALKMAN';
    return {
      id,
      name: kind === 'virtual' ? '虚拟 Walkman 沙盒 (.dev/walkman)' : model ? `${model} (${volName})` : volName,
      kind,
      rootPath,
      model: kind === 'virtual' ? 'Virtual Sandbox' : model,
      firmware,
      connected: musicExists,
      totalBytes: space.totalBytes,
      usedBytes: space.usedBytes,
      freeBytes: space.freeBytes,
      maxFullPercent,
    };
  }

  async function listDevices() {
    await ensureInit();
    const devices = [];
    try {
      const vols = await readdir('/Volumes', { withFileTypes: true });
      for (const v of vols) {
        if (v.isSymbolicLink() || !v.isDirectory()) continue;
        const p = join('/Volumes', v.name);
        const hasCap = await stat(join(p, 'default-capability.xml')).then((s) => s.isFile()).catch(() => false);
        const hasMusic = await stat(join(p, 'MUSIC')).then((s) => s.isDirectory()).catch(() => false);
        if (hasCap || hasMusic) {
          const d = await inspectTarget(`real:${p}`, 'real', p);
          if (d) devices.push(d);
        }
      }
    } catch {
      // ignore
    }

    if (!devices.some((d) => d.rootPath === '/Volumes/WALKMAN')) {
      devices.push({
        id: 'real:/Volumes/WALKMAN',
        name: 'Sony Walkman (未挂载)',
        kind: 'real',
        rootPath: '/Volumes/WALKMAN',
        model: 'NW-WS410 Series',
        firmware: '',
        connected: false,
        totalBytes: 0,
        usedBytes: 0,
        freeBytes: 0,
        maxFullPercent: 90,
      });
    }

    const vdev = await inspectTarget(`virtual:${virtualPath}`, 'virtual', virtualPath);
    if (vdev) devices.push(vdev);

    if (state.workspace.activeDeviceId.startsWith('custom:')) {
      const cp = state.workspace.activeDeviceId.slice(7);
      const cdev = await inspectTarget(state.workspace.activeDeviceId, 'custom', cp);
      if (cdev) devices.push(cdev);
    }

    return { devices, activeDeviceId: state.workspace.activeDeviceId };
  }

  function activeRootPath() {
    const id = state.workspace.activeDeviceId;
    const idx = id.indexOf(':');
    return idx >= 0 ? id.slice(idx + 1) : id;
  }

  async function findPlaylistsDir(devRoot) {
    for (const candidate of ['Playlists', 'PLAYLIST', 'PLAYLISTS']) {
      const p = join(devRoot, candidate);
      try {
        if ((await stat(p)).isDirectory()) return p;
      } catch {
        // continue
      }
    }
    return join(devRoot, 'Playlists');
  }

  async function scanLibrary() {
    await ensureInit();
    await mkdir(state.workspace.libraryRoot, { recursive: true });
    const root = await realpath(state.workspace.libraryRoot);
    const { folders, files } = await walkMediaTree(root, ['mp3'], false);
    const playlists = [
      ...(await scanPlaylistsTop(join(root, '.playlists'), 'local')),
      ...(await scanPlaylistsTop(root, 'local')),
    ];
    const seen = new Set();
    const deduped = playlists.filter((p) => {
      if (seen.has(p.fileName)) return false;
      seen.add(p.fileName);
      return true;
    });
    return { rootPath: root, folders, files, playlists: deduped };
  }

  async function scanActiveDevice() {
    const list = await listDevices();
    const target = list.devices.find((d) => d.id === state.workspace.activeDeviceId) || {
      id: state.workspace.activeDeviceId,
      name: '未连接',
      kind: 'real',
      rootPath: activeRootPath(),
      model: '',
      firmware: '',
      connected: false,
      totalBytes: 0,
      usedBytes: 0,
      freeBytes: 0,
      maxFullPercent: 90,
    };
    if (!target.connected) {
      return { target, musicFolders: [], musicFiles: [], playlists: [], junkFiles: [] };
    }
    const musicDir = join(target.rootPath, 'MUSIC');
    const { folders, files, junkFiles } = await walkMediaTree(musicDir, ['mp3', 'm4a', 'wav', 'wma'], true);
    const plDir = await findPlaylistsDir(target.rootPath);
    const playlists = [
      ...(await scanPlaylistsTop(musicDir, 'device_music')),
      ...(await scanPlaylistsTop(plDir, 'device_playlists')),
    ];
    return {
      target,
      musicFolders: folders,
      musicFiles: files,
      playlists,
      junkFiles,
    };
  }

  async function handleRpc(method, req = {}) {
    await ensureInit();
    switch (method) {
      case 'get_workspace_config':
        return state.workspace;
      case 'update_workspace_config':
        Object.assign(state.workspace, Object.fromEntries(Object.entries(req).filter(([, v]) => v !== '' && v != null)));
        return state.workspace;
      case 'list_devices':
        return listDevices();
      case 'select_device':
        if (req.customPath) state.workspace.activeDeviceId = `custom:${resolve(req.customPath)}`;
        else if (req.deviceId) state.workspace.activeDeviceId = req.deviceId;
        return scanActiveDevice();
      case 'scan_library':
        return scanLibrary();
      case 'scan_active_device':
        return scanActiveDevice();
      case 'get_playlist': {
        const libRoot = state.workspace.libraryRoot;
        const devRoot = activeRootPath();
        let filePath;
        if (req.location === 'local') {
          const draft = join(libRoot, '.playlists', req.relativePath);
          filePath = await stat(draft).then(() => draft).catch(() => join(libRoot, req.relativePath));
        } else if (req.location === 'device_music') {
          filePath = join(devRoot, 'MUSIC', req.relativePath);
        } else {
          filePath = join(await findPlaylistsDir(devRoot), req.relativePath);
        }
        const text = await readFile(filePath, 'utf8');
        const entries = parseM3uEntries(text);
        const tracks = await Promise.all(
          entries.map(async (e) => ({
            ...e,
            existsLocally: await stat(join(libRoot, e.path)).then((s) => s.isFile()).catch(() => false),
            existsOnDevice: await stat(join(devRoot, 'MUSIC', e.path)).then((s) => s.isFile()).catch(() => false),
          }))
        );
        return {
          name: basename(req.relativePath, extname(req.relativePath)),
          location: req.location,
          relativePath: req.relativePath,
          tracks,
        };
      }
      case 'save_playlist': {
        const safe = sanitizeFilename(req.name);
        if (!safe) throw new Error('播放列表名称不能为空');
        const fileName = `${safe}.m3u`;
        const draftDir = join(state.workspace.libraryRoot, '.playlists');
        await mkdir(draftDir, { recursive: true });
        await writeFile(join(draftDir, fileName), formatM3u(req.tracks, false), 'utf8');
        if (req.syncToDevice) {
          const devRoot = activeRootPath();
          const mode = state.workspace.playlistWriteMode || 'both';
          if (mode !== 'playlists_dir') {
            await writeFile(join(devRoot, 'MUSIC', fileName), formatM3u(req.tracks, false), 'utf8');
          }
          if (mode === 'both' || mode === 'playlists_dir') {
            const plDir = await findPlaylistsDir(devRoot);
            await mkdir(plDir, { recursive: true });
            await writeFile(join(plDir, fileName), formatM3u(req.tracks, true), 'utf8');
          }
        }
        return handleRpc('get_playlist', { location: 'local', relativePath: fileName });
      }
      case 'delete_local_playlist': {
        const target = join(state.workspace.libraryRoot, '.playlists', req.relativePath);
        await unlink(target).catch(() => {});
        return { action: 'delete_local_playlist', path: req.relativePath, success: true, error: '' };
      }
      case 'execute_sync': {
        const devRoot = activeRootPath();
        const musicDir = join(devRoot, 'MUSIC');
        const libRoot = state.workspace.libraryRoot;
        const outcomes = [];
        let succeeded = 0;
        let failed = 0;
        for (const item of req.actions || []) {
          try {
            if (item.action === 'copy_music' || item.action === 'replace_music') {
              const src = join(libRoot, item.path);
              const dst = join(musicDir, item.path);
              if (item.action === 'copy_music') {
                const exists = await stat(dst).then(() => true).catch(() => false);
                if (exists) throw new Error('设备已存在同名文件');
              }
              await mkdir(dirname(dst), { recursive: true });
              const tmp = `${dst}.${process.pid}.partial`;
              await copyFile(src, tmp);
              await rename(tmp, dst);
            } else if (item.action === 'remove_music') {
              await unlink(join(musicDir, item.path));
            } else if (item.action === 'remove_playlist') {
              const plDir = await findPlaylistsDir(devRoot);
              await unlink(join(musicDir, item.path)).catch(() => {});
              await unlink(join(plDir, item.path)).catch(() => {});
            } else if (item.action === 'sync_playlist') {
              const doc = await handleRpc('get_playlist', { location: 'local', relativePath: item.path });
              await handleRpc('save_playlist', { name: doc.name, tracks: doc.tracks, syncToDevice: true });
            } else if (item.action === 'clean_junk') {
              await unlink(join(devRoot, item.path));
            }
            succeeded++;
            outcomes.push({ action: item.action, path: item.path, success: true, error: '' });
          } catch (err) {
            failed++;
            outcomes.push({ action: item.action, path: item.path, success: false, error: String(err.message || err) });
          }
        }
        return { total: (req.actions || []).length, succeeded, failed, outcomes };
      }
      case 'probe_audio': {
        const info = await stat(req.sourcePath);
        const { stdout } = await execFileAsync('ffprobe', [
          '-v',
          'quiet',
          '-print_format',
          'json',
          '-show_format',
          '-show_streams',
          '-show_chapters',
          req.sourcePath,
        ]);
        const parsed = JSON.parse(stdout);
        const fmt = parsed.format || {};
        const tags = fmt.tags || {};
        const stream = (parsed.streams || []).find((s) => s.codec_type === 'audio') || {};
        const durationSec = Number(fmt.duration || 0);
        const comment = tags.comment || tags.COMMENT || tags.description || req.fallbackDescription || '';
        const detectedChapters = parseChaptersFromText(comment, durationSec);
        return {
          sourcePath: req.sourcePath,
          fileName: basename(req.sourcePath),
          formatName: fmt.format_name || '',
          codecName: stream.codec_name || '',
          sizeBytes: info.size,
          durationSec,
          bitRate: Number(fmt.bit_rate || 0),
          sampleRate: Number(stream.sample_rate || 0),
          channels: Number(stream.channels || 0),
          title: tags.title || tags.TITLE || '',
          artist: tags.artist || tags.ARTIST || '',
          album: tags.album || tags.ALBUM || '',
          comment,
          detectedChapters,
        };
      }
      case 'split_audio': {
        const libRoot = state.workspace.libraryRoot;
        const subdir = sanitizeFilename(req.outputSubdir || basename(req.sourcePath, extname(req.sourcePath))).slice(0, 60);
        const outDir = join(libRoot, subdir);
        await mkdir(outDir, { recursive: true });
        const isMp3 = extname(req.sourcePath).toLowerCase() === '.mp3';
        const useCopy = req.mode === 'copy' && isMp3;
        const createdFiles = [];
        const failedSegments = [];
        const tracks = [];

        for (let i = 0; i < (req.segments || []).length; i++) {
          const seg = req.segments[i];
          const idxNum = seg.index || i + 1;
          const cleanTitle = sanitizeFilename(seg.title).slice(0, 80);
          const fileName = `${String(idxNum).padStart(2, '0')}_${cleanTitle || `Part_${idxNum}`}.mp3`;
          const outFile = join(outDir, fileName);
          const args = [
            '-y',
            '-loglevel',
            'error',
            '-ss',
            String(seg.startSec),
            '-to',
            String(seg.endSec),
            '-i',
            req.sourcePath,
            '-vn',
          ];
          if (useCopy) {
            args.push('-c:a', 'copy', '-write_xing', '1');
          } else {
            args.push('-c:a', 'libmp3lame', '-b:a', req.bitrate || '96k');
            if (req.mono) args.push('-ac', '1');
          }
          args.push('-metadata', `title=${seg.title || fileName}`, outFile);
          try {
            await execFileAsync('ffmpeg', args);
            const rel = `${subdir}/${fileName}`;
            createdFiles.push(rel);
            tracks.push({
              path: rel,
              title: seg.title || fileName,
              durationSec: Math.round(seg.endSec - seg.startSec),
              existsLocally: true,
              existsOnDevice: false,
            });
          } catch (err) {
            failedSegments.push({ action: 'split', path: fileName, success: false, error: String(err) });
          }
        }
        let playlistPath = '';
        if (req.generatePlaylist && tracks.length > 0) {
          const doc = await handleRpc('save_playlist', {
            name: req.playlistName || subdir,
            tracks,
            syncToDevice: false,
          });
          playlistPath = doc.relativePath;
        }
        return { outputDir: outDir, createdFiles, playlistPath, failedSegments };
      }
      case 'scan_external_source': {
        try {
          const entries = await readdir(req.rootPath, { withFileTypes: true });
          const lib = await scanLibrary();
          const stems = new Set(lib.files.map((f) => basename(f.name, extname(f.name)).toLowerCase()));
          const files = [];
          for (const e of entries) {
            if (!e.isFile() || e.isSymbolicLink() || e.name.startsWith('.')) continue;
            const ext = extname(e.name).slice(1).toLowerCase();
            const supported = ['ogg', 'mp3', 'm4a', 'flac', 'wav', 'aac'].includes(ext);
            const encrypted = ['qmc0', 'qmc3', 'qmcflac', 'mgg', 'mflac', 'ncm'].includes(ext);
            if (!supported && !encrypted) continue;
            const full = join(req.rootPath, e.name);
            const info = await stat(full);
            const stem = basename(e.name, extname(e.name));
            files.push({
              sourcePath: full,
              name: e.name,
              format: ext.toUpperCase(),
              size: info.size,
              modifiedMs: Math.round(info.mtimeMs),
              supported,
              alreadyImported: stems.has(stem.toLowerCase()) || stems.has(sanitizeFilename(stem).toLowerCase()),
            });
          }
          files.sort((a, b) => b.modifiedMs - a.modifiedMs);
          return { rootPath: req.rootPath, exists: true, files };
        } catch {
          return { rootPath: req.rootPath, exists: false, files: [] };
        }
      }
      case 'import_external_files': {
        const sub = req.targetSubfolder
          ? join(state.workspace.libraryRoot, sanitizeFilename(req.targetSubfolder))
          : state.workspace.libraryRoot;
        await mkdir(sub, { recursive: true });
        const outcomes = [];
        let succeeded = 0;
        let failed = 0;
        for (const src of req.sourcePaths || []) {
          const fname = basename(src);
          const ext = extname(src).slice(1).toLowerCase();
          const outFile = join(sub, `${sanitizeFilename(basename(src, extname(src)))}.mp3`);
          try {
            if (ext === 'mp3') {
              await copyFile(src, outFile);
            } else {
              await execFileAsync('ffmpeg', [
                '-y',
                '-loglevel',
                'error',
                '-i',
                src,
                '-vn',
                '-c:a',
                'libmp3lame',
                '-b:a',
                req.bitrate || '192k',
                outFile,
              ]);
            }
            succeeded++;
            outcomes.push({ action: 'import', path: fname, success: true, error: '' });
          } catch (err) {
            failed++;
            outcomes.push({ action: 'import', path: fname, success: false, error: String(err) });
          }
        }
        return { total: (req.sourcePaths || []).length, succeeded, failed, outcomes };
      }
      default:
        throw new Error(`Unsupported dev RPC method: ${method}`);
    }
  }

  async function serveStream(request, response) {
    await ensureInit();
    const url = new URL(request.url || '/', 'http://localhost');
    const area = url.searchParams.get('area') || 'local';
    const rel = url.searchParams.get('path') || '';
    const filePath =
      area === 'device'
        ? join(activeRootPath(), 'MUSIC', rel)
        : area === 'external'
          ? rel
          : join(state.workspace.libraryRoot, rel);
    const info = await stat(filePath);
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range || '');
    const start = range ? Number(range[1] || 0) : 0;
    const end = range && range[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
    response.statusCode = range ? 206 : 200;
    response.setHeader('Content-Type', 'audio/mpeg');
    response.setHeader('Accept-Ranges', 'bytes');
    response.setHeader('Content-Length', String(end - start + 1));
    if (range) response.setHeader('Content-Range', `bytes ${start}-${end}/${info.size}`);
    if (request.method === 'HEAD') {
      response.end();
      return;
    }
    createReadStream(filePath, { start, end }).pipe(response);
  }

  return { handleRpc, serveStream };
}
