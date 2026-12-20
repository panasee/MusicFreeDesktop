import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import backup from '@infra/backup/renderer';
import systemUtil from '@infra/systemUtil/renderer';
import fsUtil from '@infra/fsUtil/renderer';
import localMusic from '@infra/localMusic/renderer';
import playlist from '@infra/playlist/renderer';
import { CONTEXT_BRIDGE_KEY, DEFAULT_FAVORITE_PLAYLIST_ID } from '@infra/playlist/common/constant';
import type {
    ILocalPlaylistDetail,
    ILocalPlaylistMeta,
    IAddMusicResult,
} from '@appTypes/infra/playlist';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { SettingRow } from '../components/SettingRow';
import { cacheFile } from './musixCache';
import {
    hashCache,
    parseSnapshot,
    preview,
    applyPreview,
    maxBytes,
    type Port,
    type Preview,
} from './musix';

type Item = IMusic.IMusicItem;
// 复用现有 preload 方法，等待实际写入，避免把乐观更新当成成功。
const bridge = (
    window as unknown as Record<
        string,
        {
            getAllPlaylists(): Promise<ILocalPlaylistMeta[]>;
            getPlaylistDetail(id: string): Promise<ILocalPlaylistDetail | null>;
            createPlaylist(params: {
                title: string;
                description: string;
            }): Promise<ILocalPlaylistMeta>;
            addMusic(id: string, items: Item[]): Promise<IAddMusicResult>;
            updatePlaylist(params: { id: string; title: string }): Promise<void>;
            deletePlaylist(id: string): Promise<void>;
            removeMusic(id: string, items: IMedia.IMediaBase[]): Promise<void>;
            updateMusicOrder: Port<Item>['order'];
        }
    >
)[CONTEXT_BRIDGE_KEY];
const store = {
    get: (key: string) => localStorage.getItem('musix.' + key) ?? undefined,
    set: (key: string, value: string) => localStorage.setItem('musix.' + key, value),
};
const port: Port<Item> = {
    backup: async () => {
        const file = await systemUtil.showSaveDialog({
            defaultPath: 'MusicFreeBackup_' + Date.now() + '.json',
            filters: [{ name: 'MusicFree', extensions: ['json'] }],
        });
        if (
            file.canceled ||
            !file.filePath ||
            !file.filePath.toLowerCase().endsWith('.json') ||
            (await fsUtil.isFile(file.filePath)) ||
            !(await backup.backupToFile(file.filePath)).success
        )
            throw new Error('musix.noBackup');
    },
    rename: (id, title) => bridge.updatePlaylist({ id, title }),
    drop: (id) => bridge.deletePlaylist(id),
    remove: (id, items) => bridge.removeMusic(id, items),
    list: async () =>
        (await bridge.getAllPlaylists()).filter(
            (p) => p.type === 'user' && p.id !== DEFAULT_FAVORITE_PLAYLIST_ID,
        ),
    read: async (id) => {
        const sheet = await bridge.getPlaylistDetail(id);
        if (!sheet) throw new Error('Missing playlist');
        return sheet.musicList;
    },
    create: async (title, description) => (await bridge.createPlaylist({ title, description })).id,
    append: async (id, items) => {
        if ((await bridge.addMusic(id, items)).truncated) throw new Error('Playlist full');
    },
    order: (id, items) => bridge.updateMusicOrder(id, items),
};
async function sha256(buffer: BufferSource) {
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
async function commit(plan: Preview<Item>) {
    try {
        await playlist.runAfterPendingWrites(() => applyPreview(plan, port, store));
    } finally {
        await playlist.reloadState();
    }
}

export function MusixImport({ disabled }: { disabled: boolean }) {
    const { t } = useTranslation();
    const input = useRef<HTMLInputElement>(null);
    async function prepare(progress: (done: number, total: number) => void) {
        const file = input.current?.files?.[0];
        if (!file) return;
        if (file.size > maxBytes) throw new Error('Snapshot too large');
        const data = await parseSnapshot(await file.text(), (s) =>
            sha256(new TextEncoder().encode(s)),
        );
        const cache = hashCache(full ? undefined : await cacheFile(), full);
        const result = await preview(
            data,
            await localMusic.getAllMusicItems(true),
            port,
            (item, sizes) => {
                const path = item.localPath;
                if (!path) throw new Error('Expected local audio file');
                return cache.inspect(
                    path,
                    sizes,
                    () => fsUtil.audioStamp(path),
                    () => {
                        if (item.onlineOnly)
                            throw new Error('Online-only audio cannot be hashed locally');
                        return fsUtil.hashAudio(path);
                    },
                );
            },
            progress,
            { mirror, store },
        );
        await cacheFile(cache.serialize());
        return result;
    }
    const [mirror, setMirror] = useState(false);
    const [full, setFull] = useState(false);
    const [plan, setPlan] = useState<Preview<Item>>();
    const [message, setMessage] = useState('');
    const [busy, setBusy] = useState(false);
    function progress(done: number, total: number) {
        setMessage(t('musix.checking') + ' ' + done + ' / ' + total);
    }
    async function run(write: boolean) {
        if (busy || disabled) return;
        setBusy(true);
        setPlan(undefined);
        setMessage('');
        try {
            if (write && plan) {
                setMessage(t('musix.working'));
                await commit(plan);
                setMessage(t('musix.done'));
            } else {
                const result = await prepare(progress);
                setPlan(result);
                setMessage(result ? t(result.changes.length ? 'musix.notice' : 'musix.empty') : '');
            }
        } catch (error) {
            if (error instanceof Error) {
                const known = (
                    ['musix.stale', 'musix.foreign', 'musix.legacy', 'musix.noBackup'] as const
                ).find((k) => k === error.message);
                if (known) {
                    setMessage(t(known));
                    return;
                }
            }

            setMessage(t(write ? 'musix.interrupted' : 'musix.failed'));
        } finally {
            setBusy(false);
        }
    }
    const report =
        plan &&
        [
            ...(plan.publication
                ? [
                      t('musix.edition') +
                          ' ' +
                          plan.publication.sequence +
                          ' · ' +
                          plan.publication.library.slice(0, 8),
                  ]
                : []),
            ...plan.changes.map((c) =>
                [
                    t(c.drop ? 'musix.drop' : c.id ? 'musix.update' : 'musix.new'),
                    (plan.mirror && c.previous && c.previous !== c.title
                        ? c.previous + ' → '
                        : '') + c.title,
                    '+' + c.additions.length + '  −' + c.removals.length,
                    plan.mirror && !c.drop ? t('musix.order') : '',
                ]
                    .filter(Boolean)
                    .join(' · '),
            ),
            ...(plan.skipped.length ? [t('musix.skipped'), ...plan.skipped] : []),
            ...(['missing', 'ambiguous', 'unreadable'] as const).flatMap((k) =>
                plan[k].length ? [t(`musix.${k}`) + ' (' + plan[k].length + ')', ...plan[k]] : [],
            ),
        ].join('\n');
    return (
        <>
            <SettingRow
                label={t('musix.title')}
                description={t('musix.hint')}
                control={
                    <>
                        <label>
                            <input
                                type="checkbox"
                                checked={mirror}
                                disabled={busy || disabled || !!plan}
                                onChange={(e) => setMirror(e.target.checked)}
                            />
                            {t('musix.mirror')}
                        </label>
                        <label>
                            <input
                                type="checkbox"
                                checked={full}
                                disabled={busy || disabled || !!plan}
                                onChange={(e) => setFull(e.target.checked)}
                            />
                            {t('musix.full')}
                        </label>
                        <input
                            hidden
                            type="file"
                            accept=".json"
                            ref={input}
                            onChange={() => void run(false)}
                        />
                        <Button
                            size="sm"
                            variant="secondary"
                            disabled={busy || disabled}
                            onClick={() => {
                                if (input.current) {
                                    input.current.value = '';
                                    input.current.click();
                                }
                            }}
                        >
                            {t('musix.choose')}
                        </Button>
                    </>
                }
            />
            {message && <div role="status">{message}</div>}
            {report && (
                <div
                    style={{
                        whiteSpace: 'pre-wrap',
                        overflowWrap: 'anywhere',
                        overflowY: 'auto',
                        maxHeight: '30vh',
                    }}
                >
                    {report}
                </div>
            )}
            {plan && (
                <div className="p-setting__action-row">
                    <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                            setPlan(undefined);
                            setMessage('');
                        }}
                    >
                        {t('common.cancel')}
                    </Button>
                    {(!!plan.changes.length || plan.link) && (
                        <Button
                            size="sm"
                            disabled={busy || disabled}
                            onClick={() => void run(true)}
                        >
                            {t(
                                !plan.changes.length
                                    ? 'musix.record'
                                    : plan.mirror
                                      ? 'musix.confirm'
                                      : 'musix.apply',
                            )}
                        </Button>
                    )}
                </div>
            )}
        </>
    );
}
