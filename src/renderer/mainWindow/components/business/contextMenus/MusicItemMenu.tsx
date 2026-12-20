import type { ContextMenuEntry } from '../../ui/ContextMenu';
import { showToast } from '../../ui/Toast';
import { showModal } from '../../ui/Modal/modalManager';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import {
    RECENTLY_PLAYED_ID,
    removeFromRecentlyPlayed,
} from '@renderer/mainWindow/core/recentlyPlayed';
import playlistManager from '@infra/playlist/renderer';
import downloadManager from '@infra/downloadManager/renderer';
import localMusic from '@infra/localMusic/renderer';
import fsUtil from '@infra/fsUtil/renderer';
import systemUtil from '@infra/systemUtil/renderer';
import i18n from '@infra/i18n/renderer';
import { LOCAL_PLUGIN_NAME, PlayerState } from '@common/constant';
import { compositeKey, isSameMedia } from '@common/mediaKey';
import { allowed } from '@infra/localMusic/common/storage';
import {
    store,
    currentMusicAtom,
    playerStateAtom,
} from '@renderer/mainWindow/core/trackPlayer/store';
import { PLAY_QUEUE_PLAYLIST_ID, DOWNLOADED_PLAYLIST_ID } from '@infra/playlist/common/constant';
import {
    Type,
    Fingerprint,
    UserRound,
    Disc3,
    FolderPlus,
    ListX,
    Trash2,
    Download,
    HardDrive,
    FolderOpen,
    PenLine,
    Info,
} from 'lucide-react';
import { PlayNext } from '@renderer/common/icons';

export interface MusicItemMenuContext {
    /** 单曲或多选的歌曲列表 */
    musicItems: IMusic.IMusicItem | IMusic.IMusicItem[];
    /**
     * 当前所在歌单 ID，控制"删除"菜单项的显隐：
     *   - undefined → 不在歌单内，不显示删除
     *   - PLAY_QUEUE_PLAYLIST_ID → 播放队列，显示"从播放队列移除"
     *   - 其他 → 用户歌单，显示"从歌单内删除"
     */
    sheetId?: string;
}

/** 复制文本到剪贴板并弹出 toast */
function copyToClipboard(text: string): void {
    navigator.clipboard.writeText(text).then(
        () => showToast(i18n.t('common.copied'), { type: 'success' }),
        () => showToast(i18n.t('media.copy_failed'), { type: 'error' }),
    );
}

/**
 * MusicItemMenu — 歌曲右键菜单模板
 *
 * 支持单曲和多选两种场景：
 *   - 单曲：顶部显示标题 / ID / 作者 / 专辑（点击复制）+ 分割线 + 操作项
 *   - 多选：仅显示操作项（批量操作）
 */
export function MusicItemMenu(ctx: MusicItemMenuContext): ContextMenuEntry[] {
    const { musicItems, sheetId: playlistId } = ctx;
    const items = Array.isArray(musicItems) ? musicItems : [musicItems];
    const isSingle = items.length === 1;

    const entries: ContextMenuEntry[] = [];

    // ── 信息头（仅单曲） ──
    if (isSingle) {
        const singleItem = items[0];

        entries.push({
            id: 'info-title',
            icon: <Type />,
            label: `${i18n.t('media.title')}: ${singleItem.title ?? ''}`,
            onClick: () => {
                copyToClipboard(singleItem.title ?? '');
            },
        });

        entries.push({
            id: 'info-id',
            icon: <Fingerprint />,
            label: `ID: ${singleItem.platform}@${singleItem.id}`,
            onClick: () => {
                copyToClipboard(`${singleItem.platform}@${singleItem.id}`);
            },
        });

        entries.push({
            id: 'info-artist',
            icon: <UserRound />,
            label: `${i18n.t('media.artist')}: ${singleItem.artist || i18n.t('media.unknown_artist')}`,
            onClick: () => {
                copyToClipboard(singleItem.artist || '');
            },
        });

        if (singleItem.album) {
            entries.push({
                id: 'info-album',
                icon: <Disc3 />,
                label: `${i18n.t('media.album')}: ${singleItem.album}`,
                onClick: () => {
                    copyToClipboard(singleItem.album ?? '');
                },
            });
        }

        entries.push({ type: 'separator' });
    }

    // ── 下一首播放 ──
    entries.push({
        id: 'play-next',
        icon: <PlayNext />,
        label: i18n.t('playback.next_play'),
        onClick: () => {
            if (trackPlayer.addNext(items)) {
                showToast(i18n.t('playback.added_to_next'), { type: 'success' });
            }
        },
    });

    // ── 添加到歌单 ──
    entries.push({
        id: 'add-to-sheet',
        icon: <FolderPlus />,
        label: i18n.t('playlist.add_to_sheet_menu'),
        onClick: () => {
            showModal('AddMusicToPlaylistModal', { musicItems: items });
        },
    });

    // ── 从歌单内删除（仅在用户歌单内，排除特殊歌单） ──
    if (
        playlistId &&
        playlistId !== PLAY_QUEUE_PLAYLIST_ID &&
        playlistId !== RECENTLY_PLAYED_ID &&
        playlistId !== DOWNLOADED_PLAYLIST_ID
    ) {
        entries.push({
            id: 'remove-from-sheet',
            icon: <ListX />,
            label: i18n.t('playlist.remove_from_sheet'),
            danger: true,
            onClick: () => {
                playlistManager.removeMusicFromPlaylist(items, playlistId);
            },
        });
    }

    // ── 从播放队列移除 ──
    if (playlistId === PLAY_QUEUE_PLAYLIST_ID) {
        entries.push({
            id: 'remove-from-queue',
            icon: <ListX />,
            label: i18n.t('playback.remove_from_queue'),
            danger: true,
            onClick: () => {
                trackPlayer.removeMusic(items);
            },
        });
    }

    // ── 从最近播放移除 ──
    if (playlistId === RECENTLY_PLAYED_ID) {
        entries.push({
            id: 'remove-from-recently-played',
            icon: <ListX />,
            label: i18n.t('history.remove'),
            danger: true,
            onClick: () => {
                removeFromRecentlyPlayed(items);
            },
        });
    }

    // ── 已下载 / 本地歌曲操作（打开文件夹、编辑元数据、歌曲信息）——仅单曲 ──
    if (isSingle) {
        const singleItem = items[0];
        const downloaded = downloadManager.isDownloaded(singleItem);

        const isLocal = downloaded?.path || singleItem.platform === LOCAL_PLUGIN_NAME;

        if (isLocal) {
            entries.push({
                id: 'reveal-in-explorer',
                icon: <FolderOpen />,
                label: i18n.t('download.reveal_in_explorer'),
                onClick: async () => {
                    let localFilePath: string | null = null;

                    try {
                        if (downloaded?.path) {
                            localFilePath = downloaded.path;
                        } else if (singleItem.platform === LOCAL_PLUGIN_NAME) {
                            // 获取raw
                            if (
                                typeof singleItem.url === 'string' &&
                                singleItem.url.startsWith('file:')
                            ) {
                                localFilePath = fsUtil.fileUrlToPath(singleItem.url);
                            } else {
                                const rawItem = await playlistManager.getRawMusicItem(
                                    singleItem.platform,
                                    singleItem.id,
                                );
                                if (
                                    rawItem &&
                                    typeof rawItem.url === 'string' &&
                                    rawItem.url.startsWith('file:')
                                ) {
                                    localFilePath = fsUtil.fileUrlToPath(rawItem.url);
                                }
                            }
                        }

                        if (localFilePath) {
                            const ok = await systemUtil.showItemInFolder(localFilePath);
                            if (!ok) {
                                showToast(i18n.t('local_music.reveal_fail'), { type: 'error' });
                            }
                        } else {
                            throw new Error('No local file path found');
                        }
                    } catch {
                        showToast(i18n.t('local_music.reveal_fail'), { type: 'error' });
                    }
                },
            });

            // 编辑元数据：仅纯本地歌曲
            if (singleItem.platform === LOCAL_PLUGIN_NAME && singleItem.localPath) {
                entries.push({
                    id: 'edit-meta',
                    icon: <PenLine />,
                    label: i18n.t('local_music.edit_metadata'),
                    onClick: () => {
                        showModal('EditMusicMetaModal', {
                            filePath: singleItem.localPath,
                            title: singleItem.title,
                            artist: singleItem.artist ?? '',
                            album: singleItem.album ?? '',
                        });
                    },
                });
                entries.push({
                    id: 'music-info',
                    icon: <Info />,
                    label: i18n.t('local_music.music_info'),
                    onClick: () => {
                        showModal('MusicInfoModal', { musicItem: singleItem });
                    },
                });
            }
        }
    }

    // ── 已下载歌曲：删除下载记录 / 删除下载文件（选中项全部已下载时显示，批量只在下载歌单中） ──
    if (items.every((item) => downloadManager.isDownloaded(item))) {
        const removeDownloads = (deleteFile: boolean) => {
            for (const item of items) {
                downloadManager.removeDownload(item.platform, String(item.id), deleteFile);
            }
        };

        if (playlistId === DOWNLOADED_PLAYLIST_ID) {
            // 删除下载记录（保留本地文件）—— 仅在下载歌单中显示
            entries.push({
                id: 'remove-download-record',
                icon: <ListX />,
                label: i18n.t('download.remove_record'),
                onClick: () => removeDownloads(false),
            });
        }

        if (
            (isSingle || playlistId === DOWNLOADED_PLAYLIST_ID) &&
            items.every((item) => item.platform !== LOCAL_PLUGIN_NAME)
        ) {
            // 删除已下载的本地文件（同时删除下载记录）；批量删除只在下载歌单中提供
            // 排除纯本地歌曲（allLocal 路径已提供更完整的删除：删文件 + 从歌单移除 + 从队列移除）
            entries.push({
                id: 'delete-local-file',
                icon: <Trash2 />,
                label: i18n.t('local_music.delete_file'),
                danger: true,
                onClick: () => {
                    showModal('ConfirmModal', {
                        title: i18n.t('local_music.confirm_delete_title'),
                        message: isSingle
                            ? i18n.t('local_music.confirm_delete_message')
                            : i18n.t('local_music.confirm_delete_batch_message', {
                                  count: items.length,
                              }),
                        confirmDanger: true,
                        onConfirm: () => removeDownloads(true),
                    });
                },
            });
        }
    }

    // ── 删除纯本地文件（支持批量，移至回收站 + 从所有歌单移除 + 从播放队列移除） ──
    // 仅当选中项全部为本地歌曲时显示
    {
        const allLocal = items.every((item) => item.platform === LOCAL_PLUGIN_NAME);

        if (allLocal) {
            entries.push({
                id: 'delete-local-music',
                icon: <Trash2 />,
                label: i18n.t('local_music.delete_file'),
                danger: true,
                onClick: () => {
                    const message =
                        items.length === 1
                            ? i18n.t('local_music.confirm_trash_message')
                            : i18n.t('local_music.confirm_trash_batch_message', {
                                  count: items.length,
                              });

                    showModal('ConfirmModal', {
                        title: i18n.t('local_music.confirm_delete_title'),
                        message,
                        confirmDanger: true,
                        onConfirm: async () => {
                            await localMusic.deleteItems(items);
                            playlistManager.removeFromAllPlaylists(items);
                            trackPlayer.removeMusic(items);
                        },
                    });
                },
            });
        }
    }

    if (window.globalContext.platform === 'win32') {
        const check = async (item: IMusic.IMusicItem) => {
            if (downloadManager.getActiveTaskStatus(compositeKey(item.platform, String(item.id))))
                return 'busy';
            if (item.platform !== LOCAL_PLUGIN_NAME && !downloadManager.isDownloaded(item))
                return 'plugin';
            return localMusic.storageState({ platform: item.platform, id: item.id });
        };
        const ready = Promise.all(items.map(check)).catch((err) => {
            console.error('Storage check failed', err);
            return [] as Awaited<ReturnType<typeof check>>[];
        });
        for (const action of ['download', 'release'] as const) {
            const can = (state: Awaited<ReturnType<typeof check>>, i: number) =>
                state === 'plugin'
                    ? action === 'download'
                    : allowed(state, action) &&
                      (action !== 'release' ||
                          !isSameMedia(store.get(currentMusicAtom), items[i]) ||
                          ![PlayerState.Playing, PlayerState.Buffering].includes(
                              store.get(playerStateAtom),
                          ));
            const run = async () => {
                try {
                    const states = await Promise.all(items.map(check));
                    const plugins: IMusic.IMusicItem[] = [];
                    for (const [i, state] of states.entries()) {
                        if (!can(state, i)) continue;
                        const { platform, id } = items[i];
                        if (state === 'plugin') plugins.push(items[i]);
                        else await localMusic.storageChange({ platform, id }, action);
                    }
                    if (plugins.length)
                        await downloadManager.addTasksBatch({ musicItems: plugins });
                } catch {
                    showToast(i18n.t('local_music.cloud_error'), { type: 'error' });
                }
            };
            entries.push({
                id: action,
                icon: action === 'download' ? <Download /> : <HardDrive />,
                label: i18n.t(
                    action === 'download' ? 'local_music.download_here' : 'local_music.free_space',
                ),
                enabledWhen: ready.then((states) => states.some(can)),
                onClick: () =>
                    action === 'release'
                        ? showModal('ConfirmModal', {
                              title: i18n.t('local_music.free_space'),
                              message: i18n.t('local_music.release_confirm'),
                              onConfirm: run,
                          })
                        : void run(),
            });
        }
    } else {
        const notDownloaded = items.filter(
            (item) =>
                downloadManager.isDownloaded(item) === null && item.platform !== LOCAL_PLUGIN_NAME,
        );

        if (notDownloaded.length > 0) {
            entries.push({
                id: 'download',
                icon: <Download />,
                label: i18n.t('common.download'),
                onClick: () => {
                    downloadManager.addTasksBatch({ musicItems: notDownloaded });
                },
            });
        }
    }

    return entries;
}
