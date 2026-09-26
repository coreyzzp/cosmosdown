import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAudio, scanLocal } from '../scripts/workspace-dev.mjs';

test('local library lists MP3 only and skips symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'swim-library-'));
  try {
    await mkdir(join(root, 'Morning'));
    await writeFile(join(root, 'Morning', 'Song.mp3'), 'abc');
    await writeFile(join(root, 'skip.ogg'), 'abc');
    await symlink(join(root, 'Morning'), join(root, 'linked'));
    const snapshot = await scanLocal(root);
    assert.deepEqual(snapshot.folders, ['Morning']);
    assert.deepEqual(snapshot.files, [{ path: 'Morning/Song.mp3', size: 3 }]);
    assert.equal((await openAudio(root, 'Morning/Song.mp3')).size, 3);
    await assert.rejects(openAudio(root, '../outside.mp3'), /无效文件路径/);
    await assert.rejects(openAudio(root, 'linked/Song.mp3'), /不允许符号链接/);
    await assert.rejects(openAudio(root, 'skip.ogg'), /仅允许工作区内的 MP3/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
