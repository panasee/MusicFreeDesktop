import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ipcMain } from 'electron';
import { mkdtemp, readFile, rm, writeFile, readdir } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { IPC } from '../common/constant';
import * as windows from './windowsFiles';
import * as drive from './oneDrive';
import { setupCloud } from './cloudPlayback';

test(
    'local playback, explicit pin and release, no permanent copy or Graph download for missing entries',
    { skip: process.platform !== 'win32' },
    async (t) => {
        const dir = await mkdtemp(join(tmpdir(), 'musix-stream-'));
        const file = join(dir, 'song.flac');
        const item = { platform: 'local', id: 'song' };
        const before = { ...process.env };
        process.env.LOCALAPPDATA = dir;
        process.env.OneDriveConsumer = join(dir, 'drive');
        process.env.MUSIX_ONEDRIVE_CLIENT_ID = '11111111-1111-1111-1111-111111111111';
        t.after(async () => {
            process.env = before;
            await rm(dir, { recursive: true, force: true });
        });
        const remote = { key: 'v1', url: 'https://invalid.test/song', size: 4 };
        let flags = 1056;
        const pins: boolean[] = [];
        let active = false;
        const login = t.mock.method(drive, 'connectOneDrive', async () => {
            active = true;
        });
        t.mock.method(drive, 'disconnectOneDrive', () => {
            active = false;
        });
        const cancel = t.mock.method(drive, 'cancelOneDriveLogin', () => {});
        t.mock.method(drive, 'connected', () => active);
        t.mock.method(windows, 'attribute', async () => flags);
        t.mock.method(windows, 'relativeCloudPath', (p: string) =>
            p === file ? 'song.flac' : undefined,
        );
        t.mock.method(windows, 'changePin', async (_: string, pin: boolean) => {
            pins.push(pin);
        });
        const lookup = t.mock.method(drive, 'resolveOneDrive', async () => ({ ...remote }));
        const calls = t.mock.method(
            globalThis,
            'fetch',
            async () =>
                new Response('data', { status: 206, headers: { 'Content-Range': 'bytes 0-3/4' } }),
        );
        const handlers = new Map();
        t.mock.method(ipcMain, 'handle', (name: string, fn: unknown) => handlers.set(name, fn));
        // The test runner supplies an Electron stub. No real protocol or Windows pin change.
        const electron = await import('electron');
        Object.assign(electron.default, {
            protocol: { handle: (scheme: string, fn: unknown) => handlers.set(scheme, fn) },
        });
        setupCloud(
            () => file,
            () => [dir],
            { getRawMusicItem: () => null },
            { getDownloadData: () => null },
        );
        const source = () => handlers.get(IPC.CLOUD_SOURCE)(null, item);
        const state = () => handlers.get(IPC.STORAGE_STATE)(null, item);
        const change = (action: string) => handlers.get(IPC.STORAGE_CHANGE)(null, item, action);
        const session = (action: string) => handlers.get(IPC.CLOUD_SESSION)(null, action);
        assert.equal(await session('status'), false);
        assert.equal(await session('cancel'), false);
        assert.equal(cancel.mock.calls.length, 1);
        await writeFile(file, 'data');
        assert.equal(await source(), pathToFileURL(file).href);
        assert.equal(lookup.mock.calls.length, 0);
        await assert.rejects(change('download'), /Invalid/);
        await change('release');
        flags = 0x1400;
        await assert.rejects(change('release'), /Invalid/);
        assert.equal(await state(), 'online');
        await assert.rejects(source(), /ONEDRIVE_DISABLED/);
        await change('download');
        assert.deepEqual(pins, [false, true]);
        flags = -1;
        await assert.rejects(source(), /ONEDRIVE_DISABLED/);
        assert.equal(login.mock.calls.length, 0);
        assert.equal(lookup.mock.calls.length, 0);
        assert.equal(calls.mock.calls.length, 0);
        flags = 0x1400;
        assert.equal(await session('connect'), true);
        const stream = await source();
        assert.match(stream, /^musix-stream:/);
        assert.equal(calls.mock.calls.length, 0);
        assert.equal(await readFile(file, 'utf8'), 'data');
        flags = -1;
        assert.equal(await state(), 'missing');
        await assert.rejects(change('download'), /Invalid/);
        await assert.rejects(change('release'), /Invalid/);
        assert.equal(lookup.mock.calls.length, 1);
        assert.match(await source(), /^musix-stream:/);
        assert.equal(calls.mock.calls.length, 0);
        assert.deepEqual(pins, [false, true]);
        assert.deepEqual(await readdir(dir), ['song.flac']);
        flags = 0x1400;
        remote.size = 5;
        await assert.rejects(source(), /size mismatch/);
        assert.equal(await session('disconnect'), false);
        assert.equal((await handlers.get('musix-stream')(new Request(stream))).status, 404);
        await assert.rejects(source(), /ONEDRIVE_DISABLED/);
        assert.equal(login.mock.calls.length, 1);
        flags = 0x81400;
        assert.equal(await state(), 'busy');
        await assert.rejects(change('download'), /Invalid/);
        assert.equal(await readFile(file, 'utf8'), 'data');
    },
);
