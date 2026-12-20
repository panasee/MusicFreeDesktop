import { ipcMain, protocol } from 'electron';
import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { pathToFileURL } from 'url';
import { SUPPORTED_AUDIO_EXTS } from '@common/constant';
import type { IMusicItemProvider } from '@appTypes/infra/playlist';
import type { IMediaMetaProvider } from '@appTypes/infra/mediaMeta';
import { IPC } from '../common/constant';
import { allowed, type StorageAction, type StorageState } from '../common/storage';
import { localDir, fileState, attribute, changePin, relativeCloudPath } from './windowsFiles';
import {
    cancelOneDriveLogin,
    connected,
    connectOneDrive,
    disconnectOneDrive,
    resolveOneDrive,
} from './oneDrive';
import { StreamCache, streamResponse, type Resolve, type StreamFile } from './streamCache';

interface CloudSource {
    resolve: Resolve;
    pin: (download: boolean) => Promise<void>;
}

function sourceFor(file: string): CloudSource | undefined {
    const rel = relativeCloudPath(file);
    if (!rel) return;
    return {
        resolve: () => resolveOneDrive(rel),
        pin: (download) => changePin(file, download),
    };
}

const types: Record<string, string> = {
    '.flac': 'audio/flac',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.ogg': 'audio/ogg',
    '.opus': 'audio/ogg',
    '.aac': 'audio/aac',
};
const streams = new Map<string, { file: StreamFile; resolve: Resolve; mime: string }>();
let cache: StreamCache;
export function audioCache() {
    return (cache ??= new StreamCache(localDir('musix-stream')));
}

export function setupCloud(
    lookup: (platform: string, id: string) => string | undefined,
    roots: () => string[],
    music: IMusicItemProvider,
    media: Pick<IMediaMetaProvider, 'getDownloadData'>,
) {
    if (process.platform !== 'win32') return;
    const busy = new Set<string>();
    let playback = new AbortController();
    ipcMain.handle(IPC.CLOUD_SESSION, async (_, action: string) => {
        if (action === 'connect') await connectOneDrive();
        else if (action === 'cancel') cancelOneDriveLogin();
        else if (action === 'disconnect') {
            disconnectOneDrive();
            streams.clear();
            playback.abort();
            playback = new AbortController();
        } else if (action !== 'status') throw new Error('Invalid cloud session action');
        return connected();
    });
    protocol.handle('musix-stream', (req) => {
        const stream = streams.get(req.url);
        if (!connected() || !stream || !['GET', 'HEAD'].includes(req.method))
            return new Response(null, { status: 404 });
        return streamResponse(
            req,
            stream.file,
            stream.resolve,
            audioCache(),
            stream.mime,
            playback.signal,
        );
    });

    // Never accept a file path or a signed URL from the renderer.
    async function inspect({ platform, id }: IMedia.IMediaBase) {
        const raw = music.getRawMusicItem(platform, String(id));
        const file =
            media.getDownloadData(platform, String(id))?.path ??
            lookup(platform, String(id)) ??
            raw?.localPath;
        if (!file || !SUPPORTED_AUDIO_EXTS.has(path.extname(file).toLowerCase())) return;
        const source = sourceFor(file);
        if (!source) return;
        const approved = roots().some((root) => {
            const rel = path.relative(root, file);
            return rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
        });
        const ext = path.extname(file).toLowerCase();
        const flags = await attribute(file);
        if (flags !== -1 && flags & 0x10) throw new Error('Expected audio file, not a directory');
        const state = fileState(flags);
        if (!approved) {
            if (state === 'ordinary' || state === 'resident') return;
            throw new Error('Cloud track outside scanned folders');
        }
        const resolve = async () => {
            const remote = await source.resolve();
            const size = state === 'missing' ? raw?.fileSize : (await fs.stat(file)).size;
            if (size != null && size !== remote.size) throw new Error('Cloud size mismatch');
            return remote;
        };
        return { file, source, state, resolve, ext, flags, duration: raw?.duration };
    }
    type Track = NonNullable<Awaited<ReturnType<typeof inspect>>>;
    function status(track: Track): StorageState {
        if (busy.has(track.file)) return 'busy';
        if (track.state === 'online' && (!(track.flags & 0x400) || track.flags & 0x80000))
            return 'busy';
        return track.state;
    }
    ipcMain.handle(IPC.STORAGE_STATE, async (_, item: IMedia.IMediaBase) => {
        const track = await inspect(item);
        return track ? status(track) : 'ordinary';
    });
    ipcMain.handle(
        IPC.STORAGE_CHANGE,
        async (_, item: IMedia.IMediaBase, action: StorageAction) => {
            const track = await inspect(item);
            if (
                !track ||
                !['download', 'release'].includes(action) ||
                !allowed(status(track), action)
            )
                throw new Error('Invalid storage action');
            busy.add(track.file);
            try {
                // Permanent availability is owned exclusively by the Windows sync client.
                const actual = await fs.realpath(track.file);
                if (actual.toLowerCase() !== path.resolve(track.file).toLowerCase())
                    throw new Error('Linked path');
                await track.source.pin(action === 'download');
            } finally {
                busy.delete(track.file);
            }
        },
    );
    ipcMain.handle(IPC.CLOUD_SOURCE, async (_, item: IMedia.IMediaBase) => {
        const track = await inspect(item);
        if (!track) return null;
        if (track.state === 'resident' || track.state === 'ordinary')
            return pathToFileURL(track.file).href;
        if (!connected()) throw new Error('MUSIX_ONEDRIVE_DISABLED');
        const signal = playback.signal;
        const file = await track.resolve();
        signal.throwIfAborted();
        file.duration = track.duration;
        const url = 'musix-stream://audio/' + randomUUID();
        if (streams.size >= 16) streams.delete(streams.keys().next().value!);
        streams.set(url, {
            file,
            resolve: track.resolve,
            mime: types[track.ext] || 'application/octet-stream',
        });
        return url;
    });
}
