import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { applyPreview, parseSnapshot, preview, type Port } from './musix';

// Manager 从临时 FLAC 曲库导出的原始快照，含非 BMP 字符。
const raw =
    '{"format":"musix-playlist","version":1,"songs":{"3f47aa01c1954556a44c1fb82936ab67":{"title":"本地1","artist":"","album":"","assets":[{"sha256":"c575f540880a0cac4f6c205c9ac413a1f727575ee36830fb806da53b6f2cd263","size":132,"duration_ms":2000,"format":"flac","filename":"本地1.flac"}]},"a741eb2bbf39442e8431e23718daa867":{"title":"本地0","artist":"","album":"","assets":[{"sha256":"8453f3d6d397638e4634ea38c7f58eaedb77dfc42351242c138a648782e67b61","size":110,"duration_ms":1000,"format":"flac","filename":"本地0.flac"}]},"b5a7e89c46de47fa84bb4ea61773eb93":{"title":"本地2","artist":"","album":"","assets":[{"sha256":"53132a7595ef32fc6c811bdb23d4df61d558cf1944bfdce721d5ca8ca28e9d2e","size":154,"duration_ms":3000,"format":"flac","filename":"本地2.flac"}]}},"playlists":[{"id":"61bc65b13eae4a24ae76398fe5e60835","name":"测试收藏 🎵","position":0,"tracks":[{"song_id":"a741eb2bbf39442e8431e23718daa867","position":0,"added_at":1797306663470,"batch_rank":0},{"song_id":"3f47aa01c1954556a44c1fb82936ab67","position":1,"added_at":1797306663470,"batch_rank":1},{"song_id":"b5a7e89c46de47fa84bb4ea61773eb93","position":2,"added_at":1797306663470,"batch_rank":2}]}],"revision":"3e9ae613a3a8fb796fc8997b6c0412d430b190ef2eceff15b26b2ac047a566ce","exported_at":"2026-12-15T03:51:03.473081+00:00"}';
const parse = (text = raw) =>
    parseSnapshot(text, async (s) => createHash('sha256').update(s).digest('hex'));
type Item = { platform: string; id: string };
const item = (id: string) => ({ platform: 'local', id });
function setup() {
    const lists = [{ id: 'private', title: '测试收藏 🎵', description: '' }];
    let rows: Item[] = [];
    const port: Port<Item> = {
        list: async () => lists,
        create: async (title, description) => {
            lists.push({ id: 'managed', title, description });
            return 'managed';
        },
        read: async () => rows,
        append: async (_, items) => {
            rows = [...items, ...rows];
        },
        order: async (_, ordered) => {
            rows = ordered;
        },
    };
    async function plan(...ids: string[]) {
        const data = await parse();
        const tracks = data.playlists[0]!.tracks;
        return preview(
            data,
            ids.map(item),
            port,
            async (x) => {
                if (x.id === 'bad') throw new Error('read');
                return data.songs[tracks[Number(x.id[0])]!.song_id]!.assets[0]!.sha256;
            },
            () => {},
        );
    }
    return { plan, port, lists };
}
it('imports a real Manager snapshot, fills gaps and preserves private tracks', async () => {
    const { port, plan, lists } = setup();
    const first = await plan('2', '0');
    assert.equal(first.missing.length, 1);
    await applyPreview(first, port);
    assert.equal(lists.length, 2);
    assert.deepEqual(await port.read('managed'), ['0', '2'].map(item));
    await port.append('managed', [item('mine')]);
    await applyPreview(await plan('2', '1', '0'), port);
    assert.deepEqual(await port.read('managed'), ['mine', '0', '1', '2'].map(item));
    assert.equal((await plan('0', '1', '2')).changes.length, 0);
});
it('reports duplicate content and read errors, blocks stale writes', async () => {
    const { port, plan } = setup();
    const p = await plan('0', '0copy', '1', 'bad');
    assert.equal(p.ambiguous.length, 1);
    assert.equal(p.unreadable.length, 1);
    await applyPreview(p, port);
    const next = await plan('0', '1', '2');
    await port.append('managed', [item('mine')]);
    await assert.rejects(applyPreview(next, port));
    assert.deepEqual(await port.read('managed'), ['mine', '1'].map(item));
});
it('rejects changed data, invalid order, duplicate markers and unknown versions', async () => {
    await assert.rejects(parse(raw.replace('测试', '更新')));
    await assert.rejects(parse(raw.replace('"position":0', '"position":1')));
    await assert.rejects(parse(raw.replace('"version":1', '"version":2')));
    const { port, plan, lists } = setup();
    await applyPreview(await plan('0'), port);
    lists.push({ ...lists[1]!, id: 'copy' });
    await assert.rejects(plan('1'));
});
