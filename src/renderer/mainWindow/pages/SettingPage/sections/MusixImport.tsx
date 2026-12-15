import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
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
import { parseSnapshot, preview, applyPreview, maxBytes, type Port, type Preview } from './musix';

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
            updateMusicOrder: Port<Item>['order'];
        }
    >
)[CONTEXT_BRIDGE_KEY];
const port: Port<Item> = {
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
async function inspect(item: Item, sizes: ReadonlySet<number>) {
    if (!sizes.has(item.fileSize)) return;
    // 现有桥一次读取整个文件。限制内存占用，只用本机扫描得到的路径。
    if (!item.localPath || item.fileSize > 128 * 1024 * 1024) throw new Error('Unsupported file');
    const bytes = await fsUtil.readFile(item.localPath);
    if (!(bytes instanceof Uint8Array)) throw new Error('Invalid file');
    return sha256(bytes as Uint8Array<ArrayBuffer>);
}
async function commit(plan: Preview<Item>) {
    await playlist.runAfterPendingWrites(() => applyPreview(plan, port));
    await playlist.reloadState();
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
        return preview(data, await localMusic.getAllMusicItems(), port, inspect, progress);
    }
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
        } catch {
            setMessage(t(write ? 'musix.interrupted' : 'musix.failed'));
        } finally {
            setBusy(false);
        }
    }
    const report =
        plan &&
        [
            ...plan.changes.map(
                (c) =>
                    t(c.id ? 'musix.update' : 'musix.new') +
                    ' · ' +
                    c.title +
                    '  +' +
                    c.additions.length,
            ),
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
                    {!!plan.changes.length && (
                        <Button
                            size="sm"
                            disabled={busy || disabled}
                            onClick={() => void run(true)}
                        >
                            {t('musix.apply')}
                        </Button>
                    )}
                </div>
            )}
        </>
    );
}
