import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyToWalkman, removeFromWalkman, scanWalkman } from '../scripts/walkman-dev.mjs';

const fixture = resolve(dirname(fileURLToPath(import.meta.url)), '../.dev/walkman');

test('reads MUSIC and PLAYLIST files from the development fixture', async () => {
  const snapshot = await scanWalkman(fixture);
  assert.equal(snapshot.root, fixture);
  assert.deepEqual(snapshot.music.folders, ['播客', '晨泳']);
  assert.equal(snapshot.music.files.length, 3);
  assert.equal(snapshot.playlists.files[0].path, '晨泳.m3u8');
});

test('rejects another mounted volume', async () => {
  await assert.rejects(scanWalkman('/Volumes/OTHER'), /只允许显式指定/);
});

test('copies MP3 without overwrite and removes only selected files', async () => {
  const base = await mkdtemp(join(tmpdir(), 'swim-device-'));
  const device = join(base, 'device'); const library = join(base, 'library');
  try {
    await mkdir(join(device, 'MUSIC'), { recursive: true }); await mkdir(join(device, 'Playlists')); await mkdir(join(library, 'podcast'), { recursive: true });
    await writeFile(join(library, 'podcast', 'new.mp3'), 'sample');
    const snapshot = await scanWalkman(device);
    assert.equal(snapshot.playlists.root, join(snapshot.root, 'Playlists'));
    await copyToWalkman(device, library, 'podcast/new.mp3');
    assert.equal(await readFile(join(device, 'MUSIC', 'podcast', 'new.mp3'), 'utf8'), 'sample');
    await assert.rejects(copyToWalkman(device, library, 'podcast/new.mp3'), /已有同名/);
    await assert.rejects(removeFromWalkman(device, 'music', '../new.mp3'), /无效文件路径/);
    await writeFile(join(device, 'Playlists', 'list.m3u'), 'podcast/new.mp3');
    await removeFromWalkman(device, 'playlists', 'list.m3u');
    await assert.rejects(stat(join(device, 'Playlists', 'list.m3u')), { code: 'ENOENT' });
    await removeFromWalkman(device, 'music', 'podcast/new.mp3');
    assert.equal(await readFile(join(library, 'podcast', 'new.mp3'), 'utf8'), 'sample');
    await mkdir(join(library, 'escape'));
    await writeFile(join(library, 'escape', 'new.mp3'), 'sample');
    await symlink(library, join(device, 'MUSIC', 'escape'));
    await assert.rejects(copyToWalkman(device, library, 'escape/new.mp3'), /目录不是普通目录/);
  } finally { await rm(base, { recursive: true, force: true }); }
});
