import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { audioStamp, hashAudio } from './audioHash';

it('streams a multi-chunk file and reads live attributes without stale index values', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'musix-hash-'));
    const file = join(folder, '测试.flac');
    try {
        const content = Buffer.alloc(256 * 1024 + 1, 7);
        await writeFile(file, content);
        const before = await audioStamp(file);
        assert.equal(before.size, content.length);
        assert.equal(await hashAudio(file), createHash('sha256').update(content).digest('hex'));
        await writeFile(file, 'changed');
        assert.notDeepEqual(await audioStamp(file), before);
        await assert.rejects(audioStamp(folder));
    } finally {
        await rm(file, { force: true });
        await rmdir(folder);
    }
});
