import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

const AUDIO_EXTENSIONS = new Set(['.mp3']);
const PLAYLIST_EXTENSIONS = new Set(['.m3u', '.m3u8']);
const MAX_ENTRIES = 3000;

async function scanFolder(root, extensions) {
  const files = [];
  const folders = new Set();
  let visited = 0;
  async function visit(directory, relative, depth) {
    if (depth > 8) return;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (++visited > MAX_ENTRIES) throw new Error('目录条目过多，已停止扫描');
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        folders.add(name);
        await visit(join(directory, entry.name), name, depth + 1);
      } else if (entry.isFile() && extensions.has(extname(entry.name).toLowerCase())) {
        files.push({ path: name, size: (await stat(join(directory, entry.name))).size });
      }
    }
  }
  await visit(root, '', 0);
  return { root, folders: [...folders].sort(), files: files.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN')) };
}

/** Accept explicit real WALKMAN mount or local fixtures; never follow a symlink at the root. */
export async function validateWalkmanRoot(root) {
  const requested = resolve(root);
  if (requested.startsWith('/Volumes/') && requested !== '/Volumes/WALKMAN') throw new Error('只允许显式指定 /Volumes/WALKMAN');
  if ((await lstat(requested)).isSymbolicLink()) throw new Error('设备根目录不能是符号链接');
  const target = await realpath(requested);
  if (target.startsWith('/Volumes/') && target !== '/Volumes/WALKMAN') throw new Error('只允许 /Volumes/WALKMAN');
  const music = join(target, 'MUSIC');
  const playlists = (await readdir(target)).find((name) => name === 'Playlists' || name === 'PLAYLIST');
  if (!playlists) throw new Error('找不到 Playlists 或 PLAYLIST 目录');
  for (const folder of [music, join(target, playlists)]) {
    if (!(await lstat(folder)).isDirectory() || (await lstat(folder)).isSymbolicLink() || (await realpath(folder)) !== folder) throw new Error('设备目录无效或为符号链接');
  }
  if (target === '/Volumes/WALKMAN') {
    const capability = await stat(join(target, 'default-capability.xml'));
    if (!capability.isFile()) throw new Error('未识别到 Walkman 设备');
  }
  return { root: target, music, playlists: join(target, playlists) };
}

export async function scanWalkman(root) {
  const target = await validateWalkmanRoot(root);
  const [music, playlists] = await Promise.all([scanFolder(target.music, AUDIO_EXTENSIONS), scanFolder(target.playlists, PLAYLIST_EXTENSIONS)]);
  return { root: target.root, music, playlists };
}

function validRelative(name) {
  if (typeof name !== 'string' || !name || name.includes('\\') || name.includes('\0') || isAbsolute(name) || name.split('/').some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))) throw new Error('无效文件路径');
  return name;
}

/** Check all existing ancestors, never permit links out of the selected folder. */
async function safePath(root, name, allowMissing = false) {
  validRelative(name);
  const destination = resolve(root, name);
  const rel = relative(root, destination);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('文件不在指定目录内');
  let cursor = root;
  const parts = name.split('/');
  for (const part of parts.slice(0, -1)) {
    cursor = join(cursor, part);
    try {
      const entry = await lstat(cursor);
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('目录不是普通目录');
    } catch (error) {
      if (!allowMissing || error.code !== 'ENOENT') throw error;
    }
  }
  return destination;
}

/** Copy one MP3 without overwriting, using a temporary file to avoid incomplete tracks. */
export async function copyToWalkman(deviceRoot, libraryRoot, name) {
  const target = await validateWalkmanRoot(deviceRoot);
  const sourceRoot = await realpath(resolve(libraryRoot));
  if (sourceRoot.startsWith('/Volumes/')) throw new Error('本地工作区不能指向挂载设备');
  const source = await safePath(sourceRoot, name);
  const destination = await safePath(target.music, name, true);
  if (extname(name).toLowerCase() !== '.mp3') throw new Error('仅支持同步 MP3');
  const sourceInfo = await lstat(source);
  if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) throw new Error('源文件不是普通 MP3');
  try { await lstat(destination); throw new Error('设备上已有同名文件，不会覆盖'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await mkdir(dirname(destination), { recursive: true });
  const temporary = join(dirname(destination), `.${basename(name)}.${process.pid}.${Date.now()}.partial`);
  let created = false;
  try {
    const handle = await open(temporary, 'wx');
    created = true;
    await handle.close();
    await pipeline(createReadStream(source), createWriteStream(temporary));
    if ((await stat(temporary)).size !== sourceInfo.size) throw new Error('复制大小校验失败');
    try { await lstat(destination); throw new Error('设备上已有同名文件，不会覆盖'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await rename(temporary, destination);
    created = false;
    return { path: name, size: sourceInfo.size };
  } finally { if (created) await unlink(temporary).catch(() => {}); }
}

/** Remove only a selected MP3 or playlist file; no recursive deletion. */
export async function removeFromWalkman(deviceRoot, area, name) {
  const target = await validateWalkmanRoot(deviceRoot);
  if (area !== 'music' && area !== 'playlists') throw new Error('未知设备区域');
  const file = await safePath(area === 'music' ? target.music : target.playlists, name);
  if (!(area === 'music' ? AUDIO_EXTENSIONS : PLAYLIST_EXTENSIONS).has(extname(name).toLowerCase())) throw new Error('不允许移除此文件');
  const entry = await lstat(file);
  if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('仅能移除普通文件');
  await unlink(file);
  return { path: name };
}
