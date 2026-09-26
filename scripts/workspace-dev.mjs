import { createReadStream } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const LOCAL_ROOT = '/Users/coreyzhu/Downloads/csomos';
const MAX_FILES = 3000;

function inside(root, target) {
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** List only MP3 names and sizes in the chosen local library; never follow links. */
export async function scanLocal(root = LOCAL_ROOT) {
  const base = await realpath(resolve(root));
  if (base.startsWith('/Volumes/')) throw new Error('本地工作区不能指向挂载设备');
  const files = [];
  const folders = new Set();
  let visited = 0;
  async function walk(dir, prefix, depth) {
    if (depth > 8) return;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (++visited > MAX_FILES) throw new Error('本地音频条目过多，已停止扫描');
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        folders.add(name);
        await walk(join(dir, entry.name), name, depth + 1);
      } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.mp3') {
        files.push({ path: name, size: (await stat(join(dir, entry.name))).size });
      }
    }
  }
  await walk(base, '', 0);
  return { root: base, folders: [...folders].sort(), files: files.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN')) };
}

/** Open a single MP3 under an allowed root; validates real paths before streaming. */
export async function openAudio(root, name, device = false) {
  const base = await realpath(resolve(root));
  if (base.startsWith('/Volumes/') && (!device || base !== '/Volumes/WALKMAN/MUSIC')) throw new Error('不允许从此挂载目录试听');
  if (typeof name !== 'string' || name.includes('\\') || name.includes('\0') || name.split('/').some((part) => part === '..' || part === '.' || !part)) throw new Error('无效文件路径');
  const requested = resolve(base, name);
  if (!inside(base, requested) || extname(requested).toLowerCase() !== '.mp3') throw new Error('仅允许工作区内的 MP3');
  const actual = await realpath(requested);
  if (!inside(base, actual) || actual !== requested) throw new Error('不允许符号链接');
  let cursor = requested;
  while (cursor !== base) {
    if ((await lstat(cursor)).isSymbolicLink()) throw new Error('不允许符号链接');
    cursor = resolve(cursor, '..');
  }
  const info = await stat(actual);
  if (!info.isFile()) throw new Error('目标不是文件');
  return { path: actual, size: info.size };
}

/** DEV-only HTTP audio response with byte ranges for seeking long podcasts. */
export async function serveAudio(request, response, root, name, device = false) {
  const audio = await openAudio(root, name, device);
  const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range || '');
  let start = match ? Number(match[1] || 0) : 0;
  let end = match && match[2] ? Number(match[2]) : audio.size - 1;
  if (match && !match[1] && match[2]) {
    start = Math.max(0, audio.size - Number(match[2]));
    end = audio.size - 1;
  }
  if (!audio.size || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= audio.size) {
    response.statusCode = 416;
    response.setHeader('Content-Range', `bytes */${audio.size}`);
    response.end();
    return;
  }
  end = Math.min(end, audio.size - 1);
  response.statusCode = match ? 206 : 200;
  response.setHeader('Content-Type', 'audio/mpeg');
  response.setHeader('Accept-Ranges', 'bytes');
  response.setHeader('Content-Length', String(end - start + 1));
  response.setHeader('Cache-Control', 'no-store');
  if (match) response.setHeader('Content-Range', `bytes ${start}-${end}/${audio.size}`);
  if (request.method === 'HEAD') { response.end(); return; }
  const stream = createReadStream(audio.path, { start, end });
  stream.on('error', () => response.destroy());
  stream.pipe(response);
}
