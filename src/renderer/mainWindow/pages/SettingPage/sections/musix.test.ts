import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { hashCache, applyPreview, parseSnapshot, preview, type Port } from './musix';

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
        backup: async () => {},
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

const v2 =
    '{"format":"musix-playlist","version":2,"songs":{"2a568816ed154a46b2bb7c19c365952d":{"title":"试听","artist":"","album":"","assets":[{"sha256":"8453f3d6d397638e4634ea38c7f58eaedb77dfc42351242c138a648782e67b61","size":110,"duration_ms":1000,"format":"flac","filename":"试听.flac","relative_path":"专辑/试听.flac","mtime_ns":"1797570011725710200"}]}},"playlists":[{"id":"47703b0e5b3e4aacac7b0308d0f3998b","name":"测试 🎵","position":0,"tracks":[{"song_id":"2a568816ed154a46b2bb7c19c365952d","position":0,"added_at":1797570011800,"batch_rank":0}]}],"library_id":"99b94db0d9b54b7891a287b58e91139d","sequence":1,"revision":"0c6a4db83b263ceff3f55d542b8f3f26100ad88959a644c183e4c780537e43e2","exported_at":"2026-12-18T05:00:11.806266+00:00"}';
it('parses Manager v2 and binds the path and sequence to the revision', async () => {
    assert.equal((await parse(v2)).sequence, 1);
    await assert.rejects(parse(v2.replace('专辑/', '../')));
    await assert.rejects(parse(v2.replace('专辑/', '其他/')));
    await assert.rejects(parse(v2.replace('"sequence":1', '"sequence":2')));
});

it('mirrors only linked sheets after backup, checks baseline and skips incomplete sheets', async () => {
    const { port, lists } = setup();
    let state: string | undefined;
    const store = {
        get: () => state,
        set: (_: string, value: string) => {
            state = value;
        },
    };
    const data = await parse();
    const pub = await parse(v2);
    data.version = 2;
    data.library_id = pub.library_id;
    data.sequence = 2;
    const p = data.playlists[0]!;
    const hashes = p.tracks.map((t) => data.songs[t.song_id]!.assets[0]!.sha256);
    const plan = (ids = ['0', '1', '2']) =>
        preview(
            data,
            ids.map(item),
            port,
            async (x) => hashes[Number(x.id)],
            () => {},
            { mirror: true, store },
        );
    let backups = 0;
    port.backup = async () => {
        backups++;
    };
    port.rename = async (_, title) => {
        lists[1]!.title = title;
    };
    port.drop = async () => {
        lists.splice(1, 1);
    };
    port.remove = async (id, refs) => {
        await port.order(
            id,
            (await port.read(id)).filter((x) => !refs.some((r) => r.id === x.id)),
        );
    };
    await applyPreview(await plan(), port, store);
    assert.equal(backups, 1);
    assert.equal((await plan()).changes.length, 0);
    data.sequence = 1;
    await assert.rejects(plan(), /stale/);
    data.sequence = 2;
    const rev = data.revision;
    data.revision = pub.revision;
    await assert.rejects(plan(), /stale/);
    data.revision = rev;
    data.library_id = 'a'.repeat(32);
    await assert.rejects(plan(), /foreign/);
    data.library_id = pub.library_id;
    data.sequence = 3;
    p.name = 'renamed';
    p.tracks.reverse().splice(1, 1);
    const partial = await plan(['0']);
    assert.deepEqual(partial.skipped, ['renamed']);
    assert.equal(partial.changes.length, 0);
    const update = await plan();
    assert.equal(update.changes[0]!.removals.length, 1);
    await assert.rejects(
        applyPreview(
            update,
            {
                ...port,
                backup: async () => {
                    throw new Error('disk');
                },
            },
            store,
        ),
        /noBackup/,
    );
    assert.equal((await port.read('managed')).length, 3);
    await applyPreview(update, port, store);
    assert.equal(lists[1]!.title, 'renamed');
    assert.deepEqual(await port.read('managed'), ['2', '0'].map(item));
    data.playlists = [];
    data.sequence = 4;
    lists.push({ id: 'other', title: 'other', description: 'Musix / ' + 'b'.repeat(32) });
    const deletion = await plan();
    assert.equal(deletion.changes.length, 1);
    assert.equal(deletion.changes[0]!.drop, true);
    await applyPreview(deletion, port, store);
    assert.deepEqual(
        lists.map((x) => x.id),
        ['private', 'other'],
    );
    await assert.rejects(applyPreview(deletion, port, store));
});

it('reuses only unchanged local files and detects changes during hashing', async () => {
    let reads = 0;
    let stamp = '1';
    const stat = async () => ({ size: 1, stamp });
    const read = async () => {
        reads++;
        return 'a'.repeat(64);
    };
    const sizes = new Set([1]);
    const first = hashCache(undefined, false);
    await first.inspect('a', sizes, stat, read);
    const next = hashCache(first.serialize(), false);
    await next.inspect('a', sizes, stat, read);
    assert.equal(reads, 1);
    stamp = '2';
    await next.inspect('a', sizes, stat, read);
    await hashCache(next.serialize(), true).inspect('a', sizes, stat, read);
    assert.equal(reads, 3);
    await assert.rejects(
        next.inspect('b', sizes, stat, async () => {
            stamp = '3';
            return read();
        }),
    );
});

it('never mirrors v1, and aborts if a playlist changes during backup', async () => {
    const { port, plan, lists } = setup();
    const store = {
        get: (): undefined => undefined,
        set: () => {
            throw new Error('unexpected write');
        },
    };
    const legacy = await parse();
    await assert.rejects(
        preview(
            legacy,
            [],
            port,
            async () => undefined,
            () => {},
            { mirror: true, store },
        ),
        /legacy/,
    );
    await applyPreview(await plan('0'), port);
    const data = await parse(v2);
    const first = data.playlists[0]!;
    first.id = legacy.playlists[0]!.id;
    first.tracks = [];
    const change = await preview(
        data,
        [],
        port,
        async () => undefined,
        () => {},
        { mirror: true, store },
    );
    port.backup = async () => {
        lists[1]!.title = 'changed';
    };
    await assert.rejects(applyPreview(change, port, store), /Invalid Musix/);
    assert.deepEqual(await port.read('managed'), [item('0')]);
});
