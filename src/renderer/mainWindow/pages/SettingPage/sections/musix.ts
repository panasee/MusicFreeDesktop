// Musix v1。两端各带一份相同的协议实现，独立构建，不依赖另一个仓库。
type Ref = { platform: string; id: string };
type Sheet = { id: string; description?: string | null };
type Asset = {
    sha256: string;
    size: number;
    duration_ms: number;
    format: string;
    filename: string | null;
};
type Track = { song_id: string; position: number; added_at: number; batch_rank: number };
type Snapshot = {
    songs: Record<string, { title: string; artist: string; album: string; assets: Asset[] }>;
    playlists: { id: string; name: string; position: number; tracks: Track[] }[];
    exported_at: string;
    format: string;
    version: number;
    revision: string;
};
type Port<T extends Ref> = {
    list(): Promise<readonly Sheet[]>;
    read(id: string): Promise<readonly Ref[]>;
    create(title: string, description: string): Promise<string>;
    append(id: string, items: T[]): Promise<void>;
    order(id: string, items: Ref[]): Promise<void>;
};
type Change<T extends Ref> = {
    title: string;
    marker: string;
    id?: string;
    before: readonly Ref[];
    additions: T[];
    ordered: Ref[];
};
type Preview<T extends Ref> = {
    changes: Change<T>[];
    missing: string[];
    ambiguous: string[];
    unreadable: string[];
};
const maxBytes = 32 * 1024 * 1024;
const uuid = /^[0-9a-f]{32}$/;
const digest = /^[0-9a-f]{64}$/;
function check(value: unknown): asserts value {
    if (!value) throw new Error('Invalid Musix snapshot or playlist state');
}
function integer(value: number) {
    return Number.isSafeInteger(value) && value >= 0;
}

// 对齐 Python json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=True)。
function canonical(value: unknown): string {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        return (
            '{' +
            Object.keys(record)
                .sort()
                .map((k) => canonical(k) + ':' + canonical(record[k]))
                .join(',') +
            '}'
        );
    }
    return JSON.stringify(value).replace(
        /[\u007f-\uffff]/g,
        (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
    );
}

async function parseSnapshot(
    text: string,
    hash: (s: string) => Promise<string>,
): Promise<Snapshot> {
    const data: Snapshot = JSON.parse(text);
    const { format, version, songs, playlists, revision, exported_at: time } = data;
    check(
        format === 'musix-playlist' &&
            version === 1 &&
            typeof time === 'string' &&
            Number.isFinite(Date.parse(time)),
    );
    check(songs && typeof songs === 'object' && !Array.isArray(songs) && Array.isArray(playlists));
    const hashes = new Set<string>();
    for (const [id, song] of Object.entries(songs)) {
        check(
            uuid.test(id) &&
                [song.title, song.artist, song.album].every((x) => typeof x === 'string'),
        );
        check(Array.isArray(song.assets) && song.assets.length);
        for (const a of song.assets) {
            check(typeof a.sha256 === 'string' && digest.test(a.sha256) && !hashes.has(a.sha256));
            check(integer(a.size) && integer(a.duration_ms) && typeof a.format === 'string');
            check(a.filename === null || typeof a.filename === 'string');
            hashes.add(a.sha256);
        }
    }
    const ids = new Set<string>();
    for (const [i, p] of playlists.entries()) {
        check(typeof p.id === 'string' && uuid.test(p.id) && !ids.has(p.id) && p.position === i);
        ids.add(p.id);
        check(
            typeof p.name === 'string' &&
                p.name.trim() &&
                p.name.length <= 120 &&
                Array.isArray(p.tracks),
        );
        const members = new Set<string>();
        for (const [j, t] of p.tracks.entries()) {
            check(
                typeof t.song_id === 'string' &&
                    uuid.test(t.song_id) &&
                    songs[t.song_id] &&
                    !members.has(t.song_id),
            );
            check(t.position === j && integer(t.added_at) && integer(t.batch_rank));
            members.add(t.song_id);
        }
    }
    check(revision === (await hash(canonical({ format, version, songs, playlists }))));
    return data;
}

function key(item: Ref) {
    return JSON.stringify([item.platform, String(item.id)]);
}
function same(a: readonly Ref[], b: readonly Ref[]) {
    return a.length === b.length && a.every((x, i) => key(x) === key(b[i]!));
}
function mapped(sheets: readonly Sheet[], marker: string) {
    const matches = sheets.filter((p) => p.description === marker);
    check(matches.length <= 1);
    return matches[0]?.id;
}

// 缺失成员插到快照中下一个已存在的成员之前。原成员（包括本机额外收藏）相对顺序不变。
function insertMissing<T extends Ref>(before: readonly Ref[], wanted: T[]) {
    const existing = new Set(before.map(key));
    const additions: T[] = [];
    const slots = new Map<string, T[]>();
    let pending: T[] = [];
    for (const item of wanted) {
        if (existing.has(key(item))) {
            slots.set(key(item), pending);
            pending = [];
        } else {
            additions.push(item);
            pending.push(item);
        }
    }
    const ordered: Ref[] = [];
    for (const item of before) {
        for (const add of slots.get(key(item)) ?? []) ordered.push(add);
        ordered.push(item);
    }
    return { additions, ordered: ordered.concat(pending) };
}

async function preview<T extends Ref>(
    data: Snapshot,
    local: readonly T[],
    port: Port<T>,
    inspect: (item: T, sizes: ReadonlySet<number>) => Promise<string | undefined>,
    progress: (done: number, total: number) => void,
): Promise<Preview<T>> {
    const result: Preview<T> = { changes: [], missing: [], ambiguous: [], unreadable: [] };
    const needed = new Set<string>();
    for (const p of data.playlists) for (const t of p.tracks) needed.add(t.song_id);
    const sizes = new Set<number>();
    const owners = new Map<string, string>();
    for (const id of needed) {
        for (const a of data.songs[id]!.assets) {
            sizes.add(a.size);
            owners.set(a.sha256, id);
        }
    }
    const hits = new Map<string, T>();
    const conflicts = new Set<string>();
    const media = new Map<string, string>();
    for (const [i, item] of local.entries()) {
        if (!sizes.size) break;
        if (i % 10 === 0) progress(i, local.length);
        let sha;
        try {
            sha = await inspect(item, sizes);
        } catch {
            // 单个文件无法读取时明确列出，其他歌曲仍可导入。
            result.unreadable.push(item.platform + ' / ' + item.id);
            continue;
        }
        const id = sha && owners.get(sha);
        if (!id) continue;
        const previous = media.get(key(item));
        if (previous) {
            conflicts.add(previous);
            conflicts.add(id);
        }
        if (hits.has(id)) conflicts.add(id);
        hits.set(id, item);
        media.set(key(item), id);
    }
    for (const id of needed) {
        const song = data.songs[id]!;
        const label = song.title + ' · ' + song.artist;
        if (conflicts.has(id)) {
            result.ambiguous.push(label);
            hits.delete(id);
        } else if (!hits.has(id)) result.missing.push(label);
    }
    const sheets = await port.list();
    for (const p of data.playlists) {
        const marker = 'Musix / ' + p.id;
        const id = mapped(sheets, marker);
        const before = id ? await port.read(id) : [];
        const wanted: T[] = [];
        for (const t of p.tracks) {
            const hit = hits.get(t.song_id);
            if (hit) wanted.push(hit);
        }
        if (!wanted.length && p.tracks.length) continue;
        const { additions, ordered } = insertMissing(before, wanted);
        check(ordered.length <= 100000);
        if (!id || additions.length)
            result.changes.push({ id, title: p.name, marker, before, additions, ordered });
    }
    return result;
}

async function applyPreview<T extends Ref>(plan: Preview<T>, port: Port<T>) {
    // 两端原生创建均前插。先核对预览基线，不覆盖用户刚做的调整。
    const sheets = await port.list();
    for (const change of plan.changes) {
        check(mapped(sheets, change.marker) === change.id);
        if (change.id) check(same(await port.read(change.id), change.before));
    }
    for (const change of [...plan.changes].reverse()) {
        const { id, title, marker, additions, ordered, before } = change;
        const target = id ?? (await port.create(title, marker));
        if (!additions.length) continue;
        check(same(await port.read(target), before));
        await port.append(target, additions);
        const current = await port.read(target);
        if (!same(current, ordered)) {
            check(same(current, [...additions, ...before]));
            await port.order(
                target,
                ordered.map((x) => ({ platform: x.platform, id: x.id })),
            );
            check(same(await port.read(target), ordered));
        }
    }
}

export { parseSnapshot, preview, applyPreview, maxBytes };
export type { Port, Preview };
