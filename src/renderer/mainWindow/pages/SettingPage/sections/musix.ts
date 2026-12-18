// Musix v1/v2。两端各带一份相同的协议实现，独立构建，不依赖另一个仓库。
type Ref = { platform: string; id: string };
type Sheet = { id: string; title?: string; description?: string | null };
type Asset = {
    sha256: string;
    size: number;
    duration_ms: number;
    format: string;
    filename: string | null;
    relative_path?: string | null;
    mtime_ns?: string | null;
};
type Track = { song_id: string; position: number; added_at: number; batch_rank: number };
type Snapshot = {
    songs: Record<string, { title: string; artist: string; album: string; assets: Asset[] }>;
    playlists: { id: string; name: string; position: number; tracks: Track[] }[];
    library_id?: string;
    sequence?: number;
    exported_at: string;
    format: string;
    version: number;
    revision: string;
};
type Publication = {
    library: string;
    sequence: number;
    revision: string;
    links: Record<string, string>;
};
type ImportStore = {
    get(key: string): string | undefined;
    set(key: string, value: string): void;
};
type ImportOptions = { mirror: boolean; store: ImportStore };
type Port<T extends Ref> = {
    backup(): Promise<void>;
    remove?(id: string, items: Ref[]): Promise<void>;
    rename?(id: string, title: string): Promise<void>;
    drop?(id: string): Promise<void>;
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
    previous?: string;
    removals: Ref[];
    drop?: boolean;
    before: readonly Ref[];
    additions: T[];
    ordered: Ref[];
};
type Preview<T extends Ref> = {
    mirror: boolean;
    link?: boolean;
    skipped: string[];
    publication?: Publication;
    baseline?: string;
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
            (version === 1 || version === 2) &&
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
            if (version === 2) {
                const path = a.relative_path;
                check(
                    (path === null && a.mtime_ns === null) ||
                        (typeof path === 'string' &&
                            path
                                .split('/')
                                .every(
                                    (segment) =>
                                        segment &&
                                        segment !== '.' &&
                                        segment !== '..' &&
                                        !/[\\:\0]/.test(segment),
                                ) &&
                            path.split('/').pop() === a.filename &&
                            typeof a.mtime_ns === 'string' &&
                            /^-?\d+$/.test(a.mtime_ns)),
                );
            }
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
                (version === 1 || p.name.trim() === p.name) &&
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
    const { library_id, sequence } = data;
    if (version === 2) {
        check(
            typeof library_id === 'string' &&
                uuid.test(library_id) &&
                typeof sequence === 'number' &&
                integer(sequence) &&
                sequence > 0,
        );
    }
    const extra = version === 2 ? { library_id, sequence } : {};
    check(revision === (await hash(canonical({ format, version, songs, playlists, ...extra }))));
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
    options?: ImportOptions,
): Promise<Preview<T>> {
    const mirror = options?.mirror ?? false;
    const result: Preview<T> = {
        mirror,
        skipped: [],
        changes: [],
        missing: [],
        ambiguous: [],
        unreadable: [],
    };
    if (mirror && data.version !== 2) throw new Error('musix.legacy');
    let previous: Publication | undefined;
    if (data.version === 2) {
        check(options && data.library_id && data.sequence);
        result.baseline = options.store.get('publication');
        if (result.baseline !== undefined) {
            previous = JSON.parse(result.baseline) as Publication;
            if (previous.library !== data.library_id) throw new Error('musix.foreign');
            check(
                integer(previous.sequence) && previous.links && typeof previous.links === 'object',
            );
            if (
                previous.sequence > data.sequence ||
                (previous.sequence === data.sequence && previous.revision !== data.revision)
            )
                throw new Error('musix.stale');
        }
        result.publication = {
            library: data.library_id,
            sequence: data.sequence,
            revision: data.revision,
            links: { ...previous?.links },
        };
    }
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
        const priorSong = media.get(key(item));
        if (priorSong) {
            conflicts.add(priorSong);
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
        const sheet = sheets.find((x) => x.id === id);
        if (id && result.publication) {
            if (previous?.links[p.id] && previous.links[p.id] !== id && mirror)
                throw new Error('musix.foreign');
            result.publication.links[p.id] = id;
        }
        if (mirror && wanted.length !== p.tracks.length) {
            result.skipped.push(p.name);
            continue;
        }
        if (!wanted.length && p.tracks.length) continue;
        const { additions, ordered: merged } = insertMissing(before, wanted);
        const ordered = mirror ? wanted : merged;
        const keep = new Set(ordered.map(key));
        const removals = before.filter((x) => !keep.has(key(x)));
        check(ordered.length <= 100000);
        if (
            !id ||
            additions.length ||
            (mirror && (!same(before, ordered) || sheet?.title !== p.name))
        )
            result.changes.push({
                id,
                title: p.name,
                marker,
                before,
                previous: sheet?.title,
                additions,
                removals,
                ordered,
            });
    }
    // 只删除上次在同一库确认过且本机 ID 和标记仍吻合的歌单。
    if (mirror && previous) {
        const current = new Set(data.playlists.map((p) => p.id));
        for (const [pid, id] of Object.entries(previous.links)) {
            if (current.has(pid)) continue;
            const marker = 'Musix / ' + pid;
            if (mapped(sheets, marker) !== id) continue;
            const title = sheets.find((x) => x.id === id)?.title;
            check(title !== undefined);
            const before = await port.read(id);
            result.changes.push({
                id,
                title,
                previous: title,
                marker,
                before,
                additions: [],
                removals: [...before],
                ordered: [],
                drop: true,
            });
        }
    }
    result.link = !!result.publication && result.baseline !== JSON.stringify(result.publication);
    return result;
}

async function applyPreview<T extends Ref>(plan: Preview<T>, port: Port<T>, store?: ImportStore) {
    const { publication } = plan;
    const verifyVersion = () => {
        if (publication) check(store && store.get('publication') === plan.baseline);
    };
    verifyVersion();
    if (plan.changes.length) {
        try {
            await port.backup();
        } catch {
            throw new Error('musix.noBackup');
        }
        verifyVersion();
    }
    const validate = async (change: Change<T>, sheets: readonly Sheet[]) => {
        check(mapped(sheets, change.marker) === change.id);
        if (change.id) {
            check(sheets.find((s) => s.id === change.id)?.title === change.previous);
            check(same(await port.read(change.id), change.before));
        }
    };
    const sheets = await port.list();
    for (const change of plan.changes) await validate(change, sheets);
    // 先写入新内容，最后删除整张歌单。
    const changes = [...plan.changes].reverse().sort((x, y) => Number(!!x.drop) - Number(!!y.drop));
    for (const change of changes) {
        verifyVersion();
        await validate(change, await port.list());
        const { id, title, marker, additions, removals, ordered, before } = change;
        const pid = marker.slice('Musix / '.length);
        if (change.drop) {
            check(id && plan.mirror && publication && port.drop);
            await port.drop(id);
            check(!mapped(await port.list(), marker));
            delete publication.links[pid];
            continue;
        }
        const target = id ?? (await port.create(title, marker));
        if (publication) publication.links[pid] = target;
        check(same(await port.read(target), before));
        if (removals.length) {
            check(plan.mirror && port.remove);
            await port.remove(
                target,
                removals.map((x) => ({ platform: x.platform, id: x.id })),
            );
        }
        const removed = new Set(removals.map(key));
        const kept = before.filter((x) => !removed.has(key(x)));
        check(same(await port.read(target), kept));
        if (additions.length) await port.append(target, additions);
        const current = await port.read(target);
        if (!same(current, ordered)) {
            check(same(current, [...additions, ...kept]));
            await port.order(
                target,
                ordered.map((x) => ({ platform: x.platform, id: x.id })),
            );
            check(same(await port.read(target), ordered));
        }
        if (plan.mirror && id && title !== change.previous) {
            check(port.rename);
            await port.rename(id, title);
        }
        if (plan.mirror)
            check(
                (await port.list()).some(
                    (x) => x.id === target && x.title === title && x.description === marker,
                ),
            );
    }
    verifyVersion();
    if (publication && store) store.set('publication', JSON.stringify(publication));
}

type Stamp = { size: number; stamp: string };
type Entry = [string, number, string, string];
function hashCache(raw: string | undefined, full: boolean) {
    const entries = new Map<string, Entry>();
    if (raw !== undefined && !full) {
        for (const row of JSON.parse(raw) as Entry[]) {
            check(Array.isArray(row) && row.length === 4 && digest.test(row[3]));
            entries.set(row[0], row);
        }
    }
    const used = new Map<string, Entry>();
    return {
        async inspect(
            path: string,
            sizes: ReadonlySet<number>,
            stat: () => Promise<Stamp>,
            hash: () => Promise<string>,
        ) {
            const { size, stamp } = await stat();
            check(integer(size) && stamp);
            const old = entries.get(path);
            if (old && old[1] === size && old[2] === stamp) {
                used.set(path, old);
                return sizes.has(size) ? old[3] : undefined;
            }
            if (!sizes.has(size)) return;
            const sha = await hash();
            const after = await stat();
            check(after.size === size && after.stamp === stamp && digest.test(sha));
            used.set(path, [path, size, stamp, sha]);
            return sha;
        },
        serialize: () => JSON.stringify([...used.values()]),
    };
}

export { parseSnapshot, preview, applyPreview, maxBytes, hashCache };
export type { Port, Preview, ImportStore };
